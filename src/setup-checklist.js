// ============================================================
// Orbit — Apollo Setup Arc: Setup Checklist Backend (Phase S.1)
// ============================================================
// Persistent state model tracking which post-onboarding setup steps are
// complete, auto-detected where a reliable signal exists. See
// context/apollo-setup-arc-spec.md — Part 2 and Phase S.1.
//
// This phase ships the backend only: detection logic, a single variable-
// interval polling loop, the merge rules, and the three REST endpoints.
// No UI (S.5), no Apollo arc scripts (S.4), no first-launch behavior (S.3).
//
// ── AUDIT FINDINGS (pinned signals this module depends on) ──────────────
//  1. claudeAuthMode valid values: 'subscription' | 'api_key' | 'sivants_managed' (config.js:463
//     coerces any absent/invalid value to 'subscription' on every load — so
//     auth_mode_set effectively auto-completes after the first config load).
//  2. SSE pattern: typed-message envelope — broadcastDeployEvent({ type, ... })
//     funnelled through sseHub.publish. setup-checklist-updated matches it.
//  3. Vault key names are lowercase-hyphenated. The node id lives under
//     'sivants-node-id' (multi-node.js NODE_ID_VAULT_KEY). There is no
//     'SIVANTS_TUNNEL_URL' vault key — the tunnel URL lives in config.tunnel.url.
//  4. Demo arc project slug is 'qubic' (exact, not a substring).
//  5. Relay heartbeat: relay-client.js exposes isRelayConnected() and
//     getRelayStatus().connectedSince, but detectChecklist is kept pure on
//     (config, vaultAccessFn), so tunnel_active is URL-presence-only here.
//  6. Vault access: vault.js getSecret()/listSecrets() are synchronous.
//  7. No shared global polling tick exists — this module owns one setInterval.
//  8. Orbit has no multi-agent binary-path registry; agent_configured checks
//     config.settings.claudePath, then the `claude` PATH command, then auth mode.
//  9. API errors use { error: "message" } with the matching HTTP status.

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { loadConfig, mutateConfig, saveConfig } from './config.js';
import { getDb } from './queue.js';
import { getRelayStatus } from './relay-client.js';
import { getSivantsNodeId } from './multi-node.js';
import { log } from './logger.js';

const require = createRequire(import.meta.url);
let whichSync = null;
try {
  const which = require('which');
  whichSync = typeof which?.sync === 'function' ? which.sync : null;
} catch {
  whichSync = null;
}

// ── Constants ───────────────────────────────────────────────────────────

/** Exact, pinned valid set for claudeAuthMode — never presence-as-proxy. */
export const VALID_AUTH_MODES = ['subscription', 'api_key', 'sivants_managed'];

const CODING_AGENT_COMMANDS = ['claude'];

/** Guided-onboarding demo project slug. Exact match — not a substring. */
export const DEMO_ARC_SLUG = 'qubic';

/** Canonical Foundation order (blocks real work — the arc walks these). */
export const FOUNDATION_IDS = [
  'agent_configured',
  'auth_mode_set',
  'sivants_connected',
  'tunnel_active',
  'individual_mcp_added',
  'first_real_prompt',
];

/** Canonical Power order (optional but recommended). */
export const POWER_IDS = [
  'node_mcp_added',
  'second_machine_connected',
  'mobile_pwa_installed',
  'vault_keys_added',
];

export const ALL_IDS = [...FOUNDATION_IDS, ...POWER_IDS];

/** Vault key holding this machine's stable node id (multi-node.js). */
const NODE_ID_VAULT_KEY = 'sivants-node-id';

/**
 * Vault keys Orbit auto-provisions for Sivants — a vault containing only
 * these (plus any 'sivants-*' / system secret) does not count as the user
 * having added their own keys.
 */
const AUTO_PROVISIONED_VAULT_KEYS = new Set([
  'sivants-node-id',
  'sivants-node-label',
  'sivants-node-key-provisioned-for',
  'sivants-node-provisioning-error',
  'sivants-api-key',
]);

/** Startup log copy for items whose auto-detection signal is unavailable. */
const UNAVAILABLE_STARTUP_LOG = {
  node_mcp_added: 'signal not yet implemented',
  mobile_pwa_installed: 'PWA install signal not yet wired',
  vault_keys_added: 'vault listing unavailable',
};

