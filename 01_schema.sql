-- =====================================================================
-- ORCA | Step 1: schema, enums, tables, indexes, triggers, views, functions
-- Run on database "orca_db" (pgAdmin: right-click orca_db > Query Tool > F5).
-- Safe to run once on an empty database. Everything is in one transaction,
-- so if anything fails nothing is created.
-- =====================================================================
BEGIN;

CREATE EXTENSION IF NOT EXISTS citext;     -- case-insensitive emails
CREATE EXTENSION IF NOT EXISTS pgcrypto;   -- hashing (digest) for do-not-contact

CREATE SCHEMA IF NOT EXISTS orca;
SET LOCAL search_path = orca, public;

-- ---------------------------------------------------------------------
-- 1. ENUM TYPES
-- ---------------------------------------------------------------------
CREATE TYPE user_role         AS ENUM ('volunteer', 'coordinator');
CREATE TYPE channel           AS ENUM ('whatsapp', 'email');
CREATE TYPE campaign_channel  AS ENUM ('whatsapp', 'email', 'both');
CREATE TYPE intent            AS ENUM ('interested', 'question', 'undecided', 'declined', 'opted_out');
CREATE TYPE intent_source     AS ENUM ('orca', 'manual');
CREATE TYPE delivery_status   AS ENUM ('queued', 'sent', 'delivered', 'failed');
CREATE TYPE faq_status        AS ENUM ('draft', 'approved');
CREATE TYPE group_kind        AS ENUM ('smart', 'static');
CREATE TYPE smart_rule        AS ENUM ('all', 'interested', 'not_replied');
CREATE TYPE import_status     AS ENUM ('uploaded', 'review', 'imported', 'undone');
CREATE TYPE import_issue_type AS ENUM ('duplicate', 'phone_invalid', 'phone_missing');
CREATE TYPE import_decision   AS ENUM ('merge', 'keep', 'skip', 'fix');
CREATE TYPE audience_type     AS ENUM ('group', 'person');
CREATE TYPE campaign_status   AS ENUM ('draft', 'scheduled', 'sending', 'paused', 'sent', 'cancelled');
CREATE TYPE attachment_kind   AS ENUM ('banner', 'id_card');
CREATE TYPE activity_kind     AS ENUM ('send', 'retry', 'reply', 'reply_sent', 'opt_out', 'opt_out_reversed',
                                       'status', 'group', 'exclude', 'export', 'faq', 'import', 'delete_data');

-- generic updated_at trigger
CREATE FUNCTION touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at := now();
    RETURN NEW;
END $$;

