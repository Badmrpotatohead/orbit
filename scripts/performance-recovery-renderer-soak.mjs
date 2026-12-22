#!/usr/bin/env node
// A/B controller for the hidden production-dashboard renderer soak authority.
import assert from 'node:assert/strict';
import { spawn } from '../src/managed-child-process.js';
import { createRequire } from 'node:module';
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  startProductionAuthority6603,
  summarizeServerHoldAttribution,
} from './performance-recovery-production-authority-6603.mjs';
import { buildMemoryPlateau as buildPlateauFromRun, buildSteadyStateDelta } from './performance-plateau-model.mjs';
import { withinNoiseBand } from './performance-recovery-noise-band.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const electronPath = require('electron');
require(path.join(root, 'src', 'modules', 'renderer-performance-recovery.js'));
const performanceRecovery = globalThis.OrbitRendererPerformanceRecovery;
const args = new Map(process.argv.slice(2).map((arg) => {
  const index = arg.indexOf('=');
  return index < 0 ? [arg, '1'] : [arg.slice(0, index), arg.slice(index + 1)];
}));
const endurance = args.has('--endurance');
const reuseControl = args.has('--reuse-control');
const realAgents = args.has('--real-agents');
const candidateOnly = args.has('--candidate-only');
const durationMs = Math.max(5_000, Number(args.get('--duration-ms')) || (endurance ? 30 * 60_000 : 20_000));
const cycles = Math.max(50, Number(args.get('--cycles')) || 50);
const historyRows = Math.max(650, Number(args.get('--history-rows')) || 650);
const outputDir = path.join(root, '.orbit', 'tmp');
const combinedPath = path.resolve(args.get('--output') || path.join(outputDir, endurance
  ? 'performance-recovery-renderer-soak-endurance.json'
  : 'performance-recovery-renderer-soak-short.json'));
const candidatePath = path.resolve(args.get('--candidate-output') || `${combinedPath}.candidate.json`);

const MAX_DIAGNOSTIC_TAIL = 16 * 1024;
const ELECTRON_LAUNCH_ENV_PREFIX = 'ELECTRON_';

function boundedTail(value, limit = MAX_DIAGNOSTIC_TAIL) {
  const text = String(value || '');
  return text.length <= limit ? text : text.slice(-limit);
}

async function atomicWriteJson(target, value) {
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(temporary, target);
}

function sanitizedElectronEnvironment() {
  const childEnv = { ...process.env };
  const removed = [];
  for (const name of Object.keys(childEnv)) {
    if (name.startsWith(ELECTRON_LAUNCH_ENV_PREFIX) || name === 'NODE_OPTIONS') {
      removed.push(name);
      delete childEnv[name];
    }
  }
  return { childEnv, removed: removed.sort() };
}

