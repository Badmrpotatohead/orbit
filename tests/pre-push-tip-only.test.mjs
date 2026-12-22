// Pre-push judges the tip tree of the pushed range, once.
//
// THE MEASUREMENT THIS EXISTS FOR (#7184, 2026-09-05). A push of 15 commits materialized
// 15 scratch checkouts and ran the five ref-steps in each of them, ~45 minutes. Master
// moved three times while that ran, the push was rejected non-fast-forward, the agent
// merged master again — a 16th commit to judge — and retried, slower. A hook that takes
// longer than the interval between landings on master can never succeed on a busy day.
//
// The contract now: only the tip lands, so only the tip is judged. A commit that breaks a
// gate mid-range and a later commit that fixes it is a clean push; a tip that breaks a
// gate is rejected, naming the step.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GATE = path.join(ROOT, 'scripts', 'performance-hotpath-gate.mjs');
const RUNNER = path.join(ROOT, 'scripts', 'run-pre-push-at-refs.mjs');
const SCRATCH_ROOT = path.join(ROOT, '.orbit', 'tmp');

const SAFE_SOURCE = "app.get('/items', (_req, res) => res.json([]));\n";
const BAD_SOURCE = `app.get('/items', (_req, res) => {
  const rows = getDb().prepare('SELECT * FROM prompts ORDER BY id').all();
  return res.json(rows);
});
`;

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function commitAll(cwd, message) {
  git(cwd, ['add', '--all']);
  git(cwd, ['-c', 'core.hooksPath=NUL', 'commit', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

// A fixture hook shaped like the shipped one: it names each step, runs it once against the
// refs on stdin, and blocks naming the step that failed.
function writeFixtureHook(repo) {
  mkdirSync(path.join(repo, '.githooks'), { recursive: true });
  const hookPath = path.join(repo, '.githooks', 'pre-push');
  writeFileSync(hookPath, `#!/bin/sh
refs_file="$(git rev-parse --git-path pre-push-test-refs)"
cat >"$refs_file"
printf '[pre-push] Performance hot-path gate... '
if ORBIT_PERFORMANCE_REPO_ROOT="$PWD" node "${GATE.replace(/\\/g, '/')}" --refs-file "$refs_file" --explain >&2; then
  printf 'ok\\n'
else
  printf 'FAILED\\n'
  printf '[pre-push] Push blocked. Failing required checks:\\n  - Performance hot-path gate\\n' >&2
  exit 1
fi
`);
  chmodSync(hookPath, 0o755);
}

function createPushFixture(prefix) {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const container = mkdtempSync(path.join(SCRATCH_ROOT, prefix));
  const remote = path.join(container, 'remote.git');
  const repo = path.join(container, 'work');
  mkdirSync(remote);
  mkdirSync(repo);
  git(remote, ['init', '--bare', '--initial-branch=master']);
  git(repo, ['init', '--initial-branch=master']);
  git(repo, ['config', 'user.name', 'Orbit Gate Test']);
  git(repo, ['config', 'user.email', 'orbit-gate@example.invalid']);
  git(repo, ['remote', 'add', 'origin', remote]);
  mkdirSync(path.join(repo, 'src'));
  writeFixtureHook(repo);
  writeFileSync(path.join(repo, 'performance-hotpath-allowlist.json'), '{"entries":[]}\n');
  writeFileSync(path.join(repo, 'truth-surface-inventory.json'), '{"entries":[]}\n');
  writeFileSync(path.join(repo, 'src', 'server.js'), SAFE_SOURCE);
  const base = commitAll(repo, 'base');
  git(remote, ['fetch', repo, `${base}:refs/heads/master`]);
  return { container, remote, repo, base };
}

function push(repo) {
  return spawnSync('git', ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'HEAD:master'], {
    cwd: repo,
    encoding: 'utf8',
    windowsHide: true,
  });
}

test('a three-commit range whose first commit breaks a gate and whose third fixes it is accepted', () => {
  const { container, remote, repo } = createPushFixture('pre-push-tip-only-fixed-');
  try {
    writeFileSync(path.join(repo, 'src', 'server.js'), BAD_SOURCE);
    const broken = commitAll(repo, 'commit 1: introduces an unbounded hot-path read');
    writeFileSync(path.join(repo, 'src', 'feature.js'), 'export const feature = 1;\n');
    commitAll(repo, 'commit 2: unrelated work on top of the defect');
    writeFileSync(path.join(repo, 'src', 'server.js'), SAFE_SOURCE);
    const fixed = commitAll(repo, 'commit 3: bounds the read again');
    assert.notEqual(broken, fixed);

    const result = push(repo);
    assert.equal(result.status, 0,
      `a fix committed on top of a broken earlier commit must be enough\n${result.stdout}\n${result.stderr}`);
    assert.equal(git(remote, ['rev-parse', 'master']), fixed);
    // The intermediate commit must never have been analysed: only the tip and its base are.
    assert.match(result.stderr, new RegExp(`tip=${fixed}`));
    assert.doesNotMatch(result.stderr, new RegExp(`tip=${broken}`));
    assert.match(result.stderr, /commit_analyses=1\b/);
    assert.match(result.stderr, /base_analysis=skipped/);
    assert.doesNotMatch(result.stderr, /✗ PUSHED/);
  } finally {
    rmSync(container, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('a range whose tip breaks a gate is rejected, naming the step', () => {
  const { container, remote, repo, base } = createPushFixture('pre-push-tip-only-broken-');
  try {
    writeFileSync(path.join(repo, 'src', 'feature.js'), 'export const feature = 1;\n');
    commitAll(repo, 'commit 1: harmless');
    writeFileSync(path.join(repo, 'src', 'feature.js'), 'export const feature = 2;\n');
    commitAll(repo, 'commit 2: harmless');
    writeFileSync(path.join(repo, 'src', 'server.js'), BAD_SOURCE);
    const badTip = commitAll(repo, 'commit 3: introduces an unbounded hot-path read');

    const result = push(repo);
    assert.notEqual(result.status, 0,
      `a broken tip must be rejected\n${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /Performance hot-path gate/);
    assert.match(result.stderr, /✗ PUSHED src\/server\.js/);
    assert.match(result.stderr, new RegExp(`tip=${badTip}`));
    // Nothing landed.
    assert.equal(git(remote, ['rev-parse', 'master']), base);
  } finally {
    rmSync(container, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('the ref-steps runner materializes one checkout for a three-commit range, at its tip', () => {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const scratch = mkdtempSync(path.join(SCRATCH_ROOT, 'pre-push-tip-only-runner-'));
  const refsFile = path.join(scratch, 'refs.txt');
  const log = path.join(scratch, 'ran.log');
  try {
    const head = git(ROOT, ['rev-parse', 'HEAD']);
    const tree = git(ROOT, ['rev-parse', 'HEAD^{tree}']);
    const one = git(ROOT, ['commit-tree', tree, '-p', head, '-m', 'tip-only fixture one']);
    const two = git(ROOT, ['commit-tree', tree, '-p', one, '-m', 'tip-only fixture two']);
    const three = git(ROOT, ['commit-tree', tree, '-p', two, '-m', 'tip-only fixture three']);
    writeFileSync(refsFile, `refs/heads/master ${three} refs/heads/master ${head}\n`, 'utf8');

    const result = spawnSync(process.execPath, [
      RUNNER,
      '--refs-file', refsFile,
      '--', process.execPath, '-e',
      "require('fs').appendFileSync(process.argv[1], `${process.env.ORBIT_PRE_PUSH_COMMIT}\\n`)",
      log,
    ], { cwd: ROOT, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });

    assert.equal(result.status, 0, result.stderr);
    const materialized = result.stderr.match(/^\[pre-push-commit\] materialized [0-9a-f]+:/gm) || [];
    assert.equal(materialized.length, 1, `three commits must cost one checkout:\n${result.stderr}`);
    assert.match(result.stderr, new RegExp(`materialized ${three}:`));
    assert.match(result.stderr, /materialized 1 checkout\(s\) for 1 pushed ref tip\(s\)\./);
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