-- ---------------------------------------------------------------------
-- 2. ACCOUNTS AND EVENTS   (screens S1, S16, S17, S18)
-- ---------------------------------------------------------------------
CREATE TABLE events (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name                text        NOT NULL,
    event_date          date,
    registration_link   text,
    quiet_hours_start   time        NOT NULL DEFAULT '21:00',
    quiet_hours_end     time        NOT NULL DEFAULT '08:00',
    rate_limit_per_min  integer     NOT NULL DEFAULT 60 CHECK (rate_limit_per_min > 0),
    test_mode           boolean     NOT NULL DEFAULT true,
    auto_reply_enabled  boolean     NOT NULL DEFAULT false,
    retention_months    integer     NOT NULL DEFAULT 12 CHECK (retention_months > 0),
    closed_at           timestamptz,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER trg_events_touch BEFORE UPDATE ON events
    FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE users (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name           text        NOT NULL,
    email          citext      NOT NULL UNIQUE,
    password_hash  text        NOT NULL,          -- argon2/bcrypt hash only, never the password
    is_active      boolean     NOT NULL DEFAULT true,
    token_version  integer     NOT NULL DEFAULT 0 CHECK (token_version >= 0),
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER trg_users_touch BEFORE UPDATE ON users
    FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE event_members (
    event_id   uuid        NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    user_id    uuid        NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
    role       user_role   NOT NULL DEFAULT 'volunteer',
    joined_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (event_id, user_id)
);
CREATE INDEX idx_event_members_user ON event_members(user_id);

CREATE TABLE invites (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id    uuid        NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    email       citext      NOT NULL,
    role        user_role   NOT NULL DEFAULT 'volunteer',
    token_hash  text        NOT NULL UNIQUE,
    invited_by  uuid        REFERENCES users(id) ON DELETE SET NULL,
    expires_at  timestamptz NOT NULL,
    accepted_at timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_invites_event ON invites(event_id);

CREATE TABLE password_reset_tokens (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash  text        NOT NULL UNIQUE,
    expires_at  timestamptz NOT NULL,
    used_at     timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_pwreset_user ON password_reset_tokens(user_id);

-- ---------------------------------------------------------------------
-- 3. IMPORT + CONTACTS   (screens S3 to S6)
-- ---------------------------------------------------------------------
CREATE TABLE import_batches (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id           uuid          NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    uploaded_by        uuid          NOT NULL REFERENCES users(id),
    file_name          text          NOT NULL,
    status             import_status NOT NULL DEFAULT 'uploaded',
    rows_total         integer       NOT NULL DEFAULT 0 CHECK (rows_total   >= 0),
    rows_ready         integer       NOT NULL DEFAULT 0 CHECK (rows_ready   >= 0),
    rows_merged        integer       NOT NULL DEFAULT 0 CHECK (rows_merged  >= 0),
    rows_skipped       integer       NOT NULL DEFAULT 0 CHECK (rows_skipped >= 0),
    rows_imported      integer       NOT NULL DEFAULT 0 CHECK (rows_imported >= 0),
    consent_confirmed  boolean       NOT NULL DEFAULT false,
    imported_at        timestamptz,
    undo_until         timestamptz,                      -- imported_at + 24 hours
    undone_at          timestamptz,
    created_at         timestamptz   NOT NULL DEFAULT now(),
    -- the UI will not let you import without ticking the consent box
    CONSTRAINT chk_import_needs_consent CHECK (status <> 'imported' OR consent_confirmed)
);
CREATE INDEX idx_import_batches_event ON import_batches(event_id);

CREATE TABLE contacts (
    id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id                  uuid        NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    owner_id                  uuid        NOT NULL REFERENCES users(id),   -- the volunteer who imported them
    name                      text        NOT NULL,
    college                   text,
    phone                     text        CHECK (phone ~ '^\+[1-9][0-9]{7,14}$'),   -- E.164, e.g. +919876543210
    email                     citext      CHECK (email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'),
    -- cached from the latest reply classification (NULL = no reply yet)
    intent                    intent      CHECK (intent IS NULL OR intent <> 'opted_out'),
    intent_confidence         smallint    CHECK (intent_confidence BETWEEN 0 AND 100),
    intent_source             intent_source,
    is_opted_out              boolean     NOT NULL DEFAULT false,    -- compliance flag, separate from intent
    is_excluded               boolean     NOT NULL DEFAULT false,    -- "Exclude from campaigns"
    import_batch_id           uuid        REFERENCES import_batches(id) ON DELETE SET NULL,
    personal_data_deleted_at  timestamptz,
    created_at                timestamptz NOT NULL DEFAULT now(),
    updated_at                timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_deleted_has_no_pii
        CHECK (personal_data_deleted_at IS NULL OR (phone IS NULL AND email IS NULL))
);
CREATE TRIGGER trg_contacts_touch BEFORE UPDATE ON contacts
    FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
-- Plain (non-unique) lookup indexes: the import screen has a "Keep both" option for
-- duplicates, so uniqueness is handled by import_issues decisions, not a hard constraint.
CREATE INDEX idx_contacts_owner   ON contacts(event_id, owner_id);
CREATE INDEX idx_contacts_phone   ON contacts(event_id, phone) WHERE phone IS NOT NULL;
CREATE INDEX idx_contacts_email   ON contacts(event_id, email) WHERE email IS NOT NULL;
CREATE INDEX idx_contacts_intent  ON contacts(event_id, owner_id, intent);
CREATE INDEX idx_contacts_batch   ON contacts(import_batch_id);

CREATE TABLE import_issues (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    batch_id            uuid              NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
    row_number          integer           NOT NULL,
    raw_row             jsonb             NOT NULL,
    issue_type          import_issue_type NOT NULL,
    reason              text              NOT NULL,          -- e.g. "phone has 9 digits"
    matched_contact_id  uuid              REFERENCES contacts(id) ON DELETE SET NULL,
    decision            import_decision,
    decided_at          timestamptz,
    CONSTRAINT chk_decision_fits_type CHECK (
        decision IS NULL
        OR (issue_type = 'duplicate' AND decision IN ('merge', 'keep', 'skip'))
        OR (issue_type <> 'duplicate' AND decision IN ('fix', 'keep', 'skip'))
    )
);
CREATE INDEX idx_import_issues_batch ON import_issues(batch_id);

-- ---------------------------------------------------------------------
-- 4. GROUPS   (screen S12)
-- ---------------------------------------------------------------------
CREATE TABLE groups (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id    uuid        NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    name        text        NOT NULL,
    kind        group_kind  NOT NULL,
    rule_key    smart_rule,                                  -- only for smart groups
    created_by  uuid        REFERENCES users(id) ON DELETE SET NULL,  -- NULL for built-in smart groups
    created_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_group_rule CHECK ((kind = 'smart' AND rule_key IS NOT NULL)
                                  OR (kind = 'static' AND rule_key IS NULL))
);
CREATE UNIQUE INDEX uq_groups_static_name ON groups(event_id, created_by, lower(name)) WHERE kind = 'static';
CREATE UNIQUE INDEX uq_groups_smart_rule  ON groups(event_id, rule_key) WHERE kind = 'smart';

CREATE TABLE group_members (
    group_id    uuid        NOT NULL REFERENCES groups(id)   ON DELETE CASCADE,
    contact_id  uuid        NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    added_by    uuid        REFERENCES users(id) ON DELETE SET NULL,
    added_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (group_id, contact_id)
);
CREATE INDEX idx_group_members_contact ON group_members(contact_id);

-- only static groups hold stored members (smart groups are computed)
CREATE FUNCTION trg_group_members_static_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (SELECT kind FROM orca.groups WHERE id = NEW.group_id) <> 'static' THEN
        RAISE EXCEPTION 'Smart groups update themselves; members cannot be added by hand';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER trg_group_members_static BEFORE INSERT ON group_members
    FOR EACH ROW EXECUTE FUNCTION trg_group_members_static_only();

-- every new event automatically gets the three built-in smart groups
CREATE FUNCTION trg_events_seed_smart_groups() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO orca.groups (event_id, name, kind, rule_key) VALUES
        (NEW.id, 'All contacts',            'smart', 'all'),
        (NEW.id, 'Interested participants', 'smart', 'interested'),
        (NEW.id, 'Not replied yet',         'smart', 'not_replied');
    RETURN NEW;
END $$;
CREATE TRIGGER trg_events_smart_groups AFTER INSERT ON events
    FOR EACH ROW EXECUTE FUNCTION trg_events_seed_smart_groups();

-- ---------------------------------------------------------------------
-- 5. ATTACHMENTS, CAMPAIGNS, SENDING   (screens S7 to S11)
-- ---------------------------------------------------------------------
CREATE TABLE attachments (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id      uuid            NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    kind          attachment_kind NOT NULL,
    file_name     text            NOT NULL,
    mime_type     text            NOT NULL,
    size_bytes    integer         NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),  -- 5 MB
    storage_path  text            NOT NULL,       -- path or object-store key; the file itself is not in Postgres
    uploaded_by   uuid            REFERENCES users(id) ON DELETE SET NULL,
    created_at    timestamptz     NOT NULL DEFAULT now()
);

CREATE TABLE campaigns (
    id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id             uuid             NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    created_by           uuid             NOT NULL REFERENCES users(id),
    name                 text             NOT NULL,
    channel              campaign_channel NOT NULL,
    subject              text,
    body_template        text             NOT NULL,    -- with {{Name}} {{College}} {{EventName}} {{RegistrationLink}}
    audience_type        audience_type    NOT NULL,
    audience_group_id    uuid             REFERENCES groups(id)   ON DELETE SET NULL,
    audience_contact_id  uuid             REFERENCES contacts(id) ON DELETE SET NULL,
    banner_attachment_id uuid             REFERENCES attachments(id) ON DELETE SET NULL,
    status               campaign_status  NOT NULL DEFAULT 'draft',
    scheduled_for        timestamptz,
    sent_at              timestamptz,
    created_at           timestamptz      NOT NULL DEFAULT now(),
    CONSTRAINT chk_campaign_email_subject
        CHECK (channel = 'whatsapp' OR (subject IS NOT NULL AND length(btrim(subject)) > 0)),
    CONSTRAINT chk_campaign_audience
        CHECK (status = 'draft'
               OR (audience_type = 'group'  AND audience_group_id   IS NOT NULL)
               OR (audience_type = 'person' AND audience_contact_id IS NOT NULL))
);
CREATE INDEX idx_campaigns_event ON campaigns(event_id, created_at DESC);

CREATE TABLE campaign_messages (
    id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    campaign_id          uuid            NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    contact_id           uuid            NOT NULL REFERENCES contacts(id)  ON DELETE CASCADE,
    channel              channel         NOT NULL,
    status               delivery_status NOT NULL DEFAULT 'queued',
    failure_reason       text,                                  -- "Bad email address", "Bounced", ...
    provider_message_id  text,
    retry_count          integer         NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
    queued_at            timestamptz     NOT NULL DEFAULT now(),
    sent_at              timestamptz,
    delivered_at         timestamptz,
    failed_at            timestamptz,
    UNIQUE (campaign_id, contact_id, channel),
    CONSTRAINT chk_failed_has_reason CHECK (status <> 'failed' OR failure_reason IS NOT NULL)
);
CREATE INDEX idx_cm_campaign_status ON campaign_messages(campaign_id, status);
CREATE INDEX idx_cm_contact         ON campaign_messages(contact_id);

-- hard safety rule: never message opted-out, excluded or erased contacts
CREATE FUNCTION trg_cm_block_unreachable() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c orca.contacts%ROWTYPE;
BEGIN
    SELECT * INTO c FROM orca.contacts WHERE id = NEW.contact_id;
    IF c.is_opted_out THEN
        RAISE EXCEPTION 'Contact % has opted out and can never be messaged', c.id;
    ELSIF c.is_excluded THEN
        RAISE EXCEPTION 'Contact % is excluded from campaigns', c.id;
    ELSIF c.personal_data_deleted_at IS NOT NULL THEN
        RAISE EXCEPTION 'Contact % had their personal data deleted', c.id;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER trg_cm_block BEFORE INSERT ON campaign_messages
    FOR EACH ROW EXECUTE FUNCTION trg_cm_block_unreachable();

-- ---------------------------------------------------------------------
-- 6. FAQ   (screen S14)  -- created before replies because answers point to it
-- ---------------------------------------------------------------------
CREATE TABLE faqs (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id     uuid       NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    question     text       NOT NULL,
    answer       text       NOT NULL,
    topic        text,                                   -- matches the topic ORCA detects: fee, venue, friend, ...
    status       faq_status NOT NULL DEFAULT 'draft',
    created_by   uuid       REFERENCES users(id) ON DELETE SET NULL,
    approved_by  uuid       REFERENCES users(id) ON DELETE SET NULL,
    approved_at  timestamptz,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_faq_approval CHECK (status <> 'approved' OR (approved_by IS NOT NULL AND approved_at IS NOT NULL))
);
CREATE TRIGGER trg_faqs_touch BEFORE UPDATE ON faqs
    FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE INDEX idx_faqs_event_topic ON faqs(event_id, topic) WHERE status = 'approved';

-- only coordinators of that event may approve an FAQ
CREATE FUNCTION trg_faq_approver_is_coordinator() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status = 'approved' AND NOT EXISTS (
        SELECT 1 FROM orca.event_members
        WHERE event_id = NEW.event_id AND user_id = NEW.approved_by AND role = 'coordinator') THEN
        RAISE EXCEPTION 'Only a coordinator of this event can approve an FAQ answer';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER trg_faq_approver BEFORE INSERT OR UPDATE ON faqs
    FOR EACH ROW EXECUTE FUNCTION trg_faq_approver_is_coordinator();

-- ---------------------------------------------------------------------
-- 7. REPLIES AND AI CLASSIFICATION   (screen S13)
-- ---------------------------------------------------------------------
CREATE TABLE inbound_replies (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id       uuid        NOT NULL REFERENCES events(id)   ON DELETE CASCADE,
    contact_id     uuid        NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    campaign_id    uuid        REFERENCES campaigns(id)    ON DELETE SET NULL,
    channel        channel     NOT NULL,
    body           text        NOT NULL DEFAULT '',
    attachment_id  uuid        REFERENCES attachments(id)  ON DELETE SET NULL,   -- e.g. a photo of an ID card
    received_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_reply_not_empty CHECK (length(body) > 0 OR attachment_id IS NOT NULL)
);
CREATE INDEX idx_replies_contact ON inbound_replies(contact_id, received_at DESC);
CREATE INDEX idx_replies_event   ON inbound_replies(event_id, received_at DESC);

CREATE TABLE reply_classifications (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    reply_id       uuid          NOT NULL REFERENCES inbound_replies(id) ON DELETE CASCADE,
    intent         intent        NOT NULL,
    confidence     smallint      NOT NULL CHECK (confidence BETWEEN 0 AND 100),
    source         intent_source NOT NULL DEFAULT 'orca',
    topic          text,                                                       -- FAQ topic ORCA spotted in a question: fee, venue, ...
    model_version  text,
    classified_by  uuid          REFERENCES users(id) ON DELETE SET NULL,      -- set when source = 'manual'
    created_at     timestamptz   NOT NULL DEFAULT now()
);
CREATE INDEX idx_rc_reply ON reply_classifications(reply_id, created_at DESC);

CREATE TABLE reply_answers (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    reply_id     uuid        NOT NULL REFERENCES inbound_replies(id) ON DELETE CASCADE,
    answered_by  uuid        REFERENCES users(id) ON DELETE SET NULL,          -- NULL when sent by auto-reply
    faq_id       uuid        REFERENCES faqs(id) ON DELETE SET NULL,           -- NULL when written by hand
    body         text        NOT NULL,
    was_auto     boolean     NOT NULL DEFAULT false,
    sent_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_answers_reply ON reply_answers(reply_id);
CREATE INDEX idx_answers_faq   ON reply_answers(faq_id) WHERE faq_id IS NOT NULL;

-- ---------------------------------------------------------------------
-- 8. PRIVACY AND AUDIT   (screens S3 panel, S15, S18)
-- ---------------------------------------------------------------------
CREATE TABLE do_not_contact (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id         uuid        NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    contact_id       uuid        REFERENCES contacts(id) ON DELETE SET NULL,
    phone_hash       bytea,          -- sha256 of the normalised phone, so it survives "Delete personal data"
    email_hash       bytea,          -- sha256 of the lower-cased email
    reason           text        NOT NULL DEFAULT 'Replied STOP',
    created_at       timestamptz NOT NULL DEFAULT now(),
    reversed_at      timestamptz,
    reversed_by      uuid        REFERENCES users(id) ON DELETE SET NULL,
    reversal_reason  text,
    CONSTRAINT chk_dnc_has_identifier CHECK (phone_hash IS NOT NULL OR email_hash IS NOT NULL),
    CONSTRAINT chk_dnc_reversal_needs_reason CHECK (reversed_at IS NULL OR reversal_reason IS NOT NULL)
);
CREATE INDEX idx_dnc_phone ON do_not_contact(event_id, phone_hash) WHERE reversed_at IS NULL;
CREATE INDEX idx_dnc_email ON do_not_contact(event_id, email_hash) WHERE reversed_at IS NULL;

CREATE TABLE activity_log (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    event_id    uuid          NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    contact_id  uuid          REFERENCES contacts(id) ON DELETE SET NULL,
    actor_id    uuid          REFERENCES users(id)    ON DELETE SET NULL,
    actor_label text          NOT NULL DEFAULT 'System',     -- 'System', 'Contact', or the user's name
    kind        activity_kind NOT NULL,
    detail      text          NOT NULL,
    created_at  timestamptz   NOT NULL DEFAULT now()
);
CREATE INDEX idx_activity_event   ON activity_log(event_id, created_at DESC);
CREATE INDEX idx_activity_contact ON activity_log(contact_id, created_at DESC) WHERE contact_id IS NOT NULL;

-- ---------------------------------------------------------------------
-- 9. AUTOMATIC BEHAVIOUR ON NEW CLASSIFICATIONS
--    - keeps contacts.intent in step with the latest classification
--    - STOP => opt the contact out, add to do-not-contact, log it
-- ---------------------------------------------------------------------
CREATE FUNCTION trg_classification_applies() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r orca.inbound_replies%ROWTYPE; c orca.contacts%ROWTYPE;
BEGIN
    SELECT * INTO r FROM orca.inbound_replies WHERE id = NEW.reply_id;
    SELECT * INTO c FROM orca.contacts WHERE id = r.contact_id;

    IF NEW.intent = 'opted_out' THEN
        IF NOT c.is_opted_out THEN
            UPDATE orca.contacts SET is_opted_out = true, intent = NULL,
                   intent_confidence = NULL, intent_source = NULL WHERE id = c.id;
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
           SET intent = NEW.intent, intent_confidence = NEW.confidence, intent_source = NEW.source
         WHERE id = c.id AND NOT is_opted_out;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER trg_rc_apply AFTER INSERT ON reply_classifications
    FOR EACH ROW EXECUTE FUNCTION trg_classification_applies();

-- ---------------------------------------------------------------------
-- 10. VIEWS (derived numbers; nothing here is stored twice)
-- ---------------------------------------------------------------------
-- reach: WhatsApp + Email / WhatsApp only / Email only / No channel
CREATE VIEW contact_reach AS
SELECT c.id AS contact_id, c.event_id, c.owner_id,
       (c.phone IS NOT NULL) AS has_whatsapp,
       (c.email IS NOT NULL) AS has_email,
       CASE WHEN c.phone IS NOT NULL AND c.email IS NOT NULL THEN 'both'
            WHEN c.phone IS NOT NULL THEN 'whatsapp_only'
            WHEN c.email IS NOT NULL THEN 'email_only'
            ELSE 'none' END AS reach
FROM contacts c;

-- members of the three built-in smart groups, per owner
CREATE VIEW smart_group_members AS
SELECT g.id AS group_id, g.event_id, c.owner_id, c.id AS contact_id
FROM groups g
JOIN contacts c ON c.event_id = g.event_id
WHERE g.kind = 'smart'
  AND (g.rule_key = 'all'
       OR (g.rule_key = 'interested' AND c.intent = 'interested')
       OR (g.rule_key = 'not_replied' AND NOT EXISTS
              (SELECT 1 FROM inbound_replies r WHERE r.contact_id = c.id)));

-- per-campaign progress (screen S7 / S11)
CREATE VIEW campaign_progress AS
SELECT ca.id AS campaign_id, ca.event_id, ca.name, ca.channel, ca.sent_at,
       count(DISTINCT m.contact_id)                                       AS people,
       count(DISTINCT m.contact_id) FILTER (WHERE m.status = 'delivered') AS delivered,
       count(DISTINCT m.contact_id) FILTER (WHERE m.status = 'failed'
             AND NOT EXISTS (SELECT 1 FROM campaign_messages d WHERE d.campaign_id = m.campaign_id
                              AND d.contact_id = m.contact_id AND d.status = 'delivered')) AS failed,
       count(DISTINCT m.contact_id) FILTER (WHERE m.status = 'queued')    AS queued
FROM campaigns ca
LEFT JOIN campaign_messages m ON m.campaign_id = ca.id
GROUP BY ca.id;

-- failed messages list (dashboard "Needs attention" and Failed messages tab)
CREATE VIEW failed_messages AS
SELECT m.id AS message_id, m.campaign_id, ca.name AS campaign_name, ca.event_id,
       c.id AS contact_id, c.owner_id, c.name, m.channel, m.failure_reason, m.retry_count, m.failed_at
FROM campaign_messages m
JOIN campaigns ca ON ca.id = m.campaign_id
JOIN contacts  c  ON c.id  = m.contact_id
WHERE m.status = 'failed';

-- dashboard numbers, one row per (event, volunteer); the coordinator's whole-team
-- view is simply: SELECT ... FROM owner_stats WHERE event_id = ... (sum the columns)
CREATE VIEW owner_stats AS
SELECT c.event_id, c.owner_id, u.name AS owner_name, em.role,
       count(*)                                                             AS contacts,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM campaign_messages m WHERE m.contact_id = c.id
                                       AND m.status IN ('sent','delivered','failed')))  AS messaged,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM campaign_messages m WHERE m.contact_id = c.id
                                       AND m.status = 'delivered'))                      AS delivered,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM campaign_messages m WHERE m.contact_id = c.id
                                       AND m.status = 'failed')
                          AND NOT EXISTS (SELECT 1 FROM campaign_messages m WHERE m.contact_id = c.id
                                       AND m.status = 'delivered'))                      AS failed,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM campaign_messages m WHERE m.contact_id = c.id
                                       AND m.status = 'queued'))                         AS queued,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM inbound_replies r WHERE r.contact_id = c.id)) AS replies,
       count(*) FILTER (WHERE c.intent = 'interested')                      AS interested,
       count(*) FILTER (WHERE c.intent = 'question')                        AS questions,
       count(*) FILTER (WHERE c.intent = 'undecided')                       AS undecided,
       count(*) FILTER (WHERE c.intent = 'declined')                        AS declined,
       count(*) FILTER (WHERE c.is_opted_out)                               AS opted_out
