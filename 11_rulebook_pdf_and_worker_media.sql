-- =====================================================================
-- ORCA | Migration 11: Per-Event Rulebook PDF (Cloudinary + Postgres)
--        and Outbound Worker Document Metadata on reply_answers
-- Safe to run repeatedly (idempotent). Never drops existing data.
-- =====================================================================

BEGIN;
SET LOCAL search_path = orca, public;

-- 1. Per-event rulebook PDF metadata columns on orca.events
ALTER TABLE events
    ADD COLUMN IF NOT EXISTS rulebook_pdf_url        TEXT,
    ADD COLUMN IF NOT EXISTS rulebook_pdf_public_id  TEXT,
    ADD COLUMN IF NOT EXISTS rulebook_pdf_filename   TEXT,
    ADD COLUMN IF NOT EXISTS rulebook_pdf_updated_at TIMESTAMPTZ;

-- 2. Outbound WhatsApp document attachment metadata on orca.reply_answers
ALTER TABLE reply_answers
    ADD COLUMN IF NOT EXISTS media_type TEXT,
    ADD COLUMN IF NOT EXISTS media_url  TEXT,
    ADD COLUMN IF NOT EXISTS mime_type  TEXT,
    ADD COLUMN IF NOT EXISTS file_name  TEXT;

COMMIT;
