// ============================================================
// Orbit — Destructive Operation Approval Gate (#1407)
// ============================================================
// Provides a reusable async approval gate for destructive MCP ops.
// A card stays on the dashboard until the operator approves or rejects it, or
// the server restarts. Time never settles a card (#8474).
//
// Usage:
//   const outcome = await requireDestructiveOpApproval({
//     operation: 'delete_file',
//     description: 'Delete file: foo.js',
//     details: { path: '...', size: 1234, lastModified: '...' },
//     source: { mcpSessionId, project, callerName },
//     onApproved: () => unlinkSync(path),   // optional: the operation itself
//   });
//
// The caller waits at most INLINE_APPROVAL_WAIT_MS for a click, because an MCP
// tool call is reaped at ~90s. If the operator has not answered by then the
// outcome is { pending: true, ... } and the card stays up. A later approval
// runs `onApproved` once; the result is kept for 24h and an identical later
// call returns it instead of running the operation or raising a new card.
// Outcomes: { approved:false, reason } | { approved:true, reason, executed?,
// result?, error? } | { approved:false, pending:true, reason:'pending_approval',
// requestId, operation, requestedAt }.

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { log } from './logger.js';
import { getSecret } from './vault.js';
import { destructiveOpDenialsPath } from './paths.js';

// ── Registry of known destructive ops ────────────────────────────────────────
// Only ops listed here can pass through the gate. Prevents arbitrary strings
// from being used as operation names by callers. No entry has a timeout: an
// approval card never expires (#8474).
export const KNOWN_DESTRUCTIVE_OPS = {
  is_topup_credits: { operatorOnly: true, severity: 'high', label: 'Top up Sivants Studio credits', actionVerb: 'Add credits', destructive: false }, // #8524 moves real money; a vault auto-approve never skips it
  // #8522 — registering a managed dev server stores a command that
  // orbit_server_start later runs on this host without another card. The
  // person sees the exact command, working directory and env key names.
  server_register: { severity: 'high', label: 'Register dev server command', actionVerb: 'Register', destructive: false },
  triage_connect_project: { operatorOnly: true, severity: 'high', label: 'Connect project to Triage', actionVerb: 'Connect', destructive: false },
  // #8483 — a brainstorm session asks to create its project, write the brief and
  // add the starter cards. Operator-only: a vault auto-approve never skips it.
  brainstorm_commit: { operatorOnly: true, severity: 'high', label: 'Create project from brainstorm', actionVerb: 'Create project', destructive: false },
  apollo_live_action: { severity: 'high', label: 'Apollo Live meeting action', actionVerb: 'Approve action', destructive: true },
  delete_file:          { severity: 'medium', label: 'Delete file',             actionVerb: 'Delete', destructive: true  },
  // commit_campaign_send sends real email to real recipients via the DanceOS
  // integration — irreversible once committed. See src/danceos.js (#2240).
  commit_campaign_send: { severity: 'high',   label: 'Send campaign',           actionVerb: 'Send',   destructive: true  },
  // create_github_repo creates a new GitHub repository (#3314). Irreversible
  // without a separate delete API call — requires explicit user approval.
  create_github_repo:   { severity: 'high',   label: 'Create GitHub repository', actionVerb: 'Create', destructive: false },
  // #8057 — orbit_vercel_deploy promises approval to outside agents; a deploy
  // ships code to a live host and cannot be recalled once it is serving.
  vercel_deploy:        { severity: 'high',   label: 'Deploy to Vercel',         actionVerb: 'Deploy', destructive: false },
  // #8057 — an agent may not attest that a person rotated a credential with
  // its provider; the person confirms that fact here.
  confirm_credential_rotation: { severity: 'high', label: 'Confirm credential rotation', actionVerb: 'Confirm rotated', destructive: false },
  // #8057 — the per-session paid-generation cap is the operator's limit, not
  // the calling agent's; raising it needs the operator.
  raise_session_spend_cap: { severity: 'medium', label: 'Raise session spend cap', actionVerb: 'Allow spend', destructive: false },
  // Database write ops (#3420)
  neon_query:           { severity: 'high',   label: 'Run database write (Neon)',     actionVerb: 'Run query', destructive: true  },
  supabase_query:       { severity: 'high',   label: 'Run database write (Supabase)', actionVerb: 'Run query', destructive: true  },
  // Discord permission writes (#4851)
  discord_set_channel_permission: { severity: 'high', label: 'Set Discord channel permission', actionVerb: 'Set permission', destructive: true },
  discord_sync_category:          { severity: 'high', label: 'Sync Discord category permissions', actionVerb: 'Sync permissions', destructive: true },
  // Reach email-sequence actions from the orbit-reach plugin. Each one can
  // start automated email to real people, so a human approves every one.
  reach_activate_sequence: { severity: 'high', label: 'Activate Reach email sequence', actionVerb: 'Activate', destructive: true },
  reach_enroll_contact:    { severity: 'high', label: 'Enroll contact in Reach sequence', actionVerb: 'Enroll', destructive: true },
  reach_resume_sequence:   { severity: 'high', label: 'Resume Reach email sequence', actionVerb: 'Resume', destructive: true },
  // #8523 — production deploys and env-variable writes on Railway and Vercel.
  // Env writes can supply a sanitized, dashboard-only preview.
  railway_deploy:      { severity: 'high', label: 'Redeploy Railway service',          actionVerb: 'Redeploy',  destructive: false },
  railway_set_env:     { severity: 'high', label: 'Set Railway variable',              actionVerb: 'Set',       destructive: true  },
  railway_sync_envs:   { severity: 'high', label: 'Set Railway variables',             actionVerb: 'Set all',   destructive: true  },
  railway_delete_env:  { severity: 'high', label: 'Delete Railway variable',           actionVerb: 'Delete',    destructive: true  },
  vercel_set_env:      { severity: 'high', label: 'Set Vercel environment variable',   actionVerb: 'Set',       destructive: true  },
  vercel_sync_envs:    { severity: 'high', label: 'Set Vercel environment variables',  actionVerb: 'Set all',   destructive: true  },
  vercel_delete_env:   { severity: 'high', label: 'Delete Vercel environment variable', actionVerb: 'Delete',   destructive: true  },
  vercel_set_env_batch: { operatorOnly: true, severity: 'high', label: 'Set Vercel environment variables', actionVerb: 'Set all', destructive: true },
  railway_set_env_batch: { operatorOnly: true, severity: 'high', label: 'Set Railway variables', actionVerb: 'Set all', destructive: true },
  // Future ops register here (not wired yet):
  // wipe_worktree:   { severity: 'high' },
  // force_push:      { severity: 'high' },
  // vault_delete:    { severity: 'high' },
  // delete_capture:  { severity: 'low' },
};

