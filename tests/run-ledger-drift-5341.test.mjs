import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { git as sanitizedGit } from './helpers/git.mjs';

import {
  collectCommittedFilesFromGit,
  computeClaimCommitDrift,
  finalizeRun,
} from '../src/queue-finalization.js';

function makeTmpDir() {
  const dir = join(tmpdir(), `orbit-ledger-5341-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function git(cwd, ...args) {
  return sanitizedGit(cwd, ['-c', 'core.hooksPath=', ...args]);
}

function commitFile(repo, path, content, message) {
  writeFileSync(join(repo, path), content, 'utf8');
  git(repo, 'add', path);
  git(repo, 'commit', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

test('collectCommittedFilesFromGit unions multiple commits and expands merge commits', async () => {
  const repo = makeTmpDir();
  try {
    git(repo, 'init');
    const baseBranch = git(repo, 'branch', '--show-current');
    git(repo, 'config', 'user.email', 'orbit-test@example.com');
    git(repo, 'config', 'user.name', 'Orbit Test');
    git(repo, 'config', 'core.autocrlf', 'false');
    commitFile(repo, 'base.txt', 'base\n', 'base');

    git(repo, 'checkout', '-b', 'feature');
    const featureHash = commitFile(repo, 'feature.txt', 'feature\n', 'feature');
    git(repo, 'checkout', baseBranch);
    const masterHash = commitFile(repo, 'master.txt', 'master\n', 'master');
    git(repo, 'merge', '--no-ff', 'feature', '-m', 'merge feature');
    const mergeHash = git(repo, 'rev-parse', 'HEAD');

    const multiple = await collectCommittedFilesFromGit(repo, [featureHash, masterHash]);
    assert.equal(multiple.complete, true);
    assert.deepEqual(multiple.files, ['feature.txt', 'master.txt']);

    const merge = await collectCommittedFilesFromGit(repo, [mergeHash]);
    assert.equal(merge.complete, true);
    assert.deepEqual(merge.files, ['feature.txt', 'master.txt']);

    assert.deepEqual(await collectCommittedFilesFromGit(repo, []), { files: [], complete: true });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('computeClaimCommitDrift records missing and extra paths but ignores an empty claim', () => {
  assert.deepEqual(
    computeClaimCommitDrift({
      claimedFiles: ['src/a.js', 'src/missing.js'],
      committedFiles: ['src/a.js', 'src/extra.js'],
      expectsCommit: true,
    }),
    {
      reasons: ['claim-not-committed', 'committed-not-claimed'],
      claimNotCommitted: ['src/missing.js'],
      committedNotClaimed: ['src/extra.js'],
    },
  );
  assert.deepEqual(
    computeClaimCommitDrift({ claimedFiles: [], committedFiles: ['src/extra.js'], expectsCommit: true }),
    { reasons: [], claimNotCommitted: [], committedNotClaimed: [] },
  );
});

async function finalizeCase({ claimedFiles, committedFiles, withCommit = true }) {
  const dir = makeTmpDir();
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'orbit-test@example.com');
  git(dir, 'config', 'user.name', 'Orbit Test');
  git(dir, 'config', 'core.autocrlf', 'false');
  mkdirSync(join(dir, 'src'), { recursive: true });
  const hash = commitFile(dir, 'src/run-ledger.js', 'export {};\n', '[Orbit] Prompt #5341 — Run ledger drift');
  const resultPath = join(dir, 'run.result.json');
  const promptLogPath = join(dir, '5341-orbit--q5341.log');
  writeFileSync(promptLogPath, 'normal prompt output\n', 'utf8');
  writeFileSync(resultPath, JSON.stringify({
    schemaVersion: 1,
    queueRowId: 5341,
    promptNumber: '5341',
    exitCode: 0,
    headBefore: hash,
    headAfter: hash,
    commits: withCommit ? [{
      hash,
      committedAt: '2026-07-16T20:01:00.000Z',
      message: '[Orbit] Prompt #5341 — Run ledger drift',
    }] : [],
    runFileGitTruth: true,
    agentSummary: 'Recorded run ledger evidence.',
    promptLogPath,
    expectsCommit: true,
  }), 'utf8');

  let completionOptions = null;
  let ledgerRow = null;
  const result = await finalizeRun(5341, resultPath, {
    slug: 'orbit',
    projectRoot: dir,
    row: {
      prompt_number: '5341',
      content: '[Orbit] Prompt #5341 — Run ledger drift',
      started_at: '2026-07-16T20:00:00.000Z',
      runner: 'codex',
      model: 'gpt-5',
      expected_outcome: 'commit',
      outcome_paths: JSON.stringify(claimedFiles),
    },
    completionLogEntries: [],
    isClaimedByOther: () => false,
    isCommitReachable: () => true,
    collectCommittedFiles: async () => ({ files: committedFiles, complete: true }),
    appendCompletionEntry: async (...args) => {
      completionOptions = args[7];
      return true;
    },
    ledgerWrite: row => { ledgerRow = row; },
  });
  return { dir, result, completionOptions, ledgerRow };
}

test('finalizeRun stores committed files and records only real claim drift', async () => {
  const cases = [];
  try {
    const matching = await finalizeCase({
      claimedFiles: ['src/a.js'],
      committedFiles: ['src/a.js'],
    });
    cases.push(matching);
    assert.deepEqual(JSON.parse(matching.ledgerRow.committed_files), ['src/a.js']);
    assert.equal(JSON.parse(matching.ledgerRow.status_reasons).drift, undefined);

    const nothing = await finalizeCase({
      claimedFiles: ['src/a.js'],
      committedFiles: [],
      withCommit: false,
    });
    cases.push(nothing);
    const nothingReasons = JSON.parse(nothing.ledgerRow.status_reasons);
    assert.deepEqual(JSON.parse(nothing.ledgerRow.committed_files), []);
    assert.equal(nothingReasons.reasons.includes('claimed-nothing-committed'), true);
    assert.equal(nothingReasons.drift['claimed-nothing-committed'], true);
    assert.deepEqual(nothingReasons.drift['claim-not-committed'], ['src/a.js']);
    assert.equal(nothing.completionOptions.reasons.includes('claimed-nothing-committed'), true);

    const noClaim = await finalizeCase({
      claimedFiles: [],
      committedFiles: ['src/a.js'],
    });
    cases.push(noClaim);
    assert.deepEqual(JSON.parse(noClaim.ledgerRow.committed_files), ['src/a.js']);
    assert.equal(JSON.parse(noClaim.ledgerRow.status_reasons).drift, undefined);

    const extra = await finalizeCase({
      claimedFiles: ['src/a.js'],
      committedFiles: ['src/a.js', 'src/extra.js'],
    });
    cases.push(extra);
    const extraReasons = JSON.parse(extra.ledgerRow.status_reasons);
    assert.deepEqual(extraReasons.drift['committed-not-claimed'], ['src/extra.js']);
    assert.deepEqual(extraReasons.drift['claim-not-committed'], []);
  } finally {
    for (const item of cases) rmSync(item.dir, { recursive: true, force: true });
  }
});
