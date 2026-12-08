/**
 * ORCA | Contact Actions, Participant Status & Volunteer Allocation Routes
 *
 * Endpoints:
 * - POST   /api/contacts                        (Add a participant)
 * - DELETE /api/contacts/:id                    (Delete a participant)
 * - PATCH  /api/contacts/:id/status             (Update participant response status & notes)
 * - GET    /api/contacts/allocation-summary     (Admin only: Assigned/unassigned breakdown per volunteer)
 * - POST   /api/contacts/allocate               (Admin only: Manual assignment / reassignment / unassign)
 * - POST   /api/contacts/auto-allocate          (Admin only: Balanced automatic distribution across volunteers)
 * - PATCH  /api/contacts/:id/exclude            (Toggle campaign exclusion)
 * - PATCH  /api/contacts/bulk-exclude           (Bulk toggle exclusion)
 * - POST   /api/contacts/:id/opt-out            (Manual opt-out, inserts hashed do_not_contact)
 * - POST   /api/contacts/:id/reverse-opt-out    (Reverse opt-out with mandatory logged reason)
 * - GET    /api/contacts/export                 (Export contacts as CSV)
 * - DELETE /api/contacts/:id/personal-data      (Admin only: GDPR right to erasure)
 */
const express = require("express");
const { z } = require("zod");
const router = express.Router();

const db = require("../db");
const { AppError } = require("../middleware/errors");
const { validate } = require("../middleware/validate");
const { requireAuth, requireEvent, requireRole } = require("../middleware/auth");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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
  PENDING: null,
  NOT_CONTACTED: null,
};

const excludeSchema = z.object({
  isExcluded: z.boolean(),
});

const bulkExcludeSchema = z.object({
  contactIds: z.array(z.string().uuid("Invalid contact ID")).min(1, "At least one contact ID required"),
  isExcluded: z.boolean(),
});

const reverseOptSchema = z.object({
  reason: z.string().trim().min(1, "A reason is required to reverse an opt-out"),
});

const addContactSchema = z.object({
  name: z.string().trim().min(1, "Name is required"),
  college: z.string().trim().optional().nullable(),
  phone: z.string().trim().optional().nullable(),
  email: z.string().trim().optional().nullable(),
  ownerId: z.string().uuid("Invalid owner ID").optional().nullable(),
  responseStatus: z.enum(PARTICIPANT_STATUSES).optional(),
  notes: z.string().trim().max(2000).optional().nullable(),
});

const updateStatusSchema = z.object({
  status: z.enum(PARTICIPANT_STATUSES),
  notes: z.string().trim().max(2000).optional().nullable(),
});

const allocateSchema = z.object({
  contactIds: z.array(z.string().uuid("Invalid contact ID")).min(1, "Select at least one participant"),
  volunteerId: z.string().uuid("Invalid volunteer ID").nullable(),
});

const autoAllocateSchema = z.object({
  volunteerIds: z.array(z.string().uuid("Invalid volunteer ID")).optional(),
  contactIds: z.array(z.string().uuid("Invalid contact ID")).optional(),
  scope: z.enum(["unassigned", "all"]).default("unassigned"),
});

function normalizePhone(p) {
  if (!p) return null;
  const digits = p.replace(/\D/g, "");
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length > 10 && p.startsWith("+")) return `+${digits}`;
  if (digits.length === 12 && digits.startsWith("91")) return `+${digits}`;
  return p;
}

/**
 * Loads a contact in the active event and enforces volunteer ownership.
 * Throws 404 if not found in event, 403 if owned by another volunteer.
 */
async function loadAccessibleContact(queryable, contactId, eventId, userId, isAdmin) {
  const res = await queryable.query(
    `SELECT id, event_id, owner_id, name, phone, email, is_opted_out, is_excluded,
            response_status, personal_data_deleted_at
     FROM orca.contacts
     WHERE id = $1 AND event_id = $2`,
    [contactId, eventId]
  );
  if (res.rows.length === 0 || res.rows[0].personal_data_deleted_at) {
    throw new AppError(404, "CONTACT_NOT_FOUND", "Contact not found");
  }
  const contact = res.rows[0];
  if (!isAdmin && contact.owner_id !== userId) {
    throw new AppError(403, "FORBIDDEN", "You do not have access to this participant");
  }
  return contact;
}

/**
 * GET /api/contacts/allocation-summary
 * Head/Coordinator only: Returns per-volunteer assignment counts and unassigned count.
 */
