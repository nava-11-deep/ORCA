/**
 * ORCA | Configuration loader and validation
 *
 * Enforces startup constraints:
 * - JWT_SECRET must exist and be at least 32 characters long.
 * - Database credentials must be provided via DATABASE_URL or PG* variables.
 * - Supports local PostgreSQL and Neon PostgreSQL (SSL) via environment variables.
 */
const fs = require("fs");
const path = require("path");

const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || typeof jwtSecret !== "string" || jwtSecret.length < 32) {
  console.error("FATAL: JWT_SECRET environment variable is missing or shorter than 32 characters.");
  process.exit(1);
}

const nodeEnv = process.env.NODE_ENV || "development";
const isProd = nodeEnv === "production";

function buildDbConfig() {
  const maxPool = process.env.PGPOOL_MAX ? Number(process.env.PGPOOL_MAX) : 10;
  const base = process.env.DATABASE_URL
    ? { connectionString: process.env.DATABASE_URL }
    : {
        host: process.env.PGHOST || "127.0.0.1",
        port: process.env.PGPORT ? Number(process.env.PGPORT) : 5432,
        user: process.env.PGUSER || "postgres",
        password: process.env.PGPASSWORD || "",
        database: process.env.PGDATABASE || "orca_db",
      };

  const urlStr = process.env.DATABASE_URL || "";
  const wantsSsl =
    process.env.PGSSLMODE === "require" ||
    process.env.PGSSLMODE === "verify-full" ||
    /sslmode=require|neon\.tech/i.test(urlStr) ||
    (isProd && process.env.PGSSLMODE !== "disable");

  return {
    ...base,
    max: Number.isFinite(maxPool) && maxPool > 0 ? maxPool : 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
    ...(wantsSsl
      ? {
          ssl: {
            rejectUnauthorized: process.env.PGSSL_REJECT_UNAUTHORIZED !== "false",
          },
        }
      : {}),
  };
}

function buildStorageConfig() {
  // Supported drivers: "s3" (AWS S3 / Cloudflare R2 / Backblaze B2 / MinIO),
  // "cloudinary", or "local" (dev/test or explicitly mounted Render persistent disk).
  const explicitDriver = (process.env.STORAGE_DRIVER || "").trim().toLowerCase();
  const hasS3 = Boolean(
    process.env.S3_BUCKET &&
      process.env.S3_ACCESS_KEY_ID &&
      process.env.S3_SECRET_ACCESS_KEY
  );
  const hasCloudinary = Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET
  );

  let driver = explicitDriver;
  if (!driver) {
    if (hasS3) driver = "s3";
    else if (hasCloudinary) driver = "cloudinary";
    else driver = "local";
  }

  return {
    driver,
    allowLocalInProd: process.env.ALLOW_LOCAL_UPLOADS === "true",
    localDir: path.resolve(
      process.env.UPLOAD_DIR || path.join(__dirname, "..", "uploads")
    ),
    maxFileSizeBytes: 5 * 1024 * 1024, // 5 MB
    s3: {
      bucket: process.env.S3_BUCKET || "",
      region: process.env.S3_REGION || "auto",
      endpoint: (process.env.S3_ENDPOINT || "").replace(/\/$/, ""),
      accessKeyId: process.env.S3_ACCESS_KEY_ID || "",
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || "",
      publicBaseUrl: (process.env.S3_PUBLIC_BASE_URL || "").replace(/\/$/, ""),
      forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== "false",
    },
    cloudinary: {
      cloudName: process.env.CLOUDINARY_CLOUD_NAME || "",
      apiKey: process.env.CLOUDINARY_API_KEY || "",
      apiSecret: process.env.CLOUDINARY_API_SECRET || "",
      folder: process.env.CLOUDINARY_FOLDER || "orca-campaigns",
    },
  };
}

module.exports = {
  env: nodeEnv,
  isProd,
  port: process.env.PORT ? Number(process.env.PORT) : 3000,
  publicBaseUrl: process.env.PUBLIC_BASE_URL
    ? process.env.PUBLIC_BASE_URL.replace(/\/$/, "")
    : "",
  jwt: {
    secret: jwtSecret,
    expiresIn: "8h",
    expirySeconds: 8 * 60 * 60,
  },
  cookie: {
    name: "orca_session",
    options: {
      httpOnly: true,
      sameSite: "lax",
      secure: isProd,
      maxAge: 8 * 60 * 60 * 1000,
    },
  },
  db: buildDbConfig(),
  storage: buildStorageConfig(),
  bodyLimit: "1mb",
  rateLimit: {
    windowMs: 15 * 60 * 1000,
    maxAttempts: 10,
  },
  aiServiceKey:
    process.env.AI_SERVICE_KEY ||
    (isProd ? "" : "orca-local-development-key-change-before-deploy"),
  gemini: (() => {
    const envKeys = (process.env.GEMINI_API_KEYS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    let fileKey = "";
    const apiKeysPath = path.join(__dirname, "..", "apikeys.txt");
    if (
      !isProd &&
      !process.env.GEMINI_API_KEY &&
      !envKeys.length &&
      fs.existsSync(apiKeysPath)
    ) {
      const firstLine = fs
        .readFileSync(apiKeysPath, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean);
      if (firstLine) {
        fileKey = firstLine.includes("=")
          ? firstLine.split("=").slice(1).join("=").trim()
          : firstLine;
      }
    }
    const primary = process.env.GEMINI_API_KEY || envKeys[0] || fileKey || "";
    const fallback = process.env.GEMINI_FALLBACK_KEY || envKeys[1] || "";
    const allKeys = Array.from(
      new Set([primary, fallback, ...envKeys].filter(Boolean))
    );
    return {
      apiKey: primary,
      fallbackKey: fallback,
      keys: allKeys,
      model: process.env.GEMINI_MODEL || "gemini-flash-lite-latest",
      fallbackModel: process.env.GEMINI_FALLBACK_MODEL || "gemini-3.8-flash",
    };
  })(),
  sheets: (() => {
    let serviceAccountJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON || "";
    if (!isProd && !serviceAccountJson && process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      const credPath = path.resolve(process.env.GOOGLE_APPLICATION_CREDENTIALS);
      if (fs.existsSync(credPath)) {
        serviceAccountJson = fs.readFileSync(credPath, "utf8");
      }
    }
    return {
      spreadsheetId: process.env.SPREADSHEET_ID || "",
      serviceAccountJson,
    };
  })(),
};
