// Twin of StudioAnchor Crew's Book staffing endpoint. Verifies Book's signed
// request, keeps each staffing request's state (posted, a teacher accepted,
// claim prepared, committed), and signs every reply the way Crew must so Book
// can authenticate it.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { signaturesMatch } from "./signed.mjs";
import { startTwinServer } from "./http.mjs";

export const CREW_ORIGIN = "https://crew.twin.test";
const PATH = "/api/integrations/book/v1/staffing";

const mac = (key, parts) => createHmac("sha256", key).update(parts.join("\n")).digest("hex");

export async function startCrewTwin(keys) {
  const gigs = new Map();
  const answered = new Map();
  const requests = [];
  const rejected = [];
  let revision = 0;
  let mode = "ok";

  function verify(request) {
    const orgId = request.headers.get("x-book-crew-org") ?? "";
    const timestamp = request.headers.get("x-book-crew-timestamp") ?? "";
    const key = Object.hasOwn(keys, orgId) && keys[orgId];
    if (!key || !/^\d{10}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return null;
    const expected = mac(key, ["book-to-crew", "POST", PATH, timestamp, request.body]);
    const received = request.headers.get("x-book-crew-signature")?.toLowerCase();
    return signaturesMatch(expected, received) ? { key, orgId } : null;
  }

  function signed(key, orgId, status, value) {
    const raw = JSON.stringify(value);
    const timestamp = String(Math.floor(Date.now() / 1000));
    if (mode === "unsigned") return { status, body: raw };
    return { status, body: raw, headers: { "x-book-crew-org": orgId, "x-book-crew-timestamp": timestamp,
      "x-book-crew-signature": mac(key, ["crew-to-book", "POST", PATH, String(status), timestamp, raw]) } };
  }

  async function handle(request) {
    if (request.method !== "POST" || request.path !== PATH) return { status: 404, body: {} };
    const auth = verify(request);
    if (!auth) { rejected.push("signature"); return { status: 401, body: { code: "UNAUTHENTICATED" } }; }
    const body = JSON.parse(request.body);
    if (body.orgId !== auth.orgId) return { status: 403, body: { code: "ORG_MISMATCH" } };
    if (mode === "down") return { status: 503, body: { code: "UNAVAILABLE" } };
    requests.push(body);
    const eventId = String(body.eventId);
    const prior = answered.get(eventId);
    if (prior) return signed(auth.key, auth.orgId, 200, prior);
    const requestId = String(body.requestId);
    const gig = gigs.get(requestId) ?? { gigId: `gig_${randomUUID()}`, needId: `need_${randomUUID()}`, offerId: null, personId: null, claimId: null, staffed: false };
    gigs.set(requestId, gig);
    const operation = String(body.operation);
    if (operation === "prepare") gig.claimId ??= randomUUID();
    if (operation === "assignment_committed") gig.staffed = true;
    if (operation === "cancel" || operation === "assignment_aborted") { gig.offerId = null; gig.personId = null; gig.claimId = null; }
    const closed = operation === "cancel" || operation === "assignment_aborted";
    const result = {
      version: 1, eventId, orgId: auth.orgId, requestId, occurrenceId: body.occurrenceId,
      requestedRevision: body.sourceRevision, sourceRevision: body.sourceRevision,
      requestDigest: createHash("sha256").update(request.body).digest("hex"),
      crewRevision: ++revision,
      status: closed ? "review_required" : gig.staffed ? "staffed" : "pending",
      code: "RECORDED", gigId: gig.gigId, needId: gig.needId,
      acceptance: closed || !gig.offerId || !gig.personId ? null : {
        offerId: gig.offerId, personId: gig.personId,
        claimId: operation === "prepare" ? gig.claimId : null,
        validUntil: operation === "prepare" ? new Date(Date.now() + 10 * 60_000).toISOString().replace(/\.\d+Z$/, ".000Z") : null,
      },
    };
    answered.set(eventId, result);
    return signed(auth.key, auth.orgId, 200, result);
  }

  const server = await startTwinServer(handle);
  return {
    origin: CREW_ORIGIN,
    url: server.url,
    requests,
    rejected,
    /** A teacher accepts the posted gig inside Crew. */
    accept(requestId, personId) {
      const gig = gigs.get(requestId);
      if (!gig) throw new Error("Crew twin has no gig for that request.");
      gig.offerId = `offer_${randomUUID()}`;
      gig.personId = personId;
      return gig.offerId;
    },
    setMode: (next) => { mode = next; },
    close: server.close,
  };
}
