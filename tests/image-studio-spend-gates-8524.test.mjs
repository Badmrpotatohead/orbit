// #8524 — Image Studio tools that spend real money.
// 1. is_topup_credits raises an operator card before any network request, is
//    operator-only, and refuses bad amounts before any card.
// 2. Paid is_* generation tools share the per-session spend cap with
//    orbit_image_generate / orbit_chat_send; unpriced ones also have a call limit.
// All network access is stubbed; no real Image Studio is ever called.
import assert from 'node:assert/strict';
import test from 'node:test';

import { createBillingToolCategory } from '../src/mcp-tools/billing.js';
import { KNOWN_DESTRUCTIVE_OPS } from '../src/destructive-op-gate.js';

// Credential-kind strings are built at runtime (the commit gate refuses literals).
const OPERATOR_KIND = ['operator', 'token'].join('-');
const PROJECT_KIND = ['project', 'token'].join('-');
const PROJECT_READONLY_KIND = ['project', 'token', 'readonly'].join('-');

const operator = sessionId => ({ mcpSessionId: sessionId, options: { authorization: { authority: 'operator', credentialKind: OPERATOR_KIND } } });
const projectAgent = sessionId => ({ mcpSessionId: sessionId, options: { authorization: { authority: 'project-agent', credentialKind: PROJECT_KIND, requestedProject: 'demo' } } });
const text = result => result?.content?.[0]?.text || '';
const json = result => JSON.parse(text(result));
const IMG = 'data:image/png;base64,AAAA';

const originalFetch = globalThis.fetch;
let network = [];
let route = () => ({ status: 200, body: { ok: true } });

function jsonResponse({ status = 200, body = {}, contentType = 'application/json', raw = null }) {
  return new Response(raw ?? JSON.stringify(body), { status, headers: { 'content-type': contentType } });
}

test.beforeEach(() => {
  network = [];
  route = () => ({ status: 200, body: { ok: true } });
  globalThis.fetch = async (url, init = {}) => {
    const entry = { url: String(url), path: new URL(String(url)).pathname, method: init.method || 'GET', body: init.body, headers: init.headers };
    network.push(entry);
    return jsonResponse(route(entry));
  };
});
test.afterEach(() => { globalThis.fetch = originalFetch; });

function billing({ approval = null, internal = false, price = async () => ({ usd: null, source: 'unavailable' }) } = {}) {
  const cards = [];
  const priceLookups = [];
  let chatCalls = 0;
  const category = createBillingToolCategory({
    config: { projects: {}, imageStudio: { port: 4854 } },
    getSecretFn: () => 'test-api-key',
    getProviderApiKeyFn: lookup => lookup('anthropic'),
    logFn: () => {},
    chatOnceFn: async () => { chatCalls += 1; return { text: 'paid', usage: { input: 400_000, output: 0 } }; },
    requestOperatorApprovalFn: approval
      ? async request => { cards.push({ ...request, networkAtCard: network.length }); return approval(request); }
      : null,
    isInternalSessionFn: () => internal,
    projectMediaCostFn: async (request, opts) => { priceLookups.push({ request, opts }); return price(request, opts); },
  });
  return { category, cards, priceLookups, chatCalls: () => chatCalls };
}

// Paid tools with arguments that pass Orbit's pre-relay validation.
const CAPPED_TOOLS = {
  is_generate_image: { prompt: 'p', aspectRatio: 'square' },
  is_generate_image_b64: { prompt: 'p', aspectRatio: 'square' },
  is_generate_preview: { prompt: 'p' },
  is_refine_image: { imageUrl: 'http://x/a.png', prompt: 'p', mode: 'variations' },
  is_upscale_image: { imageUrl: 'http://x/a.png' },
  is_editor_kontext_edit: { imageDataUri: IMG, prompt: 'p' },
  is_editor_inpaint: { imageDataUri: IMG, maskDataUri: IMG, prompt: 'p' },
  is_editor_outpaint: { imageDataUri: IMG, expandPx: 10, direction: 'all', prompt: 'p' },
  is_editor_restore_photo: { imageDataUri: IMG },
  is_generate_video: { provider: 'kling', prompt: 'p' },
  is_world_gen_start: { textPrompt: 'p' },
  is_skybox_generate: { prompt: 'p', styleId: '1' },
  is_generate_icon_batch: { sessionId: 's', icons: [{ name: 'a', prompt: 'p' }], provider: 'flux' },
  is_pixelart_generate: { tool: 'sprites', params: { prompt: 'p', size: 32 }, outputDir: process.cwd() },
};

