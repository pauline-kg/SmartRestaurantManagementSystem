import express from "express";
import cors from "cors";
import session from "express-session";
import MySQLStoreFactory from "express-mysql-session";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import pool, {sessionStore} from "./config/db.js";


dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors({ origin: "http://localhost:5173", credentials: true }));
app.use(express.json());

function requireAuth(req, res, next) {
    if (!req.session.user) return res.status(401).json({ message: "Please sign in first" });
    next();
}

function requireAdmin(req, res, next) {
    if (!req.session?.user) {
        return res.status(401).json({ message: "Please sign in first" });
    }
    if (req.session.user.role !== "admin") {
        return res.status(403).json({ message: "Admin access required" });
    }
    next();
}

function isSelfOrAdmin(getTargetUserId) {
  return (req, res, next) => {
    if (!req.session?.user) {
      return res.status(401).json({ message: "Please sign in first" });
    }
    const targetId = Number(getTargetUserId(req));
    const currentId = Number(req.session.user.userId);
    if (req.session.user.role === "admin" || currentId === targetId) {
      return next();
    }
    return res.status(403).json({ message: "Access denied" });
  };
}

app.use(session({
    name: "srms_sid",
    secret: process.env.SESSION_SECRET,
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, secure: false, sameSite: "lax", maxAge: 1000 * 60 * 60 }
}));

// Root route
app.get("/", (req, res) => {
    res.json({ message: "SRMS API is running!" });
});

// GET current signed-in user details (never exposes password_hash)
app.get("/api/profile", requireAuth, async (req, res) => {
  try {
    const [rows] = await pool.execute(
      "SELECT id, full_name, email, phone, role, created_at FROM users WHERE id = ?",
      [req.session.user.userId]
    );
    if (!rows[0]) {
      return res.status(404).json({ message: "User not found" });
    }
    res.json({ user: rows[0] });
  } catch (error) {
    res.status(500).json({ message: "Failed to load profile", error: error.message });
  }
});

// POST sign out
app.post("/api/logout", (req, res) => {
  if (!req.session) return res.json({ message: "Already signed out" });
  req.session.destroy((error) => {
    if (error) return res.status(500).json({ message: "Logout failed" });
    res.clearCookie("srms_sid", { httpOnly: true, sameSite: "lax", secure: false });
    res.json({ message: "Logout successful" });
  });
});

// POST sign in existing user
app.post("/api/signin", async (req, res) => {
  try {
    const { email, password } = req.body;
    const emailVal = (email ?? "").trim().toLowerCase();

    if (!emailVal || !password) {
      return res.status(400).json({ message: "Email and password are required" });
    }

    const [rows] = await pool.execute(
      "SELECT id, full_name, email, password_hash, phone, role FROM users WHERE email = ?",
      [emailVal]
    );
    const user = rows[0];

    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ message: "Invalid email or password" });
    }

    req.session.regenerate((error) => {
      if (error) {
        return res.status(500).json({ message: "Unable to create session" });
      }
      req.session.user = {
        userId: user.id,
        full_name: user.full_name,
        email: user.email,
        role: user.role
      };
      req.session.save((saveError) => {
        if (saveError) {
          return res.status(500).json({ message: "Unable to save session" });
        }
        res.json({
          message: "Signin successful",
          user: req.session.user
        });
      });
    });
  } catch (error) {
    console.error("Signin error:", error);
    res.status(500).json({ message: "Signin failed" });
  }
});

