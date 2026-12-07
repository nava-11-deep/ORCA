const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const request = require("supertest");

const db = require("../src/db");
const authMiddleware = require("../src/middleware/auth");
const { errorHandler } = require("../src/middleware/errors");

const EVENT_ID = "086ab7bb-32d6-403a-a2e8-8d8c5570a706";
const OTHER_EVENT_ID = "11111111-1111-4111-8111-111111111111";
const CONTACT_ID = "02f47864-cc71-4214-9da7-e629d50435c9";
const COORD_ID = "39e01536-5040-43db-90fe-925ad785c67b";
const VOLUNTEER_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_VOLUNTEER_ID = "33333333-3333-4333-8333-333333333333";

function buildTestApp({ store, authMode = "coord", eventId = EVENT_ID, forceDbError = false, forceTriggerOverwrite = false }) {
  const app = express();
  app.use(express.json());

  // Stub auth & event middleware behavior for isolated route testing
  authMiddleware.requireAuth = (req, res, next) => {
    if (authMode === "unauthenticated") {
      return res.status(401).json({ error: { code: "UNAUTHORIZED", message: "Authentication required" } });
    }
    req.user = {
      id: authMode === "coord" ? COORD_ID : OTHER_VOLUNTEER_ID,
      name: authMode === "coord" ? "Test Coordinator" : "Other Volunteer",
      role: authMode === "coord" ? "coordinator" : "volunteer",
    };
    next();
  };
  authMiddleware.requireEvent = (req, _res, next) => {
    req.event = {
      id: eventId,
      isAdmin: authMode === "coord",
    };
    next();
  };

  // Stub db.withTransaction
  db.withTransaction = async (fn) => {
    if (forceDbError) {
      throw new Error("Simulated PostgreSQL failure");
    }
    const client = {
      query: async (sql, params) => {
        if (sql.includes("SELECT id, name, owner_id, contact_category")) {
          const [cid, eid] = params;
          const row = store.get(cid);
          if (!row || row.event_id !== eid) return { rows: [] };
          return { rows: [{ ...row }] };
        }
        if (sql.includes("UPDATE orca.contacts")) {
          const [category, isSurely, userId, cid, eid] = params;
          const row = store.get(cid);
          if (!row || row.event_id !== eid) return { rows: [] };
          const persistedCategory = forceTriggerOverwrite ? "INTERESTED" : category;
          row.contact_category = persistedCategory;
          row.surely_accepted_by = isSurely ? userId : null;
          row.surely_accepted_at = isSurely ? new Date().toISOString() : null;
          row.updated_at = new Date().toISOString();
          return {
            rows: [
              {
                id: row.id,
                name: row.name,
                contact_category: row.contact_category,
                surely_accepted_by: row.surely_accepted_by,
                surely_accepted_at: row.surely_accepted_at,
                updated_at: row.updated_at,
              },
            ],
          };
        }
        if (sql.includes("INSERT INTO orca.activity_log")) {
          return { rows: [] };
        }
        return { rows: [] };
      },
    };
    return fn(client);
  };

  // Load router fresh
  delete require.cache[require.resolve("../src/routes/contacts_actions")];
  const contactsActionsRouter = require("../src/routes/contacts_actions");
  app.use("/api", contactsActionsRouter);
  app.use(errorHandler);
  return app;
}

