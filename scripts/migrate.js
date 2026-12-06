/**
 * ORCA | Safe Database Migration Runner (Local PostgreSQL & Neon Production)
 *
 * Applies 01_schema.sql if orca.users does not exist yet, then applies
 * idempotent migrations 04 through 09 in order. Never drops existing data.
 */
const fs = require("fs");
const path = require("path");
const { Client } = require("pg");
const { executeMigrationSql } = require("../src/db/ensureAiSchema");

const SCHEMA_FILES = [
  "01_schema.sql",
  "04_ai_whatsapp_schema.sql",
  "05_local_whatsapp_workers.sql",
  "06_auth_token_version.sql",
  "07_campaign_pause_and_privacy.sql",
  "08_whatsapp_delivery_receipts.sql",
  "09_rebuild_roles_allocation_statuses_media.sql",
  "10_bugfixes_review_rulebook_statuses.sql",
  "11_rulebook_pdf_and_worker_media.sql",
];

async function runMigrations() {
  const databaseUrl = process.env.DATABASE_URL;
  const isProd = process.env.NODE_ENV === "production";
  const wantsSsl =
    process.env.PGSSLMODE === "require" ||
    process.env.PGSSLMODE === "verify-full" ||
    /sslmode=require|neon\.tech/i.test(databaseUrl || "") ||
    (isProd && process.env.PGSSLMODE !== "disable");

  const clientConfig = databaseUrl
    ? { connectionString: databaseUrl }
    : {
        host: process.env.PGHOST || "127.0.0.1",
        port: process.env.PGPORT ? Number(process.env.PGPORT) : 5432,
        user: process.env.PGUSER || "postgres",
        password: process.env.PGPASSWORD || "",
        database: process.env.PGDATABASE || "orca_db",
      };

  if (wantsSsl) {
    clientConfig.ssl = {
      rejectUnauthorized: process.env.PGSSL_REJECT_UNAUTHORIZED !== "false",
    };
  }

  const client = new Client({
    ...clientConfig,
    connectionTimeoutMillis: 15000,
  });

  console.log("Connecting to PostgreSQL for ORCA migrations...");
  await client.connect();

  try {
    const baseSchema = await client.query("SELECT to_regclass('orca.users') IS NOT NULL AS installed");
    const baseSchemaInstalled = Boolean(baseSchema.rows[0]?.installed);

    for (const file of SCHEMA_FILES) {
      if (file === "01_schema.sql" && baseSchemaInstalled) {
        console.log("Base schema (orca.users) already exists; skipping 01_schema.sql.");
        continue;
      }
      const filePath = path.join(__dirname, "..", file);
      if (!fs.existsSync(filePath)) {
        throw new Error(`Migration file missing: ${file}`);
      }
      console.log(`Applying ${file}...`);
      const sql = fs.readFileSync(filePath, "utf8");
      await executeMigrationSql(client, sql);
    }

    const result = await client.query(
      "SELECT count(*)::int AS table_count FROM pg_tables WHERE schemaname = 'orca'"
    );
    console.log(`Migrations complete. Schema tables: ${result.rows[0].table_count}`);
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  runMigrations()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("Migration failed:", err.message);
      process.exit(1);
    });
}

module.exports = { runMigrations };
