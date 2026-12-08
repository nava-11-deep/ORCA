const test = require("node:test");
const assert = require("node:assert/strict");

const {
  isRulebookRequest,
  detectRequestedRulebookEvent,
  hasAdditionalQuestion,
  buildRulebookCaption,
  mapCategoriesToContactCategory,
  buildSureTabTitle,
  isUncertainOrPlaceholderReply,
  isStandaloneGreetingOrAck,
  extractSubQuestions,
  processMultiQuestionMessage,
  verifyAnswerGrounding,
  buildAutoReplyText,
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

test("Unknown/placeholder replies are detected and suppressed from auto-reply", () => {
  const placeholders = [
    "To be added. Confirm with organiser.",
    "As of now, we don't know.",
    "Please confirm with the organizer.",
    "This information will be updated later.",
    "The details are not available yet.",
  ];
  for (const msg of placeholders) {
    assert.equal(isUncertainOrPlaceholderReply(msg), true, `Expected placeholder to be detected: ${msg}`);
    const out = buildAutoReplyText({
      categories: ["ANSWER_FAQ"],
      classification: { auto_reply: msg },
      incomingText: "What is the prize pool?",
      eventAutoReply: true,
    });
    assert.equal(out, "");
  }

  assert.equal(isUncertainOrPlaceholderReply("Registration closes on Friday at 5 PM."), false);
  const validOut = buildAutoReplyText({
    categories: ["ANSWER_FAQ"],
    classification: { auto_reply: "Registration closes on Friday at 5 PM." },
    incomingText: "When does registration close?",
    eventAutoReply: true,
  });
  assert.equal(validOut, "Registration closes on Friday at 5 PM.");
});

test("Source-grounded FAQ validation rejects fabricated Gemini answers without matching FAQ", () => {
  const { findBestFaqMatches, buildGroundedFaqReply } = require("../src/services/aiWhatsappBot");
  const faqs = [
    { question: "What is the registration fee?", answer: "Registration is free.", topic: "registration" },
  ];
  // Unrelated question ("Will accommodation be provided?") has no strong FAQ match
  const matches = findBestFaqMatches("Will accommodation be provided for participants?", faqs);
  assert.equal(matches.length > 0 && matches[0].score >= 0.42, false);

  // Supported question has a strong FAQ match and grounded reply
  const validMatches = findBestFaqMatches("What is the registration fee?", faqs);
  assert.ok(validMatches.length > 0 && validMatches[0].score >= 0.42);
  assert.equal(buildGroundedFaqReply(validMatches), "Registration is free.");

  // HUMAN_REVIEW suppresses auto-reply so WhatsApp worker never sends it
  const suppressed = buildAutoReplyText({
    categories: ["HUMAN_REVIEW"],
    classification: { auto_reply: "Yes, accommodation will be provided." },
    incomingText: "Will accommodation be provided for participants?",
    eventAutoReply: true,
  });
  assert.equal(suppressed, "");
});

test("verifyAnswerGrounding handles supported, partial, contradicted, unsupported, and API failure", async () => {
  const mockVerifyFetch = (statusLabel) => async () => ({
    ok: true,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: JSON.stringify({ status: statusLabel }) }] } }],
    }),
  });

  // 1. Exact supported FAQ answer
  let res = await verifyAnswerGrounding({
    question: "When does registration close?",
    faqMatches: [{ question: "When does registration close?", answer: "15 January.", score: 0.9 }],
    options: { apiKey: "k", fetchFn: mockVerifyFetch("SUPPORTED") },
  });
  assert.equal(res.supported, true);

  // 2. FAQ keyword overlap without an answer (UNSUPPORTED)
  res = await verifyAnswerGrounding({
    question: "Will accommodation be provided?",
    faqMatches: [],
    rulebookContent: "",
    options: { apiKey: "k", fetchFn: mockVerifyFetch("UNSUPPORTED") },
  });
  assert.equal(res.supported, false);

  // 3. Partially answered FAQ question (PARTIALLY_SUPPORTED)
  res = await verifyAnswerGrounding({
    question: "When does registration close?",
    faqMatches: [{ question: "Is registration open?", answer: "Registration is open.", score: 0.55 }],
    options: { apiKey: "k", fetchFn: mockVerifyFetch("PARTIALLY_SUPPORTED") },
  });
  assert.equal(res.supported, false);

  // 4. Contradictory rulebook information (CONTRADICTED)
  res = await verifyAnswerGrounding({
    question: "Will accommodation be provided?",
    faqMatches: [],
    rulebookContent: "Participants must arrange their own accommodation.",
    options: { apiKey: "k", fetchFn: mockVerifyFetch("CONTRADICTED") },
  });
  assert.equal(res.supported, false);

  // 5. Explicitly supported rulebook question
  res = await verifyAnswerGrounding({
    question: "Where is check-in?",
    faqMatches: [],
    rulebookContent: "Check-in opens at OAT Gate 2.",
    options: { apiKey: "k", fetchFn: mockVerifyFetch("SUPPORTED") },
  });
  assert.equal(res.supported, true);

  // 6. Verification API failure -> fail closed
  res = await verifyAnswerGrounding({
    question: "When does registration close?",
    faqMatches: [{ question: "When does registration close?", answer: "15 January.", score: 0.9 }],
    options: { apiKey: "k", fetchFn: async () => ({ ok: false, status: 503 }) },
  });
  assert.equal(res.supported, false);
});

