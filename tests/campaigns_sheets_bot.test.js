/**
 * ORCA | Rebuild Tests: Campaign Multi-Image Storage, Authenticated Delivery,
 * One-Way Google Sheets Reporting Mirror, and Local WhatsApp Bot Lifecycle
 */
const { test, describe, before, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/app");
const db = require("../src/db");
const aiBot = require("../src/services/aiWhatsappBot");
const {
  cleanDatabase,
  createTestUser,
  createTestEvent,
  addEventMember,
  getAuthCookie,
} = require("./helpers");

// Minimal valid 1x1 PNG buffer (PNG magic bytes + IHDR + IDAT + IEND)
const VALID_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex"
);

// Minimal JPEG SOI + APP0 header for magic-byte upload test
const VALID_JPEG = Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex");

function createMockSheetsClient() {
  const tabs = new Map();
  return {
    spreadsheetId: "mock-sheet-id",
    tabs,
    sheets: {
      spreadsheets: {
        get: async () => ({
          data: {
            sheets: Array.from(tabs.keys()).map((title) => ({ properties: { title } })),
          },
        }),
        batchUpdate: async ({ requestBody }) => {
          for (const reqItem of requestBody.requests || []) {
            if (reqItem.addSheet?.properties?.title) {
              const title = reqItem.addSheet.properties.title;
              if (!tabs.has(title)) tabs.set(title, []);
            }
          }
          return { data: {} };
        },
        values: {
          get: async ({ range }) => {
            const title = range.split("!")[0].replace(/^'|'$/g, "").replace(/''/g, "'");
            return { data: { values: tabs.get(title) || [] } };
          },
          update: async ({ range, requestBody }) => {
            const title = range.split("!")[0].replace(/^'|'$/g, "").replace(/''/g, "'");
            tabs.set(title, requestBody.values || []);
            return { data: {} };
          },
          clear: async () => ({ data: {} }),
        },
      },
    },
  };
}

