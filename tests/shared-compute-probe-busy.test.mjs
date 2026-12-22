// Shared compute: the worker test jobs and real jobs share one launcher, which
// runs one job at a time and refuses a second with code `busy`.
//
// Observed 2026-12-20: Orbit started on a computer, its startup test jobs began,
// a real node.project@1 job arrived seconds later, and the Node test job was
// refused as busy. That refusal was stored as a failed test, so the computer
// stopped offering node.project@1 ("Node worker failed its test job / busy:
// another job is running") although the worker itself was fine.
//
// These tests run the real compute runtime, job node and capability probe
// against the two-account harness, with a launcher that refuses a second job
// the way the installed one does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import {
  CAPS, PARAMS, createOrbitInstance, createSivantsSim, fakeLauncher, isWin, makeProject, sleep, tempRoot, unlockDir, until,
} from './helpers/shared-compute-two-account.mjs';
import { runCapabilityProbe } from '../src/compute/capability-probe.js';
import { PROBE_INTERVAL_MS } from '../src/compute/runtime.js';

const OWNER = 'acct-owner';
const BACKUP_PC = 'owner-backup-pc';
const MAIN_PC = 'owner-main-pc';
const NODE_WORKER = 'node.project@1';
const TEMPLATES = ['blender.render_frame@1', NODE_WORKER];

/** The harness launcher, plus the installed launcher's one-job-at-a-time refusal and a Node test job. */
function oneJobLauncher(root) {
  const launcher = fakeLauncher(root, { renderMs: 40 });
  const state = { busyRefusals: 0, occupiedElsewhere: false, nodeTestBroken: false };
  const status = launcher.status;
  launcher.status = async () => ({ ...(await status()), platform: 'win32', templates: TEMPLATES });
  const launch = launcher.launch;
  launcher.launch = async (request) => {
    if (state.occupiedElsewhere || [...launcher.jobs.values()].some(job => job.state === 'running')) {
      state.busyRefusals += 1;
      throw Object.assign(new Error('another job is running'), { code: 'busy' });
    }
    const started = await launch(request);
    if (request.template === NODE_WORKER && !state.nodeTestBroken) {
      launcher.jobs.get(request.jobId).outputs = [{ name: 'result.json', bytes: Buffer.from('{"ready":true}') }];
    }
    return started;
  };
  // A Node job counts only when its process exits with code 0.
  const wait = launcher.wait;
  launcher.wait = async (...args) => ({ exitCode: 0, ...(await wait(...args)) });
  return Object.assign(launcher, { state });
}

async function world(t) {
  const root = tempRoot('orbit-probe-busy-');
  const sim = createSivantsSim();
  sim.addAccount(OWNER, 'owner@example.com');
  const launcher = oneJobLauncher(join(root, 'launcher'));
  const recordPath = join(root, 'worker-capabilities.json');
  const logs = [];
  const probe = { started: 0, tick: null };
  const backup = createOrbitInstance(sim, {
    root: join(root, 'backup'), accountId: OWNER, nodeId: BACKUP_PC, label: 'Backup PC', launcher,
    // The last stored result: the Node worker passed.
    capabilities: { ...CAPS, nodeJobs: true, platform: 'win32', launcherVersion: '1.1.0', templates: TEMPLATES },
    runtimeOptions: {
      probeEnabled: true,
      probe: async (options) => {
        probe.started += 1;
        return runCapabilityProbe({ ...options, path: recordPath });
      },
      log: line => logs.push(line),
      timers: {
        setInterval: (fn, ms) => { if (ms === PROBE_INTERVAL_MS) probe.tick = fn; return setInterval(fn, ms); },
        clearInterval, setTimeout, clearTimeout,
      },
    },
  });
  const main = createOrbitInstance(sim, { root: join(root, 'main'), accountId: OWNER, nodeId: MAIN_PC, label: 'Main PC' });
  t.after(async () => {
    for (const inst of [backup, main]) inst.runtime.stop();
    await sleep(20);
    for (const job of backup.runtime.store.list({ role: 'node', limit: 1000 })) if (job.job_dir) unlockDir(join(job.job_dir, 'in'));
    try { execFileSync(isWin ? 'icacls' : 'chmod', isWin ? [root, '/grant', `${process.env.USERNAME}:(OI)(CI)F`, '/T', '/C', '/Q'] : ['-R', 'u+w', root], { stdio: 'ignore', windowsHide: true }); } catch { /* best effort */ }
    rmSync(root, { recursive: true, force: true });
  });
  const stored = () => (existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, 'utf8')) : null);
  const offered = () => sim.ads.get(BACKUP_PC)?.templates || [];
  return { root, sim, backup, main, launcher, logs, probe, stored, offered, project: makeProject(root) };
}