test("WhatsApp reply queue enforces 10-30s random delay from received_at without restarting on retry", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const src = fs.readFileSync(path.join(__dirname, "../src/routes/whatsapp.js"), "utf8");
  assert.match(src, /10000 \+ \(abs\(hashtext\(ra\.id::text\)\) % 20001\)/);
  assert.match(src, /ir\.received_at \+ \(\(10000 \+ \(abs\(hashtext\(ra\.id::text\)\) % 20001\)\) \* interval '1 millisecond'\) <= now\(\)/);
});

test("isStandaloneGreetingOrAck handles greetings/acknowledgements without bypassing mixed questions", () => {
  for (const g of ["Hi", "Hello!", "Hey.", "Good morning", "Thank you", "Thanks!", "Okay", "ok"]) {
    assert.equal(isStandaloneGreetingOrAck(g), true, `Expected standalone greeting/ack: ${g}`);
    const reply = buildAutoReplyText({
      categories: ["GREETINGS"],
      classification: { auto_reply: "" },
      incomingText: g,
      eventAutoReply: true,
    });
    assert.ok(reply.length > 0, `Expected non-empty greeting reply for ${g}`);
  }
  assert.equal(isStandaloneGreetingOrAck("Hi, what is the registration fee?"), false);
  assert.equal(isStandaloneGreetingOrAck("Thanks, where is the venue?"), false);
});

test("verifyAnswerGrounding supports FAQ paraphrases via allFaqEntries and fails closed on malformed/timeout", async () => {
  const allFaqs = [
    { question: "What is the registration fee?", answer: "Registration is free.", topic: "registration" },
    { question: "When does registration close?", answer: "15 January.", topic: "deadline" },
  ];

  // Strong semantic paraphrase with 0 token-overlap hits -> verified via allFaqEntries + faqIndex
  const paraphraseRes = await verifyAnswerGrounding({
    question: "How much does entry cost?",
    faqMatches: [],
    allFaqEntries: allFaqs,
    options: {
      apiKey: "k",
      fetchFn: async () => ({
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ status: "SUPPORTED", faqIndex: 1 }) }] } }],
        }),
      }),
    },
  });
  assert.equal(paraphraseRes.supported, true);
  assert.equal(paraphraseRes.matchedFaq.answer, "Registration is free.");

  // Malformed response -> fail closed
  const malformedRes = await verifyAnswerGrounding({
    question: "How much does entry cost?",
    faqMatches: [],
    allFaqEntries: allFaqs,
    options: {
      apiKey: "k",
      fetchFn: async () => ({
        ok: true,
        json: async () => ({ candidates: [{ content: { parts: [{ text: "not-json" }] } }] }),
      }),
    },
  });
  assert.equal(malformedRes.supported, false);

  // Timeout / network error -> fail closed
  const timeoutRes = await verifyAnswerGrounding({
    question: "How much does entry cost?",
    faqMatches: [],
    allFaqEntries: allFaqs,
    options: {
      apiKey: "k",
      fetchFn: async () => {
        throw new Error("ETIMEDOUT");
      },
    },
  });
  assert.equal(timeoutRes.supported, false);
});

test("extractSubQuestions splits multi-question paragraphs and strips rulebook clauses", () => {
  const qs = extractSubQuestions("When is the event? What is the registration fee? Please send the rulebook. Is accommodation available?");
  assert.deepEqual(qs, [
    "When is the event",
    "What is the registration fee",
    "Is accommodation available",
  ]);

  const noQMark = extractSubQuestions("When is the event and what is the registration fee");
  assert.deepEqual(noQMark, ["When is the event", "what is the registration fee"]);

  const single = extractSubQuestions("When is the event?");
  assert.equal(single.length, 1);
});

test("processMultiQuestionMessage handles ALL_SUPPORTED, MIXED, and NONE_SUPPORTED", async () => {
  const faqEntries = [
    { question: "When is the event?", answer: "The event is on 15 January.", topic: "date" },
    { question: "What is the registration fee?", answer: "Registration is free.", topic: "fee" },
  ];
  const eventRow = { rulebook_content: "" };

  // All supported
  const allRes = await processMultiQuestionMessage({
    subQuestions: ["When is the event", "What is the registration fee"],
    faqEntries,
    eventRow,
    skipGemini: true,
    geminiOptions: {},
  });
  assert.equal(allRes.mode, "ALL_SUPPORTED");
  assert.equal(allRes.combinedReply, "The event is on 15 January. Registration is free.");

  // Mixed supported + unsupported -> holds for Human Review with verified draft + unanswered list
  const mixedRes = await processMultiQuestionMessage({
    subQuestions: ["When is the event", "Is accommodation available"],
    faqEntries,
    eventRow,
    skipGemini: true,
    geminiOptions: {},
  });
  assert.equal(mixedRes.mode, "MIXED");
  assert.equal(mixedRes.combinedReply, "");
  assert.match(mixedRes.draftNote, /The event is on 15 January\./);
  assert.match(mixedRes.draftNote, /Is accommodation available/);

  // None supported
  const noneRes = await processMultiQuestionMessage({
    subQuestions: ["Is accommodation available", "Are meals provided"],
    faqEntries,
    eventRow,
    skipGemini: true,
    geminiOptions: {},
  });
  assert.equal(noneRes.mode, "NONE_SUPPORTED");
  assert.equal(noneRes.combinedReply, "");
});
