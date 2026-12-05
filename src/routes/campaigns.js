/**
 * ORCA | Campaigns, Media Attachments & Sending Routes
 */
const express = require("express");
const multer = require("multer");
const { z } = require("zod");
const router = express.Router();

const config = require("../config");
const db = require("../db");
const { AppError } = require("../middleware/errors");
const { validate } = require("../middleware/validate");
const { requireAuth, requireEvent, isAdminRole } = require("../middleware/auth");
const { normalizePhone, normalizeEmail } = require("../services/importParser");
const { processQueuedMessages } = require("../services/messagingStub");
const storage = require("../services/storage");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const uploadImage = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.storage.maxFileSizeBytes, files: 1 },
});

const previewSchema = z
  .object({
    audienceType: z.enum(["group", "person"]),
    audienceGroupId: z.string().uuid().optional(),
    audienceContactId: z.string().uuid().optional(),
    contactId: z.string().uuid().optional(),
    channel: z.enum(["whatsapp"]),
  })
  .transform((data) => ({
    ...data,
    audienceContactId: data.audienceContactId || data.contactId,
  }));

const createCampaignSchema = z
  .object({
    name: z.string().trim().min(1, "Campaign name is required"),
    channel: z.enum(["whatsapp"]),
    subject: z.string().trim().optional(),
    bodyTemplate: z.string().trim().min(1, "Message template is required"),
    audienceType: z.enum(["group", "person"]),
    audienceGroupId: z.string().uuid().optional(),
    audienceContactId: z.string().uuid().optional(),
    contactId: z.string().uuid().optional(),
    bannerAttachmentId: z.string().uuid().optional(),
    attachmentIds: z.array(z.string().uuid()).max(5, "Up to 5 images per campaign").optional(),
    confirmedCount: z.number().int().optional(),
  })
  .transform((data) => ({
    ...data,
    audienceContactId: data.audienceContactId || data.contactId,
  }));

const updateContactSchema = z.object({
  name: z.string().trim().min(1).optional(),
  college: z.string().trim().nullable().optional(),
  phone: z.string().trim().nullable().optional(),
  email: z.string().trim().nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
});

const campaignStatusSchema = z.object({
  status: z.enum(["paused", "sending", "stopped", "cancelled"]),
});

async function resolveAudienceMembers(eventId, userId, isAdmin, audienceType, groupId, contactId) {
  if (audienceType === "person") {
    const q = isAdmin
      ? "SELECT id, name, college, phone, email, is_opted_out, is_excluded, personal_data_deleted_at FROM orca.contacts WHERE id = $1 AND event_id = $2"
      : "SELECT id, name, college, phone, email, is_opted_out, is_excluded, personal_data_deleted_at FROM orca.contacts WHERE id = $1 AND event_id = $2 AND owner_id = $3";
    const p = isAdmin ? [contactId, eventId] : [contactId, eventId, userId];
    const res = await db.query(q, p);
    return res.rows;
  }

  const grpRes = await db.query("SELECT id, kind, rule_key FROM orca.groups WHERE id = $1 AND event_id = $2", [groupId, eventId]);
  if (grpRes.rows.length === 0) return [];
  const group = grpRes.rows[0];

  if (group.kind === "smart") {
    const q = isAdmin
      ? `SELECT c.id, c.name, c.college, c.phone, c.email, c.is_opted_out, c.is_excluded, c.personal_data_deleted_at
         FROM orca.smart_group_members sgm
         JOIN orca.contacts c ON c.id = sgm.contact_id
         WHERE sgm.group_id = $1`
      : `SELECT c.id, c.name, c.college, c.phone, c.email, c.is_opted_out, c.is_excluded, c.personal_data_deleted_at
         FROM orca.smart_group_members sgm
         JOIN orca.contacts c ON c.id = sgm.contact_id
         WHERE sgm.group_id = $1 AND sgm.owner_id = $2`;
    const p = isAdmin ? [groupId] : [groupId, userId];
    const res = await db.query(q, p);
    return res.rows;
  }

  const q = isAdmin
    ? `SELECT c.id, c.name, c.college, c.phone, c.email, c.is_opted_out, c.is_excluded, c.personal_data_deleted_at
       FROM orca.group_members gm
       JOIN orca.contacts c ON c.id = gm.contact_id
       WHERE gm.group_id = $1`
    : `SELECT c.id, c.name, c.college, c.phone, c.email, c.is_opted_out, c.is_excluded, c.personal_data_deleted_at
       FROM orca.group_members gm
       JOIN orca.contacts c ON c.id = gm.contact_id
       WHERE gm.group_id = $1 AND c.owner_id = $2`;
  const p = isAdmin ? [groupId] : [groupId, userId];
  const res = await db.query(q, p);
  return res.rows;
}

