/**
 * ORCA | Authentication Routes
 *
 * Endpoints:
 * - POST /api/auth/login           (Rate limited, argon2id verification, sets httpOnly cookie)
 * - POST /api/auth/logout          (Clears session cookie & increments token_version)
 * - GET  /api/auth/me              (Returns user profile, role, mustChangePassword, and accessible events)
 * - POST /api/auth/change-password (Authenticated self-service password change; clears must_change_password)
 * - POST /api/auth/accept-invite   (Public: Accept an invite using token)
 * - POST /api/auth/forgot-password (Legacy/dev stub)
 * - POST /api/auth/reset-password  (Token-based reset)
 */
const express = require("express");
const jwt = require("jsonwebtoken");
const { z } = require("zod");
const router = express.Router();

const config = require("../config");
const db = require("../db");
const auth = require("../auth/orca_auth");
const { AppError } = require("../middleware/errors");
const { validate } = require("../middleware/validate");
const { requireAuth, isAdminRole, loginLimiter, createLoginLimiter } = require("../middleware/auth");
const emailStub = require("../services/emailStub");

const loginSchema = z.object({
  email: z.string().trim().email("Please enter a valid email address"),
  password: z.string().min(1, "Password is required"),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, "Current password is required"),
  newPassword: z.string().min(10, "New password must be at least 10 characters"),
});

const forgotPasswordSchema = z.object({
  email: z.string().trim().email("Please enter a valid email address"),
});

const resetPasswordSchema = z.object({
  token: z.string().min(1, "Token is required"),
  password: z.string().min(10, "Password must be at least 10 characters"),
});

const acceptInviteSchema = z.object({
  token: z.string().min(1, "Token is required"),
  name: z.string().trim().min(1, "Name is required"),
  password: z.string().min(10, "Password must be at least 10 characters"),
});

const recoveryLimiter = createLoginLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
});

function signUserToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      name: user.name,
      email: user.email,
      ver: user.token_version,
    },
    config.jwt.secret,
    { expiresIn: config.jwt.expiresIn }
  );
}

async function fetchAccessibleEvents(userId, globalRole) {
  const isGlobalAdmin = isAdminRole(globalRole);
  if (isGlobalAdmin) {
    const res = await db.query(
      `SELECT e.id, e.name, COALESCE(em.role, $2::orca.user_role) AS role,
              e.test_mode, e.event_date, e.closed_at IS NOT NULL AS is_closed
       FROM orca.events e
       LEFT JOIN orca.event_members em ON em.event_id = e.id AND em.user_id = $1
       ORDER BY e.created_at ASC`,
      [userId, globalRole]
    );
    return res.rows;
  }

  const res = await db.query(
    `SELECT em.event_id AS id, e.name, em.role, e.test_mode,
            e.event_date, e.closed_at IS NOT NULL AS is_closed
     FROM orca.event_members em
     JOIN orca.events e ON e.id = em.event_id
     WHERE em.user_id = $1
     ORDER BY e.created_at ASC`,
    [userId]
  );
  return res.rows;
}

/**
 * POST /api/auth/login
 * Verifies credentials, prevents user enumeration, issues 8-hour JWT cookie.
 */
