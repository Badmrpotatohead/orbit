// Agent Sessions — WorkspaceIdentity and LaunchOperation acceptance fixtures.
//
// Pins spec v0.4 section 9.1 (WorkspaceIdentity: "a path string alone is never a
// Project Access proof") and section 9.3 (the LaunchOperation start/end/reattach
// state machine, `reserved -> supervisor_ready -> child_identity_bound ->
// pty_bound -> input_enabled -> ended | ownership_uncertain`), invariant I11
// (live-project consequences are honest — Orbit never silently treats a
// different directory as the one a grant named) and invariant I13 (process
// operations use exact identity — a stale pid is never reused or signalled;
// "the local Supervisor... never causes a replacement broker to attach"). These
// are the fixtures acceptance sections 17.1 (WorkspaceIdentity) and 17.6
// (process lifecycle) require: rename, substitution, link-at-root, illegal
// launch transitions, and the fail-closed reconciliation matrix.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  mkdtempSync, mkdirSync, rmSync, renameSync, writeFileSync, symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  WORKSPACE_IDENTITY_RESULTS,
  resolveWorkspaceIdentity,
  revalidateWorkspaceIdentity,
  workspaceIdentityAdmits,
} from '../src/agent-sessions/workspace-identity.js';

import {
  RECONCILIATION_RESULTS,
  advanceLaunch,
  canEnableInput,
  readLaunch,
  reconcileLaunch,
  replacementEpochAdmitted,
  reserveLaunch,
} from '../src/agent-sessions/launch-operation.js';

import {
  ensureAgentSessionsSchema,
  openAgentSessionsDatabase,
} from '../src/agent-sessions/schema.js';

