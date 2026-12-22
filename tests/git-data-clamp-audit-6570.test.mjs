import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { inspectIntegrationWorktree, verifyIntegrationCandidate } from '../src/worktree-run-integration.js';
import { MAX_RETAINED_GIT_OUTPUT_CHARS } from '../src/worktree-run-isolation.js';
import { publishCanonicalCommit } from '../src/canonical-ref-publisher.js';
import { manifestPathFor, runRunnerCommit } from '../src/runner-commit.js';
import { guardCommittedBootIntegrity } from '../src/boot-integrity-guard.js';
import { defaultRunGitAsync } from '../src/worktree-run-isolation.js';
import { seedGit } from './helpers/git.mjs';

const TEST_ROOT = mkdtempSync(join(tmpdir(), 'orbit-git-data-clamp-6570-'));

after(() => rmSync(TEST_ROOT, { recursive: true, force: true }));

function clampLikeDefaultRunner(stdout, retainFullOutput) {
  const text = String(stdout || '');
  if (retainFullOutput || text.length <= MAX_RETAINED_GIT_OUTPUT_CHARS) {
    return { stdout: text, stdoutTruncated: false };
  }
  const marker = `\n[Orbit git stdout truncated: retained ${MAX_RETAINED_GIT_OUTPUT_CHARS} of ${text.length} characters]`;
  return {
    stdout: `${text.slice(0, MAX_RETAINED_GIT_OUTPUT_CHARS - marker.length)}${marker}`,
    stdoutTruncated: true,
  };
}

function result(stdout = '', options = {}) {
  return { ok: true, status: 0, stderr: '', ...clampLikeDefaultRunner(stdout, options.retainFullOutput) };
}

test('integration worktree inspection retains status records beyond the 64KB clamp', async () => {
  const latePath = 'late-material-change.txt';
  const status = `${Array.from({ length: 5000 }, (_, index) => `?? generated/${String(index).padStart(5, '0')}.txt\0`).join('')}?? ${latePath}\0`;
  assert.ok(status.length > MAX_RETAINED_GIT_OUTPUT_CHARS);

  const observed = await inspectIntegrationWorktree({
    integrationWorktree: TEST_ROOT,
    runGit(_cwd, args, options = {}) {
      if (args[0] === 'status') return result(status, options);
      if (args[0] === 'rev-parse') return { ok: false, status: 1, stdout: '', stderr: '' };
      throw new Error(`unexpected git command: ${args.join(' ')}`);
    },
  });

  assert.equal(observed.ok, false);
  assert.ok(observed.dirty.some(line => line.endsWith(latePath)));
});

test('integration candidate verification retains late changed paths and prompt tags beyond the clamp', async () => {
  const latePath = 'late-changed-path.txt';
  const changedPaths = `${Array.from({ length: 5000 }, (_, index) => `generated/${String(index).padStart(5, '0')}.txt`).join('\n')}\n${latePath}\n`;
  const subjects = `${'ordinary commit body\n'.repeat(5000)}[Orbit] Prompt #6570 — audit git data reads\n`;
  assert.ok(changedPaths.length > MAX_RETAINED_GIT_OUTPUT_CHARS);
  assert.ok(subjects.length > MAX_RETAINED_GIT_OUTPUT_CHARS);

  const observed = await verifyIntegrationCandidate({
    projectRoot: TEST_ROOT,
    integrationWorktree: TEST_ROOT,
    baselineCommit: 'a'.repeat(40),
    runHead: 'b'.repeat(40),
    mergeCommit: 'c'.repeat(40),
    canonicalTip: 'd'.repeat(40),
    promptNumber: 6570,
    requirePromptTag: true,
    integrationMethod: 'merge',
    runGit(_cwd, args, options = {}) {
      if (args[0] === 'merge-base') return result('', options);
      if (args[0] === 'diff' && args[1] === '--name-only') return result(changedPaths, options);
      if (args[0] === 'log') return result(subjects, options);
      throw new Error(`unexpected git command: ${args.join(' ')}`);
    },
  });

  assert.equal(observed.ok, true);
  assert.ok(observed.changedPaths.includes(latePath));
  assert.equal(observed.promptTagPresent, true);
});

