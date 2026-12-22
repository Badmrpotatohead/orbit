import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  planPtyReportDetectorEvidence,
  planPtyReportDetectorIdentity,
  samePtyReportDetectorIdentity,
} from '../src/pty-report-detector-ownership.js';

const testDir = join(tmpdir(), `orbit-pty-report-detector-5865l-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
writeFileSync(
  join(testDir, 'config.json'),
  JSON.stringify({ projectsRoot: join(testDir, 'projects'), projects: {}, settings: {} }),
  'utf8',
);
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

function exactIdentityFixture() {
  const queueRowId = 77;
  const ownerPid = 424242;
  const sessionId = `orbit-test--q${queueRowId}-${randomUUID()}`;
  const launchAttemptId = randomUUID();
  const child = { pid: ownerPid, _ptyMode: true };
  const entry = {
    slug: 'orbit-test',
    queueRowId,
    sessionId,
    launchAttemptId,
    pid: ownerPid,
    exitCode: null,
    _ptyMode: true,
    _child: child,
  };
  const row = {
    id: queueRowId,
    project: entry.slug,
    status: 'running',
    verdict: null,
    cancelled_by_user: 0,
    owner_pid: ownerPid,
    owner_session_id: sessionId,
    launch_attempt_id: launchAttemptId,
  };
  return {
    queueRowId,
    sessionId,
    row,
    entry,
    activeEntry: entry,
    wrappedChild: child,
  };
}

function planIdentity(fixture = exactIdentityFixture(), overrides = {}) {
  return planPtyReportDetectorIdentity({ ...fixture, ...overrides });
}

test('exact live PTY row, entry, child, session, attempt, and three matching PIDs are accepted', () => {
  const fixture = exactIdentityFixture();
  const planned = planIdentity(fixture);
  assert.equal(planned.ok, true);
  assert.equal(planned.entry, fixture.entry);
  assert.equal(planned.child, fixture.wrappedChild);
  assert.deepEqual(planned.request, {
    queueRowId: fixture.queueRowId,
    project: fixture.row.project,
    ownerPid: fixture.row.owner_pid,
    ownerSessionId: fixture.sessionId,
    launchAttemptId: fixture.row.launch_attempt_id,
  });
});

test('every durable and in-memory identity mismatch fails closed', () => {
  const cases = [
    ['active replacement', f => { f.activeEntry = { ...f.entry }; }],
    ['child replacement', f => { f.entry = { ...f.entry, _child: { ...f.wrappedChild } }; f.activeEntry = f.entry; }],
    ['project', f => { f.row = { ...f.row, project: 'replacement' }; }],
    ['row id', f => { f.row = { ...f.row, id: 88 }; }],
    ['entry row id', f => { f.entry = { ...f.entry, queueRowId: 88 }; f.activeEntry = f.entry; }],
    ['session', f => { f.row = { ...f.row, owner_session_id: 'replacement' }; }],
    ['entry session', f => { f.entry = { ...f.entry, sessionId: 'replacement' }; f.activeEntry = f.entry; }],
    ['attempt', f => { f.row = { ...f.row, launch_attempt_id: randomUUID() }; }],
    ['entry attempt', f => { f.entry = { ...f.entry, launchAttemptId: randomUUID() }; f.activeEntry = f.entry; }],
    ['owner pid', f => { f.row = { ...f.row, owner_pid: 1 }; }],
    ['entry pid', f => { f.entry = { ...f.entry, pid: 1 }; f.activeEntry = f.entry; }],
    ['child pid', f => { f.wrappedChild.pid = 1; }],
    ['non-PTY entry', f => { f.entry = { ...f.entry, _ptyMode: false }; f.activeEntry = f.entry; }],
    ['non-PTY child', f => { f.wrappedChild._ptyMode = false; }],
    ['exited entry', f => { f.entry = { ...f.entry, exitCode: 0 }; f.activeEntry = f.entry; }],
  ];
  for (const [label, mutate] of cases) {
    const fixture = exactIdentityFixture();
    mutate(fixture);
    assert.equal(planIdentity(fixture).ok, false, label);
  }
});

test('cancellation, monitor, dead-awaiting, terminal/finalizing, and cleanup ownership retain precedence', () => {
  const mutations = [
    f => { f.row = { ...f.row, cancelled_by_user: 1 }; },
    f => { f.row = { ...f.row, status: 'finalizing' }; },
    f => { f.row = { ...f.row, verdict: 'failed' }; },
    f => { f.entry = { ...f.entry, _operatorCancellationRequest: {} }; f.activeEntry = f.entry; },
    f => { f.entry = { ...f.entry, _liveMonitorTermination: {} }; f.activeEntry = f.entry; },
    f => { f.entry = { ...f.entry, _provenDeadAwaitingInput: {} }; f.activeEntry = f.entry; },
  ];
  for (const mutate of mutations) {
    const fixture = exactIdentityFixture();
    mutate(fixture);
    assert.equal(planIdentity(fixture).reason, 'terminal-owner-precedence');
  }
  const closing = exactIdentityFixture();
  assert.equal(planIdentity(closing, { cleanupStarted: true }).reason, 'pty-closing');
  assert.equal(planIdentity(closing, { ptyClosed: true }).reason, 'pty-closing');
  assert.equal(planIdentity(closing, { cleanupStarted: true, ptyClosed: true }).reason, 'pty-closing');
});

test('post-await and pre-close comparisons reject replacement objects and changed durable identities', () => {
  const fixture = exactIdentityFixture();
  const before = planIdentity(fixture);
  assert.equal(samePtyReportDetectorIdentity(before, planIdentity(fixture)), true);

  const replacementEntry = { ...fixture.entry };
  assert.equal(samePtyReportDetectorIdentity(before, planIdentity({
    ...fixture,
    entry: replacementEntry,
    activeEntry: replacementEntry,
  })), false);

  const changedAttempt = {
    ...fixture,
    row: { ...fixture.row, launch_attempt_id: randomUUID() },
    entry: { ...fixture.entry, launchAttemptId: randomUUID() },
  };
  changedAttempt.activeEntry = changedAttempt.entry;
  assert.equal(samePtyReportDetectorIdentity(before, planIdentity(changedAttempt)), false);
});

test('report policy keeps Partial/Failed close behavior and parks unsafe successful reports', () => {
  for (const status of ['partial', 'failed']) {
    assert.deepEqual(
      planPtyReportDetectorEvidence({
        normalizedStatus: status,
        reportedCommitKind: 'none',
        commitlessExpected: false,
      }),
      { action: 'persist', evidenceKind: status, requiresCommitVerification: false },
    );
  }
  assert.deepEqual(
    planPtyReportDetectorEvidence({
      normalizedStatus: 'unchanged',
      reportedCommitKind: 'none',
      commitlessExpected: true,
    }),
    { action: 'persist', evidenceKind: 'commitless', requiresCommitVerification: false },
  );
  assert.equal(planPtyReportDetectorEvidence({
    normalizedStatus: 'shipped',
    reportedCommitKind: 'hash',
  }).action, 'verify-commit');
  for (const kind of ['none', 'missing', 'invalid']) {
    assert.equal(planPtyReportDetectorEvidence({
      normalizedStatus: 'shipped',
      reportedCommitKind: kind,
      commitlessExpected: false,
    }).action, 'park');
  }
});

function insertExactRunningRow({ project = `pty-detector-${randomUUID()}`, expectedOutcome = 'commit' } = {}) {
  const promptNumber = String(Math.floor(Math.random() * 900000) + 100000);
  const inserted = queue.assignAndEnqueue(
    project,
    `[${project}] PROMPT #${promptNumber} — exact PTY report detector fixture\ncomplexity: high`,
    null,
    'pending',
    null,
    { candidateFactory: () => promptNumber, expectedOutcome },
  );
  const ownerPid = Math.floor(Math.random() * 50000) + 10000;
  const ownerSessionId = `${project}--q${inserted.id}`;
  const launchAttemptId = randomUUID();
  const metadata = {
    launchCwd: `C:/${project}`,
    canonicalRunIdentity: {
      project,
      projectRoot: `C:/${project}`,
      queueRowId: inserted.id,
      promptNumber,
      sourceNode: 'FixtureNode',
    },
  };
  db.prepare(`
    UPDATE prompts
       SET status = 'running',
           owner_pid = ?,
           owner_session_id = ?,
           launch_attempt_id = ?,
           root_queue_row_id = id,
           authoritative_prompt_number = ?,
           prompt_number = ?,
           metadata = ?
     WHERE id = ?
  `).run(
    ownerPid,
    ownerSessionId,
    launchAttemptId,
    promptNumber,
    promptNumber,
    JSON.stringify(metadata),
    inserted.id,
  );
  return {
    id: inserted.id,
    project,
    ownerPid,
    ownerSessionId,
    launchAttemptId,
  };
}

