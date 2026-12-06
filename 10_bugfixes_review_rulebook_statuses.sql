-- =====================================================================
-- ORCA | Migration 10: Status Transitions, Activity Log Context,
--        Human Review Queue Tracking & Persistent Event Rulebook
-- Safe to run repeatedly (idempotent). Never drops existing data.
-- =====================================================================

ALTER TYPE orca.activity_kind ADD VALUE IF NOT EXISTS 'human_review';
ALTER TYPE orca.activity_kind ADD VALUE IF NOT EXISTS 'rulebook';
ALTER TYPE orca.activity_kind ADD VALUE IF NOT EXISTS 'device';

BEGIN;
SET LOCAL search_path = orca, public;

-- 1. Persistent Event Rulebook columns on orca.events
ALTER TABLE events
    ADD COLUMN IF NOT EXISTS rulebook_content    TEXT,
    ADD COLUMN IF NOT EXISTS rulebook_title      TEXT NOT NULL DEFAULT 'Event Rulebook',
    ADD COLUMN IF NOT EXISTS rulebook_version    INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS rulebook_updated_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS rulebook_updated_by UUID REFERENCES users(id) ON DELETE SET NULL;

-- 2. Human Review tracking on orca.reply_classifications
ALTER TABLE reply_classifications
    ADD COLUMN IF NOT EXISTS review_status   TEXT NOT NULL DEFAULT 'resolved',
    ADD COLUMN IF NOT EXISTS resolved_by     UUID REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS resolved_at     TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS resolution_note TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_rc_review_status' AND conrelid = 'orca.reply_classifications'::regclass
    ) THEN
        ALTER TABLE orca.reply_classifications
            ADD CONSTRAINT chk_rc_review_status
            CHECK (review_status IN ('pending', 'resolved', 'dismissed'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_rc_review_pending
    ON reply_classifications(reply_id, created_at DESC)
    WHERE review_status = 'pending';

-- Mark historical unresolved HUMAN_REVIEW / API_FAILURE entries as pending if not yet answered
UPDATE reply_classifications rc
SET review_status = 'pending'
WHERE rc.resolved_at IS NULL
  AND rc.review_status = 'resolved'
  AND COALESCE(rc.category, '') ~* '(HUMAN_REVIEW|API_FAILURE)'
  AND NOT EXISTS (
      SELECT 1 FROM reply_answers ra
      WHERE ra.reply_id = rc.reply_id
  );

-- 3. Activity Log event_type + automatic normalization (prevents NULL/'undefined' logs)
ALTER TABLE activity_log
    ADD COLUMN IF NOT EXISTS event_type TEXT;

CREATE OR REPLACE FUNCTION trg_activity_log_normalize() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.actor_label := COALESCE(
        NULLIF(btrim(NEW.actor_label), ''),
        CASE
            WHEN NEW.kind IN ('reply', 'opt_out') THEN 'AI Classifier'
            ELSE 'System'
        END
    );

    IF NEW.actor_label = 'ORCA AI' THEN
        NEW.actor_label := 'AI Classifier';
    END IF;

    NEW.event_type := COALESCE(
        NULLIF(btrim(NEW.event_type), ''),
        CASE NEW.kind::text
            WHEN 'send' THEN 'Campaign Sent'
            WHEN 'retry' THEN 'Delivery Retried'
            WHEN 'reply' THEN 'Inbound Reply'
            WHEN 'reply_sent' THEN 'Reply Sent'
            WHEN 'opt_out' THEN 'Contact Opted Out'
            WHEN 'opt_out_reversed' THEN 'Opt-out Reversed'
            WHEN 'status' THEN 'Status Changed'
            WHEN 'human_review' THEN 'Human Review Resolved'
            WHEN 'rulebook' THEN 'Rulebook Updated'
            WHEN 'group' THEN 'Group Updated'
            WHEN 'exclude' THEN 'Exclusion Changed'
            WHEN 'export' THEN 'Contacts Exported'
            WHEN 'faq' THEN 'FAQ Updated'
            WHEN 'import' THEN 'Contacts Imported'
            WHEN 'delete_data' THEN 'Personal Data Erased'
            WHEN 'allocation' THEN 'Participant Assigned'
            WHEN 'team' THEN 'Team Updated'
            WHEN 'device' THEN 'Device Updated'
            ELSE 'Activity Recorded'
        END
    );

    NEW.detail := COALESCE(NULLIF(btrim(NEW.detail), ''), NEW.event_type);
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_activity_log_norm ON activity_log;
CREATE TRIGGER trg_activity_log_norm
    BEFORE INSERT OR UPDATE ON activity_log
    FOR EACH ROW EXECUTE FUNCTION trg_activity_log_normalize();

UPDATE activity_log
SET actor_label = CASE
        WHEN NULLIF(btrim(actor_label), '') IS NULL THEN 'System'
        WHEN actor_label = 'ORCA AI' THEN 'AI Classifier'
        ELSE actor_label
    END,
    event_type = COALESCE(
        NULLIF(btrim(event_type), ''),
        CASE kind::text
            WHEN 'send' THEN 'Campaign Sent'
            WHEN 'retry' THEN 'Delivery Retried'
            WHEN 'reply' THEN 'Inbound Reply'
            WHEN 'reply_sent' THEN 'Reply Sent'
            WHEN 'opt_out' THEN 'Contact Opted Out'
            WHEN 'opt_out_reversed' THEN 'Opt-out Reversed'
            WHEN 'status' THEN 'Status Changed'
            WHEN 'human_review' THEN 'Human Review Resolved'
            WHEN 'rulebook' THEN 'Rulebook Updated'
            WHEN 'group' THEN 'Group Updated'
            WHEN 'exclude' THEN 'Exclusion Changed'
            WHEN 'export' THEN 'Contacts Exported'
            WHEN 'faq' THEN 'FAQ Updated'
            WHEN 'import' THEN 'Contacts Imported'
            WHEN 'delete_data' THEN 'Personal Data Erased'
            WHEN 'allocation' THEN 'Participant Assigned'
            WHEN 'team' THEN 'Team Updated'
            WHEN 'device' THEN 'Device Updated'
            ELSE 'Activity Recorded'
        END
    )
WHERE event_type IS NULL OR NULLIF(btrim(actor_label), '') IS NULL OR actor_label = 'ORCA AI';

-- 4. Fix contact status transition trigger: undecided/question moves contact back to PENDING (from INTERESTED/NOT_INTERESTED)
CREATE OR REPLACE FUNCTION trg_classification_applies() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r orca.inbound_replies%ROWTYPE; c orca.contacts%ROWTYPE;
BEGIN
    SELECT * INTO r FROM orca.inbound_replies WHERE id = NEW.reply_id;
    SELECT * INTO c FROM orca.contacts WHERE id = r.contact_id;

    IF NEW.intent = 'opted_out' THEN
        IF NOT c.is_opted_out THEN
            UPDATE orca.contacts
               SET is_opted_out = true,
                   intent = NULL,
                   intent_confidence = NULL,
                   intent_source = NULL,
                   response_status = 'NOT_INTERESTED'
             WHERE id = c.id;
            INSERT INTO orca.do_not_contact (event_id, contact_id, phone_hash, email_hash, reason)
            VALUES (r.event_id, c.id,
                    CASE WHEN c.phone IS NOT NULL THEN digest(c.phone, 'sha256') END,
                    CASE WHEN c.email IS NOT NULL THEN digest(lower(c.email::text), 'sha256') END,
                    'Replied STOP')
            ON CONFLICT DO NOTHING;
            INSERT INTO orca.activity_log (event_id, contact_id, actor_label, kind, event_type, detail)
            VALUES (r.event_id, c.id, 'System', 'opt_out', 'Contact Opted Out',
                    c.name || COALESCE(' (' || c.phone || ')', '') || ' replied STOP · moved to NOT_INTERESTED / opted out');
        END IF;
    ELSE
        UPDATE orca.contacts
           SET intent = NEW.intent,
               intent_confidence = NEW.confidence,
               intent_source = NEW.source,
               response_status = CASE
                   WHEN NEW.intent = 'interested' THEN 'INTERESTED'::orca.participant_status
                   WHEN NEW.intent = 'declined' THEN 'NOT_INTERESTED'::orca.participant_status
                   WHEN NEW.intent IN ('undecided', 'question') THEN 'PENDING'::orca.participant_status
                   ELSE response_status
               END
         WHERE id = c.id AND NOT is_opted_out;
    END IF;
    RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION trg_sync_contact_category() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.is_opted_out OR NEW.intent = 'declined' OR NEW.response_status = 'NOT_INTERESTED' THEN
        NEW.contact_category := 'NOT_INTERESTED';
    ELSIF NEW.intent = 'interested' OR NEW.response_status = 'INTERESTED' THEN
        NEW.contact_category := 'INTERESTED';
    ELSIF NEW.intent IN ('undecided', 'question') OR NEW.response_status = 'NEED_TIME_TO_DECIDE' THEN
        NEW.contact_category := 'UNDECIDED';
    ELSIF NEW.response_status = 'PENDING' AND NEW.intent IS NULL THEN
        NEW.contact_category := 'NO_REPLY';
    ELSIF NEW.contact_category IS NULL OR NEW.invitation_sent_at IS NOT NULL OR NEW.response_status = 'NOT_CONTACTED' THEN
        IF NEW.intent IS NULL AND NOT NEW.is_opted_out THEN
            NEW.contact_category := 'NO_REPLY';
        END IF;
    END IF;
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_contacts_sync_category ON contacts;
CREATE TRIGGER trg_contacts_sync_category
    BEFORE INSERT OR UPDATE OF intent, is_opted_out, invitation_sent_at, response_status ON contacts
    FOR EACH ROW EXECUTE FUNCTION trg_sync_contact_category();

COMMIT;
