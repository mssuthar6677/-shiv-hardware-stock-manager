
require("dotenv").config({ override: true });

const express = require("express");
const cors = require("cors");
const { Pool } = require("pg");
const path = require("path");
const crypto = require("crypto");

const app = express();

app.use(cors());
app.use((req, res, next) => {
  const largeBodyRoutes = new Set([
    "/api/data/mutate",
    "/api/data/restore",
  ]);
  if (largeBodyRoutes.has(req.path)) {
    return requireAuth(req, res, () => {
      express.json({ limit: "50mb" })(req, res, next);
    });
  }
  express.json({ limit: "2mb" })(req, res, next);
});

// --------------------
// DATABASE
// --------------------

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is missing");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

// --------------------
// LOGIN CONFIGURATION
// --------------------

const LOGIN_USERNAME = process.env.LOGIN_USERNAME;
const LOGIN_PASSWORD = process.env.LOGIN_PASSWORD;
const AUTH_SECRET = process.env.AUTH_SECRET;

if (!LOGIN_USERNAME || !LOGIN_PASSWORD || !AUTH_SECRET) {
  throw new Error(
    "LOGIN_USERNAME, LOGIN_PASSWORD and AUTH_SECRET are required"
  );
}

function safeEqual(a, b) {
  const aBuf = Buffer.from(String(a));
  const bBuf = Buffer.from(String(b));

  return (
    aBuf.length === bBuf.length &&
    crypto.timingSafeEqual(aBuf, bBuf)
  );
}

function signToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString(
    "base64url"
  );

  const signature = crypto
    .createHmac("sha256", AUTH_SECRET)
    .update(body)
    .digest("base64url");

  return `${body}.${signature}`;
}

function verifyToken(token) {
  if (!token || typeof token !== "string") return null;

  const parts = token.split(".");
  if (parts.length !== 2) return null;

  const [body, signature] = parts;

  const expected = crypto
    .createHmac("sha256", AUTH_SECRET)
    .update(body)
    .digest("base64url");

  if (!safeEqual(signature, expected)) return null;

  try {
    const payload = JSON.parse(
      Buffer.from(body, "base64url").toString("utf8")
    );

    if (!payload.exp || payload.exp < Date.now()) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

// --------------------
// AUTH MIDDLEWARE
// --------------------

function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";

  if (!header.startsWith("Bearer ")) {
    return res.status(401).json({
      error: "Login required",
    });
  }

  const token = header.slice(7);
  const payload = verifyToken(token);

  if (!payload) {
    return res.status(401).json({
      error: "Session expired. Please login again.",
    });
  }

  req.user = payload;
  next();
}

// --------------------
// DATABASE INITIALIZATION
// --------------------

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_data (
      id INTEGER PRIMARY KEY,
      entries JSONB NOT NULL DEFAULT '[]',
      outs JSONB NOT NULL DEFAULT '[]',
      categories JSONB NOT NULL DEFAULT '[]',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  // Future master data fields.
  // Existing stock data is preserved.
  await pool.query(`
    ALTER TABLE app_data
    ADD COLUMN IF NOT EXISTS products JSONB
    NOT NULL DEFAULT '[]'
  `);

  await pool.query(`
    ALTER TABLE app_data
    ADD COLUMN IF NOT EXISTS suppliers JSONB
    NOT NULL DEFAULT '[]'
  `);

  await pool.query(`
    ALTER TABLE app_data
    ADD COLUMN IF NOT EXISTS units JSONB
    NOT NULL DEFAULT '["PCS","Pair","Set","Box"]'
  `);

  await pool.query(`
    INSERT INTO app_data (id)
    VALUES (1)
    ON CONFLICT (id) DO NOTHING
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_data_backups (
      id BIGSERIAL PRIMARY KEY,
      data JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

const DATA_FIELDS = [
  "entries",
  "outs",
  "categories",
  "products",
  "suppliers",
  "units",
];
const ENTITY_FIELDS = ["entries", "outs", "products"];

function storedData(row) {
  return Object.fromEntries(DATA_FIELDS.map((field) => [field, row[field] || []]));
}

function applyEntityDelta(current, delta = {}) {
  const rows = Array.isArray(current) ? [...current] : [];

  for (const removal of delta.remove || []) {
    const index = rows.findIndex((item) => {
      if (removal?.id !== undefined && item?.id !== undefined) {
        return String(item.id) === String(removal.id);
      }
      return Object.prototype.hasOwnProperty.call(removal || {}, "value") &&
        JSON.stringify(item) === JSON.stringify(removal.value);
    });
    if (index >= 0) rows.splice(index, 1);
  }

  for (const item of delta.upsert || []) {
    const index = item?.id !== undefined && item?.id !== null
      ? rows.findIndex((row) => String(row?.id) === String(item.id))
      : rows.findIndex((row) => JSON.stringify(row) === JSON.stringify(item));
    if (index >= 0) rows[index] = item;
    else rows.push(item);
  }

  return rows;
}

function applyNameDelta(current, delta = {}) {
  const names = Array.isArray(current) ? [...current] : [];
  const removed = new Set((delta.remove || []).map((item) => String(item).toLowerCase()));
  const result = names.filter((item) => !removed.has(String(item).toLowerCase()));
  const existing = new Set(result.map((item) => String(item).toLowerCase()));

  for (const item of delta.add || []) {
    const key = String(item).toLowerCase();
    if (!existing.has(key)) {
      result.push(item);
      existing.add(key);
    }
  }

  return result;
}

function validBackupData(data) {
  return Boolean(data) && DATA_FIELDS.every((field) => Array.isArray(data[field]));
}

async function updateStoredData(client, data) {
  await client.query(
    `UPDATE app_data
     SET entries = $1, outs = $2, categories = $3,
         products = $4, suppliers = $5, units = $6, updated_at = NOW()
     WHERE id = 1`,
    DATA_FIELDS.map((field) => JSON.stringify(data[field]))
  );
}

// --------------------
// HEALTH CHECK
// --------------------

// Lightweight ping (does NOT touch the database) - for free uptime monitors
app.get("/api/ping", (req, res) => {
  res.type("text").send("ok");
});

app.get("/api/health", async (req, res) => {
  try {
    await pool.query("SELECT NOW()");

    res.json({
      status: "ok",
      database: "connected",
    });
  } catch (error) {
    console.error("Health check failed:", error.message);

    res.status(500).json({
      status: "error",
      database: "disconnected",
    });
  }
});

// --------------------
// LOGIN
// --------------------

app.post("/api/login", (req, res) => {
  const { username, password } = req.body || {};

  if (
    !safeEqual(username || "", LOGIN_USERNAME) ||
    !safeEqual(password || "", LOGIN_PASSWORD)
  ) {
    return res.status(401).json({
      error: "Invalid username or password",
    });
  }

  const token = signToken({
    username: LOGIN_USERNAME,
    exp: Date.now() + 8 * 60 * 60 * 1000,
  });

  res.json({
    status: "ok",
    token,
    expiresIn: 8 * 60 * 60,
  });
});

// --------------------
// AUTH CHECK
// --------------------

app.get("/api/auth/check", requireAuth, (req, res) => {
  res.json({
    status: "ok",
    username: req.user.username,
  });
});

// --------------------
// GET SHARED DATA
// --------------------

app.get("/api/data", requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        entries,
        outs,
        categories,
        products,
        suppliers,
        units
      FROM app_data
      WHERE id = 1
    `);

    res.json(result.rows[0]);
  } catch (error) {
    console.error("Data load failed:", error.message);

    res.status(500).json({
      error: "Could not load data",
    });
  }
});

