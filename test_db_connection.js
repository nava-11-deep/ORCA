/**
 * ORCA | checks that Node can log in to PostgreSQL, and says what it tried.
 *   node --env-file=.env test_db_connection.js
 * Reads DATABASE_URL if set, otherwise PGHOST / PGPORT / PGUSER / PGPASSWORD / PGDATABASE.
 * Never prints the password.
 */
const { Client } = require("pg");

(async () => {
  const usingUrl = Boolean(process.env.DATABASE_URL);
  let shown;
  if (usingUrl) {
    try {
      const u = new URL(process.env.DATABASE_URL);
      shown = { source: "DATABASE_URL", host: u.hostname, port: u.port || "5432", user: decodeURIComponent(u.username),
                database: u.pathname.slice(1), passwordLength: decodeURIComponent(u.password).length };
    } catch (e) {
      console.error("DATABASE_URL is not a valid URL. Delete that line from .env and use the PG* variables instead.");
      process.exit(1);
    }
  } else {
    shown = { source: "PG* variables", host: process.env.PGHOST, port: process.env.PGPORT || "5432",
              user: process.env.PGUSER, database: process.env.PGDATABASE,
              passwordLength: (process.env.PGPASSWORD || "").length };
  }
  console.log("Trying to connect with:", shown);

  const client = new Client(usingUrl ? { connectionString: process.env.DATABASE_URL } : {});
  try {
    await client.connect();
    const r = await client.query(
      `SELECT current_user AS logged_in_as, current_database() AS database, inet_server_port() AS port,
              (SELECT count(*) FROM pg_tables WHERE schemaname = 'orca') AS orca_tables`
    );
    console.log("CONNECTED:", r.rows[0]);
    if (Number(r.rows[0].orca_tables) !== 19) {
      console.log("Note: expected 19 tables in schema orca; run 01_schema.sql on orca_db if this is 0.");
    }
  } catch (err) {
    console.error("FAILED:", err.code || "", err.message);
    if (err.code === "28P01") console.error("-> PostgreSQL rejected the user/password above (check user name, passwordLength, and port).");
    if (err.code === "3D000") console.error("-> That database does not exist; run 00_create_database.sql first.");
    if (err.code === "ECONNREFUSED") console.error("-> Nothing is listening on that host/port; check the port in pgAdmin > server Properties > Connection.");
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => {});
  }
})();