function persistExact(identity, report, verifiedCommitHash = null) {
  return queue.persistPtyReportEvidenceForExactOwner(identity.id, {
    report,
    verifiedCommitHash,
    seenAt: '2026-01-01T00:00:00.000Z',
    ...identity,
  });
}

test('exact CAS atomically persists report, verified commit ownership, and emits no queue mutation', () => {
  const identity = insertExactRunningRow();
  const commit = 'a'.repeat(40);
  let mutations = 0;
  queue.setQueueMutationListener(() => { mutations += 1; });
  let result;
  try {
    result = persistExact(identity, {
      status: 'shipped',
      summary: 'Exact detector evidence.',
      commit,
    }, commit);
  } finally {
    queue.setQueueMutationListener(null);
  }
  assert.equal(result.ok, true);
  assert.equal(result.action, 'persisted');
  assert.equal(mutations, 0);
  const row = db.prepare(`
    SELECT status, verdict, owner_pid, owner_session_id, launch_attempt_id,
           report_seen_at, report_status, report_summary, reported_commit_hash,
           commit_verified_at, commit_verified_hash
      FROM prompts WHERE id = ?
  `).get(identity.id);
  assert.equal(row.status, 'running');
  assert.equal(row.verdict, null);
  assert.equal(row.owner_pid, identity.ownerPid);
  assert.equal(row.owner_session_id, identity.ownerSessionId);
  assert.equal(row.launch_attempt_id, identity.launchAttemptId);
  assert.equal(row.report_status, 'shipped');
  assert.equal(row.report_summary, 'Exact detector evidence.');
  assert.equal(row.reported_commit_hash, commit);
  assert.equal(row.commit_verified_hash, commit);
  assert.ok(row.report_seen_at);
  assert.ok(row.commit_verified_at);
  assert.equal(
    db.prepare('SELECT queue_row_id FROM prompt_commit_ownership WHERE project = ? AND commit_hash = ?')
      .get(identity.project, commit).queue_row_id,
    identity.id,
  );
});

