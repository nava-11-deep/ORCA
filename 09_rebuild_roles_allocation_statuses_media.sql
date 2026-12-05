-- =====================================================================
-- ORCA | Migration 09: Roles (HEAD, COORDINATOR, VOLUNTEER),
--        Forced Password Reset State, Participant Allocation,
--        Response Statuses, Multi-Image Campaign Media, Sheets Sync Log
-- Safe to run repeatedly (idempotent). Does not drop production data.
-- =====================================================================

ALTER TYPE orca.user_role ADD VALUE IF NOT EXISTS 'head';
ALTER TYPE orca.activity_kind ADD VALUE IF NOT EXISTS 'allocation';
ALTER TYPE orca.activity_kind ADD VALUE IF NOT EXISTS 'team';

DO $$
BEGIN
    CREATE TYPE orca.participant_status AS ENUM (
        'NOT_CONTACTED',
        'PENDING',
        'INTERESTED',
        'NOT_INTERESTED',
        'NEED_TIME_TO_DECIDE'
    );
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

BEGIN;
SET LOCAL search_path = orca, public;

-- 1. Users: global role, forced temporary password reset flag
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS role orca.user_role NOT NULL DEFAULT 'volunteer',
    ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS password_changed_at timestamptz;

-- Backfill global role for existing users who already hold coordinator/head in event_members
UPDATE users u
SET role = sub.best_role
FROM (
    SELECT user_id,
           CASE WHEN bool_or(role = 'head') THEN 'head'::orca.user_role
                WHEN bool_or(role = 'coordinator') THEN 'coordinator'::orca.user_role
                ELSE 'volunteer'::orca.user_role
           END AS best_role
    FROM event_members
    GROUP BY user_id
) sub
WHERE u.id = sub.user_id
  AND u.role = 'volunteer'
  AND sub.best_role IN ('head', 'coordinator');

-- 2. Contacts: allow unassigned participants (owner_id NULL), safe user deletion,
--    explicit response_status, notes, and allocation metadata
ALTER TABLE contacts ALTER COLUMN owner_id DROP NOT NULL;

ALTER TABLE contacts DROP CONSTRAINT IF EXISTS contacts_owner_id_fkey;
ALTER TABLE contacts
    ADD CONSTRAINT contacts_owner_id_fkey
    FOREIGN KEY (owner_id) REFERENCES orca.users(id) ON DELETE SET NULL;

ALTER TABLE import_batches ALTER COLUMN uploaded_by DROP NOT NULL;
ALTER TABLE import_batches DROP CONSTRAINT IF EXISTS import_batches_uploaded_by_fkey;
ALTER TABLE import_batches
    ADD CONSTRAINT import_batches_uploaded_by_fkey
    FOREIGN KEY (uploaded_by) REFERENCES orca.users(id) ON DELETE SET NULL;

ALTER TABLE campaigns ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE campaigns DROP CONSTRAINT IF EXISTS campaigns_created_by_fkey;
ALTER TABLE campaigns
    ADD CONSTRAINT campaigns_created_by_fkey
    FOREIGN KEY (created_by) REFERENCES orca.users(id) ON DELETE SET NULL;

DO $$
DECLARE
    col_existed boolean;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'orca' AND table_name = 'contacts' AND column_name = 'response_status'
    ) INTO col_existed;

    IF NOT col_existed THEN
        ALTER TABLE orca.contacts
            ADD COLUMN response_status orca.participant_status NOT NULL DEFAULT 'NOT_CONTACTED';

        UPDATE orca.contacts c
        SET response_status = CASE
            WHEN c.is_opted_out OR c.intent = 'declined' THEN 'NOT_INTERESTED'::orca.participant_status
            WHEN c.intent = 'interested' THEN 'INTERESTED'::orca.participant_status
            WHEN c.intent = 'undecided' THEN 'NEED_TIME_TO_DECIDE'::orca.participant_status
            WHEN c.intent = 'question'
              OR EXISTS (SELECT 1 FROM orca.campaign_messages cm WHERE cm.contact_id = c.id)
              OR EXISTS (SELECT 1 FROM orca.inbound_replies ir WHERE ir.contact_id = c.id)
              THEN 'PENDING'::orca.participant_status
            ELSE 'NOT_CONTACTED'::orca.participant_status
        END;
    END IF;
END $$;

ALTER TABLE contacts
    ADD COLUMN IF NOT EXISTS notes text,
    ADD COLUMN IF NOT EXISTS allocated_at timestamptz,
    ADD COLUMN IF NOT EXISTS allocated_by uuid REFERENCES orca.users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_contacts_response_status ON contacts(event_id, response_status);
CREATE INDEX IF NOT EXISTS idx_contacts_unassigned ON contacts(event_id) WHERE owner_id IS NULL AND personal_data_deleted_at IS NULL;

