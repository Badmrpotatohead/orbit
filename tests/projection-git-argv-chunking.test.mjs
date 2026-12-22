// The orbit project's projection died on `spawn ENAMETOOLONG` 2,257 times in a
// row. inspectGit spread every commit hash onto a single git command line; at
// 774 known commit facts and ~41 bytes per full hash that is ~31.7KB against a
// Windows ceiling of 32,767. Orbit was the only project big enough to cross it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WINDOWS_COMMAND_LINE_MAX = 32_767;

// A real repo, so this exercises the actual spawn path rather than a mock.
const repo = mkdtempSync(join(tmpdir(), 'orbit-argv-chunk-'));
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
git('init', '--quiet', '-b', 'main');
git('config', 'user.email', 'test@example.com');
git('config', 'user.name', 'Test');
mkdirSync(join(repo, 'src'), { recursive: true });
const hashes = [];
for (let i = 0; i < 40; i += 1) {
  writeFileSync(join(repo, 'src', `f${i}.txt`), `content ${i}\n`);
  git('add', '-A');
  git('commit', '--quiet', '-m', `commit ${i}`);
  hashes.push(git('rev-parse', 'HEAD').trim());
}

process.on('exit', () => {
  try { rmSync(repo, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const { __deltaWorkerTest } = await import('../src/completion-projection-delta-worker.js');

test('the worker exposes its git inspection for testing', () => {
  assert.ok(__deltaWorkerTest?.inspectGit, 'inspectGit must be reachable from a test');
  assert.ok(__deltaWorkerTest?.chunkHashes, 'chunkHashes must be reachable from a test');
});

test('a hash list far past the Windows argv ceiling no longer lands on one command line', () => {
  const { chunkHashes, HASHES_PER_GIT_CALL } = __deltaWorkerTest;
  // 4x the real-world orbit count, to leave no doubt about headroom.
  const many = Array.from({ length: 3_000 }, (_, i) => String(i).padStart(40, 'a'));
  const chunks = chunkHashes(many);

  assert.ok(chunks.length > 1, 'a list this size must be split');
  assert.equal(chunks.flat().length, many.length, 'chunking must not drop hashes');
  assert.deepEqual(chunks.flat(), many, 'chunking must not reorder hashes');

  for (const chunk of chunks) {
    assert.ok(chunk.length <= HASHES_PER_GIT_CALL);
    // 41 bytes per hash plus generous room for the exe path and fixed args.
    const argvBytes = chunk.reduce((sum, hash) => sum + hash.length + 1, 0) + 512;
    assert.ok(
      argvBytes < WINDOWS_COMMAND_LINE_MAX,
      `a single git call would be ${argvBytes} bytes, over the ${WINDOWS_COMMAND_LINE_MAX} ceiling`,
    );
  }

  // The exact shape that used to blow up: one argv holding every hash.
  const unchunkedBytes = many.reduce((sum, hash) => sum + hash.length + 1, 0);
  assert.ok(unchunkedBytes > WINDOWS_COMMAND_LINE_MAX, 'the test fixture must model the failing case');
});

test('chunking reassembles a real hash list exactly at small chunk sizes', () => {
  const { chunkHashes } = __deltaWorkerTest;
  // The 40 real commits fit in one production-sized chunk, so force boundaries
  // explicitly to prove nothing is dropped, duplicated, or reordered.
  for (const size of [1, 3, 7, 39, 40, 41]) {
    const chunks = chunkHashes(hashes, size);
    assert.deepEqual(chunks.flat(), hashes, `size ${size} must round-trip`);
    assert.ok(chunks.every(chunk => chunk.length <= size));
  }
});

test('inspectGit resolves a real repo hash list end to end', async () => {
  const { inspectGit } = __deltaWorkerTest;
  const result = await inspectGit({
    projectPath: repo,
    hashes,
    fullAudit: false,
    timeoutMs: 30_000,
    deadlineAt: Date.now() + 30_000,
  });

  assert.equal(result.missingHashes.length, 0, 'every real commit must resolve');
  const seen = new Set(result.records.map(record => record.hash));
  for (const hash of hashes) {
    assert.ok(seen.has(hash), `commit ${hash.slice(0, 8)} must appear in the records`);
  }
  assert.ok(result.gitCallCount >= 2, 'probe plus show');
});

test('a foreign hash is still reported missing rather than failing the batch', async () => {
  const { inspectGit } = __deltaWorkerTest;
  const foreign = 'b'.repeat(40);
  const result = await inspectGit({
    projectPath: repo,
    hashes: [...hashes.slice(0, 3), foreign],
    fullAudit: false,
    timeoutMs: 30_000,
    deadlineAt: Date.now() + 30_000,
  });

  assert.deepEqual(result.missingHashes, [foreign], 'the foreign hash alone is missing');
  assert.equal(result.records.length, 3, 'the resolvable commits still come back');
});