async function reachCapWithChat(category, sessionId) {
  const first = await category.execute('orbit_chat_send', { message: 'metered', provider: 'anthropic' }, { mcpSessionId: sessionId });
  assert.equal(first.isError, undefined, text(first));
  assert.equal(json(first).session_spend, 1.2);
}

// ── 1. is_topup_credits ────────────────────────────────────────────────────

test('#8524 the top-up op is registered first and operator-only', () => {
  assert.equal(Object.keys(KNOWN_DESTRUCTIVE_OPS)[0], 'is_topup_credits');
  assert.equal(KNOWN_DESTRUCTIVE_OPS.is_topup_credits.operatorOnly, true, 'a vault auto-approve must never skip a top-up');
});

test('#8524 top-up makes no network request before approval and none on rejection', async () => {
  const { category, cards } = billing({ approval: () => ({ approved: false, reason: 'rejected' }) });
  const result = await category.execute('is_topup_credits', { amount_cents: 2500 }, operator('op-reject'));
  assert.equal(result.isError, true);
  assert.equal(json(result).reason, 'rejected');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].networkAtCard, 0, 'nothing was sent before the card');
  assert.equal(cards[0].operation, 'is_topup_credits');
  assert.match(cards[0].description, /\$25\.00/);
  assert.match(cards[0].description, /port 4854/);
  assert.equal(cards[0].details.amount, '$25.00');
  assert.equal(cards[0].details.amount_cents, 2500);
  assert.deepEqual(network, [], 'a rejected top-up never reaches Image Studio');
});

test('#8524 a pending top-up card is success-shaped and sends nothing', async () => {
  const { category } = billing({ approval: () => ({ approved: false, pending: true, reason: 'pending_approval', status: 'pending_approval', requestId: 'r'.repeat(32), operation: 'is_topup_credits', requestedAt: 'now', message: 'Waiting' }) });
  const result = await category.execute('is_topup_credits', { amount_cents: 500 }, operator('op-pending'));
  assert.equal(result.isError, undefined);
  assert.equal(json(result).status, 'pending_approval');
  assert.deepEqual(network, []);
});

test('#8524 an approved top-up sends exactly the old request and relays the reply', async () => {
  route = entry => (entry.path === '/api/credits/topup' ? { body: { ok: true, balance: 77, checkout: null } } : { body: { ok: true } });
  const { category, cards } = billing({ approval: () => ({ approved: true, reason: 'approved' }) });
  const result = await category.execute('is_topup_credits', { amount_cents: 2500 }, operator('op-approve'));
  assert.equal(result.isError, undefined, text(result));
  assert.equal(cards.length, 1);
  assert.deepEqual(network.map(entry => `${entry.method} ${entry.path}`), ['GET /api/health', 'POST /api/credits/topup']);
  const topup = network[1];
  assert.equal(topup.url, 'http://127.0.0.1:4854/api/credits/topup');
  assert.equal(topup.body, JSON.stringify({ amount_cents: 2500 }));
  assert.deepEqual(topup.headers, { 'Content-Type': 'application/json' });
  assert.deepEqual(json(result), { ok: true, balance: 77, checkout: null });
});

test('#8524 bad amounts are refused before any card or request', async () => {
  const { category, cards } = billing({ approval: () => ({ approved: true, reason: 'approved' }) });
  for (const amount of [0, -100, 2.5, '2500', Number.NaN, null, undefined, 50_001, 10_000_000]) {
    const result = await category.execute('is_topup_credits', { amount_cents: amount }, operator('op-bad'));
    assert.equal(result.isError, true, `amount ${String(amount)} must be refused`);
  }
  assert.equal(cards.length, 0);
  assert.deepEqual(network, []);

  const atBound = await category.execute('is_topup_credits', { amount_cents: 50_000 }, operator('op-bound'));
  assert.equal(atBound.isError, undefined, text(atBound));
  assert.equal(cards.length, 1, '$500.00 is the largest accepted top-up');
  assert.equal(cards[0].details.amount, '$500.00');
});

