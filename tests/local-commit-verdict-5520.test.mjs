import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git as sanitizedGit } from './helpers/git.mjs';

import { inspectCommitPublishState, PUBLISH_STATES } from '../src/git-publish-state.js';
import {
  buildCanonicalVerdictResult,
  canonicalVerdictResultFromRow,
  resolveLocalCommitReachability,
} from '../src/local-commit-verdict.js';
import { buildTerminalCardCopy } from '../src/completion-summary-resolver.js';
import { resolveDisplayedOutcome } from '../src/displayed-outcome.js';
import { resolveVerdict } from '../src/queue.js';
import { runCompletionVerdictReconcileRows } from '../src/completion-verdict-reconcile.js';

function git(cwd, ...args) {
  return sanitizedGit(cwd, args, { MEMTRACE_PRECOMMIT: 'off' });
}

function topology() {
  const root = mkdtempSync(join(process.cwd(), '.tmp-verdict-5520-'));
  const origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  const local = join(root, 'local');
  mkdirSync(seed);
  git(root, 'init', '--bare', origin);
  git(seed, 'init', '-b', 'main');
  git(seed, 'config', 'core.hooksPath', '.git/no-hooks');
  git(seed, 'config', 'user.name', 'Orbit Test');
  git(seed, 'config', 'user.email', 'orbit@example.test');
  writeFileSync(join(seed, 'fixture.txt'), 'base\n');
  git(seed, 'add', 'fixture.txt');
  git(seed, 'commit', '-m', '[Fixture] Prompt #123 — base');
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', '-u', 'origin', 'main');
  git(root, 'clone', '-b', 'main', origin, local);
  git(local, 'config', 'user.name', 'Orbit Test');
  git(local, 'config', 'user.email', 'orbit@example.test');
  git(local, 'config', 'core.hooksPath', '.git/no-hooks');
  writeFileSync(join(local, 'fixture.txt'), 'base\nlocal work\n');
  git(local, 'add', 'fixture.txt');
  git(local, 'commit', '-m', '[Fixture] Prompt #123a — attributed local work');
  return { root, origin, local, commit: git(local, 'rev-parse', 'HEAD') };
}

test('real topology: local reachable/unpushed is Shipped everywhere and push changes only support state', async (t) => {
  const fixture = topology();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const project = { settings: { worktree: { canonicalBranch: 'main' } }, gitPublish: { mode: 'commit-only' } };
  const reachability = await resolveLocalCommitReachability({
    registeredRoot: fixture.local,
    project,
    candidates: [{ hash: fixture.commit.slice(0, 12), attributed: true, source: 'row.commit_verified_hash' }],
  });
  assert.deepEqual({ attributed: reachability.attributed, reachable: reachability.reachable }, { attributed: true, reachable: true });
  assert.equal(reachability.hash, fixture.commit);
  assert.equal(reachability.authoritativeRef, 'configured-canonical-branch:refs/heads/main');

  const beforePublish = await inspectCommitPublishState({ cwd: fixture.local, commit: fixture.commit, project, forceRefresh: true });
  assert.equal(beforePublish.state, PUBLISH_STATES.COMMITTED_NOT_PUSHED);
  const before = buildCanonicalVerdictResult({ terminalState: 'SHIPPED', commitEvidence: reachability, publishEvidence: beforePublish });
  assert.equal(before.terminalState, 'SHIPPED');
  assert.equal(before.publishState, 'POLICY_NOT_REQUIRED');

  const row = {
    status: 'partial',
    verdict: 'partial',
    commit_verified_hash: fixture.commit,
    terminal_reason: JSON.stringify({ state: 'SHIPPED', evidence: { canonicalVerdict: before } }),
  };
  assert.equal(resolveVerdict(row), 'shipped');
  const api = resolveDisplayedOutcome({ row });
  assert.equal(api.verdict, 'shipped');
  assert.equal(api.status, 'completed');
  assert.equal(api.canonicalVerdict.publishState, 'POLICY_NOT_REQUIRED');
  const summary = buildTerminalCardCopy({ terminalReason: JSON.parse(row.terminal_reason) });
  assert.equal(summary.primary, 'Shipped');
  assert.equal(summary.secondary, null);

  git(fixture.local, 'push', 'origin', 'main');
  const afterPublish = await inspectCommitPublishState({ cwd: fixture.local, commit: fixture.commit, project, forceRefresh: true });
  assert.equal(afterPublish.state, PUBLISH_STATES.SHIPPED);
  const after = buildCanonicalVerdictResult({ terminalState: 'SHIPPED', commitEvidence: reachability, publishEvidence: afterPublish });
  assert.equal(after.terminalState, before.terminalState);
  assert.equal(after.publishState, 'PUSHED');
});

test('registered primary checkout HEAD is authoritative when no canonical branch is configured', async (t) => {
  const fixture = topology();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const result = await resolveLocalCommitReachability({
    registeredRoot: fixture.local,
    candidates: [{ hash: fixture.commit, attributed: true }],
  });
  assert.equal(result.reachable, true);
  assert.equal(result.authoritativeRef, 'registered-primary-checkout:HEAD');
});

test('a push-required dependency is satisfied by origin even when the local branch is stale', async (t) => {
  const fixture = topology();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  git(fixture.local, 'push', 'origin', 'main');
  git(fixture.local, 'reset', '--hard', 'HEAD^');
  const result = await resolveLocalCommitReachability({
    registeredRoot: fixture.local,
    project: { gitPublish: { mode: 'push-upstream', branch: 'main' } },
    candidates: [{ hash: fixture.commit, attributed: true }],
  });
  assert.equal(result.reachable, true);
  assert.equal(result.authoritativeRef, 'configured-publication-ref:refs/remotes/origin/main');
});

