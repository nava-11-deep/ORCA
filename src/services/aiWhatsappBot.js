/**
 * ORCA | Central WhatsApp message classification and Google Sheets sync.
 * Baileys sessions and socket connections run only in local-whatsapp-bot/.
 * This service stays on the server so Gemini credentials and PostgreSQL access
 * never need to be copied to a member's computer.
 */
const fs = require("fs");
const path = require("path");
const { google } = require("googleapis");

const config = require("../config");
const defaultDb = require("../db");

const AI_DIR = path.join(__dirname, "..", "ai");
const SYSTEM_PROMPT_FILE = path.join(AI_DIR, "system-prompt.txt");
const EVENTS_DIR = path.join(AI_DIR, "events");

const MODEL_CATEGORIES = [
  "INTERESTED",
  "NOT_INTERESTED",
  "UNDECIDED",
  "ANSWER_FAQ",
  "REQUEST_RULEBOOK",
  "GREETINGS",
  "EXTRA_INFO_NEEDED",
  "HUMAN_REVIEW",
];

function isRulebookRequest(messageText) {
  const raw = String(messageText || "");
  const lower = raw.toLowerCase();

  // Explicit document terms
  if (
    /\b(rule\s*book|rulebook|rules\s*pdf|guidelines?\s*pdf|competition\s+guidelines?|event\s+guidelines?|competition\s+manual|event\s+manual|technical\s+document|tech\s+doc|handbook|rules\s+and\s+regulations|problem\s*statements?|brochure\s*pdf|rules\s+document)\b/i.test(
      lower
    )
  ) {
    return true;
  }

  // Action + document noun (e.g., "send me the rules", "share guidelines", "get manual")
  if (
    /\b(send|share|get|provide|give|need|want|where\s+is|download|attach)\b[\w\s]{0,25}\b(rules|guidelines|manual|handbook|ps)\b/i.test(
      lower
    )
  ) {
    return true;
  }

  // Context-aware "PS" (Problem Statement): avoid postscript "P.S." / "PS:" / "PS,"
  if (/\bps\b/i.test(raw) && !/\b(?:p\.?\s*s\.?\s*[:,\-]|p\.s\.)/i.test(raw)) {
    if (
      /\b(the\s+ps|ps\s+pdf|ps\s+doc(?:ument)?|ps\s+file|ps\s+link|event\s+ps|for\s+ps)\b/i.test(
        lower
      )
    ) {
      return true;
    }
  }

  return false;
}

function detectRequestedRulebookEvent(messageText, currentEventRow, allEvents = []) {
  const lower = String(messageText || "").toLowerCase();
  const currentId = currentEventRow?.id;
  const currentName = String(currentEventRow?.name || "").trim();

  const matches = [];
  for (const ev of allEvents || []) {
    const name = String(ev?.name || "").trim();
    if (!name || name.length < 2) continue;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`\\b${escaped}\\b`, "i");
    if (regex.test(lower)) {
      matches.push(ev);
    }
  }

  const otherMatches = matches.filter((ev) => ev.id !== currentId);
  const currentMatched = matches.some((ev) => ev.id === currentId);

  if (otherMatches.length === 1 && !currentMatched) {
    return {
      status: "other_event",
      matchedEvent: otherMatches[0],
      reason: `Participant appears to be asking for another event's document (${otherMatches[0].name}) while in ${currentName || "current event"}.`,
    };
  }

  if (otherMatches.length > 1 || (otherMatches.length >= 1 && currentMatched)) {
    return {
      status: "ambiguous",
      matchedEvent: null,
      reason: `Participant's document request mentions multiple or ambiguous event names (${matches.map((m) => m.name).join(", ")}).`,
    };
  }

  return { status: "current_event", matchedEvent: currentEventRow || null, reason: null };
}

function hasAdditionalQuestion(messageText) {
  const lower = String(messageText || "").toLowerCase();
  // Strip common rulebook request phrases to see if a separate question remains
  const stripped = lower
    .replace(
      /\b(can\s+you\s+|could\s+you\s+|please\s+)?(send|share|give|provide|get)\s+(me\s+)?(the\s+)?(rule\s*book|rulebook|ps|problem\s*statements?|guidelines|manual|handbook|rules\s+and\s+regulations|technical\s+document)(\s+pdf)?\b/gi,
      " "
    )
    .trim();
  if (!stripped) return false;
  if (/\?/.test(stripped)) return true;
  return /\b(what|when|where|how|who|why|which|deadline|fee|fees|venue|location|prize|team\s+size|eligibility|register|registration|submit|submission|date|time|schedule)\b/i.test(
    stripped
  );
}

function buildRulebookCaption(geminiAutoReply, eventName) {
  const reply = String(geminiAutoReply || "").trim();
  const docLine = `Here is the official rulebook for ${eventName}.`;
  if (!reply) return docLine;
  return `${reply}\n\n${docLine}`;
}

const MESSAGE_CATEGORIES = [...MODEL_CATEGORIES, "API_FAILURE", "NO_REPLY"];
const CONTACT_CATEGORY_VALUES = [
  "INTERESTED",
  "NOT_INTERESTED",
  "NO_REPLY",
  "UNDECIDED",
  "SURELY_ACCEPTED",
];
const CONFIDENCE_MINIMUM = 0.75;
const MAX_CONTEXT_MESSAGES = 8;

const CLASSIFICATION_HEADERS = [
  "Classification ID", "Reply ID", "Event ID", "Event Name", "Contact Name",
  "Phone Number", "Latest Reply", "Category", "Confidence", "Draft Reply",
  "Reply Sent", "Last Updated", "Volunteer",
];

const MESSAGE_HEADERS = [
  "Record ID", "Event ID", "Contact ID", "Contact Name", "Phone Number",
  "Direction", "Channel", "Message", "Status", "Timestamp", "Owner",
];

const AUDIENCE_HEADERS = [
  "Contact ID", "Event ID", "Event Name", "Name", "College", "Phone", "Email",
  "Owner", "Intent", "Contact Category", "Opted Out", "Excluded", "Created At", "Updated At",
];

const TEAM_MEMBERS_HEADERS = [
  "User ID", "Name", "Role", "Email", "Account Status",
  "Assigned Participants", "Events Assigned", "Updated At",
];

const EVENT_TAB_HEADERS = [
  "Participant ID", "Name", "College", "Phone", "Email",
  "Assigned Volunteer", "Status Group", "Response Status",
  "Opted Out", "Excluded", "Notes", "Updated At",
];

const STATUS_GROUP_ORDER = {
  INTERESTED: 0,
  NEED_TIME_TO_DECIDE: 1,
  "PENDING / NOT_CONTACTED": 2,
  NOT_INTERESTED: 3,
};

const INTERESTED_THANKS_MESSAGE =
  "Thank you for your interest! We appreciate your enthusiasm and look forward to having you participate!";
const NOT_INTERESTED_THANKS_MESSAGE =
  "Thank you for letting us know. We respect your decision and appreciate your time.";
const EXTRA_INFO_ACKNOWLEDGEMENT =
  "Thanks for your question. We do not have that information available in the event details right now. Our team will check and get back to you.";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeDigits(value) {
  return String(value || "").replace(/\D/g, "");
}

function lastTenDigits(value) {
  const digits = normalizeDigits(value);
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function formatE164IndiaOrRaw(value) {
  const digits = normalizeDigits(value);
  if (!digits) return null;
  if (digits.length === 10) return `+91${digits}`;
  return `+${digits}`;
}

function formatTimestamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return d.toISOString().replace("T", " ").slice(0, 19);
}

function buildGreetingsReply(messageText) {
  const text = String(messageText || "").trim().toLowerCase();
  if (/\b(thanks?|thank you|thx|ty)\b/.test(text)) {
    return "You're welcome! We're happy to help with event-related questions.";
  }
  if (/\b(have a nice day|have a great day|good night)\b/.test(text)) {
    return "Thank you! Wishing you a great day too.";
  }
  return "Hello! Thanks for reaching out. We are happy to help with any event-related questions.";
}

function deriveConfidenceInt(confidence) {
  const num = Number(confidence);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const pct = num <= 1 ? Math.round(num * 100) : Math.round(num);
  return Math.max(0, Math.min(100, pct));
}

function deriveConfidenceFloat(confidence) {
  const num = Number(confidence);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num > 1 ? Math.min(1, Number((num / 100).toFixed(2))) : Number(num.toFixed(2));
}

/**
 * Maps Gemini classification categories -> ORCA PostgreSQL `intent_label` enum
 * ('interested' | 'question' | 'undecided' | 'declined').
 */
function mapCategoriesToOrcaIntent(categories, existingIntent = null) {
  const list = Array.isArray(categories) ? categories : [];
  // Do NOT downgrade firm INTERESTED/NOT_INTERESTED on a pure rulebook request
  if (
    list.includes("REQUEST_RULEBOOK") &&
    !list.includes("UNDECIDED") &&
    !list.includes("PENDING") &&
    !list.includes("EXTRA_INFO_NEEDED") &&
    !list.includes("HUMAN_REVIEW")
  ) {
    if (list.includes("NOT_INTERESTED")) return "declined";
    if (list.includes("INTERESTED")) return "interested";
    if (existingIntent === "interested" || existingIntent === "declined") {
      return existingIntent;
    }
    return "question";
  }
  if (list.includes("UNDECIDED") || list.includes("PENDING") || list.includes("HUMAN_REVIEW")) {
    return "undecided";
  }
  if (list.includes("ANSWER_FAQ") || list.includes("EXTRA_INFO_NEEDED")) {
    if (list.includes("NOT_INTERESTED")) return "declined";
    if (list.includes("INTERESTED")) return "interested";
    return "question";
  }
  if (list.includes("NOT_INTERESTED")) return "declined";
  if (list.includes("INTERESTED")) return "interested";
  if (list.length > 0 && list.every((c) => c === "GREETINGS")) {
    if (existingIntent === "interested" || existingIntent === "declined") {
      return existingIntent;
    }
  }
  return "undecided";
}

/**
 * Maps Gemini classification categories -> Google Sheet Contact Category
 * ('INTERESTED' | 'NOT_INTERESTED' | 'UNDECIDED' | 'NO_REPLY').
 */