// ── In-memory state (resets on server restart by design) ─────────────────────
const pendingDestructiveOps = new Map();   // requestId → request object
const settledOutcomes = new Map();         // requestId → { approved, settledAt } for 409 handling
const pendingByFingerprint = new Map();    // operation+args hash → request still awaiting a verdict or running onApproved
const durableDenials = new Map();          // operation+args hash → terminal denial
const storedResults = new Map();           // operation+args hash → { outcome, storedAt } for a card approved after its caller returned
const DURABLE_DENIAL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const STORED_RESULT_WINDOW_MS = 24 * 60 * 60 * 1000;
// How long ONE caller waits for a click before it is told the card is still
// pending. This bounds the caller only; it never settles the card. It is the
// 60s the ops used to carry as defaultTimeout (the reach_* ops had 120s, above
// the ~90s MCP tool timeout), kept in one place.
const INLINE_APPROVAL_WAIT_MS = 60_000;

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function fingerprintFor(operation, details) {
  // #8050 — `presentation` only changes how the popup looks (title, summary
  // lines); it is not an argument of the operation, so it never splits or
  // merges approval identities.
  const { presentation: _presentation, ...argumentDetails } = details && typeof details === 'object' ? details : {};
  return `${operation}:${createHash('sha256').update(stableJson(argumentDetails)).digest('hex')}`;
}