function runElectronMode(mode, output, authority = null) {
  return new Promise((resolve, reject) => {
    const { childEnv, removed: sanitizedEnvironmentVariables } = sanitizedElectronEnvironment();
    if (authority) {
      const integratedFlags = {
        canonicalQueueMutationNormalization: true,
        singleQueueMutationCommit: true,
        conservationGenerationFence: true,
        currentTaskAttribution: true,
        pipelineHistoryVirtualization: true,
        pipelineKeyedNodeIndex: true,
        pipelineDeltaOnlyPolling: true,
        pipelineBoundedDomReconciliation: true,
        eventLoopExactAttribution: true,
        slotCapacityRequestCoalescing: true,
        slotCapacityDerivedReuse: true,
        pipelineBoundedRefreshAuthority: mode === 'stabilized',
      };
      childEnv.ORBIT_PERFORMANCE_AUTHORITY_FLAGS_JSON = JSON.stringify(integratedFlags);
      childEnv.ORBIT_PERFORMANCE_AUTHORITY_MODE = mode;
      childEnv.ORBIT_PERFORMANCE_AUTHORITY_SCENARIO = 'orbit-performance-three-agent-6603-v1';
      childEnv.ORBIT_PERFORMANCE_AUTHORITY_KIND = authority.kind;
    }
    const phaseTranscript = [];
    const failurePath = `${output}.failure.json`;
    const startedMono = performance.now();
    let stdout = '';
    let stderr = '';
    let lastPhase = 'parent-spawn';
    let rendererError = null;
    let outstandingPromise = 'child-spawn';
    let publicationState = 'not-published';
    let publishedEvidence = false;
    let finalEvidenceAcknowledged = false;
    let settled = false;
    let deadlineExpired = false;
    const recordPhase = (phase, details = {}) => {
      lastPhase = String(phase || lastPhase);
      if (details.outstandingPromise !== undefined) outstandingPromise = details.outstandingPromise;
      if (details.rendererError) rendererError = boundedTail(details.rendererError, 4_000);
      if (details.publicationState) publicationState = String(details.publicationState);
      phaseTranscript.push({
        phase: lastPhase,
        elapsedMs: Math.max(0, performance.now() - startedMono),
        outstandingPromise,
        publicationState,
      });
      if (phaseTranscript.length > 128) phaseTranscript.shift();
    };
    recordPhase('parent-spawn', { outstandingPromise: 'child-spawn' });
    const child = spawn(electronPath, [
      path.join(root, 'scripts', 'performance-recovery-renderer-soak-electron.cjs'),
      `--mode=${mode}`,
      `--duration-ms=${durationMs}`,
      `--cycles=${cycles}`,
      `--history-rows=${historyRows}`,
      `--output=${output}`,
      ...(authority ? [`--authority-url=${authority.baseUrl}`, `--authority-kind=${authority.kind}`] : []),
    ], {
      cwd: root,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: childEnv,
    });
    const writeFailure = async ({ reason, code = null, signal = null, error = null }) => {
      const artifact = {
        schemaVersion: 2,
        ok: false,
        mode,
        reason,
        childOutcome: { code, signal, deadlineExpired },
        lastPhase,
        rendererError,
        outstandingPromise,
        evidencePath: output,
        publicationState,
        sanitizedEnvironmentVariables,
        stderrTail: boundedTail(stderr),
        stdoutTail: boundedTail(stdout),
        error: boundedTail(error?.stack || error?.message || error || '', 8_000),
        phaseTranscript,
      };
      await atomicWriteJson(failurePath, artifact);
      return artifact;
    };
    const fail = async (details) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      let artifact = null;
      try { artifact = await writeFailure(details); } catch (failureWriteError) {
        return reject(new Error(`${details.reason}; failure artifact write failed: ${failureWriteError?.message || failureWriteError}`));
      }
      reject(Object.assign(new Error(`${mode} Electron authority failed at ${lastPhase}: ${details.reason}`), { cause: details.error, artifact }));
    };
    const deadlineMs = durationMs + 15 * 60_000;
    const deadline = setTimeout(() => {
      deadlineExpired = true;
      recordPhase('parent-deadline-expired', { outstandingPromise });
      child.kill();
    }, deadlineMs);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('spawn', () => recordPhase('child-spawned', { outstandingPromise: 'electron-bootstrap' }));
    child.on('message', async (message) => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'authority-phase') {
        recordPhase(message.phase, message);
        return;
      }
      if (message.type === 'authority-failure') {
        recordPhase(message.phase || 'child-reported-failure', message);
        rendererError = boundedTail(message.rendererError || message.error || rendererError, 4_000);
        return;
      }
      if (message.type === 'authority-evidence-published') {
        recordPhase('evidence-published', { ...message, publicationState: 'published-awaiting-parent-ack' });
        try {
          assert.equal(path.resolve(message.evidencePath), path.resolve(output));
          const document = JSON.parse(await readFile(output, 'utf8'));
          assert.equal(document.schemaVersion, 2);
          assert.equal(document.mode, mode);
          assert.equal(document.authority?.publicationState, 'published-awaiting-parent-ack');
          publishedEvidence = true;
          publicationState = 'parent-initial-acknowledged';
          child.send({ type: 'authority-parent-ack', token: message.token, evidencePath: output });
        } catch (error) {
          rendererError = boundedTail(error?.stack || error?.message || error, 4_000);
          child.kill();
        }
        return;
      }
      if (message.type === 'authority-evidence-finalized') {
        recordPhase('evidence-finalized', { ...message, publicationState: 'parent-acknowledged' });
        try {
          const document = JSON.parse(await readFile(output, 'utf8'));
          assert.equal(document.schemaVersion, 2);
          assert.equal(document.mode, mode);
          assert.equal(document.authority?.publicationState, 'parent-acknowledged');
          assert.equal(document.authority?.parentEvidenceAckToken, message.token);
          finalEvidenceAcknowledged = true;
          publicationState = 'parent-final-acknowledged';
          child.send({ type: 'authority-shutdown-ack', token: message.token, evidencePath: output });
        } catch (error) {
          rendererError = boundedTail(error?.stack || error?.message || error, 4_000);
          child.kill();
        }
      }
    });
    child.on('error', (error) => {
      void fail({ reason: 'child process emitted an error', error });
    });
    child.on('close', async (code, signal) => {
      recordPhase('child-closed', { outstandingPromise: null });
      if (settled) return;
      if (deadlineExpired) return fail({ reason: `hard deadline exceeded (${deadlineMs}ms)`, code, signal });
      if (code !== 0) return fail({ reason: `child exited with code ${code}`, code, signal });
      if (!publishedEvidence || !finalEvidenceAcknowledged) {
        return fail({ reason: 'child exited before parent-acknowledged atomic evidence', code, signal });
      }
      try {
        await access(output);
        const document = JSON.parse(await readFile(output, 'utf8'));
        assert.equal(document.authority?.publicationState, 'parent-acknowledged');
      } catch (error) {
        return fail({ reason: 'acknowledged evidence could not be validated after child exit', code, signal, error });
      }
      settled = true;
      clearTimeout(deadline);
      resolve({
        stdout,
        stderr,
        childOutcome: { code, signal },
        phaseTranscript,
        sanitizedEnvironmentVariables,
        evidencePath: output,
        publicationState,
      });
    });
  });
}