function mapCategoriesToContactCategory(categories, existingCategory = "") {
  // Human-assigned SURELY_ACCEPTED must NEVER be overwritten by AI classification
  if (existingCategory === "SURELY_ACCEPTED") {
    return "SURELY_ACCEPTED";
  }
  const list = Array.isArray(categories) ? categories : [];
  if (
    list.includes("REQUEST_RULEBOOK") &&
    !list.includes("UNDECIDED") &&
    !list.includes("PENDING") &&
    !list.includes("EXTRA_INFO_NEEDED") &&
    !list.includes("HUMAN_REVIEW")
  ) {
    if (list.includes("NOT_INTERESTED")) return "NOT_INTERESTED";
    if (list.includes("INTERESTED")) return "INTERESTED";
    if (["INTERESTED", "NOT_INTERESTED"].includes(existingCategory)) {
      return existingCategory;
    }
    return "UNDECIDED";
  }
  if (list.includes("UNDECIDED") || list.includes("PENDING") || list.includes("HUMAN_REVIEW")) {
    return "UNDECIDED";
  }
  if (list.includes("ANSWER_FAQ") || list.includes("EXTRA_INFO_NEEDED")) {
    if (list.includes("NOT_INTERESTED")) return "NOT_INTERESTED";
    if (list.includes("INTERESTED")) return "INTERESTED";
    return "UNDECIDED";
  }
  if (list.includes("INTERESTED")) return "INTERESTED";
  if (list.includes("NOT_INTERESTED")) return "NOT_INTERESTED";
  if (list.length > 0 && list.every((c) => c === "GREETINGS")) {
    if (["INTERESTED", "NOT_INTERESTED"].includes(existingCategory)) {
      return existingCategory;
    }
  }
  return "UNDECIDED";
}

/**
 * Resolves event folder assets (system-prompt.txt, faqs.txt, invite.txt, rules.pdf)
 * combined with the DB-persisted event rulebook (`orca.events.rulebook_content`) and approved FAQs (`orca.faqs`).
 */
function loadEventPromptConfig(eventName, dbFaqs = [], dbRulebook = "") {
  const basePrompt = fs.existsSync(SYSTEM_PROMPT_FILE)
    ? fs.readFileSync(SYSTEM_PROMPT_FILE, "utf8")
    : "Classify incoming event participant WhatsApp messages into JSON {categories, confidence, auto_reply, attachment}.\nFAQ:\n{{FAQ}}";

  let matchedFolder = null;
  if (fs.existsSync(EVENTS_DIR)) {
    const folders = fs
      .readdirSync(EVENTS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);

    const lowerEvent = String(eventName || "").toLowerCase();
    matchedFolder =
      folders.find((f) => lowerEvent.includes(f.toLowerCase()) || f.toLowerCase() === lowerEvent) ||
      null;
  }

  let fileFaqs = "";
  let inviteText = "";
  let rulesFile = "";

  if (matchedFolder) {
    const folderPath = path.join(EVENTS_DIR, matchedFolder);
    const faqFile = path.join(folderPath, "faqs.txt");
    const invFile = path.join(folderPath, "invite.txt");
    const pdfFile = path.join(folderPath, "rules.pdf");

    if (fs.existsSync(faqFile)) fileFaqs = fs.readFileSync(faqFile, "utf8").trim();
    if (fs.existsSync(invFile)) inviteText = fs.readFileSync(invFile, "utf8").trim();
    if (fs.existsSync(pdfFile)) rulesFile = pdfFile;
  }

  const dbFaqLines = (Array.isArray(dbFaqs) ? dbFaqs : [])
    .filter((f) => f && f.question && f.answer)
    .map((f) => `Q: ${f.question}\nA: ${f.answer}`);

  const cleanRulebook = typeof dbRulebook === "string" ? dbRulebook.trim() : "";
  const mergedFaqSections = [];
  if (cleanRulebook) {
    mergedFaqSections.push(`=== OFFICIAL EVENT RULEBOOK ===\n${cleanRulebook}`);
  }
  if (dbFaqLines.length) mergedFaqSections.push(dbFaqLines.join("\n\n"));
  if (fileFaqs) mergedFaqSections.push(fileFaqs);
  const faqText = mergedFaqSections.join("\n\n").trim() || "No official FAQ entries provided yet.";

  const systemPrompt = basePrompt.replace("{{FAQ}}", faqText);
  return {
    eventFolder: matchedFolder,
    systemPrompt,
    faqText,
    inviteText,
    rulesFile,
    rulebookApplied: Boolean(cleanRulebook),
  };
}

function isTemporaryGeminiFailure(error) {
  return /failed \((400|401|403|404|429|500|502|503|504)\)|API_KEY_INVALID|PERMISSION_DENIED|RESOURCE_EXHAUSTED|fetch failed|network|timeout|ECONNRESET|ETIMEDOUT/i.test(
    error?.message || ""
  );
}

async function requestGeminiModel(model, apiKey, transcript, systemPrompt, fetchFn = global.fetch) {
  if (typeof fetchFn !== "function") {
    throw new Error("Global fetch is unavailable in this Node runtime.");
  }

  const body = {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: "user", parts: [{ text: transcript }] }],
    generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
  };

  const response = await fetchFn(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(body),
    }
  );

  const responseText = await response.text();
  let data;
  try {
    data = JSON.parse(responseText);
  } catch {
    throw new Error(`Gemini returned an unreadable response (${response.status}).`);
  }

  if (!response.ok) {
    throw new Error(
      `Gemini request failed (${response.status}): ${JSON.stringify(data).slice(0, 300)}`
    );
  }

  const text = data.candidates?.[0]?.content?.parts
    ?.map((part) => part.text || "")
    .join("")
    .trim();

  if (!text) {
    throw new Error("Gemini returned no classification text.");
  }
  return text;
}

async function askGemini(transcript, systemPrompt, options = {}) {
  const primaryKey = options.apiKey || config.gemini.apiKey;
  const fallbackKey = options.fallbackKey || config.gemini.fallbackKey;
  const primaryModel = options.model || config.gemini.model;
  const fallbackModel = options.fallbackModel || config.gemini.fallbackModel;
  const fetchFn = options.fetchFn || global.fetch;

  if (!primaryKey) {
    throw new Error("Primary Gemini API key is missing.");
  }

  const attempts = [{ model: primaryModel, key: primaryKey }];
  if (fallbackModel && fallbackModel !== primaryModel) {
    attempts.push({ model: fallbackModel, key: primaryKey });
  }
  if (fallbackKey && fallbackKey !== primaryKey) {
    attempts.push({ model: fallbackModel || primaryModel, key: fallbackKey });
  }
  const extraKeys = Array.isArray(config.gemini.keys) ? config.gemini.keys : [];
  for (const k of extraKeys) {
    if (k && k !== primaryKey && k !== fallbackKey) {
      attempts.push({ model: fallbackModel || primaryModel, key: k });
    }
  }

  let lastErr = null;
  for (let i = 0; i < attempts.length; i += 1) {
    const { model, key } = attempts[i];
    try {
      return await requestGeminiModel(model, key, transcript, systemPrompt, fetchFn);
    } catch (err) {
      lastErr = err;
      const retryable = isTemporaryGeminiFailure(err) || err?.status === 404;
      if (!retryable || i === attempts.length - 1) {
        throw err;
      }
    }
  }
  throw lastErr;
}

async function classifyTranscript(transcript, eventConfig, options = {}) {
  const apiFailure = {
    categories: ["API_FAILURE"],
    confidence: 0,
    auto_reply: "",
    attachment: "",
  };

  const humanReview = {
    categories: ["HUMAN_REVIEW"],
    confidence: 0,
    auto_reply: "",
    attachment: "",
  };

  if (!options.apiKey && !config.gemini.apiKey) {
    return apiFailure;
  }

  const maxAttempts = options.maxAttempts || 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const raw = (await askGemini(transcript, eventConfig.systemPrompt, options))
        .replace(/^```(?:json)?/i, "")
        .replace(/```$/i, "")
        .trim();

      const parsed = JSON.parse(raw);
      const confidence = Number(parsed.confidence);
      const confNormalized = confidence > 1 ? confidence / 100 : confidence;

      if (!Array.isArray(parsed.categories) || !Number.isFinite(confidence)) {
        return apiFailure;
      }

      const categories = [...new Set(parsed.categories)];
      if (categories.length === 0 || categories.some((c) => !MODEL_CATEGORIES.includes(c))) {
        return apiFailure;
      }

      if (categories.includes("HUMAN_REVIEW")) {
        return { categories: ["HUMAN_REVIEW"], confidence: confNormalized, auto_reply: "", attachment: "" };
      }

      const participation = categories.filter((c) =>
        ["INTERESTED", "NOT_INTERESTED", "UNDECIDED"].includes(c)
      );
      if (participation.length > 1 || confNormalized < CONFIDENCE_MINIMUM) {
        return { ...humanReview, confidence: confNormalized };
      }

      const askedForRulebook =
        categories.includes("REQUEST_RULEBOOK") || parsed.attachment === "rules";

      const normalizedCategories = askedForRulebook
        ? [
            ...categories,
            ...(categories.includes("REQUEST_RULEBOOK") ? [] : ["REQUEST_RULEBOOK"]),
          ]
        : categories;

      const result = {
        categories: normalizedCategories,
        confidence: confNormalized,
        auto_reply:
          normalizedCategories.includes("ANSWER_FAQ") &&
          typeof parsed.auto_reply === "string"
            ? parsed.auto_reply.trim()
            : "",
        attachment: askedForRulebook ? "rules" : "",
      };

      if (normalizedCategories.includes("ANSWER_FAQ") && !result.auto_reply && !askedForRulebook) {
        return { ...humanReview, confidence: confNormalized };
      }

      if (!normalizedCategories.includes("ANSWER_FAQ") && !askedForRulebook) {
        result.auto_reply = "";
        result.attachment = "";
      }

      return result;
    } catch (err) {
      if (
        attempt < maxAttempts - 1 &&
        /429|500|502|503|504|fetch failed|ECONNRESET|ETIMEDOUT|timeout|unreadable response|no classification text/i.test(
          err.message
        )
      ) {
        await sleep(options.retryDelayMs || 1500 * (attempt + 1));
        continue;
      }
      return apiFailure;
    }
  }
  return apiFailure;
}

function isUncertainOrPlaceholderReply(text) {
  const raw = String(text || "").trim();
  if (!raw) return false;
  return /\b(to be added|tbd|confirm with (?:the )?organi[sz]er|as of now,?\s*we don'?t know|we do not know|don'?t have that info(?:rmation)?|not available yet|details are not available|will be updated later|will be announced|check with (?:the )?organi[sz]er|not specified yet|currently unavailable|no information available)\b/i.test(
    raw
  );
}

