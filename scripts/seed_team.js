/**
 * ORCA | Idempotent Team Roster & Bootstrap Seeding Script
 *
 * Supports:
 * 1. Structured JSON or CSV roster file (--file path/to/team.json or TEAM_SEED_FILE env var)
 *    for provisioning the organising team (e.g. 3 Heads, 6 Coordinators, 18 Volunteers).
 * 2. Environment-configured bootstrap admin (ADMIN_NAME, ADMIN_EMAIL, ADMIN_PASSWORD, ADMIN_ROLE).
 *
 * Safe to re-run: never duplicates accounts or resets passwords of already-existing users
 * unless --update-roles is passed. Never hardcodes real credentials in the repository.
 */
const fs = require("fs");
const path = require("path");
const { parse } = require("csv-parse/sync");
const { Pool } = require("pg");
const auth = require("../src/auth/orca_auth");

function normalizeRole(raw) {
  const r = String(raw || "volunteer").trim().toLowerCase();
  if (r === "head" || r === "coordinator" || r === "volunteer") return r;
  throw new Error(`Invalid role "${raw}". Expected HEAD, COORDINATOR, or VOLUNTEER.`);
}

function parseRosterFile(filePath) {
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Roster file not found: ${absPath}`);
  }
  const ext = path.extname(absPath).toLowerCase();
  const raw = fs.readFileSync(absPath, "utf8");

  if (ext === ".json") {
    const parsed = JSON.parse(raw);
    const members = Array.isArray(parsed) ? parsed : parsed.members || [];
    const events = Array.isArray(parsed.events) ? parsed.events : [];
    const defaultEventName = parsed.eventName || process.env.EVENT_NAME || "";
    return { members, events, defaultEventName };
  }

  if (ext === ".csv") {
    const records = parse(raw, { columns: true, skip_empty_lines: true, trim: true });
    const members = records.map((r) => ({
      name: r.name || r.Name || r.full_name || "",
      email: r.email || r.Email || "",
      role: r.role || r.Role || "VOLUNTEER",
      password: r.password || r.Password || r.temporary_password || "",
      mustChangePassword: r.must_change_password !== "false" && r.mustChangePassword !== "false",
      events: r.events ? String(r.events).split("|").map((s) => s.trim()).filter(Boolean) : undefined,
    }));
    return {
      members,
      events: [],
      defaultEventName: process.env.EVENT_NAME || "",
    };
  }

  throw new Error("Unsupported roster format. Use .json or .csv");
}

async function seedTeam({
  pool,
  members = [],
  events = [],
  defaultEventName = "",
  forcePasswordChange = true,
} = {}) {
  if (!Array.isArray(members) || members.length === 0) {
    throw new Error("No team members provided to seed.");
  }

  const summary = {
    eventsCreated: 0,
    usersCreated: 0,
    usersExisting: 0,
    membershipsEnsured: 0,
    roles: { head: 0, coordinator: 0, volunteer: 0 },
  };

  await auth.withTransaction(pool, async (client) => {
    const eventMap = new Map();

    // Load existing events
    const existingEvents = await client.query("SELECT id, name FROM orca.events");
    for (const ev of existingEvents.rows) {
      eventMap.set(ev.name.toLowerCase(), ev.id);
    }

    const ensureEvent = async (evInput) => {
      const evObj = typeof evInput === "string" ? { name: evInput } : evInput;
      const evName = String(evObj.name || "").trim();
      if (!evName) return null;
      const key = evName.toLowerCase();
      if (eventMap.has(key)) return eventMap.get(key);

      const ins = await client.query(
        `INSERT INTO orca.events (name, event_date, registration_link, test_mode)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [
          evName,
          evObj.eventDate || null,
          evObj.registrationLink || null,
          evObj.testMode !== undefined ? Boolean(evObj.testMode) : true,
        ]
      );
      eventMap.set(key, ins.rows[0].id);
      summary.eventsCreated++;
      return ins.rows[0].id;
    };

    for (const ev of events) {
      await ensureEvent(ev);
    }
    if (defaultEventName) {
      await ensureEvent(defaultEventName);
    }

    const allEventIds = () => Array.from(eventMap.values());

    for (const item of members) {
      const name = String(item.name || "").trim();
      const email = String(item.email || "").trim().toLowerCase();
      const role = normalizeRole(item.role);
      const password = String(item.password || "");
      const mustChange =
        item.mustChangePassword !== undefined
          ? Boolean(item.mustChangePassword)
          : forcePasswordChange;

      if (!name || !email) {
        throw new Error(`Each member requires name and email (received: ${JSON.stringify({ name, email })})`);
      }

      summary.roles[role]++;

      const existing = await client.query(
        "SELECT id, role FROM orca.users WHERE email = $1",
        [email]
      );

      let userId;
      if (existing.rows.length > 0) {
        userId = existing.rows[0].id;
        summary.usersExisting++;
      } else {
        if (!password || password.length < 10) {
          throw new Error(`New account for ${email} requires a temporary password of at least 10 characters.`);
        }
        const passwordHash = await auth.hashPassword(password);
        const insUser = await client.query(
          `INSERT INTO orca.users (name, email, password_hash, role, must_change_password)
           VALUES ($1, $2, $3, $4::orca.user_role, $5)
           RETURNING id`,
          [name, email, passwordHash, role, mustChange]
        );
        userId = insUser.rows[0].id;
        summary.usersCreated++;
      }

      let targetEventIds = [];
      if (Array.isArray(item.events) && item.events.length > 0) {
        for (const evName of item.events) {
          const eid = await ensureEvent(evName);
          if (eid) targetEventIds.push(eid);
        }
      } else {
        targetEventIds = allEventIds();
      }

      for (const eid of targetEventIds) {
        const memRes = await client.query(
          `INSERT INTO orca.event_members (event_id, user_id, role)
           VALUES ($1, $2, $3::orca.user_role)
           ON CONFLICT (event_id, user_id) DO NOTHING
           RETURNING event_id`,
          [eid, userId, role]
        );
        if (memRes.rows.length > 0) {
          summary.membershipsEnsured++;
        }
      }
    }
  });

  return summary;
}

