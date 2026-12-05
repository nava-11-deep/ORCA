/**
 * ORCA | Contacts Import Routes
 */
const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const { z } = require("zod");
const router = express.Router();

const db = require("../db");
const { AppError } = require("../middleware/errors");
const { validate } = require("../middleware/validate");
const { requireAuth, requireEvent } = require("../middleware/auth");
const { normalizePhone, normalizeEmail, parseFileBuffer, E164_REGEX } = require("../services/importParser");

const STAGING_DIR = path.join(__dirname, "..", "..", "scratch", "import_staging");
if (!fs.existsSync(STAGING_DIR)) {
  fs.mkdirSync(STAGING_DIR, { recursive: true });
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (![".csv", ".xlsx"].includes(ext)) {
      return cb(new AppError(400, "INVALID_FILE_TYPE", "Only .csv and .xlsx files are supported. Legacy .xls files must be saved as .xlsx first."));
    }
    cb(null, true);
  },
});

const issueItemSchema = z
  .object({
    issueId: z.string().uuid("Invalid issue ID"),
    decision: z.enum(["merge", "keep", "skip", "fix"]).optional(),
    resolution: z.enum(["merge", "keep", "skip", "fix"]).optional(),
    fixedPhone: z.string().optional(),
  })
  .transform((d) => ({
    issueId: d.issueId,
    decision: d.decision || d.resolution,
    fixedPhone: d.fixedPhone,
  }));

const issuesSchema = z
  .object({
    decisions: z.array(issueItemSchema).optional(),
    resolutions: z.array(issueItemSchema).optional(),
  })
  .transform((b) => ({
    decisions: b.decisions || b.resolutions || [],
  }))
  .refine((b) => b.decisions.length >= 1, {
    message: "At least one decision must be provided",
  });

const commitSchema = z
  .object({
    consent: z.boolean().optional(),
    consentConfirmed: z.boolean().optional(),
    assignMode: z.enum(["self", "unassigned", "auto_balanced"]).optional(),
  })
  .refine((d) => d.consent === true || d.consentConfirmed === true, {
    message: "You must confirm that contacts agreed to be reached",
  });

router.get("/contacts/import/template", (_req, res) => {
  const sampleCsv = `Name,College,Phone,Email\nRahul Sharma,IIT Madras,+919876543210,rahul.sharma@example.edu\nPriya Nair,NIT Trichy,+919876543211,priya.nair@example.edu\nSneha Iyer,VIT,+919876543212,sneha.iyer@example.edu\n`;
  res.setHeader("Content-Type", "text/csv");
  res.setHeader("Content-Disposition", 'attachment; filename="orca_contacts_template.csv"');
  return res.status(200).send(sampleCsv);
});

router.post(
  "/contacts/import/upload",
  requireAuth,
  requireEvent,
  upload.single("file"),
  async (req, res, next) => {
    try {
      if (!req.file) {
        throw new AppError(400, "MISSING_FILE", "Please choose a file to upload");
      }

      const rows = await parseFileBuffer(req.file.buffer, req.file.originalname);
      if (rows.length === 0) {
        throw new AppError(400, "EMPTY_FILE", "The uploaded spreadsheet contains no data rows");
      }

      const batchResult = await db.withTransaction(async (client) => {
        const batchRes = await client.query(
          `INSERT INTO orca.import_batches (event_id, uploaded_by, file_name, status, rows_total)
           VALUES ($1, $2, $3, 'review', $4)
           RETURNING id`,
          [req.event.id, req.user.id, req.file.originalname, rows.length]
        );
        const batchId = batchRes.rows[0].id;

        const readyRows = [];
        const detectedIssues = [];

        for (const row of rows) {
          const normPhone = normalizePhone(row.rawPhone);
          const normEmail = normalizeEmail(row.rawEmail);

          let matchedContact = null;
          if (normPhone || normEmail) {
            const dupRes = await client.query(
              `SELECT id, name FROM orca.contacts
               WHERE event_id = $1
                 AND personal_data_deleted_at IS NULL
                 AND (($2::text IS NOT NULL AND phone = $2) OR ($3::citext IS NOT NULL AND email = $3))
               LIMIT 1`,
              [req.event.id, normPhone, normEmail]
            );
            if (dupRes.rows.length > 0) {
              matchedContact = dupRes.rows[0];
            }
          }

          if (matchedContact) {
            detectedIssues.push({
              rowNumber: row.rowNumber,
              rawRow: { ...row, phone: normPhone, email: normEmail },
              issueType: "duplicate",
              reason: `Duplicate of ${matchedContact.name}`,
              matchedContactId: matchedContact.id,
            });
          } else if (!normPhone) {
            detectedIssues.push({
              rowNumber: row.rowNumber,
              rawRow: { ...row, phone: null, email: normEmail },
              issueType: "phone_missing",
              reason: "Phone number is missing",
              matchedContactId: null,
            });
          } else if (!E164_REGEX.test(normPhone)) {
            detectedIssues.push({
              rowNumber: row.rowNumber,
              rawRow: { ...row, phone: normPhone, email: normEmail },
              issueType: "phone_invalid",
              reason: `Phone "${row.rawPhone}" is not valid E.164`,
              matchedContactId: null,
            });
          } else {
            readyRows.push({
              ...row,
              phone: normPhone,
              email: normEmail,
            });
          }
        }

        const savedIssues = [];
        for (const iss of detectedIssues) {
          const issRes = await client.query(
            `INSERT INTO orca.import_issues
             (batch_id, row_number, raw_row, issue_type, reason, matched_contact_id)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING id, row_number, issue_type, reason, matched_contact_id, raw_row`,
            [batchId, iss.rowNumber, JSON.stringify(iss.rawRow), iss.issueType, iss.reason, iss.matchedContactId]
          );
          savedIssues.push(issRes.rows[0]);
        }

        await client.query(
          "UPDATE orca.import_batches SET rows_ready = $1 WHERE id = $2",
          [readyRows.length, batchId]
        );

        const stagingPath = path.join(STAGING_DIR, `${batchId}.json`);
        fs.writeFileSync(
          stagingPath,
          JSON.stringify({ batchId, readyRows, eventId: req.event.id, ownerId: req.user.id }),
          "utf8"
        );

        return {
          batchId,
          fileName: req.file.originalname,
          rowsTotal: rows.length,
          rowsReady: readyRows.length,
          issues: savedIssues,
        };
      });

      return res.status(201).json(batchResult);
    } catch (err) {
      next(err);
    }
  }
);

