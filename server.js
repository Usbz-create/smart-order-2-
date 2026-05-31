const express = require("express");
const path = require("path");
const db = require("./db");

const app = express();
const PORT = process.env.PORT || 3000;
const VALID_STATUSES = ["pending", "cooking", "ready", "served", "call_waiter", "paid"];

app.use(express.json());
app.use(express.static(path.join(__dirname, "Client")));

function isValidPin(pin) {
  return typeof pin === "string" && pin.length >= 4 && pin.length <= 20;
}

function isValidPrice(price) {
  return typeof price === "number" && !Number.isNaN(price) && price >= 0;
}

function verifyAdminPin(adminPin, callback) {
  const query = "SELECT pin FROM role_pins WHERE role = 'admin'";
  db.get(query, [], (error, row) => {
    if (error) { callback({ status: 500, message: "Failed to verify admin credentials." }); return; }
    if (!row || row.pin !== adminPin) { callback({ status: 401, message: "Invalid admin PIN." }); return; }
    callback(null);
  });
}

function verifyRolePin(role, pin, callback) {
  const query = "SELECT pin FROM role_pins WHERE role = ?";
  db.get(query, [role], (error, row) => {
    if (error) { callback({ status: 500, message: "Failed to verify credentials." }); return; }
    if (!row || row.pin !== pin) { callback({ status: 401, message: "Invalid role PIN." }); return; }
    callback(null);
  });
}

app.post("/auth/login", (req, res) => {
  const { role, pin } = req.body;
  if (!role || !isValidPin(pin)) return res.status(400).json({ message: "Role and valid PIN are required." });

  db.get("SELECT pin FROM role_pins WHERE role = ?", [role], (error, row) => {
    if (error) return res.status(500).json({ message: "Login failed." });
    if (!row || row.pin !== pin) return res.status(401).json({ message: "Invalid role or PIN." });
    return res.json({ message: "Login successful." });
  });
});

app.get("/menu", (_req, res) => {
  db.all("SELECT id, name, price FROM menu_items WHERE is_active = 1 ORDER BY id ASC", [], (error, rows) => {
    if (error) return res.status(500).json({ message: "Failed to fetch menu." });
    return res.json(rows);
  });
});

app.post("/order", (req, res) => {
  const { tableNumber, items, isCallWaiter = false } = req.body;
  if (!tableNumber) return res.status(400).json({ message: "Table number is required." });

  if (isCallWaiter) {
    const query = "INSERT INTO orders (table_number, items, total_price, status) VALUES (?, ?, 0, 'call_waiter') RETURNING id";
    db.run(query, [String(tableNumber), JSON.stringify([])], function(error) {
      if (error) return res.status(500).json({ message: "Failed to notify waiter." });
      return res.json({ message: "Waiter notified!", orderId: this.lastID });
    });
    return;
  }

  if (!Array.isArray(items) || items.length === 0)
    return res.status(400).json({ message: "Invalid data. At least one item is required." });

  const hasInvalidItem = items.some(item => !item.name || typeof item.quantity !== "number" || item.quantity <= 0);
  if (hasInvalidItem) return res.status(400).json({ message: "Each item must include a name and quantity greater than 0." });

  const itemNames = [...new Set(items.map(item => item.name))];
  const placeholders = itemNames.map(() => "?").join(", ");

  db.all(
    `SELECT name, price, is_active AS isActive FROM menu_items WHERE name IN (${placeholders})`,
    itemNames,
    (menuError, menuRows) => {
      if (menuError) return res.status(500).json({ message: "Failed to verify menu items." });
      if (menuRows.length !== itemNames.length) return res.status(400).json({ message: "One or more items are invalid." });

      const menuMap = new Map(menuRows.map(row => [row.name, row]));
      const computedItems = [];
      let totalPrice = 0;

      for (const item of items) {
        const menuItem = menuMap.get(item.name);
        if (!menuItem || !menuItem.isactive) return res.status(400).json({ message: "Selected item is not currently available." });
        const unitPrice = Number(menuItem.price || 0);
        totalPrice += unitPrice * item.quantity;
        computedItems.push({ name: item.name, quantity: item.quantity, unitPrice });
      }

      db.run(
        "INSERT INTO orders (table_number, items, total_price, status) VALUES (?, ?, ?, 'pending') RETURNING id",
        [String(tableNumber), JSON.stringify(computedItems), totalPrice],
        function(error) {
          if (error) return res.status(500).json({ message: "Failed to place order." });
          return res.status(201).json({ message: "Order placed successfully.", orderId: this.lastID, totalPrice });
        }
      );
    }
  );
});

