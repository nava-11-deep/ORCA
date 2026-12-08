/**
 * ORCA WhatsApp endpoints.
 * Browser users create short-lived pairing codes. The local member worker
 * exchanges one code for a revocable bearer token and then calls /worker/*.
 * Baileys sessions and pairing credentials never pass through this server.
 */
const express = require("express");
const crypto = require("crypto");
const { z } = require("zod");
const db = require("../db");
const config = require("../config");
const { validate } = require("../middleware/validate");
const { requireAuth, requireEvent, requireRole, isAdminRole } = require("../middleware/auth");
const { AppError } = require("../middleware/errors");
const aiBot = require("../services/aiWhatsappBot");
const storage = require("../services/storage");

const router = express.Router();
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const pairSchema = z.object({ code: z.string().min(20).max(200) });
const heartbeatSchema = z.object({
  status: z.enum(["connecting", "qr_ready", "connected", "disconnected", "error"]),
  phoneNumber: z.string().max(40).nullable().optional(),
  displayName: z.string().max(100).nullable().optional(),
  lastError: z.string().max(500).nullable().optional(),
  messagesProcessed: z.number().int().min(0).optional(),
});
const inboundSchema = z.object({
  jid: z.string().min(3).max(160),
  phone: z.string().max(40).optional(),
  body: z.string().min(1).max(4000),
  externalMessageId: z.string().max(200).optional(),
  messageType: z.string().max(80).optional(),
  receivedAt: z.string().datetime().optional(),
});
const resultSchema = z.object({
  ok: z.boolean(),
  providerMessageId: z.string().max(200).optional(),
  error: z.string().max(500).optional(),
  replyText: z.string().max(4000).optional(),
});
const receiptSchema = z.object({
  providerMessageId: z.string().min(1).max(200),
  status: z.enum(["delivered", "read"]),
  timestamp: z.string().datetime().optional(),
});

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const makeToken = () => crypto.randomBytes(36).toString("base64url");
const toWhatsAppJid = (phone) => {
  const digits = String(phone || "").replace(/\D/g, "");
  const normalized = digits.length === 10 ? `91${digits}` : digits;
  return `${normalized}@s.whatsapp.net`;
};

async function requireWorker(req, _res, next) {
  try {
    const match = /^Bearer\s+(.+)$/i.exec(req.get("Authorization") || "");
    if (!match) throw new AppError(401, "WORKER_UNAUTHORIZED", "Worker token required");
    const { rows } = await db.query(
      `SELECT d.id AS device_id, d.event_id, d.user_id, d.status,
              u.name AS user_name, u.role AS user_role, em.role AS event_role, e.test_mode, e.closed_at
       FROM orca.whatsapp_devices d
       JOIN orca.users u ON u.id = d.user_id AND u.is_active = true
       JOIN orca.events e ON e.id = d.event_id
       LEFT JOIN orca.event_members em ON em.event_id = d.event_id AND em.user_id = d.user_id
       WHERE d.token_hash = $1
         AND (em.user_id IS NOT NULL OR u.role IN ('head', 'coordinator'))
       LIMIT 1`,
      [sha256(match[1])]
    );
    if (!rows.length) throw new AppError(401, "WORKER_UNAUTHORIZED", "Invalid or revoked worker token");
    if (rows[0].closed_at) throw new AppError(403, "EVENT_CLOSED", "This event is closed");
    req.worker = {
      ...rows[0],
      isAdmin: isAdminRole(rows[0].user_role) || isAdminRole(rows[0].event_role),
    };
    next();
  } catch (err) {
    next(err);
  }
}

// List device states. Heads/Coordinators see every member; volunteers see their own.
router.get("/whatsapp/devices", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const params = [req.event.id];
    let ownerFilter = "";
    if (!req.event.isAdmin) {
      params.push(req.user.id);
      ownerFilter = "AND d.user_id = $2";
    }
    const { rows } = await db.query(
      `SELECT d.id, d.user_id, u.name AS member_name,
              CASE WHEN u.role IN ('head', 'coordinator') THEN u.role ELSE COALESCE(em.role, u.role) END AS role,
              CASE WHEN d.token_hash IS NULL AND d.status <> 'pairing' THEN 'disconnected'
                   WHEN d.last_seen_at IS NOT NULL AND d.last_seen_at < now() - interval '90 seconds' THEN 'offline'
                   WHEN d.status = 'pairing' AND d.pairing_expires_at < now() THEN 'disconnected'
                   ELSE d.status END AS status,
              (d.token_hash IS NOT NULL) AS is_paired,
              d.phone_number, d.display_name, d.connected_at,
              d.last_seen_at, d.last_activity_at, d.messages_processed, d.last_error
       FROM orca.whatsapp_devices d
       JOIN orca.users u ON u.id = d.user_id
       LEFT JOIN orca.event_members em ON em.event_id = d.event_id AND em.user_id = d.user_id
       WHERE d.event_id = $1 ${ownerFilter}
       ORDER BY CASE WHEN u.role IN ('head', 'coordinator') THEN 0 ELSE 1 END, u.name`,
      params
    );
    return res.json({ devices: rows });
  } catch (err) { next(err); }
});