// POST register a new customer account
app.post("/api/signup", async (req, res) => {
  try {
    const { full_name, email, password, phone = null } = req.body;
    const nameVal = (full_name ?? "").trim();
    const emailVal = (email ?? "").trim().toLowerCase();

    if (!nameVal || !emailVal || !password) {
      return res.status(400).json({ message: "Full name, email, and password are required" });
    }
    if (password.length < 6) {
      return res.status(400).json({ message: "Password must be at least 6 characters" });
    }

    const [existing] = await pool.execute("SELECT id FROM users WHERE email = ?", [emailVal]);
    if (existing.length > 0) {
      return res.status(409).json({ message: "Email is already registered" });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const sql = `
      INSERT INTO users (full_name, email, password_hash, phone, role)
      VALUES (?, ?, ?, ?, 'customer')
    `;
    const [result] = await pool.execute(sql, [nameVal, emailVal, passwordHash, phone]);

    const sessionUser = {
      userId: result.insertId,
      full_name: nameVal,
      email: emailVal,
      role: "customer"
    };

    req.session.regenerate((error) => {
      if (error) {
        return res.status(500).json({ message: "Unable to create session" });
      }
      req.session.user = sessionUser;
      req.session.save((saveError) => {
        if (saveError) {
          return res.status(500).json({ message: "Unable to save session" });
        }
        res.status(201).json({
          message: "Account registered successfully",
          user: req.session.user
        });
      });
    });
  } catch (error) {
    console.error("Signup error:", error);
    res.status(500).json({ message: "Signup failed", error: error.message });
  }
});

// POST a new menu item (AdminDashboard -> handleAddItem)
app.post("/api/menu", requireAdmin, async (req, res) => {
    try {
        const {
            name,
            category,
            price,
            description,
            ingredients = "",
            isVegetarian = false,
            is_vegetarian,
            isGlutenFree = false,
            is_gluten_free,
            image = "https://images.unsplash.com/photo-1546069901-ba9599a7e63c?w=500&auto=format&fit=crop"
        } = req.body;

        const parsedPrice = Number(price);
        if (!name || !String(name).trim() || !category || !String(category).trim()) {
          return res.status(400).json({ message: "Name and category are required" });
        }
        if (isNaN(parsedPrice) || parsedPrice <= 0) {
          return res.status(400).json({ message: "Price must be a number greater than 0" });
        }

        const vegVal = Boolean(is_vegetarian ?? isVegetarian);
        const gfVal = Boolean(is_gluten_free ?? isGlutenFree);

        const sql = `
            INSERT INTO menu_items
                (name, category, price, description, ingredients, is_vegetarian, is_gluten_free, image)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `;
        const [result] = await pool.execute(sql, [
            name.trim(),
            category.trim(),
            parsedPrice,
            description,
            ingredients,
            vegVal,
            gfVal,
            image
        ]);

        res.status(201).json({
            message: "Menu item created successfully",
            itemId: result.insertId
        });
    } catch (error) {
        res.status(500).json({ message: "Failed to create menu item", error: error.message });
    }
});

// POST a new order + its line items (App.jsx -> placeOrder)
app.post("/api/orders", requireAuth, async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const { order_code, items = [], fulfillment_type = "Delivery" } = req.body;
    const code = (order_code || `#ORD-${Date.now().toString().slice(-4)}`).trim();
    const fulfillment = String(fulfillment_type).trim();

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: "Order must contain at least one item" });
    }

    let calculatedTotal = 0;
    const verifiedItems = [];

    for (const item of items) {
      const menuItemId = Number(item.menu_item_id);
      const qty = parseInt(item.quantity, 10);

      if (!menuItemId || isNaN(qty) || qty < 1) {
        return res.status(400).json({ message: "Each item requires a valid menu_item_id and quantity >= 1" });
      }

      const [menuRows] = await connection.execute(
        "SELECT id, price FROM menu_items WHERE id = ?",
        [menuItemId]
      );
      if (!menuRows[0]) {
        return res.status(400).json({ message: `Menu item ${menuItemId} does not exist` });
      }

      const unitPrice = Number(menuRows[0].price);
      calculatedTotal += unitPrice * qty;
      verifiedItems.push({ menuItemId, qty, unitPrice });
    }

    await connection.beginTransaction();

    const [orderResult] = await connection.execute(
      `INSERT INTO orders (user_id, order_code, total, fulfillment_type, status)
       VALUES (?, ?, ?, ?, 'Preparing')`,
      [
        req.session.user.userId,
        code,
        Number(calculatedTotal.toFixed(2)),
        fulfillment
      ]
    );

    const orderId = orderResult.insertId;
    for (const vItem of verifiedItems) {
      await connection.execute(
        `INSERT INTO order_items (order_id, menu_item_id, quantity, unit_price)
         VALUES (?, ?, ?, ?)`,
        [orderId, vItem.menuItemId, vItem.qty, vItem.unitPrice]
      );
    }

    await connection.commit();

    res.status(201).json({
      message: "Order placed successfully",
      orderId,
      order_code: code,
      total: Number(calculatedTotal.toFixed(2)),
      status: "Preparing"
    });
  } catch (error) {
    await connection.rollback();
    res.status(500).json({ message: "Failed to place order", error: error.message });
  } finally {
    connection.release();
  }
});

// GET all users (Admin only)
app.get("/api/users", requireAdmin, async (req, res) => {
  try {
    const [rows] = await pool.execute(
      "SELECT id, full_name, email, phone, role, created_at FROM users ORDER BY id ASC"
    );
    res.json(rows);
  } catch (error) {
    res.status(500).json({ message: "Failed to fetch users", error: error.message });
  }
});

