import pg from "pg";
import crypto from "crypto";

const { Pool } = pg;

// --------------------
// DATABASE (Serverless singleton pool)
// --------------------

let pool = null;
let dbInitPromise = null;

function getPool() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is missing");
  }
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 10000,
    });
  }
  return pool;
}

async function initDB() {
  const db = getPool();

  await db.query(`
    CREATE TABLE IF NOT EXISTS app_data (
      id INTEGER PRIMARY KEY,
      entries JSONB NOT NULL DEFAULT '[]',
      outs JSONB NOT NULL DEFAULT '[]',
      categories JSONB NOT NULL DEFAULT '[]',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  // Safe migrations: existing stock data is preserved.
  await db.query(`
    ALTER TABLE app_data
    ADD COLUMN IF NOT EXISTS products JSONB
    NOT NULL DEFAULT '[]'
  `);

  await db.query(`
    ALTER TABLE app_data
    ADD COLUMN IF NOT EXISTS suppliers JSONB
    NOT NULL DEFAULT '[]'
  `);

  await db.query(`
    ALTER TABLE app_data
    ADD COLUMN IF NOT EXISTS units JSONB
    NOT NULL DEFAULT '["PCS","Pair","Set","Box"]'
  `);

  await db.query(`
    INSERT INTO app_data (id)
    VALUES (1)
    ON CONFLICT (id) DO NOTHING
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS app_data_backups (
      id BIGSERIAL PRIMARY KEY,
      data JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

function ensureDB() {
  if (!dbInitPromise) {
    dbInitPromise = initDB().catch((err) => {
      dbInitPromise = null;
      throw err;
    });
  }
  return dbInitPromise;
}

// --------------------
// AUTH HELPERS
// --------------------

function getAuthConfig() {
  const LOGIN_USERNAME = process.env.LOGIN_USERNAME;
  const LOGIN_PASSWORD = process.env.LOGIN_PASSWORD;
  const AUTH_SECRET = process.env.AUTH_SECRET;

  if (!LOGIN_USERNAME || !LOGIN_PASSWORD || !AUTH_SECRET) {
    throw new Error(
      "LOGIN_USERNAME, LOGIN_PASSWORD and AUTH_SECRET are required"
    );
  }
  const STAFF_USERNAME = process.env.STAFF_USERNAME || "";
  const STAFF_PASSWORD = process.env.STAFF_PASSWORD || "";
  return { LOGIN_USERNAME, LOGIN_PASSWORD, AUTH_SECRET, STAFF_USERNAME, STAFF_PASSWORD };
}

function safeEqual(a, b) {
  const aBuf = Buffer.from(String(a));
  const bBuf = Buffer.from(String(b));
  return aBuf.length === bBuf.length && crypto.timingSafeEqual(aBuf, bBuf);
}

function signToken(payload, secret) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto
    .createHmac("sha256", secret)
    .update(body)
    .digest("base64url");
  return `${body}.${signature}`;
}

function verifyToken(token, secret) {
  if (!token || typeof token !== "string") return null;

  const parts = token.split(".");
  if (parts.length !== 2) return null;

  const [body, signature] = parts;
  const expected = crypto
    .createHmac("sha256", secret)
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

function authenticate(req) {
  const { AUTH_SECRET } = getAuthConfig();
  const header = req.headers?.authorization || "";

  if (!header.startsWith("Bearer ")) {
    return { ok: false, status: 401, error: "Login required" };
  }

  const token = header.slice(7);
  const payload = verifyToken(token, AUTH_SECRET);

  if (!payload) {
    return {
      ok: false,
      status: 401,
      error: "Session expired. Please login again.",
    };
  }

  return { ok: true, user: payload };
}

// --------------------
// REQUEST & RESPONSE HELPERS
// --------------------

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
}

function sendJson(res, statusCode, data) {
  setCors(res);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(data));
}

function sendText(res, statusCode, text) {
  setCors(res);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end(text);
}

async function readJsonBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "string") {
      return req.body ? JSON.parse(req.body) : {};
    }
    if (Buffer.isBuffer(req.body)) {
      const s = req.body.toString("utf8");
      return s ? JSON.parse(s) : {};
    }
    if (typeof req.body === "object") {
      return req.body;
    }
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function normalizeRoute(reqUrl) {
  let p = String(reqUrl || "/").split("?")[0];
  p = p.replace(/^\/api(?=\/|$)/, "");
  if (!p.startsWith("/")) p = "/" + p;
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

// --------------------
// DATA HELPERS (identical to server.cjs)
// --------------------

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
  return Object.fromEntries(
    DATA_FIELDS.map((field) => [field, row[field] || []])
  );
}

