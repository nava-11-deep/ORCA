/**
 * ORCA | Durable Attachment Storage Service
 *
 * Supports:
 * - "s3"         : S3-compatible object storage (AWS S3, Cloudflare R2, Backblaze B2, MinIO) via AWS SigV4 + fetch
 * - "cloudinary" : Cloudinary signed REST API upload/fetch/delete
 * - "local"      : Local filesystem (uploads/) for development/test or explicitly opted-in persistent disk
 *
 * Render's local filesystem is ephemeral; production rejects local storage unless
 * S3/Cloudinary or ALLOW_LOCAL_UPLOADS=true is configured.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const config = require("../config");
const { AppError } = require("../middleware/errors");

const ALLOWED_IMAGE_TYPES = new Map([
  ["image/jpeg", ".jpg"],
  ["image/png", ".png"],
  ["image/webp", ".webp"],
  ["image/gif", ".gif"],
]);

const MAX_PDF_BYTES = 15 * 1024 * 1024; // 15 MB

function detectPdfBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 5) return false;
  const headerSlice = buffer.slice(0, 1024).toString("latin1");
  return headerSlice.includes("%PDF-");
}

function validatePdfUpload(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw new AppError(400, "MISSING_FILE", "Please select a PDF file to upload");
  }
  if (file.buffer.length > MAX_PDF_BYTES) {
    throw new AppError(400, "FILE_TOO_LARGE", "Rulebook PDF size must be 15 MB or smaller");
  }
  const origName = String(file.originalname || "rulebook.pdf");
  const isPdfMime = !file.mimetype || file.mimetype === "application/pdf" || file.mimetype === "application/x-pdf" || file.mimetype === "application/octet-stream";
  const hasPdfExt = /\.pdf$/i.test(origName);
  if (!isPdfMime && !hasPdfExt) {
    throw new AppError(400, "INVALID_PDF_TYPE", "Only PDF files (.pdf) are supported");
  }
  if (!detectPdfBuffer(file.buffer)) {
    throw new AppError(400, "INVALID_PDF_TYPE", "File is not a valid PDF document");
  }
  let safeName = sanitizeFileName(origName);
  if (!/\.pdf$/i.test(safeName)) safeName = `${safeName}.pdf`;
  return { mimeType: "application/pdf", safeName, ext: ".pdf" };
}

function detectImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  // GIF: GIF87a or GIF89a
  if (buffer.slice(0, 4).toString("ascii") === "GIF8") {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    buffer.slice(0, 4).toString("ascii") === "RIFF" &&
    buffer.slice(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function sanitizeFileName(originalName) {
  const base = path.basename(String(originalName || "image")).replace(/[^a-zA-Z0-9._-]/g, "_");
  return base.slice(0, 120) || "image";
}

function validateImageUpload(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw new AppError(400, "MISSING_FILE", "Please select an image file to upload");
  }
  if (file.buffer.length > config.storage.maxFileSizeBytes) {
    throw new AppError(400, "FILE_TOO_LARGE", "Image size must be 5 MB or smaller");
  }
  const detectedMime = detectImageType(file.buffer);
  if (!detectedMime || !ALLOWED_IMAGE_TYPES.has(detectedMime)) {
    throw new AppError(
      400,
      "INVALID_IMAGE_TYPE",
      "Only valid JPEG, PNG, WebP, or GIF image files are supported"
    );
  }
  const safeName = sanitizeFileName(file.originalname);
  const ext = ALLOWED_IMAGE_TYPES.get(detectedMime);
  return { mimeType: detectedMime, safeName, ext };
}

function hmacSha256(key, data, encoding) {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest(encoding);
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function buildS3Target(objectKey) {
  const { bucket, endpoint, region, forcePathStyle } = config.storage.s3;
  if (!bucket) throw new Error("S3_BUCKET is required");
  const encodedKey = objectKey.split("/").map(encodeURIComponent).join("/");
  if (endpoint) {
    const base = new URL(endpoint);
    if (forcePathStyle) {
      return {
        url: `${base.origin}/${bucket}/${encodedKey}`,
        host: base.host,
        canonicalUri: `/${bucket}/${encodedKey}`,
      };
    }
    return {
      url: `${base.protocol}//${bucket}.${base.host}/${encodedKey}`,
      host: `${bucket}.${base.host}`,
      canonicalUri: `/${encodedKey}`,
    };
  }
  const host = `${bucket}.s3.${region}.amazonaws.com`;
  return {
    url: `https://${host}/${encodedKey}`,
    host,
    canonicalUri: `/${encodedKey}`,
  };
}

function signS3Request({ method, objectKey, payloadHash, contentType = "" }) {
  const { region, accessKeyId, secretAccessKey } = config.storage.s3;
  const target = buildS3Target(objectKey);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);

  const headers = {
    host: target.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (contentType) headers["content-type"] = contentType;

  const sortedKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]}\n`).join("");
  const signedHeaders = sortedKeys.join(";");

  const canonicalRequest = [
    method,
    target.canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256Hex(Buffer.from(canonicalRequest, "utf8")),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = hmacSha256(kSigning, stringToSign, "hex");

  headers.Authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { url: target.url, headers };
}

async function uploadToS3(objectKey, buffer, mimeType) {
  const payloadHash = sha256Hex(buffer);
  const { url, headers } = signS3Request({
    method: "PUT",
    objectKey,
    payloadHash,
    contentType: mimeType,
  });
  const res = await fetch(url, { method: "PUT", headers, body: buffer });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new AppError(502, "STORAGE_UPLOAD_FAILED", `Object storage upload failed (${res.status}): ${body.slice(0, 120)}`);
  }
  const publicUrl = config.storage.s3.publicBaseUrl
    ? `${config.storage.s3.publicBaseUrl}/${objectKey}`
    : null;
  return { storageProvider: "s3", objectKey, storagePath: objectKey, publicUrl };
}

async function readFromS3(objectKey) {
  const payloadHash = sha256Hex(Buffer.alloc(0));
  const { url, headers } = signS3Request({ method: "GET", objectKey, payloadHash });
  const res = await fetch(url, { method: "GET", headers });
  if (!res.ok) {
    throw new AppError(404, "ATTACHMENT_NOT_FOUND", "Attachment binary could not be retrieved from storage");
  }
  const arr = await res.arrayBuffer();
  return Buffer.from(arr);
}

async function deleteFromS3(objectKey) {
  const payloadHash = sha256Hex(Buffer.alloc(0));
  const { url, headers } = signS3Request({ method: "DELETE", objectKey, payloadHash });
  await fetch(url, { method: "DELETE", headers }).catch(() => {});
}

async function uploadToCloudinary(objectKey, buffer, mimeType) {
  const { cloudName, apiKey, apiSecret, folder } = config.storage.cloudinary;
  const timestamp = Math.floor(Date.now() / 1000);
  const publicId = objectKey.replace(/\.[^.]+$/, "");
  const toSign = `folder=${folder}&public_id=${publicId}&timestamp=${timestamp}${apiSecret}`;
  const signature = crypto.createHash("sha1").update(toSign, "utf8").digest("hex");

  const form = new FormData();
  form.append("file", `data:${mimeType};base64,${buffer.toString("base64")}`);
  form.append("api_key", apiKey);
  form.append("timestamp", String(timestamp));
  form.append("folder", folder);
  form.append("public_id", publicId);
  form.append("signature", signature);

  const res = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, {
    method: "POST",
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.secure_url) {
    throw new AppError(502, "STORAGE_UPLOAD_FAILED", data?.error?.message || "Cloudinary upload failed");
  }
  return {
    storageProvider: "cloudinary",
    objectKey: data.public_id,
    storagePath: data.secure_url,
    publicUrl: data.secure_url,
  };
}

async function uploadCampaignImage({ eventId, file }) {
  const { mimeType, safeName, ext } = validateImageUpload(file);
  const driver = config.storage.driver;

  if (config.isProd && driver === "local" && !config.storage.allowLocalInProd) {
    throw new AppError(
      503,
      "STORAGE_NOT_CONFIGURED",
      "Durable object storage (S3/R2 or Cloudinary) must be configured in production so uploaded campaign images persist across restarts."
    );
  }

  const keyName = `${crypto.randomUUID()}${ext}`;
  const objectKey = `campaigns/${eventId}/${keyName}`;

  let stored;
  if (driver === "s3") {
    stored = await uploadToS3(objectKey, file.buffer, mimeType);
  } else if (driver === "cloudinary") {
    stored = await uploadToCloudinary(objectKey, file.buffer, mimeType);
  } else {
    const destPath = path.join(config.storage.localDir, objectKey);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, file.buffer);
    stored = {
      storageProvider: "local",
      objectKey,
      storagePath: objectKey,
      publicUrl: null,
    };
  }

  return {
    ...stored,
    fileName: safeName,
    mimeType,
    sizeBytes: file.buffer.length,
  };
}

async function readStoredObject(attachment) {
  const provider = attachment.storage_provider || "local";
  const key = attachment.object_key || attachment.storage_path;

  if (provider === "s3") {
    return readFromS3(key);
  }
  if (provider === "cloudinary" && attachment.public_url) {
    const res = await fetch(attachment.public_url);
    if (!res.ok) throw new AppError(404, "ATTACHMENT_NOT_FOUND", "Attachment not found in Cloudinary");
    return Buffer.from(await res.arrayBuffer());
  }

  const resolved = path.resolve(config.storage.localDir, key);
  const baseResolved = path.resolve(config.storage.localDir);
  if (!resolved.startsWith(baseResolved + path.sep) && resolved !== baseResolved) {
    throw new AppError(403, "FORBIDDEN", "Invalid attachment path");
  }
  if (!fs.existsSync(resolved)) {
    throw new AppError(404, "ATTACHMENT_NOT_FOUND", "Attachment file not found");
  }
  return fs.readFileSync(resolved);
}

async function deleteStoredObject(attachment) {
  const provider = attachment.storage_provider || "local";
  const key = attachment.object_key || attachment.storage_path;
  if (!key || key === "[deleted]") return;

  if (provider === "s3") {
    await deleteFromS3(key);
    return;
  }
  if (provider === "local") {
    const resolved = path.resolve(config.storage.localDir, key);
    const baseResolved = path.resolve(config.storage.localDir);
    if (resolved.startsWith(baseResolved + path.sep) && fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
  }
}

async function uploadRawPdfToCloudinary({ objectKey, buffer, fetchFn = global.fetch }) {
  const { cloudName, apiKey, apiSecret, folder } = config.storage.cloudinary;
  if (!cloudName || !apiKey || !apiSecret) {
    throw new AppError(503, "CLOUDINARY_NOT_CONFIGURED", "Cloudinary credentials are not configured");
  }
  const timestamp = Math.floor(Date.now() / 1000);
  // Keep .pdf extension in public_id for Cloudinary raw assets so delivery URL preserves .pdf
  const publicId = /\.pdf$/i.test(objectKey) ? objectKey : `${objectKey}.pdf`;
  const toSign = `folder=${folder}&public_id=${publicId}&timestamp=${timestamp}${apiSecret}`;
  const signature = crypto.createHash("sha1").update(toSign, "utf8").digest("hex");

  const form = new FormData();
  const blob = new Blob([buffer], { type: "application/pdf" });
  form.append("file", blob, path.basename(publicId));
  form.append("api_key", apiKey);
  form.append("timestamp", String(timestamp));
  form.append("folder", folder);
  form.append("public_id", publicId);
  form.append("signature", signature);

  const res = await fetchFn(`https://api.cloudinary.com/v1_1/${cloudName}/raw/upload`, {
    method: "POST",
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.secure_url) {
    throw new AppError(502, "STORAGE_UPLOAD_FAILED", data?.error?.message || "Cloudinary PDF upload failed");
  }
  return {
    storageProvider: "cloudinary",
    objectKey: data.public_id,
    publicId: data.public_id,
    storagePath: data.secure_url,
    publicUrl: data.secure_url,
  };
}

async function deleteRawFromCloudinary(publicId, { fetchFn = global.fetch } = {}) {
  const { cloudName, apiKey, apiSecret } = config.storage.cloudinary;
  if (!publicId || !cloudName || !apiKey || !apiSecret) return false;
  const timestamp = Math.floor(Date.now() / 1000);
  const toSign = `public_id=${publicId}&timestamp=${timestamp}${apiSecret}`;
  const signature = crypto.createHash("sha1").update(toSign, "utf8").digest("hex");

  const body = new URLSearchParams({
    public_id: publicId,
    api_key: apiKey,
    timestamp: String(timestamp),
    signature,
  });

  const res = await fetchFn(`https://api.cloudinary.com/v1_1/${cloudName}/raw/destroy`, {
    method: "POST",
    body,
  }).catch(() => null);
  return Boolean(res && res.ok);
}

async function uploadRulebookPdf({ eventId, file, publicBaseUrl = "", fetchFn = global.fetch }) {
  const { mimeType, safeName } = validatePdfUpload(file);
  const hasCloudinary = Boolean(
    config.storage.cloudinary.cloudName &&
      config.storage.cloudinary.apiKey &&
      config.storage.cloudinary.apiSecret
  );
  const driver = hasCloudinary ? "cloudinary" : config.storage.driver;

  if (config.isProd && driver === "local" && !config.storage.allowLocalInProd) {
    throw new AppError(
      503,
      "STORAGE_NOT_CONFIGURED",
      "Cloudinary (or S3/persistent storage) must be configured in production to store event rulebook PDFs."
    );
  }

  const baseStem = safeName.replace(/\.pdf$/i, "").slice(0, 60) || "rulebook";
  const keyName = `${crypto.randomUUID()}_${baseStem}.pdf`;
  const objectKey = `rulebooks/${eventId}/${keyName}`;

  if (driver === "cloudinary") {
    const uploaded = await uploadRawPdfToCloudinary({ objectKey, buffer: file.buffer, fetchFn });
    return { ...uploaded, fileName: safeName, mimeType, sizeBytes: file.buffer.length };
  }
  if (driver === "s3") {
    const uploaded = await uploadToS3(objectKey, file.buffer, mimeType);
    return {
      ...uploaded,
      publicId: `s3:${objectKey}`,
      fileName: safeName,
      mimeType,
      sizeBytes: file.buffer.length,
    };
  }

  const destPath = path.join(config.storage.localDir, objectKey);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, file.buffer);
  const basePrefix = publicBaseUrl ? publicBaseUrl.replace(/\/$/, "") : "";
  return {
    storageProvider: "local",
    objectKey,
    publicId: `local:${objectKey}`,
    storagePath: objectKey,
    publicUrl: `${basePrefix}/api/events/${eventId}/rulebook-pdf/file`,
    fileName: safeName,
    mimeType,
    sizeBytes: file.buffer.length,
  };
}

async function deleteRulebookPdf({ publicId, fetchFn = global.fetch } = {}) {
  if (!publicId) return;
  if (publicId.startsWith("local:")) {
    const key = publicId.slice("local:".length);
    const resolved = path.resolve(config.storage.localDir, key);
    const baseResolved = path.resolve(config.storage.localDir);
    if (resolved.startsWith(baseResolved + path.sep) && fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
    return;
  }
  if (publicId.startsWith("s3:")) {
    await deleteFromS3(publicId.slice("s3:".length));
    return;
  }
  await deleteRawFromCloudinary(publicId, { fetchFn });
}

function readLocalRulebookPdf(publicId) {
  if (!publicId || !publicId.startsWith("local:")) return null;
  const key = publicId.slice("local:".length);
  const resolved = path.resolve(config.storage.localDir, key);
  const baseResolved = path.resolve(config.storage.localDir);
  if (!resolved.startsWith(baseResolved + path.sep) || !fs.existsSync(resolved)) {
    return null;
  }
  return fs.readFileSync(resolved);
}

module.exports = {
  detectImageType,
  detectPdfBuffer,
  validateImageUpload,
  validatePdfUpload,
  uploadCampaignImage,
  uploadRawPdfToCloudinary,
  deleteRawFromCloudinary,
  uploadRulebookPdf,
  deleteRulebookPdf,
  readLocalRulebookPdf,
  readStoredObject,
  deleteStoredObject,
};