// GET single user by ID (Self or Admin only)
app.get("/api/users/:id", isSelfOrAdmin((req) => req.params.id), async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await pool.execute(
      "SELECT id, full_name, email, phone, role, created_at FROM users WHERE id = ?",
      [id]
    );
    if (!rows[0]) {
      return res.status(404).json({ message: "User not found" });
    }
    res.json(rows[0]);
  } catch (error) {
    res.status(500).json({ message: "Failed to fetch user", error: error.message });
  }
});

// POST create a user account (Admin only — can set role to 'customer' or 'admin')
app.post("/api/users", requireAdmin, async (req, res) => {
  try {
    const { full_name, fullName, email, password, phone = null, role = "customer" } = req.body;
    const nameVal = (full_name ?? fullName ?? "").trim();
    const emailVal = (email ?? "").trim().toLowerCase();
    const roleVal = role === "admin" ? "admin" : "customer";

    if (!nameVal || !emailVal || !password) {
      return res.status(400).json({ message: "Full name, email, and password are required" });
    }
    if (password.length < 6) {
      return res.status(400).json({ message: "Password must be at least 6 characters" });
    }

    const [existing] = await pool.execute("SELECT id FROM users WHERE email = ?", [emailVal]);
    if (existing.length > 0) {
      return res.status(409).json({ message: "Email is already in use" });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const sql = `
      INSERT INTO users (full_name, email, password_hash, phone, role)
      VALUES (?, ?, ?, ?, ?)
    `;
    const [result] = await pool.execute(sql, [nameVal, emailVal, passwordHash, phone, roleVal]);

    res.status(201).json({
      message: "User created successfully",
      userId: result.insertId,
      role: roleVal
    });
  } catch (error) {
    res.status(500).json({ message: "Failed to create user", error: error.message });
  }
});

// PUT update user details (Self or Admin; only Admin can change role)
app.put("/api/users/:id", isSelfOrAdmin((req) => req.params.id), async (req, res) => {
  try {
    const { id } = req.params;
    const { full_name, fullName, email, phone, role, password } = req.body;

    const [existingRows] = await pool.execute(
      "SELECT id, full_name, email, phone, role FROM users WHERE id = ?",
      [id]
    );
    const currentUser = existingRows[0];
    if (!currentUser) {
      return res.status(404).json({ message: "User not found" });
    }

    const nextName = (full_name ?? fullName ?? currentUser.full_name).trim();
    const nextEmail = (email ?? currentUser.email).trim().toLowerCase();
    const nextPhone = phone !== undefined ? phone : currentUser.phone;

    // Only admins can change roles
    let nextRole = currentUser.role;
    if (role !== undefined && req.session.user.role === "admin") {
      nextRole = role === "admin" ? "admin" : "customer";
    }

    if (!nextName || !nextEmail) {
      return res.status(400).json({ message: "Full name and email cannot be empty" });
    }

    // Check if another user already uses nextEmail
    const [emailConflict] = await pool.execute(
      "SELECT id FROM users WHERE email = ? AND id != ?",
      [nextEmail, id]
    );
    if (emailConflict.length > 0) {
      return res.status(409).json({ message: "Email is already taken by another account" });
    }

    if (password) {
      if (password.length < 6) {
        return res.status(400).json({ message: "Password must be at least 6 characters" });
      }
      const passwordHash = await bcrypt.hash(password, 10);
      await pool.execute(
        `UPDATE users
         SET full_name = ?, email = ?, phone = ?, role = ?, password_hash = ?
         WHERE id = ?`,
        [nextName, nextEmail, nextPhone, nextRole, passwordHash, id]
      );
    } else {
      await pool.execute(
        `UPDATE users
         SET full_name = ?, email = ?, phone = ?, role = ?
         WHERE id = ?`,
        [nextName, nextEmail, nextPhone, nextRole, id]
      );
    }

    // Keep session synced if user updated their own account
    if (Number(req.session.user.userId) === Number(id)) {
      req.session.user = {
        ...req.session.user,
        full_name: nextName,
        email: nextEmail,
        role: nextRole
      };
    }

    res.json({ message: "User updated successfully" });
  } catch (error) {
    res.status(500).json({ message: "Failed to update user", error: error.message });
  }
});

// DELETE a user account (Self or Admin)
app.delete("/api/users/:id", isSelfOrAdmin((req) => req.params.id), async (req, res) => {
  try {
    const { id } = req.params;
    const [result] = await pool.execute("DELETE FROM users WHERE id = ?", [id]);

    if (result.affectedRows === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    // If a user deleted their own account, destroy their session
    if (Number(req.session.user.userId) === Number(id) && req.session.user.role !== "admin") {
      req.session.destroy(() => {});
      res.clearCookie("srms_sid", { httpOnly: true, sameSite: "lax", secure: false });
    }

    res.json({ message: "User deleted successfully" });
  } catch (error) {
    res.status(500).json({ message: "Failed to delete user", error: error.message });
  }
});

// GET all menu items
app.get("/api/menu", async (req, res) => {
    try {
        const [rows] = await pool.execute(
            "SELECT * FROM menu_items ORDER BY id ASC"
        );
        res.json(rows);
    } catch (error) {
        res.status(500).json({ message: "Failed to fetch menu items", error: error.message });
    }
});


// GET single order with line items (Owner or Admin only)
app.get("/api/orders/:id", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const [orderRows] = await pool.execute("SELECT * FROM orders WHERE id = ?", [id]);
    const order = orderRows[0];

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    const isAdmin = req.session.user.role === "admin";
    const isOwner = Number(order.user_id) === Number(req.session.user.userId);
    if (!isAdmin && !isOwner) {
      return res.status(403).json({ message: "Access denied" });
    }

    const [items] = await pool.execute(
      `SELECT oi.id, oi.menu_item_id, m.name, oi.quantity, oi.unit_price
       FROM order_items oi
       JOIN menu_items m ON oi.menu_item_id = m.id
       WHERE oi.order_id = ?`,
      [id]
    );

    res.json({ ...order, items });
  } catch (error) {
    res.status(500).json({ message: "Failed to fetch order details", error: error.message });
  }
});

