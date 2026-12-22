import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { git, sanitizeGitEnv } from './helpers/git.mjs';

// Worker Git processes must inherit only the disposable repository's hooks,
// never this queued run's injected commit-recording configuration.
const fixtureGitEnv = sanitizeGitEnv(process.env);
for (const key of Object.keys(process.env)) if (!Object.hasOwn(fixtureGitEnv, key)) delete process.env[key];
if (fixtureGitEnv.PATH) process.env.PATH = fixtureGitEnv.PATH;
if (fixtureGitEnv.Path) process.env.Path = fixtureGitEnv.Path;

// Outside every checkout: a fixture that lost its own .git must not fall
// through to the real repository's config (see scripts/test-fixture-environment.mjs).
const root = mkdtempSync(join(tmpdir(), 'coordinator-integration-7958-'));
process.env.ORBIT_CONFIG_DIR = root;
writeFileSync(join(root, 'config.json'), JSON.stringify({ projectsRoot: root, projects: { fixture: { path: root } } }));
const q = await import('../src/queue.js'); await q.initQueue(); const db = q.getDb();
const { mountCoordinatorRoutes } = await import('../src/routes/coordinator.js');
const { resetGitExecutorForTests } = await import('../src/git-executor.js');
const config = { projects: { fixture: { path: root, gitPublish: { mode: 'commit-only', branch: 'master' } } } };
const handlers = new Map(), capture = method => (path, ...chain) => handlers.set(`${method} ${path}`, chain.at(-1));
mountCoordinatorRoutes({ app: { get: capture('get'), post: capture('post'), patch: capture('patch'), put: capture('put'), delete: capture('delete') },
  config, requireLocalhost: (_req, _res, next) => next?.(), broadcastDeployEvent() {}, spawnClaudeCode() { throw new Error('No child execution allowed'); },
  _coordSubtaskBuffers: new Map(), getClaudePath() {}, resolveProject() {}, getSpawnEnv: () => ({}) });
