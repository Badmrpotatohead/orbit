// ============================================================
// Orbit — Multi-Node Identity (Phase B)
// ============================================================
// Each Orbit machine is a first-class working node. Account-scoped registries
// have explicit arbiters: prompt numbers come from authority-issued blocks and
// each project is worked through one confirmed (or offline provisional) lease.
// This module only owns the stable per-machine identity that keys those leases,
// relay routing, per-node API keys, and per-node tunnel subdomains.
//
// See context/multi-node-relay-alpha-scope.md for the full topology.
//
// Vault keys (lowercase, hyphenated — consistent with `sivants-api-key`):
//   sivants-node-id                  — stable per-machine UUID v4
//   sivants-node-label               — human label for this node
//   sivants-node-key-provisioned-for — node ID the current API key was cut for
//   sivants-node-provisioning-error  — { error, timestamp } JSON, last failure
//
// SINGLE WRITE SITE: `sivants-node-id` is written ONLY by ensureSivantsNodeId().
// No other code path may write it. Generation is wrapped in a startup file
// lock (acquireInitLock/releaseInitLock) so two Orbit processes on the same
// machine cannot race the generation branch — the same class of bug as the
// prior vault-corruption incidents.

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { orbitDir } from './paths.js';
import { getSecret, isVaultInitialized } from './vault.js';
import { isPidAlive } from './pid-utils.js';
import { log } from './logger.js';

// ── Vault key names ──────────────────────────────────────────
export const NODE_ID_VAULT_KEY                  = 'sivants-node-id';
export const NODE_LABEL_VAULT_KEY               = 'sivants-node-label';
export const NODE_KEY_PROVISIONED_FOR_VAULT_KEY = 'sivants-node-key-provisioned-for';
export const NODE_PROVISIONING_ERROR_VAULT_KEY  = 'sivants-node-provisioning-error';

// ── Startup init lock ────────────────────────────────────────
// Lives directly in the Orbit user-data dir alongside vault.json.
const INIT_LOCK_PATH  = join(orbitDir, 'sivants-init.lock');
const LOCK_TIMEOUT_MS = 5000;
const LOCK_POLL_MS    = 100;

// ── In-process node-ID cache ─────────────────────────────────
let _cachedNodeId = null;

// Plain-file fallback so the node ID survives vault wipes (dev fresh-start,
// or any scenario where the vault is reset but the machine is the same).
// Node ID is not a secret — it's a stable per-machine identifier.
const NODE_ID_FILE = join(orbitDir, 'node_id');

function _readNodeIdFile() {
  try {
    if (existsSync(NODE_ID_FILE)) {
      const v = readFileSync(NODE_ID_FILE, 'utf8').trim();
      if (v) return v;
    }
  } catch { /* unreadable — ignore */ }
  return null;
}

function _writeNodeIdFile(id) {
  try { writeFileSync(NODE_ID_FILE, id, 'utf8'); } catch { /* non-fatal */ }
}

/**
 * Return this machine's stable node ID. Cached after first read so B.2/B.3
 * never re-hit the vault. Falls back to a plain file at ~/.orbit/node_id so
 * the ID survives vault wipes. Returns null only on a genuinely fresh machine.
 * @returns {string|null}
 */
export function getSivantsNodeId() {
  if (_cachedNodeId) return _cachedNodeId;
  try {
    if (isVaultInitialized()) {
      const stored = getSecret(NODE_ID_VAULT_KEY);
      if (stored && String(stored).trim()) {
        _cachedNodeId = String(stored).trim();
        return _cachedNodeId;
      }
    }
  } catch {
    /* vault unreadable — fall through */
  }
  // Vault miss — try the plain-file fallback (survives vault wipes).
  const fromFile = _readNodeIdFile();
  if (fromFile) {
    _cachedNodeId = fromFile;
    return _cachedNodeId;
  }
  return null;
}

/**
 * Stable provisioning label for /api-keys POSTs, e.g. "Orbit-Chris-PC".
 * MUST be deterministic per machine (no timestamps, no random suffix): the
 * server upserts api_keys ON CONFLICT (account_id, label) and nodes
 * ON CONFLICT (account_id, name), so a unique-per-POST label mints a brand-new
 * key+node row on every fresh install and exhausts the 5-node account cap.
 * hostname() is stable across reinstalls on one machine and distinct across
 * machines, so re-provisioning reuses the same row while other machines still
 * get their own. Every provisioning POST must use THIS helper for its label.
 * @returns {string}
 */
export function nodeProvisionLabel() {
  let host = 'unknown-host';
  try {
    const h = os.hostname();
    if (h) host = h;
  } catch { /* sandboxed environment — keep default */ }
  return `Orbit-${host}`;
}

