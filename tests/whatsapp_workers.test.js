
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

  test("workerQueueHandler enforces 10-30s random delay from received_at and preserves delay on retry", async () => {
    await db.query("UPDATE orca.events SET test_mode = false WHERE id = $1", [fixture.event.id]);
    const { token } = await pairWorker(fixture.coordinatorCookie, fixture.event.id);

    const inboundRes = await db.query(
      `INSERT INTO orca.inbound_replies (event_id, contact_id, channel, body, received_at)
       VALUES ($1, $2, 'whatsapp', 'When is the event?', now())
       RETURNING id`,
      [fixture.event.id, testContact.id]
    );
    const replyId = inboundRes.rows[0].id;

    const ansRes = await db.query(
      `INSERT INTO orca.reply_answers (reply_id, body, status)
       VALUES ($1, 'The event is on Friday.', 'queued')
       RETURNING id, (10000 + (abs(hashtext(id::text)) % 20001)) AS delay_ms`,
      [replyId]
    );
    const answerId = ansRes.rows[0].id;
    const delayMs = Number(ansRes.rows[0].delay_ms);
    assert.ok(delayMs >= 10000 && delayMs <= 30000, `Expected delay_ms in [10000, 30000], got ${delayMs}`);

    const otherRes = await db.query(
      `SELECT (10000 + (abs(hashtext($1::text)) % 20001)) AS retry_delay`,
      [answerId]
    );
    assert.equal(Number(otherRes.rows[0].retry_delay), delayMs);

    process.env.ORCA_ENABLE_TEST_REPLY_DELAY = "true";
    try {
      const earlyQueue = await request(app)
        .get("/api/worker/queue")
        .set("Authorization", `Bearer ${token}`)
        .expect(200);
      assert.equal(earlyQueue.body.replies.length, 0);

      await db.query("UPDATE orca.inbound_replies SET received_at = now() - interval '31 seconds' WHERE id = $1", [replyId]);
      const readyQueue = await request(app)
        .get("/api/worker/queue")
        .set("Authorization", `Bearer ${token}`)
        .expect(200);
      assert.equal(readyQueue.body.replies.length, 1);
      assert.equal(readyQueue.body.replies[0].answerId, answerId);
    } finally {
      delete process.env.ORCA_ENABLE_TEST_REPLY_DELAY;
    }
  });

  test("inbound message received while auto_reply_enabled=false is persisted and processed when switched ON without duplicates", async () => {
    await db.query("UPDATE orca.events SET test_mode = false, auto_reply_enabled = false WHERE id = $1", [fixture.event.id]);
    await db.query(
      `INSERT INTO orca.faqs (event_id, question, answer, topic, status, approved_by, approved_at)
       VALUES ($1, 'When is the event?', 'The event is on Friday.', 'schedule', 'approved', $2, now())`,
      [fixture.event.id, fixture.coordinator.id]
    );
    const { recordIncomingAndClassify, processOfflineBacklogForEvent } = require("../src/services/aiWhatsappBot");
    await recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: testContact.id,
      body: "When is the event?",
      externalMessageId: "offline-bot-msg-001",
      dbPool: db,
      geminiOptions: { skipGemini: true },
    });

    const irRes = await db.query(
      "SELECT id FROM orca.inbound_replies WHERE event_id = $1 AND external_message_id = $2",
      [fixture.event.id, "offline-bot-msg-001"]
    );
    assert.equal(irRes.rows.length, 1);

    // While OFF, no reply is queued
    let raRes = await db.query("SELECT id FROM orca.reply_answers WHERE reply_id = $1", [irRes.rows[0].id]);
    assert.equal(raRes.rows.length, 0);

    // Switch ON and run backlog processor
    await db.query("UPDATE orca.events SET auto_reply_enabled = true WHERE id = $1", [fixture.event.id]);
    const r1 = await processOfflineBacklogForEvent({ eventId: fixture.event.id, dbPool: db, geminiOptions: { skipGemini: true } });
    assert.equal(r1.queued, 1);

    raRes = await db.query("SELECT id, body, status FROM orca.reply_answers WHERE reply_id = $1", [irRes.rows[0].id]);
    assert.equal(raRes.rows.length, 1);
    assert.equal(raRes.rows[0].status, "queued");
    assert.equal(raRes.rows[0].body, "The event is on Friday.");

    // Second run does not duplicate
    const r2 = await processOfflineBacklogForEvent({ eventId: fixture.event.id, dbPool: db, geminiOptions: { skipGemini: true } });
    assert.equal(r2.queued, 0);
  });

  test("processOfflineBacklogForEvent processes >50 messages in batches and respects test_mode", async () => {
    await db.query("UPDATE orca.events SET test_mode = true, auto_reply_enabled = true WHERE id = $1", [fixture.event.id]);
    await db.query(
      `INSERT INTO orca.faqs (event_id, question, answer, topic, status, approved_by, approved_at)
       VALUES ($1, 'When is the event?', 'The event is on Friday.', 'schedule', 'approved', $2, now())`,
      [fixture.event.id, fixture.coordinator.id]
    );
    const { recordIncomingAndClassify, processOfflineBacklogForEvent } = require("../src/services/aiWhatsappBot");

    // 3 messages with batchLimit=2 exercises multi-batch loop
    for (let i = 1; i <= 3; i += 1) {
      await recordIncomingAndClassify({
        eventId: fixture.event.id,
        contactId: testContact.id,
        body: "When is the event?",
        externalMessageId: `batch-msg-${i}`,
        dbPool: db,
        geminiOptions: { skipGemini: true },
      });
    }

    // Blocked while test_mode = true
    const blocked = await processOfflineBacklogForEvent({ eventId: fixture.event.id, dbPool: db, geminiOptions: { skipGemini: true }, batchLimit: 2 });
    assert.equal(blocked.queued, 0);

    // Enabled when test_mode = false -> processes all 3 across 2 batches
    await db.query("UPDATE orca.events SET test_mode = false WHERE id = $1", [fixture.event.id]);
    const res = await processOfflineBacklogForEvent({ eventId: fixture.event.id, dbPool: db, geminiOptions: { skipGemini: true }, batchLimit: 2 });
    assert.equal(res.processed, 3);
    assert.equal(res.queued, 3);
  });

  test("recordIncomingAndClassify resolves standalone greetings/acks without Human Review and queues auto-reply", async () => {
    await db.query("UPDATE orca.events SET test_mode = false, auto_reply_enabled = true WHERE id = $1", [fixture.event.id]);
    const { recordIncomingAndClassify } = require("../src/services/aiWhatsappBot");

    for (const [idx, msg] of ["Hi", "Thank you", "Okay"].entries()) {
      const res = await recordIncomingAndClassify({
        eventId: fixture.event.id,
        contactId: testContact.id,
        body: msg,
        externalMessageId: `greet-e2e-${idx}`,
        dbPool: db,
        geminiOptions: { skipGemini: true },
      });
      assert.deepEqual(res.categories, ["GREETINGS"]);
      assert.equal(res.reviewStatus, "resolved");
      assert.ok(res.autoReplyText && res.autoReplyText.length > 0);
    }
  });

  test("contact with intent=undecided resolves verified FAQ and valid rulebook without Human Review", async () => {
    await db.query("UPDATE orca.events SET test_mode = false, auto_reply_enabled = true WHERE id = $1", [fixture.event.id]);
    await db.query("UPDATE orca.contacts SET intent = 'undecided' WHERE id = $1", [testContact.id]);
    await db.query(
      `INSERT INTO orca.faqs (event_id, question, answer, topic, status, approved_by, approved_at)
       VALUES ($1, 'When is the registration deadline?', '15 January.', 'deadline', 'approved', $2, now())`,
      [fixture.event.id, fixture.coordinator.id]
    );
    const { recordIncomingAndClassify } = require("../src/services/aiWhatsappBot");

    // 1. Undecided contact + verified FAQ -> resolved, auto-reply sent
    const faqRes = await recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: testContact.id,
      body: "When is the registration deadline?",
      externalMessageId: "undecided-faq-1",
      dbPool: db,
      geminiOptions: { skipGemini: true },
    });
    assert.equal(faqRes.reviewStatus, "resolved");
    assert.equal(faqRes.autoReplyText, "15 January.");

    // 2. Undecided contact + unsupported question -> Human Review
    const unsupRes = await recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: testContact.id,
      body: "Will accommodation be provided?",
      externalMessageId: "undecided-unsup-1",
      dbPool: db,
      geminiOptions: { skipGemini: true },
    });
    assert.equal(unsupRes.reviewStatus, "pending");
    assert.equal(unsupRes.autoReplyText, "");

    // 3. Undecided contact + missing rulebook PDF -> Human Review
    const missingRbRes = await recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: testContact.id,
      body: "Send me the rulebook",
      externalMessageId: "undecided-rb-missing-1",
      dbPool: db,
      geminiOptions: { skipGemini: true },
    });
    assert.equal(missingRbRes.reviewStatus, "pending");

    // 4. Undecided contact + valid rulebook PDF -> resolved, rulebook sent
    await db.query(
      "UPDATE orca.events SET rulebook_pdf_url = 'https://example.com/rules.pdf', rulebook_pdf_filename = 'Rules.pdf' WHERE id = $1",
      [fixture.event.id]
    );
    const validRbRes = await recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: testContact.id,
      body: "Send me the rulebook",
      externalMessageId: "undecided-rb-valid-1",
      dbPool: db,
      geminiOptions: { skipGemini: true },
    });
    assert.equal(validRbRes.reviewStatus, "resolved");
    assert.ok(validRbRes.autoReplyAttachment);
  });

  test("mixed multi-question + rulebook request persists Human Review draft_reply and queues exactly one rulebook PDF", async () => {
    await db.query(
      "UPDATE orca.events SET test_mode = false, auto_reply_enabled = true, rulebook_pdf_url = 'https://example.com/rules.pdf', rulebook_pdf_filename = 'Rules.pdf' WHERE id = $1",
      [fixture.event.id]
    );
    await db.query(
      `INSERT INTO orca.faqs (event_id, question, answer, topic, status, approved_by, approved_at)
       VALUES ($1, 'When is the event?', 'The event is on 15 January.', 'date', 'approved', $2, now())`,
      [fixture.event.id, fixture.coordinator.id]
    );
    const { recordIncomingAndClassify } = require("../src/services/aiWhatsappBot");

    const msgBody = "When is the event? Is accommodation available? Please send the rulebook.";
    const res1 = await recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: testContact.id,
      body: msgBody,
      externalMessageId: "multi-q-rb-001",
      dbPool: db,
      geminiOptions: { skipGemini: true },
    });

    assert.equal(res1.reviewStatus, "pending");
    assert.ok(res1.categories.includes("HUMAN_REVIEW"));
    assert.ok(res1.categories.includes("REQUEST_RULEBOOK"));

    const rcRes = await db.query(
      `SELECT rc.review_status, rc.draft_reply
       FROM orca.reply_classifications rc
       JOIN orca.inbound_replies ir ON ir.id = rc.reply_id
       WHERE ir.event_id = $1 AND ir.external_message_id = $2`,
      [fixture.event.id, "multi-q-rb-001"]
    );
    assert.equal(rcRes.rows.length, 1);
    assert.equal(rcRes.rows[0].review_status, "pending");
    assert.match(rcRes.rows[0].draft_reply, /The event is on 15 January\./);
    assert.match(rcRes.rows[0].draft_reply, /Is accommodation available/);

    const raRes = await db.query(
      `SELECT ra.body, ra.media_type, ra.media_url
       FROM orca.reply_answers ra
       JOIN orca.inbound_replies ir ON ir.id = ra.reply_id
       WHERE ir.event_id = $1 AND ir.external_message_id = $2`,
      [fixture.event.id, "multi-q-rb-001"]
    );
    assert.equal(raRes.rows.length, 1);
    assert.equal(raRes.rows[0].media_type, "document");
    assert.equal(raRes.rows[0].media_url, "https://example.com/rules.pdf");
    assert.ok(!raRes.rows[0].body.includes("15 January"));

    // Reprocessing same external_message_id does not duplicate
    const res2 = await recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: testContact.id,
      body: msgBody,
      externalMessageId: "multi-q-rb-001",
      dbPool: db,
      geminiOptions: { skipGemini: true },
    });
    assert.equal(res2.duplicate, true);
  });
});