router.patch(
  "/contacts/import/:batchId/issues",
  requireAuth,
  requireEvent,
  validate({ body: issuesSchema }),
  async (req, res, next) => {
    try {
      const { batchId } = req.params;
      const { decisions } = req.body;

      const batchRes = await db.query(
        "SELECT id, status, uploaded_by FROM orca.import_batches WHERE id = $1 AND event_id = $2",
        [batchId, req.event.id]
      );
      if (batchRes.rows.length === 0) {
        throw new AppError(404, "BATCH_NOT_FOUND", "Import batch not found");
      }
      if (!req.event.isAdmin && batchRes.rows[0].uploaded_by !== req.user.id) {
        throw new AppError(403, "FORBIDDEN", "You can only resolve issues for your own import");
      }
      if (batchRes.rows[0].status !== "review" && batchRes.rows[0].status !== "uploaded") {
        throw new AppError(400, "INVALID_STATE", `Cannot update issues for batch in status ${batchRes.rows[0].status}`);
      }

      await db.withTransaction(async (client) => {
        for (const item of decisions) {
          const issRes = await client.query(
            "SELECT id, issue_type, raw_row FROM orca.import_issues WHERE id = $1 AND batch_id = $2",
            [item.issueId, batchId]
          );
          if (issRes.rows.length === 0) continue;

          const currentIssue = issRes.rows[0];
          let updatedRaw = currentIssue.raw_row;
          if (item.decision === "fix" && item.fixedPhone) {
            const norm = normalizePhone(item.fixedPhone);
            updatedRaw = { ...updatedRaw, phone: norm };
          }

          await client.query(
            `UPDATE orca.import_issues
             SET decision = $1, decided_at = now(), raw_row = $2
             WHERE id = $3`,
            [item.decision, JSON.stringify(updatedRaw), item.issueId]
          );
        }

        const countsRes = await client.query(
          `SELECT
             COUNT(*) FILTER (WHERE decision = 'merge') AS merged,
             COUNT(*) FILTER (WHERE decision = 'skip') AS skipped
           FROM orca.import_issues
           WHERE batch_id = $1`,
          [batchId]
        );

        await client.query(
          `UPDATE orca.import_batches
           SET rows_merged = $1, rows_skipped = $2
           WHERE id = $3`,
          [countsRes.rows[0].merged, countsRes.rows[0].skipped, batchId]
        );
      });

      const remainingRes = await db.query(
        "SELECT COUNT(*)::int AS remaining FROM orca.import_issues WHERE batch_id = $1 AND decision IS NULL",
        [batchId]
      );

      return res.status(200).json({
        ok: true,
        batchId,
        resolvedCount: decisions.length,
        remainingIssues: remainingRes.rows[0].remaining,
      });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  "/contacts/import/:batchId/commit",
  requireAuth,
  requireEvent,
  validate({ body: commitSchema }),
  async (req, res, next) => {
    try {
      const { batchId } = req.params;
      const assignMode = req.event.isAdmin ? (req.body.assignMode || "self") : "self";

      const batchRes = await db.query(
        "SELECT * FROM orca.import_batches WHERE id = $1 AND event_id = $2",
        [batchId, req.event.id]
      );
      if (batchRes.rows.length === 0) {
        throw new AppError(404, "BATCH_NOT_FOUND", "Import batch not found");
      }
      const batch = batchRes.rows[0];
      if (!req.event.isAdmin && batch.uploaded_by !== req.user.id) {
        throw new AppError(403, "FORBIDDEN", "You can only commit your own import batch");
      }
      if (batch.status === "imported") {
        throw new AppError(400, "ALREADY_IMPORTED", "This batch has already been imported");
      }

      const unresolvedRes = await db.query(
        "SELECT count(*)::int AS count FROM orca.import_issues WHERE batch_id = $1 AND decision IS NULL",
        [batchId]
      );
      if (unresolvedRes.rows[0].count > 0) {
        throw new AppError(
          400,
          "UNRESOLVED_ISSUES",
          `Cannot commit import: ${unresolvedRes.rows[0].count} issues still need a decision`
        );
      }

      const stagingPath = path.join(STAGING_DIR, `${batchId}.json`);
      let readyRows = [];
      if (fs.existsSync(stagingPath)) {
        const stagedData = JSON.parse(fs.readFileSync(stagingPath, "utf8"));
        readyRows = stagedData.readyRows || [];
      }

      const resolvedIssuesRes = await db.query(
        "SELECT id, decision, raw_row, matched_contact_id FROM orca.import_issues WHERE batch_id = $1",
        [batchId]
      );

      const defaultOwnerId = assignMode === "unassigned" ? null : req.user.id;

      const commitResult = await db.withTransaction(async (client) => {
        let insertedCount = 0;

        for (const r of readyRows) {
          await client.query(
            `INSERT INTO orca.contacts
             (event_id, owner_id, name, college, phone, email, import_batch_id, response_status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'NOT_CONTACTED')`,
            [req.event.id, defaultOwnerId, r.name, r.college, r.phone, r.email, batchId]
          );
          insertedCount++;
        }

        for (const row of resolvedIssuesRes.rows) {
          const raw = row.raw_row;
          if (row.decision === "keep" || row.decision === "fix") {
            await client.query(
              `INSERT INTO orca.contacts
               (event_id, owner_id, name, college, phone, email, import_batch_id, response_status)
               VALUES ($1, $2, $3, $4, $5, $6, $7, 'NOT_CONTACTED')`,
              [req.event.id, defaultOwnerId, raw.name, raw.college, raw.phone, raw.email, batchId]
            );
            insertedCount++;
          } else if (row.decision === "merge" && row.matched_contact_id) {
            await client.query(
              `UPDATE orca.contacts
               SET college = COALESCE(college, $1),
                   email = COALESCE(email, $2)
               WHERE id = $3`,
              [raw.college, raw.email, row.matched_contact_id]
            );
          }
        }

        const updatedBatch = await client.query(
          `UPDATE orca.import_batches
           SET status = 'imported',
               consent_confirmed = true,
               imported_at = now(),
               undo_until = now() + interval '24 hours',
               rows_imported = $1
           WHERE id = $2
           RETURNING imported_at, undo_until, rows_imported`,
          [insertedCount, batchId]
        );

        await client.query(
          `INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
           VALUES ($1, $2, $3, 'import', $4)`,
          [
            req.event.id,
            req.user.id,
            req.user.name,
            `${insertedCount} contacts imported from ${batch.file_name}`,
          ]
        );

        return {
          batchId,
          rowsImported: insertedCount,
          importedAt: updatedBatch.rows[0].imported_at,
          undoUntil: updatedBatch.rows[0].undo_until,
        };
      });

      try {
        if (fs.existsSync(stagingPath)) fs.unlinkSync(stagingPath);
      } catch (cleanupError) {
        console.warn("Could not remove committed import staging file:", cleanupError.message);
      }

      return res.status(200).json({ ok: true, ...commitResult });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  "/contacts/import/:batchId/undo",
  requireAuth,
  requireEvent,
  async (req, res, next) => {
    try {
      const { batchId } = req.params;

      const batchCheck = await db.query(
        "SELECT uploaded_by FROM orca.import_batches WHERE id = $1 AND event_id = $2",
        [batchId, req.event.id]
      );
      if (batchCheck.rows.length > 0 && !req.event.isAdmin && batchCheck.rows[0].uploaded_by !== req.user.id) {
        throw new AppError(403, "FORBIDDEN", "You can only undo your own import batch");
      }

      const deletedCount = await db.withTransaction(async (client) => {
        const r = await client.query(
          "SELECT orca.undo_import($1, $2) AS deleted_count",
          [batchId, req.user.id]
        );
        return r.rows[0].deleted_count;
      });
      const stagingPath = path.join(STAGING_DIR, `${batchId}.json`);
      try {
        if (fs.existsSync(stagingPath)) fs.unlinkSync(stagingPath);
      } catch (cleanupError) {
        console.warn("Could not remove undone import staging file:", cleanupError.message);
      }

      return res.status(200).json({
        ok: true,
        batchId,
        deletedCount,
        message: `Import undone. ${deletedCount} contacts removed.`,
      });
    } catch (err) {
      if (err.message && (err.message.includes("24-hour") || err.message.includes("Nothing to undo"))) {
        return next(new AppError(400, "CANNOT_UNDO", err.message));
      }
      next(err);
    }
  }
);

module.exports = router;