test('identical evidence is idempotent while report or commit conflicts are refused', () => {
  const identity = insertExactRunningRow();
  const commit = 'b'.repeat(40);
  const report = { status: 'shipped', summary: 'Stable evidence.', commit };
  assert.equal(persistExact(identity, report, commit).action, 'persisted');
  assert.equal(persistExact(identity, report, commit).action, 'duplicate');
  // POLICY (stage B2): the SUMMARY is display text, not evidence. When the
  // status and both commit hashes agree, a byte-wise different summary is
  // idempotent re-confirmation of the same terminal outcome (a recovery path
  // re-deriving the report from the durable log tail after a respawn), so the
  // plan proceeds and the FIRST capture is kept. This assertion previously
  // expected REPORT_SUMMARY_CONFLICT; that refusal wedged adopted rows forever.
  assert.equal(
    persistExact(identity, { ...report, summary: 'Re-derived summary.' }, commit).ok,
    true,
  );
  assert.equal(
    persistExact(identity, { ...report, commit: 'c'.repeat(40) }, 'c'.repeat(40)).code,
    'REPORTED_COMMIT_CONFLICT',
  );
  const row = db.prepare('SELECT report_summary, reported_commit_hash, commit_verified_hash FROM prompts WHERE id = ?')
    .get(identity.id);
  assert.deepEqual(row, {
    report_summary: report.summary,
    reported_commit_hash: commit,
    commit_verified_hash: commit,
  });
});

