// ============================================================
// Orbit — DanceOS Integration (built-in MCP proxy)
// ============================================================
// DanceOS runs a live MCP server (Streamable HTTP transport,
// JSON-RPC 2.0) at https://www.danceos.studio/api/mcp. This module
// proxies the `orbit_danceos_*` tools to it — the same "built-in
// tools" pattern as orbit_sentry_*, orbit_railway_*, orbit_vercel_*.
//
// ── Vault key scopes ────────────────────────────────────────
// DanceOS enforces three scopes server-side per tool: read, write,
// send. Orbit stores one vault entry per scope, keyed by the Orbit
// project slug that owns the DanceOS org:
//
//   <org>::read    — key with read scope only
//   <org>::write   — key with read + write scope
//   <org>::send    — key with read + write + send scope
//
// For the default org the prefix is "danceos" (danceos::read, etc.).
// A user with TWO DanceOS orgs creates a second Orbit project and
// stores that org's keys under its own slug prefix — pass the `org`
// arg on any tool to target it.
//
// First-run fallback: the original combined read+write+send key is
// stored project-scoped as `danceos::project::danceos`. When the
// scope-split entries are absent, every scope falls back to it and a
// warning is logged recommending scope-split keys.
//
// The Bearer key is read from the vault per call, used only in the
// Authorization header, and never logged, cached, or returned.
// Reach's campaign tools split their campaign identifier argument between
// `id` (get_campaign_stats, update_draft_campaign) and `campaignId`
// (prepare_campaign_send, commit_campaign_send).

import { randomUUID } from 'node:crypto';
import { getSecret, loadVault, vaultFileStamp } from './vault.js';
import { log } from './logger.js';
import { requireDestructiveOpApproval, pendingApprovalPayload } from './destructive-op-gate.js';

export const DANCEOS_MCP_URL = 'https://www.danceos.studio/api/mcp';
export const DANCEOS_DEFAULT_ORG = 'danceos';
const DANCEOS_TIMEOUT_MS = 30_000;

// ── Tool surface ────────────────────────────────────────────
// Maps each Orbit tool name → DanceOS MCP method, required scope,
// and the argument whitelist forwarded to DanceOS ('*' = forward
// every arg except Orbit-internal routing args). The DanceOS method
// names below must match the DanceOS server's tool list exactly.
// `org` routes the call to the right vault-key prefix; `confirmed` is the
// in-args destructive-send gate for commit_campaign_send. Both are
// Orbit-internal — stripped before arguments are forwarded to DanceOS.
const ORBIT_INTERNAL_ARGS = new Set(['org', 'confirmed']);