// ── Module state ────────────────────────────────────────────────────────

let pollingInterval = null;
let currentPollMs = 60_000;
let _tickRunning = false;
let _deps = null;          // { broadcast, vaultAccess }
let _lastDetected = null;  // last DetectedState — feeds the `method` field

// ── Config schema ───────────────────────────────────────────────────────

/** Fresh checklist with every item incomplete. */
function defaultChecklist() {
  const out = {};
  for (const id of ALL_IDS) out[id] = { complete: false };
  return out;
}

/**
 * Non-destructively merge the Phase S.1 config schema into a config object.
 * Preserves every existing key/value — only fills in missing ones.
 * @returns {{ changed: boolean }}
 */
export function mergeSetupChecklistDefaults(config) {
  let changed = false;
  if (!config.setupChecklist || typeof config.setupChecklist !== 'object') {
    config.setupChecklist = defaultChecklist();
    changed = true;
  } else {
    for (const id of ALL_IDS) {
      if (!config.setupChecklist[id] || typeof config.setupChecklist[id] !== 'object') {
        config.setupChecklist[id] = { complete: false };
        changed = true;
      }
    }
  }
  // S.3/S.5 own these — S.1 only initializes them so the keys exist.
  if (typeof config.setupArcDismissCount !== 'number') { config.setupArcDismissCount = 0; changed = true; }
  if (typeof config.apolloMinimizeTooltipShown !== 'boolean') { config.apolloMinimizeTooltipShown = false; changed = true; }
  if (typeof config.completedFirstLaunch !== 'boolean') { config.completedFirstLaunch = false; changed = true; }
  if (typeof config.setupChecklistCardDismissed !== 'boolean') { config.setupChecklistCardDismissed = false; changed = true; }
  if (typeof config.powerTourBannerShown !== 'boolean') { config.powerTourBannerShown = false; changed = true; }
  return { changed };
}

// ── Detection ───────────────────────────────────────────────────────────
//
// DetectedState per item: { complete, method: 'auto'|'unavailable', reason? }
//  - 'auto'        → a real signal was checked; complete reflects it.
//  - 'unavailable' → no signal mechanism exists yet; the merge skips the item.

/**
 * Run a full detection pass over every checklist item.
 * @param {object} config       — an Orbit config object (e.g. from loadConfig()).
 * @param {{ getSecret?: Function, listSecrets?: Function }} vaultAccessFn
 *        — vault accessor bundle. getSecret(service)->value|null,
 *          listSecrets()->metadata[]. Both must not throw (callers wrap them).
 * @returns {Promise<Record<string, {complete:boolean, method:string, reason?:string}>>}
 */
export async function detectChecklist(config, vaultAccessFn) {
  const cfg = config || {};
  const vault = vaultAccessFn || {};
  return {
    agent_configured:         detectAgentConfigured(cfg),
    auth_mode_set:            detectAuthModeSet(cfg),
    sivants_connected:        detectSivantsConnected(vault),
    tunnel_active:            detectTunnelActive(cfg),
    individual_mcp_added:     detectIndividualMcp(cfg),
    first_real_prompt:        detectFirstRealPrompt(),
    // No node-MCP first-call timestamp is tracked anywhere yet.
    node_mcp_added:           { complete: false, method: 'unavailable', reason: 'node_mcp_first_call_at not yet tracked' },
    second_machine_connected: detectSecondMachine(),
    mobile_pwa_installed:     detectMobilePwa(cfg),
    vault_keys_added:         detectVaultKeys(vault),
  };
}

function detectAgentConfigured(cfg) {
  const p = cfg?.settings?.claudePath;
  if (typeof p === 'string' && p.trim() && existsSync(p.trim())) {
    return { complete: true, method: 'auto', reason: 'settings.claudePath set and exists' };
  }

  for (const command of CODING_AGENT_COMMANDS) {
    const resolved = resolveCommandOnPath(command);
    if (resolved) {
      return { complete: true, method: 'auto', reason: `${command} resolved on PATH` };
    }
  }

  const mode = getClaudeAuthMode(cfg);
  if (VALID_AUTH_MODES.includes(mode)) {
    return { complete: true, method: 'auto', reason: `claudeAuthMode=${mode}` };
  }

  return { complete: false, method: 'auto', reason: 'no configured coding agent path, PATH command, or valid auth mode' };
}

