import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  deriveCompletionLogWriteVerdict,
  UNVERIFIED_COMPLETION_LOG_STATUS,
} from '../src/completion-log-truth.js';
import { appendMainEntry, correctCompletionRowFromAuthority } from '../src/completion-log.js';
import { buildCompletionLogEntry } from '../src/worktree-run-integration.js';
import { reconcileShippedCompletionEntries } from '../src/ship-divergence.js';

const TEST_ROOT = resolve('.orbit/tmp');
mkdirSync(TEST_ROOT, { recursive: true });

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: process.platform === 'win32',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function canonicalEvidence(publishState) {
  return {
    terminalState: 'SHIPPED',
    publishState,
    commitEvidence: {
      hash: 'a'.repeat(40),
      attributed: true,
      reachable: true,
      authoritativeRef: 'refs/heads/master',
    },
  };
}

test('completion-log write verdict requires canonical resolver push proof', () => {
  const localOnly = deriveCompletionLogWriteVerdict({
    queueRowId: 6326,
    canonicalEvidence: canonicalEvidence('COMMITTED_NOT_PUSHED'),
    agentStatus: 'Shipped',
  });
  assert.equal(localOnly.status, 'partial');
  assert.equal(localOnly.statusLine, '⚠️ Committed Locally');

  const pushed = deriveCompletionLogWriteVerdict({
    queueRowId: 6326,
    canonicalEvidence: canonicalEvidence('PUSHED'),
    agentStatus: 'Failed',
  });
  assert.equal(pushed.status, 'completed');
  assert.equal(pushed.statusLine, '✅ Shipped');
  assert.equal(pushed.reportedStatus, 'Failed', 'agent claim remains narrative only');
});

