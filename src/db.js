/**
 * ORCA | Shared PostgreSQL connection pool
 *
 * Plain parameterised SQL only. NO ORM.
 */
const { Pool } = require("pg");
const config = require("./config");
const { withTransaction } = require("./auth/orca_auth");

const pool = new Pool(config.db);

// Log pool errors without crashing unexpectedly
pool.on("error", (err) => {
  console.error("Unexpected error on idle PostgreSQL client:", err.message);
});

async function query(text, params) {
  return pool.query(text, params);
}

async function closePool() {
  await pool.end();
}

module.exports = {
  pool,
  query,
  closePool,
  withTransaction: (fn) => withTransaction(pool, fn),
};
