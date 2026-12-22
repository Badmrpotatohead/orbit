import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { BoardStore } from '../src/boards/store.js';

const scratchRoots = [];
const FULL_COMMIT = 'a'.repeat(40);
const DEFAULT_TIP = 'b'.repeat(40);
const MISSING_COMMIT = 'c'.repeat(40);
const OTHER_MISSING = 'd'.repeat(40);

afterEach(async () => {
  while (scratchRoots.length) {
    const target = scratchRoots.pop();
    await rm(target, { recursive: true, force: true });
  }
});

async function scratchDir() {
  const base = join(process.cwd(), '.orbit', 'tmp');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'boards-8451-'));
  scratchRoots.push(root);
  return root;
}

function actor(role, id) {
  return {
    role,
    identity: { kind: role, id, label: `${role} ${id}` },
    classification_basis: 'test',
  };
}

function gitResult(error, stdout, stderr) {
  return {
    status: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
    stdout: stdout || '',
    stderr: stderr || '',
  };
}

function runGitCommand(cwd, args) {
  return new Promise(resolve => {
    execFile('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000 }, (error, stdout, stderr) => {
      resolve(gitResult(error, stdout, stderr));
    });
  });
}

async function gitOk(cwd, args) {
  const result = await runGitCommand(cwd, args);
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

async function makeRepoFixture() {
  const root = await scratchDir();
  const hooks = join(root, 'no-hooks');
  const remote = join(root, 'remote.git');
  const publisher = join(root, 'publisher');
  const project = join(root, 'project');
  await mkdir(hooks, { recursive: true });
  await mkdir(remote, { recursive: true });
  const setup = (cwd, args) => gitOk(cwd, ['-c', `core.hooksPath=${hooks}`, '-c', 'user.email=board-8451@example.com', '-c', 'user.name=Board 8451', ...args]);
  await setup(remote, ['init', '--bare']);
  await setup(remote, ['symbolic-ref', 'HEAD', 'refs/heads/master']);
  await mkdir(publisher, { recursive: true });
  await setup(publisher, ['init', '-b', 'master']);
  await writeFile(join(publisher, 'README'), 'initial\n');
  await setup(publisher, ['add', 'README']);
  await setup(publisher, ['commit', '-m', 'initial']);
  await setup(publisher, ['remote', 'add', 'origin', remote]);
  await setup(publisher, ['push', 'origin', 'master']);
  await setup(root, ['clone', remote, 'project']);
  await setup(project, ['checkout', '-b', 'claude/deaths-record']);
  return { root, hooks, remote, publisher, project, setup };
}

function countingGit(hooks, commands) {
  return async (cwd, args) => {
    commands.push([...args]);
    return runGitCommand(cwd, ['-c', `core.hooksPath=${hooks}`, ...args]);
  };
}

test('a commit pushed after the clone last fetched resolves on the first claim without moving the checkout', async () => {
  const { hooks, publisher, project, setup } = await makeRepoFixture();
  const beforeBranch = await gitOk(project, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const beforeHead = await gitOk(project, ['rev-parse', 'HEAD']);
  assert.equal(beforeBranch, 'claude/deaths-record');
  await writeFile(join(publisher, 'later.txt'), 'later\n');
  await setup(publisher, ['add', 'later.txt']);
  await setup(publisher, ['commit', '-m', 'later']);
  const pushed = await setup(publisher, ['rev-parse', 'HEAD']);
  await setup(publisher, ['push', 'origin', 'master']);

  const commands = [];
  let clock = Date.parse('2026-11-04T12:00:00.000Z');
  const store = new BoardStore({
    boardsDir: join(await scratchDir(), 'boards'),
    resolveProject: () => ({ path: project, defaultBranch: 'master' }),
    runGit: countingGit(hooks, commands),
    now: () => clock,
  });
  const board = await store.create({
    title: 'Release',
    project: 'peasants',
    html: '<article data-board-item="ship-note">Ship note</article>',
  }, actor('author', 'planner'));
  const claimed = await store.claim(board.meta.id, 'ship-note', { commit: pushed, note: 'landed on main' }, actor('worker', 'run-1'));

  assert.equal(claimed.status, 'claimed');
  assert.equal(claimed.verification, null);
  assert.equal(claimed.evidence_status, 'resolved');
  assert.equal(claimed.evidence.resolved_hash, pushed);
  assert.equal(claimed.evidence.default_branch, 'master');
  assert.equal(commands.filter(args => args[0] === 'fetch').length, 1);
  assert.deepEqual(commands.find(args => args[0] === 'fetch'), ['fetch', 'origin']);
  assert.equal(commands.some(args => ['checkout', 'merge', 'pull', 'reset', 'switch'].includes(args[0])), false);
  assert.equal(await gitOk(project, ['rev-parse', '--abbrev-ref', 'HEAD']), beforeBranch);
  assert.equal(await gitOk(project, ['rev-parse', 'HEAD']), beforeHead);
  assert.equal(await gitOk(project, ['status', '--porcelain']), '');

  clock += 1_000;
  const again = await store.claim(board.meta.id, 'ship-note', { commit: MISSING_COMMIT }, actor('worker', 'run-2'));
  assert.equal(commands.filter(args => args[0] === 'fetch').length, 1);
  assert.equal(again.status, 'claimed');
  assert.equal(again.evidence_status, 'unresolved');
  assert.match(again.evidence_reason, /does not exist/);
  assert.doesNotMatch(again.evidence_reason, /could not be checked/);
});

test('an unresolved claim re-resolves on the next board read once the commit exists', async () => {
  const { hooks, publisher, project, setup } = await makeRepoFixture();
  await writeFile(join(publisher, 'later.txt'), 'later\n');
  await setup(publisher, ['add', 'later.txt']);
  await setup(publisher, ['commit', '-m', 'later']);
  const pushed = await setup(publisher, ['rev-parse', 'HEAD']);
  let clock = Date.parse('2026-11-04T12:00:00.000Z');
  const commands = [];
  const store = new BoardStore({
    boardsDir: join(await scratchDir(), 'boards'),
    resolveProject: () => ({ path: project, defaultBranch: 'master' }),
    runGit: countingGit(hooks, commands),
    now: () => clock,
  });
  const board = await store.create({
    title: 'Release',
    project: 'peasants',
    html: '<article data-board-item="waiting">Waiting</article><article data-board-item="other">Other</article>',
  }, actor('author', 'planner'));
  const worker = actor('worker', 'run-1');
  const missing = await store.claim(board.meta.id, 'waiting', { commit: pushed, note: 'waiting on fetch' }, worker);
  const burst = await store.claim(board.meta.id, 'other', { commit: OTHER_MISSING }, worker);
  assert.equal(missing.evidence_status, 'unresolved');
  assert.match(missing.evidence_reason, /does not exist/);
  assert.equal(burst.evidence_status, 'unresolved');
  assert.equal(commands.filter(args => args[0] === 'fetch').length, 1);

  await setup(publisher, ['push', 'origin', 'master']);
  const staleRead = await store.get(board.meta.id);
  assert.equal(staleRead.ledger.items.waiting.evidence_status, 'unresolved');
  assert.equal(staleRead.ledger.items.waiting.status, 'claimed');
  assert.equal(commands.filter(args => args[0] === 'fetch').length, 1);

  clock += 60_000;
  const read = await store.get(board.meta.id);
  const item = read.ledger.items.waiting;
  assert.equal(commands.filter(args => args[0] === 'fetch').length, 2);
  assert.equal(item.status, 'claimed');
  assert.equal(item.verification, null);
  assert.equal(item.note, 'waiting on fetch');
  assert.equal(item.evidence_status, 'resolved');
  assert.equal(item.evidence.resolved_hash, pushed);
  assert.equal(item.evidence.default_branch, 'master');
  assert.match(JSON.stringify(item.history), /re-resolved/);
  assert.match(JSON.stringify(read.ledger.history), /re-resolved/);
  assert.equal(read.ledger.items.other.evidence_status, 'unresolved');
});

test('a re-claim without a note keeps the note, and an empty string clears it', async () => {
  const store = new BoardStore({
    boardsDir: join(await scratchDir(), 'boards'),
    resolveProject: () => ({ path: process.cwd(), defaultBranch: 'master' }),
    runGit: async (_root, args) => {
      if (args[0] === 'symbolic-ref') return { status: 0, stdout: 'origin/master\n', stderr: '' };
      if (args[0] === 'merge-base') return { status: 0, stdout: '', stderr: '' };
      if (args[0] === 'rev-parse' && String(args[2] || args[1]).includes('origin/master')) {
        return { status: 0, stdout: `${DEFAULT_TIP}\n`, stderr: '' };
      }
      if (args[0] === 'rev-parse') return { status: 0, stdout: `${FULL_COMMIT}\n`, stderr: '' };
      return { status: 1, stdout: '', stderr: 'unexpected git call' };
    },
  });
  const board = await store.create({
    title: 'Notes',
    project: 'orbit',
    html: '<article data-board-item="note-item">Note</article>',
  }, actor('author', 'planner'));
  const worker = actor('worker', 'run-1');
  const first = await store.claim(board.meta.id, 'note-item', { commit: 'abc1234', note: 'keep this' }, worker);
  assert.equal(first.note, 'keep this');
  const omitted = await store.claim(board.meta.id, 'note-item', { commit: 'abc1234' }, worker);
  assert.equal(omitted.note, 'keep this');
  assert.equal(omitted.claim_history.at(-1).note, 'keep this');
  assert.equal(omitted.status, 'claimed');
  assert.equal(omitted.verification, null);
  const explicitNull = await store.claim(board.meta.id, 'note-item', { commit: 'abc1234', note: null }, worker);
  assert.equal(explicitNull.note, 'keep this');
  const cleared = await store.claim(board.meta.id, 'note-item', { commit: 'abc1234', note: '' }, worker);
  assert.equal(cleared.note, '');
  assert.equal(cleared.claim_history.at(-1).note, '');
});

test('a failed origin fetch is recorded as could not check and is not retried inside the minute', async () => {
  let clock = Date.parse('2026-11-04T12:00:00.000Z');
  let fetches = 0;
  const store = new BoardStore({
    boardsDir: join(await scratchDir(), 'boards'),
    resolveProject: () => ({ path: process.cwd(), defaultBranch: 'master' }),
    now: () => clock,
    runGit: async (_root, args) => {
      if (args[0] === 'fetch') {
        fetches += 1;
        return { status: 128, stdout: '', stderr: 'Authentication failed' };
      }
      return { status: 128, stdout: '', stderr: 'missing' };
    },
  });
  const board = await store.create({
    title: 'Offline',
    project: 'orbit',
    html: '<article data-board-item="offline">Offline</article><article data-board-item="burst">Burst</article>',
  }, actor('author', 'planner'));
  const worker = actor('worker', 'run-offline');
  const first = await store.claim(board.meta.id, 'offline', { commit: 'abc1234' }, worker);
  const second = await store.claim(board.meta.id, 'burst', { commit: 'abc1235' }, worker);
  assert.equal(fetches, 1);
  assert.equal(first.status, 'claimed');
  assert.equal(first.evidence_status, 'unresolved');
  assert.match(first.evidence_reason, /could not be checked/);
  assert.match(first.evidence_reason, /Authentication failed/);
  assert.doesNotMatch(first.evidence_reason, /does not exist/);
  assert.match(second.evidence_reason, /could not be checked/);
  assert.doesNotMatch(second.evidence_reason, /does not exist/);
  clock += 60_000;
  const retried = await store.claim(board.meta.id, 'offline', { commit: 'abc1234' }, worker);
  assert.equal(fetches, 2);
  assert.match(retried.evidence_reason, /could not be checked/);
  assert.doesNotMatch(retried.evidence_reason, /within the last minute/);
});

test('a failed fetch still renders the claim as needs verification and keeps the note', async () => {
  const store = new BoardStore({
    boardsDir: join(await scratchDir(), 'boards'),
    resolveProject: () => ({ path: process.cwd(), defaultBranch: 'master' }),
    now: () => 0,
    runGit: async () => ({ status: 1, stdout: '', stderr: 'offline' }),
  });
  const board = await store.create({
    title: 'Render',
    project: 'orbit',
    html: '<article data-board-item="visible">Visible</article>',
  }, actor('author', 'planner'));
  await store.claim(board.meta.id, 'visible', { commit: 'abc1234', note: 'still claimed' }, actor('worker', 'run-render'));
  const rendered = await store.render(board.meta.id);
  assert.match(rendered.html, /Couldn&#39;t verify yet|Couldn't verify yet/);
  assert.match(rendered.html, /still claimed|Commit abc1234/);
  const read = await store.get(board.meta.id);
  assert.equal(read.ledger.items.visible.status, 'claimed');
  assert.equal(read.ledger.items.visible.verification, null);
  assert.equal(read.ledger.items.visible.note, 'still claimed');
});