test('a settled shipped row projects its remote-confirmed commit instead of stale partial input', () => {
  const commit = 'c'.repeat(40);
  const row = {
    verdict: 'partial',
    integrated_commit_hash: commit,
    integration_push_state: 'pushed',
    push_confirmed_at: 'confirmed',
    terminal_reason: JSON.stringify({
      state: 'SHIPPED',
      evidence: { integrationCommit: commit, remoteConfirmed: true },
    }),
  };
  const verdict = deriveCompletionLogWriteVerdict({
    queueRowId: 7471,
    row,
    agentStatus: 'partial',
  });
  assert.equal(verdict.statusLine, '✅ Shipped');
  assert.equal(verdict.commitHash, commit);

  const entry = buildCompletionLogEntry({
    queueRowId: 7471,
    promptNumber: 7471,
    status: 'partial',
    canonicalRow: row,
  });
  assert.match(entry, /\*\*Status:\*\* ✅ Shipped/);
  assert.match(entry, new RegExp(`\\*\\*Commit:\\*\\* ${commit}`));
  assert.doesNotMatch(entry, /\*\*Commit:\*\* none/);
  const dir = mkdtempSync(join(TEST_ROOT, 'completion-integration-fallback-'));
  try {
    const logPath = join(dir, 'COMPLETION_LOG.md');
    writeFileSync(logPath, entry);
    const correction = correctCompletionRowFromAuthority(logPath, { ...row, prompt_number: '7471' });
    assert.equal(correction.commit, commit, 'correction shares the integration-only fallback');
    assert.equal(correction.changed, false);
    assert.equal(readFileSync(logPath, 'utf8'), entry);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('published work keeps the agent Partial report and names the run commit', () => {
  const runCommit = 'd'.repeat(40);
  const integrationCommit = 'e'.repeat(40);
  const row = {
    verdict: 'shipped', report_status: 'Partial',
    run_commit_hash: runCommit, integrated_commit_hash: integrationCommit,
    integration_push_state: 'pushed', push_confirmed_at: 'confirmed',
    terminal_reason: JSON.stringify({ state: 'SHIPPED', evidence: { remoteConfirmed: true } }),
  };
  const verdict = deriveCompletionLogWriteVerdict({ queueRowId: 7826, row });
  assert.equal(verdict.status, 'partial');
  assert.equal(verdict.commitHash, runCommit);
  const entry = buildCompletionLogEntry({ queueRowId: 7826, promptNumber: 7826, canonicalRow: row });
  assert.match(entry, /\*\*Status:\*\* ⚠️ Partial/);
  assert.match(entry, new RegExp(`\\*\\*Commit:\\*\\* ${runCommit}`));
});

test('a settled published fact projects Shipped with its run commit when push is not required', () => {
  const commit = 'f'.repeat(40);
  const row = {
    verdict: 'shipped', report_status: 'Shipped',
    run_commit_hash: commit, integrated_commit_hash: commit,
    integration_push_state: 'not-required',
    terminal_reason: JSON.stringify({
      state: 'SHIPPED', evidence: { completionFacts: { published: 'yes' } },
    }),
  };
  const verdict = deriveCompletionLogWriteVerdict({ queueRowId: 6, row });
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.commitHash, commit);
});

test('a legacy shipped row with a Partial report keeps Partial after publication', () => {
  const runCommit = '1'.repeat(40);
  const integrationCommit = '2'.repeat(40);
  const row = {
    verdict: 'shipped', report_status: 'Partial',
    run_commit_hash: runCommit, integrated_commit_hash: integrationCommit,
    integration_push_state: 'integrated-awaiting-push',
    terminal_reason: JSON.stringify({
      state: 'SHIPPED', evidence: { completionFacts: { published: 'yes' } },
    }),
  };
  const verdict = deriveCompletionLogWriteVerdict({ queueRowId: 7826, row });
  assert.equal(verdict.status, 'partial');
  assert.equal(verdict.commitHash, runCommit);
});

test('outside-Orbit completion entries are unverified at both entry builders', () => {
  const dir = mkdtempSync(join(TEST_ROOT, 'completion-unverified-'));
  try {
    const logPath = join(dir, 'COMPLETION_LOG.md');
    appendMainEntry(logPath, [
      '## PROMPT #77 — manual run',
      '**Status:** ✅ Shipped',
      '**Date:** 2026-08-14',
      '**Commit:** abc1234',
      '**Files changed:** x.js',
      '**Notes:** agent assertion',
      '',
      '---',
      '',
    ].join('\n'));
    const written = readFileSync(logPath, 'utf8');
    assert.match(written, new RegExp(`\\*\\*Status:\\*\\* ${UNVERIFIED_COMPLETION_LOG_STATUS}`));
    assert.match(written, /Outside Orbit; canonical status unverified/);
    assert.doesNotMatch(written, /\*\*Status:\*\* ✅ Shipped/);

    const built = buildCompletionLogEntry({
      promptNumber: 78,
      description: 'manual builder',
      status: 'completed',
      implementationCommit: 'b'.repeat(40),
    });
    assert.match(built, new RegExp(`\\*\\*Status:\\*\\* ${UNVERIFIED_COMPLETION_LOG_STATUS}`));
    assert.doesNotMatch(built, /\*\*Status:\*\* ✅ Shipped/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('report-only reconciliation finds missing origin, canonical, and object truth without mutation', async () => {
  const dir = mkdtempSync(join(TEST_ROOT, 'completion-reconcile-'));
  const repo = join(dir, 'repo');
  const bare = join(dir, 'origin.git');
  mkdirSync(repo, { recursive: true });
  try {
    git(dir, ['init', '--bare', bare]);
    git(repo, ['init', '-b', 'master']);
    git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
    git(repo, ['config', 'user.name', 'Orbit Test']);
    git(repo, ['remote', 'add', 'origin', bare]);

    writeFileSync(join(repo, 'work.txt'), 'pushed\n');
    git(repo, ['add', 'work.txt']);
    git(repo, ['commit', '-m', 'pushed']);
    const pushed = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['push', '--no-verify', '-u', 'origin', 'master']);

    writeFileSync(join(repo, 'work.txt'), 'local only\n');
    git(repo, ['commit', '-am', 'local only']);
    const localOnly = git(repo, ['rev-parse', 'HEAD']);

    git(repo, ['switch', '-c', 'topic']);
    writeFileSync(join(repo, 'topic.txt'), 'topic\n');
    git(repo, ['add', 'topic.txt']);
    git(repo, ['commit', '-m', 'topic only']);
    const topicOnly = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['switch', 'master']);

    const logPath = join(repo, 'COMPLETION_LOG.md');
    const entry = (number, commit, status = '✅ Shipped') => [
      `## PROMPT #${number} — truth fixture`,
      `**Status:** ${status}`,
      '**Date:** 2026-08-14',
      `**Commit:** ${commit}`,
      '**Files changed:** work.txt',
      '**Notes:** fixture',
      '',
      '---',
      '',
    ].join('\n');
    writeFileSync(logPath, [
      entry(1, pushed),
      entry(2, localOnly),
      entry(3, topicOnly),
      entry(4, 'f'.repeat(40)),
      entry(5, localOnly, '⚠️ Partial'),
    ].join('\n'));
    const before = readFileSync(logPath, 'utf8');

    const report = await reconcileShippedCompletionEntries({
      projectPath: repo,
      completionLogPath: logPath,
      canonicalRef: 'refs/heads/master',
      originRef: 'refs/remotes/origin/master',
    });

    assert.equal(report.reportOnly, true);
    assert.equal(report.shippedEntriesChecked, 4);
    assert.equal(report.divergentEntries, 3);
    assert.deepEqual(report.findings.find((item) => item.promptNumber === '2').reasons, ['COMMIT_MISSING_FROM_ORIGIN']);
    assert.deepEqual(report.findings.find((item) => item.promptNumber === '3').reasons, [
      'COMMIT_MISSING_FROM_CANONICAL_REF',
      'COMMIT_MISSING_FROM_ORIGIN',
    ]);
    assert.deepEqual(report.findings.find((item) => item.promptNumber === '4').reasons, ['COMMIT_ABSENT']);
    assert.equal(readFileSync(logPath, 'utf8'), before, 'reconciliation must not mutate the log');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
