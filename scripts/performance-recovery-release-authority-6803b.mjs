#!/usr/bin/env node
import { execFileSync, spawn } from '../src/managed-child-process.js';
import { createHash } from 'node:crypto';
import { readFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { cpus, freemem, totalmem } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const MB = 1024 * 1024;
const MAX_CAPTURE_BYTES = 64 * 1024;
const DEFAULT_OUTPUT = path.join(root, '.orbit', 'tmp', 'performance-recovery-release-authority-6803b.json');

export const QUALIFICATION_MODES_6803B = Object.freeze({
  routine: Object.freeze({ durationMs: 5 * 60_000, minimumCycles: 5, rendererCycles: 50, memoryCycles: 30 }),
  release: Object.freeze({ durationMs: 30 * 60_000, minimumCycles: 30, rendererCycles: 50, memoryCycles: 30 }),
});

const GATE_LABELS = Object.freeze([
  'No unexplained renderer freeze over 200 ms.',
  'No renderer freeze over 500 ms.',
  'Renderer long-task p95 below 50 ms.',
  'Every task over 100 ms attributed.',
  'Server event-loop p95 below 50 ms.',
  'No unexplained server hold over 200 ms.',
  'UI actions acknowledge within 150 ms.',
  'Renderer CPU returns below 5% when idle.',
  'No positive retained-resource slope.',
  'Renderer and server memory remain below 5% growth per hour after warm-up.',
  'Expensive workload concurrency respects configured weights.',
  'No unaudited descendant survives the 30-second shutdown bound.',
  'Terminal memory reaches its documented bound.',
  'Zero false server-unreachable transitions.',
  'Zero API timeouts.',
  'Zero lost or duplicate queue transitions.',
  'Zero indefinitely starved projects.',
]);

function number(value, fallback = null) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function percentile(values, ratio) {
  const sorted = values.map(value => Number(value)).filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1))];
}

function boundedAppend(current, chunk) {
  const next = `${current}${chunk}`;
  return next.length <= MAX_CAPTURE_BYTES ? next : next.slice(-MAX_CAPTURE_BYTES);
}

function readJsonSyncish(target) {
  return readFile(target, 'utf8').then(text => JSON.parse(text));
}

function rendererLifecycleDelta(renderer) {
  const before = renderer?.lifecycle?.before?.totals || {};
  const after = renderer?.lifecycle?.after?.totals || {};
  return Object.fromEntries([...new Set([...Object.keys(before), ...Object.keys(after)])]
    .map(key => [key, number(after[key], 0) - number(before[key], 0)]));
}

function rendererMemoryTrend(renderer) {
  const samples = (renderer?.browser?.samples || [])
    .filter(sample => sample.phase === 'steady-state' && Number.isFinite(Number(sample.elapsedMs)))
    .map(sample => ({
      elapsedMs: Number(sample.elapsedMs),
      workingSetBytes: number(sample.process?.workingSetBytes),
      heapUsedBytes: number(sample.heapUsedBytes),
    }));
  if (samples.length < 2) return { sampleCount: samples.length, hours: 0, workingSetGrowthPerHourPct: null, heapGrowthPerHourPct: null };
  const before = samples[0];
  const after = samples.at(-1);
  const hours = Math.max(0, (after.elapsedMs - before.elapsedMs) / 3_600_000);
  const growth = (field) => {
    if (!(hours > 0) || !(before[field] > 0) || !Number.isFinite(after[field])) return null;
    return Math.max(0, after[field] - before[field]) / before[field] / hours * 100;
  };
  return {
    sampleCount: samples.length,
    hours,
    before,
    after,
    workingSetGrowthPerHourPct: growth('workingSetBytes'),
    heapGrowthPerHourPct: growth('heapUsedBytes'),
  };
}