// Revoke a device token (Heads/Coordinators can revoke any device; members can revoke their own).
router.post("/whatsapp/devices/:id/revoke", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const deviceId = req.params.id;
    if (!UUID_REGEX.test(deviceId)) {
      throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");
    }

    const devRes = await db.query(
      `SELECT d.id, d.user_id, u.name AS member_name
       FROM orca.whatsapp_devices d
       JOIN orca.users u ON u.id = d.user_id
       WHERE d.id = $1 AND d.event_id = $2`,
      [deviceId, req.event.id]
    );
    if (!devRes.rows.length) {
      throw new AppError(404, "DEVICE_NOT_FOUND", "Device not found");
    }
    const dev = devRes.rows[0];
    if (!req.event.isAdmin && dev.user_id !== req.user.id) {
      throw new AppError(403, "FORBIDDEN", "You can only revoke your own WhatsApp device");
    }

    await db.withTransaction(async (client) => {
      await client.query(
        `UPDATE orca.whatsapp_devices
         SET token_hash = NULL,
             pairing_code_hash = NULL,
             pairing_expires_at = NULL,
             status = 'disconnected',
             last_error = 'Device access revoked in ORCA',
             updated_at = now()
         WHERE id = $1`,
        [deviceId]
      );
      const actorRole = String(req.event.role || req.user.role || "member").toUpperCase();
      await client.query(
        `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, event_type, detail)
         VALUES ($1, $2, $3, 'device', 'Device Revoked', $4)`,
        [req.event.id, req.user.id, `${req.user.name} (${actorRole})`, `Revoked WhatsApp device for ${dev.member_name}`]
      );
    });

    return res.status(200).json({ ok: true, deviceId, status: "disconnected" });
  } catch (err) {
    next(err);
  }
});

// Create a one-time, ten-minute pairing code for the signed-in member.
router.post("/whatsapp/pair-code", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const apiBaseUrl = config.publicBaseUrl || (config.isProd ? "" : `${req.protocol}://${req.get("host")}`);
    if (config.isProd && !apiBaseUrl.startsWith("https://")) {
      throw new AppError(500, "WORKER_BASE_URL_INSECURE", "Configure PUBLIC_BASE_URL with the HTTPS address of this ORCA deployment before pairing workers.");
    }
    const code = makeToken();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    await db.query(
      `INSERT INTO orca.whatsapp_devices
         (event_id, user_id, pairing_code_hash, pairing_expires_at, token_hash, status, last_error)
       VALUES ($1, $2, $3, now() + interval '10 minutes', NULL, 'pairing', NULL)
       ON CONFLICT (event_id, user_id) DO UPDATE SET
         pairing_code_hash = EXCLUDED.pairing_code_hash,
         pairing_expires_at = EXCLUDED.pairing_expires_at,
         token_hash = NULL,
         status = 'pairing',
         last_error = NULL,
         updated_at = now()`,
      [req.event.id, req.user.id, sha256(code)]
    );
    return res.status(201).json({ code, expiresAt, apiBaseUrl });
  } catch (err) { next(err); }
});

// Pair exchange: returns the bearer token once. Only its hash is stored centrally.
router.post("/worker/pair", validate({ body: pairSchema }), async (req, res, next) => {
  try {
    const token = makeToken();
    const { rows } = await db.query(
      `UPDATE orca.whatsapp_devices
       SET token_hash = $2, pairing_code_hash = NULL, pairing_expires_at = NULL,
           status = 'connecting', last_seen_at = now(), updated_at = now()
       WHERE pairing_code_hash = $1 AND pairing_expires_at > now()
       RETURNING id, event_id, user_id`,
      [sha256(req.body.code), sha256(token)]
    );
    if (!rows.length) throw new AppError(400, "PAIR_CODE_INVALID", "Pairing code is invalid or expired. Generate a new code in ORCA.");
    return res.status(200).json({ token, deviceId: rows[0].id, eventId: rows[0].event_id, userId: rows[0].user_id });
  } catch (err) { next(err); }
});

