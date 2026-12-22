import { spawn, spawnSync } from '../src/managed-child-process.js';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import { createCliStreamRetention } from '../src/cli-stream-retention.js';
import { createPtyStreamRuntime } from '../src/pty-stream-ingest.js';
import { createPtyTransportBatcher } from '../src/pty-transport-batcher.js';

const MB = 1024 * 1024;
const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const scratchRoot = resolve(projectRoot, '.orbit', 'tmp');

function integerArg(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const value = Number(process.argv[index + 1]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

const releaseMode = process.argv.includes('--release');
const injectRetainedOwner = process.argv.includes('--inject-retained-owner');
const cycles = integerArg('--cycles', releaseMode ? 120 : 30);
const waves = integerArg('--waves', releaseMode ? 8 : 5);
const payloadKb = integerArg('--payload-kb', releaseMode ? 2_048 : 384);
const cooldownMs = integerArg('--cooldown-ms', 100);
// One cycle is a complete concurrent launch wave, not one request. Six such
// waves/hour is the conservative production normalization; release operators
// can override it to match a measured deployment cadence.
const productionCyclesPerHour = integerArg('--cycles-per-hour', 6);

if (cycles < 30) throw new Error('--cycles must be at least 30');
if (waves < 5) throw new Error('--waves must be at least 5');
mkdirSync(scratchRoot, { recursive: true });
const harnessRoot = mkdtempSync(join(scratchRoot, 'server-memory-retention-6802-'));
if (!harnessRoot.startsWith(`${scratchRoot}\\`) && !harnessRoot.startsWith(`${scratchRoot}/`)) {
  throw new Error(`refusing scratch path outside project: ${harnessRoot}`);
}

const activeSessionIds = new Set();
const activeChildren = new Set();
const activeWorktrees = new Set();
const transport = createPtyTransportBatcher({ intervalMs: 2 });
const retention = createCliStreamRetention({
  validateScope: (_slug, sessionId) => activeSessionIds.has(sessionId),
  isSessionActive: sessionId => activeSessionIds.has(sessionId),
  batcher: transport,
  recentTtlMs: 50,
});
const runtime = createPtyStreamRuntime({ transferFlushMs: 1 });

function runWindowsProcessRegistrationGate() {
  const gatePath = join(projectRoot, 'scripts', 'windows-process-registration-gate-6802.mjs');
  const result = spawnSync(process.execPath, [gatePath, '--concurrency', String(waves)], {
    cwd: projectRoot,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
  });
  let report = null;
  try { report = JSON.parse(String(result.stdout || '').trim()); } catch { /* reported below */ }
  if (result.status !== 0 || !report?.ok || report.identityUnavailableFailures !== 0) {
    throw new Error(`Windows process-registration gate failed: ${JSON.stringify({
      status: result.status,
      report,
      stderr: String(result.stderr || '').slice(-2_000),
    })}`);
  }
  return report;
}

class FixtureResponse extends EventEmitter {
  constructor() {
    super();
    this.writableEnded = false;
    this.destroyed = false;
    this.bytes = 0;
  }
  write(payload) {
    this.bytes += Buffer.byteLength(payload);
    return true;
  }
  end() {
    if (this.writableEnded) return;
    this.writableEnded = true;
    this.emit('close');
  }
}

function privateBytes() {
  if (process.platform !== 'win32') return null;
  const result = spawnSync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `(Get-Process -Id ${process.pid}).PrivateMemorySize64`,
  ], { encoding: 'utf8', windowsHide: true });
  const value = Number(String(result.stdout || '').trim());
  return Number.isFinite(value) ? value : null;
}

function handleCounts() {
  const counts = {};
  for (const handle of process._getActiveHandles?.() || []) {
    const name = String(handle?.constructor?.name || 'Unknown');
    counts[name] = (counts[name] || 0) + 1;
  }
  return counts;
}

function ownerSnapshot() {
  const ingest = runtime.snapshot();
  return {
    activeSessions: activeSessionIds.size,
    activeChildren: activeChildren.size,
    activeStreams: [...activeChildren].reduce((sum, child) => (
      sum + [child.stdout, child.stderr].filter(stream => stream && !stream.destroyed).length
    ), 0),
    activeWorktrees: activeWorktrees.size,
    cli: retention.snapshot(),
    ingest,
    workerSessions: ingest.workerPool?.activeSessions || 0,
    listeners: [...activeChildren].reduce((sum, child) => sum + child.eventNames().reduce(
      (inner, eventName) => inner + child.listenerCount(eventName),
      0,
    ), 0),
  };
}