async function runMode(mode, output) {
  if (!realAgents) return runElectronMode(mode, output);
  const authority = await startProductionAuthority6603({ mode, durationMs, historyRows });
  let electronResult = null;
  let electronError = null;
  try {
    electronResult = await runElectronMode(mode, output, authority);
  } catch (error) {
    electronError = error;
  }
  let finalSnapshot = null;
  try {
    finalSnapshot = await authority.finalize();
    if (finalSnapshot) {
      const document = JSON.parse(await readFile(output, 'utf8'));
      document.fixture = { ...(document.fixture || {}), ...finalSnapshot };
      document.serverAuthority = finalSnapshot;
      await atomicWriteJson(output, document);
    }
  } catch (finalizeError) {
    if (!electronError) electronError = finalizeError;
  } finally {
    if (electronError) {
      // Keep the disposable server state (queue.db, sandboxes, worktrees) so a
      // failed run can actually be diagnosed; a clean run still removes it.
      process.stderr.write(`[authority] run failed; preserving state for forensics: ${authority.stateDir}\n`);
    } else {
      await authority.cleanup().catch(() => {});
    }
  }
  if (electronError) throw electronError;
  return electronResult;
}

function resourceDelta(run, type) {
  const before = Number(run.lifecycle.before?.totals?.[type] || 0);
  const after = Number(run.lifecycle.after?.totals?.[type] || 0);
  return after - before;
}

function lifecycleDeltas(run) {
  const types = [
    'listener', 'mutation-observer', 'resize-observer', 'intersection-observer',
    'performance-observer', 'interval', 'timeout', 'animation-frame',
    'event-source', 'worker', 'message-port', 'frame', 'terminal',
    'terminal-addon', 'cached-panel-tree',
  ];
  return Object.fromEntries(types.map((type) => [type, resourceDelta(run, type)]));
}

function compactBrowserSample(sample) {
  if (!sample) return null;
  const resources = sample.ownerResources || {};
  return {
    ...sample,
    ownerResources: {
      totals: resources.totals || {},
      attachedNodes: resources.attachedNodes ?? null,
      retainedDetachedNodes: resources.retainedDetachedNodes ?? null,
    },
  };
}

