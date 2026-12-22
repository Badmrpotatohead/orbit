import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  clearLaunchStaleGitIndexLock,
  LAUNCH_STALE_GIT_INDEX_LOCK_AGE_MS,
} from '../src/launch-stranded-work.js';
import {
  MAX_AGENT_BROWSER_CONCURRENT,
  MAX_AGENT_BROWSER_TOTAL_LAUNCHES,
  cleanupAgentBrowserScope,
  prepareAgentBrowserRuntime,
} from '../src/agent-browser-runtime.js';
import { removeOwnedWorktree, TRANSIENT_SWEEP_BACKOFF_MS } from '../src/worktree-removal-authority.js';

const require = createRequire(import.meta.url);
const policy = require('../src/modules/pipeline-action-policy.cjs');
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const LOCAL_BROWSER_PRELOAD = join(REPO_ROOT, 'src', 'agent-browser-preload.cjs');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ORBIT_TEST_DISABLE_GIT_HOOKS: '1' } });
}

function gitResult(cwd, args) {
  try { return Promise.resolve({ ok: true, status: 0, stdout: git(cwd, args), stderr: '' }); }
  catch (error) { return Promise.resolve({ ok: false, status: Number(error.status) || 1, stdout: String(error.stdout || ''), stderr: String(error.stderr || ''), error }); }
}

test('fresh git lock waits through 40 seconds and launches when the owner releases it', async () => {
  let now = 120_000;
  let present = true;
  let unlinked = 0;
  const waits = [];
  const result = await clearLaunchStaleGitIndexLock({
    projectRoot: 'C:/fixture',
    gitRun: async () => ({ ok: true, stdout: 'C:/fixture/.git/index.lock' }),
    stat: async () => present ? ({ dev: 1, ino: 1, size: 0, mtimeMs: 110_000 }) : null,
    nowMs: () => now,
    backoffMs: [5_000, 15_000, 30_000, 60_000],
    sleep: async ms => { waits.push(ms); now += ms; if (now >= 160_000) present = false; },
    unlink: async () => { unlinked += 1; },
  });
  assert.deepEqual(waits, [5_000, 15_000, 30_000]);
  assert.equal(result.waited, true);
  assert.equal(unlinked, 0);
});

test('a lock aged to ten minutes follows stale removal and a live git holder is never deleted', async () => {
  const stat = async () => ({ dev: 1, ino: 1, size: 0, mtimeMs: 0 });
  let removed = 0;
  const base = {
    projectRoot: 'C:/fixture', gitRun: async () => ({ ok: true, stdout: 'C:/fixture/.git/index.lock' }),
    stat, nowMs: () => LAUNCH_STALE_GIT_INDEX_LOCK_AGE_MS, sleep: async () => {},
  };
  const cleared = await clearLaunchStaleGitIndexLock({ ...base, inspectProcesses: async () => ({ complete: true, processes: [] }), unlink: async () => { removed += 1; } });
  assert.equal(cleared.cleared, true);
  assert.equal(removed, 1);
  await assert.rejects(clearLaunchStaleGitIndexLock({
    ...base, inspectProcesses: async () => ({ complete: true, processes: [{ pid: 42, name: 'git.exe' }] }),
    unlink: async () => { removed += 1; },
  }), /live repository Git process/);
  assert.equal(removed, 1);
});

test('four sequential browser launches fit under two concurrent slots', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-browser-8514-sequential-'));
  const runtime = prepareAgentBrowserRuntime({ executionRoot: root, queueRowId: 8514, preloadPath: LOCAL_BROWSER_PRELOAD, inheritedNodeOptions: '' });
  const driver = join(root, 'four.cjs');
  writeFileSync(driver, `const cp=require('node:child_process');let statuses=[];for(let i=0;i<4;i++)statuses.push(cp.spawnSync(process.execPath,['-e','process.exit(0)','--'],{encoding:'utf8'}).status);console.log(JSON.stringify(statuses));`);
  try {
    const result = spawnSync(process.execPath, [driver], { cwd: root, env: { ...process.env, ...runtime.env, ORBIT_AGENT_BROWSER_EXECUTABLE_NAMES: basename(process.execPath) }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)), [0, 0, 0, 0]);
    assert.equal(MAX_AGENT_BROWSER_CONCURRENT, 2);
    assert.ok(MAX_AGENT_BROWSER_TOTAL_LAUNCHES >= 4);
  } finally { runtime.close('test'); rmSync(root, { recursive: true, force: true }); }
});