function sampleMemory(cycle) {
  const usage = process.memoryUsage();
  return {
    cycle,
    rssBytes: usage.rss,
    privateBytes: privateBytes(),
    heapUsedBytes: usage.heapUsed,
    externalBytes: usage.external,
    arrayBuffersBytes: usage.arrayBuffers,
    handles: handleCounts(),
    owners: ownerSnapshot(),
  };
}

async function settleForMeasurement() {
  await new Promise(resolvePromise => setTimeout(resolvePromise, cooldownMs));
  // Forced collection is measurement hygiene only. Production correctness is
  // decided by explicit owner registries before memory trend analysis; no
  // production path calls GC or treats collection as lifecycle disposal.
  global.gc?.();
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  global.gc?.();
  await new Promise(resolvePromise => setImmediate(resolvePromise));
}

function slopePerCycle(rows, field) {
  const points = rows.filter(row => Number.isFinite(row[field])).slice(-20);
  if (points.length < 2) return 0;
  const meanX = points.reduce((sum, row) => sum + row.cycle, 0) / points.length;
  const meanY = points.reduce((sum, row) => sum + row[field], 0) / points.length;
  let numerator = 0;
  let denominator = 0;
  for (const row of points) {
    numerator += (row.cycle - meanX) * (row[field] - meanY);
    denominator += (row.cycle - meanX) ** 2;
  }
  return denominator ? numerator / denominator : 0;
}

function fixtureProgram() {
  return `
const mode = process.argv[1];
const bytes = Number(process.argv[2]);
const noisy = Buffer.from('\\u001b[2K\\rnoise:' + mode + ':' + 'x'.repeat(4096));
let written = 0;
while (written < bytes) { process.stdout.write(noisy); written += noisy.length; }
process.stderr.write('fixture-stderr:' + mode + '\\n');
if (mode === 'failed') process.exitCode = 3;
else if (mode === 'forced-exit') process.stdout.write('', () => process.exit(137));
else if (mode === 'cancelled' || mode === 'timeout') setInterval(() => {}, 1000);
`;
}

function retainedOwnerFindings(owners) {
  const ingest = owners.ingest || {};
  const transport = owners.cli?.transport || {};
  const ingestTransport = ingest.transport || {};
  const workers = ingest.workerPool || {};
  return [
    ['active sessions', owners.activeSessions],
    ['active children', owners.activeChildren],
    ['active streams', owners.activeStreams],
    ['active worktrees', owners.activeWorktrees],
    ['CLI subscribers', owners.cli?.subscriberCount],
    ['CLI recent sessions', owners.cli?.recentSessions],
    ['CLI recent events', owners.cli?.recentEventCount],
    ['CLI timers', owners.cli?.cleanupTimers],
    ['CLI tracked session IDs', owners.cli?.trackedSessionIds],
    ['transport sessions', transport.sessionCount],
    ['transport bytes', transport.pendingBytes],
    ['transport timers', transport.pendingTimers],
    ['transport callbacks', transport.retainedFlushCallbacks],
    ['ingest sessions', ingest.activeSessions],
    ['ingest transfer bytes', ingest.transferBytes],
    ['ingest timers', ingest.transferTimers],
    ['ingest pending events', ingest.pendingEvents],
    ['ingest transport sessions', ingestTransport.sessionCount],
    ['ingest transport bytes', ingestTransport.pendingBytes],
    ['ingest transport timers', ingestTransport.pendingTimers],
    ['ingest transport callbacks', ingestTransport.retainedFlushCallbacks],
    ['worker sessions', workers.activeSessions],
    ['worker queued bytes', workers.queuedBytes],
    ['worker pending jobs', workers.pendingJobs],
    ['worker replay-tail bytes', workers.retainedTailBytes],
    ['worker gap records', workers.gapRecords],
    ['child listeners', owners.listeners],
  ].filter(([, count]) => Number(count || 0) > 0)
    .map(([owner, count]) => `${owner}:${count}`);
}