test.after(async () => { await resetGitExecutorForTests(); db.close(); (await import('../src/config.js')).resetConfigCacheForTests();
  await new Promise(resolve => setImmediate(resolve));
});
process.once('exit', () => {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
  catch (error) { if (error.code !== 'EBUSY') throw error; console.warn(`Scratch fixture retained after shutdown: ${root}`); }
});
async function merge(id) {
  let status = 200, body;
  await handlers.get('post /coordinators/:id/merge')({ params: { id }, body: {} },
    { status(value) { status = value; return this; }, json(value) { body = value; return this; } });
  return { status, body };
}
// Every fixture starts from the same one-commit repository; build it once and
// copy it. Git process launches are this file's whole cost (each one measured
// 0.5-3s on a loaded Windows machine), and a copied .git directory is an
// ordinary, independent repository (#7961).
let template = null;
function templateRepository() {
  if (template) return template;
  const repo = join(root, `template-${randomUUID()}`); mkdirSync(repo);
  const run = (...args) => git(repo, args).trim();
  run('init', '-q', '-b', 'master');
  run('config', 'user.name', 'Fixture'); run('config', 'user.email', 'fixture@example.invalid');
  run('config', 'core.hooksPath', '.git/no-hooks'); run('config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'shared.txt'), 'base\n'); run('add', '.'); run('commit', '-q', '-m', 'base');
  template = { repo, base: run('rev-parse', 'HEAD') };
  return template;
}
function fixture(size = 4, conflict = false) {
  const repo = join(root, randomUUID());
  const { repo: templateRepo, base } = templateRepository();
  cpSync(templateRepo, repo, { recursive: true });
  const run = (...args) => git(repo, args).trim();
  const created = q.createCoordinatorWithSubtasks({ project: 'fixture', projectPath: repo, title: 'Integration authority', base_commit: base,
    subtasks: Array.from({ length: size }, (_, i) => ({ title: `Child ${i}`, prompt: `Implement child ${i}`, phase: i + 1 })) });
  const branches = [];
  for (const [index, id] of created.subtaskIds.entries()) {
    const branch = `coord-${created.coordinatorId}-sub-${id}`; branches.push(branch);
    run('checkout', '-q', '-b', branch, base);
    writeFileSync(join(repo, conflict ? 'shared.txt' : `child-${index}.txt`), `child ${index}\n`);
    run('add', '.'); run('commit', '-q', '-m', `child ${index}`);
  }
  // One rev-parse names every child commit, in branch order.
  const commits = run('rev-parse', ...branches).split(/\r?\n/).map(value => value.trim());
  assert.equal(commits.length, branches.length);
  for (const [index, id] of created.subtaskIds.entries()) q.updateSubtaskStatus(id, 'completed', { commitHash: commits[index] });
  run('checkout', '-q', 'master');
  const integration = `feature/coordinator-${created.coordinatorId}`;
  run('branch', integration, base); q.updateCoordinatorIntegrationBranch(created.coordinatorId, integration);
  q.updateCoordinatorStatus(created.coordinatorId, 'pending_gate2');
  config.projects.fixture.path = repo;
  return { ...created, repo, run, base, commits, branches, integration };
}
const included = (f, commit, ref) => { assert.equal(f.run('merge-base', '--is-ancestor', commit, ref), ''); };

test('existing incomplete integration branch assembles all four required child commits before target credit/cleanup', async () => {
  const f = fixture();
  f.run('checkout', '-q', f.integration); f.run('merge', '--no-ff', '-m', 'first two phases', ...f.branches.slice(0, 2)); f.run('checkout', '-q', 'master');
  db.prepare('UPDATE subtasks SET commit_hash = NULL WHERE id = ?').run(f.subtaskIds[3]);
  const before = db.prepare('SELECT COUNT(*) n FROM prompts').get().n;
  const result = await merge(f.coordinatorId);
  assert.equal(result.status, 200, JSON.stringify(result.body)); assert.equal(result.body.success, true);
  for (const commit of f.commits) included(f, commit, 'master');
  assert.equal(q.getCoordinator(f.coordinatorId).status, 'merged');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM prompts').get().n, before);
  const head = f.run('rev-parse', 'master');
  const replay = await merge(f.coordinatorId);
  assert.equal(replay.body.success, true, JSON.stringify(replay)); assert.equal(replay.body.replayed, true);
  assert.equal(f.run('rev-parse', 'master'), head);
});

test('partial reconstruction with a child conflict refuses credit and preserves child branch/worktree', async () => {
  const f = fixture(2, true);
  const wt = join(f.repo, '.worktrees', `coord-${f.coordinatorId}-sub-${f.subtaskIds[1]}`);
  f.run('worktree', 'add', wt, f.branches[1]);
  db.prepare('UPDATE subtasks SET worktree = ? WHERE id = ?').run(wt, f.subtaskIds[1]);
  const finalized = await q.finalizeCoordinatorSubtaskWorktreeAsync({ projectRoot: f.repo, coordinatorId: f.coordinatorId,
    subtaskId: f.subtaskIds[0], worktreePath: join(f.repo, 'absent'), terminalStatus: 'completed' });
  assert.ok(finalized.warning);
  const result = await merge(f.coordinatorId);
  assert.equal(result.status, 409); assert.equal(result.body.success, false); assert.match(result.body.error, /integration reconstruction failed/);
  assert.equal(q.getCoordinator(f.coordinatorId).status, 'pending_gate2');
  assert.equal(f.run('rev-parse', 'master'), f.base); assert.equal(existsSync(wt), true);
  assert.equal(f.run('rev-parse', f.branches[1]), f.commits[1]);
  // The first merge succeeded; it cannot hide the second child's failure.
  assert.deepEqual(result.body.conflicts.map(value => value.split(':')[0]), [`sub #${f.subtaskIds[1]}`], JSON.stringify(result.body));
  included(f, f.commits[0], f.integration);
  const failedFinalize = await q.finalizeCoordinatorSubtaskWorktreeAsync({ projectRoot: f.repo, coordinatorId: f.coordinatorId,
    subtaskId: f.subtaskIds[1], worktreePath: wt, terminalStatus: 'completed' });
  assert.equal(failedFinalize.merged, false); assert.ok(failedFinalize.mergeError); assert.equal(existsSync(wt), true);
  const retry = await merge(f.coordinatorId); assert.equal(retry.status, 409); assert.equal(existsSync(wt), true);
});

test('missing child ref is recovered from durable exact commit evidence; unknown commit refuses without cleanup', async () => {
  const f = fixture(2); f.run('branch', '-D', f.branches[1]);
  const result = await merge(f.coordinatorId); assert.equal(result.body.success, true, JSON.stringify(result));
  for (const commit of f.commits) included(f, commit, 'master');
  const broken = fixture(1);
  broken.run('branch', '-D', broken.branches[0]);
  db.prepare('UPDATE subtasks SET commit_hash = ? WHERE id = ?').run('f'.repeat(40), broken.subtaskIds[0]);
  const refused = await merge(broken.coordinatorId); assert.equal(refused.status, 409);
  assert.match(refused.body.error, /unavailable/); assert.equal(broken.run('rev-parse', 'master'), broken.base);
  assert.equal(q.getCoordinator(broken.coordinatorId).status, 'pending_gate2');
});

test('configured remote target must contain every child before merged credit', async () => {
  const f = fixture(2), remote = join(root, `remote-${randomUUID()}`); mkdirSync(remote);
  git(remote, ['init', '--bare', '-q']); f.run('remote', 'add', 'origin', remote); f.run('push', '-u', 'origin', 'master');
  config.projects.fixture.gitPublish = { mode: 'push-upstream', branch: 'master', remote: 'origin' };
  const result = await merge(f.coordinatorId); assert.equal(result.body.success, true, JSON.stringify(result));
  const advertised = f.run('ls-remote', 'origin', 'refs/heads/master').split(/\s/)[0];
  for (const commit of f.commits) included(f, commit, advertised);
  const broken = fixture(1); broken.run('remote', 'add', 'origin', join(root, 'nonexistent-remote'));
  const refused = await merge(broken.coordinatorId); assert.equal(refused.status, 409); assert.equal(refused.body.success, false);
  assert.equal(q.getCoordinator(broken.coordinatorId).status, 'pending_gate2');
  assert.equal(broken.run('rev-parse', broken.branches[0]), broken.commits[0]);
  config.projects.fixture.gitPublish = { mode: 'commit-only', branch: 'master' };
});