test("PATCH /api/contacts/:id/category transitions and audit fields", async () => {
  const store = new Map([
    [
      CONTACT_ID,
      {
        id: CONTACT_ID,
        event_id: EVENT_ID,
        name: "Test Participant",
        owner_id: VOLUNTEER_ID,
        contact_category: "NO_REPLY",
        surely_accepted_by: null,
        surely_accepted_at: null,
      },
    ],
  ]);

  const app = buildTestApp({ store, authMode: "coord" });

  // 1. NO_REPLY -> SURELY_ACCEPTED
  let res = await request(app).patch(`/api/contacts/${CONTACT_ID}/category`).send({ category: "SURELY_ACCEPTED" });
  assert.equal(res.status, 200);
  assert.equal(res.body.contact.contact_category, "SURELY_ACCEPTED");
  assert.equal(res.body.contact.surely_accepted_by, COORD_ID);
  assert.ok(res.body.contact.surely_accepted_at);

  // 2. SURELY_ACCEPTED -> INTERESTED (clears audit fields)
  res = await request(app).patch(`/api/contacts/${CONTACT_ID}/category`).send({ category: "INTERESTED" });
  assert.equal(res.status, 200);
  assert.equal(res.body.contact.contact_category, "INTERESTED");
  assert.equal(res.body.contact.surely_accepted_by, null);
  assert.equal(res.body.contact.surely_accepted_at, null);

  // 3. INTERESTED -> SURELY_ACCEPTED
  res = await request(app).patch(`/api/contacts/${CONTACT_ID}/category`).send({ category: "SURELY_ACCEPTED" });
  assert.equal(res.status, 200);
  assert.equal(res.body.contact.contact_category, "SURELY_ACCEPTED");
  assert.equal(res.body.contact.surely_accepted_by, COORD_ID);

  // 4. SURELY_ACCEPTED -> NO_REPLY (clears audit fields)
  res = await request(app).patch(`/api/contacts/${CONTACT_ID}/category`).send({ category: "NO_REPLY" });
  assert.equal(res.status, 200);
  assert.equal(res.body.contact.contact_category, "NO_REPLY");
  assert.equal(res.body.contact.surely_accepted_by, null);
  assert.equal(res.body.contact.surely_accepted_at, null);
});

test("PATCH /api/contacts/:id/category rejects invalid inputs, wrong event, unauthenticated, and unauthorized", async () => {
  const store = new Map([
    [
      CONTACT_ID,
      {
        id: CONTACT_ID,
        event_id: EVENT_ID,
        name: "Test Participant",
        owner_id: VOLUNTEER_ID,
        contact_category: "NO_REPLY",
      },
    ],
  ]);

  // Invalid category
  let app = buildTestApp({ store, authMode: "coord" });
  let res = await request(app).patch(`/api/contacts/${CONTACT_ID}/category`).send({ category: "INVALID_CAT" });
  assert.equal(res.status, 400);

  // Invalid contact UUID
  res = await request(app).patch("/api/contacts/not-a-uuid/category").send({ category: "SURELY_ACCEPTED" });
  assert.equal(res.status, 404);

  // Wrong event ID
  app = buildTestApp({ store, authMode: "coord", eventId: OTHER_EVENT_ID });
  res = await request(app).patch(`/api/contacts/${CONTACT_ID}/category`).send({ category: "SURELY_ACCEPTED" });
  assert.equal(res.status, 404);

  // Unauthenticated
  app = buildTestApp({ store, authMode: "unauthenticated" });
  res = await request(app).patch(`/api/contacts/${CONTACT_ID}/category`).send({ category: "SURELY_ACCEPTED" });
  assert.equal(res.status, 401);

  // Unauthorized volunteer (not owner)
  app = buildTestApp({ store, authMode: "volunteer" });
  res = await request(app).patch(`/api/contacts/${CONTACT_ID}/category`).send({ category: "SURELY_ACCEPTED" });
  assert.equal(res.status, 403);

  // Database error
  app = buildTestApp({ store, authMode: "coord", forceDbError: true });
  res = await request(app).patch(`/api/contacts/${CONTACT_ID}/category`).send({ category: "SURELY_ACCEPTED" });
  assert.equal(res.status, 500);

  // Trigger overwrite detection
  app = buildTestApp({ store, authMode: "coord", forceTriggerOverwrite: true });
  res = await request(app).patch(`/api/contacts/${CONTACT_ID}/category`).send({ category: "SURELY_ACCEPTED" });
  assert.equal(res.status, 500);
});