export const DANCEOS_TOOL_SPECS = {
  // ── Read scope (9) ──
  orbit_danceos_get_org_summary:       { method: 'get_org_summary',       scope: 'read',  args: [] },
  orbit_danceos_list_contacts:         { method: 'list_contacts',         scope: 'read',  args: ['limit', 'offset', 'status', 'tag'] },
  orbit_danceos_get_contact:           { method: 'get_contact',           scope: 'read',  args: ['contactId', 'email'], requireAny: ['contactId', 'email'] },
  orbit_danceos_list_tags:             { method: 'list_tags',             scope: 'read',  args: [] },
  orbit_danceos_list_campaigns:        { method: 'list_campaigns',        scope: 'read',  args: ['limit', 'offset', 'status'] },
  orbit_danceos_get_campaign_stats:    { method: 'get_campaign_stats',    scope: 'read',  args: ['campaignId', 'id'], requireAny: ['campaignId', 'id'], argMap: { campaignId: 'id' } },
  orbit_danceos_list_sequences:        { method: 'list_sequences',        scope: 'read',  args: [] },
  orbit_danceos_list_inbox:            { method: 'list_inbox',            scope: 'read',  args: ['limit', 'unreadOnly'] },
  orbit_danceos_search_contacts:       { method: 'search_contacts',       scope: 'read',  args: ['q', 'limit'], required: ['q'] },
  // ── Write scope (7) ──
  orbit_danceos_create_contact:        { method: 'create_contact',        scope: 'write', args: ['email', 'firstName', 'lastName', 'phone', 'notes', 'tags'], required: ['email'] },
  orbit_danceos_update_contact:        { method: 'update_contact',        scope: 'write', args: '*', required: ['contactId'] },
  orbit_danceos_tag_contact:           { method: 'tag_contact',           scope: 'write', args: ['contactId', 'tags'], required: ['contactId', 'tags'] },
  orbit_danceos_untag_contact:         { method: 'untag_contact',         scope: 'write', args: ['contactId', 'tags'], required: ['contactId', 'tags'] },
  orbit_danceos_create_draft_campaign: { method: 'create_draft_campaign', scope: 'write', args: ['subject', 'previewText', 'bodyHtml', 'bodyText', 'audienceType', 'audienceValue', 'fromSenderAddress', 'name', 'fromName', 'replyTo'], required: ['subject'] },
  orbit_danceos_update_draft_campaign: { method: 'update_draft_campaign', scope: 'write', args: '*', requireAny: ['campaignId', 'id'], argMap: { campaignId: 'id' } },
  orbit_danceos_list_senders:          { method: 'list_senders',          scope: 'write', args: [] },
  // ── Send scope (2) — prepare is non-destructive, commit is DESTRUCTIVE ──
  orbit_danceos_prepare_campaign_send: { method: 'prepare_campaign_send', scope: 'send',  args: ['campaignId'], required: ['campaignId'] },
  orbit_danceos_commit_campaign_send:  { method: 'commit_campaign_send',  scope: 'send',  args: ['sendToken'], required: ['sendToken'], destructive: true },
};

export const DANCEOS_TOOL_NAMES = Object.keys(DANCEOS_TOOL_SPECS);

// ── MCP tool definitions ────────────────────────────────────
// Full name/description/inputSchema for every orbit_danceos_* tool.
// tools.js (Orbit chat) and mcp-server.js (MCP relay) both spread this
// array into their tool registries so the surface stays in one place.
// Every tool accepts an optional `org` arg — the Orbit project slug that
// owns the DanceOS org (defaults to "danceos"); it is stripped before the
// arguments are forwarded to DanceOS.
const ORG_ARG = { org: { type: 'string', description: 'Orbit project slug that owns the DanceOS org. Defaults to "danceos".' } };

