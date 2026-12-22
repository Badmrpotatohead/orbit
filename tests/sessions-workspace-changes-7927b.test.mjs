// #7927b — the Sessions workspace's read-only Changes pane, computed against a real
// fixture repository: changes, no changes yet, and not a git repository.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  CHANGE_STATES,
  captureSessionBase,
  computeSessionChanges,
  parseNameStatusZ,
  parseNumstatZ,
  parseUnifiedDiff,
  readSessionFileDiff,
  resolveInsideRoot,
  summarizeChanges,
} from '../src/agent-sessions/session-changes.js';

// The production runner is the off-thread git executor; the fixture drives git
// directly so the test exercises the parsing and state rules, not the worker pool.
const runGit = async (cwd, args) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
};

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

const roots = [];
function tempDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `orbit-7927b-${label}-`));
  roots.push(dir);
  return dir;
}
after(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

function fixtureRepo() {
  const root = tempDir('repo');
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'fixture@orbit.test');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'core.autocrlf', 'false');
  mkdirSync(join(root, 'src'), { recursive: true });
  const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
  writeFileSync(join(root, 'src', 'app.js'), `${lines.join('\n')}\n`);
  writeFileSync(join(root, 'README.md'), 'readme\n');
  writeFileSync(join(root, 'old.txt'), 'old one\nold two\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  return root;
}

describe('captureSessionBase', () => {
  it('records the commit and branch a session starts on', async () => {
    const root = fixtureRepo();
    const base = await captureSessionBase(root, { runGit });
    assert.equal(base.isRepo, true);
    assert.equal(base.baseCommit, git(root, 'rev-parse', 'HEAD'));
    assert.equal(base.baseBranch, git(root, 'rev-parse', '--abbrev-ref', 'HEAD'));
  });

  it('records nothing for a folder that is not a repository', async () => {
    const base = await captureSessionBase(tempDir('plain'), { runGit });
    assert.deepEqual(base, { baseCommit: null, baseBranch: null, isRepo: false });
  });
});

describe('computeSessionChanges — the three states', () => {
  it('no changes yet: the tree matches the base commit', async () => {
    const root = fixtureRepo();
    const { baseCommit, baseBranch } = await captureSessionBase(root, { runGit });
    const changes = await computeSessionChanges({ workspaceRoot: root, baseCommit, baseBranch, runGit });
    assert.equal(changes.state, CHANGE_STATES.NO_CHANGES);
    assert.equal(changes.fileCount, 0);
    assert.equal(changes.baseCommit, baseCommit);
    assert.equal(changes.baseBranch, baseBranch);
  });

  it('changes: modified, added, deleted and untracked, with git\'s own +/- counts', async () => {
    const root = fixtureRepo();
    const { baseCommit } = await captureSessionBase(root, { runGit });
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
    lines[19] = 'line 20 changed';
    lines.push('line 31 added');
    writeFileSync(join(root, 'src', 'app.js'), `${lines.join('\n')}\n`);
    writeFileSync(join(root, 'src', 'added.js'), 'one\ntwo\n');
    git(root, 'add', 'src/added.js');
    unlinkSync(join(root, 'old.txt'));
    writeFileSync(join(root, 'notes.md'), 'a\nb\nc\n');
    // A commit made during the session still counts: the pane is pinned to the base,
    // not to today's HEAD.
    writeFileSync(join(root, 'README.md'), 'readme\nmore\n');
    git(root, 'commit', '-q', '-m', 'agent commit', '--', 'README.md');

    const changes = await computeSessionChanges({ workspaceRoot: root, baseCommit, runGit });
    assert.equal(changes.state, CHANGE_STATES.CHANGES);
    const byPath = Object.fromEntries(changes.files.map(file => [file.path, file]));
    assert.deepEqual(Object.keys(byPath).sort(), ['README.md', 'notes.md', 'old.txt', 'src/added.js', 'src/app.js']);
    assert.equal(byPath['src/app.js'].group, 'modified');
    assert.equal(byPath['src/app.js'].additions, 2);
    assert.equal(byPath['src/app.js'].deletions, 1);
    assert.equal(byPath['src/app.js'].name, 'app.js');
    assert.equal(byPath['src/app.js'].dir, 'src');
    assert.equal(byPath['src/added.js'].group, 'added');
    assert.equal(byPath['src/added.js'].additions, 2);
    assert.equal(byPath['old.txt'].group, 'deleted');
    assert.equal(byPath['old.txt'].deletions, 2);
    assert.equal(byPath['notes.md'].group, 'untracked');
    assert.equal(byPath['notes.md'].status, '?');
    assert.equal(byPath['notes.md'].additions, 3);
    assert.equal(byPath['README.md'].group, 'modified');
    assert.equal(changes.fileCount, 5);
    assert.equal(changes.additions, 2 + 2 + 3 + 1);
    assert.equal(changes.deletions, 1 + 2);
    assert.deepEqual(summarizeChanges(changes), { state: 'changes', fileCount: 5, additions: 8, deletions: 3 });
  });

  it('not a git repository: said plainly, with the folder path', async () => {
    const plain = tempDir('plain');
    writeFileSync(join(plain, 'file.txt'), 'x\n');
    const changes = await computeSessionChanges({ workspaceRoot: plain, baseCommit: 'abc1234', runGit });
    assert.equal(changes.state, CHANGE_STATES.NOT_A_REPO);
    assert.equal(changes.workspacePath, plain);
    assert.deepEqual(changes.files, []);

    const missing = await computeSessionChanges({ workspaceRoot: join(plain, 'gone'), baseCommit: 'abc1234', runGit });
    assert.equal(missing.state, CHANGE_STATES.NOT_A_REPO);
    assert.equal(missing.reason, 'folder-missing');
  });

  it('no base recorded: refuses to diff against today\'s HEAD instead', async () => {
    const root = fixtureRepo();
    writeFileSync(join(root, 'README.md'), 'changed\n');
    const changes = await computeSessionChanges({ workspaceRoot: root, baseCommit: null, runGit });
    assert.equal(changes.state, CHANGE_STATES.NO_BASE);
    assert.equal(changes.reason, 'base-not-recorded');
    const unknown = await computeSessionChanges({ workspaceRoot: root, baseCommit: 'f'.repeat(40), runGit });
    assert.equal(unknown.state, CHANGE_STATES.NO_BASE);
    assert.equal(unknown.reason, 'base-commit-missing');
  });

  it('only the session\'s own folder: a subfolder workspace lists its own paths', async () => {
    const root = fixtureRepo();
    const { baseCommit } = await captureSessionBase(root, { runGit });
    writeFileSync(join(root, 'README.md'), 'outside the session folder\n');
    writeFileSync(join(root, 'src', 'inside.js'), 'x\n');
    const changes = await computeSessionChanges({ workspaceRoot: join(root, 'src'), baseCommit, runGit });
    assert.deepEqual(changes.files.map(file => file.path), ['inside.js']);
  });
});

