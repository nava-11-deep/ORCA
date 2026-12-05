# ORCA — Internal Event & Organising-Team Management Platform

ORCA is an internal event-management and organising-team management platform built with Node.js (Express 5), PostgreSQL / Neon PostgreSQL, Argon2id + JWT `httpOnly` cookie authentication, Google Sheets one-way reporting, and a separate standalone local WhatsApp worker (`ORCA_WHATSAPP_BOT`).

## Key Capabilities

1. **Three Roles & Equal Admin Authority**:
   - **`HEAD`** & **`COORDINATOR`**: Identical, full administrative authority across team members, events, participant allocation, bulk imports, campaigns, FAQs, Inbox, WhatsApp device revocation, and Google Sheets sync.
   - **`VOLUNTEER`**: Strict row-level participant isolation (sees, edits, campaigns, and replies only to participants assigned to them).
2. **No-SMTP Account Lifecycle & Password Management**:
   - Idempotent bulk/bootstrap CLI seeding via `scripts/seed_team.js` (`scripts/team-seed.example.json` / `.csv` — supports 3 Heads, 6 Coordinators, 18 Volunteers, and dynamic resizing).
   - Admin-assisted temporary password resets (`POST /api/team/members/:id/reset-password`) setting `must_change_password = true`, enforcing password replacement on login.
   - Self-service password change (`POST /api/auth/change-password`) with `token_version` revocation of stale sessions.
3. **Participant Allocation & Response Tracking**:
   - Multi-event isolation with nullable `owner_id` (supports unassigned pool).
   - Manual assign / reassign / unassign (`POST /api/contacts/allocate`), balanced round-robin auto-allocation (`POST /api/contacts/auto-allocate`), workload summary (`GET /api/contacts/allocation-summary`), and `participant_allocations` audit trail.
   - Explicit 5-state `response_status`: `NOT_CONTACTED`, `PENDING`, `INTERESTED`, `NOT_INTERESTED`, `NEED_TIME_TO_DECIDE`.
4. **Campaigns with Multi-Image Durable Storage**:
   - Upload verified campaign images (JPEG/PNG/WebP/GIF up to 5 MB via magic-byte inspection) to S3/R2 (`STORAGE_DRIVER=s3`), Cloudinary (`STORAGE_DRIVER=cloudinary`), or local disk (`STORAGE_DRIVER=local`).
5. **One-Way Google Sheets Mirror (`PostgreSQL -> Google Sheets`)**:
   - Renders `TEAM MEMBERS` tab (zero passwords/tokens) and one tab per event sorted into `INTERESTED`, `NEED_TIME_TO_DECIDE`, `PENDING / NOT_CONTACTED`, `NOT_INTERESTED`, plus message/classification audit tabs.
   - Completely non-blocking; failures log to `orca.sheet_sync_runs`.
6. **Standalone WhatsApp Worker (`ORCA_WHATSAPP_BOT`)**:
   - Distributed in a separate package (`ORCA_WHATSAPP_BOT.zip`).
   - Connects strictly over HTTPS `/api/worker/*` using Bearer tokens—never connects directly to PostgreSQL or Google Sheets.
   - Supports 8-digit numeric WhatsApp pairing and terminal QR fallback.

## Quick Documentation Map

- [LOCAL_SETUP_GUIDE.md](LOCAL_SETUP_GUIDE.md) — Windows PowerShell & PostgreSQL setup, migrations, team seeding, and testing.
- [DEPLOYMENT_GUIDE.md](DEPLOYMENT_GUIDE.md) — Production deployment on Render + Neon PostgreSQL + R2/Cloudinary + Google Sheets.
- [WHATSAPP_BOT_SETUP_GUIDE.md](WHATSAPP_BOT_SETUP_GUIDE.md) — Running the standalone `ORCA_WHATSAPP_BOT` on team member laptops.
- [PROJECT_ARCHITECTURE.md](PROJECT_ARCHITECTURE.md) — Architecture diagram, RBAC model, DB tables, and API overview.