-- 3. Allocation history audit trail
CREATE TABLE IF NOT EXISTS participant_allocations (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id          uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    contact_id        uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    previous_owner_id uuid REFERENCES users(id) ON DELETE SET NULL,
    new_owner_id      uuid REFERENCES users(id) ON DELETE SET NULL,
    allocated_by      uuid REFERENCES users(id) ON DELETE SET NULL,
    method            text NOT NULL DEFAULT 'manual'
                      CHECK (method IN ('manual', 'auto_balanced', 'unassigned', 'member_removed')),
    created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_alloc_event ON participant_allocations(event_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alloc_contact ON participant_allocations(contact_id, created_at DESC);

-- 4. Campaign multi-image attachments & durable storage metadata
ALTER TABLE attachments
    ADD COLUMN IF NOT EXISTS storage_provider text NOT NULL DEFAULT 'local',
    ADD COLUMN IF NOT EXISTS object_key text,
    ADD COLUMN IF NOT EXISTS public_url text;

CREATE TABLE IF NOT EXISTS campaign_attachments (
    campaign_id   uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    attachment_id uuid NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
    sort_order    integer NOT NULL DEFAULT 0,
    PRIMARY KEY (campaign_id, attachment_id)
);
CREATE INDEX IF NOT EXISTS idx_ca_attachment ON campaign_attachments(attachment_id);

-- Backfill any existing banner_attachment_id into campaign_attachments
INSERT INTO campaign_attachments (campaign_id, attachment_id, sort_order)
SELECT id, banner_attachment_id, 0
FROM campaigns
WHERE banner_attachment_id IS NOT NULL
ON CONFLICT (campaign_id, attachment_id) DO NOTHING;

-- 5. Google Sheets sync tracking (no Redis required)
CREATE TABLE IF NOT EXISTS sheet_sync_runs (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id      uuid REFERENCES events(id) ON DELETE CASCADE,
    scope         text NOT NULL DEFAULT 'all',
    status        text NOT NULL CHECK (status IN ('success', 'failed', 'skipped')),
    rows_written  integer NOT NULL DEFAULT 0,
    error_message text,
    triggered_by  uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sheet_sync_created ON sheet_sync_runs(created_at DESC);

-- 6. Update triggers so HEAD and COORDINATOR share identical privileges and response_status stays synced
CREATE OR REPLACE FUNCTION trg_faq_approver_is_coordinator() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status = 'approved' THEN
        IF NOT EXISTS (
            SELECT 1 FROM orca.users u
            WHERE u.id = NEW.approved_by AND u.role IN ('head', 'coordinator')
        ) AND NOT EXISTS (
            SELECT 1 FROM orca.event_members
            WHERE event_id = NEW.event_id AND user_id = NEW.approved_by AND role IN ('head', 'coordinator')
        ) THEN
            RAISE EXCEPTION 'Only a head or coordinator of this event can approve an FAQ answer';
        END IF;
    END IF;
    RETURN NEW;
END $$;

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
            INSERT INTO orca.activity_log (event_id, contact_id, actor_label, kind, detail)
            VALUES (r.event_id, c.id, 'System', 'opt_out', c.name || ' replied STOP · opted out');
        END IF;
    ELSE
        UPDATE orca.contacts
           SET intent = NEW.intent,
               intent_confidence = NEW.confidence,
               intent_source = NEW.source,
               response_status = CASE
                   WHEN NEW.intent = 'interested' THEN 'INTERESTED'::orca.participant_status
                   WHEN NEW.intent = 'declined' THEN 'NOT_INTERESTED'::orca.participant_status
                   WHEN NEW.intent = 'undecided' THEN 'NEED_TIME_TO_DECIDE'::orca.participant_status
                   WHEN NEW.intent = 'question' THEN 'PENDING'::orca.participant_status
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
    ELSIF NEW.contact_category IS NULL OR NEW.invitation_sent_at IS NOT NULL OR NEW.response_status IN ('NOT_CONTACTED', 'PENDING') THEN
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

-- Update owner_stats view to LEFT JOIN users so unassigned contacts are preserved in totals
CREATE OR REPLACE VIEW orca.owner_stats AS
SELECT c.event_id, c.owner_id, COALESCE(u.name, 'Unassigned') AS owner_name, em.role,
       count(*)                                                             AS contacts,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM orca.campaign_messages m WHERE m.contact_id = c.id
                                       AND m.status IN ('sent','delivered','read','failed')))  AS messaged,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM orca.campaign_messages m WHERE m.contact_id = c.id
                                       AND m.status IN ('delivered','read')))                      AS delivered,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM orca.campaign_messages m WHERE m.contact_id = c.id
                                       AND m.status = 'failed')
                          AND NOT EXISTS (SELECT 1 FROM orca.campaign_messages m WHERE m.contact_id = c.id
                                       AND m.status IN ('delivered','read')))                      AS failed,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM orca.campaign_messages m WHERE m.contact_id = c.id
                                       AND m.status = 'queued'))                         AS queued,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM orca.inbound_replies r WHERE r.contact_id = c.id)) AS replies,
       count(*) FILTER (WHERE c.intent = 'interested')                      AS interested,
       count(*) FILTER (WHERE c.intent = 'question')                        AS questions,
       count(*) FILTER (WHERE c.intent = 'undecided')                       AS undecided,
       count(*) FILTER (WHERE c.intent = 'declined')                        AS declined,
       count(*) FILTER (WHERE c.is_opted_out)                               AS opted_out
FROM orca.contacts c
LEFT JOIN orca.users u ON u.id = c.owner_id
LEFT JOIN orca.event_members em ON em.event_id = c.event_id AND em.user_id = c.owner_id
WHERE c.personal_data_deleted_at IS NULL
GROUP BY c.event_id, c.owner_id, u.name, em.role;

COMMIT;
