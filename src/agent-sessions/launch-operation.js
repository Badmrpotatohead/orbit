// ============================================================
// Orbit — Agent Sessions launch operation
// ============================================================
// Closes audit finding H6: "process start/restart reconciliation absent."
//
// THE ORDERING THAT MATTERS. The reservation is durably committed BEFORE any child
// process exists. That single fact is what lets startup reconciliation distinguish
// "no child was ever spawned" from "a child may exist and we do not know its pid" —
// a distinction that is impossible to recover after the fact if the first durable
// write happens after the spawn.
//
//   reserved              epoch, grant, workspace identity and an unpredictable
//                         launch token committed. No child exists yet.
//   supervisor_ready      the desktop-local Supervisor process is up and owns the
//                         epoch. Still no child.
//   child_identity_bound  the exact executable, OS handle or pid+creation identity,
//                         and job/process-group identity are committed.
//   pty_bound             the PTY handles are committed.
//   input_enabled         workspace, profile and auth revalidated; the input fence
//                         is open; the first lease may be minted. ONLY NOW may a
//                         human write to the PTY.
//   ended                 the exact owned tree is proved gone.
//   ownership_uncertain   terminal-for-this-epoch. A replacement launch in the same
//                         Session is refused until a human resolves it.
//
// WHY IDENTITY IS DELEGATED. Orbit already has a hardened exact-process authority
// in `process-identity-authority.js` (tier 1: a live OS child handle plus a run
// token, which the OS cannot recycle underneath us; tier 2: pid plus creation
// time) and a single verified termination path in `verified-process-ownership.js`.
// Re-implementing either here would create a second, weaker answer to a question
// that already has a good one, so both are INJECTED. This module owns the durable
// state machine and nothing else.

import { randomUUID } from 'node:crypto';
import { ensureAgentSessionsSchema } from './schema.js';
import { encryptContent } from './content-crypto.js';

export const LAUNCH_STATE_ORDER = Object.freeze([
  'reserved',
  'supervisor_ready',
  'child_identity_bound',
  'pty_bound',
  'input_enabled',
]);

export const LAUNCH_TERMINAL_STATES = Object.freeze(['ended', 'ownership_uncertain']);

export const RECONCILIATION_RESULTS = Object.freeze({
  NO_CHILD: 'no_child',
  LIVE_OWNED: 'exact_live_child_owned',
  DEAD: 'exact_child_dead',
  UNCERTAIN: 'ownership_uncertain',
});

function iso(now = new Date()) {
  return (now instanceof Date ? now : new Date(now)).toISOString();
}

/** Legal forward transitions. Anything else is refused. */
function transitionAllowed(from, to) {
  if (LAUNCH_TERMINAL_STATES.includes(to)) return !LAUNCH_TERMINAL_STATES.includes(from);
  const fromIndex = LAUNCH_STATE_ORDER.indexOf(from);
  const toIndex = LAUNCH_STATE_ORDER.indexOf(to);
  if (fromIndex < 0 || toIndex < 0) return false;
  // Strictly one step forward. Skipping a stage would mean committing an identity
  // that was never actually bound.
  return toIndex === fromIndex + 1;
}

/**
 * Reserve a launch. Must complete before the Supervisor starts, and long before
 * any child exists.
 */
export function reserveLaunch(db, {
  sessionId, epochId, grantId, grantRevision, workspaceIdentityId, workspaceIdentityRevision,
  requestedModel = null, now = new Date(),
} = {}) {
  ensureAgentSessionsSchema(db);
  const launchId = randomUUID();
  // The launch token is unpredictable so a stale or hostile caller cannot claim an
  // in-flight reservation it did not create.
  const launchToken = `alt:${randomUUID()}`;
  db.prepare(`
    INSERT INTO agent_session_launch_operations (
      launch_id, launch_token, session_id, epoch_id, grant_id, grant_revision,
      workspace_identity_id, workspace_identity_rev, state, state_revision, requested_model, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', 0, ?, ?, ?)
  `).run(
    launchId, launchToken, String(sessionId), String(epochId), String(grantId),
    Number(grantRevision) || 1, String(workspaceIdentityId), Number(workspaceIdentityRevision) || 1,
    requestedModel == null || String(requestedModel).trim() === '' ? null : String(requestedModel).trim(),
    iso(now), iso(now),
  );
  return { ok: true, launchId, launchToken, state: 'reserved' };
}

