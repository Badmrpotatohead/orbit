// Twin of StudioAnchor People's Book threads endpoint (staff notes and the
// member's thread). It verifies Book's signature, decides who may write and
// read from the shared database the way People would, and stores notes.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { signaturesMatch } from "./signed.mjs";
import { startTwinServer } from "./http.mjs";

export const PEOPLE_ORIGIN = "https://people.twin.test";
const PATH = "/api/internal/book/threads";

const preferences = { version: 1, recording: false, transcript: false, aiSynthesis: false, crossInstructorSharing: false,
  effective: { recording: false, transcript: false, aiSynthesis: false, crossInstructorSharing: false } };
const iso = (value) => new Date(value).toISOString().replace(/\.\d+Z$/, ".000Z");

export async function startPeopleTwin(secrets, db) {
  const notes = [];
  const rejected = [];
  let mode = "ok";

  function valid(request) {
    const orgId = request.headers.get("x-studioanchor-book-org") ?? "";
    const timestamp = request.headers.get("x-studioanchor-book-timestamp") ?? "";
    const secret = Object.hasOwn(secrets, orgId) && secrets[orgId];
    if (!secret || !/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return null;
    const digest = createHash("sha256").update(request.body, "utf8").digest("hex");
    const expected = Buffer.from(`v1=${createHmac("sha256", secret).update(["book-to-people/v1", "POST", PATH, orgId, timestamp, digest].join("\n"), "utf8").digest("hex")}`);
    const received = Buffer.from(request.headers.get("x-studioanchor-book-signature") ?? "");
    return signaturesMatch(expected, received) ? orgId : null;
  }

  const server = await startTwinServer(async (request) => {
    if (request.method !== "POST" || request.path !== PATH) return { status: 404, body: {} };
    const orgId = valid(request);
    if (!orgId) { rejected.push("signature"); return { status: 401, body: { error: "signature" } }; }
    if (mode === "down") return { status: 503, body: { error: "People unavailable" } };
    const body = JSON.parse(request.body);
    if (body.orgId !== orgId) return { status: 403, body: { error: "org" } };
    if (body.action === "thread.read") {
      const member = await db.query(
        "SELECT person_id FROM book_member_access WHERE org_id=$1 AND user_id=$2 AND revoked_at IS NULL", [orgId, body.userId]);
      if (member.length !== 1) return { status: 403, body: { error: "not a member" } };
      const personId = member[0].person_id;
      const items = notes.filter((note) => note.orgId === orgId && note.personId === personId && note.visibility === "member_visible")
        .map((note) => ({ id: note.id, occurrenceId: note.occurrenceId, className: note.className, startsAt: note.startsAt, instructorName: note.instructorName, kind: "instructor_note", text: note.body }));
      return { status: 200, body: { version: 1, orgId, personId, preferences, items } };
    }
    if (body.action === "notes.create" || body.action === "notes.list") {
      const staff = await db.query("SELECT 1 FROM book_staff_access WHERE org_id=$1 AND user_id=$2 AND revoked_at IS NULL", [orgId, body.userId]);
      if (!staff.length) return { status: 403, body: { error: "not staff" } };
      if (body.action === "notes.create") {
        const [occurrence] = await db.query(
          "SELECT name, starts_at, instructor_name FROM book_occurrences WHERE org_id=$1 AND id=$2", [orgId, body.occurrenceId]);
        if (!occurrence) return { status: 404, body: { error: "class not found" } };
        const now = iso(new Date());
        if (!notes.some((note) => note.orgId === orgId && note.id === body.idempotencyKey)) {
          notes.push({ id: body.idempotencyKey ?? randomUUID(), orgId, personId: body.personId, occurrenceId: body.occurrenceId, authorUserId: body.userId,
            authorPersonId: null, visibility: body.visibility ?? "assigned_staff", body: body.body, version: 1, createdAt: now, updatedAt: now,
            className: occurrence.name, startsAt: iso(occurrence.starts_at), instructorName: occurrence.instructor_name ?? "Studio staff" });
        }
      }
      const items = notes.filter((note) => note.orgId === orgId && note.personId === body.personId && note.occurrenceId === body.occurrenceId && note.authorUserId === body.userId);
      return { status: 200, body: { version: 1, orgId, personId: body.personId, preferences, items } };
    }
    return { status: 400, body: { error: "unsupported action" } };
  });

  return { origin: PEOPLE_ORIGIN, url: server.url, notes, rejected, setMode: (next) => { mode = next; }, close: server.close };
}
