/**
 * ORCA | Phase 8 Tests: Analytics Views & Volunteer Isolation
 */
const { test, describe, before, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const app = require("../src/app");
const db = require("../src/db");
const {
  cleanDatabase,
  createTestUser,
  addEventMember,
  createStandardFixture,
  getAuthCookie,
} = require("./helpers");

describe("Phase 8: Views & Analytics", () => {
  let fixture;
  let volunteer2;
  let v1Contact, v2Contact;

  before(async () => {
    await cleanDatabase();
  });

  beforeEach(async () => {
    await cleanDatabase();
    fixture = await createStandardFixture();

    // Create second volunteer
    volunteer2 = await createTestUser({
      name: "Second Volunteer",
      email: "volunteer2@example.com",
    });
    await addEventMember(fixture.event.id, volunteer2.id, "volunteer");

    // Contact 1 owned by volunteer 1
    const c1 = await db.query(
      `INSERT INTO orca.contacts (event_id, owner_id, name, college, phone, email, intent)
       VALUES ($1, $2, 'Contact of V1', 'IIT Madras', '+919876543210', 'v1@college.edu', 'interested')
       RETURNING id, name`,
      [fixture.event.id, fixture.volunteer.id]
    );
    v1Contact = c1.rows[0];

    // Contact 2 owned by volunteer 2
    const c2 = await db.query(
      `INSERT INTO orca.contacts (event_id, owner_id, name, college, phone, email, intent)
       VALUES ($1, $2, 'Contact of V2', 'NIT Trichy', '+919876543211', 'v2@college.edu', 'question')
       RETURNING id, name`,
      [fixture.event.id, volunteer2.id]
    );
    v2Contact = c2.rows[0];

    // Inbound reply for contact 1
    const r1 = await db.query(
      `INSERT INTO orca.inbound_replies (event_id, contact_id, channel, body)
       VALUES ($1, $2, 'whatsapp', 'Yes I am interested')
       RETURNING id`,
      [fixture.event.id, v1Contact.id]
    );
    await db.query(
      `INSERT INTO orca.reply_classifications (reply_id, intent, confidence, source)
       VALUES ($1, 'interested', 95, 'orca')`,
      [r1.rows[0].id]
    );

    // Inbound reply for contact 2
    const r2 = await db.query(
      `INSERT INTO orca.inbound_replies (event_id, contact_id, channel, body)
       VALUES ($1, $2, 'email', 'Where is the venue?')
       RETURNING id`,
      [fixture.event.id, v2Contact.id]
    );
    await db.query(
      `INSERT INTO orca.reply_classifications (reply_id, intent, confidence, source, topic)
       VALUES ($1, 'question', 90, 'orca', 'venue')`,
      [r2.rows[0].id]
    );
  });

  after(async () => {
    await cleanDatabase();
    await db.closePool();
  });

  test("Volunteer isolation on contacts: Volunteer 1 only sees their own contacts", async () => {
    const v1Cookie = getAuthCookie(fixture.volunteer);

    const res = await request(app)
      .get("/api/contacts")
      .set("Cookie", v1Cookie)
      .set("X-Event-Id", fixture.event.id);

    assert.equal(res.status, 200);
    assert.equal(res.body.contacts.length, 1);
    assert.equal(res.body.contacts[0].name, "Contact of V1");
  });

  test("Coordinator whole-event view on contacts: sees contacts from all volunteers", async () => {
    const coordCookie = getAuthCookie(fixture.coordinator);

    const res = await request(app)
      .get("/api/contacts")
      .set("Cookie", coordCookie)
      .set("X-Event-Id", fixture.event.id);

    assert.equal(res.status, 200);
    assert.equal(res.body.contacts.length, 2);
    const names = res.body.contacts.map((c) => c.name);
    assert.ok(names.includes("Contact of V1"));
    assert.ok(names.includes("Contact of V2"));
  });

  test("Volunteer isolation on inbox: Volunteer 1 only sees replies from their own contacts", async () => {
    const v1Cookie = getAuthCookie(fixture.volunteer);

    const res = await request(app)
      .get("/api/inbox")
      .set("Cookie", v1Cookie)
      .set("X-Event-Id", fixture.event.id);

    assert.equal(res.status, 200);
    assert.equal(res.body.replies.length, 1);
    assert.equal(res.body.replies[0].name, "Contact of V1");
    assert.equal(res.body.replies[0].body, "Yes I am interested");
  });

  test("Dashboard: Volunteer view vs Coordinator team aggregation from owner_stats", async () => {
    const v1Cookie = getAuthCookie(fixture.volunteer);
    const coordCookie = getAuthCookie(fixture.coordinator);

    // Volunteer dashboard
    const v1Res = await request(app)
      .get("/api/dashboard")
      .set("Cookie", v1Cookie)
      .set("X-Event-Id", fixture.event.id);

    assert.equal(v1Res.status, 200);
    assert.equal(v1Res.body.scope, "mine");
    assert.equal(v1Res.body.stats.contacts, 1);
    assert.equal(v1Res.body.stats.interested, 1);
    assert.equal(v1Res.body.stats.questions, 0);

    // Coordinator dashboard with scope=team
    const coordRes = await request(app)
      .get("/api/dashboard?scope=team")
      .set("Cookie", coordCookie)
      .set("X-Event-Id", fixture.event.id);

    assert.equal(coordRes.status, 200);
    assert.equal(coordRes.body.scope, "team");
    assert.equal(coordRes.body.stats.contacts, 2);
    assert.equal(coordRes.body.stats.interested, 1);
    assert.equal(coordRes.body.stats.questions, 1);
    assert.equal(coordRes.body.teamBreakdown.length, 2);
  });

  test("Contact detail and history timeline", async () => {
    const v1Cookie = getAuthCookie(fixture.volunteer);

    const res = await request(app)
      .get(`/api/contacts/${v1Contact.id}`)
      .set("Cookie", v1Cookie)
      .set("X-Event-Id", fixture.event.id);

    assert.equal(res.status, 200);
    assert.equal(res.body.contact.name, "Contact of V1");
    assert.ok(Array.isArray(res.body.timeline));
    assert.ok(res.body.timeline.some((t) => t.category === "reply"));
  });

  test("Activity log filters by category", async () => {
    const v1Cookie = getAuthCookie(fixture.volunteer);

    const res = await request(app)
      .get("/api/activity-log?category=All")
      .set("Cookie", v1Cookie)
      .set("X-Event-Id", fixture.event.id);

    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.activities));
  });
});