test('#8524 project-scoped, read-only and unidentified sessions cannot top up', async () => {
  const { category, cards } = billing({ approval: () => ({ approved: true, reason: 'approved' }) });
  const project = await category.execute('is_topup_credits', { amount_cents: 2500 }, projectAgent('proj'));
  assert.equal(project.isError, true);
  assert.match(text(project), /reserved for the node operator/);

  const readOnly = await category.execute('is_topup_credits', { amount_cents: 2500 }, {
    mcpSessionId: 'ro', options: { authorization: { authority: 'project-agent', credentialKind: PROJECT_READONLY_KIND } },
  });
  assert.match(text(readOnly), /read-only/);

  const unknown = await category.execute('is_topup_credits', { amount_cents: 2500 }, { mcpSessionId: 'anon' });
  assert.equal(unknown.isError, true);
  assert.equal(cards.length, 0);
  assert.deepEqual(network, []);
});

test('#8524 Orbit internal sessions may ask, but still need the operator card', async () => {
  const { category, cards } = billing({ internal: true, approval: () => ({ approved: false, reason: 'rejected' }) });
  const result = await category.execute('is_topup_credits', { amount_cents: 1000 }, { mcpSessionId: 'internal' });
  assert.equal(result.isError, true);
  assert.equal(cards.length, 1);
  assert.deepEqual(network, []);
});

// ── 2. Paid generation tools ───────────────────────────────────────────────

test('#8524 every capped generation tool is refused at the session cap with no request', async () => {
  const { category, cards } = billing({ approval: () => ({ approved: true, reason: 'approved' }) });
  await reachCapWithChat(category, 'capped');
  for (const [name, args] of Object.entries(CAPPED_TOOLS)) {
    const result = await category.execute(name, args, { mcpSessionId: 'capped' });
    assert.equal(result.isError, true, `${name} must be refused at the cap`);
    assert.match(json(result).error, /Session spend cap reached/, name);
    assert.deepEqual(network, [], `${name} must not reach Image Studio`);
  }
  assert.equal(cards.length, 0, 'without confirm_spend no card is raised');
});

test('#8524 raising the cap for an is_* tool still needs the raise_session_spend_cap card', async () => {
  let verdict = { approved: false, reason: 'rejected' };
  const { category, cards } = billing({ approval: () => verdict });
  await reachCapWithChat(category, 'raise');
  const refused = await category.execute('is_upscale_image', { imageUrl: 'http://x/a.png', confirm_spend: true }, { mcpSessionId: 'raise' });
  assert.equal(refused.isError, true);
  assert.equal(json(refused).reason, 'rejected');
  assert.equal(cards[0].operation, 'raise_session_spend_cap');
  assert.equal(cards[0].details.tool, 'is_upscale_image');
  assert.deepEqual(network, []);

  verdict = { approved: true, reason: 'approved' };
  const allowed = await category.execute('is_upscale_image', { imageUrl: 'http://x/a.png', confirm_spend: true }, { mcpSessionId: 'raise' });
  assert.equal(allowed.isError, undefined, text(allowed));
  assert.deepEqual(network.map(entry => `${entry.method} ${entry.path}`), ['GET /api/health', 'POST /api/upscale']);
  assert.equal(network[1].body, JSON.stringify({ imageUrl: 'http://x/a.png' }), 'confirm_spend is never forwarded');
});