function detectAuthModeSet(cfg) {
  // Pinned valid set only — VALID_AUTH_MODES.includes(), not presence-as-proxy.
  const mode = getClaudeAuthMode(cfg);
  if (VALID_AUTH_MODES.includes(mode)) {
    return { complete: true, method: 'auto', reason: `claudeAuthMode=${mode}` };
  }
  return { complete: false, method: 'auto', reason: 'claudeAuthMode not in VALID_AUTH_MODES' };
}

function getClaudeAuthMode(cfg) {
  return cfg?.claudeAuthMode ?? cfg?.settings?.claudeAuthMode;
}

function resolveCommandOnPath(command) {
  if (!whichSync) return null;
  try {
    const resolved = whichSync(command);
    return typeof resolved === 'string' && resolved.trim() ? resolved : null;
  } catch {
    return null;
  }
}

function detectSivantsConnected(vault) {
  try {
    const nodeId = vault.getSecret ? vault.getSecret(NODE_ID_VAULT_KEY) : null;
    if (nodeId && String(nodeId).trim()) {
      return { complete: true, method: 'auto', reason: 'sivants-node-id present in vault' };
    }
  } catch (err) {
    return { complete: false, method: 'auto', reason: `vault read failed: ${err.message}` };
  }
  return { complete: false, method: 'auto', reason: 'no sivants-node-id in vault' };
}

function detectTunnelActive(cfg) {
  // There is no 'SIVANTS_TUNNEL_URL' vault key — the tunnel URL lives in
  // config.tunnel.url (fallback config.publicUrl). A relay heartbeat exists
  // (relay-client.js isRelayConnected() / getRelayStatus().connectedSince),
  // but detectChecklist is intentionally pure on (config, vaultAccessFn),
  // so detection is URL-presence-only.
  // TODO: enhance with relay heartbeat when available.
  const url = cfg?.tunnel?.url || cfg?.publicUrl;
  if (typeof url === 'string' && url.trim()) {
    return { complete: true, method: 'auto', reason: 'tunnel url present in config' };
  }
  return { complete: false, method: 'auto', reason: 'no tunnel url in config' };
}

function detectIndividualMcp(cfg) {
  const ts = cfg?.mcp_first_call_at;
  if (typeof ts === 'string' && ts.trim()) {
    return { complete: true, method: 'auto', reason: 'mcp_first_call_at set' };
  }
  return { complete: false, method: 'auto', reason: 'no mcp_first_call_at' };
}

function detectFirstRealPrompt() {
  // A "real prompt" = a queued prompt for a non-demo project that reached a
  // terminal state (completed_at set). The queue DB is the fast, reliable
  // signal. If the DB is not ready yet (early startup) this is transient —
  // treat as incomplete (method stays 'auto'); the next tick will catch it.
  try {
    const row = getDb()
      .prepare(`SELECT COUNT(*) AS n FROM prompts WHERE project IS NOT NULL AND project != ? AND completed_at IS NOT NULL`)
      .get(DEMO_ARC_SLUG);
    if (row && row.n > 0) {
      return { complete: true, method: 'auto', reason: `${row.n} terminal prompt(s) for non-demo project(s)` };
    }
    return { complete: false, method: 'auto', reason: 'no terminal prompt for a non-demo project' };
  } catch (err) {
    return { complete: false, method: 'auto', reason: `queue db unavailable: ${err.message}` };
  }
}

function detectSecondMachine() {
  // /api/nodes composes [localNode, ...remoteNodes]; count > 1 ⟺ ≥1 remote.
  try {
    const relay = getRelayStatus();
    const remote = Array.isArray(relay?.nodes) ? relay.nodes : [];
    const localNodeId = getSivantsNodeId();
    const count = remote.filter((n) => {
      const id = String(n?.nodeId || n?.node_id || n?.id || n?.name || n?.nodeName || '').trim();
      return id && id !== localNodeId && id !== 'local';
    }).length;
    if (count >= 1) {
      return { complete: true, method: 'auto', reason: `${count} remote node(s) connected` };
    }
    return { complete: false, method: 'auto', reason: 'only one node' };
  } catch (err) {
    return { complete: false, method: 'auto', reason: `relay status unavailable: ${err.message}` };
  }
}