router.post("/auth/login", loginLimiter, validate({ body: loginSchema }), async (req, res, next) => {
  try {
    const { email, password } = req.body;

    const userId = await db.withTransaction((client) => auth.login(client, email.toLowerCase(), password));
    if (!userId) {
      throw new AppError(401, "INVALID_CREDENTIALS", "Invalid email or password");
    }

    const userRes = await db.query(
      "SELECT id, name, email, role, token_version, must_change_password FROM orca.users WHERE id = $1",
      [userId]
    );
    const user = userRes.rows[0];
    const eventsRows = await fetchAccessibleEvents(userId, user.role);

    const token = signUserToken(user);
    res.cookie(config.cookie.name, token, config.cookie.options);

    return res.status(200).json({
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        isAdmin: isAdminRole(user.role) || eventsRows.some((ev) => isAdminRole(ev.role)),
        mustChangePassword: Boolean(user.must_change_password),
      },
      events: eventsRows.map((ev) => ({
        id: ev.id,
        name: ev.name,
        role: isAdminRole(user.role) ? user.role : ev.role,
        testMode: ev.test_mode,
        eventDate: ev.event_date,
        isClosed: ev.is_closed,
      })),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/auth/logout
 * Invalidates existing JWTs and clears the session cookie.
 */
router.post("/auth/logout", async (req, res, next) => {
  try {
    const token = req.cookies?.[config.cookie.name];

    if (token) {
      try {
        const payload = jwt.verify(token, config.jwt.secret);
        if (payload.sub) {
          await db.query(
            `UPDATE orca.users
             SET token_version = token_version + 1
             WHERE id = $1`,
            [payload.sub]
          );
        }
      } catch (err) {
        if (!["TokenExpiredError", "JsonWebTokenError", "NotBeforeError"].includes(err.name)) {
          throw err;
        }
      }
    }

    res.clearCookie(config.cookie.name, {
      httpOnly: true,
      sameSite: config.cookie.options.sameSite,
      secure: config.cookie.options.secure,
    });

    return res.status(200).json({ ok: true });
  } catch (err) {
    res.clearCookie(config.cookie.name, {
      httpOnly: true,
      sameSite: config.cookie.options.sameSite,
      secure: config.cookie.options.secure,
    });
    next(err);
  }
});

/**
 * GET /api/auth/me
 * Returns authenticated user details and accessible events.
 */
router.get("/auth/me", requireAuth, async (req, res, next) => {
  try {
    const eventsRows = await fetchAccessibleEvents(req.user.id, req.user.role);

    return res.status(200).json({
      user: {
        ...req.user,
        isAdmin: req.user.isAdmin || eventsRows.some((ev) => isAdminRole(ev.role)),
      },
      events: eventsRows.map((ev) => ({
        id: ev.id,
        name: ev.name,
        role: isAdminRole(req.user.role) ? req.user.role : ev.role,
        testMode: ev.test_mode,
        eventDate: ev.event_date,
        isClosed: ev.is_closed,
      })),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/auth/change-password
 * Self-service password change for any logged-in user (Head, Coordinator, Volunteer).
 * Verifies current password, updates hash, clears must_change_password,
 * invalidates stale tokens via token_version, and refreshes current session cookie.
 */
router.post(
  "/auth/change-password",
  requireAuth,
  validate({ body: changePasswordSchema }),
  async (req, res, next) => {
    try {
      const { currentPassword, newPassword } = req.body;

      if (currentPassword === newPassword) {
        throw new AppError(400, "PASSWORD_SAME", "New password must be different from your current password");
      }

      const updatedUser = await db.withTransaction(async (client) => {
        const userRes = await client.query(
          "SELECT id, name, email, password_hash FROM orca.users WHERE id = $1 AND is_active = true FOR UPDATE",
          [req.user.id]
        );
        if (userRes.rows.length === 0) {
          throw new AppError(401, "UNAUTHORIZED", "User account not found or inactive");
        }

        const valid = await auth.verifyPassword(userRes.rows[0].password_hash, currentPassword);
        if (!valid) {
          throw new AppError(401, "INVALID_CURRENT_PASSWORD", "Current password is incorrect");
        }

        const newHash = await auth.hashPassword(newPassword);
        const upd = await client.query(
          `UPDATE orca.users
           SET password_hash = $1,
               must_change_password = false,
               password_changed_at = now(),
               token_version = token_version + 1
           WHERE id = $2
           RETURNING id, name, email, role, token_version, must_change_password`,
          [newHash, req.user.id]
        );
        return upd.rows[0];
      });

      // Refresh cookie for the current browser while invalidating all prior tokens
      const newToken = signUserToken(updatedUser);
      res.cookie(config.cookie.name, newToken, config.cookie.options);

      return res.status(200).json({
        ok: true,
        mustChangePassword: false,
        message: "Password updated successfully.",
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/auth/accept-invite
 */
router.post(
  "/auth/accept-invite",
  validate({ body: acceptInviteSchema }),
  async (req, res, next) => {
    try {
      const { token, name, password } = req.body;

      const userId = await db.withTransaction(async (client) => {
        const uid = await auth.acceptInvite(client, token, name, password);
        if (!uid) return null;

        const invRes = await client.query(
          "SELECT event_id, role FROM orca.invites WHERE token_hash = $1",
          [auth.hashToken(token)]
        );
        if (invRes.rows.length > 0) {
          await client.query(
            "UPDATE orca.users SET role = $1::orca.user_role WHERE id = $2",
            [invRes.rows[0].role, uid]
          );
          await client.query(
            `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
             VALUES ($1, $2, $3, 'status', 'Team member accepted invitation')`,
            [invRes.rows[0].event_id, uid, name]
          );
        }
        return uid;
      });

      if (!userId) {
        throw new AppError(400, "INVALID_TOKEN", "Invite link is invalid or has expired");
      }

      return res.status(200).json({
        ok: true,
        message: "Invite accepted successfully. Please sign in.",
        userId,
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/auth/forgot-password
 */
router.post(
  "/auth/forgot-password",
  recoveryLimiter,
  validate({ body: forgotPasswordSchema }),
  async (req, res, next) => {
    try {
      const { email } = req.body;

      const resetToken = emailStub.isAvailable()
        ? await db.withTransaction((client) => auth.startPasswordReset(client, email.toLowerCase()))
        : null;

      if (resetToken) {
        await emailStub.sendPasswordResetEmail({ toEmail: email, token: resetToken });
      }

      return res.status(200).json({
        ok: true,
        message:
          "If an account exists for this email, a reset link has been sent. In ORCA production, please contact any Head or Coordinator to reset your password.",
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/auth/reset-password
 */
router.post(
  "/auth/reset-password",
  recoveryLimiter,
  validate({ body: resetPasswordSchema }),
  async (req, res, next) => {
    try {
      const { token, password } = req.body;

      const success = await db.withTransaction((client) =>
        auth.finishPasswordReset(client, token, password)
      );

      if (!success) {
        throw new AppError(400, "INVALID_TOKEN", "Reset token is invalid or has expired");
      }

      return res.status(200).json({
        ok: true,
        message: "Password has been reset successfully. Please sign in.",
      });
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