// Stage B2 conflict-policy matrix. Summary drift alone is confirmation; every
// disagreement on an actual evidence field still refuses.
test('summary drift is idempotent confirmation only when the evidence fields agree', () => {
  // (a) same status + same commit, different summary -> proceeds, persisted
  //     summary retained (first capture wins).
  {
    const identity = insertExactRunningRow();
    const commit = 'd'.repeat(40);
    assert.equal(
      persistExact(identity, { status: 'shipped', summary: 'Live PTY capture.', commit }, commit).action,
      'persisted',
    );
    const result = persistExact(
      identity,
      { status: 'Shipped', summary: 'Dead owner recovered from matching verified run commit dddddddddddd.', commit },
      commit,
    );
    assert.equal(result.ok, true);
    assert.equal(result.action, 'persisted');
    const row = db.prepare('SELECT report_status, report_summary, reported_commit_hash, commit_verified_hash FROM prompts WHERE id = ?')
      .get(identity.id);
    assert.equal(row.report_summary, 'Live PTY capture.');
    assert.equal(row.report_status, 'shipped');
    assert.equal(row.reported_commit_hash, commit);
    assert.equal(row.commit_verified_hash, commit);
  }

  // (b) different terminal status -> refuses, with or without summary drift.
  {
    const identity = insertExactRunningRow();
    const commit = 'e'.repeat(40);
    assert.equal(persistExact(identity, { status: 'shipped', summary: 'Live PTY capture.', commit }, commit).ok, true);
    assert.equal(
      persistExact(identity, { status: 'partial', summary: 'Live PTY capture.', commit }).code,
      'REPORT_STATUS_CONFLICT',
    );
    assert.equal(
      persistExact(identity, { status: 'partial', summary: 'Re-derived summary.', commit }).code,
      'REPORT_STATUS_CONFLICT',
    );
    assert.equal(
      db.prepare('SELECT report_status FROM prompts WHERE id = ?').get(identity.id).report_status,
      'shipped',
    );
  }

  // (c) different commit hash -> refuses, with or without summary drift.
  {
    const identity = insertExactRunningRow();
    const commit = 'f'.repeat(40);
    const other = '1'.repeat(40);
    assert.equal(persistExact(identity, { status: 'shipped', summary: 'Live PTY capture.', commit }, commit).ok, true);
    assert.equal(
      persistExact(identity, { status: 'shipped', summary: 'Live PTY capture.', commit: other }, other).code,
      'REPORTED_COMMIT_CONFLICT',
    );
    // With the summary ALSO drifting the evidence fields disagree, so the
    // summary guard fires first and still refuses (code REPORT_SUMMARY_CONFLICT,
    // exactly as before this policy change). The refusal is what matters.
    assert.equal(
      persistExact(identity, { status: 'shipped', summary: 'Re-derived summary.', commit: other }, other).ok,
      false,
    );
    // A claimed hash against a persisted commitless row must also keep refusing.
    const commitless = insertExactRunningRow({ expectedOutcome: 'none' });
    assert.equal(persistExact(commitless, { status: 'unchanged', summary: 'Nothing to do.', commit: 'none' }).ok, true);
    assert.equal(
      persistExact(commitless, { status: 'unchanged', summary: 'Re-derived summary.', commit: other }, other).code,
      'REPORT_SUMMARY_CONFLICT',
    );
    assert.equal(
      db.prepare('SELECT report_summary, reported_commit_hash FROM prompts WHERE id = ?').get(commitless.id).report_summary,
      'Nothing to do.',
    );
  }

  // (d) both legitimately commitless, same terminal status, different summary
  //     -> proceeds, persisted summary retained.
  {
    const identity = insertExactRunningRow({ expectedOutcome: 'none' });
    assert.equal(
      persistExact(identity, { status: 'unchanged', summary: 'Live PTY capture.', commit: 'none' }).ok,
      true,
    );
    const result = persistExact(identity, { status: 'unchanged', summary: 'Re-derived from the log tail.', commit: 'none' });
    assert.equal(result.ok, true);
    const row = db.prepare('SELECT report_status, report_summary, reported_commit_hash, commit_verified_hash FROM prompts WHERE id = ?')
      .get(identity.id);
    assert.equal(row.report_summary, 'Live PTY capture.');
    assert.equal(row.report_status, 'unchanged');
    assert.equal(row.reported_commit_hash, null);
    assert.equal(row.commit_verified_hash, null);
  }
});