function makeRoot(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(root) {
  rmSync(root, { recursive: true, force: true });
}

function freshDb(sessionIds) {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  const now = '2026-08-31T00:00:00.000Z';
  for (const sessionId of sessionIds) {
    db.prepare(`
      INSERT INTO agent_sessions (session_id, project_id, agent_id, created_at, updated_at)
      VALUES (?, 'orbit', 'claude-code', ?, ?)
    `).run(sessionId, now, now);
  }
  return db;
}

// Advances a fresh reservation to `supervisor_ready` then `child_identity_bound`,
// optionally binding a child pid. When `bindPid` is omitted the child_pid column
// is left NULL — exactly the "bound state with no usable pid" fixture the spec
// requires reconciliation to refuse to guess about.
function reserveAndBindChild(db, { sessionId, epochId, bindPid } = {}) {
  const reservation = reserveLaunch(db, {
    sessionId, epochId, grantId: 'grant-1', grantRevision: 1,
    workspaceIdentityId: 'ws-1', workspaceIdentityRevision: 1,
  });
  assert.equal(reservation.ok, true, 'fixture: reserveLaunch');
  const { launchId, launchToken } = reservation;

  const toSupervisorReady = advanceLaunch(db, {
    launchId, launchToken, from: 'reserved', to: 'supervisor_ready',
    fields: { supervisorInstanceId: 'supervisor-1', supervisorPid: 111 },
  });
  assert.equal(toSupervisorReady.ok, true, 'fixture: supervisor_ready');

  const childFields = { jobGroupIdentity: 'job-1' };
  if (bindPid !== undefined) {
    childFields.childPid = bindPid;
    childFields.childStartIdentity = 'child-start-1';
  }
  const toChildBound = advanceLaunch(db, {
    launchId, launchToken, from: 'supervisor_ready', to: 'child_identity_bound', fields: childFields,
  });
  assert.equal(toChildBound.ok, true, 'fixture: child_identity_bound');

  return { launchId, launchToken };
}

// ══════════════════════════════════════════════════════════════
// WorkspaceIdentity — section 9.1 / 12.3
// ══════════════════════════════════════════════════════════════

test('a fresh directory resolves to an identity with populated volume/root-object identity and no link', () => {
  const root = makeRoot('orbit-wsid-fresh-');
  try {
    const capture = resolveWorkspaceIdentity(root);
    assert.equal(capture.ok, true);
    assert.equal(capture.identity.canonicalRoot, root);
    assert.equal(typeof capture.identity.volumeId, 'string');
    assert.notEqual(capture.identity.volumeId, '');
    assert.equal(typeof capture.identity.rootObjectId, 'string');
    assert.notEqual(capture.identity.rootObjectId, '');
    assert.equal(capture.identity.traversesLink, false);
  } finally {
    cleanup(root);
  }
});

test('revalidating an untouched directory returns MATCH', () => {
  const root = makeRoot('orbit-wsid-match-');
  try {
    const { identity } = resolveWorkspaceIdentity(root);
    const revalidation = revalidateWorkspaceIdentity(identity);
    assert.equal(revalidation.ok, true);
    assert.equal(revalidation.result, WORKSPACE_IDENTITY_RESULTS.MATCH);
  } finally {
    cleanup(root);
  }
});

test('renaming the directory away makes the ORIGINAL path MISSING, never MATCH', () => {
  const root = makeRoot('orbit-wsid-rename-missing-');
  try {
    const projectPath = join(root, 'project');
    mkdirSync(projectPath);
    const { identity } = resolveWorkspaceIdentity(projectPath);

    renameSync(projectPath, join(root, 'moved-away'));

    // The identity object still names the OLD path. That path is now gone, so
    // this must never come back MATCH — an attacker or a same-user rename racing
    // the launch must not silently pass revalidation.
    const revalidation = revalidateWorkspaceIdentity(identity);
    assert.equal(revalidation.ok, false);
    assert.notEqual(revalidation.result, WORKSPACE_IDENTITY_RESULTS.MATCH);
    assert.equal(revalidation.result, WORKSPACE_IDENTITY_RESULTS.MISSING);
  } finally {
    cleanup(root);
  }
});

test('a rename is detected as RENAMED when dev+ino still match but the resolved path moved', () => {
  const root = makeRoot('orbit-wsid-rename-detect-');
  try {
    const pathA = join(root, 'project-a');
    mkdirSync(pathA);
    const { identity } = resolveWorkspaceIdentity(pathA);

    const pathB = join(root, 'project-b');
    renameSync(pathA, pathB);

    // The durable WorkspaceIdentity row is keyed by canonicalRoot, so the launch
    // path would look it up and get an identity whose canonicalRoot the caller
    // has since remapped to the new displayed path B, while realRoot still
    // records the path the identity was captured under (A). This is the
    // "revalidate an identity whose canonicalRoot you rewrite to B" fixture the
    // task calls for: dev+ino are unaffected by rename, so they still match; only
    // the resolved path differs, which is exactly what RENAMED means.
    const rewritten = { ...identity, canonicalRoot: pathB };
    const revalidation = revalidateWorkspaceIdentity(rewritten);
    assert.equal(revalidation.ok, false);
    assert.equal(revalidation.result, WORKSPACE_IDENTITY_RESULTS.RENAMED);
    assert.equal(revalidation.observed.volumeId, String(identity.volumeId));
    assert.equal(revalidation.observed.rootObjectId, String(identity.rootObjectId));
  } finally {
    cleanup(root);
  }
});

test('deleting and recreating the directory at the same path is SUBSTITUTED, not MATCH', () => {
  const root = makeRoot('orbit-wsid-substituted-');
  try {
    const projectPath = join(root, 'project');
    mkdirSync(projectPath);
    const { identity } = resolveWorkspaceIdentity(projectPath);

    rmSync(projectPath, { recursive: true, force: true });
    mkdirSync(projectPath);

    const revalidation = revalidateWorkspaceIdentity(identity);
    assert.equal(revalidation.ok, false);
    assert.equal(revalidation.result, WORKSPACE_IDENTITY_RESULTS.SUBSTITUTED);
    assert.notEqual(revalidation.observed.rootObjectId, String(identity.rootObjectId));
  } finally {
    cleanup(root);
  }
});

test('a symlink/junction AT the workspace root is refused, never silently followed', (t) => {
  const root = makeRoot('orbit-wsid-link-');
  try {
    const target = join(root, 'target');
    mkdirSync(target);
    const linkPath = join(root, 'link');
    try {
      symlinkSync(target, linkPath, 'junction');
    } catch (error) {
      if (error?.code === 'EPERM') {
        t.skip('junction/symlink creation is unavailable in this environment (no SeCreateSymbolicLink privilege)');
        return;
      }
      throw error;
    }

    const capture = resolveWorkspaceIdentity(linkPath);
    assert.equal(capture.ok, false);
    assert.equal(capture.reason, 'workspace-root-is-a-link');
  } finally {
    cleanup(root);
  }
});

test('a file is refused as a workspace root; a missing path is refused', () => {
  const root = makeRoot('orbit-wsid-file-missing-');
  try {
    const filePath = join(root, 'not-a-directory.txt');
    writeFileSync(filePath, 'content', 'utf8');
    const fileResult = resolveWorkspaceIdentity(filePath);
    assert.equal(fileResult.ok, false);
    assert.equal(fileResult.reason, 'workspace-root-not-a-directory');

    const missingPath = join(root, 'does-not-exist');
    const missingResult = resolveWorkspaceIdentity(missingPath);
    assert.equal(missingResult.ok, false);
    assert.equal(missingResult.reason, 'workspace-root-missing');
  } finally {
    cleanup(root);
  }
});

test('workspaceIdentityAdmits blocks both profiles on a failed revalidation, with different remedies, and Full Access never claims containment', () => {
  const failedRevalidation = {
    ok: false,
    result: WORKSPACE_IDENTITY_RESULTS.RENAMED,
    reason: 'workspace-root-renamed',
  };

  const projectAccess = workspaceIdentityAdmits('project_access', failedRevalidation);
  assert.equal(projectAccess.admits, false);
  assert.equal(projectAccess.reason, 'project-access-blocked:renamed');
  assert.equal(projectAccess.remedy, 'reconfirm-project-access');

  const fullAccess = workspaceIdentityAdmits('full_access', failedRevalidation);
  assert.equal(fullAccess.admits, false);
  assert.equal(fullAccess.reason, 'full-access-input-blocked:renamed');
  assert.equal(fullAccess.remedy, 'correct-workspace-or-new-session');

  // Section 9.1: "Full Access does not claim containment, but an identity
  // mismatch still blocks new input." The remedies must differ (Project Access
  // may reconfirm scoped enforcement; Full Access has no scope to reconfirm) and
  // neither the reason nor the remedy for Full Access may use containment/sandbox
  // language it is not entitled to.
  assert.notEqual(fullAccess.remedy, projectAccess.remedy);
  assert.equal(/contain|sandbox|isolat/i.test(fullAccess.reason), false);
  assert.equal(/contain|sandbox|isolat/i.test(fullAccess.remedy), false);
});

test('a positive revalidation admits both profiles', () => {
  const root = makeRoot('orbit-wsid-admits-match-');
  try {
    const { identity } = resolveWorkspaceIdentity(root);
    const revalidation = revalidateWorkspaceIdentity(identity);
    assert.equal(workspaceIdentityAdmits('project_access', revalidation).admits, true);
    assert.equal(workspaceIdentityAdmits('full_access', revalidation).admits, true);
  } finally {
    cleanup(root);
  }
});

test('a changed projectMappingRevision alone produces MAPPING_CHANGED, before any filesystem check', () => {
  const root = makeRoot('orbit-wsid-mapping-');
  try {
    const capture = resolveWorkspaceIdentity(root, { projectMappingRevision: 'mapping-rev-1' });
    assert.equal(capture.ok, true);

    // Nothing about the directory itself changes here — only the mapping revision
    // Orbit compares against differs, which is the point of this fixture.
    const revalidation = revalidateWorkspaceIdentity(capture.identity, { projectMappingRevision: 'mapping-rev-2' });
    assert.equal(revalidation.ok, false);
    assert.equal(revalidation.result, WORKSPACE_IDENTITY_RESULTS.MAPPING_CHANGED);
    assert.equal(revalidation.reason, 'workspace-project-mapping-changed');
    assert.equal(revalidation.observed.projectMappingRevision, 'mapping-rev-2');

    // The same, unchanged mapping revision must still be MATCH.
    const matched = revalidateWorkspaceIdentity(capture.identity, { projectMappingRevision: 'mapping-rev-1' });
    assert.equal(matched.ok, true);
    assert.equal(matched.result, WORKSPACE_IDENTITY_RESULTS.MATCH);
  } finally {
    cleanup(root);
  }
});

// ══════════════════════════════════════════════════════════════
// LaunchOperation — section 9.3 / 12.4
// ══════════════════════════════════════════════════════════════

test('reserveLaunch commits a reserved row with an unpredictable token and no child anywhere', () => {
  const db = freshDb(['session-reserve']);
  try {
    const first = reserveLaunch(db, {
      sessionId: 'session-reserve', epochId: 'epoch-1', grantId: 'grant-1', grantRevision: 1,
      workspaceIdentityId: 'ws-1', workspaceIdentityRevision: 1,
    });
    assert.equal(first.ok, true);
    assert.equal(first.state, 'reserved');
    assert.match(first.launchToken, /^alt:[0-9a-f-]{36}$/i);

    const second = reserveLaunch(db, {
      sessionId: 'session-reserve', epochId: 'epoch-2', grantId: 'grant-1', grantRevision: 1,
      workspaceIdentityId: 'ws-1', workspaceIdentityRevision: 1,
    });
    // Unpredictable means, at minimum, two reservations never collide.
    assert.notEqual(second.launchToken, first.launchToken);

    const row = readLaunch(db, first.launchId);
    assert.equal(row.state, 'reserved');
    assert.equal(row.launch_token, first.launchToken);
    // No child process anywhere: every identity column a spawn would populate is
    // still unset. This is the ordering the module's header comment calls out —
    // the reservation exists durably before any child does.
    assert.equal(row.child_pid, null);
    assert.equal(row.child_start_identity, null);
    assert.equal(row.pty_identity, null);
    assert.equal(row.supervisor_instance_id, null);
    assert.equal(row.reconciliation_result, null);
  } finally {
    db.close?.();
  }
});

test('the legal ladder succeeds one stage at a time: reserved -> ... -> input_enabled', () => {
  const db = freshDb(['session-ladder']);
  try {
    const reservation = reserveLaunch(db, {
      sessionId: 'session-ladder', epochId: 'epoch-1', grantId: 'grant-1', grantRevision: 1,
      workspaceIdentityId: 'ws-1', workspaceIdentityRevision: 1,
    });
    const { launchId, launchToken } = reservation;

    const steps = [
      ['reserved', 'supervisor_ready', { supervisorInstanceId: 'supervisor-1', supervisorPid: 222 }],
      ['supervisor_ready', 'child_identity_bound', { childPid: 4242, childStartIdentity: 'child-start-1', jobGroupIdentity: 'job-1' }],
      ['child_identity_bound', 'pty_bound', { ptyIdentity: 'pty-1' }],
      ['pty_bound', 'input_enabled', {}],
    ];

    for (const [from, to, fields] of steps) {
      const result = advanceLaunch(db, { launchId, launchToken, from, to, fields });
      assert.equal(result.ok, true, `expected ${from} -> ${to} to succeed`);
      assert.equal(result.state, to);
      assert.equal(result.launch.state, to);
    }

    const finalRow = readLaunch(db, launchId);
    assert.equal(finalRow.state, 'input_enabled');
    assert.equal(finalRow.child_pid, 4242);
    assert.equal(finalRow.pty_identity, 'pty-1');
  } finally {
    db.close?.();
  }
});

test('illegal transitions are refused: skipped stage, backwards, and advancing from a terminal state', async () => {
  const db = freshDb(['session-illegal']);
  try {
    // Skipping a stage: reserved straight to pty_bound.
    const skipReservation = reserveLaunch(db, {
      sessionId: 'session-illegal', epochId: 'epoch-skip', grantId: 'grant-1', grantRevision: 1,
      workspaceIdentityId: 'ws-1', workspaceIdentityRevision: 1,
    });
    const skipped = advanceLaunch(db, {
      launchId: skipReservation.launchId, launchToken: skipReservation.launchToken,
      from: 'reserved', to: 'pty_bound', fields: {},
    });
    assert.equal(skipped.ok, false);
    assert.match(skipped.reason, /^launch-transition-illegal:reserved->pty_bound$/);
    assert.equal(readLaunch(db, skipReservation.launchId).state, 'reserved', 'a refused transition must not mutate state');

    // Backwards: advance one legal step, then try to go back.
    const backReservation = reserveLaunch(db, {
      sessionId: 'session-illegal', epochId: 'epoch-back', grantId: 'grant-1', grantRevision: 1,
      workspaceIdentityId: 'ws-1', workspaceIdentityRevision: 1,
    });
    const forward = advanceLaunch(db, {
      launchId: backReservation.launchId, launchToken: backReservation.launchToken,
      from: 'reserved', to: 'supervisor_ready', fields: { supervisorInstanceId: 'supervisor-1' },
    });
    assert.equal(forward.ok, true);
    const backward = advanceLaunch(db, {
      launchId: backReservation.launchId, launchToken: backReservation.launchToken,
      from: 'supervisor_ready', to: 'reserved', fields: {},
    });
    assert.equal(backward.ok, false);
    assert.match(backward.reason, /^launch-transition-illegal:supervisor_ready->reserved$/);

    // Advancing from a terminal state: reconcile a reservation straight to ended
    // (no_child), then try to move it forward again.
    const terminalReservation = reserveLaunch(db, {
      sessionId: 'session-illegal', epochId: 'epoch-terminal', grantId: 'grant-1', grantRevision: 1,
      workspaceIdentityId: 'ws-1', workspaceIdentityRevision: 1,
    });
    const terminalRow = readLaunch(db, terminalReservation.launchId);
    // Never resolved to a real Supervisor: reconciliation must call this NO_CHILD.
    const reconciled = await reconcileLaunch(db, terminalRow, {
      verifyIdentity: async () => { throw new Error('must not be called'); },
    });
    assert.equal(reconciled.result, RECONCILIATION_RESULTS.NO_CHILD);
    assert.equal(readLaunch(db, terminalReservation.launchId).state, 'ended');

    const fromTerminal = advanceLaunch(db, {
      launchId: terminalReservation.launchId, launchToken: terminalReservation.launchToken,
      from: 'ended', to: 'supervisor_ready', fields: {},
    });
    assert.equal(fromTerminal.ok, false);
    assert.match(fromTerminal.reason, /^launch-transition-illegal:ended->supervisor_ready$/);
  } finally {
    db.close?.();
  }
});

test('a wrong launch token cannot advance a row', () => {
  const db = freshDb(['session-wrong-token']);
  try {
    const reservation = reserveLaunch(db, {
      sessionId: 'session-wrong-token', epochId: 'epoch-1', grantId: 'grant-1', grantRevision: 1,
      workspaceIdentityId: 'ws-1', workspaceIdentityRevision: 1,
    });
    const result = advanceLaunch(db, {
      launchId: reservation.launchId,
      launchToken: 'alt:not-the-real-token',
      from: 'reserved', to: 'supervisor_ready', fields: { supervisorInstanceId: 'supervisor-1' },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'launch-transition-lost');
    // The row must be exactly as reserveLaunch left it — a stale/hostile token
    // gets zero effect, not a partial write.
    const row = readLaunch(db, reservation.launchId);
    assert.equal(row.state, 'reserved');
    assert.equal(row.supervisor_instance_id, null);
  } finally {
    db.close?.();
  }
});

test('canEnableInput blocks on each individual gate and only passes when every gate is clear', () => {
  const db = freshDb(['session-gate']);
  try {
    const { launchId, launchToken } = reserveAndBindChild(db, { sessionId: 'session-gate', epochId: 'epoch-1', bindPid: 4242 });
    advanceLaunch(db, {
      launchId, launchToken, from: 'child_identity_bound', to: 'pty_bound', fields: { ptyIdentity: 'pty-1' },
    });
    const ptyBoundLaunch = readLaunch(db, launchId);
    const okRevalidation = { ok: true, result: WORKSPACE_IDENTITY_RESULTS.MATCH };

    // Baseline: every gate clear must actually pass, or the individual-blocker
    // assertions below would be meaningless.
    const baseline = canEnableInput({
      launch: ptyBoundLaunch, workspaceRevalidation: okRevalidation, grantRevoked: false, authBlocked: false, fenceOpen: true,
    });
    assert.equal(baseline.ok, true);
    assert.deepEqual(baseline.blockers, []);

    const notPtyBound = canEnableInput({
      launch: { state: 'child_identity_bound' }, workspaceRevalidation: okRevalidation, grantRevoked: false, authBlocked: false, fenceOpen: true,
    });
    assert.equal(notPtyBound.ok, false);
    assert.ok(notPtyBound.blockers.includes('launch-state-child_identity_bound'));

    const failedWorkspace = canEnableInput({
      launch: ptyBoundLaunch,
      workspaceRevalidation: { ok: false, result: WORKSPACE_IDENTITY_RESULTS.RENAMED },
      grantRevoked: false, authBlocked: false, fenceOpen: true,
    });
    assert.equal(failedWorkspace.ok, false);
    assert.ok(failedWorkspace.blockers.includes('workspace-renamed'));

    const revokedGrant = canEnableInput({
      launch: ptyBoundLaunch, workspaceRevalidation: okRevalidation, grantRevoked: true, authBlocked: false, fenceOpen: true,
    });
    assert.equal(revokedGrant.ok, false);
    assert.ok(revokedGrant.blockers.includes('grant-revoked'));

    const authBlockedResult = canEnableInput({
      launch: ptyBoundLaunch, workspaceRevalidation: okRevalidation, grantRevoked: false, authBlocked: true, fenceOpen: true,
    });
    assert.equal(authBlockedResult.ok, false);
    assert.ok(authBlockedResult.blockers.includes('auth-blocked'));

    const fenceNotOpen = canEnableInput({
      launch: ptyBoundLaunch, workspaceRevalidation: okRevalidation, grantRevoked: false, authBlocked: false, fenceOpen: false,
    });
    assert.equal(fenceNotOpen.ok, false);
    assert.ok(fenceNotOpen.blockers.includes('input-fence-not-open'));
  } finally {
    db.close?.();
  }
});

// ── reconcileLaunch: the fail-closed startup reconciliation matrix (9.3 step 5, I13) ──

test('reconcileLaunch on a reservation with no bound child returns NO_CHILD and ends the row', async () => {
  const db = freshDb(['session-reconcile-nochild']);
  try {
    const reservation = reserveLaunch(db, {
      sessionId: 'session-reconcile-nochild', epochId: 'epoch-1', grantId: 'grant-1', grantRevision: 1,
      workspaceIdentityId: 'ws-1', workspaceIdentityRevision: 1,
    });
    const row = readLaunch(db, reservation.launchId);
    // This is the payoff of reserving before any child exists: reconciliation can
    // tell "nothing was ever spawned" apart from "something may exist and we do
    // not know its pid" without guessing. A verifyIdentity that throws proves the
    // code path never even needs to ask — if it had been called, the catch
    // branch would produce UNKNOWN/ownership_uncertain instead of NO_CHILD.
    const result = await reconcileLaunch(db, row, { verifyIdentity: async () => { throw new Error('must not be called for an unbound reservation'); } });
    assert.equal(result.ok, true);
    assert.equal(result.result, RECONCILIATION_RESULTS.NO_CHILD);
    assert.equal(readLaunch(db, reservation.launchId).state, 'ended');
  } finally {
    db.close?.();
  }
});

test('reconcileLaunch: a bound child proved DEAD ends the row as exact_child_dead', async () => {
  const db = freshDb(['session-reconcile-dead']);
  try {
    const { launchId } = reserveAndBindChild(db, { sessionId: 'session-reconcile-dead', epochId: 'epoch-1', bindPid: 4242 });
    const row = readLaunch(db, launchId);
    const result = await reconcileLaunch(db, row, { verifyIdentity: async () => 'DEAD' });
    assert.equal(result.result, RECONCILIATION_RESULTS.DEAD);
    assert.equal(readLaunch(db, launchId).state, 'ended');
  } finally {
    db.close?.();
  }
});

test('reconcileLaunch: LIVE_SAME_PROCESS reports exact_live_child_owned and leaves the row non-terminal', async () => {
  const db = freshDb(['session-reconcile-live']);
  try {
    const { launchId } = reserveAndBindChild(db, { sessionId: 'session-reconcile-live', epochId: 'epoch-1', bindPid: 4242 });
    const row = readLaunch(db, launchId);
    const beforeState = row.state;
    const result = await reconcileLaunch(db, row, { verifyIdentity: async () => 'LIVE_SAME_PROCESS' });
    assert.equal(result.result, RECONCILIATION_RESULTS.LIVE_OWNED);
    // Reattachability is the input fence's decision, not this one — the launch
    // row must stay exactly where it was, not flip to a terminal state.
    const afterRow = readLaunch(db, launchId);
    assert.equal(afterRow.state, beforeState);
    assert.notEqual(afterRow.state, 'ended');
    assert.notEqual(afterRow.state, 'ownership_uncertain');
  } finally {
    db.close?.();
  }
});

test('reconcileLaunch: PID_REUSED and UNKNOWN both mark ownership_uncertain, never a guess', async () => {
  const db = freshDb(['session-reconcile-uncertain']);
  try {
    const { launchId: reusedId } = reserveAndBindChild(db, { sessionId: 'session-reconcile-uncertain', epochId: 'epoch-reused', bindPid: 4242 });
    const reusedResult = await reconcileLaunch(db, readLaunch(db, reusedId), { verifyIdentity: async () => 'PID_REUSED' });
    assert.equal(reusedResult.result, RECONCILIATION_RESULTS.UNCERTAIN);
    assert.equal(readLaunch(db, reusedId).state, 'ownership_uncertain');

    const { launchId: unknownId } = reserveAndBindChild(db, { sessionId: 'session-reconcile-uncertain', epochId: 'epoch-unknown', bindPid: 5252 });
    const unknownResult = await reconcileLaunch(db, readLaunch(db, unknownId), { verifyIdentity: async () => 'UNKNOWN' });
    assert.equal(unknownResult.result, RECONCILIATION_RESULTS.UNCERTAIN);
    assert.equal(readLaunch(db, unknownId).state, 'ownership_uncertain');
  } finally {
    db.close?.();
  }
});

test('reconcileLaunch: a throwing verifyIdentity fails closed to ownership_uncertain, never treated as absence', async () => {
  const db = freshDb(['session-reconcile-throw']);
  try {
    const { launchId } = reserveAndBindChild(db, { sessionId: 'session-reconcile-throw', epochId: 'epoch-1', bindPid: 4242 });
    const result = await reconcileLaunch(db, readLaunch(db, launchId), {
      verifyIdentity: async () => { throw new Error('probe unavailable'); },
    });
    // "A failed probe is not evidence of absence." A throw must NOT be read as
    // NO_CHILD or DEAD — only as ownership_uncertain.
    assert.equal(result.result, RECONCILIATION_RESULTS.UNCERTAIN);
    assert.equal(readLaunch(db, launchId).state, 'ownership_uncertain');
  } finally {
    db.close?.();
  }
});

test('reconcileLaunch: a bound state with a null or zero pid is ownership_uncertain without calling verifyIdentity', async () => {
  const db = freshDb(['session-reconcile-nopid']);
  try {
    const { launchId: nullPidId } = reserveAndBindChild(db, { sessionId: 'session-reconcile-nopid', epochId: 'epoch-null' });
    assert.equal(readLaunch(db, nullPidId).child_pid, null, 'fixture: pid column left unset');
    const nullResult = await reconcileLaunch(db, readLaunch(db, nullPidId), {
      verifyIdentity: async () => { throw new Error('must not be called: no usable pid to verify'); },
    });
    assert.equal(nullResult.result, RECONCILIATION_RESULTS.UNCERTAIN);
    assert.equal(readLaunch(db, nullPidId).state, 'ownership_uncertain');

    const { launchId: zeroPidId } = reserveAndBindChild(db, { sessionId: 'session-reconcile-nopid', epochId: 'epoch-zero', bindPid: 0 });
    assert.equal(readLaunch(db, zeroPidId).child_pid, 0, 'fixture: pid column explicitly zero');
    const zeroResult = await reconcileLaunch(db, readLaunch(db, zeroPidId), {
      verifyIdentity: async () => { throw new Error('must not be called: pid 0 is not usable'); },
    });
    assert.equal(zeroResult.result, RECONCILIATION_RESULTS.UNCERTAIN);
    assert.equal(readLaunch(db, zeroPidId).state, 'ownership_uncertain');
  } finally {
    db.close?.();
  }
});

// ── replacementEpochAdmitted: "never reuse or signal a stale pid" (9.3 step 5) ──

test('replacementEpochAdmitted is false while any launch is unresolved', () => {
  const db = freshDb(['session-replacement-unresolved']);
  try {
    const reservation = reserveLaunch(db, {
      sessionId: 'session-replacement-unresolved', epochId: 'epoch-1', grantId: 'grant-1', grantRevision: 1,
      workspaceIdentityId: 'ws-1', workspaceIdentityRevision: 1,
    });
    const admission = replacementEpochAdmitted(db, 'session-replacement-unresolved');
    assert.equal(admission.admitted, false);
    assert.match(admission.reason, /^unresolved-launch:reserved$/);
    assert.equal(admission.launchId, reservation.launchId);
  } finally {
    db.close?.();
  }
});

test('replacementEpochAdmitted is false when a launch is ownership_uncertain, even with nothing else pending', async () => {
  const db = freshDb(['session-replacement-uncertain']);
  try {
    const { launchId } = reserveAndBindChild(db, { sessionId: 'session-replacement-uncertain', epochId: 'epoch-1', bindPid: 4242 });
    await reconcileLaunch(db, readLaunch(db, launchId), { verifyIdentity: async () => 'PID_REUSED' });
    assert.equal(readLaunch(db, launchId).state, 'ownership_uncertain');

    // This is the guarantee that a stale pid is never reused or signalled: even
    // though `ownership_uncertain` is not "unresolved" in the pending-work sense
    // (it is a closed, permanent-for-this-epoch state), a replacement epoch must
    // still be refused until a human resolves it.
    const admission = replacementEpochAdmitted(db, 'session-replacement-uncertain');
    assert.equal(admission.admitted, false);
    assert.equal(admission.reason, 'ownership-uncertain-requires-resolution');
    assert.equal(admission.launchId, launchId);
  } finally {
    db.close?.();
  }
});

test('replacementEpochAdmitted is true once every launch in the session is ended', async () => {
  const db = freshDb(['session-replacement-ended']);
  try {
    const first = reserveLaunch(db, {
      sessionId: 'session-replacement-ended', epochId: 'epoch-1', grantId: 'grant-1', grantRevision: 1,
      workspaceIdentityId: 'ws-1', workspaceIdentityRevision: 1,
    });
    await reconcileLaunch(db, readLaunch(db, first.launchId), { verifyIdentity: async () => { throw new Error('unused'); } });
    assert.equal(readLaunch(db, first.launchId).state, 'ended');

    const { launchId: secondLaunchId } = reserveAndBindChild(db, { sessionId: 'session-replacement-ended', epochId: 'epoch-2', bindPid: 9090 });
    await reconcileLaunch(db, readLaunch(db, secondLaunchId), { verifyIdentity: async () => 'DEAD' });
    assert.equal(readLaunch(db, secondLaunchId).state, 'ended');

    const admission = replacementEpochAdmitted(db, 'session-replacement-ended');
    assert.equal(admission.admitted, true);
    assert.equal(admission.reason, 'no-unresolved-launch');
  } finally {
    db.close?.();
  }
});
