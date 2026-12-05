/**
 * ORCA | Express Application Definition
 *
 * Configures security headers, body parsing, cookies, routes, and error handling.
 * Exported for supertest integration testing.
 */
const express = require("express");
const path = require("path");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");
const config = require("./config");
const { notFoundHandler, errorHandler } = require("./middleware/errors");

const healthRoutes = require("./routes/health");
const authRoutes = require("./routes/auth");
const eventsRoutes = require("./routes/events");
const teamRoutes = require("./routes/team");
const contactsImportRoutes = require("./routes/contacts_import");
const groupsRoutes = require("./routes/groups");
const contactsActionsRoutes = require("./routes/contacts_actions");
const campaignsRoutes = require("./routes/campaigns");
const repliesFaqsRoutes = require("./routes/replies_faqs");
const viewsAnalyticsRoutes = require("./routes/views_analytics");
const whatsappRoutes = require("./routes/whatsapp");
const testAccessRoutes = require("./routes/test_access");

const app = express();

// Render terminates TLS at one trusted proxy hop; req.protocol must reflect HTTPS
// so pairing never instructs local workers to send bearer tokens over plain HTTP.
app.set("trust proxy", config.isProd ? 1 : false);

// Security headers. The current SPA still uses inline scripts/handlers, so unsafe-inline
// is retained for compatibility while external script sources and dangerous embedding
// capabilities are restricted. A nonce-based CSP requires a future handler refactor.
app.use(
  helmet({
    contentSecurityPolicy: false,
  })
);

// Cookie parsing for JWT session tokens
app.use(cookieParser());

// Limit JSON request body size
app.use(express.json({ limit: config.bodyLimit }));

// Serve frontend static assets from public/ directory
app.use(express.static(path.join(__dirname, "..", "public")));

// Mount API routes under /api
app.use("/api", healthRoutes);
app.use("/api", authRoutes);
app.use("/api", eventsRoutes);
app.use("/api", teamRoutes);
app.use("/api", contactsImportRoutes);
app.use("/api", groupsRoutes);
app.use("/api", contactsActionsRoutes);
app.use("/api", campaignsRoutes);
app.use("/api", repliesFaqsRoutes);
app.use("/api", viewsAnalyticsRoutes);
app.use("/api", whatsappRoutes);
// Authorization verification routes: never expose in production
if (!config.isProd) {
  app.use("/api", testAccessRoutes);
}

// Root route fallback to index.html if static middleware didn't intercept
app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "..", "public", "index.html"));
});

// Catch 404 for unknown endpoints
app.use(notFoundHandler);

// Central error handler
app.use(errorHandler);

module.exports = app;
