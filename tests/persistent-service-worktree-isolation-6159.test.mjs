import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { buildNeedsYouEntries } from '../src/needs-you.js';
import {
  clearRunOwnerProcess,
  cleanupRunWorktree,
  getRunLifecycle,
  listPersistentServiceWorktreeAlerts,
  makeIsolationClaimHook,
  prepareRunClaimContext,
  provisionRunWorktree,
  transitionRunLifecycle,
} from '../src/worktree-run-isolation.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import {
  detectPersistentServicesRootedInWorktree,
  inspectPm2PersistentServices,
} from '../src/persistent-service-detectors.js';
import { claimPromptForRunnerWithDb } from '../src/queue.js';

const TEST_ROOT = join(resolve('.'), '.orbit', 'tmp');
mkdirSync(TEST_ROOT, { recursive: true });

function git(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_INDEX_FILE;
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: process.platform === 'win32' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function fixture() {
  const root = mkdtempSync(join(TEST_ROOT, 'persistent-service-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '--', 'base.txt']);
  git(repo, ['commit', '-m', 'base']);
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
      sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER,
      claimed_by TEXT, launch_attempt_id TEXT, expected_worktree TEXT,
      launch_state TEXT, launch_stage TEXT, launch_stage_started_at TEXT,
      launch_stage_deadline_at TEXT, launch_stage_reason TEXT,
      lease_started_at TEXT, source_queue_id INTEGER, started_at TEXT,
      owner_pid INTEGER, owner_session_id TEXT, state_entered_at TEXT,
      state_deadline_at TEXT, next_recheck_at TEXT, error TEXT, stderr TEXT
    );
    CREATE TABLE subtasks (queue_entry_id INTEGER, worktree TEXT);
  `);
  return {
    root,
    repo,
    db,
    close() {
      try { db.close(); } catch { /* ignore */ }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function runPm2(args, env, cwd = undefined) {
  const windowsCommand = `pm2 ${args.map(arg => {
    const value = String(arg);
    return /\s/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  }).join(' ')}`;
  const result = process.platform === 'win32'
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', windowsCommand], {
      cwd, env, encoding: 'utf8', windowsHide: true,
    })
    : spawnSync('pm2', args, { cwd, env, encoding: 'utf8' });
  assert.equal(result.status, 0, `pm2 ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '');
}

test('PM2 detector merges dump.pm2 and asynchronous jlist evidence under one extensible contract', async () => {
  const worktreePath = join(TEST_ROOT, 'scratch', '.worktrees', 'run-q6159');
  const service = { name: 'scratch-renderer', pm_cwd: worktreePath, pm_exec_path: join(worktreePath, 'server.js') };
  let commandSeen = null;
  let callerReturned = false;
  const resultPromise = inspectPm2PersistentServices({
    worktreePath,
    pm2Home: join(TEST_ROOT, 'fake-pm2-home'),
    readFileImpl: async () => JSON.stringify([service]),
    execFileImpl: (command, args, _options, callback) => {
      commandSeen = { command, args };
      queueMicrotask(() => {
        assert.equal(callerReturned, true, 'jlist completion must not run synchronously on the caller');
        callback(null, JSON.stringify([{ name: service.name, pm2_env: service }]), '');
      });
    },
  });
  callerReturned = true;
  const result = await resultPromise;

  if (process.platform === 'win32') {
    assert.deepEqual(commandSeen.args, ['/d', '/s', '/c', 'pm2 jlist']);
    assert.match(commandSeen.command, /cmd\.exe$/i);
  } else {
    assert.deepEqual(commandSeen.args, ['jlist']);
    assert.equal(commandSeen.command, 'pm2');
  }
  assert.equal(result.services.length, 1);
  assert.equal(result.services[0].name, service.name);
  assert.equal(result.services[0].cwd, worktreePath);
  assert.deepEqual(result.services[0].sources.sort(), ['dump', 'live']);
  assert.deepEqual(result.diagnostics, []);

  const extensible = await detectPersistentServicesRootedInWorktree({
    worktreePath,
    detectors: [{
      manager: 'future-service-manager',
      inspect: async () => ({ services: [{ manager: 'future', name: 'future-daemon', cwd: worktreePath, sources: ['registry'] }], diagnostics: [] }),
    }],
  });
  assert.equal(extensible.services[0].name, 'future-daemon');
});

test('PM2 absence and jlist/dump failures return diagnostics without rejecting', async () => {
  const missing = Object.assign(new Error('pm2 is not installed'), { code: 'ENOENT' });
  const result = await inspectPm2PersistentServices({
    worktreePath: join(TEST_ROOT, 'absent-worktree'),
    readFileImpl: async () => { throw Object.assign(new Error('dump denied'), { code: 'EACCES' }); },
    execFileImpl: (_command, _args, _options, callback) => queueMicrotask(() => callback(missing, '', '')),
  });
  assert.deepEqual(result.services, []);
  assert.deepEqual(result.diagnostics.map(item => item.source).sort(), ['dump', 'live']);
});

test('cleanup retains a worktree rooted persistent service, logs it, and renders verbatim Needs You evidence', async () => {
  const f = fixture();
  try {
    const queueRowId = 6159;
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'orbit', 'pending', '{}')").run(queueRowId);
    const context = prepareRunClaimContext({ projectRoot: f.repo, projectEntry: {} });
    const hook = makeIsolationClaimHook({
      slug: 'orbit',
      projectRoot: f.repo,
      canonicalRef: context.canonicalRef,
      baselineCommit: context.baselineCommit,
    });
    assert.equal(claimPromptForRunnerWithDb(f.db, queueRowId, { source: 'test', isolationClaimHook: hook }).ok, true);
    const ownership = getRunLifecycle(f.db, queueRowId).ownership;
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
    transitionRunLifecycle(f.db, queueRowId, RUN_LIFECYCLE_STATES.RUNNING);
    clearRunOwnerProcess(f.db, queueRowId);

    const service = {
      manager: 'pm2',
      name: 'scratch-renderer',
      cwd: ownership.worktreePath,
      execPath: join(ownership.worktreePath, 'server.js'),
      matchedPath: ownership.worktreePath,
      sources: ['dump', 'live'],
    };
    const logs = [];
    const blocked = await cleanupRunWorktree({
      db: f.db,
      projectRoot: f.repo,
      queueRowId,
      ownerIsLive: () => false,
      detectPersistentServices: async () => ({ services: [service], diagnostics: [] }),
      log: line => logs.push(line),
    });

    assert.equal(blocked.ok, false);
    assert.equal(blocked.persistentService, true);
    assert.equal(existsSync(ownership.worktreePath), true, 'cleanup must retain the referenced worktree');
    assert.equal(getRunLifecycle(f.db, queueRowId).state, RUN_LIFECYCLE_STATES.CLEANUP_PENDING);
    assert.ok(logs.includes(`[worktree-isolation] persistent-service-rooted-in-worktree service=${service.name} cwd=${service.cwd} run=q${queueRowId}`));

    const alerts = listPersistentServiceWorktreeAlerts(f.db);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].service, service.name);
    assert.equal(alerts[0].cwd, service.cwd);
    assert.equal(alerts[0].worktreePath, ownership.worktreePath);
    const [entry] = buildNeedsYouEntries({ persistentServiceWorktreeAlerts: alerts });
    assert.equal(entry.kind, 'persistent_service_worktree');
    assert.equal(entry.reason, alerts[0].detail, 'Needs You must preserve the detector detail verbatim');
    assert.match(entry.reason, new RegExp(service.name));
    assert.ok(entry.reason.includes(service.cwd));
    assert.ok(entry.reason.includes(ownership.worktreePath));

    const cleaned = await cleanupRunWorktree({
      db: f.db,
      projectRoot: f.repo,
      queueRowId,
      ownerIsLive: () => false,
      detectPersistentServices: async () => ({ services: [], diagnostics: [] }),
      log: line => logs.push(line),
    });
    assert.equal(cleaned.ok, true);
    assert.equal(existsSync(ownership.worktreePath), false);
    assert.equal(getRunLifecycle(f.db, queueRowId).state, RUN_LIFECYCLE_STATES.CLEANED);
    assert.deepEqual(listPersistentServiceWorktreeAlerts(f.db), []);
  } finally {
    f.close();
  }
});

