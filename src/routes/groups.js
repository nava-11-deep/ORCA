/**
 * ORCA | Groups Management Routes
 *
 * Endpoints:
 * - GET    /api/groups                        (List smart and static groups with member counts)
 * - GET    /api/groups/:id                    (Fetch group details, members, and reachable count)
 * - POST   /api/groups                        (Create a static group)
 * - POST   /api/groups/:id/members            (Add contacts to a static group)
 * - DELETE /api/groups/:id/members            (Remove multiple contacts from a static group)
 * - DELETE /api/groups/:id/members/:contactId (Remove a single contact from a static group)
 */
const express = require("express");
const { z } = require("zod");
const router = express.Router();

const db = require("../db");
const { AppError } = require("../middleware/errors");
const { validate } = require("../middleware/validate");
const { requireAuth, requireEvent } = require("../middleware/auth");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const createGroupSchema = z.object({
  name: z.string().trim().min(1, "Group name is required"),
});

const membersSchema = z
  .object({
    contactIds: z.array(z.string().uuid("Invalid contact ID")).optional(),
    contact_ids: z.array(z.string().uuid("Invalid contact ID")).optional(),
    ids: z.array(z.string().uuid("Invalid contact ID")).optional(),
  })
  .transform((data) => ({
    contactIds: data.contactIds || data.contact_ids || data.ids || [],
  }))
  .refine((data) => data.contactIds.length >= 1, {
    message: "At least one contact must be provided",
    path: ["contactIds"],
  });

/**
 * Fetches full member list for a smart or static group, scoped by ownership for volunteers.
 */
async function fetchGroupMembers(group, userId, isCoord) {
  let memberQuery;
  let params;

  if (group.kind === "smart") {
    memberQuery = isCoord
      ? `SELECT c.id, c.name, c.college, c.phone, c.email, cr.reach, c.intent,
                c.is_opted_out, c.is_excluded, c.owner_id, u.name AS owner_name
         FROM orca.smart_group_members sgm
         JOIN orca.contacts c ON c.id = sgm.contact_id
         JOIN orca.contact_reach cr ON cr.contact_id = c.id
         LEFT JOIN orca.users u ON u.id = c.owner_id
         WHERE sgm.group_id = $1 AND c.personal_data_deleted_at IS NULL
         ORDER BY c.name ASC`
      : `SELECT c.id, c.name, c.college, c.phone, c.email, cr.reach, c.intent,
                c.is_opted_out, c.is_excluded, c.owner_id, u.name AS owner_name
         FROM orca.smart_group_members sgm
         JOIN orca.contacts c ON c.id = sgm.contact_id
         JOIN orca.contact_reach cr ON cr.contact_id = c.id
         LEFT JOIN orca.users u ON u.id = c.owner_id
         WHERE sgm.group_id = $1 AND sgm.owner_id = $2 AND c.personal_data_deleted_at IS NULL
         ORDER BY c.name ASC`;
    params = isCoord ? [group.id] : [group.id, userId];
  } else {
    memberQuery = isCoord
      ? `SELECT c.id, c.name, c.college, c.phone, c.email, cr.reach, c.intent,
                c.is_opted_out, c.is_excluded, c.owner_id, u.name AS owner_name
         FROM orca.group_members gm
         JOIN orca.contacts c ON c.id = gm.contact_id
         JOIN orca.contact_reach cr ON cr.contact_id = c.id
         LEFT JOIN orca.users u ON u.id = c.owner_id
         WHERE gm.group_id = $1 AND c.personal_data_deleted_at IS NULL
         ORDER BY c.name ASC`
      : `SELECT c.id, c.name, c.college, c.phone, c.email, cr.reach, c.intent,
                c.is_opted_out, c.is_excluded, c.owner_id, u.name AS owner_name
         FROM orca.group_members gm
         JOIN orca.contacts c ON c.id = gm.contact_id
         JOIN orca.contact_reach cr ON cr.contact_id = c.id
         LEFT JOIN orca.users u ON u.id = c.owner_id
         WHERE gm.group_id = $1 AND c.owner_id = $2 AND c.personal_data_deleted_at IS NULL
         ORDER BY c.name ASC`;
    params = isCoord ? [group.id] : [group.id, userId];
  }

  const { rows } = await db.query(memberQuery, params);
  return rows;
}

/**
 * GET /api/groups
 * Lists smart and static groups with counts scoped by role/ownership.
 */