app.get("/orders/table/:num", (req, res) => {
  const query = `
    SELECT id, table_number AS "tableNumber", items, total_price AS "totalPrice",
           status, created_at AS "createdAt"
    FROM orders
    WHERE table_number = ?
      AND DATE(created_at) = CURRENT_DATE
      AND status != 'paid'
    ORDER BY id ASC
  `;
  db.all(query, [req.params.num], (error, rows) => {
    if (error) return res.status(500).json({ message: "Failed to fetch table orders." });
    return res.json(rows.map(r => ({ ...r, items: r.items ? JSON.parse(r.items) : [] })));
  });
});

app.post("/table/:num/checkout", (req, res) => {
  const query = `
    UPDATE orders SET status = 'paid'
    WHERE table_number = ? AND DATE(created_at) = CURRENT_DATE AND status = 'served'
  `;
  db.run(query, [req.params.num], function(error) {
    if (error) return res.status(500).json({ message: "Checkout failed." });
    if (this.changes === 0) return res.status(400).json({ message: "No served orders found to check out." });
    return res.json({ message: `Table ${req.params.num} paid. ${this.changes} order(s) cleared.`, updated: this.changes });
  });
});

app.patch("/admin/password", (req, res) => {
  const { adminPin, role, newPin } = req.body;
  if (!["cook", "waiter"].includes(role)) return res.status(400).json({ message: "Only cook or waiter password can be changed." });
  if (!isValidPin(newPin)) return res.status(400).json({ message: "New PIN must be 4-20 characters." });

  verifyAdminPin(adminPin, (authError) => {
    if (authError) return res.status(authError.status).json({ message: authError.message });
    db.run("UPDATE role_pins SET pin = ? WHERE role = ?", [newPin, role], (error) => {
      if (error) return res.status(500).json({ message: "Failed to update password." });
      return res.json({ message: `${role} password updated.` });
    });
  });
});

app.get("/admin/menu", (_req, res) => {
  db.all("SELECT id, name, price, is_active AS isActive FROM menu_items ORDER BY id ASC", [], (error, rows) => {
    if (error) return res.status(500).json({ message: "Failed to fetch menu items." });
    return res.json(rows);
  });
});

app.post("/admin/menu", (req, res) => {
  const { adminPin, name, price } = req.body;
  const itemName = typeof name === "string" ? name.trim() : "";
  const itemPrice = Number(price);
  if (!itemName || !isValidPrice(itemPrice)) return res.status(400).json({ message: "Menu item name and valid price are required." });

  verifyAdminPin(adminPin, (authError) => {
    if (authError) return res.status(authError.status).json({ message: authError.message });
    db.run("INSERT INTO menu_items (name, price, is_active) VALUES (?, ?, 1) RETURNING id", [itemName, itemPrice], function(error) {
      if (error) return res.status(500).json({ message: "Failed to add menu item." });
      return res.status(201).json({ message: "Menu item added.", id: this.lastID });
    });
  });
});

app.put("/admin/menu/:id", (req, res) => {
  const { id } = req.params;
  const { adminPin, name, isActive, price } = req.body;
  const itemName = typeof name === "string" ? name.trim() : "";
  const itemPrice = Number(price);
  if (!itemName || typeof isActive !== "boolean" || !isValidPrice(itemPrice))
    return res.status(400).json({ message: "Name, price and isActive are required." });

  verifyAdminPin(adminPin, (authError) => {
    if (authError) return res.status(authError.status).json({ message: authError.message });
    db.run("UPDATE menu_items SET name = ?, price = ?, is_active = ? WHERE id = ?", [itemName, itemPrice, isActive ? 1 : 0, id], function(error) {
      if (error) return res.status(500).json({ message: "Failed to update menu item." });
      if (this.changes === 0) return res.status(404).json({ message: "Menu item not found." });
      return res.json({ message: "Menu item updated." });
    });
  });
});

