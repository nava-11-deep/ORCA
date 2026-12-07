/**
 * ORCA | Inbound Replies, AI Team Hooks & FAQ Management Routes
 *
 * Endpoints:

 * - POST  /api/internal/replies/:replyId/classify (AI team hook: Authenticated via X-AI-Service-Key, writes classifications)
 * - PATCH /api/contacts/:id/intent               (Manual override: Volunteer/coordinator changes classification)
 * - PATCH /api/replies/:replyId/classification   (Alternate manual override by reply ID)
 * - GET   /api/faqs                              (List FAQs with usage statistics)
 * - POST  /api/faqs                              (Create a draft FAQ)
 * - POST  /api/faqs/:id/approve                  (Coordinator only: Approve an FAQ for suggestions/auto-reply)
 * - PATCH /api/events/settings                   (Coordinator only: Event settings & auto-reply toggle)
 * - POST  /api/replies/:replyId/answer           (Answer a reply manually or with approved FAQ)
 */
const express = require("express");
const multer = require("multer");
const ExcelJS = require("exceljs");
const { parse } = require("csv-parse/sync");
const path = require("path");
const { z } = require("zod");
const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

const pdfUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});

const config = require("../config");
const db = require("../db");
const { AppError } = require("../middleware/errors");
const { validate } = require("../middleware/validate");
const { requireAuth, requireEvent, requireRole } = require("../middleware/auth");
const aiBot = require("../services/aiWhatsappBot");
const storage = require("../services/storage");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ensureEventHeaderFromParam(req, _res, next) {
  if (req.params.eventId) {
    if (!UUID_REGEX.test(req.params.eventId)) {
      return next(new AppError(400, "INVALID_EVENT_ID", "Event ID must be a valid UUID"));
    }
    const hdr = req.get("X-Event-Id");
    if (hdr && hdr !== req.params.eventId) {
      return next(new AppError(400, "EVENT_MISMATCH", "URL eventId does not match X-Event-Id header"));
    }
    if (!hdr) {
      req.headers["x-event-id"] = req.params.eventId;
    }
  }
  next();
}

const PARTICIPANT_STATUSES = [
  "NOT_CONTACTED",
  "PENDING",
  "INTERESTED",
  "NOT_INTERESTED",
  "NEED_TIME_TO_DECIDE",
];

const STATUS_TO_INTENT = {
  INTERESTED: "interested",
  NOT_INTERESTED: "declined",
  NEED_TIME_TO_DECIDE: "undecided",
  PENDING: "question",
  NOT_CONTACTED: null,
};

const INTENT_TO_STATUS = {
  interested: "INTERESTED",
  declined: "NOT_INTERESTED",
  undecided: "PENDING",
  question: "PENDING",
};

const rulebookBodySchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    content: z.string().max(100000).optional(),
    rulebook: z.string().max(100000).optional(),
    rules: z.string().max(100000).optional(),
  })
  .refine(
    (d) => d.content !== undefined || d.rulebook !== undefined || d.rules !== undefined,
    { message: "Rulebook content is required" }
  );

const resolveReviewSchema = z.object({
  action: z.enum(["reply", "status", "dismiss"]).default("reply"),
  replyText: z.string().trim().max(4000).optional().nullable(),
  faqId: z.string().uuid().optional().nullable(),
  status: z.enum(PARTICIPANT_STATUSES).optional(),
  intent: z.enum(["interested", "question", "undecided", "declined"]).optional(),
  note: z.string().trim().max(1000).optional().nullable(),
  replyIds: z.array(z.string().uuid()).optional(),
});


const aiClassifySchema = z.object({
  intent: z.enum(["interested", "question", "undecided", "declined", "opted_out"]),
  confidence: z.number().int().min(0).max(100),
  topic: z.string().optional(),
  suggestedFaqId: z.string().uuid().optional(),
  reasoning: z.string().optional(),
});

const manualIntentSchema = z.object({
  intent: z.enum(["interested", "question", "undecided", "declined"]),
  topic: z.string().optional(),
});

const createFaqSchema = z.object({
  question: z.string().trim().min(1, "Question is required"),
  answer: z.string().trim().min(1, "Answer is required"),
  topic: z.string().trim().optional(),
});

const updateFaqSchema = z.object({
  question: z.string().trim().min(1).optional(),
  answer: z.string().trim().min(1).optional(),
  topic: z.string().trim().optional(),
  status: z.enum(["draft", "approved"]).optional(),
});

const eventSettingsSchema = z.object({
  autoReplyEnabled: z.boolean().optional(),
  testMode: z.boolean().optional(),
  quietHoursStart: z.string().optional(),
  quietHoursEnd: z.string().optional(),
});

const answerSchema = z
  .object({
    answer: z.string().trim().min(1).optional(),
    body: z.string().trim().min(1).optional(),
    faqId: z.string().uuid().nullable().optional(),
  })
  .refine((data) => data.answer || data.body, {
    message: "Answer text is required",
  });

/**
 * Middleware: Verifies AI service authentication via shared secret key.
 */
function requireAIServiceAuth(req, _res, next) {
  const key = req.get("X-AI-Service-Key");
  if (!key || key !== config.aiServiceKey) {
    return next(new AppError(401, "UNAUTHORIZED_AI_SERVICE", "Invalid or missing X-AI-Service-Key"));
  }
  next();
}

/**
 * POST /api/webhooks/inbound
 * Ingests inbound reply, stores in inbound_replies, runs minimal fallback stub
 * (exact STOP -> opted_out, else undecided) so DB triggers fire cleanly,
 * and returns created reply_id + contact context for the AI team.
 */


/**
 * POST /api/internal/replies/:replyId/classify
 * AI Team Endpoint: Authenticated with X-AI-Service-Key.
 * Writes external AI model classification directly to reply_classifications,
 * which automatically updates contacts.intent via PostgreSQL trigger trg_rc_apply.
 */