router.get(
  "/contacts/allocation-summary",
  requireAuth,
  requireEvent,
  requireRole("coordinator"),
  async (req, res, next) => {
    try {
      const countsRes = await db.query(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE owner_id IS NOT NULL)::int AS assigned,
           COUNT(*) FILTER (WHERE owner_id IS NULL)::int AS unassigned,
           COUNT(*) FILTER (WHERE response_status = 'INTERESTED')::int AS interested,
           COUNT(*) FILTER (WHERE response_status = 'NOT_INTERESTED')::int AS not_interested,
           COUNT(*) FILTER (WHERE response_status = 'NEED_TIME_TO_DECIDE')::int AS need_time,
           COUNT(*) FILTER (WHERE response_status = 'PENDING')::int AS pending,
           COUNT(*) FILTER (WHERE response_status = 'NOT_CONTACTED')::int AS not_contacted
         FROM orca.contacts
         WHERE event_id = $1 AND personal_data_deleted_at IS NULL`,
        [req.event.id]
      );

      const perMemberRes = await db.query(
        `SELECT u.id AS volunteer_id, u.name, u.email,
                CASE WHEN u.role IN ('head', 'coordinator') THEN u.role ELSE em.role END AS role,
                COUNT(c.id)::int AS assigned_count,
                COUNT(c.id) FILTER (WHERE c.response_status = 'INTERESTED')::int AS interested_count,
                COUNT(c.id) FILTER (WHERE c.response_status = 'NOT_INTERESTED')::int AS not_interested_count,
                COUNT(c.id) FILTER (WHERE c.response_status = 'NEED_TIME_TO_DECIDE')::int AS need_time_count,
                COUNT(c.id) FILTER (WHERE c.response_status = 'PENDING')::int AS pending_count,
                COUNT(c.id) FILTER (WHERE c.response_status = 'NOT_CONTACTED')::int AS not_contacted_count
         FROM orca.event_members em
         JOIN orca.users u ON u.id = em.user_id AND u.is_active = true
         LEFT JOIN orca.contacts c
           ON c.event_id = em.event_id AND c.owner_id = u.id AND c.personal_data_deleted_at IS NULL
         WHERE em.event_id = $1
         GROUP BY u.id, u.name, u.email, u.role, em.role
         ORDER BY CASE WHEN em.role = 'volunteer' THEN 0 ELSE 1 END, u.name ASC`,
        [req.event.id]
      );

      return res.status(200).json({
        summary: countsRes.rows[0],
        unassignedCount: countsRes.rows[0].unassigned,
        assignedCount: countsRes.rows[0].assigned,
        totalCount: countsRes.rows[0].total,
        volunteers: perMemberRes.rows.map((v) => ({
          volunteerId: v.volunteer_id,
          name: v.name,
          email: v.email,
          role: v.role,
          assignedCount: v.assigned_count,
          interestedCount: v.interested_count,
          notInterestedCount: v.not_interested_count,
          needTimeCount: v.need_time_count,
          pendingCount: v.pending_count,
          notContactedCount: v.not_contacted_count,
        })),
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/contacts/allocate
 * Head/Coordinator only: Manually assigns or reassigns participants to a volunteer (or null to unassign).
 */
router.post(
  "/contacts/allocate",
  requireAuth,
  requireEvent,
  requireRole("coordinator"),
  validate({ body: allocateSchema }),
  async (req, res, next) => {
    try {
      const { contactIds, volunteerId } = req.body;
      const uniqueIds = Array.from(new Set(contactIds));

      const result = await db.withTransaction(async (client) => {
        let targetMemberName = "Unassigned";
        if (volunteerId) {
          const memRes = await client.query(
            `SELECT u.id, u.name
             FROM orca.users u
             LEFT JOIN orca.event_members em ON em.user_id = u.id AND em.event_id = $2
             WHERE u.id = $1 AND u.is_active = true
               AND (em.event_id = $2 OR u.role IN ('head', 'coordinator'))`,
            [volunteerId, req.event.id]
          );
          if (memRes.rows.length === 0) {
            throw new AppError(400, "INVALID_VOLUNTEER", "Selected volunteer is not an active member of this event");
          }
          targetMemberName = memRes.rows[0].name;
        }

        const contactsRes = await client.query(
          `SELECT id, owner_id
           FROM orca.contacts
           WHERE id = ANY($1::uuid[]) AND event_id = $2 AND personal_data_deleted_at IS NULL
           FOR UPDATE`,
          [uniqueIds, req.event.id]
        );
        if (contactsRes.rows.length !== uniqueIds.length) {
          throw new AppError(404, "CONTACT_NOT_FOUND", "One or more selected participants were not found in this event");
        }

        await client.query(
          `UPDATE orca.contacts
           SET owner_id = $1,
               allocated_at = CASE WHEN $1::uuid IS NULL THEN NULL ELSE now() END,
               allocated_by = $2
           WHERE id = ANY($3::uuid[]) AND event_id = $4`,
          [volunteerId, req.user.id, uniqueIds, req.event.id]
        );

        const method = volunteerId ? "manual" : "unassigned";
        for (const c of contactsRes.rows) {
          if (c.owner_id !== volunteerId) {
            await client.query(
              `INSERT INTO orca.participant_allocations
                 (event_id, contact_id, previous_owner_id, new_owner_id, allocated_by, method)
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [req.event.id, c.id, c.owner_id, volunteerId, req.user.id, method]
            );
          }
        }

        await client.query(
          `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, 'allocation', $4)`,
          [
            req.event.id,
            req.user.id,
            req.user.name,
            volunteerId
              ? `Assigned ${contactsRes.rows.length} participant(s) to ${targetMemberName}`
              : `Unassigned ${contactsRes.rows.length} participant(s)`,
          ]
        );

        return {
          updatedCount: contactsRes.rows.length,
          volunteerId,
          volunteerName: targetMemberName,
        };
      });

      return res.status(200).json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/contacts/auto-allocate
 * Head/Coordinator only: Balanced automatic distribution across selected (or all event) volunteers.
 */