test('a third concurrent browser waits for a released slot and then proceeds', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-browser-8514-concurrent-'));
  const runtime = prepareAgentBrowserRuntime({ executionRoot: root, queueRowId: 8515, preloadPath: LOCAL_BROWSER_PRELOAD, inheritedNodeOptions: '' });
  const driver = join(root, 'three.cjs');
  writeFileSync(driver, `const cp=require('node:child_process');const args=['-e','setTimeout(()=>{},250)','--'];const a=cp.spawn(process.execPath,args);const b=cp.spawn(process.execPath,args);const started=Date.now();const c=cp.spawn(process.execPath,['-e','process.exit(0)','--']);Promise.all([a,b,c].map(x=>new Promise(r=>x.on('close',r)))).then(()=>console.log(JSON.stringify({waited:Date.now()-started})));`);
  try {
    const result = spawnSync(process.execPath, [driver], { cwd: root, env: { ...process.env, ...runtime.env, ORBIT_AGENT_BROWSER_EXECUTABLE_NAMES: basename(process.execPath) }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)).waited >= 150);
    const events = readFileSync(runtime.eventFile, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
    assert.ok(events.some(event => event.state === 'waiting'));
    assert.equal(events.filter(event => event.state === 'launching').length, 3);
  } finally { runtime.close('test'); rmSync(root, { recursive: true, force: true }); }
});

test('a forced browser ceiling refusal is amber copy with a re-run action', () => {
  const dashboard = readFileSync(join(process.cwd(), 'src', 'dashboard.html'), 'utf8');
  assert.match(dashboard, /Orbit's browser limit stopped checks/);
  assert.match(dashboard, /Re-run checks/);
  assert.match(dashboard, /var\(--rp-state-needs-you\)/);
});

test('run-end browser cleanup terminates every claimed browser process before removing the scope', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-browser-8514-cleanup-'));
  const scope = join(root, '.orbit', 'tmp', 'q8516-browser');
  const attempts = join(scope, 'attempts');
  mkdirSync(attempts, { recursive: true });
  writeFileSync(join(attempts, 'slot-1.claim'), JSON.stringify({ browserPid: 4242 }));
  const killed = [];
  let browserAlive = true;
  cleanupAgentBrowserScope(scope, 'test', { kill: (pid, signal) => { killed.push([pid, signal]); browserAlive = false; } });
  assert.deepEqual(killed, [[4242, 'SIGTERM']]);
  assert.equal(browserAlive, false);
  assert.equal(existsSync(scope), false);
  rmSync(root, { recursive: true, force: true });
});

test('transient EPERM sweep failures retry twice and then clean the worktree', async t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-cleanup-8514-'));
  const worktree = join(root, 'run');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  writeFileSync(join(root, 'seed.txt'), 'seed');
  git(root, ['add', 'seed.txt']); git(root, ['commit', '-m', 'seed']);
  git(root, ['worktree', 'add', '-b', 'run/8514', worktree]);
  let sweeps = 0;
  const delays = [];
  const result = await removeOwnedWorktree({
    projectRoot: root, worktreePath: worktree, force: true,
    ownership: { rowActive: false, rowState: 'cleanup-pending', ownerPid: null, worktreePath: worktree },
    runGit: gitResult, attempts: 5,
    sweepContents: () => (++sweeps <= 2 ? { ok: false, error: Object.assign(new Error('brief lock'), { code: 'EPERM' }), contentDeleted: 'none' } : { ok: true, contentDeleted: 'none' }),
    scheduleRetry: async ms => { delays.push(ms); },
  });
  assert.equal(result.ok, true);
  assert.equal(existsSync(worktree), false);
  assert.deepEqual(delays, TRANSIENT_SWEEP_BACKOFF_MS.slice(0, 2));
});

test('cleanup-pending integration uses one shared lifecycle/status decision', () => {
  const base = { runCommitHash: 'a'.repeat(40), commitVerifiedHash: 'a'.repeat(40), hasIntegrationOwnership: true, integrationProjectAvailable: true };
  const states = ['running', 'ready', 'conflict', 'finalizing', 'integrated', 'cleaned', 'cleanup-pending', 'blocked'];
  for (const lifecycleState of states) for (const status of ['failed', 'finalizing_blocked']) {
    const result = policy.evaluateIntegrationEligibility({ ...base, lifecycleState, status, worktreePath: 'C:/run', cleanupError: 'EPERM' });
    const expected = lifecycleState !== 'blocked' && (lifecycleState !== 'cleanup-pending' || status === 'finalizing_blocked');
    assert.equal(result.allowed, expected, `${lifecycleState}/${status}: ${result.disabledReason || 'allowed'}`);
  }
  const pipeline = readFileSync(join(process.cwd(), 'src', 'modules', 'pipeline.js'), 'utf8');
  assert.match(pipeline, /data-integration-disabled-reason/);
  assert.match(pipeline, /_rpActionPolicy\('integrate', item\)/);
  const movedCanonical = policy.evaluateIntegrationEligibility({
    ...base,
    lifecycleState: 'ready',
    status: 'finalizing_blocked',
    conflictingPaths: ['src/server.js'],
  });
  assert.equal(movedCanonical.allowed, false);
  assert.match(movedCanonical.disabledReason, /no longer applies cleanly/);
});