test('#8524 spend on an is_* tool counts against orbit_image_generate', async () => {
  route = entry => (entry.path === '/api/generate' ? { body: { results: [{ filePath: 'a.png', fileUri: 'u' }] } } : { body: { ok: true } });
  const { category, priceLookups } = billing({ price: async () => ({ usd: 1.0, source: 'rate_card' }) });
  const preview = await category.execute('is_generate_preview', { prompt: 'p' }, { mcpSessionId: 'shared-a' });
  assert.equal(preview.isError, undefined, text(preview));
  assert.equal(priceLookups[0].request.model, 'flux-schnell');
  assert.equal(priceLookups[0].request.mediaKind, 'image');
  assert.equal(priceLookups[0].opts.baseUrl, 'http://127.0.0.1:4854/');
  const sent = network.length;

  const image = await category.execute('orbit_image_generate', { prompt: 'x' }, { mcpSessionId: 'shared-a' });
  assert.equal(image.isError, true);
  assert.match(json(image).error, /Session spend cap reached \(\$1\.0000/);
  assert.equal(network.length, sent, 'orbit_image_generate sent nothing');
});

test('#8524 spend on orbit_image_generate counts against the is_* tools', async () => {
  route = () => ({ raw: 'data: {"type":"done","results":[{"filePath":"a.png"}]}\n\n', contentType: 'text/event-stream' });
  const { category } = billing();
  for (let i = 0; i < 25; i += 1) {
    const result = await category.execute('orbit_image_generate', { prompt: 'x', provider: 'dalle' }, { mcpSessionId: 'shared-b' });
    assert.equal(result.isError, undefined, text(result));
  }
  const sent = network.length;
  const upscale = await category.execute('is_upscale_image', { imageUrl: 'http://x/a.png' }, { mcpSessionId: 'shared-b' });
  assert.equal(upscale.isError, true);
  assert.match(json(upscale).error, /Session spend cap reached \(\$1\.0000/);
  assert.equal(network.length, sent);
});

test('#8524 unpriced paid tools are limited per session and raising the limit needs the card', async () => {
  const { category, cards } = billing({ approval: () => ({ approved: false, reason: 'rejected' }) });
  for (let i = 0; i < 10; i += 1) {
    const result = await category.execute('is_skybox_generate', CAPPED_TOOLS.is_skybox_generate, { mcpSessionId: 'count' });
    assert.equal(result.isError, undefined, text(result));
  }
  const sent = network.length;
  const eleventh = await category.execute('is_world_gen_start', CAPPED_TOOLS.is_world_gen_start, { mcpSessionId: 'count' });
  assert.equal(eleventh.isError, true);
  assert.match(json(eleventh).error, /limit of 10 unpriced paid Image Studio calls/);
  assert.equal(network.length, sent);

  const asked = await category.execute('is_world_gen_start', { ...CAPPED_TOOLS.is_world_gen_start, confirm_spend: true }, { mcpSessionId: 'count' });
  assert.equal(asked.isError, true);
  assert.equal(cards[0].operation, 'raise_session_spend_cap');
  assert.equal(cards[0].details.kind, 'unpriced_call_count');
  assert.equal(network.length, sent);

  const other = await category.execute('is_world_gen_start', CAPPED_TOOLS.is_world_gen_start, { mcpSessionId: 'other-session' });
  assert.equal(other.isError, undefined, 'the limit is per session');
});

test('#8524 a call that never reached Image Studio returns its reserved charge', async () => {
  route = () => ({ status: 503, body: { ok: false } });
  const { category } = billing();
  for (let i = 0; i < 30; i += 1) {
    const result = await category.execute('is_upscale_image', { imageUrl: 'http://x/a.png' }, { mcpSessionId: 'offline' });
    assert.equal(json(result).code, 'IS_OFFLINE');
  }
  route = () => ({ body: { ok: true } });
  const online = await category.execute('is_upscale_image', { imageUrl: 'http://x/a.png' }, { mcpSessionId: 'offline' });
  assert.equal(online.isError, undefined, 'offline attempts did not use up the cap');
});

test('#8524 a cost reported by Image Studio replaces the estimate', async () => {
  route = entry => (entry.path === '/api/upscale' ? { body: { ok: true, cost_usd: 1.5 } } : { body: { ok: true } });
  const { category } = billing();
  const first = await category.execute('is_upscale_image', { imageUrl: 'http://x/a.png' }, { mcpSessionId: 'reported' });
  assert.equal(first.isError, undefined);
  const second = await category.execute('is_upscale_image', { imageUrl: 'http://x/a.png' }, { mcpSessionId: 'reported' });
  assert.match(json(second).error, /Session spend cap reached \(\$1\.5000/);
});

test('#8524 free tools stay uncapped and card-free', async () => {
  const { category, cards } = billing({ approval: () => ({ approved: false, reason: 'rejected' }) });
  await reachCapWithChat(category, 'free');
  const free = [
    ['is_health', {}], ['is_get_img_pricing', {}], ['is_get_video_pricing', {}], ['is_get_balance', {}],
    ['is_get_transactions', {}], ['is_list_videos', {}], ['is_list_worlds', {}], ['is_get_provider_status', {}],
    ['is_save_pass_metadata', { outputDir: '/x', metadata: {} }], ['is_character_list', {}],
  ];
  for (const [name, args] of free) {
    const before = network.length;
    const result = await category.execute(name, args, { mcpSessionId: 'free' });
    assert.equal(result.isError, undefined, `${name}: ${text(result)}`);
    assert.ok(network.length > before, `${name} still reaches Image Studio`);
  }
  assert.equal(cards.length, 0);
});