function loadDurableDenials() {
  try {
    if (!existsSync(destructiveOpDenialsPath)) return;
    const rows = JSON.parse(readFileSync(destructiveOpDenialsPath, 'utf8'));
    const now = Date.now();
    let droppedTimeouts = 0;
    for (const [key, entry] of Object.entries(rows || {})) {
      // #8474 — a timeout is not a decision. Older builds stored one when the
      // operator had not answered in time; it must never replay-deny a retry.
      if (entry?.reason === 'timeout') { droppedTimeouts++; continue; }
      if (entry?.blocked || entry?.expiresAt > now) durableDenials.set(key, entry);
    }
    if (droppedTimeouts > 0) {
      log(`[destructive-op] dropped ${droppedTimeouts} stored timeout denial(s) from ${destructiveOpDenialsPath}`);
      persistDurableDenials();
    }
  } catch (err) {
    log(`[destructive-op] unable to load durable denials: ${err?.message || err}`);
  }
}

function persistDurableDenials() {
  try {
    const rows = Object.fromEntries(durableDenials);
    const tempPath = `${destructiveOpDenialsPath}.tmp`;
    writeFileSync(tempPath, JSON.stringify(rows, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tempPath, destructiveOpDenialsPath);
  } catch (err) {
    log(`[destructive-op] unable to persist durable denial: ${err?.message || err}`);
  }
}

function describeSource(source = {}) {
  const origin = source.origin || 'local';
  const client = source.clientName || 'unknown-client';
  const session = source.mcpSessionId || 'local';
  const ip = source.sourceIp ? ` sourceIp=${source.sourceIp}` : '';
  return `origin=${origin} client=${client} session=${session}${ip}`;
}

function rememberDenial(request, reason, blocked = false) {
  if (!request?.fingerprint) return;
  durableDenials.set(request.fingerprint, {
    reason,
    blocked,
    updatedAt: new Date().toISOString(),
    expiresAt: blocked ? null : Date.now() + DURABLE_DENIAL_WINDOW_MS,
  });
  persistDurableDenials();
}

loadDurableDenials();

// Operator reset for remembered denials. Before the client-decline fix, a
// client auto-decline was stored as a 30-day refusal; this clears them so
// retries raise a card again. `includeBlocked` also clears "block future".
export function listRememberedDestructiveOpDenials() {
  return [...durableDenials.entries()].map(([fingerprint, entry]) => ({ fingerprint, ...entry }));
}

export function clearRememberedDestructiveOpDenials({ includeBlocked = false } = {}) {
  let cleared = 0;
  for (const [key, entry] of durableDenials) {
    if (entry?.blocked && !includeBlocked) continue;
    durableDenials.delete(key);
    cleared++;
  }
  if (cleared > 0) persistDurableDenials();
  log(`[destructive-op] operator cleared ${cleared} remembered denial(s) includeBlocked=${includeBlocked}`);
  return { cleared, remaining: durableDenials.size };
}

const _stats = {
  totalRequested:  0,
  totalApproved:   0,
  totalRejected:   0,
  totalAutoApproved: 0,
};

const SQL_COMMENT_RE = /\/\*[\s\S]*?\*\/|--.*$/gm;

function stripSqlComments(sql) {
  return String(sql ?? '').replace(SQL_COMMENT_RE, ' ');
}

function stripSqlStringLiterals(sql) {
  const s = String(sql ?? '');
  let out = '';
  let i = 0;

  while (i < s.length) {
    const c = s[i];

    if (c === "'") {
      out += "''";
      i++;
      while (i < s.length) {
        if (s[i] === "'") {
          if (s[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (c === '$') {
      const tagMatch = /^\$[A-Za-z0-9_]*\$/.exec(s.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        out += "''";
        i += tag.length;
        const end = s.indexOf(tag, i);
        i = end === -1 ? s.length : end + tag.length;
        continue;
      }
    }

    out += c;
    i++;
  }

  return out;
}

function normalizeSqlForDbWriteClassifier(sql) {
  return stripSqlStringLiterals(stripSqlComments(sql)).replace(/\s+/g, ' ').trim();
}

// Returns true if a single normalized-uppercase statement is destructive.
// Deny-list (#3925): only the operations below require approval. Destructive
// keywords are matched as command starts (`^`) or word-bounded tokens, never as
// substrings inside identifiers (e.g. a table named `delete_log` starts with
// SELECT/INSERT and never matches `^DELETE`). Comments and string literals are
// already stripped by normalizeSqlForDbWriteClassifier before this runs.
function isDestructiveStatement(stmtUpper) {
  if (!stmtUpper) return false;
  // DELETE FROM (any table) — irreversible row removal.
  if (/^DELETE\b/.test(stmtUpper)) return true;
  // TRUNCATE — wipes an entire table.
  if (/^TRUNCATE\b/.test(stmtUpper)) return true;
  // DROP TABLE / DATABASE / SCHEMA / INDEX (and any other top-level DROP).
  if (/^DROP\b/.test(stmtUpper)) return true;
  // UPDATE without a WHERE clause — full-table write.
  if (/^UPDATE\b/.test(stmtUpper)) return !/\bWHERE\b/.test(stmtUpper);
  // Destructive ALTER: column/table removal, rename, or type narrowing.
  // Additive ALTER (ADD COLUMN/INDEX/CONSTRAINT) falls through to auto-approve.
  if (/^ALTER\b/.test(stmtUpper)) {
    if (/\bDROP\s+COLUMN\b/.test(stmtUpper)) return true;
    if (/\bRENAME\b/.test(stmtUpper)) return true;
    if (/\bALTER\s+COLUMN\b/.test(stmtUpper) && /\b(TYPE|SET\s+NOT\s+NULL)\b/.test(stmtUpper)) return true;
    return false;
  }
  return false;
}

// ── DB write classifier ──────────────────────────────────────────────────────
// Used by Neon/Supabase write tools before showing the destructive-operation UI.
// Deny-list model (#3925): auto-approve everything EXCEPT genuinely destructive
// operations. Returns 'gated' only when a statement is destructive; everything
// else (SELECT, INSERT, scoped UPDATE, additive ALTER/CREATE, EXPLAIN, ANALYZE,
// SET, SHOW, GRANT/REVOKE, VACUUM, etc.) returns 'additive' and skips the popup.
//
// Multi-statement batches are split on `;` (after string/comment stripping) and
// gated if ANY single statement is destructive.
export function classifyDbWriteSql(sql) {
  const normalized = normalizeSqlForDbWriteClassifier(sql);
  if (!normalized) return 'additive';

  const statements = normalized.split(';').map(s => s.trim()).filter(Boolean);
  for (const stmt of statements) {
    if (isDestructiveStatement(stmt.toUpperCase())) return 'gated';
  }
  return 'additive';
}

// ── Injected dependencies ─────────────────────────────────────────────────────
let _broadcast = null;              // broadcastDeployEvent(event)
let _clientCount = null;            // () => number of active SSE dashboard connections

export function initDestructiveOpGate({ broadcastDeployEvent, getDeployEventClientsCount }) {
  _broadcast = broadcastDeployEvent;
  _clientCount = getDeployEventClientsCount;
}

// ── Stats ─────────────────────────────────────────────────────────────────────
export function getDestructiveOpStats() {
  return {
    pending:          pendingDestructiveOps.size,
    totalRequested:   _stats.totalRequested,
    totalApproved:    _stats.totalApproved,
    totalRejected:    _stats.totalRejected,
    totalAutoApproved: _stats.totalAutoApproved,
  };
}

// ── Vault override check ──────────────────────────────────────────────────────
// Returns true if the given operation is auto-approved via vault setting.
// Parsing: absent/empty → no bypass. '*' → all bypass.
// Comma-separated list (case-insensitive, whitespace-trimmed) → named ops bypass.
function _isVaultAutoApproved(operation) {
  let raw = '';
  try { raw = (getSecret('auto_approve_destructive_ops') || '').trim(); } catch { /* vault may not be init'd */ }
  if (!raw) return false;
  if (raw === '*') return true;
  const ops = raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return ops.includes(operation.toLowerCase());
}

// ── Approval inside the agent's own window (#8566) ───────────────────────────
// An MCP client that can show the person a form (MCP elicitation) may carry the
// same yes/no a dashboard card asks for, so approval works with no Orbit window
// open. The dashboard card is still raised and still works; whichever answer
// comes first settles the card, and the other one is withdrawn.
//
// The tool-call handler runs each call inside runWithClientApprovalChannel with
// an `ask` function for that call's client, so every gate caller (deploys, env
// writes, plugins, DanceOS) picks it up without passing anything. Operator-only
// ops (money, project creation, Triage) never use it: those stay on the
// dashboard. A client answer is only as trustworthy as that client's dialog, so
// mcp-server.js offers the channel to listed clients only, and the vault key
// `approve_in_client` = off turns it off everywhere.
const clientApprovalChannel = new AsyncLocalStorage();

export function runWithClientApprovalChannel(channel, fn) {
  return clientApprovalChannel.run(channel || null, fn);
}

export function isApproveInClientEnabled() {
  let raw = '';
  try { raw = (getSecret('approve_in_client') || '').trim().toLowerCase(); } catch { /* vault may not be init'd */ }
  return !['off', 'false', '0', 'no', 'disabled'].includes(raw);
}

function clientApprovalMessage(request) {
  const lines = [`Orbit needs your approval: ${request.label}.`];
  if (request.description) lines.push(String(request.description));
  if (request.defer && request.severity === 'high') lines.push('Risk: high.');
  for (const change of request.envPreview || []) {
    lines.push(`${change.risk === 'high' ? 'High risk · ' : ''}${change.action === 'overwrite' ? 'Overwrite' : 'Create'} ${change.key} · ${change.targets.join(', ')}${change.toggle ? ' · On/off setting' : ''}`);
  }
  const project = request.source?.project;
  if (project && project !== '(global)') lines.push(`Project: ${project}`);
  if (request.destructive) lines.push('This cannot be undone.');
  lines.push(`Tick the box and accept to ${String(request.actionVerb || 'approve').toLowerCase()}. To reject, use the Orbit dashboard.`);
  return lines.join('\n');
}

// Send the question to the client; settle the card on a definite answer.
// Cancel, an error or no answer leaves the card up for the dashboard.
function askClientForApproval(request, channel) {
  if (KNOWN_DESTRUCTIVE_OPS[request.operation]?.operatorOnly) return;
  if (!channel || typeof channel.ask !== 'function') {
    // #8570 — say why no form was offered, so a live test can tell a client
    // that cannot show forms from a connection Orbit no longer recognises.
    if (channel?.unavailable && isApproveInClientEnabled()) {
      log(`[destructive-op] ${request.operation} no in-window form (${channel.unavailable}) client=${channel.clientName || 'unknown-client'}; dashboard card only`);
    }
    return;
  }
  if (!isApproveInClientEnabled()) return;
  const controller = new AbortController();
  request.clientAsk = { controller, clientName: channel.clientName || 'unknown-client' };
  const requestedSchema = {
    type: 'object',
    properties: {
      approve: { type: 'boolean', title: `${request.actionVerb || 'Approve'}: ${request.label}`, description: 'Tick to approve this operation.', default: false },
    },
    required: ['approve'],
  };
  Promise.resolve()
    .then(() => channel.ask({ message: clientApprovalMessage(request), requestedSchema, signal: controller.signal }))
    .then((result) => {
      if (request.settled || controller.signal.aborted) return;
      const action = result?.action;
      if (action === 'accept' && result?.content?.approve === true) {
        log(`[destructive-op] ${request.operation} answered in client=${request.clientAsk.clientName} approved=true`);
        settleRequest(request, true, 'approved_in_client');
      } else if (action === 'decline' || action === 'accept') {
        // A client can decline (or submit the unticked default) without ever
        // showing the person the form: Claude Code answered "decline" in under
        // a second. That is not a human "no", so it neither closes the card
        // nor records a remembered denial; the dashboard answer decides.
        log(`[destructive-op] ${request.operation} client=${request.clientAsk.clientName} refused in client (action=${action}); not treated as a human answer, card stays on the dashboard`);
        returnPendingToDeferredCallers(request);
      } else {
        log(`[destructive-op] ${request.operation} client question closed without an answer (action=${action || 'none'}); card stays on the dashboard`);
        returnPendingToDeferredCallers(request);
      }
    })
    .catch((error) => {
      if (controller.signal.aborted) return;
      log(`[destructive-op] ${request.operation} client question failed: ${error?.message || error}; card stays on the dashboard`);
      returnPendingToDeferredCallers(request);
    });
}

function withdrawClientAsk(request) {
  const ask = request?.clientAsk;
  if (ask && !ask.controller.signal.aborted) ask.controller.abort();
}

// ── Shared implementation ─────────────────────────────────────────────────────
function pendingOutcome(request) {
  return {
    approved: false,
    pending: true,
    reason: 'pending_approval',
    status: 'pending_approval',
    requestId: request.requestId,
    operation: request.operation,
    requestedAt: request.requestedAt,
    message: 'Waiting for approval on the Orbit dashboard. The operation runs when approved; call this tool again with the same arguments to get the result.',
  };
}

function returnPendingToDeferredCallers(request) {
  if (!request.defer) return;
  for (const waiter of request.waiters) {
    clearTimeout(waiter.timer);
    waiter.resolve(pendingOutcome(request));
  }
  request.waiters.clear();
}

// The success-shaped body a tool returns for a pending outcome. It is neither
// an error nor a rejection: the card is still up.
export function pendingApprovalPayload(outcome) {
  const { status, requestId, operation, requestedAt, message } = outcome;
  return { status, requestId, operation, requestedAt, message };
}

async function runOnApproved(onApproved, label) {
  try {
    return { executed: true, result: await onApproved() };
  } catch (error) {
    log(`[destructive-op] deferred operation=${label} failed error=${error?.message || error}`);
    return { executed: true, error };
  }
}

// Resolve every caller still waiting. If none was (they all got pending
// earlier), an approved outcome is kept so an identical later call returns it.
function finishRequest(request, outcome) {
  if (request.done) return;
  request.done = true;
  if (pendingByFingerprint.get(request.fingerprint) === request) pendingByFingerprint.delete(request.fingerprint);
  const waiters = [...request.waiters];
  request.waiters.clear();
  for (const waiter of waiters) {
    clearTimeout(waiter.timer);
    waiter.resolve(outcome);
  }
  if (outcome.approved && waiters.length === 0) {
    storedResults.set(request.fingerprint, { outcome, storedAt: Date.now() });
    log(`[destructive-op] ${request.operation} approved after caller returned; result stored for 24h`);
  }
}

// Wait for the card's outcome for at most `waitMs`. Leaving early never
// settles the card; the caller just stops waiting.
function awaitRequest(request, waitMs) {
  if (!(waitMs > 0)) return Promise.resolve(pendingOutcome(request));
  return new Promise((resolve) => {
    const waiter = { resolve, timer: null };
    waiter.timer = setTimeout(() => {
      request.waiters.delete(waiter);
      if (request.waiters.size === 0) withdrawClientAsk(request);
      resolve(pendingOutcome(request));
    }, waitMs);
    waiter.timer.unref?.();
    request.waiters.add(waiter);
  });
}

async function submitApproval(options, waitMs, prepared) {
  const { operation, description, details, source, onApproved, onDenied, clientChannel, prepare, defer } = options;
  const channel = clientChannel === undefined ? clientApprovalChannel.getStore() : clientChannel;
  // 1. Validate operation is in the registry
  if (!KNOWN_DESTRUCTIVE_OPS[operation]) {
    log(`[destructive-op] unknown_operation=${operation} source=${source?.mcpSessionId || 'unknown'}`);
    return { approved: false, reason: 'unknown_operation' };
  }

  // 2. Check vault override (auto-approve without popup)
  if (!KNOWN_DESTRUCTIVE_OPS[operation].operatorOnly && _isVaultAutoApproved(operation)) {
    _stats.totalRequested++;
    _stats.totalAutoApproved++;
    let vaultVal = '';
    try { vaultVal = (getSecret('auto_approve_destructive_ops') || '').trim(); } catch { /* ok */ }
    log(`[destructive-op] ${operation} AUTO-APPROVED via vault override (auto_approve_destructive_ops=${vaultVal}) ${describeSource(source)} args=${stableJson(details)} auto_approved=true`);
    const ran = typeof onApproved === 'function' ? await runOnApproved(onApproved, operation) : {};
    return { approved: true, reason: 'auto_approved', ...ran };
  }

  if (!prepared) _stats.totalRequested++;

  const fingerprint = fingerprintFor(operation, details);

  // A card approved after its caller returned left its result here. It is
  // handed over once; the operation is not run again and no card is raised.
  const stored = storedResults.get(fingerprint);
  if (stored) {
    storedResults.delete(fingerprint);
    if (Date.now() - stored.storedAt < STORED_RESULT_WINDOW_MS) {
      log(`[destructive-op] ${operation} stored-result returned ${describeSource(source)} args=${stableJson(details)}`);
      return { ...stored.outcome, fromStored: true };
    }
  }

  const durableDenial = durableDenials.get(fingerprint);
  if (durableDenial && (durableDenial.blocked || durableDenial.expiresAt > Date.now())) {
    log(`[destructive-op] ${operation} replay-denied reason=${durableDenial.reason} ${describeSource(source)} args=${stableJson(details)}`);
    return { approved: false, reason: durableDenial.reason, durable: true };
  }
  if (durableDenial) durableDenials.delete(fingerprint);

  // Same operation and arguments share one card and one eventual outcome,
  // including while an already-approved operation is still running.
  const duplicate = pendingByFingerprint.get(fingerprint);
  if (duplicate && !duplicate.done) {
    duplicate.retryCount++;
    log(`[destructive-op] ${operation} duplicate-pending retries=${duplicate.retryCount} ${describeSource(source)} args=${stableJson(details)}`);
    if (!duplicate.settled) _broadcast?.({ type: 'destructive-op-pending', ...serializePendingRequest(duplicate) });
    return awaitRequest(duplicate, defer ? 0 : waitMs);
  }

  // Provider discovery is only needed for a new card. Recheck its identity
  // after discovery in case another call raised or settled it in the meantime.
  if (prepare && !prepared) return submitApproval(options, waitMs, await prepare());

  // Cryptographically random requestId (not sequential — guessable IDs are an attack surface)
  const requestId = randomBytes(16).toString('hex');
  const opMeta = KNOWN_DESTRUCTIVE_OPS[operation];
  // The dashboard needs no inline wait. Preserve a negotiated client form
  // for a lone request since the form travels on that call's response stream.
  let inlineWait = waitMs;
  if (defer) {
    const callerPending = source?.mcpSessionId && [...pendingDestructiveOps.values()]
      .some(item => item.source?.mcpSessionId === source.mcpSessionId);
    const displayValues = prepared?.envPreview?.some(change => Object.hasOwn(change, 'value'));
    const useClientForm = !opMeta.operatorOnly && typeof channel?.ask === 'function' && isApproveInClientEnabled();
    if (!useClientForm || callerPending || displayValues) inlineWait = 0;
  }
  const request = {
    requestId,
    operation,
    description,
    details,
    source,
    requestedAt: new Date().toISOString(),
    label: opMeta.label,
    actionVerb: opMeta.actionVerb,
    destructive: opMeta.destructive,
    severity: prepared?.severity || opMeta.severity,
    envPreview: prepared?.envPreview,
    defer,
    settled: false,
    done: false,
    fingerprint,
    retryCount: 0,
    waiters: new Set(),
    onApproved: prepared?.onApproved || onApproved,
    onDenied,
  };

  pendingDestructiveOps.set(requestId, request);
  pendingByFingerprint.set(fingerprint, request);
  _broadcast?.({ type: 'destructive-op-pending', ...serializePendingRequest(request) });
  log(`[destructive-op] ${operation} pending ${describeSource(source)} args=${stableJson(details)}`);
  const waiting = awaitRequest(request, inlineWait);
  if (inlineWait > 0) askClientForApproval(request, channel);
  return waiting;
}

export function requireDestructiveOpApproval(options) {
  return submitApproval(options, INLINE_APPROVAL_WAIT_MS);
}

// Raise the card and return immediately; approval performs `onApproved`, and a
// rejection (or the server closing the card) calls `onDenied(reason)` (#8483).
export function queueDestructiveOpApproval(options) {
  return submitApproval(options, 0);
}

function serializePendingRequest(request) {
  const { requestId, operation, description, details, source, requestedAt, label, actionVerb, destructive, severity, retryCount, envPreview } = request;
  return { requestId, operation, description, details, source, requestedAt, label, actionVerb, destructive, severity, retryCount, ...(envPreview && { envPreview }) };
}

export function listPendingDestructiveOps() {
  return [...pendingDestructiveOps.values()]
    .filter((request) => !request.settled)
    .map(serializePendingRequest);
}

// ── Response handler (called from POST /api/destructive-op/:requestId/respond) ──
// Returns: { status: 'ok', approved } | { status: 'not_found' } | { status: 'already_settled', approved }
function settleRequest(request, approved, reason, { blockFuture = false } = {}) {
  if (!request || request.settled) return false;
  request.settled = true;
  withdrawClientAsk(request);
  pendingDestructiveOps.delete(request.requestId);
  if (approved) _stats.totalApproved++;
  else _stats.totalRejected++;
  settledOutcomes.set(request.requestId, { approved, settledAt: Date.now() });
  if (!approved && (reason === 'rejected' || blockFuture)) rememberDenial(request, reason, blockFuture);
  log(`[destructive-op] ${request.operation} approved=${approved} reason=${reason} retries=${request.retryCount} ${describeSource(request.source)} args=${stableJson(request.details)} auto_approved=false`);
  _broadcast?.({ type: 'destructive-op-settled', requestId: request.requestId, approved, reason });
  // #8483 — a caller that raised its card with queueDestructiveOpApproval has
  // returned already; `onDenied` is how it learns the card was rejected or
  // closed by a restart. It runs once, here, and never runs the operation.
  if (!approved && typeof request.onDenied === 'function') {
    try { request.onDenied(reason); } catch (error) { log(`[destructive-op] onDenied operation=${request.operation} failed error=${error?.message || error}`); }
  }
  if (!approved || typeof request.onApproved !== 'function') {
    finishRequest(request, { approved, reason });
    return true;
  }
  // The operation runs here, once, whether or not a caller is still waiting.
  // The request stays discoverable by fingerprint until it has finished.
  runOnApproved(request.onApproved, request.operation).then((ran) => {
    finishRequest(request, { approved, reason, ...ran });
  });
  return true;
}

export function respondToDestructiveOp(requestId, approved, { blockFuture = false } = {}) {
  // Check if already settled (race protection for 409)
  const prior = settledOutcomes.get(requestId);
  if (prior) {
    return { status: 'already_settled', approved: prior.approved };
  }

  const request = pendingDestructiveOps.get(requestId);
  if (!request) return { status: 'not_found' };

  // Atomic settled check — prevents double-execution if two responses race
  if (request.settled) return { status: 'already_settled', approved: false };
  settleRequest(request, approved, approved ? 'approved' : 'rejected', { blockFuture: !approved && blockFuture });
  return { status: 'ok', approved };
}

// ── Reject all pending (called on server shutdown) ───────────────────────────
export function rejectAllPendingDestructiveOps(reason = 'server_restart') {
  for (const [id, request] of pendingDestructiveOps) {
    if (request.settled) continue;
    settleRequest(request, false, reason);
  }
}

// ── Periodic cleanup of stale settled outcomes (every 2 minutes) ─────────────
// Prevents unbounded memory growth from the TTL caches. Dropping an old stored
// result is expiry of kept data; no card is ever settled here.
const _cleanupInterval = setInterval(() => {
  const cutoff = Date.now() - 90_000;
  for (const [id, entry] of settledOutcomes) {
    if (entry.settledAt < cutoff) settledOutcomes.delete(id);
  }
  const storedCutoff = Date.now() - STORED_RESULT_WINDOW_MS;
  for (const [key, entry] of storedResults) {
    if (entry.storedAt < storedCutoff) storedResults.delete(key);
  }
}, 120_000);
_cleanupInterval.unref?.();
