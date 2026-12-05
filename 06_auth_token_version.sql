
-- ORCA: JWT session invalidation
-- Safe to run repeatedly.

BEGIN;

CREATE SCHEMA IF NOT EXISTS orca;
SET LOCAL search_path = orca, public;

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0
    CHECK (token_version >= 0);

COMMIT;