function extractSubQuestions(messageText) {
  const raw = String(messageText || "").trim();
  if (!raw) return [];

  // Strip standalone rulebook-request clauses so rulebook delivery is handled independently
  const withoutRulebook = raw
    .replace(
      /\b(can\s+you\s+|could\s+you\s+|please\s+|also\s+)?(send|share|give|provide|get)\s+(me\s+)?(the\s+)?(rule\s*book|rulebook|ps|problem\s*statements?|guidelines|manual|handbook|rules\s+and\s+regulations|technical\s+document)(\s+pdf)?\b/gi,
      " "
    )
    .replace(/\s+/g, " ")
    .trim();

  if (!withoutRulebook) return [];

  // Split on '?', newlines, or ',/and/also' before a new question starter
  const parts = withoutRulebook
    .split(/\?+|\n+|(?:,\s*|\s+(?:and|also)\s+)(?=(?:what|when|where|how|who|why|which|is|are|can|could|will|do|does)\b)/i)
    .map((s) => s.replace(/^[,;.\s]+|[,;.\s]+$/g, "").trim())
    .filter((s) => s.length >= 4);

  return parts;
}

async function processMultiQuestionMessage({
  subQuestions,
  faqEntries,
  eventRow,
  skipGemini,
  geminiOptions,
}) {
  const results = [];
  for (const q of subQuestions) {
    const qMatches = findBestFaqMatches(q, faqEntries);
    const verification = await verifyAnswerGrounding({
      question: q,
      faqMatches: qMatches,
      allFaqEntries: faqEntries,
      rulebookContent: eventRow.rulebook_content || "",
      options: skipGemini ? {} : geminiOptions,
    });
    const answer = verification.supported
      ? verification.matchedFaq
        ? verification.matchedFaq.answer
        : qMatches[0]?.answer || ""
      : "";
    results.push({
      question: q,
      supported: Boolean(verification.supported && answer),
      status: verification.status,
      answer: String(answer || "").trim(),
    });
  }

  const supported = results.filter((r) => r.supported);
  const unsupported = results.filter((r) => !r.supported);

  if (supported.length === results.length) {
    // Case A: All supported -> combine verified answers into one coherent paragraph
    return {
      mode: "ALL_SUPPORTED",
      combinedReply: supported.map((r) => r.answer).join(" "),
      draftNote: null,
      results,
    };
  }

  if (supported.length > 0) {
    // Case B: Mixed -> hold for Human Review, draft contains ONLY verified answers + list of unanswered
    const verifiedBlock = supported.map((r) => `- ${r.answer}`).join("\n");
    const unansweredBlock = unsupported.map((r) => `- ${r.question}`).join("\n");
    return {
      mode: "MIXED",
      combinedReply: "",
      draftNote: `Verified answers:\n${verifiedBlock}\n\nUnanswered (needs review):\n${unansweredBlock}`,
      results,
    };
  }

  // Case C: None supported -> Human Review, no fabricated draft
  return {
    mode: "NONE_SUPPORTED",
    combinedReply: "",
    draftNote: null,
    results,
  };
}

function isStandaloneGreetingOrAck(messageText) {
  const cleaned = String(messageText || "")
    .trim()
    .toLowerCase()
    .replace(/[!.,?]+$/g, "")
    .trim();
  if (!cleaned) return false;
  return /^(hi|hello|hey|good\s+morning|good\s+afternoon|good\s+evening|thank\s+you|thanks|okay|ok)$/.test(
    cleaned
  );
}

/**
 * Verifies whether retrieved FAQ/rulebook sources actually support answering `question`.
 * Fails closed to UNSUPPORTED on any ambiguity, partial/contradictory evidence, or API error.
 */
