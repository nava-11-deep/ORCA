-- Migration 12: Add Surely Accepted category audit columns and preserve it in trg_sync_contact_category()
BEGIN;

ALTER TABLE orca.contacts
  ADD COLUMN IF NOT EXISTS surely_accepted_by UUID REFERENCES orca.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS surely_accepted_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION trg_sync_contact_category()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    -- Preserve human-assigned Surely Accepted category
    IF NEW.contact_category = 'SURELY_ACCEPTED' THEN
        RETURN NEW;
    END IF;

    IF NEW.is_opted_out
       OR NEW.intent = 'declined'
       OR NEW.response_status = 'NOT_INTERESTED' THEN
        NEW.contact_category := 'NOT_INTERESTED';

    ELSIF NEW.intent = 'interested'
       OR NEW.response_status = 'INTERESTED' THEN
        NEW.contact_category := 'INTERESTED';

    ELSIF NEW.intent IN ('undecided', 'question')
       OR NEW.response_status = 'NEED_TIME_TO_DECIDE' THEN
        NEW.contact_category := 'UNDECIDED';

    ELSIF NEW.response_status = 'PENDING'
       AND NEW.intent IS NULL THEN
        NEW.contact_category := 'NO_REPLY';

    ELSIF NEW.contact_category IS NULL
       OR NEW.invitation_sent_at IS NOT NULL
       OR NEW.response_status = 'NOT_CONTACTED' THEN
        IF NEW.intent IS NULL AND NOT NEW.is_opted_out THEN
            NEW.contact_category := 'NO_REPLY';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

COMMIT;