export const DANCEOS_TOOL_DEFS = [
  // ── Read scope (9) ──
  {
    name: 'orbit_danceos_get_org_summary',
    description: 'Get a dashboard-style snapshot of the DanceOS org. Read scope.',
    inputSchema: { type: 'object', properties: { ...ORG_ARG }, required: [] },
  },
  {
    name: 'orbit_danceos_list_contacts',
    description: 'List contacts for the DanceOS org. Read scope.',
    inputSchema: {
      type: 'object',
      properties: {
        limit:  { type: 'number', description: 'Max contacts to return.' },
        offset: { type: 'number', description: 'Pagination offset.' },
        status: { type: 'string', description: 'Filter by contact status.' },
        tag:    { type: 'string', description: 'Filter to contacts carrying this tag.' },
        ...ORG_ARG,
      },
      required: [],
    },
  },
  {
    name: 'orbit_danceos_get_contact',
    description: 'Get a single DanceOS contact by ID or email. Provide at least one of contactId or email. Read scope.',
    inputSchema: {
      type: 'object',
      properties: {
        contactId: { type: 'string', description: 'DanceOS contact ID.' },
        email:     { type: 'string', description: 'Contact email address.' },
        ...ORG_ARG,
      },
      required: [],
    },
  },
  {
    name: 'orbit_danceos_list_tags',
    description: 'List all tags for the DanceOS org. Read scope.',
    inputSchema: { type: 'object', properties: { ...ORG_ARG }, required: [] },
  },
  {
    name: 'orbit_danceos_list_campaigns',
    description: 'List DanceOS campaigns. Read scope.',
    inputSchema: {
      type: 'object',
      properties: {
        limit:  { type: 'number', description: 'Max campaigns to return.' },
        offset: { type: 'number', description: 'Pagination offset.' },
        status: { type: 'string', description: 'Filter by campaign status.' },
        ...ORG_ARG,
      },
      required: [],
    },
  },
  {
    name: 'orbit_danceos_get_campaign_stats',
    description: 'Get campaign details and send stats for a DanceOS campaign. Orbit accepts campaignId (or id as an alias) and forwards Reach\'s required id field. Read scope.',
    inputSchema: {
      type: 'object',
      properties: {
        campaignId: { type: 'string', description: 'DanceOS campaign ID.' },
        id:         { type: 'string', description: 'Alias for campaignId.' },
        ...ORG_ARG,
      },
      required: [],
      anyOf: [{ required: ['campaignId'] }, { required: ['id'] }],
    },
  },
  {
    name: 'orbit_danceos_list_sequences',
    description: 'List DanceOS email sequences. Read scope.',
    inputSchema: { type: 'object', properties: { ...ORG_ARG }, required: [] },
  },
  {
    name: 'orbit_danceos_list_inbox',
    description: 'List DanceOS studio inbox messages. Read scope.',
    inputSchema: {
      type: 'object',
      properties: {
        limit:      { type: 'number',  description: 'Max messages to return.' },
        unreadOnly: { type: 'boolean', description: 'Only return unread messages.' },
        ...ORG_ARG,
      },
      required: [],
    },
  },
  {
    name: 'orbit_danceos_search_contacts',
    description: 'Search DanceOS contacts by name or email. Read scope.',
    inputSchema: {
      type: 'object',
      properties: {
        q:     { type: 'string', description: 'Search query — name or email.' },
        limit: { type: 'number', description: 'Max results to return.' },
        ...ORG_ARG,
      },
      required: ['q'],
    },
  },
  // ── Write scope (7) ──
  {
    name: 'orbit_danceos_create_contact',
    description: 'Create a new DanceOS contact. Write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        email:     { type: 'string', description: 'Contact email address (required).' },
        firstName: { type: 'string', description: 'Contact first name.' },
        lastName:  { type: 'string', description: 'Contact last name.' },
        phone:     { type: 'string', description: 'Contact phone number.' },
        notes:     { type: 'string', description: 'Free-text notes.' },
        tags:      { type: 'array', items: { type: 'string' }, description: 'Tags to apply on creation.' },
        ...ORG_ARG,
      },
      required: ['email'],
    },
  },
  {
    name: 'orbit_danceos_update_contact',
    description: 'Update an existing DanceOS contact. Pass contactId plus any fields to change. Write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        contactId: { type: 'string', description: 'DanceOS contact ID (required).' },
        email:     { type: 'string', description: 'New email address.' },
        firstName: { type: 'string', description: 'New first name.' },
        lastName:  { type: 'string', description: 'New last name.' },
        phone:     { type: 'string', description: 'New phone number.' },
        notes:     { type: 'string', description: 'New notes.' },
        status:    { type: 'string', description: 'New contact status.' },
        ...ORG_ARG,
      },
      required: ['contactId'],
    },
  },
  {
    name: 'orbit_danceos_tag_contact',
    description: 'Add tags to a DanceOS contact. Write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        contactId: { type: 'string', description: 'DanceOS contact ID.' },
        tags:      { type: 'array', items: { type: 'string' }, description: 'Tags to add.' },
        ...ORG_ARG,
      },
      required: ['contactId', 'tags'],
    },
  },
  {
    name: 'orbit_danceos_untag_contact',
    description: 'Remove tags from a DanceOS contact. Write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        contactId: { type: 'string', description: 'DanceOS contact ID.' },
        tags:      { type: 'array', items: { type: 'string' }, description: 'Tags to remove.' },
        ...ORG_ARG,
      },
      required: ['contactId', 'tags'],
    },
  },
  {
    name: 'orbit_danceos_create_draft_campaign',
    description: 'Create a new DanceOS draft campaign. Does not send anything. To choose the sender, first call orbit_danceos_list_senders and pass the exact address value as fromSenderAddress (not the sender id). Write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        subject:       { type: 'string', description: 'Campaign subject line (required).' },
        previewText:   { type: 'string', description: 'Inbox preview text.' },
        bodyHtml:      { type: 'string', description: 'Campaign body as HTML.' },
        bodyText:      { type: 'string', description: 'Campaign body as plain text.' },
        audienceType:  { type: 'string', description: 'Audience selector type (e.g. tag, segment, all).' },
        audienceValue: { type: 'string', description: 'Audience selector value.' },
        fromSenderAddress: { type: 'string', description: 'Exact sender email address to use. Call orbit_danceos_list_senders first and pass its address value here — do not pass the sender id.' },
        name:          { type: 'string', description: 'Campaign name.' },
        fromName:      { type: 'string', description: 'From name shown to recipients.' },
        replyTo:       { type: 'string', description: 'Reply-to email address.' },
        ...ORG_ARG,
      },
      required: ['subject'],
    },
  },
  {
    name: 'orbit_danceos_update_draft_campaign',
    description: 'Update a DanceOS draft campaign. Pass campaignId (or id as an alias) plus any fields to change; Orbit forwards the campaign identifier to Reach as id. Write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        campaignId:    { type: 'string', description: 'DanceOS campaign ID (required).' },
        id:            { type: 'string', description: 'Alias for campaignId.' },
        subject:       { type: 'string', description: 'New subject line.' },
        previewText:   { type: 'string', description: 'New preview text.' },
        bodyHtml:      { type: 'string', description: 'New body HTML.' },
        audienceType:  { type: 'string', description: 'New audience selector type.' },
        audienceValue: { type: 'string', description: 'New audience selector value.' },
        senderId:      { type: 'string', description: 'New sender address ID.' },
        ...ORG_ARG,
      },
      required: [],
      anyOf: [{ required: ['campaignId'] }, { required: ['id'] }],
    },
  },
  {
    name: 'orbit_danceos_list_senders',
    description: 'List available DanceOS sender addresses. Write scope.',
    inputSchema: { type: 'object', properties: { ...ORG_ARG }, required: [] },
  },
  // ── Send scope (2) — prepare is non-destructive, commit is DESTRUCTIVE ──
  {
    name: 'orbit_danceos_prepare_campaign_send',
    description: 'Prepare a DanceOS campaign send — returns sendToken, recipientCount, and campaignName. Does NOT send anything; it validates and reserves the send. Use orbit_danceos_commit_campaign_send to actually send. Send scope.',
    inputSchema: {
      type: 'object',
      properties: {
        campaignId: { type: 'string', description: 'DanceOS campaign ID to prepare for sending.' },
        ...ORG_ARG,
      },
      required: ['campaignId'],
    },
  },
  {
    name: 'orbit_danceos_commit_campaign_send',
    description: 'DESTRUCTIVE — commits a prepared DanceOS campaign send. IRREVERSIBLE: it sends real email to real recipients and cannot be undone. Before calling this you MUST run orbit_danceos_prepare_campaign_send, show the user the campaign name and recipient count it returns, and get the user\'s explicit approval — auto-confirming in the same turn is NOT permitted. Then call with BOTH the sendToken AND confirmed:true. The handler hard-refuses unless confirmed is exactly true; the send is additionally gated by an Orbit confirmation popup. Send scope.',
    inputSchema: {
      type: 'object',
      properties: {
        sendToken: { type: 'string', description: 'The sendToken returned by orbit_danceos_prepare_campaign_send.' },
        confirmed: { type: 'boolean', description: 'Must be exactly true. Set this ONLY after showing the user the campaign name and recipient count and getting their explicit approval. The handler refuses the send when this is absent or false.' },
        ...ORG_ARG,
      },
      required: ['sendToken', 'confirmed'],
    },
  },
];

