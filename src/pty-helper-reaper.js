// Reaping policy for PTY helper processes.
//
// Two entry points, both driven by the spawn-time bookkeeping in
// pty-helper-registry.js:
//
//   reapOwnedPtyHelpers  — teardown/reconnect. Kills exactly the helpers the
//                          named owner recorded at spawn time.
//   reapOrphanPtyHelpers — periodic sweep. Kills helpers whose owning session
//                          is verifiably gone.
//
// Safety rails, in the order they are enforced:
//
//   * Nothing is ever selected by image name, command line, or "looks like a
//     helper". The only input is the registry, which is only ever written at the
//     moment Orbit forked the process.
//   * A helper whose conpty payload is still alive is NEVER killed. "Alive" here
//     means the identity authority returned LIVE_SAME_PROCESS for that payload;
//     an UNKNOWN answer counts as alive, so a probe failure preserves the helper.
//   * Before any kill, the helper's own pid is re-verified against the start-time
//     identity captured at fork. PID_REUSED means the pid now belongs to somebody
//     else: the record is dropped and NOTHING is killed.
//   * Every pass is bounded, and a pass over an empty registry does no work at
//     all — no process enumeration, no identity probes, no log lines.
//
// This is deliberately separate from the 45-minute liveness/stall machinery.
// That subsystem decides whether an AGENT has stopped making progress; this one
// only decides whether a HELPER still has anything to serve. Nothing here reads
// or writes queue state, run clocks, or liveness deadlines.

import { PROCESS_IDENTITY_RESULTS } from './process-identity-authority.js';
import { PTY_HELPER_MIN_ORPHAN_AGE_MS } from './pty-helper-registry.js';

export const PTY_HELPER_REAP_INTERVAL_MS = 5 * 60_000;
export const PTY_HELPER_REAP_LIMIT = 8;

const noopLog = () => {};

/**
 * Resolve whether a recorded payload is still running.
 * UNKNOWN is treated as ALIVE — an unreadable process is not evidence of death.
 */
async function payloadStillLive(verifyIdentity, payload) {
  const result = await verifyIdentity({ pid: payload.pid, expectedStartedAt: payload.identity });
  if (result === PROCESS_IDENTITY_RESULTS.DEAD) return false;
  if (result === PROCESS_IDENTITY_RESULTS.PID_REUSED) return false;
  // LIVE_SAME_PROCESS, UNKNOWN, or a payload with no recorded identity: preserve.
  return true;
}

/**
 * Kill every helper the named owner recorded at spawn time, and nothing else.
 * Used by session teardown and by reconnect, where the old session's helpers must
 * go before the replacement is forked.
 *
 * @returns {Promise<{owner:string, killed:Array, refused:Array}>}
 */
export async function reapOwnedPtyHelpers({
  registry,
  ownerKey,
  verifyIdentity,
  killHelper,
  reason = 'session-teardown',
  log = noopLog,
} = {}) {
  const summary = { owner: String(ownerKey || ''), killed: [], refused: [] };
  if (!registry || !ownerKey || typeof killHelper !== 'function') return summary;
  if (!registry.size()) return summary;

  const owned = registry.selectOwnedByOwner(ownerKey);
  for (const record of owned) {
    // Teardown owns its own helper unconditionally, but the pid still has to be
    // proven to be the process Orbit forked. Without an identity we cannot rule
    // out reuse, so we forget the record rather than fire at an unverified pid.
    if (!record.helperIdentity) {
      registry.release(record.helperPid);
      summary.refused.push({ ...record, refusedBecause: 'helper-identity-unknown' });
      log(`[pty-helper-reaper] refused teardown kill helper=${record.helperPid} label=${record.label} owner=${record.ownerKey} reason=helper-identity-unknown`);
      continue;
    }
    const verdict = typeof verifyIdentity === 'function'
      ? await verifyIdentity({ pid: record.helperPid, expectedStartedAt: record.helperIdentity })
      : PROCESS_IDENTITY_RESULTS.UNKNOWN;
    if (verdict !== PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS) {
      registry.release(record.helperPid);
      summary.refused.push({ ...record, refusedBecause: `identity-${verdict}` });
      log(`[pty-helper-reaper] no teardown kill helper=${record.helperPid} label=${record.label} owner=${record.ownerKey} identity=${verdict}`);
      continue;
    }
    const killed = await killHelper({ record, reason });
    registry.release(record.helperPid);
    summary.killed.push({ ...record, killResult: killed === undefined ? true : killed });
    log(`[pty-helper-reaper] reaped helper=${record.helperPid} kind=${record.kind} label=${record.label} owner=${record.ownerKey} reason=${reason} payloads=${record.payloads.length}`);
  }
  return summary;
}