// GET all orders (AdminDashboard)
app.get("/api/orders", requireAuth, async (req, res) => {
  try {
    if (req.session.user.role === "admin") {
      const [rows] = await pool.execute(
        "SELECT * FROM orders ORDER BY created_at DESC"
      );
      return res.json(rows);
    }

    const [rows] = await pool.execute(
      "SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC",
      [req.session.user.userId]
    );
    res.json(rows);
  } catch (error) {
    res.status(500).json({ message: "Failed to fetch orders", error: error.message });
  }
});

// GET AI knowledge base entries (AIChat)
app.get("/api/ai-knowledge", async (req, res) => {
    try {
        const [rows] = await pool.execute(
            "SELECT * FROM ai_knowledge_base ORDER BY id ASC"
        );
        res.json(rows);
    } catch (error) {
        res.status(500).json({ message: "Failed to fetch AI knowledge base", error: error.message });
    }
});

// PUT update a menu item
app.put("/api/menu/:id", requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const {
            name,
            category,
            price,
            description,
            ingredients = "",
            isVegetarian = false,
            is_vegetarian,
            isGlutenFree = false,
            is_gluten_free,
            image
        } = req.body;

        const parsedPrice = Number(price);
        if (!name || !String(name).trim() || !category || !String(category).trim()) {
          return res.status(400).json({ message: "Name and category are required" });
        }
        if (isNaN(parsedPrice) || parsedPrice <= 0) {
          return res.status(400).json({ message: "Price must be a number greater than 0" });
        }

        const vegVal = Boolean(is_vegetarian ?? isVegetarian);
        const gfVal = Boolean(is_gluten_free ?? isGlutenFree);

        const sql = `
            UPDATE menu_items
            SET name = ?, category = ?, price = ?, description = ?, ingredients = ?,
                is_vegetarian = ?, is_gluten_free = ?, image = ?
            WHERE id = ?
        `;
        const [result] = await pool.execute(sql, [
            name.trim(),
            category.trim(),
            parsedPrice,
            description,
            ingredients,
            vegVal,
            gfVal,
            image,
            id
        ]);

        if (result.affectedRows === 0) {
            return res.status(404).json({ message: "Menu item not found" });
        }

        res.json({ message: "Menu item updated successfully" });
    } catch (error) {
        res.status(500).json({ message: "Failed to update menu item", error: error.message });
    }
});