// ── In-memory cache of prepare_campaign_send results ─────────
// commit_campaign_send only carries a sendToken — but the user must
// see WHAT they are about to send. prepare_campaign_send returns
// campaignName + recipientCount, so we cache that here keyed by
// sendToken and surface it in the confirmation. Lost on restart by
// design — a stale token simply shows less detail in the popup.
const _preparedSends = new Map();
const PREPARED_SEND_TTL_MS = 60 * 60 * 1000; // 1 hour

function _prunePreparedSends() {
  const cutoff = Date.now() - PREPARED_SEND_TTL_MS;
  for (const [token, info] of _preparedSends) {
    if (info.preparedAt < cutoff) _preparedSends.delete(token);
  }
}

export function getPreparedSendInfo(sendToken) {
  if (!sendToken) return null;
  _prunePreparedSends();
  return _preparedSends.get(sendToken) || null;
}

// ── Vault key resolution ────────────────────────────────────

/**
 * Resolve the Bearer key for a scope. Tries `<org>::<scope>` first,
 * then falls back to the combined `<org>::project::<org>` key.
 * Returns { key, source } — `key` is null when nothing is configured.
 */
export function resolveDanceosKey(scope, orgSlug = DANCEOS_DEFAULT_ORG) {
  const slug = String(orgSlug || DANCEOS_DEFAULT_ORG).toLowerCase();
  const scopedName = `${slug}::${scope}`;
  let key = null;
  try { key = getSecret(scopedName); } catch { key = null; }
  if (key) return { key, source: scopedName };

  // Fallback: the original combined read+write+send project-scoped key.
  let fallback = null;
  try { fallback = getSecret(slug, slug); } catch { fallback = null; }
  if (fallback) {
    log(`[danceos] '${scopedName}' not found — falling back to '${slug}::project::${slug}'. ` +
        `Scope-split keys (${slug}::read / ${slug}::write / ${slug}::send) are recommended.`);
    return { key: fallback, source: `${slug}::project::${slug}` };
  }
  return { key: null, source: null };
}

