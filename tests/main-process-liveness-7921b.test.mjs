import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  mainProcessLivenessPaths,
  inspectMainProcessTerminationEvidence,
  reconcilePreviousMainProcessRun,
  recordMainProcessCleanExit,
  startMainProcessHeartbeat,
} from '../src/main-process-liveness.js';
import { isProtectedOrbitPid } from '../src/pid-utils.js';

test('#7921b a stale main heartbeat without clean exit becomes an attributable boot report', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-main-liveness-'));
  try {
    const paths = mainProcessLivenessPaths(directory);
    const first = startMainProcessHeartbeat({ orbitDirectory: directory, pid: 77100, ppid: 42904, runId: 'dead-main', intervalMs: 60_000, now: () => 'heartbeat' });
    first.stop();
    const result = reconcilePreviousMainProcessRun({
      orbitDirectory: directory,
      now: () => 'boot',
      inspectTermination: ({ pid, ppid }) => ({ ownKillTargeted: [pid, ppid], applicationError: null }),
    });
    assert.equal(result.report.type, 'electron:unattributed-main-process-death');
    assert.equal(result.report.lastHeartbeat.pid, 77100);
    assert.deepEqual(result.report.terminationEvidence.ownKillTargeted, [77100, 42904]);
    assert.equal(JSON.parse(readFileSync(paths.crashReport, 'utf8')).detectedAt, 'boot');

    recordMainProcessCleanExit({ orbitDirectory: directory, pid: 77100, ppid: 42904, runId: 'dead-main', code: 0, now: () => 'clean' });
    assert.equal(reconcilePreviousMainProcessRun({ orbitDirectory: directory }).report, null, 'matching clean exit suppresses a false crash report');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('#7921b termination evidence is summarized without retaining raw log or event payloads', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-main-evidence-'));
  try {
    const logs = join(directory, 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'kill-audit.log'), 'target=77100 caller=secret-token-value\n', 'utf8');
    writeFileSync(join(directory, 'orbit.log'), '[process-tree] assigned pid=42904\n', 'utf8');
    const evidence = inspectMainProcessTerminationEvidence({ orbitDirectory: directory, pid: 77100, ppid: 42904, platform: 'linux' });
    assert.equal(evidence.ownKillTargeted, true);
    assert.equal(evidence.jobHolderAssignmentTargeted, true);
    assert.equal(JSON.stringify(evidence).includes('secret-token-value'), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('#7921b queue initialization refuses the unmarked default data directory', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-queue-authority-'));
  try {
    const env = { ...process.env };
    delete env.ORBIT_CONFIG_DIR;
    delete env.ORBIT_QUEUE_INITIALIZATION_AUTHORITY;
    const output = execFileSync(process.execPath, ['-e', "import('./src/queue.js').then(({initQueue}) => initQueue()).then(() => console.log('allowed')).catch(error => console.log(error.message))"], {
      cwd: process.cwd(), env, encoding: 'utf8', windowsHide: true,
    });
    assert.match(output, /restricted to the Orbit server or Electron main process/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('#7921b all shared kill authorities refuse Electron, server, and caller-parent PIDs', () => {
  const previousMain = process.env.ORBIT_ELECTRON_MAIN_PID;
  const previousServer = process.env.ORBIT_SERVER_PROCESS_PID;
  try {
    process.env.ORBIT_ELECTRON_MAIN_PID = '77100';
    process.env.ORBIT_SERVER_PROCESS_PID = '42904';
    for (const pid of [process.pid, process.ppid, 77100, 42904]) {
      assert.equal(isProtectedOrbitPid(pid), true);
    }
    const pidUtils = readFileSync(new URL('../src/pid-utils.js', import.meta.url), 'utf8');
    const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
    const authority = readFileSync(new URL('../src/process-tree-job-owner.js', import.meta.url), 'utf8');
    assert.match(pidUtils, /if \(isProtectedOrbitPid\(n\)\)/, 'generic tree kill path is guarded');
    assert.match(server, /isProtectedOrbitPid\(pid\)/, 'server kill/reaper path is guarded');
    assert.match(authority, /isProtectedOrbitPid\(numericPid\)/, 'job holder assignment is guarded');
  } finally {
    if (previousMain === undefined) delete process.env.ORBIT_ELECTRON_MAIN_PID; else process.env.ORBIT_ELECTRON_MAIN_PID = previousMain;
    if (previousServer === undefined) delete process.env.ORBIT_SERVER_PROCESS_PID; else process.env.ORBIT_SERVER_PROCESS_PID = previousServer;
  }
});
