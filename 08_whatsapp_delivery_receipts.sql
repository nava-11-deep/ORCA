-- ORCA migration 08: WhatsApp delivery and read receipts.
-- Safe to re-run.
ALTER TYPE orca.delivery_status ADD VALUE IF NOT EXISTS 'read';

BEGIN;

-- Campaign message receipt timestamps.
ALTER TABLE orca.campaign_messages
    ADD COLUMN IF NOT EXISTS read_at timestamptz;

-- Reply answer receipt timestamps.
ALTER TABLE orca.reply_answers
    ADD COLUMN IF NOT EXISTS delivered_at timestamptz,
    ADD COLUMN IF NOT EXISTS read_at timestamptz,
    ADD COLUMN IF NOT EXISTS failed_at timestamptz;

-- Help locate outbound messages when WhatsApp sends receipt events.
CREATE INDEX IF NOT EXISTS idx_campaign_messages_receipt_lookup
    ON orca.campaign_messages (worker_device_id, provider_message_id)
    WHERE provider_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_reply_answers_receipt_lookup
    ON orca.reply_answers (worker_device_id, external_message_id)
    WHERE external_message_id IS NOT NULL;

-- A read message is also considered delivered and sent.
CREATE OR REPLACE VIEW orca.campaign_progress AS
SELECT ca.id AS campaign_id, ca.event_id, ca.name, ca.channel, ca.sent_at,
       count(DISTINCT m.contact_id) AS people,
       count(DISTINCT m.contact_id)
           FILTER (WHERE m.status IN ('delivered', 'read')) AS delivered,
       count(DISTINCT m.contact_id)
           FILTER (
               WHERE m.status = 'failed'
               AND NOT EXISTS (
                   SELECT 1
                   FROM orca.campaign_messages d
                   WHERE d.campaign_id = m.campaign_id
                     AND d.contact_id = m.contact_id
                     AND d.status IN ('sent', 'delivered', 'read')
               )
           ) AS failed,
       count(DISTINCT m.contact_id)
           FILTER (WHERE m.status = 'queued') AS queued,
       count(DISTINCT m.contact_id)
           FILTER (WHERE m.status IN ('sent', 'delivered', 'read')) AS sent
FROM orca.campaigns ca
LEFT JOIN orca.campaign_messages m ON m.campaign_id = ca.id
GROUP BY ca.id;

CREATE OR REPLACE VIEW orca.faq_usage AS
SELECT f.id AS faq_id, f.event_id, f.question, f.status,
       count(a.id)
           FILTER (WHERE a.status IN ('sent', 'delivered', 'read')) AS times_used
FROM orca.faqs f
LEFT JOIN orca.reply_answers a ON a.faq_id = f.id
GROUP BY f.id;

CREATE OR REPLACE VIEW orca.inbox AS
SELECT DISTINCT ON (r.contact_id)
       r.id AS reply_id, r.event_id, r.contact_id, c.owner_id, c.name, c.college,
       r.channel, r.body, r.attachment_id IS NOT NULL AS has_attachment, r.received_at,
       c.intent, c.intent_confidence, c.is_opted_out,
       EXISTS (
           SELECT 1
           FROM orca.reply_answers a
           WHERE a.reply_id = r.id
             AND a.status IN ('sent', 'delivered', 'read')
       ) AS answered,
       CASE
           WHEN c.is_opted_out THEN 'Opted out'
           WHEN c.intent = 'undecided' THEN 'Needs review'
           WHEN c.intent = 'question' THEN 'Questions'
           WHEN c.intent = 'interested' THEN 'Interested'
           WHEN c.intent = 'declined' THEN 'Declined'
       END AS inbox_tab
FROM orca.inbound_replies r
JOIN orca.contacts c ON c.id = r.contact_id
WHERE c.personal_data_deleted_at IS NULL
ORDER BY r.contact_id, r.received_at DESC;

COMMIT;
