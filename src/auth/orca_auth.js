/**
 * ORCA | password hashing and one-time tokens (Node backend)
 *
 * Install:  npm install argon2 pg
 *
 * What goes into the database:
 *   users.password_hash              <- hashPassword(...)  (argon2id string, includes its own salt)
 *   invites.token_hash               <- hashToken(token)   (sha256 hex of a random token)
 *   password_reset_tokens.token_hash <- hashToken(token)
 *
 * The plain password and the plain token are NEVER stored. The plain token is only sent to the
 * person (in the email link).
 *
 * `client` below is a node-postgres client (pool.connect()). These functions do not start or
 * commit transactions; wrap each request in BEGIN / COMMIT yourself (see the example at the bottom).
 */
const argon2 = require("argon2");
const crypto = require("crypto");

const MIN_PASSWORD_LENGTH = 10;

// argon2id with the library's current safe defaults. Do not lower these to "make it faster".
const ARGON_OPTIONS = { type: argon2.argon2id };

async function hashPassword(password) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  return argon2.hash(password, ARGON_OPTIONS);
}

/** true only if the password matches. Never throws on a wrong password. */
async function verifyPassword(storedHash, password) {
  try {
    return await argon2.verify(storedHash, password);
  } catch (_err) {
    return false; // malformed hash or mismatch
  }
}

/** After a successful login, if true, store hashPassword(password) again. */
function needsRehash(storedHash) {
  return argon2.needsRehash(storedHash, ARGON_OPTIONS);
}

// ---------------------------------------------------------------- one-time tokens
/** Random URL-safe token (256 bits). Put THIS in the email link. */
function newToken() {
  return crypto.randomBytes(32).toString("base64url");
}

/** sha256 hex of the token. Store THIS in the database, not the token. */
function hashToken(token) {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

// ---------------------------------------------------------------- database helpers
async function createUser(client, name, email, password) {
  const { rows } = await client.query(
    "INSERT INTO orca.users (name, email, password_hash) VALUES ($1, $2, $3) RETURNING id",
    [name, email, await hashPassword(password)]
  );
  return rows[0].id;
}

// hash used only to burn the same time for unknown emails, so response time
// doesn't reveal which emails have accounts
let dummyHashPromise = null;
function dummyHash() {
  if (!dummyHashPromise) dummyHashPromise = argon2.hash("not-a-real-password-just-for-timing", ARGON_OPTIONS);
  return dummyHashPromise;
}

/** Returns the user id if email+password are right, else null. */
async function login(client, email, password) {
  const { rows } = await client.query(
    "SELECT id, password_hash FROM orca.users WHERE email = $1 AND is_active",
    [email]
  );
  if (rows.length === 0) {
    await verifyPassword(await dummyHash(), password);
    return null;
  }
  const { id, password_hash: stored } = rows[0];
  if (!(await verifyPassword(stored, password))) return null;
  if (needsRehash(stored)) {
    await client.query("UPDATE orca.users SET password_hash = $1 WHERE id = $2", [
      await hashPassword(password),
      id,
    ]);
  }
  return id;
}

/**
 * Creates a reset token. Returns the PLAIN token to email, or null if there is no such user.
 * The screen should always say "If an account exists..." either way, so never tell the
 * browser whether the email exists.
 */
async function startPasswordReset(client, email) {
  const user = await client.query("SELECT id FROM orca.users WHERE email = $1 AND is_active", [email]);
  if (user.rows.length === 0) return null;
  const token = newToken();
  await client.query(
    `INSERT INTO orca.password_reset_tokens (user_id, token_hash, expires_at)
     VALUES ($1, $2, now() + interval '1 hour')`,
    [user.rows[0].id, hashToken(token)]
  );
  return token;
}

async function finishPasswordReset(client, token, newPassword) {
  // hash first so a too-short password does not burn the one-time token
  const newHash = await hashPassword(newPassword);
  const { rows } = await client.query(
    `UPDATE orca.password_reset_tokens SET used_at = now()
      WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
    RETURNING user_id`,
    [hashToken(token)]
  );
  if (rows.length === 0) return false;
  await client.query(
  `UPDATE orca.users
   SET password_hash = $1,
       token_version = token_version + 1
   WHERE id = $2`,
  [newHash, rows[0].user_id]
);
  return true;
}

/** Returns the PLAIN invite token to put in the invite email. Valid for 7 days. */
async function createInvite(client, eventId, email, role, invitedBy) {
  const token = newToken();
  await client.query(
    `INSERT INTO orca.invites (event_id, email, role, token_hash, invited_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + interval '7 days')`,
    [eventId, email, role, hashToken(token), invitedBy]
  );
  return token;
}

/** Creates the account (or reuses it) and adds the person to the event. Returns user id or null. */
async function acceptInvite(client, token, name, password) {
  const inv = await client.query(
    `UPDATE orca.invites SET accepted_at = now()
      WHERE token_hash = $1 AND accepted_at IS NULL AND expires_at > now()
    RETURNING event_id, email, role`,
    [hashToken(token)]
  );
  if (inv.rows.length === 0) return null;
  const { event_id: eventId, email, role } = inv.rows[0];

  const existing = await client.query("SELECT id FROM orca.users WHERE email = $1", [email]);
  const userId = existing.rows.length ? existing.rows[0].id : await createUser(client, name, email, password);

  await client.query(
    `INSERT INTO orca.event_members (event_id, user_id, role) VALUES ($1, $2, $3)
     ON CONFLICT (event_id, user_id) DO NOTHING`,
    [eventId, userId, role]
  );
  return userId;
}

/**
 * Example: run any of the functions above inside one transaction.
 *
 *   const { Pool } = require("pg");
 *   const pool = new Pool({ connectionString: process.env.DATABASE_URL });
 *   const userId = await withTransaction(pool, (c) => login(c, email, password));
 */
async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  hashPassword, verifyPassword, needsRehash,
  newToken, hashToken,
  createUser, login,
  startPasswordReset, finishPasswordReset,
  createInvite, acceptInvite,
  withTransaction,
};