router.post(
  "/contacts/auto-allocate",
  requireAuth,
  requireEvent,
  requireRole("coordinator"),
  validate({ body: autoAllocateSchema }),
  async (req, res, next) => {
    try {
      const { volunteerIds, contactIds, scope } = req.body;

      const result = await db.withTransaction(async (client) => {
        let volRows;
        if (volunteerIds && volunteerIds.length > 0) {
          const uniqueVols = Array.from(new Set(volunteerIds));
          const vRes = await client.query(
            `SELECT u.id, u.name
             FROM orca.users u
             LEFT JOIN orca.event_members em ON em.user_id = u.id AND em.event_id = $2
             WHERE u.id = ANY($1::uuid[]) AND u.is_active = true
               AND (em.event_id = $2 OR u.role IN ('head', 'coordinator'))
             ORDER BY u.name ASC`,
            [uniqueVols, req.event.id]
          );
          if (vRes.rows.length !== uniqueVols.length) {
            throw new AppError(400, "INVALID_VOLUNTEER", "One or more selected volunteers are not active members of this event");
          }
          volRows = vRes.rows;
        } else {
          const vRes = await client.query(
            `SELECT u.id, u.name
             FROM orca.event_members em
             JOIN orca.users u ON u.id = em.user_id AND u.is_active = true
             WHERE em.event_id = $1 AND em.role = 'volunteer'
             ORDER BY u.name ASC`,
            [req.event.id]
          );
          volRows = vRes.rows;
        }

        if (volRows.length === 0) {
          throw new AppError(400, "NO_VOLUNTEERS_AVAILABLE", "No active volunteers found for automatic allocation");
        }

        // Load and lock target participants
        let contactsQuery = `
          SELECT id, owner_id
          FROM orca.contacts
          WHERE event_id = $1 AND personal_data_deleted_at IS NULL
        `;
        const queryParams = [req.event.id];
        if (contactIds && contactIds.length > 0) {
          queryParams.push(Array.from(new Set(contactIds)));
          contactsQuery += ` AND id = ANY($${queryParams.length}::uuid[])`;
        } else if (scope === "unassigned") {
          contactsQuery += " AND owner_id IS NULL";
        }
        contactsQuery += " ORDER BY created_at ASC, id ASC FOR UPDATE";

        const targetsRes = await client.query(contactsQuery, queryParams);
        const targets = targetsRes.rows;
        if (targets.length === 0) {
          return {
            assignedCount: 0,
            allocatedCount: 0,
            distribution: volRows.map((v) => ({
              volunteerId: v.id,
              name: v.name,
              newlyAssigned: 0,
              totalAssigned: 0,
            })),
          };
        }

        // Initialize current load counts per volunteer
        const targetIdSet = new Set(targets.map((t) => t.id));
        const loadRes = await client.query(
          `SELECT owner_id, COUNT(*)::int AS cnt
           FROM orca.contacts
           WHERE event_id = $1
             AND personal_data_deleted_at IS NULL
             AND owner_id = ANY($2::uuid[])
             AND NOT (id = ANY($3::uuid[]))
           GROUP BY owner_id`,
          [req.event.id, volRows.map((v) => v.id), Array.from(targetIdSet)]
        );
        const loadMap = new Map(volRows.map((v) => [v.id, 0]));
        for (const row of loadRes.rows) {
          loadMap.set(row.owner_id, row.cnt);
        }
        const newlyAssignedMap = new Map(volRows.map((v) => [v.id, 0]));

        // Balanced least-loaded assignment (ties broken deterministically by volunteer order)
        for (const contact of targets) {
          let chosenVol = volRows[0];
          let minLoad = loadMap.get(chosenVol.id);
          for (const vol of volRows) {
            const load = loadMap.get(vol.id);
            if (load < minLoad) {
              minLoad = load;
              chosenVol = vol;
            }
          }

          loadMap.set(chosenVol.id, minLoad + 1);
          newlyAssignedMap.set(chosenVol.id, newlyAssignedMap.get(chosenVol.id) + 1);

          await client.query(
            `UPDATE orca.contacts
             SET owner_id = $1, allocated_at = now(), allocated_by = $2
             WHERE id = $3`,
            [chosenVol.id, req.user.id, contact.id]
          );

          if (contact.owner_id !== chosenVol.id) {
            await client.query(
              `INSERT INTO orca.participant_allocations
                 (event_id, contact_id, previous_owner_id, new_owner_id, allocated_by, method)
               VALUES ($1, $2, $3, $4, $5, 'auto_balanced')`,
              [req.event.id, contact.id, contact.owner_id, chosenVol.id, req.user.id]
            );
          }
        }

        await client.query(
          `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, 'allocation', $4)`,
          [
            req.event.id,
            req.user.id,
            req.user.name,
            `Auto-allocated ${targets.length} participant(s) across ${volRows.length} volunteer(s)`,
          ]
        );

        return {
          assignedCount: targets.length,
          allocatedCount: targets.length,
          distribution: volRows.map((v) => ({
            volunteerId: v.id,
            name: v.name,
            newlyAssigned: newlyAssignedMap.get(v.id),
            totalAssigned: loadMap.get(v.id),
          })),
        };
      });

      return res.status(200).json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * PATCH /api/contacts/:id/status
 * Updates event-specific participant response_status (and optional notes).
 * Volunteers can only update participants assigned to them; Heads/Coordinators can update any.
 */
router.patch(
  "/contacts/:id/status",
  requireAuth,
  requireEvent,
  validate({ body: updateStatusSchema }),
  async (req, res, next) => {
    try {
      const contactId = req.params.id;
      const { status, notes } = req.body;

      const contact = await loadAccessibleContact(
        db,
        contactId,
        req.event.id,
        req.user.id,
        req.event.isAdmin
      );

      if (contact.is_opted_out && status !== "NOT_INTERESTED") {
        throw new AppError(400, "OPTED_OUT_CONTACT", "Reverse opt-out before changing this participant's status");
      }

      const mappedIntent = STATUS_TO_INTENT[status];
      const prevStatus = contact.response_status || "NOT_CONTACTED";
      const actorRole = String(req.event.role || req.user.role || "member").toUpperCase();

      await db.withTransaction(async (client) => {
        await client.query(
          `UPDATE orca.contacts
           SET response_status = $1::orca.participant_status,
               intent = $2::orca.intent,
               intent_source = CASE WHEN $2::orca.intent IS NOT NULL THEN 'manual'::orca.intent_source ELSE NULL END,
               intent_confidence = CASE WHEN $2::orca.intent IS NOT NULL THEN 100 ELSE NULL END,
               notes = COALESCE($3, notes)
           WHERE id = $4`,
          [status, mappedIntent, notes !== undefined ? notes : null, contactId]
        );

        await client.query(
          `UPDATE orca.reply_classifications rc
           SET review_status = 'resolved', resolved_by = $2, resolved_at = now(),
               resolution_note = COALESCE(resolution_note, 'Resolved via status update')
           FROM orca.inbound_replies ir
           WHERE rc.reply_id = ir.id AND ir.contact_id = $1 AND rc.review_status = 'pending'`,
          [contactId, req.user.id]
        );

        await client.query(
          `INSERT INTO orca.activity_log (event_id, contact_id, actor_id, actor_label, kind, event_type, detail)
           VALUES ($1, $2, $3, $4, 'status', 'Status Changed', $5)`,
          [
            req.event.id,
            contactId,
            req.user.id,
            `${req.user.name} (${actorRole})`,
            `${contact.name}${contact.phone ? ` (${contact.phone})` : ""}: ${prevStatus} -> ${status}${notes ? ` · Note: ${notes}` : ""}`,
          ]
        );
      });

      return res.status(200).json({
        ok: true,
        contactId,
        responseStatus: status,
        intent: mappedIntent,
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * PATCH /api/contacts/:id/exclude
 */
router.patch(
  "/contacts/:id/exclude",
  requireAuth,
  requireEvent,
  validate({ body: excludeSchema }),
  async (req, res, next) => {
    try {
      const contactId = req.params.id;
      const { isExcluded } = req.body;
      const contact = await loadAccessibleContact(db, contactId, req.event.id, req.user.id, req.event.isAdmin);

      await db.withTransaction(async (client) => {
        await client.query("UPDATE orca.contacts SET is_excluded = $1 WHERE id = $2", [isExcluded, contactId]);
        await client.query(
          `INSERT INTO orca.activity_log (event_id, contact_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, $4, 'exclude', $5)`,
          [
            req.event.id,
            contactId,
            req.user.id,
            req.user.name,
            isExcluded ? `Excluded ${contact.name} from campaigns` : `Included ${contact.name} in campaigns`,
          ]
        );
      });

      return res.status(200).json({ ok: true, contactId, isExcluded });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * PATCH /api/contacts/bulk-exclude
 */
router.patch(
  "/contacts/bulk-exclude",
  requireAuth,
  requireEvent,
  validate({ body: bulkExcludeSchema }),
  async (req, res, next) => {
    try {
      const { contactIds, isExcluded } = req.body;
      const isAdmin = req.event.isAdmin;

      const queryStr = isAdmin
        ? "UPDATE orca.contacts SET is_excluded = $1 WHERE id = ANY($2) AND event_id = $3 AND personal_data_deleted_at IS NULL RETURNING id"
        : "UPDATE orca.contacts SET is_excluded = $1 WHERE id = ANY($2) AND event_id = $3 AND owner_id = $4 AND personal_data_deleted_at IS NULL RETURNING id";
      const params = isAdmin ? [isExcluded, contactIds, req.event.id] : [isExcluded, contactIds, req.event.id, req.user.id];

      const updateRes = await db.withTransaction(async (client) => {
        const r = await client.query(queryStr, params);
        if (r.rowCount > 0) {
          await client.query(
            `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
             VALUES ($1, $2, $3, 'exclude', $4)`,
            [
              req.event.id,
              req.user.id,
              req.user.name,
              isExcluded ? `Excluded ${r.rowCount} people from campaigns` : `Included ${r.rowCount} people in campaigns`,
            ]
          );
        }
        return r;
      });

      return res.status(200).json({ ok: true, updatedCount: updateRes.rowCount, isExcluded });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/contacts/:id/opt-out
 */
router.post("/contacts/:id/opt-out", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const contactId = req.params.id;
    const contact = await loadAccessibleContact(db, contactId, req.event.id, req.user.id, req.event.isAdmin);

    if (contact.is_opted_out) {
      return res.status(200).json({ ok: true, contactId, message: "Contact is already opted out" });
    }

    await db.withTransaction(async (client) => {
      await client.query(
        `UPDATE orca.contacts
         SET is_opted_out = true, intent = NULL, intent_confidence = NULL, intent_source = NULL,
             response_status = 'NOT_INTERESTED'
         WHERE id = $1`,
        [contactId]
      );

      await client.query(
        `INSERT INTO orca.do_not_contact (event_id, contact_id, phone_hash, email_hash, reason)
         VALUES ($1, $2,
                 CASE WHEN $3::text IS NOT NULL THEN digest($3, 'sha256') END,
                 CASE WHEN $4::text IS NOT NULL THEN digest(lower($4), 'sha256') END,
                 'Opted out by hand')
         ON CONFLICT DO NOTHING`,
        [req.event.id, contactId, contact.phone, contact.email]
      );

      await client.query(
        `INSERT INTO orca.activity_log (event_id, contact_id, actor_id, actor_label, kind, detail)
         VALUES ($1, $2, $3, $4, 'opt_out', $5)`,
        [req.event.id, contactId, req.user.id, req.user.name, `${contact.name} opted out by hand`]
      );
    });

    return res.status(200).json({ ok: true, contactId, isOptedOut: true });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/contacts/:id/reverse-opt-out
 */
router.post(
  "/contacts/:id/reverse-opt-out",
  requireAuth,
  requireEvent,
  validate({ body: reverseOptSchema }),
  async (req, res, next) => {
    try {
      const contactId = req.params.id;
      const { reason } = req.body;
      await loadAccessibleContact(db, contactId, req.event.id, req.user.id, req.event.isAdmin);

      await db.withTransaction(async (client) => {
        await client.query("SELECT orca.reverse_opt_out($1, $2, $3)", [contactId, req.user.id, reason]);
        await client.query(
          "UPDATE orca.contacts SET response_status = 'NEED_TIME_TO_DECIDE' WHERE id = $1",
          [contactId]
        );
      });

      return res.status(200).json({ ok: true, contactId, message: "Opt-out reversed successfully" });
    } catch (err) {
      if (err.message && err.message.includes("not opted out")) {
        return next(new AppError(400, "NOT_OPTED_OUT", err.message));
      }
      next(err);
    }
  }
);

/**
 * GET /api/contacts/export
 */
router.get("/contacts/export", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const isAdmin = req.event.isAdmin;
    const contactIds = req.query.ids ? String(req.query.ids).split(",") : null;
    const tab = req.query.tab ? String(req.query.tab).trim().toLowerCase() : "";
    const ownerFilter = req.query.ownerFilter ? String(req.query.ownerFilter).trim() : "";
    const search = req.query.q ? String(req.query.q).trim().toLowerCase() : "";

    let queryStr = `
      SELECT c.name, c.college, c.phone, c.email, cr.reach, c.intent, c.response_status,
             c.contact_category, c.is_opted_out, c.is_excluded,
             c.created_at, c.updated_at, c.surely_accepted_at,
             COALESCE(u.name, 'Unassigned') AS owner_name
      FROM orca.contacts c
      JOIN orca.contact_reach cr ON cr.contact_id = c.id
      LEFT JOIN orca.users u ON u.id = c.owner_id
      WHERE c.event_id = $1 AND c.personal_data_deleted_at IS NULL
    `;
    const params = [req.event.id];

    if (!isAdmin) {
      params.push(req.user.id);
      queryStr += ` AND c.owner_id = $${params.length}`;
    }

    if (contactIds && contactIds.length > 0) {
      params.push(contactIds);
      queryStr += ` AND c.id = ANY($${params.length})`;
    }

    if (tab) {
      queryStr += ` AND c.is_excluded = FALSE`;
      if (tab === "interested") {
        queryStr += ` AND c.is_opted_out = FALSE AND c.response_status = 'INTERESTED'`;
      } else if (tab === "surely_accepted") {
        queryStr += ` AND c.is_opted_out = FALSE AND c.contact_category = 'SURELY_ACCEPTED'`;
      } else if (tab === "need_time") {
        queryStr += ` AND c.is_opted_out = FALSE AND c.response_status = 'NEED_TIME_TO_DECIDE'`;
      } else if (tab === "pending") {
        queryStr += ` AND c.is_opted_out = FALSE AND c.response_status = 'PENDING'`;
      } else if (tab === "not_contacted") {
        queryStr += ` AND c.is_opted_out = FALSE AND c.response_status = 'NOT_CONTACTED'`;
      } else if (tab === "not_interested") {
        queryStr += ` AND c.is_opted_out = FALSE AND c.response_status = 'NOT_INTERESTED'`;
      } else if (tab === "opted_out") {
        queryStr += ` AND c.is_opted_out = TRUE`;
      } else if (tab === "unassigned") {
        queryStr += ` AND c.owner_id IS NULL`;
      }
    }

    if (isAdmin && ownerFilter && ownerFilter !== "all") {
      if (ownerFilter === "unassigned") {
        queryStr += ` AND c.owner_id IS NULL`;
      } else if (UUID_REGEX.test(ownerFilter)) {
        params.push(ownerFilter);
        queryStr += ` AND c.owner_id = $${params.length}`;
      }
    }

    if (search) {
      params.push(`%${search}%`);
      const p = `$${params.length}`;
      queryStr += ` AND (LOWER(COALESCE(c.name, '')) LIKE ${p} OR LOWER(COALESCE(c.college, '')) LIKE ${p} OR LOWER(COALESCE(c.phone, '')) LIKE ${p} OR LOWER(COALESCE(c.email, '')) LIKE ${p})`;
    }

    queryStr += " ORDER BY c.created_at ASC";

    const { rows } = await db.query(queryStr, params);

    const reachMap = {
      both: "WhatsApp + Email",
      whatsapp_only: "WhatsApp only",
      email_only: "Email only",
      none: "No channel",
    };

    const csvCell = (value) => {
      let text = String(value ?? "");
      if (/^[\s\u0000-\u001f]*[=+\-@]/.test(text)) text = `'${text}`;
      return `"${text.replace(/"/g, '""')}"`;
    };
    let csv = "Name,Phone,Email,College,Contact Category,Response Status,Assigned Volunteer,Reach,Excluded,Created At,Updated At\n";
    for (const r of rows) {
      const statusLabel = r.is_opted_out ? "OPTED_OUT" : r.response_status || "NOT_CONTACTED";
      const reachText = reachMap[r.reach] || "No channel";
      csv += [
        r.name,
        r.phone,
        r.email,
        r.college,
        r.contact_category || "NO_REPLY",
        statusLabel,
        r.owner_name,
        reachText,
        r.is_excluded ? "yes" : "no",
        r.created_at ? new Date(r.created_at).toISOString() : "",
        r.updated_at ? new Date(r.updated_at).toISOString() : "",
      ]
        .map(csvCell)
        .join(",") + "\n";
    }

    await db.query(
      `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
       VALUES ($1, $2, $3, 'export', $4)`,
      [req.event.id, req.user.id, req.user.name, `Exported ${rows.length} contacts to CSV${tab ? ` (${tab})` : ""}`]
    );

    const tabFileMap = {
      all: "ORCA_All_Participants.csv",
      interested: "ORCA_Interested.csv",
      surely_accepted: "ORCA_Surely_Accepted.csv",
      need_time: "ORCA_Need_Time.csv",
      pending: "ORCA_Pending.csv",
      not_contacted: "ORCA_Not_Contacted.csv",
      not_interested: "ORCA_Not_Interested.csv",
      opted_out: "ORCA_Opted_Out.csv",
      unassigned: "ORCA_Unassigned.csv",
    };
    const filename = tabFileMap[tab] || "ORCA_Contacts.csv";

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.status(200).send(csv);
    res.setHeader("Content-Disposition", 'attachment; filename="orca_contacts.csv"');
    return res.status(200).send(csv);
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/contacts/:id/personal-data
 */
router.delete(
  "/contacts/:id/personal-data",
  requireAuth,
  requireEvent,
  requireRole("coordinator"),
  async (req, res, next) => {
    try {
      const contactId = req.params.id;
      const contactRes = await db.query(
        "SELECT id FROM orca.contacts WHERE id = $1 AND event_id = $2",
        [contactId, req.event.id]
      );
      if (contactRes.rows.length === 0) {
        throw new AppError(404, "CONTACT_NOT_FOUND", "Contact not found");
      }

      await db.withTransaction(async (client) => {
        await client.query("SELECT orca.delete_contact_personal_data($1, $2)", [contactId, req.user.id]);
      });

      return res.status(200).json({ ok: true, contactId, message: "Personal data deleted" });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/contacts
 */
router.post(
  "/contacts",
  requireAuth,
  requireEvent,
  validate({ body: addContactSchema }),
  async (req, res, next) => {
    try {
      const { name, college, notes, responseStatus } = req.body;
      const rawPhone = req.body.phone?.trim();
      const rawEmail = req.body.email?.trim();

      const phone = normalizePhone(rawPhone);
      const email = rawEmail || null;

      if (phone && !/^\+[1-9][0-9]{7,14}$/.test(phone)) {
        throw new AppError(400, "INVALID_PHONE", "Phone number must be valid 10 digits or E.164");
      }
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new AppError(400, "INVALID_EMAIL", "Invalid email address format");
      }

      let assignedOwnerId = req.user.id;
      if (req.event.isAdmin && req.body.ownerId !== undefined) {
        assignedOwnerId = req.body.ownerId; // allows null (unassigned) or specific volunteer UUID
      }

      const initialStatus = responseStatus || "NOT_CONTACTED";
      const mappedIntent = STATUS_TO_INTENT[initialStatus];

      const created = await db.withTransaction(async (client) => {
        if (assignedOwnerId) {
          const ownerChk = await client.query(
            `SELECT 1 FROM orca.users u
             LEFT JOIN orca.event_members em ON em.user_id = u.id AND em.event_id = $2
             WHERE u.id = $1 AND u.is_active = true
               AND (em.event_id = $2 OR u.role IN ('head', 'coordinator'))`,
            [assignedOwnerId, req.event.id]
          );
          if (ownerChk.rows.length === 0) {
            throw new AppError(400, "INVALID_VOLUNTEER", "Assigned volunteer is not a member of this event");
          }
        }

        const insRes = await client.query(
          `INSERT INTO orca.contacts
             (event_id, owner_id, name, college, phone, email, response_status, intent, notes, allocated_at, allocated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7::orca.participant_status, $8::orca.intent, $9,
                   CASE WHEN $2::uuid IS NOT NULL THEN now() ELSE NULL END,
                   CASE WHEN $2::uuid IS NOT NULL THEN $10::uuid ELSE NULL END)
           RETURNING id, owner_id, name, college, phone, email, intent, response_status, notes, is_opted_out, is_excluded, created_at`,
          [
            req.event.id,
            assignedOwnerId,
            name,
            college || null,
            phone || null,
            email || null,
            initialStatus,
            mappedIntent,
            notes || null,
            req.user.id,
          ]
        );
        const contact = insRes.rows[0];

        await client.query(
          `INSERT INTO orca.activity_log (event_id, contact_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, $4, 'status', $5)`,
          [req.event.id, contact.id, req.user.id, req.user.name, `Added contact “${name}”`]
        );

        return contact;
      });

      const reach = created.phone && created.email ? "both" : created.phone ? "whatsapp" : created.email ? "email" : "none";

      return res.status(201).json({
        contact: {
          ...created,
          reach,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * DELETE /api/contacts/:id
 */
router.delete("/contacts/:id", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const contactId = req.params.id;
    const contact = await loadAccessibleContact(db, contactId, req.event.id, req.user.id, req.event.isAdmin);

    await db.withTransaction(async (client) => {
      await client.query("DELETE FROM orca.contacts WHERE id = $1", [contactId]);
      await client.query(
        `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
         VALUES ($1, $2, $3, 'status', $4)`,
        [req.event.id, req.user.id, req.user.name, `Contact “${contact.name}” deleted by ${req.user.name}`]
      );
    });

    return res.status(200).json({ ok: true, id: contactId, name: contact.name });
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /api/contacts/:id/category
 * Human-only participant category assignment (including SURELY_ACCEPTED).
 * AI classification never calls this endpoint and cannot assign SURELY_ACCEPTED.
 */
router.patch(
  "/contacts/:id/category",
  requireAuth,
  requireEvent,
  validate({
    body: z.object({
      category: z.enum(["INTERESTED", "NOT_INTERESTED", "NO_REPLY", "UNDECIDED", "SURELY_ACCEPTED"]),
    }),
  }),
  async (req, res, next) => {
    try {
      const contactId = req.params.id;
      if (!UUID_REGEX.test(contactId)) {
        throw new AppError(404, "CONTACT_NOT_FOUND", "Contact not found");
      }
      const { category } = req.body;
      const isCoord = req.event.isAdmin;

      const updated = await db.withTransaction(async (client) => {
        const curRes = await client.query(
          `SELECT id, name, owner_id, contact_category
           FROM orca.contacts
           WHERE id = $1 AND event_id = $2`,
          [contactId, req.event.id]
        );
        if (curRes.rows.length === 0) {
          throw new AppError(404, "CONTACT_NOT_FOUND", "Contact not found");
        }
        const contact = curRes.rows[0];
        if (!isCoord && contact.owner_id !== req.user.id) {
          throw new AppError(403, "FORBIDDEN", "You can only categorize your own assigned contacts");
        }

        const isSurely = category === "SURELY_ACCEPTED";
        const updRes = await client.query(
          `UPDATE orca.contacts
           SET contact_category = $1,
               surely_accepted_by = CASE WHEN $2::boolean THEN $3::uuid ELSE NULL END,
               surely_accepted_at = CASE WHEN $2::boolean THEN NOW() ELSE NULL END,
               updated_at = NOW()
           WHERE id = $4 AND event_id = $5
           RETURNING id, name, contact_category, surely_accepted_by, surely_accepted_at, updated_at`,
          [category, isSurely, req.user.id, contactId, req.event.id]
        );
        if (updRes.rows.length === 0) {
          throw new AppError(404, "CONTACT_NOT_FOUND", "Contact not found or not updated");
        }
        if (updRes.rows[0].contact_category !== category) {
          console.error(
            `[ORCA] Category update mismatch for contact ${contactId} in event ${req.event.id}: expected ${category}, got ${updRes.rows[0].contact_category}`
          );
          throw new AppError(
            500,
            "CATEGORY_UPDATE_OVERWRITTEN",
            "Category update did not persist in database; ensure migration 12_surely_accepted_category.sql is applied."
          );
        }

        await client.query(
          `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, 'status', $4)`,
          [
            req.event.id,
            req.user.id,
            req.user.name,
            `Set category of “${contact.name}” to ${category} (previous: ${contact.contact_category || "none"})`,
          ]
        );

        return {
          row: updRes.rows[0],
          wasSurely: contact.contact_category === "SURELY_ACCEPTED",
          isSurely,
        };
      });

      if (updated.isSurely || updated.wasSurely) {
        const { syncSureTabForEvent } = require("../services/aiWhatsappBot");
        syncSureTabForEvent({ eventId: req.event.id }).catch((err) => {
          console.error("[ORCA] Sure tab sync failed:", err.message);
        });
      }

      return res.status(200).json({ ok: true, contact: updated.row });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/contacts/bulk-delete
 * Deletes selected contacts from the database (event-scoped, respecting owner/admin permissions).
 */
router.post(
  "/contacts/bulk-delete",
  requireAuth,
  requireEvent,
  validate({
    body: z.object({
      contactIds: z.array(z.string().uuid("Invalid contact ID")).min(1, "Select at least one contact"),
    }),
  }),
  async (req, res, next) => {
    try {
      const { contactIds } = req.body;
      const isCoord = req.event.isAdmin;

      const result = await db.withTransaction(async (client) => {
        const delRes = isCoord
          ? await client.query(
              `DELETE FROM orca.contacts
               WHERE id = ANY($1::uuid[]) AND event_id = $2
               RETURNING id, contact_category`,
              [contactIds, req.event.id]
            )
          : await client.query(
              `DELETE FROM orca.contacts
               WHERE id = ANY($1::uuid[]) AND event_id = $2 AND owner_id = $3
               RETURNING id, contact_category`,
              [contactIds, req.event.id, req.user.id]
            );

        if (delRes.rows.length > 0) {
          await client.query(
            `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
             VALUES ($1, $2, $3, 'status', $4)`,
            [
              req.event.id,
              req.user.id,
              req.user.name,
              `Deleted ${delRes.rows.length} selected contact(s) by ${req.user.name}`,
            ]
          );
        }

        return {
          deletedCount: delRes.rows.length,
          hadSurely: delRes.rows.some((r) => r.contact_category === "SURELY_ACCEPTED"),
        };
      });

      if (result.hadSurely) {
        const { syncSureTabForEvent } = require("../services/aiWhatsappBot");
        syncSureTabForEvent({ eventId: req.event.id }).catch((err) => {
          console.error("[ORCA] Sure tab sync after bulk delete failed:", err.message);
        });
      }

      return res.status(200).json({ ok: true, deletedCount: result.deletedCount });
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
