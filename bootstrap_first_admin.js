/**
 * ORCA | one-time setup: creates the first event and its first coordinator.
 * Needed because invites can only be sent by a coordinator, so the very first one
 * has to be created by hand.
 *
 * Run from the folder that contains orca_auth.js:
 *   npm install argon2 pg
 *   DATABASE_URL="postgres://USER:PASSWORD@localhost:5432/orca_db" \
 *   EVENT_NAME="Tech Fest 2026" \
 *   ADMIN_NAME="Your Name" ADMIN_EMAIL="you@example.com" ADMIN_PASSWORD="at-least-10-chars" \
 *   node bootstrap_first_admin.js
 *
 * (Windows PowerShell: set each one first, e.g.  $env:ADMIN_EMAIL="you@example.com"  then  node bootstrap_first_admin.js)
 * Safe to run once; it refuses if that email already exists.
 */
const { Pool } = require("pg");
const auth = require("./orca_auth");

const need = (k) => {
  if (!process.env[k]) { console.error(`Missing environment variable ${k}`); process.exit(1); }
  return process.env[k];
};

(async () => {
  const pool = new Pool(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : {});
  const eventName = need("EVENT_NAME");
  const name = need("ADMIN_NAME");
  const email = need("ADMIN_EMAIL");
  const password = need("ADMIN_PASSWORD");

  try {
    const result = await auth.withTransaction(pool, async (c) => {
      const dup = await c.query("SELECT 1 FROM orca.users WHERE email = $1", [email]);
      if (dup.rows.length) throw new Error(`A user with ${email} already exists`);

      const ev = await c.query("INSERT INTO orca.events (name) VALUES ($1) RETURNING id", [eventName]);
      const userId = await auth.createUser(c, name, email, password);
      await c.query(
        "INSERT INTO orca.event_members (event_id, user_id, role) VALUES ($1, $2, 'coordinator')",
        [ev.rows[0].id, userId]
      );
      return { eventId: ev.rows[0].id, userId };
    });
    console.log("Done.");
    console.log("  event id :", result.eventId);
    console.log("  user id  :", result.userId, `(${email}, coordinator)`);
  } catch (err) {
    console.error("Failed:", err.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();