test('detector failures are logged and never block ordinary cleanup', async () => {
  const f = fixture();
  try {
    const queueRowId = 6160;
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'orbit', 'pending', '{}')").run(queueRowId);
    const context = prepareRunClaimContext({ projectRoot: f.repo, projectEntry: {} });
    const hook = makeIsolationClaimHook({ slug: 'orbit', projectRoot: f.repo, canonicalRef: context.canonicalRef, baselineCommit: context.baselineCommit });
    assert.equal(claimPromptForRunnerWithDb(f.db, queueRowId, { source: 'test', isolationClaimHook: hook }).ok, true);
    const ownership = getRunLifecycle(f.db, queueRowId).ownership;
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
    transitionRunLifecycle(f.db, queueRowId, RUN_LIFECYCLE_STATES.RUNNING);
    clearRunOwnerProcess(f.db, queueRowId);
    const logs = [];
    const cleaned = await cleanupRunWorktree({
      db: f.db,
      projectRoot: f.repo,
      queueRowId,
      ownerIsLive: () => false,
      detectPersistentServices: async () => ({
        services: [],
        diagnostics: [{ manager: 'pm2', source: 'live', error: 'jlist failed' }],
      }),
      log: line => logs.push(line),
    });
    assert.equal(cleaned.ok, true);
    assert.equal(existsSync(ownership.worktreePath), false);
    assert.ok(logs.some(line => line.includes('persistent-service-scan-failed manager=pm2 source=live error=jlist failed')));
  } finally {
    f.close();
  }
});