// PUT update order status (Preparing / Ready / Delivered)
app.put("/api/orders/:id", requireAuth, async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const { id } = req.params;
    const [orderRows] = await connection.execute("SELECT * FROM orders WHERE id = ?", [id]);
    const existing = orderRows[0];

    if (!existing) {
      return res.status(404).json({ message: "Order not found" });
    }

    const isAdmin = req.session.user.role === "admin";
    const isOwner = Number(existing.user_id) === Number(req.session.user.userId);
    if (!isAdmin && !isOwner) {
      return res.status(403).json({ message: "Access denied" });
    }

    if (!isAdmin && req.body.status && !Array.isArray(req.body.items)) {
      return res.status(403).json({ message: "Only administrators can update order status" });
    }

    await connection.beginTransaction();

    const nextStatus = isAdmin && req.body.status ? req.body.status : existing.status;
    let nextTotal = Number(existing.total);

    if (Array.isArray(req.body.items)) {
      if (req.body.items.length === 0) {
        await connection.rollback();
        return res.status(400).json({ message: "Order must keep at least one item" });
      }

      let recalculated = 0;
      const newItems = [];

      for (const item of req.body.items) {
        const menuItemId = Number(item.menu_item_id);
        const qty = parseInt(item.quantity, 10);

        if (!menuItemId || isNaN(qty) || qty < 1) {
          await connection.rollback();
          return res.status(400).json({ message: "Invalid menu_item_id or quantity" });
        }

        const [menuRows] = await connection.execute(
          "SELECT id, price FROM menu_items WHERE id = ?",
          [menuItemId]
        );
        if (!menuRows[0]) {
          await connection.rollback();
          return res.status(400).json({ message: `Menu item ${menuItemId} does not exist` });
        }

        const unitPrice = Number(menuRows[0].price);
        recalculated += unitPrice * qty;
        newItems.push({ menuItemId, qty, unitPrice });
      }

      await connection.execute("DELETE FROM order_items WHERE order_id = ?", [id]);
      for (const nItem of newItems) {
        await connection.execute(
          "INSERT INTO order_items (order_id, menu_item_id, quantity, unit_price) VALUES (?, ?, ?, ?)",
          [id, nItem.menuItemId, nItem.qty, nItem.unitPrice]
        );
      }

      nextTotal = Number(recalculated.toFixed(2));
    }

    await connection.execute(
      "UPDATE orders SET status = ?, total = ? WHERE id = ?",
      [nextStatus, nextTotal, id]
    );

    await connection.commit();
    res.json({ message: "Order updated successfully", status: nextStatus, total: nextTotal });
  } catch (error) {
    await connection.rollback();
    res.status(500).json({ message: "Failed to update order", error: error.message });
  } finally {
    connection.release();
  }
});

// DELETE a menu item (AdminDashboard -> handleDeleteItem)
app.delete("/api/menu/:id", requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const sql = "DELETE FROM menu_items WHERE id = ?";
        const [result] = await pool.execute(sql, [id]);

        if (result.affectedRows === 0) {
            return res.status(404).json({ message: "Menu item not found" });
        }

        res.json({ message: "Menu item deleted successfully" });
    } catch (error) {
        res.status(500).json({ message: "Failed to delete menu item", error: error.message });
    }
});

// DELETE an order (order_items delete automatically via ON DELETE CASCADE)
app.delete("/api/orders/:id", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await pool.execute("SELECT user_id FROM orders WHERE id = ?", [id]);
    if (!rows[0]) {
      return res.status(404).json({ message: "Order not found" });
    }

    const isAdmin = req.session.user.role === "admin";
    const isOwner = Number(rows[0].user_id) === Number(req.session.user.userId);
    if (!isAdmin && !isOwner) {
      return res.status(403).json({ message: "Access denied" });
    }

    await pool.execute("DELETE FROM orders WHERE id = ?", [id]);
    res.json({ message: "Order deleted successfully" });
  } catch (error) {
    res.status(500).json({ message: "Failed to delete order", error: error.message });
  }
});

// GET events (Admin sees all; signed-in customer sees only their own)
app.get("/api/events", requireAuth, async (req, res) => {
  try {
    if (req.session.user.role === "admin") {
      const [rows] = await pool.execute(
        "SELECT * FROM events ORDER BY event_date ASC, event_time ASC"
      );
      return res.json(rows);
    }

    const [rows] = await pool.execute(
      "SELECT * FROM events WHERE user_id = ? ORDER BY event_date ASC, event_time ASC",
      [req.session.user.userId]
    );
    res.json(rows);
  } catch (error) {
    res.status(500).json({ message: "Failed to fetch events", error: error.message });
  }
});