/**
 * Report which DanceOS scopes are usable for an org, based on which
 * vault keys exist. Used by the Settings → Integrations panel.
 */
export function getDanceosScopeStatus(orgSlug = DANCEOS_DEFAULT_ORG) {
  const slug = String(orgSlug || DANCEOS_DEFAULT_ORG).toLowerCase();
  const has = (name, proj) => { try { return !!getSecret(name, proj); } catch { return false; } };
  const readKey  = has(`${slug}::read`);
  const writeKey = has(`${slug}::write`);
  const sendKey  = has(`${slug}::send`);
  const fallback = has(slug, slug);
  return {
    read:  readKey  || fallback,
    write: writeKey || fallback,
    send:  sendKey  || fallback,
    hasScopeSplitKeys: readKey || writeKey || sendKey,
    hasFallbackKey: fallback,
    hasAnyKey: readKey || writeKey || sendKey || fallback,
  };
}

/** True when any DanceOS vault key (scope-split or fallback) exists for the org. */
export function danceosHasAnyKey(orgSlug = DANCEOS_DEFAULT_ORG) {
  return getDanceosScopeStatus(orgSlug).hasAnyKey;
}

// DanceOS is opt-in: its tools and Integrations entry only appear for users
// who hold a DanceOS (Reach) key. tools/list asks on every request, so the
// answer is memoized per vault file stamp and recomputed only when the vault
// file changes. A vault that cannot be read yet (keychain not primed) is not
// memoized, so the next request retries instead of pinning "no key".
let _toolsGate = { stamp: null, enabled: false };

