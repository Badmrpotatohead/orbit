import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { isPidAlive } from './pid-utils.js';
import { orbitDir } from './paths.js';

export const RELAY_OWNERSHIP_ERROR_CODE = 'RELAY_OWNERSHIP_CONFLICT';
export const DEFAULT_SUBDOMAIN_TAKEN_BACKOFF_STEPS = 3;

function normalized(value) {
  return String(value || '').trim().toLowerCase();
}

function lockIdentity(accountId, nodeId) {
  return `${normalized(accountId) || 'unknown-account'}:${normalized(nodeId)}`;
}

function lockName(accountId, nodeId) {
  const digest = createHash('sha256').update(lockIdentity(accountId, nodeId)).digest('hex').slice(0, 24);
  return `relay-owner-${digest}.lock`;
}

function parseRecord(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function verifyPersistedTunnelIdentity(tunnel, { accountId, nodeId } = {}) {
  const subdomain = normalized(tunnel?.subdomain);
  const currentNodeId = normalized(nodeId);
  const persistedNodeId = normalized(tunnel?.nodeId || tunnel?.node_id);
  const currentAccountId = normalized(accountId);
  const persistedAccountId = normalized(tunnel?.accountId || tunnel?.account_id);

  if (!subdomain) {
    return { ok: false, code: 'relay_subdomain_missing', message: 'Relay startup blocked: no tunnel subdomain is configured.' };
  }
  if (!currentNodeId) {
    return { ok: false, code: 'relay_node_id_missing', message: 'Relay startup blocked: the current node ID is unavailable.' };
  }
  if (!persistedNodeId) {
    return {
      ok: false,
      code: 'relay_subdomain_owner_unverified',
      message: 'Relay startup blocked: the persisted tunnel subdomain has no node ownership record.',
    };
  }
  if (persistedNodeId !== currentNodeId) {
    return {
      ok: false,
      code: 'relay_subdomain_node_mismatch',
      message: `Relay startup blocked: the persisted tunnel belongs to node ${persistedNodeId}, not ${currentNodeId}.`,
    };
  }
  if (persistedAccountId && currentAccountId && persistedAccountId !== currentAccountId) {
    return {
      ok: false,
      code: 'relay_subdomain_account_mismatch',
      message: 'Relay startup blocked: the persisted tunnel belongs to a different account.',
    };
  }
  return { ok: true, code: 'verified', subdomain, nodeId: currentNodeId, accountId: currentAccountId || persistedAccountId || null };
}

export class RelayOwnershipConflictTracker {
  constructor({ backoffSteps, maxRetries } = {}) {
    // `maxRetries` is accepted for compatibility with older callers, but it
    // now means "steps before the backoff is capped". SUBDOMAIN_TAKEN is a
    // retryable stale-session response and must never become terminal.
    const configuredSteps = backoffSteps ?? maxRetries ?? DEFAULT_SUBDOMAIN_TAKEN_BACKOFF_STEPS;
    if (!Number.isInteger(configuredSteps) || configuredSteps < 1) {
      throw new TypeError('backoffSteps must be a positive integer');
    }
    this.backoffSteps = configuredSteps;
    this.retryCount = 0;
  }

  recordSubdomainTaken() {
    this.retryCount += 1;
    return {
      retryCount: this.retryCount,
      terminal: false,
      backoffCapped: this.retryCount >= this.backoffSteps,
      stepsUntilCapped: Math.max(0, this.backoffSteps - this.retryCount),
    };
  }

  reset() {
    this.retryCount = 0;
  }
}

export function subdomainTakenRetryDelay(retryCount, {
  baseDelayMs = 5_000,
  maxDelayMs = 60_000,
} = {}) {
  const attempt = Math.max(1, Number(retryCount) || 1);
  const safeExponent = Math.min(30, attempt - 1);
  return Math.min(maxDelayMs, baseDelayMs * (2 ** safeExponent));
}

export function relayOwnershipUnavailableError(relay) {
  if (relay?.connected === true && relay?.ownershipState === 'active') return null;
  const ownershipState = String(relay?.ownershipState || 'unowned').trim();
  const detail = relay?.ownershipError?.message || relay?.lastError || 'the relay does not have stable ownership';
  const error = new Error(`Remote build blocked: relay ownership is ${ownershipState} (${detail}).`);
  error.code = 'RELAY_OWNERSHIP_UNAVAILABLE';
  error.ownershipState = ownershipState;
  return error;
}

export class RelayOwnershipLock {
  constructor({
    directory = orbitDir,
    pid = process.pid,
    isPidAliveFn = isPidAlive,
  } = {}) {
    this.directory = directory;
    this.pid = pid;
    this.isPidAliveFn = isPidAliveFn;
    this.current = null;
  }

  acquire({ accountId, nodeId, bootId, subdomain }) {
    const identity = lockIdentity(accountId, nodeId);
    const normalizedBootId = normalized(bootId);
    if (!normalized(nodeId) || !normalizedBootId) {
      return this.#conflict('relay_identity_incomplete', 'Relay ownership requires both a node ID and boot ID.');
    }

    if (this.current) {
      if (this.current.identity === identity && this.current.record.bootId === normalizedBootId) {
        return { ok: true, ownershipState: 'owned', sameProcess: true, record: { ...this.current.record } };
      }
      return this.#conflict('relay_process_already_owns_identity', 'This Orbit process already owns a different relay identity.', this.current.record);
    }

    mkdirSync(this.directory, { recursive: true });
    const path = join(this.directory, lockName(accountId, nodeId));
    const record = {
      version: 1,
      accountId: normalized(accountId) || null,
      nodeId: normalized(nodeId),
      bootId: normalizedBootId,
      pid: this.pid,
      subdomain: normalized(subdomain) || null,
    };

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        writeFileSync(path, JSON.stringify(record), { encoding: 'utf8', flag: 'wx' });
        this.current = { identity, path, record };
        return { ok: true, ownershipState: 'owned', sameProcess: false, record: { ...record } };
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }

      let raw = '';
      try {
        raw = readFileSync(path, 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        return this.#conflict('relay_ownership_unreadable', `Relay ownership record could not be read: ${error?.message || error}`);
      }
      const holder = parseRecord(raw);
      if (!holder || !Number.isInteger(holder.pid)) {
        return this.#conflict('relay_ownership_unknown', 'Relay startup blocked by an unreadable ownership record.');
      }
      if (holder.pid === this.pid && normalized(holder.bootId) === normalizedBootId) {
        this.current = { identity, path, record: holder };
        return { ok: true, ownershipState: 'owned', sameProcess: true, record: { ...holder } };
      }
      if (this.isPidAliveFn(holder.pid)) {
        return this.#conflict(
          RELAY_OWNERSHIP_ERROR_CODE,
          `Relay startup blocked: another Orbit process (PID ${holder.pid}) owns node ${record.nodeId}.`,
          holder,
        );
      }
      try {
        unlinkSync(path);
      } catch (error) {
        if (error?.code !== 'ENOENT') continue;
      }
    }

    return this.#conflict('relay_ownership_race_lost', 'Relay startup blocked: another Orbit process won the ownership race.');
  }

  release() {
    const owned = this.current;
    this.current = null;
    if (!owned) return false;
    try {
      const holder = parseRecord(readFileSync(owned.path, 'utf8'));
      if (holder?.pid !== this.pid || normalized(holder?.bootId) !== normalized(owned.record.bootId)) return false;
      unlinkSync(owned.path);
      return true;
    } catch (error) {
      return error?.code === 'ENOENT';
    }
  }

  diagnostics() {
    return this.current
      ? { ownershipState: 'owned', ...this.current.record }
      : { ownershipState: 'unowned', pid: this.pid };
  }

  #conflict(code, message, holder = null) {
    return {
      ok: false,
      ownershipState: 'external_conflict',
      code,
      message,
      holder: holder ? { ...holder } : null,
    };
  }
}
