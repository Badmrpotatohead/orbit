// Twin of StudioAnchor Store's Book scheduler API (quotes, checkouts, lookups,
// refunds) and of the Stripe-driven payment events Store sends back to Book.
// It checks Book's request signatures itself, from the published contract,
// rather than reusing Book's signing code.
import { createHmac, randomUUID } from "node:crypto";
import { signaturesMatch } from "./signed.mjs";
import { startTwinServer } from "./http.mjs";

export const STORE_ORIGIN = "https://store.twin.test";

export function storeSignature(secret, direction, path, orgId, timestamp, body) {
  return "v1=" + createHmac("sha256", secret).update(["studioanchor-book-scheduler-v1", direction, "POST", path, orgId, timestamp, body].join("\n"), "utf8").digest("hex");
}

export async function startStoreTwin(secrets) {
  const products = new Map();
  const checkouts = new Map();
  const calls = [];
  const rejected = [];
  let mode = "ok";

  function verify(request) {
    const orgId = request.headers.get("x-studioanchor-org-id") ?? "";
    const timestamp = request.headers.get("x-studioanchor-timestamp") ?? "";
    const signature = request.headers.get("x-studioanchor-signature") ?? "";
    const secret = Object.hasOwn(secrets, orgId) && secrets[orgId];
    if (!secret || !/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return null;
    const expected = Buffer.from(storeSignature(secret, "book-to-store", request.path, orgId, timestamp, request.body));
    const received = Buffer.from(signature);
    return signaturesMatch(expected, received) ? orgId : null;
  }

  const result = (checkout, orgId, url) => ({
    version: 1, orgId, holdId: checkout.holdId, checkoutId: checkout.checkoutId, orderId: checkout.orderId,
    state: checkout.state, amountCents: checkout.amountCents, currency: "USD", expiresAt: checkout.expiresAt, checkoutUrl: url,
  });

  async function handle(request) {
    const orgId = verify(request);
    if (!orgId) { rejected.push({ path: request.path, reason: "signature" }); return { status: 401, body: { code: "AUTH_INVALID" } }; }
    const body = JSON.parse(request.body);
    if (body.orgId !== orgId) return { status: 403, body: { code: "AUTH_ORG_FORBIDDEN" } };
    calls.push({ path: request.path, orgId, body });
    if (mode === "down") return { status: 503, body: { code: "STORE_UNAVAILABLE" } };
    switch (request.path) {
      case "/api/book/scheduler/quotes": {
        const product = products.get(String(body.productId));
        if (!product) return { status: 404, body: { code: "PRODUCT_UNAVAILABLE" } };
        if (mode === "price-changed") return { status: 409, body: { code: "PRICE_CHANGED" } };
        return { status: 200, body: { version: 1, orgId, productId: body.productId, variantId: body.variantId ?? null, amountCents: product.amountCents, currency: "USD", name: product.name } };
      }
      case "/api/book/scheduler/checkouts": {
        const product = products.get(String(body.productId));
        if (!product || product.amountCents !== body.amountCents) return { status: 409, body: { code: "PRICE_CHANGED" } };
        const holdId = String(body.holdId);
        const checkout = checkouts.get(holdId) ?? { holdId, checkoutId: randomUUID(), orderId: randomUUID(), amountCents: product.amountCents, expiresAt: String(body.expiresAt), state: "open" };
        checkouts.set(holdId, checkout);
        return { status: 200, body: result(checkout, orgId, `https://checkout.stripe.com/c/pay/cs_twin_${checkout.checkoutId.replaceAll("-", "")}`) };
      }
      case "/api/book/scheduler/lookup": {
        const checkout = checkouts.get(String(body.holdId));
        if (!checkout) return { status: 404, body: { code: "CHECKOUT_NOT_FOUND" } };
        return { status: 200, body: result(checkout, orgId, null) };
      }
      case "/api/book/scheduler/refunds": {
        const checkout = checkouts.get(String(body.holdId));
        if (!checkout) return { status: 404, body: { code: "CHECKOUT_NOT_FOUND" } };
        checkout.state = "refund_pending";
        return { status: 200, body: result(checkout, orgId, null) };
      }
      default:
        return { status: 404, body: { code: "NOT_FOUND" } };
    }
  }

  const server = await startTwinServer(handle);

  /** Stand-in for a member paying on Stripe: Store tells Book, signed, over HTTP. */
  async function sendPaymentEvent(bookUrl, orgId, holdId, event, options = {}) {
    const checkout = checkouts.get(holdId);
    if (!checkout) throw new Error("Store twin has no checkout for this hold.");
    const path = "/api/book/payments/events";
    const body = JSON.stringify({ version: 1, orgId, holdId, checkoutId: checkout.checkoutId, orderId: checkout.orderId, event,
      amountCents: checkout.amountCents, currency: "USD", paymentIntentId: event === "cancelled" ? null : `pi_twin_${checkout.checkoutId.slice(0, 8)}`, refundId: null });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const response = await fetch(bookUrl + path, { method: "POST", body, headers: {
      "content-type": "application/json", "x-studioanchor-org-id": orgId, "x-studioanchor-timestamp": timestamp,
      "x-studioanchor-signature": storeSignature(options.secret ?? secrets[orgId], "store-to-book", path, orgId, timestamp, body),
    } });
    const decision = await response.json();
    if (response.ok && decision.decision === "capture") checkout.state = "capture_pending";
    return { status: response.status, ...decision };
  }

  return {
    origin: STORE_ORIGIN,
    url: server.url,
    calls,
    rejected,
    addProduct: (productId, amountCents, name) => products.set(productId, { amountCents, name }),
    setMode: (next) => { mode = next; },
    sendPaymentEvent,
    close: server.close,
  };
}
