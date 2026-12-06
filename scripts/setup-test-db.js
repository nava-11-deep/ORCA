/**
 * ORCA | Safe test database schema setup
 *
 * Connects ONLY to the database named orca_test.
 * Does not drop or recreate databases.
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

async function setupTestDb() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required.");
  }

  const parsedUrl = new URL(databaseUrl);
  const databaseName = parsedUrl.pathname.replace(/^\/+/, "");
  if (databaseName !== "orca_test") {
    throw new Error(`Safety check failed. Expected orca_test, received ${databaseName}.`);
  }

  const client = new Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 15000,
  });

  console.log("Connecting to isolated ORCA test database...");
  await client.connect();

  try {
    const baseSchema = await client.query("SELECT to_regclass('orca.users') IS NOT NULL AS installed");
    const baseSchemaInstalled = Boolean(baseSchema.rows[0]?.installed);

    for (const file of SCHEMA_FILES) {
      if (file === "01_schema.sql" && baseSchemaInstalled) {
        console.log("Base schema already exists; skipping 01_schema.sql.");
        continue;
      }
      const filePath = path.join(__dirname, "..", file);
      if (!fs.existsSync(filePath)) {
        throw new Error(`Required schema file missing: ${file}`);
      }
      console.log(`Applying ${file}...`);
      const sql = fs.readFileSync(filePath, "utf8");
      await executeMigrationSql(client, sql);
    }

    const result = await client.query(`
      SELECT count(*) AS table_count
      FROM pg_tables
      WHERE schemaname = 'orca'
    `);
    console.log(`Test database setup complete. Tables: ${result.rows[0].table_count}`);
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  setupTestDb()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error("Test DB setup failed:", error.message);
      process.exit(1);
    });
}

module.exports = { setupTestDb };