test('no exact commit and ambiguous abbreviation fail closed', async () => {
  const calls = [];
  const runGit = async (args) => {
    calls.push(args);
    if (args[0] === 'rev-parse' && args[2] === 'HEAD^{commit}') return { status: 0, stdout: `${'a'.repeat(40)}\n` };
    return { status: 128, stderr: 'short object ID is ambiguous' };
  };
  const missing = await resolveLocalCommitReachability({ registeredRoot: 'registered-root', candidates: [], runGit });
  assert.equal(missing.attributed, false);
  assert.equal(missing.reachable, false);
  const ambiguous = await resolveLocalCommitReachability({
    registeredRoot: 'registered-root',
    candidates: [{ hash: 'abcdef1', attributed: true }],
    runGit,
  });
  assert.equal(ambiguous.attributed, false);
  assert.equal(ambiguous.reachable, false);
  assert.ok(calls.length >= 3);
});

test('git timeout preserves the existing verdict and records uncertainty', async () => {
  const runGit = async () => ({ status: -1, error: { code: 'ETIMEDOUT' }, stderr: 'timed out' });
  const evidence = await resolveLocalCommitReachability({
    registeredRoot: 'registered-root',
    candidates: [{ hash: 'a'.repeat(40), attributed: true }],
    runGit,
  });
  assert.equal(evidence.reachable, 'unknown');
  const canonical = buildCanonicalVerdictResult({
    terminalState: 'SHIPPED',
    commitEvidence: evidence,
    reconciliationUncertainty: evidence.uncertainty,
  });
  assert.equal(canonical.terminalState, 'SHIPPED');
  assert.equal(canonical.commitEvidence.reachable, 'unknown');
  assert.ok(canonical.reconciliationUncertainty);
});

test('one reconcile cache avoids repeated git work for the same authoritative ref and commit', async () => {
  const full = 'b'.repeat(40);
  let calls = 0;
  const runGit = async (args) => {
    calls++;
    if (args[0] === 'rev-parse') return { status: 0, stdout: `${full}\n` };
    if (args[0] === 'merge-base') return { status: 0 };
    return { status: 2 };
  };
  const cache = new Map();
  const input = {
    registeredRoot: 'registered-root',
    project: { settings: { worktree: { canonicalBranch: 'main' } } },
    candidates: [{ hash: full.slice(0, 12), attributed: true }],
    runGit,
    cache,
  };
  assert.equal((await resolveLocalCommitReachability(input)).reachable, true);
  assert.equal((await resolveLocalCommitReachability(input)).reachable, true);
  assert.equal(calls, 3, 'ref resolve, abbreviation resolve, and ancestry check each run once');
});

test('bounded reconcile heals exact reachable contradiction once and preserves invariant sets', async (t) => {
  const fixture = topology();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const rows = [
    { id: 1, status: 'partial', verdict: 'partial', commit_verified_hash: fixture.commit, updated_at: 'unchanged' },
    { id: 2, status: 'partial', verdict: 'partial', commit_verified_hash: null, updated_at: 'genuinely-partial' },
    { id: 3, status: 'completed', verdict: 'shipped', commit_verified_hash: fixture.commit, updated_at: 'healed-before' },
  ];
  const genuinelyPartialBefore = new Set(rows.filter(row => !row.commit_verified_hash).map(row => row.id));
  const previouslyHealed = new Set(rows.filter(row => row.verdict === 'shipped').map(row => row.id));
  const cache = new Map();
  let mutations = 0;
  const runPass = () => runCompletionVerdictReconcileRows({
    rows,
    classifyRow: row => row.status === 'partial' && row.commit_verified_hash ? 'resolve' : 'settled',
    resolveRow: row => resolveLocalCommitReachability({
      registeredRoot: fixture.local,
      project: { settings: { worktree: { canonicalBranch: 'main' } } },
      candidates: [{ hash: row.commit_verified_hash, attributed: true }],
      cache,
    }),
    applyResolvedRow: (row, evidence) => {
      if (evidence.attributed && evidence.reachable === true && row.status !== 'completed') {
        row.status = 'completed';
        row.verdict = 'shipped';
        mutations++;
        return { corrected: 1 };
      }
      return { corrected: 0 };
    },
    maxResolves: 1,
    maxResolveWorkMs: 5_000,
    yieldEveryRows: 1,
    yieldToEventLoop: async () => {},
  });
  const first = await runPass();
  assert.equal(first.corrected, 1);
  assert.equal(first.resolved, 1);
  const second = await runPass();
  assert.equal(second.corrected, 0);
  assert.equal(mutations, 1);
  assert.equal(rows[0].updated_at, 'unchanged');
  for (const id of genuinelyPartialBefore) assert.notEqual(rows.find(row => row.id === id).verdict, 'shipped');
  for (const id of previouslyHealed) assert.equal(rows.find(row => row.id === id).verdict, 'shipped');
  const counts = rows.reduce((acc, row) => {
    acc[resolveVerdict(row)] = (acc[resolveVerdict(row)] || 0) + 1;
    return acc;
  }, {});
  assert.deepEqual(counts, { shipped: 2, partial: 1 });
  assert.equal(canonicalVerdictResultFromRow({ terminalReason: { evidence: { canonicalVerdict: buildCanonicalVerdictResult({ terminalState: 'SHIPPED', commitEvidence: { hash: fixture.commit, attributed: true, reachable: true, authoritativeRef: 'configured-canonical-branch:refs/heads/main' }, publishEvidence: 'COMMITTED_NOT_PUSHED' }) } } }).terminalState, 'SHIPPED');
});
