import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  resetPoolSlotSourceAsync,
  salvagePoolSlotBeforeReuseAsync, recoverStaleRunBranch, recoverStaleRunBranchAsync, ensureRunLifecycleSchema,
} from '../src/worktree-run-isolation.js';
import { enforceExpiredSlotLease } from '../src/slot-state-leases.js';
import { PROCESS_IDENTITY_RESULTS as ID } from '../src/process-identity-authority.js';
import vm from 'node:vm';
import { POOL_OWNER_MARKER } from '../src/pool-owner-file-contract.js';
import { seedGit, spawnGit } from './helpers/git.mjs';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(cwd, args) {
  return seedGit(cwd, args);
}

function gitResult(cwd, args, options = {}) {
  // Production's runGit trims by default and returns raw bytes when a caller
  // asks for `trimOutput: false` (the `-z` porcelain readers do). Honouring the
  // flag matters: trimming a `-z` status stream eats the leading status column
  // of the first entry and turns " M seed.txt" into a nonexistent path.
  const shape = output => (options.trimOutput === false ? output : String(output).trim());
  const result = spawnGit(cwd, args, { extraEnv: options.env || {}, spawnOpts: { input: options.input } });
  return {
    ok: result.status === 0,
    status: result.status ?? 1,
    stdout: shape(result.stdout || ''),
    stderr: String(result.stderr || result.error?.message || ''),
  };
}

const runGit = async (cwd, args, options = {}) => gitResult(cwd, args, options);

function salvageRefs(root) {
  const out = git(root, ['for-each-ref', '--format=%(refname)', 'refs/salvage/']);
  return out ? out.split('\n').map(line => line.trim()).filter(Boolean) : [];
}

function fixtureDb(queueRowId, metadata = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, status TEXT, metadata TEXT)');
  db.prepare('INSERT INTO prompts (id, status, metadata) VALUES (?, ?, ?)')
    .run(queueRowId, 'failed', JSON.stringify(metadata));
  return db;
}

function fixture() {
  const root = mkdtempSync(join(scratchRoot, 'pool-slot-park-7620-'));
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  // Deterministic bytes on every platform: the assertions compare file content.
  git(root, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, 'seed.txt'), 'seed\n');
  git(root, ['add', '--', 'seed.txt']);
  git(root, ['commit', '-m', 'seed']);
  return root;
}

function slotFor(root, slotId, runBranch) {
  const baseline = git(root, ['rev-parse', 'HEAD']);
  const slotPath = join(root, '.worktrees', 'dependency-pool', `slot-${slotId}`);
  mkdirSync(join(root, '.worktrees', 'dependency-pool'), { recursive: true });
  git(root, ['worktree', 'add', '-b', runBranch, slotPath, baseline]);
  writeFileSync(join(slotPath, POOL_OWNER_MARKER), `${JSON.stringify({
    schemaVersion: 1,
    queueRowId: Number(String(runBranch).replace(/\D+/g, '')),
    runToken: `token-${slotId}`,
    slotId,
    ownerPid: 999999,
  }, null, 2)}\n`);
  return { baseline, slotPath, runBranch };
}


