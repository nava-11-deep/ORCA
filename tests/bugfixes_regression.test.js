/**
 * ORCA_REBUILD | Regression Tests for the 5 Production Fixes:
 * 1. Contact status/category transitions from interested/not_interested -> pending/undecided
 * 2. Activity log completeness (Time, What happened / event_type, Detail, By / actor_label - never undefined)
 * 3. Multiple consecutive HUMAN_REVIEW messages preserved chronologically without collapsing
 * 4. Human Review queue resolution, reply queueing, status change, dismissal, and ownership isolation
 * 5. Persistent Event Rulebook CRUD & immediate usage in AI classification + /api/worker/* compatibility
 */
const { test, describe, before, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/app");
const config = require("../src/config");
const db = require("../src/db");
const storage = require("../src/services/storage");
const aiBot = require("../src/services/aiWhatsappBot");
const { classifyReply } = require("../src/services/replyClassifier");
const {
  cleanDatabase,
  createStandardFixture,
  createTestUser,
  addEventMember,
  getAuthCookie,
} = require("./helpers");

function fakeGeminiFetch(categories, confidence = 0.92, autoReply = "") {
  return async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    categories,
                    confidence,
                    auto_reply: autoReply,
                    attachment: "",
                  }),
                },
              ],
            },
          },
        ],
      }),
  });
}

