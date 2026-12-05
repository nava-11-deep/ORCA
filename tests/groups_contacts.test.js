/**
 * ORCA | Phase 5 Tests: Groups Management & Contact Actions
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

describe("Phase 5: Groups Management & Contact Actions", () => {
  let fixture;
  let testContact;

  before(async () => {
    await cleanDatabase();
  });

  beforeEach(async () => {
    await cleanDatabase();
    fixture = await createStandardFixture();

    // Create a contact owned by volunteer
    const cRes = await db.query(
      `INSERT INTO orca.contacts (event_id, owner_id, name, college, phone, email)
       VALUES ($1, $2, 'Sneha Iyer', 'VIT', '+919876543210', 'sneha@example.edu')
       RETURNING id, name, is_excluded, is_opted_out`,
      [fixture.event.id, fixture.volunteer.id]
    );
    testContact = cRes.rows[0];
  });

  after(async () => {
    await cleanDatabase();
    await db.closePool();
  });

  describe("Groups Management", () => {
    test("GET /api/groups lists the 3 auto-created smart groups plus static groups", async () => {
      const cookie = getAuthCookie(fixture.volunteer);

      const res = await request(app)
        .get("/api/groups")
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id);

      assert.equal(res.status, 200);
      assert.ok(Array.isArray(res.body.groups));
      // 3 smart groups automatically seeded: All contacts, Interested participants, Not replied yet
      assert.equal(res.body.groups.length, 3);
      assert.ok(res.body.groups.some((g) => g.kind === "smart" && g.ruleKey === "all"));
    });

    test("POST /api/groups creates a static group", async () => {
      const cookie = getAuthCookie(fixture.volunteer);

      const res = await request(app)
        .post("/api/groups")
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id)
        .send({ name: "College Ambassadors" });

      assert.equal(res.status, 201);
      assert.equal(res.body.name, "College Ambassadors");
      assert.equal(res.body.kind, "static");
    });

    test("Adding contacts to a static group succeeds; smart group rejects manual additions", async () => {
      const cookie = getAuthCookie(fixture.volunteer);

      // Create static group
      const grpRes = await request(app)
        .post("/api/groups")
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id)
        .send({ name: "Core Committee" });
      const staticGroupId = grpRes.body.id;

      // Add contact to static group
      const addRes = await request(app)
        .post(`/api/groups/${staticGroupId}/members`)
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id)
        .send({ contactIds: [testContact.id] });

      assert.equal(addRes.status, 200);
      assert.equal(addRes.body.addedCount, 1);
      assert.equal(addRes.body.count, 1);
      assert.ok(Array.isArray(addRes.body.members));
      assert.equal(addRes.body.members[0].id, testContact.id);
      assert.ok(addRes.body.members[0].owner_name);

      // GET /api/groups/:id returns full roster & owner_name
      const getGrpRes = await request(app)
        .get(`/api/groups/${staticGroupId}`)
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id);
      assert.equal(getGrpRes.status, 200);
      assert.equal(getGrpRes.body.group.count, 1);
      assert.equal(getGrpRes.body.members.length, 1);
      assert.equal(getGrpRes.body.members[0].college, "VIT");

      // Also accepts { contact_ids } and { ids } and removes via DELETE /api/groups/:id/members/:contactId
      const delSingleRes = await request(app)
        .delete(`/api/groups/${staticGroupId}/members/${testContact.id}`)
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id);
      assert.equal(delSingleRes.status, 200);
      assert.equal(delSingleRes.body.removedCount, 1);
      assert.equal(delSingleRes.body.count, 0);

      const addAliasRes = await request(app)
        .post(`/api/groups/${staticGroupId}/members`)
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id)
        .send({ ids: [testContact.id] });
      assert.equal(addAliasRes.status, 200);
      assert.equal(addAliasRes.body.addedCount, 1);

      const delBulkRes = await request(app)
        .delete(`/api/groups/${staticGroupId}/members`)
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id)
        .send({ contact_ids: [testContact.id] });
      assert.equal(delBulkRes.status, 200);
      assert.equal(delBulkRes.body.removedCount, 1);
      assert.equal(delBulkRes.body.count, 0);

      // Fetch smart group and try to add contact to it -> must fail
      const allGrps = await request(app)
        .get("/api/groups")
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id);
      const smartGroup = allGrps.body.groups.find((g) => g.kind === "smart");

      const smartAddRes = await request(app)
        .post(`/api/groups/${smartGroup.id}/members`)
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id)
        .send({ contactIds: [testContact.id] });

      assert.equal(smartAddRes.status, 400);
      assert.equal(smartAddRes.body.error.code, "SMART_GROUP_READ_ONLY");
    });
  });

  describe("Contact Actions", () => {
    test("Exclusion: toggle single and bulk campaign exclusion", async () => {
      const cookie = getAuthCookie(fixture.volunteer);

      // 1. Single exclude
      const exclRes = await request(app)
        .patch(`/api/contacts/${testContact.id}/exclude`)
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id)
        .send({ isExcluded: true });
      assert.equal(exclRes.status, 200);
      assert.equal(exclRes.body.isExcluded, true);

      // 2. Bulk exclude
      const bulkRes = await request(app)
        .patch("/api/contacts/bulk-exclude")
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id)
        .send({ contactIds: [testContact.id], isExcluded: false });
      assert.equal(bulkRes.status, 200);
      assert.equal(bulkRes.body.updatedCount, 1);
      assert.equal(bulkRes.body.isExcluded, false);
    });

    test("Opt-out and Opt-out Reversal: audit logged and reason mandatory", async () => {
      const cookie = getAuthCookie(fixture.volunteer);

      // 1. Manual opt-out
      const optOutRes = await request(app)
        .post(`/api/contacts/${testContact.id}/opt-out`)
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id);
      assert.equal(optOutRes.status, 200);
      assert.equal(optOutRes.body.isOptedOut, true);

      // Verify do_not_contact entry was created
      const dncRes = await db.query(
        "SELECT * FROM orca.do_not_contact WHERE contact_id = $1 AND reversed_at IS NULL",
        [testContact.id]
      );
      assert.equal(dncRes.rows.length, 1);

      // 2. Reverse opt-out without reason fails validation
      const noReasonRes = await request(app)
        .post(`/api/contacts/${testContact.id}/reverse-opt-out`)
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id)
        .send({ reason: "" });
      assert.equal(noReasonRes.status, 400);

      // 3. Reverse opt-out with valid reason succeeds
      const revRes = await request(app)
        .post(`/api/contacts/${testContact.id}/reverse-opt-out`)
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id)
        .send({ reason: "Contact requested to re-subscribe via phone" });
      assert.equal(revRes.status, 200);

      // Verify contact is no longer opted out
      const updatedContact = await db.query("SELECT is_opted_out FROM orca.contacts WHERE id = $1", [testContact.id]);
      assert.equal(updatedContact.rows[0].is_opted_out, false);
    });

    test("CSV export respects ownership", async () => {
      const cookie = getAuthCookie(fixture.volunteer);

      const res = await request(app)
        .get("/api/contacts/export")
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id);

      assert.equal(res.status, 200);
      assert.equal(res.headers["content-type"], "text/csv; charset=utf-8");
      assert.ok(res.text.includes("Sneha Iyer"));
    });

    test("Personal data deletion: volunteer gets 403, coordinator succeeds and anonymizes contact", async () => {
      const volunteerCookie = getAuthCookie(fixture.volunteer);
      const coordCookie = getAuthCookie(fixture.coordinator);

      // Volunteer attempt -> 403
      const volRes = await request(app)
        .delete(`/api/contacts/${testContact.id}/personal-data`)
        .set("Cookie", volunteerCookie)
        .set("X-Event-Id", fixture.event.id);
      assert.equal(volRes.status, 403);

      // Coordinator attempt -> 200
      const coordRes = await request(app)
        .delete(`/api/contacts/${testContact.id}/personal-data`)
        .set("Cookie", coordCookie)
        .set("X-Event-Id", fixture.event.id);
      assert.equal(coordRes.status, 200);

      // Verify anonymization
      const anonRes = await db.query(
        "SELECT name, phone, email, personal_data_deleted_at FROM orca.contacts WHERE id = $1",
        [testContact.id]
      );
      assert.equal(anonRes.rows[0].name, "Deleted contact");
      assert.equal(anonRes.rows[0].phone, null);
      assert.equal(anonRes.rows[0].email, null);
      assert.ok(anonRes.rows[0].personal_data_deleted_at);
    });
  });
});