function serverHoldEvidence(renderer, launch) {
  const production = (renderer?.fixture?.serverBlockEvents || []).map(entry => ({ source: 'hidden-electron-server', ...entry }));
  const launchHolds = (launch?.eventLoop?.holdAttribution || []).map(entry => ({ source: 'launch-authority', ...entry, durationMs: entry.gapMs }));
  const rows = [...production, ...launchHolds];
  const unexplainedOver200 = rows.filter(entry => {
    const durationMs = number(entry.durationMs ?? entry.gapMs, 0);
    if (durationMs <= 200) return false;
    if (entry.source === 'launch-authority') {
      return !(entry.blockedSections?.length || entry.knownPressureSources?.length);
    }
    return entry.instrumentationGap === true || entry.primaryCandidate == null;
  });
  return { rows, unexplainedOver200 };
}

function gate(label, passed, measurement) {
  return { label, status: passed ? 'PASS' : 'FAIL', passed, measurement };
}

export function evaluateQualificationGates6803b({ mode, renderer, launch, memory, laneResults }) {
  const longTasks = renderer?.renderer?.longTasks || {};
  const lifecycleDelta = rendererLifecycleDelta(renderer);
  const memoryTrend = rendererMemoryTrend(renderer);
  const serverHolds = serverHoldEvidence(renderer, launch);
  const idleCpu = number(renderer?.browser?.cpuPercent?.idleFinal);
  const memoryRssGrowth = number(memory?.metrics?.steadyStateHourlyRssPercent);
  const memoryPrivateGrowth = number(memory?.metrics?.steadyStateHourlyPrivatePercent);
  const serverMemoryPass = laneResults?.memory?.status === 'passed'
    && memoryRssGrowth != null && memoryRssGrowth < 5
    && (memoryPrivateGrowth == null || memoryPrivateGrowth < 5);
  const rendererMemoryPass = memoryTrend.sampleCount >= 2
    && memoryTrend.workingSetGrowthPerHourPct != null
    && memoryTrend.workingSetGrowthPerHourPct < 5
    && (memoryTrend.heapGrowthPerHourPct == null || memoryTrend.heapGrowthPerHourPct < 5);
  const cleanup = Object.values(renderer?.fixture?.postTerminalCleanup || {});
  const memoryOwners = memory?.metrics?.final?.owners || {};
  const finalOwnerFindings = [
    memoryOwners.activeSessions,
    memoryOwners.activeChildren,
    memoryOwners.activeStreams,
    memoryOwners.activeWorktrees,
    memoryOwners.cli?.subscriberCount,
    memoryOwners.cli?.recentSessions,
    memoryOwners.cli?.transport?.sessionCount,
    memoryOwners.ingest?.activeSessions,
    memoryOwners.ingest?.workerPool?.activeSessions,
  ].map(value => number(value, 0));
  const bannerRows = Object.values(renderer?.renderer?.surfaceLatencySummary || {}).flatMap(surface => surface?.banners || []);
  const productionBlocks = renderer?.fixture?.serverBlockEvents || [];
  const candidateRequestsSucceeded = laneResults?.renderer?.status === 'passed';
  const workloadCycles = Math.min(
    number(renderer?.lifecycle?.cycles, 0),
    number(memory?.cycles, 0),
  );

  const gates = [
    gate(GATE_LABELS[0], number(longTasks.unexplainedOver200, Infinity) === 0,
      { unexplainedOver200: longTasks.unexplainedOver200, over200: longTasks.over200 }),
    gate(GATE_LABELS[1], number(longTasks.over500, Infinity) === 0,
      { over500: longTasks.over500, maximumMs: longTasks.maxMs }),
    gate(GATE_LABELS[2], number(longTasks.p95Ms, Infinity) < 50,
      { p95Ms: longTasks.p95Ms, maximumMs: longTasks.maxMs, sampleCount: longTasks.count }),
    gate(GATE_LABELS[3], number(longTasks.attributedOver100, -1) === number(longTasks.over100, -2),
      { over100: longTasks.over100, attributedOver100: longTasks.attributedOver100 }),
    gate(GATE_LABELS[4], number(launch?.eventLoop?.p95Ms, Infinity) < 50,
      { p95Ms: launch?.eventLoop?.p95Ms, maximumMs: launch?.eventLoop?.maximumMs, sampleCount: launch?.eventLoop?.sampleCount }),
    gate(GATE_LABELS[5], serverHolds.unexplainedOver200.length === 0,
      { unexplainedOver200: serverHolds.unexplainedOver200.length, maximumMs: Math.max(0, ...serverHolds.rows.map(row => number(row.durationMs ?? row.gapMs, 0))) }),
    gate(GATE_LABELS[6], number(renderer?.renderer?.maxActionLatencyMs, Infinity) < 150,
      { maximumMs: renderer?.renderer?.maxActionLatencyMs, actions: renderer?.renderer?.actionLatencies }),
    gate(GATE_LABELS[7], idleCpu != null && idleCpu < 5,
      { idleFinalPercent: idleCpu, idleMaximumPercent: renderer?.browser?.cpuPercent?.idleMaximum, samples: renderer?.browser?.cpuPercent?.idleSamples }),
    gate(GATE_LABELS[8], Object.values(lifecycleDelta).every(delta => delta <= 0)
      && number(renderer?.browser?.detachedNodeEstimate?.delta, Infinity) <= 0,
    { lifecycleDelta, detachedNodeDelta: renderer?.browser?.detachedNodeEstimate?.delta }),
    gate(GATE_LABELS[9], rendererMemoryPass && serverMemoryPass,
      { renderer: memoryTrend, server: { rssGrowthPerHourPct: memoryRssGrowth, privateGrowthPerHourPct: memoryPrivateGrowth } }),
    gate(GATE_LABELS[10], renderer?.fixture?.concurrentRunningPrompts === 3
      && launch?.assertions?.configuredConcurrencyPreserved === true
      && number(launch?.fixture?.configuredPerProjectConcurrency, 0) === 2,
    { agentPeak: renderer?.fixture?.concurrentRunningPrompts, globalAgentLimit: 3, projectLaunchLimit: launch?.fixture?.configuredPerProjectConcurrency }),
    gate(GATE_LABELS[11], cleanup.length === 3 && cleanup.every(entry => entry.aliveAfter30s === false),
      { cleanup }),
    gate(GATE_LABELS[12], laneResults?.memory?.status === 'passed' && memory?.ok === true
      && number(memory?.payloadKb, 0) * 1024 >= number(memoryOwners?.cli?.limits?.bytesPerSession, Infinity)
      && finalOwnerFindings.every(value => value === 0),
    { payloadKb: memory?.payloadKb, limits: { cli: memoryOwners?.cli?.limits, workerPool: memoryOwners?.ingest?.workerPool?.limits }, finalOwnerFindings }),
    gate(GATE_LABELS[13], bannerRows.every(banner => !banner?.active || !/server unreachable/i.test(String(banner?.text || ''))),
      { activeBanners: bannerRows.filter(banner => banner?.active), candidateRequestsSucceeded }),
    gate(GATE_LABELS[14], number(launch?.requests?.outcomes?.timedOut, Infinity) === 0,
      { launchTimeouts: launch?.requests?.outcomes?.timedOut }),
    gate(GATE_LABELS[15], renderer?.fixture?.workloadComplete === true
      && number(renderer?.fixture?.sequenceRecoveries, 0) === 1
      && number(renderer?.mutationBounds?.maxTransactionsPerIdentity, Infinity) <= 1
      && number(renderer?.mutationBounds?.maxReconciliationsPerIdentity, Infinity) <= 1
      && (renderer?.fixture?.workloadErrors || []).length === 0,
    { sequenceRecoveries: renderer?.fixture?.sequenceRecoveries, mutationBounds: renderer?.mutationBounds, workloadErrors: renderer?.fixture?.workloadErrors }),
    gate(GATE_LABELS[16], launch?.assertions?.deferredRowsResumedFairly === true,
      { deferred: launch?.pressure?.deferredRows?.length, resumed: launch?.pressure?.resumedRows?.length, projects: launch?.fixture?.projects }),
  ];
  return {
    mode,
    durationMs: renderer?.durationMs || null,
    workloadCycles,
    required: QUALIFICATION_MODES_6803B[mode],
    gates,
    failedGates: gates.filter(entry => !entry.passed).map(entry => entry.label),
    passed: gates.every(entry => entry.passed)
      && number(renderer?.durationMs, 0) >= QUALIFICATION_MODES_6803B[mode].durationMs
      && workloadCycles >= QUALIFICATION_MODES_6803B[mode].minimumCycles
      && Object.values(laneResults || {}).every(entry => entry.status === 'passed'),
    measurements: {
      worstRendererTasks: [...(longTasks.samples || [])].sort((a, b) => number(b.durationMs, 0) - number(a.durationMs, 0)).slice(0, 10),
      worstServerOwners: [...productionBlocks].sort((a, b) => number(b.durationMs, 0) - number(a.durationMs, 0)).slice(0, 10),
      rendererLongTasks: { p95Ms: longTasks.p95Ms, maximumMs: longTasks.maxMs },
      serverEventLoop: { p95Ms: launch?.eventLoop?.p95Ms, maximumMs: launch?.eventLoop?.maximumMs },
      requestLatency: launch?.requests?.percentilesMs,
    },
  };
}