function detectMobilePwa(cfg) {
  // Honor the signal if a future phase wires config.mobilePwaInstalledAt.
  const ts = cfg?.mobilePwaInstalledAt;
  if (typeof ts === 'string' && ts.trim()) {
    return { complete: true, method: 'auto', reason: 'mobilePwaInstalledAt set' };
  }
  // No endpoint sets mobilePwaInstalledAt yet — the install signal is unwired.
  return { complete: false, method: 'unavailable', reason: 'PWA install signal not yet wired' };
}

function detectVaultKeys(vault) {
  try {
    const secrets = vault.listSecrets ? vault.listSecrets() : [];
    const userKey = (secrets || []).find((s) => {
      if (!s || s.system) return false;
      const svc = String(s.service || '').toLowerCase();
      if (!svc) return false;
      if (svc.startsWith('sivants-')) return false;
      if (AUTO_PROVISIONED_VAULT_KEYS.has(svc)) return false;
      return true;
    });
    if (userKey) {
      return { complete: true, method: 'auto', reason: `user vault key present: ${userKey.service}` };
    }
    return { complete: false, method: 'auto', reason: 'no user-added vault keys' };
  } catch (err) {
    return { complete: false, method: 'unavailable', reason: `vault listing unavailable: ${err.message}` };
  }
}

// ── Foundation/skip helpers ─────────────────────────────────────────────

function isFoundationComplete(config) {
  const cl = config?.setupChecklist || {};
  return FOUNDATION_IDS.every((id) => cl[id]?.complete === true);
}

// ── SSE emission ────────────────────────────────────────────────────────

/**
 * Emit a setup-checklist-updated event through the dependency-injected
 * broadcaster (server.js broadcastDeployEvent — typed-envelope pattern).
 * Single-item transitions carry { id, complete, completedAt? }; a full
 * refresh (reset) carries { id: 'all' }.
 */
function emitUpdate(id, complete, completedAt) {
  try {
    if (!_deps?.broadcast) return;
    const payload = (id === 'all')
      ? { type: 'setup-checklist-updated', id: 'all' }
      : { type: 'setup-checklist-updated', id, complete, ...(completedAt ? { completedAt } : {}) };
    _deps.broadcast(payload);
  } catch (err) {
    log(`[setup-checklist] SSE emit failed: ${err.message}`);
  }
}

// ── Tick (detect + merge + persist + emit) ──────────────────────────────

/**
 * One detection→merge cycle. Used both for the startup backfill (startup:true)
 * and for every polling tick — there is no separate backfill code path.
 *
 * Merge rules:
 *  - stored complete:true            → preserved (auto or override).
 *  - stored false + detected true    → marked complete (completedAt now,
 *                                      override:false), saved, event emitted.
 *  - detection method 'unavailable'  → item skipped entirely (no write).
 * No item ever reverts complete:true → false via auto-detection.
 *
 * @returns {Promise<{updated:number, transitions:string[], arcSkippedTransitioned:boolean}>}
 */
