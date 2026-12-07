const test = require("node:test");
const assert = require("node:assert/strict");

const {
  isRulebookRequest,
  detectRequestedRulebookEvent,
  hasAdditionalQuestion,
  buildRulebookCaption,
  mapCategoriesToContactCategory,
  buildSureTabTitle,
  CONTACT_CATEGORY_VALUES,
} = require("../src/services/aiWhatsappBot");

test("isRulebookRequest recognises synonyms and context-aware PS", () => {
  assert.equal(isRulebookRequest("Can you send me the rulebook?"), true);
  assert.equal(isRulebookRequest("Please share the problem statement"), true);
  assert.equal(isRulebookRequest("Where can I get the competition manual?"), true);
  assert.equal(isRulebookRequest("Send the handbook please"), true);
  assert.equal(isRulebookRequest("Can you send the PS?"), true);
  assert.equal(isRulebookRequest("Where is the PS pdf?"), true);
  // Postscript PS should NOT trigger rulebook delivery
  assert.equal(isRulebookRequest("Thanks! P.S. see you tomorrow"), false);
  assert.equal(isRulebookRequest("I am interested. PS: my team has 3 members"), false);
});

test("detectRequestedRulebookEvent isolates cross-event and ambiguous requests", () => {
  const current = { id: "e1", name: "RoboRun" };
  const all = [
    { id: "e1", name: "RoboRun" },
    { id: "e2", name: "RoboWars" },
  ];

  assert.equal(detectRequestedRulebookEvent("Send me the rulebook", current, all).status, "current_event");
  assert.equal(detectRequestedRulebookEvent("Send me the RoboRun rulebook", current, all).status, "current_event");

  const cross = detectRequestedRulebookEvent("Can you send me the rulebook for RoboWars?", current, all);
  assert.equal(cross.status, "other_event");
  assert.equal(cross.matchedEvent.id, "e2");

  const ambig = detectRequestedRulebookEvent("Send me RoboRun and RoboWars rulebooks", current, all);
  assert.equal(ambig.status, "ambiguous");
});

test("hasAdditionalQuestion and buildRulebookCaption support combined intents", () => {
  assert.equal(hasAdditionalQuestion("What is the registration deadline and send me the rulebook?"), true);
  assert.equal(hasAdditionalQuestion("Send me the rulebook"), false);
  assert.equal(
    buildRulebookCaption("Registration closes on Friday.", "RoboRun"),
    "Registration closes on Friday.\n\nHere is the official rulebook for RoboRun."
  );
});

test("SURELY_ACCEPTED cannot be overwritten by AI classification", () => {
  assert.ok(CONTACT_CATEGORY_VALUES.includes("SURELY_ACCEPTED"));
  assert.equal(mapCategoriesToContactCategory(["UNDECIDED"], "SURELY_ACCEPTED"), "SURELY_ACCEPTED");
  assert.equal(mapCategoriesToContactCategory(["NOT_INTERESTED"], "SURELY_ACCEPTED"), "SURELY_ACCEPTED");
  assert.equal(mapCategoriesToContactCategory(["INTERESTED"], "UNDECIDED"), "INTERESTED");
});

test("buildSureTabTitle formats and sanitizes Google Sheets tab names", () => {
  assert.equal(buildSureTabTitle("RoboRun"), "RoboRun Sure");
  const longName = "A".repeat(120);
  const tab = buildSureTabTitle(longName);
  assert.ok(tab.length <= 100);
  assert.ok(tab.endsWith("Sure"));
});

test("PATCH /api/contacts/:id/category SQL preserves SURELY_ACCEPTED for PENDING/INTERESTED contacts", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const src = fs.readFileSync(path.join(__dirname, "../src/routes/contacts_actions.js"), "utf8");
  assert.match(src, /SET contact_category = \$1,\s*surely_accepted_by = CASE WHEN \$2::boolean THEN \$3::uuid ELSE NULL END,\s*surely_accepted_at = CASE WHEN \$2::boolean THEN NOW\(\) ELSE NULL END/);
  assert.match(src, /if \(updRes\.rows\[0\]\.contact_category !== category\)/);
  // Verify trigger in Migration 12 preserves SURELY_ACCEPTED regardless of response_status
  const mig = fs.readFileSync(path.join(__dirname, "../12_surely_accepted_category.sql"), "utf8");
  assert.match(mig, /IF NEW\.contact_category = 'SURELY_ACCEPTED' THEN\s*RETURN NEW;\s*END IF;/);
});
