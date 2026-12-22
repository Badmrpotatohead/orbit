import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
const scratch = mkdtempSync(join(tmpdir(), 'orbit-prediction-queue-'));
process.env.ORBIT_CONFIG_DIR = join(scratch, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR);
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({ projectsRoot: scratch }));
const queue = await import('../src/queue.js');
const { makeIsolationClaimHook } = await import('../src/worktree-run-isolation.js');
const { createQueueAllDbReader } = await import('../src/queue-all-worker-db.js');
const { buildQueueAllCanonicalPayload } = await import('../src/queue-all-builder.js');
const { createMergePredictions } = await import('../src/run-merge-prediction.js');
await queue.initQueue();
const db = queue.getDb();
test.after(() => { db.close(); rmSync(scratch, { recursive: true, force: true, maxRetries: 4 }); });

const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const render = vm.runInNewContext(pipeline.slice(pipeline.indexOf('function rpMergePredictionHtml'),
  pipeline.indexOf('function _rpStatusPathList')) + '\nrpMergePredictionHtml', {
  esc: value => value.replaceAll('&', '&amp;'),
});

test('waiting card follows canonical changes and hides an unavailable run branch', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'orbit-predict-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' });
  const file = 'a & b.txt';
  git('init', '-qb', 'main');
  git('config', 'user.name', 'fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  function commit(text) {
    writeFileSync(join(cwd, file), text);
    git('add', '--', file);
    git('commit', '-qm', text);
  }
  commit('base');
  git('switch', '-qc', 'run/q1');
  commit('run');
  git('switch', '-q', 'main');

  const id = queue.enqueue('fixture', '[Fixture] Prompt #1 — waiting', null, 'pending');
  makeIsolationClaimHook({ slug: 'fixture', projectRoot: cwd, canonicalRef: 'refs/heads/main',
    baselineCommit: git('rev-parse', 'HEAD').trim() })(db, id);
  db.prepare("UPDATE prompts SET status='finalizing' WHERE id=?").run(id);
  const reader = createQueueAllDbReader(db);
  const card = async () => {
    const { body } = await buildQueueAllCanonicalPayload({
      dbReader: reader, readSnapshots: async () => ({}), config: { projects: { fixture: { path: cwd } } },
      params: { showAll: true },
    });
    return JSON.parse(body).items.find(item => item.queueRowId === id);
  };
  assert.equal(render(await card()), '');
  commit('canonical');
  const refs = git('show-ref');
  const conflicted = await card();
  assert.deepEqual(conflicted.mergePrediction, { status: 'conflicted', paths: [file] });
  assert.match(render(conflicted), /Possible merge conflict[\s\S]*a &amp; b\.txt/);
  assert.equal(git('show-ref'), refs);
  assert.equal(git('status', '--porcelain'), '');
  commit('run');
  assert.equal(render(await card()), '');
  commit('canonical again');
  assert.equal((await card()).mergePrediction.status, 'conflicted');
  git('branch', '-D', 'run/q1');
  const missing = await card();
  assert.equal(missing.mergePrediction.status, 'unknown');
  assert.equal(render(missing), '');
});

test('old Git disables checks for the worker lifetime', async () => {
  const calls = [];
  const attach = createMergePredictions(async (_, args) => {
    calls.push(args);
    return { ok: true, stdout: 'git version 2.37.5' };
  });
  const item = { project: 'fixture', queueRowId: 1, finalState: 'PENDING_INTEGRATION' };
  for (let poll = 0; poll < 2; poll++) {
    await attach([item], { fixture: { path: '.' } }, () => ({ canonicalRef: 'main', runBranch: 'run/q1' }));
    assert.equal(render(item), '');
  }
  assert.deepEqual(calls, [['--version']]);
});
test('unchanged tips reuse the merge and absent ownership stays unknown', async () => {
  const canonical = 'a'.repeat(40);
  const run = 'b'.repeat(40);
  const commands = [];
  const attach = createMergePredictions(async (_, args) => {
    commands.push(args[0]);
    if (args[0] === '--version') return { ok: true, stdout: 'git version 2.38.0' };
    if (args[0] === 'rev-parse') return { ok: true, stdout: ['false', canonical, run].join('\n') };
    return { status: 0, stdout: canonical + '\0' };
  });
  const item = { project: 'fixture', queueRowId: 1, status: 'finalizing' };
  const project = { fixture: { path: '.' } };
  const owner = () => ({ canonicalRef: 'main', runBranch: 'run/q1' });
  await attach([item], project, owner);
  await attach([item], project, owner);
  assert.deepEqual(item.mergePrediction, { status: 'clean' });
  assert.deepEqual(commands, ['--version', 'rev-parse', 'merge-tree', 'rev-parse']);
  await attach([item], project, () => null);
  assert.deepEqual(item.mergePrediction, { status: 'unknown' });
});