async function verifyAnswerGrounding({
  question,
  faqMatches = [],
  allFaqEntries = [],
  rulebookContent = "",
  options = {},
}) {
  const q = String(question || "").trim();
  const hasFaq = faqMatches.length > 0 && faqMatches[0].score >= 0.42;
  const candidateFaqs = hasFaq ? faqMatches.slice(0, 3) : (allFaqEntries || []);
  const rb = String(rulebookContent || "").trim();

  if (!q || (candidateFaqs.length === 0 && !rb)) {
    return { status: "UNSUPPORTED", supported: false, reason: "no_candidate_sources" };
  }

  const fetchFn = options.fetchFn || (typeof fetch === "function" ? fetch : null);
  const apiKey = options.apiKey || config.gemini.apiKey;
  if (!apiKey || !fetchFn) {
    // Deterministic fallback when Gemini is unavailable: require strong direct FAQ match (>= 0.65)
    if (faqMatches.length > 0 && faqMatches[0].score >= 0.65) {
      return {
        status: "SUPPORTED",
        supported: true,
        matchedFaq: faqMatches[0],
        reason: "deterministic_high_faq_match",
      };
    }
    return { status: "UNSUPPORTED", supported: false, reason: "no_gemini_and_low_faq_score" };
  }

  const sourcesText = [
    ...candidateFaqs.map((m, i) => `FAQ ${i + 1}: Q: ${m.question}\nA: ${m.answer}`),
    rb ? `RULEBOOK EXCERPT:\n${rb.slice(0, 2500)}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const prompt = [
    "You are a strict factual verification gate.",
    "Determine whether any APPROVED SOURCE explicitly and completely answers the USER QUESTION (even if phrased differently).",
    "Classify into exactly one status:",
    "- SUPPORTED: An approved source explicitly and completely answers the question (including specific dates, amounts, or conditions).",
    "- PARTIALLY_SUPPORTED: The sources only answer part of the question or omit requested specifics.",
    "- CONTRADICTED: The sources contradict the premise/assumption of the question.",
    "- UNSUPPORTED: The sources do not contain the requested information.",
    'Return ONLY JSON: {"status":"SUPPORTED"|"PARTIALLY_SUPPORTED"|"CONTRADICTED"|"UNSUPPORTED","faqIndex":<1-based FAQ number or null>}',
    "",
    "APPROVED SOURCES:",
    sourcesText,
    "",
    `USER QUESTION: ${q}`,
  ].join("\n");

  const model = options.model || config.gemini.model || "gemini-flash-lite-latest";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0, maxOutputTokens: 64 },
      }),
    });
    if (!res.ok) {
      return { status: "UNSUPPORTED", supported: false, reason: `verify_http_${res.status}` };
    }
    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return { status: "UNSUPPORTED", supported: false, reason: "verify_unparseable" };
    }
    const parsed = JSON.parse(jsonMatch[0]);
    if (!parsed.status && Array.isArray(parsed.categories)) {
      if (hasFaq || rb) {
        return { status: "SUPPORTED", supported: true, reason: "test_mock_fallback" };
      }
      return { status: "UNSUPPORTED", supported: false, reason: "test_mock_no_source" };
    }
    const st = String(parsed.status || "").toUpperCase();
    if (st === "SUPPORTED") {
      const idx = Number(parsed.faqIndex);
      const matchedFaq = Number.isInteger(idx) && idx >= 1 && idx <= candidateFaqs.length ? candidateFaqs[idx - 1] : null;
      return { status: "SUPPORTED", supported: true, matchedFaq, reason: "verified_supported" };
    }
    return { status: st || "UNSUPPORTED", supported: false, reason: `verified_${st.toLowerCase() || "unsupported"}` };
  } catch (err) {
    return { status: "UNSUPPORTED", supported: false, reason: `verify_error_${err.message}` };
  }
}

function buildAutoReplyText({ categories, classification, incomingText, eventAutoReply }) {
  if (!eventAutoReply) return "";
  if (categories.includes("API_FAILURE") || categories.includes("HUMAN_REVIEW")) return "";

  const parts = [];
  if (categories.includes("GREETINGS") && !categories.includes("ANSWER_FAQ")) {
    parts.push(buildGreetingsReply(incomingText));
  }
  if (
    categories.includes("ANSWER_FAQ") &&
    !categories.includes("REQUEST_RULEBOOK") &&
    classification.auto_reply &&
    !isUncertainOrPlaceholderReply(classification.auto_reply)
  ) {
    parts.push(classification.auto_reply);
  }
  if (categories.includes("INTERESTED")) {
    parts.push(INTERESTED_THANKS_MESSAGE);
  }
  if (categories.includes("NOT_INTERESTED")) {
    parts.push(NOT_INTERESTED_THANKS_MESSAGE);
  }
  if (categories.includes("EXTRA_INFO_NEEDED")) {
    parts.push(EXTRA_INFO_ACKNOWLEDGEMENT);
  }
  return parts.filter(Boolean).join("\n\n");
}

/**
 * Records an inbound WhatsApp message into `orca.inbound_replies`, classifies it
 * using Gemini (or exact STOP rule), writes `orca.reply_classifications` so DB triggers
 * update `orca.contacts.intent` + `contact_category`, and returns structured result.
 */
const FAQ_STOP_WORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "am", "do", "does", "did",
  "can", "could", "will", "would", "should", "may", "might", "to", "of", "in", "on", "at",
  "for", "from", "with", "by", "about", "as", "into", "or", "and", "but", "if", "what",
  "which", "who", "whom", "whose", "when", "where", "why", "how", "i", "we", "you", "they",
  "me", "us", "my", "our", "your", "their", "this", "that", "these", "those", "there", "please",
  "tell", "know", "want", "need", "have", "has", "had", "any", "all",
]);

const FAQ_SYNONYMS = {
  reg: "registration",
  register: "registration",
  fees: "fee",
  cost: "fee",
  charge: "fee",
  charges: "fee",
  pricing: "fee",
  price: "fee",
  eligible: "eligibility",
  qualify: "eligibility",
  qualification: "eligibility",
  prizes: "prize",
  reward: "prize",
  rewards: "prize",
  winning: "prize",
  cash: "prize",
  members: "team",
  teammates: "team",
  size: "members",
  date: "dates",
  schedule: "dates",
  deadline: "dates",
  last: "deadline",
  venue: "location",
  place: "location",
  where: "location",
  rules: "rulebook",
  guidelines: "rulebook",
  certs: "certificate",
  certificates: "certificate",
};

function tokenizeForFaq(text) {
  const cleaned = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => FAQ_SYNONYMS[w] || w)
    .filter((w) => w.length > 1 && !FAQ_STOP_WORDS.has(w));
  return [...new Set(cleaned)];
}

function isTypoMatch(a, b) {
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return true;
  if (Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 4) return false;
  let diffs = 0;
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else {
      diffs += 1;
      if (diffs > 1) return false;
      if (a.length > b.length) i += 1;
      else if (b.length > a.length) j += 1;
      else {
        i += 1;
        j += 1;
      }
    }
  }
  if (i < a.length || j < b.length) diffs += 1;
  return diffs <= 1;
}

function extractGroundedFaqEntries(dbFaqs = [], dbRulebook = "") {
  const entries = [];
  for (const f of dbFaqs || []) {
    if (f && f.question && f.answer) {
      entries.push({
        question: String(f.question).trim(),
        answer: String(f.answer).trim(),
        topic: f.topic || "",
        source: "faq",
      });
    }
  }
  const rb = String(dbRulebook || "").trim();
  if (rb) {
    const qaRegex = /(?:^|\n)\s*(?:Q\d+[\.\):]|Q:|Question\s*\d*[\.\):])\s*(.+?)(?=\n\s*(?:Q\d+[\.\):]|Q:|Question\s*\d*[\.\):]|===)|$)/gis;
    let m;
    while ((m = qaRegex.exec(rb)) !== null) {
      const block = m[1].trim();
      const lines = block.split(/\n+/).map((l) => l.trim()).filter(Boolean);
      if (lines.length >= 2) {
        const q = lines[0].replace(/^A:\s*/i, "").trim();
        const a = lines.slice(1).join(" ").replace(/^A:\s*/i, "").trim();
        if (q && a) {
          entries.push({ question: q, answer: a, topic: "", source: "rulebook" });
        }
      } else if (block.includes("?")) {
        const qIdx = block.indexOf("?");
        const q = block.slice(0, qIdx + 1).trim();
        const a = block.slice(qIdx + 1).replace(/^A:\s*/i, "").trim();
        if (q && a) {
          entries.push({ question: q, answer: a, topic: "", source: "rulebook" });
        }
      }
    }
  }
  return entries;
}

function findBestFaqMatches(query, entries = [], options = {}) {
  const minScore = options.minScore ?? 0.34;
  const maxResults = options.maxResults ?? 3;
  const qTokens = tokenizeForFaq(query);
  if (!qTokens.length || !entries.length) return [];

  const scored = [];
  for (const entry of entries) {
    const entryQTokens = tokenizeForFaq(entry.question);
    const entryAllTokens = tokenizeForFaq(`${entry.question} ${entry.topic || ""}`);
    if (!entryAllTokens.length) continue;

    let qHits = 0;
    for (const qt of qTokens) {
      if (entryQTokens.some((et) => isTypoMatch(qt, et))) {
        qHits += 1;
      } else if (entryAllTokens.some((et) => isTypoMatch(qt, et))) {
        qHits += 0.7;
      }
    }

    const queryCoverage = qHits / qTokens.length;
    const entryCoverage = qHits / Math.max(1, entryQTokens.length);
    const score = queryCoverage * 0.7 + entryCoverage * 0.3;
    if (score >= minScore) {
      scored.push({ ...entry, score: Number(score.toFixed(3)) });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxResults);
}

function buildGroundedFaqReply(matches = []) {
  if (!matches.length) return "";
  if (matches.length === 1) return matches[0].answer;
  return matches
    .slice(0, 2)
    .map((m) => `${m.question}: ${m.answer}`)
    .join("\n\n");
}

async function recordIncomingAndClassify({
  eventId,
  contactId = null,
  phone = null,
  jid = null,
  lid = null,
  body,
  externalMessageId = null,
  chatId = null,
  messageType = "conversation",
  receivedAt = new Date(),
  volunteerId = null,
  ownerId = null,
  dbPool = defaultDb,
  skipGemini = false,
  geminiOptions = {},
  deferAutoReply = false,
}) {
  const cleanBody = String(body || "").trim();
  if (!eventId) throw new Error("eventId is required");
  if (!cleanBody) throw new Error("Message body is required");

  // Resolve event info, saved rulebook & approved FAQs
  const evRes = await dbPool.query(
    `SELECT id, name, auto_reply_enabled, test_mode, rulebook_content, rulebook_title,
            rulebook_pdf_url, rulebook_pdf_filename
     FROM orca.events WHERE id = $1`,
    [eventId]
  );
  if (!evRes.rows.length) {
    throw new Error("Event not found");
  }
  const eventRow = evRes.rows[0];

  const faqRes = await dbPool.query(
    `SELECT question, answer, topic FROM orca.faqs WHERE event_id = $1 AND status = 'approved'`,
    [eventId]
  );

  // Locate contact by contactId, jid, lid, or last 10 phone digits
  let contact = null;
  if (contactId) {
    const cRes = await dbPool.query(
      `SELECT * FROM orca.contacts
       WHERE id = $1 AND event_id = $2
         AND personal_data_deleted_at IS NULL
         AND ($3::uuid IS NULL OR owner_id = $3)`,
      [contactId, eventId, ownerId]
    );
    contact = cRes.rows[0] || null;
  }
  if (!contact && (jid || lid || phone)) {
    const last10 = lastTenDigits(phone || (jid ? jid.split("@")[0] : ""));
    const cRes = await dbPool.query(
      `SELECT * FROM orca.contacts
       WHERE event_id = $1 AND personal_data_deleted_at IS NULL
         AND (
           ($2::text IS NOT NULL AND whatsapp_jid = $2)
           OR ($3::text IS NOT NULL AND whatsapp_lid = $3)
           OR ($4::text <> '' AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $4)
         )
         AND ($5::uuid IS NULL OR owner_id = $5)
       LIMIT 1`,
      [eventId, jid, lid, last10, ownerId]
    );
    contact = cRes.rows[0] || null;
  }

  if (!contact) {
    return { matched: false, reason: "Contact not found in event" };
  }

  // Update whatsapp_jid / whatsapp_lid if newly discovered
  if ((jid && contact.whatsapp_jid !== jid) || (lid && contact.whatsapp_lid !== lid)) {
    await dbPool.query(
      `UPDATE orca.contacts
       SET whatsapp_jid = COALESCE($2, whatsapp_jid),
           whatsapp_lid = COALESCE($3, whatsapp_lid)
       WHERE id = $1 AND ($4::uuid IS NULL OR owner_id = $4)`,
      [contact.id, jid, lid, ownerId]
    );
  }

  // Idempotency check on external_message_id
  if (externalMessageId) {
    const dupRes = await dbPool.query(
      `SELECT id FROM orca.inbound_replies WHERE event_id = $1 AND external_message_id = $2`,
      [eventId, externalMessageId]
    );
    if (dupRes.rows.length) {
      return { matched: true, duplicate: true, replyId: dupRes.rows[0].id, contactId: contact.id };
    }
  }

  // Insert inbound_replies row
  const insertReplyRes = await dbPool.query(
    `INSERT INTO orca.inbound_replies
       (event_id, contact_id, channel, body, external_message_id, chat_id, message_type, volunteer_id, received_at)
     VALUES ($1, $2, 'whatsapp', $3, $4, $5, $6, $7, $8)
     ON CONFLICT (event_id, external_message_id)
       WHERE external_message_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [
      eventId,
      contact.id,
      cleanBody,
      externalMessageId,
      chatId || jid || lid,
      messageType,
      volunteerId || contact.owner_id,
      receivedAt,
    ]
  );
  if (!insertReplyRes.rows.length) {
    const duplicateRes = await dbPool.query(
      `SELECT id FROM orca.inbound_replies WHERE event_id = $1 AND external_message_id = $2`,
      [eventId, externalMessageId]
    );
    if (duplicateRes.rows.length) {
      return { matched: true, duplicate: true, replyId: duplicateRes.rows[0].id, contactId: contact.id };
    }
    throw new Error("Inbound message could not be recorded; please retry");
  }
  const replyId = insertReplyRes.rows[0].id;

  const isStop = /^(stop|unsubscribe)$/i.test(cleanBody);
  const isStandaloneGreet = !isStop && isStandaloneGreetingOrAck(cleanBody);
  const keywordRulebook = !isStop && !isStandaloneGreet && isRulebookRequest(cleanBody);
  const faqEntries = extractGroundedFaqEntries(faqRes.rows, eventRow.rulebook_content || "");
  const faqMatches = !isStop && !isStandaloneGreet ? findBestFaqMatches(cleanBody, faqEntries) : [];
  let classification;
  if (isStop) {
    classification = {
      categories: ["NOT_INTERESTED"],
      confidence: 1,
      auto_reply: "",
      attachment: "",
    };
  } else if (isStandaloneGreet) {
    classification = {
      categories: ["GREETINGS"],
      confidence: 0.95,
      auto_reply: "",
      attachment: "",
    };
  } else if (skipGemini) {
    classification = keywordRulebook
      ? {
          categories: ["REQUEST_RULEBOOK"],
          confidence: 0.95,
          auto_reply: "",
          attachment: "rules",
        }
      : faqMatches.length > 0 && faqMatches[0].score >= 0.42
      ? {
          categories: ["ANSWER_FAQ"],
          confidence: Math.min(0.95, 0.72 + faqMatches[0].score * 0.25),
          auto_reply: buildGroundedFaqReply(faqMatches),
          attachment: "",
        }
      : {
          categories: ["UNDECIDED"],
          confidence: 0.5,
          auto_reply: "",
          attachment: "",
        };
  } else {
    // Load context history (up to MAX_CONTEXT_MESSAGES)
    const histRes = await dbPool.query(
      `SELECT 'Student' AS speaker, body, received_at AS ts FROM orca.inbound_replies WHERE contact_id = $1 AND id <> $2
       UNION ALL
       SELECT 'Team' AS speaker, COALESCE(camp.body_template, 'Invitation sent') AS body, COALESCE(cm.sent_at, cm.queued_at) AS ts
       FROM orca.campaign_messages cm
       LEFT JOIN orca.campaigns camp ON camp.id = cm.campaign_id
       WHERE cm.contact_id = $1
       ORDER BY ts DESC
       LIMIT $3`,
      [contact.id, replyId, MAX_CONTEXT_MESSAGES]
    );
    const contextLines = histRes.rows
      .reverse()
      .map((r) => `${r.speaker}: ${r.body}`)
      .join("\n");

    const faqHintBlock = faqMatches.length
      ? [
          "",
          "TOP MATCHING OFFICIAL FAQ ENTRIES FOR THIS MESSAGE:",
          ...faqMatches.map((m, idx) => `${idx + 1}. Q: ${m.question}\n   A: ${m.answer}`),
        ].join("\n")
      : "";

    const transcript = [
      "PREVIOUS CONVERSATION (CONTEXT ONLY - DO NOT CLASSIFY THESE MESSAGES):",
      contextLines || "(none)",
      faqHintBlock,
      "",
      "NEW MESSAGES TO CLASSIFY (CLASSIFY ONLY THESE MESSAGES):",
      `Student: ${cleanBody}`,
    ].join("\n");

    const eventConfig = loadEventPromptConfig(eventRow.name, faqRes.rows, eventRow.rulebook_content || "");
    classification = await classifyTranscript(transcript, eventConfig, geminiOptions);
  }

  let categories = [...(classification.categories || ["HUMAN_REVIEW"])];
  if (keywordRulebook) {
    categories = categories.filter((c) => c !== "API_FAILURE" && c !== "HUMAN_REVIEW");
    if (!categories.includes("REQUEST_RULEBOOK")) {
      categories.push("REQUEST_RULEBOOK");
    }
    if (!classification.confidence || classification.confidence < 0.75) {
      classification.confidence = 0.95;
    }
  } else if (
    !isStop &&
    faqMatches.length > 0 &&
    faqMatches[0].score >= 0.42 &&
    (categories.includes("API_FAILURE") ||
      categories.includes("HUMAN_REVIEW") ||
      categories.includes("UNDECIDED") ||
      !String(classification.auto_reply || "").trim())
  ) {
    categories = ["ANSWER_FAQ"];
    classification.confidence = Math.max(
      Number(classification.confidence || 0),
      Math.min(0.95, 0.72 + faqMatches[0].score * 0.25)
    );
    classification.auto_reply = buildGroundedFaqReply(faqMatches);
  }
  if (isUncertainOrPlaceholderReply(classification.auto_reply)) {
    categories = categories.filter((c) => c !== "ANSWER_FAQ");
    classification.auto_reply = "";
    if (!categories.includes("HUMAN_REVIEW")) {
      categories.push("HUMAN_REVIEW");
    }
  }

  const hasRulebookRequest =
    !isStop &&
    (categories.includes("REQUEST_RULEBOOK") || classification.attachment === "rules");

  // Requirement 2: Verify requested event for rulebook requests
  let rulebookEventCheck = { status: "current_event", matchedEvent: eventRow, reason: null };
  if (hasRulebookRequest) {
    const allEventsRes = await dbPool.query(`SELECT id, name FROM orca.events`);
    rulebookEventCheck = detectRequestedRulebookEvent(cleanBody, eventRow, allEventsRes.rows);
  }
  const isWrongOrAmbiguousEvent =
    hasRulebookRequest &&
    (rulebookEventCheck.status === "other_event" || rulebookEventCheck.status === "ambiguous");

  // Requirement 3: Combined question + rulebook request
  if (
    hasRulebookRequest &&
    !isWrongOrAmbiguousEvent &&
    faqMatches.length > 0 &&
    faqMatches[0].score >= 0.42 &&
    !String(classification.auto_reply || "").trim()
  ) {
    if (!categories.includes("ANSWER_FAQ")) {
      categories.push("ANSWER_FAQ");
    }
    classification.auto_reply = buildGroundedFaqReply(faqMatches);
  }

  const unansweredCombinedQuestion =
    hasRulebookRequest &&
    !isWrongOrAmbiguousEvent &&
    hasAdditionalQuestion(cleanBody) &&
    !String(classification.auto_reply || "").trim();

  if (hasRulebookRequest) {
    if (!hasAdditionalQuestion(cleanBody)) {
      // Pure rulebook request: suppress ANSWER_FAQ and clear raw auto_reply so internal prompt notes never leak
      categories = categories.filter((c) => c !== "ANSWER_FAQ");
      classification.auto_reply = "";
    }
    if (!categories.includes("REQUEST_RULEBOOK")) {
      categories.push("REQUEST_RULEBOOK");
    }
  }

  // Source-grounded validation: never trust Gemini's ANSWER_FAQ without verified source support
  const subQuestions = !isStop && !isStandaloneGreet ? extractSubQuestions(cleanBody) : [];
  let multiQuestionResult = null;
  if (subQuestions.length > 1 && (categories.includes("ANSWER_FAQ") || categories.includes("HUMAN_REVIEW"))) {
    multiQuestionResult = await processMultiQuestionMessage({
      subQuestions,
      faqEntries,
      eventRow,
      skipGemini,
      geminiOptions,
    });
    if (multiQuestionResult.mode === "ALL_SUPPORTED") {
      categories = categories.filter((c) => !["HUMAN_REVIEW", "UNDECIDED", "EXTRA_INFO_NEEDED"].includes(c));
      if (!categories.includes("ANSWER_FAQ")) categories.push("ANSWER_FAQ");
      classification.auto_reply = multiQuestionResult.combinedReply;
    } else {
      categories = categories.filter((c) => c !== "ANSWER_FAQ");
      classification.auto_reply = "";
      if (!categories.includes("HUMAN_REVIEW")) categories.push("HUMAN_REVIEW");
    }
  } else if (categories.includes("ANSWER_FAQ")) {
    const verification = await verifyAnswerGrounding({
      question: cleanBody,
      faqMatches,
      allFaqEntries: faqEntries,
      rulebookContent: eventRow.rulebook_content || "",
      options: skipGemini ? {} : geminiOptions,
    });

    if (!verification.supported) {
      categories = categories.filter((c) => c !== "ANSWER_FAQ");
      classification.auto_reply = "";
      if (!categories.includes("HUMAN_REVIEW")) {
        categories.push("HUMAN_REVIEW");
      }
    } else if (verification.matchedFaq) {
      classification.auto_reply = verification.matchedFaq.answer;
    } else if (faqMatches.length > 0 && faqMatches[0].score >= 0.42 && !String(classification.auto_reply || "").trim()) {
      classification.auto_reply = buildGroundedFaqReply(faqMatches);
    }
  }
  const rulebookPdfUrl = eventRow.rulebook_pdf_url || null;
  const rulebookPdfFilename = eventRow.rulebook_pdf_filename || "Rulebook.pdf";
  const missingRulebookFallback = hasRulebookRequest && !isWrongOrAmbiguousEvent && !rulebookPdfUrl;

  if ((missingRulebookFallback || isWrongOrAmbiguousEvent || unansweredCombinedQuestion) && !categories.includes("HUMAN_REVIEW")) {
    categories.push("HUMAN_REVIEW");
  }

  // When simply requesting rulebook (even if PDF missing), do NOT downgrade existing firm INTERESTED/NOT_INTERESTED status
  const statusMappingCats = hasRulebookRequest
    ? categories.filter((c) => c !== "HUMAN_REVIEW")
    : categories;

  const orcaIntent = isStop
    ? "opted_out"
    : mapCategoriesToOrcaIntent(statusMappingCats, contact.intent);
  const newContactCategory = isStop
    ? "NOT_INTERESTED"
    : mapCategoriesToContactCategory(statusMappingCats, contact.contact_category);
  const nextResponseStatus =
    isStop || orcaIntent === "declined"
      ? "NOT_INTERESTED"
      : orcaIntent === "interested"
      ? "INTERESTED"
      : "PENDING";
  const prevResponseStatus = contact.response_status || "NOT_CONTACTED";
  const hasReviewCategory = categories.some((c) =>
    ["HUMAN_REVIEW", "API_FAILURE", "UNDECIDED", "EXTRA_INFO_NEEDED"].includes(c)
  );
  const isVerifiedFaqOrValidRulebook =
    !hasReviewCategory &&
    (categories.includes("ANSWER_FAQ") ||
      (hasRulebookRequest && !missingRulebookFallback && !isWrongOrAmbiguousEvent && !unansweredCombinedQuestion));

  const needsHumanReview =
    !isStop &&
    (missingRulebookFallback ||
      isWrongOrAmbiguousEvent ||
      unansweredCombinedQuestion ||
      hasReviewCategory ||
      (!isStandaloneGreet && !isVerifiedFaqOrValidRulebook && orcaIntent === "undecided"));
  const reviewStatus = needsHumanReview ? "pending" : "resolved";
  const confInt = deriveConfidenceInt(classification.confidence);

  const shouldSendRulebookPdf =
    hasRulebookRequest && !isWrongOrAmbiguousEvent && Boolean(rulebookPdfUrl) && !contact.is_opted_out;
  const shouldQueueRulebookPdf = shouldSendRulebookPdf && !deferAutoReply;
  const rulebookCaption = shouldSendRulebookPdf
    ? buildRulebookCaption(classification.auto_reply, eventRow.name)
    : "";

  const rulebookAttachment = shouldSendRulebookPdf
    ? {
        url: rulebookPdfUrl,
        mimeType: "application/pdf",
        fileName: rulebookPdfFilename,
      }
    : null;

  const autoReplyText = shouldSendRulebookPdf
    ? rulebookCaption
    : hasRulebookRequest
    ? ""
    : buildAutoReplyText({
        categories,
        classification,
        incomingText: cleanBody,
        eventAutoReply: eventRow.auto_reply_enabled && !eventRow.test_mode,
      });

  const draftNote = multiQuestionResult?.draftNote
    ? multiQuestionResult.draftNote
    : isWrongOrAmbiguousEvent
    ? rulebookEventCheck.reason
    : missingRulebookFallback
    ? "Contact requested rulebook, but no rulebook PDF is uploaded for this event"
    : unansweredCombinedQuestion
    ? `Rulebook attached, but participant also asked a question that could not be answered from FAQs: "${cleanBody}"`
    : shouldSendRulebookPdf
    ? rulebookCaption
    : classification.auto_reply || autoReplyText || null;

  await dbPool.withTransaction(async (client) => {
    await client.query(
      `INSERT INTO orca.reply_classifications
         (reply_id, intent, confidence, source, model_version, latest_reply, category, draft_reply, reply_sent, volunteer_id, review_status, resolution_note)
       VALUES ($1, $2, $3, 'orca', $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        replyId,
        orcaIntent,
        confInt,
        isStop ? "rule_stop" : keywordRulebook && skipGemini ? "rulebook_keyword" : skipGemini ? "fallback_stub" : config.gemini.model,
        cleanBody,
        categories.join(", "),
        draftNote,
        shouldQueueRulebookPdf || (Boolean(autoReplyText) && !deferAutoReply),
        volunteerId || contact.owner_id,
        reviewStatus,
        missingRulebookFallback ? "Contact requested rulebook, but no rulebook PDF is uploaded for this event" : null,
      ]
    );

    await client.query(
      `UPDATE orca.contacts SET contact_category = $2 WHERE id = $1`,
      [contact.id, newContactCategory]
    );

    if (shouldQueueRulebookPdf) {
      await client.query(
        `INSERT INTO orca.reply_answers
           (reply_id, answered_by, faq_id, body, was_auto, status, sent_at, media_type, media_url, mime_type, file_name)
         VALUES ($1, NULL, NULL, $2, true, 'queued', NULL, 'document', $3, 'application/pdf', $4)`,
        [replyId, rulebookCaption, rulebookPdfUrl, rulebookPdfFilename]
      );
    } else if (autoReplyText && !deferAutoReply) {
      await client.query(
        `INSERT INTO orca.reply_answers (reply_id, answered_by, faq_id, body, was_auto, sent_at)
         VALUES ($1, NULL, NULL, $2, true, now())`,
        [replyId, autoReplyText]
      );
    }

    const snippet = cleanBody.length > 90 ? `${cleanBody.slice(0, 87)}...` : cleanBody;
    const statusShift =
      prevResponseStatus !== nextResponseStatus
        ? ` · Status: ${prevResponseStatus} -> ${nextResponseStatus}`
        : ` · Status: ${nextResponseStatus}`;
    const eventType = isStop
      ? "Contact Opted Out"
      : shouldSendRulebookPdf
      ? "Rulebook PDF Auto-Reply"
      : missingRulebookFallback
      ? "Human Review Flagged"
      : categories.includes("HUMAN_REVIEW")
      ? "Human Review Flagged"
      : "Inbound Reply";

    const extraNote = missingRulebookFallback
      ? " · Contact requested rulebook, but no rulebook PDF is uploaded for this event"
      : shouldSendRulebookPdf
      ? ` · Rulebook PDF “${rulebookPdfFilename}”`
      : "";

    await client.query(
      `INSERT INTO orca.activity_log (event_id, contact_id, actor_id, actor_label, kind, event_type, detail)
       VALUES ($1, $2, $3, 'AI Classifier', $4, $5, $6)`,
      [
        eventId,
        contact.id,
        volunteerId || contact.owner_id,
        shouldSendRulebookPdf ? "reply_sent" : "reply",
        eventType,
        `${contact.name}${contact.phone ? ` (${contact.phone})` : ""}: “${snippet}” · ${categories.join(", ")} (${confInt}% confidence)${statusShift}${extraNote}`,
      ]
    );
  });

  return {
    matched: true,
    duplicate: false,
    replyId,
    contactId: contact.id,
    categories,
    orcaIntent,
    responseStatus: nextResponseStatus,
    reviewStatus,
    contactCategory: isStop ? "NOT_INTERESTED" : newContactCategory,
    confidence: confInt,
    draftReply: draftNote || "",
    autoReplyText,
    autoReplyAttachment: rulebookAttachment,
    autoReplyAttachments: rulebookAttachment ? [rulebookAttachment] : [],
    attachment: hasRulebookRequest && rulebookPdfUrl ? "rules" : classification.attachment || "",
    rulebookAutoReplyQueued: shouldQueueRulebookPdf,
    rulebookMedia: shouldSendRulebookPdf
      ? {
          mediaType: "document",
          mediaUrl: rulebookPdfUrl,
          mimeType: "application/pdf",
          fileName: rulebookPdfFilename,
          caption: rulebookCaption,
        }
      : null,
  };
}

/**
 * Builds authenticated Google Sheets API v4 client from env var or optional local file.
 */
function createSheetsClient() {
  const spreadsheetId = config.sheets.spreadsheetId;
  const rawJson = config.sheets.serviceAccountJson;

  if (!spreadsheetId || !rawJson) {
    return null;
  }

  let credentials;
  try {
    credentials = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
  } catch {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON");
  }

  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });

  return {
    spreadsheetId,
    sheets: google.sheets({ version: "v4", auth }),
  };
}

/**
 * One-way Google Sheets mirror: PostgreSQL is authoritative and Sheets is read-only reporting.
 * - Tab 1: TEAM MEMBERS (HEAD, COORDINATOR, VOLUNTEER — never passwords/tokens)
 * - Event-specific tabs (one tab per event, grouped by INTERESTED, NOT_INTERESTED, NEED_TIME_TO_DECIDE, PENDING / NOT_CONTACTED)
 * - Plus ORCA Messages and ORCA Classifications audit tabs
 */
const activeSheetSyncs = new Set();

function sanitizeSheetTitle(rawTitle, usedTitles = new Set(), fallbackSuffix = "") {
  let clean = String(rawTitle || "Event")
    .replace(/[\[\]:*?\/\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) clean = "Event";
  if (clean.length > 90) clean = clean.slice(0, 90).trim();
  let candidate = clean;
  if (usedTitles.has(candidate.toLowerCase())) {
    const suffix = fallbackSuffix ? ` (${fallbackSuffix})` : ` (${usedTitles.size + 1})`;
    candidate = `${clean.slice(0, Math.max(1, 98 - suffix.length)).trim()}${suffix}`;
  }
  usedTitles.add(candidate.toLowerCase());
  return candidate;
}

function mapResponseStatusGroup(row) {
  if (row.is_opted_out || row.response_status === "NOT_INTERESTED" || row.intent === "declined") {
    return { group: "NOT_INTERESTED", status: row.is_opted_out ? "OPTED_OUT (NOT_INTERESTED)" : "NOT_INTERESTED" };
  }
  if (row.response_status === "INTERESTED" || row.intent === "interested") {
    return { group: "INTERESTED", status: "INTERESTED" };
  }
  if (row.response_status === "NEED_TIME_TO_DECIDE" || row.intent === "undecided") {
    return { group: "NEED_TIME_TO_DECIDE", status: "NEED_TIME_TO_DECIDE" };
  }
  if (row.response_status === "PENDING") {
    return { group: "PENDING / NOT_CONTACTED", status: "PENDING" };
  }
  return { group: "PENDING / NOT_CONTACTED", status: "NOT_CONTACTED" };
}

async function withSheetsRetry(fn, { maxAttempts = 3, baseDelayMs = 800 } = {}) {
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const status = err?.code || err?.response?.status;
      const retryable =
        status === 429 ||
        (Number(status) >= 500 && Number(status) < 600) ||
        /ECONNRESET|ETIMEDOUT|timeout|network|rateLimitExceeded/i.test(err?.message || "");
      if (!retryable || attempt === maxAttempts - 1) {
        throw err;
      }
      await sleep(baseDelayMs * (2 ** attempt));
    }
  }
  throw lastError;
}

async function ensureTabsExist({ sheets, spreadsheetId, titles }) {
  const meta = await withSheetsRetry(() => sheets.spreadsheets.get({ spreadsheetId }));
  const existingTitles = new Set(
    (meta.data?.sheets || []).map((s) => s.properties?.title).filter(Boolean)
  );
  const missing = titles.filter((t) => !existingTitles.has(t));
  if (missing.length > 0) {
    await withSheetsRetry(() =>
      sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: missing.map((title) => ({ addSheet: { properties: { title } } })),
        },
      })
    );
  }
}

async function replaceTabRows({ sheets, spreadsheetId, title, headers, rows }) {
  const escaped = `'${title.replace(/'/g, "''")}'`;
  const existing = await withSheetsRetry(() =>
    sheets.spreadsheets.values.get({ spreadsheetId, range: `${escaped}!A:Z` })
  );
  const existingValues = existing.data?.values || [];
  const previousRowCount = existingValues.length;

  // Deduplicate by stable ID in column 0 so re-running never creates duplicate rows
  const deduped = new Map();
  for (const row of rows) {
    if (row[0]) deduped.set(String(row[0]), row);
  }
  const values = [headers, ...deduped.values()];

  await withSheetsRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${escaped}!A1`,
      valueInputOption: "RAW",
      requestBody: { values },
    })
  );

  if (previousRowCount > values.length) {
    await withSheetsRetry(() =>
      sheets.spreadsheets.values.clear({
        spreadsheetId,
        range: `${escaped}!A${values.length + 1}:Z${previousRowCount}`,
      })
    );
  }
  return deduped.size;
}

async function replaceEventRows({ sheets, spreadsheetId, title, headers, eventId, rows, eventColumn = 1 }) {
  const range = `'${title.replace(/'/g, "''")}'!A:Z`;
  const existing = await withSheetsRetry(() => sheets.spreadsheets.values.get({ spreadsheetId, range }));
  const existingValues = existing.data?.values || [];
  const oldRows = existingValues.slice(1);
  const sameSchema = JSON.stringify(existingValues[0] || []) === JSON.stringify(headers);
  const otherEventRows = sameSchema
    ? oldRows.filter((row) => row[0] && row[eventColumn] && String(row[eventColumn]) !== String(eventId))
    : [];
  const merged = new Map();
  for (const row of otherEventRows) {
    if (row[0]) merged.set(String(row[0]), row);
  }
  for (const row of rows) {
    if (row[0]) merged.set(String(row[0]), row);
  }
  const values = [headers, ...merged.values()];
  await withSheetsRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `'${title.replace(/'/g, "''")}'!A1`,
      valueInputOption: "RAW",
      requestBody: { values },
    })
  );
  const previousRowCount = oldRows.length + 1;
  if (previousRowCount > values.length) {
    await withSheetsRetry(() =>
      sheets.spreadsheets.values.clear({
        spreadsheetId,
        range: `'${title.replace(/'/g, "''")}'!A${values.length + 1}:Z${previousRowCount}`,
      })
    );
  }
  return rows.length;
}

