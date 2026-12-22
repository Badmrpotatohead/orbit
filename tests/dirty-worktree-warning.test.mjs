import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildDirtyWorktreeWarning,
  dirtyWorktreeStatusArgs,
  dirtyWorktreeWarningSignature,
  resolveDirtyWorktreeWarningThreshold,
} from '../src/dirty-worktree-warning.js';
import { runGitInWorker } from '../src/git-executor.js';
import { isQueueChurnPath } from '../src/paths.js';
import { decodePrePullGitOutput } from '../src/pre-pull-instrumentation.js';
import { defaultRunGitAsync } from '../src/worktree-run-isolation.js';

const z = records => `${records.join('\0')}\0`;

test('dirty worktree warning stays quiet at or below the threshold', () => {
  const statusZ = z([' M src/one.js', '?? src/two.js']);
  assert.equal(buildDirtyWorktreeWarning({ statusZ, threshold: 2 }), null);
});

test('dirty worktree warning counts tracked and untracked paths and previews only the top paths', () => {
  const statusZ = z([
    ' M src/one.js',
    'A  src/two.js',
    '?? src/three.js',
    '?? src/four.js',
  ]);
  const warning = buildDirtyWorktreeWarning({ statusZ, threshold: 2, pathLimit: 2 });
  assert.equal(warning.fileCount, 4);
  assert.deepEqual(warning.paths, ['src/one.js', 'src/two.js']);
  assert.deepEqual(warning.allPaths, ['src/one.js', 'src/two.js', 'src/three.js', 'src/four.js']);
  assert.deepEqual(warning.stagedPaths, ['src/two.js']);
  assert.equal(warning.stagedFileCount, 1);
  assert.equal(warning.truncated, true);
  assert.match(warning.risk, /stale-baseline attribution failure/);
});

test('gitignored paths are not counted when git omits them from porcelain output', () => {
  const warning = buildDirtyWorktreeWarning({
    statusZ: z([' M src/tracked.js', '?? src/untracked.js']),
    threshold: 1,
  });
  assert.equal(warning.fileCount, 2);
  assert.deepEqual(warning.paths, ['src/tracked.js', 'src/untracked.js']);
});

test('excluded paths are dropped before counting, and a rename reports its destination', () => {
  const warning = buildDirtyWorktreeWarning({
    statusZ: z(['R  src/new name.js', 'src/old.js', '?? .orbit/runs/q1.result.json', ' M src/kept.js']),
    excludePath: isQueueChurnPath,
    threshold: 0,
  });
  assert.deepEqual(warning.allPaths, ['src/new name.js', 'src/kept.js']);
  assert.deepEqual(warning.stagedPaths, ['src/new name.js']);
});

test('threshold resolution is tunable but rejects invalid values', () => {
  assert.equal(resolveDirtyWorktreeWarningThreshold(25), 25);
  assert.equal(resolveDirtyWorktreeWarningThreshold('bad'), 10);
  assert.equal(dirtyWorktreeWarningSignature({ dirty: true, fileCount: 12, threshold: 10, paths: ['a.js'] }), '12|10|a.js');
});

// Regression: gitPreflightDirty named "cripts/tts.mjs" for scripts/tts.mjs.
// `git status` lists tracked changes first, so the first record is often
// ` M path`; runGitPreflightDirtyCheck trimmed the whole stdout blob, which
// stripped that record's leading space (its X column), and slicing the fixed
// `XY ` prefix then ate the path's first character. Trimmed ` M` also read as
// staged (`M` in the X column), so it leaked into stagedPaths as well.

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ORBIT_TEST_DISABLE_GIT_HOOKS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function write(root, path, content) {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), content);
}

// scripts/tts.mjs sorts first among tracked changes, so the status leads with
// its unstaged ` M` record: the only record shape a trim damages.
function dirtyFixture(t) {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'dirty-warning-leading-space-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'core.autocrlf', 'false']);
  for (const path of ['scripts/tts.mjs', 'staged.txt', 'z-old.txt']) write(root, path, 'base\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'seed']);

  write(root, 'scripts/tts.mjs', 'unstaged edit\n');                       // " M"
  write(root, 'staged.txt', 'staged edit\n');
  git(root, ['add', '--', 'staged.txt']);                                  // "M "
  git(root, ['mv', '--', 'z-old.txt', 'z new.txt']);                       // "R "
  write(root, 'notes/untracked.md', 'untracked\n');                        // "??"
  write(root, '.orbit/runs/q1.result.json', '{}\n');                       // "??" queue churn
  assert.ok(
    git(root, ['status', '--porcelain=v1']).startsWith(' M scripts/tts.mjs\n'),
    'fixture must lead with an unstaged " M" record',
  );
  return root;
}

test('preflight dirty warning keeps the full first path when status leads with " M path"', async (t) => {
  const root = dirtyFixture(t);
  // The byte path server.js _runPrePullGit takes: worker git, buffer output,
  // UTF-8 decode, and nothing that trims.
  const result = await runGitInWorker(root, dirtyWorktreeStatusArgs({ untrackedFiles: 'all' }), {
    timeout: 10_000,
    encoding: 'buffer',
  });
  assert.equal(result.status, 0);
  const statusZ = await decodePrePullGitOutput(result.stdout);
  assert.ok(statusZ.startsWith(' M scripts/tts.mjs\0'), JSON.stringify(statusZ));

  const warning = buildDirtyWorktreeWarning({ statusZ, excludePath: isQueueChurnPath, threshold: 0 });
  assert.equal(warning.paths[0], 'scripts/tts.mjs');
  assert.deepEqual([...warning.allPaths].sort(), ['notes/untracked.md', 'scripts/tts.mjs', 'staged.txt', 'z new.txt']);
  assert.deepEqual([...warning.stagedPaths].sort(), ['staged.txt', 'z new.txt']);
  assert.equal(warning.allPaths.some(path => path.startsWith('cripts/')), false);
});

test('trimmed status output is refused instead of reported with a shortened path', async (t) => {
  const root = dirtyFixture(t);
  // defaultRunGitAsync trims by default; that is the damage the preflight's
  // explicit .trim() did. The -z parser throws rather than guessing.
  const trimmed = await defaultRunGitAsync(root, dirtyWorktreeStatusArgs({ untrackedFiles: 'all' }));
  assert.equal(trimmed.ok, true);
  assert.ok(trimmed.stdout.startsWith('M scripts/tts.mjs\0'), JSON.stringify(trimmed.stdout));
  assert.throws(
    () => buildDirtyWorktreeWarning({ statusZ: trimmed.stdout, threshold: 0 }),
    /malformed git status -z record: "M scripts\/tts\.mjs"/,
  );
});

test('server.js dirty-worktree callers read -z status and pass stdout through untrimmed', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const body = name => {
    const start = server.indexOf(`async function ${name}(`);
    assert.ok(start >= 0, `${name} not found in server.js`);
    return server.slice(start, server.indexOf('\n  }\n', start));
  };
  for (const [name, untracked] of [
    ['runGitPreflightDirtyCheck', 'all'],
    ['_refreshApprovalDirtyWorktreeWarnings', 'normal'],
  ]) {
    const source = body(name);
    assert.match(source, new RegExp(`_runPrePullGit\\(\\s*dirtyWorktreeStatusArgs\\(\\{ untrackedFiles: '${untracked}' \\}\\)`), name);
    assert.match(source, /statusZ: status\.stdout \|\| ''/, name);
    assert.doesNotMatch(source, /status\.stdout(?: \|\| '')?\)?\.trim\(\)/, name);
    assert.doesNotMatch(source, /\.slice\(3\)/, name);
  }
});
