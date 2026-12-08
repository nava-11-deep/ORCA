/**
 * ORCA | Events Management Routes
 *
 * Heads and Coordinators share identical, full access across all events.
 * Volunteers see only events they are assigned to, with metrics scoped to their contacts.
 */
const express = require("express");
const { z } = require("zod");
const router = express.Router();

const db = require("../db");
const { syncSureTabForEvent, processOfflineBacklogForEvent } = require("../services/aiWhatsappBot");
const { AppError } = require("../middleware/errors");
const { validate } = require("../middleware/validate");
const { requireAuth, isAdminRole } = require("../middleware/auth");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const createEventSchema = z.object({
  name: z.string().trim().min(1, "Event name is required"),
  eventDate: z.string().optional().nullable(),
  event_date: z.string().optional().nullable(),
  registrationLink: z.string().optional().nullable(),
  registration_link: z.string().optional().nullable(),
  testMode: z.boolean().optional(),
  test_mode: z.boolean().optional(),
  quietHoursStart: z.string().optional(),
  quiet_hours_start: z.string().optional(),
  quietHoursEnd: z.string().optional(),
  quiet_hours_end: z.string().optional(),
  description: z.string().optional().nullable(),
});

const updateEventSchema = z.object({
  name: z.string().trim().min(1).optional(),
  eventDate: z.string().optional().nullable(),
  event_date: z.string().optional().nullable(),
  registrationLink: z.string().optional().nullable(),
  registration_link: z.string().optional().nullable(),
  testMode: z.boolean().optional(),
  test_mode: z.boolean().optional(),
  quietHoursStart: z.string().optional(),
  quiet_hours_start: z.string().optional(),
  quietHoursEnd: z.string().optional(),
  quiet_hours_end: z.string().optional(),
  autoReplyEnabled: z.boolean().optional(),
  auto_reply_enabled: z.boolean().optional(),
  description: z.string().optional().nullable(),
});

async function userHasAdminAccess(user, eventId = null) {
  if (isAdminRole(user.role)) return true;
  if (eventId) {
    const res = await db.query(
      "SELECT 1 FROM orca.event_members WHERE event_id = $1 AND user_id = $2 AND role IN ('head', 'coordinator') LIMIT 1",
      [eventId, user.id]
    );
    return res.rows.length > 0;
  }
  const res = await db.query(
    "SELECT 1 FROM orca.event_members WHERE user_id = $1 AND role IN ('head', 'coordinator') LIMIT 1",
    [user.id]
  );
  return res.rows.length > 0;
}

/**
 * GET /api/events
 * Returns events accessible to the authenticated user with aggregate metrics.
 */
