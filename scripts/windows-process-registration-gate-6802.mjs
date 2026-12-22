import { spawn } from '../src/managed-child-process.js';
import { DatabaseSync } from 'node:sqlite';

import { createLaunchAdmissionController } from '../src/launch-admission-controller.js';
import { registerLiveProcessHandle } from '../src/process-identity-authority.js';
import { shutdownWindowsProcessInspector } from '../src/windows-process-inspector-client.js';
import { ensureProcessOwnershipSchema } from '../src/verified-process-ownership.js';
import {
  prepareVerifiedRunnerLaunch,
  registerVerifiedRunnerProcess,
  releaseVerifiedRunnerProcess,
} from '../src/verified-process-runtime.js';

function integerArg(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const value = Number(process.argv[index + 1]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

const concurrency = Math.max(5, integerArg('--concurrency', 5));
const waves = Math.max(2, integerArg('--waves', 4));
const failures = [];
const children = new Set();
const db = new DatabaseSync(':memory:');
ensureProcessOwnershipSchema(db);
let registeredCount = 0;
let healthyRegistered = 0;
let pressureRegistered = 0;
let identityUnavailableFailures = 0;
let pressureAdmittedNewLaunches = 0;

function waitForClose(child) {
  if (child.exitCode != null || child.signalCode != null) return Promise.resolve();
  return new Promise(resolvePromise => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise();
    };
    child.once('close', finish);
    child.once('error', finish);
    const timer = setTimeout(finish, 5_000);
    timer.unref?.();
  });
}

async function runWave(wave, underLaunchPressure) {
  let memoryGuard = { level: 'ok', lastSample: { rssMb: 128 } };
  const controller = createLaunchAdmissionController({
    getCapacitySnapshot: () => ({ eventLoop: { delayMs: 0 }, memoryGuard }),
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {},
    log: () => {},
  });
  const entries = [];

  for (let index = 0; index < concurrency; index += 1) {
    const queueRowId = wave * 10_000 + index + 1;
    const admission = controller.tryAcquire({
      project: `registration-gate-${index}`,
      queueRowId,
      source: 'windows-process-registration-gate',
    });
    if (!admission.granted) {
      failures.push({ wave, index, reason: `healthy-admission-refused:${admission.reason}` });
      continue;
    }
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    children.add(child);
    child.once('close', () => children.delete(child));
    const runToken = `registration-gate-run-${wave}-${index}`;
    // #6802 -- the gate must model what the launch path does. Orbit holds the OS
    // child handle from its own spawn; registering it here is what lets
    // registration answer "is this still my process?" locally instead of
    // queueing behind the single-threaded Windows inspector.
    registerLiveProcessHandle({ pid: child.pid, registrationToken: runToken, child });
    const prepared = prepareVerifiedRunnerLaunch(db, {
      queueRowId,
      project: 'orbit',
      runToken,
      launchAttemptId: `registration-gate-attempt-${wave}-${index}`,
      sessionId: `registration-gate-${wave}-${index}`,
      runnerType: 'codex',
      maxDurationMs: 60_000,
      serverInstanceId: 'registration-gate-server',
    });
    if (!prepared.ok) failures.push({ wave, index, reason: prepared.reason });
    entries.push({ index, child, prepared, lease: admission.lease });
  }

  if (underLaunchPressure) {
    memoryGuard = { level: 'elevated', lastSample: { rssMb: 2_200 } };
    const pressure = controller.refresh();
    if (pressure.pressure.state === 'healthy') {
      failures.push({ wave, reason: 'launch-pressure-did-not-enter-degraded-state' });
    }
    // Constitution 1.4: LAUNCHES ARE UNGATEABLE. A launch arriving under memory
    // pressure must still be admitted -- the pressure state exists to be
    // observed and reported, and the guard's real authority is deferring the
    // supervised restart while live work exists. Asserting a refusal here would
    // re-arm the node-global gate that 28d1f9e6f deleted hours before this
    // landed, after it held all nineteen queued prompts across six unrelated
    // projects with zero rows running. What the gate checks instead is that the
    // launch is admitted AND the pressure is recorded for telemetry.
    const underPressure = controller.tryAcquire({ project: 'new-heavy-launch', queueRowId: wave * 10_000 + 9_999 });
    if (underPressure.granted) {
      pressureAdmittedNewLaunches += 1;
      underPressure.lease.release('pressure-admission-observed');
    } else {
      failures.push({ wave, reason: `new-heavy-launch-refused-under-pressure:${underPressure.reason}` });
    }
    const observed = controller.snapshot();
    if (observed.monitoringOnly !== true) {
      failures.push({ wave, reason: 'launch-admission-claimed-authority-it-must-not-hold' });
    }
    if (!observed.pressure?.recentDeferrals?.length) {
      failures.push({ wave, reason: 'pressure-was-not-recorded-for-telemetry' });
    }
  }

  const results = await Promise.all(entries.map(async entry => {
    if (!entry.prepared?.ok) return { entry, result: entry.prepared };
    const continuation = entry.lease.recheck('process_registration');
    if (!continuation.allowed || continuation.continuation !== 'already-admitted') {
      return { entry, result: { ok: false, reason: 'admitted-registration-was-throttled' } };
    }
    const result = await registerVerifiedRunnerProcess(db, entry.prepared, {
      pid: entry.child.pid,
      registrationEvidence: {
        source: 'windows-process-registration-gate',
        underLaunchPressure,
      },
    });
    return { entry, result };
  }));

  for (const { entry, result } of results) {
    if (result?.ok) {
      registeredCount += 1;
      if (underLaunchPressure) pressureRegistered += 1;
      else healthyRegistered += 1;
      releaseVerifiedRunnerProcess(db, result.ownership, 'registration-gate-complete');
    } else {
      if (result?.reason === 'process-start-identity-unavailable') identityUnavailableFailures += 1;
      failures.push({
        wave,
        index: entry.index,
        pid: entry.child.pid,
        reason: result?.reason || 'registration-failed',
        detail: result?.detail || null,
        attempts: result?.attempts || null,
      });
      if (entry.prepared?.ok) releaseVerifiedRunnerProcess(db, entry.prepared, 'registration-gate-refused');
    }
    entry.lease.release('registration-gate-complete');
    try { entry.child.kill(); } catch { /* already exited */ }
  }
  await Promise.all(entries.map(entry => waitForClose(entry.child)));
  controller.reset();
}

try {
  if (process.platform !== 'win32') {
    failures.push({ reason: `windows-gate-requires-win32:${process.platform}` });
  } else {
    for (let wave = 0; wave < waves; wave += 1) {
      await runWave(wave, wave % 2 === 1);
    }
  }
} finally {
  for (const child of children) {
    try { child.kill(); } catch { /* already exited */ }
  }
  await Promise.all([...children].map(waitForClose));
  await shutdownWindowsProcessInspector({ timeoutMs: 2_000 });
  db.close();
}

const expectedRegistrations = concurrency * waves;
const report = {
  ok: failures.length === 0
    && registeredCount === expectedRegistrations
    && identityUnavailableFailures === 0
    && pressureRegistered >= concurrency,
  platform: process.platform,
  concurrency,
  waves,
  expectedRegistrations,
  registeredCount,
  healthyRegistered,
  pressureRegistered,
  identityUnavailableFailures,
  pressureAdmittedNewLaunches,
  timeoutOverrideUsed: false,
  failures,
};
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (!report.ok) process.exitCode = 1;
