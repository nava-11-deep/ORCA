/**
 * ORCA | Health check route
 *
 * Checks database connectivity and returns service status.
 */
const express = require("express");
const router = express.Router();
const db = require("../db");

router.get("/health", async (_req, res, next) => {
  try {
    const result = await db.query("SELECT 1 AS healthy, current_database() AS db;");
    return res.status(200).json({
      status: "ok",
      database: "connected",
      details: {
        databaseName: result.rows[0].db,
      },
    });
  } catch (err) {
    return res.status(503).json({
      error: {
        code: "DATABASE_UNAVAILABLE",
        message: "Database connection failed",
      },
    });
  }
});

module.exports = router;