router.post(
  "/internal/replies/:replyId/classify",
  requireAIServiceAuth,
  validate({ body: aiClassifySchema }),
  async (req, res, next) => {
    try {
      const { replyId } = req.params;
      const { intent, confidence, topic, suggestedFaqId, reasoning } = req.body;

      const replyRes = await db.query(
        `SELECT r.id, r.event_id, r.contact_id, r.body, c.name AS contact_name, c.phone, c.response_status
         FROM orca.inbound_replies r
         JOIN orca.contacts c ON c.id = r.contact_id
         WHERE r.id = $1`,
        [replyId]
      );
      if (replyRes.rows.length === 0) {
        throw new AppError(404, "REPLY_NOT_FOUND", "Reply not found");
      }
      const reply = replyRes.rows[0];

      const result = await db.withTransaction(async (client) => {
        const reviewStatus = intent === "undecided" ? "pending" : "resolved";
        // 1. Insert AI classification (Trigger trg_rc_apply updates contacts.intent / do_not_contact)
        await client.query(
          `INSERT INTO orca.reply_classifications
           (reply_id, intent, confidence, source, topic, model_version, latest_reply, category, review_status)
           VALUES ($1, $2, $3, 'orca', $4, 'ai-team-service', $5, $6, $7)`,
          [replyId, intent, confidence, topic || null, reply.body || "", String(intent || "undecided").toUpperCase(), reviewStatus]
        );

        const nextStatus = INTENT_TO_STATUS[intent] || (intent === "opted_out" ? "NOT_INTERESTED" : "PENDING");
        const snippet = String(reply.body || "").trim().slice(0, 80);

        // 2. Activity log update
        await client.query(
          `INSERT INTO orca.activity_log (event_id, contact_id, actor_label, kind, event_type, detail)
           VALUES ($1, $2, 'AI Classifier', 'reply', 'Inbound Reply', $3)`,
          [
            reply.event_id,
            reply.contact_id,
            `${reply.contact_name}${reply.phone ? ` (${reply.phone})` : ""}: “${snippet}” · Classified as ${intent} (${confidence}% sure) · Status: ${reply.response_status || "NOT_CONTACTED"} -> ${nextStatus}${reasoning ? ` · ${reasoning}` : ""}`,
          ]
        );

        // 3. Auto-reply if suggestedFaqId is present and event auto-reply is on
        let autoReplied = false;
        if (suggestedFaqId) {
          const evRes = await client.query("SELECT auto_reply_enabled, test_mode FROM orca.events WHERE id = $1", [reply.event_id]);
          if (evRes.rows[0]?.auto_reply_enabled && !evRes.rows[0]?.test_mode) {
            const faqRes = await client.query(
              "SELECT id, question, answer FROM orca.faqs WHERE id = $1 AND event_id = $2 AND status = 'approved'",
              [suggestedFaqId, reply.event_id]
            );
            if (faqRes.rows.length > 0) {
              const faq = faqRes.rows[0];
              await client.query(
                `INSERT INTO orca.reply_answers (reply_id, faq_id, body, was_auto, status, sent_at)
                 VALUES ($1, $2, $3, true, 'queued', NULL)`,
                [replyId, faq.id, faq.answer]
              );
              await client.query(
                `INSERT INTO orca.activity_log (event_id, contact_id, actor_label, kind, detail)
                 VALUES ($1, $2, 'System', 'reply', $3)`,
                [reply.event_id, reply.contact_id, `Auto-reply queued with approved FAQ: ${faq.question}`]
              );
              autoReplied = true;
            }
          }
        }

        return {
          replyId,
          intent,
          confidence,
          topic: topic || null,
          suggestedFaqId: suggestedFaqId || null,
          autoReplyQueued: autoReplied,
          autoReplied: false,
        };
      });

      return res.status(200).json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * PATCH /api/contacts/:id/intent
 * Manual intent override by volunteer (on their contacts) or coordinator.
 */
router.patch(
  "/contacts/:id/intent",
  requireAuth,
  requireEvent,
  validate({ body: manualIntentSchema }),
  async (req, res, next) => {
    try {
      const contactId = req.params.id;
      const { intent, topic } = req.body;
      const isCoord = req.event.isAdmin;

      const contactRes = await db.query(
        "SELECT id, owner_id, name, phone, response_status, is_opted_out FROM orca.contacts WHERE id = $1 AND event_id = $2 AND personal_data_deleted_at IS NULL",
        [contactId, req.event.id]
      );
      if (contactRes.rows.length === 0) {
        throw new AppError(404, "CONTACT_NOT_FOUND", "Contact not found");
      }
      const contact = contactRes.rows[0];
      if (!isCoord && contact.owner_id !== req.user.id) {
        throw new AppError(403, "FORBIDDEN", "You cannot modify another volunteer's participant");
      }
      if (contact.is_opted_out) {
        throw new AppError(400, "OPTED_OUT_CONTACT", "Reverse opt-out before changing this participant's status");
      }

      const replyRes = await db.query(
        "SELECT id FROM orca.inbound_replies WHERE contact_id = $1 ORDER BY received_at DESC LIMIT 1",
        [contactId]
      );

      const nextResponseStatus = INTENT_TO_STATUS[intent] || "PENDING";
      const prevStatus = contact.response_status || "NOT_CONTACTED";
      const actorRole = String(req.event.role || req.user.role || "member").toUpperCase();

      await db.withTransaction(async (client) => {
        await client.query(
          `UPDATE orca.reply_classifications rc
           SET review_status = 'resolved', resolved_by = $2, resolved_at = now(),
               resolution_note = COALESCE(resolution_note, 'Resolved via status change')
           FROM orca.inbound_replies ir
           WHERE rc.reply_id = ir.id AND ir.contact_id = $1 AND rc.review_status = 'pending'`,
          [contactId, req.user.id]
        );

        if (replyRes.rows.length > 0) {
          await client.query(
            `INSERT INTO orca.reply_classifications
             (reply_id, intent, confidence, source, topic, classified_by, review_status, resolved_by, resolved_at)
             VALUES ($1, $2, 100, 'manual', $3, $4, 'resolved', $4, now())`,
            [replyRes.rows[0].id, intent, topic || null, req.user.id]
          );
        } else {
          await client.query(
            `UPDATE orca.contacts
             SET intent = $1::orca.intent,
                 intent_confidence = 100,
                 intent_source = 'manual'::orca.intent_source,
                 response_status = $2::orca.participant_status
             WHERE id = $3`,
            [intent, nextResponseStatus, contactId]
          );
        }

        await client.query(
          `INSERT INTO orca.activity_log (event_id, contact_id, actor_id, actor_label, kind, event_type, detail)
           VALUES ($1, $2, $3, $4, 'status', 'Status Changed', $5)`,
          [
            req.event.id,
            contactId,
            req.user.id,
            `${req.user.name} (${actorRole})`,
            `${contact.name}${contact.phone ? ` (${contact.phone})` : ""}: ${prevStatus} -> ${nextResponseStatus} (${intent})`,
          ]
        );
      });

      return res.status(200).json({
        ok: true,
        contactId,
        intent,
        responseStatus: nextResponseStatus,
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * PATCH /api/replies/:replyId/classification
 * Alternate manual override by reply ID.
 */
router.patch(
  "/replies/:replyId/classification",
  requireAuth,
  requireEvent,
  validate({ body: manualIntentSchema }),
  async (req, res, next) => {
    try {
      const { replyId } = req.params;
      const { intent, topic } = req.body;
      const isCoord = req.event.isAdmin;

      const queryStr = isCoord
        ? `SELECT r.id, r.contact_id, r.body, c.name AS contact_name, c.phone
           FROM orca.inbound_replies r
           JOIN orca.contacts c ON c.id = r.contact_id
           WHERE r.id = $1 AND r.event_id = $2`
        : `SELECT r.id, r.contact_id, r.body, c.name AS contact_name, c.phone
           FROM orca.inbound_replies r
           JOIN orca.contacts c ON c.id = r.contact_id
           WHERE r.id = $1 AND r.event_id = $2 AND c.owner_id = $3`;
      const params = isCoord ? [replyId, req.event.id] : [replyId, req.event.id, req.user.id];

      const replyRes = await db.query(queryStr, params);
      if (replyRes.rows.length === 0) {
        throw new AppError(404, "REPLY_NOT_FOUND", "Reply not found or not owned by you");
      }
      const reply = replyRes.rows[0];
      const nextResponseStatus = INTENT_TO_STATUS[intent] || "PENDING";
      const actorRole = String(req.event.role || req.user.role || "member").toUpperCase();

      await db.withTransaction(async (client) => {
        await client.query(
          `UPDATE orca.reply_classifications rc
           SET review_status = 'resolved', resolved_by = $2, resolved_at = now(),
               resolution_note = COALESCE(resolution_note, 'Resolved via manual classification')
           FROM orca.inbound_replies ir
           WHERE rc.reply_id = ir.id AND ir.contact_id = $1 AND rc.review_status = 'pending'`,
          [reply.contact_id, req.user.id]
        );

        await client.query(
          `INSERT INTO orca.reply_classifications
           (reply_id, intent, confidence, source, topic, classified_by, review_status, resolved_by, resolved_at)
           VALUES ($1, $2, 100, 'manual', $3, $4, 'resolved', $4, now())`,
          [replyId, intent, topic || null, req.user.id]
        );

        await client.query(
          `INSERT INTO orca.activity_log (event_id, contact_id, actor_id, actor_label, kind, event_type, detail)
           VALUES ($1, $2, $3, $4, 'status', 'Status Changed', $5)`,
          [
            req.event.id,
            reply.contact_id,
            req.user.id,
            `${req.user.name} (${actorRole})`,
            `${reply.contact_name}${reply.phone ? ` (${reply.phone})` : ""} manually classified as ${intent} (${nextResponseStatus})`,
          ]
        );
      });

      return res.status(200).json({ ok: true, replyId, intent });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /api/faqs
 * Lists all FAQs for active event with usage metrics from faq_usage view.
 */
router.get("/faqs", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const { rows } = await db.query(
      `SELECT f.id, f.question, f.answer, f.topic, f.status, f.created_at, f.approved_at,
              f.created_by, cu.name AS created_by_name,
              u.name AS approved_by_name,
              COALESCE(fu.times_used, 0)::int AS times_used
       FROM orca.faqs f
       LEFT JOIN orca.faq_usage fu ON fu.faq_id = f.id
       LEFT JOIN orca.users u ON u.id = f.approved_by
       LEFT JOIN orca.users cu ON cu.id = f.created_by
       WHERE f.event_id = $1
       ORDER BY f.created_at ASC`,
      [req.event.id]
    );

    return res.status(200).json({
      faqs: rows.map((f) => ({
        id: f.id,
        question: f.question,
        answer: f.answer,
        topic: f.topic,
        status: f.status,
        source: "site",
        timesUsed: f.times_used,
        createdBy: f.created_by || null,
        createdByName: f.created_by_name || null,
        approvedByName: f.approved_by_name,
        approvedAt: f.approved_at,
      })),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/faqs
 * Creates a draft FAQ.
 */
router.post("/faqs", requireAuth, requireEvent, validate({ body: createFaqSchema }), async (req, res, next) => {
  try {
    const { question, answer, topic } = req.body;

    const faqResult = await db.withTransaction(async (client) => {
      const ins = await client.query(
        `INSERT INTO orca.faqs (event_id, question, answer, topic, status, created_by)
         VALUES ($1, $2, $3, $4, 'draft', $5)
         RETURNING id, question, answer, topic, status, created_at`,
        [req.event.id, question, answer, topic || null, req.user.id]
      );

      await client.query(
        `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
         VALUES ($1, $2, $3, 'faq', $4)`,
        [req.event.id, req.user.id, req.user.name, `Draft added: ${question}`]
      );

      return ins.rows[0];
    });

    return res.status(201).json({
      ok: true,
      faq: faqResult,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/faqs/:id/approve
 * Coordinator only: Approves an FAQ for suggestion and auto-reply.
 */
router.post("/faqs/:id/approve", requireAuth, requireEvent, requireRole("coordinator"), async (req, res, next) => {
  try {
    const faqId = req.params.id;

    const faqRes = await db.query("SELECT id, question, status FROM orca.faqs WHERE id = $1 AND event_id = $2", [
      faqId,
      req.event.id,
    ]);
    if (faqRes.rows.length === 0) {
      throw new AppError(404, "FAQ_NOT_FOUND", "FAQ not found");
    }

    await db.withTransaction(async (client) => {
      await client.query(
        `UPDATE orca.faqs
         SET status = 'approved', approved_by = $1, approved_at = now()
         WHERE id = $2`,
        [req.user.id, faqId]
      );

      await client.query(
        `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
         VALUES ($1, $2, $3, 'faq', $4)`,
        [req.event.id, req.user.id, req.user.name, `Approved for use: ${faqRes.rows[0].question}`]
      );
    });

    return res.status(200).json({ ok: true, faqId, status: "approved" });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/faqs/upload
 * Bulk uploads FAQs from spreadsheet (.csv, .xlsx).
 */
router.post("/faqs/upload", requireAuth, requireEvent, upload.single("file"), async (req, res, next) => {
  try {
    if (!req.file) {
      throw new AppError(400, "MISSING_FILE", "Please select a file to upload");
    }
    const ext = path.extname(req.file.originalname).toLowerCase();
    let rows = [];

    if (ext === ".csv") {
      const records = parse(req.file.buffer, {
        skip_empty_lines: true,
        trim: true,
      });
      rows = records;
    } else if (ext === ".xlsx") {
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(req.file.buffer);
      const worksheet = workbook.worksheets[0];
      if (worksheet) {
        worksheet.eachRow({ includeEmpty: false }, (row) => {
          rows.push(row.values.slice(1).map((v) => (v !== null && v !== undefined ? String(v) : "")));
        });
      }
    } else {
      throw new AppError(400, "INVALID_FILE_TYPE", "Only .csv and .xlsx files are supported. Legacy .xls files must be saved as .xlsx first.");
    }

    if (rows.length < 2) {
      throw new AppError(400, "EMPTY_FILE", "The file is empty or missing data rows");
    }

    const headers = (rows[0] || []).map((h) => String(h).trim().toLowerCase());
    const qIdx = headers.findIndex((h) => /question|query|prompt/i.test(h));
    const aIdx = headers.findIndex((h) => /answer|response|reply/i.test(h));

    if (qIdx === -1 || aIdx === -1) {
      throw new AppError(400, "MISSING_COLUMNS", "The file needs a Question column and an Answer column.");
    }

    const faqsToInsert = [];
    for (let i = 1; i < rows.length; i++) {
      const q = String(rows[i][qIdx] || "").trim();
      const a = String(rows[i][aIdx] || "").trim();
      if (q && a) {
        faqsToInsert.push({ question: q, answer: a });
      }
    }

    if (faqsToInsert.length === 0) {
      throw new AppError(400, "NO_VALID_FAQS", "No valid question and answer pairs found in file");
    }

    const inserted = await db.withTransaction(async (client) => {
      const resList = [];
      for (const item of faqsToInsert) {
        const ins = await client.query(
          `INSERT INTO orca.faqs (event_id, question, answer, topic, status, created_by)
           VALUES ($1, $2, $3, '', 'draft', $4)
           RETURNING id, question, answer, topic, status, created_at`,
          [req.event.id, item.question, item.answer, req.user.id]
        );
        resList.push(ins.rows[0]);
      }

      await client.query(
        `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
         VALUES ($1, $2, $3, 'faq', $4)`,
        [req.event.id, req.user.id, req.user.name, `Imported ${resList.length} FAQs from document`]
      );

      return resList;
    });

    return res.status(201).json({
      ok: true,
      count: inserted.length,
      faqs: inserted,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /api/faqs/:id
 * Edits an FAQ entry.
 */
router.patch("/faqs/:id", requireAuth, requireEvent, validate({ body: updateFaqSchema }), async (req, res, next) => {
  try {
    const faqId = req.params.id;
    const { question, answer, topic, status } = req.body;
    const isCoord = req.event.isAdmin;

    const faqRes = await db.query(
      "SELECT id, question, answer, topic, status, created_by FROM orca.faqs WHERE id = $1 AND event_id = $2",
      [faqId, req.event.id]
    );
    if (faqRes.rows.length === 0) {
      throw new AppError(404, "FAQ_NOT_FOUND", "FAQ not found");
    }
    const cur = faqRes.rows[0];

    if (!isCoord && cur.created_by !== req.user.id) {
      throw new AppError(403, "FORBIDDEN", "You can only edit FAQs you created");
    }

    if (!isCoord && cur.status === "approved") {
      throw new AppError(403, "FORBIDDEN", "Approved FAQs can only be edited by a coordinator");
    }

    if (status === "approved" && !isCoord) {
      throw new AppError(403, "FORBIDDEN", "Only coordinators can approve FAQs");
    }

    const newQ = question !== undefined ? question : cur.question;
    const newA = answer !== undefined ? answer : cur.answer;
    const newTopic = topic !== undefined ? topic : cur.topic;
    const newStatus = status !== undefined ? status : cur.status;

    const updated = await db.withTransaction(async (client) => {
      const upRes = await client.query(
        `UPDATE orca.faqs
         SET question = $1, answer = $2, topic = $3, status = $4::orca.faq_status,
             approved_by = CASE WHEN $4::text = 'approved' AND approved_by IS NULL THEN $5 ELSE approved_by END,
             approved_at = CASE WHEN $4::text = 'approved' AND approved_at IS NULL THEN now() ELSE approved_at END,
             updated_at = now()
         WHERE id = $6 AND event_id = $7
           AND ($8::boolean OR status <> 'approved')
         RETURNING id, question, answer, topic, status, approved_at, updated_at`,
        [newQ, newA, newTopic, newStatus, req.user.id, faqId, req.event.id, isCoord]
      );
      if (!upRes.rows.length) {
        throw new AppError(409, "FAQ_STATUS_CHANGED", "FAQ status changed while you were editing it. Refresh and try again.");
      }

      await client.query(
        `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
         VALUES ($1, $2, $3, 'faq', $4)`,
        [req.event.id, req.user.id, req.user.name, `Entry edited: ${newQ}`]
      );

      return upRes.rows[0];
    });

    return res.status(200).json({ ok: true, faq: updated });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/faqs/:id
 * Deletes an FAQ entry.
 */
router.delete("/faqs/:id", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const faqId = req.params.id;
    const isCoord = req.event.isAdmin;

    const faqRes = await db.query(
      "SELECT id, question, created_by FROM orca.faqs WHERE id = $1 AND event_id = $2",
      [faqId, req.event.id]
    );
    if (faqRes.rows.length === 0) {
      throw new AppError(404, "FAQ_NOT_FOUND", "FAQ not found");
    }
    const faq = faqRes.rows[0];

    if (!isCoord && faq.created_by !== req.user.id) {
      throw new AppError(403, "FORBIDDEN", "You can only delete FAQs you created");
    }

    await db.withTransaction(async (client) => {
      await client.query("DELETE FROM orca.faqs WHERE id = $1", [faqId]);
      await client.query(
        `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
         VALUES ($1, $2, $3, 'faq', $4)`,
        [req.event.id, req.user.id, req.user.name, `Entry deleted: ${faq.question}`]
      );
    });

    return res.status(200).json({ ok: true, id: faqId, question: faq.question });
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /api/events/settings
 * Coordinator only: Toggles auto-reply, quiet hours, and test mode.
 */
router.patch(
  "/events/settings",
  requireAuth,
  requireEvent,
  requireRole("coordinator"),
  validate({ body: eventSettingsSchema }),
  async (req, res, next) => {
    try {
      const { autoReplyEnabled, testMode, quietHoursStart, quietHoursEnd } = req.body;

      const updRes = await db.query(
        `UPDATE orca.events
         SET auto_reply_enabled = COALESCE($1, auto_reply_enabled),
             test_mode = COALESCE($2, test_mode),
             quiet_hours_start = COALESCE($3, quiet_hours_start),
             quiet_hours_end = COALESCE($4, quiet_hours_end)
         WHERE id = $5
         RETURNING id, name, auto_reply_enabled, test_mode, quiet_hours_start, quiet_hours_end`,
        [autoReplyEnabled, testMode, quietHoursStart, quietHoursEnd, req.event.id]
      );

      return res.status(200).json({
        ok: true,
        settings: updRes.rows[0],
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/replies/:replyId/answer
 * Answers an inbound reply (manually or linking an approved FAQ).
 */
router.post(
  "/replies/:replyId/answer",
  requireAuth,
  requireEvent,
  validate({ body: answerSchema }),
  async (req, res, next) => {
    try {
      const { replyId } = req.params;
      const { faqId } = req.body;
      let answerText = req.body.answer || req.body.body;
      const isCoord = req.event.isAdmin;

      const queryStr = isCoord
        ? `SELECT r.id, c.id AS contact_id, c.name AS contact_name, c.phone
           FROM orca.inbound_replies r
           JOIN orca.contacts c ON c.id = r.contact_id
           WHERE r.id = $1 AND r.event_id = $2 AND r.channel = 'whatsapp'`
        : `SELECT r.id, c.id AS contact_id, c.name AS contact_name, c.phone
           FROM orca.inbound_replies r
           JOIN orca.contacts c ON c.id = r.contact_id
           WHERE r.id = $1 AND r.event_id = $2 AND r.channel = 'whatsapp' AND c.owner_id = $3`;
      const params = isCoord ? [replyId, req.event.id] : [replyId, req.event.id, req.user.id];

      const replyRes = await db.query(queryStr, params);
      if (replyRes.rows.length === 0) {
        throw new AppError(404, "REPLY_NOT_FOUND", "Reply not found or not owned by you");
      }

      const answerResult = await db.withTransaction(async (client) => {
        let finalAnswerText = answerText;
        if (faqId) {
          const faqRes = await client.query(
            `SELECT answer FROM orca.faqs
             WHERE id = $1 AND event_id = $2 AND status = 'approved'
             FOR SHARE`,
            [faqId, req.event.id]
          );
          if (!faqRes.rows.length) {
            throw new AppError(400, "FAQ_NOT_APPROVED", "The selected FAQ is not approved for this event");
          }
          // Lock and use the approved answer so it cannot be swapped during queueing.
          finalAnswerText = faqRes.rows[0].answer;
        }

        const ins = await client.query(
          `INSERT INTO orca.reply_answers (reply_id, answered_by, faq_id, body, was_auto, status, sent_at)
           VALUES ($1, $2, $3, $4, false, 'queued', NULL)
           RETURNING id, body, sent_at, status`,
          [replyId, req.user.id, faqId || null, finalAnswerText]
        );

        await client.query(
          `UPDATE orca.reply_classifications rc
           SET review_status = 'resolved', resolved_by = $2, resolved_at = now(),
               reply_sent = true,
               resolution_note = COALESCE(resolution_note, 'Reply queued')
           FROM orca.inbound_replies ir
           WHERE rc.reply_id = ir.id AND ir.contact_id = $1 AND rc.review_status = 'pending'`,
          [replyRes.rows[0].contact_id, req.user.id]
        );

        const snippet = finalAnswerText.length > 80 ? `${finalAnswerText.slice(0, 77)}...` : finalAnswerText;
        const actorRole = String(req.event.role || req.user.role || "member").toUpperCase();
        await client.query(
          `INSERT INTO orca.activity_log (event_id, contact_id, actor_id, actor_label, kind, event_type, detail)
           VALUES ($1, $2, $3, $4, 'reply_sent', 'Reply Queued', $5)`,
          [
            req.event.id,
            replyRes.rows[0].contact_id,
            req.user.id,
            `${req.user.name} (${actorRole})`,
            `Queued WhatsApp reply to ${replyRes.rows[0].contact_name}${replyRes.rows[0].phone ? ` (${replyRes.rows[0].phone})` : ""}: “${snippet}”`,
          ]
        );

        return ins.rows[0];
      });

      return res.status(201).json({
        ok: true,
        status: "queued",
        message: "Reply queued. It will send when your assigned WhatsApp bot is online and test mode is off.",
        answer: answerResult,
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /api/human-review
 * Returns all contacts with unresolved pending HUMAN_REVIEW / API_FAILURE / UNDECIDED messages,
 * preserving EVERY consecutive pending message in chronological ascending order plus full conversation thread.
 */
router.get("/human-review", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const isAdmin = req.event.isAdmin;
    const ownerClause = isAdmin ? "" : "AND c.owner_id = $2";
    const params = isAdmin ? [req.event.id] : [req.event.id, req.user.id];

    const pendingRes = await db.query(
      `SELECT ir.id AS reply_id, ir.contact_id, ir.body, ir.channel, ir.received_at,
              ir.attachment_id IS NOT NULL AS has_attachment,
              rc.id AS classification_id, rc.intent, rc.confidence, rc.category,
              rc.draft_reply, rc.review_status, rc.created_at AS classified_at,
              c.name AS contact_name, c.college, c.phone, c.intent::text AS contact_intent,
              c.response_status::text AS response_status, c.contact_category, c.is_opted_out,
              u.name AS owner_name
       FROM orca.inbound_replies ir
       JOIN orca.contacts c ON c.id = ir.contact_id
       LEFT JOIN orca.users u ON u.id = c.owner_id
       JOIN LATERAL (
         SELECT id, intent, confidence, category, draft_reply, review_status, created_at
         FROM orca.reply_classifications
         WHERE reply_id = ir.id
         ORDER BY created_at DESC
         LIMIT 1
       ) rc ON true
       WHERE ir.event_id = $1
         AND c.personal_data_deleted_at IS NULL
         AND rc.review_status = 'pending'
         ${ownerClause}
       ORDER BY c.id, ir.received_at ASC, ir.id ASC`,
      params
    );

    const contactMap = new Map();
    for (const row of pendingRes.rows) {
      let item = contactMap.get(row.contact_id);
      if (!item) {
        item = {
          contactId: row.contact_id,
          name: row.contact_name,
          college: row.college || "",
          phone: row.phone || "",
          ownerName: row.owner_name || "Unassigned",
          intent: row.contact_intent || "undecided",
          responseStatus: row.response_status || "PENDING",
          contactCategory: row.contact_category || "UNDECIDED",
          isOptedOut: Boolean(row.is_opted_out),
          pendingMessages: [],
          thread: [],
          pendingCount: 0,
          latestReplyId: row.reply_id,
          latestReceivedAt: row.received_at,
        };
        contactMap.set(row.contact_id, item);
      }
      item.pendingMessages.push({
        replyId: row.reply_id,
        classificationId: row.classification_id,
        body: row.body,
        channel: row.channel,
        hasAttachment: Boolean(row.has_attachment),
        receivedAt: row.received_at,
        category: row.category || String(row.intent || "HUMAN_REVIEW").toUpperCase(),
        intent: row.intent,
        confidence: row.confidence,
        draftReply: row.draft_reply || "",
        reviewStatus: row.review_status,
      });
      item.pendingCount = item.pendingMessages.length;
      item.latestReplyId = row.reply_id;
      item.latestReceivedAt = row.received_at;
    }

    const contactIds = Array.from(contactMap.keys());
    if (contactIds.length) {
      const threadRes = await db.query(
        `SELECT 'outbound_campaign' AS kind, cm.contact_id,
                COALESCE(ca.body_template, ca.name) AS body,
                COALESCE(cm.sent_at, cm.queued_at) AS ts,
                cm.status::text AS delivery_status, NULL::text AS category, NULL::int AS confidence,
                NULL::uuid AS reply_id, 'Campaign' AS sender_label
         FROM orca.campaign_messages cm
         JOIN orca.campaigns ca ON ca.id = cm.campaign_id
         WHERE cm.contact_id = ANY($1::uuid[])
         UNION ALL
         SELECT 'inbound' AS kind, ir.contact_id, ir.body, ir.received_at AS ts,
                NULL::text AS delivery_status, rc.category, rc.confidence,
                ir.id AS reply_id, 'Participant' AS sender_label
         FROM orca.inbound_replies ir
         LEFT JOIN LATERAL (
           SELECT category, confidence
           FROM orca.reply_classifications
           WHERE reply_id = ir.id
           ORDER BY created_at DESC LIMIT 1
         ) rc ON true
         WHERE ir.contact_id = ANY($1::uuid[])
         UNION ALL
         SELECT 'outbound_reply' AS kind, ir.contact_id, ra.body,
                COALESCE(ra.sent_at, ir.received_at) AS ts,
                ra.status::text AS delivery_status, NULL::text AS category, NULL::int AS confidence,
                ra.reply_id, COALESCE(u.name, CASE WHEN ra.was_auto THEN 'AI Auto-Reply' ELSE 'Team' END) AS sender_label
         FROM orca.reply_answers ra
         JOIN orca.inbound_replies ir ON ir.id = ra.reply_id
         LEFT JOIN orca.users u ON u.id = ra.answered_by
         WHERE ir.contact_id = ANY($1::uuid[])
         ORDER BY ts ASC`,
        [contactIds]
      );
      for (const msg of threadRes.rows) {
        const entry = contactMap.get(msg.contact_id);
        if (entry) {
          entry.thread.push({
            kind: msg.kind,
            replyId: msg.reply_id,
            body: msg.body,
            timestamp: msg.ts,
            deliveryStatus: msg.delivery_status,
            category: msg.category,
            confidence: msg.confidence,
            senderLabel: msg.sender_label,
          });
        }
      }
    }

    const items = Array.from(contactMap.values()).sort(
      (a, b) => new Date(b.latestReceivedAt) - new Date(a.latestReceivedAt)
    );

    return res.status(200).json({
      totalThreads: items.length,
      totalPendingMessages: items.reduce((sum, x) => sum + x.pendingCount, 0),
      items,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/human-review/:contactId/resolve
 * Resolves or dismisses all (or selected) pending human review messages for a contact.
 * Optionally updates participant status/intent and/or queues a WhatsApp reply.
 */
router.post(
  "/human-review/:contactId/resolve",
  requireAuth,
  requireEvent,
  validate({ body: resolveReviewSchema }),
  async (req, res, next) => {
    try {
      const { contactId } = req.params;
      const { action, replyText, faqId, status, intent, note, replyIds } = req.body;
      const isCoord = req.event.isAdmin;

      const cRes = await db.query(
        `SELECT id, owner_id, name, phone, response_status::text AS response_status, intent::text AS intent, is_opted_out
         FROM orca.contacts
         WHERE id = $1 AND event_id = $2 AND personal_data_deleted_at IS NULL`,
        [contactId, req.event.id]
      );
      if (!cRes.rows.length) {
        throw new AppError(404, "CONTACT_NOT_FOUND", "Contact not found");
      }
      const contact = cRes.rows[0];
      if (!isCoord && contact.owner_id !== req.user.id) {
        throw new AppError(403, "FORBIDDEN", "You can only resolve reviews for your own contacts");
      }

      const actorRole = String(req.event.role || req.user.role || "member").toUpperCase();
      const actorLabel = `${req.user.name} (${actorRole})`;
      const targetReviewState = action === "dismiss" ? "dismissed" : "resolved";

      const result = await db.withTransaction(async (client) => {
        const pendingRes = await client.query(
          `SELECT ir.id AS reply_id
           FROM orca.inbound_replies ir
           JOIN orca.reply_classifications rc ON rc.reply_id = ir.id
           WHERE ir.contact_id = $1 AND ir.event_id = $2 AND rc.review_status = 'pending'
             AND ($3::uuid[] IS NULL OR ir.id = ANY($3::uuid[]))
           ORDER BY ir.received_at DESC`,
          [contactId, req.event.id, Array.isArray(replyIds) && replyIds.length ? replyIds : null]
        );

        const updRes = await client.query(
          `UPDATE orca.reply_classifications rc
           SET review_status = $1,
               resolved_by = $2,
               resolved_at = now(),
               resolution_note = COALESCE($3, resolution_note),
               reply_sent = CASE WHEN $4::boolean THEN true ELSE reply_sent END
           FROM orca.inbound_replies ir
           WHERE rc.reply_id = ir.id
             AND ir.contact_id = $5
             AND ir.event_id = $6
             AND rc.review_status = 'pending'
             AND ($7::uuid[] IS NULL OR ir.id = ANY($7::uuid[]))
           RETURNING rc.id`,
          [
            targetReviewState,
            req.user.id,
            note || (action === "dismiss" ? "Dismissed in Human Review" : "Resolved in Human Review"),
            Boolean(replyText),
            contactId,
            req.event.id,
            Array.isArray(replyIds) && replyIds.length ? replyIds : null,
          ]
        );

        let nextStatus = status || (intent ? INTENT_TO_STATUS[intent] : null);
        let nextIntent = intent || (status ? STATUS_TO_INTENT[status] : undefined);

        if (nextStatus) {
          if (contact.is_opted_out && nextStatus !== "NOT_INTERESTED") {
            throw new AppError(400, "OPTED_OUT_CONTACT", "Reverse opt-out before changing this participant's status");
          }
          await client.query(
            `UPDATE orca.contacts
             SET response_status = $1::orca.participant_status,
                 intent = COALESCE($2::orca.intent, intent),
                 intent_source = CASE WHEN $2::orca.intent IS NOT NULL THEN 'manual'::orca.intent_source ELSE intent_source END,
                 intent_confidence = CASE WHEN $2::orca.intent IS NOT NULL THEN 100 ELSE intent_confidence END
             WHERE id = $3`,
            [nextStatus, nextIntent !== undefined ? nextIntent : null, contactId]
          );
        }

        let answerRow = null;
        if (replyText) {
          if (contact.is_opted_out) {
            throw new AppError(400, "OPTED_OUT_CONTACT", "Cannot reply to an opted-out contact");
          }
          let latestReplyId = pendingRes.rows[0]?.reply_id;
          if (!latestReplyId) {
            const anyReply = await client.query(
              "SELECT id FROM orca.inbound_replies WHERE contact_id = $1 AND event_id = $2 ORDER BY received_at DESC LIMIT 1",
              [contactId, req.event.id]
            );
            latestReplyId = anyReply.rows[0]?.id;
          }
          if (!latestReplyId) {
            throw new AppError(400, "NO_INBOUND_REPLY", "No inbound message found for this contact to reply to");
          }

          let finalReplyBody = replyText;
          if (faqId) {
            const faqRes = await client.query(
              "SELECT answer FROM orca.faqs WHERE id = $1 AND event_id = $2 AND status = 'approved' FOR SHARE",
              [faqId, req.event.id]
            );
            if (!faqRes.rows.length) {
              throw new AppError(400, "FAQ_NOT_APPROVED", "The selected FAQ is not approved for this event");
            }
            finalReplyBody = faqRes.rows[0].answer;
          }

          const ansIns = await client.query(
            `INSERT INTO orca.reply_answers (reply_id, answered_by, faq_id, body, was_auto, status, sent_at)
             VALUES ($1, $2, $3, $4, false, 'queued', NULL)
             RETURNING id, body, status`,
            [latestReplyId, req.user.id, faqId || null, finalReplyBody]
          );
          answerRow = ansIns.rows[0];
        }

        const prevStatus = contact.response_status || "NOT_CONTACTED";
        const resolvedStatus = nextStatus || prevStatus;
        const details = [
          `${contact.name}${contact.phone ? ` (${contact.phone})` : ""}`,
          action === "dismiss" ? "Human Review dismissed" : "Human Review resolved",
          `${updRes.rowCount} message(s)`,
          prevStatus !== resolvedStatus ? `Status: ${prevStatus} -> ${resolvedStatus}` : null,
          answerRow ? `Reply queued: “${answerRow.body.slice(0, 60)}${answerRow.body.length > 60 ? "..." : ""}”` : null,
          note ? `Note: ${note}` : null,
        ]
          .filter(Boolean)
          .join(" · ");

        await client.query(
          `INSERT INTO orca.activity_log (event_id, contact_id, actor_id, actor_label, kind, event_type, detail)
           VALUES ($1, $2, $3, $4, 'human_review', $5, $6)`,
          [
            req.event.id,
            contactId,
            req.user.id,
            actorLabel,
            action === "dismiss" ? "Human Review Dismissed" : "Human Review Resolved",
            details,
          ]
        );

        return {
          resolvedCount: updRes.rowCount,
          responseStatus: resolvedStatus,
          answer: answerRow,
        };
      });

      return res.status(200).json({ ok: true, contactId, ...result });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * Event Rulebook Editor Routes:
 * - GET  /api/rulebook          & /api/events/rulebook
 * - PUT  /api/rulebook          & /api/events/rulebook
 * - POST /api/rulebook          & /api/events/rulebook
 */
async function getRulebookHandler(req, res, next) {
  try {
    const r = await db.query(
      `SELECT e.id, e.name, e.rulebook_title, e.rulebook_content, e.rulebook_version,
              e.rulebook_updated_at, e.rulebook_updated_by, u.name AS updated_by_name,
              e.rulebook_pdf_url, e.rulebook_pdf_public_id, e.rulebook_pdf_filename, e.rulebook_pdf_updated_at
       FROM orca.events e
       LEFT JOIN orca.users u ON u.id = e.rulebook_updated_by
       WHERE e.id = $1`,
      [req.event.id]
    );
    if (!r.rows.length) {
      throw new AppError(404, "EVENT_NOT_FOUND", "Event not found");
    }
    const row = r.rows[0];
    const promptCfg = aiBot.loadEventPromptConfig(row.name, [], "");
    return res.status(200).json({
      rulebook: {
        eventId: row.id,
        eventName: row.name,
        title: row.rulebook_title || "Event Rulebook",
        content: row.rulebook_content !== null && row.rulebook_content !== undefined ? row.rulebook_content : "",
        defaultTemplate: promptCfg.faqText || "",
        version: Number(row.rulebook_version || 1),
        updatedAt: row.rulebook_updated_at,
        updatedBy: row.rulebook_updated_by,
        updatedByName: row.updated_by_name || null,
        rulebook_pdf_url: row.rulebook_pdf_url || null,
        rulebook_pdf_filename: row.rulebook_pdf_filename || null,
        rulebook_pdf_updated_at: row.rulebook_pdf_updated_at || null,
      },
    });
  } catch (err) {
    next(err);
  }
}

async function getRulebookPdfHandler(req, res, next) {
  try {
    const r = await db.query(
      `SELECT id, name, rulebook_pdf_url, rulebook_pdf_filename, rulebook_pdf_updated_at
       FROM orca.events WHERE id = $1`,
      [req.event.id]
    );
    if (!r.rows.length) {
      throw new AppError(404, "EVENT_NOT_FOUND", "Event not found");
    }
    const row = r.rows[0];
    return res.status(200).json({
      eventId: row.id,
      eventName: row.name,
      rulebook_pdf_url: row.rulebook_pdf_url || null,
      rulebook_pdf_filename: row.rulebook_pdf_filename || null,
      rulebook_pdf_updated_at: row.rulebook_pdf_updated_at || null,
      rulebookPdf: row.rulebook_pdf_url
        ? {
            url: row.rulebook_pdf_url,
            filename: row.rulebook_pdf_filename || "Rulebook.pdf",
            updatedAt: row.rulebook_pdf_updated_at,
          }
        : null,
    });
  } catch (err) {
    next(err);
  }
}

async function uploadRulebookPdfHandler(req, res, next) {
  try {
    if (!req.file) {
      throw new AppError(400, "MISSING_FILE", "Please attach a PDF file (.pdf)");
    }

    const evRes = await db.query(
      "SELECT id, name, rulebook_pdf_public_id, rulebook_pdf_filename FROM orca.events WHERE id = $1",
      [req.event.id]
    );
    if (!evRes.rows.length) {
      throw new AppError(404, "EVENT_NOT_FOUND", "Event not found");
    }
    const cur = evRes.rows[0];
    const baseUrl = config.publicBaseUrl || (req.get("host") ? `${req.protocol}://${req.get("host")}` : "");

    const uploaded = await storage.uploadRulebookPdf({
      eventId: req.event.id,
      file: req.file,
      publicBaseUrl: baseUrl,
    });

    if (cur.rulebook_pdf_public_id && cur.rulebook_pdf_public_id !== uploaded.publicId) {
      await storage.deleteRulebookPdf({ publicId: cur.rulebook_pdf_public_id });
    }

    const actorRole = String(req.event.role || req.user.role || "coordinator").toUpperCase();
    const isReplacing = Boolean(cur.rulebook_pdf_public_id || cur.rulebook_pdf_filename);

    const saved = await db.withTransaction(async (client) => {
      const upd = await client.query(
        `UPDATE orca.events
         SET rulebook_pdf_url = $1,
             rulebook_pdf_public_id = $2,
             rulebook_pdf_filename = $3,
             rulebook_pdf_updated_at = now(),
             updated_at = now()
         WHERE id = $4
         RETURNING id, name, rulebook_pdf_url, rulebook_pdf_public_id, rulebook_pdf_filename, rulebook_pdf_updated_at`,
        [uploaded.publicUrl, uploaded.publicId, uploaded.fileName, req.event.id]
      );

      await client.query(
        `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, event_type, detail)
         VALUES ($1, $2, $3, 'rulebook', $4, $5)`,
        [
          req.event.id,
          req.user.id,
          `${req.user.name} (${actorRole})`,
          isReplacing ? "Rulebook PDF Replaced" : "Rulebook PDF Uploaded",
          `${isReplacing ? "Replaced" : "Uploaded"} rulebook PDF “${uploaded.fileName}” for ${cur.name}`,
        ]
      );

      return upd.rows[0];
    });

    return res.status(200).json({
      ok: true,
      rulebook_pdf_url: saved.rulebook_pdf_url,
      rulebook_pdf_public_id: saved.rulebook_pdf_public_id,
      rulebook_pdf_filename: saved.rulebook_pdf_filename,
      rulebook_pdf_updated_at: saved.rulebook_pdf_updated_at,
      rulebookPdf: {
        url: saved.rulebook_pdf_url,
        publicId: saved.rulebook_pdf_public_id,
        filename: saved.rulebook_pdf_filename,
        updatedAt: saved.rulebook_pdf_updated_at,
      },
    });
  } catch (err) {
    next(err);
  }
}

async function deleteRulebookPdfHandler(req, res, next) {
  try {
    const evRes = await db.query(
      "SELECT id, name, rulebook_pdf_public_id, rulebook_pdf_filename FROM orca.events WHERE id = $1",
      [req.event.id]
    );
    if (!evRes.rows.length) {
      throw new AppError(404, "EVENT_NOT_FOUND", "Event not found");
    }
    const cur = evRes.rows[0];

    if (cur.rulebook_pdf_public_id) {
      await storage.deleteRulebookPdf({ publicId: cur.rulebook_pdf_public_id });
    }

    const actorRole = String(req.event.role || req.user.role || "coordinator").toUpperCase();

    await db.withTransaction(async (client) => {
      await client.query(
        `UPDATE orca.events
         SET rulebook_pdf_url = NULL,
             rulebook_pdf_public_id = NULL,
             rulebook_pdf_filename = NULL,
             rulebook_pdf_updated_at = NULL,
             updated_at = now()
         WHERE id = $1`,
        [req.event.id]
      );

      if (cur.rulebook_pdf_filename || cur.rulebook_pdf_public_id) {
        await client.query(
          `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, event_type, detail)
           VALUES ($1, $2, $3, 'rulebook', 'Rulebook PDF Deleted', $4)`,
          [
            req.event.id,
            req.user.id,
            `${req.user.name} (${actorRole})`,
            `Deleted rulebook PDF “${cur.rulebook_pdf_filename || "Rulebook.pdf"}” for ${cur.name}`,
          ]
        );
      }
    });

    return res.status(200).json({
      ok: true,
      cleared: true,
      rulebook_pdf_url: null,
      rulebook_pdf_filename: null,
      rulebook_pdf_updated_at: null,
    });
  } catch (err) {
    next(err);
  }
}

async function serveLocalRulebookPdfHandler(req, res, next) {
  try {
    const r = await db.query(
      "SELECT rulebook_pdf_public_id, rulebook_pdf_filename, rulebook_pdf_url FROM orca.events WHERE id = $1",
      [req.event.id]
    );
    if (!r.rows.length) {
      throw new AppError(404, "EVENT_NOT_FOUND", "Event not found");
    }
    const row = r.rows[0];
    if (!row.rulebook_pdf_public_id) {
      throw new AppError(404, "RULEBOOK_PDF_NOT_FOUND", "No rulebook PDF uploaded for this event");
    }
    if (row.rulebook_pdf_public_id.startsWith("local:")) {
      const buf = storage.readLocalRulebookPdf(row.rulebook_pdf_public_id);
      if (!buf) throw new AppError(404, "RULEBOOK_PDF_NOT_FOUND", "Rulebook PDF binary not found");
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `inline; filename="${(row.rulebook_pdf_filename || "Rulebook.pdf").replace(/"/g, "")}"`
      );
      return res.status(200).send(buf);
    }
    if (row.rulebook_pdf_url) {
      return res.redirect(302, row.rulebook_pdf_url);
    }
    throw new AppError(404, "RULEBOOK_PDF_NOT_FOUND", "Rulebook PDF not available");
  } catch (err) {
    next(err);
  }
}

async function saveRulebookHandler(req, res, next) {
  try {
    const rawContent =
      req.body.content !== undefined
        ? req.body.content
        : req.body.rulebook !== undefined
        ? req.body.rulebook
        : req.body.rules;
    const content = String(rawContent || "");
    const title = req.body.title ? String(req.body.title).trim() : undefined;
    const actorRole = String(req.event.role || req.user.role || "coordinator").toUpperCase();

    const saved = await db.withTransaction(async (client) => {
      const upd = await client.query(
        `UPDATE orca.events
         SET rulebook_content = $1,
             rulebook_title = COALESCE($2, rulebook_title),
             rulebook_version = COALESCE(rulebook_version, 1) + 1,
             rulebook_updated_at = now(),
             rulebook_updated_by = $3,
             updated_at = now()
         WHERE id = $4
         RETURNING id, name, rulebook_title, rulebook_content, rulebook_version, rulebook_updated_at, rulebook_updated_by`,
        [content, title || null, req.user.id, req.event.id]
      );
      if (!upd.rows.length) {
        throw new AppError(404, "EVENT_NOT_FOUND", "Event not found");
      }
      const ev = upd.rows[0];

      await client.query(
        `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, event_type, detail)
         VALUES ($1, $2, $3, 'rulebook', 'Rulebook Updated', $4)`,
        [
          req.event.id,
          req.user.id,
          `${req.user.name} (${actorRole})`,
          `Updated “${ev.rulebook_title}” for ${ev.name} (v${ev.rulebook_version} · ${content.length} chars)`,
        ]
      );

      return ev;
    });

    return res.status(200).json({
      ok: true,
      rulebook: {
        eventId: saved.id,
        eventName: saved.name,
        title: saved.rulebook_title || "Event Rulebook",
        content: saved.rulebook_content || "",
        version: Number(saved.rulebook_version),
        updatedAt: saved.rulebook_updated_at,
        updatedBy: saved.rulebook_updated_by,
        updatedByName: req.user.name,
      },
    });
  } catch (err) {
    next(err);
  }
}

router.get("/rulebook", requireAuth, requireEvent, getRulebookHandler);
router.get("/events/rulebook", requireAuth, requireEvent, getRulebookHandler);
router.put("/rulebook", requireAuth, requireEvent, requireRole("coordinator"), validate({ body: rulebookBodySchema }), saveRulebookHandler);
router.post("/rulebook", requireAuth, requireEvent, requireRole("coordinator"), validate({ body: rulebookBodySchema }), saveRulebookHandler);
router.put("/events/rulebook", requireAuth, requireEvent, requireRole("coordinator"), validate({ body: rulebookBodySchema }), saveRulebookHandler);
router.post("/events/rulebook", requireAuth, requireEvent, requireRole("coordinator"), validate({ body: rulebookBodySchema }), saveRulebookHandler);

// Rulebook PDF endpoints (both /events/:eventId/rulebook-pdf and /rulebook/pdf supported)
router.get("/events/:eventId/rulebook-pdf", requireAuth, ensureEventHeaderFromParam, requireEvent, getRulebookPdfHandler);
router.get("/rulebook/pdf", requireAuth, requireEvent, getRulebookPdfHandler);
router.get("/events/:eventId/rulebook-pdf/file", requireAuth, ensureEventHeaderFromParam, requireEvent, serveLocalRulebookPdfHandler);
router.post(
  "/events/:eventId/rulebook-pdf",
  requireAuth,
  ensureEventHeaderFromParam,
  requireEvent,
  requireRole("coordinator"),
  pdfUpload.single("file"),
  uploadRulebookPdfHandler
);
router.post(
  "/rulebook/pdf",
  requireAuth,
  requireEvent,
  requireRole("coordinator"),
  pdfUpload.single("file"),
  uploadRulebookPdfHandler
);
router.delete(
  "/events/:eventId/rulebook-pdf",
  requireAuth,
  ensureEventHeaderFromParam,
  requireEvent,
  requireRole("coordinator"),
  deleteRulebookPdfHandler
);
router.delete(
  "/rulebook/pdf",
  requireAuth,
  requireEvent,
  requireRole("coordinator"),
  deleteRulebookPdfHandler
);

module.exports = router;
