/**
 * ORCA | Phase 2 Tests: Authentication, Access Control, and Rate Limiting
 */
const authService = require("../src/auth/orca_auth");
const { test, describe, before, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const app = require("../src/app");
const db = require("../src/db");
const config = require("../src/config");
const {
  cleanDatabase,
  createTestUser,
  createStandardFixture,
  getAuthCookie,
  signToken,
} = require("./helpers");

describe("Phase 2: Authentication & Access Control", () => {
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

  describe("POST /api/auth/login", () => {
    test("Successful login with correct credentials returns 200, user, events, and sets httpOnly cookie", async () => {
      const res = await request(app)
        .post("/api/auth/login")
        .send({
          email: "meera@example.com",
          password: "password1234",
        });

      assert.equal(res.status, 200);
      assert.equal(res.body.user.email, "meera@example.com");
      assert.equal(res.body.user.name, "Meera Pillai");
      assert.equal(res.body.events.length, 1);
      assert.equal(res.body.events[0].id, fixture.event.id);
      assert.equal(res.body.events[0].role, "coordinator");

      // Verify cookie
      const cookies = res.headers["set-cookie"];
      assert.ok(cookies, "Expected Set-Cookie header");
      const sessionCookie = cookies.find((c) => c.startsWith(`${config.cookie.name}=`));
      assert.ok(sessionCookie, "Expected orca_session cookie");
      assert.ok(sessionCookie.includes("HttpOnly"), "Expected HttpOnly flag");
      assert.ok(sessionCookie.includes("SameSite=Lax"), "Expected SameSite=Lax flag");
    });

    test("Wrong password returns 401 with generic INVALID_CREDENTIALS error", async () => {
      const res = await request(app)
        .post("/api/auth/login")
        .send({
          email: "meera@example.com",
          password: "wrongpassword999",
        });

      assert.equal(res.status, 401);
      assert.deepEqual(res.body, {
        error: {
          code: "INVALID_CREDENTIALS",
          message: "Invalid email or password",
        },
      });
      assert.equal(res.headers["set-cookie"], undefined);
    });

    test("Unknown email returns the exact same 401 error as wrong password (prevents enumeration)", async () => {
      const res = await request(app)
        .post("/api/auth/login")
        .send({
          email: "nobody_exists@example.com",
          password: "somepassword123",
        });

      assert.equal(res.status, 401);
      assert.deepEqual(res.body, {
        error: {
          code: "INVALID_CREDENTIALS",
          message: "Invalid email or password",
        },
      });
    });

    test("Validation error on invalid email format returns 400 with field-level details", async () => {
      const res = await request(app)
        .post("/api/auth/login")
        .send({
          email: "not-an-email",
          password: "password1234",
        });

      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "VALIDATION_ERROR");
      assert.ok(res.body.error.fields.email);
    });

    test("Rate limiting blocks excessive login attempts (10 allowed, 11th blocked)", async () => {
      const targetEmail = `ratelimit_${Date.now()}@example.com`;

      // 10 attempts
      for (let i = 0; i < 10; i++) {
        const res = await request(app)
          .post("/api/auth/login")
          .send({
            email: targetEmail,
            password: "wrongpassword",
          });
        assert.equal(res.status, 401);
      }

      // 11th attempt should trigger 429
      const blockedRes = await request(app)
        .post("/api/auth/login")
        .send({
          email: targetEmail,
          password: "wrongpassword",
        });

      assert.equal(blockedRes.status, 429);
      assert.equal(blockedRes.body.error.code, "RATE_LIMIT_EXCEEDED");
    });
  });
  describe("POST /api/auth/logout", () => {
test("Authenticated logout invalidates the session and clears the cookie", async () => {
  const cookie = getAuthCookie(fixture.volunteer);

  const logoutRes = await request(app)
    .post("/api/auth/logout")
    .set("Cookie", cookie);

  assert.equal(logoutRes.status, 200);
  assert.deepEqual(logoutRes.body, { ok: true });

  const cookies = logoutRes.headers["set-cookie"];
  assert.ok(cookies);

  const sessionCookie = cookies.find((c) =>
    c.startsWith(`${config.cookie.name}=`)
  );

  assert.ok(sessionCookie);
  assert.ok(
    sessionCookie.includes("Expires=") ||
    sessionCookie.includes("Max-Age=0")
  );

  // The original JWT must no longer work.
  const meRes = await request(app)
    .get("/api/auth/me")
    .set("Cookie", cookie);

  assert.equal(meRes.status, 401);
});

test("Logout without a cookie still clears the session and returns 200", async () => {
  const res = await request(app).post("/api/auth/logout");

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  assert.ok(res.headers["set-cookie"]);
});

  });

  describe("GET /api/auth/me", () => {

test("Password reset invalidates previously issued JWTs", async () => {
  const cookie = getAuthCookie(fixture.volunteer);

  const resetToken = await db.withTransaction((client) =>
    authService.startPasswordReset(client, fixture.volunteer.email)
  );

  assert.ok(resetToken);

  const success = await db.withTransaction((client) =>
    authService.finishPasswordReset(
      client,
      resetToken,
      "newpassword12345"
    )
  );

  assert.equal(success, true);
  const res = await request(app)
    .get("/api/auth/me")
    .set("Cookie", cookie);
  assert.equal(res.status, 401);
});
    test("Returns 200 with user profile and event memberships when authenticated", async () => {
      const cookie = getAuthCookie(fixture.volunteer);

      const res = await request(app)
        .get("/api/auth/me")
        .set("Cookie", cookie);

      assert.equal(res.status, 200);
      assert.equal(res.body.user.id, fixture.volunteer.id);
      assert.equal(res.body.user.name, fixture.volunteer.name);
      assert.equal(res.body.user.email, fixture.volunteer.email);
      assert.equal(res.body.events.length, 1);
      assert.equal(res.body.events[0].id, fixture.event.id);
      assert.equal(res.body.events[0].role, "volunteer");
    });

    test("Returns 401 when no session cookie is sent", async () => {
      const res = await request(app).get("/api/auth/me");
      assert.equal(res.status, 401);
      assert.equal(res.body.error.code, "UNAUTHORIZED");
    });

test("Rejects a previously issued JWT after token version changes", async () => {
  const cookie = getAuthCookie(fixture.volunteer);

  await db.query(
    `UPDATE orca.users
     SET token_version = token_version + 1
     WHERE id = $1`,
    [fixture.volunteer.id]
  );

  const res = await request(app)
    .get("/api/auth/me")
    .set("Cookie", cookie);

  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, "UNAUTHORIZED");
});

    test("Returns 401 when session cookie is tampered/invalid", async () => {
      const res = await request(app)
        .get("/api/auth/me")
        .set("Cookie", `${config.cookie.name}=tampered.token.value`);

      assert.equal(res.status, 401);
      assert.equal(res.body.error.code, "UNAUTHORIZED");
    });

    test("Returns 401 when session token is expired", async () => {
      // Create an expired token (expired 10 seconds ago)
      const expiredToken = signToken(fixture.volunteer, -10);
      const res = await request(app)
        .get("/api/auth/me")
        .set("Cookie", `${config.cookie.name}=${expiredToken}`);

      assert.equal(res.status, 401);
      assert.equal(res.body.error.code, "UNAUTHORIZED");
      assert.ok(res.body.error.message.includes("expired"));
    });
  });

  describe("Access Control: requireEvent and requireRole", () => {
    test("Missing X-Event-Id header returns 400", async () => {
      const cookie = getAuthCookie(fixture.volunteer);

      const res = await request(app)
        .get("/api/test/event-access")
        .set("Cookie", cookie);

      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "MISSING_EVENT_HEADER");
    });

    test("Invalid UUID format in X-Event-Id header returns 400", async () => {
      const cookie = getAuthCookie(fixture.volunteer);

      const res = await request(app)
        .get("/api/test/event-access")
        .set("Cookie", cookie)
        .set("X-Event-Id", "not-a-valid-uuid");

      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "INVALID_EVENT_ID");
    });

    test("User not in the event gets 403 Forbidden", async () => {
      const cookie = getAuthCookie(fixture.outsider);

      const res = await request(app)
        .get("/api/test/event-access")
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id);

      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, "FORBIDDEN");
      assert.ok(res.body.error.message.includes("not a member"));
    });

    test("Event member can access event-protected route", async () => {
      const cookie = getAuthCookie(fixture.volunteer);

      const res = await request(app)
        .get("/api/test/event-access")
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id);

      assert.equal(res.status, 200);
      assert.equal(res.body.status, "ok");
      assert.equal(res.body.role, "volunteer");
      assert.equal(res.body.eventId, fixture.event.id);
    });

    test("Volunteer accessing coordinator route gets 403 Forbidden", async () => {
      const cookie = getAuthCookie(fixture.volunteer);

      const res = await request(app)
        .get("/api/test/coordinator-only")
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id);

      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, "FORBIDDEN");
      assert.ok(res.body.error.message.includes("requires coordinator role"));
    });

    test("Coordinator accessing coordinator route succeeds with 200", async () => {
      const cookie = getAuthCookie(fixture.coordinator);

      const res = await request(app)
        .get("/api/test/coordinator-only")
        .set("Cookie", cookie)
        .set("X-Event-Id", fixture.event.id);

      assert.equal(res.status, 200);
      assert.equal(res.body.status, "ok");
      assert.equal(res.body.role, "coordinator");
    });
  });
});
