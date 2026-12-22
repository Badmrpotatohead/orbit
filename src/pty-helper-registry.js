import { mkdirSync, readFileSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { orbitDir } from './paths.js';

// PTY helper process bookkeeping.
//
// Every PTY Orbit opens is served by a HELPER process that is not the agent:
//
//   agent sessions  →  one detached `agent-pty-broker-child.js` node process,
//                      shared across sessions, which owns every agent conpty
//   probe sessions  →  one fresh `probe-pty-worker-child.js` node process per
//                      quota/status probe call, which owns exactly one conpty
//
// On Windows each conpty additionally launches a console host
// (conhost.exe / OpenConsole.exe) as a CHILD OF THE HELPER. There is no way to
// address a console host except through its parent, so this registry tracks the
// helper and lets the killer reap the console host as part of the helper's tree.
// Matching console hosts by image name is exactly the mechanism this module
// exists to replace: a name match cannot tell Orbit's console host from the
// user's, and PID reuse makes a bare pid unsafe to kill.
//
// Endurance run 9 measured 85 distinct helper pids cycling through a ~10-13
// concurrent population in 30 minutes with only 3 constant agents. The helpers
// escape at three points (see the reaper for the kill policy):
//
//   1. A probe worker only exits when its conpty payload's `onExit` fires, when
//      the caller calls proxy.kill(), or when the parent disconnects. Server
//      teardown goes through killProcessTree(PAYLOAD pid) instead, so a payload
//      whose exit notification is lost leaves the node helper and its console
//      host resident, and the next poll forks another one.
//   2. The agent broker is spawned `detached`, and its child only exits when
//      `ptys.size === 0`. A broker that loses IPC while holding a pty survives
//      forever, and the client's next `ensureWorker()` forks a replacement.
//   3. Electron's desktop terminal re-created a tabId over the top of a live
//      session without killing the previous pty.
//
// This module is pure bookkeeping and pure selection. It never kills anything
// and never inspects a process; the reaper does both, through injected
// verifiers, so the identity authority stays the only thing allowed to say a
// pid is who Orbit thinks it is.

export const PTY_HELPER_KINDS = Object.freeze({
  AGENT_BROKER: 'agent-pty-broker',
  PROBE_WORKER: 'probe-pty-worker',
});

// A helper younger than this is never an orphan candidate, whatever its payload
// bookkeeping says. The fork → node boot → `require('node-pty')` → conpty spawn
// path legitimately runs with zero payloads recorded, and the agent broker's own
// spawn timeout is 30s. Nothing racing that window can be proven dead.
export const PTY_HELPER_MIN_ORPHAN_AGE_MS = 120_000;

function positivePid(value) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

/**
 * Parent-child bookkeeping for PTY helper processes.
 *
 * Records are keyed by helper pid. A record is only ever created at the moment
 * Orbit itself forked the helper, so every entry is something Orbit owns by
 * construction — the registry can never be populated by enumeration.
 */
export function createPtyHelperRegistry({ now = () => Date.now() } = {}) {
  const records = new Map();

  const snapshot = (record) => Object.freeze({
    helperPid: record.helperPid,
    pipePath: record.pipePath || null,
    generation: record.generation || null,
    helperIdentity: record.helperIdentity,
    kind: record.kind,
    label: record.label,
    ownerKey: record.ownerKey,
    reapWhenPayloadsGone: record.reapWhenPayloadsGone,
    superseded: record.superseded,
    hadPayload: record.hadPayload,
    payloads: [...record.payloads.entries()].map(([pid, identity]) => ({ pid, identity })),
    recordedAtMs: record.recordedAtMs,
    supersededAtMs: record.supersededAtMs,
  });

  return Object.freeze({
    /**
     * Record a helper Orbit just forked.
     * @param {object} spec
     * @param {number} spec.helperPid          pid of the node helper process
     * @param {string} spec.kind               one of PTY_HELPER_KINDS
     * @param {string} spec.ownerKey           stable id of the owning session
     * @param {string} [spec.label]            operator-facing label
     * @param {boolean} [spec.reapWhenPayloadsGone]
     *        true for single-payload helpers (probe workers): once the helper has
     *        served a payload and that payload is verifiably gone, the helper has
     *        nothing left to do. false for the shared broker, which idles legitimately
     *        between agent sessions and is only reapable once explicitly superseded.
     */
    record({ helperPid, kind, ownerKey, label = '', reapWhenPayloadsGone = false, pipePath = null, generation = null } = {}) {
      const pid = positivePid(helperPid);
      if (!pid || !kind || !ownerKey) return null;
      const record = {
        helperPid: pid,
        pipePath, generation,
        helperIdentity: null,
        kind: String(kind),
        label: String(label || kind),
        ownerKey: String(ownerKey),
        reapWhenPayloadsGone: reapWhenPayloadsGone === true,
        superseded: false,
        hadPayload: false,
        payloads: new Map(),
        recordedAtMs: now(),
        supersededAtMs: null,
      };
      records.set(pid, record);
      return snapshot(record);
    },

    /**
     * Attach the helper's start-time identity, resolved asynchronously after the
     * fork. A record with no identity is NEVER reaped: without a start time there
     * is no way to rule out PID reuse.
     */
    attachHelperIdentity(helperPid, helperIdentity) {
      const record = records.get(positivePid(helperPid));
      if (!record) return false;
      const identity = helperIdentity == null ? null : String(helperIdentity);
      if (!identity) return false;
      record.helperIdentity = identity;
      return true;
    },

    /** Record a conpty payload this helper is serving. */
    addPayload(helperPid, payloadPid, payloadIdentity = null) {
      const record = records.get(positivePid(helperPid));
      const pid = positivePid(payloadPid);
      if (!record || !pid) return false;
      record.payloads.set(pid, payloadIdentity == null ? null : String(payloadIdentity));
      record.hadPayload = true;
      return true;
    },

    /** Attach a payload's start-time identity once it is known. */
    attachPayloadIdentity(helperPid, payloadPid, payloadIdentity) {
      const record = records.get(positivePid(helperPid));
      const pid = positivePid(payloadPid);
      if (!record || !pid || !record.payloads.has(pid)) return false;
      record.payloads.set(pid, payloadIdentity == null ? null : String(payloadIdentity));
      return true;
    },

    /** A payload Orbit OBSERVED exit. Removes it from the helper's live set. */
    removePayload(helperPid, payloadPid) {
      const record = records.get(positivePid(helperPid));
      const pid = positivePid(payloadPid);
      if (!record || !pid) return false;
      return record.payloads.delete(pid);
    },

    /**
     * Mark a helper as no longer current — a superseded broker generation, or a
     * probe worker whose owner has finished with it. Supersession alone does not
     * authorize a kill; the reaper still requires no live payload and an identity
     * match.
     */
    supersede(helperPid, reason = '') {
      const record = records.get(positivePid(helperPid));
      if (!record) return null;
      if (!record.superseded) {
        record.superseded = true;
        record.supersededAtMs = now();
        record.supersedeReason = String(reason || '');
      }
      return snapshot(record);
    },

    /**
     * Drop a helper from bookkeeping — used when Orbit OBSERVED the helper exit,
     * or after the reaper has acted on it. Returns the record it dropped so the
     * caller can log what it forgot.
     */
    release(helperPid) {
      const pid = positivePid(helperPid);
      const record = records.get(pid);
      if (!record) return null;
      records.delete(pid);
      return snapshot(record);
    },

    /**
     * Teardown selection: every helper this owner recorded, and NOTHING else.
     * The owner key comes from the spawn-time record, so a teardown can only ever
     * reach helpers it forked itself — never a sibling session's, and never
     * something merely matching a name.
     */
    selectOwnedByOwner(ownerKey) {
      const key = String(ownerKey || '');
      if (!key) return [];
      return [...records.values()].filter(record => record.ownerKey === key).map(snapshot);
    },

    /**
     * Orphan CANDIDATES — helpers whose owning session should no longer exist.
     * This is a candidate list, not a kill list: the reaper still has to verify
     * every payload is gone and that the helper pid is still the process Orbit
     * forked. Candidacy requires ALL of:
     *   - the helper is old enough that a slow spawn cannot be mistaken for a leak
     *   - a recorded start-time identity, so PID reuse is decidable at all
     *   - either explicit supersession, or a single-payload helper that has
     *     already served a payload
     */
    selectOrphanCandidates({ nowMs = now(), minAgeMs = PTY_HELPER_MIN_ORPHAN_AGE_MS, limit = 8 } = {}) {
      if (!records.size) return [];
      const age = Number.isFinite(Number(minAgeMs)) && Number(minAgeMs) >= 0
        ? Number(minAgeMs)
        : PTY_HELPER_MIN_ORPHAN_AGE_MS;
      const cap = Number.isSafeInteger(Number(limit)) && Number(limit) > 0 ? Number(limit) : 8;
      const candidates = [];
      for (const record of records.values()) {
        if (candidates.length >= cap) break;
        if (nowMs - record.recordedAtMs < age) continue;
        if (!record.helperIdentity) continue;
        if (!record.superseded && !(record.reapWhenPayloadsGone && record.hadPayload)) continue;
        candidates.push(snapshot(record));
      }
      return candidates;
    },

    get(helperPid) {
      const record = records.get(positivePid(helperPid));
      return record ? snapshot(record) : null;
    },
    size() { return records.size; },
    list() { return [...records.values()].map(snapshot); },
    clear() { records.clear(); },
  });
}

/** Process-wide registry. Empty until Orbit actually forks a helper. */
export const ptyHelperRegistry = createPtyHelperRegistry();

// One file per generation avoids competing server instances overwriting a list.
// These records extend the helper registry's spawn-time authority across boots.
export function runnerRegistryDirectory(root = orbitDir) { return join(root, 'runner-generations'); }
export function readRunnerGenerations(root = orbitDir) {
  const directory = runnerRegistryDirectory(root);
  try {
    return readdirSync(directory).filter(name => /^\d+\.json$/.test(name)).flatMap(name => {
      try { return [JSON.parse(readFileSync(join(directory, name), 'utf8'))]; } catch { return []; }
    });
  } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
export function recordRunnerGeneration(record, root = orbitDir) {
  const directory = runnerRegistryDirectory(root);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, `${record.generation}.json`), JSON.stringify(record), { mode: 0o600, flag: 'wx' });
}
export function releaseRunnerGeneration(generation, root = orbitDir) {
  try { unlinkSync(join(runnerRegistryDirectory(root), `${generation}.json`)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
