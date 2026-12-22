// Settle from git at completion-report time.
//
// applyAgentReportVerdict (src/completion-report-ingestion.js) is the mandatory
// pre-classification decision. Historically it discarded the mapped verdict
// and always deferred with reason 'awaiting-completion-evidence' — a wait
// for evidence that, since the completion-log markdown writer was retired
// (#5861, 2026-07-25), nothing produces anymore. It now settles a row
// immediately when the report says Shipped, names a commit, and that commit's
// CONTENT (never hash ancestry) replays clean onto the project's canonical
// branch — using the exact content-replay predicate #7080 added in
// src/integration-content-audit.js (checkCommitAgainstCanonicalBranch, which
// is built on replayCommit/aggregateCommitStates).
//
// Fixture pattern follows tests/integration-content-audit-7080.test.mjs: a
// throwaway temp git repo, sanitized via tests/helpers/git.mjs so this suite
// never inherits an ambient protected-run git index.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  applyAgentReportVerdict,
  buildReportIngestion,
} from '../src/completion-report-ingestion.js';
import { createPtyCompletionReportStreamLatch } from '../src/pty-completion-report-scanner.js';
import { git, spawnGit } from './helpers/git.mjs';

const scratch = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratch, { recursive: true });
const fixtureRoot = mkdtempSync(join(scratch, 'settle-from-git-report-'));
after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

function write(name, value) {
  writeFileSync(join(fixtureRoot, name), value, 'utf8');
}

function commit(subject) {
  git(fixtureRoot, ['add', '.']);
  git(fixtureRoot, ['commit', '-m', subject]);
  return git(fixtureRoot, ['rev-parse', 'HEAD']);
}

git(fixtureRoot, ['init', '-b', 'master']);
git(fixtureRoot, ['config', 'user.name', 'Orbit Test']);
git(fixtureRoot, ['config', 'user.email', 'orbit-test@example.invalid']);
write('base.txt', 'base\n');
commit('base');

// A commit that lands on master under a REWRITTEN hash via cherry-pick,
// exactly like #7080's fixture — the parent chain differs (an earlier commit
// on the run branch precedes it) so the cherry-picked hash is guaranteed to
// differ from the original, proving this is content replay, not hash
// ancestry (git cherry / merge-base / branch --contains are banned here).
git(fixtureRoot, ['switch', '-c', 'run/q-shipped']);
write('earlier.txt', 'earlier work on the branch\n');
commit('[Orbit] Prompt #9001 — earlier');
write('feature.txt', 'implementation\n');
const shippedOnBranch = commit('[Orbit] Prompt #9001 — implementation');
git(fixtureRoot, ['switch', 'master']);
git(fixtureRoot, ['cherry-pick', shippedOnBranch]);
const shippedOnMaster = git(fixtureRoot, ['rev-parse', 'HEAD']);
assert.notEqual(shippedOnMaster, shippedOnBranch, 'fixture requires a rewritten integration hash (content replay, not hash ancestry)');

// A commit that was made but never landed on master — the UNMERGED case.
git(fixtureRoot, ['switch', '-c', 'run/q-unmerged', 'master']);
write('unmerged.txt', 'never integrated\n');
const unmergedCommit = commit('[Orbit] Prompt #9002 — never integrated');
git(fixtureRoot, ['switch', 'master']);

