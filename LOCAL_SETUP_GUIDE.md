# ORCA Local Development Setup Guide (Windows PowerShell)

## Prerequisites

- **Node.js 20+ LTS** (`node -v`)
- **PostgreSQL 16–18** running locally (`psql --version`)

## 1. Install Dependencies & Configure Environment

```powershell
cd ORCA_REBUILD
npm install
Copy-Item .env.example .env
```

Edit `.env` for local development:

```ini
NODE_ENV=development
PORT=3000
PUBLIC_BASE_URL=http://localhost:3000
DATABASE_URL=postgresql://postgres:YOUR_PASSWORD@127.0.0.1:5432/orca_db
PGSSLMODE=disable
JWT_SECRET=replace-with-a-random-string-at-least-32-chars
AI_SERVICE_KEY=replace-with-another-random-string-at-least-32-chars
STORAGE_DRIVER=local
```

## 2. Create Local Database & Run Migrations

Create `orca_db` (and `orca_test` for tests) once using `psql`:

```powershell
psql -U postgres -c "CREATE DATABASE orca_db;"
psql -U postgres -c "CREATE DATABASE orca_test;"
```

Run idempotent schema setup & migrations (`01_schema.sql` and `04`–`09`):

```powershell
npm run migrate
```

## 3. Seed Initial Organising Team (3 Heads, 6 Coordinators, 18 Volunteers)

Copy the example JSON or CSV template and fill in your real emails and temporary passwords (do **not** commit your populated file to Git):

```powershell
Copy-Item scripts\team-seed.example.json scripts\team-roster.local.json
notepad scripts\team-roster.local.json
node scripts\seed_team.js --file scripts\team-roster.local.json
```

Alternatively, bootstrap a single initial Head account via environment variables:

```powershell
$env:ADMIN_NAME = "First Head"
$env:ADMIN_EMAIL = "head1@yourdomain.org"
$env:ADMIN_PASSWORD = "ChangeMeTempPass123"
$env:ADMIN_ROLE = "HEAD"
node scripts\seed_team.js
```

Re-running `seed_team.js` is safe and idempotent—it skips existing emails without creating duplicates.

## 4. Start the Local Server

```powershell
npm run dev
```

Open `http://localhost:3000` in your browser. Health check: `GET http://localhost:3000/api/health`.

## 5. Run the Automated Test Suite

Create `.env.test` from `.env.test.example` (pointing `DATABASE_URL` strictly to `orca_test`), initialize the test schema, and run all tests:

```powershell
Copy-Item .env.test.example .env.test
notepad .env.test
npm run setup-test-db
npm test
```