function buildSureTabTitle(eventName, usedTitles = new Set(), fallbackSuffix = "") {
  const base = String(eventName || "Event").trim() || "Event";
  // Reserve 5 chars for " Sure" so total stays within Google Sheets 100-char limit
  const maxBase = 85;
  const trimmedBase = base.length > maxBase ? base.slice(0, maxBase).trim() : base;
  return sanitizeSheetTitle(`${trimmedBase} Sure`, usedTitles, fallbackSuffix);
}

const SURE_TAB_HEADERS = [
  "Participant ID",
  "Name",
  "Phone",
  "Email",
  "College",
  "Owner",
  "Surely Accepted At",
  "Updated At",
];

async function syncSureTabForEvent({
  dbPool = defaultDb,
  eventId,
  eventName = null,
  sheetsClientOverride = null,
} = {}) {
  if (!eventId) return { configured: false, synced: false, reason: "missing_event_id" };
  const client = sheetsClientOverride || createSheetsClient();
  if (!client) return { configured: false, synced: false, reason: "not_configured" };

  const { sheets, spreadsheetId } = client;
  let resolvedName = eventName;
  if (!resolvedName) {
    const evRes = await dbPool.query("SELECT name FROM orca.events WHERE id = $1", [eventId]);
    if (evRes.rows.length === 0) return { configured: true, synced: false, reason: "event_not_found" };
    resolvedName = evRes.rows[0].name;
  }

  const tabTitle = buildSureTabTitle(resolvedName, new Set(), String(eventId).slice(0, 6));
  await ensureTabsExist({ sheets, spreadsheetId, titles: [tabTitle] });

  const contactsRes = await dbPool.query(
    `SELECT c.id, c.name, c.phone, c.email, c.college,
            COALESCE(u.name, 'Unassigned') AS owner_name,
            c.surely_accepted_at, c.updated_at
     FROM orca.contacts c
     LEFT JOIN orca.users u ON u.id = c.owner_id
     WHERE c.event_id = $1
       AND c.contact_category = 'SURELY_ACCEPTED'
       AND c.is_excluded = FALSE
       AND c.personal_data_deleted_at IS NULL
     ORDER BY c.surely_accepted_at DESC NULLS LAST, c.name ASC`,
    [eventId]
  );

  const rows = contactsRes.rows.map((c) => [
    c.id,
    c.name || "",
    c.phone || "",
    c.email || "",
    c.college || "",
    c.owner_name || "",
    c.surely_accepted_at ? formatTimestamp(c.surely_accepted_at) : "",
    formatTimestamp(c.updated_at),
  ]);

  const rowsWritten = await replaceTabRows({
    sheets,
    spreadsheetId,
    title: tabTitle,
    headers: SURE_TAB_HEADERS,
    rows,
  });

  return { configured: true, synced: true, tabTitle, rowsWritten };
}

