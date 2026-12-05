# ORCA System Architecture Overview

```mermaid
flowchart LR
  UI["Organising Team Browser<br/>(Heads, Coordinators, Volunteers)"] -->|HTTPS + JWT httpOnly Cookie| API["ORCA Backend API<br/>(Express 5 on Render)"]
  API -->|SQL over TLS| PG[("Neon PostgreSQL<br/>(Primary Source of Truth)")]
  API -->|SigV4 / Upload API| OBJ["Durable Object Storage<br/>(S3 / R2 / Cloudinary)"]
  API -->|One-Way Mirror Sync| GS["Google Sheets<br/>(TEAM MEMBERS + Per-Event Status Tabs)"]
  BOT["Standalone Local WhatsApp Bot<br/>(ORCA_WHATSAPP_BOT on Member PCs)"] -->|HTTPS Bearer Token<br/>/api/worker/*| API
```

## Architectural Principles

1. **PostgreSQL as Single Source of Truth**:
   - All users, roles, events, contacts, participant allocations, response statuses, campaign logs, replies, FAQs, media metadata, and Google Sheets sync runs live in `orca.*` tables in PostgreSQL.
2. **Symmetric Admin Roles (`HEAD` & `COORDINATOR`) + Isolated `VOLUNTEER` Role**:
   - `HEAD` and `COORDINATOR` share identical full permissions across events, team provisioning, temporary password resets, participant allocation, bulk imports, campaigns, Inbox, and Google Sheets synchronization.
   - `VOLUNTEER` access is enforced at the database query and route layers (`owner_id = req.user.id`), blocking cross-volunteer reads or mutations with `403 FORBIDDEN`.
3. **One-Way Google Sheets Reporting Mirror**:
   - Triggered manually by Heads/Coordinators (`POST /api/sheets/sync`) or periodically on interval.
   - Writes `TEAM MEMBERS` (without credentials/tokens) and per-event tabs grouped and ordered by `INTERESTED` -> `NEED_TIME_TO_DECIDE` -> `PENDING / NOT_CONTACTED` -> `NOT_INTERESTED`, plus message & classification audit logs.
   - Sheet edits never flow back into PostgreSQL, and Google API errors are recorded in `orca.sheet_sync_runs` without disrupting core ORCA operations.
4. **Separated WhatsApp Worker Package**:
   - Distributed cleanly outside `ORCA_REBUILD` as `ORCA_WHATSAPP_BOT.zip`.
   - Uses crash-safe local journals (`pending-results*.json`, `pending-receipts*.json`), serialised Baileys credential writes (`saveQueue`), LID-to-phone resolution (`senderPn`/`remoteJidAlt`/`lidMapping`), campaign image attachment downloading (`/api/worker/attachments/:id`), numeric WhatsApp phone pairing (`requestPairingCode`), and immediate stop on `401` token revocation.
