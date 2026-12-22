import assert from 'node:assert/strict';
import test from 'node:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { copyFixtureModuleTree } from './helpers/copy-fixture-module-tree.mjs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { Script } from 'node:vm';
import { DatabaseSync } from './helpers/sqlite.mjs';
const repoRoot = resolve(import.meta.dirname, '..');
mkdirSync(join(repoRoot, '.orbit', 'tmp'), { recursive: true });
const configRoot = mkdtempSync(join(repoRoot, '.orbit', 'tmp', 'nightly-config-'));
const originalConfigDir = process.env.ORBIT_CONFIG_DIR;
process.env.ORBIT_CONFIG_DIR = configRoot;
const {
  createNightlyReleaseOccurrence, createNightlyReleaseRunner, runNightlyCommand,
  normalizeNightlyReleaseSettings, nightlyReleaseStatusLine, nightlyReleaseNeedsYouWarning,
  isNightlyReleaseCheckRunning, releaseHealth, recordManualReleaseCheck, NIGHTLY_HOLD_CAP_MS,
  nightlyReleaseIsPrimary,
} = await import('../src/nightly-release-check.js');
const { createSessionWarmupScheduler } = await import('../src/session-warmup-scheduler.js');
const { buildNeedsYouInventory } = await import('../src/needs-you.js');
test.after(() => {
  if (originalConfigDir === undefined) delete process.env.ORBIT_CONFIG_DIR; else process.env.ORBIT_CONFIG_DIR = originalConfigDir;
  rmSync(configRoot, { recursive: true, force: true });
});

const local = (hour, minute = 0, day = 6) => new Date(2026, 9, day, hour, minute);

function harness({ primary = true, active = 0, run = async () => ({ state: 'passing', commit: 'abcdef123', failingTests: [] }) } = {}) {
  let status = {}, date = local(5), settings = { sessionWarmupAlarms: [] };
  const logs = [];
  let calls = 0;
  const occurrence = createNightlyReleaseOccurrence({
    isPrimary: () => primary, activeRunCount: () => active,
    run: async args => { calls++; return run(args); },
    readStatus: () => structuredClone(status), writeStatus: async next => { status = next; }, logger: line => logs.push(line),
  });
  const scheduler = createSessionWarmupScheduler({
    getSettings: () => settings, now: () => date, spawnProvider: () => assert.fail('provider must not run'),
    runNightlyOccurrence: occurrence,
    setIntervalFn: () => assert.fail('manual ticks must not add any timer'),
  });
  const tick = scheduler.tick;
  scheduler.tick = async () => { const before = calls; await tick(); await scheduler.whenIdle(); return calls > before; };
  return { scheduler, logs, get status() { return status; }, get calls() { return calls; },
    set active(value) { active = value; }, set date(value) { date = value; }, set settings(value) { settings = value; } };
}

test('existing alarm tick records a clean night exactly once; primary and settings gate it', async () => {
  const h = harness();
  h.date = local(4, 59);
  assert.equal(await h.scheduler.tick(), false);
  h.date = local(5);
  assert.equal(await h.scheduler.tick(), true);
  assert.equal(await h.scheduler.tick(), false);
  assert.equal(h.status.latest.state, 'passing');
  assert.equal(h.status.lastClean.commit, 'abcdef123');
  assert.equal(nightlyReleaseStatusLine(h.status.latest), 'Release tests passing on abcdef1');
  assert.equal(h.calls, 1);
  assert.equal(nightlyReleaseNeedsYouWarning(h.status), null);
  const secondary = harness({ primary: false });
  await secondary.scheduler.tick();
  assert.equal(secondary.calls, 0);
  assert.equal(nightlyReleaseIsPrimary({ nodeId: 'secondary', nodes: [{ node_id: 'primary', is_primary: true }] }), false);
  assert.equal(nightlyReleaseIsPrimary({ nodeId: 'primary', nodes: [{ node_id: 'primary', is_primary: true }] }), true);
  assert.equal(nightlyReleaseIsPrimary({ nodeId: 'primary', settings: { promptNumberAuthorityNodeId: 'primary' } }), true);
  assert.equal(nightlyReleaseIsPrimary({ nodeId: 'unknown' }), false);
  const disabled = harness();
  disabled.settings = { nightlyReleaseCheck: { enabled: false, time: '05:00' } };
  await disabled.scheduler.tick();
  assert.equal(disabled.calls, 0);
  const edited = harness();
  edited.settings = { nightlyReleaseCheck: { enabled: true, time: '06:30' } };
  await edited.scheduler.tick();
  assert.equal(edited.calls, 0);
  edited.date = local(6, 30);
  await edited.scheduler.tick();
  assert.equal(edited.calls, 1);
  assert.throws(() => normalizeNightlyReleaseSettings({ enabled: true, time: '08:00' }), /before 08:00/);
});

