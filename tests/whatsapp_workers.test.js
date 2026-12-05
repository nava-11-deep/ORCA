
/** ORCA Phase 3: member-owned local WhatsApp worker API tests. */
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

describe("Phase 3: local WhatsApp worker pairing and inbound processing", () => {
  let fixture;
  let testContact;

  before(async () => {
    await cleanDatabase();
  });

  beforeEach(async () => {
    await cleanDatabase();
    fixture = await createStandardFixture();

    const contactResult = await db.query(
      `INSERT INTO orca.contacts
         (event_id, owner_id, name, college, phone, email)
       VALUES ($1, $2, 'Karthik Raman', 'Anna University',
               '+919876543210', 'karthik@example.edu')
       RETURNING id`,
      [fixture.event.id, fixture.volunteer.id]
    );

    testContact = contactResult.rows[0];
  });

  after(async () => {
    await cleanDatabase();
    await db.closePool();
  });

  async function pairWorker() {
    const cookie = getAuthCookie(fixture.volunteer);

    const codeRes = await request(app)
      .post("/api/whatsapp/pair-code")
      .set("Cookie", cookie)
      .set("X-Event-Id", fixture.event.id);

    assert.equal(codeRes.status, 201);
    assert.ok(codeRes.body.code);

    const pairRes = await request(app)
      .post("/api/worker/pair")
      .send({ code: codeRes.body.code });

    assert.equal(pairRes.status, 200);
    assert.ok(pairRes.body.token);

    return {
      token: pairRes.body.token,
      cookie,
    };
  }

  async function sendInbound(token, body, externalMessageId) {
    return request(app)
      .post("/api/worker/inbound")
      .set("Authorization", `Bearer ${token}`)
      .send({
        jid: "919876543210@s.whatsapp.net",
        phone: "919876543210",
        body,
        externalMessageId,
        messageType: "conversation",
      });
  }

  test("member pairs a local worker, sends heartbeat, and test mode blocks outbound queue", async () => {
    const { token, cookie } = await pairWorker();

    const heartbeatRes = await request(app)
      .post("/api/worker/heartbeat")
      .set("Authorization", `Bearer ${token}`)
      .send({
        status: "connected",
        phoneNumber: "919876543210",
        displayName: "ORCA Test",
      });

    assert.equal(heartbeatRes.status, 200);

    const devicesRes = await request(app)
      .get("/api/whatsapp/devices")
      .set("Cookie", cookie)
      .set("X-Event-Id", fixture.event.id);

    assert.equal(devicesRes.status, 200);
    assert.equal(devicesRes.body.devices.length, 1);
    assert.equal(devicesRes.body.devices[0].status, "connected");

    const queueRes = await request(app)
      .get("/api/worker/queue")
      .set("Authorization", `Bearer ${token}`);

    assert.equal(queueRes.status, 200);
    assert.equal(queueRes.body.blockedReason, "test_mode_enabled");
    assert.deepEqual(queueRes.body.messages, []);
  });

  test("local worker processes a normal inbound message without calling Gemini in tests", async () => {
    const { token } = await pairWorker();

    const res = await sendInbound(
      token,
      "Can you share more information about the event?",
      "worker-normal-001"
    );

    assert.equal(res.status, 200);
    assert.equal(res.body.matched, true);
    assert.equal(res.body.duplicate, false);
    assert.ok(res.body.replyId);
    assert.equal(res.body.orcaIntent, "undecided");

    const stored = await db.query(
      `SELECT channel, body, external_message_id
       FROM orca.inbound_replies WHERE id = $1`,
      [res.body.replyId]
    );

    assert.equal(stored.rows.length, 1);
    assert.equal(stored.rows[0].channel, "whatsapp");
    assert.equal(stored.rows[0].external_message_id, "worker-normal-001");
  });

  test("STOP opts the contact out and creates a do-not-contact record", async () => {
    const { token } = await pairWorker();

    const res = await sendInbound(token, "STOP", "worker-stop-001");

    assert.equal(res.status, 200);
    assert.equal(res.body.orcaIntent, "opted_out");
    assert.equal(res.body.contactCategory, "NOT_INTERESTED");

    const contactResult = await db.query(
      `SELECT is_opted_out, intent
       FROM orca.contacts WHERE id = $1`,
      [testContact.id]
    );

    assert.equal(contactResult.rows[0].is_opted_out, true);
    assert.equal(contactResult.rows[0].intent, null);

    const dncResult = await db.query(
      `SELECT * FROM orca.do_not_contact WHERE contact_id = $1`,
      [testContact.id]
    );

    assert.equal(dncResult.rows.length, 1);
  });

  test("UNSUBSCRIBE also opts the contact out", async () => {
    const { token } = await pairWorker();

    const res = await sendInbound(
      token,
      "UNSUBSCRIBE",
      "worker-unsubscribe-001"
    );

    assert.equal(res.status, 200);
    assert.equal(res.body.orcaIntent, "opted_out");

    const contactResult = await db.query(
      `SELECT is_opted_out, intent
       FROM orca.contacts WHERE id = $1`,
      [testContact.id]
    );

    assert.equal(contactResult.rows[0].is_opted_out, true);
    assert.equal(contactResult.rows[0].intent, null);
  });


  test("A worker cannot ingest a contact assigned to another event member", async () => {
    const { token } = await pairWorker();
    await db.query(
      `INSERT INTO orca.contacts (event_id, owner_id, name, phone)
       VALUES ($1, $2, 'Coordinator Contact', '+919876543299')`,
      [fixture.event.id, fixture.coordinator.id]
    );

    const res = await request(app)
      .post("/api/worker/inbound")
      .set("Authorization", `Bearer ${token}`)
      .send({
        jid: "919876543299@s.whatsapp.net",
        phone: "919876543299",
        body: "Hello ORCA",
        externalMessageId: "worker-other-owner-001",
      });

    assert.equal(res.status, 200);
    assert.equal(res.body.matched, false);
  });

  test("Worker reply acknowledgements are idempotent", async () => {
    const { token } = await pairWorker();
    const inbound = await sendInbound(token, "I have a question", "worker-reply-ack-001");
    assert.equal(inbound.status, 200);
    const device = await db.query(
      "SELECT id FROM orca.whatsapp_devices WHERE event_id = $1 AND user_id = $2",
      [fixture.event.id, fixture.volunteer.id]
    );
    const answer = await db.query(
      `INSERT INTO orca.reply_answers
       (reply_id, answered_by, body, was_auto, status, worker_device_id, worker_claimed_at, sent_at)
       VALUES ($1, $2, 'Thanks for your question', false, 'queued', $3, now(), NULL)
       RETURNING id`,
      [inbound.body.replyId, fixture.volunteer.id, device.rows[0].id]
    );

    const payload = { ok: true, providerMessageId: "provider-reply-001" };
    const first = await request(app)
      .post(`/api/worker/replies/${answer.rows[0].id}/result`)
      .set("Authorization", `Bearer ${token}`)
      .send(payload);
    const second = await request(app)
      .post(`/api/worker/replies/${answer.rows[0].id}/result`)
      .set("Authorization", `Bearer ${token}`)
      .send(payload);

    assert.equal(first.status, 200);
    assert.equal(first.body.alreadyRecorded, false);
    assert.equal(second.status, 200);
    assert.equal(second.body.alreadyRecorded, true);
    const stored = await db.query("SELECT status FROM orca.reply_answers WHERE id = $1", [answer.rows[0].id]);
    assert.equal(stored.rows[0].status, "sent");
  });

  test("duplicate external message IDs are not processed twice", async () => {
    const { token } = await pairWorker();

    const first = await sendInbound(
      token,
      "STOP",
      "worker-duplicate-001"
    );

    const second = await sendInbound(
      token,
      "STOP",
      "worker-duplicate-001"
    );

    assert.equal(first.status, 200);
    assert.equal(first.body.duplicate, false);

    assert.equal(second.status, 200);
    assert.equal(second.body.duplicate, true);
    assert.equal(second.body.replyId, first.body.replyId);

    const countResult = await db.query(
      `SELECT COUNT(*)::int AS count
       FROM orca.inbound_replies
       WHERE event_id = $1 AND external_message_id = $2`,
      [fixture.event.id, "worker-duplicate-001"]
    );

    assert.equal(countResult.rows[0].count, 1);
  });
});