export function readLaunch(db, launchId) {
  ensureAgentSessionsSchema(db);
  return db.prepare('SELECT * FROM agent_session_launch_operations WHERE launch_id = ?')
    .get(String(launchId || '')) || null;
}

/**
 * Advance one stage. Compare-and-set on both the current state and the launch
 * token, so a stale window cannot push a reservation forward.
 */
export function advanceLaunch(db, {
  launchId, launchToken, from, to, fields = {}, contentKey = null, now = new Date(),
} = {}) {
  ensureAgentSessionsSchema(db);
  if (!transitionAllowed(from, to)) {
    return { ok: false, reason: `launch-transition-illegal:${from}->${to}` };
  }

  const assignments = ['state = ?', 'state_revision = state_revision + 1', 'updated_at = ?'];
  const values = [to, iso(now)];

  const columnMap = {
    supervisorInstanceId: 'supervisor_instance_id',
    supervisorPid: 'supervisor_pid',
    childPid: 'child_pid',
    childStartIdentity: 'child_start_identity',
    jobGroupIdentity: 'job_group_identity',
    ptyIdentity: 'pty_identity',
    reconciliationResult: 'reconciliation_result',
  };
  for (const [key, column] of Object.entries(columnMap)) {
    if (fields[key] !== undefined) {
      assignments.push(`${column} = ?`);
      values.push(fields[key] === null ? null : String(fields[key]));
    }
  }
  if (fields.executablePath !== undefined && contentKey) {
    assignments.push('executable_path_enc = ?');
    values.push(encryptContent(contentKey, String(fields.executablePath)));
  }

  values.push(String(launchId), String(launchToken), from);
  const info = db.prepare(`
    UPDATE agent_session_launch_operations
       SET ${assignments.join(', ')}
     WHERE launch_id = ? AND launch_token = ? AND state = ?
  `).run(...values);

  if (info.changes !== 1) {
    return { ok: false, reason: 'launch-transition-lost', launch: readLaunch(db, launchId) };
  }
  return { ok: true, state: to, launch: readLaunch(db, launchId) };
}

/**
 * Gate for enabling input.
 *
 * Section 9.3: only `pty_bound` with revalidated workspace, profile and auth state
 * may commit `input_enabled` and mint the first lease. Every one of these is
 * re-checked here rather than trusted from launch time, because minutes can pass
 * between binding a PTY and a human typing.
 */
export function canEnableInput({
  launch, workspaceRevalidation, grantRevoked, authBlocked, fenceOpen,
}) {
  const blockers = [];
  if (!launch) blockers.push('launch-absent');
  else if (launch.state !== 'pty_bound') blockers.push(`launch-state-${launch.state}`);
  if (!workspaceRevalidation?.ok) blockers.push(`workspace-${workspaceRevalidation?.result || 'unknown'}`);
  if (grantRevoked) blockers.push('grant-revoked');
  if (authBlocked) blockers.push('auth-blocked');
  if (!fenceOpen) blockers.push('input-fence-not-open');
  return { ok: blockers.length === 0, blockers };
}

/**
 * Startup reconciliation for one launch operation.
 *
 * Must run before ANY replacement launch, writer, lease or terminal-reply authority
 * starts. Proves exactly one of four outcomes and never guesses.
 *
 * @param {function} verifyIdentity async ({pid, expectedStartedAt, expectedRegistrationToken})
 *        returning one of Orbit's PROCESS_IDENTITY_RESULTS values.
 */