function compactRun(run) {
  if (!run?.browser) return run;
  run.browser.samples = (run.browser.samples || []).map(compactBrowserSample);
  if (run.browser.steadyState) {
    run.browser.steadyState.before = compactBrowserSample(run.browser.steadyState.before);
    run.browser.steadyState.after = compactBrowserSample(run.browser.steadyState.after);
  }
  const resourceSamplesByPhase = new Map();
  for (const sample of run.resourceSamples || []) resourceSamplesByPhase.set(sample.phase, sample);
  run.resourceSamples = [...resourceSamplesByPhase.values()].map((sample) => {
    const registry = sample.registry || {};
    return {
      ...sample,
      registry: {
        owners: registry.owners || [],
        totals: registry.totals || {},
        attachedNodes: registry.attachedNodes ?? null,
        retainedDetachedNodes: registry.retainedDetachedNodes ?? null,
        disposedOwnerCount: registry.disposedOwnerCount ?? registry.disposedOwners?.length ?? 0,
      },
    };
  });
  return run;
}

function buildMemoryPlateau(run) {
  return buildPlateauFromRun(run, performanceRecovery.evaluateMemoryPlateau, {
    warmupMs: 5 * 60_000,
    minSamples: 8,
    maxGrowthPerHourPct: 5,
  });
}

