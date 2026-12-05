/**
 * ORCA | Test fixtures and helpers
 *
 * Runs exclusively against orca_test. Never touches orca_db.
 */
const jwt = require("jsonwebtoken");
const supertest = require("supertest");

// These tests TRUNCATE application tables. Require an explicitly isolated DB.
let configuredDatabase = process.env.PGDATABASE || "";
if (!configuredDatabase && process.env.DATABASE_URL) {
  try {
    configuredDatabase = new URL(process.env.DATABASE_URL).pathname.replace(/^\/+/, "").split("/")[0];
  } catch (_) {
    configuredDatabase = "";
  }
}
if (configuredDatabase !== "orca_test") {
  console.error("FATAL SAFETY CHECK: Tests can only run against a dedicated database named 'orca_test'. Set DATABASE_URL or PGDATABASE in .env.test accordingly.");
  process.exit(1);
}

const db = require("../src/db");
const config = require("../src/config");
const auth = require("../src/auth/orca_auth");

/**
 * Truncates user data between test runs to maintain isolation.
 */
async function cleanDatabase() {
  await db.query(`
    TRUNCATE TABLE
      orca.reply_answers,
      orca.reply_classifications,
      orca.inbound_replies,
      orca.campaign_attachments,
      orca.campaign_messages,
      orca.campaigns,
      orca.attachments,
      orca.participant_allocations,
      orca.group_members,
      orca.groups,
      orca.import_issues,
      orca.import_batches,
      orca.contacts,
      orca.faqs,
      orca.do_not_contact,
      orca.sheet_sync_runs,
      orca.whatsapp_devices,
      orca.activity_log,
      orca.event_members,
      orca.invites,
      orca.password_reset_tokens,
      orca.events,
      orca.users
    CASCADE;
  `);
}

/**
 * Creates a user with hashed password.
 */
async function createTestUser({
  name = "Test User",
  email = "test@example.com",
  password = "password1234",
  role = "volunteer",
  mustChangePassword = false,
  isActive = true,
} = {}) {
  const hash = await auth.hashPassword(password);
  const res = await db.query(
    `INSERT INTO orca.users (name, email, password_hash, role, must_change_password, is_active)
     VALUES ($1, $2, $3, $4::orca.user_role, $5, $6)
     RETURNING id, name, email, role, must_change_password, is_active, token_version`,
    [name, email, hash, String(role).toLowerCase(), mustChangePassword, isActive]
  );
  return { ...res.rows[0], password };
}

/**
 * Creates an event.
 */
async function createTestEvent({
  name = "Tech Fest 2026",
  testMode = true,
} = {}) {
  const res = await db.query(
    "INSERT INTO orca.events (name, test_mode) VALUES ($1, $2) RETURNING id, name, test_mode",
    [name, testMode]
  );
  return res.rows[0];
}

/**
 * Associates a user with an event and assigns a role.
 */
async function addEventMember(eventId, userId, role = "volunteer") {
  await db.query(
    "INSERT INTO orca.event_members (event_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT (event_id, user_id) DO UPDATE SET role = EXCLUDED.role",
    [eventId, userId, role]
  );
}

/**
 * Generates a valid signed JWT session token for a user.
 */
function signToken(user, expiresIn = config.jwt.expiresIn) {
  return jwt.sign(
    {
      sub: user.id,
      name: user.name,
      email: user.email,
      ver: Number.isInteger(user.token_version) ? user.token_version : 0,
    },
    config.jwt.secret,
    { expiresIn }
  );
}

/**
 * Returns cookie string for supertest .set('Cookie', ...)
 */
function getAuthCookie(user, expiresIn) {
  const token = signToken(user, expiresIn);
  return `${config.cookie.name}=${token}; Path=/; HttpOnly; SameSite=Lax`;
}

/**
 * Creates an authenticated supertest agent for a given user.
 */
function getAuthAgent(app, user) {
  const agent = supertest.agent(app);
  const cookie = getAuthCookie(user);
  agent.set("Cookie", cookie);
  return agent;
}

/**
 * Sets up a standard fixture:
 * - 1 event
 * - 1 coordinator user
 * - 1 volunteer user
 * - 1 outsider user (not in the event)
 */
async function createStandardFixture() {
  const event = await createTestEvent({ name: "Annual Tech Symposium" });

  const coordinator = await createTestUser({
    name: "Meera Pillai",
    email: "meera@example.com",
    password: "password1234",
  });
  await addEventMember(event.id, coordinator.id, "coordinator");

  const volunteer = await createTestUser({
    name: "Advaith Reddy",
    email: "advaith@example.com",
    password: "password1234",
  });
  await addEventMember(event.id, volunteer.id, "volunteer");

  const outsider = await createTestUser({
    name: "Outsider User",
    email: "outsider@example.com",
    password: "password1234",
  });

  return { event, coordinator, volunteer, outsider };
}

module.exports = {
  cleanDatabase,
  createTestUser,
  createTestEvent,
  addEventMember,
  signToken,
  getAuthCookie,
  getAuthAgent,
  createStandardFixture,
};
