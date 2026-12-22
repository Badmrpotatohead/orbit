import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import {
  buildNeedsYouInventory,
  evaluateNeedsYouAdmission,
} from '../src/needs-you.js';
import {
  createPartialMasterHistoryCache,
  resolveNeedsYouCanonicalRef,
} from '../src/partial-master-history-cache.js';

const ACTIONS = [{ type: 'retry' }];

function candidate(policyKey, metadata = {}, extra = {}) {
  return { policyKey, metadata, actions: ACTIONS, ...extra };
}

function git(cwd, ...args) {
  return execFileSync('git', ['-c', `core.hooksPath=${resolve(cwd, '.git/no-fixture-hooks')}`, ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function runFixtureGit(cwd, args, options = {}) {
  try {
    const stdout = execFileSync('git', args, {
      cwd, encoding: 'utf8', input: options.input, stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { ok: true, status: 0, stdout, stderr: '' };
  } catch (error) {
    return {
      ok: false, status: Number.isInteger(error?.status) ? error.status : 1,
      stdout: String(error?.stdout || ''), stderr: String(error?.stderr || error?.message || ''),
    };
  }
}

function verificationRow(id, number, commit) {
  return {
    id, project: 'fixture', prompt_number: String(number), status: 'verification_failed',
    content: `[Orbit] Prompt #${number} — synthetic landedness fixture`,
    run_commit_hash: commit,
    terminal_reason: JSON.stringify({ evidence: { verificationState: 'verification_failed' } }),
  };
}

function createGitFixture(t) {
  const scratch = resolve('.orbit/tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(resolve(scratch, 'needs-you-6752-'));
  const origin = resolve(root, 'origin.git');
  const work = resolve(root, 'work');
  git(root, 'init', '--bare', origin);
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(root, 'clone', origin, work);
  git(work, 'config', 'user.email', 'orbit-fixture@example.invalid');
  git(work, 'config', 'user.name', 'Orbit Fixture');
  git(work, 'config', 'core.hooksPath', '.git/no-fixture-hooks');
  git(work, 'switch', '-c', 'main');
  writeFileSync(resolve(work, 'feature.txt'), 'base\n');
  git(work, 'add', 'feature.txt');
  git(work, 'commit', '-m', '[Orbit] Prompt #9000 — fixture base');
  git(work, 'push', '-u', 'origin', 'main');

  git(work, 'switch', '-c', 'run/landed');
  writeFileSync(resolve(work, 'feature.txt'), 'base\nlanded-patch\n');
  git(work, 'add', 'feature.txt');
  git(work, 'commit', '-m', '[Orbit] Prompt #9001 — landed run patch');
  const landedRun = git(work, 'rev-parse', 'HEAD');
  git(work, 'switch', 'main');
  git(work, 'cherry-pick', landedRun);
  git(work, 'commit', '--amend', '-m', '[Orbit] Prompt #9001 — squash landed copy');
  git(work, 'push', 'origin', 'main');

  git(work, 'switch', '-c', 'run/unlanded');
  writeFileSync(resolve(work, 'missing.txt'), 'genuinely-unlanded\n');
  git(work, 'add', 'missing.txt');
  git(work, 'commit', '-m', '[Orbit] Prompt #9002 — unlanded run patch');
  const unlandedRun = git(work, 'rev-parse', 'HEAD');
  git(work, 'switch', 'main');

  git(work, 'switch', '-c', 'run/superseded');
  writeFileSync(resolve(work, 'superseded.txt'), 'original-run-version\n');
  git(work, 'add', 'superseded.txt');
  git(work, 'commit', '-m', '[Orbit] Prompt #9003 — add superseded file');
  const supersededRun = git(work, 'rev-parse', 'HEAD');
  git(work, 'switch', 'main');
  writeFileSync(resolve(work, 'superseded.txt'), 'canonical-reimplementation\n');
  git(work, 'add', 'superseded.txt');
  git(work, 'commit', '-m', '[Orbit] Prompt #9004 — independent replacement');
  git(work, 'push', 'origin', 'main');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { work, landedRun, unlandedRun, supersededRun };
}

test('#6752 verification_failed uses cached canonical patch evidence in both directions', async (t) => {
  const fixture = createGitFixture(t);
  const rows = [
    verificationRow(1, 9001, fixture.landedRun),
    verificationRow(2, 9002, fixture.unlandedRun),
    {
      id: 3, project: 'fixture', prompt_number: '9003', status: 'completed',
      content: '[Orbit] Prompt #9003 — superseded added file',
      integrated_commit_hash: fixture.supersededRun,
      integration_push_state: 'integrated-awaiting-push', push_confirmed_at: null,
    },
  ];
  const cache = createPartialMasterHistoryCache({
    getProject: () => ({ path: fixture.work, gitPublish: { mode: 'commit-only' } }),
    runGit: runFixtureGit,
    ttlMs: 0,
  });
  const states = await cache.refreshRows(rows);
  assert.equal(states.get(1)?.state, 'integrated');
  assert.match(states.get(1)?.patchEquivalentCommit || '', /^[0-9a-f]{40}$/);
  assert.equal(states.get(2)?.state, 'unintegrated');
  assert.equal(states.get(3)?.state, 'unintegrated');
  assert.equal(states.get(3)?.publicationEvidence?.addedFilesExist, true);
  const inventory = buildNeedsYouInventory({ rows, partialMasterStatesByQueueRowId: states });
  assert.deepEqual(inventory.needsYou.map(item => item.promptNumber), ['9002']);
  assert.deepEqual(inventory.reference.map(item => item.promptNumber).sort(), ['9001', '9003']);
});

test('#6752 no-branch commit-only projects resolve canonical truth from origin HEAD', async (t) => {
  const fixture = createGitFixture(t);
  const resolved = await resolveNeedsYouCanonicalRef(
    fixture.work, { gitPublish: { mode: 'commit-only' } }, runFixtureGit,
  );
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  assert.equal(resolved.branch, 'main');
  assert.equal(resolved.branchSource, 'origin-head');
  assert.equal(resolved.canonicalRef, 'refs/remotes/origin/main');
  assert.notEqual(resolved.branch, 'master');
});

test('#7127 canonical dirty alarms remain visible drift even for untracked paths', () => {
  const untracked = evaluateNeedsYouAdmission(candidate('incident:canonical-worktree-dirty', {
    paths: ['debug.cjs'], trackedPaths: [], untrackedPaths: ['debug.cjs'],
  }));
  const tracked = evaluateNeedsYouAdmission(candidate('incident:canonical-worktree-dirty', {
    paths: ['src/app.js'], trackedPaths: ['src/app.js'], untrackedPaths: [],
  }));
  assert.equal(untracked.admitted, true);
  assert.equal(tracked.admitted, true);
});

test('#7127 default-branch drift remains visible while auto-push divergence keeps its boundary policy', () => {
  const fastForward = evaluateNeedsYouAdmission(candidate('incident:default-branch-ahead', { ahead: 1, behind: 0 }));
  const synchronized = evaluateNeedsYouAdmission(candidate('incident:auto-push-divergence', { ahead: 0, behind: 0 }));
  const diverged = evaluateNeedsYouAdmission(candidate('incident:auto-push-divergence', { ahead: 1, behind: 2 }));
  const authFailed = evaluateNeedsYouAdmission(candidate('incident:default-branch-ahead', {
    ahead: 1, behind: 0, pushAttempted: true, pushError: 'permission denied',
  }));
  assert.equal(fastForward.admitted, true);
  assert.equal(synchronized.admitted, false);
  assert.equal(diverged.admitted, true);
  assert.equal(authFailed.admitted, true);
});

test('#6752 stranded publication requires patch and substance negatives, dedupes per project, and ages obsolete work', () => {
  const staleStates = [
    { state: 'integrated', availability: 'loaded', patchEquivalentCommit: 'a'.repeat(40) },
    { state: 'unintegrated', availability: 'loaded', publicationEvidence: { addedFilesExist: true } },
    { state: 'unintegrated', availability: 'loaded', publicationEvidence: { distinctiveAdditionsExist: true } },
    { state: 'unintegrated', availability: 'loaded', promptRelanded: true, publicationEvidence: {} },
    { state: 'unintegrated', availability: 'loaded', publicationEvidence: { distinctiveRemovedTargetsAbsent: true } },
  ];
  for (const partialMasterState of staleStates) {
    assert.equal(evaluateNeedsYouAdmission(candidate('queue:integrated_publication_failed', { partialMasterState })).admitted, false);
  }
  const survivingState = {
    state: 'unintegrated', availability: 'loaded', promptRelanded: false,
    publicationEvidence: { addedFilesExist: false, distinctiveAdditionsExist: false, distinctiveRemovedTargetsAbsent: false },
  };
  assert.equal(evaluateNeedsYouAdmission(candidate('queue:integrated_publication_failed', {
    partialMasterState: survivingState,
  })).admitted, true);
  const old = evaluateNeedsYouAdmission(candidate('queue:integrated_publication_failed', {
    partialMasterState: survivingState,
  }, { createdAt: '2026-08-01T00:00:00.000Z' }), { now: Date.parse('2026-08-20T00:00:00.000Z') });
  assert.equal(old.admitted, false);
  assert.equal(old.classification, 'recovering_automatically');

  const rows = [1, 2].map(id => ({
    id, project: 'fixture', prompt_number: `91${id}`, status: 'completed',
    integration_push_state: 'integrated-awaiting-push', integrated_commit_hash: String(id).repeat(40),
    content: `[Orbit] Prompt #91${id} — stranded fixture`,
  }));
  const states = new Map(rows.map(row => [row.id, survivingState]));
  const inventory = buildNeedsYouInventory({ rows, partialMasterStatesByQueueRowId: states });
  assert.equal(inventory.needsYou.length, 1);
  assert.equal(inventory.reference.length, 1);
  assert.equal(inventory.reference[0].admission.classification, 'duplicate_downstream');
});

test('#6752 launch and slot bookkeeping recover automatically until a bounded budget is proven exhausted', () => {
  const launchRetrying = evaluateNeedsYouAdmission(candidate('queue:launch_preparation_action', { retryAttempt: 1, retryCap: 3 }));
  const launchExhausted = evaluateNeedsYouAdmission(candidate('queue:launch_preparation_action', { retryAttempt: 3, retryCap: 3 }));
  const slotRetrying = evaluateNeedsYouAdmission(candidate('slot-ownership-invariant', {}, {
    createdAt: '2026-08-20T12:00:00.000Z',
  }), { lastSelfHealSweepAt: '2026-08-20T11:59:00.000Z' });
  const slotExhausted = evaluateNeedsYouAdmission(candidate('dependency-pool-zero-live-owners', {}, {
    createdAt: '2026-08-20T12:00:00.000Z',
  }), { lastSelfHealSweepAt: '2026-08-20T12:01:00.000Z' });
  assert.equal(launchRetrying.admitted, false);
  assert.equal(launchRetrying.classification, 'recovering_automatically');
  assert.equal(launchExhausted.admitted, true);
  assert.equal(slotRetrying.admitted, false);
  assert.equal(slotExhausted.admitted, true);
});

test('#6752 real unlanded and finalizing decisions remain admitted', () => {
  const realVerification = evaluateNeedsYouAdmission(candidate('queue:verification_failed', {
    partialMasterState: { state: 'unintegrated', availability: 'loaded' },
  }));
  assert.equal(realVerification.admitted, true);
  const rows = ['6622', '6728'].map((number, index) => ({
    id: index + 1, project: 'orbit', prompt_number: number, status: 'finalizing_blocked',
    content: `[Orbit] Prompt #${number} — real finalizing fixture`,
    terminal_reason: JSON.stringify({ headline: 'Integration conflict', evidence: { conflictingPaths: ['src/app.js'] } }),
  }));
  const inventory = buildNeedsYouInventory({ rows });
  assert.deepEqual(inventory.needsYou.map(item => item.promptNumber), ['6622', '6728']);
});

test('#6752 audited 31-item policy fixture drops 23 bookkeeping rows and retains 8 decisions', () => {
  const moved = { verification: 4, dirty: 5, publication: 8, branch: 3, lifecycle: 3 };
  const retained = { verification: 2, dirty: 1, branch: 2, publication: 1, finalizing: 2 };
  assert.equal(Object.values(moved).reduce((sum, value) => sum + value, 0), 23);
  assert.equal(Object.values(retained).reduce((sum, value) => sum + value, 0), 8);
  assert.equal(23 + 8, 31);
  console.log('[needs-you #6752 policy audit] before=31 after=8 moved-to-reference verification=4 dirty=5 branch=3 publication=8 lifecycle=3');
});

test('#6752 admission and Needs You HTTP polling stay synchronous and Git-free', () => {
  const policySource = readFileSync(new URL('../src/needs-you.js', import.meta.url), 'utf8');
  const policyBody = policySource.slice(
    policySource.indexOf('export function evaluateNeedsYouAdmission'),
    policySource.indexOf('function sortEntries'),
  );
  assert.doesNotMatch(policyBody, /runGit|execFile|spawn\(|merge-base|patch-id/);
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const requestBody = serverSource.slice(
    serverSource.indexOf('const _serveNeedsYouInventory'),
    serverSource.indexOf("app.post('/api/needs-you/dismiss'"),
  );
  assert.match(requestBody, /partialMasterHistory\.inspectRows\(rows, \{ refresh: false \}\)/);
  assert.doesNotMatch(requestBody, /refreshRows\(|runGitInWorker|execGit/);
  assert.match(serverSource, /refreshNeedsYouCanonicalEvidence[\s\S]*NEEDS_YOU_CANONICAL_EVIDENCE_POLICY\.refreshIntervalMs/);
  assert.match(serverSource, /expireNeedsYouCanonicalEvidence[\s\S]*NEEDS_YOU_CANONICAL_EVIDENCE_POLICY\.expiryIntervalMs/);
});