function applyEntityDelta(current, delta = {}) {
  const rows = Array.isArray(current) ? [...current] : [];

  for (const removal of delta.remove || []) {
    const index = rows.findIndex((item) => {
      if (removal?.id !== undefined && item?.id !== undefined) {
        return String(item.id) === String(removal.id);
      }
      return (
        Object.prototype.hasOwnProperty.call(removal || {}, "value") &&
        JSON.stringify(item) === JSON.stringify(removal.value)
      );
    });
    if (index >= 0) rows.splice(index, 1);
  }

  for (const item of delta.upsert || []) {
    const index =
      item?.id !== undefined && item?.id !== null
        ? rows.findIndex((row) => String(row?.id) === String(item.id))
        : rows.findIndex(
            (row) => JSON.stringify(row) === JSON.stringify(item)
          );
    if (index >= 0) rows[index] = item;
    else rows.push(item);
  }

  return rows;
}

function applyNameDelta(current, delta = {}) {
  const names = Array.isArray(current) ? [...current] : [];
  const removed = new Set(
    (delta.remove || []).map((item) => String(item).toLowerCase())
  );
  const result = names.filter(
    (item) => !removed.has(String(item).toLowerCase())
  );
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
  return (
    Boolean(data) && DATA_FIELDS.every((field) => Array.isArray(data[field]))
  );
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
// MAIN VERCEL HANDLER
// --------------------

export default async function handler(req, res) {
  const method = (req.method || "GET").toUpperCase();
  const route = normalizeRoute(req.url);

  if (method === "OPTIONS") {
    setCors(res);
    res.statusCode = 204;
    return res.end();
  }

  // Lightweight ping (does NOT touch the database)
  if (method === "GET" && route === "/ping") {
    return sendText(res, 200, "ok");
  }

  // Health check
  if (method === "GET" && route === "/health") {
    try {
      await ensureDB();
      await getPool().query("SELECT NOW()");
      return sendJson(res, 200, { status: "ok", database: "connected" });
    } catch (error) {
      console.error("Health check failed:", error.message);
      return sendJson(res, 500, { status: "error", database: "disconnected" });
    }
  }

  // Login
  if (method === "POST" && route === "/login") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      return sendJson(res, 400, { error: "Invalid JSON body" });
    }

    let authConfig;
    try {
      authConfig = getAuthConfig();
    } catch (error) {
      console.error("Auth config error:", error.message);
      return sendJson(res, 500, { error: "Server auth configuration error" });
    }

    const { LOGIN_USERNAME, LOGIN_PASSWORD, AUTH_SECRET, STAFF_USERNAME, STAFF_PASSWORD } = authConfig;
    const { username, password } = body || {};
    const u = username || "";
    const p = password || "";

    let role = null;
    let resolvedUser = null;

    if (safeEqual(u, LOGIN_USERNAME) && safeEqual(p, LOGIN_PASSWORD)) {
      role = "owner";
      resolvedUser = LOGIN_USERNAME;
    } else if (
      STAFF_USERNAME &&
      STAFF_PASSWORD &&
      safeEqual(u, STAFF_USERNAME) &&
      safeEqual(p, STAFF_PASSWORD)
    ) {
      role = "staff";
      resolvedUser = STAFF_USERNAME;
    }

    if (!role) {
      return sendJson(res, 401, { error: "Invalid username or password" });
    }

    const token = signToken(
      {
        username: resolvedUser,
        role,
        exp: Date.now() + 8 * 60 * 60 * 1000,
      },
      AUTH_SECRET
    );

    return sendJson(res, 200, {
      status: "ok",
      token,
      role,
      expiresIn: 8 * 60 * 60,
    });
  }

  // All routes below require authentication
  let auth;
  try {
    auth = authenticate(req);
  } catch (error) {
    console.error("Auth config error:", error.message);
    return sendJson(res, 500, { error: "Server auth configuration error" });
  }
  if (!auth.ok) {
    return sendJson(res, auth.status, { error: auth.error });
  }

  // Auth check
  if (method === "GET" && route === "/auth/check") {
    return sendJson(res, 200, {
      status: "ok",
      username: auth.user.username,
      role: auth.user.role || "owner",
    });
  }

  // Ensure DB is initialized for all data routes
  try {
    await ensureDB();
  } catch (error) {
    console.error("Database initialization failed:", error.message);
    return sendJson(res, 500, { error: "Database connection failed" });
  }

  const db = getPool();

  // GET /api/data
  if (method === "GET" && route === "/data") {
    try {
      const result = await db.query(`
        SELECT entries, outs, categories, products, suppliers, units
        FROM app_data
        WHERE id = 1
      `);
      return sendJson(res, 200, result.rows[0]);
    } catch (error) {
      console.error("Data load failed:", error.message);
      return sendJson(res, 500, { error: "Could not load data" });
    }
  }

  // POST /api/data/mutate
  if (method === "POST" && route === "/data/mutate") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      return sendJson(res, 400, { error: "Invalid JSON body" });
    }

    const { changes } = body || {};
    if (!changes || typeof changes !== "object" || Array.isArray(changes)) {
      return sendJson(res, 400, { error: "Invalid changes" });
    }

    const isStaff = (auth.user.role || "owner") === "staff";
    if (isStaff) {
      const blockedEntity = ["entries", "products"].some((f) => {
        const d = changes[f] || {};
        return (d.upsert || []).length > 0 || (d.remove || []).length > 0;
      });
      const blockedNames = ["categories", "suppliers", "units"].some((f) => {
        const d = changes[f] || {};
        return (d.add || []).length > 0 || (d.remove || []).length > 0;
      });
      const blockedOutDelete = ((changes.outs || {}).remove || []).length > 0;
      if (blockedEntity || blockedNames || blockedOutDelete) {
        return sendJson(res, 403, { error: "Staff sirf Stock Out entry kar sakte hain." });
      }
    }

    for (const field of ENTITY_FIELDS) {
      const delta = changes[field] || {};
      if (
        !Array.isArray(delta.upsert || []) ||
        !Array.isArray(delta.remove || []) ||
        (delta.upsert || []).some(
          (item) => !item || typeof item !== "object" || Array.isArray(item)
        ) ||
        (delta.remove || []).some(
          (item) => !item || typeof item !== "object" || Array.isArray(item)
        )
      ) {
        return sendJson(res, 400, { error: `Invalid ${field} changes` });
      }
    }

    for (const field of DATA_FIELDS.filter(
      (item) => !ENTITY_FIELDS.includes(item)
    )) {
      const delta = changes[field] || {};
      if (
        !Array.isArray(delta.add || []) ||
        !Array.isArray(delta.remove || []) ||
        [...(delta.add || []), ...(delta.remove || [])].some(
          (item) => typeof item !== "string"
        )
      ) {
        return sendJson(res, 400, { error: `Invalid ${field} changes` });
      }
    }

    const hasChanges = DATA_FIELDS.some((field) => {
      const delta = changes[field] || {};
      return (
        (delta.upsert || delta.add || []).length > 0 ||
        (delta.remove || []).length > 0
      );
    });

    const client = await db.connect();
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
      for (const field of DATA_FIELDS.filter(
        (item) => !ENTITY_FIELDS.includes(item)
      )) {
        updated[field] = applyNameDelta(current[field], changes[field]);
      }

      if (hasChanges) {
        await updateStoredData(client, updated);
        await client.query("DELETE FROM app_data_backups");
      }

      await client.query("COMMIT");
      return sendJson(res, 200, { status: "saved", data: updated });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("Data update failed:", error.message);
      return sendJson(res, 500, { error: "Could not save data" });
    } finally {
      client.release();
    }
  }

  // GET /api/data/backup
  if (method === "GET" && route === "/data/backup") {
    if ((auth.user.role || "owner") === "staff") return sendJson(res, 403, { error: "Owner access required" });
    try {
      const result = await db.query(
        `SELECT entries, outs, categories, products, suppliers, units
         FROM app_data WHERE id = 1`
      );
      if (!result.rows[0]) {
        return sendJson(res, 404, { error: "App data not found" });
      }

      const exportedAt = new Date().toISOString();
      const date = exportedAt.slice(0, 10);
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="Shiv-Hardware-Backup-${date}.json"`
      );
      return sendJson(res, 200, {
        format: "shiv-hardware-stock-backup",
        version: 1,
        exportedAt,
        data: storedData(result.rows[0]),
      });
    } catch (error) {
      console.error("Backup download failed:", error.message);
      return sendJson(res, 500, { error: "Could not create backup" });
    }
  }

  // POST /api/data/restore
  if (method === "POST" && route === "/data/restore") {
    if ((auth.user.role || "owner") === "staff") return sendJson(res, 403, { error: "Owner access required" });
    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      return sendJson(res, 400, { error: "Invalid JSON body" });
    }

    const { backup } = body || {};
    if (
      backup?.format !== "shiv-hardware-stock-backup" ||
      backup?.version !== 1 ||
      !validBackupData(backup?.data)
    ) {
      return sendJson(res, 400, { error: "Invalid backup file" });
    }

    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `SELECT entries, outs, categories, products, suppliers, units
         FROM app_data WHERE id = 1 FOR UPDATE`
      );
      if (!result.rows[0]) throw new Error("App data row is missing");

      const previous = storedData(result.rows[0]);
      await client.query("DELETE FROM app_data_backups");
      await client.query("INSERT INTO app_data_backups (data) VALUES ($1)", [
        JSON.stringify(previous),
      ]);
      const restored = storedData(backup.data);
      await updateStoredData(client, restored);
      await client.query("COMMIT");
      return sendJson(res, 200, {
        status: "restored",
        data: restored,
        undoAvailable: true,
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("Data restore failed:", error.message);
      return sendJson(res, 500, { error: "Could not restore backup" });
    } finally {
      client.release();
    }
  }

  // GET /api/data/restore/undo-available
  if (method === "GET" && route === "/data/restore/undo-available") {
    if ((auth.user.role || "owner") === "staff") return sendJson(res, 403, { error: "Owner access required" });
    try {
      const result = await db.query(
        "SELECT EXISTS (SELECT 1 FROM app_data_backups) AS available"
      );
      return sendJson(res, 200, {
        available: Boolean(result.rows[0]?.available),
      });
    } catch (error) {
      console.error("Restore status check failed:", error.message);
      return sendJson(res, 500, { error: "Could not check restore status" });
    }
  }

  // POST /api/data/restore/undo
  if (method === "POST" && route === "/data/restore/undo") {
    if ((auth.user.role || "owner") === "staff") return sendJson(res, 403, { error: "Owner access required" });
    const client = await db.connect();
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
        return sendJson(res, 404, {
          error: "No restore safety copy is available",
        });
      }

      const previous = storedData(backupResult.rows[0].data);
      await updateStoredData(client, previous);
      await client.query("DELETE FROM app_data_backups WHERE id = $1", [
        backupResult.rows[0].id,
      ]);
      await client.query("COMMIT");
      return sendJson(res, 200, {
        status: "restored",
        data: previous,
        undoAvailable: false,
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("Restore undo failed:", error.message);
      return sendJson(res, 500, { error: "Could not undo restore" });
    } finally {
      client.release();
    }
  }

  // PUT /api/data
  if (method === "PUT" && route === "/data") {
    if ((auth.user.role || "owner") === "staff") return sendJson(res, 403, { error: "Owner access required" });
    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      return sendJson(res, 400, { error: "Invalid JSON body" });
    }

    const { entries, outs, categories, products, suppliers, units } =
      body || {};

    if (
      !Array.isArray(entries) ||
      !Array.isArray(outs) ||
      !Array.isArray(categories) ||
      !Array.isArray(products) ||
      !Array.isArray(suppliers) ||
      !Array.isArray(units)
    ) {
      return sendJson(res, 400, { error: "Invalid data" });
    }

    try {
      await db.query(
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
      await db.query("DELETE FROM app_data_backups");
      return sendJson(res, 200, { status: "saved" });
    } catch (error) {
      console.error("Data save failed:", error.message);
      return sendJson(res, 500, { error: "Could not save data" });
    }
  }

  return sendJson(res, 404, { error: "Not found" });
}
