-- ORCA | Step 0: create the database
-- Run this while connected to the default "postgres" database
-- (pgAdmin: right-click "postgres" > Query Tool > paste > F5).
-- CREATE DATABASE cannot run inside a transaction, so it lives in its own file.
-- Afterwards: right-click Databases > Refresh, then open a Query Tool on "orca_db"
-- and run 01_schema.sql.

CREATE DATABASE orca_db
    WITH ENCODING = 'UTF8'
         TEMPLATE = template0;