async function runSession(cycle, wave, mode, retainedOwner) {
  const sessionId = `soak-${cycle}-${wave}-${mode}`;
  const transcriptPath = join(harnessRoot, `${sessionId}.log`);
  const worktreePath = join(harnessRoot, `${sessionId}.worktree`);
  mkdirSync(worktreePath);
  activeWorktrees.add(worktreePath);
  activeSessionIds.add(sessionId);

  const responseA = new FixtureResponse();
  const disconnectA = retention.register('orbit', sessionId, responseA);
  const stream = runtime.open(sessionId, {
    agentLabel: mode,
    commitLog: buffer => appendFileSync(transcriptPath, buffer),
    publishTransport: payload => retention.publish('orbit', sessionId, { type: 'cli-raw', data: payload.toString() }),
  });

  let reconnected = false;
  async function runAttempt(attemptMode) {
    const child = spawn(process.execPath, ['-e', fixtureProgram(), attemptMode, String(payloadKb * 1024)], {
      cwd: projectRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const childClosed = new Promise(resolvePromise => child.once('close', (code, signal) => resolvePromise({ code, signal })));
    activeChildren.add(child);
    let stdoutBytes = 0;
    let resolveOutputReady;
    const outputReady = new Promise(resolvePromise => { resolveOutputReady = resolvePromise; });
    child.stdout.on('data', chunk => {
      stdoutBytes += chunk.length;
      stream.push(chunk);
      if (stdoutBytes >= payloadKb * 1024) resolveOutputReady();
    });
    child.stderr.on('data', chunk => stream.push(chunk));
    child.once('exit', () => activeChildren.delete(child));

    if (!reconnected && wave % 2 === 0) {
      reconnected = true;
      await new Promise(resolvePromise => setTimeout(resolvePromise, 1));
      disconnectA();
      const responseB = new FixtureResponse();
      retention.register('orbit', sessionId, responseB);
    }
    if (attemptMode === 'cancelled' || attemptMode === 'timeout') {
      await Promise.race([outputReady, new Promise(resolvePromise => setTimeout(resolvePromise, 5_000))]);
      child.kill();
    }
    return childClosed;
  }

  if (mode === 'retry') {
    const first = await runAttempt('failed');
    if (first.code !== 3) throw new Error(`${sessionId}: retry fixture did not fail first (code=${first.code})`);
    const second = await runAttempt('success');
    if (second.code !== 0) throw new Error(`${sessionId}: retry fixture did not recover (code=${second.code})`);
  } else {
    await runAttempt(mode);
  }

  if (!retainedOwner) {
    stream.close();
    retention.retire(sessionId);
    activeSessionIds.delete(sessionId);
    rmSync(worktreePath, { recursive: true, force: true });
    activeWorktrees.delete(worktreePath);
  }
  const transcript = readFileSync(transcriptPath);
  if (transcript.length < payloadKb * 1024) {
    throw new Error(`${sessionId}: persisted transcript truncated (${transcript.length} bytes)`);
  }
  return { sessionId, transcriptBytes: transcript.length, responseBytes: responseA.bytes };
}

const scenarios = ['success', 'failed', 'cancelled', 'timeout', 'forced-exit', 'retry'];
const samples = [];
const failures = [];
let baseline;
let retainedFixture = null;

try {
  const windowsProcessRegistration = runWindowsProcessRegistrationGate();
  // Warm the fixed worker population, child-pipe allocator, retry path, and all
  // scenario shapes at production concurrency before taking the baseline.
  for (let warmWave = 0; warmWave < 2; warmWave += 1) {
    await Promise.all(Array.from({ length: waves }, (_, wave) => runSession(
      -2 + warmWave,
      wave,
      scenarios[(warmWave * waves + wave) % scenarios.length],
      false,
    )));
  }
  const workerReadyDeadline = performance.now() + 5_000;
  while ((runtime.snapshot().workerPool?.readyWorkers || 0) < (runtime.snapshot().workerPool?.workerCount || 0)) {
    if (performance.now() >= workerReadyDeadline) break;
    await new Promise(resolvePromise => setTimeout(resolvePromise, 5));
  }
  await settleForMeasurement();
  baseline = sampleMemory(0);

  for (let cycle = 1; cycle <= cycles; cycle += 1) {
    const jobs = [];
    for (let wave = 0; wave < waves; wave += 1) {
      const scenario = scenarios[((cycle - 1) * waves + wave) % scenarios.length];
      const retain = injectRetainedOwner && cycle === cycles && wave === waves - 1;
      if (retain) retainedFixture = `soak-${cycle}-${wave}-${scenario}`;
      jobs.push(runSession(cycle, wave, scenario, retain));
    }
    const results = await Promise.all(jobs);
    await settleForMeasurement();
    const current = sampleMemory(cycle);
    current.persistedTranscriptBytes = results.reduce((sum, result) => sum + result.transcriptBytes, 0);
    samples.push(current);
    const retained = retainedOwnerFindings(current.owners);
    if (retained.length > 0) failures.push(`cycle ${cycle}: retained owner(s): ${retained.join(', ')}`);
  }

  const final = samples.at(-1);
  const rssSlopeBytesPerCycle = slopePerCycle(samples, 'rssBytes');
  const privateSlopeBytesPerCycle = slopePerCycle(samples, 'privateBytes');
  const steadyStateHourlyRssPercent = Math.max(0, rssSlopeBytesPerCycle)
    * productionCyclesPerHour / baseline.rssBytes * 100;
  const steadyStateHourlyPrivatePercent = baseline.privateBytes
    ? Math.max(0, privateSlopeBytesPerCycle) * productionCyclesPerHour / baseline.privateBytes * 100
    : null;
  const rssCeiling = Math.max(baseline.rssBytes * 1.25, baseline.rssBytes + 300 * MB);
  const handleGrowth = Object.fromEntries([...new Set([
    ...Object.keys(baseline.handles || {}),
    ...Object.keys(final.handles || {}),
  ])].map(type => [type, Number(final.handles?.[type] || 0) - Number(baseline.handles?.[type] || 0)])
    .filter(([, delta]) => delta > 0));
  if (rssSlopeBytesPerCycle > 2 * MB) failures.push(`RSS slope ${rssSlopeBytesPerCycle}B/cycle exceeds 2MB/cycle`);
  if (final.rssBytes > rssCeiling) failures.push(`final RSS ${final.rssBytes} exceeds ceiling ${rssCeiling}`);
  if (steadyStateHourlyRssPercent > 5) failures.push(`steady-state RSS trend ${steadyStateHourlyRssPercent}%/hour exceeds 5%/hour`);
  if (Object.keys(handleGrowth).length > 0) failures.push(`active handle growth after cooldown: ${JSON.stringify(handleGrowth)}`);
  if (final.owners.ingest.workerPool?.workerCount !== baseline.owners.ingest.workerPool?.workerCount) {
    failures.push(`worker population changed ${baseline.owners.ingest.workerPool?.workerCount}->${final.owners.ingest.workerPool?.workerCount}`);
  }
  if (injectRetainedOwner && failures.length === 0) {
    failures.push(`negative control retained ${retainedFixture} but detector did not fire`);
  }
  const negativeControlDetected = injectRetainedOwner && failures.some(value => value.includes('retained owner'));
  const report = {
    ok: failures.length === 0,
    mode: releaseMode ? 'release' : 'focused',
    cycles,
    concurrentWaves: waves,
    scenarios: ['successful', 'failed', 'cancelled', 'retry', 'timeout', 'forced-exit', 'disconnect-reconnect', 'large-noisy-output', 'completion-harvest', 'worktree-process-cleanup'],
    windowsProcessRegistration,
    metrics: {
      baseline,
      final,
      rssSlopeMbPerCycleLast20: rssSlopeBytesPerCycle / MB,
      privateSlopeMbPerCycleLast20: privateSlopeBytesPerCycle / MB,
      productionCyclesPerHour,
      steadyStateHourlyRssPercent,
      steadyStateHourlyPrivatePercent,
      finalRssCeilingBytes: rssCeiling,
      handleGrowth,
      samples,
    },
    negativeControl: { injected: injectRetainedOwner, detected: negativeControlDetected, sessionId: retainedFixture },
    failures,
  };
  const reportPath = join(
    scratchRoot,
    injectRetainedOwner
      ? 'server-memory-retention-6802-negative-report.json'
      : 'server-memory-retention-6802-report.json',
  );
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify({
    ok: report.ok,
    mode: report.mode,
    cycles,
    concurrentWaves: waves,
    rssSlopeMbPerCycleLast20: report.metrics.rssSlopeMbPerCycleLast20,
    privateSlopeMbPerCycleLast20: report.metrics.privateSlopeMbPerCycleLast20,
    steadyStateHourlyRssPercent,
    steadyStateHourlyPrivatePercent,
    baselineRssBytes: baseline.rssBytes,
    finalRssBytes: final.rssBytes,
    finalOwners: final.owners,
    negativeControl: report.negativeControl,
    failures,
    reportPath,
  }, null, 2)}\n`);
  if (failures.length > 0) process.exitCode = injectRetainedOwner && negativeControlDetected ? 2 : 1;
} finally {
  if (retainedFixture) {
    runtime.session(retainedFixture)?.close();
    retention.retire(retainedFixture);
    activeSessionIds.delete(retainedFixture);
  }
  await runtime.dispose();
  for (const child of activeChildren) child.kill();
  if (existsSync(harnessRoot)) rmSync(harnessRoot, { recursive: true, force: true });
}