async function main() {
  const args = process.argv.slice(2);
  let filePath = process.env.TEAM_SEED_FILE || "";
  let forceChange = true;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--file" && args[i + 1]) {
      filePath = args[i + 1];
      i++;
    } else if (args[i] === "--no-force-change") {
      forceChange = false;
    }
  }

  let payload;
  if (filePath) {
    payload = parseRosterFile(filePath);
  } else if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    payload = {
      defaultEventName: process.env.EVENT_NAME || "Default Event",
      events: [],
      members: [
        {
          name: process.env.ADMIN_NAME || "ORCA Head",
          email: process.env.ADMIN_EMAIL,
          role: process.env.ADMIN_ROLE || "HEAD",
          password: process.env.ADMIN_PASSWORD,
          mustChangePassword: false,
        },
      ],
    };
  } else {
    console.error(
      "Usage:\n" +
        "  node scripts/seed_team.js --file path/to/team-roster.json\n" +
        "  OR set ADMIN_NAME, ADMIN_EMAIL, ADMIN_PASSWORD, ADMIN_ROLE (HEAD|COORDINATOR|VOLUNTEER)"
    );
    process.exit(1);
  }

  const databaseUrl = process.env.DATABASE_URL;
  const isProd = process.env.NODE_ENV === "production";
  const wantsSsl =
    process.env.PGSSLMODE === "require" ||
    /sslmode=require|neon\.tech/i.test(databaseUrl || "") ||
    (isProd && process.env.PGSSLMODE !== "disable");

  const pool = new Pool({
    ...(databaseUrl
      ? { connectionString: databaseUrl }
      : {
          host: process.env.PGHOST || "127.0.0.1",
          port: process.env.PGPORT ? Number(process.env.PGPORT) : 5432,
          user: process.env.PGUSER || "postgres",
          password: process.env.PGPASSWORD || "",
          database: process.env.PGDATABASE || "orca_db",
        }),
    ...(wantsSsl
      ? { ssl: { rejectUnauthorized: process.env.PGSSL_REJECT_UNAUTHORIZED !== "false" } }
      : {}),
  });

  try {
    const summary = await seedTeam({
      pool,
      members: payload.members,
      events: payload.events,
      defaultEventName: payload.defaultEventName,
      forcePasswordChange: forceChange,
    });
    console.log("Team seeding complete:", JSON.stringify(summary, null, 2));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Team seeding failed:", err.message);
    process.exit(1);
  });
}

module.exports = { seedTeam, parseRosterFile, normalizeRole };
