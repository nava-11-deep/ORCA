const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret-key-at-least-32-chars-long";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://localhost:5432/orca_test";

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "googleapis") return { google: {} };
  if (request === "pg") return { Pool: class { on() {} } };
  if (request === "argon2") return { hash: async () => "", verify: async () => true };
  if (request === "jsonwebtoken") return { sign: () => "", verify: () => ({}) };
  return origLoad.call(this, request, parent, isMain);
};

const {
  loadEventPromptConfig,
  extractGroundedFaqEntries,
  findBestFaqMatches,
  buildGroundedFaqReply,
} = require("../src/services/aiWhatsappBot");

test("loadEventPromptConfig does not leak unrelated event folder FAQs", () => {
  const cfg = loadEventPromptConfig(
    "Caterpillar Autonomus Challenge",
    [{ question: "What is the registration fee?", answer: "Free for all teams.", topic: "fees" }],
    "Q1. What is the team size?\n2 to 4 members."
  );
  assert.ok(!cfg.faqText.includes("RoboRun"));
  assert.ok(cfg.faqText.includes("Free for all teams."));
  assert.ok(cfg.faqText.includes("2 to 4 members."));
});

test("findBestFaqMatches handles direct, reworded, and misspelled FAQ questions", () => {
  const entries = extractGroundedFaqEntries(
    [
      { question: "What is the registration fee?", answer: "There is no registration fee.", topic: "fees" },
      { question: "Who is eligible to participate?", answer: "Open to all college students.", topic: "eligibility" },
    ],
    "Q3. What is the prize pool?\nTotal prize pool is Rs. 50,000."
  );

  // Direct match
  const m1 = findBestFaqMatches("What is the registration fee?", entries);
  assert.ok(m1.length >= 1);
  assert.equal(m1[0].answer, "There is no registration fee.");

  // Reworded + abbreviated
  const m2 = findBestFaqMatches("how much is the reg cost?", entries);
  assert.ok(m2.length >= 1);
  assert.equal(m2[0].answer, "There is no registration fee.");

  // Misspelled
  const m3 = findBestFaqMatches("elgibility for students?", entries);
  assert.ok(m3.length >= 1);
  assert.equal(m3[0].answer, "Open to all college students.");

  // Extracted from rulebook Q&A
  const m4 = findBestFaqMatches("prize money?", entries);
  assert.ok(m4.length >= 1);
  assert.equal(m4[0].answer, "Total prize pool is Rs. 50,000.");
  assert.equal(buildGroundedFaqReply([m4[0]]), "Total prize pool is Rs. 50,000.");
});

test("findBestFaqMatches returns empty for unsupported questions", () => {
  const entries = extractGroundedFaqEntries(
    [{ question: "What is the registration fee?", answer: "Free.", topic: "fees" }],
    ""
  );
  const matches = findBestFaqMatches("Will lunch be provided at the venue?", entries);
  assert.equal(matches.length, 0);
});