function childResult(command, args, options = {}) {
  const started = performance.now();
  return new Promise(resolvePromise => {
    const child = spawn(command, args, {
      cwd: root,
      windowsHide: true,
      shell: false,
      env: options.env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout = boundedAppend(stdout, chunk.toString()); });
    child.stderr.on('data', chunk => { stderr = boundedAppend(stderr, chunk.toString()); });
    child.once('error', error => resolvePromise({ status: 'failed', durationMs: performance.now() - started, error: error.message, stdout, stderr }));
    child.once('close', (code, signal) => resolvePromise({
      status: code === 0 ? 'passed' : 'failed',
      durationMs: performance.now() - started,
      exitCode: code,
      signal,
      stdout,
      stderr,
    }));
  });
}

function gitText(args) {
  return String(execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true })).trim();
}

function environmentMetadata() {
  let windows = null;
  try {
    const script = [
      '$os = Get-CimInstance Win32_OperatingSystem',
      '$cs = Get-CimInstance Win32_ComputerSystem',
      '$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1',
      '[pscustomobject]@{ Edition=$os.Caption; Version=$os.Version; Build=$os.BuildNumber; InstalledRamBytes=[int64]$cs.TotalPhysicalMemory; FreeRamBytes=[int64]$os.FreePhysicalMemory*1024; CpuModel=$cpu.Name; LogicalCores=[int]$cs.NumberOfLogicalProcessors } | ConvertTo-Json -Compress',
    ].join('; ');
    windows = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      cwd: root, encoding: 'utf8', windowsHide: true,
    }));
  } catch (error) {
    windows = { error: error.message };
  }
  return {
    windows,
    cpu: { model: cpus()[0]?.model || null, logicalCores: cpus().length },
    memory: { installedBytes: totalmem(), freeBytes: freemem() },
    node: { version: process.versions.node, executable: process.execPath, architecture: process.arch },
    electron: { version: require('electron/package.json').version },
  };
}