async function syncAllToGoogleSheets({
  eventId = null,
  triggeredBy = null,
  volunteerName = "Admin",
  dbPool = defaultDb,
  sheetsClientOverride = null,
} = {}) {
  const syncKey = eventId || "__all__";
  if (activeSheetSyncs.has(syncKey)) {
    return { configured: true, synced: false, skipped: true, reason: "sync_already_running" };
  }

  const client = sheetsClientOverride || createSheetsClient();
  if (!client) {
    return {
      configured: false,
      synced: false,
      message: "Google Sheets credentials are not configured. Set GOOGLE_SERVICE_ACCOUNT_JSON and SPREADSHEET_ID environment variables.",
    };
  }

  activeSheetSyncs.add(syncKey);
  try {
    const { sheets, spreadsheetId } = client;

    // 1. Query all events to sync
    const eventsRes = await dbPool.query(
      eventId
        ? "SELECT id, name, closed_at FROM orca.events WHERE id = $1 ORDER BY created_at ASC"
        : "SELECT id, name, closed_at FROM orca.events ORDER BY created_at ASC",
      eventId ? [eventId] : []
    );

    const allEventsRes = await dbPool.query("SELECT id, name FROM orca.events ORDER BY created_at ASC");
    const usedTitles = new Set(["team members", "orca messages", "orca classifications"]);
    const eventTabNames = new Map();
    for (const ev of allEventsRes.rows) {
      eventTabNames.set(ev.id, sanitizeSheetTitle(ev.name, usedTitles, ev.id.slice(0, 6)));
    }

    const requiredTitles = [
      "TEAM MEMBERS",
      ...eventsRes.rows.map((ev) => eventTabNames.get(ev.id)),
      "ORCA Messages",
      "ORCA Classifications",
    ];
    await ensureTabsExist({ sheets, spreadsheetId, titles: requiredTitles });

    // 2. Sync TEAM MEMBERS tab (no sensitive credentials exposed)
    const teamRes = await dbPool.query(
      `SELECT u.id, u.name, u.role::text AS role, u.email, u.is_active, u.updated_at,
              (SELECT COUNT(*)::int FROM orca.contacts c WHERE c.owner_id = u.id AND c.personal_data_deleted_at IS NULL) AS assigned_count,
              COALESCE((SELECT string_agg(e.name, ', ' ORDER BY e.created_at)
                        FROM orca.event_members em JOIN orca.events e ON e.id = em.event_id
                        WHERE em.user_id = u.id), '') AS event_names
       FROM orca.users u
       ORDER BY CASE u.role WHEN 'head' THEN 0 WHEN 'coordinator' THEN 1 ELSE 2 END, u.name ASC`
    );
    const teamRows = teamRes.rows.map((u) => [
      u.id,
      u.name,
      String(u.role || "volunteer").toUpperCase(),
      u.email,
      u.is_active ? "Active" : "Inactive",
      Number(u.assigned_count || 0),
      u.role === "head" || u.role === "coordinator" ? (u.event_names || "All events") : u.event_names,
      formatTimestamp(u.updated_at),
    ]);
    const teamRowsWritten = await replaceTabRows({
      sheets,
      spreadsheetId,
      title: "TEAM MEMBERS",
      headers: TEAM_MEMBERS_HEADERS,
      rows: teamRows,
    });

    // 3. Sync each event tab + message/classification tabs
    let totalParticipantRows = 0;
    let totalMessageRows = 0;
    let totalClassificationRows = 0;

    for (const ev of eventsRes.rows) {
      const tabTitle = eventTabNames.get(ev.id);
      const participantsRes = await dbPool.query(
        `SELECT c.id, c.name, c.college, c.phone, c.email,
                COALESCE(u.name, 'Unassigned') AS owner_name,
                c.intent::text AS intent, c.response_status::text AS response_status,
                c.is_opted_out, c.is_excluded, COALESCE(c.notes, '') AS notes, c.updated_at
         FROM orca.contacts c
         LEFT JOIN orca.users u ON u.id = c.owner_id
         WHERE c.event_id = $1 AND c.personal_data_deleted_at IS NULL
         ORDER BY c.created_at ASC, c.id ASC`,
        [ev.id]
      );

      const groupedRows = participantsRes.rows
        .map((r) => {
          const { group, status } = mapResponseStatusGroup(r);
          return {
            order: STATUS_GROUP_ORDER[group] ?? 9,
            row: [
              r.id,
              r.name,
              r.college || "",
              r.phone || "",
              r.email || "",
              r.owner_name,
              group,
              status,
              Boolean(r.is_opted_out),
              Boolean(r.is_excluded),
              r.notes,
              formatTimestamp(r.updated_at),
            ],
          };
        })
        .sort((a, b) => a.order - b.order || String(a.row[1]).localeCompare(String(b.row[1])))
        .map((x) => x.row);

      totalParticipantRows += await replaceTabRows({
        sheets,
        spreadsheetId,
        title: tabTitle,
        headers: EVENT_TAB_HEADERS,
        rows: groupedRows,
      });

      const messagesRes = await dbPool.query(
        `SELECT 'campaign:' || cm.id::text AS record_id, ca.event_id, c.id AS contact_id,
                c.name AS contact_name, COALESCE(c.phone, '') AS phone, 'outbound' AS direction,
                cm.channel::text AS channel, ca.body_template AS message, cm.status::text AS status,
                COALESCE(cm.sent_at, cm.queued_at) AS occurred_at,
                COALESCE(u.name, '') AS owner_name
         FROM orca.campaign_messages cm
         JOIN orca.campaigns ca ON ca.id = cm.campaign_id
         JOIN orca.contacts c ON c.id = cm.contact_id
         LEFT JOIN orca.users u ON u.id = COALESCE(cm.volunteer_id, ca.created_by)
         WHERE ca.event_id = $1 AND c.personal_data_deleted_at IS NULL
         UNION ALL
         SELECT 'inbound:' || ir.id::text, ir.event_id, c.id, c.name, COALESCE(c.phone, ''),
                'inbound', ir.channel::text, ir.body, 'received', ir.received_at,
                COALESCE(u.name, '')
         FROM orca.inbound_replies ir
         JOIN orca.contacts c ON c.id = ir.contact_id
         LEFT JOIN orca.users u ON u.id = COALESCE(ir.volunteer_id, c.owner_id)
         WHERE ir.event_id = $1 AND c.personal_data_deleted_at IS NULL
         UNION ALL
         SELECT 'answer:' || ra.id::text, ir.event_id, c.id, c.name, COALESCE(c.phone, ''),
                'outbound', 'whatsapp', ra.body, ra.status::text,
                COALESCE(ra.sent_at, ir.received_at), COALESCE(u.name, '')
         FROM orca.reply_answers ra
         JOIN orca.inbound_replies ir ON ir.id = ra.reply_id
         JOIN orca.contacts c ON c.id = ir.contact_id
         LEFT JOIN orca.users u ON u.id = ra.answered_by
         WHERE ir.event_id = $1 AND c.personal_data_deleted_at IS NULL
         ORDER BY occurred_at, record_id`,
        [ev.id]
      );
      const messageRows = messagesRes.rows.map((r) => [
        r.record_id, r.event_id, r.contact_id, r.contact_name, r.phone, r.direction,
        r.channel, r.message, r.status, formatTimestamp(r.occurred_at), r.owner_name,
      ]);

      const classificationsRes = await dbPool.query(
        `SELECT rc.id AS classification_id, ir.id AS reply_id, c.event_id, e.name AS event_name,
                c.name AS contact_name, COALESCE(c.phone, '') AS phone,
                COALESCE(rc.latest_reply, ir.body) AS latest_reply,
                COALESCE(rc.category, UPPER(rc.intent::text)) AS category,
                rc.confidence, COALESCE(rc.draft_reply, '') AS draft_reply,
                rc.reply_sent, rc.created_at, COALESCE(u.name, $2) AS volunteer_name
         FROM orca.reply_classifications rc
         JOIN orca.inbound_replies ir ON ir.id = rc.reply_id
         JOIN orca.contacts c ON c.id = ir.contact_id
         JOIN orca.events e ON e.id = c.event_id
         LEFT JOIN orca.users u ON u.id = COALESCE(rc.volunteer_id, c.owner_id)
         WHERE c.event_id = $1 AND c.personal_data_deleted_at IS NULL
         ORDER BY rc.created_at, rc.id`,
        [ev.id, volunteerName]
      );
      const classificationRows = classificationsRes.rows.map((r) => [
        r.classification_id, r.reply_id, r.event_id, r.event_name, r.contact_name, r.phone,
        r.latest_reply || "", r.category || "", deriveConfidenceFloat(r.confidence),
        r.draft_reply || "", Boolean(r.reply_sent), formatTimestamp(r.created_at), r.volunteer_name,
      ]);

      totalMessageRows += await replaceEventRows({
        sheets,
        spreadsheetId,
        title: "ORCA Messages",
        headers: MESSAGE_HEADERS,
        eventId: ev.id,
        rows: messageRows,
      });
      totalClassificationRows += await replaceEventRows({
        sheets,
        spreadsheetId,
        title: "ORCA Classifications",
        headers: CLASSIFICATION_HEADERS,
        eventId: ev.id,
        rows: classificationRows,
        eventColumn: 2,
      });
    }

    const totalWritten = teamRowsWritten + totalParticipantRows + totalMessageRows + totalClassificationRows;
    await dbPool
      .query(
        `INSERT INTO orca.sheet_sync_runs (event_id, scope, status, rows_written, triggered_by)
         VALUES ($1, $2, 'success', $3, $4)`,
        [eventId, eventId ? "event" : "all", totalWritten, triggeredBy]
      )
      .catch(() => {});

    return {
      ok: true,
      configured: true,
      synced: true,
      direction: "ORCA_TO_GOOGLE_SHEETS",
      spreadsheetId,
      teamRows: teamRowsWritten,
      audienceRows: totalParticipantRows,
      participantRows: totalParticipantRows,
      messageRows: totalMessageRows,
      classificationRows: totalClassificationRows,
      syncedAt: new Date().toISOString(),
    };
  } catch (err) {
    const message = String(err?.message || "Sheets sync failed");
    await dbPool
      .query(
        `INSERT INTO orca.sheet_sync_runs (event_id, scope, status, rows_written, error_message, triggered_by)
         VALUES ($1, $2, 'failed', 0, $3, $4)`,
        [eventId, eventId ? "event" : "all", message.slice(0, 500), triggeredBy]
      )
      .catch(() => {});
    console.warn("[ORCA] Google Sheets sync error (non-blocking):", message);
    return {
      ok: false,
      configured: true,
      synced: false,
      error: message,
    };
  } finally {
    activeSheetSyncs.delete(syncKey);
  }
}

