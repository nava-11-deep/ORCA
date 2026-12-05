/**
 * ORCA | Phase 1 Tests: Skeleton, Health check, Security headers, and Central error handler
 */
const { test, describe, after } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const app = require("../src/app");
const db = require("../src/db");

describe("Phase 1: Skeleton and Health Check", () => {
  after(async () => {
    await db.closePool();
  });

  test("GET /api/health returns 200 with database connected to orca_test", async () => {
    const res = await request(app).get("/api/health");
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "ok");
    assert.equal(res.body.database, "connected");
    assert.equal(res.body.details.databaseName, "orca_test");
  });

  test("Helmet sets security headers", async () => {
    const res = await request(app).get("/api/health");
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.ok(res.headers["x-dns-prefetch-control"]);
  });

  test("GET /api/nonexistent returns consistent 404 error format", async () => {
    const res = await request(app).get("/api/nonexistent");
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, {
      error: {
        code: "NOT_FOUND",
        message: "Cannot GET /api/nonexistent",
      },
    });
  });

  test("Malformed JSON body returns 400 with consistent error JSON", async () => {
    const res = await request(app)
      .post("/api/health")
      .set("Content-Type", "application/json")
      .send("{ invalid json: ");
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "INVALID_JSON");
    assert.equal(typeof res.body.error.message, "string");
  });
});
