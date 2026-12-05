/**
 * ORCA | HTTP Server entrypoint
 *
 * Waits for database connectivity and required additive migrations before
 * accepting traffic. This prevents Render health checks racing startup work.
 */
const app = require("./app");
const config = require("./config");
const db = require("./db");
const { ensureAiSchema } = require("./db/ensureAiSchema");
const { syncAllToGoogleSheets } = require("./services/aiWhatsappBot");

let server;
let shuttingDown = false;

async function startServer() {
  await db.query("SELECT 1 AS healthy");
  await ensureAiSchema(db);

  server = app.listen(config.port, () => {
    console.log(`ORCA backend listening on port ${config.port} (${config.env} mode)`);
  });

  // One-way reporting mirror: PostgreSQL -> Google Sheets (non-blocking, failure isolated).
  if (config.sheets.serviceAccountJson && config.sheets.spreadsheetId) {
    let syncRunning = false;
    const runSheetSync = async () => {
      if (syncRunning || shuttingDown) return;
      syncRunning = true;
      try {
        const result = await syncAllToGoogleSheets({ dbPool: db });
        if (result.synced) {
          console.log(
            `[sheets] Synced TEAM MEMBERS (${result.teamRows}) and ${result.participantRows} event participants`
          );
        }
      } catch (error) {
        console.error("[sheets] Scheduled sync failed:", error.message);
      } finally {
        syncRunning = false;
      }
    };
    const initialSync = setTimeout(runSheetSync, 30000);
    initialSync.unref();
    const syncTimer = setInterval(runSheetSync, 5 * 60 * 1000);
    syncTimer.unref();
  }
  return server;
}

async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}. Shutting down gracefully...`);

  const forceExit = setTimeout(() => {
    console.error("Graceful shutdown timeout exceeded. Forcing exit.");
    process.exit(1);
  }, 10000);
  forceExit.unref();

  try {
    if (server) {
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      console.log("HTTP server closed.");
    }
    await db.closePool();
    console.log("Database connection pool closed.");
    clearTimeout(forceExit);
    process.exit(0);
  } catch (err) {
    console.error("Error during graceful shutdown:", err);
    clearTimeout(forceExit);
    process.exit(1);
  }
}

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err);
  process.exit(1);
});

startServer().catch(async (err) => {
  console.error("[startup] ORCA could not start:", err.message);
  try {
    await db.closePool();
  } catch (closeErr) {
    console.error("[startup] Database pool cleanup failed:", closeErr.message);
  }
  process.exit(1);
});