FROM contacts c
JOIN users u ON u.id = c.owner_id
LEFT JOIN event_members em ON em.event_id = c.event_id AND em.user_id = c.owner_id
WHERE c.personal_data_deleted_at IS NULL
GROUP BY c.event_id, c.owner_id, u.name, em.role;

-- inbox: one row per contact's latest reply, with the answer state
CREATE VIEW inbox AS
SELECT DISTINCT ON (r.contact_id)
       r.id AS reply_id, r.event_id, r.contact_id, c.owner_id, c.name, c.college,
       r.channel, r.body, r.attachment_id IS NOT NULL AS has_attachment, r.received_at,
       c.intent, c.intent_confidence, c.is_opted_out,
       EXISTS (SELECT 1 FROM reply_answers a WHERE a.reply_id = r.id) AS answered,
       CASE WHEN c.is_opted_out THEN 'Opted out'
            WHEN c.intent = 'undecided' THEN 'Needs review'
            WHEN c.intent = 'question'  THEN 'Questions'
            WHEN c.intent = 'interested' THEN 'Interested'
            WHEN c.intent = 'declined'  THEN 'Declined' END AS inbox_tab
FROM inbound_replies r
JOIN contacts c ON c.id = r.contact_id
WHERE c.personal_data_deleted_at IS NULL
ORDER BY r.contact_id, r.received_at DESC;