async function runMode(mode, evidenceRoot) {
  const config = QUALIFICATION_MODES_6803B[mode];
  const modeRoot = path.join(evidenceRoot, mode);
  await mkdir(modeRoot, { recursive: true });
  const rendererPath = path.join(modeRoot, 'hidden-electron-candidate.json');
  const rendererArgs = [
    path.join(root, 'scripts', 'performance-recovery-renderer-soak.mjs'),
    '--candidate-only',
    '--real-agents',
    `--duration-ms=${config.durationMs}`,
    `--cycles=${config.rendererCycles}`,
    '--history-rows=650',
    `--candidate-output=${rendererPath}`,
    `--output=${path.join(modeRoot, 'controller.json')}`,
  ];
  const launchArgs = [path.join(root, 'scripts', 'concurrent-launch-recovery-6801.mjs')];
  const memoryArgs = [
    '--expose-gc',
    path.join(root, 'scripts', 'server-memory-retention-soak-6802.mjs'),
    '--cycles', String(config.memoryCycles),
    '--waves', '5',
    '--payload-kb', '2048',
    '--cooldown-ms', '100',
    ...(mode === 'release' ? ['--release'] : []),
  ];
  const launchPath = path.join(root, '.orbit', 'tmp', 'concurrent-launch-recovery-6801.json');
  const memoryPath = path.join(root, '.orbit', 'tmp', 'server-memory-retention-6802-report.json');
  await Promise.all([
    rm(rendererPath, { force: true }),
    rm(launchPath, { force: true }),
    rm(memoryPath, { force: true }),
  ]);
  process.stdout.write(`QUALIFICATION_6803B ${mode} lanes-started\n`);
  const [rendererLane, launchLane, memoryLane] = await Promise.all([
    childResult(process.execPath, rendererArgs),
    childResult(process.execPath, launchArgs),
    childResult(process.execPath, memoryArgs),
  ]);
  const laneResults = { renderer: rendererLane, launch: launchLane, memory: memoryLane };
  process.stdout.write(`QUALIFICATION_6803B ${mode} lanes-complete ${JSON.stringify(Object.fromEntries(Object.entries(laneResults).map(([name, row]) => [name, row.status])))}\n`);
  await new Promise(resolvePromise => setTimeout(resolvePromise, 30_000));

  const [renderer, launch, memory] = await Promise.all([
    readJsonSyncish(rendererPath).catch(error => ({ evidenceUnavailable: error.message })),
    readJsonSyncish(launchPath).catch(error => ({ evidenceUnavailable: error.message })),
    readJsonSyncish(memoryPath).catch(error => ({ evidenceUnavailable: error.message })),
  ]);
  memory.payloadKb = 2048;
  const qualification = evaluateQualificationGates6803b({ mode, renderer, launch, memory, laneResults });
  const result = { config, laneResults, qualification, renderer, launch, memory, cooldownMs: 30_000 };
  await writeFile(path.join(modeRoot, 'combined.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  return result;
}

async function main() {
  const arg = (name, fallback = null) => process.argv.find(value => value.startsWith(`${name}=`))?.slice(name.length + 1) || fallback;
  const requested = arg('--mode', 'all');
  if (!['routine', 'release', 'all'].includes(requested)) throw new Error('--mode must be routine, release, or all');
  const outputPath = path.resolve(arg('--output', DEFAULT_OUTPUT));
  const qualificationStartMode = String(process.env.ORBIT_PERFORMANCE_QUALIFICATION_START_MODE || '').trim().toLowerCase();
  if (qualificationStartMode && !['cold', 'warm'].includes(qualificationStartMode)) {
    throw new Error('ORBIT_PERFORMANCE_QUALIFICATION_START_MODE must be cold or warm.');
  }
  const qualificationPredecessorEvidenceSha256 = String(
    process.env.ORBIT_PERFORMANCE_QUALIFICATION_PREDECESSOR_EVIDENCE_SHA256 || '',
  ).trim() || null;
  if (qualificationStartMode === 'warm' && !/^[a-f0-9]{64}$/i.test(qualificationPredecessorEvidenceSha256 || '')) {
    throw new Error('Warm qualification requires the successful cold-run evidence digest.');
  }
  if (qualificationStartMode === 'cold' && qualificationPredecessorEvidenceSha256) {
    throw new Error('Cold qualification cannot declare a predecessor evidence digest.');
  }
  const evidenceRoot = path.join(root, '.orbit', 'tmp', 'performance-recovery-release-authority-6803b');
  await mkdir(evidenceRoot, { recursive: true });
  const candidateHead = gitText(['rev-parse', 'HEAD']);
  const workingTreePatch = gitText(['diff', '--binary', '--',
    'scripts/performance-recovery-release-authority-6803b.mjs',
    'scripts/performance-recovery-renderer-soak.mjs',
    'scripts/performance-recovery-renderer-soak-electron.mjs']);
  const modes = requested === 'all' ? ['routine', 'release'] : [requested];
  const results = {};
  for (const mode of modes) results[mode] = await runMode(mode, evidenceRoot);
  const evidence = {
    schemaVersion: 1,
    prompt: '#6803b',
    authorityKind: 'integrated-existing-authorities',
    qualificationStartMode: qualificationStartMode || null,
    qualificationPredecessorEvidenceSha256,
    reusedAuthorities: [
      'scripts/concurrent-launch-recovery-6801.mjs',
      'scripts/server-memory-retention-soak-6802.mjs',
      'scripts/performance-recovery-renderer-soak.mjs',
      'scripts/performance-recovery-production-authority-6603.mjs',
    ],
    candidate: {
      commit: candidateHead,
      dependencyCommits: { '#6801': gitText(['rev-parse', '80318c747']), '#6802': gitText(['rev-parse', '714b97f76']) },
      harnessWorkingTreeSha256: createHash('sha256').update(workingTreePatch).digest('hex'),
      branch: gitText(['branch', '--show-current']),
      loadedRuntimeIdentity: Object.fromEntries(Object.entries(results).map(([mode, row]) => [mode, row.renderer?.authority?.runtime || null])),
      loadedBuildIdentity: Object.fromEntries(Object.entries(results).map(([mode, row]) => [mode, row.renderer?.buildIdentity || null])),
    },
    environment: environmentMetadata(),
    configuredConcurrency: {
      agentGlobal: 3,
      launchPerProject: 2,
      pressureAdmission: 'deleted: node-global launch admission gate (constitution 1.4)',
      concurrentAuthorityLanes: 3,
    },
    modes: results,
    beforeAfter: Object.fromEntries(Object.entries(results).map(([mode, row]) => [mode, {
      beforeIncident: { rendererCpuPercent: 100, rendererHeapMb: 199, domNodes: 66_744, serverEventLoopDelayMs: '800-1000', processWorkingSetGb: 6.1 },
      candidate: {
        rendererCpuAveragePercent: row.renderer?.browser?.cpuPercent?.average,
        rendererCpuIdleFinalPercent: row.renderer?.browser?.cpuPercent?.idleFinal,
        rendererHeapAfterMb: number(row.renderer?.browser?.dom?.after?.heapUsedBytes, 0) / MB,
        domNodesAfter: row.renderer?.browser?.dom?.after?.nodes,
        serverEventLoopP95Ms: row.launch?.eventLoop?.p95Ms,
        serverEventLoopMaximumMs: row.launch?.eventLoop?.maximumMs,
      },
    }])),
    overall: {
      status: Object.values(results).every(row => row.qualification.passed) ? 'PASS' : 'FAIL',
      failedModes: Object.entries(results).filter(([, row]) => !row.qualification.passed).map(([mode]) => mode),
    },
  };
  await writeFile(outputPath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  process.stdout.write(`QUALIFICATION_6803B_RESULT ${JSON.stringify({ outputPath, status: evidence.overall.status, failedModes: evidence.overall.failedModes })}\n`);
  if (evidence.overall.status !== 'PASS') process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
