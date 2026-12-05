
/**
 * ORCA | Phase 7 Tests: Inbound Replies, AI Service Hooks & FAQ Management
 */
const { test, describe, before, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const app = require("../src/app");
const db = require("../src/db");
const config = require("../src/config");
const {
  cleanDatabase,
  createStandardFixture,
  getAuthCookie,
} = require("./helpers");

describe("Phase 7: Inbound Replies, AI Hooks & FAQ Management", () => {
  let fixture;
  let testContact;

  before(async () => {
    await cleanDatabase();
  });

  beforeEach(async () => {
    await cleanDatabase();
    fixture = await createStandardFixture();

    const result = await db.query(
      `INSERT INTO orca.contacts
         (event_id, owner_id, name, college, phone, email)
       VALUES ($1, $2, 'Karthik Raman', 'Anna University',
               '+919876543210', 'karthik@example.edu')
       RETURNING id, name`,
      [fixture.event.id, fixture.volunteer.id]
    );

    testContact = result.rows[0];
  });

  after(async () => {
    await cleanDatabase();
    await db.closePool();
  });

  async function createInboundReply(body) {
    const result = await db.query(
      `INSERT INTO orca.inbound_replies
         (event_id, contact_id, channel, body)
       VALUES ($1, $2, 'whatsapp', $3)
       RETURNING id`,
      [fixture.event.id, testContact.id, body]
    );

    return result.rows[0].id;
  }

  test("External AI team endpoint: writes classification, updates DB triggers, and queues auto-reply", async () => {
    const coordCookie = getAuthCookie(fixture.coordinator);
    const replyId = await createInboundReply(
      "Is there any entry fee to attend?"
    );

    const faqRes = await request(app)
      .post("/api/faqs")
      .set("Cookie", coordCookie)
      .set("X-Event-Id", fixture.event.id)
      .send({
        question: "Is there an entry fee?",
        answer: "Free for all college students.",
        topic: "fee",
      });

    assert.equal(faqRes.status, 201);
    const faqId = faqRes.body.faq.id;

    const approveRes = await request(app)
      .post(`/api/faqs/${faqId}/approve`)
      .set("Cookie", coordCookie)
      .set("X-Event-Id", fixture.event.id);

    assert.equal(approveRes.status, 200);

    const settingsRes = await request(app)
      .patch("/api/events/settings")
      .set("Cookie", coordCookie)
      .set("X-Event-Id", fixture.event.id)
      .send({ autoReplyEnabled: true, testMode: false });

    assert.equal(settingsRes.status, 200);

    const aiRes = await request(app)
      .post(`/api/internal/replies/${replyId}/classify`)
      .set("X-AI-Service-Key", config.aiServiceKey)
      .send({
        intent: "question",
        confidence: 94,
        topic: "fee",
        suggestedFaqId: faqId,
        reasoning: "Matched fee keyword and intent",
      });

    assert.equal(aiRes.status, 200);
    assert.equal(aiRes.body.intent, "question");
    assert.equal(aiRes.body.confidence, 94);
    assert.equal(aiRes.body.autoReplyQueued, true);
    assert.equal(aiRes.body.autoReplied, false);

    const updatedContact = await db.query(
      `SELECT intent, intent_confidence
       FROM orca.contacts WHERE id = $1`,
      [testContact.id]
    );

    assert.equal(updatedContact.rows[0].intent, "question");
    assert.equal(updatedContact.rows[0].intent_confidence, 94);

    const answerResult = await db.query(
      `SELECT body, was_auto, faq_id, status, sent_at
       FROM orca.reply_answers WHERE reply_id = $1`,
      [replyId]
    );

    assert.equal(answerResult.rows.length, 1);
    assert.equal(answerResult.rows[0].was_auto, true);
    assert.equal(answerResult.rows[0].faq_id, faqId);
    assert.equal(answerResult.rows[0].status, "queued");
    assert.equal(answerResult.rows[0].sent_at, null);
  });


  test("Volunteers cannot edit an already-approved FAQ", async () => {
    const coordCookie = getAuthCookie(fixture.coordinator);
    const volCookie = getAuthCookie(fixture.volunteer);
    const created = await request(app)
      .post("/api/faqs")
      .set("Cookie", coordCookie)
      .set("X-Event-Id", fixture.event.id)
      .send({ question: "Approved question?", answer: "Approved answer" });
    assert.equal(created.status, 201);
    const faqId = created.body.faq.id;
    const approved = await request(app)
      .post(`/api/faqs/${faqId}/approve`)
      .set("Cookie", coordCookie)
      .set("X-Event-Id", fixture.event.id);
    assert.equal(approved.status, 200);

    const edit = await request(app)
      .patch(`/api/faqs/${faqId}`)
      .set("Cookie", volCookie)
      .set("X-Event-Id", fixture.event.id)
      .send({ answer: "Tampered answer" });
    assert.equal(edit.status, 403);
  });

  test("Manual reply cannot link an unapproved FAQ", async () => {
    const coordCookie = getAuthCookie(fixture.coordinator);
    const volCookie = getAuthCookie(fixture.volunteer);
    const created = await request(app)
      .post("/api/faqs")
      .set("Cookie", coordCookie)
      .set("X-Event-Id", fixture.event.id)
      .send({ question: "Draft question?", answer: "Draft answer" });
    assert.equal(created.status, 201);
    const replyId = await createInboundReply("Can you answer this?");

    const response = await request(app)
      .post(`/api/replies/${replyId}/answer`)
      .set("Cookie", volCookie)
      .set("X-Event-Id", fixture.event.id)
      .send({ answer: "Draft answer", faqId: created.body.faq.id });
    assert.equal(response.status, 400);
    assert.equal(response.body.error.code, "FAQ_NOT_APPROVED");
  });

  test("External AI team endpoint rejects unauthorized callers", async () => {
    const res = await request(app)
      .post("/api/internal/replies/00000000-0000-0000-0000-000000000000/classify")
      .set("X-AI-Service-Key", "wrong-key")
      .send({
        intent: "interested",
        confidence: 90,
      });

    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, "UNAUTHORIZED_AI_SERVICE");
  });

  test("Manual volunteer label override and manual reply answer", async () => {
    const volCookie = getAuthCookie(fixture.volunteer);
    const replyId = await createInboundReply(
      "I might join if my exams allow it."
    );

    const overrideRes = await request(app)
      .patch(`/api/contacts/${testContact.id}/intent`)
      .set("Cookie", volCookie)
      .set("X-Event-Id", fixture.event.id)
      .send({ intent: "interested" });

    assert.equal(overrideRes.status, 200);
    assert.equal(overrideRes.body.intent, "interested");

    const answerRes = await request(app)
      .post(`/api/replies/${replyId}/answer`)
      .set("Cookie", volCookie)
      .set("X-Event-Id", fixture.event.id)
      .send({
        answer: "Understood, hope your exams go well!",
      });

    assert.equal(answerRes.status, 201);
    assert.equal(answerRes.body.ok, true);
    assert.equal(answerRes.body.status, "queued");
  });
});
