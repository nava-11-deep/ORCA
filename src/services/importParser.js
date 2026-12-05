/**
 * ORCA | Spreadsheet & CSV Import Parser
 *
 * Handles file reading (.xlsx, .csv), column auto-matching,
 * and phone number / email normalization.
 */
const { parse } = require("csv-parse/sync");
const ExcelJS = require("exceljs");

const E164_REGEX = /^\+[1-9][0-9]{7,14}$/;
const EMAIL_REGEX = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * Normalizes phone numbers into E.164 format.
 * Defaults 10-digit numbers to +91 (India standard for college students in demo).
 */
function normalizePhone(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/[^0-9+]/g, "").trim();
  if (!digits) return null;

  if (E164_REGEX.test(digits)) {
    return digits;
  }

  // Pure digits without leading '+'
  const cleanDigits = digits.replace(/\+/g, "");
  if (cleanDigits.length === 10) {
    return `+91${cleanDigits}`;
  }
  if (cleanDigits.length === 12 && cleanDigits.startsWith("91")) {
    return `+${cleanDigits}`;
  }

  return digits.startsWith("+") ? digits : `+${digits}`;
}

function normalizeEmail(raw) {
  if (!raw) return null;
  const em = String(raw).trim().toLowerCase();
  return EMAIL_REGEX.test(em) ? em : null;
}

/**
 * Auto-detects column names case-insensitively.
 */
function findColumnKey(headers, aliases) {
  for (const alias of aliases) {
    const match = headers.find((h) => h.toLowerCase().trim() === alias.toLowerCase());
    if (match) return match;
  }
  return null;
}

/**
 * Parses buffer into array of normalized contact row objects.
 */
async function parseFileBuffer(buffer, originalName) {
  const extension = require("path").extname(String(originalName || "")).toLowerCase();
  if (![".csv", ".xlsx"].includes(extension)) {
    throw new Error("Unsupported import format. Use .csv or .xlsx; save legacy .xls files as .xlsx first.");
  }
  const isCsv = extension === ".csv";
  const rows = [];

  if (isCsv) {
    const records = parse(buffer, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
    });
    if (records.length === 0) return [];

    const headers = Object.keys(records[0]);
    const nameCol = findColumnKey(headers, ["name", "full name", "student name", "student", "contact name"]);
    const collegeCol = findColumnKey(headers, ["college", "institution", "university", "dept", "department"]);
    const phoneCol = findColumnKey(headers, ["phone", "mobile", "contact", "whatsapp", "phone number"]);
    const emailCol = findColumnKey(headers, ["email", "email address", "mail"]);

    records.forEach((r, idx) => {
      rows.push({
        rowNumber: idx + 2, // Account for header row
        name: nameCol && r[nameCol] ? String(r[nameCol]).trim() : `Contact ${idx + 1}`,
        college: collegeCol && r[collegeCol] ? String(r[collegeCol]).trim() : null,
        rawPhone: phoneCol ? r[phoneCol] : null,
        rawEmail: emailCol ? r[emailCol] : null,
      });
    });
  } else {
    // Excel workbook
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    const worksheet = workbook.worksheets[0];
    if (!worksheet) return [];

    let headers = [];
    worksheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) {
        headers = row.values.slice(1).map((v) => (v ? String(v).trim() : ""));
        return;
      }

      const values = row.values.slice(1);
      const rowObj = {};
      headers.forEach((h, i) => {
        rowObj[h] = values[i] !== undefined ? String(values[i]).trim() : "";
      });

      const nameCol = findColumnKey(headers, ["name", "full name", "student name", "student", "contact name"]);
      const collegeCol = findColumnKey(headers, ["college", "institution", "university", "dept", "department"]);
      const phoneCol = findColumnKey(headers, ["phone", "mobile", "contact", "whatsapp", "phone number"]);
      const emailCol = findColumnKey(headers, ["email", "email address", "mail"]);

      rows.push({
        rowNumber,
        name: nameCol && rowObj[nameCol] ? rowObj[nameCol] : `Contact ${rowNumber - 1}`,
        college: collegeCol && rowObj[collegeCol] ? rowObj[collegeCol] : null,
        rawPhone: phoneCol ? rowObj[phoneCol] : null,
        rawEmail: emailCol ? rowObj[emailCol] : null,
      });
    });
  }

  return rows;
}

module.exports = {
  E164_REGEX,
  normalizePhone,
  normalizeEmail,
  parseFileBuffer,
};
