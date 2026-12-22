// Guards the async twin of the tracked-directory probe (2026-07-22).
//
// startWatcher issues one `git ls-files` per project root. Run serially via
// spawnSync those 26 calls were the last big blocking cost on the boot loop — a
// CPU profile put trackedDirectorySet at 6.4s of spawnSync. trackedDirectorySetAsync
// runs them through async execFile so startWatcher can fire all of them
// concurrently; wall time becomes the slowest single call, not the sum, and none
// of it blocks the event loop.
//
// The async and sync forms MUST agree — they share the same parser — and the async
// form MUST keep the fail-toward-watching contract (any failure => null, which the
// caller reads as "watch the whole tree").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitAsync } from './helpers/git.mjs';
import { trackedDirectorySet, trackedDirectorySetAsync } from '../src/watcher.js';

async function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-watch-async-'));
  const run = (...args) => gitAsync(root, args);
  await run('init', '-q');
  await run('config', 'user.email', 't@t.t');
  await run('config', 'user.name', 't');
  mkdirSync(join(root, 'src', 'modules'), { recursive: true });
  mkdirSync(join(root, 'tools', 'venv', 'lib'), { recursive: true });   // untracked artifact tree
  writeFileSync(join(root, 'src', 'server.js'), '//x');
  writeFileSync(join(root, 'src', 'modules', 'p.js'), '//y');
  writeFileSync(join(root, 'README.md'), '# r');
  writeFileSync(join(root, 'tools', 'venv', 'lib', 'big.bin'), 'junk'); // never added
  await run('add', 'src', 'README.md');
  await run('commit', '-qm', 'init');
  return root;
}

test('async and sync probes produce identical directory sets', async () => {
  const root = await makeRepo();
  try {
    const asyncSet = await trackedDirectorySetAsync(root);
    const syncSet = trackedDirectorySet(root);
    assert.ok(asyncSet, 'async probe must resolve a set for a real repo');
    assert.ok(syncSet, 'sync probe must resolve a set for a real repo');
    assert.deepEqual([...asyncSet].sort(), [...syncSet].sort());
    // Positive content: source dirs present, untracked artifact tree absent.
    assert.ok(asyncSet.has('src'));
    assert.ok(asyncSet.has('src/modules'));
    assert.ok(!asyncSet.has('tools'), 'a fully-untracked tree must not appear');
    assert.ok(!asyncSet.has('tools/venv'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('async probe fails toward watching: a non-repo resolves null', async () => {
  const notRepo = mkdtempSync(join(tmpdir(), 'orbit-not-a-repo-'));
  try {
    assert.equal(await trackedDirectorySetAsync(notRepo), null,
      'no git answer => null => caller watches the whole tree, never "watch nothing"');
  } finally {
    rmSync(notRepo, { recursive: true, force: true });
  }
});

test('async probe never rejects, even on a bogus path', async () => {
  // A resolved null, not a thrown/rejected promise — startWatcher awaits these in
  // Promise.all and one rejection would abort every project's scan.
  const result = await trackedDirectorySetAsync(join(tmpdir(), 'definitely', 'missing', 'xyz-'.repeat(3)));
  assert.equal(result, null);
});

test('concurrent scans of several repos all resolve independently', async () => {
  const roots = await Promise.all([makeRepo(), makeRepo(), makeRepo()]);
  try {
    const sets = await Promise.all(roots.map(r => trackedDirectorySetAsync(r)));
    for (const s of sets) {
      assert.ok(s, 'each concurrent scan resolves its own set');
      assert.ok(s.has('src'));
    }
  } finally {
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});