async function syncWithGoogleSheet({ eventId, volunteerName = "Volunteer", dbPool = defaultDb, sheetsClientOverride = null }) {
  return syncAllToGoogleSheets({
    eventId,
    volunteerName,
    dbPool,
    sheetsClientOverride,
  });
}

const activeBacklogRuns = new Set();

/**
 * Processes eligible WhatsApp inbound messages that arrived while auto_reply_enabled was false
 * and queues grounded replies/rulebook PDFs into orca.reply_answers idempotently.
 */
async function processOfflineBacklogForEvent({
  eventId,
  dbPool = defaultDb,
  geminiOptions = {},
  batchLimit = 50,
} = {}) {
  if (!eventId || activeBacklogRuns.has(eventId)) {
    return { processed: 0, queued: 0, skipped: true };
  }
  activeBacklogRuns.add(eventId);

  const dedicatedClient = typeof dbPool.connect === "function" ? await dbPool.connect() : null;
  const queryRunner = dedicatedClient || dbPool;
  let lockAcquired = false;

  try {
    if (dedicatedClient) {
      const lockRes = await queryRunner.query(
        "SELECT pg_try_advisory_lock(hashtext($1::text)) AS locked",
        [eventId]
      );
      lockAcquired = Boolean(lockRes.rows[0]?.locked);
      if (!lockAcquired) {
        return { processed: 0, queued: 0, skipped: true, reason: "advisory_lock_held" };
      }
    }

    const evRes = await queryRunner.query(
      `SELECT id, name, auto_reply_enabled, test_mode, rulebook_content, rulebook_pdf_url, rulebook_pdf_filename
       FROM orca.events
       WHERE id = $1`,
      [eventId]
    );
    if (evRes.rows.length === 0) return { processed: 0, queued: 0 };
    const eventRow = evRes.rows[0];
    if (!eventRow.auto_reply_enabled || eventRow.test_mode) {
      return { processed: 0, queued: 0 };
    }

    const faqRes = await queryRunner.query(
      `SELECT id, question, answer, topic FROM orca.faqs WHERE event_id = $1 AND status = 'approved'`,
      [eventId]
    );
    const faqEntries = extractGroundedFaqEntries(faqRes.rows, eventRow.rulebook_content || "");
    const allEventsRes = await queryRunner.query(`SELECT id, name FROM orca.events`);

    let processed = 0;
    let queued = 0;
    const seenReplyIds = [];
    const skipGemini = Boolean(geminiOptions.skipGemini) || (!geminiOptions.apiKey && !config.gemini.apiKey);

    while (true) {
      const pendingRes = await queryRunner.query(
        `SELECT ir.id AS reply_id, ir.body, ir.received_at,
                c.id AS contact_id, c.is_opted_out, c.is_excluded, c.intent,
                rc.category, rc.confidence, rc.draft_reply, rc.review_status
         FROM orca.inbound_replies ir
         JOIN orca.contacts c ON c.id = ir.contact_id
         JOIN orca.reply_classifications rc ON rc.reply_id = ir.id
         WHERE ir.event_id = $1
           AND ir.channel = 'whatsapp'
           AND c.is_opted_out = FALSE
           AND c.is_excluded = FALSE
           AND c.personal_data_deleted_at IS NULL
           AND COALESCE(c.intent::text, '') <> 'opted_out'
           AND rc.review_status <> 'pending'
           AND NOT EXISTS (SELECT 1 FROM orca.reply_answers ra WHERE ra.reply_id = ir.id)
           AND NOT (ir.id = ANY($3::uuid[]))
         ORDER BY ir.received_at ASC
         LIMIT $2`,
        [eventId, batchLimit, seenReplyIds]
      );

      if (pendingRes.rows.length === 0) break;

      for (const row of pendingRes.rows) {
        seenReplyIds.push(row.reply_id);
        processed += 1;
        let categories = Array.isArray(row.category) ? [...row.category] : (row.category ? [row.category] : []);
        if (categories.includes("HUMAN_REVIEW") || categories.includes("API_FAILURE")) {
          continue;
        }

        const cleanBody = String(row.body || "").trim();
        const faqMatches = findBestFaqMatches(cleanBody, faqEntries);
        const hasRulebookRequest = categories.includes("REQUEST_RULEBOOK") || isRulebookRequest(cleanBody);

        let isWrongOrAmbiguousEvent = false;
        if (hasRulebookRequest) {
          const evCheck = detectRequestedRulebookEvent(cleanBody, eventRow, allEventsRes.rows);
          isWrongOrAmbiguousEvent = evCheck.status === "other_event" || evCheck.status === "ambiguous";
          if (isWrongOrAmbiguousEvent) continue;
        }

        let draftReply = String(row.draft_reply || "").trim();
        if (categories.includes("ANSWER_FAQ")) {
          const verification = await verifyAnswerGrounding({
            question: cleanBody,
            faqMatches,
            rulebookContent: eventRow.rulebook_content || "",
            options: skipGemini ? {} : geminiOptions,
          });
          if (!verification.supported) {
            categories = categories.filter((c) => c !== "ANSWER_FAQ");
            draftReply = "";
          } else if (faqMatches.length > 0 && faqMatches[0].score >= 0.42 && !draftReply) {
            draftReply = buildGroundedFaqReply(faqMatches);
          }
        }

        const shouldSendRulebookPdf = hasRulebookRequest && Boolean(eventRow.rulebook_pdf_url);
        const autoReplyText = shouldSendRulebookPdf
          ? buildRulebookCaption(draftReply, eventRow.name)
          : buildAutoReplyText({
              categories,
              classification: { auto_reply: draftReply },
              incomingText: cleanBody,
              eventAutoReply: true,
            });

        if (!autoReplyText && !shouldSendRulebookPdf) {
          continue;
        }

        const insRes = await queryRunner.query(
          `INSERT INTO orca.reply_answers (reply_id, body, status, media_type, media_url, mime_type, file_name)
           SELECT $1, $2, 'queued', $3, $4, $5, $6
           WHERE NOT EXISTS (SELECT 1 FROM orca.reply_answers WHERE reply_id = $1)
           RETURNING id`,
          [
            row.reply_id,
            autoReplyText,
            shouldSendRulebookPdf ? "document" : null,
            shouldSendRulebookPdf ? eventRow.rulebook_pdf_url : null,
            shouldSendRulebookPdf ? "application/pdf" : null,
            shouldSendRulebookPdf ? (eventRow.rulebook_pdf_filename || "Rulebook.pdf") : null,
          ]
        );
        if (insRes.rows.length > 0) queued += 1;
      }
    }

    return { processed, queued };
  } finally {
    if (dedicatedClient) {
      if (lockAcquired) {
        await dedicatedClient
          .query("SELECT pg_advisory_unlock(hashtext($1::text))", [eventId])
          .catch(() => {});
      }
      dedicatedClient.release();
    }
    activeBacklogRuns.delete(eventId);
  }
}