function leaseFixture(t) {
  const root = fixture();
  const { slotPath, baseline } = slotFor(root, 1, 'run/q8260');
  // No scratch is present and the owner marker is generated, not task content.
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT)");
  ensureRunLifecycleSchema(db);
  db.prepare("INSERT INTO prompts VALUES (8260, 'orbit', 'completed', '{}')").run();
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, created_at, updated_at)
    VALUES ('orbit', 1, ?, 'cleanup-pending', 'old', 'old')`).run(slotPath);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, slotPath, baseline, db };
}
async function release(f, overrides = {}) {
  const slot = f.db.prepare('SELECT * FROM worktree_dependency_pool').get();
  return enforceExpiredSlotLease(f.db, slot, { force: true, allowUnleasedOwnerless: true,
    projectRoot: f.root, runGit, ownerIsLive: false, verifyOwner: async () => ID.DEAD,
    detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
    detectPersistentServices: async () => ({ services: [], diagnostics: [] }), ...overrides });
}
for (const unique of [false, true]) {
  test(`deleted branch ownerless release, unique=${unique}`, async t => {
    const f = leaseFixture(t);
    git(f.root, ['update-ref', '-d', 'refs/heads/run/q8260']);
    if (unique) writeFileSync(join(f.slotPath, 'unique.txt'), 'unique content');
    const result = await release(f);
    assert.equal(result.released, true, JSON.stringify(result));
    assert.equal(f.db.prepare('SELECT state FROM worktree_dependency_pool').get().state, 'available');
    assert.equal(git(f.slotPath, ['rev-parse', 'HEAD']), f.baseline);
    const refs = salvageRefs(f.root);
    assert.equal(refs.length, unique ? 1 : 0);
    if (unique) assert.equal(git(f.root, ['show', `${refs[0]}:unique.txt`]), 'unique content');
  });
}
test('superseded staged blob is released with no salvage', async t => {
  const f = leaseFixture(t);
  writeFileSync(join(f.root, 'seed.txt'), 'new canonical version');
  git(f.root, ['add', 'seed.txt']); git(f.root, ['commit', '-m', 'supersede']);
  const tip = git(f.root, ['rev-parse', 'HEAD']);
  git(f.slotPath, ['reset', '--hard', tip]);
  writeFileSync(join(f.slotPath, 'seed.txt'), 'seed\n');
  git(f.slotPath, ['add', 'seed.txt']);
  const result = await release(f);
  assert.equal(result.released, true, JSON.stringify(result));
  assert.deepEqual(salvageRefs(f.root), []);
  assert.equal(readFileSync(join(f.slotPath, 'seed.txt'), 'utf8'), 'new canonical version');
});
test('staged-only unique bytes and different working bytes both survive', async t => {
  const f = leaseFixture(t);
  writeFileSync(join(f.slotPath, 'seed.txt'), 'staged unique'); git(f.slotPath, ['add', 'seed.txt']);
  writeFileSync(join(f.slotPath, 'seed.txt'), 'working unique');
  git(f.root, ['update-ref', '-d', 'refs/heads/run/q8260']);
  assert.equal((await release(f)).released, true);
  const [ref] = salvageRefs(f.root);
  assert.equal(git(f.root, ['show', `${ref}:seed.txt`]), 'working unique');
  assert.equal(git(f.root, ['show', `${ref}^:seed.txt`]), 'staged unique');
});
test('failure to create a salvage ref keeps unique bytes and refuses release', async t => {
  const f = leaseFixture(t);
  writeFileSync(join(f.slotPath, 'unique.txt'), 'keep me');
  const result = await release(f, { runGit: async (cwd, args, opts) =>
    args[0] === 'update-ref' && args[1]?.startsWith('refs/salvage/')
      ? { ok: false, status: 1, stderr: 'ref locked' } : runGit(cwd, args, opts) });
  assert.equal(result.released, false);
  assert.match(result.detail, /salvage ref creation failed/);
  assert.equal(readFileSync(join(f.slotPath, 'unique.txt'), 'utf8'), 'keep me');
});
for (const recover of [recoverStaleRunBranch, recoverStaleRunBranchAsync]) {
  test(`stale branch recovery ${recover.name} refuses checked-out branch, retires after detach`, async t => {
    const f = leaseFixture(t);
    const options = { projectRoot: f.root, queueRowId: 8260, allowActive: true,
      ownership: { runBranch: 'run/q8260', baselineCommit: f.baseline },
      runGit: recover === recoverStaleRunBranch ? gitResult : runGit };
    const held = await recover(options);
    assert.equal(held.ok, false); assert.match(held.reason, /branch checked out/);
    assert.equal(git(f.slotPath, ['rev-parse', 'HEAD']), f.baseline);
    git(f.slotPath, ['checkout', '--detach', f.baseline]);
    assert.equal((await recover(options)).action, 'deleted');
  });
}

for (const selector of ['[data-slot-force-release]', '[data-slot-terminate-holders]']) {
  test(`inspector renders refused ${selector} reason in panel and retains it on refresh`, async () => {
    const source = readFileSync(new URL('../src/modules/slot-capacity.js', import.meta.url), 'utf8');
    const handlers = new Map();
    const errorNode = { hidden: true, textContent: '' };
    const panel = { hidden: true, dataset: {}, innerHTML: '',
      querySelector: key => key === '[data-slot-action-error]' ? errorNode :
        { addEventListener: (_event, handler) => handlers.set(key, handler) } };
    const projection = { project: 'orbit', revision: '1', slots: [{ slotId: 1,
      agentProcess: {}, holderProcesses: [{ pid: 123 }], forceReleaseAvailable: true }] };
    const context = { document: { readyState: 'loading', addEventListener() {},
      getElementById: () => panel, querySelector: () => panel, querySelectorAll: () => [] },
      CSS: { escape: x => x }, dispatchEvent() {}, CustomEvent: class {},
      fetch: async (_url, options) => options?.method === 'POST'
        ? { ok: false, json: async () => ({ error: 'Refused: unique content could not be saved <retry>' }) }
        : { ok: true, json: async () => projection },
      alert() { assert.fail('refusal must never open global.alert'); }, setTimeout, clearTimeout };
    context.window = context;
    vm.runInNewContext(source, context);
    context.OrbitSlotCapacity.cache.set('orbit', projection);
    context.OrbitSlotCapacity.openSlotInspector('orbit', 1, 'test');
    await new Promise(resolve => setImmediate(resolve));
    await handlers.get(selector)();
    assert.equal(errorNode.hidden, false);
    assert.equal(errorNode.textContent, 'Refused: unique content could not be saved <retry>');
    projection.revision = '2';
    await context.OrbitSlotCapacity.refreshSlug('orbit', { force: true });
    assert.match(panel.innerHTML, /role="alert"/);
    assert.match(panel.innerHTML, /Refused: unique content could not be saved &lt;retry&gt;/);
  });
}
test('release route logs the refusal body, not just its HTTP status', async () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const begin = source.indexOf("  app.post('/api/projects/:slug/pool-slots/:slotId/release'");
  const end = source.indexOf("\n  app.post(", begin + 10);
  let handler;
  const logs = [];
  const context = { app: { post: (...args) => { handler = args.at(-1); } },
    requireLocalhostOrToken() {}, express: { json: () => () => {} }, log: value => logs.push(value),
    getDb: () => ({ prepare: () => ({ get: () => ({ owner_queue_row_id: 8260 }) }) }) };
  vm.runInNewContext(source.slice(begin, end), context);
  const response = { statusCode: 200, status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; } };
  await handler({ params: { slug: 'orbit', slotId: '1' }, body: {} }, response);
  assert.equal(response.statusCode, 409);
  assert.match(response.body.error, /Slot ownership changed/);
  assert.equal(logs.length, 1);
  assert.ok(logs[0].includes(response.body.error));
});

test('a released-from row is history and cannot latch superseded ownerless recovery', async t => {
  const f = leaseFixture(t);
  f.db.exec('UPDATE worktree_dependency_pool SET released_from_queue_row_id = 8260');
  git(f.root, ['update-ref', '-d', 'refs/heads/run/q8260']);
  assert.equal((await release(f)).released, true);
});
test('unique staged bytes survive even when the working file matches HEAD exactly', async t => {
  const f = leaseFixture(t);
  writeFileSync(join(f.slotPath, 'seed.txt'), 'staged only'); git(f.slotPath, ['add', 'seed.txt']);
  writeFileSync(join(f.slotPath, 'seed.txt'), 'seed\n');
  assert.equal((await release(f)).released, true);
  const [ref] = salvageRefs(f.root);
  assert.equal(git(f.root, ['show', `${ref}^:seed.txt`]), 'staged only');
});
