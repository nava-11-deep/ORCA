/**
 * ORCA | Idempotent Additive Schema Migrator
 *
 * Ensures migrations 04 through 09 are applied safely on startup
 * on any connected PostgreSQL database (orca_db, orca_test, or Neon).
 */
const fs = require("fs");
const path = require("path");

const MIGRATION_FILES = [
  path.join(__dirname, "..", "..", "04_ai_whatsapp_schema.sql"),
  path.join(__dirname, "..", "..", "05_local_whatsapp_workers.sql"),
  path.join(__dirname, "..", "..", "06_auth_token_version.sql"),
  path.join(__dirname, "..", "..", "07_campaign_pause_and_privacy.sql"),
  path.join(__dirname, "..", "..", "08_whatsapp_delivery_receipts.sql"),
  path.join(__dirname, "..", "..", "09_rebuild_roles_allocation_statuses_media.sql"),
  path.join(__dirname, "..", "..", "10_bugfixes_review_rulebook_statuses.sql"),
  path.join(__dirname, "..", "..", "11_rulebook_pdf_and_worker_media.sql"),
];

/**
 * Executes a SQL migration file cleanly, running any leading `ALTER TYPE ... ADD VALUE`
 * statements outside a multi-statement/explicit transaction block before `BEGIN;`.
 */
async function executeMigrationSql(queryable, sql) {
  const beginIdx = sql.search(/^\s*BEGIN\s*;/im);
  if (beginIdx === -1) {
    return queryable.query(sql);
  }

  const preamble = sql.slice(0, beginIdx).trim();
  const body = sql.slice(beginIdx).trim();

  if (preamble) {
    // Strip single-line comments and extract standalone ALTER TYPE ...; statements first
    const lines = preamble.split(/\r?\n/);
    let restLines = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (/^ALTER\s+TYPE\b.*;\s*$/i.test(trimmed)) {
        if (restLines.length) {
          const chunk = restLines.join("\n").trim();
          if (chunk && chunk.replace(/--.*$/gm, "").trim()) {
            await queryable.query(chunk);
          }
          restLines = [];
        }
        await queryable.query(trimmed);
      } else {
        restLines.push(line);
      }
    }
    const leftover = restLines.join("\n").trim();
    if (leftover && leftover.replace(/--.*$/gm, "").trim()) {
      await queryable.query(leftover);
    }
  }

  if (body) {
    await queryable.query(body);
  }
}

async function ensureAiSchema(queryable) {
  for (const migrationFile of MIGRATION_FILES) {
    if (!fs.existsSync(migrationFile)) {
      throw new Error(`Migration file not found at ${migrationFile}`);
    }
    const sql = fs.readFileSync(migrationFile, "utf8");
    await executeMigrationSql(queryable, sql);
  }
}

module.exports = { ensureAiSchema, executeMigrationSql, MIGRATION_FILES };