app.post("/api/data/mutate", requireAuth, async (req, res) => {
  const { changes } = req.body || {};
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) {
    return res.status(400).json({ error: "Invalid changes" });
  }

  for (const field of ENTITY_FIELDS) {
    const delta = changes[field] || {};
    if (
      !Array.isArray(delta.upsert || []) ||
      !Array.isArray(delta.remove || []) ||
      (delta.upsert || []).some((item) => !item || typeof item !== "object" || Array.isArray(item)) ||
      (delta.remove || []).some((item) => !item || typeof item !== "object" || Array.isArray(item))
    ) {
      return res.status(400).json({ error: `Invalid ${field} changes` });
    }
  }

  for (const field of DATA_FIELDS.filter((item) => !ENTITY_FIELDS.includes(item))) {
    const delta = changes[field] || {};
    if (
      !Array.isArray(delta.add || []) ||
      !Array.isArray(delta.remove || []) ||
      [...(delta.add || []), ...(delta.remove || [])].some((item) => typeof item !== "string")
    ) {
      return res.status(400).json({ error: `Invalid ${field} changes` });
    }
  }

  const hasChanges = DATA_FIELDS.some((field) => {
    const delta = changes[field] || {};
    return (delta.upsert || delta.add || []).length > 0 || (delta.remove || []).length > 0;
  });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(
      `SELECT entries, outs, categories, products, suppliers, units
       FROM app_data WHERE id = 1 FOR UPDATE`
    );
    if (!result.rows[0]) throw new Error("App data row is missing");

    const current = storedData(result.rows[0]);
    const updated = { ...current };
    for (const field of ENTITY_FIELDS) {
      updated[field] = applyEntityDelta(current[field], changes[field]);
    }
    for (const field of DATA_FIELDS.filter((item) => !ENTITY_FIELDS.includes(item))) {
      updated[field] = applyNameDelta(current[field], changes[field]);
    }

    if (hasChanges) {
      await updateStoredData(client, updated);
      // A new edit means the one-step undo for an earlier restore is no longer safe.
      await client.query("DELETE FROM app_data_backups");
    }

    await client.query("COMMIT");
    res.json({ status: "saved", data: updated });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Data update failed:", error.message);
    res.status(500).json({ error: "Could not save data" });
  } finally {
    client.release();
  }
});