router.get("/events", requireAuth, async (req, res, next) => {
  try {
    const isAdminAnywhere = await userHasAdminAccess(req.user);

    let query;
    let params;

    if (isAdminAnywhere) {
      query = `
        SELECT e.id, e.name, e.event_date, e.registration_link, e.quiet_hours_start, e.quiet_hours_end,
               e.test_mode, e.auto_reply_enabled, e.closed_at, e.created_at,
               e.rulebook_pdf_url, e.rulebook_pdf_filename, e.rulebook_pdf_updated_at,
               COALESCE(em.role, $2::orca.user_role) AS role,
               COUNT(DISTINCT c.id) FILTER (WHERE c.personal_data_deleted_at IS NULL)::int AS contacts_count,
               COUNT(DISTINCT r.id)::int AS replied_count,
               COUNT(DISTINCT camp.id)::int AS campaigns_count
        FROM orca.events e
        LEFT JOIN orca.event_members em ON em.event_id = e.id AND em.user_id = $1
        LEFT JOIN orca.contacts c ON c.event_id = e.id
        LEFT JOIN orca.inbound_replies r ON r.event_id = e.id
        LEFT JOIN orca.campaigns camp ON camp.event_id = e.id
        WHERE (em.user_id = $1 OR $3::boolean = true)
        GROUP BY e.id, em.role
        ORDER BY e.created_at ASC
      `;
      params = [req.user.id, isAdminRole(req.user.role) ? req.user.role : "coordinator", isAdminRole(req.user.role)];
    } else {
      query = `
        SELECT e.id, e.name, e.event_date, e.registration_link, e.quiet_hours_start, e.quiet_hours_end,
               e.test_mode, e.auto_reply_enabled, e.closed_at, e.created_at,
               e.rulebook_pdf_url, e.rulebook_pdf_filename, e.rulebook_pdf_updated_at,
               em.role,
               COUNT(DISTINCT c.id) FILTER (WHERE c.personal_data_deleted_at IS NULL AND c.owner_id = $1)::int AS contacts_count,
               COUNT(DISTINCT r.id) FILTER (WHERE c.owner_id = $1)::int AS replied_count,
               COUNT(DISTINCT camp.id) FILTER (WHERE camp.created_by = $1)::int AS campaigns_count
        FROM orca.event_members em
        JOIN orca.events e ON e.id = em.event_id
        LEFT JOIN orca.contacts c ON c.event_id = e.id
        LEFT JOIN orca.inbound_replies r ON r.event_id = e.id AND r.contact_id = c.id
        LEFT JOIN orca.campaigns camp ON camp.event_id = e.id
        WHERE em.user_id = $1
        GROUP BY e.id, em.role
        ORDER BY e.created_at ASC
      `;
      params = [req.user.id];
    }

    const { rows } = await db.query(query, params);

    return res.status(200).json({
      events: rows.map((ev) => ({
        id: ev.id,
        name: ev.name,
        role: isAdminRole(req.user.role) ? req.user.role : ev.role,
        eventDate: ev.event_date,
        event_date: ev.event_date,
        registrationLink: ev.registration_link,
        registration_link: ev.registration_link,
        quietHoursStart: ev.quiet_hours_start,
        quiet_hours_start: ev.quiet_hours_start,
        quietHoursEnd: ev.quiet_hours_end,
        quiet_hours_end: ev.quiet_hours_end,
        testMode: ev.test_mode,
        test_mode: ev.test_mode,
        autoReplyEnabled: ev.auto_reply_enabled,
        auto_reply_enabled: ev.auto_reply_enabled,
        rulebook_pdf_url: ev.rulebook_pdf_url || null,
        rulebook_pdf_filename: ev.rulebook_pdf_filename || null,
        rulebook_pdf_updated_at: ev.rulebook_pdf_updated_at || null,
        isClosed: ev.closed_at !== null,
        status: ev.closed_at !== null ? "Archived" : "Active",
        contactsCount: ev.contacts_count,
        contacts_count: ev.contacts_count,
        repliedCount: ev.replied_count,
        replied_count: ev.replied_count,
        campaignsCount: ev.campaigns_count,
        campaigns_count: ev.campaigns_count,
        createdAt: ev.created_at,
      })),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/events
 * Head or Coordinator creates a new event.
 */
router.post("/events", requireAuth, validate({ body: createEventSchema }), async (req, res, next) => {
  try {
    const allowed = await userHasAdminAccess(req.user);
    if (!allowed) {
      const anyMembers = await db.query("SELECT 1 FROM orca.event_members LIMIT 1");
      if (anyMembers.rows.length > 0) {
        throw new AppError(403, "FORBIDDEN", "Only Heads or Coordinators can create events");
      }
    }

    const name = req.body.name;
    const eventDate = req.body.eventDate ?? req.body.event_date ?? null;
    const registrationLink = req.body.registrationLink ?? req.body.registration_link ?? null;
    const testMode = req.body.testMode ?? req.body.test_mode ?? true;
    const quietStart = req.body.quietHoursStart ?? req.body.quiet_hours_start ?? "21:00";
    const quietEnd = req.body.quietHoursEnd ?? req.body.quiet_hours_end ?? "08:00";
    const creatorRole = isAdminRole(req.user.role) ? req.user.role : "coordinator";

    const newEvent = await db.withTransaction(async (client) => {
      const insEvent = await client.query(
        `INSERT INTO orca.events (name, event_date, registration_link, test_mode, quiet_hours_start, quiet_hours_end)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, name, event_date, registration_link, test_mode, quiet_hours_start, quiet_hours_end, closed_at, created_at`,
        [name, eventDate, registrationLink, testMode, quietStart, quietEnd]
      );
      const ev = insEvent.rows[0];

      await client.query(
        `INSERT INTO orca.event_members (event_id, user_id, role)
         VALUES ($1, $2, $3::orca.user_role)
         ON CONFLICT (event_id, user_id) DO NOTHING`,
        [ev.id, req.user.id, creatorRole]
      );

      await client.query(
        `INSERT INTO orca.groups (event_id, name, kind, rule_key)
         VALUES
           ($1, 'All contacts', 'smart', 'all'),
           ($1, 'Interested participants', 'smart', 'interested'),
           ($1, 'Not replied yet', 'smart', 'not_replied')
         ON CONFLICT DO NOTHING`,
        [ev.id]
      );

      await client.query(
        `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
         VALUES ($1, $2, $3, 'status', $4)`,
        [ev.id, req.user.id, req.user.name, `Created event “${name}”`]
      );

      return ev;
    });

    // Requirement 7: Automatically create "<EventName> Sure" tab in Google Sheets (non-blocking)
    syncSureTabForEvent({ eventId: newEvent.id, eventName: newEvent.name }).catch((err) => {
      console.error("[ORCA] Auto-create Sure tab in Google Sheets failed:", err.message);
    });

    return res.status(201).json({
      event: {
        id: newEvent.id,
        name: newEvent.name,
        role: creatorRole,
        eventDate: newEvent.event_date,
        event_date: newEvent.event_date,
        registrationLink: newEvent.registration_link,
        registration_link: newEvent.registration_link,
        testMode: newEvent.test_mode,
        test_mode: newEvent.test_mode,
        quietHoursStart: newEvent.quiet_hours_start,
        quiet_hours_start: newEvent.quiet_hours_start,
        quietHoursEnd: newEvent.quiet_hours_end,
        quiet_hours_end: newEvent.quiet_hours_end,
        isClosed: false,
        status: "Active",
        contactsCount: 0,
        contacts_count: 0,
        repliedCount: 0,
        replied_count: 0,
        campaignsCount: 0,
        campaigns_count: 0,
        createdAt: newEvent.created_at,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /api/events/:id
 * Head or Coordinator updates event settings or details.
 */
router.patch("/events/:id", requireAuth, validate({ body: updateEventSchema }), async (req, res, next) => {
  try {
    const eventId = req.params.id;
    if (!UUID_REGEX.test(eventId)) {
      return next();
    }

    const allowed = await userHasAdminAccess(req.user, eventId);
    if (!allowed) {
      throw new AppError(403, "FORBIDDEN", "Only Heads or Coordinators can update event settings");
    }

    const {
      name,
      eventDate,
      event_date,
      registrationLink,
      registration_link,
      testMode,
      test_mode,
      quietHoursStart,
      quiet_hours_start,
      quietHoursEnd,
      quiet_hours_end,
      autoReplyEnabled,
      auto_reply_enabled,
    } = req.body;

    const finalDate = eventDate !== undefined ? eventDate : event_date;
    const finalLink = registrationLink !== undefined ? registrationLink : registration_link;
    const finalTestMode = testMode !== undefined ? testMode : test_mode;
    const finalQuietStart = quietHoursStart !== undefined ? quietHoursStart : quiet_hours_start;
    const finalQuietEnd = quietHoursEnd !== undefined ? quietHoursEnd : quiet_hours_end;
    const finalAutoReply = autoReplyEnabled !== undefined ? autoReplyEnabled : auto_reply_enabled;

    const updated = await db.withTransaction(async (client) => {
      const curRes = await client.query("SELECT * FROM orca.events WHERE id = $1", [eventId]);
      if (curRes.rows.length === 0) {
        throw new AppError(404, "EVENT_NOT_FOUND", "Event not found");
      }
      const cur = curRes.rows[0];

      const newName = name !== undefined ? name : cur.name;
      const newDate = finalDate !== undefined ? finalDate : cur.event_date;
      const newLink = finalLink !== undefined ? finalLink : cur.registration_link;
      const newTestMode = finalTestMode !== undefined ? finalTestMode : cur.test_mode;
      const newQuietStart = finalQuietStart !== undefined ? finalQuietStart : cur.quiet_hours_start;
      const newQuietEnd = finalQuietEnd !== undefined ? finalQuietEnd : cur.quiet_hours_end;
      const newAutoReply = finalAutoReply !== undefined ? finalAutoReply : cur.auto_reply_enabled;

      const upRes = await client.query(
        `UPDATE orca.events
         SET name = $1, event_date = $2, registration_link = $3, test_mode = $4,
             quiet_hours_start = $5, quiet_hours_end = $6, auto_reply_enabled = $7, updated_at = now()
         WHERE id = $8
         RETURNING id, name, event_date, registration_link, test_mode, quiet_hours_start, quiet_hours_end, auto_reply_enabled, closed_at, updated_at`,
        [newName, newDate, newLink, newTestMode, newQuietStart, newQuietEnd, newAutoReply, eventId]
      );

      await client.query(
        `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
         VALUES ($1, $2, $3, 'status', $4)`,
        [eventId, req.user.id, req.user.name, `Updated settings for “${newName}”`]
      );

      return { row: upRes.rows[0], prevAutoReply: cur.auto_reply_enabled };
    });

    if (!updated.prevAutoReply && updated.row.auto_reply_enabled && !updated.row.test_mode) {
      processOfflineBacklogForEvent({ eventId: updated.row.id, dbPool: db }).catch((err) => {
        console.error("[ORCA] Offline backlog processing failed:", err.message);
      });
    }

    const ev = updated.row;
    return res.status(200).json({
      event: {
        id: ev.id,
        name: ev.name,
        eventDate: ev.event_date,
        event_date: ev.event_date,
        registrationLink: ev.registration_link,
        registration_link: ev.registration_link,
        testMode: ev.test_mode,
        test_mode: ev.test_mode,
        quietHoursStart: ev.quiet_hours_start,
        quiet_hours_start: ev.quiet_hours_start,
        quietHoursEnd: ev.quiet_hours_end,
        quiet_hours_end: ev.quiet_hours_end,
        autoReplyEnabled: ev.auto_reply_enabled,
        auto_reply_enabled: ev.auto_reply_enabled,
        isClosed: ev.closed_at !== null,
        status: ev.closed_at !== null ? "Archived" : "Active",
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/events/:id
 * Head or Coordinator archives/closes an event.
 */
router.delete("/events/:id", requireAuth, async (req, res, next) => {
  try {
    const eventId = req.params.id;
    if (!UUID_REGEX.test(eventId)) {
      return next();
    }

    const allowed = await userHasAdminAccess(req.user, eventId);
    if (!allowed) {
      throw new AppError(403, "FORBIDDEN", "Only Heads or Coordinators can close or delete events");
    }

    await db.withTransaction(async (client) => {
      const evRes = await client.query("SELECT name FROM orca.events WHERE id = $1", [eventId]);
      if (evRes.rows.length === 0) {
        throw new AppError(404, "EVENT_NOT_FOUND", "Event not found");
      }
      const evName = evRes.rows[0].name;

      await client.query("UPDATE orca.events SET closed_at = now() WHERE id = $1", [eventId]);

      await client.query(
        `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
         VALUES ($1, $2, $3, 'status', $4)`,
        [eventId, req.user.id, req.user.name, `Archived event “${evName}”`]
      );
    });

    return res.status(200).json({ ok: true, id: eventId, status: "Archived" });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