/**
 * Build this node's human-readable label, e.g. "chris@Chris-Mac (darwin)".
 * @returns {string}
 */
export function buildNodeLabel() {
  let username = 'orbit';
  try {
    const info = os.userInfo();
    if (info && info.username) username = info.username;
  } catch { /* sandboxed environment — keep default */ }
  let host = 'unknown-host';
  try {
    const h = os.hostname();
    if (h) host = h;
  } catch { /* keep default */ }
  return `${username}@${host} (${process.platform})`;
}

/**
 * Phase B.1 — generate and persist the stable per-machine node ID.
 * MUST be called between acquireInitLock() and releaseInitLock().
 * This is the ONLY code path permitted to write `sivants-node-id`.
 *
 * If a node ID already exists it is reused verbatim — never regenerated,
 * never re-written.
 *
 * @param {{ vaultSet: (service:string, value:string) => Promise<any>|any }} deps
 *   vaultSet — process-appropriate vault writer. The Electron main process
 *   proxies writes to the server child; the server process writes directly.
 * @returns {Promise<{ nodeId: string, generated: boolean }>}
 */
export async function ensureSivantsNodeId({ vaultSet }) {
  if (typeof vaultSet !== 'function') {
    throw new Error('ensureSivantsNodeId: vaultSet writer is required');
  }
  const existing = getSivantsNodeId();
  if (existing) {
    // Backfill the plain file if it doesn't exist yet (first boot after upgrade).
    if (!existsSync(NODE_ID_FILE)) _writeNodeIdFile(existing);
    return { nodeId: existing, generated: false };
  }
  const nodeId = randomUUID();
  await vaultSet(NODE_ID_VAULT_KEY, nodeId);
  _writeNodeIdFile(nodeId);
  _cachedNodeId = nodeId;
  log(`[multi-node] Generated new node ID: ${nodeId}`);
  return { nodeId, generated: true };
}

// ── File lock ────────────────────────────────────────────────

/**
 * Acquire the single-flight startup lock. Wraps the B.1 -> B.2 -> B.3 init
 * sequence so two Orbit processes on the same machine cannot race the
 * node-ID generation branch.
 *
 * Never blocks sign-in indefinitely: after LOCK_TIMEOUT_MS it force-claims
 * and proceeds. Stale locks (holder PID dead, or PID unreadable) are
 * reclaimed immediately. Re-entrant within the same process.
 *
 * @returns {Promise<boolean>} true when the lock was cleanly acquired.
 */
export async function acquireInitLock() {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (existsSync(INIT_LOCK_PATH)) {
      let holderPid = NaN;
      try { holderPid = parseInt(readFileSync(INIT_LOCK_PATH, 'utf8').trim(), 10); }
      catch { /* unreadable lock file — treat as stale below */ }
      if (holderPid === process.pid) return true; // re-entrant — we already hold it
      if (!Number.isInteger(holderPid) || !isPidAlive(holderPid)) {
        log(`[multi-node] Reclaiming stale init lock (holder pid=${holderPid})`);
        try { unlinkSync(INIT_LOCK_PATH); } catch { /* another process won the reclaim */ }
      } else {
        // A live process holds the lock — wait and retry.
        await _sleep(LOCK_POLL_MS);
        continue;
      }
    }
    try {
      // `wx` makes this an atomic create-or-fail — the real race guard.
      writeFileSync(INIT_LOCK_PATH, String(process.pid), { flag: 'wx' });
      return true;
    } catch (err) {
      if (err && err.code === 'EEXIST') { await _sleep(LOCK_POLL_MS); continue; }
      // Any other filesystem error — proceed unlocked rather than block sign-in.
      log(`[multi-node] Init lock write failed (${err && err.message}) — proceeding unlocked`);
      return false;
    }
  }
  // Timed out waiting on a live holder — proceed anyway; sign-in must not hang.
  log('[multi-node] Init lock wait timed out after 5s — proceeding');
  try { writeFileSync(INIT_LOCK_PATH, String(process.pid)); } catch { /* best-effort */ }
  return false;
}

/**
 * Release the startup lock. Only removes the lock file when this process
 * owns it (or the file is unreadable / stale) so a slow process cannot
 * delete a lock another process has since claimed.
 */
export function releaseInitLock() {
  try {
    if (!existsSync(INIT_LOCK_PATH)) return;
    let holderPid = NaN;
    try { holderPid = parseInt(readFileSync(INIT_LOCK_PATH, 'utf8').trim(), 10); }
    catch { /* unreadable — safe to clear */ }
    if (holderPid === process.pid || !Number.isInteger(holderPid)) {
      unlinkSync(INIT_LOCK_PATH);
    }
  } catch (err) {
    log(`[multi-node] Init lock release failed (${err && err.message})`);
  }
}

function _sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