router.get("/groups", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const isCoord = req.event.isAdmin;

    // 1. Fetch smart groups with counts computed via orca.smart_group_members view
    const smartQuery = isCoord
      ? `SELECT g.id, g.name, g.kind, g.rule_key, NULL::text AS owner_name, g.created_by,
                COUNT(sgm.contact_id)::int AS count
         FROM orca.groups g
         LEFT JOIN orca.smart_group_members sgm ON sgm.group_id = g.id
         WHERE g.event_id = $1 AND g.kind = 'smart'
         GROUP BY g.id, g.name, g.kind, g.rule_key, g.created_by`
      : `SELECT g.id, g.name, g.kind, g.rule_key, NULL::text AS owner_name, g.created_by,
                COUNT(sgm.contact_id)::int AS count
         FROM orca.groups g
         LEFT JOIN orca.smart_group_members sgm ON sgm.group_id = g.id AND sgm.owner_id = $2
         WHERE g.event_id = $1 AND g.kind = 'smart'
         GROUP BY g.id, g.name, g.kind, g.rule_key, g.created_by`;

    const smartParams = isCoord ? [req.event.id] : [req.event.id, req.user.id];
    const smartRes = await db.query(smartQuery, smartParams);

    // 2. Fetch static groups with counts
    const staticQuery = isCoord
      ? `SELECT g.id, g.name, g.kind, g.rule_key, u.name AS owner_name, g.created_by,
                COUNT(c.id)::int AS count
         FROM orca.groups g
         LEFT JOIN orca.users u ON u.id = g.created_by
         LEFT JOIN orca.group_members gm ON gm.group_id = g.id
         LEFT JOIN orca.contacts c ON c.id = gm.contact_id AND c.personal_data_deleted_at IS NULL
         WHERE g.event_id = $1 AND g.kind = 'static'
         GROUP BY g.id, g.name, g.kind, g.rule_key, u.name, g.created_by
         ORDER BY g.created_at ASC`
      : `SELECT g.id, g.name, g.kind, g.rule_key, u.name AS owner_name, g.created_by,
                COUNT(c.id)::int AS count
         FROM orca.groups g
         LEFT JOIN orca.users u ON u.id = g.created_by
         LEFT JOIN orca.group_members gm ON gm.group_id = g.id
         LEFT JOIN orca.contacts c ON c.id = gm.contact_id AND c.owner_id = $2 AND c.personal_data_deleted_at IS NULL
         WHERE g.event_id = $1 AND g.kind = 'static'
         GROUP BY g.id, g.name, g.kind, g.rule_key, u.name, g.created_by
         ORDER BY g.created_at ASC`;

    const staticParams = isCoord ? [req.event.id] : [req.event.id, req.user.id];
    const staticRes = await db.query(staticQuery, staticParams);

    return res.status(200).json({
      groups: [...smartRes.rows, ...staticRes.rows].map((g) => ({
        id: g.id,
        name: g.name,
        kind: g.kind,
        ruleKey: g.rule_key,
        rule_key: g.rule_key,
        owner_name: g.owner_name,
        ownerName: g.owner_name,
        created_by: g.created_by,
        count: g.count,
        memberCount: g.count,
        member_count: g.count,
      })),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/groups/:id
 * Fetches group details, member contacts, and reachable count.
 */
router.get("/groups/:id", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const groupId = req.params.id;
    if (!UUID_REGEX.test(groupId)) {
      throw new AppError(404, "GROUP_NOT_FOUND", "Group not found");
    }
    const isCoord = req.event.isAdmin;

    const groupRes = await db.query(
      `SELECT g.id, g.name, g.kind, g.rule_key, g.created_by, g.created_at, u.name AS owner_name
       FROM orca.groups g
       LEFT JOIN orca.users u ON u.id = g.created_by
       WHERE g.id = $1 AND g.event_id = $2`,
      [groupId, req.event.id]
    );
    if (groupRes.rows.length === 0) {
      throw new AppError(404, "GROUP_NOT_FOUND", "Group not found");
    }
    const group = groupRes.rows[0];
    const members = await fetchGroupMembers(group, req.user.id, isCoord);

    const reachableCount = members.filter(
      (m) => !m.is_opted_out && !m.is_excluded && m.reach && m.reach !== "none"
    ).length;

    return res.status(200).json({
      group: {
        id: group.id,
        name: group.name,
        kind: group.kind,
        ruleKey: group.rule_key,
        rule_key: group.rule_key,
        owner_name: group.owner_name,
        ownerName: group.owner_name,
        created_by: group.created_by,
        count: members.length,
        memberCount: members.length,
        member_count: members.length,
        reachableCount,
      },
      members,
      reachableCount,
      count: members.length,
      memberCount: members.length,
      member_count: members.length,
    });
  } catch (err) {
    next(err);
  }
});

function sanitizeCsvCell(value) {
  let str = value === null || value === undefined ? "" : String(value);
  // Prevent spreadsheet formula injection
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildGroupCsv(groupName, members) {
  const headers = [
    "Name",
    "Phone",
    "Email",
    "College/Organisation",
    "Group",
    "Response Status",
    "Intent",
    "Category",
    "Owner",
  ];
  const rows = [headers.map(sanitizeCsvCell).join(",")];
  for (const m of members) {
    rows.push(
      [
        m.name || "",
        m.phone || "",
        m.email || "",
        m.college || "",
        groupName || "",
        m.response_status || "",
        m.intent || "",
        m.contact_category || "",
        m.owner_name || "",
      ]
        .map(sanitizeCsvCell)
        .join(",")
    );
  }
  return rows.join("\r\n");
}

/**
 * GET /api/groups/:id/export-csv
 * Exports permitted, non-excluded participants of a single group as CSV.
 */
router.get("/groups/:id/export-csv", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const groupId = req.params.id;
    if (!UUID_REGEX.test(groupId)) {
      throw new AppError(404, "GROUP_NOT_FOUND", "Group not found");
    }
    const isCoord = req.event.isAdmin;

    const groupRes = await db.query(
      `SELECT g.id, g.name, g.kind, g.rule_key, g.created_by
       FROM orca.groups g
       WHERE g.id = $1 AND g.event_id = $2`,
      [groupId, req.event.id]
    );
    if (groupRes.rows.length === 0) {
      throw new AppError(404, "GROUP_NOT_FOUND", "Group not found");
    }
    const group = groupRes.rows[0];
    const members = await fetchGroupMembers(group, req.user.id, isCoord);
    const permittedMembers = members.filter((m) => !m.is_excluded && !m.is_deleted);

    const csv = buildGroupCsv(group.name, permittedMembers);
    const safeName =
      String(group.name || "group")
        .replace(/[^a-zA-Z0-9_-]+/g, "_")
        .replace(/^_+|_+$/g, "") || "group";

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeName}-participants.csv"`
    );
    return res.status(200).send(csv);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/groups
 * Creates a static group.
 */
router.post(
  "/groups",
  requireAuth,
  requireEvent,
  validate({ body: createGroupSchema }),
  async (req, res, next) => {
    try {
      const { name } = req.body;

      const groupRes = await db.withTransaction(async (client) => {
        const ins = await client.query(
          `INSERT INTO orca.groups (event_id, name, kind, created_by)
           VALUES ($1, $2, 'static', $3)
           RETURNING id, name, kind, created_by, created_at`,
          [req.event.id, name, req.user.id]
        );

        await client.query(
          `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, 'group', $4)`,
          [req.event.id, req.user.id, req.user.name, `Created group “${name}”`]
        );

        return ins.rows[0];
      });

      return res.status(201).json({
        ...groupRes,
        owner_name: req.user.name,
        ownerName: req.user.name,
        count: 0,
        memberCount: 0,
        member_count: 0,
      });
    } catch (err) {
      if (err.code === "23505") {
        return next(new AppError(400, "DUPLICATE_GROUP", "A static group with this name already exists"));
      }
      next(err);
    }
  }
);

/**
 * POST /api/groups/:id/members
 * Adds contacts to a static group. Database trigger rejects smart groups.
 */
router.post(
  "/groups/:id/members",
  requireAuth,
  requireEvent,
  validate({ body: membersSchema }),
  async (req, res, next) => {
    try {
      const groupId = req.params.id;
      if (!UUID_REGEX.test(groupId)) {
        throw new AppError(404, "GROUP_NOT_FOUND", "Group not found");
      }
      const { contactIds } = req.body;
      const isCoord = req.event.isAdmin;

      // Verify group exists and is in active event
      const groupRes = await db.query(
        "SELECT id, name, kind FROM orca.groups WHERE id = $1 AND event_id = $2",
        [groupId, req.event.id]
      );
      if (groupRes.rows.length === 0) {
        throw new AppError(404, "GROUP_NOT_FOUND", "Group not found");
      }
      const group = groupRes.rows[0];

      if (group.kind === "smart") {
        throw new AppError(400, "SMART_GROUP_READ_ONLY", "Smart groups update themselves; members cannot be added by hand");
      }

      // Filter contacts by event and ownership if volunteer
      const contactFilter = isCoord
        ? "SELECT id FROM orca.contacts WHERE id = ANY($1) AND event_id = $2 AND personal_data_deleted_at IS NULL"
        : "SELECT id FROM orca.contacts WHERE id = ANY($1) AND event_id = $2 AND owner_id = $3 AND personal_data_deleted_at IS NULL";
      const filterParams = isCoord ? [contactIds, req.event.id] : [contactIds, req.event.id, req.user.id];
      const validContacts = await db.query(contactFilter, filterParams);

      if (validContacts.rows.length === 0) {
        throw new AppError(400, "NO_VALID_CONTACTS", "No eligible contacts found to add");
      }

      let addedCount = 0;
      await db.withTransaction(async (client) => {
        for (const c of validContacts.rows) {
          const insRes = await client.query(
            `INSERT INTO orca.group_members (group_id, contact_id, added_by)
             VALUES ($1, $2, $3)
             ON CONFLICT (group_id, contact_id) DO NOTHING
             RETURNING contact_id`,
            [groupId, c.id, req.user.id]
          );
          if (insRes.rows.length > 0) addedCount++;
        }

        await client.query(
          `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, 'group', $4)`,
          [req.event.id, req.user.id, req.user.name, `Added ${addedCount} people to ${group.name}`]
        );
      });

      const members = await fetchGroupMembers(group, req.user.id, isCoord);

      return res.status(200).json({
        ok: true,
        groupId,
        addedCount,
        count: members.length,
        memberCount: members.length,
        member_count: members.length,
        members,
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * DELETE /api/groups/:id/members
 * Removes contacts from a static group.
 */
router.delete(
  "/groups/:id/members",
  requireAuth,
  requireEvent,
  validate({ body: membersSchema }),
  async (req, res, next) => {
    try {
      const groupId = req.params.id;
      if (!UUID_REGEX.test(groupId)) {
        throw new AppError(404, "GROUP_NOT_FOUND", "Group not found");
      }
      const { contactIds } = req.body;
      const isCoord = req.event.isAdmin;

      const groupRes = await db.query(
        "SELECT id, name, kind FROM orca.groups WHERE id = $1 AND event_id = $2",
        [groupId, req.event.id]
      );
      if (groupRes.rows.length === 0) {
        throw new AppError(404, "GROUP_NOT_FOUND", "Group not found");
      }
      const group = groupRes.rows[0];
      if (group.kind === "smart") {
        throw new AppError(400, "SMART_GROUP_READ_ONLY", "Smart groups update themselves; members cannot be removed by hand");
      }

      const removedCount = await db.withTransaction(async (client) => {
        const delRes = isCoord
          ? await client.query(
              "DELETE FROM orca.group_members WHERE group_id = $1 AND contact_id = ANY($2)",
              [groupId, contactIds]
            )
          : await client.query(
              `DELETE FROM orca.group_members
               WHERE group_id = $1
                 AND contact_id = ANY($2)
                 AND contact_id IN (SELECT id FROM orca.contacts WHERE event_id = $3 AND owner_id = $4)`,
              [groupId, contactIds, req.event.id, req.user.id]
            );

        if (delRes.rowCount > 0) {
          await client.query(
            `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
             VALUES ($1, $2, $3, 'group', $4)`,
            [req.event.id, req.user.id, req.user.name, `Removed ${delRes.rowCount} people from ${group.name}`]
          );
        }
        return delRes.rowCount;
      });

      const members = await fetchGroupMembers(group, req.user.id, isCoord);

      return res.status(200).json({
        ok: true,
        groupId,
        removedCount,
        count: members.length,
        memberCount: members.length,
        member_count: members.length,
        members,
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * DELETE /api/groups/:id/members/:contactId
 * Removes a single contact from a static group.
 */
router.delete(
  "/groups/:id/members/:contactId",
  requireAuth,
  requireEvent,
  async (req, res, next) => {
    try {
      const { id: groupId, contactId } = req.params;
      if (!UUID_REGEX.test(groupId)) {
        throw new AppError(404, "GROUP_NOT_FOUND", "Group not found");
      }
      if (!UUID_REGEX.test(contactId)) {
        throw new AppError(400, "INVALID_CONTACT_ID", "Invalid contact ID");
      }
      const isCoord = req.event.isAdmin;

      const groupRes = await db.query(
        "SELECT id, name, kind FROM orca.groups WHERE id = $1 AND event_id = $2",
        [groupId, req.event.id]
      );
      if (groupRes.rows.length === 0) {
        throw new AppError(404, "GROUP_NOT_FOUND", "Group not found");
      }
      const group = groupRes.rows[0];
      if (group.kind === "smart") {
        throw new AppError(400, "SMART_GROUP_READ_ONLY", "Smart groups update themselves; members cannot be removed by hand");
      }

      const removedCount = await db.withTransaction(async (client) => {
        const delRes = isCoord
          ? await client.query(
              "DELETE FROM orca.group_members WHERE group_id = $1 AND contact_id = $2",
              [groupId, contactId]
            )
          : await client.query(
              `DELETE FROM orca.group_members
               WHERE group_id = $1
                 AND contact_id = $2
                 AND contact_id IN (SELECT id FROM orca.contacts WHERE event_id = $3 AND owner_id = $4)`,
              [groupId, contactId, req.event.id, req.user.id]
            );

        if (delRes.rowCount > 0) {
          await client.query(
            `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
             VALUES ($1, $2, $3, 'group', $4)`,
            [req.event.id, req.user.id, req.user.name, `Removed 1 person from ${group.name}`]
          );
        }
        return delRes.rowCount;
      });

      const members = await fetchGroupMembers(group, req.user.id, isCoord);

      return res.status(200).json({
        ok: true,
        groupId,
        contactId,
        removedCount,
        count: members.length,
        memberCount: members.length,
        member_count: members.length,
        members,
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * PATCH /api/groups/:id
 * Renames a static group.
 */
router.patch(
  "/groups/:id",
  requireAuth,
  requireEvent,
  validate({ body: createGroupSchema }),
  async (req, res, next) => {
    try {
      const groupId = req.params.id;
      if (!UUID_REGEX.test(groupId)) {
        throw new AppError(404, "GROUP_NOT_FOUND", "Group not found");
      }
      const { name } = req.body;
      const isCoord = req.event.isAdmin;

      const groupRes = await db.query(
        "SELECT id, name, kind, created_by FROM orca.groups WHERE id = $1 AND event_id = $2",
        [groupId, req.event.id]
      );
      if (groupRes.rows.length === 0) {
        throw new AppError(404, "GROUP_NOT_FOUND", "Group not found");
      }
      const group = groupRes.rows[0];

      if (group.kind === "smart") {
        throw new AppError(400, "SMART_GROUP_READ_ONLY", "Smart groups cannot be renamed");
      }

      if (!isCoord && group.created_by !== req.user.id) {
        throw new AppError(403, "FORBIDDEN", "Only group creator or coordinators can rename this group");
      }

      const updated = await db.withTransaction(async (client) => {
        const upRes = await client.query(
          "UPDATE orca.groups SET name = $1 WHERE id = $2 RETURNING id, name, kind",
          [name, groupId]
        );
        await client.query(
          `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, 'group', $4)`,
          [req.event.id, req.user.id, req.user.name, `Renamed group “${group.name}” to “${name}”`]
        );
        return upRes.rows[0];
      });

      return res.status(200).json({ ok: true, group: updated });
    } catch (err) {
      if (err.code === "23505") {
        return next(new AppError(400, "DUPLICATE_GROUP", "A static group with this name already exists"));
      }
      next(err);
    }
  }
);

/**
 * DELETE /api/groups/:id
 * Deletes a static group.
 */
router.delete("/groups/:id", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const groupId = req.params.id;
    if (!UUID_REGEX.test(groupId)) {
      throw new AppError(404, "GROUP_NOT_FOUND", "Group not found");
    }
    const isCoord = req.event.isAdmin;

    const groupRes = await db.query(
      "SELECT id, name, kind, created_by FROM orca.groups WHERE id = $1 AND event_id = $2",
      [groupId, req.event.id]
    );
    if (groupRes.rows.length === 0) {
      throw new AppError(404, "GROUP_NOT_FOUND", "Group not found");
    }
    const group = groupRes.rows[0];

    if (group.kind === "smart") {
      throw new AppError(400, "SMART_GROUP_READ_ONLY", "Smart groups cannot be deleted");
    }

    if (!isCoord && group.created_by !== req.user.id) {
      throw new AppError(403, "FORBIDDEN", "Only group creator or coordinators can delete this group");
    }

    await db.withTransaction(async (client) => {
      await client.query("DELETE FROM orca.groups WHERE id = $1", [groupId]);
      await client.query(
        `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
         VALUES ($1, $2, $3, 'group', $4)`,
        [req.event.id, req.user.id, req.user.name, `Deleted group “${group.name}”`]
      );
    });

    return res.status(200).json({ ok: true, id: groupId, name: group.name });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