router.post("/worker/heartbeat", requireWorker, validate({ body: heartbeatSchema }), async (req, res, next) => {
  try {
    const b = req.body;
    await db.query(
      `UPDATE orca.whatsapp_devices
       SET status = $2, phone_number = $3, display_name = $4,
           last_error = $5, messages_processed = GREATEST(messages_processed, $6),
           last_seen_at = now(),
           connected_at = CASE WHEN $2 = 'connected' THEN COALESCE(connected_at, now())
                               WHEN $2 = 'disconnected' THEN NULL ELSE connected_at END,
           updated_at = now()
       WHERE id = $1`,
      [req.worker.device_id, b.status, b.phoneNumber || null, b.displayName || null,
       b.lastError || null, b.messagesProcessed || 0]
    );
    return res.json({ ok: true });
  } catch (err) { next(err); }
});

// Atomically claim a small batch for this member's assigned contacts (including campaign image & rulebook PDF metadata).
async function workerQueueHandler(req, res, next) {
  try {
    if (req.worker.test_mode) return res.json({ messages: [], blockedReason: "test_mode_enabled" });
    const queued = await db.withTransaction(async (client) => {
      const claimed = await client.query(
        `WITH picked AS (
           SELECT cm.id
           FROM orca.campaign_messages cm
           JOIN orca.campaigns ca ON ca.id = cm.campaign_id
           JOIN orca.contacts c ON c.id = cm.contact_id
           WHERE cm.channel = 'whatsapp' AND cm.status = 'queued'
             AND ca.event_id = $1 AND ca.status = 'sending'
             AND (c.owner_id = $2 OR ($4::boolean AND c.owner_id IS NULL))
             AND c.phone IS NOT NULL AND NOT c.is_opted_out AND NOT c.is_excluded
             AND c.enabled IS TRUE AND c.log_outgoing IS TRUE
             AND c.personal_data_deleted_at IS NULL
             AND (cm.worker_claimed_at IS NULL OR cm.worker_claimed_at < now() - interval '2 minutes')
           ORDER BY cm.queued_at
           LIMIT 5
           FOR UPDATE OF cm SKIP LOCKED
         )
         UPDATE orca.campaign_messages cm
         SET worker_device_id = $3, worker_claimed_at = now(), volunteer_id = $2
         FROM picked
         WHERE cm.id = picked.id
         RETURNING cm.id`,
        [req.worker.event_id, req.worker.user_id, req.worker.device_id, Boolean(req.worker.isAdmin)]
      );
      let messages = [];
      if (claimed.rows.length) {
        const ids = claimed.rows.map((r) => r.id);
        const data = await client.query(
          `SELECT cm.id AS message_id, cm.campaign_id, cm.contact_id,
                  c.name AS contact_name, c.college, c.phone,
                  ca.body_template, e.name AS event_name, e.registration_link,
                  COALESCE(
                    (SELECT json_agg(json_build_object(
                       'id', a.id,
                       'fileName', a.file_name,
                       'mimeType', a.mime_type,
                       'mediaType', CASE WHEN a.mime_type = 'application/pdf' THEN 'document' ELSE 'image' END,
                       'url', '/api/worker/attachments/' || a.id
                     ) ORDER BY cat.sort_order ASC)
                     FROM orca.campaign_attachments cat
                     JOIN orca.attachments a ON a.id = cat.attachment_id
                     WHERE cat.campaign_id = ca.id AND a.storage_path <> '[deleted]'),
                    '[]'::json
                  ) AS attachments
           FROM orca.campaign_messages cm
           JOIN orca.contacts c ON c.id = cm.contact_id
           JOIN orca.campaigns ca ON ca.id = cm.campaign_id
           JOIN orca.events e ON e.id = ca.event_id
           WHERE cm.id = ANY($1::uuid[])
           ORDER BY cm.queued_at`,
          [ids]
        );
        messages = data.rows.map((r) => ({
          messageId: r.message_id,
          jid: toWhatsAppJid(r.phone),
          contactName: r.contact_name,
          text: String(r.body_template || "")
            .replace(/\{\{\s*Name\s*\}\}/gi, r.contact_name || "")
            .replace(/\{\{\s*College\s*\}\}/gi, r.college || "")
            .replace(/\{\{\s*EventName\s*\}\}/gi, r.event_name || "")
            .replace(/\{\{\s*RegistrationLink\s*\}\}/gi, r.registration_link || ""),
          attachments: Array.isArray(r.attachments) ? r.attachments : [],
        }));
      }

      const enforceReplyDelay =
        process.env.NODE_ENV !== "test" || process.env.ORCA_ENABLE_TEST_REPLY_DELAY === "true";
      const replyDelayClause = enforceReplyDelay
        ? `AND ir.received_at + ((10000 + (abs(hashtext(ra.id::text)) % 20001)) * interval '1 millisecond') <= now()`
        : "";

      const claimedReplies = await client.query(
        `WITH picked AS (
           SELECT ra.id
           FROM orca.reply_answers ra
           JOIN orca.inbound_replies ir ON ir.id = ra.reply_id
           JOIN orca.contacts c ON c.id = ir.contact_id
           WHERE ra.status = 'queued' AND ir.event_id = $1 AND ir.channel = 'whatsapp'
             AND (c.owner_id = $2 OR ($4::boolean AND c.owner_id IS NULL)) AND c.phone IS NOT NULL
             AND NOT c.is_opted_out AND NOT c.is_excluded
             AND c.enabled IS TRUE AND c.log_outgoing IS TRUE
             AND c.personal_data_deleted_at IS NULL
             AND (ra.worker_claimed_at IS NULL OR ra.worker_claimed_at < now() - interval '2 minutes')
             ${replyDelayClause}
           ORDER BY ir.received_at
           LIMIT 5
           FOR UPDATE OF ra SKIP LOCKED
         )
         UPDATE orca.reply_answers ra
         SET worker_device_id = $3, worker_claimed_at = now()
         FROM picked WHERE ra.id = picked.id
         RETURNING ra.id`,
        [req.worker.event_id, req.worker.user_id, req.worker.device_id, Boolean(req.worker.isAdmin)]
      );
      let replies = [];
      if (claimedReplies.rows.length) {
        const ids = claimedReplies.rows.map((r) => r.id);
        const replyData = await client.query(
          `SELECT ra.id AS answer_id, ra.body, ra.media_type, ra.media_url, ra.mime_type, ra.file_name,
                  ir.event_id, c.name AS contact_name, c.phone
           FROM orca.reply_answers ra
           JOIN orca.inbound_replies ir ON ir.id = ra.reply_id
           JOIN orca.contacts c ON c.id = ir.contact_id
           WHERE ra.id = ANY($1::uuid[])
           ORDER BY ir.received_at`,
          [ids]
        );
        const baseUrl = config.publicBaseUrl || (req.get("host") ? `${req.protocol}://${req.get("host")}` : "");
        replies = replyData.rows.map((r) => {
          let resolvedMediaUrl = r.media_url || null;
          if (resolvedMediaUrl && resolvedMediaUrl.startsWith("/api/events/") && resolvedMediaUrl.endsWith("/rulebook-pdf/file")) {
            resolvedMediaUrl = `${baseUrl}/api/worker/rulebook-pdf/${r.event_id}`;
          }
          return {
            answerId: r.answer_id,
            jid: toWhatsAppJid(r.phone),
            contactName: r.contact_name,
            text: r.body,
            ...(r.media_type || r.media_url
              ? {
                  mediaType: r.media_type || "document",
                  mediaUrl: resolvedMediaUrl,
                  mimeType: r.mime_type || "application/pdf",
                  fileName: r.file_name || "Rulebook.pdf",
                  attachments: [
                    {
                      url: resolvedMediaUrl,
                      mimeType: r.mime_type || "application/pdf",
                      fileName: r.file_name || "Rulebook.pdf",
                      mediaType: r.media_type || "document",
                    },
                  ],
                }
              : {}),
          };
        });
      }
      return { messages, replies };
    });
    return res.json(queued);
  } catch (err) { next(err); }
}