app.delete("/admin/menu/:id", (req, res) => {
  const { id } = req.params;
  const { adminPin } = req.body;

  verifyAdminPin(adminPin, (authError) => {
    if (authError) return res.status(authError.status).json({ message: authError.message });
    db.run("DELETE FROM menu_items WHERE id = ?", [id], function(error) {
      if (error) return res.status(500).json({ message: "Failed to delete menu item." });
      if (this.changes === 0) return res.status(404).json({ message: "Menu item not found." });
      return res.json({ message: "Menu item deleted." });
    });
  });
});

app.get("/orders", (_req, res) => {
  const query = `
    SELECT id, table_number AS "tableNumber", items, total_price AS "totalPrice",
           status, created_at AS "createdAt"
    FROM orders ORDER BY id DESC
  `;
  db.all(query, [], (error, rows) => {
    if (error) return res.status(500).json({ message: "Failed to fetch orders." });
    return res.json(rows.map(row => ({ ...row, items: JSON.parse(row.items) })));
  });
});

app.patch("/order/:id", (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  if (!VALID_STATUSES.includes(status)) return res.status(400).json({ message: "Invalid status value." });

  db.get("SELECT id FROM orders WHERE id = ?", [id], (checkError, row) => {
    if (checkError) return res.status(500).json({ message: "Failed to update order." });
    if (!row) return res.status(404).json({ message: "Order not found." });

    db.run("UPDATE orders SET status = ? WHERE id = ?", [status, id], (updateError) => {
      if (updateError) return res.status(500).json({ message: "Failed to update order." });
      return res.json({ message: "Order updated successfully." });
    });
  });
});

app.post("/orders/reset", (req, res) => {
  const { role, pin } = req.body;
  if (role && pin) {
    if (!["cook", "admin"].includes(role) || !isValidPin(pin))
      return res.status(400).json({ message: "Valid cook/admin credentials are required." });
    verifyRolePin(role, pin, (authError) => {
      if (authError) return res.status(authError.status).json({ message: authError.message });
      doReset(res);
    });
  } else {
    doReset(res);
  }
});

function doReset(res) {
  db.run("DELETE FROM orders", [], (deleteError) => {
    if (deleteError) return res.status(500).json({ message: "Failed to clear orders." });
    // Reset the auto-increment sequence in PostgreSQL
    db.run("ALTER SEQUENCE orders_id_seq RESTART WITH 1", [], () => {
      return res.json({ message: "All orders cleared. Order ID reset to 1." });
    });
  });
}

app.get("/manager/stats", (_req, res) => {
  const query = `
    SELECT COALESCE(SUM(total_price), 0) AS "totalRevenue", COUNT(id) AS "totalOrders"
    FROM orders
    WHERE DATE(created_at) = CURRENT_DATE AND status = 'paid'
  `;
  db.get(query, [], (error, row) => {
    if (error) return res.status(500).json({ message: "Failed to fetch stats." });
    return res.json(row || { totalRevenue: 0, totalOrders: 0 });
  });
});

app.get("/sales/today", (_req, res) => {
  const query = `
    SELECT id, table_number AS "tableNumber", total_price AS "totalPrice", created_at AS "createdAt"
    FROM orders
    WHERE DATE(created_at) = CURRENT_DATE AND status = 'paid'
    ORDER BY id DESC
  `;
  db.all(query, [], (error, rows) => {
    if (error) return res.status(500).json({ message: "Failed to fetch today's sales." });
    const totalSales = rows.reduce((sum, row) => sum + Number(row.totalPrice || 0), 0);
    return res.json({ rows, totalSales });
  });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
