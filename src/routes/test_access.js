/**
 * ORCA | Verification routes for authorization middleware
 *
 * Used to verify requireEvent and requireRole behavior.
 */
const express = require("express");
const router = express.Router();
const { requireAuth, requireEvent, requireRole } = require("../middleware/auth");

// Event-protected endpoint (any volunteer or coordinator belonging to the event)
router.get("/test/event-access", requireAuth, requireEvent, (req, res) => {
  res.status(200).json({
    status: "ok",
    userId: req.user.id,
    eventId: req.event.id,
    role: req.event.role,
  });
});

// Coordinator-only endpoint
router.get(
  "/test/coordinator-only",
  requireAuth,
  requireEvent,
  requireRole("coordinator"),
  (req, res) => {
    res.status(200).json({
      status: "ok",
      message: "Coordinator access granted",
      role: req.event.role,
    });
  }
);

module.exports = router;
