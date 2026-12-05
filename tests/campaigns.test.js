/**
 * ORCA | Campaign queue tests
 * Campaign creation queues WhatsApp messages; only the member's local bot may send them.
 */
const { test, describe, before, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const app = require("../src/app");
const db = require("../src/db");
const {
  cleanDatabase,
  createStandardFixture,
  getAuthCookie,
} = require("./helpers");

describe("WhatsApp campaign queue", () => {
  let fixture;
  let contact1, contact2, optedContact, excludedContact;
  let allSmartGroup;

  before(async () => { await cleanDatabase(); });

  beforeEach(async () => {
    await cleanDatabase();
    fixture = await createStandardFixture();
    const grpRes = await db.query(
      "SELECT id FROM orca.groups WHERE event_id = $1 AND kind = 'smart' AND rule_key = 'all'",
      [fixture.event.id]
    );
    allSmartGroup = grpRes.rows[0];

    const c1 = await db.query(
      `INSERT INTO orca.contacts (event_id, owner_id, name, college, phone, email)
       VALUES ($1, $2, 'Rahul Sharma', 'IIT Madras', '+919876543210', 'rahul@example.edu') RETURNING id, name`,
      [fixture.event.id, fixture.volunteer.id]
    );
    contact1 = c1.rows[0];
    const c2 = await db.query(
      `INSERT INTO orca.contacts (event_id, owner_id, name, college, phone, email)
       VALUES ($1, $2, 'Priya Nair', 'NIT Trichy', '+919876543211', 'priya@example.edu') RETURNING id, name`,
      [fixture.event.id, fixture.volunteer.id]
    );
    contact2 = c2.rows[0];
    const cOpt = await db.query(
      `INSERT INTO orca.contacts (event_id, owner_id, name, college, phone, email, is_opted_out)
       VALUES ($1, $2, 'Opted Contact', 'SRM', '+919876543212', 'opted@example.edu', true) RETURNING id, name`,
      [fixture.event.id, fixture.volunteer.id]
    );
    optedContact = cOpt.rows[0];
    const cExcl = await db.query(
      `INSERT INTO orca.contacts (event_id, owner_id, name, college, phone, email, is_excluded)
       VALUES ($1, $2, 'Excluded Contact', 'VIT', '+919876543213', 'excluded@example.edu', true) RETURNING id, name`,
      [fixture.event.id, fixture.volunteer.id]
    );
    excludedContact = cExcl.rows[0];
  });

  after(async () => {
    await cleanDatabase();
    await db.closePool();
  });

  test("Audience preview excludes opted-out and excluded contacts", async () => {
    const res = await request(app)
      .post("/api/campaigns/preview-audience")
      .set("Cookie", getAuthCookie(fixture.volunteer))
      .set("X-Event-Id", fixture.event.id)
      .send({ audienceType: "group", audienceGroupId: allSmartGroup.id, channel: "whatsapp" });

    assert.equal(res.status, 200);
    assert.equal(res.body.total, 4);
    assert.equal(res.body.optedOutCount, 1);
    assert.equal(res.body.excludedCount, 1);
    assert.equal(res.body.reachableCount, 2);
    const names = res.body.reachableContacts.map((c) => c.name);
    assert.ok(names.includes("Rahul Sharma"));
    assert.ok(names.includes("Priya Nair"));
    assert.ok(!names.includes("Opted Contact"));
    assert.ok(!names.includes("Excluded Contact"));
  });

  test("Campaign creation queues WhatsApp messages without claiming delivery", async () => {
    const res = await request(app)
      .post("/api/campaigns")
      .set("Cookie", getAuthCookie(fixture.volunteer))
      .set("X-Event-Id", fixture.event.id)
      .send({
        name: "Round 1 Outreach",
        channel: "whatsapp",
        bodyTemplate: "Hi {{Name}}, join us at {{EventName}}!",
        audienceType: "group",
        audienceGroupId: allSmartGroup.id,
      });

    assert.equal(res.status, 201);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.campaign.name, "Round 1 Outreach");
    assert.equal(res.body.campaign.status, "sending");
    assert.equal(res.body.campaign.reachableCount, 2);
    assert.equal(res.body.campaign.deliveredCount, 0);
    assert.equal(res.body.campaign.queuedCount, 2);

    const msgRes = await db.query(
      "SELECT id, status, channel FROM orca.campaign_messages WHERE campaign_id = $1",
      [res.body.campaign.id]
    );
    assert.equal(msgRes.rows.length, 2);
    assert.ok(msgRes.rows.every((m) => m.status === "queued" && m.channel === "whatsapp"));
  });

  test("Retry and contact correction re-queue messages instead of simulating delivery", async () => {
    const cookie = getAuthCookie(fixture.volunteer);
    const createRes = await request(app)
      .post("/api/campaigns")
      .set("Cookie", cookie)
      .set("X-Event-Id", fixture.event.id)
      .send({
        name: "Retry Queue Test",
        channel: "whatsapp",
        bodyTemplate: "Hello {{Name}}",
        audienceType: "group",
        audienceGroupId: allSmartGroup.id,
      });
    assert.equal(createRes.status, 201);
    const campaignId = createRes.body.campaign.id;

    const messageRes = await db.query(
      "SELECT id FROM orca.campaign_messages WHERE campaign_id = $1 AND contact_id = $2",
      [campaignId, contact1.id]
    );
    const messageId = messageRes.rows[0].id;
    await db.query(
      "UPDATE orca.campaign_messages SET status = 'failed', failure_reason = 'Temporary failure' WHERE id = $1",
      [messageId]
    );

    const retryRes = await request(app)
      .post(`/api/campaigns/${campaignId}/retry`)
      .set("Cookie", cookie)
      .set("X-Event-Id", fixture.event.id);
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.body.retriedCount, 1);
    assert.equal(retryRes.body.deliveredCount, 0);

    let statusRes = await db.query("SELECT status FROM orca.campaign_messages WHERE id = $1", [messageId]);
    assert.equal(statusRes.rows[0].status, "queued");

    await db.query(
      "UPDATE orca.campaign_messages SET status = 'failed', failure_reason = 'Invalid phone' WHERE id = $1",
      [messageId]
    );
    const fixRes = await request(app)
      .patch(`/api/contacts/${contact1.id}`)
      .set("Cookie", cookie)
      .set("X-Event-Id", fixture.event.id)
      .send({ phone: "+919876543299" });
    assert.equal(fixRes.status, 200);
    statusRes = await db.query("SELECT status FROM orca.campaign_messages WHERE id = $1", [messageId]);
    assert.equal(statusRes.rows[0].status, "queued");
  });


  test("Volunteers cannot see coordinator campaigns when they have no campaigns of their own", async () => {
    await db.query(
      `INSERT INTO orca.campaigns
       (event_id, created_by, name, channel, body_template, audience_type, status)
       VALUES ($1, $2, 'Coordinator draft', 'whatsapp', 'Hello', 'group', 'draft')`,
      [fixture.event.id, fixture.coordinator.id]
    );

    const res = await request(app)
      .get("/api/campaigns")
      .set("Cookie", getAuthCookie(fixture.volunteer))
      .set("X-Event-Id", fixture.event.id);

    assert.equal(res.status, 200);
    assert.deepEqual(res.body.campaigns, []);
  });

  test("Campaign pause and resume are persisted in PostgreSQL", async () => {
    const cookie = getAuthCookie(fixture.volunteer);
    const createRes = await request(app)
      .post("/api/campaigns")
      .set("Cookie", cookie)
      .set("X-Event-Id", fixture.event.id)
      .send({
        name: "Pause persistence test",
        channel: "whatsapp",
        bodyTemplate: "Hello {{Name}}",
        audienceType: "group",
        audienceGroupId: allSmartGroup.id,
      });
    assert.equal(createRes.status, 201);
    const campaignId = createRes.body.campaign.id;

    const pauseRes = await request(app)
      .patch(`/api/campaigns/${campaignId}/status`)
      .set("Cookie", cookie)
      .set("X-Event-Id", fixture.event.id)
      .send({ status: "paused" });
    assert.equal(pauseRes.status, 200);
    const paused = await db.query("SELECT status FROM orca.campaigns WHERE id = $1", [campaignId]);
    assert.equal(paused.rows[0].status, "paused");

    const resumeRes = await request(app)
      .patch(`/api/campaigns/${campaignId}/status`)
      .set("Cookie", cookie)
      .set("X-Event-Id", fixture.event.id)
      .send({ status: "sending" });
    assert.equal(resumeRes.status, 200);
    const resumed = await db.query("SELECT status FROM orca.campaigns WHERE id = $1", [campaignId]);
    assert.equal(resumed.rows[0].status, "sending");
  });

  test("Email and combined channels are rejected", async () => {
    const res = await request(app)
      .post("/api/campaigns")
      .set("Cookie", getAuthCookie(fixture.volunteer))
      .set("X-Event-Id", fixture.event.id)
      .send({
        name: "Email should not be accepted",
        channel: "email",
        subject: "Not supported",
        bodyTemplate: "Hello",
        audienceType: "group",
        audienceGroupId: allSmartGroup.id,
      });
    assert.equal(res.status, 400);
  });
});