export async function reconcileLaunch(db, launchRow, { verifyIdentity, now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  const launch = launchRow;
  if (!launch) return { ok: false, reason: 'launch-absent' };
  if (LAUNCH_TERMINAL_STATES.includes(launch.state)) {
    return { ok: true, result: launch.reconciliation_result || launch.state, reason: 'already-terminal' };
  }

  // Reserved or supervisor_ready means no child was ever bound. This is the case
  // that only exists because the reservation was committed before the spawn.
  if (launch.state === 'reserved' || launch.state === 'supervisor_ready') {
    markTerminal(db, launch, 'ended', RECONCILIATION_RESULTS.NO_CHILD, now);
    return { ok: true, result: RECONCILIATION_RESULTS.NO_CHILD, reason: 'no-child-was-bound' };
  }

  const pid = Number(launch.child_pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    // A bound state with no usable pid is exactly the ambiguity we refuse to guess.
    markTerminal(db, launch, 'ownership_uncertain', RECONCILIATION_RESULTS.UNCERTAIN, now);
    return { ok: true, result: RECONCILIATION_RESULTS.UNCERTAIN, reason: 'bound-without-pid' };
  }

  let verdict = 'UNKNOWN';
  try {
    verdict = await verifyIdentity({
      pid,
      expectedStartedAt: launch.child_start_identity || null,
      expectedRegistrationToken: launch.launch_token,
    });
  } catch {
    // A failed probe is not evidence of absence. Fail closed.
    verdict = 'UNKNOWN';
  }

  if (verdict === 'DEAD') {
    markTerminal(db, launch, 'ended', RECONCILIATION_RESULTS.DEAD, now);
    return { ok: true, result: RECONCILIATION_RESULTS.DEAD, reason: 'exact-child-proved-dead' };
  }
  if (verdict === 'LIVE_SAME_PROCESS') {
    // The exact child is alive. Whether it may be reattached depends on whether its
    // ORIGINAL Supervisor is still alive; that is the input fence's decision, not
    // this one. The launch row stays non-terminal so the Session can present it.
    return { ok: true, result: RECONCILIATION_RESULTS.LIVE_OWNED, reason: 'exact-child-live' };
  }

  // PID_REUSED or UNKNOWN. Never signal, never adopt, never reuse the reservation.
  markTerminal(db, launch, 'ownership_uncertain', RECONCILIATION_RESULTS.UNCERTAIN, now);
  return { ok: true, result: RECONCILIATION_RESULTS.UNCERTAIN, reason: `identity-${verdict}` };
}

function markTerminal(db, launch, state, result, now) {
  db.prepare(`
    UPDATE agent_session_launch_operations
       SET state = ?, reconciliation_result = ?, reconciled_at = ?, updated_at = ?,
           state_revision = state_revision + 1
     WHERE launch_id = ? AND state = ?
  `).run(state, result, iso(now), iso(now), launch.launch_id, launch.state);
}

/**
 * Every launch operation that is not terminal. Startup must resolve all of these
 * before a replacement epoch may begin in the same Session.
 */
export function unresolvedLaunches(db, { sessionId = null } = {}) {
  ensureAgentSessionsSchema(db);
  const sql = `
    SELECT * FROM agent_session_launch_operations
     WHERE state NOT IN ('ended', 'ownership_uncertain')
       ${sessionId ? 'AND session_id = ?' : ''}
     ORDER BY created_at
  `;
  return sessionId ? db.prepare(sql).all(String(sessionId)) : db.prepare(sql).all();
}

/**
 * May a replacement epoch start in this Session?
 *
 * An unresolved reservation or an ownership-uncertain launch blocks it. The spec is
 * explicit that a stale pid is never reused or signalled, so the honest answer to
 * "can I start again" is sometimes no.
 */
export function replacementEpochAdmitted(db, sessionId) {
  ensureAgentSessionsSchema(db);
  const unresolved = unresolvedLaunches(db, { sessionId });
  if (unresolved.length) {
    return { admitted: false, reason: `unresolved-launch:${unresolved[0].state}`, launchId: unresolved[0].launch_id };
  }
  const uncertain = db.prepare(`
    SELECT launch_id FROM agent_session_launch_operations
     WHERE session_id = ? AND state = 'ownership_uncertain'
     ORDER BY created_at DESC LIMIT 1
  `).get(String(sessionId));
  if (uncertain) {
    return { admitted: false, reason: 'ownership-uncertain-requires-resolution', launchId: uncertain.launch_id };
  }
  return { admitted: true, reason: 'no-unresolved-launch' };
}
