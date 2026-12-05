/**
 * ORCA | Phase 4 Tests: Contacts Spreadsheet Import, Issue Decisions, and 24-Hour Undo
 */
const { test, describe, before, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const app = require("../src/app");
const db = require("../src/db");
const {
  cleanDatabase,
  createTestUser,
  createStandardFixture,
  getAuthCookie,
} = require("./helpers");

describe("Phase 4: Contacts Spreadsheet Import", () => {
  let fixture;

  before(async () => {
    await cleanDatabase();
  });

  beforeEach(async () => {
    await cleanDatabase();
    fixture = await createStandardFixture();
  });

  after(async () => {
    await cleanDatabase();
    await db.closePool();
  });

  test("GET /api/contacts/import/template returns downloadable CSV template", async () => {
    const res = await request(app).get("/api/contacts/import/template");
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-type"], "text/csv; charset=utf-8");
    assert.ok(res.text.includes("Name,College,Phone,Email"));
    assert.ok(res.text.includes("Rahul Sharma"));
  });

  test("Upload CSV with clean, invalid-phone, missing-phone, and duplicate rows detects all issues", async () => {
    const cookie = getAuthCookie(fixture.volunteer);

    // Pre-insert an existing contact into the event to trigger duplicate check
    await db.query(
      `INSERT INTO orca.contacts (event_id, owner_id, name, phone, email)
       VALUES ($1, $2, 'Existing Contact', '+919999999999', 'existing@college.edu')`,
      [fixture.event.id, fixture.coordinator.id]
    );

    const csvContent =
`Name,College,Phone,Email
Clean Student 1,IIT Madras,9876543210,clean1@college.edu
Clean Student 2,NIT Trichy,+919876543211,clean2@college.edu
Missing Phone,SRM,,missing@college.edu
Invalid Phone,VIT,12345,badphone@college.edu
Duplicate Student,Anna Univ,9999999999,existing@college.edu
`;

    const uploadRes = await request(app)
      .post("/api/contacts/import/upload")
      .set("Cookie", cookie)
      .set("X-Event-Id", fixture.event.id)
      .attach("file", Buffer.from(csvContent, "utf8"), "test_students.csv");

    assert.equal(uploadRes.status, 201);
    assert.equal(uploadRes.body.rowsTotal, 5);
    assert.equal(uploadRes.body.rowsReady, 2);
    assert.equal(uploadRes.body.issues.length, 3);

    const issueTypes = uploadRes.body.issues.map((i) => i.issue_type);
    assert.ok(issueTypes.includes("phone_missing"));
    assert.ok(issueTypes.includes("phone_invalid"));
    assert.ok(issueTypes.includes("duplicate"));

    const batchId = uploadRes.body.batchId;

    // 2. Attempt commit without resolving issues -> should fail with 400 UNRESOLVED_ISSUES
    const earlyCommitRes = await request(app)
      .post(`/api/contacts/import/${batchId}/commit`)
      .set("Cookie", cookie)
      .set("X-Event-Id", fixture.event.id)
      .send({ consent: true });

    assert.equal(earlyCommitRes.status, 400);
    assert.equal(earlyCommitRes.body.error.code, "UNRESOLVED_ISSUES");

    // 3. Resolve issues: fix phone, keep missing phone, skip duplicate
    const missingIssue = uploadRes.body.issues.find((i) => i.issue_type === "phone_missing");
    const invalidIssue = uploadRes.body.issues.find((i) => i.issue_type === "phone_invalid");
    const dupIssue = uploadRes.body.issues.find((i) => i.issue_type === "duplicate");

    const patchRes = await request(app)
      .patch(`/api/contacts/import/${batchId}/issues`)
      .set("Cookie", cookie)
      .set("X-Event-Id", fixture.event.id)
      .send({
        decisions: [
          { issueId: missingIssue.id, decision: "keep" },
          { issueId: invalidIssue.id, decision: "fix", fixedPhone: "9123456789" },
          { issueId: dupIssue.id, decision: "skip" },
        ],
      });

    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.body.remainingIssues, 0);

    // 4. Attempt commit without consent checkbox -> should fail validation
    const noConsentRes = await request(app)
      .post(`/api/contacts/import/${batchId}/commit`)
      .set("Cookie", cookie)
      .set("X-Event-Id", fixture.event.id)
      .send({ consent: false });

    assert.equal(noConsentRes.status, 400);
    assert.equal(noConsentRes.body.error.code, "VALIDATION_ERROR");

    // 5. Commit import with consent -> success
    const commitRes = await request(app)
      .post(`/api/contacts/import/${batchId}/commit`)
      .set("Cookie", cookie)
      .set("X-Event-Id", fixture.event.id)
      .send({ consent: true });

    assert.equal(commitRes.status, 200);
    assert.equal(commitRes.body.ok, true);
    // 2 ready + 1 keep (missing phone) + 1 fix = 4 imported
    assert.equal(commitRes.body.rowsImported, 4);
    assert.ok(commitRes.body.undoUntil);

    // Verify contacts were inserted into database under the volunteer owner
    const contactsRes = await db.query(
      "SELECT id, name, phone, email, owner_id FROM orca.contacts WHERE import_batch_id = $1",
      [batchId]
    );
    assert.equal(contactsRes.rows.length, 4);
    assert.ok(contactsRes.rows.every((c) => c.owner_id === fixture.volunteer.id));

    // Verify fixed phone was properly normalized to E.164
    const fixedContact = contactsRes.rows.find((c) => c.name === "Invalid Phone");
    assert.equal(fixedContact.phone, "+919123456789");

    // 6. Test 24-hour undo
    const undoRes = await request(app)
      .post(`/api/contacts/import/${batchId}/undo`)
      .set("Cookie", cookie)
      .set("X-Event-Id", fixture.event.id);

    assert.equal(undoRes.status, 200);
    assert.equal(undoRes.body.deletedCount, 4);

    // Verify contacts were deleted
    const afterUndoContacts = await db.query(
      "SELECT count(*)::int AS count FROM orca.contacts WHERE import_batch_id = $1",
      [batchId]
    );
    assert.equal(afterUndoContacts.rows[0].count, 0);

    // Undoing again should fail
    const repeatUndoRes = await request(app)
      .post(`/api/contacts/import/${batchId}/undo`)
      .set("Cookie", cookie)
      .set("X-Event-Id", fixture.event.id);

    assert.equal(repeatUndoRes.status, 400);
    assert.equal(repeatUndoRes.body.error.code, "CANNOT_UNDO");
  });
});