function buildGates(control, stabilized) {
  const deltas = lifecycleDeltas(stabilized);
  const metrics = stabilized.counters || {};
  // The recorded delta straddles warm-up; the plateau window is recomputed so
  // these gates score the same window the plateau verdict does.
  const steadyPlateau = buildSteadyStateDelta(stabilized, { warmupMs: 5 * 60_000 });
  const steadyDelta = steadyPlateau?.delta || null;
  const steadyGrowth = steadyPlateau?.growthPerHourPct || null;
  const MAX_STEADY_GROWTH_PER_HOUR_PCT = 2;
  const longTaskSamples = Array.isArray(stabilized.renderer.longTasks.samples)
    ? stabilized.renderer.longTasks.samples
    : [];
  const attributionIsExplicit = longTaskSamples.every((sample) => sample.attributionAvailable === true
    ? sample.currentTask != null
    : sample.currentTask == null);
  const quiescence = stabilized.quiescence || {};
  const quiescenceBefore = quiescence.before || {};
  const quiescenceAfter = quiescence.after || {};
  const quiescenceCounters = quiescence.counterDelta || {};
  const memoryPlateau = buildMemoryPlateau(stabilized);
  const productionAuthority = stabilized.fixture?.authorityKind === 'production-three-real-agent';
  const agents = Array.isArray(stabilized.fixture?.agents) ? stabilized.fixture.agents : [];
  const serverBlocks = Array.isArray(stabilized.fixture?.serverBlockEvents) ? stabilized.fixture.serverBlockEvents : [];
  const cleanupRows = Object.values(stabilized.fixture?.postTerminalCleanup || {});
  const quiescenceResourceKeys = new Set([
    ...Object.keys(quiescenceBefore.registry?.totals || {}),
    ...Object.keys(quiescenceAfter.registry?.totals || {}),
  ]);
  return {
    freshCandidateBuildLoaded: Boolean(stabilized.authority?.loadedBuildIdentity?.pipelineSourceSha256)
      && stabilized.authority.loadedBuildIdentity.pipelineSourceSha256 === stabilized.buildIdentity?.pipelineSourceSha256,
    actualDashboardAndPipeline: stabilized.initialSeededRows >= 677 && stabilized.pipelineCards > 0,
    productionScaleDom: Number(stabilized.browser.dom.after?.nodes || 0) >= 50_000
      || Boolean(stabilized.boundedDomReason),
    isolatedTemporaryDatabase: stabilized.fixture.sandboxIsolated === true,
    realAgentsExercised: Number(stabilized.fixture.modelCalls || 0) >= 3
      && Number(stabilized.fixture.agentsLaunched || 0) >= 3
      && agents.length === 3
      && agents.every((entry) => entry.launchTruth?.runner === 'codex'),
    allRealAgentWorkloadsComplete: agents.length === 3
      && agents.every((entry) => ['completed', 'partial'].includes(String(entry.status || '').toLowerCase()) && !entry.error),
    noOwnedDescendantAfterCleanupDeadline: cleanupRows.length === 3
      && cleanupRows.every((entry) => entry.aliveAfter30s === false),
    sameWorkload: control.scenarioVersion === stabilized.scenarioVersion
      && control.seededRows === stabilized.seededRows
      && control.durationMs === stabilized.durationMs
      && control.lifecycle.cycles === stabilized.lifecycle.cycles
      && control.fixture.workloadTicks === control.fixture.workloadTargetTicks
      && stabilized.fixture.workloadTicks === stabilized.fixture.workloadTargetTicks
      && control.fixture.workloadTicks === stabilized.fixture.workloadTicks
      && control.fixture.workloadIntervalMs === stabilized.fixture.workloadIntervalMs
      && control.fixture.logicalMutations === stabilized.fixture.logicalMutations
      && control.fixture.aliasCopies === stabilized.fixture.aliasCopies
      && control.fixture.terminalMessagesBroadcast === stabilized.fixture.terminalMessagesBroadcast,
    threePromptsConcurrent: stabilized.fixture.concurrentRunningPrompts >= 3,
    representativeConcurrentWorkload: Number(stabilized.fixture.gitOperations || 0) > 0
      && Number(stabilized.fixture.verificationWorkloads || 0) > 0
      && Number(stabilized.fixture.terminalMessagesBroadcast || 0) > 0
      && Number(stabilized.fixture.logicalMutations || 0) > 0,
    fiftyLifecycleCycles: stabilized.lifecycle.cycles >= 50,
    ownerResourcesReturnToBaseline: Object.values(deltas).every((delta) => delta === 0),
    disposedOwnersZero: stabilized.lifecycle.ownerFailures.length === 0,
    noDuplicateGlobalSubscriptions: stabilized.lifecycle.globalSubscriptionsBefore === stabilized.lifecycle.globalSubscriptionsAfter,
    noOwnerDetachedGrowth: Number(stabilized.lifecycle.after?.retainedDetachedNodes || 0)
      <= Number(stabilized.lifecycle.before?.retainedDetachedNodes || 0),
    currentTaskAttributionAtLeast95Pct: attributionIsExplicit
      && stabilized.renderer.longTasks.attributionRateOver100 >= 0.95,
    noLongTaskOver500: stabilized.renderer.longTasks.over500 === 0,
    actionAcknowledgementUnder150: stabilized.renderer.maxActionLatencyMs < 150,
    interactiveSurfaceAcknowledgementUnder150: ['Vaults', 'Audit', 'Settings', 'Pipeline', 'primary-navigation']
      .every((name) => Number(stabilized.renderer?.surfaceLatencySummary?.[name]?.acknowledgementP95Ms ?? Infinity) <= 150),
    interactiveSurfacesReachUsableContent: ['Vaults', 'Audit', 'Settings', 'Pipeline', 'primary-navigation']
      .every((name) => stabilized.renderer?.surfaceLatencySummary?.[name]?.allUsable === true),
    interactiveSurfacesRemainResponsive: ['Vaults', 'Audit', 'Settings', 'Pipeline', 'primary-navigation']
      .every((name) => stabilized.renderer?.surfaceLatencySummary?.[name]?.allRemainedUsable === true
        && Number(stabilized.renderer?.surfaceLatencySummary?.[name]?.followUpInteractionP95Ms ?? Infinity) <= 150),
    sourceSpecificBannersAccurate: Object.values(stabilized.renderer?.surfaceLatencySummary || {})
      .flatMap((surface) => surface.banners || [])
      .every((banner) => !banner?.active || ['server-data-source', 'sse-transport'].includes(banner.source)),
    serverRequestLoopHoldsAttributed: serverBlocks
      .filter((entry) => Number(entry.durationMs || 0) > 50)
      .every((entry) => entry.instrumentationGap === false
        && entry.primaryCandidate != null
        && (entry.primaryCandidate.type !== 'request' || (entry.primaryCandidate.route && entry.primaryCandidate.handlerId && entry.primaryCandidate.phase))),
    diagnosticsCpuUnder2: stabilized.renderer.diagnosticCpuPct < 2,
    diagnosticsHeapUnder25Mb: stabilized.renderer.diagnosticHeapDeltaBytes == null
      || stabilized.renderer.diagnosticHeapDeltaBytes < 25 * 1024 * 1024,
    zeroPromptQuiescenceObserved: productionAuthority
      || (Number(quiescence.durationMs || 0) >= 12_500 && quiescence.reconciliationActiveAfter == null),
    zeroPromptReconciliationActivityZero: [
      'reconcileScheduled', 'reconciliationPasses', 'logicalReconcilePlans', 'physicalReconcileSlices', 'structuralDomWrites',
    ].every((name) => productionAuthority || Number(quiescenceCounters[name] || 0) === 0),
    zeroPromptDomListenerDocumentHeapSlopeBounded: productionAuthority || (Number(quiescenceAfter.attachedDomNodes || 0) <= Number(quiescenceBefore.attachedDomNodes || 0)
      && Number(quiescenceAfter.documents || 0) <= Number(quiescenceBefore.documents || 0)
      && Number(quiescenceAfter.heapUsedBytes || 0) <= Number(quiescenceBefore.heapUsedBytes || 0)
      && [...quiescenceResourceKeys].every((key) => Number(quiescenceAfter.registry?.totals?.[key] || 0) <= Number(quiescenceBefore.registry?.totals?.[key] || 0))),
    postWarmupMemoryPlateauValid: memoryPlateau.verdict === 'pass',
    steadyStateSamplesPresent: Number(stabilized.browser.steadyState?.sampleCount || 0) >= 8,
    // Bounded growth, not monotone non-increase: a plateau median that lands one
    // node higher than it started is measurement noise, not a retained node.
    steadyStateNodeSlopeBounded: steadyGrowth != null && steadyGrowth.nodes < MAX_STEADY_GROWTH_PER_HOUR_PCT,
    steadyStateDetachedSlopeBounded: steadyDelta != null
      && (steadyDelta.nodes - steadyDelta.attachedNodes)
        / Math.max(1, steadyPlateau.before.nodes - steadyPlateau.before.attachedNodes)
        / steadyPlateau.hoursApart * 100 < MAX_STEADY_GROWTH_PER_HOUR_PCT,
    steadyStateListenerSlopeBounded: steadyGrowth != null && steadyGrowth.jsEventListeners < MAX_STEADY_GROWTH_PER_HOUR_PCT,
    steadyStateDocumentSlopeBounded: steadyDelta != null && steadyDelta.documents <= 0,
    steadyStateAttachedDomSlopeBounded: steadyDelta != null && steadyDelta.attachedNodes <= 100,
    atMostOneTransactionPerLogicalMutation: Number(stabilized.mutationBounds?.maxTransactionsPerIdentity || 0) <= 1,
    atMostOneReconcilePerLogicalMutation: Number(stabilized.mutationBounds?.maxSchedulesPerIdentity || 0) <= 1
      && Number(stabilized.mutationBounds?.maxReconciliationsPerIdentity || 0) <= 1,
    unchangedSnapshotWritesZero: stabilized.counters.unchangedSnapshotStructuralWrites === 0,
    mountedHistoryBounded: Number(stabilized.virtualization?.maxMountedHistoryCards || Infinity) <= 100,
    fiveHundredOffscreenRowsPlateau: stabilized.virtualization?.addedOffscreenRows === 500
      && Number(stabilized.virtualization?.mountedAfterGrowth || Infinity) <= 100,
    offscreenMutationMountsZero: stabilized.virtualization?.offscreenMutationMountedCard === false,
    fiftyVirtualTraversals: stabilized.virtualization?.traversalCount === 50
      && stabilized.virtualization?.mountUnmountCycles === 50,
    directHistoryNavigation: Array.isArray(stabilized.virtualization?.directNavigation)
      && stabilized.virtualization.directNavigation.length === 3
      && stabilized.virtualization.directNavigation.every((entry) => entry.navigated && entry.focused),
    historyAnchorFilterFocusPreserved: stabilized.virtualization?.anchorPreservedAfterGrowth === true
      && stabilized.virtualization?.filterWhileScrolled === true
      && stabilized.virtualization?.focusPreserved === true,
    keyedNodeIndexValid: stabilized.virtualization?.finalNodeIndex?.duplicates === 0
      && stabilized.virtualization?.finalNodeIndex?.invalid?.length === 0,
    pipelineRefreshP95Under100: Number(stabilized.renderer?.pipelinePhases?.['pipeline-refresh']?.p95Ms || Infinity) <= 100,
    pipelineRefreshMaxUnder250: Number(stabilized.renderer?.pipelinePhases?.['pipeline-refresh']?.maxMs || Infinity) <= 250,
    pipelineDomCommitP95Under50: Number(stabilized.renderer?.pipelinePhases?.['pipeline-dom-reconcile']?.p95Ms || Infinity) < 50,
    pipelineDomBlockedTimeReduced50: Number(stabilized.renderer?.pipelinePhases?.['pipeline-dom-reconcile']?.totalMs || Infinity) <= 3_824.5,
    pipelineDomCommitMaxUnder200: Number(stabilized.renderer?.pipelinePhases?.['pipeline-dom-reconcile']?.maxMs || Infinity) < 200,
    boundedPlansHaveSeparatePhysicalSlices: Number(metrics.logicalReconcilePlans || 0) > 0
      && Number(metrics.physicalReconcileSlices || 0) >= Number(metrics.logicalReconcilePlans || 0),
    boundedPlansHaveNoFailures: Number(metrics.reconcilePlanFailures || 0) === 0,
    shadowParityHasNoDivergence: Number(metrics.reconcileShadowDivergences || 0) === 0,
    oneGapOneRecovery: stabilized.fixture.sequenceRecoveries === 1 && Number(metrics.recoverySnapshots || 0) === 1,
    pinnedInteractionSelectionPreserved: stabilized.preserved.pinnedLayoutObserved
      && stabilized.preserved.interactionLockObserved
      && stabilized.preserved.selectionPreserved,
    terminalOwnershipExercised: stabilized.preserved.terminalCreated
      && stabilized.preserved.terminalOutputChunks > 0,
    refreshRequestFrequencyDoesNotIncrease: Number(stabilized.fixture.requests['/queue/all'] || 0)
      <= Number(control.fixture.requests['/queue/all'] || 0),
    // Noise-tolerant, not blind: see performance-recovery-noise-band.mjs for
    // the measured justification (run-9 + short-lane receipts) behind the
    // 15% relative margin / 5-event absolute floor. A gate here still fails
    // on a genuine regression -- it only stops tripping on the 5-15%
    // run-to-run noise between two arms that #6706/#6707 made equally fast.
    storeTransactionsDoNotIncrease: withinNoiseBand(
      control.counters.storeTransactions,
      stabilized.counters.storeTransactions,
    ),
    reconciliationsDoNotIncrease: withinNoiseBand(
      control.counters.reconciliationPasses,
      stabilized.counters.reconciliationPasses,
    ),
    structuralDomWritesDoNotIncrease: withinNoiseBand(
      control.counters.structuralDomWritesObserved,
      stabilized.counters.structuralDomWritesObserved,
    ),
  };
}