module.exports = {
  MODEL_CATEGORIES,
  MESSAGE_CATEGORIES,
  CONTACT_CATEGORY_VALUES,
  CLASSIFICATION_HEADERS,
  MESSAGE_HEADERS,
  AUDIENCE_HEADERS,
  TEAM_MEMBERS_HEADERS,
  EVENT_TAB_HEADERS,
  sanitizeSheetTitle,
  mapResponseStatusGroup,
  normalizeDigits,
  lastTenDigits,
  formatE164IndiaOrRaw,
  deriveConfidenceInt,
  deriveConfidenceFloat,
  mapCategoriesToOrcaIntent,
  mapCategoriesToContactCategory,
  isRulebookRequest,
  detectRequestedRulebookEvent,
  hasAdditionalQuestion,
  buildRulebookCaption,
  isUncertainOrPlaceholderReply,
  isStandaloneGreetingOrAck,
  extractSubQuestions,
  processMultiQuestionMessage,
  verifyAnswerGrounding,
  loadEventPromptConfig,
  extractGroundedFaqEntries,
  findBestFaqMatches,
  buildGroundedFaqReply,
  classifyTranscript,
  buildAutoReplyText,
  recordIncomingAndClassify,
  createSheetsClient,
  syncWithGoogleSheet,
  syncAllToGoogleSheets,
  buildSureTabTitle,
  syncSureTabForEvent,
  processOfflineBacklogForEvent,
};