function testRunGit() {
  return async (cwd, args, options = {}) => {
    const result = spawnGit(cwd, args, {
      baseEnv: options.env || process.env,
      spawnOpts: { input: options.input, timeout: options.timeout, maxBuffer: 16 * 1024 * 1024 },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error };
  };
}

function shippedDecision(commitHash) {
  return buildReportIngestion({
    report: { status: 'Shipped', summary: 'Landed the change.', commit: commitHash },
  });
}

function partialDecision() {
  return buildReportIngestion({
    report: { status: 'Partial', summary: 'Ran out of time.', commit: null },
  });
}

function makeQueueSetVerdictSpy(result = { changed: true, row: {} }) {
  const calls = [];
  const fn = (rowId, verdict, options) => {
    calls.push({ rowId, verdict, options });
    return result;
  };
  fn.calls = calls;
  return fn;
}

test('a Shipped report whose commit content is on master settles as shipped/integration_evidence with no process registered', async () => {
  const decision = shippedDecision(shippedOnMaster);
  assert.equal(decision.ingested, true, 'fixture decision must actually ingest');
  const queueSetVerdict = makeQueueSetVerdictSpy();
  const row = { id: 4242, project: 'orbit' }; // no verdict, no process/session/ownership fields at all
  const result = await applyAgentReportVerdict(row, decision, null, {
    queueSetVerdict,
    projectRoot: fixtureRoot,
    project: { canonicalBranch: 'master' },
    runGit: testRunGit(),
  });

  assert.equal(result.changed, true);
  assert.equal(result.deferred, false);
  assert.equal(queueSetVerdict.calls.length, 1, 'settled without any process/session/ownership/liveness lookup');
  const call = queueSetVerdict.calls[0];
  assert.equal(call.rowId, 4242);
  assert.equal(call.verdict, 'shipped');
  assert.equal(call.options.source, 'integration_evidence');
  assert.equal(call.options.evidence.writer, 'report-time-git-settler');
  assert.equal(call.options.evidence.integrationMethod, 'content_replay_merged');
  assert.equal(call.options.evidence.commit, shippedOnMaster);
  assert.equal(call.options.terminalReason.state, 'SHIPPED');
});

test('an unmerged commit leaves the row untouched (deferred, unchanged)', async () => {
  const decision = shippedDecision(unmergedCommit);
  assert.equal(decision.ingested, true);
  const queueSetVerdict = makeQueueSetVerdictSpy();
  const row = { id: 4243, project: 'orbit' };
  const result = await applyAgentReportVerdict(row, decision, null, {
    queueSetVerdict,
    projectRoot: fixtureRoot,
    project: { canonicalBranch: 'master' },
    runGit: testRunGit(),
  });

  assert.equal(result.changed, false);
  assert.equal(result.deferred, true);
  assert.equal(result.reason, 'awaiting-completion-evidence');
  assert.equal(queueSetVerdict.calls.length, 0, 'unmerged content must never settle the row');
});

test('undetermined (unresolvable repo) also leaves the row untouched, matching legacy pre-#7080 callers', async () => {
  const decision = shippedDecision(shippedOnMaster);
  const queueSetVerdict = makeQueueSetVerdictSpy();
  const row = { id: 4244, project: 'orbit_missing' };
  const result = await applyAgentReportVerdict(row, decision, null, {
    queueSetVerdict,
    projectRoot: null, // repo path unresolvable — legacy callers never supplied one
    project: {},
    runGit: testRunGit(),
  });

  assert.equal(result.changed, false);
  assert.equal(result.deferred, true);
  assert.equal(queueSetVerdict.calls.length, 0);
});

test('a row that already carries a terminal verdict is never rewritten (no downgrade, no re-ship)', async () => {
  const decision = shippedDecision(shippedOnMaster);
  const queueSetVerdict = makeQueueSetVerdictSpy();
  const row = { id: 4245, project: 'orbit', verdict: 'failed' }; // already terminal
  const result = await applyAgentReportVerdict(row, decision, null, {
    queueSetVerdict,
    projectRoot: fixtureRoot,
    project: { canonicalBranch: 'master' },
    runGit: testRunGit(),
  });

  assert.equal(result.changed, false);
  assert.equal(result.deferred, true);
  assert.equal(queueSetVerdict.calls.length, 0, 'a terminal row must never be re-settled, up or down');
});

test('a Partial report is never settled by the git predicate, even with a matching commit on master', async () => {
  const decision = partialDecision();
  assert.equal(decision.ingested, true);
  assert.equal(decision.status, 'partial');
  const queueSetVerdict = makeQueueSetVerdictSpy();
  const row = { id: 4246, project: 'orbit' };
  const result = await applyAgentReportVerdict(row, decision, null, {
    queueSetVerdict,
    projectRoot: fixtureRoot,
    project: { canonicalBranch: 'master' },
    runGit: testRunGit(),
  });

  assert.equal(result.changed, false);
  assert.equal(result.deferred, true);
  assert.equal(queueSetVerdict.calls.length, 0, 'Partial/Failed reports are not settled by the report-time git predicate');
});

test('legacy 3-positional-arg call shape (queueSetVerdict, no repo deps) still defers exactly as before #7080-wiring', async () => {
  // Existing callers (tests/finalization-agent-report-policy-replay.test.mjs,
  // tests/finalization-parked-pty-q9599-replay.test.mjs) call
  // applyAgentReportVerdict(row, decision, queueSetVerdict) with no 4th deps
  // arg at all. Without a resolvable projectRoot the settler must still be a
  // pure no-op, preserving their asserted 'deferred: true' behavior.
  const decision = shippedDecision(shippedOnMaster);
  const queueSetVerdict = makeQueueSetVerdictSpy();
  const result = await applyAgentReportVerdict({ id: 9596, project: 'orbit_commit_only' }, decision, queueSetVerdict);
  assert.equal(result.changed, false);
  assert.equal(result.deferred, true);
  assert.equal(result.reason, 'awaiting-completion-evidence');
  assert.equal(queueSetVerdict.calls.length, 0);
});