app.get("/api/data/backup", requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT entries, outs, categories, products, suppliers, units
       FROM app_data WHERE id = 1`
    );
    if (!result.rows[0]) return res.status(404).json({ error: "App data not found" });

    const exportedAt = new Date().toISOString();
    const date = exportedAt.slice(0, 10);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="Shiv-Hardware-Backup-${date}.json"`);
    res.json({
      format: "shiv-hardware-stock-backup",
      version: 1,
      exportedAt,
      data: storedData(result.rows[0]),
    });
  } catch (error) {
    console.error("Backup download failed:", error.message);
    res.status(500).json({ error: "Could not create backup" });
  }
});

app.post("/api/data/restore", requireAuth, async (req, res) => {
  const { backup } = req.body || {};
  if (
    backup?.format !== "shiv-hardware-stock-backup" ||
    backup?.version !== 1 ||
    !validBackupData(backup?.data)
  ) {
    return res.status(400).json({ error: "Invalid backup file" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(
      `SELECT entries, outs, categories, products, suppliers, units
       FROM app_data WHERE id = 1 FOR UPDATE`
    );
    if (!result.rows[0]) throw new Error("App data row is missing");

    const previous = storedData(result.rows[0]);
    await client.query("DELETE FROM app_data_backups");
    await client.query(
      "INSERT INTO app_data_backups (data) VALUES ($1)",
      [JSON.stringify(previous)]
    );
    const restored = storedData(backup.data);
    await updateStoredData(client, restored);
    await client.query("COMMIT");
    res.json({ status: "restored", data: restored, undoAvailable: true });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Data restore failed:", error.message);
    res.status(500).json({ error: "Could not restore backup" });
  } finally {
    client.release();
  }
});

app.get("/api/data/restore/undo-available", requireAuth, async (req, res) => {
  try {
    const result = await pool.query("SELECT EXISTS (SELECT 1 FROM app_data_backups) AS available");
    res.json({ available: Boolean(result.rows[0]?.available) });
  } catch (error) {
    console.error("Restore status check failed:", error.message);
    res.status(500).json({ error: "Could not check restore status" });
  }
});

app.post("/api/data/restore/undo", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const currentResult = await client.query(
      `SELECT entries, outs, categories, products, suppliers, units
       FROM app_data WHERE id = 1 FOR UPDATE`
    );
    const backupResult = await client.query(
      "SELECT id, data FROM app_data_backups ORDER BY id DESC LIMIT 1 FOR UPDATE"
    );
    if (!currentResult.rows[0] || !backupResult.rows[0]) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "No restore safety copy is available" });
    }

    const previous = storedData(backupResult.rows[0].data);
    await updateStoredData(client, previous);
    await client.query("DELETE FROM app_data_backups WHERE id = $1", [backupResult.rows[0].id]);
    await client.query("COMMIT");
    res.json({ status: "restored", data: previous, undoAvailable: false });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Restore undo failed:", error.message);
    res.status(500).json({ error: "Could not undo restore" });
  } finally {
    client.release();
  }
});

// --------------------
// SAVE SHARED DATA
// --------------------

app.put("/api/data", requireAuth, async (req, res) => {
  try {
    const {
      entries,
      outs,
      categories,
      products,
      suppliers,
      units,
    } = req.body || {};

    if (
      !Array.isArray(entries) ||
      !Array.isArray(outs) ||
      !Array.isArray(categories) ||
      !Array.isArray(products) ||
      !Array.isArray(suppliers) ||
      !Array.isArray(units)
    ) {
      return res.status(400).json({
        error: "Invalid data",
      });
    }

    await pool.query(
      `UPDATE app_data
       SET entries = $1,
           outs = $2,
           categories = $3,
           products = $4,
           suppliers = $5,
           units = $6,
           updated_at = NOW()
       WHERE id = 1`,
      [
        JSON.stringify(entries),
        JSON.stringify(outs),
        JSON.stringify(categories),
        JSON.stringify(products),
        JSON.stringify(suppliers),
        JSON.stringify(units),
      ]
    );

    await pool.query("DELETE FROM app_data_backups");

    res.json({
      status: "saved",
    });
  } catch (error) {
    console.error("Data save failed:", error.message);

    res.status(500).json({
      error: "Could not save data",
    });
  }
});

// --------------------
// FRONTEND
// --------------------

const distPath = path.join(__dirname, "dist");

// Digital Asset Links - lets the Android app open without the browser address bar
app.get("/.well-known/assetlinks.json", (req, res) => {
  res.type("application/json").send(JSON.stringify([
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: {
        namespace: "android_app",
        package_name: "com.onrender.shiv_hardware_stock_manager.twa",
        sha256_cert_fingerprints: [
          "D3:F2:F8:45:35:A2:50:B6:4B:B2:36:EE:54:BC:40:29:CA:A8:0D:04:CA:71:B6:2A:92:5C:C3:D6:2E:97:82:1D"
        ]
      }
    }
  ]));
});

app.use(express.static(distPath));

app.get(/.*/, (req, res) => {
  res.sendFile(path.join(distPath, "index.html"));
});

// --------------------
// START SERVER
// --------------------

const PORT = process.env.PORT || 3000;

initDB()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
    });
  })
  .catch((error) => {
    console.error(
      "Database initialization failed:",
      error.message
    );

    process.exit(1);
  });