router.get("/worker/queue", requireWorker, workerQueueHandler);
router.get("/worker/poll", requireWorker, workerQueueHandler);

// Serves locally-stored rulebook PDF bytes securely to an authenticated worker (Cloudinary URLs are delivered directly).
router.get("/worker/rulebook-pdf/:eventId", requireWorker, async (req, res, next) => {
  try {
    if (req.params.eventId !== req.worker.event_id) {
      throw new AppError(403, "FORBIDDEN", "Rulebook PDF does not belong to this worker's event");
    }
    const r = await db.query(
      "SELECT rulebook_pdf_public_id, rulebook_pdf_filename, rulebook_pdf_url FROM orca.events WHERE id = $1",
      [req.worker.event_id]
    );
    if (!r.rows.length || !r.rows[0].rulebook_pdf_public_id) {
      throw new AppError(404, "RULEBOOK_PDF_NOT_FOUND", "No rulebook PDF uploaded for this event");
    }
    const row = r.rows[0];
    if (row.rulebook_pdf_public_id.startsWith("local:")) {
      const buf = storage.readLocalRulebookPdf(row.rulebook_pdf_public_id);
      if (!buf) throw new AppError(404, "RULEBOOK_PDF_NOT_FOUND", "Rulebook PDF binary not found");
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.status(200).send(buf);
    }
    if (row.rulebook_pdf_url) {
      return res.redirect(302, row.rulebook_pdf_url);
    }
    throw new AppError(404, "RULEBOOK_PDF_NOT_FOUND", "Rulebook PDF not available");
  } catch (err) {
    next(err);
  }
});

