-- ORCA Phase 3: member-owned local WhatsApp workers.
-- Safe to run repeatedly. WhatsApp auth/session files remain on each member's PC.
BEGIN;
CREATE SCHEMA IF NOT EXISTS orca;
SET LOCAL search_path = orca, public;

CREATE TABLE IF NOT EXISTS whatsapp_devices (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id            uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    user_id             uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    pairing_code_hash   text,
    pairing_expires_at  timestamptz,
    token_hash          text UNIQUE,
    status              text NOT NULL DEFAULT 'disconnected'
                        CHECK (status IN ('disconnected','pairing','connecting','qr_ready','connected','error')),
    phone_number        text,
    display_name        text,
    connected_at        timestamptz,
    last_seen_at        timestamptz,
    last_activity_at    timestamptz,
    messages_processed  integer NOT NULL DEFAULT 0,
    last_error          text,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    UNIQUE (event_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_whatsapp_devices_event ON whatsapp_devices(event_id, status);
CREATE INDEX IF NOT EXISTS idx_whatsapp_devices_user ON whatsapp_devices(user_id);

ALTER TABLE campaign_messages
    ADD COLUMN IF NOT EXISTS worker_device_id uuid REFERENCES whatsapp_devices(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS worker_claimed_at timestamptz;

ALTER TABLE reply_answers
    ADD COLUMN IF NOT EXISTS status delivery_status NOT NULL DEFAULT 'sent',
    ADD COLUMN IF NOT EXISTS worker_device_id uuid REFERENCES whatsapp_devices(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS worker_claimed_at timestamptz,
    ADD COLUMN IF NOT EXISTS external_message_id text,
    ADD COLUMN IF NOT EXISTS failure_reason text;
ALTER TABLE reply_answers ALTER COLUMN sent_at DROP NOT NULL;
ALTER TABLE reply_answers ALTER COLUMN sent_at DROP DEFAULT;
CREATE INDEX IF NOT EXISTS idx_reply_answers_worker_queue
    ON reply_answers(status, worker_claimed_at)
    WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS idx_campaign_messages_worker_queue
    ON campaign_messages(status, worker_claimed_at, queued_at)
    WHERE channel = 'whatsapp' AND status = 'queued';

-- Distinguish WhatsApp API acceptance (sent) from a delivery receipt (delivered).
CREATE OR REPLACE VIEW campaign_progress AS
SELECT ca.id AS campaign_id, ca.event_id, ca.name, ca.channel, ca.sent_at,
       count(DISTINCT m.contact_id) AS people,
       count(DISTINCT m.contact_id) FILTER (WHERE m.status = 'delivered') AS delivered,
       count(DISTINCT m.contact_id) FILTER (WHERE m.status = 'failed'
             AND NOT EXISTS (SELECT 1 FROM campaign_messages d WHERE d.campaign_id = m.campaign_id
                              AND d.contact_id = m.contact_id AND d.status IN ('sent','delivered'))) AS failed,
       count(DISTINCT m.contact_id) FILTER (WHERE m.status = 'queued') AS queued,
       count(DISTINCT m.contact_id) FILTER (WHERE m.status IN ('sent','delivered')) AS sent
FROM campaigns ca
LEFT JOIN campaign_messages m ON m.campaign_id = ca.id
GROUP BY ca.id;

CREATE OR REPLACE VIEW faq_usage AS
SELECT f.id AS faq_id, f.event_id, f.question, f.status,
       count(a.id) FILTER (WHERE a.status IN ('sent','delivered')) AS times_used
FROM faqs f
LEFT JOIN reply_answers a ON a.faq_id = f.id
GROUP BY f.id;

CREATE OR REPLACE VIEW inbox AS
SELECT DISTINCT ON (r.contact_id)
       r.id AS reply_id, r.event_id, r.contact_id, c.owner_id, c.name, c.college,
       r.channel, r.body, r.attachment_id IS NOT NULL AS has_attachment, r.received_at,
       c.intent, c.intent_confidence, c.is_opted_out,
       EXISTS (SELECT 1 FROM reply_answers a WHERE a.reply_id = r.id AND a.status IN ('sent','delivered')) AS answered,
       CASE WHEN c.is_opted_out THEN 'Opted out'
            WHEN c.intent = 'undecided' THEN 'Needs review'
            WHEN c.intent = 'question' THEN 'Questions'
            WHEN c.intent = 'interested' THEN 'Interested'
            WHEN c.intent = 'declined' THEN 'Declined' END AS inbox_tab
FROM inbound_replies r
JOIN contacts c ON c.id = r.contact_id
ORDER BY r.contact_id, r.received_at DESC;

COMMIT;