export async function runChecklistTick({ startup = false } = {}) {
  if (_tickRunning) return { updated: 0, transitions: [], arcSkippedTransitioned: false, skippedReentrant: true };
  _tickRunning = true;
  try {
    const config = loadConfig();
    if (!config.setupChecklist || typeof config.setupChecklist !== 'object') {
      config.setupChecklist = defaultChecklist();
    }

    const detected = await detectChecklist(config, _deps?.vaultAccess || {});
    _lastDetected = detected;

    const transitions = [];
    for (const id of ALL_IDS) {
      const det = detected[id] || { complete: false, method: 'auto' };
      const stored = config.setupChecklist[id] || { complete: false };

      // Startup: surface unavailable signals once so the user knows they are
      // manual-only until a later phase builds them.
      if (startup && det.method === 'unavailable') {
        log(`[setup-checklist] ${id}: unavailable (${UNAVAILABLE_STARTUP_LOG[id] || det.reason || 'signal unavailable'})`);
      }

      if (det.method === 'unavailable') continue;  // skip entirely — no write
      if (stored.complete === true) continue;      // preserve — never downgrade
      if (det.complete === true) {
        config.setupChecklist[id] = {
          complete: true,
          completedAt: new Date().toISOString(),
          override: false,
        };
        transitions.push(id);
      }
    }

    const updated = transitions.length;
    let changed = updated > 0;

    // Foundation all-complete → stop polling and skip the arc.
    let arcSkippedTransitioned = false;
    if (isFoundationComplete(config) && config.setupArcSkipped !== true) {
      config.setupArcSkipped = true;
      arcSkippedTransitioned = true;
      changed = true;
    }

    // #8637 — detection awaits, so `config` can be stale by now. Writing it
    // back whole erased a first-time sign-in's completion (firstLaunchCompleted,
    // settings.onboardingPath) that the main process recorded meanwhile. Apply
    // only this tick's own fields to the config as it is on disk.
    if (changed) {
      mutateConfig((fresh) => {
        if (!fresh.setupChecklist || typeof fresh.setupChecklist !== 'object') fresh.setupChecklist = defaultChecklist();
        for (const id of transitions) {
          if (fresh.setupChecklist[id]?.complete !== true) fresh.setupChecklist[id] = config.setupChecklist[id];
        }
        if (arcSkippedTransitioned) fresh.setupArcSkipped = true;
      });
    }

    for (const id of transitions) {
      if (startup) log(`[setup-checklist] Backfilled ${id} as complete (startup detection)`);
      emitUpdate(id, true, config.setupChecklist[id].completedAt);
    }
    if (arcSkippedTransitioned) {
      if (pollingInterval) stopPolling();
      log('[setup-checklist] Foundation complete — setup arc skipped');
    } else if (isFoundationComplete(config) && pollingInterval) {
      stopPolling();
    }

    log(`[setup-checklist] tick — ${updated} item(s) updated`);
    return { updated, transitions, arcSkippedTransitioned };
  } catch (err) {
    log(`[setup-checklist] tick error: ${err.message}`);
    return { updated: 0, transitions: [], arcSkippedTransitioned: false, error: err.message };
  } finally {
    _tickRunning = false;
  }
}

// ── Polling — single loop, variable interval ────────────────────────────

/**
 * Start (or restart) the single checklist polling loop at the given interval.
 * Always clears any existing interval first — only one loop ever runs.
 */
export function startPolling(intervalMs = 60_000) {
  if (pollingInterval) clearInterval(pollingInterval);
  currentPollMs = intervalMs;
  pollingInterval = setInterval(() => { runChecklistTick().catch(() => {}); }, intervalMs);
  pollingInterval.unref?.();
  log(`[setup-checklist] polling started — interval ${intervalMs}ms`);
}

/** Stop the polling loop. */
export function stopPolling() {
  if (pollingInterval) clearInterval(pollingInterval);
  pollingInterval = null;
}

/**
 * Switch the polling cadence. Called by the Apollo arc (Phase S.4) when it
 * becomes active on an auto-detectable step (3s) or goes idle (60s).
 * Exported for S.4 — intentionally not wired to anything in this phase.
 */
export function setArcActive(active) {
  startPolling(active ? 3_000 : 60_000);
}

/** Current polling interval in ms (diagnostic helper). */
export function getPollIntervalMs() {
  return pollingInterval ? currentPollMs : 0;
}

// ── GET-response shape ──────────────────────────────────────────────────

function toResponseItem(config, id) {
  const it = config?.setupChecklist?.[id] || { complete: false };
  const item = {
    id,
    complete: it.complete === true,
    override: it.override === true,
    skippedByUser: it.skippedByUser === true,
    method: _lastDetected?.[id]?.method || 'auto',
  };
  if (it.completedAt) item.completedAt = it.completedAt;
  return item;
}

/**
 * Build the GET /api/setup-checklist response from a config object.
 * @returns {{foundation:object[], power:object[], foundationComplete:boolean,
 *            allComplete:boolean, nextIncomplete:string|null,
 *            setupArcSkipped:boolean, cardDismissed:boolean, powerTourBannerShown:boolean}}
 */
