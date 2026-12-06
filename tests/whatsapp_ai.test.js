/**
 * ORCA | AI WhatsApp Bot, Gemini Classifier & Google Sheets Sync Tests
 */
const { test, describe, before, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/app");
const db = require("../src/db");
const config = require("../src/config");
const aiBot = require("../src/services/aiWhatsappBot");
const { cleanDatabase, createStandardFixture, getAuthCookie } = require("./helpers");

describe("AI WhatsApp Bot, Gemini Classifier & Schema Parity", () => {
  let fixture;
  let testContact;

  before(async () => {
    await cleanDatabase();
  });

  beforeEach(async () => {
    await cleanDatabase();
    fixture = await createStandardFixture();

    const cRes = await db.query(
      `INSERT INTO orca.contacts (event_id, owner_id, name, college, phone, email)
       VALUES ($1, $2, 'Aarav Mehta', 'VIT Vellore', '+919840011223', 'aarav@vit.edu')
       RETURNING id, name, phone, email, owner_id`,
      [fixture.event.id, fixture.volunteer.id]
    );
    testContact = cRes.rows[0];
  });

  after(async () => {
    await cleanDatabase();
    await db.closePool();
  });

  test("Helper mappings match ORCA intents and Sheet categories accurately", () => {
    assert.equal(aiBot.mapCategoriesToOrcaIntent(["INTERESTED"]), "interested");
    assert.equal(aiBot.mapCategoriesToOrcaIntent(["NOT_INTERESTED"]), "declined");
    assert.equal(aiBot.mapCategoriesToOrcaIntent(["ANSWER_FAQ"]), "question");
    assert.equal(aiBot.mapCategoriesToOrcaIntent(["EXTRA_INFO_NEEDED"]), "question");
    assert.equal(aiBot.mapCategoriesToOrcaIntent(["GREETINGS"], "interested"), "interested");
    assert.equal(aiBot.mapCategoriesToOrcaIntent(["HUMAN_REVIEW"]), "undecided");

    assert.equal(aiBot.mapCategoriesToContactCategory(["INTERESTED"]), "INTERESTED");
    assert.equal(aiBot.mapCategoriesToContactCategory(["NOT_INTERESTED"]), "NOT_INTERESTED");
    assert.equal(aiBot.mapCategoriesToContactCategory(["ANSWER_FAQ"], "INTERESTED"), "UNDECIDED");
    assert.equal(aiBot.mapCategoriesToContactCategory(["GREETINGS"], "INTERESTED"), "INTERESTED");
    assert.equal(aiBot.mapCategoriesToContactCategory(["GREETINGS"], "NO_REPLY"), "UNDECIDED");

    assert.equal(aiBot.deriveConfidenceInt(0.92), 92);
    assert.equal(aiBot.deriveConfidenceInt(87), 87);
    assert.equal(aiBot.deriveConfidenceFloat(92), 0.92);
    assert.equal(aiBot.deriveConfidenceFloat(0.85), 0.85);
  });

  test("loadEventPromptConfig loads prompt template and merges DB FAQs cleanly", () => {
    const cfg = aiBot.loadEventPromptConfig("RoboRun 2026", [
      { question: "Is lunch free?", answer: "Yes, lunch is provided." },
    ]);
    assert.ok(cfg.systemPrompt.includes("Is lunch free?"));
    assert.ok(cfg.systemPrompt.includes("Yes, lunch is provided."));
    assert.ok(!cfg.systemPrompt.includes("{{FAQ}}"));
  });

  test("classifyTranscript validates Gemini JSON and falls back cleanly on low confidence", async () => {
    const eventConfig = aiBot.loadEventPromptConfig("Tech Fest 2026", []);

    const mockOkFetch = async () => ({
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
                      categories: ["INTERESTED", "ANSWER_FAQ"],
                      confidence: 0.94,
                      auto_reply: "Registration fee is Rs 200 per team.",
                      attachment: "",
                    }),
                  },
                ],
              },
            },
          ],
        }),
    });

    const okRes = await aiBot.classifyTranscript("Student: I want to join! What is the fee?", eventConfig, {
      apiKey: "dummy-test-key",
      fetchFn: mockOkFetch,
    });
    assert.deepEqual(okRes.categories, ["INTERESTED", "ANSWER_FAQ"]);
    assert.equal(okRes.confidence, 0.94);
    assert.equal(okRes.auto_reply, "Registration fee is Rs 200 per team.");

    const mockLowConfFetch = async () => ({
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
                      categories: ["INTERESTED"],
                      confidence: 0.45,
                      auto_reply: "",
                      attachment: "",
                    }),
                  },
                ],
              },
            },
          ],
        }),
    });

    const lowRes = await aiBot.classifyTranscript("Student: maybe?", eventConfig, {
      apiKey: "dummy-test-key",
      fetchFn: mockLowConfFetch,
    });
    assert.deepEqual(lowRes.categories, ["HUMAN_REVIEW"]);
  });

  test("recordIncomingAndClassify persists inbound reply, AI classification, and updates contact triggers", async () => {
    await db.query(`UPDATE orca.events SET auto_reply_enabled = true, test_mode = false WHERE id = $1`, [
      fixture.event.id,
    ]);

    const mockGemini = async () => ({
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
                      categories: ["INTERESTED"],
                      confidence: 0.96,
                      auto_reply: "",
                      attachment: "",
                    }),
                  },
                ],
              },
            },
          ],
        }),
    });

    const out = await aiBot.recordIncomingAndClassify({
      eventId: fixture.event.id,
      phone: "919840011223",
      jid: "919840011223@s.whatsapp.net",
      body: "Count me in for RoboRun!",
      externalMessageId: "WA-MSG-001",
      volunteerId: fixture.volunteer.id,
      dbPool: db,
      geminiOptions: { apiKey: "dummy-test-key", fetchFn: mockGemini },
    });

    assert.equal(out.matched, true);
    assert.equal(out.duplicate, false);
    assert.equal(out.orcaIntent, "interested");
    assert.equal(out.contactCategory, "INTERESTED");
    assert.equal(out.confidence, 96);

    // Duplicate message ID is safely ignored
    const dup = await aiBot.recordIncomingAndClassify({
      eventId: fixture.event.id,
      phone: "919840011223",
      body: "Count me in for RoboRun!",
      externalMessageId: "WA-MSG-001",
      dbPool: db,
    });
    assert.equal(dup.duplicate, true);

    // Contact row updated by DB triggers & WhatsApp JID persistence
    const cCheck = await db.query(
      `SELECT intent, intent_confidence, whatsapp_jid, contact_category FROM orca.contacts WHERE id = $1`,
      [testContact.id]
    );
    assert.equal(cCheck.rows[0].intent, "interested");
    assert.equal(cCheck.rows[0].intent_confidence, 96);
    assert.equal(cCheck.rows[0].whatsapp_jid, "919840011223@s.whatsapp.net");
    assert.equal(cCheck.rows[0].contact_category, "INTERESTED");

    // GET /api/inbox returns enriched AI classification columns
    const inboxRes = await request(app)
      .get("/api/inbox")
      .set("Cookie", getAuthCookie(fixture.volunteer))
      .set("X-Event-Id", fixture.event.id);
    assert.equal(inboxRes.status, 200);
    assert.equal(inboxRes.body.replies.length, 1);
    assert.equal(inboxRes.body.replies[0].category, "INTERESTED");
    assert.equal(inboxRes.body.replies[0].reply_sent, true);
  });

  test("Exact STOP WhatsApp message opts contact out and adds to do_not_contact", async () => {
    const out = await aiBot.recordIncomingAndClassify({
      eventId: fixture.event.id,
      phone: "9840011223",
      body: "STOP",
      externalMessageId: "WA-MSG-STOP-1",
      dbPool: db,
    });

    assert.equal(out.matched, true);
    assert.equal(out.orcaIntent, "opted_out");
    assert.equal(out.contactCategory, "NOT_INTERESTED");

    const cCheck = await db.query(
      `SELECT is_opted_out, contact_category FROM orca.contacts WHERE id = $1`,
      [testContact.id]
    );
    assert.equal(cCheck.rows[0].is_opted_out, true);
    assert.equal(cCheck.rows[0].contact_category, "NOT_INTERESTED");

    const dncCheck = await db.query(
      `SELECT count(*)::int AS cnt FROM orca.do_not_contact WHERE event_id = $1`,
      [fixture.event.id]
    );
    assert.equal(dncCheck.rows[0].cnt, 1);
  });

  test("member WhatsApp device list and sheet sync endpoints behave safely when unconfigured", async () => {
    const coordCookie = getAuthCookie(fixture.coordinator);
    const statusRes = await request(app)
      .get("/api/whatsapp/devices")
      .set("Cookie", coordCookie)
      .set("X-Event-Id", fixture.event.id);
    assert.equal(statusRes.status, 200);
    assert.deepEqual(statusRes.body.devices, []);

    // Temporarily clear service account JSON to verify graceful unconfigured handling
    const origJson = config.sheets.serviceAccountJson;
    config.sheets.serviceAccountJson = "";
    try {
      const syncRes = await request(app)
        .post("/api/whatsapp/sync-sheet")
        .set("Cookie", coordCookie)
        .set("X-Event-Id", fixture.event.id);
      assert.equal(syncRes.status, 200);
      assert.equal(syncRes.body.configured, false);
      assert.equal(syncRes.body.synced, false);
    } finally {
      config.sheets.serviceAccountJson = origJson;
    }
  });
});