// POST book a new special event (Customer or Admin)
app.post("/api/events", requireAuth, async (req, res) => {
  try {
    const {
      host_name,
      contact_email,
      event_type,
      event_date,
      event_time,
      guests,
      additional_requirements = null
    } = req.body;

    if (!host_name || !contact_email || !event_type || !event_date || !event_time || !guests) {
      return res.status(400).json({ message: "All required event fields must be provided" });
    }

    const guestCount = parseInt(guests, 10);
    if (isNaN(guestCount) || guestCount < 1 || guestCount > 200) {
      return res.status(400).json({ message: "Guests must be between 1 and 200" });
    }

    // Prevent booking in the past
    const eventDateTime = new Date(`${event_date}T${event_time}`);
    if (isNaN(eventDateTime.getTime()) || eventDateTime <= new Date()) {
      return res.status(400).json({ message: "Event date and time must be in the future" });
    }

    // Check for conflicting event on the same date & time
    const [conflicts] = await pool.execute(
      `SELECT id FROM events
       WHERE event_date = ? AND event_time = ? AND status != 'Cancelled'`,
      [event_date, event_time]
    );
    if (conflicts.length > 0) {
      return res.status(409).json({ message: "An event is already booked for that date and time" });
    }

    const sql = `
      INSERT INTO events
        (user_id, host_name, contact_email, event_type, event_date, event_time, guests, additional_requirements, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Pending')
    `;
    const [result] = await pool.execute(sql, [
      req.session.user.userId,
      host_name.trim(),
      contact_email.trim().toLowerCase(),
      event_type.trim(),
      event_date,
      event_time,
      guestCount,
      additional_requirements
    ]);

    res.status(201).json({
      message: "Event booked successfully",
      eventId: result.insertId,
      status: "Pending"
    });
  } catch (error) {
    res.status(500).json({ message: "Failed to book event", error: error.message });
  }
});

// PUT update an event (Owner can update details or cancel; Admin can update anything including status)
app.put("/api/events/:id", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await pool.execute("SELECT * FROM events WHERE id = ?", [id]);
    const existing = rows[0];

    if (!existing) {
      return res.status(404).json({ message: "Event not found" });
    }

    const isAdmin = req.session.user.role === "admin";
    const isOwner = Number(existing.user_id) === Number(req.session.user.userId);
    if (!isAdmin && !isOwner) {
      return res.status(403).json({ message: "Access denied" });
    }

    const {
      event_type = existing.event_type,
      event_date = existing.event_date,
      event_time = existing.event_time,
      guests = existing.guests,
      additional_requirements = existing.additional_requirements,
      status = existing.status
    } = req.body;

    // Customers can only change status to 'Cancelled'; Admins can set any status
    const nextStatus = isAdmin ? status : (status === "Cancelled" ? "Cancelled" : existing.status);

    await pool.execute(
      `UPDATE events
       SET event_type = ?, event_date = ?, event_time = ?, guests = ?, additional_requirements = ?, status = ?
       WHERE id = ?`,
      [event_type, event_date, event_time, parseInt(guests, 10), additional_requirements, nextStatus, id]
    );

    res.json({ message: "Event updated successfully", status: nextStatus });
  } catch (error) {
    res.status(500).json({ message: "Failed to update event", error: error.message });
  }
});

// DELETE an event (Owner or Admin)
app.delete("/api/events/:id", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await pool.execute("SELECT user_id FROM events WHERE id = ?", [id]);
    if (!rows[0]) {
      return res.status(404).json({ message: "Event not found" });
    }

    const isAdmin = req.session.user.role === "admin";
    const isOwner = Number(rows[0].user_id) === Number(req.session.user.userId);
    if (!isAdmin && !isOwner) {
      return res.status(403).json({ message: "Access denied" });
    }

    await pool.execute("DELETE FROM events WHERE id = ?", [id]);
    res.json({ message: "Event deleted successfully" });
  } catch (error) {
    res.status(500).json({ message: "Failed to delete event", error: error.message });
  }
});