test('canonical publication compares complete before/after status snapshots', () => {
  const expected = 'a'.repeat(40);
  const next = 'b'.repeat(40);
  const common = Array.from({ length: 5000 }, (_, index) => `?? generated/${String(index).padStart(5, '0')}.txt\0`).join('');
  const beforeStatus = `${common}?? operator-before.txt\0`;
  const afterStatus = `${common}?? operator-after-.txt\0`;
  assert.equal(beforeStatus.length, afterStatus.length);
  assert.ok(beforeStatus.length > MAX_RETAINED_GIT_OUTPUT_CHARS);
  let statusReads = 0;

  const observed = publishCanonicalCommit({
    projectRoot: TEST_ROOT,
    canonicalRef: 'refs/heads/main',
    newCommit: next,
    expectedOldCommit: expected,
    caller: 'git-data-clamp-audit-test',
    runGit(cwd, args, options = {}) {
      if (args[0] === 'rev-parse') return result(expected, options);
      if (args[0] === 'merge-base') return result('', options);
      if (args[0] === 'worktree') return result(`worktree ${TEST_ROOT}\nbranch refs/heads/main\n`, options);
      if (args[0] === 'status') return result(statusReads++ === 0 ? beforeStatus : afterStatus, options);
      if (args.includes('merge')) return result('', options);
      throw new Error(`unexpected git command in ${cwd}: ${args.join(' ')}`);
    },
  });

  assert.equal(observed.ok, false);
  assert.equal(observed.code, 'CANONICAL_OVERLAY_GUARD');
  assert.notDeepEqual(observed.beforeStatus, observed.afterStatus);
});

test('runner-side commit retains a claimed status path that appears beyond the clamp', () => {
  const worktreePath = join(TEST_ROOT, 'runner-commit');
  const manifestPath = manifestPathFor(worktreePath);
  const manifest = {
    promptNumber: '6570',
    promptTitle: 'Audit git data reads',
    commitMessage: '[Orbit] Prompt #6570 — audit git data reads',
    filesChanged: ['late-owned.js'],
    excludePatterns: [],
    verification: [],
    agentExitStatus: 'applied',
    timestamp: '2026-08-22T00:00:00Z',
  };
  const files = new Map([[manifestPath, JSON.stringify(manifest)]]);
  const status = `${Array.from({ length: 5000 }, (_, index) => ` M unrelated/${String(index).padStart(5, '0')}.js`).join('\n')}\n M late-owned.js\n`;
  assert.ok(status.length > MAX_RETAINED_GIT_OUTPUT_CHARS);

  const observed = runRunnerCommit({
    worktreePath,
    deps: {
      existsSync: path => files.has(path),
      readFileSync: path => files.get(path),
      renameSync: (from, to) => { files.set(to, files.get(from)); files.delete(from); },
      unlinkSync: path => files.delete(path),
      runGit(args, options = {}) {
        if (args[0] === 'status') return result(status, options);
        if (args[0] === 'rev-parse') return result('c'.repeat(40), options);
        return result('', options);
      },
    },
  });

  assert.equal(observed.ok, true);
  assert.deepEqual(observed.stage, ['late-owned.js']);
});

test('boot integrity scans source bytes beyond the clamp instead of missing a late dangling import', async () => {
  const repo = mkdtempSync(join(TEST_ROOT, 'boot-integrity-'));
  const git = args => seedGit(repo, args);
  mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Orbit Test']);
  git(['config', 'user.email', 'orbit-test@example.invalid']);
  writeFileSync(join(repo, 'package.json'), '{}\n');
  const source = `${'// harmless filler keeps the real import out of the retained prefix\n'.repeat(1400)}import './missing-late-dependency.js';\n`;
  assert.ok(source.length > MAX_RETAINED_GIT_OUTPUT_CHARS);
  writeFileSync(join(repo, 'entry.js'), source);
  git(['add', '--', 'package.json', 'entry.js']);
  git(['commit', '-m', 'large boot source']);
  const commit = git(['rev-parse', 'HEAD']);

  const observed = await guardCommittedBootIntegrity({
    projectRoot: repo,
    attributedCommit: commit,
    runGit: (args, options = {}) => defaultRunGitAsync(repo, args, options),
  });

  assert.equal(observed.ok, false);
  assert.match(observed.reason, /missing-late-dependency/);
});
