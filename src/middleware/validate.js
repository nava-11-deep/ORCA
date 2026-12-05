/**
 * ORCA | Request validation middleware using Zod
 *
 * Validates req.body, req.query, or req.params.
 * Returns 400 with field-level error messages in consistent JSON format:
 * { error: { code: 'VALIDATION_ERROR', message: 'Validation failed', fields: { [field]: message } } }
 */
const { AppError } = require("./errors");

function validate({ body, query, params }) {
  return (req, _res, next) => {
    try {
      if (body) {
        req.body = body.parse(req.body);
      }
      if (query) {
        req.query = query.parse(req.query);
      }
      if (params) {
        req.params = params.parse(req.params);
      }
      next();
    } catch (err) {
      const issues = err.issues || err.errors;
      if (issues && Array.isArray(issues)) {
        const fields = {};
        for (const issue of issues) {
          const path = (issue.path && issue.path.join(".")) || "value";
          fields[path] = issue.message;
        }
        return next(new AppError(400, "VALIDATION_ERROR", "Validation failed", fields));
      }
      return next(err);
    }
  };
}

module.exports = { validate };