function validateBookingDateTime(dateStr, timeStr) {
  if (!dateStr || !timeStr) {
    return "Date and time are required";
  }

  // Normalize HH:MM or HH:MM:SS
  const timeMatch = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(timeStr.trim());
  if (!timeMatch) {
    return "Time must be in HH:MM format";
  }

  const hours = Number(timeMatch[1]);
  const minutes = Number(timeMatch[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return "Invalid time value";
  }

  // Restaurant operating hours: 11:00 AM to 10:00 PM (22:00)
  const totalMinutes = hours * 60 + minutes;
  if (totalMinutes < 11 * 60 || totalMinutes > 22 * 60) {
    return "Reservations are only available between 11:00 and 22:00";
  }

  const bookingDateTime = new Date(`${dateStr}T${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00`);
  if (isNaN(bookingDateTime.getTime())) {
    return "Invalid date value";
  }

  if (bookingDateTime <= new Date()) {
    return "Booking date and time must be in the future";
  }

  return null; // valid
}

// GET reservations (Admin sees all; signed-in customer sees only their own)
app.get("/api/reservations", requireAuth, async (req, res) => {
  try {
    if (req.session.user.role === "admin") {
      const [rows] = await pool.execute(
        "SELECT * FROM reservations ORDER BY reservation_date ASC, reservation_time ASC"
      );
      return res.json(rows);
    }

    const [rows] = await pool.execute(
      "SELECT * FROM reservations WHERE user_id = ? ORDER BY reservation_date ASC, reservation_time ASC",
      [req.session.user.userId]
    );
    res.json(rows);
  } catch (error) {
    res.status(500).json({ message: "Failed to fetch reservations", error: error.message });
  }
});

// POST create a reservation (with hours, past-date, and double-booking checks)
app.post("/api/reservations", requireAuth, async (req, res) => {
  try {
    const {
      name,
      email,
      reservation_date,
      reservation_time,
      guests,
      event_type = "Standard Table",
      additional_requirements = null
    } = req.body;

    const finalName = (name ?? "").trim();
    const finalEmail = (email ?? "").trim().toLowerCase();
    const finalEventType = (event_type ?? "Standard Table").trim();
    const guestCount = parseInt(guests, 10);

    if (!finalName || !finalEmail || !reservation_date || !reservation_time) {
      return res.status(400).json({ message: "Name, email, reservation_date, and reservation_time are required" });
    }
    if (isNaN(guestCount) || guestCount < 1 || guestCount > 20) {
      return res.status(400).json({ message: "Guests must be between 1 and 20" });
    }

    const timeError = validateBookingDateTime(reservation_date, reservation_time);
    if (timeError) {
      return res.status(400).json({ message: timeError });
    }

    const [conflicts] = await pool.execute(
      `SELECT id FROM reservations
       WHERE reservation_date = ? AND reservation_time = ? AND status != 'Cancelled'`,
      [reservation_date, reservation_time]
    );
    if (conflicts.length > 0) {
      return res.status(409).json({ message: "This date and time slot is already booked" });
    }

    const sql = `
      INSERT INTO reservations
        (user_id, name, email, reservation_date, reservation_time, guests, event_type, additional_requirements, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Pending')
    `;
    const [result] = await pool.execute(sql, [
      req.session.user.userId,
      finalName,
      finalEmail,
      reservation_date,
      reservation_time,
      guestCount,
      finalEventType,
      additional_requirements
    ]);

    res.status(201).json({
      message: "Reservation created successfully",
      reservationId: result.insertId,
      status: "Pending"
    });
  } catch (error) {
    res.status(500).json({ message: "Failed to create reservation", error: error.message });
  }
});

// PUT update reservation (Owner can update details or cancel; Admin can update status/details)
app.put("/api/reservations/:id", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await pool.execute("SELECT * FROM reservations WHERE id = ?", [id]);
    const existing = rows[0];

    if (!existing) {
      return res.status(404).json({ message: "Reservation not found" });
    }

    const isAdmin = req.session.user.role === "admin";
    const isOwner = Number(existing.user_id) === Number(req.session.user.userId);
    if (!isAdmin && !isOwner) {
      return res.status(403).json({ message: "Access denied" });
    }

    const nextDate = req.body.reservation_date ?? req.body.date ?? existing.reservation_date;
    const nextTime = req.body.reservation_time ?? req.body.time ?? existing.reservation_time;
    const nextGuests = req.body.guests !== undefined ? parseInt(req.body.guests, 10) : existing.guests;
    const nextEventType = req.body.event_type ?? req.body.eventType ?? existing.event_type;

    if (isNaN(nextGuests) || nextGuests < 1 || nextGuests > 20) {
      return res.status(400).json({ message: "Guests must be between 1 and 20" });
    }

    // Customers can only set status to 'Cancelled'; Admins can set any status
    const nextStatus = isAdmin
      ? (req.body.status ?? existing.status)
      : (req.body.status === "Cancelled" ? "Cancelled" : existing.status);

    // Check double booking if date or time changed and booking isn't being cancelled
    if (nextStatus !== "Cancelled") {
      const [conflicts] = await pool.execute(
        `SELECT id FROM reservations
         WHERE reservation_date = ? AND reservation_time = ? AND status != 'Cancelled' AND id != ?`,
        [nextDate, nextTime, id]
      );
      if (conflicts.length > 0) {
        return res.status(409).json({ message: "Selected date and time slot is already booked" });
      }
    }

    await pool.execute(
      `UPDATE reservations
       SET reservation_date = ?, reservation_time = ?, guests = ?, event_type = ?, status = ?
       WHERE id = ?`,
      [nextDate, nextTime, nextGuests, nextEventType, nextStatus, id]
    );

    res.json({ message: "Reservation updated successfully", status: nextStatus });
  } catch (error) {
    res.status(500).json({ message: "Failed to update reservation", error: error.message });
  }
});