function evaluateAudienceReach(members, channel) {
  let optedOutCount = 0;
  let excludedCount = 0;
  let noChannelCount = 0;
  let channelMismatchCount = 0;
  const reachableContacts = [];

  const breakdown = { both: 0, whatsappOnly: 0, emailOnly: 0, noChannel: 0 };

  for (const m of members) {
    if (m.personal_data_deleted_at) continue;
    const hasWa = Boolean(m.phone);
    const hasEm = Boolean(m.email);

    if (hasWa && hasEm) breakdown.both++;
    else if (hasWa) breakdown.whatsappOnly++;
    else if (hasEm) breakdown.emailOnly++;
    else breakdown.noChannel++;

    if (m.is_opted_out) {
      optedOutCount++;
      continue;
    }
    if (m.is_excluded) {
      excludedCount++;
      continue;
    }
    if (!hasWa && !hasEm) {
      noChannelCount++;
      continue;
    }

    const fitsChannel = channel === "both" ? (hasWa || hasEm) : channel === "whatsapp" ? hasWa : hasEm;
    if (!fitsChannel) {
      channelMismatchCount++;
      continue;
    }

    reachableContacts.push({
      id: m.id,
      name: m.name,
      college: m.college,
      hasWhatsApp: hasWa,
      hasEmail: hasEm,
    });
  }

  const excludedTotal = optedOutCount + excludedCount + noChannelCount + channelMismatchCount;
  return {
    total: members.length,
    optedOutCount,
    excludedCount,
    noChannelCount,
    channelMismatchCount,
    reachableCount: reachableContacts.length,
    reachableContacts,
    breakdown,
    excluded: excludedTotal,
    leftOut: excludedTotal,
    eligible: reachableContacts.length,
    canReceive: reachableContacts.length,
    contacts: reachableContacts,
    both: breakdown.both,
    whatsapp: breakdown.whatsappOnly + breakdown.both,
    email: breakdown.emailOnly + breakdown.both,
  };
}

/**
 * POST /api/campaigns/attachments
 * Uploads a campaign image to durable storage and stores metadata in PostgreSQL.
 */