export function buildChecklistResponse(config) {
  // #3874 — the Setup Checklist is a POST-onboarding surface. Until the user
  // has explicitly completed onboarding (onboardingComplete) or finished first
  // launch (firstLaunchCompleted), suppress it entirely so a fresh install
  // never shows the checklist before/instead of the onboarding flow.
  const onboardingDone =
    config?.onboardingComplete === true || config?.firstLaunchCompleted === true;
  if (!onboardingDone) {
    return {
      suppressed: true,
      foundation: [],
      power: [],
      foundationComplete: false,
      allComplete: false,
      nextIncomplete: null,
      setupArcSkipped: false,
      cardDismissed: false,
      powerTourBannerShown: false,
      agentSetupPending: false,
      setupArcDismissCount: 0,
      apolloMinimizeTooltipShown: false,
    };
  }

  const foundation = FOUNDATION_IDS.map((id) => toResponseItem(config, id));
  const power = POWER_IDS.map((id) => toResponseItem(config, id));
  const foundationComplete = foundation.every((i) => i.complete);
  const allComplete = foundationComplete && power.every((i) => i.complete);
  const nextIncomplete =
    foundation.find((i) => !i.complete)?.id ||
    (foundationComplete ? (power.find((i) => !i.complete)?.id || null) : null) ||
    null;

  return {
    foundation,
    power,
    foundationComplete,
    allComplete,
    nextIncomplete,
    setupArcSkipped: config.setupArcSkipped === true,
    cardDismissed: config.setupChecklistCardDismissed === true,
    powerTourBannerShown: config.powerTourBannerShown === true,
    agentSetupPending: config?.onboarding?.agentSetupPending === true,
    // S.2 — drive the Apollo button attention state + one-time minimize tooltip.
    setupArcDismissCount: typeof config.setupArcDismissCount === 'number' ? config.setupArcDismissCount : 0,
    apolloMinimizeTooltipShown: config.apolloMinimizeTooltipShown === true,
  };
}

/** Public: current merged checklist state (no live detection pass). */
export function getChecklistState() {
  return buildChecklistResponse(loadConfig());
}

// ── Manual override / reset ─────────────────────────────────────────────

/**
 * Mark a checklist item complete with override semantics.
 * @returns {{ok:true, state:object} | {error:string}}
 */
export function markComplete(id, override = true, skippedByUser = false) {
  if (!ALL_IDS.includes(id)) {
    return { error: `Unknown checklist item: '${id}'` };
  }
  const config = loadConfig();
  if (!config.setupChecklist || typeof config.setupChecklist !== 'object') {
    config.setupChecklist = defaultChecklist();
  }
  const completedAt = new Date().toISOString();
  config.setupChecklist[id] = {
    complete: true,
    completedAt,
    override: override === true,
    skippedByUser: skippedByUser === true
  };

  let arcSkippedTransitioned = false;
  if (isFoundationComplete(config) && config.setupArcSkipped !== true) {
    config.setupArcSkipped = true;
    arcSkippedTransitioned = true;
  }
  saveConfig(config);

  emitUpdate(id, true, completedAt);
  log(`[setup-checklist] ${id} marked complete (override=${override === true}, skippedByUser=${skippedByUser === true})`);
  if (arcSkippedTransitioned) {
    if (pollingInterval) stopPolling();
    log('[setup-checklist] Foundation complete — setup arc skipped');
  }
  return { ok: true, state: buildChecklistResponse(config) };
}

/**
 * Sets the card dismissed state.
 */
export function dismissCard(dismissed = true) {
  const config = loadConfig();
  config.setupChecklistCardDismissed = dismissed === true;
  saveConfig(config);
  log(`[setup-checklist] cardDismissed set to ${config.setupChecklistCardDismissed}`);
  return { ok: true, state: buildChecklistResponse(config) };
}

/**
 * Sets the power tour banner shown state.
 */
export function dismissPowerTour(shown = true) {
  const config = loadConfig();
  config.powerTourBannerShown = shown === true;
  saveConfig(config);
  log(`[setup-checklist] powerTourBannerShown set to ${config.powerTourBannerShown}`);
  return { ok: true, state: buildChecklistResponse(config) };
}

