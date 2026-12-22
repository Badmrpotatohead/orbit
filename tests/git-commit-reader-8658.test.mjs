import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn, spawnSync } from '../src/managed-child-process.js';
import { createGitCommitReader, gitCommitReader } from '../src/git-commit-reader.js';
import { collectShippingDivergence } from '../src/ship-divergence.js';

const git = (cwd, args, input) => execFileSync('git', args, {
  cwd, input, windowsHide: true, encoding: 'utf8',
}).trim();
const success = (cwd, args) => spawnSync('git', args, { cwd, windowsHide: true }).status === 0;

function readerFixture(t, options = {}) {
  const children = [];
  const reader = createGitCommitReader({ ...options, spawnImpl: (...args) => {
    const child = spawn(...args);
    children.push(child);
    return child;
  } });
  t.after(() => reader.close());
  return { reader, children };
}

test('concurrent real Orbit commit lookups match Git and share a child', async t => {
  const { reader, children } = readerFixture(t);
  const cwd = process.cwd();
  const hashes = git(cwd, ['rev-list', '-12', 'HEAD']).split(/\s+/);
  const inputs = [...hashes.map(hash => hash.slice(0, 12)), '0'.repeat(40), 'HEAD:package.json', ...hashes.reverse()];
  const expected = inputs.map(input => {
    const result = spawnSync('git', ['rev-parse', '--verify', input + '^{commit}'], { cwd, encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trim() : null;
  });
  assert.deepEqual(await Promise.all(inputs.map(id => reader.resolveCommit(cwd, id))), expected);
  assert.equal(children.length, 1);
  assert.equal(await reader.resolveCommit(cwd, 'HEAD\ninfo HEAD'), null);
});

test('an interrupted batch rejects every waiting caller and the next read starts a new child', async t => {
  const cwd = process.cwd();
  const head = git(cwd, ['rev-parse', 'HEAD']);
  let children = 0;
  let firstChild;
  const reader = createGitCommitReader({ spawnImpl(...args) {
    const child = spawn(...args);
    if (++children === 1) {
      // Hold the requests in Node until the real Git child has exited.
      child.stdin.cork();
      firstChild = child;
    }
    return child;
  } });
  t.after(() => reader.close());
  const readsPending = Promise.allSettled([reader.resolveCommit(cwd, head), reader.resolveCommit(cwd, head)]);
  const bytes = Buffer.byteLength('info ' + head + '^{commit}\n');
  while ((firstChild?.stdin.writableLength || 0) < 2 * bytes) {
    await new Promise(resolve => setImmediate(resolve));
  }
  firstChild.kill();
  const reads = await readsPending;
  assert.deepEqual(reads.map(read => read.status), ['rejected', 'rejected']);
  assert.equal(await reader.resolveCommit(cwd, head), head);
  assert.equal(children, 2);
});

test('death, idle expiry, repository removal and shutdown release the reader', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'orbit-commit-reader-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  git(cwd, ['init', '-q']);
  const { reader, children } = readerFixture(t, { idleMs: 100 });
  assert.equal(await reader.resolveCommit(cwd, 'HEAD'), null);
  const died = once(children[0], 'close');
  children[0].kill();
  await died;
  assert.equal(await reader.resolveCommit(cwd, 'HEAD'), null);
  await once(children[1], 'close');
  assert.equal(await reader.resolveCommit(cwd, 'HEAD'), null);
  assert.equal(children.length, 3);
  const removed = once(children[2], 'close');
  await rm(join(cwd, '.git'), { recursive: true });
  await assert.rejects(reader.resolveCommit(cwd, 'HEAD'));
  await removed;
  git(cwd, ['init', '-q']);
  assert.equal(await reader.resolveCommit(cwd, 'HEAD'), null);
  const stopped = once(children[3], 'close');
  reader.close();
  await stopped;
  await assert.rejects(reader.resolveCommit(cwd, 'HEAD'), /shut down/);
});

test('shipping health agrees with per-row Git for merge, encoding, tracking, and absent objects', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'orbit-shipping-history-'));
  t.after(async () => {
    gitCommitReader.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  });
  git(cwd, ['init', '-q', '-b', 'main']);
  git(cwd, ['config', 'user.name', 'Orbit Test']);
  git(cwd, ['config', 'user.email', 'orbit@example.invalid']);
  const tree = git(cwd, ['mktree'], '');
  const base = git(cwd, ['-c', 'i18n.commitEncoding=ISO-8859-1', 'commit-tree', tree], Buffer.from('caf\xe9\n', 'latin1'));
  assert.match(git(cwd, ['cat-file', 'commit', base]), /encoding ISO-8859-1/);
  const left = git(cwd, ['commit-tree', tree, '-p', base, '-m', 'left']);
  const right = git(cwd, ['commit-tree', tree, '-p', base, '-m', 'right']);
  const merge = git(cwd, ['commit-tree', tree, '-p', left, '-p', right, '-m', 'merge']);
  const other = git(cwd, ['commit-tree', tree, '-m', 'unreachable']);
  git(cwd, ['update-ref', 'refs/heads/main', merge]);
  git(cwd, ['branch', 'tracking', left]);
  git(cwd, ['branch', '--set-upstream-to=tracking', 'main']);
  const hashes = [merge, left.slice(0, 10), right, base, other, '0'.repeat(40), left.slice(0, 10)];
  const rows = hashes.map((reported_commit_hash, id) => ({ reported_commit_hash, id }));
  const claims = await collectShippingDivergence({ rows, project: { path: cwd } });
  const expected = hashes.map(commit => {
    const exists = success(cwd, ['cat-file', '-e', commit + '^{commit}']);
    const reachable = exists && success(cwd, ['merge-base', '--is-ancestor', commit, 'HEAD']);
    const upstream = exists && success(cwd, ['merge-base', '--is-ancestor', commit, '@{u}']);
    return { available: true, commit, exists, reachable, upstream, ships: reachable && upstream };
  });
  assert.deepEqual(claims.map(row => row.sources.git), expected);
});