describe("Regression Suite: Status Transitions, Activity Log, Human Review & Rulebook", () => {
  let fixture;
  let vol2;
  let contactA;

  before(async () => {
    await cleanDatabase();
  });

  beforeEach(async () => {
    await cleanDatabase();
    fixture = await createStandardFixture();
    vol2 = await createTestUser({
      name: "Second Volunteer",
      email: "vol2@orca.org",
      role: "volunteer",
    });
    await addEventMember(fixture.event.id, vol2.id, "volunteer");

    const cRes = await db.query(
      `INSERT INTO orca.contacts (event_id, owner_id, name, college, phone, email, response_status, intent)
       VALUES ($1, $2, 'Diya Menon', 'NIT Calicut', '+919845011122', 'diya@nitc.ac.in', 'INTERESTED', 'interested')
       RETURNING id, name, phone`,
      [fixture.event.id, fixture.volunteer.id]
    );
    contactA = cRes.rows[0];
  });

  after(async () => {
    await cleanDatabase();
    await db.closePool();
  });

  test("Bug 1: Uncertain / might participate / extra info replies move INTERESTED and NOT_INTERESTED back to PENDING/UNDECIDED", async () => {
    // Keyword classifier handles "might participate" as undecided instead of interested
    assert.equal(classifyReply("Actually I might participate if schedule clears").intent, "undecided");
    assert.equal(classifyReply("Not sure yet, maybe later").intent, "undecided");

    // 1. Contact starts INTERESTED -> receives UNDECIDED reply -> moves back to PENDING / UNDECIDED
    const r1 = await aiBot.recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: contactA.id,
      body: "Actually I might participate, not sure yet",
      externalMessageId: "reg-b1-1",
      dbPool: db,
      geminiOptions: { apiKey: "test-key", fetchFn: fakeGeminiFetch(["UNDECIDED"], 0.88) },
    });
    assert.equal(r1.orcaIntent, "undecided");
    assert.equal(r1.responseStatus, "PENDING");
    assert.equal(r1.contactCategory, "UNDECIDED");

    let dbRow = await db.query(
      "SELECT intent::text, response_status::text, contact_category FROM orca.contacts WHERE id = $1",
      [contactA.id]
    );
    assert.equal(dbRow.rows[0].response_status, "PENDING");
    assert.equal(dbRow.rows[0].contact_category, "UNDECIDED");

    // 2. Contact becomes NOT_INTERESTED -> sends EXTRA_INFO_NEEDED -> moves back to PENDING / UNDECIDED
    await db.query(
      "UPDATE orca.contacts SET response_status = 'NOT_INTERESTED', intent = 'declined', contact_category = 'NOT_INTERESTED' WHERE id = $1",
      [contactA.id]
    );
    const r2 = await aiBot.recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: contactA.id,
      body: "Wait, is travel reimbursed?",
      externalMessageId: "reg-b1-2",
      dbPool: db,
      geminiOptions: { apiKey: "test-key", fetchFn: fakeGeminiFetch(["EXTRA_INFO_NEEDED"], 0.9) },
    });
    assert.equal(r2.orcaIntent, "question");
    assert.equal(r2.responseStatus, "PENDING");
    assert.equal(r2.contactCategory, "UNDECIDED");

    // 3. Standalone greeting preserves firm INTERESTED decision
    await db.query(
      "UPDATE orca.contacts SET response_status = 'INTERESTED', intent = 'interested', contact_category = 'INTERESTED' WHERE id = $1",
      [contactA.id]
    );
    const r3 = await aiBot.recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: contactA.id,
      body: "Thanks!",
      externalMessageId: "reg-b1-3",
      dbPool: db,
      geminiOptions: { apiKey: "test-key", fetchFn: fakeGeminiFetch(["GREETINGS"], 0.95) },
    });
    assert.equal(r3.orcaIntent, "interested");
    assert.equal(r3.responseStatus, "INTERESTED");
    assert.equal(r3.contactCategory, "INTERESTED");
  });

  test("Bug 2: Activity log records and returns complete non-empty timestamp, event_type, detail, and actor_label", async () => {
    const volCookie = getAuthCookie(fixture.volunteer);
    const coordCookie = getAuthCookie(fixture.coordinator);

    await aiBot.recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: contactA.id,
      body: "Can I register two teams?",
      externalMessageId: "reg-b2-1",
      dbPool: db,
      geminiOptions: { apiKey: "test-key", fetchFn: fakeGeminiFetch(["HUMAN_REVIEW"], 0.5) },
    });

    await request(app)
      .patch(`/api/contacts/${contactA.id}/status`)
      .set("Cookie", volCookie)
      .set("X-Event-Id", fixture.event.id)
      .send({ status: "NEED_TIME_TO_DECIDE", notes: "Checking exams" })
      .expect(200);

    const logRes = await request(app)
      .get("/api/activity-log?category=All")
      .set("Cookie", coordCookie)
      .set("X-Event-Id", fixture.event.id);
    assert.equal(logRes.status, 200);
    assert.ok(logRes.body.activities.length >= 2);

    for (const act of logRes.body.activities) {
      assert.ok(act.created_at);
      assert.ok(act.event_type && !/undefined/i.test(act.event_type));
      assert.ok(act.detail && !/undefined/i.test(act.detail));
      assert.ok(act.actor_label && !/undefined/i.test(act.actor_label));
    }

    const statusLog = logRes.body.activities.find((a) => a.event_type === "Status Changed");
    assert.ok(statusLog);
    assert.ok(statusLog.detail.includes("Diya Menon"));
    assert.ok(statusLog.detail.includes("NEED_TIME_TO_DECIDE"));
    assert.ok(statusLog.actor_label.includes(fixture.volunteer.name));
  });

  test("Bugs 3 & 4: Consecutive HUMAN_REVIEW messages do not collapse; Human Review queue lists all chronologically & resolves cleanly", async () => {
    const volCookie = getAuthCookie(fixture.volunteer);
    const vol2Cookie = getAuthCookie(vol2);

    // Send 3 consecutive HUMAN_REVIEW messages from same contact
    await aiBot.recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: contactA.id,
      body: "First unclear message",
      receivedAt: new Date("2026-12-06T10:01:00Z"),
      externalMessageId: "hr-seq-1",
      dbPool: db,
      geminiOptions: { apiKey: "test-key", fetchFn: fakeGeminiFetch(["HUMAN_REVIEW"], 0.4) },
    });
    await aiBot.recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: contactA.id,
      body: "Second follow-up message",
      receivedAt: new Date("2026-12-06T10:02:00Z"),
      externalMessageId: "hr-seq-2",
      dbPool: db,
      geminiOptions: { apiKey: "test-key", fetchFn: fakeGeminiFetch(["HUMAN_REVIEW"], 0.45) },
    });
    await aiBot.recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: contactA.id,
      body: "Third message still needing human judgment",
      receivedAt: new Date("2026-12-06T10:03:00Z"),
      externalMessageId: "hr-seq-3",
      dbPool: db,
      geminiOptions: { apiKey: "test-key", fetchFn: fakeGeminiFetch(["HUMAN_REVIEW"], 0.35) },
    });

    // Another volunteer cannot see or resolve this contact's review item
    const vol2Queue = await request(app)
      .get("/api/human-review")
      .set("Cookie", vol2Cookie)
      .set("X-Event-Id", fixture.event.id);
    assert.equal(vol2Queue.status, 200);
    assert.equal(vol2Queue.body.totalThreads, 0);

    const forbidResolve = await request(app)
      .post(`/api/human-review/${contactA.id}/resolve`)
      .set("Cookie", vol2Cookie)
      .set("X-Event-Id", fixture.event.id)
      .send({ action: "dismiss" });
    assert.equal(forbidResolve.status, 403);

    // Owner sees ALL 3 consecutive messages in exact chronological order
    const hrRes = await request(app)
      .get("/api/human-review")
      .set("Cookie", volCookie)
      .set("X-Event-Id", fixture.event.id);
    assert.equal(hrRes.status, 200);
    assert.equal(hrRes.body.totalThreads, 1);
    assert.equal(hrRes.body.totalPendingMessages, 3);
    assert.deepEqual(
      hrRes.body.items[0].pendingMessages.map((m) => m.body),
      [
        "First unclear message",
        "Second follow-up message",
        "Third message still needing human judgment",
      ]
    );
    assert.equal(hrRes.body.items[0].thread.length, 3);

    // Inbox endpoint also surfaces all 3 pending_messages without dropping earlier ones
    const inboxRes = await request(app)
      .get("/api/inbox?tab=Needs%20review")
      .set("Cookie", volCookie)
      .set("X-Event-Id", fixture.event.id);
    assert.equal(inboxRes.status, 200);
    assert.equal(inboxRes.body.replies.length, 1);
    assert.equal(inboxRes.body.replies[0].pending_review_count, 3);
    assert.equal(inboxRes.body.replies[0].pending_messages.length, 3);

    // Resolve with reply + new status
    const resolveRes = await request(app)
      .post(`/api/human-review/${contactA.id}/resolve`)
      .set("Cookie", volCookie)
      .set("X-Event-Id", fixture.event.id)
      .send({
        action: "reply",
        replyText: "Hi Diya, yes you may bring two teams!",
        status: "INTERESTED",
        note: "Clarified team rule",
      });
    assert.equal(resolveRes.status, 200);
    assert.equal(resolveRes.body.ok, true);
    assert.equal(resolveRes.body.resolvedCount, 3);
    assert.equal(resolveRes.body.responseStatus, "INTERESTED");
    assert.ok(resolveRes.body.answer && resolveRes.body.answer.status === "queued");

    // Queue is now empty (no stale item left behind)
    const hrAfter = await request(app)
      .get("/api/human-review")
      .set("Cookie", volCookie)
      .set("X-Event-Id", fixture.event.id);
    assert.equal(hrAfter.status, 200);
    assert.equal(hrAfter.body.totalThreads, 0);
    assert.equal(hrAfter.body.totalPendingMessages, 0);
  });

  test("Bug 5: Rulebook editor persists in PostgreSQL, enforces admin role, and feeds Gemini classifier immediately", async () => {
    const coordCookie = getAuthCookie(fixture.coordinator);
    const volCookie = getAuthCookie(fixture.volunteer);

    // Volunteer cannot overwrite rulebook
    const volPut = await request(app)
      .put("/api/rulebook")
      .set("Cookie", volCookie)
      .set("X-Event-Id", fixture.event.id)
      .send({ content: "Unauthorized rule change" });
    assert.equal(volPut.status, 403);

    // Coordinator saves rulebook
    const customRuleText = "Official Gate Timing: Check-in opens strictly at 7:30 AM at OAT Gate 2.";
    const saveRes = await request(app)
      .put("/api/rulebook")
      .set("Cookie", coordCookie)
      .set("X-Event-Id", fixture.event.id)
      .send({ title: "Tech Fest Official Rulebook", content: customRuleText });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.body.ok, true);
    assert.equal(saveRes.body.rulebook.title, "Tech Fest Official Rulebook");
    assert.equal(saveRes.body.rulebook.content, customRuleText);
    assert.equal(saveRes.body.rulebook.version, 2);

    // Subsequent GET /api/rulebook returns persisted content from PostgreSQL (does not revert)
    const reloadRes = await request(app)
      .get("/api/rulebook")
      .set("Cookie", volCookie)
      .set("X-Event-Id", fixture.event.id);
    assert.equal(reloadRes.status, 200);
    assert.equal(reloadRes.body.rulebook.content, customRuleText);
    assert.equal(reloadRes.body.rulebook.version, 2);

    // Subsequent incoming reply classification passes customRuleText directly in Gemini systemInstruction
    let capturedSystemPrompt = "";
    const capturingFetch = async (_url, opts) => {
      const parsedBody = JSON.parse(opts.body);
      const userText = parsedBody?.contents?.[0]?.parts?.[0]?.text || "";
      if (userText.includes("strict factual verification gate")) {
        assert.ok(userText.includes("What gate and time does check-in open?"));
        assert.ok(userText.includes(customRuleText));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [{ text: JSON.stringify({ status: "SUPPORTED" }) }],
                },
              },
            ],
          }),
        };
      }
      capturedSystemPrompt = parsedBody.systemInstruction.parts[0].text;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        categories: ["ANSWER_FAQ"],
                        confidence: 0.94,
                        auto_reply: "Check-in opens strictly at 7:30 AM at OAT Gate 2.",
                        attachment: "",
                      }),
                    },
                  ],
                },
              },
            ],
          }),
      };
    };

    const aiRes = await aiBot.recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: contactA.id,
      body: "What gate and time does check-in open?",
      externalMessageId: "rb-ai-check-1",
      dbPool: db,
      geminiOptions: { apiKey: "test-key", fetchFn: capturingFetch },
    });
    assert.ok(capturedSystemPrompt.includes(customRuleText));
    assert.equal(aiRes.draftReply, "Check-in opens strictly at 7:30 AM at OAT Gate 2.");
  });

  test("Cloudinary raw/upload & raw/destroy PDF helpers work cleanly", async () => {
    const origCloud = { ...config.storage.cloudinary };
    config.storage.cloudinary.cloudName = "demo-cloud";
    config.storage.cloudinary.apiKey = "123456";
    config.storage.cloudinary.apiSecret = "secret-xyz";
    config.storage.cloudinary.folder = "orca-test";

    const calls = [];
    const mockFetch = async (url) => {
      calls.push(url);
      if (url.endsWith("/raw/upload")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            public_id: "orca-test/rulebooks/ev1/doc.pdf",
            secure_url: "https://res.cloudinary.com/demo-cloud/raw/upload/v1/orca-test/rulebooks/ev1/doc.pdf",
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ result: "ok" }) };
    };

    try {
      const pdfBuf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF");
      const up = await storage.uploadRulebookPdf({
        eventId: fixture.event.id,
        file: { originalname: "Robowars Rules.pdf", mimetype: "application/pdf", buffer: pdfBuf },
        fetchFn: mockFetch,
      });
      assert.equal(up.storageProvider, "cloudinary");
      assert.ok(up.publicUrl.endsWith(".pdf"));
      assert.ok(calls[0].includes("/raw/upload"));

      await storage.deleteRulebookPdf({ publicId: up.publicId, fetchFn: mockFetch });
      assert.ok(calls[1].includes("/raw/destroy"));
    } finally {
      Object.assign(config.storage.cloudinary, origCloud);
    }
  });

  test("Rulebook PDF upload/get/delete endpoints, REQUEST_RULEBOOK auto-reply, missing PDF fallback & worker document payload", async () => {
    const coordCookie = getAuthCookie(fixture.coordinator);
    const volCookie = getAuthCookie(fixture.volunteer);
    const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Title (Rulebook) >>\nendobj\n%%EOF");

    // 1. Before any PDF is uploaded, requesting rulebook preserves INTERESTED and routes to HUMAN_REVIEW
    const missingRes = await aiBot.recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: contactA.id,
      body: "Can you send me the rulebook?",
      externalMessageId: "rb-pdf-missing-1",
      dbPool: db,
      skipGemini: true,
    });
    assert.ok(missingRes.categories.includes("REQUEST_RULEBOOK"));
    assert.ok(missingRes.categories.includes("HUMAN_REVIEW"));
    assert.equal(missingRes.reviewStatus, "pending");
    assert.equal(missingRes.responseStatus, "INTERESTED"); // preserved!
    assert.ok(missingRes.draftReply.includes("no rulebook PDF is uploaded"));

    // 2. Non-PDF upload rejected (400) & Volunteer rejected (403)
    const badRes = await request(app)
      .post(`/api/events/${fixture.event.id}/rulebook-pdf`)
      .set("Cookie", coordCookie)
      .attach("file", Buffer.from("not a pdf"), { filename: "notes.txt", contentType: "text/plain" });
    assert.equal(badRes.status, 400);

    const volTry = await request(app)
      .post(`/api/events/${fixture.event.id}/rulebook-pdf`)
      .set("Cookie", volCookie)
      .attach("file", pdfBytes, { filename: "Official_Rulebook.pdf", contentType: "application/pdf" });
    assert.equal(volTry.status, 403);

    // 3. Coordinator uploads PDF rulebook cleanly
    const upRes = await request(app)
      .post(`/api/events/${fixture.event.id}/rulebook-pdf`)
      .set("Cookie", coordCookie)
      .attach("file", pdfBytes, { filename: "TechFest_2026_Rulebook.pdf", contentType: "application/pdf" });
    assert.equal(upRes.status, 200);
    assert.equal(upRes.body.ok, true);
    assert.ok(upRes.body.rulebook_pdf_url);
    assert.equal(upRes.body.rulebook_pdf_filename, "TechFest_2026_Rulebook.pdf");

    // GET /api/events/:eventId/rulebook-pdf and GET /api/rulebook include PDF metadata
    const getPdf = await request(app)
      .get(`/api/events/${fixture.event.id}/rulebook-pdf`)
      .set("Cookie", volCookie);
    assert.equal(getPdf.status, 200);
    assert.equal(getPdf.body.rulebook_pdf_filename, "TechFest_2026_Rulebook.pdf");

    const getRb = await request(app)
      .get("/api/rulebook")
      .set("Cookie", volCookie)
      .set("X-Event-Id", fixture.event.id);
    assert.equal(getRb.status, 200);
    assert.equal(getRb.body.rulebook.rulebook_pdf_filename, "TechFest_2026_Rulebook.pdf");

    // 4. Pair worker, turn test_mode off, and send incoming WhatsApp rulebook request
    const pairCode = await request(app)
      .post("/api/whatsapp/pair-code")
      .set("Cookie", volCookie)
      .set("X-Event-Id", fixture.event.id)
      .expect(201);
    const pairRes = await request(app)
      .post("/api/worker/pair")
      .send({ code: pairCode.body.code })
      .expect(200);
    const workerToken = pairRes.body.token;

    await db.query("UPDATE orca.events SET test_mode = false WHERE id = $1", [fixture.event.id]);

    // 4a. Gemini returning ANSWER_FAQ + raw prompt note alongside REQUEST_RULEBOOK suppresses ANSWER_FAQ
    // and enforces strict caption without leaking internal instructions
    const dedupRes = await aiBot.recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: contactA.id,
      body: "Can you send the rule book",
      externalMessageId: "rb-pdf-dedup-1",
      dbPool: db,
      deferAutoReply: true,
      geminiOptions: {
        apiKey: "test-key",
        fetchFn: fakeGeminiFetch(
          ["REQUEST_RULEBOOK", "ANSWER_FAQ"],
          0.95,
          `Rules: the full rulebook is available as a PDF. Send it when asked for rules.\n\nHere is the official rulebook for ${fixture.event.name}.`
        ),
      },
    });
    assert.deepEqual(dedupRes.categories, ["REQUEST_RULEBOOK"]);
    assert.ok(!dedupRes.categories.includes("ANSWER_FAQ"));
    assert.equal(dedupRes.autoReplyText, `Here is the official rulebook for ${fixture.event.name}.`);
    assert.ok(!dedupRes.autoReplyText.includes("full rulebook is available as a PDF"));
    assert.equal(dedupRes.autoReplyAttachment.mimeType, "application/pdf");
    assert.equal(dedupRes.autoReplyAttachment.fileName, "TechFest_2026_Rulebook.pdf");
    assert.equal(dedupRes.autoReplyAttachments.length, 1);

    // 4b. /api/worker/inbound returns autoReplyText + autoReplyAttachment + autoReplyAttachments
    // even when rulebook keyword matches without ANSWER_FAQ
    const inboundRes = await request(app)
      .post("/api/worker/inbound")
      .set("Authorization", `Bearer ${workerToken}`)
      .send({
        jid: "919845011122@s.whatsapp.net",
        phone: "919845011122",
        body: "Can you send the rule book",
        externalMessageId: "rb-pdf-auto-1",
      });
    assert.equal(inboundRes.status, 200);
    assert.deepEqual(inboundRes.body.categories, ["REQUEST_RULEBOOK"]);
    assert.ok(!inboundRes.body.categories.includes("ANSWER_FAQ"));
    assert.equal(inboundRes.body.responseStatus, "INTERESTED"); // still preserved!
    assert.equal(inboundRes.body.autoReplyText, `Here is the official rulebook for ${fixture.event.name}.`);
    assert.equal(inboundRes.body.autoReplyAttachment.url, upRes.body.rulebook_pdf_url);
    assert.equal(inboundRes.body.autoReplyAttachment.mimeType, "application/pdf");
    assert.equal(inboundRes.body.autoReplyAttachment.fileName, "TechFest_2026_Rulebook.pdf");
    assert.equal(inboundRes.body.autoReplyAttachments.length, 1);

    // 5. Server-queued rulebook document appears in /api/worker/poll with mimeType + fileName + attachments
    await aiBot.recordIncomingAndClassify({
      eventId: fixture.event.id,
      contactId: contactA.id,
      body: "send rulebook again please",
      externalMessageId: "rb-pdf-poll-1",
      dbPool: db,
      skipGemini: true,
      deferAutoReply: false,
    });
    const qRes = await request(app)
      .get("/api/worker/poll")
      .set("Authorization", `Bearer ${workerToken}`);
    assert.equal(qRes.status, 200);
    assert.equal(qRes.body.replies.length, 1);
    assert.equal(qRes.body.replies[0].mediaType, "document");
    assert.equal(qRes.body.replies[0].mimeType, "application/pdf");
    assert.equal(qRes.body.replies[0].fileName, "TechFest_2026_Rulebook.pdf");
    assert.ok(qRes.body.replies[0].mediaUrl);
    assert.equal(qRes.body.replies[0].attachments[0].mimeType, "application/pdf");
    assert.equal(qRes.body.replies[0].attachments[0].fileName, "TechFest_2026_Rulebook.pdf");
    assert.equal(qRes.body.replies[0].text, `Here is the official rulebook for ${fixture.event.name}.`);

    // Activity log records both upload and Rulebook PDF Auto-Reply
    const logRes = await request(app)
      .get("/api/activity-log?category=All")
      .set("Cookie", coordCookie)
      .set("X-Event-Id", fixture.event.id);
    assert.ok(logRes.body.activities.some((a) => a.event_type === "Rulebook PDF Uploaded"));
    assert.ok(logRes.body.activities.some((a) => a.event_type === "Rulebook PDF Auto-Reply"));

    // 6. Coordinator deletes PDF rulebook -> cleared from DB
    const delRes = await request(app)
      .delete(`/api/events/${fixture.event.id}/rulebook-pdf`)
      .set("Cookie", coordCookie);
    assert.equal(delRes.status, 200);
    assert.equal(delRes.body.cleared, true);

    const afterDel = await request(app)
      .get(`/api/events/${fixture.event.id}/rulebook-pdf`)
      .set("Cookie", volCookie);
    assert.equal(afterDel.body.rulebook_pdf_url, null);
  });
});
