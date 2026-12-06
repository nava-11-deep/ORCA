/**
 * ORCA | Analytics & Read Endpoints
 *
 * Enforces row ownership: Volunteers only see their own assigned participants;
 * Heads and Coordinators see the whole event or filter by volunteer.
 */
const express = require("express");
const router = express.Router();

const db = require("../db");
const { AppError } = require("../middleware/errors");
const { requireAuth, requireEvent } = require("../middleware/auth");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * GET /api/dashboard
 */
router.get("/dashboard", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const isAdmin = req.event.isAdmin;
    const scope = isAdmin && req.query.scope === "team" ? "team" : "mine";

    let stats;
    let teamBreakdown = [];

    if (scope === "team") {
      const aggRes = await db.query(
        `SELECT
           COALESCE(SUM(contacts), 0)::int AS contacts,
           COALESCE(SUM(messaged), 0)::int AS messaged,
           COALESCE(SUM(delivered), 0)::int AS delivered,
           COALESCE(SUM(failed), 0)::int AS failed,
           COALESCE(SUM(queued), 0)::int AS queued,
           COALESCE(SUM(replies), 0)::int AS replies,
           COALESCE(SUM(interested), 0)::int AS interested,
           COALESCE(SUM(questions), 0)::int AS questions,
           COALESCE(SUM(undecided), 0)::int AS undecided,
           COALESCE(SUM(declined), 0)::int AS declined,
           COALESCE(SUM(opted_out), 0)::int AS opted_out
         FROM orca.owner_stats
         WHERE event_id = $1`,
        [req.event.id]
      );
      stats = aggRes.rows[0];

      const perOwnerRes = await db.query(
        `SELECT owner_id, owner_name, role, contacts::int, messaged::int, delivered::int, failed::int, queued::int,
                replies::int, interested::int, questions::int, undecided::int, declined::int, opted_out::int
         FROM orca.owner_stats
         WHERE event_id = $1
         ORDER BY contacts DESC`,
        [req.event.id]
      );
      teamBreakdown = perOwnerRes.rows;
    } else {
      const ownerRes = await db.query(
        `SELECT contacts::int, messaged::int, delivered::int, failed::int, queued::int,
                replies::int, interested::int, questions::int, undecided::int, declined::int, opted_out::int
         FROM orca.owner_stats
         WHERE event_id = $1 AND owner_id = $2`,
        [req.event.id, req.user.id]
      );
      stats = ownerRes.rows[0] || {
        contacts: 0,
        messaged: 0,
        delivered: 0,
        failed: 0,
        queued: 0,
        replies: 0,
        interested: 0,
        questions: 0,
        undecided: 0,
        declined: 0,
        opted_out: 0,
      };
    }

    // Event-specific participant status and allocation counts derived directly from DB rows
    const statusParams = scope === "team" ? [req.event.id] : [req.event.id, req.user.id];
    const ownerClause = scope === "team" ? "" : "AND owner_id = $2";
    const statusRes = await db.query(
      `SELECT
         COUNT(*)::int AS total_participants,
         COUNT(*) FILTER (WHERE response_status = 'INTERESTED')::int AS interested_count,
         COUNT(*) FILTER (WHERE response_status = 'NOT_INTERESTED')::int AS not_interested_count,
         COUNT(*) FILTER (WHERE response_status = 'NEED_TIME_TO_DECIDE')::int AS need_time_count,
         COUNT(*) FILTER (WHERE response_status = 'PENDING')::int AS pending_count,
         COUNT(*) FILTER (WHERE response_status = 'NOT_CONTACTED')::int AS not_contacted_count,
         COUNT(*) FILTER (WHERE owner_id IS NOT NULL)::int AS assigned_count,
         COUNT(*) FILTER (WHERE owner_id IS NULL)::int AS unassigned_count
       FROM orca.contacts
       WHERE event_id = $1 AND personal_data_deleted_at IS NULL ${ownerClause}`,
      statusParams
    );
    const pbRaw = statusRes.rows[0];
    const participantBreakdown = {
      ...pbRaw,
      total: pbRaw.total_participants,
      interested: pbRaw.interested_count,
      not_interested: pbRaw.not_interested_count,
      need_time_to_decide: pbRaw.need_time_count,
      pending: pbRaw.pending_count,
      not_contacted: pbRaw.not_contacted_count,
      assigned: pbRaw.assigned_count,
      unassigned: pbRaw.unassigned_count,
    };

    stats = {
      ...stats,
      totalParticipants: participantBreakdown.total_participants,
      interestedCount: participantBreakdown.interested_count,
      notInterestedCount: participantBreakdown.not_interested_count,
      needTimeCount: participantBreakdown.need_time_count,
      pendingCount: participantBreakdown.pending_count,
      notContactedCount: participantBreakdown.not_contacted_count,
      assignedCount: participantBreakdown.assigned_count,
      unassignedCount: participantBreakdown.unassigned_count,
    };

    const latestCampRes = await db.query(
      `SELECT cp.campaign_id, cp.name, cp.channel, cp.sent_at, cp.people, cp.delivered, cp.failed, cp.queued
       FROM orca.campaign_progress cp
       JOIN orca.campaigns ca ON ca.id = cp.campaign_id
       WHERE cp.event_id = $1
       ORDER BY COALESCE(cp.sent_at, ca.created_at) DESC
       LIMIT 1`,
      [req.event.id]
    );

    const needsAttentionRes = await db.query(
      scope === "team"
        ? `SELECT
             COUNT(*) FILTER (WHERE inbox_tab = 'Questions' AND NOT answered)::int AS unanswered_questions,
             COUNT(*) FILTER (WHERE inbox_tab = 'Needs review')::int AS needs_review_replies
           FROM orca.inbox
           WHERE event_id = $1`
        : `SELECT
             COUNT(*) FILTER (WHERE inbox_tab = 'Questions' AND NOT answered)::int AS unanswered_questions,
             COUNT(*) FILTER (WHERE inbox_tab = 'Needs review')::int AS needs_review_replies
           FROM orca.inbox
           WHERE event_id = $1 AND owner_id = $2`,
      scope === "team" ? [req.event.id] : [req.event.id, req.user.id]
    );

    return res.status(200).json({
      scope,
      stats,
      participantBreakdown,
      teamBreakdown,
      latestCampaign: latestCampRes.rows[0] || null,
      needsAttention: needsAttentionRes.rows[0],
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/contacts
 * Uses contact_reach view, strictly enforces volunteer ownership.
 */
router.get("/contacts", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const isAdmin = req.event.isAdmin;
    const tab = req.query.tab || "All";
    const ownerFilter = req.query.ownerId;
    const search = req.query.q ? String(req.query.q).trim() : "";

    let queryStr = `
      SELECT c.id, c.name, c.college, c.phone, c.phone AS phone_e164, c.email, cr.reach,
             c.intent, c.intent_confidence, c.intent_source, c.response_status, c.notes,
             c.allocated_at, c.is_opted_out, c.is_excluded, c.created_at,
             c.whatsapp_jid, c.whatsapp_lid, c.invitation_sent_at, c.contact_category,
             c.owner_id, COALESCE(u.name, 'Unassigned') AS owner_name,
             COALESCE(
               (SELECT json_agg(json_build_object('id', g.id, 'name', g.name))
                FROM orca.group_members gm
                JOIN orca.groups g ON g.id = gm.group_id
                WHERE gm.contact_id = c.id), '[]'::json
             ) AS groups
      FROM orca.contacts c
      JOIN orca.contact_reach cr ON cr.contact_id = c.id
      LEFT JOIN orca.users u ON u.id = c.owner_id
      WHERE c.event_id = $1 AND c.personal_data_deleted_at IS NULL
    `;
    const params = [req.event.id];

    if (!isAdmin) {
      params.push(req.user.id);
      queryStr += ` AND c.owner_id = $${params.length}`;
    } else if (ownerFilter === "unassigned") {
      queryStr += " AND c.owner_id IS NULL";
    } else if (ownerFilter === "assigned") {
      queryStr += " AND c.owner_id IS NOT NULL";
    } else if (ownerFilter && UUID_REGEX.test(ownerFilter)) {
      params.push(ownerFilter);
      queryStr += ` AND c.owner_id = $${params.length}`;
    }

    if (tab === "Interested" || tab === "INTERESTED") {
      queryStr += " AND (c.response_status = 'INTERESTED' OR c.intent = 'interested') AND NOT c.is_opted_out";
    } else if (tab === "Not interested" || tab === "NOT_INTERESTED") {
      queryStr += " AND (c.response_status = 'NOT_INTERESTED' OR c.intent = 'declined' OR c.is_opted_out)";
    } else if (tab === "Need time" || tab === "NEED_TIME_TO_DECIDE") {
      queryStr += " AND c.response_status = 'NEED_TIME_TO_DECIDE' AND NOT c.is_opted_out";
    } else if (tab === "Pending" || tab === "PENDING") {
      queryStr += " AND c.response_status = 'PENDING' AND NOT c.is_opted_out";
    } else if (tab === "Not contacted" || tab === "NOT_CONTACTED") {
      queryStr += " AND c.response_status = 'NOT_CONTACTED' AND NOT c.is_opted_out";
    } else if (tab === "Unassigned" && isAdmin) {
      queryStr += " AND c.owner_id IS NULL";
    } else if (tab === "Assigned" && isAdmin) {
      queryStr += " AND c.owner_id IS NOT NULL";
    } else if (tab === "Question") {
      queryStr += " AND c.intent = 'question' AND NOT c.is_opted_out";
    } else if (tab === "Undecided") {
      queryStr += " AND c.intent = 'undecided' AND NOT c.is_opted_out";
    } else if (tab === "Declined") {
      queryStr += " AND c.intent = 'declined' AND NOT c.is_opted_out";
    } else if (tab === "Opted out") {
      queryStr += " AND c.is_opted_out = true";
    } else if (tab === "No reply yet") {
      queryStr += " AND c.intent IS NULL AND NOT c.is_opted_out";
    }

    if (search) {
      params.push(`%${search}%`);
      queryStr += ` AND (c.name ILIKE $${params.length} OR COALESCE(c.college, '') ILIKE $${params.length} OR COALESCE(c.phone, '') ILIKE $${params.length} OR COALESCE(c.email::text, '') ILIKE $${params.length})`;
    }

    queryStr += " ORDER BY c.name ASC";

    const { rows } = await db.query(queryStr, params);

    return res.status(200).json({
      tab,
      totalCount: rows.length,
      total: rows.length,
      contacts: rows,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/contacts/:id
 * Returns contact details and chronological history / timeline.
 * Blocks volunteers from accessing another volunteer's contact (403 Forbidden).
 */
router.get("/contacts/:id", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const contactId = req.params.id;
    if (!UUID_REGEX.test(contactId)) {
      throw new AppError(404, "CONTACT_NOT_FOUND", "Contact not found");
    }

    const contactRes = await db.query(
      `SELECT c.*, cr.reach, COALESCE(u.name, 'Unassigned') AS owner_name
       FROM orca.contacts c
       JOIN orca.contact_reach cr ON cr.contact_id = c.id
       LEFT JOIN orca.users u ON u.id = c.owner_id
       WHERE c.id = $1 AND c.event_id = $2 AND c.personal_data_deleted_at IS NULL`,
      [contactId, req.event.id]
    );
    if (contactRes.rows.length === 0) {
      throw new AppError(404, "CONTACT_NOT_FOUND", "Contact not found");
    }
    const contact = contactRes.rows[0];
    if (!req.event.isAdmin && contact.owner_id !== req.user.id) {
      throw new AppError(403, "FORBIDDEN", "You cannot access another volunteer's participant");
    }

    const timeline = [];

    if (contact.import_batch_id) {
      const batchRes = await db.query(
        "SELECT file_name, imported_at FROM orca.import_batches WHERE id = $1",
        [contact.import_batch_id]
      );
      if (batchRes.rows.length > 0) {
        timeline.push({
          timestamp: batchRes.rows[0].imported_at,
          category: "import",
          title: "Imported",
          detail: `Imported from ${batchRes.rows[0].file_name}`,
        });
      }
    }

    const msgRes = await db.query(
      `SELECT cm.channel, cm.status, cm.failure_reason, cm.sent_at, ca.name AS campaign_name
       FROM orca.campaign_messages cm
       JOIN orca.campaigns ca ON ca.id = cm.campaign_id
       WHERE cm.contact_id = $1
       ORDER BY cm.queued_at ASC`,
      [contactId]
    );
    for (const m of msgRes.rows) {
      timeline.push({
        timestamp: m.sent_at,
        category: "message",
        title: `${m.campaign_name} (${m.status})`,
        detail: m.status === "failed" ? `Failed · ${m.failure_reason}` : `Status: ${m.status} via ${m.channel}`,
      });
    }

    const replyRes = await db.query(
      `SELECT r.body, r.channel, r.received_at, rc.intent
       FROM orca.inbound_replies r
       LEFT JOIN orca.reply_classifications rc ON rc.reply_id = r.id
       WHERE r.contact_id = $1
       ORDER BY r.received_at ASC`,
      [contactId]
    );
    for (const r of replyRes.rows) {
      timeline.push({
        timestamp: r.received_at,
        category: "reply",
        title: `Replied via ${r.channel}`,
        detail: `“${r.body}” · Labelled ${r.intent || "undecided"}`,
      });
    }

    const logRes = await db.query(
      `SELECT created_at, kind, detail, actor_label
       FROM orca.activity_log
       WHERE contact_id = $1
       ORDER BY created_at ASC`,
      [contactId]
    );
    for (const l of logRes.rows) {
      timeline.push({
        timestamp: l.created_at,
        category: l.kind,
        title: l.actor_label,
        detail: l.detail,
      });
    }

    timeline.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

    return res.status(200).json({ contact, timeline });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/campaigns/:id/messages
 */
router.get("/campaigns/:id/messages", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const campaignId = req.params.id;
    const isAdmin = req.event.isAdmin;
    const { rows } = await db.query(
      `SELECT cm.id, cm.contact_id, c.name AS contact_name, cm.channel, cm.status,
              cm.failure_reason, cm.retry_count, cm.sent_at, cm.delivered_at, cm.failed_at
       FROM orca.campaign_messages cm
       JOIN orca.campaigns ca ON ca.id = cm.campaign_id
       JOIN orca.contacts c ON c.id = cm.contact_id
       WHERE cm.campaign_id = $1 AND ca.event_id = $2
         AND ($3::uuid IS NULL OR (ca.created_by = $3 AND c.owner_id = $3))
       ORDER BY cm.queued_at ASC`,
      [campaignId, req.event.id, isAdmin ? null : req.user.id]
    );

    return res.status(200).json({ messages: rows });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/campaigns/failed
 */
router.get("/campaigns/failed", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const isAdmin = req.event.isAdmin;
    const queryStr = isAdmin
      ? `SELECT message_id, campaign_id, campaign_name, contact_id, name, channel, failure_reason, retry_count, failed_at
         FROM orca.failed_messages
         WHERE event_id = $1`
      : `SELECT message_id, campaign_id, campaign_name, contact_id, name, channel, failure_reason, retry_count, failed_at
         FROM orca.failed_messages
         WHERE event_id = $1 AND owner_id = $2`;
    const params = isAdmin ? [req.event.id] : [req.event.id, req.user.id];

    const { rows } = await db.query(queryStr, params);
    return res.status(200).json({ failedMessages: rows });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/inbox
 */
router.get("/inbox", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const isAdmin = req.event.isAdmin;
    const tab = req.query.tab || "All";

    let queryStr = `
      SELECT i.reply_id, i.contact_id, i.name, i.college, i.channel, i.body, i.has_attachment, i.received_at,
             i.intent, i.intent_confidence, i.is_opted_out, i.answered, i.inbox_tab,
             c.phone, c.response_status::text AS response_status, c.contact_category,
             COALESCE(u.name, 'Unassigned') AS owner_name,
             rc.category, rc.draft_reply, rc.reply_sent, COALESCE(rc.review_status, 'resolved') AS review_status,
             (SELECT ra.body FROM orca.reply_answers ra WHERE ra.reply_id = i.reply_id AND ra.status IN ('sent','delivered','read','queued') ORDER BY ra.sent_at DESC NULLS LAST LIMIT 1) AS last_answer,
             COALESCE(pm.pending_messages, '[]'::json) AS pending_messages,
             COALESCE(pm.pending_count, 0)::int AS pending_review_count
      FROM orca.inbox i
      JOIN orca.contacts c ON c.id = i.contact_id
      LEFT JOIN orca.users u ON u.id = c.owner_id
      LEFT JOIN LATERAL (
        SELECT category, draft_reply, reply_sent, review_status
        FROM orca.reply_classifications
        WHERE reply_id = i.reply_id
        ORDER BY created_at DESC
        LIMIT 1
      ) rc ON true
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS pending_count,
               json_agg(
                 json_build_object(
                   'replyId', ir2.id,
                   'body', ir2.body,
                   'receivedAt', ir2.received_at,
                   'category', COALESCE(rc2.category, UPPER(COALESCE(rc2.intent::text, 'HUMAN_REVIEW'))),
                   'intent', rc2.intent,
                   'confidence', rc2.confidence,
                   'draftReply', COALESCE(rc2.draft_reply, ''),
                   'reviewStatus', rc2.review_status
                 )
                 ORDER BY ir2.received_at ASC, ir2.id ASC
               ) AS pending_messages
        FROM orca.inbound_replies ir2
        JOIN LATERAL (
          SELECT intent, confidence, category, draft_reply, review_status
          FROM orca.reply_classifications
          WHERE reply_id = ir2.id
          ORDER BY created_at DESC
          LIMIT 1
        ) rc2 ON true
        WHERE ir2.contact_id = i.contact_id
          AND ir2.event_id = i.event_id
          AND rc2.review_status = 'pending'
      ) pm ON true
      WHERE i.event_id = $1
    `;
    const params = [req.event.id];

    if (!isAdmin) {
      params.push(req.user.id);
      queryStr += ` AND i.owner_id = $${params.length}`;
    }

    if (tab === "Needs review") {
      queryStr += ` AND (i.inbox_tab = 'Needs review' OR COALESCE(pm.pending_count, 0) > 0)`;
    } else if (tab !== "All") {
      params.push(tab);
      queryStr += ` AND i.inbox_tab = $${params.length}`;
    }

    queryStr += " ORDER BY i.received_at DESC";

    const { rows } = await db.query(queryStr, params);

    // Attach chronological full thread per contact for rich UI context
    const contactIds = rows.map((r) => r.contact_id);
    const threadMap = new Map();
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
        if (!threadMap.has(msg.contact_id)) threadMap.set(msg.contact_id, []);
        threadMap.get(msg.contact_id).push({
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

    const enriched = rows.map((r) => ({
      ...r,
      pending_messages: Array.isArray(r.pending_messages) ? r.pending_messages : [],
      thread: threadMap.get(r.contact_id) || [],
    }));

    return res.status(200).json({ tab, replies: enriched });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/activity-log
 */
router.get("/activity-log", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const isAdmin = req.event.isAdmin;
    const category = req.query.category || "All";

    let queryStr = `
      SELECT a.id, a.contact_id, c.name AS contact_name, c.phone AS contact_phone,
             a.actor_id,
             COALESCE(NULLIF(btrim(a.actor_label), ''), u.name, 'System') AS actor_label,
             u.name AS actor_name, u.role::text AS actor_role,
             a.kind::text AS kind,
             COALESCE(
               NULLIF(btrim(a.event_type), ''),
               CASE a.kind::text
                 WHEN 'send' THEN 'Campaign Sent'
                 WHEN 'retry' THEN 'Delivery Retried'
                 WHEN 'reply' THEN 'Inbound Reply'
                 WHEN 'reply_sent' THEN 'Reply Sent'
                 WHEN 'opt_out' THEN 'Contact Opted Out'
                 WHEN 'opt_out_reversed' THEN 'Opt-out Reversed'
                 WHEN 'status' THEN 'Status Changed'
                 WHEN 'human_review' THEN 'Human Review Resolved'
                 WHEN 'rulebook' THEN 'Rulebook Updated'
                 WHEN 'group' THEN 'Group Updated'
                 WHEN 'exclude' THEN 'Exclusion Changed'
                 WHEN 'export' THEN 'Contacts Exported'
                 WHEN 'faq' THEN 'FAQ Updated'
                 WHEN 'import' THEN 'Contacts Imported'
                 WHEN 'delete_data' THEN 'Personal Data Erased'
                 WHEN 'allocation' THEN 'Participant Assigned'
                 WHEN 'team' THEN 'Team Updated'
                 WHEN 'device' THEN 'Device Updated'
                 ELSE 'Activity Recorded'
               END
             ) AS event_type,
             COALESCE(NULLIF(btrim(a.detail), ''), 'Activity recorded') AS detail,
             a.created_at
      FROM orca.activity_log a
      LEFT JOIN orca.users u ON u.id = a.actor_id
      LEFT JOIN orca.contacts c ON c.id = a.contact_id
      WHERE a.event_id = $1
    `;
    const params = [req.event.id];

    if (!isAdmin) {
      params.push(req.user.id);
      queryStr += ` AND (a.actor_id = $${params.length} OR a.contact_id IN (SELECT id FROM orca.contacts WHERE event_id = $1 AND owner_id = $${params.length}))`;
    }

    if (category === "Sends") {
      queryStr += " AND a.kind IN ('send', 'retry')";
    } else if (category === "Replies") {
      queryStr += " AND a.kind IN ('reply', 'reply_sent', 'human_review')";
    } else if (category === "Opt-outs") {
      queryStr += " AND a.kind IN ('opt_out', 'opt_out_reversed')";
    } else if (category === "Changes") {
      queryStr += " AND a.kind IN ('status', 'group', 'exclude', 'export', 'faq', 'import', 'delete_data', 'allocation', 'team', 'rulebook', 'device')";
    }

    queryStr += " ORDER BY a.created_at DESC, a.id DESC LIMIT 100";

    const { rows } = await db.query(queryStr, params);
    return res.status(200).json({ category, activities: rows });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
