// Copies all app data from OLD database to NEW database (one-time).
// Usage (after `npm install`):
//   OLD_DATABASE_URL="postgres://..." NEW_DATABASE_URL="postgres://..." node migrate-db.cjs
// Windows PowerShell:
//   $env:OLD_DATABASE_URL="postgres://..."; $env:NEW_DATABASE_URL="postgres://..."; node migrate-db.cjs
const { Pool } = require("pg");

const oldUrl = process.env.OLD_DATABASE_URL;
const newUrl = process.env.NEW_DATABASE_URL;
if (!oldUrl || !newUrl) {
  console.error("Set OLD_DATABASE_URL and NEW_DATABASE_URL first.");
  process.exit(1);
}

const ssl = { rejectUnauthorized: false };
const oldPool = new Pool({ connectionString: oldUrl, ssl });
const newPool = new Pool({ connectionString: newUrl, ssl });

(async () => {
  const { rows } = await oldPool.query("SELECT * FROM app_data WHERE id = 1");
  if (!rows.length) throw new Error("Old database has no data row (app_data id=1).");
  const d = rows[0];

  await newPool.query(`
    CREATE TABLE IF NOT EXISTS app_data (
      id INTEGER PRIMARY KEY,
      entries JSONB NOT NULL DEFAULT '[]',
      outs JSONB NOT NULL DEFAULT '[]',
      categories JSONB NOT NULL DEFAULT '[]',
      products JSONB NOT NULL DEFAULT '[]',
      suppliers JSONB NOT NULL DEFAULT '[]',
      units JSONB NOT NULL DEFAULT '["PCS","Pair","Set","Box"]',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);

  const j = (v, fallback) => JSON.stringify(v ?? fallback);
  await newPool.query(
    `INSERT INTO app_data (id, entries, outs, categories, products, suppliers, units, updated_at)
     VALUES (1, $1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (id) DO UPDATE SET
       entries = EXCLUDED.entries, outs = EXCLUDED.outs, categories = EXCLUDED.categories,
       products = EXCLUDED.products, suppliers = EXCLUDED.suppliers, units = EXCLUDED.units,
       updated_at = NOW()`,
    [
      j(d.entries, []), j(d.outs, []), j(d.categories, []),
      j(d.products, []), j(d.suppliers, []), j(d.units, ["PCS", "Pair", "Set", "Box"]),
    ]
  );

  console.log("Done. entries:", (d.entries || []).length, "| outs:", (d.outs || []).length,
    "| products:", (d.products || []).length);
  await oldPool.end();
  await newPool.end();
})().catch((e) => { console.error("Migration failed:", e.message); process.exit(1); });