test('a busy queue holds launches, then runs after rows finish, and is never skipped', async () => {
  const { claimPromptForRunnerWithDb } = await import('../src/queue.js');
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT); INSERT INTO prompts VALUES (1, 'orbit', 'pending', '{}');");
  try {
    const h = harness({ active: 2 });
    await h.scheduler.tick();
    assert.equal(h.calls, 0);
    assert.equal(h.status.latest.state, 'waiting');
    assert.equal(h.status.latest.activeRuns, 2);
    assert.equal(releaseHealth(h.status.latest).text, 'Release tests waiting for 2 running prompts to finish');
    // The existing queue claim refusal holds new launches while rows finish.
    assert.equal(isNightlyReleaseCheckRunning('orbit'), true);
    assert.equal(claimPromptForRunnerWithDb(db, 1, { source: 'fixture-hold' }).reason, 'nightly-release-check');
    h.date = local(5, 30);
    await h.scheduler.tick();
    assert.equal(h.calls, 0, 'still waiting inside the cap');
    h.active = 0;
    h.date = local(5, 31);
    assert.equal(await h.scheduler.tick(), true);
    assert.equal(h.status.latest.state, 'passing');
    assert.equal(h.status.latest.ranWithActiveRuns, undefined);
    assert.equal(isNightlyReleaseCheckRunning('orbit'), false);
    assert.notEqual(claimPromptForRunnerWithDb(db, 1, { source: 'fixture-released', capacityAuthority: { hasCapacity: () => ({ allowed: false, reason: 'fixture-capacity' }) } }).reason, 'nightly-release-check');
    assert.ok(!h.logs.some(line => /skipped/.test(line)));
  } finally { db.close(); }
});

test('past the cap the check runs anyway and records how many runs were active', async () => {
  const h = harness({ active: 1 });
  await h.scheduler.tick();
  h.date = new Date(local(5).getTime() + NIGHTLY_HOLD_CAP_MS - 60_000);
  await h.scheduler.tick();
  assert.equal(h.calls, 0);
  assert.equal(isNightlyReleaseCheckRunning('orbit'), true);
  h.date = new Date(local(5).getTime() + NIGHTLY_HOLD_CAP_MS);
  assert.equal(await h.scheduler.tick(), true);
  assert.equal(h.status.latest.state, 'passing');
  assert.equal(h.status.latest.ranWithActiveRuns, 1);
  assert.match(releaseHealth(h.status.latest).text, /^Release tests passing on abcdef1 \(ran with 1 run active\)$/);
  assert.ok(h.logs.some(line => /ran with 1 run active/.test(line)));
  assert.equal(isNightlyReleaseCheckRunning('orbit'), false);
  // A restart keeps counting from the persisted hold start, not from zero.
  let status = { hold: { occurrence: '2026-10-7', since: local(5, 0, 7).toISOString(), activeRuns: 3 } }, calls = 0;
  const restarted = createNightlyReleaseOccurrence({
    isPrimary: () => true, activeRunCount: () => 3, run: async () => { calls++; return { state: 'passing', commit: 'abcdef1' }; },
    readStatus: () => structuredClone(status), writeStatus: async next => { status = next; }, logger: () => {},
  });
  assert.equal(await restarted({ nightlyReleaseCheck: { enabled: true, time: '05:00' } }, new Date(local(5, 0, 7).getTime() + NIGHTLY_HOLD_CAP_MS + 1000)), true);
  assert.equal(calls, 1);
  assert.equal(status.latest.ranWithActiveRuns, 3);
  // A late tick (app closed overnight) still runs; there is no morning cutoff.
  const late = harness();
  late.date = local(14);
  assert.equal(await late.scheduler.tick(), true);
  assert.equal(late.status.latest.state, 'passing');
});