export function danceosToolsEnabled(orgSlug = DANCEOS_DEFAULT_ORG) {
  const stamp = vaultFileStamp();
  if (!stamp) return false;
  if (_toolsGate.stamp === stamp) return _toolsGate.enabled;
  try { loadVault(); } catch { return false; }
  const enabled = danceosHasAnyKey(orgSlug);
  _toolsGate = { stamp, enabled };
  return enabled;
}

// ── JSON-RPC transport ──────────────────────────────────────

/** Parse a Streamable-HTTP response — JSON or text/event-stream. */
async function readJsonRpcResponse(res) {
  const ctype = (res.headers.get('content-type') || '').toLowerCase();
  const text = await res.text();
  if (ctype.includes('text/event-stream')) {
    const messages = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trimStart();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try { messages.push(JSON.parse(payload)); } catch { /* skip non-JSON frames */ }
    }
    return messages.find(m => m && (m.result !== undefined || m.error !== undefined))
      || messages[messages.length - 1]
      || null;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`DanceOS returned a non-JSON response: ${text.slice(0, 300)}`);
  }
}

/**
 * Build the JSON-RPC 2.0 `tools/call` request body for one DanceOS MCP
 * call. Pure — generates a fresh uuid `id` on every invocation, so the
 * id is never hardcoded or reused across calls. Exported so the QA
 * harness can assert the body shape without a network round-trip.
 */
export function buildDanceosRpcPayload(danceosMethod, toolArgs = {}) {
  return {
    jsonrpc: '2.0',
    id: randomUUID(), // fresh uuid per call — never hardcoded
    method: 'tools/call',
    params: { name: danceosMethod, arguments: toolArgs },
  };
}

/**
 * Low-level proxy for one DanceOS MCP `tools/call`. Generates a fresh
 * uuid per call, verifies the response id matches, throws on
 * response.error, and returns the unwrapped response.result. The
 * raw JSON-RPC envelope is never returned to the caller.
 */
export async function callDanceosTool(danceosMethod, toolArgs = {}, scope = 'read', orgSlug = DANCEOS_DEFAULT_ORG) {
  const { key } = resolveDanceosKey(scope, orgSlug);
  if (!key) {
    throw new Error(
      `DanceOS not configured — no '${orgSlug}::${scope}' key (or '${orgSlug}::project::${orgSlug}' fallback) ` +
      `in the Orbit vault. Add a DanceOS API key with the ${scope} scope in Settings → Integrations.`,
    );
  }

  const payload = buildDanceosRpcPayload(danceosMethod, toolArgs);
  const requestId = payload.id; // fresh uuid — used for response-id verification

  let res;
  try {
    res = await fetch(DANCEOS_MCP_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(DANCEOS_TIMEOUT_MS),
    });
  } catch (err) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      throw new Error(`DanceOS request timed out after ${DANCEOS_TIMEOUT_MS / 1000}s.`);
    }
    throw new Error(`DanceOS request failed: ${err.message}`);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    if (res.status === 401 || res.status === 403) {
      throw new Error(`DanceOS rejected the ${scope}-scope key (HTTP ${res.status}). The key may be invalid or lack the ${scope} scope.`);
    }
    throw new Error(`DanceOS HTTP ${res.status}: ${body.slice(0, 400)}`);
  }

  const json = await readJsonRpcResponse(res);
  if (!json) throw new Error('DanceOS returned an empty response.');

  if (json.id !== undefined && json.id !== requestId) {
    log(`[danceos] WARNING: response id '${json.id}' does not match request id '${requestId}' (method=${danceosMethod})`);
  }
  if (json.error) {
    throw new Error(json.error.message || `DanceOS error ${json.error.code ?? ''}`.trim());
  }
  if (json.result === undefined) {
    throw new Error('DanceOS returned no result.');
  }
  return json.result; // unwrapped — never the raw {jsonrpc,id,result} envelope
}

// ── prepare/commit confirmation plumbing ────────────────────

