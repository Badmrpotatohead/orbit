import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from '../src/managed-child-process.js';
import { parseArgs, snapshotMessage, summarize, syncSnapshot } from '../scripts/oss-publish.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
function exportDir(root, name, files) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
}

test('arguments default to a preview of origin/master and refuse unknown options', () => {
  const opts = parseArgs([]);
  assert.equal(opts.ref, 'origin/master');
  assert.equal(opts.push, false);
  assert.equal(parseArgs(['--push', '--ref', 'HEAD']).ref, 'HEAD');
  assert.throws(() => parseArgs(['--ref']), /Missing value/);
  assert.throws(() => parseArgs(['--force']), /Unknown option/);
});

test('snapshot message names the version and short commit', () => {
  assert.equal(snapshotMessage({ version: '2.163.87', sha: '0123456789abcdef' }), 'Snapshot of Orbit 2.163.87 (012345678)');
  assert.equal(snapshotMessage({ version: null, sha: 'abcdef0123' }), 'Snapshot of Orbit (abcdef012)');
});

test('name-status output is counted by kind', () => {
  const s = summarize('A\tnew.js\nM\tsrc/a.js\nD\told.js\nM\tsrc/b.js\n');
  assert.deepEqual([s.added, s.modified, s.deleted], [1, 2, 1]);
});

test('preview publishes nothing; push adds one commit with additions, edits and deletions', t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-oss-publish-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'public.git');
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'master', remote]);
  const quiet = () => {};

  const first = exportDir(root, 'e1', { 'README.md': 'v1\n', 'src/a.js': 'a\n', 'old.js': 'gone soon\n' });
  const empty = syncSnapshot({ exportDir: first, remote, message: 'Snapshot 1', push: true, log: quiet });
  assert.equal(empty.added, 3);
  assert.equal(empty.pushed, true);

  const second = exportDir(root, 'e2', { 'README.md': 'v2\n', 'src/a.js': 'a\n', 'new.js': 'n\n' });
  const preview = syncSnapshot({ exportDir: second, remote, message: 'Snapshot 2', push: false, log: quiet });
  assert.deepEqual([preview.added, preview.modified, preview.deleted, preview.pushed], [1, 1, 1, false]);
  assert.equal(git(remote, 'rev-list', '--count', 'master').trim(), '1', 'a preview must not push');

  rmSync(join(second, '.git'), { recursive: true, force: true });
  const pushed = syncSnapshot({ exportDir: second, remote, message: 'Snapshot 2', push: true, log: quiet });
  assert.equal(pushed.pushed, true);
  assert.equal(git(remote, 'rev-list', '--count', 'master').trim(), '2');
  assert.equal(git(remote, 'log', '-1', '--format=%s%n%an', 'master').trim(), 'Snapshot 2\nSivants LLC');
  const tree = git(remote, 'ls-tree', '-r', '--name-only', 'master').trim().split('\n').sort();
  assert.deepEqual(tree, ['README.md', 'new.js', 'src/a.js']);

  const third = exportDir(root, 'e3', { 'README.md': 'v2\n', 'src/a.js': 'a\n', 'new.js': 'n\n' });
  const same = syncSnapshot({ exportDir: third, remote, message: 'Snapshot 3', push: true, log: quiet });
  assert.equal(same.pushed, false);
  assert.equal(git(remote, 'rev-list', '--count', 'master').trim(), '2');
});

test('an export that already holds a .git folder is refused', t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-oss-publish-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = exportDir(root, 'e', { 'a.txt': 'a\n' });
  mkdirSync(join(dir, '.git'));
  assert.throws(() => syncSnapshot({ exportDir: dir, remote: root, message: 'x', push: false, log: () => {} }), /already has a \.git/);
  assert.ok(existsSync(join(dir, '.git')));
});