test('a check that cannot measure tests is its own "Couldn\'t run" state, kept on the card and in Needs You', async () => {
  const h = harness({ run: async () => { throw new Error('Release gate could not measure tests: Linked Git probe runtime check failed.'); } });
  await h.scheduler.tick();
  assert.equal(h.status.latest.state, 'unmeasured');
  assert.equal(h.status.latestCheck.state, 'unmeasured');
  assert.equal(h.status.lastClean, undefined);
  const health = releaseHealth(h.status.latest);
  assert.equal(health.kind, 'couldnt_run');
  assert.equal(health.text, "Couldn't run: Release gate could not measure tests: Linked Git probe runtime check failed.");
  assert.ok(health.at);
  assert.ok(h.logs.some(line => /unmeasured: Couldn't run: Release gate could not measure tests/.test(line)));
  const warning = nightlyReleaseNeedsYouWarning(h.status);
  assert.equal(warning.title, "Nightly release check couldn't run");
  assert.equal(buildNeedsYouInventory({ rows: [], operatorWarnings: [warning] }).needsYou.length, 1);
  // A legacy skipped record or an unknown state is never read as passing.
  assert.equal(releaseHealth({ state: 'skipped', reason: 'queue busy' }).kind, 'couldnt_run');
  assert.equal(releaseHealth({ state: 'mystery' }).kind, 'couldnt_run');
});

test('failing health names count, hash and the first broken prompt; manual runs update the same status', async () => {
  const failing = { state: 'failing', commit: 'abcdef1234567', failingTests: [{ file: 'a.test.js', name: 'x' }, { file: 'b.test.js', name: 'y' }],
    attributions: [{ promptNumber: '7995' }, { promptNumber: '7995' }, { promptNumber: '8001' }], completedAt: '2026-11-04T05:00:00.000Z' };
  assert.equal(releaseHealth(failing).text, '2 failing on abcdef1, first broken by #7995, #8001');
  assert.equal(releaseHealth({ ...failing, attributions: [] }).text, '2 failing on abcdef1');
  let status = { occurrence: '2026-11-4', latest: failing, latestCheck: failing };
  const write = async next => { status = next; };
  const read = () => structuredClone(status);
  // Same commit keeps the nightly blame; the line is updated in place.
  const rerun = await recordManualReleaseCheck({ state: 'failing', commit: 'abcdef1234567', failingTests: failing.failingTests, attributions: [] }, { readStatus: read, writeStatus: write, node: 'local', now: new Date('2026-11-04T09:00:00Z') });
  assert.equal(rerun.health.text, '2 failing on abcdef1, first broken by #7995, #8001');
  assert.equal(rerun.health.at, '2026-11-04T09:00:00.000Z');
  assert.equal(status.occurrence, '2026-11-4', "a manual run does not consume tonight's occurrence");
  const clean = await recordManualReleaseCheck({ state: 'passing', commit: '1234567abcdef', failingTests: [] }, { readStatus: read, writeStatus: write, node: 'local' });
  assert.equal(clean.health.text, 'Release tests passing on 1234567');
  assert.equal(status.lastClean.commit, '1234567abcdef');
  const broken = await recordManualReleaseCheck(null, { error: 'Dependency bootstrap failed', readStatus: read, writeStatus: write });
  assert.equal(broken.health.text, "Couldn't run: Dependency bootstrap failed");
  assert.equal(status.latestCheck.state, 'unmeasured');
  assert.equal(status.lastClean.commit, '1234567abcdef', 'a run that could not measure never replaces the last clean run');
});

test('a long nightly occurrence does not block later warmup ticks', async () => {
  let status = {}, warmupStatus = {}, date = local(5), finish, started;
  const admitted = new Promise(resolveStarted => { started = resolveStarted; });
  const work = new Promise(resolveWork => { finish = resolveWork; });
  const occurrence = createNightlyReleaseOccurrence({
    isPrimary: () => true, activeRunCount: () => 0,
    readStatus: () => status, writeStatus: async value => { status = value; }, logger: () => {},
    run: async () => { started(); await work; return { state: 'passing', commit: 'abcdef1' }; },
  });
  let warmups = 0;
  const scheduler = createSessionWarmupScheduler({
    runNightlyOccurrence: occurrence, now: () => date,
    getSettings: () => ({ sessionWarmupAlarms: [{ id: 'warmup', enabled: true, revision: 1, days: ['tue'], time: '07:00', providers: ['claude'], recurring: true }] }),
    readStatus: () => warmupStatus, writeStatus: async value => { warmupStatus = value; },
    ensureScratchDir: () => {}, appendLog: () => {}, logger: () => {},
    spawnProvider: () => { warmups++; return { skipped: true }; },
  });
  await scheduler.tick();
  await admitted;
  try {
    date = local(7);
    await scheduler.tick();
    assert.equal(warmups, 1);
  } finally { finish(); await scheduler.whenIdle(); }
});

test('failure is one admitted Needs You item; a waiting night retains it and a clean night clears it', async () => {
  let fail = true;
  const h = harness({ run: async () => fail
    ? { state: 'failing', commit: 'bad1234', failingTests: [{ file: 'tests/broken.test.js', name: 'broken' }], attributions: [{ promptNumber: '7995' }] }
    : { state: 'passing', commit: 'good123', failingTests: [] } });
  await h.scheduler.tick();
  const warning = nightlyReleaseNeedsYouWarning(h.status);
  assert.match(warning.reason, /1 failing on bad1234, first broken by #7995 \(tests\/broken.test.js\)/);
  const inventory = buildNeedsYouInventory({ rows: [], operatorWarnings: [warning] });
  assert.equal(inventory.needsYou.length, 1);
  h.date = local(5, 0, 7);
  h.active = 1;
  await h.scheduler.tick();
  assert.equal(h.status.latest.state, 'waiting');
  assert.ok(nightlyReleaseNeedsYouWarning(h.status), 'a waiting night retains the earlier failure');
  fail = false;
  h.active = 0;
  h.date = local(5, 0, 8);
  await h.scheduler.tick();
  assert.equal(nightlyReleaseNeedsYouWarning(h.status), null);
});

test('nightly reservation excludes actual queue claims and releases after failure', async () => {
  const { claimPromptForRunnerWithDb } = await import('../src/queue.js');
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT); INSERT INTO prompts VALUES (1, 'orbit', 'pending', '{}');");
  try {
    const h = harness({ run: async () => {
      assert.equal(isNightlyReleaseCheckRunning('orbit'), true);
      assert.equal(isNightlyReleaseCheckRunning('another-project'), false);
      const refusal = claimPromptForRunnerWithDb(db, 1, { source: 'fixture-nightly' });
      assert.equal(refusal.reason, 'nightly-release-check');
      assert.equal(db.prepare('SELECT status FROM prompts WHERE id=1').get().status, 'pending');
      throw new Error('fixture failure');
    } });
    await h.scheduler.tick();
    assert.equal(h.status.latest.error, 'fixture failure');
    assert.equal(h.status.latest.state, 'unmeasured');
    assert.equal(isNightlyReleaseCheckRunning('orbit'), false);
    const after = claimPromptForRunnerWithDb(db, 1, { source: 'fixture-after-nightly', capacityAuthority: { hasCapacity: () => ({ allowed: false, reason: 'fixture-capacity' }) } });
    assert.equal(after.reason, 'fixture-capacity');
  } finally { db.close(); }
});

const fixtureScripts = ['run-electron-node-test-globs.mjs', 'run-electron-node-test.mjs', 'test-fixture-environment.mjs', 'dependency-tree-preflight.mjs', 'test-result-ledger-reporter.mjs', 'release-test-gate.mjs', 'kill-stale-orbit.mjs'];

test('real fixture repo: clean gate, first bad prompt attribution, old baseline failure unblamed, and cleanup on all paths', async () => {
  const root = mkdtempSync(join(repoRoot, '.orbit', 'tmp', 'nightly-fixture-'));
  const source = join(root, 'source'), remote = join(root, 'remote.git');
  mkdirSync(source);
  const git = async (args, cwd = source) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(key) || /^ORBIT_RUN_(TOKEN|STATE_DIR|LINEAGE_DIR)$/.test(key)) delete env[key];
    }
    const result = await runNightlyCommand({ executable: 'git', args }, cwd, { env });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
    return result.stdout.trim();
  };
  const commit = async (number, label) => {
    await git(['add', '.']);
    await git(['-c', 'user.name=Nightly Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', `[Orbit] Prompt #${number} — ${label}`]);
    await git(['push', 'origin', 'master']);
    return git(['rev-parse', 'HEAD']);
  };
  let prepared = 0, installs = [];
  const nodeModules = dirname(dirname(createRequire(import.meta.url).resolve('electron/package.json')));
  const bootstrap = async args => {
    prepared++;
    installs.push(args.worktreePath);
    assert.notEqual(args.worktreePath, source);
    assert.equal(args.plan.requiresElectron, true);
    assert.ok(args.env.npm_config_cache.startsWith(dirname(args.worktreePath)));
    // Fixture-only dependency hydration. Production calls the actual Dispatch
    // bootstrap; this junction is removed by the shared safe removal authority.
    symlinkSync(nodeModules, join(args.worktreePath, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    return { dependencyBootstrapStatus: 'verified', scriptsDisabled: true, requiredNativeModules: [], modules: [] };
  };
  try {
    for (const dir of ['scripts/lib', 'tests/helpers', 'test', 'src']) mkdirSync(join(source, dir), { recursive: true });
    for (const file of fixtureScripts) cpSync(join(repoRoot, 'scripts', file), join(source, 'scripts', file));
    copyFixtureModuleTree(repoRoot, source, ['src/managed-child-process.js', 'scripts/release-test-gate.mjs']);
    cpSync(join(repoRoot, 'scripts/lib/release-test-summary.mjs'), join(source, 'scripts/lib/release-test-summary.mjs'));
    // Runtime-link enforcement is covered by the release gate suite. This
    // tiny repo has no linked probe runtime, so its fixture preflight succeeds.
    writeFileSync(join(source, 'scripts/git-probe-runtime-gate.mjs'), 'process.exit(0);\n');
    cpSync(join(repoRoot, 'tests/helpers/production-queue-guard.mjs'), join(source, 'tests/helpers/production-queue-guard.mjs'));
    writeFileSync(join(source, 'package.json'), JSON.stringify({ type: 'module', version: '0.0.0-nightly', devDependencies: { electron: '*' }, scripts: { 'test:default': 'node scripts/run-electron-node-test-globs.mjs test/*.test.js tests/*.test.js' } }));
    writeFileSync(join(source, '.gitignore'), '.orbit/\nnode_modules/\ndist/\n');
    writeFileSync(join(source, 'scripts/test-failure-baseline.json'), JSON.stringify({ failures: { 'test/check.test.js': ['old failure'] } }));
    const testSource = broken => `import test from 'node:test'; import assert from 'node:assert/strict';\ntest('old failure', () => assert.equal(1, 2));\ntest('new failure', () => assert.equal(1, ${broken ? 2 : 1}));\n`;
    writeFileSync(join(source, 'test/check.test.js'), testSource(false));
    await git(['init', '--initial-branch=master']);
    const fixtureHooks = join(root, 'fixture-hooks');
    mkdirSync(fixtureHooks);
    await git(['config', 'core.hooksPath', fixtureHooks]);
    await git(['init', '--bare', remote], root);
    await git(['remote', 'add', 'origin', remote]);
    const cleanCommit = await commit('7980', 'clean fixture');
    symlinkSync(nodeModules, join(source, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    const runner = createNightlyReleaseRunner({ projectRoot: source, bootstrap });
    const clean = await runner();
    assert.equal(clean.state, 'passing');
    assert.equal(clean.commit, cleanCommit);
    writeFileSync(join(source, 'unrelated.txt'), 'unrelated');
    await commit('7990', 'unrelated fixture change');
    writeFileSync(join(source, 'test/check.test.js'), testSource(true));
    const badCommit = await commit('7995', 'break fixture test');
    writeFileSync(join(source, 'unrelated.txt'), 'later unrelated');
    await commit('8000', 'later unrelated');
    const failed = await runner({ previousClean: clean });
    assert.equal(failed.state, 'failing');
    assert.equal(failed.attributions[0].commit, badCommit);
    assert.equal(failed.attributions[0].promptNumber, '7995');
    assert.equal(failed.attributions[0].name, 'new failure');
    const withoutHistory = await runner();
    assert.equal(withoutHistory.attributions.length, 0);
    assert.equal(withoutHistory.reason, 'no previous clean run');
    // Removing the baseline exposes the failure that was already at clean;
    // neither the baseline edit nor intervening commits receive false blame.
    writeFileSync(join(source, 'scripts/test-failure-baseline.json'), JSON.stringify({ failures: {} }));
    await commit('8006', 'remove fixture baseline');
    const changedBaseline = await runner({ previousClean: clean });
    assert.equal(changedBaseline.alreadyPresent[0].name, 'old failure');
    assert.equal(changedBaseline.attributions.length, 1);
    assert.equal(changedBaseline.attributions[0].commit, badCommit);
    const failingSetup = createNightlyReleaseRunner({ projectRoot: source, bootstrap: async () => { throw new Error('dependency setup failed'); } });
    await assert.rejects(failingSetup(), /dependency setup failed/);
    assert.ok(prepared > 0);
    assert.ok(installs.every(path => !existsSync(path)), 'every success/failure/attribution worktree was removed');
    const worktrees = await git(['worktree', 'list', '--porcelain']);
    assert.equal((worktrees.match(/^worktree /gm) || []).length, 1);
    assert.equal(existsSync(join(source, 'node_modules/electron/package.json')), true, 'canonical fixture dependencies preserved');
    assert.equal(existsSync(join(nodeModules, 'electron/package.json')), true, 'linked source dependencies preserved');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('static UI fallback: inline scripts parse, controls and escaped Dispatch status are wired', () => {
  const html = readFileSync(join(repoRoot, 'src/dashboard.html'), 'utf8');
  let count = 0;
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc=|type="module"|application\/json|application\/ld\+json/.test(match[1])) continue;
    new Script(match[2], { filename: 'dashboard-inline.js' });
    count++;
  }
  assert.ok(count > 0);
  assert.match(html, /id="queue-section-nightly-release-check"/);
  assert.match(html, /aria-label="Nightly release check local time"/);
  assert.match(html, /_pbFetchJson\('\/api\/release\/nightly-check'\)/);
  assert.match(html, /st\.releaseHealth = evt\.health/);
  assert.match(html, /st\.releaseHealth = ran\.health/);
  const card = readFileSync(join(repoRoot, 'src/modules/dispatch-release-card.js'), 'utf8');
  assert.match(card, /_pbRenderReleaseHealth\(st\)\}\$\{actions\}/);
});