/** Collect candidate data objects out of an MCP tool result. */
function collectResultObjects(result) {
  const objs = [];
  if (result && typeof result === 'object') {
    objs.push(result);
    if (result.structuredContent && typeof result.structuredContent === 'object') {
      objs.push(result.structuredContent);
    }
    if (Array.isArray(result.content)) {
      for (const item of result.content) {
        if (item && item.type === 'text' && typeof item.text === 'string') {
          try {
            const parsed = JSON.parse(item.text);
            if (parsed && typeof parsed === 'object') objs.push(parsed);
          } catch { /* content text was not JSON */ }
        }
      }
    }
  }
  return objs;
}

/** First defined value among the given key names, searching obj and obj.data. */
function pickField(objs, names) {
  for (const o of objs) {
    if (!o || typeof o !== 'object') continue;
    for (const n of names) {
      if (o[n] !== undefined && o[n] !== null) return o[n];
    }
    if (o.data && typeof o.data === 'object') {
      for (const n of names) {
        if (o.data[n] !== undefined && o.data[n] !== null) return o.data[n];
      }
    }
  }
  return undefined;
}

/** Pull sendToken / recipientCount / campaignName out of a prepare result. */
function extractPrepareInfo(result) {
  const objs = collectResultObjects(result);
  return {
    sendToken:      pickField(objs, ['sendToken', 'send_token', 'token']),
    recipientCount: pickField(objs, ['recipientCount', 'recipient_count', 'recipients']),
    campaignName:   pickField(objs, ['campaignName', 'campaign_name', 'name', 'subject']),
  };
}

// ── High-level executor ─────────────────────────────────────

function _err(message, extra = {}) {
  return { ok: false, error: message, ...extra };
}

/**
 * Execute one orbit_danceos_* tool end to end: validate args, gate
 * commit_campaign_send through the destructive-action confirmation
 * surface, proxy to DanceOS, and return the unwrapped result.
 *
 * Returns { ok: true, result } | { ok: false, error }. Never throws.
 *
 * @param {string} orbitToolName  e.g. "orbit_danceos_list_contacts"
 * @param {object} args           tool arguments (may include `org`)
 * @param {object} [meta]         { source, mcpSessionId } for the approval gate
 */