router.post(
  "/campaigns/attachments",
  requireAuth,
  requireEvent,
  (req, res, next) => {
    uploadImage.single("image")(req, res, (err) => {
      if (err) {
        if (err.code === "LIMIT_FILE_SIZE") {
          return next(new AppError(400, "FILE_TOO_LARGE", "Image size must be 5 MB or smaller"));
        }
        return next(new AppError(400, "UPLOAD_ERROR", err.message || "Invalid file upload"));
      }
      next();
    });
  },
  async (req, res, next) => {
    try {
      const stored = await storage.uploadCampaignImage({
        eventId: req.event.id,
        file: req.file,
      });

      const ins = await db.query(
        `INSERT INTO orca.attachments
           (event_id, kind, file_name, mime_type, size_bytes, storage_path, storage_provider, object_key, public_url, uploaded_by)
         VALUES ($1, 'banner', $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, file_name, mime_type, size_bytes, storage_provider, created_at`,
        [
          req.event.id,
          stored.fileName,
          stored.mimeType,
          stored.sizeBytes,
          stored.storagePath,
          stored.storageProvider,
          stored.objectKey,
          stored.publicUrl,
          req.user.id,
        ]
      );
      const row = ins.rows[0];

      return res.status(201).json({
        ok: true,
        attachment: {
          id: row.id,
          fileName: row.file_name,
          mimeType: row.mime_type,
          sizeBytes: row.size_bytes,
          storageProvider: row.storage_provider,
          url: `/api/attachments/${row.id}/file`,
          createdAt: row.created_at,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * DELETE /api/campaigns/attachments/:id
 * Cleans up an unlinked uploaded image.
 */
router.delete(
  "/campaigns/attachments/:id",
  requireAuth,
  requireEvent,
  async (req, res, next) => {
    try {
      const attId = req.params.id;
      if (!UUID_REGEX.test(attId)) {
        throw new AppError(404, "ATTACHMENT_NOT_FOUND", "Attachment not found");
      }

      const attRes = await db.query(
        "SELECT * FROM orca.attachments WHERE id = $1 AND event_id = $2",
        [attId, req.event.id]
      );
      if (attRes.rows.length === 0) {
        throw new AppError(404, "ATTACHMENT_NOT_FOUND", "Attachment not found");
      }
      const att = attRes.rows[0];
      if (!req.event.isAdmin && att.uploaded_by !== req.user.id) {
        throw new AppError(403, "FORBIDDEN", "You can only delete your own uploads");
      }

      const linkedRes = await db.query(
        `SELECT 1 FROM orca.campaign_attachments WHERE attachment_id = $1
         UNION ALL
         SELECT 1 FROM orca.campaigns WHERE banner_attachment_id = $1
         LIMIT 1`,
        [attId]
      );
      if (linkedRes.rows.length > 0) {
        throw new AppError(409, "ATTACHMENT_IN_USE", "Cannot delete an attachment already linked to a campaign");
      }

      await db.query("DELETE FROM orca.attachments WHERE id = $1", [attId]);
      await storage.deleteStoredObject(att);

      return res.status(200).json({ ok: true, id: attId });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /api/attachments/:id/file
 * Serves stored image securely to authenticated members of the attachment's event.
 */
router.get("/attachments/:id/file", requireAuth, async (req, res, next) => {
  try {
    const attId = req.params.id;
    if (!UUID_REGEX.test(attId)) {
      throw new AppError(404, "ATTACHMENT_NOT_FOUND", "Attachment not found");
    }

    const attRes = await db.query("SELECT * FROM orca.attachments WHERE id = $1", [attId]);
    if (attRes.rows.length === 0 || attRes.rows[0].storage_path === "[deleted]") {
      throw new AppError(404, "ATTACHMENT_NOT_FOUND", "Attachment not found");
    }
    const att = attRes.rows[0];

    if (!isAdminRole(req.user.role)) {
      const memRes = await db.query(
        "SELECT 1 FROM orca.event_members WHERE event_id = $1 AND user_id = $2",
        [att.event_id, req.user.id]
      );
      if (memRes.rows.length === 0) {
        throw new AppError(403, "FORBIDDEN", "You do not have access to this attachment");
      }
    }

    const buffer = await storage.readStoredObject(att);
    res.setHeader("Content-Type", att.mime_type || "application/octet-stream");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.setHeader("Content-Disposition", `inline; filename="${att.file_name}"`);
    return res.status(200).send(buffer);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/campaigns
 */
router.get("/campaigns", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const isAdmin = req.event.isAdmin;
    let filterClause = "";
    const params = [req.event.id];

    if (!isAdmin) {
      filterClause = " AND ca.created_by = $2";
      params.push(req.user.id);
    }

    const query = `
      SELECT
        ca.id,
        ca.id AS campaign_id,
        ca.event_id,
        ca.name,
        ca.channel,
        ca.channel AS ch,
        ca.body_template,
        ca.status,
        ca.status AS state,
        ca.created_by,
        COALESCE(u.name, 'Deleted user') AS owner_name,
        COALESCE(u.name, 'Deleted user') AS owner,
        ca.created_at,
        ca.sent_at,
        COALESCE(ca.sent_at, ca.created_at) AS "when",
        COALESCE(cp.people, 0)::int AS people,
        COALESCE(cp.people, 0)::int AS total_recipients,
        COALESCE(cp.people, 0)::int AS "totalRecipients",
        COALESCE(cp.delivered, 0)::int AS delivered,
        COALESCE(cp.delivered, 0)::int AS delivered_count,
        COALESCE(cp.delivered, 0)::int AS "deliveredCount",
        COALESCE(cp.failed, 0)::int AS failed,
        COALESCE(cp.failed, 0)::int AS failed_count,
        COALESCE(cp.failed, 0)::int AS "failedCount",
        COALESCE(cp.queued, 0)::int AS queued,
        COALESCE(cp.queued, 0)::int AS queued_count,
        COALESCE(cp.queued, 0)::int AS "queuedCount",
        COALESCE(cp.sent, 0)::int AS sent,
        COALESCE(cp.sent, 0)::int AS sent_count,
        COALESCE(
          (SELECT json_agg(json_build_object(
             'id', a.id,
             'fileName', a.file_name,
             'mimeType', a.mime_type,
             'sizeBytes', a.size_bytes,
             'url', '/api/attachments/' || a.id || '/file'
           ) ORDER BY cat.sort_order ASC)
           FROM orca.campaign_attachments cat
           JOIN orca.attachments a ON a.id = cat.attachment_id
           WHERE cat.campaign_id = ca.id AND a.storage_path <> '[deleted]'),
          '[]'::json
        ) AS attachments,
        COALESCE(
          (SELECT array_agg(DISTINCT cm.contact_id) FROM orca.campaign_messages cm WHERE cm.campaign_id = ca.id),
          ARRAY[]::uuid[]
        ) AS ids,
        COALESCE(
          (SELECT array_agg(DISTINCT cm.contact_id) FROM orca.campaign_messages cm WHERE cm.campaign_id = ca.id AND cm.status = 'failed'),
          ARRAY[]::uuid[]
        ) AS fails,
        COALESCE(
          (SELECT array_agg(DISTINCT cm.contact_id) FROM orca.campaign_messages cm WHERE cm.campaign_id = ca.id AND cm.status = 'queued'),
          ARRAY[]::uuid[]
        ) AS pending
      FROM orca.campaigns ca
      LEFT JOIN orca.campaign_progress cp ON cp.campaign_id = ca.id
      LEFT JOIN orca.users u ON u.id = ca.created_by
      WHERE ca.event_id = $1 ${filterClause}
      ORDER BY COALESCE(ca.sent_at, ca.created_at) DESC
    `;

    const { rows } = await db.query(query, params);
    return res.status(200).json({ campaigns: rows });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/campaigns/preview-audience
 */
router.post(
  "/campaigns/preview-audience",
  requireAuth,
  requireEvent,
  validate({ body: previewSchema }),
  async (req, res, next) => {
    try {
      const { audienceType, audienceGroupId, audienceContactId, channel } = req.body;
      const members = await resolveAudienceMembers(
        req.event.id,
        req.user.id,
        req.event.isAdmin,
        audienceType,
        audienceGroupId,
        audienceContactId
      );
      return res.status(200).json(evaluateAudienceReach(members, channel));
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/campaigns
 */
router.post(
  "/campaigns",
  requireAuth,
  requireEvent,
  validate({ body: createCampaignSchema }),
  async (req, res, next) => {
    try {
      const {
        name,
        channel,
        subject,
        bodyTemplate,
        audienceType,
        audienceGroupId,
        audienceContactId,
        bannerAttachmentId,
        attachmentIds,
        confirmedCount,
      } = req.body;

      if ((channel === "email" || channel === "both") && (!subject || !subject.trim())) {
        throw new AppError(400, "MISSING_SUBJECT", "Subject line is required for email campaigns");
      }

      const uniqueAttachments = Array.from(
        new Set([...(attachmentIds || []), ...(bannerAttachmentId ? [bannerAttachmentId] : [])])
      );

      if (uniqueAttachments.length > 0) {
        const attRes = await db.query(
          "SELECT id FROM orca.attachments WHERE id = ANY($1::uuid[]) AND event_id = $2 AND storage_path <> '[deleted]'",
          [uniqueAttachments, req.event.id]
        );
        if (attRes.rows.length !== uniqueAttachments.length) {
          throw new AppError(400, "INVALID_ATTACHMENT", "One or more selected campaign images were not found in this event");
        }
      }

      const members = await resolveAudienceMembers(
        req.event.id,
        req.user.id,
        req.event.isAdmin,
        audienceType,
        audienceGroupId,
        audienceContactId
      );
      const reach = evaluateAudienceReach(members, channel);

      if (reach.reachableCount > 200 && confirmedCount !== reach.reachableCount) {
        throw new AppError(
          400,
          "CONFIRMATION_REQUIRED",
          `Campaign targets ${reach.reachableCount} people (>200). Please provide confirmedCount=${reach.reachableCount} to confirm`
        );
      }

      const primaryAttachmentId = uniqueAttachments[0] || null;

      const campaignResult = await db.withTransaction(async (client) => {
        const campRes = await client.query(
          `INSERT INTO orca.campaigns
           (event_id, created_by, name, channel, subject, body_template,
            audience_type, audience_group_id, audience_contact_id, banner_attachment_id, status, sent_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'sending', NULL)
           RETURNING id, name, channel, status, sent_at`,
          [
            req.event.id,
            req.user.id,
            name,
            channel,
            subject || null,
            bodyTemplate,
            audienceType,
            audienceGroupId || null,
            audienceContactId || null,
            primaryAttachmentId,
          ]
        );
        const camp = campRes.rows[0];

        for (let i = 0; i < uniqueAttachments.length; i++) {
          await client.query(
            `INSERT INTO orca.campaign_attachments (campaign_id, attachment_id, sort_order)
             VALUES ($1, $2, $3)
             ON CONFLICT (campaign_id, attachment_id) DO NOTHING`,
            [camp.id, uniqueAttachments[i], i]
          );
        }

        for (const contact of reach.reachableContacts) {
          await client.query(
            `INSERT INTO orca.campaign_messages (campaign_id, contact_id, channel, status)
             VALUES ($1, $2, $3, 'queued')
             ON CONFLICT (campaign_id, contact_id, channel) DO NOTHING`,
            [camp.id, contact.id, channel]
          );
          await client.query(
            `UPDATE orca.contacts
             SET response_status = 'PENDING'::orca.participant_status
             WHERE id = $1 AND response_status = 'NOT_CONTACTED'::orca.participant_status`,
            [contact.id]
          );
        }

        const sendResult = await processQueuedMessages(client, camp.id);

        const progRes = await client.query(
          `SELECT
             ca.id,
             ca.id AS campaign_id,
             ca.event_id,
             ca.name,
             ca.channel,
             ca.channel AS ch,
             ca.body_template,
             ca.status,
             ca.status AS state,
             ca.created_by,
             u.name AS owner_name,
             u.name AS owner,
             ca.created_at,
             ca.sent_at,
             COALESCE(ca.sent_at, ca.created_at) AS "when",
             COALESCE(cp.people, 0)::int AS people,
             COALESCE(cp.people, 0)::int AS total_recipients,
             COALESCE(cp.people, 0)::int AS "totalRecipients",
             COALESCE(cp.delivered, 0)::int AS delivered,
             COALESCE(cp.delivered, 0)::int AS delivered_count,
             COALESCE(cp.failed, 0)::int AS failed,
             COALESCE(cp.failed, 0)::int AS failed_count,
             COALESCE(cp.queued, 0)::int AS queued,
             COALESCE(cp.queued, 0)::int AS queued_count,
             COALESCE(cp.queued, 0)::int AS "queuedCount",
             COALESCE(cp.sent, 0)::int AS sent,
             COALESCE(cp.sent, 0)::int AS sent_count,
             COALESCE(
               (SELECT json_agg(json_build_object(
                  'id', a.id,
                  'fileName', a.file_name,
                  'mimeType', a.mime_type,
                  'sizeBytes', a.size_bytes,
                  'url', '/api/attachments/' || a.id || '/file'
                ) ORDER BY cat.sort_order ASC)
                FROM orca.campaign_attachments cat
                JOIN orca.attachments a ON a.id = cat.attachment_id
                WHERE cat.campaign_id = ca.id AND a.storage_path <> '[deleted]'),
               '[]'::json
             ) AS attachments,
             COALESCE(
               (SELECT array_agg(DISTINCT cm.contact_id) FROM orca.campaign_messages cm WHERE cm.campaign_id = ca.id),
               ARRAY[]::uuid[]
             ) AS ids,
             COALESCE(
               (SELECT array_agg(DISTINCT cm.contact_id) FROM orca.campaign_messages cm WHERE cm.campaign_id = ca.id AND cm.status = 'failed'),
               ARRAY[]::uuid[]
             ) AS fails,
             COALESCE(
               (SELECT array_agg(DISTINCT cm.contact_id) FROM orca.campaign_messages cm WHERE cm.campaign_id = ca.id AND cm.status = 'queued'),
               ARRAY[]::uuid[]
             ) AS pending
           FROM orca.campaigns ca
           LEFT JOIN orca.campaign_progress cp ON cp.campaign_id = ca.id
           LEFT JOIN orca.users u ON u.id = ca.created_by
           WHERE ca.id = $1`,
          [camp.id]
        );
        const fullCamp = progRes.rows[0] || camp;

        await client.query(
          `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, 'send', $4)`,
          [
            req.event.id,
            req.user.id,
            req.user.name,
            `${reach.reachableCount} messages queued for WhatsApp delivery · ${name}`,
          ]
        );

        return {
          ...fullCamp,
          reachableCount: reach.reachableCount,
          ...sendResult,
        };
      });

      return res.status(201).json({ ok: true, campaign: campaignResult });
    } catch (err) {
      next(err);
    }
  }
);

router.post("/campaigns/:id/retry", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const campaignId = req.params.id;
    const isAdmin = req.event.isAdmin;
    const campRes = await db.query(
      isAdmin
        ? "SELECT id, name, created_by, status FROM orca.campaigns WHERE id = $1 AND event_id = $2"
        : "SELECT id, name, created_by, status FROM orca.campaigns WHERE id = $1 AND event_id = $2 AND created_by = $3",
      isAdmin ? [campaignId, req.event.id] : [campaignId, req.event.id, req.user.id]
    );
    if (campRes.rows.length === 0) {
      throw new AppError(404, "CAMPAIGN_NOT_FOUND", "Campaign not found or access denied");
    }
    if (campRes.rows[0].status === "cancelled") {
      throw new AppError(409, "CAMPAIGN_STOPPED", "A stopped campaign cannot be retried");
    }

    const retryResult = await db.withTransaction(async (client) => {
      const resetRes = await client.query(
        `UPDATE orca.campaign_messages
         SET status = 'queued', retry_count = retry_count + 1, failure_reason = NULL, worker_claimed_at = NULL, worker_device_id = NULL
         WHERE campaign_id = $1 AND status = 'failed'
         RETURNING id`,
        [campaignId]
      );
      if (resetRes.rowCount === 0) {
        return { retriedCount: 0, deliveredCount: 0, failedCount: 0 };
      }
      await client.query(
        `UPDATE orca.campaigns
         SET status = CASE WHEN status = 'paused' THEN 'paused'::orca.campaign_status ELSE 'sending'::orca.campaign_status END,
             sent_at = NULL
         WHERE id = $1`,
        [campaignId]
      );

      const res = await processQueuedMessages(client, campaignId);
      await client.query(
        `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
         VALUES ($1, $2, $3, 'retry', $4)`,
        [req.event.id, req.user.id, req.user.name, `${resetRes.rowCount} failed messages re-queued in ${campRes.rows[0].name}`]
      );
      return { retriedCount: resetRes.rowCount, ...res };
    });

    return res.status(200).json({ ok: true, campaignId, ...retryResult });
  } catch (err) {
    next(err);
  }
});

router.post("/campaigns/messages/:id/retry", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const messageId = req.params.id;
    const isAdmin = req.event.isAdmin;
    const msgRes = await db.query(
      `SELECT cm.id, cm.campaign_id, cm.status, ca.status AS campaign_status, ca.created_by, c.name AS contact_name
       FROM orca.campaign_messages cm
       JOIN orca.campaigns ca ON ca.id = cm.campaign_id
       JOIN orca.contacts c ON c.id = cm.contact_id
       WHERE cm.id = $1 AND ca.event_id = $2
         AND ($3::uuid IS NULL OR ca.created_by = $3)`,
      [messageId, req.event.id, isAdmin ? null : req.user.id]
    );
    if (msgRes.rows.length === 0) {
      throw new AppError(404, "MESSAGE_NOT_FOUND", "Message not found or access denied");
    }
    if (msgRes.rows[0].campaign_status === "cancelled") {
      throw new AppError(409, "CAMPAIGN_STOPPED", "A stopped campaign cannot be retried");
    }
    if (msgRes.rows[0].status !== "failed") {
      throw new AppError(409, "MESSAGE_NOT_FAILED", "Only failed messages can be retried");
    }

    await db.withTransaction(async (client) => {
      const reset = await client.query(
        `UPDATE orca.campaign_messages
         SET status = 'queued', retry_count = retry_count + 1, failure_reason = NULL, worker_claimed_at = NULL, worker_device_id = NULL
         WHERE id = $1 AND status = 'failed'`,
        [messageId]
      );
      if (reset.rowCount !== 1) {
        throw new AppError(409, "MESSAGE_RETRY_CONFLICT", "Message status changed; refresh and try again");
      }
      await client.query(
        `UPDATE orca.campaigns
         SET status = CASE WHEN status = 'paused' THEN 'paused'::orca.campaign_status ELSE 'sending'::orca.campaign_status END,
             sent_at = NULL
         WHERE id = $1`,
        [msgRes.rows[0].campaign_id]
      );
      await processQueuedMessages(client, msgRes.rows[0].campaign_id);
      await client.query(
        `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
         VALUES ($1, $2, $3, 'retry', $4)`,
        [req.event.id, req.user.id, req.user.name, `${msgRes.rows[0].contact_name} re-queued for WhatsApp delivery`]
      );
    });

    return res.status(200).json({ ok: true, messageId, status: "queued" });
  } catch (err) {
    next(err);
  }
});

router.patch(
  "/contacts/:id",
  requireAuth,
  requireEvent,
  validate({ body: updateContactSchema }),
  async (req, res, next) => {
    try {
      const contactId = req.params.id;
      const { name, college, phone, email, notes } = req.body;
      const isAdmin = req.event.isAdmin;

      const checkRes = await db.query(
        "SELECT id, owner_id, name FROM orca.contacts WHERE id = $1 AND event_id = $2 AND personal_data_deleted_at IS NULL",
        [contactId, req.event.id]
      );
      if (checkRes.rows.length === 0) {
        throw new AppError(404, "CONTACT_NOT_FOUND", "Contact not found");
      }
      if (!isAdmin && checkRes.rows[0].owner_id !== req.user.id) {
        throw new AppError(403, "FORBIDDEN", "You cannot modify another volunteer's participant");
      }

      const normPhone = phone !== undefined ? normalizePhone(phone) : undefined;
      const normEmail = email !== undefined ? normalizeEmail(email) : undefined;

      await db.withTransaction(async (client) => {
        await client.query(
          `UPDATE orca.contacts
           SET name = COALESCE($1, name),
               college = COALESCE($2, college),
               phone = COALESCE($3, phone),
               email = COALESCE($4, email),
               notes = COALESCE($5, notes)
           WHERE id = $6`,
          [name, college, normPhone, normEmail, notes !== undefined ? notes : null, contactId]
        );

        const failedMsgs = await client.query(
          `UPDATE orca.campaign_messages cm
           SET status = 'queued', retry_count = retry_count + 1, failure_reason = NULL, worker_claimed_at = NULL, worker_device_id = NULL
           FROM orca.campaigns ca
           WHERE cm.campaign_id = ca.id AND cm.contact_id = $1 AND cm.status = 'failed'
             AND ca.status NOT IN ('paused', 'cancelled')
             AND ($2::uuid IS NULL OR ca.created_by = $2)
           RETURNING cm.campaign_id`,
          [contactId, isAdmin ? null : req.user.id]
        );

        for (const row of failedMsgs.rows) {
          await client.query("UPDATE orca.campaigns SET status = 'sending', sent_at = NULL WHERE id = $1", [row.campaign_id]);
          await processQueuedMessages(client, row.campaign_id);
        }

        if (failedMsgs.rowCount > 0) {
          await client.query(
            `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
             VALUES ($1, $2, $3, 'retry', $4)`,
            [req.event.id, req.user.id, req.user.name, `${checkRes.rows[0].name} updated and message retried`]
          );
        }
      });

      return res.status(200).json({ ok: true, contactId, message: "Contact updated" });
    } catch (err) {
      next(err);
    }
  }
);

router.delete("/campaigns/:id", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const campaignId = req.params.id;
    const isAdmin = req.event.isAdmin;

    const queryStr = isAdmin
      ? "SELECT id, name, created_by FROM orca.campaigns WHERE id = $1 AND event_id = $2"
      : "SELECT id, name, created_by FROM orca.campaigns WHERE id = $1 AND event_id = $2 AND created_by = $3";
    const params = isAdmin ? [campaignId, req.event.id] : [campaignId, req.event.id, req.user.id];

    const campRes = await db.query(queryStr, params);
    if (campRes.rows.length === 0) {
      throw new AppError(404, "CAMPAIGN_NOT_FOUND", "Campaign not found or access denied");
    }
    const camp = campRes.rows[0];

    await db.withTransaction(async (client) => {
      await client.query("DELETE FROM orca.campaigns WHERE id = $1", [campaignId]);
      await client.query(
        `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
         VALUES ($1, $2, $3, 'status', $4)`,
        [req.event.id, req.user.id, req.user.name, `Campaign “${camp.name}” deleted by ${req.user.name}`]
      );
    });

    return res.status(200).json({ ok: true, id: campaignId, name: camp.name });
  } catch (err) {
    next(err);
  }
});

router.post("/campaigns/:id/stop", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const campaignId = req.params.id;
    const isAdmin = req.event.isAdmin;

    const queryStr = isAdmin
      ? "SELECT id, name FROM orca.campaigns WHERE id = $1 AND event_id = $2"
      : "SELECT id, name FROM orca.campaigns WHERE id = $1 AND event_id = $2 AND created_by = $3";
    const params = isAdmin ? [campaignId, req.event.id] : [campaignId, req.event.id, req.user.id];

    const campRes = await db.query(queryStr, params);
    if (campRes.rows.length === 0) {
      throw new AppError(404, "CAMPAIGN_NOT_FOUND", "Campaign not found or access denied");
    }
    const camp = campRes.rows[0];

    await db.withTransaction(async (client) => {
      await client.query("UPDATE orca.campaigns SET status = 'cancelled' WHERE id = $1", [campaignId]);
      const leftRes = await client.query(
        `UPDATE orca.campaign_messages
         SET status = 'failed', failure_reason = 'Campaign stopped', failed_at = now(),
             worker_claimed_at = NULL, worker_device_id = NULL
         WHERE campaign_id = $1 AND status = 'queued'`,
        [campaignId]
      );
      await client.query(
        `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
         VALUES ($1, $2, $3, 'status', $4)`,
        [req.event.id, req.user.id, req.user.name, `Campaign “${camp.name}” stopped. ${leftRes.rowCount} not sent.`]
      );
    });

    return res.status(200).json({ ok: true, campaignId, status: "stopped" });
  } catch (err) {
    next(err);
  }
});

router.post("/campaigns/:id/advance", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const campaignId = req.params.id;
    const isAdmin = req.event.isAdmin;
    const campRes = await db.query(
      isAdmin
        ? "SELECT id, name, status FROM orca.campaigns WHERE id = $1 AND event_id = $2"
        : "SELECT id, name, status FROM orca.campaigns WHERE id = $1 AND event_id = $2 AND created_by = $3",
      isAdmin ? [campaignId, req.event.id] : [campaignId, req.event.id, req.user.id]
    );
    if (campRes.rows.length === 0) throw new AppError(404, "CAMPAIGN_NOT_FOUND", "Campaign not found");
    if (campRes.rows[0].status === "cancelled") throw new AppError(400, "CAMPAIGN_STOPPED", "Cannot advance a stopped campaign");
    const queuedRes = await db.query(
      "SELECT COUNT(*)::int AS count FROM orca.campaign_messages WHERE campaign_id = $1 AND status = 'queued'",
      [campaignId]
    );
    return res.status(200).json({ ok: true, sentCount: 0, queuedCount: queuedRes.rows[0].count, message: "Messages remain queued until the member's local WhatsApp bot is online." });
  } catch (err) {
    next(err);
  }
});

router.patch(
  "/campaigns/:id/status",
  requireAuth,
  requireEvent,
  validate({ body: campaignStatusSchema }),
  async (req, res, next) => {
    try {
      const campaignId = req.params.id;
      const { status } = req.body;
      const isAdmin = req.event.isAdmin;

      const campRes = await db.query(
        isAdmin
          ? "SELECT id, name, status FROM orca.campaigns WHERE id = $1 AND event_id = $2"
          : "SELECT id, name, status FROM orca.campaigns WHERE id = $1 AND event_id = $2 AND created_by = $3",
        isAdmin ? [campaignId, req.event.id] : [campaignId, req.event.id, req.user.id]
      );
      if (!campRes.rows.length) {
        throw new AppError(404, "CAMPAIGN_NOT_FOUND", "Campaign not found or access denied");
      }
      const campaign = campRes.rows[0];

      if (campaign.status === "cancelled" && status !== "cancelled" && status !== "stopped") {
        throw new AppError(409, "CAMPAIGN_STOPPED", "A stopped campaign cannot be resumed");
      }

      const nextStatus = status === "stopped" ? "cancelled" : status;
      await db.withTransaction(async (client) => {
        await client.query(
          "UPDATE orca.campaigns SET status = $1::orca.campaign_status WHERE id = $2 AND event_id = $3",
          [nextStatus, campaignId, req.event.id]
        );
        if (nextStatus === "cancelled") {
          await client.query(
            `UPDATE orca.campaign_messages
             SET status = 'failed', failure_reason = 'Campaign stopped', failed_at = now(),
                 worker_claimed_at = NULL, worker_device_id = NULL
             WHERE campaign_id = $1 AND status = 'queued'`,
            [campaignId]
          );
        }
        await client.query(
          `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, 'status', $4)`,
          [req.event.id, req.user.id, req.user.name, `Campaign “${campaign.name}” status changed to ${nextStatus}`]
        );
      });

      return res.status(200).json({ ok: true, status: nextStatus === "cancelled" ? "stopped" : nextStatus });
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
