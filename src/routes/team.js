/**
 * ORCA | Team Management Routes
 *
 * Heads and Coordinators share identical authority to:
 * - View all team members across roles (HEAD, COORDINATOR, VOLUNTEER)
 * - Add new team members (HEAD, COORDINATOR, VOLUNTEER)
 * - Update member roles
 * - Delete / remove team members safely (preventing last-admin lockout & unassigning contacts)
 * - Reset any team member's password (admin-assisted temporary password + must_change_password)
 *
 * Volunteers receive 403 Forbidden on all administrative team endpoints.
 */
const express = require("express");
const crypto = require("crypto");
const { z } = require("zod");
const router = express.Router();

const db = require("../db");
const auth = require("../auth/orca_auth");
const { AppError } = require("../middleware/errors");
const { validate } = require("../middleware/validate");
const {
  requireAuth,
  requireEvent,
  requireRole,
  requireAdmin,
  normalizeRole,
  isAdminRole,
} = require("../middleware/auth");
const emailStub = require("../services/emailStub");

const roleInputSchema = z
  .string()
  .trim()
  .transform((v) => normalizeRole(v))
  .refine((v) => v !== null, {
    message: "Role must be HEAD, COORDINATOR, or VOLUNTEER",
  });

const inviteSchema = z.object({
  email: z.string().trim().email("Please enter a valid email address"),
  role: roleInputSchema,
});

const addMemberSchema = z.object({
  name: z.string().trim().min(1, "Name is required"),
  email: z.string().trim().email("Please enter a valid email address"),
  role: roleInputSchema,
  password: z.string().min(10, "Password must be at least 10 characters").optional(),
});

const updateMemberRoleSchema = z.object({
  role: roleInputSchema,
});

function generateTemporaryPassword() {
  // 14-char URL-safe mixed password without ambiguous whitespace
  return `Orca!${crypto.randomBytes(9).toString("base64url")}`;
}

async function countOtherActiveAdmins(client, excludeUserId) {
  const res = await client.query(
    `SELECT COUNT(DISTINCT u.id)::int AS cnt
     FROM orca.users u
     LEFT JOIN orca.event_members em ON em.user_id = u.id
     WHERE u.is_active = true
       AND u.id <> $1
       AND (u.role IN ('head', 'coordinator') OR em.role IN ('head', 'coordinator'))`,
    [excludeUserId]
  );
  return res.rows[0].cnt;
}

/**
 * GET /api/team
 * Returns team members and roles for the active event (including global Heads/Coordinators).
 */