describe('readSessionFileDiff', () => {
  it('returns hunks with old/new numbers and the unmodified gap before each hunk', async () => {
    const root = fixtureRepo();
    const { baseCommit } = await captureSessionBase(root, { runGit });
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
    lines[19] = 'line 20 changed';
    writeFileSync(join(root, 'src', 'app.js'), `${lines.join('\n')}\n`);
    const diff = await readSessionFileDiff({ workspaceRoot: root, baseCommit, filePath: 'src/app.js', runGit });
    assert.equal(diff.ok, true);
    assert.equal(diff.hunks.length, 1);
    const [hunk] = diff.hunks;
    assert.equal(hunk.oldStart, 17);
    assert.equal(hunk.hiddenBefore, 16, 'lines 1-16 are unmodified and collapsed');
    const removed = hunk.lines.find(line => line.kind === 'del');
    const added = hunk.lines.find(line => line.kind === 'add');
    assert.deepEqual(removed, { kind: 'del', oldNo: 20, newNo: null, text: 'line 20' });
    assert.deepEqual(added, { kind: 'add', oldNo: null, newNo: 20, text: 'line 20 changed' });
  });

  it('shows an untracked file as wholly added and refuses paths outside the change list', async () => {
    const root = fixtureRepo();
    const { baseCommit } = await captureSessionBase(root, { runGit });
    writeFileSync(join(root, 'new.txt'), 'alpha\nbeta\n');
    const diff = await readSessionFileDiff({ workspaceRoot: root, baseCommit, filePath: 'new.txt', runGit });
    assert.equal(diff.ok, true);
    assert.deepEqual(diff.hunks[0].lines.map(line => [line.kind, line.newNo, line.text]), [['add', 1, 'alpha'], ['add', 2, 'beta']]);
    const refused = await readSessionFileDiff({ workspaceRoot: root, baseCommit, filePath: 'README.md', runGit });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'file-not-in-change-list');
  });
});

describe('parsers and path safety', () => {
  it('parses -z name-status and numstat, including binary', () => {
    assert.deepEqual(parseNameStatusZ('M\0src/a.js\0A\0b.txt\0D\0c\0'), [
      { status: 'M', path: 'src/a.js' }, { status: 'A', path: 'b.txt' }, { status: 'D', path: 'c' },
    ]);
    const counts = parseNumstatZ('3\t1\tsrc/a.js\0-\t-\timg.png\0');
    assert.deepEqual(counts.get('src/a.js'), { additions: 3, deletions: 1, binary: false });
    assert.deepEqual(counts.get('img.png'), { additions: null, deletions: null, binary: true });
  });

  it('parses multiple hunks and the gap between them', () => {
    const parsed = parseUnifiedDiff([
      'diff --git a/x b/x', '--- a/x', '+++ b/x',
      '@@ -2,2 +2,2 @@', ' two', '-three', '+THREE',
      '@@ -10,1 +10,2 @@ fn()', ' ten', '+eleven',
    ].join('\n'));
    assert.equal(parsed.hunks.length, 2);
    assert.equal(parsed.hunks[0].hiddenBefore, 1);
    assert.equal(parsed.hunks[1].hiddenBefore, 6, 'lines 4-9 between the hunks');
    assert.equal(parsed.hunks[1].section, 'fn()');
    assert.equal(parseUnifiedDiff('Binary files a/x and b/x differ').binary, true);
  });

  it('never resolves a path outside the session folder', () => {
    const root = tempDir('paths');
    assert.equal(resolveInsideRoot(root, '../escape.txt'), null);
    assert.equal(resolveInsideRoot(root, join(root, 'abs.txt')), null);
    assert.equal(resolveInsideRoot(root, 'a/../../b'), null);
    assert.equal(resolveInsideRoot(root, 'src/ok.js'), join(root, 'src', 'ok.js'));
  });
});
