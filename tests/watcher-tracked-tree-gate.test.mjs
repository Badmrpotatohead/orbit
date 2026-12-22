// Regression guard for the boot-time FSWatcher cost (2026-07-22).
//
// A CPU profile of a real boot put FSWatcher at 67-69% of main-thread time — after
// the name-based ignore list had already been tightened. Name rules only remove
// directories someone thought to name, and the actual weight was somewhere nobody
// would have guessed:
//
//   files chokidar traversed across the 26 registered projects, name rules applied:
//     imagestudio   81,440      (git tracks 3,734; one untracked tools/ held 75,370)
//     cindershield  31,418
//     orbit         12,062
//     ...           144,599 total
//
// Gitignore rules would NOT have fixed it: `tools/` is not ignored, merely
// untracked. Tracked-ness is the discriminator that separates source from
// accumulated artifacts, so the gate asks git.
//
// Measured effect of this gate with the real predicate: 144,599 -> 27,579 (-81%).
//
// The safety property under test is FAIL-OPEN. This gate can only ever remove
// watching, and only where git positively answered. Anything unknown — no repo,
// git failure, empty output, a path outside every scanned project — must keep
// today's behaviour, because silently not watching a real source tree would break
// observed-write evidence without any visible error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isOutsideTrackedTree, trackedDirectorySet, WATCHER_IGNORED_RE } from '../src/watcher.js';

const ROOT = process.platform === 'win32' ? 'C:\\repo' : '/repo';
const at = (...parts) => [ROOT, ...parts].join(process.platform === 'win32' ? '\\' : '/');

// Stub `git ls-files -z` output: NUL-separated, posix, repo-relative.
const gitStub = (files) => () => ({ status: 0, stdout: Buffer.from(files.join('\0'), 'utf8') });

const dirs = trackedDirectorySet(ROOT, {
  runGit: gitStub([
    'package.json',
    'src/server.js',
    'src/modules/pipeline.js',
    'tests/a.test.mjs',
    'context/audits/audit-1.md',
  ]),
});

test('the tracked set contains the root and every ancestor of a tracked file', () => {
  assert.ok(dirs.has(''), 'repo root must always be present');
  assert.ok(dirs.has('src'));
  assert.ok(dirs.has('src/modules'));
  assert.ok(dirs.has('context'));
  assert.ok(dirs.has('context/audits'));
});

test('a directory holding tracked content is watched', () => {
  for (const p of [at('src'), at('src', 'modules'), at('tests'), at('context', 'audits')]) {
    assert.equal(isOutsideTrackedTree(p, ROOT, dirs), false, `${p} must stay watched`);
  }
});

test('a file in a tracked directory is watched even when itself untracked', () => {
  // This is what keeps observed-write evidence working: an agent creating a NEW
  // source file must still be observed. Only whole artifact subtrees are dropped.
  assert.equal(isOutsideTrackedTree(at('src', 'brand-new-file.js'), ROOT, dirs), false);
  assert.equal(isOutsideTrackedTree(at('src', 'modules', 'new.js'), ROOT, dirs), false);
});

test('a subtree with NO tracked content anywhere is dropped', () => {
  // The imagestudio tools/ case: 75,370 files, zero tracked.
  const dir = { isDirectory: true };
  const file = { isDirectory: false };
  assert.equal(isOutsideTrackedTree(at('tools'), ROOT, dirs, dir), true);
  assert.equal(isOutsideTrackedTree(at('results'), ROOT, dirs, dir), true);
  assert.equal(isOutsideTrackedTree(at('tools', 'python', 'lib', 'x.py'), ROOT, dirs, file), true);
});

test('directory-ness decides between an artifact tree and a new root file', () => {
  // Both are root-relative names whose parent is the repo root. Deciding from the
  // path string alone kept every top-level artifact directory — the original bug.
  assert.equal(isOutsideTrackedTree(at('tools'), ROOT, dirs, { isDirectory: true }), true,
    'an untracked top-level DIRECTORY is an artifact tree');
  assert.equal(isOutsideTrackedTree(at('tools'), ROOT, dirs, { isDirectory: false }), false,
    'a root-level FILE of the same name must still be watched');
});

test('root-level files are always watched', () => {
  assert.equal(isOutsideTrackedTree(at('COMPLETION_LOG.md'), ROOT, dirs), false);
  assert.equal(isOutsideTrackedTree(at('anything-new.md'), ROOT, dirs), false);
});

test('FAIL-OPEN: a null tracked set never ignores anything', () => {
  for (const p of [at('tools', 'python', 'x.py'), at('src', 'server.js')]) {
    assert.equal(isOutsideTrackedTree(p, ROOT, null), false,
      'without a positive git answer the gate must not remove watching');
  }
});

test('FAIL-OPEN: git failure, empty output, and a non-repo all yield null', () => {
  assert.equal(trackedDirectorySet(ROOT, { runGit: () => ({ status: 128, stdout: Buffer.alloc(0) }) }), null);
  assert.equal(trackedDirectorySet(ROOT, { runGit: () => ({ status: 0, stdout: Buffer.alloc(0) }) }), null,
    'zero tracked files means the probe failed or the checkout is fresh — never "watch nothing"');
  assert.equal(trackedDirectorySet(ROOT, { runGit: () => { throw new Error('ENOENT'); } }), null);
  assert.equal(trackedDirectorySet(ROOT, { runGit: () => null }), null);
});

test('a path outside the project root is never ignored by this gate', () => {
  const outside = process.platform === 'win32' ? 'C:\\elsewhere\\file.js' : '/elsewhere/file.js';
  assert.equal(isOutsideTrackedTree(outside, ROOT, dirs), false);
});

test('the name-based rules still apply independently', () => {
  // The gate is additive to WATCHER_IGNORED_RE, not a replacement for it.
  assert.ok(WATCHER_IGNORED_RE.test(at('node_modules', 'x', 'index.js')));
  assert.ok(WATCHER_IGNORED_RE.test(at('.worktrees', 'w', 'src', 'a.js')));
  assert.ok(!WATCHER_IGNORED_RE.test(at('src', 'server.js')));
});

test('deeply nested tracked content keeps every ancestor watched', () => {
  const deep = trackedDirectorySet(ROOT, { runGit: gitStub(['a/b/c/d/e/f.js']) });
  for (const d of ['a', 'a/b', 'a/b/c', 'a/b/c/d', 'a/b/c/d/e']) assert.ok(deep.has(d), `${d} missing`);
  assert.equal(isOutsideTrackedTree(at('a', 'b', 'c'), ROOT, deep, { isDirectory: true }), false);
  assert.equal(isOutsideTrackedTree(at('a', 'z'), ROOT, deep, { isDirectory: true }), true);
});

test('FAIL-OPEN: an unstattable path is never ignored', () => {
  // isDirectory omitted forces the statSync fallback; this path does not exist,
  // so the gate must decline to ignore rather than guess.
  assert.equal(isOutsideTrackedTree(at('tools', 'does-not-exist-xyz'), ROOT, dirs), false);
});
