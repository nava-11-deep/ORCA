# ORCA Production Deployment Guide (Render + Neon PostgreSQL)

## 1. Provision Neon PostgreSQL

1. Create a Neon project and PostgreSQL database (for example `orca_db`).
2. Copy the pooled or direct connection string, ensuring SSL is required:
   ```text
   postgresql://USER:PASSWORD@ep-xxxx.region.aws.neon.tech/orca_db?sslmode=require
   ```
   *(ORCA automatically enables TLS when `DATABASE_URL` includes `neon.tech` or `sslmode=require`.)*

## 2. Provision Durable Image Storage (Required on Render)

Render's local container disk is ephemeral across deploys and restarts. Configure either:

- **Cloudflare R2 / AWS S3 / Backblaze B2 (`STORAGE_DRIVER=s3`)**:
  - `S3_BUCKET`, `S3_REGION` (`auto` for R2), `S3_ENDPOINT` (`https://<account>.r2.cloudflarestorage.com`), `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`
- **OR Cloudinary (`STORAGE_DRIVER=cloudinary`)**:
  - `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`

## 3. Deploy ORCA Web Application on Render

1. Push the `ORCA_REBUILD` directory to a private Git repository.
2. In Render, create a **Web Service** (or use the included `render.yaml` Blueprint):
   - **Runtime**: Node
   - **Build Command**: `npm ci --omit=dev`
   - **Pre-Deploy Command**: `npm run migrate`
   - **Start Command**: `npm start`
   - **Health Check Path**: `/api/health`
3. Configure these Environment Variables in Render:
   - `NODE_ENV=production`
   - `PUBLIC_BASE_URL=https://your-orca-service.onrender.com`
   - `DATABASE_URL=<Neon connection string>`
   - `JWT_SECRET=<random 32+ char secret>`
   - `AI_SERVICE_KEY=<random 32+ char secret>`
   - `STORAGE_DRIVER=s3` (plus your `S3_*` or `CLOUDINARY_*` keys)
   - Optional Google Sheets reporting mirror:
     - `SPREADSHEET_ID=<Google Sheet ID>`
     - `GOOGLE_SERVICE_ACCOUNT_JSON=<minified service account JSON string>` *(share the Google Sheet with the service account `client_email` as Editor)*
   - Optional AI reply classification:
     - `GEMINI_API_KEY=<your Gemini API key>`

## 4. Initialize Production Database & Seed Initial Team

Run once from a local trusted terminal pointing temporarily at your Neon URL (or inside Render Shell):

```powershell
$env:DATABASE_URL = "postgresql://USER:PASSWORD@ep-xxxx.region.aws.neon.tech/orca_db?sslmode=require"
npm run migrate
node scripts\seed_team.js --file path\to\your-team-roster.json
```

All seeded members receive their temporary password with `must_change_password = true` and are prompted to choose a private password immediately after signing in.
