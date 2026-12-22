// Regression guard for the 2026-07-21 "blank dashboard for a minute" boot stall.
//
// When observed-write tracking is enabled the project watcher watches each
// project ROOT, so chokidar traverses every directory beneath it and opens an
// fs.watch handle per file. The original ignore pattern matched a path segment
// named exactly `tmp`, so it did NOT match `.worktrees/` or the per-prompt
// `.tmp-*-worktree/` scratch checkouts — each of which is a full copy of the
// repo.
//
// Measured on the dev machine: 50,135 files under `.worktrees` plus 6,632 across
// two `.tmp-prompt-*-worktree` copies = 56,767 extra watched files. A CPU profile
// of a real boot put FSWatcher at 66.7% of main-thread time — 160s out of a 240s
// capture. No code change caused the regression; worktrees and scratch dirs
// simply accumulated, so every day's boot was a little worse than the last.
//
// This test is the alarm: the failure mode is invisible at runtime (nothing
// errors, boot is just slow), so the pattern needs an assertion that fails loudly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WATCHER_IGNORED_RE as re } from '../src/watcher.js';

const ROOT = 'C:\\Sivants Projects\\Orbit';

const mustIgnore = [
  `${ROOT}\\.worktrees\\audit-e2e\\src\\server.js`,
  `${ROOT}\\.worktrees\\dependency-pool\\tests\\a.test.mjs`,
  `${ROOT}\\.tmp-prompt-5616-worktree\\src\\server.js`,
  `${ROOT}\\.tmp-prompt-5616-log-worktree\\src\\queue.js`,
  `${ROOT}\\.tmp-git-bootstrap-5566-40869e62\\src\\a.js`,
  `${ROOT}\\.orbit-sandbox\\run-1\\src\\a.js`,
  `${ROOT}\\.orbit\\runs\\6386\\state.json`,
  `${ROOT}\\node_modules\\express\\index.js`,
  `${ROOT}\\.git\\config`,
  `${ROOT}\\tmp\\scratch.txt`,
  `${ROOT}\\dist\\bundle.js`,
  '/home/u/orbit/.worktrees/x/src/server.js',
  '/home/u/orbit/.tmp-prompt-1-worktree/src/server.js',
];

const mustWatch = [
  `${ROOT}\\src\\server.js`,
  `${ROOT}\\COMPLETION_LOG.md`,
  `${ROOT}\\context\\audits\\audit-5661-x.md`,
  `${ROOT}\\context\\handoffs\\general.md`,
  `${ROOT}\\tests\\watcher-ignores-worktrees.test.mjs`,
  `${ROOT}\\orbit-mobile\\src\\components\\Pipeline.tsx`,
  '/home/u/orbit/src/server.js',
];

for (const p of mustIgnore) {
  test(`ignores ${p.replace(ROOT, '<root>')}`, () => {
    assert.ok(re.test(p), `must NOT be watched — this is what made boot slow`);
  });
}

for (const p of mustWatch) {
  test(`still watches ${p.replace(ROOT, '<root>')}`, () => {
    assert.ok(!re.test(p), `real project files must still fire the watcher`);
  });
}

test('a directory merely CONTAINING a banned word is still watched', () => {
  // Guards against loosening the pattern into a bare substring match, which
  // would silently stop watching legitimate source files.
  for (const p of [
    `${ROOT}\\src\\build-css-if-stale.mjs`,
    `${ROOT}\\src\\tmpfile-helper.js`,
    `${ROOT}\\src\\distribution\\index.js`,
    `${ROOT}\\src\\worktrees-manager.js`,
  ]) {
    assert.ok(!re.test(p), `${p} should still be watched`);
  }
});