// Serves campaign image bytes securely to an authenticated worker in the same event.
router.get("/worker/attachments/:id", requireWorker, async (req, res, next) => {
  try {
    const attId = req.params.id;
    if (!UUID_REGEX.test(attId)) {
      throw new AppError(404, "ATTACHMENT_NOT_FOUND", "Attachment not found");
    }
    const attRes = await db.query(
      "SELECT * FROM orca.attachments WHERE id = $1 AND event_id = $2",
      [attId, req.worker.event_id]
    );
    if (!attRes.rows.length || attRes.rows[0].storage_path === "[deleted]") {
      throw new AppError(404, "ATTACHMENT_NOT_FOUND", "Attachment not found");
    }
    const att = attRes.rows[0];
    const buffer = await storage.readStoredObject(att);
    res.setHeader("Content-Type", att.mime_type || "application/octet-stream");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.status(200).send(buffer);
  } catch (err) {
    next(err);
  }
});

router.post(
  "/worker/messages/:id/result",
  requireWorker,
  validate({ body: resultSchema }),
  async (req, res, next) => {
    try {
      const b = req.body;
      const status = b.ok ? "sent" : "failed";

      const outcome = await db.withTransaction(async (client) => {
        const current = await client.query(
          `SELECT cm.campaign_id, cm.contact_id, cm.status, cm.provider_message_id
           FROM orca.campaign_messages cm
           JOIN orca.campaigns ca ON ca.id = cm.campaign_id
           WHERE cm.id = $1 AND ca.event_id = $2 AND cm.worker_device_id = $3
           FOR UPDATE OF cm`,
          [req.params.id, req.worker.event_id, req.worker.device_id]
        );

        if (!current.rows.length) {
          throw new AppError(404, "MESSAGE_CLAIM_NOT_FOUND", "This message is not assigned to this worker");
        }

        const row = current.rows[0];
        if (row.status === status) return { status, alreadyRecorded: true };
        if (row.status !== "queued") {
          throw new AppError(409, "MESSAGE_RESULT_CONFLICT", `Message is already marked as ${row.status}`);
        }

        await client.query(
          `UPDATE orca.campaign_messages
           SET status = $2::orca.delivery_status,
               provider_message_id = $3,
               failure_reason = $4,
               sent_at = CASE WHEN $2::orca.delivery_status = 'sent'::orca.delivery_status THEN now() ELSE sent_at END,
               failed_at = CASE WHEN $2::orca.delivery_status = 'failed'::orca.delivery_status THEN now() ELSE NULL END,
               worker_claimed_at = NULL
           WHERE id = $1`,
          [req.params.id, status, b.providerMessageId || null, b.ok ? null : (b.error || "WhatsApp send failed")]
        );

        await client.query(
          `UPDATE orca.whatsapp_devices
           SET last_activity_at = now(), messages_processed = messages_processed + 1,
               last_seen_at = now(), updated_at = now()
           WHERE id = $1`,
          [req.worker.device_id]
        );

        await client.query(
          `INSERT INTO orca.activity_log (event_id, contact_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, $4, 'send', $5)`,
          [
            req.worker.event_id,
            row.contact_id,
            req.worker.user_id,
            req.worker.user_name,
            b.ok ? "WhatsApp message sent by local member bot" : `WhatsApp send failed: ${b.error || "Unknown error"}`,
          ]
        );

        const pending = await client.query(
          "SELECT COUNT(*)::int AS count FROM orca.campaign_messages WHERE campaign_id = $1 AND status = 'queued'",
          [row.campaign_id]
        );

        if (pending.rows[0].count === 0) {
          await client.query(
            "UPDATE orca.campaigns SET status = 'sent', sent_at = COALESCE(sent_at, now()) WHERE id = $1 AND status = 'sending'",
            [row.campaign_id]
          );
        }

        return { status, alreadyRecorded: false };
      });

      return res.json({ ok: true, ...outcome });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  "/worker/replies/:id/result",
  requireWorker,
  validate({ body: resultSchema }),
  async (req, res, next) => {
    try {
      const b = req.body;
      const status = b.ok ? "sent" : "failed";
      const outcome = await db.withTransaction(async (client) => {
        const current = await client.query(
          `SELECT ra.id, ra.status, ir.contact_id
           FROM orca.reply_answers ra
           JOIN orca.inbound_replies ir ON ir.id = ra.reply_id
           JOIN orca.contacts c ON c.id = ir.contact_id
           WHERE ra.id = $1 AND ir.event_id = $2
             AND (c.owner_id = $3 OR ($5::boolean AND c.owner_id IS NULL)) AND ra.worker_device_id = $4
           FOR UPDATE OF ra`,
          [req.params.id, req.worker.event_id, req.worker.user_id, req.worker.device_id, Boolean(req.worker.isAdmin)]
        );
        if (!current.rows.length) {
          throw new AppError(404, "REPLY_CLAIM_NOT_FOUND", "This reply is no longer assigned to this worker");
        }
        const row = current.rows[0];
        if (row.status === status) return { status, alreadyRecorded: true };
        if (row.status !== "queued") {
          throw new AppError(409, "REPLY_RESULT_CONFLICT", `Reply is already marked as ${row.status}`);
        }

        await client.query(
          `UPDATE orca.reply_answers
           SET status = $2::orca.delivery_status,
               external_message_id = $3,
               failure_reason = $4,
               sent_at = CASE WHEN $2::orca.delivery_status = 'sent'::orca.delivery_status THEN now() ELSE NULL END,
               failed_at = CASE WHEN $2::orca.delivery_status = 'failed'::orca.delivery_status THEN now() ELSE NULL END,
               worker_claimed_at = NULL
           WHERE id = $1`,
          [req.params.id, status, b.providerMessageId || null, b.ok ? null : (b.error || "WhatsApp send failed")]
        );
        await client.query(
          `UPDATE orca.whatsapp_devices
           SET last_activity_at = now(), messages_processed = messages_processed + 1,
               last_seen_at = now(), updated_at = now()
           WHERE id = $1`,
          [req.worker.device_id]
        );
        await client.query(
          `INSERT INTO orca.activity_log (event_id, contact_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            req.worker.event_id,
            row.contact_id,
            req.worker.user_id,
            req.worker.user_name,
            b.ok ? "reply_sent" : "reply",
            b.ok ? "WhatsApp reply sent by local member bot" : `WhatsApp reply failed: ${b.error || "Unknown error"}`,
          ]
        );
        return { status, alreadyRecorded: false };
      });
      return res.json({ ok: true, ...outcome });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  "/worker/receipts",
  requireWorker,
  validate({ body: receiptSchema }),
  async (req, res, next) => {
    try {
      const { providerMessageId, status } = req.body;
      const receiptAt = req.body.timestamp ? new Date(req.body.timestamp) : new Date();

      const outcome = await db.withTransaction(async (client) => {
        const campaign = await client.query(
          `SELECT cm.id, cm.status
           FROM orca.campaign_messages cm
           JOIN orca.campaigns ca ON ca.id = cm.campaign_id
           WHERE cm.provider_message_id = $1
             AND cm.worker_device_id = $2
             AND ca.event_id = $3
           FOR UPDATE OF cm`,
          [providerMessageId, req.worker.device_id, req.worker.event_id]
        );

        if (campaign.rows.length) {
          const current = campaign.rows[0];
          if (current.status === "queued") return { matched: false, pending: true };
          if (current.status === "failed") return { matched: true, ignored: true };

          await client.query(
            `UPDATE orca.campaign_messages
             SET status = CASE
                   WHEN $2 = 'read' THEN 'read'::orca.delivery_status
                   WHEN status = 'read' THEN status
                   ELSE 'delivered'::orca.delivery_status
                 END,
                 delivered_at = COALESCE(delivered_at, $3),
                 read_at = CASE WHEN $2 = 'read' THEN COALESCE(read_at, $3) ELSE read_at END
             WHERE id = $1`,
            [current.id, status, receiptAt]
          );
          return { matched: true, kind: "campaign" };
        }

        const reply = await client.query(
          `SELECT ra.id, ra.status
           FROM orca.reply_answers ra
           JOIN orca.inbound_replies ir ON ir.id = ra.reply_id
           WHERE ra.external_message_id = $1
             AND ra.worker_device_id = $2
             AND ir.event_id = $3
           FOR UPDATE OF ra`,
          [providerMessageId, req.worker.device_id, req.worker.event_id]
        );

        if (reply.rows.length) {
          const current = reply.rows[0];
          if (current.status === "queued") return { matched: false, pending: true };
          if (current.status === "failed") return { matched: true, ignored: true };

          await client.query(
            `UPDATE orca.reply_answers
             SET status = CASE
                   WHEN $2 = 'read' THEN 'read'::orca.delivery_status
                   WHEN status = 'read' THEN status
                   ELSE 'delivered'::orca.delivery_status
                 END,
                 delivered_at = COALESCE(delivered_at, $3),
                 read_at = CASE WHEN $2 = 'read' THEN COALESCE(read_at, $3) ELSE read_at END
             WHERE id = $1`,
            [current.id, status, receiptAt]
          );
          return { matched: true, kind: "reply" };
        }

        return { matched: false, pending: false, unknown: true };
      });

      return res.status(200).json({ ok: true, ...outcome });
    } catch (err) {
      next(err);
    }
  }
);

router.post("/worker/inbound", requireWorker, validate({ body: inboundSchema }), async (req, res, next) => {
  try {
    const b = req.body;
    const result = await aiBot.recordIncomingAndClassify({
      eventId: req.worker.event_id,
      jid: b.jid.endsWith("@s.whatsapp.net") ? b.jid : null,
      lid: b.jid.endsWith("@lid") ? b.jid : null,
      phone: b.phone || (b.jid.endsWith("@s.whatsapp.net") ? b.jid.split("@")[0] : null),
      body: b.body,
      externalMessageId: b.externalMessageId || null,
      chatId: b.jid,
      messageType: b.messageType || "conversation",
      receivedAt: b.receivedAt ? new Date(b.receivedAt) : new Date(),
      volunteerId: req.worker.user_id,
      ownerId: req.worker.user_id,
      dbPool: db,
      skipGemini: process.env.NODE_ENV === "test",
      deferAutoReply: true,
    });
    await db.query(
      `UPDATE orca.whatsapp_devices SET last_activity_at = now(), last_seen_at = now(), updated_at = now()
       WHERE id = $1`,
      [req.worker.device_id]
    );
    return res.json(result);
  } catch (err) { next(err); }
});

router.post("/worker/inbound/:replyId/auto-reply-result", requireWorker, validate({ body: resultSchema }), async (req, res, next) => {
  try {
    const outcome = await db.withTransaction(async (client) => {
      const reply = await client.query(
        `SELECT ir.id, ir.contact_id, rc.draft_reply, rc.category,
                e.rulebook_pdf_url, e.rulebook_pdf_filename
         FROM orca.inbound_replies ir
         JOIN orca.contacts c ON c.id = ir.contact_id
         JOIN orca.events e ON e.id = ir.event_id
         JOIN LATERAL (
           SELECT draft_reply, volunteer_id, category
           FROM orca.reply_classifications
           WHERE reply_id = ir.id
           ORDER BY created_at DESC LIMIT 1
         ) rc ON true
         WHERE ir.id = $1 AND ir.event_id = $2
           AND (
             (c.owner_id = $3 AND rc.volunteer_id = $3)
             OR ($4::boolean AND (c.owner_id IS NULL OR rc.volunteer_id = $3))
           )
         FOR UPDATE OF ir`,
        [req.params.replyId, req.worker.event_id, req.worker.user_id, Boolean(req.worker.isAdmin)]
      );
      if (!reply.rows.length) throw new AppError(404, "REPLY_NOT_FOUND", "Reply not found for this worker");

      const existing = await client.query(
        `SELECT id, status FROM orca.reply_answers
         WHERE reply_id = $1 AND was_auto = true
         ORDER BY sent_at DESC NULLS LAST LIMIT 1`,
        [req.params.replyId]
      );
      if (existing.rows.length) {
        return { recorded: true, alreadyRecorded: true, status: existing.rows[0].status };
      }

      const body = req.body.replyText || reply.rows[0].draft_reply;
      if (!body) return { recorded: false, alreadyRecorded: false };
      const status = req.body.ok ? "sent" : "failed";
      const isRulebook = String(reply.rows[0].category || "").includes("REQUEST_RULEBOOK") && Boolean(reply.rows[0].rulebook_pdf_url);
      await client.query(
  `INSERT INTO orca.reply_answers
   (reply_id, answered_by, faq_id, body, was_auto, status,
    worker_device_id, external_message_id, sent_at, failure_reason,
    media_type, media_url, mime_type, file_name)
   VALUES ($1, NULL, NULL, $2, true, $3::orca.delivery_status,
           $4, $5,
           CASE WHEN $3::orca.delivery_status = 'sent'::orca.delivery_status
                THEN now() ELSE NULL END,
           $6, $7, $8, $9, $10)`,
  [
    req.params.replyId,
    body,
    status,
    req.worker.device_id,
    req.body.providerMessageId || null,
    req.body.ok ? null : (req.body.error || "WhatsApp auto-reply failed"),
    isRulebook ? "document" : null,
    isRulebook ? reply.rows[0].rulebook_pdf_url : null,
    isRulebook ? "application/pdf" : null,
    isRulebook ? (reply.rows[0].rulebook_pdf_filename || "Rulebook.pdf") : null,
  ]
);
      await client.query(
        "UPDATE orca.reply_classifications SET reply_sent = $2 WHERE reply_id = $1",
        [req.params.replyId, Boolean(req.body.ok)]
      );
      return { recorded: true, alreadyRecorded: false, status };
    });
    return res.json({ ok: true, ...outcome });
  } catch (err) { next(err); }
});

router.post("/whatsapp/sync-sheet", requireAuth, requireEvent, requireRole("coordinator"), async (req, res, next) => {
  try {
    const result = await aiBot.syncAllToGoogleSheets({
      eventId: req.event.id,
      triggeredBy: req.user.id,
      volunteerName: req.user.name || "Admin",
      dbPool: db,
    });
    return res.status(200).json(result);
  } catch (err) { next(err); }
});

router.post("/sheets/sync", requireAuth, requireEvent, requireRole("coordinator"), async (req, res, next) => {
  try {
    const result = await aiBot.syncAllToGoogleSheets({
      eventId: req.event.id,
      triggeredBy: req.user.id,
      volunteerName: req.user.name || "Admin",
      dbPool: db,
    });
    return res.status(200).json(result);
  } catch (err) { next(err); }
});

router.get("/sheets/status", requireAuth, requireEvent, requireRole("coordinator"), async (req, res, next) => {
  try {
    const configured = Boolean(config.sheets.spreadsheetId && config.sheets.serviceAccountJson);
    const { rows } = await db.query(
      `SELECT id, event_id, scope, status, rows_written, error_message, created_at
       FROM orca.sheet_sync_runs
       ORDER BY created_at DESC
       LIMIT 10`
    );
    return res.status(200).json({ configured, recentRuns: rows });
  } catch (err) {
    next(err);
  }
});

router.post(
  "/whatsapp/classify",
  requireAuth,
  requireEvent,
  validate({ body: z.object({ contactId: z.string().uuid().optional(), phone: z.string().min(6).max(30).optional(), body: z.string().min(1).max(4000) }) }),
  async (req, res, next) => {
    try {
      const result = await aiBot.recordIncomingAndClassify({
        eventId: req.event.id,
        contactId: req.body.contactId || null,
        phone: req.body.phone || null,
        body: req.body.body,
        volunteerId: req.user.id,
        ownerId: req.event.isAdmin ? null : req.user.id,
        dbPool: db,
        deferAutoReply: true,
      });
      return res.status(200).json(result);
    } catch (err) { next(err); }
  }
);

module.exports = router;
