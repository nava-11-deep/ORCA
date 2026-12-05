-- =====================================================================
-- ORCA | Additive Migration: AI WhatsApp Bot & Google Sheets Sync Columns
-- Safe to run multiple times (idempotent) on orca_db, orca_test, or Neon.
-- Keeps 01_schema.sql untouched.
-- =====================================================================
BEGIN;

CREATE SCHEMA IF NOT EXISTS orca;
SET LOCAL search_path = orca, public;

-- 1. Contacts: WhatsApp identifiers, logging toggles, invitation timestamp, contact category
ALTER TABLE contacts
    ADD COLUMN IF NOT EXISTS whatsapp_jid        TEXT,
    ADD COLUMN IF NOT EXISTS whatsapp_lid        TEXT,
    ADD COLUMN IF NOT EXISTS enabled             BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS log_incoming        BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS log_outgoing        BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS invitation_sent_at  TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS contact_category    TEXT;

CREATE INDEX IF NOT EXISTS idx_contacts_wa_jid
    ON contacts(event_id, whatsapp_jid) WHERE whatsapp_jid IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_contacts_wa_lid
    ON contacts(event_id, whatsapp_lid) WHERE whatsapp_lid IS NOT NULL;

-- 2. Campaign Messages: external message id, chat id, message type, volunteer_id
ALTER TABLE campaign_messages
    ADD COLUMN IF NOT EXISTS external_message_id TEXT,
    ADD COLUMN IF NOT EXISTS chat_id             TEXT,
    ADD COLUMN IF NOT EXISTS message_type        TEXT NOT NULL DEFAULT 'conversation',
    ADD COLUMN IF NOT EXISTS volunteer_id        UUID REFERENCES users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_cm_external_msg_id
    ON campaign_messages(external_message_id) WHERE external_message_id IS NOT NULL;

-- 3. Inbound Replies: external message id, chat id, message type, volunteer_id
ALTER TABLE inbound_replies
    ADD COLUMN IF NOT EXISTS external_message_id TEXT,
    ADD COLUMN IF NOT EXISTS chat_id             TEXT,
    ADD COLUMN IF NOT EXISTS message_type        TEXT NOT NULL DEFAULT 'conversation',
    ADD COLUMN IF NOT EXISTS volunteer_id        UUID REFERENCES users(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_inbound_replies_ext_id
    ON inbound_replies(event_id, external_message_id) WHERE external_message_id IS NOT NULL;

-- 4. Reply Classifications: Sheet / Gemini classification metadata
ALTER TABLE reply_classifications
    ADD COLUMN IF NOT EXISTS latest_reply    TEXT,
    ADD COLUMN IF NOT EXISTS category        TEXT,
    ADD COLUMN IF NOT EXISTS draft_reply     TEXT,
    ADD COLUMN IF NOT EXISTS reply_sent      BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS reply_sent_note TEXT,
    ADD COLUMN IF NOT EXISTS volunteer_id    UUID REFERENCES users(id) ON DELETE SET NULL;

-- 5. Sync existing contact_category from ORCA intent / is_opted_out
UPDATE contacts
SET contact_category = CASE
    WHEN is_opted_out OR intent = 'declined' THEN 'NOT_INTERESTED'
    WHEN intent = 'interested' THEN 'INTERESTED'
    WHEN intent IN ('undecided', 'question') THEN 'UNDECIDED'
    ELSE 'NO_REPLY'
END
WHERE contact_category IS NULL;

-- 6. Auto-sync contacts.contact_category on intent/opt-out changes (keeps trigger trg_rc_apply working seamlessly)
CREATE OR REPLACE FUNCTION trg_sync_contact_category() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.is_opted_out OR NEW.intent = 'declined' THEN
        NEW.contact_category := 'NOT_INTERESTED';
    ELSIF NEW.intent = 'interested' THEN
        NEW.contact_category := 'INTERESTED';
    ELSIF NEW.intent IN ('undecided', 'question') THEN
        NEW.contact_category := 'UNDECIDED';
    ELSIF NEW.contact_category IS NULL OR NEW.invitation_sent_at IS NOT NULL THEN
        IF NEW.intent IS NULL AND NOT NEW.is_opted_out THEN
            NEW.contact_category := 'NO_REPLY';
        END IF;
    END IF;
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_contacts_sync_category ON contacts;
CREATE TRIGGER trg_contacts_sync_category
    BEFORE INSERT OR UPDATE OF intent, is_opted_out, invitation_sent_at ON contacts
    FOR EACH ROW EXECUTE FUNCTION trg_sync_contact_category();

COMMIT;