router.get("/team", requireAuth, requireEvent, async (req, res, next) => {
  try {
    const { rows } = await db.query(
      `SELECT u.id, u.name, u.email,
              CASE WHEN u.role IN ('head', 'coordinator') THEN u.role
                   ELSE COALESCE(em.role, u.role) END AS role,
              u.is_active,
              u.must_change_password,
              COALESCE(em.joined_at, u.created_at) AS joined_at,
              (em.user_id IS NOT NULL) AS in_event,
              COUNT(c.id)::int AS contacts_count
       FROM orca.users u
       LEFT JOIN orca.event_members em
         ON em.user_id = u.id AND em.event_id = $1
       LEFT JOIN orca.contacts c
         ON c.event_id = $1
        AND c.owner_id = u.id
        AND c.personal_data_deleted_at IS NULL
       WHERE u.is_active = true
         AND (em.event_id = $1 OR u.role IN ('head', 'coordinator'))
       GROUP BY u.id, u.name, u.email, u.role, em.role, u.is_active, u.must_change_password, em.joined_at, u.created_at, em.user_id
       ORDER BY
         CASE CASE WHEN u.role IN ('head', 'coordinator') THEN u.role ELSE COALESCE(em.role, u.role) END
           WHEN 'head' THEN 0
           WHEN 'coordinator' THEN 1
           ELSE 2
         END,
         u.name ASC`,
      [req.event.id]
    );

    return res.status(200).json({
      members: rows.map((m) => ({
        id: m.id,
        name: m.name,
        email: m.email,
        role: m.role,
        roleLabel: String(m.role).toUpperCase(),
        isActive: m.is_active,
        mustChangePassword: Boolean(m.must_change_password),
        inEvent: Boolean(m.in_event),
        joinedAt: m.joined_at,
        contactsCount: m.contacts_count,
      })),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/team/invites
 * Head or Coordinator: Generates an invite token and delivers via email stub.
 */
router.post(
  "/team/invites",
  requireAuth,
  requireEvent,
  requireRole("coordinator"),
  validate({ body: inviteSchema }),
  async (req, res, next) => {
    try {
      const { email, role } = req.body;
      if (!emailStub.isAvailable()) {
        throw new AppError(
          503,
          "EMAIL_DELIVERY_UNAVAILABLE",
          "Invitation email delivery is not configured; add the team member directly in Team Management."
        );
      }

      const existingMember = await db.query(
        `SELECT 1 FROM orca.event_members em
         JOIN orca.users u ON u.id = em.user_id
         WHERE em.event_id = $1 AND u.email = $2`,
        [req.event.id, email.toLowerCase()]
      );

      if (existingMember.rows.length > 0) {
        throw new AppError(400, "ALREADY_MEMBER", "User is already a member of this event");
      }

      const eventRes = await db.query("SELECT name FROM orca.events WHERE id = $1", [req.event.id]);
      const eventName = eventRes.rows[0]?.name || "ORCA Event";

      const token = await db.withTransaction(async (client) => {
        const rawToken = await auth.createInvite(
          client,
          req.event.id,
          email.toLowerCase(),
          role,
          req.user.id
        );

        await client.query(
          `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, 'status', 'Sent team invitation')`,
          [req.event.id, req.user.id, req.user.name]
        );

        return rawToken;
      });

      await emailStub.sendInviteEmail({
        toEmail: email,
        token,
        eventName,
        invitedByName: req.user.name,
      });

      return res.status(201).json({
        ok: true,
        email,
        role,
        message: "Invite sent successfully",
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/team/members
 * Head or Coordinator adds a Head, Coordinator, or Volunteer to ORCA & the active event.
 * If password is omitted for a new user, a one-time temporary password is generated
 * with must_change_password = true.
 */
router.post(
  "/team/members",
  requireAuth,
  requireEvent,
  requireRole("coordinator"),
  validate({ body: addMemberSchema }),
  async (req, res, next) => {
    try {
      const { name, email, role, password } = req.body;
      const lowerEmail = email.toLowerCase();
      let generatedTempPassword = null;

      const member = await db.withTransaction(async (client) => {
        let user;
        const userRes = await client.query(
          "SELECT id, name, email, role, must_change_password FROM orca.users WHERE email = $1",
          [lowerEmail]
        );

        if (userRes.rows.length > 0) {
          user = userRes.rows[0];
          if (isAdminRole(role) && !isAdminRole(user.role)) {
            await client.query(
              "UPDATE orca.users SET role = $1::orca.user_role WHERE id = $2",
              [role, user.id]
            );
            user.role = role;
          }
        } else {
          const initialPassword = password || generateTemporaryPassword();
          const mustChange = !password;
          if (!password) generatedTempPassword = initialPassword;

          const passwordHash = await auth.hashPassword(initialPassword);
          const insUser = await client.query(
            `INSERT INTO orca.users (name, email, password_hash, role, must_change_password)
             VALUES ($1, $2, $3, $4::orca.user_role, $5)
             RETURNING id, name, email, role, must_change_password`,
            [name, lowerEmail, passwordHash, role, mustChange]
          );
          user = insUser.rows[0];
        }

        const existingMember = await client.query(
          "SELECT 1 FROM orca.event_members WHERE event_id = $1 AND user_id = $2",
          [req.event.id, user.id]
        );

        if (existingMember.rows.length > 0) {
          throw new AppError(400, "ALREADY_MEMBER", "User is already a member of this event");
        }

        await client.query(
          "INSERT INTO orca.event_members (event_id, user_id, role) VALUES ($1, $2, $3::orca.user_role)",
          [req.event.id, user.id, role]
        );

        await client.query(
          `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, 'team', $4)`,
          [req.event.id, req.user.id, req.user.name, `Added ${user.name} as ${role.toUpperCase()}`]
        );

        return {
          id: user.id,
          name: user.name,
          email: user.email,
          role,
          roleLabel: role.toUpperCase(),
          mustChangePassword: Boolean(user.must_change_password),
          contactsCount: 0,
        };
      });

      return res.status(201).json({
        ok: true,
        member,
        ...(generatedTempPassword ? { temporaryPassword: generatedTempPassword } : {}),
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * PATCH /api/team/members/:id
 * Head or Coordinator updates a team member's role (head, coordinator, volunteer).
 */
router.patch(
  "/team/members/:id",
  requireAuth,
  requireEvent,
  requireRole("coordinator"),
  validate({ body: updateMemberRoleSchema }),
  async (req, res, next) => {
    try {
      const memberId = req.params.id;
      const { role } = req.body;

      const userRes = await db.query(
        `SELECT u.id, u.name, u.role AS global_role
         FROM orca.users u
         WHERE u.id = $1 AND u.is_active = true`,
        [memberId]
      );
      if (userRes.rows.length === 0) {
        throw new AppError(404, "MEMBER_NOT_FOUND", "Team member not found");
      }
      const member = userRes.rows[0];

      await db.withTransaction(async (client) => {
        if (isAdminRole(member.global_role) && !isAdminRole(role)) {
          const otherAdmins = await countOtherActiveAdmins(client, memberId);
          if (otherAdmins === 0) {
            throw new AppError(
              400,
              "LAST_ADMIN_FORBIDDEN",
              "Cannot demote the last remaining Head/Coordinator"
            );
          }
        }

        await client.query(
          "UPDATE orca.users SET role = $1::orca.user_role WHERE id = $2",
          [role, memberId]
        );

        await client.query(
          `INSERT INTO orca.event_members (event_id, user_id, role)
           VALUES ($1, $2, $3::orca.user_role)
           ON CONFLICT (event_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
          [req.event.id, memberId, role]
        );

        await client.query(
          `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, 'team', $4)`,
          [req.event.id, req.user.id, req.user.name, `${member.name} role changed to ${role.toUpperCase()}`]
        );
      });

      return res.status(200).json({
        ok: true,
        id: memberId,
        role,
        roleLabel: role.toUpperCase(),
        name: member.name,
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/team/members/:id/reset-password
 * Head or Coordinator only: Admin-assisted password reset for any user who forgot their password.
 * Generates a one-time temporary password, sets must_change_password = true, and invalidates active sessions.
 */
router.post(
  "/team/members/:id/reset-password",
  requireAuth,
  requireEvent,
  requireRole("coordinator"),
  async (req, res, next) => {
    try {
      const targetId = req.params.id;
      const tempPassword = generateTemporaryPassword();
      const passwordHash = await auth.hashPassword(tempPassword);

      const targetUser = await db.withTransaction(async (client) => {
        const uRes = await client.query(
          `UPDATE orca.users
           SET password_hash = $1,
               must_change_password = true,
               token_version = token_version + 1
           WHERE id = $2 AND is_active = true
           RETURNING id, name, email, role`,
          [passwordHash, targetId]
        );
        if (uRes.rows.length === 0) {
          throw new AppError(404, "MEMBER_NOT_FOUND", "Team member not found");
        }

        await client.query(
          `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, 'team', $4)`,
          [
            req.event.id,
            req.user.id,
            req.user.name,
            `Issued temporary password reset for ${uRes.rows[0].name}`,
          ]
        );

        return uRes.rows[0];
      });

      return res.status(200).json({
        ok: true,
        userId: targetUser.id,
        name: targetUser.name,
        email: targetUser.email,
        tempPassword,
        temporaryPassword: tempPassword,
        mustChangePassword: true,
        message: "Temporary password generated. Share it securely with the team member.",
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * DELETE /api/team/members/:id
 * Head or Coordinator removes a member from the event and safely unassigns their contacts.
 * When ?deleteAccount=true is passed, deletes the user account from ORCA completely
 * (preventing deletion of self or last remaining Head/Coordinator).
 */
router.delete(
  "/team/members/:id",
  requireAuth,
  requireEvent,
  requireRole("coordinator"),
  async (req, res, next) => {
    try {
      const memberId = req.params.id;
      const deleteAccount = req.query.deleteAccount === "true" || req.body?.deleteAccount === true;

      if (memberId === req.user.id) {
        throw new AppError(400, "SELF_REMOVAL_FORBIDDEN", "You can’t delete your own account");
      }

      const userRes = await db.query(
        `SELECT u.id, u.name, u.role AS global_role, em.role AS event_role
         FROM orca.users u
         LEFT JOIN orca.event_members em ON em.user_id = u.id AND em.event_id = $1
         WHERE u.id = $2`,
        [req.event.id, memberId]
      );
      if (userRes.rows.length === 0 || (!userRes.rows[0].event_role && !isAdminRole(userRes.rows[0].global_role))) {
        throw new AppError(404, "MEMBER_NOT_FOUND", "Team member not found in this event");
      }
      const target = userRes.rows[0];

      await db.withTransaction(async (client) => {
        if (isAdminRole(target.global_role) || isAdminRole(target.event_role)) {
          const otherAdmins = await countOtherActiveAdmins(client, memberId);
          if (otherAdmins === 0) {
            throw new AppError(
              400,
              "LAST_ADMIN_FORBIDDEN",
              "Cannot remove the last remaining Head or Coordinator"
            );
          }
        }

        // Unassign contacts owned by this member cleanly so no contacts are lost
        const contactFilter = deleteAccount ? "owner_id = $1" : "owner_id = $1 AND event_id = $2";
        const contactParams = deleteAccount ? [memberId] : [memberId, req.event.id];
        const ownedContacts = await client.query(
          `SELECT id, event_id FROM orca.contacts WHERE ${contactFilter} FOR UPDATE`,
          contactParams
        );

        if (ownedContacts.rows.length > 0) {
          await client.query(
            `UPDATE orca.contacts
             SET owner_id = NULL, allocated_at = NULL
             WHERE ${contactFilter}`,
            contactParams
          );
          for (const c of ownedContacts.rows) {
            await client.query(
              `INSERT INTO orca.participant_allocations
                 (event_id, contact_id, previous_owner_id, new_owner_id, allocated_by, method)
               VALUES ($1, $2, $3, NULL, $4, 'member_removed')`,
              [c.event_id, c.id, memberId, req.user.id]
            );
          }
        }

        if (deleteAccount) {
          await client.query("DELETE FROM orca.users WHERE id = $1", [memberId]);
        } else {
          await client.query(
            "DELETE FROM orca.event_members WHERE event_id = $1 AND user_id = $2",
            [req.event.id, memberId]
          );
        }

        await client.query(
          `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, 'team', $4)`,
          [
            req.event.id,
            req.user.id,
            req.user.name,
            deleteAccount
              ? `Deleted team member ${target.name} (${ownedContacts.rows.length} contacts unassigned)`
              : `Removed ${target.name} from event`,
          ]
        );
      });

      return res.status(200).json({
        ok: true,
        id: memberId,
        name: target.name,
        deletedAccount: deleteAccount,
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * DELETE /api/team/users/:id
 * Head or Coordinator only: Deletes an ORCA user account permanently, unassigning their contacts.
 */
router.delete(
  "/team/users/:id",
  requireAuth,
  requireAdmin,
  async (req, res, next) => {
    try {
      const targetId = req.params.id;
      if (targetId === req.user.id) {
        throw new AppError(400, "SELF_REMOVAL_FORBIDDEN", "You can’t delete your own account");
      }

      const targetRes = await db.query(
        "SELECT id, name, role FROM orca.users WHERE id = $1",
        [targetId]
      );
      if (targetRes.rows.length === 0) {
        throw new AppError(404, "MEMBER_NOT_FOUND", "User not found");
      }
      const target = targetRes.rows[0];

      await db.withTransaction(async (client) => {
        if (isAdminRole(target.role)) {
          const otherAdmins = await countOtherActiveAdmins(client, targetId);
          if (otherAdmins === 0) {
            throw new AppError(
              400,
              "LAST_ADMIN_FORBIDDEN",
              "Cannot delete the last remaining Head or Coordinator"
            );
          }
        }

        const owned = await client.query(
          "SELECT id, event_id FROM orca.contacts WHERE owner_id = $1 FOR UPDATE",
          [targetId]
        );
        if (owned.rows.length > 0) {
          await client.query(
            "UPDATE orca.contacts SET owner_id = NULL, allocated_at = NULL WHERE owner_id = $1",
            [targetId]
          );
          for (const c of owned.rows) {
            await client.query(
              `INSERT INTO orca.participant_allocations
                 (event_id, contact_id, previous_owner_id, new_owner_id, allocated_by, method)
               VALUES ($1, $2, $3, NULL, $4, 'member_removed')`,
              [c.event_id, c.id, targetId, req.user.id]
            );
          }
        }

        await client.query("DELETE FROM orca.users WHERE id = $1", [targetId]);
      });

      return res.status(200).json({ ok: true, id: targetId, name: target.name });
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