// DELETE reservation (Owner or Admin)
app.delete("/api/reservations/:id", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await pool.execute("SELECT user_id FROM reservations WHERE id = ?", [id]);
    if (!rows[0]) {
      return res.status(404).json({ message: "Reservation not found" });
    }

    const isAdmin = req.session.user.role === "admin";
    const isOwner = Number(rows[0].user_id) === Number(req.session.user.userId);
    if (!isAdmin && !isOwner) {
      return res.status(403).json({ message: "Access denied" });
    }

    await pool.execute("DELETE FROM reservations WHERE id = ?", [id]);
    res.json({ message: "Reservation deleted successfully" });
  } catch (error) {
    res.status(500).json({ message: "Failed to delete reservation", error: error.message });
  }
});

app.get("/api/admin/dashboard", requireAuth, requireAdmin, async (req, res) => {
  try {
    const [[userStats]] = await pool.execute(
      `SELECT
         COUNT(*) AS totalUsers,
         SUM(CASE WHEN role = 'admin' THEN 1 ELSE 0 END) AS adminCount,
         SUM(CASE WHEN role = 'customer' THEN 1 ELSE 0 END) AS customerCount
       FROM users`
    );

    const [[menuStats]] = await pool.execute(
      "SELECT COUNT(*) AS totalMenuItems FROM menu_items"
    );

    const [[orderStats]] = await pool.execute(
      `SELECT
         COUNT(*) AS totalOrders,
         COALESCE(SUM(total), 0) AS totalRevenue,
         SUM(CASE WHEN status = 'Preparing' THEN 1 ELSE 0 END) AS preparingOrders
       FROM orders`
    );

    const [[reservationStats]] = await pool.execute(
      `SELECT
         COUNT(*) AS totalReservations,
         SUM(CASE WHEN status = 'Pending' THEN 1 ELSE 0 END) AS pendingReservations
       FROM reservations`
    );

    const [[eventStats]] = await pool.execute(
      `SELECT
         COUNT(*) AS totalEvents,
         SUM(CASE WHEN status = 'Pending' THEN 1 ELSE 0 END) AS pendingEvents
       FROM events`
    );

    const [recentOrders] = await pool.execute(
      "SELECT id, order_code, total, fulfillment_type, status, created_at FROM orders ORDER BY created_at DESC LIMIT 5"
    );

    const [recentReservations] = await pool.execute(
      "SELECT id, name, reservation_date, reservation_time, guests, event_type, status FROM reservations ORDER BY id DESC LIMIT 5"
    );

    res.json({
      counts: {
        users: Number(userStats.totalUsers || 0),
        admins: Number(userStats.adminCount || 0),
        customers: Number(userStats.customerCount || 0),
        menuItems: Number(menuStats.totalMenuItems || 0),
        orders: Number(orderStats.totalOrders || 0),
        reservations: Number(reservationStats.totalReservations || 0),
        events: Number(eventStats.totalEvents || 0)
      },
      summary: {
        totalRevenue: Number(Number(orderStats.totalRevenue || 0).toFixed(2)),
        preparingOrders: Number(orderStats.preparingOrders || 0),
        pendingReservations: Number(reservationStats.pendingReservations || 0),
        pendingEvents: Number(eventStats.pendingEvents || 0)
      },
      recent: {
        orders: recentOrders,
        reservations: recentReservations
      }
    });
  } catch (error) {
    res.status(500).json({ message: "Failed to load admin dashboard data", error: error.message });
  }
});

// Handle incorrect URLs
app.use((req, res) => {
    res.status(404).json({ message: "API endpoint not found" });
});

// Start the server
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});