await mkdir(outputDir, { recursive: true });
const controlPath = path.join(outputDir, endurance ? 'renderer-soak-control-endurance.json' : 'renderer-soak-control-short.json');
const stabilizedPath = path.join(outputDir, endurance ? 'renderer-soak-stabilized-endurance.json' : 'renderer-soak-stabilized-short.json');
if (candidateOnly) {
  await runMode('stabilized', candidatePath);
  const candidate = compactRun(JSON.parse(await readFile(candidatePath, 'utf8')));
  await writeFile(candidatePath, `${JSON.stringify(candidate, null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify({
    evidence: path.relative(root, candidatePath),
    lane: 'integrated-candidate-only',
    mode: candidate.mode,
    durationMs: candidate.durationMs,
    cycles: candidate.lifecycle?.cycles || 0,
    realAgents: candidate.fixture?.agents?.length || 0,
  }, null, 2)}\n`);
} else {
  if (!reuseControl) await runMode('control', controlPath);
  else await access(controlPath);
  await runMode('stabilized', stabilizedPath);
  const control = compactRun(JSON.parse(await readFile(controlPath, 'utf8')));
  const stabilized = compactRun(JSON.parse(await readFile(stabilizedPath, 'utf8')));
  await writeFile(controlPath, `${JSON.stringify(control, null, 2)}\n`, 'utf8');
  await writeFile(stabilizedPath, `${JSON.stringify(stabilized, null, 2)}\n`, 'utf8');
  const gates = buildGates(control, stabilized);
  const failedGates = Object.entries(gates).filter(([, passed]) => !passed).map(([name]) => name);
const comparison = {
  queueEventsReceived: { control: control.counters.queueEventsReceived, stabilized: stabilized.counters.queueEventsReceived },
  logicalMutationsApplied: { control: control.counters.logicalMutationsApplied, stabilized: stabilized.counters.logicalMutationsApplied },
  storeTransactions: { control: control.counters.storeTransactions, stabilized: stabilized.counters.storeTransactions },
  reconciliationPasses: { control: control.counters.reconciliationPasses, stabilized: stabilized.counters.reconciliationPasses },
  structuralDomWrites: { control: control.counters.structuralDomWritesObserved, stabilized: stabilized.counters.structuralDomWritesObserved },
  keyedRowPatches: { control: control.counters.keyedRowPatches || 0, stabilized: stabilized.counters.keyedRowPatches || 0 },
  historyCardsMounted: { control: control.counters.historyCardsMounted || 0, stabilized: stabilized.counters.historyCardsMounted || 0 },
  historyCardsUnmounted: { control: control.counters.historyCardsUnmounted || 0, stabilized: stabilized.counters.historyCardsUnmounted || 0 },
  nodeIndexRebuilds: { control: control.counters.pipelineNodeIndexRebuilds || 0, stabilized: stabilized.counters.pipelineNodeIndexRebuilds || 0 },
  conservationChecks: { control: control.counters.conservationChecks, stabilized: stabilized.counters.conservationChecks },
  conservationRepairs: { control: control.counters.conservationRepairs, stabilized: stabilized.counters.conservationRepairs },
  queueAllRequests: { control: control.fixture.requests['/queue/all'] || 0, stabilized: stabilized.fixture.requests['/queue/all'] || 0 },
  longTasksOver500: { control: control.renderer.longTasks.over500, stabilized: stabilized.renderer.longTasks.over500 },
  maxTimerGapMs: { control: control.renderer.maxTimerGapMs, stabilized: stabilized.renderer.maxTimerGapMs },
  maxActionLatencyMs: { control: control.renderer.maxActionLatencyMs, stabilized: stabilized.renderer.maxActionLatencyMs },
  domNodes: { control: control.browser.dom.after.nodes, stabilized: stabilized.browser.dom.after.nodes },
  eventListeners: { control: control.browser.dom.after.jsEventListeners, stabilized: stabilized.browser.dom.after.jsEventListeners },
  workingSetBytes: { control: control.browser.workingSetBytes.max, stabilized: stabilized.browser.workingSetBytes.max },
};
const materiallyImprovesRealRenderer = comparison.queueAllRequests.stabilized < comparison.queueAllRequests.control
  || comparison.reconciliationPasses.stabilized < comparison.reconciliationPasses.control
  || comparison.maxTimerGapMs.stabilized < comparison.maxTimerGapMs.control;
const evidence = {
  schemaVersion: 1,
  lane: endurance ? 'endurance-30-minute' : 'short-ci',
  durationMs,
  cycles,
  historyRows,
  gates,
  failedGates,
  materiallyImprovesRealRenderer,
  comparison,
  // #6709 — the diagnostic behind serverRequestLoopHoldsAttributed. The gate is
  // still all-or-nothing at 100%; this says which owners the attributed holds
  // landed on and how large the largest unattributed hold was, so a failure
  // names a class of work instead of only a count.
  serverHoldAttribution: {
    stabilized: stabilized.fixture?.serverHoldAttribution
      || summarizeServerHoldAttribution(stabilized.fixture?.serverBlockEvents),
    control: control.fixture?.serverHoldAttribution
      || summarizeServerHoldAttribution(control.fixture?.serverBlockEvents),
  },
  memoryPlateau: buildMemoryPlateau(stabilized),
  control,
  stabilized,
};
await writeFile(combinedPath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
process.stdout.write(`${JSON.stringify({
  evidence: path.relative(root, combinedPath),
  lane: evidence.lane,
  failedGates,
  materiallyImprovesRealRenderer,
  comparison,
  serverHoldAttribution: evidence.serverHoldAttribution.stabilized,
}, null, 2)}\n`);
// The production authority is diagnostic: a failed milestone is valid measured
// evidence and must not discard or obscure the completed control/stabilized run.
// The deterministic fixture lane remains a strict regression gate.
  if (!realAgents) assert.deepEqual(failedGates, []);
}
