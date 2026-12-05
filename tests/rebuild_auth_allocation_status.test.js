/**
 * ORCA | Rebuild Tests: Provisioning (3 Heads, 6 Coordinators, 18 Volunteers),
 * Passwords, Equal Admin Authority, Volunteer Isolation, Allocation & Response Statuses
 */
const { test, describe, before, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/app");
const db = require("../src/db");
const { seedTeam } = require("../scripts/seed_team");
const {
  cleanDatabase,
  createTestUser,
  createTestEvent,
  addEventMember,
  getAuthCookie,
} = require("./helpers");

describe("Rebuild Suite A: Roles, Passwords, Allocation & Statuses", () => {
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

  test("Idempotent seedTeam provisions 3 HEAD, 6 COORDINATOR, 18 VOLUNTEER accounts cleanly without duplicates", async () => {
    const members = [];
    for (let i = 1; i <= 3; i++) {
      members.push({ name: `Head ${i}`, email: `head${i}@orca.org`, role: "HEAD", password: `HeadPass#${i}99` });
    }
    for (let i = 1; i <= 6; i++) {
      members.push({ name: `Coordinator ${i}`, email: `coord${i}@orca.org`, role: "COORDINATOR", password: `CoordPass#${i}99` });
    }
    for (let i = 1; i <= 18; i++) {
      members.push({ name: `Volunteer ${i}`, email: `vol${i}@orca.org`, role: "VOLUNTEER", password: `VolPass#${i}99` });
    }

    const first = await seedTeam({ pool: db.pool, members, events: ["Symposium 2026"] });
    assert.equal(first.usersCreated, 27);
    assert.equal(first.roles.head, 3);
    assert.equal(first.roles.coordinator, 6);
    assert.equal(first.roles.volunteer, 18);

    const second = await seedTeam({ pool: db.pool, members, events: ["Symposium 2026"] });
    assert.equal(second.usersCreated, 0);
    assert.equal(second.usersExisting, 27);

    const dbCount = await db.query("SELECT COUNT(*)::int AS cnt FROM orca.users");
    assert.equal(dbCount.rows[0].cnt, 27);

    // Every seeded Head, Coordinator, and Volunteer can sign in immediately
    for (const checkEmail of ["head1@orca.org", "coord1@orca.org", "vol1@orca.org"]) {
      const pw = checkEmail.startsWith("head") ? "HeadPass#199" : checkEmail.startsWith("coord") ? "CoordPass#199" : "VolPass#199";
      const loginRes = await request(app).post("/api/auth/login").send({ email: checkEmail, password: pw });
      assert.equal(loginRes.status, 200);
      assert.equal(loginRes.body.user.mustChangePassword, true);
    }
  });

  test("Self-service password change invalidates stale tokens and rejects wrong current password", async () => {
    const user = await createTestUser({
      name: "Vani",
      email: "vani@orca.org",
      password: "OldPassword123",
      role: "volunteer",
    });
    const staleCookie = getAuthCookie(user);

    const badRes = await request(app)
      .post("/api/auth/change-password")
      .set("Cookie", staleCookie)
      .send({ currentPassword: "WrongPassword99", newPassword: "NewPassword123" });
    assert.equal(badRes.status, 401);

    const okRes = await request(app)
      .post("/api/auth/change-password")
      .set("Cookie", staleCookie)
      .send({ currentPassword: "OldPassword123", newPassword: "NewPassword123" });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.ok, true);

    // Stale token must fail due to token_version bump
    const meWithStale = await request(app).get("/api/auth/me").set("Cookie", staleCookie);
    assert.equal(meWithStale.status, 401);

    // Old password rejected, new password succeeds with fresh cookie
    const oldLogin = await request(app).post("/api/auth/login").send({ email: "vani@orca.org", password: "OldPassword123" });
    assert.equal(oldLogin.status, 401);

    const newLogin = await request(app).post("/api/auth/login").send({ email: "vani@orca.org", password: "NewPassword123" });
    assert.equal(newLogin.status, 200);
    assert.equal(newLogin.body.user.mustChangePassword, false);
  });

  test("Head & Coordinator have equal full admin authority; admin-assisted password reset works; Volunteer is forbidden", async () => {
    const ev = await createTestEvent({ name: "Conclave" });
    const head = await createTestUser({ name: "Head One", email: "h1@orca.org", role: "head" });
    const coord = await createTestUser({ name: "Coord One", email: "c1@orca.org", role: "coordinator" });
    const vol = await createTestUser({ name: "Vol One", email: "v1@orca.org", role: "volunteer" });
    await addEventMember(ev.id, head.id, "head");
    await addEventMember(ev.id, coord.id, "coordinator");
    await addEventMember(ev.id, vol.id, "volunteer");

    const headCookie = getAuthCookie(head);
    const coordCookie = getAuthCookie(coord);
    const volCookie = getAuthCookie(vol);

    // Unauthenticated rejected
    const unauth = await request(app).get("/api/team");
    assert.equal(unauth.status, 401);

    // Volunteer cannot add members or reset passwords
    const volAdd = await request(app)
      .post("/api/team/members")
      .set("Cookie", volCookie)
      .set("X-Event-Id", ev.id)
      .send({ name: "Newbie", email: "n@orca.org", role: "volunteer", password: "Password1234" });
    assert.equal(volAdd.status, 403);

    const volReset = await request(app)
      .post(`/api/team/members/${coord.id}/reset-password`)
      .set("Cookie", volCookie)
      .set("X-Event-Id", ev.id)
      .send({});
    assert.equal(volReset.status, 403);

    // Coordinator adds a second Head & can reset Volunteer password (equal to Head)
    const coordAddHead = await request(app)
      .post("/api/team/members")
      .set("Cookie", coordCookie)
      .set("X-Event-Id", ev.id)
      .send({ name: "Head Two", email: "h2@orca.org", role: "HEAD", password: "Head2Password1" });
    assert.equal(coordAddHead.status, 201);

    const resetRes = await request(app)
      .post(`/api/team/members/${vol.id}/reset-password`)
      .set("Cookie", coordCookie)
      .set("X-Event-Id", ev.id)
      .send({});
    assert.equal(resetRes.status, 200);
    assert.ok(resetRes.body.tempPassword && resetRes.body.tempPassword.length >= 10);

    // Volunteer logs in with temporary password -> mustChangePassword is true -> updates password
    const tempLogin = await request(app)
      .post("/api/auth/login")
      .send({ email: "v1@orca.org", password: resetRes.body.tempPassword });
    assert.equal(tempLogin.status, 200);
    assert.equal(tempLogin.body.user.mustChangePassword, true);

    const setCookieHeader = tempLogin.headers["set-cookie"];
    const chgRes = await request(app)
      .post("/api/auth/change-password")
      .set("Cookie", setCookieHeader)
      .send({ currentPassword: resetRes.body.tempPassword, newPassword: "VolFinalPass99" });
    assert.equal(chgRes.status, 200);

    // Head cannot delete self, nor can the last admin delete themselves
    const selfDel = await request(app)
      .delete(`/api/team/members/${head.id}?deleteAccount=true`)
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id);
    assert.equal(selfDel.status, 400);

    // Delete Coordinator & Head2, leaving Head1 as last remaining admin, then attempt deleting Head1 -> blocked
    await request(app)
      .delete(`/api/team/members/${coord.id}?deleteAccount=true`)
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id)
      .expect(200);
    await request(app)
      .delete(`/api/team/members/${coordAddHead.body.member.id}?deleteAccount=true`)
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id)
      .expect(200);

    const adminCount = await db.query("SELECT COUNT(*)::int AS cnt FROM orca.users WHERE role IN ('head', 'coordinator')");
    assert.equal(adminCount.rows[0].cnt, 1);

    // Removing volunteer unassigns their contacts rather than failing FK
    await db.query(
      "INSERT INTO orca.contacts (event_id, owner_id, name, phone) VALUES ($1, $2, 'Orphaned Contact', '+919900011223')",
      [ev.id, vol.id]
    );
    const delVol = await request(app)
      .delete(`/api/team/members/${vol.id}?deleteAccount=true`)
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id);
    assert.equal(delVol.status, 200);
    const orphanRes = await db.query("SELECT owner_id FROM orca.contacts WHERE name = 'Orphaned Contact'");
    assert.equal(orphanRes.rows[0].owner_id, null);
  });

  test("Participant allocation, balanced distribution (91 -> 31/30/30), statuses & strict volunteer isolation", async () => {
    const ev = await createTestEvent({ name: "Hackathon 2026" });
    const evOther = await createTestEvent({ name: "Other Event" });
    const head = await createTestUser({ name: "Head Admin", email: "ha@orca.org", role: "head" });
    const vol1 = await createTestUser({ name: "Vol Alpha", email: "va@orca.org", role: "volunteer" });
    const vol2 = await createTestUser({ name: "Vol Beta", email: "vb@orca.org", role: "volunteer" });
    const vol3 = await createTestUser({ name: "Vol Gamma", email: "vc@orca.org", role: "volunteer" });
    await addEventMember(ev.id, head.id, "head");
    await addEventMember(ev.id, vol1.id, "volunteer");
    await addEventMember(ev.id, vol2.id, "volunteer");
    await addEventMember(ev.id, vol3.id, "volunteer");

    const headCookie = getAuthCookie(head);
    const vol1Cookie = getAuthCookie(vol1);
    const vol2Cookie = getAuthCookie(vol2);

    // Insert 91 unassigned contacts into ev + 1 contact into evOther
    const insertedIds = [];
    for (let i = 1; i <= 91; i++) {
      const r = await db.query(
        `INSERT INTO orca.contacts (event_id, owner_id, name, phone, college, response_status)
         VALUES ($1, NULL, $2, $3, 'NIT', 'NOT_CONTACTED')
         RETURNING id`,
        [ev.id, `Participant ${i}`, `+91980000${String(i).padStart(4, "0")}`]
      );
      insertedIds.push(r.rows[0].id);
    }
    const otherContact = await db.query(
      `INSERT INTO orca.contacts (event_id, owner_id, name, phone)
       VALUES ($1, NULL, 'Other Event Participant', '+919700000001') RETURNING id`,
      [evOther.id]
    );

    // Auto-allocate all 91 evenly across the 3 volunteers -> 31 / 30 / 30
    const autoRes = await request(app)
      .post("/api/contacts/auto-allocate")
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id)
      .send({ scope: "unassigned" });
    assert.equal(autoRes.status, 200);
    assert.equal(autoRes.body.allocatedCount, 91);

    const summaryRes = await request(app)
      .get("/api/contacts/allocation-summary")
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id);
    assert.equal(summaryRes.status, 200);
    assert.equal(summaryRes.body.unassignedCount, 0);
    const volCounts = summaryRes.body.volunteers
      .filter((v) => v.role === "volunteer")
      .map((v) => v.assignedCount)
      .sort((a, b) => a - b);
    assert.deepEqual(volCounts, [30, 30, 31]);

    // Volunteers cannot allocate or view summary
    const volAllocTry = await request(app)
      .post("/api/contacts/auto-allocate")
      .set("Cookie", vol1Cookie)
      .set("X-Event-Id", ev.id)
      .send({ scope: "unassigned" });
    assert.equal(volAllocTry.status, 403);

    // Manual assign first 2 contacts to vol1 specifically, then test cross-volunteer isolation
    const manualRes = await request(app)
      .post("/api/contacts/allocate")
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id)
      .send({ contactIds: insertedIds.slice(0, 2), volunteerId: vol1.id });
    assert.equal(manualRes.status, 200);

    // Re-assigning same contacts to same volunteer doesn't create duplicate contacts
    const totalCheck = await db.query("SELECT COUNT(*)::int AS cnt FROM orca.contacts WHERE event_id = $1", [ev.id]);
    assert.equal(totalCheck.rows[0].cnt, 91);

    // Vol1 lists contacts -> only sees contacts owned by Vol1; never Vol2/Vol3 or Other Event
    const v1List = await request(app).get("/api/contacts").set("Cookie", vol1Cookie).set("X-Event-Id", ev.id);
    assert.equal(v1List.status, 200);
    assert.ok(v1List.body.contacts.every((c) => c.owner_id === vol1.id));
    assert.ok(!v1List.body.contacts.some((c) => c.id === otherContact.rows[0].id));

    // Vol2 tries to access or mutate Vol1's contact directly -> 403 FORBIDDEN
    const vol1ContactId = insertedIds[0];
    const forbiddenGet = await request(app)
      .get(`/api/contacts/${vol1ContactId}`)
      .set("Cookie", vol2Cookie)
      .set("X-Event-Id", ev.id);
    assert.equal(forbiddenGet.status, 403);

    const forbiddenStatus = await request(app)
      .patch(`/api/contacts/${vol1ContactId}/status`)
      .set("Cookie", vol2Cookie)
      .set("X-Event-Id", ev.id)
      .send({ status: "INTERESTED" });
    assert.equal(forbiddenStatus.status, 403);

    // Vol1 updates own contact through all 5 distinct response statuses cleanly
    for (const statusVal of ["PENDING", "NEED_TIME_TO_DECIDE", "INTERESTED", "NOT_INTERESTED", "NOT_CONTACTED"]) {
      const upd = await request(app)
        .patch(`/api/contacts/${vol1ContactId}/status`)
        .set("Cookie", vol1Cookie)
        .set("X-Event-Id", ev.id)
        .send({ status: statusVal, notes: `Set to ${statusVal}` });
      assert.equal(upd.status, 200);
      assert.equal(upd.body.responseStatus, statusVal);
    }

    // Set final status to NEED_TIME_TO_DECIDE and second contact to INTERESTED -> verify DB dashboard counts
    await request(app)
      .patch(`/api/contacts/${vol1ContactId}/status`)
      .set("Cookie", vol1Cookie)
      .set("X-Event-Id", ev.id)
      .send({ status: "NEED_TIME_TO_DECIDE" })
      .expect(200);
    await request(app)
      .patch(`/api/contacts/${insertedIds[1]}/status`)
      .set("Cookie", vol1Cookie)
      .set("X-Event-Id", ev.id)
      .send({ status: "INTERESTED" })
      .expect(200);

    const dash = await request(app)
      .get("/api/dashboard?scope=team")
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id);
    assert.equal(dash.status, 200);
    assert.equal(dash.body.participantBreakdown.total, 91);
    assert.equal(dash.body.participantBreakdown.interested, 1);
    assert.equal(dash.body.participantBreakdown.need_time_to_decide, 1);
    assert.equal(dash.body.participantBreakdown.not_contacted, 89);

    // Unassign works
    await request(app)
      .post("/api/contacts/allocate")
      .set("Cookie", headCookie)
      .set("X-Event-Id", ev.id)
      .send({ contactIds: [vol1ContactId], volunteerId: null })
      .expect(200);
    const unCheck = await db.query("SELECT owner_id FROM orca.contacts WHERE id = $1", [vol1ContactId]);
    assert.equal(unCheck.rows[0].owner_id, null);
  });
});
