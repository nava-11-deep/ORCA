/**
 * ORCA | Phase 3 Tests: Team Management, Invites & Password Recovery
 */
const { test, describe, before, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const app = require("../src/app");
const db = require("../src/db");
const emailStub = require("../src/services/emailStub");
const {
  cleanDatabase,
  createTestUser,
  createStandardFixture,
  getAuthCookie,
} = require("./helpers");

describe("Phase 3: Team Management & Password Recovery", () => {
  let fixture;

  before(async () => {
    await cleanDatabase();
  });

  beforeEach(async () => {
    await cleanDatabase();
    emailStub.clearSentEmails();
    fixture = await createStandardFixture();
  });

  after(async () => {
    await cleanDatabase();
    await db.closePool();
  });

  describe("GET /api/team", () => {
    test("Returns roster of members for active event", async () => {
      const cookie = getAuthCookie(fixture.volunteer);

      const res = await request(app)
        .get("/api/team")
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id);

      assert.equal(res.status, 200);
      assert.ok(Array.isArray(res.body.members));
      assert.equal(res.body.members.length, 2);

      const roles = res.body.members.map((m) => m.role);
      assert.ok(roles.includes("coordinator"));
      assert.ok(roles.includes("volunteer"));
    });
  });

  describe("POST /api/team/invites", () => {
    test("Coordinator can create invite, triggering email stub delivery", async () => {
      const cookie = getAuthCookie(fixture.coordinator);
      const inviteEmail = "new_volunteer@example.com";

      const res = await request(app)
        .post("/api/team/invites")
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id)
        .send({
          email: inviteEmail,
          role: "volunteer",
        });

      assert.equal(res.status, 201);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.email, inviteEmail);
      assert.equal(res.body.role, "volunteer");
      assert.equal(res.body.token, undefined, "Raw token must NOT be returned in response");

      // Verify email was dispatched via stub
      const lastEmail = emailStub.getLastSentEmail();
      assert.ok(lastEmail);
      assert.equal(lastEmail.type, "invite");
      assert.equal(lastEmail.to, inviteEmail);
      assert.ok(lastEmail.token);
      assert.ok(lastEmail.link.includes(lastEmail.token));

      // Verify activity_log was written
      const logRes = await db.query(
        "SELECT * FROM orca.activity_log WHERE event_id = $1 AND kind = 'status'",
        [fixture.event.id]
      );
      assert.ok(logRes.rows.length > 0);
      assert.equal(logRes.rows[0].detail, "Sent team invitation");
    });

    test("Volunteer attempting to create invite gets 403 Forbidden", async () => {
      const cookie = getAuthCookie(fixture.volunteer);

      const res = await request(app)
        .post("/api/team/invites")
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id)
        .send({
          email: "another_volunteer@example.com",
          role: "volunteer",
        });

      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, "FORBIDDEN");
    });

    test("Inviting an existing event member returns 400 ALREADY_MEMBER", async () => {
      const cookie = getAuthCookie(fixture.coordinator);

      const res = await request(app)
        .post("/api/team/invites")
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id)
        .send({
          email: fixture.volunteer.email,
          role: "volunteer",
        });

      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "ALREADY_MEMBER");
    });
  });

  describe("POST /api/auth/accept-invite", () => {
    test("Accepting a valid invite creates account, adds to event_members, and logs activity", async () => {
      // 1. Create invite
      const cookie = getAuthCookie(fixture.coordinator);
      const inviteEmail = "fresh_user@example.com";

      await request(app)
        .post("/api/team/invites")
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id)
        .send({
          email: inviteEmail,
          role: "volunteer",
        });

      const inviteToken = emailStub.getLastSentEmail().token;

      // 2. Accept invite
      const acceptRes = await request(app)
        .post("/api/auth/accept-invite")
        .send({
          token: inviteToken,
          name: "Fresh Volunteer",
          password: "strongpassword123",
        });

      assert.equal(acceptRes.status, 200);
      assert.equal(acceptRes.body.ok, true);
      assert.ok(acceptRes.body.userId);

      // Verify membership exists
      const memRes = await db.query(
        "SELECT * FROM orca.event_members WHERE event_id = $1 AND user_id = $2",
        [fixture.event.id, acceptRes.body.userId]
      );
      assert.equal(memRes.rows.length, 1);
      assert.equal(memRes.rows[0].role, "volunteer");

      // 3. Re-using same token fails
      const reuseRes = await request(app)
        .post("/api/auth/accept-invite")
        .send({
          token: inviteToken,
          name: "Fresh Volunteer",
          password: "strongpassword123",
        });
      assert.equal(reuseRes.status, 400);
      assert.equal(reuseRes.body.error.code, "INVALID_TOKEN");
    });
  });

  describe("Password Recovery: Forgot & Reset", () => {
    test("Forgot password always returns generic 200 message (no account leakage)", async () => {
      // For existing user
      const res1 = await request(app)
        .post("/api/auth/forgot-password")
        .send({ email: fixture.volunteer.email });
      assert.equal(res1.status, 200);
      assert.ok(res1.body.message.includes("If an account exists"));
      assert.ok(emailStub.getLastSentEmail());

      // For non-existent user
      emailStub.clearSentEmails();
      const res2 = await request(app)
        .post("/api/auth/forgot-password")
        .send({ email: "doesnotexist@example.com" });
      assert.equal(res2.status, 200);
      assert.ok(res2.body.message.includes("If an account exists"));
      assert.equal(emailStub.getLastSentEmail(), null, "Stub email should not send for unknown user");
    });

    test("Reset password succeeds with valid token and enforces minimum password length", async () => {
      // Request reset
      await request(app)
        .post("/api/auth/forgot-password")
        .send({ email: fixture.volunteer.email });

      const resetToken = emailStub.getLastSentEmail().token;

      // Fail with <10 char password
      const shortPwRes = await request(app)
        .post("/api/auth/reset-password")
        .send({
          token: resetToken,
          password: "short",
        });
      assert.equal(shortPwRes.status, 400);
      assert.equal(shortPwRes.body.error.code, "VALIDATION_ERROR");

      // Succeed with valid password
      const successRes = await request(app)
        .post("/api/auth/reset-password")
        .send({
          token: resetToken,
          password: "newstrongpassword10chars",
        });
      assert.equal(successRes.status, 200);
      assert.equal(successRes.body.ok, true);

      // Verify login with new password
      const loginRes = await request(app)
        .post("/api/auth/login")
        .send({
          email: fixture.volunteer.email,
          password: "newstrongpassword10chars",
        });
      assert.equal(loginRes.status, 200);

      // Verify token cannot be reused
      const reuseRes = await request(app)
        .post("/api/auth/reset-password")
        .send({
          token: resetToken,
          password: "anotherpassword10chars",
        });
      assert.equal(reuseRes.status, 400);
      assert.equal(reuseRes.body.error.code, "INVALID_TOKEN");
    });
  });
});