const submitFromMain = w => w.main.runtime.requester.submit({ node: BACKUP_PC, template: 'blender.render_frame@1', params: PARAMS,
  scene: w.project.scene, textures: [{ path: w.project.texture, name: 'tex/wood.png' }], waitMs: 10_000 });
const jobOnBackup = (w, jobId) => w.backup.runtime.store.get(jobId, 'node');

test('a job that arrives while the worker test jobs run stops them and runs, and the Node worker stays enabled', async (t) => {
  const w = await world(t);
  w.launcher.options.renderMs = 60_000; // each startup test job would hold the launcher for a minute
  await w.backup.start(); // Orbit starts: the startup test begins on an idle computer
  await w.main.start();
  await until(() => w.launcher.launches.length === 1, 5_000, 'first test job running');
  const testJob = w.launcher.launches[0].jobId;
  await until(() => w.main.runtime.discovery.list().some(entry => entry.nodeId === BACKUP_PC), 5_000, 'backup listed');

  w.launcher.options.renderMs = 40;
  const { jobId } = await submitFromMain(w); // seconds later, a real job arrives
  await until(() => jobOnBackup(w, jobId)?.status === 'completed', 20_000, 'job completed');
  assert.ok(w.launcher.calls.some(call => call[0] === 'cancel' && call[1] === testJob), 'the running test job was stopped for the real job');
  assert.equal(w.launcher.state.busyRefusals, 0, 'neither the test jobs nor the real job was refused as busy');
  assert.ok(w.logs.some(line => /capability probe skipped/.test(line)));
  assert.equal(w.stored(), null, 'the interrupted test stored no result');
  assert.equal(w.backup.runtime.sharing.status().nodeJobs, true);
  assert.ok(w.offered().includes(NODE_WORKER), 'the computer still offers node.project@1');

  w.probe.tick(); // idle again: the next test runs to the end
  await until(() => w.stored()?.nodeJobs === true, 10_000, 'test passed on the idle computer');
  assert.ok(w.offered().includes(NODE_WORKER));
});

test('a test requested while a job is running does not run and does not disable the Node worker', async (t) => {
  const w = await world(t);
  await w.backup.start();
  await w.main.start();
  await until(() => w.stored()?.nodeJobs === true, 10_000, 'startup test passed');
  await until(() => w.main.runtime.discovery.list().some(entry => entry.nodeId === BACKUP_PC), 5_000, 'backup listed');
  const testsRun = w.probe.started;

  w.launcher.options.renderMs = 600;
  const { jobId } = await submitFromMain(w);
  await until(() => jobOnBackup(w, jobId)?.status === 'running', 10_000, 'job running on the backup');
  w.probe.tick(); // the 10-minute test falls due while the job is running
  await until(() => jobOnBackup(w, jobId)?.status === 'completed', 20_000, 'job completed');
  assert.equal(w.probe.started, testsRun, 'no test job was started beside the running job');
  assert.equal(w.launcher.state.busyRefusals, 0);
  assert.equal(w.backup.runtime.sharing.status().nodeJobs, true);
  assert.ok(w.offered().includes(NODE_WORKER));
});

test('a test job the launcher refuses as busy is not a failed test; a test job that really fails still disables the worker', async (t) => {
  const w = await world(t);
  await w.backup.start();
  await until(() => w.stored()?.nodeJobs === true, 10_000, 'startup test passed');
  const passed = w.stored();

  // The launcher is occupied by a job this runtime does not know about.
  w.launcher.state.occupiedElsewhere = true;
  w.probe.tick();
  await until(() => w.logs.some(line => /capability probe skipped/.test(line)), 10_000, 'test skipped');
  assert.ok(w.launcher.state.busyRefusals > 0);
  assert.deepEqual(w.stored(), passed, 'the stored result is untouched');
  const skipped = w.backup.runtime.sharing.status();
  assert.equal(skipped.nodeJobs, true);
  assert.equal(skipped.nodeJobsCause, null);
  assert.ok(w.offered().includes(NODE_WORKER), 'the computer still offers node.project@1');

  // Idle again, but the Node test job itself now fails.
  w.launcher.state.occupiedElsewhere = false;
  w.launcher.state.nodeTestBroken = true;
  w.probe.tick();
  await until(() => w.stored()?.nodeJobs === false, 10_000, 'failed test stored');
  await until(() => !w.offered().includes(NODE_WORKER), 5_000, 'node.project@1 withdrawn');
  const failed = w.backup.runtime.sharing.status();
  assert.equal(failed.nodeJobs, false);
  assert.ok(failed.nodeJobsCause, 'the failure keeps its cause');
  assert.doesNotMatch(failed.nodeJobsCause, /busy/);

  // And the next passing test enables it again.
  w.launcher.state.nodeTestBroken = false;
  w.probe.tick();
  await until(() => w.stored()?.nodeJobs === true, 10_000, 'passing test stored');
  await until(() => w.offered().includes(NODE_WORKER), 5_000, 'node.project@1 offered again');
});