describe("Rebuild Suite B: Campaign Images, Google Sheets Mirror & WhatsApp Worker", () => {
  before(async () => {
    await cleanDatabase();
  });

  beforeEach(async () => {
    await cleanDatabase();
  });

  after(async () => {
    await cleanDatabase();
    await db.closePool();
  });

  test("Campaign multi-image upload validates magic bytes, enforces event auth, transitions NOT_CONTACTED -> PENDING", async () => {
    const ev = await createTestEvent({ name: "Design Summit", testMode: false });
    const otherEv = await createTestEvent({ name: "Private Other", testMode: false });
    const head = await createTestUser({ name: "Head", email: "head@orca.org", role: "head" });
    const vol = await createTestUser({ name: "Volunteer", email: "vol@orca.org", role: "volunteer" });
    const outsider = await createTestUser({ name: "Outsider", email: "out@orca.org", role: "volunteer" });
    await addEventMember(ev.id, head.id, "head");
    await addEventMember(ev.id, vol.id, "volunteer");
    await addEventMember(otherEv.id, outsider.id, "volunteer");

    const headCookie = getAuthCookie(head);
    const volCookie = getAuthCookie(vol);
    const outsiderCookie = getAuthCookie(outsider);

    // Reject spoofed file claiming to be PNG but containing plain text
    const badUpload = await request(app)
      .post("/api/campaigns/attachments")
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id)
      .attach("image", Buffer.from("not-really-an-image"), {
        filename: "fake.png",
        contentType: "image/png",
      });
    assert.equal(badUpload.status, 400);

    // Upload 2 valid images (PNG + JPEG)
    const up1 = await request(app)
      .post("/api/campaigns/attachments")
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id)
      .attach("image", VALID_PNG, { filename: "poster.png", contentType: "image/png" });
    assert.equal(up1.status, 201);

    const up2 = await request(app)
      .post("/api/campaigns/attachments")
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id)
      .attach("image", VALID_JPEG, { filename: "schedule.jpg", contentType: "image/jpeg" });
    assert.equal(up2.status, 201);

    const att1 = up1.body.attachment;
    const att2 = up2.body.attachment;

    // Event member can fetch attachment, cross-event outsider gets 403/404, anonymous gets 401
    const anonGet = await request(app).get(`/api/attachments/${att1.id}/file`);
    assert.equal(anonGet.status, 401);

    const outsiderGet = await request(app)
      .get(`/api/attachments/${att1.id}/file`)
      .set("Cookie", outsiderCookie)
      .set("X-Event-Id", otherEv.id);
    assert.equal(outsiderGet.status, 403);

    const memberGet = await request(app)
      .get(`/api/attachments/${att1.id}/file`)
      .set("Cookie", volCookie)
      .set("X-Event-Id", ev.id);
    assert.equal(memberGet.status, 200);
    assert.equal(Buffer.compare(memberGet.body, VALID_PNG), 0);

    // Create a NOT_CONTACTED contact owned by vol
    const cRes = await db.query(
      `INSERT INTO orca.contacts (event_id, owner_id, name, phone, response_status)
       VALUES ($1, $2, 'Aarav', '+919811122233', 'NOT_CONTACTED') RETURNING id`,
      [ev.id, vol.id]
    );
    const contactId = cRes.rows[0].id;

    // Look up auto-created "all" smart group
    const grpRes = await request(app)
      .get("/api/groups")
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id)
      .expect(200);
    const allGroup = grpRes.body.groups.find((g) => g.rule_key === "all");
    assert.ok(allGroup);

    // Launch text-only campaign + multi-image campaign
    const textCamp = await request(app)
      .post("/api/campaigns")
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id)
      .send({
        name: "Text Wave",
        channel: "whatsapp",
        audienceType: "group",
        audienceGroupId: allGroup.id,
        bodyTemplate: "Hello {{Name}}",
      });
    assert.equal(textCamp.status, 201);

    const imgCamp = await request(app)
      .post("/api/campaigns")
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id)
      .send({
        name: "Poster Wave",
        channel: "whatsapp",
        audienceType: "group",
        audienceGroupId: allGroup.id,
        bodyTemplate: "Poster inside!",
        attachmentIds: [att1.id, att2.id],
      });
    assert.equal(imgCamp.status, 201);

    // NOT_CONTACTED contact automatically transitions to PENDING once included in campaign
    const cCheck = await db.query("SELECT response_status::text FROM orca.contacts WHERE id = $1", [contactId]);
    assert.equal(cCheck.rows[0].response_status, "PENDING");

    // Delete unused attachment flow
    const extraUpload = await request(app)
      .post("/api/campaigns/attachments")
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id)
      .attach("image", VALID_PNG, { filename: "extra.png", contentType: "image/png" });
    assert.equal(extraUpload.status, 201);
    const delAtt = await request(app)
      .delete(`/api/campaigns/attachments/${extraUpload.body.attachment.id}`)
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id);
    assert.equal(delAtt.status, 200);
  });

  test("WhatsApp worker pairs, fetches campaign images via API, reports result/receipt, and stops on revoke (401)", async () => {
    const ev = await createTestEvent({ name: "RoboExpo", testMode: false });
    const head = await createTestUser({ name: "Head", email: "headw@orca.org", role: "head" });
    const vol = await createTestUser({ name: "Vol Worker", email: "volw@orca.org", role: "volunteer" });
    await addEventMember(ev.id, head.id, "head");
    await addEventMember(ev.id, vol.id, "volunteer");

    const headCookie = getAuthCookie(head);
    const volCookie = getAuthCookie(vol);

    // Pair device
    const codeRes = await request(app)
      .post("/api/whatsapp/pair-code")
      .set("Cookie", volCookie)
      .set("X-Event-Id", ev.id);
    assert.equal(codeRes.status, 201);

    const pairRes = await request(app)
      .post("/api/worker/pair")
      .send({ code: codeRes.body.code });
    assert.equal(pairRes.status, 200);
    const workerToken = pairRes.body.token;
    const deviceId = pairRes.body.deviceId;

    // Upload image + launch campaign for volunteer's contact
    const up = await request(app)
      .post("/api/campaigns/attachments")
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id)
      .attach("image", VALID_PNG, { filename: "invite.png", contentType: "image/png" })
      .expect(201);
    const attId = up.body.attachment.id;

    const grpRes = await request(app)
      .get("/api/groups")
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id)
      .expect(200);
    const allGroup = grpRes.body.groups.find((g) => g.rule_key === "all");

    await db.query(
      "INSERT INTO orca.contacts (event_id, owner_id, name, phone) VALUES ($1, $2, 'Maya', '+919822233344')",
      [ev.id, vol.id]
    );
    await request(app)
      .post("/api/campaigns")
      .set("Cookie", volCookie)
      .set("X-Event-Id", ev.id)
      .send({
        name: "Vol Blast",
        channel: "whatsapp",
        audienceType: "group",
        audienceGroupId: allGroup.id,
        bodyTemplate: "See invite for {{Name}}",
        attachmentIds: [attId],
      })
      .expect(201);

    // Worker fetches queue -> receives message with attachment metadata
    const qRes = await request(app)
      .get("/api/worker/queue")
      .set("Authorization", `Bearer ${workerToken}`);
    assert.equal(qRes.status, 200);
    assert.equal(qRes.body.messages.length, 1);
    assert.equal(qRes.body.messages[0].attachments.length, 1);
    assert.equal(qRes.body.messages[0].attachments[0].url, `/api/worker/attachments/${attId}`);

    // Worker downloads image bytes via Bearer token
    const imgRes = await request(app)
      .get(qRes.body.messages[0].attachments[0].url)
      .set("Authorization", `Bearer ${workerToken}`);
    assert.equal(imgRes.status, 200);
    assert.equal(Buffer.compare(imgRes.body, VALID_PNG), 0);

      // Simulate a message already marked as sent,
    // but without its WhatsApp provider message ID.
    const messageId = qRes.body.messages[0].messageId;

    await db.query(
      `UPDATE orca.campaign_messages
       SET status = 'sent',
           provider_message_id = NULL,
           sent_at = now()
       WHERE id = $1`,
      [messageId]
    );

    // Retry the send result. The backend must recover the missing ID.
    const recoveryRes = await request(app)
      .post(`/api/worker/messages/${messageId}/result`)
      .set("Authorization", `Bearer ${workerToken}`)
      .send({ ok: true, providerMessageId: "wamid-img-1" });

    assert.equal(recoveryRes.status, 200);
    assert.equal(recoveryRes.body.alreadyRecorded, true);

    // Verify that the provider ID was actually stored.
    const storedMessage = await db.query(
      `SELECT status, provider_message_id
       FROM orca.campaign_messages
       WHERE id = $1`,
      [messageId]
    );

    assert.equal(storedMessage.rows[0].status, "sent");
    assert.equal(
      storedMessage.rows[0].provider_message_id,
      "wamid-img-1"
    );

    // A different provider ID must be rejected.
    const conflictRes = await request(app)
      .post(`/api/worker/messages/${messageId}/result`)
      .set("Authorization", `Bearer ${workerToken}`)
      .send({ ok: true, providerMessageId: "wamid-different-1" });

    assert.equal(conflictRes.status, 409);

    // The original provider ID must remain unchanged.
    const finalMessage = await db.query(
      `SELECT provider_message_id
       FROM orca.campaign_messages
       WHERE id = $1`,
      [messageId]
    );

    assert.equal(
      finalMessage.rows[0].provider_message_id,
      "wamid-img-1"
    );

    // Now verify that the recovered ID can match a read receipt.

    await request(app)
      .post("/api/worker/receipts")
      .set("Authorization", `Bearer ${workerToken}`)
      .send({ providerMessageId: "wamid-img-1", status: "read" })
      .expect(200);

    // Head revokes worker device -> worker subsequently receives 401
    await request(app)
      .post(`/api/whatsapp/devices/${deviceId}/revoke`)
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id)
      .expect(200);

    const afterRevoke = await request(app)
      .get("/api/worker/queue")
      .set("Authorization", `Bearer ${workerToken}`);
    assert.equal(afterRevoke.status, 401);
  });

  test("One-way Google Sheets sync writes TEAM MEMBERS + grouped Event tabs without leaking secrets or failing app on API error", async () => {
    const ev1 = await createTestEvent({ name: "AI Conclave" });
    const ev2 = await createTestEvent({ name: "Robotics Expo" });
    const head = await createTestUser({ name: "Head Boss", email: "boss@orca.org", role: "head", password: "SecretPassword99" });
    const vol = await createTestUser({ name: "Vol Sync", email: "volsync@orca.org", role: "volunteer" });
    await addEventMember(ev1.id, head.id, "head");
    await addEventMember(ev1.id, vol.id, "volunteer");
    await addEventMember(ev2.id, head.id, "head");

    await db.query(
      `INSERT INTO orca.contacts (event_id, owner_id, name, phone, response_status)
       VALUES
         ($1, $2, 'Zara NotInt', '+919833300001', 'NOT_INTERESTED'),
         ($1, $2, 'Ananya Int', '+919833300002', 'INTERESTED'),
         ($1, $2, 'Kabir NeedTime', '+919833300003', 'NEED_TIME_TO_DECIDE'),
         ($1, NULL, 'Dev Pending', '+919833300004', 'NOT_CONTACTED')`,
      [ev1.id, vol.id]
    );

    const mockClient = createMockSheetsClient();
    const res1 = await aiBot.syncAllToGoogleSheets({
      dbPool: db,
      sheetsClientOverride: mockClient,
    });
    assert.equal(res1.synced, true);
    assert.equal(res1.teamRows, 2);
    assert.equal(res1.audienceRows, 4);

    // Check TEAM MEMBERS tab contains roles & emails, never password hashes
    const teamTab = mockClient.tabs.get("TEAM MEMBERS");
    assert.ok(teamTab && teamTab.length === 3); // header + 2 users
    assert.ok(!JSON.stringify(teamTab).includes("SecretPassword99"));
    assert.ok(!JSON.stringify(teamTab).includes("$argon2"));

    // Check Event tab sorts Interested -> Need Time -> Pending/Not Contacted -> Not Interested
    const ev1Tab = mockClient.tabs.get("AI Conclave");
    assert.equal(ev1Tab.length, 5); // header + 4 rows
    assert.equal(ev1Tab[1][1], "Ananya Int");
    assert.equal(ev1Tab[1][6], "INTERESTED");
    assert.equal(ev1Tab[2][1], "Kabir NeedTime");
    assert.equal(ev1Tab[2][6], "NEED_TIME_TO_DECIDE");
    assert.equal(ev1Tab[3][1], "Dev Pending");
    assert.equal(ev1Tab[3][6], "PENDING / NOT_CONTACTED");
    assert.equal(ev1Tab[4][1], "Zara NotInt");
    assert.equal(ev1Tab[4][6], "NOT_INTERESTED");

    // Re-running sync is idempotent (same row count) and overwrites external sheet tamper (one-way)
    ev1Tab[1][6] = "TAMPERED_IN_SHEET";
    const res2 = await aiBot.syncAllToGoogleSheets({ dbPool: db, sheetsClientOverride: mockClient });
    assert.equal(res2.synced, true);
    assert.equal(mockClient.tabs.get("AI Conclave").length, 5);
    assert.equal(mockClient.tabs.get("AI Conclave")[1][6], "INTERESTED");

    // API failure logs to sheet_sync_runs without crashing
    const failingClient = {
      spreadsheetId: "bad",
      sheets: {
        spreadsheets: {
          get: async () => { throw new Error("Simulated Google API 503"); },
        },
      },
    };
    const failRes = await aiBot.syncAllToGoogleSheets({ dbPool: db, sheetsClientOverride: failingClient });
    assert.equal(failRes.synced, false);
    const runs = await db.query("SELECT status, error_message FROM orca.sheet_sync_runs ORDER BY created_at DESC LIMIT 1");
    assert.equal(runs.rows[0].status, "failed");
    assert.match(runs.rows[0].error_message, /Simulated Google API 503/);
  });
});
