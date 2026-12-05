const { test, describe, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const supertest = require("supertest");
const app = require("../src/app");
const {
  cleanDatabase,
  createTestUser,
  createTestEvent,
  addEventMember,
  getAuthCookie,
} = require("./helpers");

describe("New Features & Prototype Compatibility Endpoints", () => {
  beforeEach(async () => {
    await cleanDatabase();
  });

  test("Events Hub: list, create, update, and delete events", async () => {
    const coordinator = await createTestUser({ name: "Mahith Sai", email: "mahith@gmail.com" });
    const event = await createTestEvent({ name: "Tech Fest 2026" });
    await addEventMember(event.id, coordinator.id, "coordinator");
    const sessionCookie = getAuthCookie(coordinator);

    // 1. GET /api/events
    const listRes = await supertest(app)
      .get("/api/events")
      .set("Cookie", sessionCookie)
      .expect(200);

    assert.ok(Array.isArray(listRes.body.events));
    assert.equal(listRes.body.events.length, 1);
    assert.equal(listRes.body.events[0].name, "Tech Fest 2026");

    // 2. POST /api/events (Create new event)
    const createRes = await supertest(app)
      .post("/api/events")
      .set("Cookie", sessionCookie)
      .send({
        name: "Alumni Meet 2026",
        eventDate: "2026-12-05",
        registrationLink: "alumni.college.edu/rsvp",
      })
      .expect(201);

    assert.equal(createRes.body.event.name, "Alumni Meet 2026");
    const newEventId = createRes.body.event.id;

    // 3. PATCH /api/events/:id
    const updateRes = await supertest(app)
      .patch(`/api/events/${newEventId}`)
      .set("Cookie", sessionCookie)
      .send({ name: "Alumni Meet 2026 (Updated)" })
      .expect(200);

    assert.equal(updateRes.body.event.name, "Alumni Meet 2026 (Updated)");

    // 4. DELETE /api/events/:id
    const delRes = await supertest(app)
      .delete(`/api/events/${newEventId}`)
      .set("Cookie", sessionCookie)
      .expect(200);

    assert.equal(delRes.body.status, "Archived");
  });

  test("Contacts CRUD: manual add and delete", async () => {
    const volunteer = await createTestUser({ name: "Navadeep", email: "navadeep@gmail.com" });
    const event = await createTestEvent({ name: "Tech Fest 2026" });
    await addEventMember(event.id, volunteer.id, "volunteer");
    const sessionCookie = getAuthCookie(volunteer);

    // 1. POST /api/contacts
    const addRes = await supertest(app)
      .post("/api/contacts")
      .set("Cookie", sessionCookie)
      .set("X-Event-Id", event.id)
      .send({
        name: "Aakash Verma",
        college: "IIT Madras",
        phone: "9876543210",
        email: "aakash@example.com",
      })
      .expect(201);

    assert.equal(addRes.body.contact.name, "Aakash Verma");
    assert.equal(addRes.body.contact.phone, "+919876543210");
    const contactId = addRes.body.contact.id;

    // 2. DELETE /api/contacts/:id
    const delRes = await supertest(app)
      .delete(`/api/contacts/${contactId}`)
      .set("Cookie", sessionCookie)
      .set("X-Event-Id", event.id)
      .expect(200);

    assert.equal(delRes.body.ok, true);
    assert.equal(delRes.body.id, contactId);
  });

  test("Groups Management: rename and delete static group", async () => {
    const coordinator = await createTestUser({ name: "Mahith Sai", email: "mahith@gmail.com" });
    const event = await createTestEvent({ name: "Tech Fest 2026" });
    await addEventMember(event.id, coordinator.id, "coordinator");
    const sessionCookie = getAuthCookie(coordinator);

    // 1. Create static group
    const createRes = await supertest(app)
      .post("/api/groups")
      .set("Cookie", sessionCookie)
      .set("X-Event-Id", event.id)
      .send({ name: "Workshop Leads" })
      .expect(201);

    const groupId = createRes.body.id;

    // 2. PATCH /api/groups/:id (Rename)
    const renameRes = await supertest(app)
      .patch(`/api/groups/${groupId}`)
      .set("Cookie", sessionCookie)
      .set("X-Event-Id", event.id)
      .send({ name: "Workshop Coordinators" })
      .expect(200);

    assert.equal(renameRes.body.group.name, "Workshop Coordinators");

    // 3. DELETE /api/groups/:id (Delete)
    const delRes = await supertest(app)
      .delete(`/api/groups/${groupId}`)
      .set("Cookie", sessionCookie)
      .set("X-Event-Id", event.id)
      .expect(200);

    assert.equal(delRes.body.ok, true);
  });

  test("Team Management: add member, change role, and remove member", async () => {
    const coordinator = await createTestUser({ name: "Mahith Sai", email: "mahith@gmail.com" });
    const event = await createTestEvent({ name: "Tech Fest 2026" });
    await addEventMember(event.id, coordinator.id, "coordinator");
    const sessionCookie = getAuthCookie(coordinator);

    // 1. POST /api/team/members
    const addRes = await supertest(app)
      .post("/api/team/members")
      .set("Cookie", sessionCookie)
      .set("X-Event-Id", event.id)
      .send({
  name: "Dhakshin",
  email: "dhakshin@gmail.com",
  role: "volunteer",
  password: "strongpassword123",
})
      .expect(201);

    assert.equal(addRes.body.member.name, "Dhakshin");
    const memberId = addRes.body.member.id;

    // 2. PATCH /api/team/members/:id (Role promotion)
    const roleRes = await supertest(app)
      .patch(`/api/team/members/${memberId}`)
      .set("Cookie", sessionCookie)
      .set("X-Event-Id", event.id)
      .send({ role: "coordinator" })
      .expect(200);

    assert.equal(roleRes.body.role, "coordinator");

    // 3. DELETE /api/team/members/:id (Remove member)
    const delRes = await supertest(app)
      .delete(`/api/team/members/${memberId}`)
      .set("Cookie", sessionCookie)
      .set("X-Event-Id", event.id)
      .expect(200);

    assert.equal(delRes.body.ok, true);
  });


  test("Personal-data deletion redacts reply history, identifiers, attachment metadata and inbox rows", async () => {
    const coordinator = await createTestUser({ name: "Privacy Coordinator", email: "privacy-coord@example.com" });
    const volunteer = await createTestUser({ name: "Privacy Volunteer", email: "privacy-vol@example.com" });
    const event = await createTestEvent({ name: "Privacy Test Event" });
    await addEventMember(event.id, coordinator.id, "coordinator");
    await addEventMember(event.id, volunteer.id, "volunteer");
    const cookie = getAuthCookie(coordinator);

    const contact = await require("../src/db").query(
      `INSERT INTO orca.contacts (event_id, owner_id, name, college, phone, email, whatsapp_jid, whatsapp_lid)
       VALUES ($1, $2, 'Privacy Contact', 'Private College', '+919876500001', 'private@example.com',
               '919876500001@s.whatsapp.net', '123456789012345@lid')
       RETURNING id`,
      [event.id, volunteer.id]
    );
    const attachment = await require("../src/db").query(
      `INSERT INTO orca.attachments (event_id, kind, file_name, mime_type, size_bytes, storage_path, uploaded_by)
       VALUES ($1, 'id_card', 'privacy-contact-id.png', 'image/png', 1200, 'uploads/privacy-contact-id.png', $2)
       RETURNING id`,
      [event.id, volunteer.id]
    );
    const reply = await require("../src/db").query(
      `INSERT INTO orca.inbound_replies
       (event_id, contact_id, channel, body, attachment_id, external_message_id, chat_id, volunteer_id)
       VALUES ($1, $2, 'whatsapp', 'My private reply content', $3, 'external-private-001',
               '919876500001@s.whatsapp.net', $4)
       RETURNING id`,
      [event.id, contact.rows[0].id, attachment.rows[0].id, volunteer.id]
    );
    await require("../src/db").query(
      `INSERT INTO orca.reply_classifications
       (reply_id, intent, confidence, latest_reply, draft_reply, reply_sent_note, volunteer_id)
       VALUES ($1, 'question', 90, 'Private latest reply', 'Private draft reply', 'Private note', $2)`,
      [reply.rows[0].id, volunteer.id]
    );
    await require("../src/db").query(
      `INSERT INTO orca.reply_answers
       (reply_id, answered_by, body, was_auto, status, sent_at, external_message_id, failure_reason)
       VALUES ($1, $2, 'Private sent answer', false, 'sent', now(), 'provider-private-001', 'Private failure text')`,
      [reply.rows[0].id, volunteer.id]
    );
    await require("../src/db").query(
      `INSERT INTO orca.activity_log (event_id, contact_id, actor_label, kind, detail)
       VALUES ($1, $2, 'Privacy Contact', 'reply', 'Privacy Contact shared private information')`,
      [event.id, contact.rows[0].id]
    );

    const response = await supertest(app)
      .delete(`/api/contacts/${contact.rows[0].id}/personal-data`)
      .set("Cookie", cookie)
      .set("X-Event-Id", event.id)
      .expect(200);
    assert.equal(response.body.ok, true);

    const db = require("../src/db");
    const contactAfter = await db.query(
      "SELECT name, college, phone, email, whatsapp_jid, whatsapp_lid, personal_data_deleted_at FROM orca.contacts WHERE id = $1",
      [contact.rows[0].id]
    );
    assert.equal(contactAfter.rows[0].name, "Deleted contact");
    assert.equal(contactAfter.rows[0].phone, null);
    assert.equal(contactAfter.rows[0].whatsapp_jid, null);
    assert.ok(contactAfter.rows[0].personal_data_deleted_at);

    const replyAfter = await db.query(
      "SELECT body, external_message_id, chat_id, attachment_id FROM orca.inbound_replies WHERE id = $1",
      [reply.rows[0].id]
    );
    assert.equal(replyAfter.rows[0].body, "[deleted]");
    assert.equal(replyAfter.rows[0].external_message_id, null);
    assert.equal(replyAfter.rows[0].chat_id, null);
    assert.equal(replyAfter.rows[0].attachment_id, null);

    const classificationAfter = await db.query(
      "SELECT id FROM orca.reply_classifications WHERE reply_id = $1",
      [reply.rows[0].id]
    );
    assert.equal(classificationAfter.rows.length, 0);

    const answerAfter = await db.query(
      "SELECT body, external_message_id, failure_reason FROM orca.reply_answers WHERE reply_id = $1",
      [reply.rows[0].id]
    );
    assert.equal(answerAfter.rows[0].body, "[deleted]");
    assert.equal(answerAfter.rows[0].external_message_id, null);
    assert.equal(answerAfter.rows[0].failure_reason, null);

    const attachmentAfter = await db.query(
      "SELECT file_name, storage_path FROM orca.attachments WHERE id = $1",
      [attachment.rows[0].id]
    );
    assert.equal(attachmentAfter.rows[0].file_name, "deleted-attachment");
    assert.equal(attachmentAfter.rows[0].storage_path, "[deleted]");

    const inboxAfter = await db.query("SELECT reply_id FROM orca.inbox WHERE contact_id = $1", [contact.rows[0].id]);
    assert.equal(inboxAfter.rows.length, 0);
  });

  test("FAQ Upload & CRUD: upload CSV, edit, and delete", async () => {
    const coordinator = await createTestUser({ name: "Mahith Sai", email: "mahith@gmail.com" });
    const event = await createTestEvent({ name: "Tech Fest 2026" });
    await addEventMember(event.id, coordinator.id, "coordinator");
    const sessionCookie = getAuthCookie(coordinator);

    const csvContent = "Question,Answer\nWhere is the event?,Main Auditorium\nWhat is the fee?,Free of charge";

    // 1. POST /api/faqs/upload
    const uploadRes = await supertest(app)
      .post("/api/faqs/upload")
      .set("Cookie", sessionCookie)
      .set("X-Event-Id", event.id)
      .attach("file", Buffer.from(csvContent), "faqs.csv")
      .expect(201);

    assert.equal(uploadRes.body.count, 2);
    const faqId = uploadRes.body.faqs[0].id;

    // 2. PATCH /api/faqs/:id
    const editRes = await supertest(app)
      .patch(`/api/faqs/${faqId}`)
      .set("Cookie", sessionCookie)
      .set("X-Event-Id", event.id)
      .send({ answer: "Main Auditorium, Ground Floor" })
      .expect(200);

    assert.equal(editRes.body.faq.answer, "Main Auditorium, Ground Floor");

    // 3. DELETE /api/faqs/:id
    const delRes = await supertest(app)
      .delete(`/api/faqs/${faqId}`)
      .set("Cookie", sessionCookie)
      .set("X-Event-Id", event.id)
      .expect(200);

    assert.equal(delRes.body.ok, true);
  });
});