/**
 * Record one Apollo dismissal — the user closing the Apollo window. Increments
 * config.setupArcDismissCount only while the Foundation is still incomplete;
 * once Foundation is done, dismissals no longer count toward the attention cap.
 * S.2 — at 3+ dismissals the Apollo button stops pulsing for attention.
 * @returns {{ok:true, state:object}}
 */
export function recordArcDismiss() {
  const config = loadConfig();
  if (!isFoundationComplete(config)) {
    const current = typeof config.setupArcDismissCount === 'number' ? config.setupArcDismissCount : 0;
    config.setupArcDismissCount = current + 1;
    saveConfig(config);
    log(`[setup-checklist] setupArcDismissCount incremented to ${config.setupArcDismissCount}`);
  }
  return { ok: true, state: buildChecklistResponse(config) };
}

/**
 * Mark the one-time Apollo minimize-to-button tooltip as shown so it never
 * appears again. S.2. Idempotent — a no-op once the flag is already set.
 * @returns {{ok:true, state:object}}
 */
export function markMinimizeTooltipShown() {
  const config = loadConfig();
  if (config.apolloMinimizeTooltipShown !== true) {
    config.apolloMinimizeTooltipShown = true;
    saveConfig(config);
    log('[setup-checklist] apolloMinimizeTooltipShown set to true');
  }
  return { ok: true, state: buildChecklistResponse(config) };
}

/**
 * Reset every checklist item to incomplete and restart polling.
 * Confirmation/force gating is enforced by the route handler.
 * @returns {object} the reset checklist state.
 */
export function resetChecklist() {
  const config = loadConfig();
  config.setupChecklist = defaultChecklist();
  config.setupArcSkipped = false;
  saveConfig(config);
  _lastDetected = null;
  emitUpdate('all');
  startPolling(60_000);
  log('[setup-checklist] checklist reset — all items cleared');
  return buildChecklistResponse(config);
}

// ── First MCP tool call timestamp ───────────────────────────────────────

/**
 * Record the first Individual-MCP tool call (config.mcp_first_call_at).
 * Idempotent — never overwrites an existing timestamp. Never throws.
 * @returns {boolean} true if this call wrote the timestamp.
 */
export function recordMcpFirstCall() {
  try {
    const config = loadConfig();
    if (config.mcp_first_call_at) return false;
    config.mcp_first_call_at = new Date().toISOString();
    saveConfig(config);
    log('[setup-checklist] First MCP tool call recorded');
    return true;
  } catch (err) {
    log(`[setup-checklist] recordMcpFirstCall failed: ${err.message}`);
    return false;
  }
}

// ── Init + startup sequence ─────────────────────────────────────────────

/**
 * Wire runtime dependencies. Must be called once before runStartupChecklist().
 * @param {{ broadcast: Function, vaultAccess: {getSecret:Function, listSecrets:Function} }} deps
 */
export function initSetupChecklist(deps) {
  _deps = {
    broadcast: deps?.broadcast || null,
    vaultAccess: deps?.vaultAccess || {},
  };
}

/**
 * Startup sequence — runs the config-schema merge, then a single startup tick
 * (which IS the backfill — same code path as a polling tick), then either
 * skips polling (Foundation already complete) or starts the 60s loop.
 */
export async function runStartupChecklist() {
  // 1. Non-destructively merge the S.1 schema into config.json.
  try {
    const config = loadConfig();
    const { changed } = mergeSetupChecklistDefaults(config);
    if (changed) {
      saveConfig(config);
      log('[setup-checklist] config schema merged (setupChecklist + flags)');
    }
  } catch (err) {
    log(`[setup-checklist] config schema merge failed: ${err.message}`);
  }

  // 2. Startup tick = backfill.
  const result = await runChecklistTick({ startup: true });

  // 3/4. Skip polling if Foundation is complete, otherwise start the 60s loop.
  let foundationComplete = false;
  try { foundationComplete = isFoundationComplete(loadConfig()); } catch { /* ignore */ }
  if (foundationComplete) {
    stopPolling();
    // runChecklistTick already logged the skip on the transition; only log
    // here when Foundation was already complete from a prior run.
    if (!result.arcSkippedTransitioned) {
      log('[setup-checklist] Foundation complete — setup arc skipped');
    }
  } else {
    startPolling(60_000);
  }
}