export async function executeDanceosTool(orbitToolName, args = {}, meta = {}) {
  const spec = DANCEOS_TOOL_SPECS[orbitToolName];
  if (!spec) return _err(`Unknown DanceOS tool: ${orbitToolName}`);

  const a = args && typeof args === 'object' ? args : {};
  const orgSlug = String(a.org || DANCEOS_DEFAULT_ORG).toLowerCase();

  // ── Validate required args ──
  for (const req of (spec.required || [])) {
    if (a[req] === undefined || a[req] === null || a[req] === '') {
      return _err(`"${req}" is required for ${orbitToolName}.`);
    }
  }
  if (spec.requireAny && !spec.requireAny.some(k => a[k] !== undefined && a[k] !== null && a[k] !== '')) {
    return _err(`${orbitToolName} requires at least one of: ${spec.requireAny.join(', ')}.`);
  }

  // ── Build the forwarded argument set (Orbit-internal args stripped) ──
  const forwarded = {};
  const forwardArg = (key, value) => {
    if (ORBIT_INTERNAL_ARGS.has(key) || value === undefined) return;
    const target = spec.argMap?.[key] || key;
    // If both an Orbit-facing name and its Reach alias are supplied, prefer
    // the exact Reach name and never send both spellings upstream.
    if (Object.prototype.hasOwnProperty.call(forwarded, target) && target !== key) return;
    forwarded[target] = value;
  };
  if (spec.args === '*') {
    for (const [k, v] of Object.entries(a)) {
      forwardArg(k, v);
    }
  } else {
    for (const k of spec.args) {
      forwardArg(k, a[k]);
    }
  }

  // The upstream call. For a destructive tool the approval gate runs this
  // itself (onApproved), once, so a send approved after the caller got
  // pending_approval still happens exactly once (#8474).
  const proxyToDanceos = () => callDanceosTool(spec.method, forwarded, spec.scope, orgSlug);
  let approval = null;

  // ── Destructive gate: commit_campaign_send sends real email ──
  if (spec.destructive) {
    // Layer 1 — in-args confirmation. The handler HARD-REFUSES unless the
    // caller passes confirmed:true alongside the sendToken (sendToken
    // presence is already enforced by spec.required above). The agent must
    // first run prepare_campaign_send, show the user the campaign name and
    // recipient count, and get explicit approval — auto-confirming in the
    // same turn is not permitted. Layer 2 is the Orbit approval popup
    // below. Layer 3 (separate, server-side) is DanceOS's own send gate;
    // Orbit does NOT depend on it for this check.
    if (a.confirmed !== true) {
      return _err(
        `${orbitToolName} is DESTRUCTIVE — it sends real email to real recipients ` +
        `and cannot be undone. Run orbit_danceos_prepare_campaign_send first, show ` +
        `the user the campaign name and recipient count it returns, get the user's ` +
        `explicit approval, then call again with confirmed:true. Refused: ` +
        `"confirmed" was not set to true.`,
        { needsConfirmation: true },
      );
    }

    const prepared = getPreparedSendInfo(a.sendToken);
    const campaignName = prepared?.campaignName || '(unknown — run prepare_campaign_send first)';
    const recipientCount = (prepared && prepared.recipientCount != null)
      ? prepared.recipientCount
      : '(unknown)';
    const tokenRef = String(a.sendToken).slice(0, 8) + '…';

    try {
      approval = await requireDestructiveOpApproval({
        operation: 'commit_campaign_send',
        description: `Send DanceOS campaign "${campaignName}" to ${recipientCount} recipient(s)`,
        details: {
          integration: 'DanceOS',
          org: orgSlug,
          campaignName,
          recipientCount,
          sendTokenRef: tokenRef,
        },
        source: {
          mcpSessionId: meta.mcpSessionId || null,
          project: orgSlug,
          callerName: orbitToolName,
        },
        onApproved: proxyToDanceos,
      });
    } catch (err) {
      return _err(`Could not request send confirmation: ${err.message}`);
    }

    // Still waiting on the dashboard card: success-shaped, not a rejection.
    if (approval.pending) return { ok: true, result: pendingApprovalPayload(approval) };

    if (!approval.approved) {
      const messages = {
        rejected:                 'Campaign send rejected by user.',
        no_approval_ui_available: 'Sending a campaign requires confirmation, but no Orbit dashboard is open. Open Orbit and retry.',
        server_restart:           'Server restarted before send approval was received.',
        unknown_operation:        'Internal error: commit_campaign_send is not a registered destructive operation.',
      };
      return _err(messages[approval.reason] || `Campaign send not approved (reason: ${approval.reason}).`, {
        rejected: true,
        reason: approval.reason,
      });
    }
  }

  // ── Proxy to DanceOS ──
  let result;
  try {
    if (approval?.executed) {
      if (approval.error) throw approval.error;
      result = approval.result;
    } else {
      result = await proxyToDanceos();
    }
  } catch (err) {
    log(`[danceos] ${orbitToolName} (${spec.method}, ${spec.scope}, org=${orgSlug}) failed: ${err.message}`);
    return _err(err.message);
  }

  // ── Cache prepare results so commit can show campaign name + count ──
  if (spec.method === 'prepare_campaign_send') {
    const info = extractPrepareInfo(result);
    if (info.sendToken) {
      _preparedSends.set(String(info.sendToken), {
        campaignName: info.campaignName,
        recipientCount: info.recipientCount,
        org: orgSlug,
        preparedAt: Date.now(),
      });
    }
  }

  log(`[danceos] ${orbitToolName} (${spec.method}, ${spec.scope}, org=${orgSlug}) ok`);
  return { ok: true, result };
}