/**
 * Periodic orphan sweep. Bounded per pass, no-op on an empty registry.
 *
 * @returns {Promise<{scanned:number, killed:Array, refused:Array, dropped:Array}>}
 */
export async function reapOrphanPtyHelpers({
  registry,
  verifyIdentity,
  killHelper,
  nowMs = Date.now(),
  minAgeMs = PTY_HELPER_MIN_ORPHAN_AGE_MS,
  limit = PTY_HELPER_REAP_LIMIT,
  reason = 'orphaned-pty-helper',
  log = noopLog,
} = {}) {
  const summary = { scanned: 0, killed: [], refused: [], dropped: [] };
  // No-op on empty bookkeeping: nothing enumerated, nothing probed, nothing logged.
  if (!registry || !registry.size()) return summary;
  if (typeof verifyIdentity !== 'function' || typeof killHelper !== 'function') return summary;

  const candidates = registry.selectOrphanCandidates({ nowMs, minAgeMs, limit });
  for (const record of candidates) {
    summary.scanned += 1;

    // 1. Never kill a helper that still has work: any payload that is not
    //    provably gone keeps the helper.
    let livePayload = null;
    for (const payload of record.payloads) {
      // eslint-disable-next-line no-await-in-loop
      if (await payloadStillLive(verifyIdentity, payload)) { livePayload = payload; break; }
    }
    if (livePayload) {
      summary.refused.push({ ...record, refusedBecause: 'payload-still-live', livePayloadPid: livePayload.pid });
      log(`[pty-helper-reaper] kept helper=${record.helperPid} label=${record.label} owner=${record.ownerKey} reason=payload-still-live payload=${livePayload.pid}`);
      continue;
    }

    // 2. Re-verify the helper pid itself against the identity captured at fork.
    const verdict = await verifyIdentity({ pid: record.helperPid, expectedStartedAt: record.helperIdentity });
    if (verdict === PROCESS_IDENTITY_RESULTS.PID_REUSED) {
      // The pid now belongs to an unrelated process. Forget it; kill nothing.
      registry.release(record.helperPid);
      summary.refused.push({ ...record, refusedBecause: 'pid-reused' });
      log(`[pty-helper-reaper] REFUSED helper=${record.helperPid} label=${record.label} owner=${record.ownerKey} reason=pid-reused (pid now belongs to another process)`);
      continue;
    }
    if (verdict === PROCESS_IDENTITY_RESULTS.DEAD) {
      registry.release(record.helperPid);
      summary.dropped.push({ ...record, droppedBecause: 'already-exited' });
      continue;
    }
    if (verdict !== PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS) {
      // UNKNOWN: keep the record and retry on a later pass rather than guess.
      summary.refused.push({ ...record, refusedBecause: `identity-${verdict}` });
      log(`[pty-helper-reaper] deferred helper=${record.helperPid} label=${record.label} owner=${record.ownerKey} identity=${verdict}`);
      continue;
    }

    const killed = await killHelper({ record, reason });
    registry.release(record.helperPid);
    summary.killed.push({ ...record, killResult: killed === undefined ? true : killed });
    log(`[pty-helper-reaper] reaped orphan helper=${record.helperPid} kind=${record.kind} label=${record.label} owner=${record.ownerKey} superseded=${record.superseded} servedPayloads=${record.hadPayload} ageMs=${nowMs - record.recordedAtMs} reason=${reason}`);
  }
  return summary;
}
