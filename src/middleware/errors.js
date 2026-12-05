/**
 * ORCA | Central error handling middleware
 *
 * Enforces rule:
 * Consistent JSON { error: { code, message, fields? } }, no stack traces to the client.
 */

// Custom application error class
class AppError extends Error {
  constructor(statusCode, code, message, fields = undefined) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.fields = fields;
  }
}

// 404 handler for unmatched routes
function notFoundHandler(req, res, _next) {
  res.status(404).json({
    error: {
      code: "NOT_FOUND",
      message: `Cannot ${req.method} ${req.originalUrl}`,
    },
  });
}

// Central error handler
function errorHandler(err, req, res, _next) {
  // If headers were already sent, delegate to Express default handler
  if (res.headersSent) {
    return _next(err);
  }

  // Handle body-parser payload too large
  if (err.type === "entity.too.large" || err.status === 413) {
    return res.status(413).json({
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message: "Request payload exceeds allowed limit",
      },
    });
  }

  // Handle malformed JSON body
  if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
    return res.status(400).json({
      error: {
        code: "INVALID_JSON",
        message: "Malformed JSON in request body",
      },
    });
  }

  // Handle custom AppError
  if (err instanceof AppError) {
    const errorBody = {
      code: err.code,
      message: err.message,
    };
    if (err.fields) {
      errorBody.fields = err.fields;
    }
    return res.status(err.statusCode).json({ error: errorBody });
  }

  // Generic/Internal error - never send stack trace to client
  console.error("Unhandled Server Error:", err);
  return res.status(500).json({
    error: {
      code: "INTERNAL_SERVER_ERROR",
      message: "An internal server error occurred",
    },
  });
}

module.exports = {
  AppError,
  notFoundHandler,
  errorHandler,
};
