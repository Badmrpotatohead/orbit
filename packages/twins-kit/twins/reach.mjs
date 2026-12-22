// Twin of Reach's Book waitlist-offer email receiver. Checks the signature
// Book sends, keeps the emails it "delivered", and can reject or go down.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { signaturesMatch } from "./signed.mjs";
import { startTwinServer } from "./http.mjs";

export const REACH_ORIGIN = "https://reach.twin.test";
const PATH = "/api/internal/book/waitlist-offer-email";

export async function startReachTwin(secrets) {
  const emails = [];
  const rejected = [];
  let mode = "ok";

  function valid(request) {
    const orgId = request.headers.get("x-studioanchor-book-org") ?? "";
    const timestamp = request.headers.get("x-studioanchor-book-timestamp") ?? "";
    const secret = Object.hasOwn(secrets, orgId) && secrets[orgId];
    if (!secret || !/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
    const digest = createHash("sha256").update(request.body, "utf8").digest("hex");
    const expected = Buffer.from(`v1=${createHmac("sha256", secret).update(["book-to-reach-waitlist-email/v1", "POST", PATH, orgId, timestamp, digest].join("\n"), "utf8").digest("hex")}`);
    const received = Buffer.from(request.headers.get("x-studioanchor-book-signature") ?? "");
    return signaturesMatch(expected, received);
  }

  const server = await startTwinServer((request) => {
    if (request.method !== "POST" || request.path !== PATH) return { status: 404, body: { error: "not found" } };
    if (!valid(request)) { rejected.push("signature"); return { status: 401, body: { error: "signature" } }; }
    const body = JSON.parse(request.body);
    if (body.orgId !== request.headers.get("x-studioanchor-book-org")) return { status: 403, body: { error: "org" } };
    if (mode === "down") return { status: 503, body: { error: "Reach unavailable" } };
    if (mode === "reject") return { status: 422, body: { error: "Recipient suppressed" } };
    emails.push(body);
    return { status: 200, body: { version: 1, deliveryId: body.deliveryId, status: "accepted", receiptId: `reach_${randomUUID()}` } };
  });

  return { origin: REACH_ORIGIN, url: server.url, emails, rejected, setMode: (next) => { mode = next; }, close: server.close };
}
