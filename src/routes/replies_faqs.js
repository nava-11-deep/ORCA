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

const config = require("../config");
const db = require("../db");
const { AppError } = require("../middleware/errors");
const { validate } = require("../middleware/validate");
const { requireAuth, requireEvent, requireRole } = require("../middleware/auth");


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
        `SELECT r.id, r.event_id, r.contact_id, c.name AS contact_name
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
        // 1. Insert AI classification (Trigger trg_rc_apply updates contacts.intent / do_not_contact)
        await client.query(
          `INSERT INTO orca.reply_classifications
           (reply_id, intent, confidence, source, topic, model_version)
           VALUES ($1, $2, $3, 'orca', $4, 'ai-team-service')`,
          [replyId, intent, confidence, topic || null]
        );

        // 2. Activity log update
        await client.query(
          `INSERT INTO orca.activity_log (event_id, contact_id, actor_label, kind, detail)
           VALUES ($1, $2, 'System', 'reply', $3)`,
          [
            reply.event_id,
            reply.contact_id,
            `${reply.contact_name} · ${intent} (${confidence}% sure)${reasoning ? ` · ${reasoning}` : ""}`,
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
        "SELECT id, owner_id, name, is_opted_out FROM orca.contacts WHERE id = $1 AND event_id = $2 AND personal_data_deleted_at IS NULL",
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

      const intentToResponseStatus = {
        interested: "INTERESTED",
        declined: "NOT_INTERESTED",
        undecided: "NEED_TIME_TO_DECIDE",
        question: "PENDING",
      };
      const nextResponseStatus = intentToResponseStatus[intent] || "PENDING";

      await db.withTransaction(async (client) => {
        if (replyRes.rows.length > 0) {
          await client.query(
            `INSERT INTO orca.reply_classifications
             (reply_id, intent, confidence, source, topic, classified_by)
             VALUES ($1, $2, 100, 'manual', $3, $4)`,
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
          `INSERT INTO orca.activity_log (event_id, contact_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, $4, 'status', $5)`,
          [req.event.id, contactId, req.user.id, req.user.name, `'${contact.name}' moved to ${intent}`]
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
        ? `SELECT r.id, r.contact_id, c.name AS contact_name
           FROM orca.inbound_replies r
           JOIN orca.contacts c ON c.id = r.contact_id
           WHERE r.id = $1 AND r.event_id = $2`
        : `SELECT r.id, r.contact_id, c.name AS contact_name
           FROM orca.inbound_replies r
           JOIN orca.contacts c ON c.id = r.contact_id
           WHERE r.id = $1 AND r.event_id = $2 AND c.owner_id = $3`;
      const params = isCoord ? [replyId, req.event.id] : [replyId, req.event.id, req.user.id];

      const replyRes = await db.query(queryStr, params);
      if (replyRes.rows.length === 0) {
        throw new AppError(404, "REPLY_NOT_FOUND", "Reply not found or not owned by you");
      }
      const reply = replyRes.rows[0];

      await db.withTransaction(async (client) => {
        await client.query(
          `INSERT INTO orca.reply_classifications
           (reply_id, intent, confidence, source, topic, classified_by)
           VALUES ($1, $2, 100, 'manual', $3, $4)`,
          [replyId, intent, topic || null, req.user.id]
        );

        await client.query(
          `INSERT INTO orca.activity_log (event_id, contact_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, $4, 'status', $5)`,
          [req.event.id, reply.contact_id, req.user.id, req.user.name, `'${reply.contact_name}' moved to ${intent}`]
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
              u.name AS approved_by_name,
              COALESCE(fu.times_used, 0)::int AS times_used
       FROM orca.faqs f
       LEFT JOIN orca.faq_usage fu ON fu.faq_id = f.id
       LEFT JOIN orca.users u ON u.id = f.approved_by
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
        timesUsed: f.times_used,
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
          `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, 'reply', $4)`,
          [
            req.event.id,
            req.user.id,
            req.user.name,
            `${replyRes.rows[0].contact_name} reply queued for WhatsApp delivery`,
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

module.exports = router;
