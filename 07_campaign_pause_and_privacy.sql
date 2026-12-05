-- ORCA repair migration 07: persist campaign pause state and comprehensively redact contact data.
-- Run after 01_schema.sql and migrations 04-06. Safe to re-run.
ALTER TYPE orca.campaign_status ADD VALUE IF NOT EXISTS 'paused';

BEGIN;
SET LOCAL search_path = orca, public;

CREATE OR REPLACE FUNCTION orca.delete_contact_personal_data(p_contact uuid, p_actor uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    c orca.contacts%ROWTYPE;
    actor_name text;
    attachment_ids uuid[];
BEGIN
    SELECT * INTO c FROM orca.contacts WHERE id = p_contact FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Contact not found'; END IF;
    IF NOT EXISTS (
        SELECT 1 FROM orca.users u
        WHERE u.id = p_actor AND u.role IN ('head', 'coordinator')
    ) AND NOT EXISTS (
        SELECT 1 FROM orca.event_members
        WHERE event_id = c.event_id AND user_id = p_actor AND role IN ('head', 'coordinator')
    ) THEN
        RAISE EXCEPTION 'Only a head or coordinator can delete personal data';
    END IF;

    -- Preserve only irreversible hashes for the do-not-contact safeguard.
    IF c.is_opted_out THEN
        INSERT INTO orca.do_not_contact (event_id, contact_id, phone_hash, email_hash, reason)
        SELECT c.event_id, c.id,
               CASE WHEN c.phone IS NOT NULL THEN digest(c.phone, 'sha256') END,
               CASE WHEN c.email IS NOT NULL THEN digest(lower(c.email::text), 'sha256') END,
               'Kept after personal data deletion'
        WHERE (c.phone IS NOT NULL OR c.email IS NOT NULL)
          AND NOT EXISTS (
              SELECT 1 FROM orca.do_not_contact d
              WHERE d.contact_id = c.id AND d.reversed_at IS NULL
          );
    END IF;

    -- Remember contact-linked attachment records before removing reply references.
    SELECT array_agg(DISTINCT attachment_id) INTO attachment_ids
      FROM orca.inbound_replies
     WHERE contact_id = c.id AND attachment_id IS NOT NULL;

    -- Remove message contents and WhatsApp identifiers while preserving delivery counts.
    UPDATE orca.inbound_replies
       SET body = '[deleted]', external_message_id = NULL, chat_id = NULL,
           attachment_id = NULL
     WHERE contact_id = c.id;

    -- Redact metadata for orphaned contact attachments. Binary cleanup requires the storage provider.
    UPDATE orca.attachments a
       SET file_name = 'deleted-attachment', mime_type = 'application/octet-stream', storage_path = '[deleted]'
     WHERE a.id = ANY(COALESCE(attachment_ids, ARRAY[]::uuid[]))
       AND NOT EXISTS (SELECT 1 FROM orca.campaigns ca WHERE ca.banner_attachment_id = a.id)
       AND NOT EXISTS (SELECT 1 FROM orca.inbound_replies ir WHERE ir.attachment_id = a.id);

    DELETE FROM orca.reply_classifications rc
     USING orca.inbound_replies ir
     WHERE rc.reply_id = ir.id AND ir.contact_id = c.id;

    UPDATE orca.reply_answers ra
       SET body = '[deleted]', external_message_id = NULL, failure_reason = NULL
      FROM orca.inbound_replies ir
     WHERE ra.reply_id = ir.id AND ir.contact_id = c.id;

    UPDATE orca.campaign_messages
       SET external_message_id = NULL, chat_id = NULL,
           provider_message_id = NULL, failure_reason = NULL
     WHERE contact_id = c.id;

    -- Import review rows can retain the original contact's details in raw_row JSON.
    UPDATE orca.import_issues i
       SET raw_row = jsonb_build_object(
               'rowNumber', i.raw_row -> 'rowNumber',
               'name', '[deleted]', 'college', NULL,
               'phone', NULL, 'email', NULL,
               'rawPhone', NULL, 'rawEmail', NULL
           ),
           reason = CASE WHEN i.reason LIKE 'Duplicate of %'
                         THEN 'Duplicate of deleted contact' ELSE i.reason END,
           matched_contact_id = NULL
     WHERE i.matched_contact_id = c.id
        OR (
            c.import_batch_id IS NOT NULL
            AND i.batch_id = c.import_batch_id
            AND (
                (c.phone IS NOT NULL AND RIGHT(REGEXP_REPLACE(COALESCE(i.raw_row ->> 'phone', i.raw_row ->> 'rawPhone', ''), '\D', '', 'g'), 10)
                    = RIGHT(REGEXP_REPLACE(c.phone, '\D', '', 'g'), 10))
                OR (c.email IS NOT NULL AND lower(COALESCE(i.raw_row ->> 'email', i.raw_row ->> 'rawEmail', '')) = lower(c.email::text))
            )
        );

    -- Activity entries remain for auditability, but no longer expose the deleted person's details.
    UPDATE orca.activity_log
       SET detail = 'Personal data redacted',
           actor_label = CASE WHEN actor_label = c.name THEN 'Deleted contact' ELSE actor_label END
     WHERE contact_id = c.id;

    UPDATE orca.contacts
       SET name = 'Deleted contact', college = NULL, phone = NULL, email = NULL,
           whatsapp_jid = NULL, whatsapp_lid = NULL,
           intent = NULL, intent_confidence = NULL, intent_source = NULL,
           contact_category = 'NO_REPLY', personal_data_deleted_at = now()
     WHERE id = c.id;

    SELECT name INTO actor_name FROM orca.users WHERE id = p_actor;
    INSERT INTO orca.activity_log (event_id, contact_id, actor_id, actor_label, kind, detail)
    VALUES (c.event_id, c.id, p_actor, COALESCE(actor_name, 'Admin'), 'delete_data', 'Personal data deleted');
END $$;

CREATE OR REPLACE VIEW orca.inbox AS
SELECT DISTINCT ON (r.contact_id)
       r.id AS reply_id, r.event_id, r.contact_id, c.owner_id, c.name, c.college,
       r.channel, r.body, r.attachment_id IS NOT NULL AS has_attachment, r.received_at,
       c.intent, c.intent_confidence, c.is_opted_out,
       EXISTS (SELECT 1 FROM orca.reply_answers a WHERE a.reply_id = r.id) AS answered,
       CASE WHEN c.is_opted_out THEN 'Opted out'
            WHEN c.intent = 'undecided' THEN 'Needs review'
            WHEN c.intent = 'question'  THEN 'Questions'
            WHEN c.intent = 'interested' THEN 'Interested'
            WHEN c.intent = 'declined'  THEN 'Declined' END AS inbox_tab
FROM orca.inbound_replies r
JOIN orca.contacts c ON c.id = r.contact_id
WHERE c.personal_data_deleted_at IS NULL
ORDER BY r.contact_id, r.received_at DESC;

COMMIT;