test('desktop Needs You renders persistent-service evidence verbatim with both paths', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.ok(dashboard.includes("item?.kind === 'persistent_service_worktree'"));
  assert.ok(dashboard.includes("['provisioning_quarantine', 'persistent_service_worktree'].includes(item.kind)"));
  assert.ok(dashboard.includes("esc(metadata.cwd || 'unknown')"));
  assert.ok(dashboard.includes("esc(metadata.worktreePath || 'unknown')"));
});

const livePm2Test = process.env.ORBIT_LIVE_PM2_PERSISTENCE_TEST === '1' ? test : test.skip;
livePm2Test('live PM2 dump and jlist block finalization without changing the registered service', async () => {
  const f = fixture();
  const serviceName = `orbit-persistent-service-${process.pid}`;
  const pm2Home = join(f.root, 'pm2-home');
  const priorPm2Home = process.env.PM2_HOME;
  process.env.PM2_HOME = pm2Home;
  const env = { ...process.env, PM2_HOME: pm2Home };
  try {
    const queueRowId = 6161;
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'orbit', 'pending', '{}')").run(queueRowId);
    const context = prepareRunClaimContext({ projectRoot: f.repo, projectEntry: {} });
    const hook = makeIsolationClaimHook({ slug: 'orbit', projectRoot: f.repo, canonicalRef: context.canonicalRef, baselineCommit: context.baselineCommit });
    assert.equal(claimPromptForRunnerWithDb(f.db, queueRowId, { source: 'test', isolationClaimHook: hook }).ok, true);
    const ownership = getRunLifecycle(f.db, queueRowId).ownership;
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
    transitionRunLifecycle(f.db, queueRowId, RUN_LIFECYCLE_STATES.RUNNING);
    clearRunOwnerProcess(f.db, queueRowId);
    const serviceScript = join(ownership.worktreePath, 'persistent-service-fixture.cjs');
    writeFileSync(serviceScript, 'setInterval(() => {}, 1000);\n');
    runPm2(['start', 'persistent-service-fixture.cjs', '--name', serviceName, '--cwd', '.'], env, ownership.worktreePath);
    runPm2(['save', '--force'], env);

    const logs = [];
    const blocked = await cleanupRunWorktree({
      db: f.db,
      projectRoot: f.repo,
      queueRowId,
      ownerIsLive: () => false,
      log: line => logs.push(line),
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.persistentService, true);
    assert.equal(existsSync(ownership.worktreePath), true);
    assert.ok(logs.some(line => line.includes(`service=${serviceName}`) && line.includes(`run=q${queueRowId}`)));
    const [alert] = listPersistentServiceWorktreeAlerts(f.db);
    assert.equal(alert.service, serviceName);
    assert.equal(alert.cwd, ownership.worktreePath);
    assert.ok(runPm2(['jlist'], env).includes(serviceName), 'cleanup must not stop or delete the service');
  } finally {
    try { runPm2(['delete', serviceName], env); } catch { /* already removed */ }
    try { runPm2(['kill'], env); } catch { /* daemon may already be absent */ }
    if (priorPm2Home == null) delete process.env.PM2_HOME;
    else process.env.PM2_HOME = priorPm2Home;
    f.close();
  }
});