test('atomic CAS refuses every changed durable owner field and terminal state without evidence mutation', () => {
  const mutations = [
    ['project', `project = 'replacement'`],
    ['status', `status = 'finalizing'`],
    ['cancelled', `cancelled_by_user = 1`],
    ['pid', `owner_pid = owner_pid + 1`],
    ['session', `owner_session_id = 'replacement'`],
    ['attempt', `launch_attempt_id = '${randomUUID()}'`],
  ];
  for (const [label, mutation] of mutations) {
    const identity = insertExactRunningRow();
    db.prepare(`UPDATE prompts SET ${mutation} WHERE id = ?`).run(identity.id);
    const result = persistExact(identity, {
      status: 'partial',
      summary: `Must not persist after ${label}.`,
      commit: 'none',
    });
    assert.equal(result.code, 'OWNER_IDENTITY_MISMATCH', label);
    const row = db.prepare('SELECT report_seen_at, report_status, report_summary FROM prompts WHERE id = ?').get(identity.id);
    assert.equal(row.report_seen_at, null, label);
    assert.equal(row.report_status, null, label);
    assert.equal(row.report_summary, null, label);
  }
});

test('Partial, Failed, and authorized commitless reports persist evidence without verified commits', () => {
  for (const [status, expectedOutcome] of [
    ['partial', 'commit'],
    ['failed', 'commit'],
    ['unchanged', 'none'],
  ]) {
    const identity = insertExactRunningRow({ expectedOutcome });
    const result = persistExact(identity, {
      status,
      summary: `${status} detector evidence.`,
      commit: 'none',
    });
    assert.equal(result.ok, true, status);
    const row = db.prepare('SELECT status, report_status, commit_verified_hash FROM prompts WHERE id = ?').get(identity.id);
    assert.equal(row.status, 'running', status);
    assert.equal(row.report_status, status, status);
    assert.equal(row.commit_verified_hash, null, status);
  }
});

test('the reassembled full-tail report detector survives a chunk-latch miss, for every agent', () => {
  // #6506 (892d93d6f, "Offload live PTY scanning to a worker pool with batched
  // transport") moved live PTY scanning out of server.js. The in-server tail
  // scan this test used to pin —
  //   if (_completionReportHandled || _completionReportOpenSeen
  //       || !_completionTail.includes('completion_report')) return;
  //   scanPtyCompletionReportTail(_stripPtyNoise(_completionTail), ...)
  //   _handleScannedCompletionReport(_scan, 'tail', null, _completionTail)
  // — was deleted there and rebuilt inside the worker scan core. The invariant
  // is unchanged and still worth fencing: when the per-chunk stream latch does
  // NOT latch, a reassembled window is still scanned as a whole and can still
  // publish a completion_report, and that fallback is agent-agnostic (it was
  // never allowed to be gated to Codex).
  const source = readFileSync(new URL('../src/pty-stream-scan-core.js', import.meta.url), 'utf8');
  const guard = source.indexOf('} else if (!latchUpdate.latched) {');
  const scan = source.indexOf('const scan = scanPtyCompletionReportTail(cleanWindow);', guard);
  const emit = source.indexOf("source: 'window',", scan);

  assert.ok(guard > 0, 'the window fallback must still be reachable only when the chunk latch missed');
  assert.ok(scan > guard, 'the fallback must still scan the reassembled window');
  assert.ok(emit > scan, 'a fallback hit must still publish a completion_report marker');
  assert.match(source.slice(scan, emit), /if \(scan\?\.shouldClose\) \{[\s\S]*kind: 'completion_report'/);
  assert.match(source.slice(emit, emit + 200), /shouldClose: true/);
  assert.doesNotMatch(source.slice(guard, emit), /agent(?:Label)?\s*===\s*['"]codex['"]/);
  // And the server must not have quietly grown a second, private tail scanner.
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /scanPtyCompletionReportTail\(_stripPtyNoise\(_completionTail\)/);
});
