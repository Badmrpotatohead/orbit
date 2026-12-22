import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { runIndexJanitor, runIndexJanitorAsync } from '../src/index-janitor.js';

const tempParent = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(tempParent, { recursive: true });
const root = mkdtempSync(join(tempParent, 'index-janitor-'));
test.after(() => rmSync(root, { recursive: true, force: true }));
function git(dir, args) { const env = { ...process.env }; delete env.GIT_INDEX_FILE; delete env.GIT_DIR; delete env.GIT_WORK_TREE; const count = Number(env.GIT_CONFIG_COUNT || 0); for (let i = 0; i < count; i += 1) { delete env[`GIT_CONFIG_KEY_${i}`]; delete env[`GIT_CONFIG_VALUE_${i}`]; } delete env.GIT_CONFIG_COUNT; const r = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8', windowsHide: true }); assert.equal(r.status, 0, r.stderr); return String(r.stdout || ''); }
function repo(name) { const dir = join(root, name); mkdirSync(dir, { recursive: true }); git(dir, ['init', '-b', 'master']); git(dir, ['config', 'user.email', 'test@example.invalid']); git(dir, ['config', 'user.name', 'Test']); git(dir, ['config', 'core.hooksPath', '']); writeFileSync(join(dir, 'file.txt'), 'base\n'); git(dir, ['add', 'file.txt']); git(dir, ['commit', '-m', 'base']); return dir; }
function staged(dir, body) { writeFileSync(join(dir, 'file.txt'), body); git(dir, ['add', 'file.txt']); }

test('orphaned staged content is parked without touching index or worktree bytes', async () => {
  const dir = repo('orphan'); staged(dir, 'changed\n'); const before = readFileSync(join(dir, 'file.txt'));
  const indexPath = join(dir, git(dir, ['rev-parse', '--git-path', 'index']).trim());
  const indexBefore = readFileSync(indexPath);
  const result = await runIndexJanitor({ projectRoot: dir, slug: 'orbit', now: () => '2026-07-20T00:00:00.000Z' });
  assert.equal(result.ran, true); assert.deepEqual(readFileSync(join(dir, 'file.txt')), before);
  assert.deepEqual(readFileSync(indexPath), indexBefore);
  assert.equal(git(dir, ['diff', '--cached', '--name-only']), 'file.txt\n');
  assert.equal(git(dir, ['show', `${result.refName}:file.txt`]), 'changed\n');
  assert.equal(result.operatorAction.command, `git cherry-pick ${result.refName}`);
  assert.equal(existsSync(result.salvagePath), true); assert.match(readFileSync(result.salvagePath, 'utf8'), /changed/);
});

test('a live run preserves its staged index content', async () => {
  const dir = repo('live'); staged(dir, 'owned\n'); const db = { prepare: () => ({ all: () => [{ id: 7, status: 'running', metadata: '{}' }] }) };
  const result = await runIndexJanitor({ projectRoot: dir, db, slug: 'orbit' });
  assert.equal(result.ran, false); assert.equal(result.reason, 'live-run'); assert.match(git(dir, ['diff', '--cached']), /owned/);
});

test('async production janitor parks the staged tree without changing index bytes', async () => {
  const dir = repo('async'); staged(dir, 'async changed\n');
  const indexPath = join(dir, git(dir, ['rev-parse', '--git-path', 'index']).trim());
  const indexBefore = readFileSync(indexPath);
  const result = await runIndexJanitorAsync({ projectRoot: dir, slug: 'orbit', now: () => '2026-07-20T00:00:01.000Z' });
  assert.equal(result.ran, true, JSON.stringify(result));
  assert.deepEqual(readFileSync(indexPath), indexBefore);
  assert.equal(git(dir, ['show', `${result.refName}:file.txt`]), 'async changed\n');
});

test('large staged patches stay in the Git worker and do not block the server loop', async () => {
  const dir = repo('large-worker-patch');
  staged(dir, `${'worker-owned-patch\n'.repeat(350_000)}`);
  let timerTicks = 0;
  let maximumGapMs = 0;
  let previousAtMs = performance.now();
  const timer = setInterval(() => {
    const currentAtMs = performance.now();
    maximumGapMs = Math.max(maximumGapMs, currentAtMs - previousAtMs);
    previousAtMs = currentAtMs;
    timerTicks += 1;
  }, 2);
  try {
    const result = await runIndexJanitorAsync({
      projectRoot: dir,
      slug: 'orbit',
      now: () => '2026-07-20T00:00:02.000Z',
    });
    assert.equal(result.ran, true, JSON.stringify(result));
  } finally {
    clearInterval(timer);
  }
  assert.ok(timerTicks > 5, `expected event-loop progress, observed ${timerTicks} tick(s)`);
  assert.ok(maximumGapMs < 50, `index janitor blocked the server loop for ${maximumGapMs.toFixed(3)}ms`);
});

test('production janitor source has no main-loop patch writes or index copies', () => {
  const source = readFileSync(new URL('../src/index-janitor.js', import.meta.url), 'utf8');
  assert.match(source, /runGitTaskInWorker\(root, 'park-index-janitor'/);
  assert.doesNotMatch(source, /\b(?:writeFileSync|copyFileSync|mkdtempSync|readdirSync|rmSync)\b/);
  assert.doesNotMatch(source, /--binary[\s\S]*runGitJob/);
});

test('secret-pattern staged content is parked and logged loudly without unstaging', async () => {
  const dir = repo('secret'); staged(dir, '-----BEGIN OPENSSH PRIVATE KEY-----\n'); const lines = [];
  const result = await runIndexJanitor({ projectRoot: dir, log: line => lines.push(line) });
  assert.equal(result.ran, true); assert.equal(result.secretPattern, true); assert.match(lines.join('\n'), /\[index-janitor\] SECRET-PATTERN/); assert.equal(git(dir, ['diff', '--cached', '--name-only']), 'file.txt\n');
});