-- FAQ usage counts for the FAQ table
CREATE VIEW faq_usage AS
SELECT f.id AS faq_id, f.event_id, f.question, f.status, count(a.id) AS times_used
FROM faqs f LEFT JOIN reply_answers a ON a.faq_id = f.id
GROUP BY f.id;

-- ---------------------------------------------------------------------
-- 11. HELPER FUNCTIONS (called by the backend)
-- ---------------------------------------------------------------------
-- "Delete personal data" (coordinators only: enforced here too)
CREATE FUNCTION delete_contact_personal_data(p_contact uuid, p_actor uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE c orca.contacts%ROWTYPE; actor_name text;
BEGIN
    SELECT * INTO c FROM orca.contacts WHERE id = p_contact;
    IF NOT FOUND THEN RAISE EXCEPTION 'Contact not found'; END IF;
    IF NOT EXISTS (SELECT 1 FROM orca.event_members
                   WHERE event_id = c.event_id AND user_id = p_actor AND role = 'coordinator') THEN
        RAISE EXCEPTION 'Only a coordinator can delete personal data';
    END IF;
    -- keep an opted-out person on the do-not-contact list, hashed
    IF c.is_opted_out THEN
        INSERT INTO orca.do_not_contact (event_id, contact_id, phone_hash, email_hash, reason)
        SELECT c.event_id, c.id,
               CASE WHEN c.phone IS NOT NULL THEN digest(c.phone, 'sha256') END,
               CASE WHEN c.email IS NOT NULL THEN digest(lower(c.email::text), 'sha256') END,
               'Kept after personal data deletion'
        WHERE (c.phone IS NOT NULL OR c.email IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM orca.do_not_contact d
                          WHERE d.contact_id = c.id AND d.reversed_at IS NULL);
    END IF;
    UPDATE orca.contacts
       SET name = 'Deleted contact', college = NULL, phone = NULL, email = NULL,
           personal_data_deleted_at = now()
     WHERE id = c.id;
    UPDATE orca.inbound_replies SET body = '[deleted]' WHERE contact_id = c.id AND length(body) > 0;
    SELECT name INTO actor_name FROM orca.users WHERE id = p_actor;
    INSERT INTO orca.activity_log (event_id, contact_id, actor_id, actor_label, kind, detail)
    VALUES (c.event_id, c.id, p_actor, actor_name, 'delete_data', 'Personal data deleted');
END $$;

-- reverse an opt-out; a reason is mandatory and is logged
CREATE FUNCTION reverse_opt_out(p_contact uuid, p_actor uuid, p_reason text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE c orca.contacts%ROWTYPE; actor_name text;
BEGIN
    IF p_reason IS NULL OR length(btrim(p_reason)) = 0 THEN
        RAISE EXCEPTION 'A reason is required to reverse an opt-out';
    END IF;
    SELECT * INTO c FROM orca.contacts WHERE id = p_contact AND is_opted_out;
    IF NOT FOUND THEN RAISE EXCEPTION 'Contact is not opted out'; END IF;
    UPDATE orca.contacts SET is_opted_out = false, intent = 'undecided',
           intent_confidence = NULL, intent_source = 'manual' WHERE id = c.id;
    UPDATE orca.do_not_contact SET reversed_at = now(), reversed_by = p_actor, reversal_reason = p_reason
     WHERE contact_id = c.id AND reversed_at IS NULL;
    SELECT name INTO actor_name FROM orca.users WHERE id = p_actor;
    INSERT INTO orca.activity_log (event_id, contact_id, actor_id, actor_label, kind, detail)
    VALUES (c.event_id, c.id, p_actor, actor_name, 'opt_out_reversed', c.name || ' · ' || p_reason);
END $$;

-- undo an import within its 24-hour window
CREATE FUNCTION undo_import(p_batch uuid, p_actor uuid) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE b orca.import_batches%ROWTYPE; n integer; actor_name text;
BEGIN
    SELECT * INTO b FROM orca.import_batches WHERE id = p_batch;
    IF NOT FOUND OR b.status <> 'imported' THEN RAISE EXCEPTION 'Nothing to undo'; END IF;
    IF now() > b.undo_until THEN RAISE EXCEPTION 'The 24-hour undo window has passed'; END IF;
    DELETE FROM orca.contacts WHERE import_batch_id = p_batch;
    GET DIAGNOSTICS n = ROW_COUNT;
    UPDATE orca.import_batches SET status = 'undone', undone_at = now() WHERE id = p_batch;
    SELECT name INTO actor_name FROM orca.users WHERE id = p_actor;
    INSERT INTO orca.activity_log (event_id, actor_id, actor_label, kind, detail)
    VALUES (b.event_id, p_actor, actor_name, 'import', 'Import of ' || b.file_name || ' undone · ' || n || ' contacts removed');
    RETURN n;
END $$;

COMMIT;
