/**
 * ORCA | Authentication and Authorization Middleware
 *
 * Enforces security rules:
 * - JWT verification from httpOnly cookie + token_version check.
 * - Role normalization across HEAD, COORDINATOR, and VOLUNTEER.
 * - Heads and Coordinators share identical, full administrative authority.
 * - Event membership & isolation checks via X-Event-Id header.
 * - Login rate limiting.
 */
const jwt = require("jsonwebtoken");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const config = require("../config");
const db = require("../db");
const { AppError } = require("./errors");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ADMIN_ROLES = new Set(["head", "coordinator"]);

function normalizeRole(role) {
  const r = String(role || "").trim().toLowerCase();
  if (r === "head" || r === "coordinator" || r === "volunteer") return r;
  return null;
}

function isAdminRole(role) {
  return ADMIN_ROLES.has(String(role || "").trim().toLowerCase());
}

/**
 * Validates the JWT in the httpOnly cookie and loads active user details.
 */
async function requireAuth(req, _res, next) {
  try {
    const token = req.cookies ? req.cookies[config.cookie.name] : null;
    if (!token) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required");
    }

    let payload;
    try {
      payload = jwt.verify(token, config.jwt.secret);
    } catch (jwtErr) {
      if (jwtErr.name === "TokenExpiredError") {
        throw new AppError(401, "UNAUTHORIZED", "Session expired. Please log in again");
      }
      throw new AppError(401, "UNAUTHORIZED", "Invalid session token");
    }

    if (!payload.sub) {
      throw new AppError(401, "UNAUTHORIZED", "Invalid session payload");
    }

    const result = await db.query(
      `SELECT id, name, email, role, is_active, token_version, must_change_password
       FROM orca.users
       WHERE id = $1`,
      [payload.sub]
    );

    if (result.rows.length === 0 || !result.rows[0].is_active) {
      throw new AppError(401, "UNAUTHORIZED", "User account is inactive or not found");
    }

    const user = result.rows[0];
    if (!Number.isInteger(payload.ver) || payload.ver !== user.token_version) {
      throw new AppError(
        401,
        "UNAUTHORIZED",
        "Session is no longer valid. Please log in again"
      );
    }

    req.user = {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role || "volunteer",
      isAdmin: isAdminRole(user.role),
      mustChangePassword: Boolean(user.must_change_password),
    };

    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Validates X-Event-Id header and verifies access to that event.
 * Heads and Coordinators have full equal administrative access to all events.
 * Volunteers must be members of the event in orca.event_members.
 */
async function requireEvent(req, _res, next) {
  try {
    if (!req.user) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication required prior to event verification");
    }

    const eventId = req.get("X-Event-Id");
    if (!eventId) {
      throw new AppError(400, "MISSING_EVENT_HEADER", "X-Event-Id header is required");
    }
    if (!UUID_REGEX.test(eventId)) {
      throw new AppError(400, "INVALID_EVENT_ID", "X-Event-Id must be a valid UUID");
    }

    const { rows } = await db.query(
      "SELECT role FROM orca.event_members WHERE event_id = $1 AND user_id = $2",
      [eventId, req.user.id]
    );

    if (rows.length === 0) {
      if (isAdminRole(req.user.role)) {
        const evCheck = await db.query("SELECT id FROM orca.events WHERE id = $1", [eventId]);
        if (evCheck.rows.length === 0) {
          throw new AppError(404, "EVENT_NOT_FOUND", "Event not found");
        }
        req.event = {
          id: eventId,
          role: req.user.role,
          isAdmin: true,
        };
        return next();
      }
      throw new AppError(403, "FORBIDDEN", "You are not a member of this event");
    }

    const effectiveRole = isAdminRole(req.user.role) ? req.user.role : rows[0].role;
    req.event = {
      id: eventId,
      role: effectiveRole,
      isAdmin: isAdminRole(effectiveRole),
    };

    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Requires an administrative role ('head' or 'coordinator' — equal authority)
 * or a specific role.
 */
function requireRole(role) {
  return (req, _res, next) => {
    if (!req.event) {
      return next(new AppError(500, "INTERNAL_SERVER_ERROR", "requireEvent must run before requireRole"));
    }

    if (isAdminRole(role)) {
      if (!isAdminRole(req.event.role)) {
        return next(new AppError(403, "FORBIDDEN", "Access requires coordinator role (Head or Coordinator) in this event"));
      }
      return next();
    }

    if (req.event.role !== role) {
      return next(new AppError(403, "FORBIDDEN", `Access requires ${role} role in this event`));
    }

    next();
  };
}

function requireAdmin(req, _res, next) {
  if (!req.user) {
    return next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
  }
  const effectiveAdmin = req.event ? isAdminRole(req.event.role) : isAdminRole(req.user.role);
  if (!effectiveAdmin) {
    return next(new AppError(403, "FORBIDDEN", "Access requires Head or Coordinator role"));
  }
  next();
}

/**
 * Rate limiter for login endpoint (10 attempts per 15 minutes per IP + email).
 */
function createLoginLimiter(options = {}) {
  return rateLimit({
    windowMs: options.windowMs || config.rateLimit.windowMs,
    max: options.max || config.rateLimit.maxAttempts,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { keyGeneratorIpFallback: false },
    keyGenerator: (req) => {
      const email = req.body && req.body.email ? String(req.body.email).toLowerCase().trim() : "";
      const clientIp = ipKeyGenerator(req.ip || req.socket.remoteAddress || "127.0.0.1");
      return `${clientIp}:${email}`;
    },
    handler: (_req, _res, next) => {
      next(new AppError(429, "RATE_LIMIT_EXCEEDED", "Too many login attempts. Please try again in 15 minutes"));
    },
    ...options,
  });
}

const loginLimiter = createLoginLimiter();

module.exports = {
  ADMIN_ROLES,
  normalizeRole,
  isAdminRole,
  requireAuth,
  requireEvent,
  requireRole,
  requireAdmin,
  createLoginLimiter,
  loginLimiter,
};
