import { runTrailerArgs } from '../orbit-run-trailer.js';
import { prepareCodexRunRuntime, codexRunEnvironment } from '../codex-run-runtime.js';
import { readProjectDatabaseEnvironment, applyProjectDatabaseEnvironment } from '../project-database-environment.js';
import { VENDOR_DEFAULT_MODEL_IDS } from '../apollo-model-catalog.js';
import { nativeVerificationForRow, nativeVerificationInstructions } from '../native-verification-contract.js';
import { resolvePublicationContract } from '../publication-contract.js';
import { validateFinalLaunchAuthority } from '../queue.js';
import { settleObservedProcessExit } from '../broker-exit-delivery.js';
import toml from '@iarna/toml';
import { readClaudeCredentialObservation, logClaudeCredentialObservation } from '../claude-credential-observation.js';
import { promptRoutingConfig, resolvePromptRoutingPlan } from '../prompt-routing-plan.js';
import { resolveUltracodeLaunch } from '../ultracode-launch.js';
import { resolveOrbitPort } from '../orbit-port.js';
import { isRelayMovedPromptRow } from '../relay-prompt-move.js';
import { buildOrbitCodexEntry } from '../codex-config.js';
import { checkRunnerOrbitMcpConnection } from '../codex-mcp-health.js';
import { prepareRunReport, runReportContract, attachRunReport, heartbeatHookSettings } from '../run-report-runtime.js';
import { createProviderRefusalScanner } from '../provider-launch-failure.js';
import { brokerResumeOwnership, recoveryMetadata } from '../opencode-broker-recovery.js';
import { cleanProviderText, createHarnessFallbackContinuationScanner, createHarnessModelFallbackScanner } from '../provider-usage-block.js';
import { buildCodexInteractiveArgs, dropMcpEnabledOverrides, queuedRuleDiscoveryArgs } from '../agent-cli-spawn.js';
import { ensureCodexLaunchTrust, ensureGrokRegisteredTrust } from '../agent-pretrust.js';
import { classifyRowDispatch } from '../agentless-dispatch.js';
// #7615 — the local-tier pre-launch gate. It runs before any credential
// inspection and before the queue claim, so a refused local row is never
// claimed and never reaches a runner.
import { evaluateLocalTierPreLaunch } from '../local-tier-launch-policy.js';
import {
  LOCAL_TIER_UNAVAILABLE_HOLD_REASON,
  LOCAL_TIER_RETRY_BACKOFF_MS,
  NO_AGENT_AVAILABLE_HOLD_REASON,
  NO_AGENT_RETRY_BACKOFF_MS,
  noAgentAvailableMessage,
} from '../local-model-tier.js';
// Spawn-path extraction (#6103). createApp-bound values are injected once
// through createSpawnClaudeCodeImpl; live mutable runner state stays accessor-backed.
import { createMcpStartupFailureScanner, MCP_STARTUP_FALLBACK_NOTE } from '../mcp-startup-failures.js';
import { GeminiHeadlessOnSubscriptionError, buildAntigravityInteractiveArgs, buildCodewhaleExecArgs, buildCodewhaleTuiArgs, buildCommandCodeArgs, buildGrokArgs, buildMuseArgs, buildOpenCodeArgs } from '../agent-cli-spawn.js';
import { agyModelRowMetadata, resolveAgyModelForLaunch } from '../antigravity-model-resolution.js';
import { composeAgentGitEditorEnv } from '../agent-git-environment.js';
import { resolveGitExcludePath } from '../git-exclude.js';
import { runLaunchWorkerTask, withLaunchWorkerSignal, createLaunchScanCapacityObserver } from '../launch-worker-tasks.js';
const resolveHarnessRoute = input => runLaunchWorkerTask('harness', input);
import {
  DEEPSEEK_API_KEY_VAULT_SERVICE,
  buildCodewhaleSpawnEnv,
  ensurePinnedCodewhaleBinary,
  getCodewhaleVersion,
  mapOrbitModelToCodewhale,
  resolveCodewhaleHome,
  resolveCodewhaleModelOffThread,
  writeCodewhaleReasoningEffort,
  writeManagedCodewhaleConfig,
} from '../codewhale-runner.js';
import {
  adapterAuthority,
  authorityDiagnostics,
  autonomousAuthorityFailure,
  mergeOpenCodeRuntimePermission,
  resolveHarnessAuthority,
} from '../harness-permissions.js';
import {
  detectCodewhaleCli,
  detectCommandCodeCli,
  detectGrokCli,
  detectMuseCli,
  detectOpenCode,
  writeManagedOpenCodeConfig,
} from '../native-harness-runners.js';
import {
  NATIVE_AUTONOMOUS_RUNNERS,
  compatibleNativeRunnersForModel,
  modelValidForRunner,
  preflightNativeHarnessBeforeSlotAsync,
} from '../runner-permission-preflight.js';
import { projectRepositoryBoundary, projectPathInWorktree } from '../project-repository-boundary.js';
import { assignedBranchForRun, resolveLinkedWorktreeGitBoundary, prepareLinkedWorktreeGitPolicy, preflightLinkedWorktreeGitAsync, linkedGitLaunchDecision } from '../linked-worktree-git-boundary.js';
import { recordedCoordinatorSubtaskBranch } from '../coordinator-subtask-settlement.js';
import { jobLifecycleIdempotencyKey, observeJobLifecycleEvent } from '../job-lifecycle-ledger.js';
import { reclaimStaleCleanupPendingSlots } from '../slot-state-leases.js';
import { recoverStaleRunBranchAsync } from '../worktree-run-isolation.js';
import { rowCleanupPending, waitForRowCleanup } from '../row-cleanup-gate.js';
import { promptNumberLabelsHeldWithDb } from '../prompt-number-block-leases.js';
import { plainWorktreeFallbackContext } from '../isolated-fallback-contract.js';
import {
  prepareVerifiedRunnerLaunch,
  registerVerifiedRunnerProcess,
  releaseVerifiedRunnerProcess,
  terminateVerifiedRunnerEntry,
} from '../verified-process-runtime.js';
import { resolveProcessLeaseMaxDurationMs } from '../process-lease-authority.js';
import { PROCESS_IDENTITY_RESULTS } from '../process-identity-authority.js';
import { closeAgentStdinWhenSpawned, observeAgentStdinFault } from './agent-stdin-close.js';
import { establishPtyGrantAuthority } from '../pty-grant-authority.js';
import { PTY_SCAN_COVERAGE_GRACE_MS } from '../pty-scan-coverage.js';
import {
  assertLaunchSpawnEligibility,
  createEventLoopHoldProbe,
  evaluatePreClaimLaunchEligibility,
  LaunchAttemptCancelledError,
} from '../launch-stage-deadline.js';
import { composeQueuedAgentPrompt, composeQueuedAgentPromptWithinBudget } from '../queued-prompt-composer.js';
import { SURFACE_SESSION_CONTEXT, sessionContext as scorecardSessionContext } from '../agent-scorecard/surfaces.js';
import { recordSurfaceEvent as recordScorecardSurfaceEvent } from '../agent-scorecard/usage-sender.js';
import {
  appendDiaryExecutionInstruction,
  resolveDiaryInstructionOptions,
  resolveDiaryQueueOptions,
} from '../diary-registration.js';
import {
  prepareProjectFindingsBriefingForMode,
  selectProjectFindingsBriefingMode,
} from '../project-findings-briefing.js';
import { getProjectFindingsRuntimeNode } from '../project-findings-home-runtime.js';
import { completionProjectionRetryDecision } from '../completion-projection-retry.js';
import { CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE } from '../canonical-dependency-integrity.js';
import { DEPENDENCY_BASELINE_WAIT_CODE, dependencyBaselineBlockerFromError } from '../dependency-baseline-wait.js';
import {
  getProcessTreeAuthority,
  PROCESS_TREE_AUTHORITY_GATE,
  PROCESS_TREE_DEFERRAL_REASON_PREFIX,
  ProcessTreeAssignmentError,
  orbitServiceProcessPids,
} from '../process-tree-authority.js';
import {
  prepareAgentBrowserRuntime,
} from '../agent-browser-runtime.js';
import {
  MODEL_COLUMN_SOURCE_KEY,
  modelColumnSourceRecord,
  operatorModelColumn,
  resolveLaunchModel,
} from '../model-column-authority.js';
import { readOpenCodeOperatorProviderBlock } from '../agent-sessions/runner-model-catalog.js';
import {
  buildClaudeAuthExpiredMidRunTerminalReason,
  createClaudeLiveAuthExpiryObserver,
} from '../claude-live-auth-expiry.js';
// #7628 — one literal for the OpenCode Go provider id, and the provider's fixed
// harness, declared beside each other in the registry.
import { COMMAND_CODE_PROVIDER_ID, OPENCODE_GO_PROVIDER_ID } from '../coding-runner-registry.js';

export async function terminateSpawnedTreeBeforeUnwind({
  child,
  sessionId,
  activeCodeProcesses,
  label,
  killProcessTreeAndWait,
  killProcessTree,
  killSpawnOrphan,
}) {
  let treeTerminated = false;
  try {
    const terminate = typeof killProcessTreeAndWait === 'function'
      ? killProcessTreeAndWait
      : killProcessTree;
    treeTerminated = await terminate?.(child?.pid, child, label) === true;
  } catch { /* the exact-handle fallback below still runs */ }
  if (!treeTerminated) killSpawnOrphan?.(child, { label });
  activeCodeProcesses?.delete?.(sessionId);
  return treeTerminated;
}

/**
 * #7835a — end the exact process tree an UNREGISTERED launch attempt spawned.
 *
 * Root cause of q11608 (#7142): attempt 2111's Codex runner (pid 40096) was
 * spawned and its broker grant was accepted shortly before the project launch
 * deadline released the attempt, before the row was marked running. The
 * unwind paths available after that point either looked the child up in
 * `activeCodeProcesses` (populated only after the owner write-ahead) or
 * SIGTERMed the root pid alone. Neither proves the tree ended: kill-audit.log
 * records no tree kill for it, and the runner's ownership row stayed active
 * until it was later observed gone. The later slot quarantine named node.exe
 * and codex.exe processes; no ancestry snapshot survives to prove that those
 * exact PIDs belonged to the runner.
 *
 * The fix: every pre-registration unwind uses the child HANDLE the launch body
 * holds (`claim.child` — the OS cannot recycle its pid while it is held), ends
 * the whole tree, and closes the run's process-tree job so descendants that
 * outlived their parent die too. Memoized per claim so the deadline, the
 * registration failure and the outer catch share one termination.
 */
export function fenceUnregisteredLaunchChild(claim, {
  label = 'unregistered launch child',
  activeCodeProcesses = null,
  killProcessTreeAndWait = null,
  killProcessTree = null,
  killSpawnOrphan = null,
  log = () => {},
} = {}) {
  if (!claim || claim.spawned === true) return Promise.resolve({ fenced: false, reason: 'registered' });
  if (claim.unregisteredChildFence) return claim.unregisteredChildFence;
  const child = claim.child || null;
  if (!child?.pid) return Promise.resolve({ fenced: false, reason: 'no-child' });
  const fence = (async () => {
    const treeTerminated = await terminateSpawnedTreeBeforeUnwind({
      child,
      sessionId: claim.sessionId || null,
      activeCodeProcesses,
      label,
      killProcessTreeAndWait,
      killProcessTree,
      killSpawnOrphan,
    });
    let jobClosed = false;
    if (typeof claim.closeProcessTreeJob === 'function') {
      try { await claim.closeProcessTreeJob(`unregistered-child-fence:${label}`); jobClosed = true; }
      catch { jobClosed = false; }
    }
    try { log(`[launch-authority] q${claim.rowId || '?'}: unregistered child pid=${child.pid} fenced (${label}) tree_terminated=${treeTerminated} job_closed=${jobClosed}`); }
    catch { /* logging never changes the fence */ }
    return { fenced: true, pid: child.pid, treeTerminated, jobClosed };
  })();
  claim.unregisteredChildFence = fence;
  void fence.then(result => {
    if (!result.treeTerminated && claim.unregisteredChildFence === fence) claim.unregisteredChildFence = null;
  });
  return fence;
}

export function createNativeHarnessPreflightCoordinator({ ttlMs = 5 * 60_000, now = Date.now } = {}) {
  const flights = new Map();
  const passes = new Map();
  return {
    async run(key, task) {
      const cached = passes.get(key);
      if (cached && cached.expiresAt > now()) return { ...cached.result, cacheHit: true };
      if (cached) passes.delete(key);
      if (flights.has(key)) return { ...(await flights.get(key)), singleFlightHit: true };
      const flight = Promise.resolve().then(task);
      flights.set(key, flight);
      try {
        const result = await flight;
        if (result?.ok) {
          // The managed canary directory is removed after verification, so its
          // temporary environment paths must never escape through the cache.
          const { env: _temporaryEnv, ...cacheable } = result;
          passes.set(key, { result: cacheable, expiresAt: now() + ttlMs });
        }
        return result;
      } finally {
        if (flights.get(key) === flight) flights.delete(key);
      }
    },
    clear() {
      flights.clear();
      passes.clear();
    },
  };
}
export function resolveRunContext({
  config,
  log,
  normalizePTYAgentsFlagForSpawn,
  resolve,
  slug,
  validateCwd,
}) {
  const projectConfig = config.projects[slug];
  const runContextGate = classifyLaunchPreflightGate('run-context');
  if (!projectConfig) {
    log(`[project-preflight] ${slug} denied gate=run-context reason=project configuration is missing why-project-wide=${runContextGate.whyProjectWide}`);
    return null;
  }
  if (projectConfig.autoExecute === false) return null;
  const usePTYAgents = normalizePTYAgentsFlagForSpawn(config, log);
  const projectRoot = resolve(projectConfig.path);
  try {
    validateCwd(projectRoot, projectRoot);
  } catch (err) {
    log(`[project-preflight] ${slug} denied gate=run-context reason=${err.message} why-project-wide=${runContextGate.whyProjectWide}`);
    return null;
  }
  return { projectConfig, projectRoot, usePTYAgents };
}

export function buildCommandAndEnv({ prepareAgentCliSpawn, ...spawnSpec }) {
  return prepareAgentCliSpawn(spawnSpec);
}

export function bindRunGitToHeavyOp(runGit, heavyOpLabel) {
  const label = String(heavyOpLabel || '').trim();
  if (typeof runGit !== 'function' || !label) return null;
  return (cwd, args, options = {}) => runGit(cwd, args, {
    ...options,
    allowDuringHeavyOp: label,
  });
}

// #6506 — a harness misconfiguration needs an operator settings edit, so the
// generic 5s row-deferral backoff would re-run the CLI canary (up to 45s each)
// dozens of times per minute for nothing. Back off to a minute per attempt.
export const AGENT_HARNESS_DEFERRAL_RETRY_MS = 60_000;
// #8368 — waiting at dependency-recovery for a compatible slot that is owned
// or being rebuilt is not a launch failure (#8365, tellsafe #259 each went
// launch_failed after three such waits). Same backoff, no retry budget; the
// existing caps still apply to every genuine hard failure.
export const POOL_CAPACITY_WAIT_DEFERRAL = Object.freeze({
  continueToNextRow: false,
  retryDelayMs: 5_000,
  consumeRetryBudget: false,
});

export const LAUNCH_PREFLIGHT_HOLD_LIMIT_MS = 100;
// Isolation checks are mandatory launch gates, but a contended repository must
// fail the selected launch rather than hold the server while a Git child waits.
// The worker-backed callers terminate their child/worker at this budget.
export const LAUNCH_ISOLATION_PHASE_TIMEOUT_MS = 25_000;


function yieldLaunchPreflight() {
  return new Promise(resolve => setImmediate(resolve));
}

// Async filesystem/child-process work releases the loop while it is pending.
// This wrapper additionally yields before and after each launch preflight so no
// chain of synchronous setup continuations can occupy one launch stage beyond
// the 100ms responsiveness budget.
export async function runLaunchPreflightStage(operation, {
  now = Date.now,
  holdLimitMs = LAUNCH_PREFLIGHT_HOLD_LIMIT_MS,
  yieldToEventLoop = yieldLaunchPreflight,
  stage = 'preflight',
  onStageMeasured = null,
  createHoldProbe = createEventLoopHoldProbe,
} = {}) {
  const startedAt = now();
  const holdProbe = createHoldProbe();
  let outcome = 'success';
  try {
    await yieldToEventLoop();
    const result = await operation();
    if (now() - startedAt >= holdLimitMs) await yieldToEventLoop();
    return result;
  } catch (error) {
    outcome = 'failed';
    throw error;
  } finally {
    const durationMs = Math.max(0, Number(now()) - Number(startedAt));
    const eventLoopHoldMs = holdProbe.stop();
    try { onStageMeasured?.({ stage, durationMs, eventLoopHoldMs, outcome }); }
    catch { /* attribution must never break launch preflight */ }
  }
}

export const LAUNCH_PREFLIGHT_GATE_CLASSIFICATIONS = Object.freeze({
  'run-context': Object.freeze({
    scope: 'project-wide',
    whyProjectWide: 'The project configuration or repository path is shared by every queue row.',
  }),
  'repository-quarantine': Object.freeze({ scope: 'row-attributable' }),
  'merge-marker-scan': Object.freeze({ scope: 'row-attributable' }),
  'project-capacity': Object.freeze({
    scope: 'project-wide',
    whyProjectWide: 'The shared project/global execution limit is independent of which row is selected.',
  }),
  'project-scaffold': Object.freeze({
    scope: 'project-wide',
    whyProjectWide: 'The shared project scaffold is required before any row can resolve an execution baseline.',
  }),
  'index-janitor': Object.freeze({
    scope: 'project-wide',
    whyProjectWide: 'The shared repository index is maintained once for the project, not for an individual row.',
  }),
  'held-commits': Object.freeze({ scope: 'row-attributable' }),
  'stranded-work': Object.freeze({ scope: 'row-attributable' }),
  'canonical-ref': Object.freeze({
    scope: 'project-wide',
    whyProjectWide: 'Every isolated row must pin the same readable canonical ref; no row can launch without it.',
  }),
  'claim-context': Object.freeze({ scope: 'row-attributable' }),
  'dependency-provisioning': Object.freeze({ scope: 'row-attributable' }),
  'worktree-capacity': Object.freeze({
    scope: 'project-wide',
    whyProjectWide: 'All isolated rows consume the same bounded worktree and disk capacity.',
  }),
  'stale-row-ownership': Object.freeze({ scope: 'row-attributable' }),
  // #6506 — a harness misconfiguration is recoverable by editing settings and
  // loses nothing, so it records against the row it selected and defers.
  'agent-harness': Object.freeze({ scope: 'row-attributable' }),
  'blast-radius': Object.freeze({ scope: 'row-attributable' }),
  // #7144 — a run that cannot be given OS ownership of its process tree defers
  // rather than launching unmanaged. Row-attributable: the cause is almost
  // always a transient holder start, so the next row is free to try.
  [PROCESS_TREE_AUTHORITY_GATE]: Object.freeze({ scope: 'row-attributable' }),
  'queue-claim': Object.freeze({ scope: 'row-attributable' }),
  'clean-worktree': Object.freeze({ scope: 'row-attributable' }),
  // #7615 — a `complexity: local` row whose own endpoint does not answer is
  // deferred against that row alone: the refusal is about the model server the
  // row asked for, not about the project, and it never substitutes another tier.
  'local-tier-endpoint': Object.freeze({ scope: 'row-attributable' }),
});

export function classifyLaunchPreflightGate(gate) {
  const gateName = String(gate || '').trim();
  const classification = LAUNCH_PREFLIGHT_GATE_CLASSIFICATIONS[gateName];
  if (!classification) throw new Error(`Unclassified launch preflight gate: ${gateName || '(missing name)'}`);
  if (classification.scope === 'project-wide' && !classification.whyProjectWide) {
    throw new Error(`Project-wide launch preflight gate '${gateName}' must name why it cannot be attributed to one row`);
  }
  return classification;
}

function attributedQueueRowId(evidence, fallbackRowId = null) {
  const direct = Number(evidence?.queueRowId ?? evidence?.ownerQueueRowId ?? evidence?.rowId);
  if (Number.isSafeInteger(direct) && direct > 0) return direct;
  const ownerIds = evidence?.ownerQueueRowIds || evidence?.evidence?.ownerQueueRowIds;
  if (Array.isArray(ownerIds)) {
    const ownerId = ownerIds.map(Number).find(value => Number.isSafeInteger(value) && value > 0);
    if (ownerId) return ownerId;
  }
  const classifications = evidence?.classifications;
  if (Array.isArray(classifications)) {
    for (const item of classifications) {
      const nested = attributedQueueRowId(item, null);
      if (nested) return nested;
    }
  }
  const fallback = Number(fallbackRowId);
  return Number.isSafeInteger(fallback) && fallback > 0 ? fallback : null;
}

export function launchPreflightDisposition({ gate, candidateRow, evidence = null, reason = null }) {
  const gateName = String(gate || '').trim();
  const classification = classifyLaunchPreflightGate(gateName);
  const detail = String(reason || evidence?.reason || evidence?.detail || `${gateName} preflight did not pass`);
  const queueRowId = attributedQueueRowId(evidence, candidateRow?.id);
  if (queueRowId) observeJobLifecycleEvent({
    queueRowId, projectSlug: candidateRow?.project,
    eventType: 'runner_preflight',
    idempotencyKey: jobLifecycleIdempotencyKey('preflight-rejected', queueRowId, gateName, detail),
    sourceSubsystem: 'spawn.launch-preflight', reason: 'rejected',
    evidence: { gate: gateName, decision: 'rejected' },
  });
  if (classification.scope === 'project-wide') {
    return {
      scope: classification.scope,
      shouldContinue: false,
      projectDenial: {
        gate: gateName,
        reason: detail,
        whyProjectWide: classification.whyProjectWide,
      },
    };
  }
  return {
    scope: classification.scope,
    shouldContinue: true,
    rowDeferral: {
      gate: gateName,
      queueRowId: attributedQueueRowId(evidence, candidateRow?.id),
      reason: detail,
      code: evidence?.code || null,
      evidence,
    },
  };
}

// #6506 — the pre-claim harness preflight used to resolve its provider from the
// tier tag alone while resolving its model from the queue row's `model` column.
// Those two sources disagree whenever a retry/fallback rewrote the row's model
// (observed: model=gpt-5.6-sol with a tier provider that routes to codewhale),
// so routing selected a runner the model could never run on and the preflight
// then correctly refused it. This applies the same provider-follows-model
// reconciliation the launch path already performs (#3856) BEFORE selecting the
// runner, and validates model/runner compatibility at the point of selection
// using the one authority for it (`modelValidForRunner`).
export function resolveNativeHarnessRoute({
  model = null,
  taggedProvider = null,
  slug = null,
  providerForModelStrict,
  modelBoundProviders,
  resolveProviderFromModel,
  resolveRunnerForProvider,
  nativeRunners = NATIVE_AUTONOMOUS_RUNNERS,
  isModelValidForRunner = modelValidForRunner,
  compatibleRunnersForModel = compatibleNativeRunnersForModel,
}) {
  const modelDerivedProvider = model ? providerForModelStrict(model) : null;
  let provider = taggedProvider || (model ? resolveProviderFromModel(model) : 'anthropic');
  let providerSource = taggedProvider ? 'tier-tag' : (model ? 'model' : 'default');
  if (modelDerivedProvider
      && modelDerivedProvider !== provider
      && (!provider || modelBoundProviders.has(provider))) {
    provider = modelDerivedProvider;
    providerSource = 'model-reconciled';
  }
  let runner = resolveRunnerForProvider(provider, slug);
  const describe = mismatch => ({
    provider, providerSource, runner, model: model || null,
    native: nativeRunners.includes(runner),
    taggedProvider: taggedProvider || null,
    modelDerivedProvider: modelDerivedProvider || null,
    mismatch,
  });
  if (!nativeRunners.includes(runner)) return describe(null);
  if (isModelValidForRunner(runner, model)) return describe(null);
  // Prefer a compatible runner over dispatching into one that cannot accept the
  // model: retry selection from the model's own provider family even when the
  // configured provider was not model-bound (so reconciliation above skipped it).
  if (modelDerivedProvider && modelDerivedProvider !== provider) {
    const recoveredRunner = resolveRunnerForProvider(modelDerivedProvider, slug);
    if (!nativeRunners.includes(recoveredRunner) || isModelValidForRunner(recoveredRunner, model)) {
      provider = modelDerivedProvider;
      providerSource = 'model-recovered';
      runner = recoveredRunner;
      return describe(null);
    }
  }
  const compatible = compatibleRunnersForModel(model, nativeRunners);
  return describe({
    rule: 'model-runner-compatibility',
    reason: `no compatible agent harness is configured for model ${model || '(none resolved)'}: harness ${runner} only accepts its own model family`,
    compatibleRunners: compatible,
  });
}

function isUnreadableCanonicalRef(error) {
  const code = String(error?.code || '').toUpperCase();
  const message = String(error?.message || error || '');
  return code === 'CANONICAL_REF_UNREADABLE'
    || /canonical\s+ref[^\n]*(?:unreadable|cannot be read|could not (?:be )?resolve|not found|unknown revision)/i.test(message);
}

// [orbit-test-anchor: agentless-credential-gate]
/**
 * The pre-spawn provider credential gate (#7064), with the agentless predicate
 * in front of it.
 *
 * ORDERING IS THE POINT. The gate exists to fail an agent-backed run early and
 * clearly on a machine with no provider credential, and it still does exactly
 * that. What it must never do is inspect a credential — or resolve a tier, a
 * model, a provider, a runner, or a harness — for a row that dispatches to a
 * deterministic server-side executor and uses no agent and no model at all.
 *
 * The Qubic themed build (#1258) is such a row. Its own fast-path, ~1500 lines
 * further down this file, carries the comment "MUST run before any
 * model/complexity/provider routing" — but a comment holds no ordering, and
 * this gate landed in front of it, exempting only the release-gate runner and
 * entry_type 'build'. Result: onboarding prompt #1 failed in 0s with
 * "Provider authentication unavailable: ...\.credentials.json (absent)" for
 * every first-run user, because every developer machine has that credential and
 * no developer machine could reproduce it.
 *
 * classifyRowDispatch is therefore the FIRST statement. Nothing above it reads
 * a credential or selects a runner, and there is no path to the routing below
 * that does not pass through it. A new agentless executor is registered in
 * src/agentless-dispatch.js, not by growing the condition here.
 */
export async function resolveLaunchCredentialGate({
  row,
  slug,
  projectRoot,
  projectConfig,
  config,
  releaseGateRunner,
  providerCredentialPreflight,
  isQubicThemeBuild,
  parseOnboardingAction,
  parseContentTagFull,
  parseComplexityLevel,
  resolveValidatedTierModel,
  resolveNativeHarnessRoute: resolveRoute,
  providerForModelStrict,
  modelBoundProviders,
  resolveProviderFromModel,
  resolveRunnerForProvider,
  resolveHarnessRoute: resolveHarness,
  getSecret,
  deepseekVaultService,
}) {
  const dispatch = classifyRowDispatch(row, { isQubicThemeBuild, parseOnboardingAction });
  if (!dispatch.requiresCodingAgent) {
    return { ok: true, skipped: true, executor: dispatch.executor, reason: dispatch.reason, env: null };
  }
  // A release-gate runner carries its own synthetic credential.
  if (releaseGateRunner) {
    return { ok: true, skipped: true, executor: 'release-gate-runner', reason: 'synthetic agent supplies its own credential', env: null };
  }
  if (typeof providerCredentialPreflight !== 'function') {
    return { ok: true, skipped: true, executor: dispatch.executor, reason: 'no credential preflight configured', env: null };
  }

  const settings = projectConfig.settings || {};
  const tiers = settings.complexityTierOverride ? {
    ...config.modelTiers,
    low: { ...config.modelTiers?.low, ...(settings.tierModel_low ? { model: settings.tierModel_low } : {}) },
    medium: { ...config.modelTiers?.medium, ...(settings.tierModel_medium ? { model: settings.tierModel_medium } : {}) },
  } : config.modelTiers;
  const effectiveTiers = tiers;
  const tags = parseContentTagFull(row.content || '', effectiveTiers);
  const complexity = parseComplexityLevel(row.content || '');
  const tier = effectiveTiers?.[complexity] || {};
  // #7571 — the gate must inspect the credential of the model the launch will
  // actually run. `row.model` is an override only when the operator chose it; a
  // tier stamp resolves through CURRENT routing, exactly as the launch does.
  const recoveryRouting = brokerResumeOwnership(row) ? recoveryMetadata(row).runnerConnectionRecovery.routing : null;
  const _operatorColumn = recoveryRouting?.model || operatorModelColumn(row);
  let model = _operatorColumn || tags.model || null;
  let provider = recoveryRouting?.provider || tags.provider;
  if (!_operatorColumn && !tags.modelOverride && complexity) {
    const validated = resolveValidatedTierModel(config, complexity, tier);
    if (validated.allowed) { model = validated.model; provider = validated.provider || provider; }
  }
  const route = resolveRoute({ model, taggedProvider: provider || null, slug,
    providerForModelStrict, modelBoundProviders,
    resolveProviderFromModel, resolveRunnerForProvider });
  let credentialRunner = route.runner;
  const requestedHarness = String(recoveryRouting?.runner || tier.harness || 'automatic').trim().toLowerCase();
  if (requestedHarness !== 'automatic') {
    const selected = await resolveHarness({ requestedHarness,
      fallbackHarness: String(tier.harnessFallback || '').trim().toLowerCase() || null,
      provider: route.provider, model, cwd: projectRoot,
      inspectOptions: { credentialHints: { deepseek: (() => {
        try { return !!getSecret(deepseekVaultService, slug); } catch { return false; }
      })() } },
    });
    // Configuration errors still belong to the existing harness preflight.
    credentialRunner = selected.ok ? selected.harnessId : null;
  }
  const gate = await providerCredentialPreflight(slug, row, {
    runner: credentialRunner, provider: route.provider, model, tierAuthMode: tier.authMode || tags.authMode,
    complexity,
  });
  return {
    ok: gate?.ok !== false,
    // #7935 — the preflight could not get an answer; the caller defers the row.
    retryable: gate?.ok === false && gate?.retryable === true,
    skipped: false,
    executor: dispatch.executor,
    reason: gate?.ok === false ? (gate?.message || null) : null,
    env: gate?.env || null,
    runner: credentialRunner,
    provider: route.provider,
    model,
  };
}
// [/orbit-test-anchor: agentless-credential-gate]

/**
 * #7220 — project-scoped, idempotent launch housekeeping (worktree scaffold
 * reconcile, index janitor, held-commit recovery, stranded-work capture) used
 * to run once per LAUNCH, inside the 180s project launch deadline, for every
 * isolated launch. Under load that alone could consume most of the allowance
 * before any attempt-specific preparation began. The inputs are the project and
 * its root, so concurrent launches for the same project share one run: the
 * second caller awaits the first instead of repeating it.
 *
 * This is not a governor and not a watchdog. It starts no timer, refuses
 * nothing, and owns no state beyond a bounded memo keyed by project. A result
 * that reports work still to do is never cached, so the next launch re-checks.
 */
export const DEFAULT_PROJECT_LAUNCH_HOUSEKEEPING_TTL_MS = 120_000;

const _projectLaunchHousekeeping = new Map();

/** Test seam: drop every memoized project housekeeping run. */
export function resetProjectLaunchHousekeepingCache() {
  _projectLaunchHousekeeping.clear();
}

export async function runSharedProjectLaunchHousekeeping(key, run, {
  ttlMs = DEFAULT_PROJECT_LAUNCH_HOUSEKEEPING_TTL_MS,
  now = () => Date.now(),
  cacheResult = () => true,
} = {}) {
  const cacheKey = String(key || '');
  const boundedTtlMs = Math.max(0, Number(ttlMs) || 0);
  const existing = _projectLaunchHousekeeping.get(cacheKey);
  if (existing) {
    // An in-flight run is always shared, whatever the TTL says.
    if (existing.pending) return { ...(await existing.promise), shared: true };
    if (existing.reusableUntilMs > now()) return { ...existing.value, shared: true };
    _projectLaunchHousekeeping.delete(cacheKey);
  }
  const entry = { pending: true, promise: null, value: null, reusableUntilMs: 0 };
  entry.promise = Promise.resolve().then(run).then((value) => {
    entry.pending = false;
    entry.value = value;
    entry.reusableUntilMs = cacheResult(value) === true ? now() + boundedTtlMs : 0;
    if (entry.reusableUntilMs <= now()) _projectLaunchHousekeeping.delete(cacheKey);
    return value;
  }, (error) => {
    _projectLaunchHousekeeping.delete(cacheKey);
    throw error;
  });
  _projectLaunchHousekeeping.set(cacheKey, entry);
  return { ...(await entry.promise), shared: false };
}

// A prepared context is row-scoped. Keep dequeue's general FIFO scan out of
// this boundary, and await physical residue cleanup after a DB claim rollback.
// Every relaunch source (watchdog, queue-runner, on-exit, queue) reaches this
// claim. It is the one gate: no claim while this row's cleanup or salvage is
// still running, then the existing compare-and-set admits one source.
export async function claimPreparedIsolationRow({ candidateRow, claimOptions, claimById, releaseRolledBackClaim }) {
  if (!candidateRow?.id) return null;
  const rowId = candidateRow.id;
  let rejected = null;
  let cleanupRefused = false;
  const attempt = async (isolationClaimHook) => {
    rejected = null;
    const row = claimById(rowId, {
      ...claimOptions,
      isolationClaimHook,
      // The synchronous queue fallback cannot await physical slot release.
      // Keep that existing fallback here, after rollback cleanup has settled.
      isolationClaimFallbackHook: null,
      onClaimRejected: (selected, result) => { rejected = { row: selected || candidateRow, result }; },
    });
    if (rejected?.result.reason === 'isolation-claim-hook-failed') {
      const cleanup = await releaseRolledBackClaim(rejected.row);
      cleanupRefused = cleanup?.ok === false;
    }
    return row;
  };
  for (;;) {
    await waitForRowCleanup(rowId);
    if (rowCleanupPending(rowId)) continue;
    rejected = null;
    cleanupRefused = false;
    let row = await attempt(claimOptions.isolationClaimHook);
    if (row) return row;
    if (rejected?.result?.reason === 'row-cleanup-in-flight') continue;
    const dependencyBaselineBlocked = rejected?.result?.code === DEPENDENCY_BASELINE_WAIT_CODE;
    if (!cleanupRefused && !dependencyBaselineBlocked
        && rejected?.result.reason === 'isolation-claim-hook-failed'
        && typeof claimOptions.isolationClaimFallbackHook === 'function') {
      claimOptions.onIsolationClaimFallback?.(rejected.row, rejected.result);
      row = await attempt(claimOptions.isolationClaimFallbackHook);
      if (row) return row;
      if (rejected?.result?.reason === 'row-cleanup-in-flight') continue;
    }
    if (!row && rejected) claimOptions.onClaimRejected?.(rejected.row, rejected.result);
    return row;
  }
}

export async function resolveIsolationClaimContext({
  allowDuringHeavyOp = null,
  candidateRow = null,
  captureStrandedWorkBeforeClaim,
  completeHeldCommitsBeforeClaim,
  db,
  log,
  prepareRunClaimContext,
  projectConfig,
  projectRoot,
  reconcileProjectScaffold,
  runGit = null,
  runIndexJanitor,
  preClaimRow = null,
  recordFailure = null,
  setPhase = null,
  slug,
  isolationPhaseTimeoutMs = LAUNCH_ISOLATION_PHASE_TIMEOUT_MS,
  projectHousekeepingTtlMs = DEFAULT_PROJECT_LAUNCH_HOUSEKEEPING_TTL_MS,
  onStageMeasured = null,
}) {
  // Five awaits, four of which log nothing on the happy path. Naming each one
  // is the difference between "the launch is stuck" and "the launch is stuck in
  // the index janitor".
  const phase = typeof setPhase === 'function' ? setPhase : () => {};
  const attributedCandidate = candidateRow || preClaimRow;
  let activeGate = 'project-scaffold';
  const rowConcerns = [];
  try {
    if (brokerResumeOwnership(attributedCandidate)) {
      activeGate = 'claim-context';
      const claimContext = await prepareRunClaimContext({ db, candidateRow: attributedCandidate,
        projectRoot, projectEntry: projectConfig, ...(runGit ? { runGit } : {}) });
      return { shouldContinue: true, claimContext, error: null, rowConcerns };
    }
    classifyLaunchPreflightGate(activeGate);
    phase(`launch:isolation:project-housekeeping:${slug}`);
    // #7220 — one shared run per project instead of one per launch. Every step
    // below is keyed by (project, projectRoot) alone and is idempotent, so N
    // concurrent launches for the same project take the same result.
    const housekeeping = await runSharedProjectLaunchHousekeeping(
      `${slug}::${projectRoot}`,
      async () => {
        const outcome = { gate: 'project-scaffold', error: null, scaffoldedProjectConfig: projectConfig, janitor: null, heldRecovery: null };
        try {
          classifyLaunchPreflightGate(outcome.gate);
          phase(`launch:isolation:scaffold:${slug}`);
          outcome.scaffoldedProjectConfig = reconcileProjectScaffold
            ? await reconcileProjectScaffold({ projectConfig, slug })
            : projectConfig;
          outcome.gate = 'index-janitor';
          classifyLaunchPreflightGate(outcome.gate);
          phase(`launch:isolation:index-janitor:${slug}`);
          outcome.janitor = await runIndexJanitor({
            projectRoot, db, slug, log, allowDuringHeavyOp, timeoutMs: isolationPhaseTimeoutMs,
          });
          if (outcome.janitor?.ran) log(`[index-janitor] completed before claim for ${slug}`);
          outcome.gate = 'held-commits';
          classifyLaunchPreflightGate(outcome.gate);
          phase(`launch:isolation:held-commits:${slug}`);
          outcome.heldRecovery = await completeHeldCommitsBeforeClaim(projectRoot, slug, {
            timeoutMs: isolationPhaseTimeoutMs,
            runGit,
          });
          outcome.gate = 'stranded-work';
          classifyLaunchPreflightGate(outcome.gate);
          phase(`launch:isolation:stranded-work:${slug}`);
          await runLaunchPreflightStage(() => captureStrandedWorkBeforeClaim(projectRoot, slug, {
            timeoutMs: isolationPhaseTimeoutMs,
            runGit,
            candidateRowId: Number(attributedCandidate?.id) || null,
          }), { stage: 'stranded-work', onStageMeasured });
          outcome.gate = null;
        } catch (error) {
          outcome.error = error;
        }
        return outcome;
      },
      {
        ttlMs: projectHousekeepingTtlMs,
        // Never reuse a run that failed or that reported work still to do: the
        // next launch must observe the project for itself.
        cacheResult: outcome => !outcome.error && outcome.heldRecovery?.safeToClaim !== false,
      },
    );
    if (housekeeping.error) {
      activeGate = housekeeping.gate || activeGate;
      throw housekeeping.error;
    }
    const scaffoldedProjectConfig = housekeeping.scaffoldedProjectConfig;
    const heldRecovery = housekeeping.heldRecovery;
    activeGate = 'held-commits';
    if (heldRecovery?.safeToClaim === false) {
      const reason = `${heldRecovery.reason}; ${heldRecovery.parkingLocation ? `recovery=${heldRecovery.parkingLocation}` : 'held work is not safely out of the shared tree'}`;
      log(`[code] ${slug}: held-commit concern found — ${reason}`);
      const disposition = launchPreflightDisposition({
        gate: activeGate,
        candidateRow: attributedCandidate,
        evidence: heldRecovery,
        reason,
      });
      recordFailure?.('held-commits', reason, disposition);
      if (disposition.rowDeferral?.queueRowId === Number(attributedCandidate?.id)) {
        return { ...disposition, claimContext: null, error: null, rowConcerns };
      }
      rowConcerns.push(disposition.rowDeferral);
    }
    // The scaffold, index-janitor, held-commit and stranded-work steps all ran
    // inside the shared project housekeeping above; only the candidate-row
    // specific claim context is per-launch work.
    activeGate = 'claim-context';
    classifyLaunchPreflightGate(activeGate);
    phase(`launch:isolation:prepare-claim:${slug}`);
    const claimContext = await runLaunchPreflightStage(() => prepareRunClaimContext({
      projectRoot,
      projectEntry: scaffoldedProjectConfig,
      db,
      candidateRow: attributedCandidate,
      ...(runGit ? { runGit } : {}),
    }), { stage: 'prepare-claim', onStageMeasured });
    return { shouldContinue: true, claimContext, error: null, rowConcerns };
  } catch (error) {
    log(`[worktree-isolation] ${slug}: claim-context resolution failed — ${error?.message || error}`);
    const gate = activeGate === 'canonical-ref' && isUnreadableCanonicalRef(error)
      ? 'canonical-ref'
      : activeGate === 'claim-context' && isUnreadableCanonicalRef(error)
        ? 'canonical-ref'
        : activeGate;
    const transientAdmissionAbort = String(error?.code || '').toUpperCase() === 'ABORT_ERR'
      || /aborted before boot I\/O admission/i.test(String(error?.message || error || ''));
    // Boot-admission aborts are launcher transport failures, not durable proof
    // that the shared project is unsafe. Attribute them to the selected row so
    // it enters the bounded same-row retry contract instead of remaining plain
    // pending behind a project-wide diagnostic.
    const disposition = transientAdmissionAbort && attributedCandidate?.id
      ? {
          scope: 'row-attributable',
          shouldContinue: true,
          transient: true,
          rowDeferral: {
            gate,
            queueRowId: Number(attributedCandidate.id),
            reason: error?.message || String(error),
            evidence: { code: 'ABORT_ERR' },
            transient: true,
          },
        }
      : launchPreflightDisposition({
          gate,
          candidateRow: attributedCandidate,
          evidence: error,
          reason: error?.message || String(error),
        });
    recordFailure?.(gate, error?.message || String(error), disposition);
    return { ...disposition, claimContext: null, error, rowConcerns };
  }
}

export { plainWorktreeFallbackContext } from '../isolated-fallback-contract.js';

export function selectExecutionRoot({
  antigravityWorktree,
  chainContext,
  chooseExecutionRoot,
  coordinatorOverride,
  isolatedRunWorktree,
  log,
  mergeQueueMetadata,
  projectRoot,
  queueRow,
  rowMetadata,
  sandboxWorktree,
  slug,
}) {
  let executionRoot = chooseExecutionRoot({
    antigravityWorktree,
    sandboxWorktree,
    coordinatorOverride,
    isolatedRunWorktree,
    repositoryAuthority: rowMetadata?.worktreeRunOwnership || null,
    projectRoot,
  });
  if (chainContext?.active && !chainContext.refused && chainContext.worktreePath) {
    executionRoot = chainContext.worktreePath;
    rowMetadata.chainExecution = {
      chainId: chainContext.chainId,
      worktreePath: chainContext.worktreePath,
      branchName: chainContext.branchName,
      chainVersion: chainContext.chainVersion,
    };
    mergeQueueMetadata(queueRow.id, { chainExecution: rowMetadata.chainExecution });
    log(`[chain-workspace] ${slug} q${queueRow.id}: executing in chain ${chainContext.chainId} workspace ${chainContext.worktreePath} (branch ${chainContext.branchName})`);
  }
  return executionRoot;
}

export async function registerSpawnedProcess({
  assertLaunchStageActive,
  child,
  completeLaunchStage,
  launchAttemptId,
  markLaunchRunning,
  markLaunchRunningArgs,
  registerAgentCliProcess,
  getRegistration,
  runLaunchStage,
  setAgentCliRegistered,
  setClaimSpawned,
  LaunchAttemptOwnershipError,
}) {
  const registration = getRegistration();
  await runLaunchStage('process_registration', async () => {
    await Promise.resolve(registerAgentCliProcess(registration));
    setAgentCliRegistered();
    assertLaunchStageActive('process_registration');
    const { queueRowId, ...launchMetadata } = markLaunchRunningArgs;
    const markedRegisteredRunning = markLaunchRunning(queueRowId, {
      ...launchMetadata,
      launchAttemptId,
    });
    if (!markedRegisteredRunning) throw new LaunchAttemptOwnershipError('process_registration');
    observeJobLifecycleEvent({
      queueRowId, projectSlug: registration?.slug, runToken: registration?.runToken,
      attemptId: launchAttemptId,
      eventType: 'runner_preflight', idempotencyKey: `preflight-accepted:${queueRowId}:${launchAttemptId}`,
      sourceSubsystem: 'spawn.process-registration', reason: 'accepted',
      requestedRunner: registration?.requestedRunner, requestedHarness: registration?.requestedHarness,
      resolvedRunner: registration?.runner, resolvedHarness: registration?.harness,
      evidence: { decision: 'accepted' },
    });
    observeJobLifecycleEvent({
      queueRowId, projectSlug: registration?.slug, runToken: registration?.runToken,
      attemptId: launchAttemptId,
      eventType: 'process_registered', idempotencyKey: `process-registered:${queueRowId}:${registration?.sessionId || child?.pid}:${launchAttemptId}`,
      sourceSubsystem: 'spawn.process-registration', processSessionId: registration?.sessionId,
      processPid: registration?.pid ?? child?.pid, processStartedAt: registration?.startedAt,
      requestedRunner: registration?.requestedRunner, requestedHarness: registration?.requestedHarness,
      resolvedRunner: registration?.runner, resolvedHarness: registration?.harness,
    });
  });
  completeLaunchStage();
  if (child?._ptyMode && typeof child._detectPendingQuestionNow === 'function') {
    void child._detectPendingQuestionNow();
  }
  setClaimSpawned();
}

export function wireStreamsAndTimers({ child, childObservation, handlers }) {
  childObservation.activate(handlers);
  try { child.unref(); } catch { /* ignore */ }
}

export function createSpawnClaudeCodeImpl(dependencies) {
  const {
    ANTIGRAVITY_CLAIM_STATES,
    API_EXECUTOR_PROVIDERS,
    CLEAN_WORKTREE_GATE_OUTCOMES,
    CODEX_PTY_STDIN_GRACE_MS,
    DEFAULT_COST_CEILING,
    DESTRUCTIVE_GUARD_STATUS,
    LAMINAR_SIGNAL,
    LaunchAttemptOwnershipError,
    LaunchStageContractError,
    LaunchStageTimeoutError,
    MODEL_BOUND_PROVIDERS,
    NEEDS_INPUT_SENTINEL_RE,
    PROMPT_NUM_RE,
    REPOSITORY_SNAPSHOT_SCHEMA_VERSION,
    StringDecoder,
    TERMINAL_STATES,
    _CODEX_RUN_ANCHOR_PREFIX,
    _ISO_PROVISION_ESCALATE_AFTER,
    _ISO_STATES,
    _SANDBOX_PREAMBLE,
    _addSandboxSessionWarning,
    _agentPtyImpl,
    _blastRadiusDeferredSet,
    _broadcastQueueChanged,
    _captureStrandedWorkBeforeClaim,
    _chainProcessIdentity,
    _chainResolveExecutionContextAsync,
    _clearBlastRadiusDeferred,
    _codexAssistantText,
    _completeHeldCommitsBeforeClaim,
    _consumeParallelGuardOverride,
    _coordSubtaskAppend,
    _describeSessionLockHolder,
    _detectCodexFirstTurn,
    _detectQuotaWall,
    _embedGuidedAppIcon,
    _embedGuidedQubicPieces,
    _confirmClaudeAuthFailure,
    _enterClaudeAuthDown,
    _emitIsolationTelemetry,
    _abandonUnregisteredLaunchClaim,
    _failUnregisteredLaunchClaim,
    _finalizeApiExecutorIsolation,
    _finalizeQueueStatusThroughGitVerdict,
    _findLatestCodexSessionJsonl,
    _flushApiUsagePendingSession,
    _fmtCodexStreamChunk,
    _fmtCoordStreamChunk,
    _guardRetirementDecision,
    _hasBlastRadiusOverlap,
    _isPromptNumberTaken,
    _getTakenPromptLabels,
    _isWaitLoopMeaningfulProgressEvent,
    _retireUnregisteredIsolationOwnership,
    _settleTimedOutLaunchClaim,
    _schedulePromptFleetIntent,
    _isoBindRunOwnerProcessAsync,
    _isoBuildCapacityPauseReason,
    _isoChooseExecutionRoot,
    _isoClassifyProvisioningFailure,
    _isoAssertPoolWorkerRuntimeCompatibility,
    _isoCleanupRunWorktree,
    _isoClearRowProvisioningFailure,
    _isoClearRunOwnerProcess,
    _isoCountAvailableDependencyPoolSlots,
    _isoCountCapWorktrees,
    _isoEvaluateProvisioningFailureStreak,
    _isoGetRunLifecycle,
    _isoIntegrateRun,
    _isoListGuardRetirementTelemetry,
    _isoLinkedDependencyDriftAtExit,
    _isoMakeClaimHook,
    _isoMaxRunWorktreesFor,
    _isoPrepareRunClaimContextAsync,
    _isoReassertPinnedDependencyBaselineAsync,
    _isoProjectCompletionEntry,
    _isoProvisionDependencyPoolAsync,
    _isoProvisionRunDependenciesAsync,
    _isoProvisionRunWorktreeAsync,
    _isoProvisioningFailureStreaks,
    _isoRecordRowProvisioningFailure,
    _isoRecordTelemetry,
    _isoResolveRunProvisioningDecision,
    _releasePostClaimExitOwnership,
    _isoTransitionRunLifecycle,
    _isoWorktreeConfigForProject,
    _latestGitHashOrNull,
    _cheapHeadHash,
    _lowerAgentPriority,
    _markPtyParkedAndScheduleCompletion,
    _markRetryablePoolDispatchBlock,
    _maskCodexSpawnArgs,
    _normalizeQubicThemeContent,
    _observeStructuredLiveness,
    _parallelHoldReason,
    _parseOnboardingAction,
    _parseOnboardingActionPayload,
    _persistLifecycleOwnerWriteAhead,
    _prepareSandboxExecution,
    _reconcileProjectWorktreeScaffoldForProvisioning,
    _queuePausedReasons,
    _quotaProviderKey,
    _readCodexCliVersionAsync,
    _readClaudeCliVersionAsync,
    _recordWaitLoopAssistantText,
    _recoverQueueRowBeforeClaim,
    _refreshRunningRowPromptLogBaselines,
    _registerAgentCliProcess,
    _registerLiveProcessHandle,
    _releaseApiExecutorCliLock,
    _releaseDispatchSlotReservation,
    _requestLiveMonitorTermination,
    _autoContinueLiveUsageFallback,
    _reserveDispatchSlot,
    _resolveCodexSessionJsonlForRun,
    _resolveCommandPathForTraceAsync,
    _resultFilePathForRow,
    _runIndexJanitorAsync,
    _runResultCommitsFromRange,
    _runningRowPromptLogStats,
    _scheduleActiveCodeProcessDeletion,
    _tombstoneActiveCodeProcess,
    _touchRunningRowOutput,
    _touchWaitLoopMeaningfulProgress,
    _tryAcquireApiExecutorCliLock,
    _unlockGuidedQubicWorlds,
    _writeCodeLogIdentity,
    acquireLock,
    activeCodeProcesses,
    antigravityHealthCheck,
    applyAgentPreamble,
    applyAnthropicRoutingToEnv,
    applyCodexCwdGuard,
    applyCodexRoutingToSpawn,
    assertCoordinatorChildLaunchable,
    autoResolveCommitQuarantine,
    basename,
    bindReleaseGatePtyReportFile,
    blockCoordinatorChildLaunch,
    broadcastDeployEvent,
    buildChildEnv,
    buildClaudePrintArgs,
    buildCodexExecArgs,
    buildBoardContextDigest,
    boardsDir,
    memtraceConditionFromConfig,
    buildCommitQuarantinePauseReason,
    buildGhostShipGuardRow,
    buildReleaseGateRunnerEnv,
    captureProxyPort,
    captureOrbitWrittenContent,
    captureTreeSnapshot,
    capturedStatusPorcelainV2,
    parsePorcelainV2Z,
    chokidarWatch,
    classifyRawEnvelope,
    cleanWorktreeGatePublicState,
    cleanupAntigravityWorktree,
    clearQueuePauseState,
    codingLifecycleMode,
    completionPromptNumberFromRow,
    config,
    countRunningQueueSessions,
    createCodexPtyStdinCloser,
    createCoordinatorWithSubtasks,
    createHash,
    createInterface,
    createLaunchStageDeadlineController,
    createObservedLivenessState,
    createPromptLogWriter,
    createReportCaptureWindow,
    createWaitLoopStallState,
    dequeueById,
    dirname,
    emitCodexLiveEvents,
    emitEnvelopePair,
    emitLaminarSignal,
    ensureAgentTrust,
    pretrustCodexHooks,
    ensureAgentsMd,
    evaluateOperatorMessage,
    evaluateCleanWorktreePrecondition,
    execFileResult,
    executeBuildEntry,
    executeLatchedProvenDeadAwaitingInputHandoff,
    executeOllamaLocal,
    executeQubicThemedBuild,
    existsSync,
    extractClaudeAssistantText,
    filterNoiseChunk,
    findIdleNeedsInputSentinel,
    // Alias keeps the established launch-preflight call shape while the server
    // injects only the promise-based filesystem implementation.
    findRepositoryQuarantineAsync: findRepositoryQuarantine = null,
    fireEvent,
    forceCoordinatorPromptComplexityHigh,
    geminiDisabledReason,
    getAntigravityRunClaim,
    getCaptureProxyStatus,
    getDb,
    getGitPreflightRepairGuidance,
    getGoogleCliRunnerSetting,
    getLatestGitCommit,
    getLocalNodeName,
    getModelCostRate,
    getProviderApiKey,
    getQueuedSpawnPayloadByteCeiling,
    getSecret,
    getSivantsNodeId,
    getSpawnEnv,
    getSubtaskByQueueEntryId,
    getUserFacingGitPreflightMessage,
    getEventLoopHealth = null,
    handleProcessExit,
    hasPending,
    hasRunningQueueSession,
    holdQueuedDispatchForManualPause,
    homedir,
    hostname,
    inspectRetryRecoveryWorkAsync = null,
    isAuditBypassQueueRow,
    isFatalSpawnSetupError,
    isGeminiDisabled,
    isIgnoredNeedsInputQuestion,
    isMergeConflictAutoFixRow,
    isProcessAlive,
    isQubicThemeBuild,
    isSanctionedProjectCwd,
    isWriteCapableQueueRow,
    isolatedSmokeRunnerEnabled,
    join,
    killProcessTree,
    killProcessTreeAndWait,
    terminateVerifiedRunner,
    killSpawnOrphan,
    launchCliWithPtyPolicy,
    linkCoordinatorSpawnerAndRetire,
    liveRunOwnershipForQuarantine,
    loadConfig,
    log,
    memtraceProxy,
    mapCodexReasoningEffort,
    markAntigravityClaimRunning,
    markPtyUnavailableRow,
    mkdirSync,
    modelRunnerMismatch,
    nextSuffixLabel,
    normalizeApolloGuidedOnboardingState,
    normalizeClaudeStreamJsonLine,
    normalizePTYAgentsFlagForSpawn,
    normalizePromptLabel,
    noteAntigravityRawPtyBytes,
    observeLivenessSignal,
    orbitSessionBootstrap,
    parseComplexityLevel,
    parseContentTagFull,
    parseCoordinatorPrompt,
    parsePromptNumber,
    peekNextClaimableQueueRow,
    preflightDestructiveGuardAsync,
    preflightResolvedRouting,
    prepareAgentCliSpawn,
    prepareCaptureProxyRoute,
    prepareCoordinatorSubtaskDependencies,
    promptDescriptionFromContent,
    promptLogsDir,
    promptNumberDisplayFromRow,
    promptNumberFromRow,
    providerForModelStrict,
    provisionAntigravityWorktree,
    provisionProtectedRunLaunch,
    provisionRunCommitRecorder,
    publishToCliStream,
    relayPromptStatus = null,
    queueDb,
    queueForceUpdateContent,
    queueGetById,
    queueGetProjectPauseState,
    queueHasRunning,
    queueMarkLaunchFailed,
    queueMarkLaunchNotAccepted,
    queueMarkLaunchRunning,
    queueMarkLaunchStageTimedOut,
    queueMarkNeedsInput,
    queueMergeMetadata,
    queueRecordBrokerReconciliationOutcome,
    queueRecordLaunchDeferral,
    queueRecordOperatorConcern,
    queueClearOperatorConcern,
    queueUpdateStatusRaw,
    queueRecordLaunchStageSuccess,
    queueRecordInvalidatedLaunchStageMeasurement,
    queueRecordLaunchStageTimeoutObservation,
    queueReleaseLaunchClaim,
    queueSetLaunchStage,
    queueSetPreLaunchHold,
    // #7615 — the local-tier refusal parks the row in the waiting lifecycle and
    // schedules its own bounded re-offer through the existing lifecycle recheck.
    queueScheduleLifecycleRecheck,
    queueSetPromptAttemptLaunchSnapshot,
    queueSetPromptLineageStart,
    queueSetPromptLogPath,
    queueSetTerminalReason,
    queueUpdateStatus,
    queueUpdateStatusWithGitEvidence,
    randomUUID,
    readFileSync,
    readRepositorySnapshot,
    realpathSync,
    registerCaptureSession,
    releaseGateRunner,
    releaseLock,
    renumberClaimedPromptInTransaction,
    suffixClaimedPromptInTransaction,
    repositoryOverlapReason,
    repositorySnapshotsDir,
    requiresClaudeCliForEarlyProvider,
    reserveAntigravityRunClaim,
    resolve,
    resolveAnthropicRouting,
    resolveAntigravityCliAsync,
    resolveAuthoritativeLivenessComplexity,
    resolveClaudeCliAsync,
    resolveCleanWorktreeBeforeExecution,
    resolveCodexBinaryAsync,
    resolveCodexExecutionCwd,
    resolveCodexJsEntry,
    resolveCodexRouting,
    resolveCurrentExecutionLimits,
    resolveDeepseekRouting,
    resolveProviderFromModel,
    resolveReleaseGatePtyReportFile,
    resolveRunnerForProvider,
    resolveSystemNodeAsync,
    resolveValidatedTierModel,
    restorePrePullPromptStatus,
    retryPromptNumber,
    revalidateProvenDeadAwaitingInputHandoff,
    rmSync,
    runApiExecutor,
    runGitIndexPreflight,
    runGitPreflightDirtyCheck,
    runPostCompletionAutoPush,
    runIsolatedPrePromptSync,
    saveConfig,
    scanQueueMergeMarkers,
    setCoordinatorBlockedBySubtask,
    setPromptModel,
    setPromptNote,
    setQueuePauseState,
    snapshotFailureEvidence,
    snapshotFailureOutcome,
    spawn,
    spawnAgentCli,
    spawnAgentPtyAsChild,
    spawnClaudeCode,
    startDestructiveGuardHealthMonitor,
    startLaminarAgentSessionObservation,
    stripAgentPtyPromptNoise,
    stripGitOverrideEnv,
    toUserFacingError,
    triggerQAPipeline,
    unregisterCaptureSession,
    updateSubtaskStatus,
    validateAgentSpawnPid,
    validateCoordinatorChildContainment,
    validateCwd,
    writeClaudePtyLaunchCapture,
    writeSnapshotAtomic,
    spawnState,
  } = dependencies;

  // Optional launch-phase stamp. Everything before _enterLaunchStage('claimed')
  // runs outside the launch-stage controller, so a wedge in that window emits no
  // [queue-launch] line and the queue poll can only report "spawn". Stamping the
  // step names it in /health and in the queue-runner watchdog's re-arm line.
  const _globalLaunchPhase = typeof dependencies._setLaunchPhase === 'function'
    ? dependencies._setLaunchPhase
    : () => {};

  // This assertion is deliberately constructor-time. A missing extraction
  // dependency must fail before launch preparation performs repository reads;
  // otherwise each queue/watchdog retry repeats the entire Git preflight only
  // to fail at the dependency-pool compatibility gate.
  if (typeof _isoAssertPoolWorkerRuntimeCompatibility !== 'function') {
    throw new TypeError('createSpawnClaudeCodeImpl requires _isoAssertPoolWorkerRuntimeCompatibility');
  }
  const _nativeHarnessPreflightCoordinator = createNativeHarnessPreflightCoordinator();

return async function _spawnClaudeCodeImpl(slug, source = 'manual', targetRowId = null, claim = {}) {
  const bypassPausedQueue = source === 'queue-bypass';
  const _launchPhase = (label) => {
    _globalLaunchPhase(label);
    claim.markSpawnPhase?.(label);
    try { if (process.connected) process.send?.({ type: 'orbit-launch-progress', phase: label }, () => {}); } catch { /* manager detached */ }
  };
  _launchPhase(`launch:run-context:${slug}`);
  const runContext = resolveRunContext({
    config,
    log,
    normalizePTYAgentsFlagForSpawn,
    resolve,
    slug,
    validateCwd,
  });
  if (!runContext) return;
  const { projectConfig, projectRoot } = runContext;
  let { usePTYAgents } = runContext;
  const _recordPreclaimLaunchHold = ({ stage, durationMs, eventLoopHoldMs, outcome }) => {
    log(`[launch-hold] ${slug}: stage=${stage} max_observed_event_loop_delay_ms=${eventLoopHoldMs.toFixed(3)} duration_ms=${Number(durationMs).toFixed(3)} outcome=${outcome}`);
  };
  await yieldLaunchPreflight();
  const targetRow = targetRowId ? queueGetById(targetRowId) : null;
  const preClaimRow = targetRow || peekNextClaimableQueueRow(slug);
  if (!preClaimRow) {
    log(`[code] ${slug}: no pending prompts in queue — skipping preflight`);
    return;
  }
  const _initialProjectPause = queueGetProjectPauseState(slug);
  if (_initialProjectPause?.paused === true && !bypassPausedQueue) {
    log(`[queue-pause] ${slug}: blocked before launch preparation source=${source}; no Git or harness preflight started`);
    return { deferred: true, projectWide: true, reason: 'project-pause' };
  }
  const _initialFreshRow = queueGetById(preClaimRow.id);
  if (!_initialFreshRow || !['pending', 'queued', 'retrying'].includes(String(_initialFreshRow.status || ''))) {
    log(`[row-preflight] ${slug} q${preClaimRow.id}: stale launch candidate status=${_initialFreshRow?.status || 'missing'}; no preflight started`);
    return { deferred: true, reason: 'stale-launch-candidate' };
  }
  // #1258/#7064 — "does this row require a coding agent at all?" is answered
  // FIRST, by the single predicate in src/agentless-dispatch.js, before any
  // runner selection, credential inspection, or harness routing. The gate below
  // is unchanged for rows that genuinely spawn an agent: those still fail early
  // and clearly on a machine with no provider credential.
  const _launchRowForDispatch = { ...preClaimRow, project: preClaimRow.project || slug };
  const _rowDispatch = classifyRowDispatch(_launchRowForDispatch, {
    isQubicThemeBuild,
    parseOnboardingAction: _parseOnboardingAction,
  });
  const _rowRequiresCodingAgent = _rowDispatch.requiresCodingAgent;
  if (!_rowRequiresCodingAgent) {
    log(`[agentless-dispatch] ${slug} q${preClaimRow.id}: executor=${_rowDispatch.executor} — ${_rowDispatch.reason}; no credential inspection, no runner or harness resolution`);
  }
  // The credential gate runs below, once the row deferral helper exists.
  let _credentialSpawnEnv = null;

  // #7615 — the local tier is probed ONCE, here: before any credential is
  // inspected, before pool preparation, and before the queue claim.
  //
  // Ordering is the whole point. A `complexity: local` row whose server does not
  // answer must be left approved-and-waiting with the address named — not
  // failed, not re-tiered, and above all not handed to a paid runner. Doing this
  // before the claim is what makes "approved-and-waiting" true rather than
  // aspirational: at this point `queueSetPreLaunchHold` still matches the row's
  // `pending` status, so the row moves to `waiting` with its approval intact.
  //
  // `evaluateLocalTierPreLaunch` only calls its continuation when the endpoint
  // answers, so everything below this block — tier validation, provider and
  // runner resolution, the API executor, the CLI agents — is unreachable for a
  // refused row. There is no fallback branch here to get wrong.
  if (preClaimRow?.id) {
    classifyLaunchPreflightGate('local-tier-endpoint');
    // The tier comes from the same config.modelTiers map the launch body reads,
    // so the gate and the launch cannot disagree about which endpoint a row asks
    // for.
    const _localTierOverride = config.modelTiers?.local || null;
    const _localDecision = await evaluateLocalTierPreLaunch({
      row: preClaimRow,
      tierConfig: _localTierOverride,
      onRefused: async ({ message, terminalReason, address }) => {
        const held = queueSetPreLaunchHold(preClaimRow.id, LOCAL_TIER_UNAVAILABLE_HOLD_REASON, message, {
          project: slug,
          queueRowId: preClaimRow.id,
          promptNumber: promptNumberFromRow(preClaimRow),
          address: address || null,
          tier: 'local',
          terminalReason,
        });
        if (typeof queueScheduleLifecycleRecheck === 'function') {
          // Bounded re-offer through the existing lifecycle recheck. Nothing
          // requests the local endpoint until a launch is attempted, at which
          // point exactly one request is made.
          queueScheduleLifecycleRecheck(preClaimRow.id, {
            nextRecheckAt: new Date(Date.now() + LOCAL_TIER_RETRY_BACKOFF_MS).toISOString(),
          });
        }
        log(`[local-tier] ${slug} q${preClaimRow.id}: refused before claim — ${message}`);
        if (held) broadcastDeployEvent({ type: 'queue-updated', project: slug });
      },
    });
    if (_localDecision.refused) {
      return bypassPausedQueue
        ? { deferred: true, reason: LOCAL_TIER_UNAVAILABLE_HOLD_REASON }
        : _spawnClaudeCodeImpl(slug, source, null, claim);
    }
  }
  const allowConflictAutoFix = isMergeConflictAutoFixRow(targetRow);
  const allowAuditBypass = isAuditBypassQueueRow(preClaimRow);

  const parallelMode = config.settings?.parallelMode || 'heuristic';
  classifyLaunchPreflightGate('project-capacity');

  // In 'off' mode: enforce single-threaded per-project (legacy behavior)
  if (parallelMode === 'off') {
    if (hasRunningQueueSession(slug)) {
      log(`[code] ${slug}: session already running (parallel=off), skipping`);
      return;
    }
    if (queueHasRunning(slug)) {
      log(`[code] ${slug}: SQLite has running entry (parallel=off), skipping`);
      return;
    }
  }

  // Respect max parallel sessions per project. #5421 moves the authority into
  // the atomic queue-row compare-and-set below; activeCodeProcesses remains an
  // observational UI/process registry and is never an eligibility oracle.
  const executionLimits = resolveCurrentExecutionLimits();
  const maxParallel = executionLimits.project;
  const _recordLaunchPreparationDiagnostic = (candidate, stage, reason, {
    fallback = false,
    registered = false,
    severity = 'warning',
    action = null,
  } = {}) => {
    const rowId = Number(candidate?.id);
    const stageName = String(stage || 'unknown');
    const detail = String(reason || 'launch preparation stopped without a reason');
    log(`[launch-pre-registration] ${slug} q${Number.isSafeInteger(rowId) ? rowId : '?'} stage=${stageName} reason=${detail}`);
    if (!Number.isSafeInteger(rowId) || rowId <= 0) return null;
    const operatorMessage = evaluateOperatorMessage({
      kind: fallback ? 'pool-worktree-fallback' : 'pre-registration-exit',
      severity,
      whatHappened: fallback
        ? 'The dependency pool could not prepare this launch, so Orbit switched to a plain isolated worktree.'
        : registered
          ? 'The registered in-process launch reached a named terminal handoff.'
        : 'The launch stopped before an agent process was registered.',
      evidenceSummary: `Stage ${stageName}: ${detail}`,
      actionRequired: Boolean(action),
      action: action ? { label: String(action) } : null,
      evidence: { files: [], queueRowId: rowId, stage: stageName, reason: detail },
    });
    const stamp = {
      stage: stageName,
      reason: detail,
      fallback,
      registered,
      operatorMessage: {
        whatHappened: operatorMessage.whatHappened,
        evidenceSummary: operatorMessage.evidenceSummary,
        actionRequired: operatorMessage.actionRequired,
        action: operatorMessage.action,
        severity: operatorMessage.severity,
      },
    };
    try {
      queueMergeMetadata(rowId, fallback
        ? { fallback_reason: detail, fallback_stage: stageName, launchPreparation: stamp }
        : { launchPreparation: stamp });
    } catch (stampError) {
      log(`[launch-pre-registration] ${slug} q${rowId} stage=row-stamp reason=${stampError?.message || stampError}`);
    }
    return stamp;
  };

  const _recordAttributedRowConcern = (rowDeferral, {
    action = 'Inspect the named row-scoped prerequisite before its next retry.',
    severity = 'warning',
    surfaced = true,
  } = {}) => {
    const rowId = Number(rowDeferral?.queueRowId);
    if (!Number.isSafeInteger(rowId) || rowId <= 0) return null;
    const detail = String(rowDeferral.reason || `${rowDeferral.gate} preflight deferred`);
    const operatorMessage = evaluateOperatorMessage({
      kind: 'row-launch-deferral',
      severity,
      whatHappened: `Queue row q${rowId} is deferred by the ${rowDeferral.gate} preflight.`,
      evidenceSummary: detail,
      actionRequired: surfaced,
      action: surfaced ? { label: action } : null,
      evidence: {
        files: [],
        queueRowId: rowId,
        gate: rowDeferral.gate,
        reason: detail,
      },
    });
    queueRecordOperatorConcern(rowId, 'row-launch-deferral', operatorMessage);
    return operatorMessage;
  };

  const _deferLaunchRowAndContinue = async (rowDeferral, options = {}) => {
    const rowId = Number(rowDeferral?.queueRowId);
    const ownerRow = Number.isSafeInteger(rowId) ? queueGetById(rowId) : null;
    const detail = String(rowDeferral?.reason || 'row-scoped launch prerequisite did not pass');
    const dependencyBlocker = dependencyBaselineBlockerFromError(rowDeferral?.evidence, {
      stage: rowDeferral?.gate || 'claim-context',
    });
    const recorded = ownerRow
      ? queueRecordLaunchDeferral(rowId, {
          gate: rowDeferral.gate,
          reason: detail,
          retryDelayMs: options.retryDelayMs || 5_000,
          consumeRetryBudget: dependencyBlocker ? false : options.consumeRetryBudget !== false,
          failureCode: rowDeferral?.code || dependencyBlocker?.code || null,
          terminalReason: rowDeferral?.evidence?.terminalReason || null,
          dependencyBlocker,
        })
      : { ok: false, error: 'attributed row was not found' };
    _recordLaunchPreparationDiagnostic(ownerRow || preClaimRow, rowDeferral.gate, detail,
      recorded.surfaced
        ? { action: 'Retry this same row now, or inspect the named prerequisite before retrying.' }
        : { severity: 'info' });
    if (recorded.surfaced) {
      _recordAttributedRowConcern(rowDeferral, { surfaced: true });
    }
    log(`[row-preflight] ${slug} q${rowId || '?'} gate=${rowDeferral.gate} count=${recorded.count || 0} deferred=${recorded.ok ? 1 : 0} — ${detail}`);
    if (!recorded.ok) {
      _recordAttributedRowConcern(rowDeferral, { surfaced: true });
      if (rowId !== Number(preClaimRow.id)) {
        return { deferred: false, attributedToDifferentRow: true, reason: recorded.error || 'attributed-row-not-claimable' };
      }
      return { deferred: false, reason: recorded.error || 'row-deferral-record-failed' };
    }
    broadcastDeployEvent({ type: 'queue-updated', project: slug, queueRowId: rowId });
    if (rowId !== Number(preClaimRow.id)) {
      return { deferred: true, attributedToDifferentRow: true };
    }
    // #6506 — some causes are row-attributable (the row named the runner it
    // wanted) yet certain to reproduce on every sibling in this poll. Walking on
    // would defer or, before #6506, terminally fail several rows for one
    // operator-fixable cause. Stop the pass instead; the deferral backoff
    // re-offers this row without consuming its neighbours.
    if (options.continueToNextRow === false) {
      log(`[row-preflight] ${slug} q${rowId} gate=${rowDeferral.gate}: cause is not row-specific; ending this poll without touching further rows`);
      return { deferred: true, pollHalted: true, gate: rowDeferral.gate };
    }
    log(`[row-preflight] ${slug} q${rowId}: trying the next claimable row in the same poll`);
    if (bypassPausedQueue) {
      return { deferred: true, pollHalted: true, gate: rowDeferral.gate };
    }
    return _spawnClaudeCodeImpl(slug, source, null, claim);
  };

  // Check the actual child credential path before pool preparation or queue claim.
  // #7935 — placed after _deferLaunchRowAndContinue so an unanswered check can use it.
  {
    const gate = await resolveLaunchCredentialGate({
      row: _launchRowForDispatch,
      slug,
      projectRoot,
      projectConfig,
      config,
      releaseGateRunner,
      providerCredentialPreflight: dependencies.providerCredentialPreflight,
      isQubicThemeBuild,
      parseOnboardingAction: _parseOnboardingAction,
      parseContentTagFull,
      parseComplexityLevel,
      resolveValidatedTierModel,
      resolveNativeHarnessRoute,
      providerForModelStrict,
      modelBoundProviders: MODEL_BOUND_PROVIDERS,
      resolveProviderFromModel,
      resolveRunnerForProvider,
      resolveHarnessRoute,
      getSecret,
      deepseekVaultService: DEEPSEEK_API_KEY_VAULT_SERVICE,
    });
    if (gate.ok === false && gate.retryable) {
      // #7935 — an unanswered credential check is not a verdict. It takes the same
      // bounded pre-claim deferral as an unready harness (queueRecordLaunchDeferral:
      // backoff, retry budget, then launch_failed for manual retry) instead of
      // failing the row as "Provider authentication unavailable".
      const _credentialDisposition = launchPreflightDisposition({
        gate: 'agent-harness',
        candidateRow: preClaimRow,
        evidence: { queueRowId: preClaimRow.id, runner: gate.runner, provider: gate.provider, model: gate.model },
        reason: gate.reason,
      });
      return _deferLaunchRowAndContinue(_credentialDisposition.rowDeferral, { continueToNextRow: false });
    }
    if (gate.ok === false) return { failed: true, reason: 'auth', slotHeld: false };
    _credentialSpawnEnv = gate.env || null;
  }

  classifyLaunchPreflightGate('repository-quarantine');
  const commitQuarantine = await runLaunchPreflightStage(() => (
    typeof findRepositoryQuarantine === 'function'
      ? findRepositoryQuarantine(projectRoot)
      : null
  ), { stage: 'repository_quarantine', onStageMeasured: _recordPreclaimLaunchHold });
  if (commitQuarantine) {
    const quarantineTriage = autoResolveCommitQuarantine({
      project: slug,
      projectPath: projectRoot,
      evidence: commitQuarantine,
      resolveOwnership: (root, quarantine) => liveRunOwnershipForQuarantine(root, quarantine?.classifications || []),
      log,
    });
    if (quarantineTriage.autoResolved) {
      const resolution = quarantineTriage.diagnosticOnly ? 'unsupported quarantine evidence' : 'safe quarantine triage';
      log(`[code] ${slug}: automatically resumed after ${resolution} for ${String(commitQuarantine.commitHash).slice(0, 12)}`);
      return _spawnClaudeCodeImpl(slug, source, targetRowId, claim);
    }
    const preparedPause = buildCommitQuarantinePauseReason({
      state: commitQuarantine.reason,
      headline: commitQuarantine.message,
      commit: commitQuarantine.commitHash,
      rejectedPaths: commitQuarantine.rejectedPaths,
      classifications: commitQuarantine.classifications,
      conflicts: commitQuarantine.conflicts,
      quarantineEvidence: quarantineTriage.evidence || null,
      quarantineVerdict: quarantineTriage.decision || null,
    }, { verifiedCommit: commitQuarantine.commitHash });
    if (!preparedPause.ok && commitQuarantine.reason !== 'SECRET_PATTERN') {
      const operatorMessage = evaluateOperatorMessage({
        kind: 'commit-quarantine-unsubstantiated',
        severity: 'warning',
        whatHappened: 'Orbit found a commit-quarantine marker without supporting destructive-risk evidence.',
        evidenceSummary: `${preparedPause.diagnostic.state}: ${preparedPause.diagnostic.detail}. Dispatch continues.`,
        actionRequired: false,
        evidence: preparedPause.unsubstantiatedReason,
      });
      queueRecordOperatorConcern(preClaimRow.id, 'commit-quarantine-unsubstantiated', operatorMessage);
      log(`[commit-quarantine] ${slug}: proceeding with recorded unsubstantiated marker ${String(commitQuarantine.commitHash).slice(0, 12)} — ${preparedPause.diagnostic.state}: ${preparedPause.diagnostic.detail}`);
    } else {
      const quarantineReason = commitQuarantine.reason === 'SECRET_PATTERN'
        ? `Secret-pattern quarantine ${String(commitQuarantine.commitHash).slice(0, 12)}: ${commitQuarantine.message || 'credential disclosure risk'}`
        : preparedPause.reason?.headline || commitQuarantine.message || 'substantiated commit quarantine';
      const disposition = launchPreflightDisposition({
        gate: 'repository-quarantine',
        candidateRow: preClaimRow,
        evidence: {
          ...commitQuarantine,
          classifications: quarantineTriage.evidence?.classifications || commitQuarantine.classifications,
          queueRowId: quarantineTriage.evidence?.queueRowId || commitQuarantine.queueRowId,
        },
        reason: quarantineReason,
      });
      const deferred = await _deferLaunchRowAndContinue(disposition.rowDeferral);
      if (!deferred?.attributedToDifferentRow) return deferred;
      log(`[commit-quarantine] ${slug}: quarantine attributed to q${disposition.rowDeferral.queueRowId}; continuing q${preClaimRow.id}`);
    }
  }

  classifyLaunchPreflightGate('merge-marker-scan');
  if (!allowConflictAutoFix && !allowAuditBypass) {
    _launchPhase(`launch:pre-claim-marker-scan:${slug}`);
    // This scan runs before the durable claim, so it is not covered by the
    // claimed-row stage controller. Measure it explicitly: the worker-backed
    // scan must remain observable as its own launch hold, not disappear into
    // generic queue-poll pressure.
    const markerScan = await runLaunchPreflightStage(
      () => scanQueueMergeMarkers(slug),
      { stage: 'pre_claim_marker_scan', onStageMeasured: _recordPreclaimLaunchHold },
    );
    if (!markerScan.ok) {
      const disposition = launchPreflightDisposition({
        gate: 'merge-marker-scan',
        candidateRow: preClaimRow,
        evidence: markerScan,
        reason: markerScan.reason || markerScan.error || 'confirmed merge markers require row-scoped resolution',
      });
      return _deferLaunchRowAndContinue(disposition.rowDeferral);
    }
  } else if (allowAuditBypass) {
    log(`[code] ${slug}: allowing audit/read-only prompt #${preClaimRow?.prompt_number || targetRowId || '?'} to run without merge/pull gating`);
  } else {
    log(`[code] ${slug}: allowing merge-conflict auto-fix prompt #${targetRowId} to run while queue is paused`);
  }

  // Worktree isolation Phase 1: resolve the canonical ref + pinned baseline
  // BEFORE the claim, so the claim hook can persist the run-ownership record
  // atomically WITH the claim (design v2). A config/resolution error is held
  // and handled per isolation mode AFTER the claim — never a silent fallback
  // to shared-tree execution, and never a pre-claim guess.
  // 2026-08-06 crash-loop postmortem: a sync fallback was briefly tried
  // here and REVERTED — the launch path bans spawnSync at runtime
  // ("Synchronous subprocess spawnSync (git) is forbidden during queued
  // launch"), so the sync context failed every claim and the resulting
  // quiet (claims failing fast = no launch load) masqueraded as stability.
  // The async wrapper is correct since the execGitInWorker status-shape
  // fix; the native 134/0xC000001D/0xC0000374 child deaths correlate with
  // the PTY layer (q10316: "terminal/PTY component is unavailable"), not
  // the git workers — see the retry-system audit trail.
  _launchPhase(`launch:isolation-claim-context:${slug}`);
  const isolationResolution = await runLaunchPreflightStage(() => resolveIsolationClaimContext({
    allowDuringHeavyOp: claim.heavyOpLabel,
    candidateRow: preClaimRow,
    captureStrandedWorkBeforeClaim: (root, projectSlug, options) => _captureStrandedWorkBeforeClaim(root, projectSlug, options),
    completeHeldCommitsBeforeClaim: (root, projectSlug, options) => _completeHeldCommitsBeforeClaim(root, projectSlug, projectConfig, options),
    db: getDb(),
    log,
    prepareRunClaimContext: _isoPrepareRunClaimContextAsync,
    projectConfig,
    projectRoot,
    reconcileProjectScaffold: _reconcileProjectWorktreeScaffoldForProvisioning,
    runGit: claim.runGit || undefined,
    runIndexJanitor: _runIndexJanitorAsync,
    recordFailure: (stage, reason, disposition) => {
      const transientAdmissionAbort = String(disposition?.rowDeferral?.evidence?.code || '').toUpperCase() === 'ABORT_ERR'
        || /aborted before boot I\/O admission/i.test(String(reason || ''));
      return _recordLaunchPreparationDiagnostic(
        queueGetById(disposition?.rowDeferral?.queueRowId) || preClaimRow,
        stage,
        reason,
        transientAdmissionAbort
          ? { severity: 'info' }
          : { action: 'Inspect the named launch stage and retry the row after correcting that prerequisite.' },
      );
    },
    setPhase: _launchPhase,
    onStageMeasured: _recordPreclaimLaunchHold,
    slug,
  }), { stage: 'isolation_resolution', onStageMeasured: _recordPreclaimLaunchHold });
  for (const rowConcern of isolationResolution.rowConcerns || []) {
    const attributed = await _deferLaunchRowAndContinue(rowConcern);
    if (!attributed?.attributedToDifferentRow) return attributed;
  }
  if (isolationResolution.rowDeferral) {
    return _deferLaunchRowAndContinue(isolationResolution.rowDeferral);
  }
  if (!isolationResolution.shouldContinue) {
    const denial = isolationResolution.projectDenial;
    log(`[project-preflight] ${slug} denied gate=${denial?.gate || 'unknown'} reason=${denial?.reason || 'unknown'} why-project-wide=${denial?.whyProjectWide || 'classification missing'}`);
    return { deferred: true, projectWide: true, reason: denial?.reason || 'project-wide-preflight' };
  }
  let _isolationClaimCtx = isolationResolution.claimContext;
  let _isolationClaimError = isolationResolution.error;
  let _poolRecoveryBlockedReason = null;
  // #8368 — true only when the block is a wait for legitimately busy capacity
  // (every compatible slot owned, or another slot's repair in progress). Such a
  // wait is not a launch failure: it never spends the retry budget.
  let _poolRecoveryWaitsForCapacity = false;
  const _activatePlainWorktreeFallback = (stage, reason, candidate = preClaimRow) => {
    const prior = candidate?.id ? _isoGetRunLifecycle(getDb(), candidate.id) : null;
    const mutation = getDb().prepare(`SELECT slot_id FROM worktree_dependency_pool
      WHERE slug = ? AND repair_token IS NOT NULL LIMIT 1`).get(slug);
    if ((prior && prior.state !== _ISO_STATES.CLEANED) || mutation) {
      _poolRecoveryBlockedReason = `Waiting for the previous isolated attempt or dependency repair to settle. ${String(reason || '')}`.trim();
      _poolRecoveryWaitsForCapacity = Boolean(mutation) && !(prior && prior.state !== _ISO_STATES.CLEANED);
      return false;
    }
    const fallback = plainWorktreeFallbackContext(_isolationClaimCtx, reason, stage);
    if (!fallback) {
      _poolRecoveryBlockedReason = `Orbit is repairing a problem with its project dependencies and will retry automatically. Safe isolated installation is unavailable because no typed provision command is configured. ${String(reason || '')}`.trim();
      return false;
    }
    _isolationClaimCtx = fallback;
    _isolationClaimError = null;
    _recordLaunchPreparationDiagnostic(candidate, stage, reason, { fallback: true, severity: 'info' });
    _emitIsolationTelemetry(_isoRecordTelemetry(getDb(), {
      slug,
      queueRowId: candidate?.id || null,
      eventType: 'pool-plain-worktree-fallback',
      severity: 'warning',
      detail: String(reason || 'dependency-pool preparation failed'),
      metadata: { stage, fallbackDependencyMode: 'install', fallbackMode: 'isolated-install', sharedCanonicalCheckout: false },
    }));
    return true;
  };
  // A launch abandoned before registration — e.g. a pre-pull conflict pause —
  // can leave the row owning a dependency-pool slot. The claim hook rejects
  // re-claims while that ownership exists, and no abandon path runs after a
  // rolled-back claim, so the row would loop forever (gate-test 2026-08-04,
  // book q231). Retire dead ownership for the selected FIFO row before claiming,
  // regardless of whether queue-runner/watchdog supplied an explicit target.
  // Restricted to released statuses: a 'launching' row may have a live owner.
  classifyLaunchPreflightGate('stale-row-ownership');
  if (preClaimRow?.id && _isolationClaimCtx?.enabled && !brokerResumeOwnership(preClaimRow)) {
    try {
      const _staleTarget = queueGetById(preClaimRow.id);
      const _staleStatus = String(_staleTarget?.status || '');
      if (_staleTarget && (_staleStatus === 'pending' || _staleStatus === 'queued' || _staleStatus === 'retrying')) {
        _launchPhase(`launch:recover-row-before-claim:${slug}`);
        const _recovered = await runLaunchPreflightStage(() => _recoverQueueRowBeforeClaim({
          db: getDb(), projectRoot, queueRowId: preClaimRow.id,
          worktreeConfig: _isolationClaimCtx.worktreeConfig,
          runGit: claim.runGit || undefined,
          log, emitTelemetry: _emitIsolationTelemetry,
          slug,
        }), { stage: 'recover-row-before-claim', onStageMeasured: _recordPreclaimLaunchHold });
        if (!_recovered.ok) {
          // BLOCK: reclaiming a still-owned run worktree can delete unintegrated
          // run content, an irreversible loss.
          log(`[worktree-isolation] ${slug} q${preClaimRow.id}: stale ownership cleanup pending — claim deferred`);
          _recordLaunchPreparationDiagnostic(
            preClaimRow,
            'recover-row-before-claim',
            _recovered.reason || _recovered.error || 'stale ownership cleanup pending',
            { action: 'Inspect the quarantined ownership evidence before retrying this row.' },
          );
          const disposition = launchPreflightDisposition({
            gate: 'stale-row-ownership',
            candidateRow: preClaimRow,
            evidence: { ..._recovered, queueRowId: preClaimRow.id },
            reason: _recovered.reason || _recovered.error || 'stale ownership cleanup pending',
          });
          return _deferLaunchRowAndContinue(disposition.rowDeferral, {
            // #8630 — a retry held only by the row's own earlier attempt is
            // not a failed retry; it waits like an unknown owner does.
            consumeRetryBudget: _recovered.ownerIdentity !== PROCESS_IDENTITY_RESULTS.UNKNOWN
              && _recovered.ownLeftover !== true,
          });
        }
      }
    } catch (staleOwnershipErr) {
      log(`[worktree-isolation] ${slug} q${preClaimRow.id}: pre-claim stale-ownership check failed: ${staleOwnershipErr.message}`);
      _recordLaunchPreparationDiagnostic(preClaimRow, 'recover-row-before-claim', staleOwnershipErr.message, {
        action: 'Inspect the stale-ownership recovery failure before the next claim attempt.',
      });
      const disposition = launchPreflightDisposition({
        gate: 'stale-row-ownership',
        candidateRow: preClaimRow,
        evidence: { queueRowId: preClaimRow.id, error: staleOwnershipErr.message },
        reason: staleOwnershipErr.message,
      });
      return _deferLaunchRowAndContinue(disposition.rowDeferral);
    }
  }
  if (_isolationClaimCtx?.enabled) {
    if (_isolationClaimCtx.worktreeConfig?.dependencyMode === 'pool' && !brokerResumeOwnership(preClaimRow)) {
      classifyLaunchPreflightGate('dependency-provisioning');
      let _poolReadyForClaim = true;
      const _poolLimit = _isoMaxRunWorktreesFor(projectConfig);
      const _claimablePoolSlots = () => Number(getDb().prepare(`
        SELECT COUNT(*) AS count
          FROM worktree_dependency_pool
         WHERE slug = ? AND state = 'available' AND slot_id <= ?
      `).get(slug, _poolLimit)?.count || 0);
      try {
        _isoAssertPoolWorkerRuntimeCompatibility(_isolationClaimCtx.worktreeConfig);
      } catch (runtimeError) {
        const classified = _isoClassifyProvisioningFailure('required', runtimeError);
        _emitIsolationTelemetry(_isoRecordTelemetry(getDb(), {
          slug, eventType: 'provisioning-failure', severity: 'error', detail: classified.detail,
          metadata: { dependencyMode: 'pool', stage: 'pool-runtime-compatibility', prerequisite: 'native-runtime-compatibility' },
        }));
        _poolReadyForClaim = false;
        _activatePlainWorktreeFallback('pool-runtime-compatibility', classified.detail);
      }
      if (_poolReadyForClaim) try {
          _launchPhase(`launch:pool-provision:${slug}`);
          const _poolProvisioning = _isoProvisionDependencyPoolAsync({
            db: getDb(), slug, projectRoot, queueRowId: preClaimRow?.id,
            dbPath: queueDb,
            baselineCommit: _isolationClaimCtx.baselineCommit,
            worktreeConfig: _isolationClaimCtx.worktreeConfig,
          });
          await _poolProvisioning;
        } catch (poolError) {
          if (poolError?.code === CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE || poolError?.code === 'POOL_OWNERSHIP_PENDING') {
            _poolReadyForClaim = false;
            _poolRecoveryBlockedReason = poolError.message;
          } else {
            const classified = _isoClassifyProvisioningFailure('required', poolError);
            const _streak = _isoEvaluateProvisioningFailureStreak(
              _isoProvisioningFailureStreaks.get(slug),
              { escalateAfter: _ISO_PROVISION_ESCALATE_AFTER },
            );
            _isoProvisioningFailureStreaks.set(slug, _streak);

            _emitIsolationTelemetry(_isoRecordTelemetry(getDb(), {
              slug, eventType: 'provisioning-failure', severity: 'error', detail: classified.detail,
              metadata: { dependencyMode: 'pool', stage: 'pool-warmup', consecutiveFailures: _streak.count },
            }));

            if (_streak.justEscalated) {
              const escalationHeadline = `Worktree dependency-pool provisioning has failed ${_streak.count} consecutive times. The slot pool is quarantined for reconciliation; launches continue in plain isolated worktrees.`;
              _emitIsolationTelemetry(_isoRecordTelemetry(getDb(), {
                slug, eventType: 'provisioning-quarantine-escalated', severity: 'error',
                detail: `${escalationHeadline} Last error: ${classified.detail}`,
                metadata: { consecutiveFailures: _streak.count },
              }));
              log(`[worktree-isolation] ${slug}: ESCALATION — ${escalationHeadline} Last error: ${classified.detail}`);
            }
            _poolReadyForClaim = false;
            _activatePlainWorktreeFallback('pool-warmup', classified.detail);
          }
      }
      // Provisioning succeeded — clear any failure streak.
      if (_poolReadyForClaim && _isoProvisioningFailureStreaks.has(slug)) {
        const _cleared = _isoProvisioningFailureStreaks.get(slug);
        _isoProvisioningFailureStreaks.delete(slug);
        if (_cleared?.escalated) {
          _emitIsolationTelemetry(_isoRecordTelemetry(getDb(), {
            slug, eventType: 'provisioning-quarantine-cleared', severity: 'info',
            detail: `Dependency-pool provisioning recovered after ${_cleared.count} consecutive failures.`,
            metadata: { consecutiveFailures: _cleared.count },
          }));
          log(`[worktree-isolation] ${slug}: provisioning recovered after ${_cleared.count} consecutive failures`);
        }
      }
      if (_poolReadyForClaim) {
        const _reclaim = () => reclaimStaleCleanupPendingSlots(getDb(), {
            slug,
            projectRoot,
            runGit: claim.runGit || undefined,
            log,
          });
        try {
          if (_claimablePoolSlots() > 0) {
            const _cleanup = setTimeout(() => {
              void _reclaim().catch(reclaimErr => {
                log(`[worktree-isolation] ${slug}: background stale cleanup-pending reclaim failed: ${reclaimErr?.message || reclaimErr}`);
              });
            }, 0);
            _cleanup.unref?.();
          } else {
            await _reclaim();
          }
        } catch (reclaimErr) {
          log(`[worktree-isolation] ${slug}: stale cleanup-pending reclaim failed: ${reclaimErr?.message || reclaimErr}`);
        }
      }
      if (_poolReadyForClaim && _claimablePoolSlots() === 0) {
        const _exhaustedSlots = getDb().prepare(`SELECT slot_id, state, owner_queue_row_id, owner_pid
          FROM worktree_dependency_pool WHERE slug = ? ORDER BY slot_id`).all(slug);
        const _slotTable = _exhaustedSlots
          .map(slot => `slot ${slot.slot_id}=q${slot.owner_queue_row_id ?? 'none'} state=${slot.state} pid=${slot.owner_pid ?? 'NULL'}`)
          .join('; ');
        _poolReadyForClaim = false;
        _poolRecoveryBlockedReason = `No compatible dependency-pool slot is available. Waiting for existing ownership or repair to settle. ${_slotTable || 'No slot rows were readable.'}`;
        _poolRecoveryWaitsForCapacity = true;
      }
    }
    // Disk-cap gate (spec: cap counts provisioning/running/finalizing/conflict/
    // cleanup-pending). Exhausted slots pause NEW isolated runs visibly.
    const _isoMaxWorktrees = _isoMaxRunWorktreesFor(projectConfig);
    classifyLaunchPreflightGate('worktree-capacity');
    const _isoCapCount = _isoCountCapWorktrees(getDb(), slug);
    const _currentPauseReason = _queuePausedReasons.get(slug)
      || queueGetProjectPauseState(slug).reason;
    if (_isoCapCount >= _isoMaxWorktrees && !brokerResumeOwnership(preClaimRow)) {
      if (_isolationClaimCtx.fallbackReason) {
        log(`[worktree-isolation] ${slug}: plain-worktree CLI-floor fallback bypassed stale isolation capacity (${_isoCapCount}/${_isoMaxWorktrees}); reason=${_isolationClaimCtx.fallbackReason}`);
      } else {
        const reason = `Run-worktree capacity exhausted (${_isoCapCount}/${_isoMaxWorktrees}).`;
        const classification = classifyLaunchPreflightGate('worktree-capacity');
        setQueuePauseState(slug, _isoBuildCapacityPauseReason({ slug, capCount: _isoCapCount, maxWorktrees: _isoMaxWorktrees }), broadcastDeployEvent);
        log(`[project-preflight] ${slug} denied gate=worktree-capacity reason=${reason} why-project-wide=${classification.whyProjectWide}`);
        _recordLaunchPreparationDiagnostic(preClaimRow, 'worktree-capacity', reason, {
          action: 'Inspect cleanup-pending run worktrees before retrying this row.',
        });
        return;
      }
    }
    if (_currentPauseReason && typeof _currentPauseReason === 'object' && _currentPauseReason.type === 'worktree-capacity') {
      clearQueuePauseState(slug);
    }
  }
  if (_poolRecoveryBlockedReason) {
    return _deferLaunchRowAndContinue({
      gate: 'dependency-recovery',
      queueRowId: preClaimRow.id,
      reason: _poolRecoveryBlockedReason,
      transient: true,
    }, _poolRecoveryWaitsForCapacity ? POOL_CAPACITY_WAIT_DEFERRAL : { continueToNextRow: false, retryDelayMs: 5_000 });
  }
  const _isolationClaimHook = _isolationClaimCtx?.enabled
    ? _isoMakeClaimHook({
        slug,
        projectRoot,
        repositoryAuthority: _isolationClaimCtx.repositoryAuthority,
        canonicalRef: _isolationClaimCtx.canonicalRef,
        baselineCommit: _isolationClaimCtx.baselineCommit,
        expectedQueueRowId: _isolationClaimCtx.queueRowId,
        dependencyCommits: _isolationClaimCtx.dependencyCommits,
        dependencyMode: _isolationClaimCtx.worktreeConfig?.dependencyMode || 'none',
        poolSlotLimit: _isoMaxRunWorktreesFor(projectConfig),
      })
    : null;
  const _isolationClaimFallbackHook = _isolationClaimCtx?.enabled
      && _isolationClaimCtx.worktreeConfig?.dependencyMode === 'pool'
    ? _isoMakeClaimHook({
        slug,
        projectRoot,
        repositoryAuthority: _isolationClaimCtx.repositoryAuthority,
        canonicalRef: _isolationClaimCtx.canonicalRef,
        baselineCommit: _isolationClaimCtx.baselineCommit,
        expectedQueueRowId: _isolationClaimCtx.queueRowId,
        dependencyCommits: _isolationClaimCtx.dependencyCommits,
        dependencyMode: 'install',
        poolSlotLimit: _isoMaxRunWorktreesFor(projectConfig),
      })
    : null;

  let _verifiedHarnessPreflight = null;
  // #6449 — native harness authority is verified before the queue claim, the
  // dependency-pool ownership hook, and the project-capacity reservation. A
  // denied/missing runner therefore cannot consume a project or worktree slot.
  // The agentless predicate gates this the same way it gates the credential
  // preflight above: a deterministic executor selects no harness, so it must
  // never be routed to one (this gate's own exemption was also entry_type
  // 'build' only, and would have become the next blocker).
  if (preClaimRow?.id && _rowRequiresCodingAgent) {
    const _preflightProjectSettings = config.projects?.[slug]?.settings || {};
    const _preflightTiers = _preflightProjectSettings.complexityTierOverride
      ? {
          low: { ...(config.modelTiers?.low || {}), ...(_preflightProjectSettings.tierModel_low ? { model: _preflightProjectSettings.tierModel_low } : {}) },
          medium: { ...(config.modelTiers?.medium || {}), ...(_preflightProjectSettings.tierModel_medium ? { model: _preflightProjectSettings.tierModel_medium } : {}) },
          high: { ...(config.modelTiers?.high || {}) },
          ludicrous: { ...(config.modelTiers?.ludicrous || {}) },
        }
      : config.modelTiers;
    const _preflightTags = parseContentTagFull(preClaimRow.content || '', _preflightTiers);
    // #7571 — verify the harness the launch will actually use: the same column
    // authority as the launch path, so a stale tier stamp cannot veto (or
    // wrongly admit) a row whose current routing resolves elsewhere.
    const _preflightModel = brokerResumeOwnership(preClaimRow)
      ? recoveryMetadata(preClaimRow).runnerConnectionRecovery.routing.model
      : operatorModelColumn(preClaimRow) || _preflightTags.model || null;
    classifyLaunchPreflightGate('agent-harness');
    const _preflightRoute = resolveNativeHarnessRoute({
      model: _preflightModel,
      taggedProvider: _preflightTags.provider || null,
      slug,
      providerForModelStrict,
      modelBoundProviders: MODEL_BOUND_PROVIDERS,
      resolveProviderFromModel,
      resolveRunnerForProvider,
    });
    const _preflightProvider = _preflightRoute.provider;
    const _preflightRunner = _preflightRoute.runner;
    if (_preflightRoute.providerSource === 'model-reconciled' || _preflightRoute.providerSource === 'model-recovered') {
      log(`[runner-preflight] ${slug} q${preClaimRow.id}: provider/model reconciliation — model ${_preflightModel} implies provider ${_preflightRoute.modelDerivedProvider}, overriding tier provider ${_preflightRoute.taggedProvider || 'none'} (runner=${_preflightRunner})`);
    }
    if (_preflightRoute.mismatch) {
      // The routing itself is unusable, so the canary is never run: naming the
      // rule here is what distinguishes "your harness is misconfigured" from
      // "your model cannot reach any configured harness".
      const _routeReason = `Agent Harness routing cannot dispatch this row: ${_preflightRoute.mismatch.reason}. `
        + `${_preflightRoute.mismatch.compatibleRunners.length
          ? `Compatible harnesses for this model: ${_preflightRoute.mismatch.compatibleRunners.join(', ')}.`
          : 'No native harness accepts this model family.'} `
        + `Blocking rule: ${_preflightRoute.mismatch.rule}. Fix the model or harness in Settings → Model Tiers & Agents → Agent Harness. Orbit retries this row automatically while attempts remain; after the retry limit, it pauses for manual retry.`;
      log(`[runner-preflight] ${slug} q${preClaimRow.id}: routing deferral before claim; slotHeld=0 rowFailed=0 — ${_routeReason}`);
      const _routeDisposition = launchPreflightDisposition({
        gate: 'agent-harness',
        candidateRow: preClaimRow,
        evidence: {
          queueRowId: preClaimRow.id,
          runner: _preflightRunner,
          provider: _preflightProvider,
          model: _preflightModel,
          blockingRule: _preflightRoute.mismatch.rule,
        },
        reason: _routeReason,
      });
      try {
        queueMergeMetadata(preClaimRow.id, { agentHarness: {
          requestedPermissionPosture: null,
          effectiveHarnessPosture: null,
          executionBoundary: null,
          runner: _preflightRunner,
          resolvedProvider: _preflightProvider,
          resolvedModel: _preflightModel,
          preflightResult: 'routing-deferred',
          blockingRuleSource: _preflightRoute.mismatch.rule,
          compatibleRunners: _preflightRoute.mismatch.compatibleRunners,
        } });
      } catch { /* the deferral record and log remain authoritative */ }
      return _deferLaunchRowAndContinue(_routeDisposition.rowDeferral, {
        continueToNextRow: false,
        retryDelayMs: AGENT_HARNESS_DEFERRAL_RETRY_MS,
      });
    }
    if (NATIVE_AUTONOMOUS_RUNNERS.includes(_preflightRunner)) {
      // The canary provisions its own ephemeral throwaway directory per probe
      // (see createEphemeralCanaryHome). It draws no dependency-pool inventory,
      // so `dependencyMode: 'none'` projects can launch native runners and the
      // canary cannot lose a slot race against a real run.
      const _preflightEnv = { ...process.env };
      let _preflightAuthAvailable;
      if (_preflightRunner === 'codewhale') {
        const key = (() => { try { return getSecret(DEEPSEEK_API_KEY_VAULT_SERVICE, slug) || null; } catch { return null; } })();
        if (key) _preflightEnv.DEEPSEEK_API_KEY = key;
        _preflightAuthAvailable = Boolean(key);
      } else if (_preflightRunner === 'grok') {
        const key = (() => { try { return getSecret('xai', slug) || getSecret('grok', slug) || null; } catch { return null; } })();
        if (key) _preflightEnv.XAI_API_KEY = key;
        _preflightAuthAvailable = Boolean(key || process.env.XAI_API_KEY);
      }
      const _freshHarnessRow = queueGetById(preClaimRow.id);
      const _freshPauseState = queueGetProjectPauseState(slug);
      if ((_freshPauseState?.paused === true && !bypassPausedQueue)
        || !_freshHarnessRow
        || !['pending', 'queued', 'retrying'].includes(String(_freshHarnessRow.status || ''))) {
        log(`[runner-preflight] ${slug} q${preClaimRow.id}: skipped stale candidate status=${_freshHarnessRow?.status || 'missing'} paused=${_freshPauseState?.paused === true ? 1 : 0}; slotHeld=0`);
        return { deferred: true, reason: _freshPauseState?.paused === true ? 'project-pause' : 'stale-launch-candidate' };
      }
      const _preflightConfig = loadConfig();
      const _preflightCacheKey = JSON.stringify([
        slug,
        _preflightRunner,
        _preflightModel,
        _preflightConfig.projects?.[slug]?.path || null,
        _preflightConfig.settings?.agentHarnessPermissionSchemaVersion || null,
        _preflightConfig.settings?.agentHarnesses?.[_preflightRunner] || null,
        _preflightConfig.projects?.[slug]?.settings?.agentHarnesses?.[_preflightRunner] || null,
      ]);
      log(`[runner-preflight] ${slug} q${preClaimRow.id}: async verification start runner=${_preflightRunner}; slotHeld=0`);
      const _harnessPreflight = await runLaunchPreflightStage(() => _nativeHarnessPreflightCoordinator.run(_preflightCacheKey, () => preflightNativeHarnessBeforeSlotAsync({
        runner: _preflightRunner,
        config: _preflightConfig,
        projectSlug: slug,
        projectRoot: _preflightConfig.projects?.[slug]?.path || null,
        model: _preflightModel,
        env: _preflightEnv,
        explicitAuthAvailable: _preflightAuthAvailable,
      })), { stage: 'harness_preflight', onStageMeasured: _recordPreclaimLaunchHold });
      try { queueMergeMetadata(preClaimRow.id, { agentHarness: _harnessPreflight.diagnostics || {
        requestedPermissionPosture: _harnessPreflight.requested?.requestedPosture || null,
        effectiveHarnessPosture: null,
        executionBoundary: _harnessPreflight.requested?.executionBoundary || null,
        runner: _preflightRunner,
        preflightResult: _harnessPreflight.status || 'configuration-failure',
        desktopDetected: _harnessPreflight.detection?.desktopDetected === true,
        cliDetected: _harnessPreflight.detection?.cliDetected === true,
        executablePath: _harnessPreflight.detection?.executablePath || null,
        version: _harnessPreflight.detection?.version || null,
        blockingRuleSource: _harnessPreflight.reason || null,
      } }); } catch { /* the terminal status and log remain authoritative */ }
      if (!_harnessPreflight.ok) {
        if (_harnessPreflight.status === 'needs_input' && _harnessPreflight.needsInput?.question) {
          const _canaryQuestion = _harnessPreflight.needsInput.question;
          log(`[runner-preflight] ${slug} q${preClaimRow.id}: permission canary needs operator input; slotHeld=0 rowFailed=0 — ${_canaryQuestion.slice(0, 200)}`);
          queueMarkNeedsInput(preClaimRow.id, _canaryQuestion, _harnessPreflight.canary?.output || _canaryQuestion);
          if (_preflightRunner === 'grok') {
            queueMergeMetadata(preClaimRow.id, { grokTrust: {
              state: 'setup-required', path: _preflightConfig.projects?.[slug]?.path || null,
              reason: _harnessPreflight.reason, retryPolicy: 'operator-only',
            } });
          }
          broadcastDeployEvent({ type: 'needs-input', project: slug, queueRowId: preClaimRow.id, question: _canaryQuestion, source: 'harness-preflight' });
          broadcastDeployEvent({ type: 'queue-update', project: slug });
          broadcastDeployEvent({ type: 'pipeline-refresh', project: slug });
          broadcastDeployEvent({ type: 'queue-updated', project: slug });
          broadcastDeployEvent({ type: 'apollo-taskbar', duration: 15000 });
          return { deferred: true, reason: 'agent-harness-canary-needs-input' };
        }
        // #6506 — this used to write a terminal status and then recurse into the
        // next candidate, so ONE operator-fixable harness misconfiguration burned
        // several prompt numbers per poll (19 of 42 non-shipped rows over two
        // days were the same ~6 tasks re-queued). A harness misconfiguration
        // loses nothing and is fixed by editing settings, so per the locked
        // "gates record, they do not block" principle it now defers the row and
        // leaves it runnable, and it does not walk on to further rows.
        const _blockingRule = _harnessPreflight.diagnostics?.blockingRuleSource
          || _harnessPreflight.reason
          || 'unnamed harness rule';
        const _retryAdvice = 'Orbit retries this row automatically while attempts remain; after the retry limit, it pauses for manual retry.';
        const _preflightReason = _harnessPreflight.canary?.timedOut
          ? `Agent Harness ${_preflightRunner} permission canary could not finish: ${_harnessPreflight.reason} ${_retryAdvice}`
          : `Agent Harness ${_preflightRunner} is not usable for this row yet: ${_harnessPreflight.reason} `
            + `Blocking rule: ${_blockingRule}. `
            + `Fix it in Settings → Model Tiers & Agents → Agent Harness → ${_preflightRunner}. ${_retryAdvice}`;
        log(`[runner-preflight] ${slug} q${preClaimRow.id}: deferred before claim; slotHeld=0 rowFailed=0 — ${_preflightReason}`);
        const _harnessDisposition = launchPreflightDisposition({
          gate: 'agent-harness',
          candidateRow: preClaimRow,
          evidence: {
            queueRowId: preClaimRow.id,
            runner: _preflightRunner,
            provider: _preflightProvider,
            model: _preflightModel,
            blockingRule: _blockingRule,
            preflightStatus: _harnessPreflight.status || 'configuration-failure',
          },
          reason: _preflightReason,
        });
        return _deferLaunchRowAndContinue(_harnessDisposition.rowDeferral, {
          continueToNextRow: false,
          retryDelayMs: AGENT_HARNESS_DEFERRAL_RETRY_MS,
        });
      }
      _verifiedHarnessPreflight = _harnessPreflight;
      log(`[runner-preflight] ${slug} q${preClaimRow.id}: PASS runner=${_preflightRunner} posture=${_harnessPreflight.diagnostics.effectiveHarnessPosture} boundary=${_harnessPreflight.diagnostics.executionBoundary} slotHeld=0`);
    }
  }
  // This is the normal path: decide the overlap before claiming the queue row,
  // so the isolation hook cannot consume a dependency-pool slot for a prompt
  // that will immediately be parked.  The later post-claim guard remains for
  // races with a newly-started sibling.
  classifyLaunchPreflightGate('blast-radius');
  if (preClaimRow?.id) {
    _launchPhase(`launch:blast-radius-preflight:${slug}`);
    const preClaimOverlap = await _hasBlastRadiusOverlap(preClaimRow.id, slug);
    if (preClaimOverlap?.blocked) {
      // BLOCK: an explicit hard lock identifies a live writer on the same file;
      // concurrent mutation can irreversibly overwrite either writer's work.
      const holdReason = _parallelHoldReason(preClaimOverlap);
      const message = String(preClaimOverlap.reason || 'Waiting: another running prompt is editing the same file right now.');
      const disposition = launchPreflightDisposition({
        gate: 'blast-radius',
        candidateRow: preClaimRow,
        evidence: { ...preClaimOverlap, queueRowId: preClaimRow.id },
        reason: message,
      });
      const recorded = queueRecordLaunchDeferral(preClaimRow.id, {
        gate: disposition.rowDeferral.gate,
        reason: disposition.rowDeferral.reason,
      });
      const held = queueSetPreLaunchHold(preClaimRow.id, holdReason, message, {
        project: slug,
        queueRowId: preClaimRow.id,
        promptNumber: promptNumberFromRow(preClaimRow),
      });
      log(`[parallel-conflict-guard] ${slug}: q${preClaimRow.id} blocked before claim reason=${holdReason}; slotHeld=0 slotReleased=0 — ${message}`);
      if (held) broadcastDeployEvent({ type: 'queue-updated', project: slug });
      if (recorded.surfaced) _recordAttributedRowConcern(disposition.rowDeferral, { surfaced: true });
      log(`[row-preflight] ${slug} q${preClaimRow.id}: blast-radius hold recorded; trying next claimable row in the same poll`);
      return bypassPausedQueue
        ? { deferred: true, reason: holdReason }
        : _spawnClaudeCodeImpl(slug, source, null, claim);
    }
  }
  // Atomically claim pending prompt from queue (specific ID or FIFO), including
  // manual pause plus project/global cap predicates in the SAME SQLite write.
  // source is preserved so blocked-claim logs identify queue-runner, on-exit,
  // watchdog, retry, relay, fallback, coordinator, or authentication recovery.
  const revalidateClaimedPromptNumber = (claimedRow, db) => {
    // A retry is another launch generation of the same durable prompt, not a
    // new prompt competing for a number. Its prior completion entry is history
    // owned by this row and must not force a suffix or renumber.
    if (Number(claimedRow?.retries || 0) > 0) return null;
    // #7838 — a prompt moved here from another node carries the number the
    // primary issued; the receiving queue refused it at insert time if a local
    // row owned that number. Suffixing it now would give it a second number.
    if (isRelayMovedPromptRow(claimedRow)) return null;
    const number = claimedRow?.prompt_number || parsePromptNumber(claimedRow?.content);
    const collision = number && _isPromptNumberTaken(slug, number, { excludePromptId: claimedRow.id });
    if (!collision) return null;
    const baseNumber = String(parseInt(number, 10));
    // nextSuffixLabel remains the single suffix allocator.  Its input is a
    // compact synthetic completion-log view of every cached claim source,
    // including completion history, queue labels, and bounded git-tag history,
    // plus the ledger's labels: the relabel records its label there (#7934) and
    // refuses one already held.
    const evidenceLabels = [
      ..._getTakenPromptLabels(slug, { excludePromptId: claimedRow.id }),
      ...promptNumberLabelsHeldWithDb(db, claimedRow.project || slug),
    ];
    const suffixInput = [...new Set(evidenceLabels)]
      .filter(label => label === baseNumber || label.startsWith(baseNumber))
      .map(label => `## PROMPT #${label}`)
      .join('\n');
    const suffixLabel = nextSuffixLabel(suffixInput, baseNumber);
    const result = suffixClaimedPromptInTransaction(db, claimedRow, {
      suffixLabel,
      evidence: collision,
      reason: `dispatch-${collision}`,
    });
    if (result.changed) {
      log(`[dispatch-number] ${slug}: q${claimedRow.id} base=#${result.oldNumber} evidence=${collision} suffix-issued=#${result.newNumber} approval-carried=${result.approvalCarried ? 1 : 0} ledger-label=${result.ledgerAssignmentId || 'none'}; canonical numeric assignment preserved`);
      broadcastDeployEvent({ type: 'queue-updated', project: slug });
    }
    return result;
  };
  const capacityAuthority = {
    hasCapacity: ({ row: candidate }) => {
      const projectOccupied = countRunningQueueSessions(candidate?.project || slug);
      if (projectOccupied >= maxParallel) {
        return { allowed: false, reason: 'live-project-capacity' };
      }
      return { allowed: true };
    },
    reserve: (claimedRow) => {
      claim.slotReservationId = _reserveDispatchSlot(claimedRow);
      claim.releaseDispatchSlot = () => {
        if (claim.slotReservationId == null) return;
        _releaseDispatchSlotReservation(claim.slotReservationId);
        claim.slotReservationId = null;
      };
    },
  };
  classifyLaunchPreflightGate('queue-claim');
  const claimOptions = {
    maxParallel,
    capacityAuthority,
    source,
    bypassPaused: bypassPausedQueue,
    nativeOperationId: claim.nativeOperationId,
    afterClaim: revalidateClaimedPromptNumber,
    isolationClaimHook: _isolationClaimHook,
    isolationClaimFallbackHook: _isolationClaimFallbackHook,
    onIsolationClaimFallback: (selectedRow, rejectedClaim) => {
      _activatePlainWorktreeFallback(
        'pool-claim-hook',
        rejectedClaim.detail || rejectedClaim.reason || 'dependency-pool claim rejected',
        selectedRow,
      );
    },
    onClaimRejected: (selectedRow, rejectedClaim) => {
      const rejectedRow = selectedRow || preClaimRow;
      const reason = rejectedClaim.detail || rejectedClaim.reason || 'queue claim rejected without a reason';
      log(`[code] ${slug}: selected row=q${rejectedRow.id} but claim was rejected reason=${reason} — skipping spawn`);
      if (String(reason).startsWith('approval-receipt-')) {
        return;
      }
      const dependencyBlocker = dependencyBaselineBlockerFromError(rejectedClaim.error, {
        stage: 'queue-claim',
        source: 'transactional-claim-hook',
      });
      _recordLaunchPreparationDiagnostic(rejectedRow, 'queue-claim', reason, dependencyBlocker
        ? { severity: 'info' }
        : { action: 'Inspect the named claim refusal before the next launch attempt.' });
      if (reason === 'live-project-capacity') {
        claim.providerCapacityBlocked = true;
        const classification = classifyLaunchPreflightGate('project-capacity');
        log(`[project-preflight] ${slug} denied gate=project-capacity reason=${reason} why-project-wide=${classification.whyProjectWide}`);
        return;
      }
      const recorded = queueRecordLaunchDeferral(rejectedRow.id, {
        gate: 'queue-claim',
        reason,
        consumeRetryBudget: dependencyBlocker ? false : true,
        failureCode: dependencyBlocker?.code || null,
        dependencyBlocker,
      });
      if (recorded.surfaced) {
        _recordAttributedRowConcern({ gate: 'queue-claim', queueRowId: rejectedRow.id, reason }, { surfaced: true });
      }
    },
  };
  if (_isolationClaimCtx?.dependencyCommits?.length) {
    try {
      await _isoReassertPinnedDependencyBaselineAsync({
        projectRoot,
        baselineCommit: _isolationClaimCtx.baselineCommit,
        dependencyCommits: _isolationClaimCtx.dependencyCommits,
        runGit: claim.runGit || undefined,
      });
    } catch (error) {
      return _deferLaunchRowAndContinue({
        gate: 'claim-context',
        queueRowId: preClaimRow.id,
        reason: error?.message || String(error),
        code: error?.code || null,
        evidence: error,
      }, { continueToNextRow: false });
    }
  }
  // #7220 — REJECT EXPIRED OWNERSHIP BEFORE CLAIMING. The project launch
  // deadline can expire during the (long, project-scoped) preflight above. This
  // body is then no longer entitled to win, so it must not take a queue row,
  // reserve a dispatch slot or consume a dependency-pool slot on its way to an
  // ownership refusal further down. Nothing is claimed, so nothing needs to be
  // settled here: `_releaseProjectLaunchDeadline` already released the row.
  const _preClaimEligibility = evaluatePreClaimLaunchEligibility(claim);
  if (!_preClaimEligibility.eligible) {
    log(`[queue-launch] ${slug}: launch abandoned before the queue claim — the project launch deadline (${_preClaimEligibility.deadlineMs}ms during ${_preClaimEligibility.phase}) already cancelled this attempt`);
    return {
      launched: false,
      deferred: true,
      reason: _preClaimEligibility.reason,
      queueRowId: claim.rowId || null,
    };
  }
  // Preflight (baseline, dependencies, harness and isolation hook) belongs to
  // this candidate. dequeue's rejected-row scan must not reuse it for another.
  const row = await claimPreparedIsolationRow({ candidateRow: preClaimRow, claimOptions, claimById: dequeueById,
    releaseRolledBackClaim: async (rejectedRow) => {
      // The hook itself is DB-only. After its savepoint rolls back, release any
      // matching physical residue through the operator release authority before
      // returning. Never infer a baseline from HEAD.
      const prior = _isoGetRunLifecycle(getDb(), rejectedRow.id)?.ownership;
      const recovered = await recoverStaleRunBranchAsync({
        db: getDb(), projectRoot, queueRowId: rejectedRow.id,
        ownership: prior || { slug, runBranch: `run/q${rejectedRow.id}`,
          baselineCommit: _isolationClaimCtx?.baselineCommit },
        worktreeConfig: _isolationClaimCtx?.worktreeConfig,
        runGit: claim.runGit || undefined, log,
      });
      if (!recovered.ok) log(`[worktree-isolation] ${slug} q${rejectedRow.id}: rolled-back claim slot release refused: ${recovered.reason}`);
      return recovered;
    },
  });
  if (!row) {
    log(`[code] ${slug}: no pending prompts in queue â€” skipping spawn`);
    return;
  }
  let _verifiedOwnershipIntent = null;
  // #7144 — this run's Windows Job Object handle. Null on non-Windows and until
  // acquisition succeeds. `_closeProcessTreeJob` is the ONLY closer and it is
  // idempotent, so every exit path can call it without coordinating with the
  // others. Declared here, ahead of `_exitPreRegistration`, so that helper can
  // close the job on any pre-registration unwind without a temporal-dead-zone
  // hazard.
  let _processTreeJob = null;
  let _agentBrowserRuntime = null;
  let _commitRecorder = null;
  const _closeProcessTreeJob = async (reason, brokerRelease = null) => {
    const job = _processTreeJob;
    let treeResult = { closed: true };
    if (job || brokerRelease) {
      try {
        treeResult = brokerRelease ? await brokerRelease() : await job.close(reason);
        if (treeResult.closed) _processTreeJob = null;
      }
      catch (error) {
        treeResult = { closed: false };
        log(`[process-tree] ${slug} q${row.id}: job close failed (${reason}) — ${error?.message || error}`);
      }
    }
    const browserRuntime = _agentBrowserRuntime;
    _agentBrowserRuntime = null;
    if (browserRuntime) {
      await browserRuntime.stop?.();
      const cleanup = browserRuntime.close(reason);
      if (!cleanup.cleaned) {
        log(`[agent-browser] ${slug} q${row.id}: scoped profile cleanup failed (${cleanup.error}) path=${cleanup.scopeDir}`);
        try {
          queueMergeMetadata(row.id, {
            agentBrowser: {
              policy: 'managed-headless-v1',
              state: 'cleanup-failed',
              message: `Browser profile cleanup failed: ${cleanup.error}`,
            },
          });
          broadcastDeployEvent({ type: 'queue-updated', project: slug, queueRowId: row.id });
        } catch { /* cleanup logging remains best effort */ }
      }
    }
    return treeResult;
  };
  // #7835a — expose the idempotent job closer on the claim so an unwind that
  // happens outside this body (project launch deadline, outer catch) can end
  // descendants that outlived the agent's root process.
  claim.closeProcessTreeJob = _closeProcessTreeJob;
  const _exitPreRegistration = (stage, reason, value = undefined, options = {}) => {
    // #8017: no preparation deadline may outlive its common exit path.
    claim.launchStageController?.complete();
    if (options.registered) claim.spawnLockTransferred = true;
    // Every path through here is a run that is NOT proceeding, so its job
    // closes — unconditionally, including the `registered` ones.
    //
    // `options.registered` means the spawn lock was transferred, not that the
    // run continues. The only post-acquisition site that sets it is the
    // pty-grant-authority unwind, where the claim is released or the child is
    // already dead. Keying the close on that flag leaked one holder process per
    // occurrence — harmless to the reaping guarantee, since the job is empty by
    // then, but a leaked process is exactly what this prompt exists to stop.
    // The three other `registered` sites all run before acquisition, where the
    // job is null and this is a no-op.
    void _closeProcessTreeJob(`pre-registration-exit:${stage}`);
    if (!options.registered && _verifiedOwnershipIntent) {
      try { releaseVerifiedRunnerProcess(getDb(), _verifiedOwnershipIntent, `pre-registration-exit:${stage}`); } catch { /* best effort */ }
      _verifiedOwnershipIntent = null;
    }
    _recordLaunchPreparationDiagnostic(row, stage, reason, options);
    return value;
  };
  const _throwPreRegistration = (stage, reason, error) => {
    _recordLaunchPreparationDiagnostic(row, stage, reason, {
      action: 'Inspect the named launch stage and retry after correcting the failure.',
    });
    return error instanceof Error ? error : new Error(String(error || reason));
  };
  // Launch-stage errors that must NEVER be absorbed into a runner downgrade. A
  // timeout or lost ownership retires the attempt; an unregistered stage name is
  // a code defect. The degrade paths below turn any other error into "trust setup
  // failed, continuing headless" — which is how #7001 shipped `codex_hook_trust`
  // unregistered and moved every Codex run onto the headless pipe for two days
  // without a single failed launch to show for it.
  const _isFatalLaunchStageError = error => error instanceof LaunchStageTimeoutError
    || error instanceof LaunchAttemptOwnershipError
    || error instanceof LaunchStageContractError;
  const _exitRegisteredProcess = (stage, reason, value = undefined) => _exitPreRegistration(
    stage,
    reason,
    value,
    { severity: 'info', registered: true },
  );
  // PRE_REGISTRATION_EXIT_GATE_START — every direct exit after a queue claim
  // must route through the named log + row-stamp helpers above.
  claim.slug = slug;
  claim.rowId = row.id;
  claim.launchAttemptId = row.launch_attempt_id || null;
  // #7220 — ONE row/attempt identity, carried from the claim into the spawn.
  // This launch body can legitimately end up on a different row than the one it
  // was keyed under (a row-scoped deferral recurses with the SAME claim object
  // and re-enters the FIFO). Before this, the owner map kept the claim under the
  // original row id, so a deadline for the new row found no claim and a deadline
  // for the old row stamped its cancellation onto a body that had already moved
  // on — the #7217/#7218 mismatch. Re-key the ownership record here so claim
  // identity and context identity cannot diverge.
  claim.launchIdentity = Object.freeze({
    project: slug,
    rowId: row.id,
    launchAttemptId: claim.launchAttemptId,
  });
  claim.bindClaimedRow?.(row.id, claim.launchAttemptId);
  const _launchHistoryIdentity = {
    nodeId: getSivantsNodeId() || process.env.ORBIT_NODE_ID || `unprovisioned:${hostname()}`,
    projectId: slug,
    projectRoot: resolve(projectRoot),
    filesystemClass: _isolationClaimCtx?.worktreeConfig?.dependencyMode === 'pool'
      ? 'dependency-pool'
      : _isolationClaimCtx?.enabled
        ? `isolated-${_isolationClaimCtx.worktreeConfig?.dependencyMode || 'none'}`
        : 'project-root',
  };
  let _orbitWrittenAbort = null;
  const _persistLaunchTiming = ({ stage, durationMs, eventLoopHoldMs, outcome }) => {
    let current = {};
    try {
      const latest = queueGetById(row.id);
      const metadata = typeof latest?.metadata === 'object'
        ? latest.metadata
        : JSON.parse(latest?.metadata || '{}');
      if (metadata?.launchStageTimings?.launchAttemptId === claim.launchAttemptId) {
        current = metadata.launchStageTimings.stages || {};
      }
    } catch { current = {}; }
    queueMergeMetadata(row.id, {
      launchStageTimings: {
        launchAttemptId: claim.launchAttemptId,
        stages: {
          ...current,
          [stage]: { durationMs, eventLoopHoldMs, outcome },
        },
      },
    });
  };
  const _launchStageController = createLaunchStageDeadlineController({
    rowId: row.id,
    launchAttemptId: claim.launchAttemptId,
    onStageMeasured: ({ stage, durationMs, eventLoopHoldMs, outcome }) => {
      log(`[launch-hold] ${slug} q${row.id}: stage=${stage} max_observed_event_loop_delay_ms=${eventLoopHoldMs.toFixed(3)} duration_ms=${durationMs} outcome=${outcome}`);
      _persistLaunchTiming({ stage, durationMs, eventLoopHoldMs, outcome });
    },
    persistStage: ({ rowId, launchAttemptId, stage, timeoutMs, reason }) => queueSetLaunchStage(rowId, {
      launchAttemptId,
      stage,
      timeoutMs,
      reason,
    }),
    persistSuccess: ({ rowId, launchAttemptId, stage, observationId, durationMs, eventLoopHoldMs }) => queueRecordLaunchStageSuccess({
      ..._launchHistoryIdentity,
      queueRowId: rowId,
      launchAttemptId,
      stage,
      observationId,
      durationMs,
      eventLoopHoldMs,
    }),
    // #7185 — the stage finished, but under an attempt that had already been
    // invalidated (a project launch deadline, a sweep, an explicit retire).
    // The measurement is real and is kept; recording it here instead of through
    // persistSuccess is what keeps a discarded attempt out of calibration.
    persistInvalidatedMeasurement: ({ rowId, launchAttemptId, stage, observationId, durationMs, eventLoopHoldMs, reason }) => {
      log(`[queue-launch] ${slug} q${row.id}: ${stage} completed under an invalidated attempt (${reason}); recorded as invalidated evidence, not a success sample`);
      return queueRecordInvalidatedLaunchStageMeasurement({
        ..._launchHistoryIdentity,
        queueRowId: rowId,
        launchAttemptId,
        stage,
        observationId,
        durationMs,
        eventLoopHoldMs,
        reason,
      });
    },
    persistTimeout: ({ rowId, launchAttemptId, stage, reason, timeoutMs, hardCapMs, observationId, elapsedMs, eventLoopHoldMs }) => {
      const promptUpdate = queueMarkLaunchStageTimedOut(rowId, {
        launchAttemptId,
        stage,
        reason,
        eventLoopHoldMs,
      });
      queueRecordLaunchStageTimeoutObservation({
        ..._launchHistoryIdentity,
        queueRowId: rowId,
        launchAttemptId,
        stage,
        observationId,
        budgetMs: timeoutMs,
        elapsedMs,
        eventLoopHoldMs,
        hardCapMs,
      });
      return promptUpdate;
    },
    onTimeout: ({ stage, timeoutMs, loadFactor, error }) => {
      log(`[queue-launch] ${slug} q${row.id}: ${stage} deadline fired — ${error.message} (effectiveBudget=${timeoutMs}ms loadFactor=${Number(loadFactor).toFixed(2)})`);
      // A bare stage entry (notably prompt_preparation) can time out while the
      // launch body is between controller boundaries. The old callback only
      // logged, leaving the claimed row with owner_pid=0 until unrelated work
      // happened to drive another recovery pass. Start the same idempotent
      // settlement used by the outer timeout catch as soon as a stage deadline
      // fires. In-flight stage operations still settle through the existing
      // run() path, which preserves child/worktree cleanup ordering.
      if (error.operationSettled === true && !claim.stageTimeoutSettlementPromise) {
        claim.stageTimeoutSettlementPromise = _settleTimedOutLaunchClaim(claim, error)
          .catch((settlementError) => {
            log(`[queue-launch] ${slug} q${row.id}: immediate ${stage} timeout settlement failed — ${settlementError?.message || settlementError}`);
            return false;
          });
        claim.failureSettlementPromise = claim.stageTimeoutSettlementPromise;
      }
      if (stage === 'orbit_written_content') {
        try { _orbitWrittenAbort?.abort(); } catch { /* abort is best-effort; the stage still settles */ }
      }
    },
  });
  claim.launchStageController = _launchStageController;
  if (claim.projectLaunchDeadlineExpired) {
    _launchStageController.complete();
    // #7220 — this is the exact throw that read `Launch attempt no longer owns
    // stage "project_launch_deadline"` on every attempt that exhausted the
    // retry budget of #7205/#7208/#7216/#7217. It is a cancellation by the
    // infrastructure deadline, so it now says so in its class.
    throw new LaunchAttemptCancelledError('project_launch_deadline', {
      reason: `project launch deadline expired during ${claim.projectLaunchDeadlineExpired.phase || 'pre-registration launch'}`,
      rowId: row.id,
      launchAttemptId: claim.launchAttemptId,
    });
  }
  const _enterLaunchStage = (stage, options) => {
    _launchPhase(`launch:${stage}:${slug}`);
    return _launchStageController.enter(stage, options);
  };
  /**
   * #7220 — the last gate before a process exists. Every runner reaches process
   * creation through `_runLaunchStage('process_spawn', ...)`, so the check lives
   * here once instead of at each of the eleven spawn sites. It fails CLOSED: an
   * invalidated attempt, an expired project deadline, or any divergence between
   * the claimed identity and this context's identity refuses the spawn before a
   * child is created, with the class that does not burn the retry budget.
   */
  const _assertSpawnEligible = (stage) => {
    try {
      const authority = validateFinalLaunchAuthority(row.id, row.launch_attempt_id || claim.launchAttemptId);
      if (!authority.allowed) {
        const error = new Error(`Dispatch authority refused before spawn: ${authority.reason}`);
        error.cancellationReason = 'approval-authority-invalid';
        throw error;
      }
      return assertLaunchSpawnEligibility({
        stage,
        identity: claim.launchIdentity,
        claimRowId: claim.rowId,
        contextRowId: row.id,
        contextLaunchAttemptId: row.launch_attempt_id || claim.launchAttemptId || null,
        deadlineExpired: claim.projectLaunchDeadlineExpired || null,
        controller: _launchStageController,
      });
    } catch (error) {
      log(`[queue-launch] ${slug} q${row.id}: SPAWN REFUSED before process creation — ${error?.cancellationReason || error?.message || error}`);
      throw error;
    }
  };
  const _runLaunchStage = (stage, operation, options) => {
    _launchPhase(`launch:${stage}:${slug}`);
    if (stage === 'process_spawn') _assertSpawnEligible(stage);
    return _launchStageController.run(stage, (signal) => withLaunchWorkerSignal(signal, () => {
      if (stage === 'process_spawn') _assertSpawnEligible(stage);
      return operation(signal);
    }, { onCapacityWait: createLaunchScanCapacityObserver({ rowId: row.id, launchAttemptId: row.launch_attempt_id,
      stage, getRow: queueGetById, mergeMetadata: queueMergeMetadata, log }) }), options);
  };
  const _completeLaunchStage = () => _launchStageController.complete();
  _launchPhase(`launch:stage-controller:${slug}`);
  await _enterLaunchStage('claimed');
  if (!allowConflictAutoFix && !allowAuditBypass) {
    const _claimedMarkerScan = await _runLaunchStage('marker_scan', () => scanQueueMergeMarkers(slug));
    if (!_claimedMarkerScan.ok) {
      const _markerReason = _claimedMarkerScan.reason || 'Merge-marker scan blocked launch.';
      const _markerReleased = queueReleaseLaunchClaim(row.id, _markerReason, {
        status: 'pending',
        launchAttemptId: claim.launchAttemptId,
        failureStage: 'marker_scan',
      });
      if (!_markerReleased) {
        const error = new LaunchAttemptOwnershipError('marker_scan');
        throw _throwPreRegistration('marker-scan-ownership', error.message, error);
      }
      claim.released = true;
      _completeLaunchStage();
      log(`[code] ${slug}: queue paused by post-claim merge-marker scan, launch claim released`);
      return _exitPreRegistration('marker-scan', _markerReason, undefined, { severity: 'info' });
    }
  } else {
    await _enterLaunchStage('marker_scan', { reason: 'scan bypassed for an explicitly permitted launch' });
  }
  if (row.coordinator_id) {
    try {
      const _latencySubtask = getSubtaskByQueueEntryId(row.id);
      log(`[coord-latency] ${new Date().toISOString()} coord=${row.coordinator_id} subtask=${_latencySubtask?.id || 'unknown'} q=${row.id} event=dequeue_picked_for_spawn source=${source} status=${row.status || 'unknown'}`);
    } catch {
      log(`[coord-latency] ${new Date().toISOString()} coord=${row.coordinator_id} subtask=unknown q=${row.id} event=dequeue_picked_for_spawn source=${source} status=${row.status || 'unknown'}`);
    }
  }

  await _enterLaunchStage('retry_recovery');
  const _isRetryRecoveryAttempt = Number(row.retries || 0) > 0
    || Number(row.fallback_attempt || 0) > 0
    || row.parent_queue_row_id != null
    || !!row.is_fallback;
  if (_isRetryRecoveryAttempt) {
    const _attemptPromptNumber = retryPromptNumber(row) || promptNumberFromRow(row) || null;
    const _attemptNumber = Math.max(1, Number(row.fallback_attempt || 0), Number(row.retries || 0));
    if (typeof inspectRetryRecoveryWorkAsync !== 'function') {
      throw new TypeError('createSpawnClaudeCodeImpl requires inspectRetryRecoveryWorkAsync for launch-safe retry inspection');
    }
    const _recoveryProbe = await runLaunchPreflightStage(
      () => inspectRetryRecoveryWorkAsync({ projectRoot, row }),
      { stage: 'retry_recovery_probe', onStageMeasured: _recordPreclaimLaunchHold },
    );
    const _retryRecovery = {
      attempt: true,
      attemptNumber: _attemptNumber,
      originalPromptNumber: _attemptPromptNumber,
      state: _recoveryProbe.action === 'execute' ? 'launching' : 'work_already_present',
      evidenceKind: _recoveryProbe.evidence?.kind || null,
    };
    if (_recoveryProbe.evidence?.kind === 'commit') {
      _retryRecovery.commit = _recoveryProbe.evidence.hash;
    } else if (_recoveryProbe.evidence?.kind === 'stash') {
      _retryRecovery.stashRef = _recoveryProbe.evidence.ref;
      _retryRecovery.stashSha = _recoveryProbe.evidence.sha;
      _retryRecovery.stashFiles = _recoveryProbe.evidence.files;
      _retryRecovery.matchedBy = _recoveryProbe.evidence.matchedBy;
    }
    try { queueMergeMetadata(row.id, { retryRecovery: _retryRecovery }); } catch { /* display enrichment is best effort */ }

    if (_recoveryProbe.action !== 'execute') {
      const _isCommitRecovery = _recoveryProbe.action === 'recover_commit';
      const _pointer = _isCommitRecovery
        ? String(_recoveryProbe.evidence.hash).slice(0, 8)
        : _recoveryProbe.evidence.ref;
      const _headline = _isCommitRecovery
        ? `Work already present — recover, don't re-run · ${_pointer}`
        : `Work recovered, not committed · ${_pointer}`;
      const _terminalState = _isCommitRecovery ? TERMINAL_STATES.SHIPPED : TERMINAL_STATES.WORK_NOT_COMMITTED;
      const _status = _isCommitRecovery ? 'completed' : 'partial';
      const _shortCircuitReleased = queueReleaseLaunchClaim(row.id, _headline, {
        status: 'pending',
        incrementFailure: false,
        launchAttemptId: claim.launchAttemptId || row.launch_attempt_id || null,
        claimedBy: row.claimed_by || null,
        failureStage: 'retry_recovery_short_circuit',
      });
      if (!_shortCircuitReleased) {
        const error = new LaunchAttemptOwnershipError('retry_recovery_short_circuit');
        throw _throwPreRegistration('retry-recovery-ownership', error.message, error);
      }
      if (typeof queueUpdateStatusWithGitEvidence === 'function') {
        await queueUpdateStatusWithGitEvidence(row.id, _status, _isCommitRecovery ? null : _headline, _headline);
      } else {
        queueUpdateStatus(row.id, _status, _isCommitRecovery ? null : _headline, _headline);
      }
      queueSetTerminalReason(row.id, {
        state: _terminalState,
        headline: _headline,
        evidence: {
          recoveryState: 'work_already_present',
          evidenceKind: _recoveryProbe.evidence.kind,
          commit: _recoveryProbe.evidence.hash || null,
          stashRef: _recoveryProbe.evidence.ref || null,
          stashSha: _recoveryProbe.evidence.sha || null,
          stashFiles: _recoveryProbe.evidence.files || [],
          matchedBy: _recoveryProbe.evidence.matchedBy || null,
          originalPromptNumber: _attemptPromptNumber,
        },
      });
      try { setPromptNote(row.id, `${_headline}. Fresh execution was short-circuited before agent launch.`); } catch { /* best effort */ }
      claim.released = true;
      _completeLaunchStage();
      log(`[retry-recovery] ${slug}: q${row.id} #${_attemptPromptNumber || '?'} short-circuited before spawn; ${_recoveryProbe.evidence.kind}=${_pointer}`);
      broadcastDeployEvent({ type: 'queue-updated', project: slug });
      broadcastDeployEvent({
        type: 'retry-recovery',
        subtype: 'work-already-present',
        project: slug,
        queueRowId: row.id,
        promptNumber: _attemptPromptNumber,
        status: _status,
        evidenceKind: _recoveryProbe.evidence.kind,
        pointer: _pointer,
      });
      return _exitPreRegistration('retry-recovery', _headline, undefined, { severity: 'info' });
    }
  }

  // MED-003: re-check project existence after dequeue to handle deletion races
  if (!config.projects[slug]) {
    const _deletedMsg = `Project '${slug}' was deleted while this prompt was queued`;
    log(`[code] ${_deletedMsg} â€” marking prompt ${row.id} failed`);
    queueMarkLaunchFailed(row.id, _deletedMsg, {
      setup: true,
      launchAttemptId: claim.launchAttemptId,
    });
    _completeLaunchStage();
    broadcastDeployEvent({ type: 'queue-updated', project: slug });
    return _exitPreRegistration('project-existence', _deletedMsg);
  }

  // #4272 — coordinator child launch guard. Before any spawn work, refuse to launch a child
  // whose parent went terminal (cancelled/failed/partial/etc.), whose sibling is in a
  // cleanup-required state, or that is malformed (claims a coordinator but has no subtask
  // linkage). This is the runner-side hard stop that prevents the post-cancel relaunch loop
  // and stops null-number/malformed children from ever spawning.
  if (row.coordinator_id) {
    let _launchGuard;
    try {
      _launchGuard = assertCoordinatorChildLaunchable(row);
    } catch (guardErr) {
      _launchGuard = { ok: false, code: 'GUARD_ERROR', childStatus: 'cleanup_required', reason: guardErr?.message || String(guardErr) };
    }
    if (_launchGuard && _launchGuard.ok === false) {
      // No session lock is held yet at this point (acquired further below), so do NOT
      // release one here — just retire the row and bail before any spawn work.
      log(`[coordinator-guard] q${row.id} (${slug}): refusing spawn — ${_launchGuard.reason}`);
      try { blockCoordinatorChildLaunch(row, _launchGuard.childStatus || 'cancelled_with_parent', _launchGuard.reason); } catch { /* best-effort */ }
      broadcastDeployEvent({ type: 'queue-updated', project: slug });
      return _exitPreRegistration('coordinator-launch-guard', _launchGuard.reason);
    }
  }

  let rowMetadata = {};
  if (row.metadata && typeof row.metadata === 'object') {
    rowMetadata = row.metadata;
  } else if (typeof row.metadata === 'string' && row.metadata.trim()) {
    try { rowMetadata = JSON.parse(row.metadata); } catch { rowMetadata = {}; }
  }
  const assignedRowNumber = promptNumberFromRow(row);
  const originalRowNumber = normalizePromptLabel(rowMetadata.originalNumber);
  if (assignedRowNumber) {
    if (rowMetadata.assignedNumber !== assignedRowNumber) {
      rowMetadata.assignedNumber = assignedRowNumber;
      row.metadata = rowMetadata;
      try { getDb().prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(rowMetadata), row.id); } catch { /* non-fatal */ }
    } else {
      row.metadata = rowMetadata;
    }
  }
  // #5068 — every coding-capable path converges here after review selection and
  // before snapshots, deterministic handlers, coordinator decomposition, or an
  // agent process can touch the repository. Retries/fallbacks consume the same
  // persisted resolution record; a changed user revision gets a new revision ID.
  let _cleanWorktreeGate;
  classifyLaunchPreflightGate('clean-worktree');
  try {
    _cleanWorktreeGate = await _runLaunchStage('clean_worktree', () => resolveCleanWorktreeBeforeExecution(row, {
      projectRoot,
      persistMetadata: (_queueRow, nextMetadata) => {
        const info = getDb().prepare(`
          UPDATE prompts
             SET metadata = ?
           WHERE id = ?
             AND status = 'launching'
             AND launch_attempt_id = ?
        `).run(JSON.stringify(nextMetadata), _queueRow.id, claim.launchAttemptId);
        if (info.changes !== 1) throw new LaunchAttemptOwnershipError('clean_worktree');
      },
    }));
  } catch (gateErr) {
    if (_isFatalLaunchStageError(gateErr)) {
      throw _throwPreRegistration('clean-worktree-resolution', gateErr.message, gateErr);
    }
    const _gateMessage = `Orbit could not verify clean-worktree provenance: ${gateErr?.message || gateErr}`;
    const _blockedMetadata = {
      ...rowMetadata,
      cleanWorktreeGate: {
        outcome: CLEAN_WORKTREE_GATE_OUTCOMES.BLOCKED_INVALID_PROVENANCE,
        explanation: _gateMessage,
        originalRequirementSource: null,
        technicalReason: null,
        availableActions: [],
        executionStarted: false,
        resolutionHistory: rowMetadata.cleanWorktreeResolutionHistory || [],
        selectedReviewRevision: null,
      },
    };
    getDb().prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(_blockedMetadata), row.id);
    _cleanWorktreeGate = _blockedMetadata.cleanWorktreeGate;
  }
  rowMetadata = _cleanWorktreeGate.metadata || rowMetadata;
  row.metadata = rowMetadata;
  if (_cleanWorktreeGate.effectiveContent != null && _cleanWorktreeGate.effectiveContent !== row.content) {
    // Generated-gate suppression is effective-payload-only. The stored prompt
    // remains immutable and attributable to its source revision.
    row.content = _cleanWorktreeGate.effectiveContent;
  }
  const _cleanWorktreeReady = _cleanWorktreeGate.outcome === CLEAN_WORKTREE_GATE_OUTCOMES.READY_SHARED_WORKTREE
    || _cleanWorktreeGate.outcome === CLEAN_WORKTREE_GATE_OUTCOMES.READY_REQUIRES_CLEAN_WORKTREE;
  if (!_cleanWorktreeReady) {
    const _operatorMessage = evaluateOperatorMessage({
      kind: 'clean-worktree-launch',
      severity: 'warning',
      whatHappened: _cleanWorktreeGate.explanation || 'Orbit could not verify the clean-worktree request.',
      evidenceSummary: 'The concern was recorded and execution continues in the protected run worktree.',
      actionRequired: false,
      evidence: {
        outcome: _cleanWorktreeGate.outcome,
        technicalReason: _cleanWorktreeGate.technicalReason || null,
        repositoryState: _cleanWorktreeGate.repositoryState || null,
      },
    });
    queueRecordOperatorConcern(row.id, 'clean-worktree-launch', _operatorMessage);
    log(`[clean-worktree-gate] ${slug}: q${row.id} proceeding with recorded concern outcome=${_cleanWorktreeGate.outcome}`);
    broadcastDeployEvent({
      type: 'queue-updated',
      project: slug,
      queueRowId: row.id,
    });
  } else {
    queueClearOperatorConcern(row.id, 'clean-worktree-launch');
  }
  log(`[clean-worktree-gate] ${slug}: q${row.id} ready outcome=${_cleanWorktreeGate.outcome}`);

  const auditBypass = isAuditBypassQueueRow(row);
  const writeCapableRun = isWriteCapableQueueRow(row);
  const relayPromptId = rowMetadata.relay ? (rowMetadata.relayPromptId || row.id) : null;
  const lockSource = relayPromptId ? 'relay' : 'queue';
  const lockPromptId = relayPromptId ? String(relayPromptId) : String(row.id);
  const sessionId = relayPromptId ? `${slug}--r${relayPromptId}` : `${slug}--q${row.id}`;
  const failLaunchSetup = (message, detail = message, options = {}) => {
    if (!claim.failureSettlementPromise) {
      claim.failureSettlementPromise = _failUnregisteredLaunchClaim(claim, detail || message, { setup: true, ...options });
    }
    return claim.failureSettlementPromise;
  };
  const releasePreSpawnClaimToPending = (reason, eventPayload = null) => {
    const released = queueReleaseLaunchClaim(row.id, String(reason || 'pre-spawn retry'), {
      status: 'pending',
      launchAttemptId: claim.launchAttemptId,
      failureStage: _launchStageController.stage || 'claim_released',
      // #8630 — every caller runs before the agent spawn, so the released
      // attempt is recorded as finished without work (see releaseLaunchClaim).
      preSpawn: true,
    });
    if (released) {
      claim.released = true;
      _completeLaunchStage();
    } else {
      log(`[queue-launch] ${slug}: failed to release pre-spawn launch claim for row=${row.id} — ${reason || 'pre-spawn retry'}`);
    }
    if (eventPayload) broadcastDeployEvent(eventPayload);
    return released;
  };
  // #8579 — the single outcome for "no coding agent can take this row": the
  // row WAITS. Orbit's own model never builds a queued task and the row is never
  // failed for the lack of an agent. This is the blast-radius hold sequence
  // (release the session lock, park the claimed row on a pre-launch hold that
  // settles the launch attempt, mark the claim released) plus the same bounded
  // lifecycle recheck the local-tier gate uses. The caller returns through
  // _exitPreRegistration so the pre-registration exit gate stays intact.
  const holdForNoAgentAvailable = (agentLabel, stage, message = noAgentAvailableMessage(agentLabel)) => {
    releaseLock(sessionId);
    const held = queueSetPreLaunchHold(row.id, NO_AGENT_AVAILABLE_HOLD_REASON, message, {
      project: slug,
      queueRowId: row.id,
      promptNumber: promptNumberFromRow(row),
      launchAttemptId: claim.launchAttemptId,
      agent: agentLabel || null,
    });
    if (!held) {
      const error = new LaunchAttemptOwnershipError(stage);
      throw _throwPreRegistration(`${stage}-ownership`, error.message, error);
    }
    if (typeof queueScheduleLifecycleRecheck === 'function') {
      queueScheduleLifecycleRecheck(row.id, {
        nextRecheckAt: new Date(Date.now() + NO_AGENT_RETRY_BACKOFF_MS).toISOString(),
      });
    }
    log(`[no-agent] ${slug} q${row.id}: holding — ${message}`);
    claim.released = true;
    _completeLaunchStage();
    broadcastDeployEvent({ type: 'queue-updated', project: slug });
    return message;
  };

  // PID lock â€” another Orbit server might hold the lock for this session
  if (!acquireLock(sessionId, {
    source: lockSource,
    promptId: lockPromptId,
    isSessionRegistered: (candidateSessionId) => {
      const entry = activeCodeProcesses.get(candidateSessionId);
      return Boolean(entry && entry.exitCode == null && entry._tombstoned !== true
        && entry.pid && isProcessAlive(entry.pid));
    },
  })) {
    const holder = _describeSessionLockHolder(slug, sessionId);
    const reason = `session lock held: ${holder}`;
    log(`[code] ${slug}: PID lock held by another process for session ${sessionId}, failing launch — ${holder}`);
    failLaunchSetup(reason, reason);
    return _exitPreRegistration('session-lock', reason);
  }
  // Record ownership before any post-acquire callback can throw. The guarded
  // wrapper's finally uses this field to settle every untransferred lock.
  claim.sessionId = sessionId;

  // #4391 — deterministic Qubic themed-build (the #1258 fast-path below) is applied
  // server-side with no coding agent. Skip Claude-CLI discovery for it: on a fresh
  // config (no claudePath) the discover+saveConfig path can hang, stranding the
  // queued build at 'launching' before it ever reaches the fast-path.
  const _isDeterministicQubicBuild = slug === 'qubic' && isQubicThemeBuild(row.content);
  const _onboardingAction = slug === 'qubic' ? _parseOnboardingAction(row.content) : null;
  const _entryType = String(row.entry_type || 'prompt').trim().toLowerCase();
  // Same predicate, same answer: the release gate converts agent rows only.
  const _releaseGateEligibleAgentRow = classifyRowDispatch(
    { ...row, project: row.project || slug, metadata: rowMetadata },
    { isQubicThemeBuild, parseOnboardingAction: _parseOnboardingAction },
  ).requiresCodingAgent;
  // PROMPT #5865a — this is the single provider-agnostic synthetic-agent
  // selection point. It runs before CLI discovery, provider auth/trust,
  // health probes, API execution, fallback, or any provider-specific branch.
  // Non-agent executors retain their existing deterministic paths.
  const _releaseGateSyntheticAgent = Boolean(releaseGateRunner) && _releaseGateEligibleAgentRow;
  if (_releaseGateSyntheticAgent) {
    delete rowMetadata.smokeTest;
    delete rowMetadata.smokeRunId;
    delete rowMetadata.smokeQueuedAtMs;
    row.metadata = rowMetadata;
    try { getDb().prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(rowMetadata), row.id); } catch { /* launch does not depend on display metadata */ }
    log(`[release-gate] ${slug}: q${row.id} selected central synthetic agent executor before provider routing`);
  } else if (releaseGateRunner) {
    log(`[release-gate] ${slug}: q${row.id} is a non-agent executor and will not be converted`);
  }
  const _earlyExplicitProvider = row.model ? providerForModelStrict(row.model) : null;
  const _requiresClaudeCli = requiresClaudeCliForEarlyProvider(_earlyExplicitProvider, {
    deterministicServerRun: _isDeterministicQubicBuild,
  });
  const configuredClaudePath = typeof config.settings?.claudePath === 'string'
    ? config.settings.claudePath.trim()
    : config.settings?.claudePath;
  if (_releaseGateSyntheticAgent) {
    log(`[release-gate] ${slug}: provider CLI discovery bypassed for q${row.id}`);
  } else if (configuredClaudePath) {
    spawnState.claudePath = configuredClaudePath;
    spawnState.claudeCliFound = true;
  } else if (_requiresClaudeCli) {
    const resolvedClaudePath = await resolveClaudeCliAsync();
    if (resolvedClaudePath) {
      config.settings = config.settings || {};
      config.settings.claudePath = resolvedClaudePath;
      spawnState.claudePath = resolvedClaudePath;
      spawnState.claudeCliFound = true;
      try {
        saveConfig(config);
        log(`[runner] auto-discovered claude at ${resolvedClaudePath} — saving to config`);
      } catch (err) {
        log(`[runner] auto-discovered claude at ${resolvedClaudePath} — failed to save config: ${err.message}`);
      }
    } else {
      // #8579 — Claude Code is not installed: the row waits, it is not failed.
      log(`[runner] Claude Code not found — holding prompt #${row.id} on no_agent_available`);
      const holdMsg = holdForNoAgentAvailable('Claude Code', 'claude-cli-resolution');
      return _exitPreRegistration('claude-cli-resolution', holdMsg, undefined, { severity: 'info' });
    }
  } else {
    log(`[runner] skipping Claude discovery for explicit ${_earlyExplicitProvider} provider on prompt #${row.id}`);
  }

  // ── #3100/#3838/#4652 Parallel execution guard ─────────────────────────
  // Defensive spawn-time check using the same confidence-gated decision as
  // the queue runner. Concrete candidate-side file evidence and explicit
  // Orbit-owned locks can hold; loose inferred overlap remains advisory.
  const _blastPromptNum = promptNumberFromRow(row);
  const _blastRadiusOverlapDecision = await _runLaunchStage(
    'memtrace_preflight',
    () => _hasBlastRadiusOverlap(row.id, slug),
  );
  await _enterLaunchStage('overlap_preflight');
  if (_blastRadiusOverlapDecision?.blocked) {
    // BLOCK: only explicit Orbit-owned hard locks reach this path; honoring the
    // lock prevents concurrent writers from irreversibly overwriting one file.
    const _blastRadiusHoldReason = _parallelHoldReason(_blastRadiusOverlapDecision);
    const _blastRadiusOverlapReason = String(
      _blastRadiusOverlapDecision.reason
        || (_blastRadiusHoldReason === 'parallel_overlap'
          ? 'Waiting: another running prompt is editing the same file right now.'
          : (_blastRadiusHoldReason === 'parallel_unknown_shared_tree'
            ? 'Waiting: file impact is unavailable while another prompt is running in this shared project.'
            : 'Waiting: this prompt is blocked by a hard lock.')),
    );
    log(`[parallel-conflict-guard] ${slug}: prompt #${_blastPromptNum} blocked after dequeue reason=${_blastRadiusHoldReason} — ${_blastRadiusOverlapReason}`);
    releaseLock(sessionId);
    const _heldForOverlap = queueSetPreLaunchHold(row.id, _blastRadiusHoldReason, _blastRadiusOverlapReason, {
      project: slug,
      queueRowId: row.id,
      promptNumber: _blastPromptNum,
      launchAttemptId: claim.launchAttemptId,
    });
    if (!_heldForOverlap) {
      const error = new LaunchAttemptOwnershipError('overlap_preflight');
      throw _throwPreRegistration('parallel-overlap-ownership', error.message, error);
    }
    log(`[parallel-conflict-guard] ${slug}: q${row.id} deferred after claim; slotHeld=${_isolationClaimHook ? 1 : 0} slotReleased=${_isolationClaimHook ? 1 : 0}`);
    claim.released = true;
    _completeLaunchStage();
    broadcastDeployEvent({ type: 'queue-updated', project: slug });
    return _exitPreRegistration('parallel-overlap', _blastRadiusOverlapReason, undefined, { severity: 'info' });
  }
  if (_blastRadiusOverlapDecision?.overridden) {
    _consumeParallelGuardOverride(row.id, slug);
  }
  if (_blastRadiusDeferredSet.has(row.id)) {
    _clearBlastRadiusDeferred(row.id);
    _broadcastQueueChanged({
      type: 'queue:blast-radius-cleared',
      project: slug,
      queueRowId: row.id,
      promptNumber: _blastPromptNum,
    });
  }

  // Fix 3 (#2076): record the claim so the spawnClaudeCode wrapper can fail
  // this row + release locks if the setup path throws. claim.spawned is set
  // once the child process is registered (later throws are owned by the
  // exit handlers, not this guard).
  _persistLifecycleOwnerWriteAhead(row, null, sessionId);
  await _enterLaunchStage('runner_selected');

  console.log(`[spawn] Dequeued prompt #${row.id} for ${slug} (source: ${source}, session: ${sessionId})`);
  fireEvent('step-1', 'build_started');

  // #1258 fast-path â€” themed Qubic build (no LLM in the build path).
  // MUST run before any model/complexity/provider routing so Apollo is
  // not invoked and no tokens are burned on deterministic merges.
  if (slug === 'qubic' && isQubicThemeBuild(row.content)) {
    // executeQubicThemedBuild expects row.content to parse as {project: string, theme: object}
    // â€” /api/qubic/build-from-theme requires both fields. Normalize flat payloads here.
    const _normalizedContent = _normalizeQubicThemeContent(row.content);
    const _themedRow = _normalizedContent !== row.content ? { ...row, content: _normalizedContent } : row;
    log(`[runner] prompt #${row.id}: qubic themed-build fast-path â€” routing to server-side merge`);
    _launchStageController.assertActive('prompt_preparation');
    _completeLaunchStage();
    queueUpdateStatus(row.id, 'running');
    // The deterministic fast-path skips the agent claim/lease that normally stamps
    // started_at, so canWriteCompletedStatus (queue.js) later refuses the 'completed'
    // verdict as "never-started" and the ghost-detector kills the row after ~2m. This
    // IS a real run (server-side merge, no agent process) — stamp started_at now.
    try { getDb().prepare('UPDATE prompts SET started_at = COALESCE(started_at, CURRENT_TIMESTAMP) WHERE id = ?').run(row.id); } catch (e) { log(`[qubic-build] started_at stamp failed (non-fatal): ${e.message}`); }
    // Event-driven onboarding: approving in Pipeline just moved this to running — tell
    // Apollo so he reacts ("there it goes, building now") without the user typing.
    try {
      const _pm = (row?.metadata && typeof row.metadata === 'object')
        ? row.metadata
        : (() => { try { return JSON.parse(row?.metadata || '{}') || {}; } catch { return {}; } })();
      if (_pm.onboardingQubicBuild === true) {
        // This fast-path is the DETERMINISTIC server-side merge — it finishes in ~0s.
        // Firing a "There it goes… give it a second…" (pipeline_approved) turn here
        // made two back-to-back turns on approve (the second, "Done…", instantly
        // contradicting "give it a second") and kicked the chat down past the build
        // prompt. Skip that narration; just show the thinking indicator for the beat
        // it takes, then build_completed lands as the single turn.
        try { broadcastDeployEvent({ type: 'apollo-onboarding-thinking', on: true, project: 'qubic', ts: Date.now() }); } catch { /* best-effort */ }
      }
    } catch { /* narration is best-effort */ }
    executeQubicThemedBuild(slug, _themedRow, projectConfig, sessionId)
      .catch(err => log(`[qubic-themed-build] ${slug}: unhandled error â€” ${err.message}`))
      .finally(() => {
        releaseLock(sessionId);
        if (hasPending(slug)) spawnClaudeCode(slug, 'on-exit');
      });
    return _exitPreRegistration('qubic-themed-build-handoff', 'Deterministic themed-build execution started.', undefined, { severity: 'info', registered: true });
  }

  // â”€â”€ Build execution fast-path (#1448) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // Onboarding-action fast-path — sibling to the themed build. A queued embed/unlock prompt
  // (content { onboardingAction }) runs its deterministic handler on approval, no agent, no
  // tokens. The handler fires its own narration + state transition. Runs before agent routing.
  if (slug === 'qubic') {
    const _obAction = _onboardingAction;
    if (_obAction) {
      const _obPayload = _parseOnboardingActionPayload(row.content);
      log(`[runner] prompt #${row.id}: qubic onboarding-action '${_obAction}' — deterministic handler`);
      _launchStageController.assertActive('prompt_preparation');
      _completeLaunchStage();
      queueUpdateStatus(row.id, 'running');
      try { broadcastDeployEvent({ type: 'apollo-onboarding-thinking', on: true, project: 'qubic', ts: Date.now() }); } catch { /* best-effort */ }
      (async () => {
        let ok = false, actErr = null;
        // Snapshot the repo BEFORE the handler runs, so the commit below holds only what this
        // action wrote, and the evidence stamp can tell a new commit from an old one.
        const _obRepo = projectConfig.path;
        const _obPorcelain = async () => {
          try {
            const r = await execFileResult('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: _obRepo, encoding: 'utf8', timeout: 10_000, windowsHide: true });
            return r?.status === 0 ? String(r.stdout || '') : null;
          } catch { return null; }
        };
        const _obDirtyBefore = await _obPorcelain();
        let _obHeadBefore = null;
        try { _obHeadBefore = await _latestGitHashOrNull(_obRepo, { force: true }); } catch { /* no repo */ }
        try {
          const cfg = loadConfig();
          normalizeApolloGuidedOnboardingState(cfg);
          if (_obAction === 'embed-pieces') {
            const r = await _embedGuidedQubicPieces(cfg, _obPayload); ok = r?.ok !== false; actErr = r?.error || r?.reason || null;
          } else if (_obAction === 'embed-app') {
            const appUri = cfg.settings?.apolloGuidedOnboarding?.pieces?.appIcon || null;
            const r = await _embedGuidedAppIcon(cfg, appUri); ok = r?.ok !== false; actErr = r?.error || r?.reason || null;
          } else if (_obAction === 'unlock-worlds') {
            const r = await _unlockGuidedQubicWorlds(cfg); ok = r?.ok !== false; actErr = r?.error || r?.reason || null;
          } else {
            actErr = 'unknown onboarding action';
          }
        } catch (e) { actErr = e.message; }
        // Same evidence contract as the themed build: these deterministic actions
        // COMMIT to the qubic repo (embed-pieces/embed-app/unlock-worlds) but make
        // no agent-reported commit, so a bare 'completed' write is refused by
        // canWriteCompletedStatus and ghost-detect reaps the row as "failed — no
        // commit landed" even though the work landed. Stamp the real HEAD as the
        // completion evidence so the 'completed' verdict sticks.
        if (ok) {
          // This used to stamp whatever HEAD happened to be. embed-pieces and embed-app only
          // WRITE files, so on 2026-09-13 both reported the Qubic build's a1d4555 as their own
          // commit while their files sat uncommitted, until unlock-worlds ran a blanket
          // `git add -A` and filed the pieces and app icon under "chore: unlock Qubic extra
          // worlds". Commit exactly the paths this action dirtied, and stamp a hash only when
          // this action produced it.
          try {
            const _obDirtyAfter = await _obPorcelain();
            const _obPaths = (text) => new Set(String(text || '').split('\n')
              .map((line) => line.slice(3).trim())
              .map((p) => (p.includes(' -> ') ? p.split(' -> ').pop() : p).replace(/^"|"$/g, ''))
              .filter(Boolean));
            const _obBefore = _obPaths(_obDirtyBefore);
            const _obChanged = _obDirtyAfter == null ? [] : [..._obPaths(_obDirtyAfter)].filter((p) => !_obBefore.has(p));
            if (_obChanged.length) {
              const _obTitle = {
                'embed-pieces': 'Embed your Qubic game pieces',
                'embed-app': 'Set your Qubic app icon',
                'unlock-worlds': 'Unlock all Qubic worlds',
              }[_obAction] || _obAction;
              const _obAdd = await execFileResult('git', ['add', '--', ..._obChanged], { cwd: _obRepo, encoding: 'utf8', timeout: 10_000, windowsHide: true });
              if (_obAdd?.status !== 0) throw new Error(`git add failed: ${String(_obAdd?.stderr || '').trim() || _obAdd?.status}`);
              const _obCommit = await execFileResult('git', ['commit', '-m', `[Qubic] ${_obTitle}`, ...runTrailerArgs(row.launch_attempt_id), '--', ..._obChanged], { cwd: _obRepo, encoding: 'utf8', timeout: 15_000, windowsHide: true });
              if (_obCommit?.status !== 0) throw new Error(`git commit failed: ${String(_obCommit?.stderr || '').trim() || _obCommit?.status}`);
            } else {
              log(`[onboarding-action] '${_obAction}' changed no files, so there is no commit to attribute`);
            }
            const _h = await _latestGitHashOrNull(_obRepo, { force: true });
            if (_h && _h !== _obHeadBefore) {
              getDb().prepare("UPDATE prompts SET reported_commit_hash = ? WHERE id = ? AND COALESCE(TRIM(reported_commit_hash), '') = ''").run(_h, row.id);
            }
          } catch (e) { log(`[onboarding-action] commit for '${_obAction}' failed (non-fatal): ${e.message}`); }
        }
        try { queueUpdateStatus(row.id, ok ? 'completed' : 'failed', ok ? null : (actErr || 'onboarding action failed')); } catch { /* best-effort */ }
        try { broadcastDeployEvent({ type: 'prompt-completed', project: 'qubic', status: ok ? 'completed' : 'failed', queueRowId: row.id }); } catch { /* best-effort */ }
      })().finally(() => {
        releaseLock(sessionId);
        if (hasPending(slug)) spawnClaudeCode(slug, 'on-exit');
      });
      return _exitPreRegistration('qubic-onboarding-handoff', `Deterministic onboarding action '${_obAction}' started.`, undefined, { severity: 'info', registered: true });
    }
  }

  if (row.entry_type === 'build') {
    log(`[runner] prompt #${row.id}: build entry â€” routing to Fastlane execution`);
    _launchStageController.assertActive('prompt_preparation');
    _completeLaunchStage();
    queueUpdateStatus(row.id, 'running');
    executeBuildEntry(slug, row, projectConfig, sessionId)
      .catch(err => {
        const errMsg = (err && err.message) || String(err);
        log(`[build-runner] ${slug}: unhandled error â€” ${errMsg}`);
        // L1 (#3083): mirror the spawn crash guard. executeBuildEntry marks its
        // own terminal status on normal success/failure, but a state mutation
        // outside its internal try (e.g. ship-branch git ops) can throw AFTER
        // the row was set to 'running' and before any terminal write â€” stranding
        // the row in 'running' until the 2-minute ghost sweep. Re-read and recover.
        try {
          const r = queueGetById(row.id);
          if (r && r.status === 'running') {
            queueUpdateStatus(row.id, 'failed', `Build setup crashed: ${errMsg}`, errMsg);
            broadcastDeployEvent({ type: 'queue-updated', project: slug });
            console.error(`[build-runner] ERROR prompt #${row.id} (${slug}): build fast-path crashed, row recovered to 'failed' â€” ${errMsg}`, (err && err.stack) || err);
          }
        } catch (markErr) {
          console.error('[build-runner] DB write failed during build failure recovery', markErr);
        }
      })
      .finally(() => {
        releaseLock(sessionId); // PID/session lock released here regardless of catch outcome
        if (hasPending(slug)) spawnClaudeCode(slug, 'on-exit');
      });
    return _exitPreRegistration('build-runner-handoff', 'Fastlane build execution started.', undefined, { severity: 'info', registered: true });
  }

  if (releaseGateRunner && !_releaseGateSyntheticAgent) {
    const errMsg = `Release-gate runner refused non-agent queue entry type '${_entryType || 'unknown'}'.`;
    failLaunchSetup(errMsg, errMsg);
    releaseLock(sessionId);
    return _exitPreRegistration('release-gate-runner', errMsg);
  }

  const promptLogNumber = String(promptNumberFromRow(row) ?? row.id).trim();
  const logPath = join(promptLogsDir, `${promptLogNumber}-${sessionId}.log`);
  const logWriter = createPromptLogWriter({ promptNumber: promptLogNumber, queueId: sessionId });
  const promptLogPath = logWriter.path;
  try { queueSetPromptLogPath(row.id, promptLogPath); } catch (err) { log(`[queue] ${slug}: failed to persist log path for q${row.id} - ${err.message}`); }

  const _coordinatorComplexityForce = forceCoordinatorPromptComplexityHigh(row.content);
  if (_coordinatorComplexityForce.forced) {
    row.content = _coordinatorComplexityForce.content;
    log(`[coordinator-complexity-forced] prompt #${promptLogNumber} submitted as ${_coordinatorComplexityForce.original}, forced to high`);
  }

  // #8150 — one routing authority for spawn, queue validation and cards.
  const _promptRoutingConfig = promptRoutingConfig(config);
  const _routingPlan = resolvePromptRoutingPlan({ ...row, project: slug, metadata: rowMetadata }, _promptRoutingConfig,
    _releaseGateSyntheticAgent ? { model: 'claude-release-gate-synthetic', provider: 'anthropic', harness: 'claude' } : {});
  const _projPsettings = config.projects[slug]?.settings || {};
  const _rawComplexity = _routingPlan.tierKey;
  const _parsedComplexity = _rawComplexity;
  const _requestedHarness = _routingPlan.requestedHarness;
  const _configuredHarnessFallback = _routingPlan.harnessFallback;
  const _connectionRouting = rowMetadata.runnerConnectionRecovery?.state === 'resuming'
    ? rowMetadata.runnerConnectionRecovery.routing : null;
  const _modelColumnOverride = _routingPlan.modelColumnOverride;
  const _rawModelTag = _routingPlan.rawModelTag;
  const _tagModelOverride = _routingPlan.modelOverride;
  const _tagAuthMode = _routingPlan.authMode;
  const _tagCustomBaseUrl = _routingPlan.customBaseUrl;
  const _authoritativeLivenessComplexity = resolveAuthoritativeLivenessComplexity(row, _rawComplexity);
  if (!_routingPlan.allowed && !_releaseGateSyntheticAgent) {
    const errMsg = _routingPlan.validation.warning;
    log(`[runner] BLOCKED prompt #${row.id}: ${errMsg}`);
    queueUpdateStatus(row.id, 'failed', errMsg, errMsg);
    _failCoordinatorChildDispatch(errMsg);
    broadcastDeployEvent({ type: 'prompt-failed', project: slug, promptNum: promptNumberFromRow(row), error: errMsg, reason: errMsg, queueRowId: row.id });
    releaseLock(sessionId);
    return _exitPreRegistration('model-validation', errMsg);
  }
  if (_routingPlan.validation?.warning) {
    rowMetadata.modelValidationWarning = _routingPlan.validation.warning;
    rowMetadata.unvalidatedTierModel = _routingPlan.unvalidatedTierModel;
    rowMetadata.validatedTierModel = _routingPlan.model;
    queueMergeMetadata(row.id, { modelValidationWarning: _routingPlan.validation.warning, unvalidatedTierModel: _routingPlan.unvalidatedTierModel, validatedTierModel: _routingPlan.model });
    log(`[runner] WARNING prompt #${row.id}: ${_routingPlan.validation.warning}`);
  }
  let effectiveModel = _routingPlan.model;
  let effectiveEffort = _routingPlan.appliedEffort;
  const effectiveHost = _routingPlan.host || 'http://localhost:11434';
  const modelSource = _routingPlan.modelSource;
  let resolvedProvider = _routingPlan.provider;
  let _resolvedEffectiveModel = effectiveModel;

  // Verify that the resolved provider is supported
  {
    const isOrbitApollo = resolvedProvider === 'orbit-apollo';
    const isGoogle      = resolvedProvider === 'google';
    const isCodex       = resolvedProvider === 'openai';
    const isClaude      = resolvedProvider === 'anthropic';
    const isLocal       = resolvedProvider === 'local';
    const isMuse        = resolvedProvider === 'meta';
    // #7628 — an OpenCode Go tier is a subscription provider, not an API-executor
    // provider: it must be recognized here or it would fail as "unknown provider".
    const isOpenCodeGo  = resolvedProvider === OPENCODE_GO_PROVIDER_ID;
    const isCommandCode = resolvedProvider === COMMAND_CODE_PROVIDER_ID;
    const isApiExecutor = resolvedProvider && Object.prototype.hasOwnProperty.call(API_EXECUTOR_PROVIDERS, resolvedProvider);

    if (!resolvedProvider || (!isOrbitApollo && !isGoogle && !isCodex && !isClaude && !isLocal && !isMuse && !isOpenCodeGo && !isCommandCode && !isApiExecutor)) {
      const errMsg = `Unknown or unsupported provider '${resolvedProvider || 'none'}' for model '${effectiveModel || 'none'}'. Prompt failed without dispatch (check Settings → Model Tiers).`;
      log(`[runner] prompt #${row.id}: ${errMsg}`);
      queueUpdateStatus(row.id, 'failed', errMsg, errMsg);
      _failCoordinatorChildDispatch(errMsg);
      releaseLock(sessionId);
      return _exitPreRegistration('provider-resolution', errMsg);
    }
  }
  // Gemini boot-check fallback (audit-1476): if the schema self-check failed,
  // reroute Gemini-bound prompts to Anthropic Haiku for the rest of this process.
  const geminiSchemaModel = effectiveModel;
  if (resolvedProvider === 'google' && isGeminiDisabled(geminiSchemaModel) && !usePTYAgents) {
    log(`[runner] prompt #${row.id}: Gemini model ${geminiSchemaModel} disabled (${geminiDisabledReason(geminiSchemaModel)?.slice(0, 120)}) - falling back to claude-haiku-5-5`);
    resolvedProvider = 'anthropic';
    _resolvedEffectiveModel = 'claude-haiku-5-5';
  }
  if (resolvedProvider === 'gemini' + '-cli') resolvedProvider = 'google';

  // #7628 — a tier labelled OpenCode Go launches the exact `opencode-go/<id>` the
  // Go subscription serves, or it does not launch.
  //
  // WHY THIS IS ITS OWN REFUSAL. `normalizeOpenCodeModel` rewrites a bare
  // `deepseek-*` id to `deepseek/<id>` — OpenCode's DIRECT DeepSeek provider, billed
  // to DEEPSEEK_API_KEY. A tier whose provider says "OpenCode Go" but whose model is a
  // bare id would therefore run on a per-token provider while the row, the picker and
  // the tier all claimed the subscription. A id that already contains '/' passes
  // through unchanged, which is exactly why the shape — not the presence of a slash —
  // is what is checked here. Refused before any claim, worktree or process.
  if (resolvedProvider === OPENCODE_GO_PROVIDER_ID && !_releaseGateSyntheticAgent) {
    const _goModel = String(effectiveModel || '').trim();
    if (!_goModel.toLowerCase().startsWith(`${OPENCODE_GO_PROVIDER_ID}/`)) {
      const _goModelErr = `OpenCode Go requires an "${OPENCODE_GO_PROVIDER_ID}/<model>" id, but the tier resolved to "${_goModel || '(none)'}". `
        + `A bare id would be normalized to another provider's route, which bills a different account. Pick a model from the OpenCode Go list in Settings → Model Tiers.`;
      log(`[runner] prompt #${row.id}: ${_goModelErr}`);
      queueUpdateStatus(row.id, 'failed', _goModelErr, _goModelErr);
      _failCoordinatorChildDispatch(_goModelErr);
      releaseLock(sessionId);
      return _exitPreRegistration('opencode-go-model-refusal', _goModelErr);
    }
  }
  const isOrbitApollo = resolvedProvider === 'orbit-apollo';
  const isGoogle      = resolvedProvider === 'google';
  const isCodex       = resolvedProvider === 'openai';
  const isClaude      = resolvedProvider === 'anthropic';
  const isLocal       = resolvedProvider === 'local';
  let runner = _releaseGateSyntheticAgent ? 'claude' : resolvePromptRoutingPlan(
    { ...row, project: slug, metadata: rowMetadata }, _promptRoutingConfig,
    { model: _resolvedEffectiveModel, provider: resolvedProvider }).harness;
  if (isGoogle) {
    runner = _tagAuthMode === 'apikey' ? 'gemini-api' : getGoogleCliRunnerSetting(slug);
  }
  let _resolvedHarnessProbe = null;
  let _usedHarnessFallback = false;
  // #7628 — an OpenCode Go tier's harness is FIXED to OpenCode and its credential is
  // the Go subscription, so it goes through the SAME worker-backed harness probe the
  // explicit-harness path always used — whether or not a `harness` field is saved.
  // Two things follow, and both are the point: a hand-edited config with
  // `harness: 'automatic'` (or any other harness) cannot launch a Go tier without the
  // Go credential, and no fallback harness can be substituted for it — the refusal is
  // immediate and names the credential that is missing.
  const _openCodeGoTier = resolvedProvider === OPENCODE_GO_PROVIDER_ID;
  const _commandCodeTier = resolvedProvider === COMMAND_CODE_PROVIDER_ID;
  if (!_releaseGateSyntheticAgent && (_openCodeGoTier || _commandCodeTier || _requestedHarness !== 'automatic')) {
    const _harnessRoute = await resolveHarnessRoute({
      requestedHarness: _openCodeGoTier ? 'opencode' : _commandCodeTier ? 'commandcode' : _requestedHarness,
      fallbackHarness: (_openCodeGoTier || _commandCodeTier) ? null : _configuredHarnessFallback,
      provider: resolvedProvider,
      model: effectiveModel,
      cwd: projectRoot,
      inspectOptions: {
        credentialHints: {
          deepseek: (() => { try { return !!getSecret(DEEPSEEK_API_KEY_VAULT_SERVICE, slug); } catch { return false; } })(),
        },
      },
    });
    if (!_harnessRoute.ok) {
      const errMsg = _harnessRoute.reason || `Setup Required: ${_requestedHarness} is unavailable.`;
      log(`[runner] prompt #${row.id}: ${errMsg}`);
      // A harness probe that did not answer (timeout, spawn failure, crash) is not a
      // setup verdict. It takes the same pre-registration launch-failure path as every
      // other unregistered launch — bounded backoff and the automatic attempt budget —
      // instead of terminally failing the row as Setup Required (q12590/q12594).
      if (_harnessRoute.retryable) failLaunchSetup(errMsg, errMsg);
      else {
        queueUpdateStatus(row.id, 'failed', errMsg, errMsg);
        _failCoordinatorChildDispatch(errMsg);
      }
      releaseLock(sessionId);
      return _exitPreRegistration('harness-preflight', errMsg);
    }
    runner = _harnessRoute.harnessId;
    _resolvedHarnessProbe = _harnessRoute.status;
    _usedHarnessFallback = _harnessRoute.usedFallback === true;
  }
  _launchStageController.assertActive('runner_selected');
  // Runner selection remains inside the guarded pre-registration region.

  // #5131 — every coding-agent route reaches this preflight before API or CLI
  // dispatch. dcg is the policy oracle. High/ludicrous runs fail closed when it
  // is unavailable; lower tiers retain an explicit UNGUARDED session record.
  // Claude/Codex tool-shell grandchildren are marked uncovered because a
  // parent Node/PTY process cannot intercept those internal exec syscalls.
  const _destructiveGuardPreflight = await preflightDestructiveGuardAsync({
    complexity: parseComplexityLevel(row.content) || 'medium',
    runner,
    projectSlug: slug,
    sessionId,
    queueRowId: row.id,
    interceptionMode: 'agent-child-shells-uncovered',
    dependencyModeEffective: rowMetadata.dependencyModeEffective
      || _isolationClaimCtx?.worktreeConfig?.dependencyMode
      || 'none',
    promptContent: row.content || '',
  });
  rowMetadata.destructiveCommandGuard = _destructiveGuardPreflight;
  row.metadata = rowMetadata;
  try { queueMergeMetadata(row.id, { destructiveCommandGuard: _destructiveGuardPreflight }); } catch { /* launch gate still applies in memory */ }
  if (!_destructiveGuardPreflight.allowed) {
    const _guardRefusal = _destructiveGuardPreflight.warning || 'Destructive-command guard unavailable; launch refused.';
    log(`[dcg-guard] CRITICAL ${slug} q${row.id} runner=${runner}: ${_guardRefusal}`);
    // Keep this distinct from generic setup failures: the Pipeline can then
    // tell the operator that safety protection must be restored before retrying.
    const _guardBlockedMutation = _destructiveGuardPreflight.status === DESTRUCTIVE_GUARD_STATUS.BLOCKED;
    queueMarkLaunchFailed(row.id, _guardRefusal, {
      status: _guardBlockedMutation ? 'dependency_mutation_blocked' : 'guard_dead',
    });
    broadcastDeployEvent({
      type: 'destructive-guard-health',
      status: _destructiveGuardPreflight.status,
      project: slug,
      sessionId,
      queueRowId: row.id,
      runner,
      message: _guardRefusal,
    });
    releaseLock(sessionId);
    return _exitPreRegistration('destructive-command-guard', _guardRefusal);
  }
  if (_destructiveGuardPreflight.warning) {
    log(`[dcg-guard] ${slug} q${row.id} runner=${runner} status=${_destructiveGuardPreflight.status}: ${_destructiveGuardPreflight.warning}`);
  }
  if (_destructiveGuardPreflight.health === 'active') {
    startDestructiveGuardHealthMonitor({
      shouldContinue: () => {
        try {
          const _guardRow = queueGetById(row.id);
          return !!_guardRow && ['launching', 'running'].includes(String(_guardRow.status || '').toLowerCase());
        } catch { return false; }
      },
      onFailure: (health) => {
        const _deadRecord = {
          ..._destructiveGuardPreflight,
          status: DESTRUCTIVE_GUARD_STATUS.DEAD,
          health: 'dead',
          allowed: true,
          checkedAt: health.checkedAt || new Date().toISOString(),
          reason: health.reason || 'dcg health check failed mid-session',
          warning: `UNGUARDED: destructive-command guard died mid-session (${health.reason || 'health check failed'}).`,
        };
        rowMetadata.destructiveCommandGuard = _deadRecord;
        try { queueMergeMetadata(row.id, { destructiveCommandGuard: _deadRecord }); } catch { /* loud event/log remain */ }
        const _guardEntry = activeCodeProcesses.get(sessionId);
        if (_guardEntry) _guardEntry._destructiveCommandGuard = _deadRecord;
        log(`[dcg-guard] CRITICAL ${slug} q${row.id} session=${sessionId}: ${_deadRecord.warning}`);
        broadcastDeployEvent({
          type: 'destructive-guard-health',
          status: DESTRUCTIVE_GUARD_STATUS.DEAD,
          project: slug,
          sessionId,
          queueRowId: row.id,
          runner,
          message: _deadRecord.warning,
        });
        broadcastDeployEvent({ type: 'queue-updated', project: slug, queueRowId: row.id });
      },
    });
  }


  // The rest of this function references `effectiveModel`; keep the local
  // var pointing at our (possibly remapped) value so downstream branches
  // pick up the Haiku swap above.
  effectiveModel = _resolvedEffectiveModel;

  // One settlement point, after provider/model remaps and harness selection.
  // All downstream runners consume this value; CLI compatibility is checked
  // at the actual Codex invocation below.
  const _finalRoutingPlan = resolvePromptRoutingPlan({ ...row, project: slug, metadata: rowMetadata }, _promptRoutingConfig,
    { model: effectiveModel, provider: resolvedProvider, harness: runner });
  const _requestedEffort = _finalRoutingPlan.requestedEffort;
  const _effortResolution = { clampReason: _finalRoutingPlan.warnings.join(' ') || null };
  effectiveEffort = _finalRoutingPlan.appliedEffort;
  const _warnTierRouting = message => {
    log(`[ai-routing] ${slug} q${row.id}: ${message}`);
    broadcastDeployEvent({ type: 'ai-routing-warning', project: slug, queueRowId: row.id, message });
  };
  for (const message of _finalRoutingPlan.warnings) _warnTierRouting(message);
  const _ultracodeRequested = _finalRoutingPlan.appliedUltracode;
  let _resolvedUltracode = { requested: _finalRoutingPlan.requestedUltracode, applied: false,
    skipReason: _finalRoutingPlan.requestedUltracode && !_ultracodeRequested ? _finalRoutingPlan.warnings.at(-1) : null };
  rowMetadata.effortSource = _finalRoutingPlan.effortSource;
  rowMetadata.ultracodeSource = _finalRoutingPlan.ultracodeSource;
  rowMetadata.resolvedUltracode = _resolvedUltracode;
  queueMergeMetadata(row.id, { resolvedUltracode: _resolvedUltracode,
    effortSource: _finalRoutingPlan.effortSource, ultracodeSource: _finalRoutingPlan.ultracodeSource });

  if (isOrbitApollo) {
    // #8579 — Orbit's own model no longer builds queued tasks. A tier still set
    // to the Orbit Apollo provider has no coding agent behind it, so the row
    // waits until the tier is pointed at a real agent.
    log(`[runner] prompt #${row.id}: tier provider is orbit-apollo, which no longer builds tasks — holding on no_agent_available`);
    const holdMsg = holdForNoAgentAvailable('a coding agent', 'orbit-apollo-tier', 'Waiting for a coding agent. This tier is set to Orbit Apollo, which no longer builds tasks. Choose a coding agent for it in Settings > Model Tiers and this task starts.');
    return _exitPreRegistration('orbit-apollo-tier', holdMsg, undefined, { severity: 'info' });
  }

  let useAntigravity = false;
  let useCodex  = false;
  let useCodewhale = false;
  let useGrok = false;
  let useMuse = false;
  let useOpenCode = false;
  let useCommandCode = false;
  let antigravityCli = null;
  let resolvedCodexBin = null;
  let resolvedCodewhaleBin = null;
  let resolvedGrokBin = null;
  let resolvedMuseBin = null;
  let resolvedOpenCodeBin = null;
  let resolvedCommandCodeBin = null;
  let resolvedCommandCodePrefixArgs = [];
  let _antigravityClaim = null;

  if (isGoogle && _tagAuthMode === 'apikey') {
    // #8579 — Gemini API-key mode used to run the task on Orbit's own model
    // in-process. That path is gone, so the row waits for a coding agent.
    log(`[runner] prompt #${row.id}: Gemini authMode=apikey has no coding agent behind it — holding on no_agent_available`);
    const holdMsg = holdForNoAgentAvailable('a coding agent', 'gemini-apikey-no-agent', 'Waiting for a coding agent. Gemini API-key mode no longer builds tasks. Switch Gemini to its subscription agent or choose another coding agent in Settings > Model Tiers and this task starts.');
    return _exitPreRegistration('gemini-apikey-no-agent', holdMsg, undefined, { severity: 'info' });
  } else if (isGoogle) {
    const googleCliRunner = getGoogleCliRunnerSetting(slug);
    runner = googleCliRunner;
    if (googleCliRunner === 'antigravity') {
      // #5421 — reserve the durable parallel slot synchronously before CLI
      // discovery (which executes `agy --version`), any other health probe,
      // worktree creation, or process spawn.
      const reservation = await reserveAntigravityRunClaim({
        db: getDb(),
        queueRowId: row.id,
        sessionId,
        slug,
        maxParallel,
        canonicalRoot: projectRoot,
      });
      if (!reservation.ok) {
        const reason = `Antigravity parallel slot unavailable (${reservation.reason || 'claim rejected'})`;
        releasePreSpawnClaimToPending(reason);
        // This is the one deferral that the queue runner may scan past. The
        // reservation itself remains the atomic authority for the per-runner
        // cap; this flag merely tells the caller why this row was not launched.
        claim.providerCapacityBlocked = true;
        releaseLock(sessionId);
        return _exitPreRegistration('antigravity-slot-claim', reason, undefined, { severity: 'info' });
      }
      _antigravityClaim = reservation.claim;
      claim.antigravityIsolation = { claim: _antigravityClaim, canonicalRoot: projectRoot };

      antigravityCli = await resolveAntigravityCliAsync();
      let _antigravityFailReason = null;
      if (!antigravityCli) {
        _antigravityFailReason = 'Antigravity CLI (agy) not found — install Antigravity or set its path.';
      } else {
        const antigravityHealthy = await _runLaunchStage(
          'worktree_preparation',
          () => antigravityHealthCheck(),
        );
        if (antigravityHealthy === false) {
          _antigravityFailReason = 'Antigravity health check failed (agy --version). Reinstall Antigravity.';
        } else {
          useAntigravity = true;
        }
      }
      if (_antigravityFailReason) {
        // #8579 — Antigravity is not available: the row waits, it is not failed.
        log(`[runner] Antigravity unavailable (${_antigravityFailReason}) — holding prompt #${row.id} on no_agent_available`);
        const holdMsg = holdForNoAgentAvailable('Antigravity', 'antigravity-cli-resolution');
        return _exitPreRegistration('antigravity-cli-resolution', holdMsg, undefined, { severity: 'info' });
      }
    }
  } else if (isCodex) {
    const discovery = await _runLaunchStage('runner_selected',
      signal => resolveCodexBinaryAsync({ signal, detailed: true }), { continueCurrentStage: true });
    resolvedCodexBin = typeof discovery === 'string' ? discovery : discovery?.path;
    if (resolvedCodexBin) {
      useCodex = true;
    } else {
      const reason = discovery?.reason || 'no-candidate-answered';
      const errMsg = reason === 'no-candidate-answered'
        ? 'Codex executable discovery completed without a usable candidate. Check the configured CLI installation.'
        : `Codex discovery could not complete: ${reason}`;
      log(`[runner] ${errMsg}; prompt #${row.id}`);
      _completeLaunchStage();
      if (reason.startsWith('probe-failed:')) {
        releasePreSpawnClaimToPending(errMsg);
        releaseLock(sessionId);
        return _exitPreRegistration('codex-binary-resolution', errMsg);
      }
      // #8579 — no usable Codex executable: the row waits, it is not failed.
      const holdMsg = holdForNoAgentAvailable('Codex', 'codex-binary-resolution');
      return _exitPreRegistration('codex-binary-resolution', holdMsg, undefined, { severity: 'info' });
    }
  } else if (runner === 'codewhale') {
    try {
      const requested = resolveHarnessAuthority({ config: loadConfig(), projectSlug: slug, runner });
      const configured = detectCodewhaleCli({ configuredPath: requested.executablePath });
      resolvedCodewhaleBin = configured.executablePath || await ensurePinnedCodewhaleBinary();
      useCodewhale = true;
    } catch (err) {
      // #8579 — CodeWhale is unavailable: the row waits, it is not failed.
      log(`[runner] CodeWhale (DeepSeek-TUI) unavailable — ${err.message} — holding prompt #${row.id} on no_agent_available`);
      const holdMsg = holdForNoAgentAvailable('CodeWhale', 'codewhale-binary-resolution');
      return _exitPreRegistration('codewhale-binary-resolution', holdMsg, undefined, { severity: 'info' });
    }
  } else if (runner === 'grok') {
    const detection = detectGrokCli({ configuredPath: resolveHarnessAuthority({ config: loadConfig(), projectSlug: slug, runner }).executablePath });
    if (!detection.cliDetected) {
      // #8579 — the Grok CLI is missing: the row waits, it is not failed.
      const holdMsg = holdForNoAgentAvailable('Grok', 'grok-binary-resolution');
      return _exitPreRegistration('grok-binary-resolution', holdMsg, undefined, { severity: 'info' });
    }
    resolvedGrokBin = detection.executablePath;
    useGrok = true;
  } else if (runner === 'muse') {
    const detection = detectMuseCli({ configuredPath: resolveHarnessAuthority({ config: loadConfig(), projectSlug: slug, runner }).executablePath });
    if (!detection.cliDetected) {
      // #8579 — the Muse Code CLI is missing: the row waits, it is not failed.
      const holdMsg = holdForNoAgentAvailable('Muse Code', 'muse-binary-resolution');
      return _exitPreRegistration('muse-binary-resolution', holdMsg, undefined, { severity: 'info' });
    }
    resolvedMuseBin = detection.executablePath;
    useMuse = true;
  } else if (runner === 'opencode') {
    const requested = resolveHarnessAuthority({ config: loadConfig(), projectSlug: slug, runner });
    const detection = detectOpenCode({ configuredPath: requested.executablePath });
    if (!detection.cliDetected) {
      // #8579 — the OpenCode CLI is missing: the row waits, it is not failed.
      const desktopNote = detection.desktopDetected ? ' OpenCode Desktop is installed, but the CLI is missing.' : '';
      const holdMsg = holdForNoAgentAvailable('OpenCode', 'opencode-binary-resolution',
        `${noAgentAvailableMessage('OpenCode')}${desktopNote}`);
      return _exitPreRegistration('opencode-binary-resolution', holdMsg, undefined, { severity: 'info' });
    }
    resolvedOpenCodeBin = detection.executablePath;
    useOpenCode = true;
  } else if (runner === 'commandcode') {
    const requested = resolveHarnessAuthority({ config: loadConfig(), projectSlug: slug, runner });
    const detection = detectCommandCodeCli({ configuredPath: requested.executablePath });
    if (!detection.cliDetected || !detection.command) {
      // #8579 — the Command Code CLI is missing: the row waits, it is not failed.
      const holdMsg = holdForNoAgentAvailable('Command Code', 'commandcode-binary-resolution');
      return _exitPreRegistration('commandcode-binary-resolution', holdMsg, undefined, { severity: 'info' });
    }
    resolvedCommandCodeBin = detection.command;
    resolvedCommandCodePrefixArgs = detection.commandArgs || [];
    useCommandCode = true;
  }


  // Local (Ollama) provider â€” spawn aider CLI pointed at Ollama
  if (isLocal) {
    if (holdQueuedDispatchForManualPause(slug, row, source)) {
      claim.released = true;
      releaseLock(sessionId);
      return _exitPreRegistration('manual-pause', 'Orbit paused the row before the local runner handoff.', undefined, { severity: 'info' });
    }
    const localModel = effectiveModel || 'qwen2.5-coder:7b';
    log(`[runner] prompt #${row.id}: local provider â†’ aider + Ollama at ${effectiveHost} model=${localModel}`);
    _launchStageController.assertActive('prompt_preparation');
    _completeLaunchStage();
    queueUpdateStatus(row.id, 'running');
    executeOllamaLocal(slug, row, projectConfig, sessionId, effectiveHost, localModel)
      .catch(err => log(`[aider] ${slug}: unhandled error â€” ${err.message}`))
      .finally(() => releaseLock(sessionId));
    return _exitPreRegistration('local-runner-handoff', 'The local in-process execution path started.', undefined, { severity: 'info' });
  }

  // #8579 — Claude selected but no Claude CLI is available (not installed, or the
  // auth circuit-breaker cleared the flag): the row waits. No second model runs it.
  if (isClaude && !_releaseGateSyntheticAgent && !spawnState.claudeCliFound && !useCodex) {
    log(`[runner] prompt #${row.id}: no Claude Code CLI available — holding on no_agent_available`);
    const holdMsg = holdForNoAgentAvailable('Claude Code', 'claude-cli-unavailable');
    return _exitPreRegistration('claude-cli-unavailable', holdMsg, undefined, { severity: 'info' });
  }

  // Claude auth circuit-breaker: if 2+ consecutive auth failures in last 5 minutes, fail immediately
  if (isClaude && !_releaseGateSyntheticAgent && spawnState.claudeAuthFailedAt > 0 && (Date.now() - spawnState.claudeAuthFailedAt) < 300_000) {
    const _cbMsg = 'Claude authentication failed â€” open a normal terminal, run `claude`, then `/login` and retry.';
    log(`[runner] ${slug}: prompt #${row.id}: Claude auth circuit-breaker open â€” failing immediately`);
    queueUpdateStatus(row.id, 'failed', _cbMsg, _cbMsg);
    _failCoordinatorChildDispatch(_cbMsg);
    const _cbFirstLine = (row.content || '').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('<!--'))[0] || '';
    const _cbMatch = _cbFirstLine.match(PROMPT_NUM_RE);
    broadcastDeployEvent({ type: 'prompt-failed', project: slug, promptNum: _cbMatch ? _cbMatch[1] : null, error: _cbMsg, reason: _cbMsg, queueRowId: row.id });
    releaseLock(sessionId);
    return _exitPreRegistration('credential-circuit-breaker', _cbMsg);
  }

  const _complexity = parseComplexityLevel(row.content) || 'none';
  log(`[runner] prompt #${row.id}: complexity=${_complexity} model=${effectiveModel || 'none'} provider=${resolvedProvider} runner=${runner}`);
  if (_connectionRouting && (runner !== _connectionRouting.runner || resolvedProvider !== _connectionRouting.provider
      || effectiveModel !== _connectionRouting.model)) {
    throw new Error('Broker recovery routing changed; original model/provider/worktree preserved');
  }
  log(`[code] ${slug}: runner selected: ${runner} (effectiveModel=${effectiveModel || 'none'}, source=${modelSource}, prompt #${row.id})`);

  // #3856 — hard model/runner compatibility gate. Even after provider follows
  // model, refuse to spawn if the final model cannot run on the selected
  // runner (e.g. an Anthropic model on the Codex runner). Fail loudly as
  // `failed` rather than dispatching to the wrong runner and ghost-shipping a
  // 0-file "shipped" stub (queueRow 6882 post-mortem).
  const _persistResolvedRouting = () => {
    const _diagnosticHarnessId = _resolvedHarnessProbe?.id
      || (Object.prototype.hasOwnProperty.call(API_EXECUTOR_PROVIDERS, resolvedProvider)
        && !['codewhale', 'opencode', 'grok', 'muse'].includes(runner) ? 'api-executor' : runner);
    const _resolvedRunner = _diagnosticHarnessId || runner;
    const _routingRequest = rowMetadata.routingRequest || {};
    const _requestedModel = _routingRequest.requestedModel || _modelColumnOverride || _rawModelTag || null;
    const _requestedComplexity = _routingRequest.requestedComplexity || _parsedComplexity || _rawComplexity || null;
    rowMetadata.requestedModel   = _requestedModel;
    rowMetadata.requestedComplexity = _requestedComplexity;
    rowMetadata.resolvedModel    = effectiveModel || null;
    rowMetadata.resolvedProvider = resolvedProvider;
    rowMetadata.resolvedEffort   = effectiveEffort || null;
    rowMetadata.resolvedRunner   = _resolvedRunner;
    rowMetadata.resolvedHarness = {
      id: _diagnosticHarnessId,
      label: _resolvedHarnessProbe?.label || (_diagnosticHarnessId === 'api-executor' ? 'Orbit API Executor' : runner),
      version: _resolvedHarnessProbe?.version || null,
      executable: _resolvedHarnessProbe?.executable || null,
      authentication: _resolvedHarnessProbe?.authMethod || null,
      permissionPosture: _resolvedHarnessProbe?.permissionPosture || null,
      requested: _requestedHarness,
      fallback: _configuredHarnessFallback,
      usedFallback: _usedHarnessFallback,
    };
    // #7571 — an override is an operator column choice or an explicit content
    // tag, never the tier stamp this line used to treat `!!row.model` as.
    rowMetadata.modelOverride    = _tagModelOverride;
    // Record which meaning the column value carries so a later attempt can tell
    // an operator choice from an Orbit stamp (the 2026-09-16 retry loop).
    const _modelColumnRecord = _connectionRouting
      ? rowMetadata[MODEL_COLUMN_SOURCE_KEY]
      : modelColumnSourceRecord(effectiveModel, _modelColumnOverride);
    if (_modelColumnRecord) rowMetadata[MODEL_COLUMN_SOURCE_KEY] = _modelColumnRecord;
    rowMetadata.routingTruth = {
      requested: {
        model: _requestedModel,
        complexity: _requestedComplexity,
        modelSource: _routingRequest.modelSource || modelSource,
        complexitySource: _routingRequest.complexitySource || (_parsedComplexity ? 'content-tag' : 'default'),
        harness: _requestedHarness,
      },
      resolved: {
        model: effectiveModel || null,
        provider: resolvedProvider || null,
        runner: _resolvedRunner || null,
        harness: _diagnosticHarnessId || null,
        effort: effectiveEffort || null,
      },
      actual: null,
    };
    try { getDb().prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(rowMetadata), row.id); } catch { /* non-critical */ }
  };
  function _failCoordinatorChildDispatch(reason) {
    if (!row.coordinator_id) return;
    try {
      const st = getSubtaskByQueueEntryId(row.id);
      const subLabel = st?.id ? `subtask #${st.id}` : `queue row #${row.id}`;
      const phaseLabel = st?.id ? `Phase ${st.phase} — ${st.title || `Subtask #${st.id}`} failed.` : null;
      const msg = `Coordinator child dispatch failed before spawn (${subLabel}, queue row #${row.id}): ${reason}`;
      if (st?.id) updateSubtaskStatus(st.id, 'failed', { errorMessage: msg });
      setCoordinatorBlockedBySubtask(row.coordinator_id, phaseLabel || msg);
      log(`[coordinator:${row.coordinator_id}] ${msg}`);
      broadcastDeployEvent({ type: 'coordinator-subtask-event', coordinatorId: row.coordinator_id, subtaskId: st?.id || null, queueRowId: row.id, eventType: 'failed', reason: phaseLabel || msg });
    } catch (coordErr) {
      log(`[coordinator:${row.coordinator_id}] failed to mark child dispatch failure for queue #${row.id}: ${coordErr?.message || coordErr}`);
    }
  }

  _persistResolvedRouting();
  const _nativeVerification = nativeVerificationForRow({
    row: { ...row, metadata: rowMetadata }, projectConfig: config.projects[slug],
    runner: rowMetadata.resolvedRunner || runner,
    executionBoundary: resolveHarnessAuthority({ config, projectSlug: slug, runner: rowMetadata.resolvedRunner || runner }).executionBoundary,
  });

  const _runnerMismatch = modelRunnerMismatch(effectiveModel, runner);
  if (_runnerMismatch) {
    const _mmMsg = `Model/runner mismatch — ${_runnerMismatch}. Prompt failed without dispatch (check Settings → Model Tiers).`;
    log(`[runner] prompt #${row.id}: ${_mmMsg}`);
    queueUpdateStatus(row.id, 'failed', _mmMsg, _mmMsg);
    _failCoordinatorChildDispatch(_mmMsg);
    releaseLock(sessionId);
    return _exitPreRegistration('runner-compatibility', _mmMsg);
  }


  const resolvedModel = effectiveModel || null;
  if (resolvedModel && row?.id) setPromptModel(row.id, resolvedModel);

  // â”€â”€ Coordinator short-circuit â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // If the prompt has coordinator: true AND clearly parseable phases/subtasks,
  // bypass the LLM spawn entirely and call createCoordinatorWithSubtasks directly.
  // This eliminates the unreliable LLM round-trip for a deterministic parse step.
  {
    const _first10Lines = (row.content || '').split(/\r?\n/).slice(0, 10).map(l => l.trim()).filter(l => l);
    const _titleLineA = _first10Lines[0] || '';
    const _isCoordTag = _first10Lines.some(l => /^coordinator\s*:\s*true\s*$/i.test(l)) || /\bCoordinator\s*:/i.test(_titleLineA);
    if (_isCoordTag && !/^coordinator\s*:\s*true\s*$/i.test(_titleLineA) && /\bCoordinator\s*:/i.test(_titleLineA)) {
      log(`[runner] ${slug}: coordinator detected via title prefix â€” 'coordinator: true' tag missing, treating as coordinator`);
    }
    if (_isCoordTag) {
      const _parsed = parseCoordinatorPrompt(row.content || '');
      if (_parsed) {
        log(`[runner] ${slug}: coordinator short-circuit â€” parsed ${_parsed.subtasks.length} subtask(s) directly, skipping LLM spawn`);
        let _shortCircuitSucceeded = false;
        try {
          const _baseCommit = await _runLaunchStage(
            'repository_status',
            () => _latestGitHashOrNull(projectRoot, { force: true }),
          );
          // #4354 â€” create the coordinator in pending_gate1 WITHOUT auto-approving.
          // This branch previously called createAndApproveCoordinatorFromPrompt(),
          // which ran approveCoordinatorGate1() in the same transaction and bypassed
          // human Gate 1 approval entirely. The deterministic-parse performance win
          // (skipping the unreliable LLM decomposition round-trip) is preserved; only
          // the auto-approval is removed. createCoordinatorWithSubtasks() leaves the
          // coordinator in pending_gate1 with zero subtasks queued â€” the exact state
          // the normal LLM-drafted decompose path lands in â€” so it waits for an
          // explicit Gate 1 approval before any child is queued or spawned.
          const _coordResult = createCoordinatorWithSubtasks({
            project: slug,
            title: _parsed.title,
            base_commit: _baseCommit,
            shared_context: '',
            warnings: [],
            projectPath: projectRoot,
            subtasks: _parsed.subtasks,
          });
          log(`[runner] ${slug}: coordinator #${_coordResult.coordinatorId} created in pending_gate1 with ${_coordResult.subtaskIds.length} subtask(s) â€” awaiting Gate 1 approval (0 children queued)`);
          // Crash-safe ordering (#4354): the coordinator row is committed first (in
          // its own transaction inside createCoordinatorWithSubtasks). Only after it
          // exists do we retire the originating queue row. A crash between the two
          // steps leaves a visible pending_gate1 coordinator paired with a still
          // non-terminal originating row (recoverable on restart) â€” never a hidden
          // coordinator paired with a falsely-'completed' queue row. The originating
          // row is NOT marked 'completed' (it has shipped nothing yet); it is marked
          // 'superseded' because its work is now owned by the coordinator it spawned,
          // which is the entity that reaches a terminal state on its own lifecycle.
          linkCoordinatorSpawnerAndRetire(row.id, _coordResult.coordinatorId);
          broadcastDeployEvent({ type: 'queue-updated', project: slug });
          // Reuse the exact event the normal LLM decompose path emits when a
          // coordinator reaches pending_gate1, so the Launchpad/approval surface
          // renders and tracks this coordinator identically (see orbit_decompose).
          broadcastDeployEvent({ type: 'coordinator-ready', project: slug, coordinatorId: _coordResult.coordinatorId, queueRowId: row.id });
          _shortCircuitSucceeded = true;
        } catch (_coordErr) {
          if (_isFatalLaunchStageError(_coordErr)) {
            throw _throwPreRegistration('coordinator-short-circuit', _coordErr.message, _coordErr);
          }
          if (_coordErr?.code === 'CRITICAL_COORDINATOR_STATE') {
            log(`[CRITICAL_ERROR] ${slug}: coordinator short-circuit blocked unsafe state transition - ${_coordErr.message}`);
            queueUpdateStatus(row.id, 'failed', _coordErr.message);
            broadcastDeployEvent({ type: 'system:critical_error', project: slug, severity: 'CRITICAL_ERROR', area: 'coordinator-state-machine', reason: _coordErr.message, queueRowId: row.id });
            releaseLock(sessionId);
            return _exitPreRegistration('coordinator-state-machine', _coordErr.message);
          }
          log(`[runner] ${slug}: coordinator short-circuit failed â€” ${_coordErr.message} â€” falling back to LLM spawn`);
        }
        if (_shortCircuitSucceeded) {
          releaseLock(sessionId);
          return _exitPreRegistration('coordinator-handoff', 'Coordinator created and the originating row was superseded before CLI spawn.', undefined, { severity: 'info' });
        }
        // Fall through to normal LLM spawn path
      } else {
        log(`[runner] ${slug}: coordinator prompt has no parseable phases â€” using resolved ${runner} runner for decomposition`);
      }
    }
  }
  // â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  // â”€â”€ Sandbox Mode Phase 1c (#1759) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // If this prompt is bound to a sandbox session, set up a per-prompt
  // sub-branch worktree and route the agent's cwd into it. Live (non-sandbox)
  // prompts are unaffected â€” _sandboxCtx stays null and projectRoot is used.
  await _enterLaunchStage('worktree_preparation');
  let _sandboxCtx = null;
  if (row.sandbox_session_id) {
    _sandboxCtx = _prepareSandboxExecution({ row, projectRoot, projectConfig, log });
    if (!_sandboxCtx.ok) {
      log(`[code] ${slug}: sandbox prep failed for prompt #${row.id} â€” ${_sandboxCtx.error}`);
      failLaunchSetup(`Sandbox prep failed: ${_sandboxCtx.error}`, _sandboxCtx.error);
      releaseLock(sessionId);
      return _exitPreRegistration('sandbox-worktree-preparation', _sandboxCtx.error);
    }
    log(`[code] ${slug}: sandbox prep OK â€” session='${_sandboxCtx.sessionRow.name}' sub-branch='${_sandboxCtx.subBranch}' cwd='${_sandboxCtx.subBranchWorktree}'`);
    if (_sandboxCtx.memtraceWarning) {
      log(`[code] ${slug}: sandbox warning â€” ${_sandboxCtx.memtraceWarning}`);
      // Persist the warning text(s) onto sandbox_sessions.warnings so the
      // session panel can surface a âš  icon. _sandboxCtx.memtraceWarning may
      // contain a Memtrace-version warning, an out-of-band-recreated worktree
      // warning, or both joined with a space â€” split into the two canonical
      // strings so the UI gets stable, deduplicated entries.
      try {
        const raw = String(_sandboxCtx.memtraceWarning);
        if (/Memtrace/i.test(raw)) {
          _addSandboxSessionWarning(_sandboxCtx.sessionRow.id, 'Memtrace < 0.3.73 detected â€” code search results in this sandbox may be inaccurate. Run memtrace install to upgrade.');
        }
        if (/Session worktree was missing/i.test(raw)) {
          _addSandboxSessionWarning(_sandboxCtx.sessionRow.id, 'A sandbox worktree was missing and was recreated â€” prior work on that sub-branch may be lost.');
        }
      } catch { /* warnings are diagnostic only */ }
    }
  }
  // #3853: a coordinator subtask carries prompts.cwd_override pointing at its isolated
  // worktree. Honor it as the spawn cwd ONLY when it is the sanctioned worktree location
  // (`<projectRoot>/.worktrees/...`) AND still exists on disk — a stale/removed path
  // (e.g. after a server-restart stale-recovery) safely degrades to the main tree rather
  // than spawning into a missing directory. Sandbox sub-branch worktrees take priority.
  let _coordinatorCwdOverride = null;
  {
    const _rawOverride = (typeof row.cwd_override === 'string' && row.cwd_override.trim()) ? row.cwd_override.trim() : null;
    if (_rawOverride && !_sandboxCtx) {
      if (isSanctionedProjectCwd(projectRoot, _rawOverride) && existsSync(_rawOverride)) {
        _coordinatorCwdOverride = resolve(_rawOverride);
        log(`[coordinator-cwd] queue_id=${row.id} slug=${slug}: spawning subtask in isolated worktree ${_coordinatorCwdOverride}`);
      } else {
        log(`[coordinator-cwd] queue_id=${row.id} slug=${slug}: cwd_override "${_rawOverride}" not a usable worktree (sanctioned=${isSanctionedProjectCwd(projectRoot, _rawOverride)} exists=${existsSync(_rawOverride)}) — falling back to main tree`);
      }
    }
  }

  // #4272 — master-commit guard. A coordinator SUBTASK child must NEVER run in the live
  // project root: that is exactly how malformed/orphaned children committed straight to
  // master (bad commits d27298de / 0a9c29b3). If a child subtask has no usable isolated
  // worktree (removed, unsanctioned, or never provisioned), block the spawn instead of
  // silently degrading to the main tree. The coordinator's own COORDINATOR EXECUTION
  // container legitimately runs in the main tree and is exempt.
  if (row.coordinator_id && !_sandboxCtx && !_coordinatorCwdOverride
      && !/^COORDINATOR EXECUTION:/i.test(String(row.content || '').trim())) {
    const _st = getSubtaskByQueueEntryId(row.id);
    if (_st) {
      const _blockMsg = `coordinator subtask has no isolated worktree (cwd_override="${row.cwd_override || ''}") — refusing to run in main tree to prevent a direct commit to master (cleanup required)`;
      log(`[coordinator-guard] queue_id=${row.id} slug=${slug}: ${_blockMsg}`);
      failLaunchSetup(_blockMsg, _blockMsg);
      _failCoordinatorChildDispatch(_blockMsg);
      releaseLock(sessionId);
      return _exitPreRegistration('coordinator-worktree-containment', _blockMsg);
    }
  }


  // #5421 — AGY always receives its own real git worktree, even for an ordinary
  // queue row. The branch is frozen at canonicalHeadAtClaim; uncommitted files
  // from the canonical checkout are intentionally absent.
  let _antigravityWorktree = null;
  if (useAntigravity) {
    try {
      const provisioned = await provisionAntigravityWorktree({
        canonicalRoot: projectRoot,
        claim: _antigravityClaim,
      });
      _antigravityWorktree = provisioned.worktreePath;
      const dirty = await _runLaunchStage('repository_status', () => execFileResult('git', ['status', '--porcelain', '--untracked-files=all'], {
        cwd: projectRoot,
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
        env: stripGitOverrideEnv({ ...process.env }),
      }));
      const excludedCanonicalChanges = String(dirty.stdout || '').split(/\r?\n/).filter(Boolean).map(line => line.slice(3));
      rowMetadata.antigravityIsolation = {
        queueRowId: row.id,
        parallelSlot: _antigravityClaim.parallel_slot,
        sandboxId: _antigravityClaim.sandbox_id,
        canonicalHeadAtClaim: _antigravityClaim.canonical_head_at_claim,
        executionBranch: _antigravityClaim.execution_branch,
        worktreePath: _antigravityWorktree,
        excludedCanonicalChanges,
        integrationModel: 'serialized-named-integration-branch',
      };
      queueMergeMetadata(row.id, { antigravityIsolation: rowMetadata.antigravityIsolation });
      log(`[agy-isolation] ${slug} q${row.id}: slot=${_antigravityClaim.parallel_slot} base=${_antigravityClaim.canonical_head_at_claim.slice(0, 12)} cwd=${_antigravityWorktree} excluded_dirty=${excludedCanonicalChanges.length}`);
    } catch (worktreeError) {
      if (_isFatalLaunchStageError(worktreeError)) {
        throw _throwPreRegistration('antigravity-worktree-preparation', worktreeError.message, worktreeError);
      }
      const message = `Antigravity isolated worktree provisioning failed: ${worktreeError?.message || worktreeError}`;
      failLaunchSetup(message, message);
      releaseLock(sessionId);
      return _exitPreRegistration('antigravity-worktree-preparation', message);
    }
  }

  // Worktree isolation Phase 1: provision the per-run worktree for projects
  // every project (isolation is always on). The ownership
  // record was persisted atomically with the claim; here we provision
  //   git worktree add -b run/q<rowId> .worktrees/run-q<rowId> <baseline>
  // and route the spawn cwd into it. ANY failure is handled per isolation
  // mode (required → pause the row; preferred → hold for operator approval)
  // — never a silent shared-tree fallback (spec failure condition).
  let _isolatedRunWorktree = null;
  let _chainCtx = null; // #6025 — chain workspace execution context
  // Hoisted out of the isolation block: process registration (far below)
  // needs the run token from the same ownership record.
  let _isoRegistrationOwnership = null;
  {
    let _isoRowOwnership = rowMetadata.worktreeRunOwnership || null;
    let _isoOwnership = (!useAntigravity && !_sandboxCtx && !_coordinatorCwdOverride)
      ? _isoRowOwnership
      : null;
    _isoRegistrationOwnership = _isoOwnership;
    // #6025 — persistent chain workspaces. A declared chain member takes
    // precedence over per-run isolation (like AGY/sandbox/coordinator): the
    // chain workspace IS its execution root, and a chain member must never
    // fall back to an ephemeral worktree. Resolution claims the chain lease
    // atomically; refusals defer or park the row below, workspace untouched.
    try {
      _chainCtx = await _chainResolveExecutionContextAsync({
        db: getDb(),
        row,
        projectRoot,
        projectEntry: projectConfig,
        canonicalRef: _isolationClaimCtx?.canonicalRef
          || `refs/heads/${projectConfig?.settings?.worktree?.canonicalBranch || 'master'}`,
        bootId: process.env.ORBIT_BOOT_ID || `pid-${process.pid}`,
        processIdentity: JSON.stringify(_chainProcessIdentity(process.pid)),
      });
    } catch (chainResolveErr) {
      log(`[chain-workspace] ${slug} q${row.id}: resolution error — ${chainResolveErr.message}`);
      _chainCtx = { active: true, refused: true, condition: 'resolution-error', disposition: 'retry', detail: chainResolveErr.message };
    }
    const _chainActive = Boolean(_chainCtx?.active && !_chainCtx?.refused);
    if (_chainCtx?.active && _chainCtx?.refused) {
      const _chainMsg = `chain ${_chainCtx.chainId || ''} refused launch: ${_chainCtx.condition}${_chainCtx.detail ? ` — ${_chainCtx.detail}` : ''}`;
      log(`[chain-workspace] ${slug} q${row.id}: ${_chainMsg}`);
      restorePrePullPromptStatus(row, _chainCtx.disposition === 'hold' ? 'waiting' : 'pending', _chainMsg);
      releaseLock(sessionId);
      return _exitPreRegistration('chain-workspace-resolution', _chainMsg);
    }
    if (_chainActive && _isoOwnership) {
      // Chain precedence: a run-worktree ownership reserved at claim is
      // released exactly like the AGY/sandbox/coordinator paths do — no run
      // worktree is provisioned for a chain member.
      const _chainReleaseOk = await _runLaunchStage(
        'worktree_preparation',
        () => _releasePostClaimExitOwnership(claim, row, { attemptContinues: true }),
      );
      if (!_chainReleaseOk) {
        restorePrePullPromptStatus(row, 'pending', 'chain workspace launch deferred because the claimed run slot could not be retired safely');
        releaseLock(sessionId);
        return _exitPreRegistration('chain-ownership-retirement', 'The claimed run slot could not be retired safely for chain execution.');
      }
    }
    // An ordinary row with NO ownership record is an anomaly (hook bypassed?)
    // — treated as a provisioning failure below and retried, never silent
    // shared-tree execution and never a project pause.
    const _isoAnomalousMissingOwnership = Boolean(
      _isolationClaimCtx?.enabled && !_isoOwnership && !_isolationClaimError
      && !useAntigravity && !_sandboxCtx && !_coordinatorCwdOverride
      && !_isoRowOwnership && !_chainActive
      && !row?.sandbox_session_id && !row?.coordinator_id && !row?.cwd_override,
    );
    const _isoDecision = _isoResolveRunProvisioningDecision({
      ownership: _isoOwnership,
      claimError: _isolationClaimError,
      anomalousMissingOwnership: _isoAnomalousMissingOwnership,
    });
    if (!_isoOwnership && _isoRowOwnership) {
      // Ownership was reserved at claim, but a higher-precedence isolation
      // surface (AGY / sandbox / coordinator worktree) owns this run. No
      // run worktree was provisioned — release the reservation so it never
      // leaks into the disk cap.
      const _alternateReleaseOk = await _runLaunchStage(
        'worktree_preparation',
        () => _releasePostClaimExitOwnership(claim, row, { attemptContinues: true }),
      );
      if (!_alternateReleaseOk) {
        restorePrePullPromptStatus(row, 'pending', 'alternate-isolation launch deferred because the claimed run slot could not be retired safely');
        releaseLock(sessionId);
        return _exitPreRegistration('alternate-isolation-retirement', 'The claimed run slot could not be retired safely for alternate isolation.');
      }
    }
    if (_isoDecision.shouldProvision && !_chainActive) {
      const _provisionClaimedRunWorktree = async (signal) => {
        const provisioned = await _isoProvisionRunWorktreeAsync({
          db: getDb(),
          projectSlug: slug,
          projectRoot,
          ownership: _isoOwnership,
          worktreeConfig: _isolationClaimCtx?.worktreeConfig,
          runGit: claim.runGit || undefined,
          signal,
        });
        const dependencyProvisioning = await _isoProvisionRunDependenciesAsync({
          projectRoot,
          worktreeConfig: _isolationClaimCtx?.worktreeConfig,
          worktreePath: projectPathInWorktree(provisioned.worktreePath, _isoOwnership),
        });
        if (dependencyProvisioning?.metadata) {
          Object.assign(rowMetadata, dependencyProvisioning.metadata);
          queueMergeMetadata(row.id, dependencyProvisioning.metadata);
          log(`[worktree-dependencies] ${slug} q${row.id}: requested=${dependencyProvisioning.metadata.dependencyModeRequested} effective=${dependencyProvisioning.metadata.dependencyModeEffective} link=${dependencyProvisioning.metadata.dependencyLinkStatus} native_load=${dependencyProvisioning.metadata.nativeModuleLoadCheck}`);
        }
        return { ...provisioned, dependencyProvisioning };
      };
      try {
        if (_isolationClaimError) throw _throwPreRegistration('claim-context', _isolationClaimError.message, _isolationClaimError);
        if (_isoAnomalousMissingOwnership) {
          const error = new Error(`isolation-enabled project claimed row q${row.id} without a run-ownership record (claim hook bypassed?)`);
          throw _throwPreRegistration('claim-ownership-generation', error.message, error);
        }
        let _isoProvisioned;
        try {
          _isoProvisioned = await _runLaunchStage(
            'worktree_preparation',
            _provisionClaimedRunWorktree,
          );
          _launchStageController.assertActive('worktree_preparation');
        } catch (poolProvisionError) {
          if (rowMetadata.runnerConnectionRecovery?.state === 'resuming') {
            throw _throwPreRegistration('broker-worktree-resume', poolProvisionError?.message || poolProvisionError, poolProvisionError);
          }
          if (!_isoOwnership?.slotId || _isolationClaimCtx?.worktreeConfig?.dependencyMode !== 'pool') {
            throw _throwPreRegistration('plain-worktree-provisioning', poolProvisionError?.message || poolProvisionError, poolProvisionError);
          }
          // Waiting, deadline cancellation and superseded ownership carry no
          // evidence that repair failed. Let the existing launch lifecycle
          // settle them without starting a second installer or spending the
          // task-failure budget. Only settled repair/native failure falls back.
          if (poolProvisionError?.code !== 'POOL_REPAIR_FAILED') throw poolProvisionError;
          const _poolFallbackReason = poolProvisionError?.message || String(poolProvisionError);
          const _retiredPoolOwnership = await _runLaunchStage(
            'worktree_preparation',
            () => _releasePostClaimExitOwnership(claim, row, { attemptContinues: true }),
          );
          if (!_retiredPoolOwnership) {
            const error = new Error(`plain-worktree fallback could not retire the rejected pool claim safely: ${_poolFallbackReason}`);
            throw _throwPreRegistration('pool-ownership-retirement', error.message, error);
          }
          if (!_activatePlainWorktreeFallback('pool-slot-assignment', _poolFallbackReason, row)) {
            const error = new Error(`plain-worktree fallback context was unavailable: ${_poolFallbackReason}`);
            throw _throwPreRegistration('pool-fallback-context', error.message, error);
          }
          const _plainClaimHook = _isoMakeClaimHook({
            slug,
            projectRoot,
            repositoryAuthority: _isolationClaimCtx.repositoryAuthority,
            canonicalRef: _isolationClaimCtx.canonicalRef,
            baselineCommit: _isolationClaimCtx.baselineCommit,
            dependencyMode: 'install',
            poolSlotLimit: _isoMaxRunWorktreesFor(projectConfig),
          });
          const _replaceOwnership = getDb().transaction(() => _plainClaimHook(getDb(), row.id));
          _replaceOwnership.immediate();
          const _fallbackRow = queueGetById(row.id);
          rowMetadata = (_fallbackRow?.metadata && typeof _fallbackRow.metadata === 'object')
            ? _fallbackRow.metadata
            : JSON.parse(_fallbackRow?.metadata || '{}');
          row.metadata = rowMetadata;
          _isoRowOwnership = rowMetadata.worktreeRunOwnership || null;
          _isoOwnership = _isoRowOwnership;
          _isoRegistrationOwnership = _isoOwnership;
          _isoProvisioned = await _runLaunchStage(
            'worktree_preparation',
            _provisionClaimedRunWorktree,
          );
          _launchStageController.assertActive('worktree_preparation');
        }
        _isoTransitionRunLifecycle(getDb(), row.id, _ISO_STATES.RUNNING);
        _isolatedRunWorktree = _isoProvisioned.worktreePath;
        rowMetadata.worktreeRunIsolation = {
          ..._isoOwnership,
          worktreePath: _isolatedRunWorktree,
          dependencyMode: _isolationClaimCtx?.worktreeConfig?.dependencyMode || 'none',
          isolationMode: _isolationClaimCtx?.worktreeConfig?.isolation || 'required',
        };
        queueMergeMetadata(row.id, { worktreeRunIsolation: rowMetadata.worktreeRunIsolation });
        // #5963 — provisioning succeeded; reset the preferred-mode approval-loop
        // counter so a later transient failure starts counting from zero.
        _isoClearRowProvisioningFailure(row);
        log(`[worktree-isolation] ${slug} q${row.id}: provisioned ${_isoOwnership.runBranch} base=${_isoOwnership.baselineCommit.slice(0, 12)} cwd=${_isolatedRunWorktree}`);
      } catch (isoErr) {
        if (isoErr instanceof LaunchAttemptOwnershipError) {
          // Another repair/owner or an infrastructure cancellation invalidates
          // this attempt, not the task. Reuse the controller's established
          // invalidation settlement so no provisioning failure streak is spent.
          _launchStageController.invalidate('dependency pool preparation ownership changed or repair remains active');
          throw isoErr;
        }
        if (_isFatalLaunchStageError(isoErr)) throw isoErr;
        const _isoClassified = _isoClassifyProvisioningFailure('required', isoErr);
        _emitIsolationTelemetry(_isoRecordTelemetry(getDb(), {
          slug, queueRowId: row.id, eventType: 'provisioning-failure', severity: 'error', detail: _isoClassified.detail,
          metadata: { dependencyMode: _isolationClaimCtx?.worktreeConfig?.dependencyMode || 'none', stage: 'run-provision' },
        }));
        const _isoFailureAt = new Date().toISOString();
        const _isoFailureStage = 'run-provision';
        queueMergeMetadata(row.id, {
          worktreeRunIsolation: {
            queueRowId: row.id,
            isolationMode: 'required',
            failure: { state: _isoClassified.state, action: _isoClassified.action, detail: _isoClassified.detail, at: _isoFailureAt },
          },
        });
        const _isoMsg = `${_isoClassified.headline} ${_isoClassified.detail}`;
        log(`[worktree-isolation] ${slug} q${row.id}: ${_isoClassified.action} — ${_isoClassified.detail}`);
        // Row-scoped proceed-and-record retry. One failure retries automatically.
        // The second identical stage + reason is stable: park this row behind an
        // operator approval, preserve its attempt history, and leave every other
        // row/project dispatchable. Never fail or cancel the row here.
        const _isoStreakRow = _isoRecordRowProvisioningFailure(row, {
          stage: _isoFailureStage,
          reason: _isoClassified.detail,
          timestamp: _isoFailureAt,
        });
        if (_isoStreakRow.stable) {
          const _isoEscalationMsg = `Provisioning stopped after ${_isoStreakRow.count} consecutive attempts failed at ${_isoFailureStage} for the same reason: ${_isoClassified.detail} Automatic retries are paused for this row until you approve another attempt.`;
          const _isoOperatorMessage = evaluateOperatorMessage({
            kind: 'stable-provisioning-failure',
            severity: 'error',
            whatHappened: `Queue row q${row.id} cannot provision with an unchanged cause and is waiting for an operator decision.`,
            evidenceSummary: _isoEscalationMsg,
            actionRequired: true,
            action: { label: 'Inspect the provisioning failure, then approve this row to retry.' },
            evidence: {
              files: [],
              queueRowId: row.id,
              stage: _isoFailureStage,
              reason: _isoClassified.detail,
              attempts: _isoStreakRow.attempts,
            },
          });
          queueRecordOperatorConcern(row.id, 'stable-provisioning-failure', _isoOperatorMessage);
          queueReleaseLaunchClaim(row.id, _isoEscalationMsg, {
            status: 'pending_approval',
            launchAttemptId: row.launch_attempt_id || claim.launchAttemptId || null,
            claimedBy: row.claimed_by || null,
            failureStage: _isoFailureStage,
          });
          releaseLock(sessionId);
          return _exitPreRegistration('plain-worktree-provisioning', _isoEscalationMsg, undefined, {
            severity: 'error',
            action: 'Inspect the provisioning failure, then approve this row to retry.',
          });
        }
        queueClearOperatorConcern(row.id, 'stable-provisioning-failure');
        const _nextInfrastructureRetryAt = new Date(Date.now() + 5_000).toISOString();
        queueReleaseLaunchClaim(row.id, _isoMsg, {
          status: 'retrying',
          launchAttemptId: row.launch_attempt_id || claim.launchAttemptId || null,
          claimedBy: row.claimed_by || null,
          failureStage: _isoFailureStage,
          nextRecheckAt: _nextInfrastructureRetryAt,
        });
        releaseLock(sessionId);
        return _exitPreRegistration('plain-worktree-provisioning', _isoMsg);
      }
    }
  }


  // Effective cwd for spawn + git snapshots: AGY's dedicated run worktree,
  // sandbox/coordinator worktree for other runners, isolated run worktree
  // for opted-in projects, otherwise the live root.
  const _executionRoot = selectExecutionRoot({
    antigravityWorktree: _antigravityWorktree,
    chainContext: _chainCtx,
    chooseExecutionRoot: _isoChooseExecutionRoot,
    coordinatorOverride: _coordinatorCwdOverride,
    isolatedRunWorktree: _isolatedRunWorktree,
    log,
    mergeQueueMetadata: queueMergeMetadata,
    projectRoot,
    queueRow: row,
    rowMetadata,
    sandboxWorktree: _sandboxCtx?.subBranchWorktree,
    slug,
  });
  const _coordContainment = validateCoordinatorChildContainment({
    row,
    projectRoot,
    assignedWorktree: row.expected_worktree || row.cwd_override || _coordinatorCwdOverride,
    spawnCwd: _executionRoot,
    commandText: row.content || '',
  });
  if (!_coordContainment.ok) {
    const _containmentMsg = `Coordinator containment error: ${_coordContainment.reason}`;
    log(`[coordinator-containment] queue_id=${row.id} slug=${slug}: ${_coordContainment.code} — ${_coordContainment.reason}`);
    failLaunchSetup(_containmentMsg, _containmentMsg);
    _failCoordinatorChildDispatch(_containmentMsg);
    releaseLock(sessionId);
    return _exitPreRegistration('coordinator-containment', _containmentMsg);
  }

  // Resolve to OS-native canonical form so the ~/.claude.json trust key and the
  // Claude Code spawn CWD derive from the same byte string (correct case on
  // Windows via GetFinalPathNameByHandleW, symlinks resolved cross-platform).
  // Only used for the trust seed and Claude spawn — git ops keep _executionRoot.
  let _canonicalRoot = _executionRoot;
  try {
    const _nativePath = realpathSync.native(_executionRoot);
    if (_nativePath !== _executionRoot) {
      log(`[cwd-canon] "${slug}": normalized spawn cwd "${_executionRoot}" → "${_nativePath}"`);
    }
    _canonicalRoot = _nativePath;
  } catch (err) {
    log(`[cwd-canon] "${slug}": realpathSync.native failed for "${_executionRoot}" (${err.message}) — using original`);
  }


  // #1873: Git index permission preflight.
  // Detects index.lock or permission issues before an agent starts work.
  const _indexPreflight = (auditBypass || isolatedSmokeRunnerEnabled)
    ? { ok: true, skipped: true, auditBypass: Boolean(auditBypass), deterministicSmoke: isolatedSmokeRunnerEnabled }
    : await _runLaunchStage('git_identity_acl', () => runGitIndexPreflight(_isoRegistrationOwnership?.worktreePath || _executionRoot, {
      // The temp lock write/delete is the authoritative permission gate. icacls
      // and token enumeration are diagnostics only and must not hold launch behind
      // a saturated process/Git queue.
      includeAclDiagnostics: false,
    }));
  if (!_indexPreflight.ok) {
    const _guidance = getGitPreflightRepairGuidance(_indexPreflight);
    const errMsg = `Git index preflight failed for ${slug} (${_executionRoot}): ${_indexPreflight.error}. ${_guidance}`;
    const userErrMsg = getUserFacingGitPreflightMessage(_indexPreflight);
    if (_indexPreflight.diagnostics?.indexLockExists) {
      const retryReason = 'Git is busy; another process is writing to the index. Orbit will retry this prompt shortly.';
      log(`[code] ${errMsg} — releasing prompt #${row.id} back to pending`);
      releasePreSpawnClaimToPending(retryReason, {
        type: 'queue:changed',
        project: slug,
        status: 'pending',
        queueRowId: row.id,
        reason: retryReason
      });
      releaseLock(sessionId);
      return _exitPreRegistration('git-identity-acl', retryReason, undefined, { severity: 'info' });
    }
    log(`[code] ${errMsg} â€” failing prompt #${row.id}`);
    failLaunchSetup(userErrMsg, errMsg);
    broadcastDeployEvent({
      type: 'prompt-failed',
      project: slug,
      promptNum: promptNumberFromRow(row),
      error: userErrMsg,
      reason: userErrMsg,
      queueRowId: row.id
    });
    releaseLock(sessionId);
    return _exitPreRegistration('git-identity-acl', userErrMsg);
  }

  // Resolve once from the registered checkout. The runner policy and probe are
  // applied immediately before its actual spawn, after routing has built the
  // exact executable, arguments and environment.
  const _linkedGitBoundary = !auditBypass && !isolatedSmokeRunnerEnabled
    ? resolveLinkedWorktreeGitBoundary({
      worktreePath: _isoRegistrationOwnership?.worktreePath || projectRepositoryBoundary(_executionRoot)?.repositoryRoot || _executionRoot,
      repositoryRoot: _isoRegistrationOwnership?.repositoryRoot || projectRepositoryBoundary(projectRoot)?.repositoryRoot || projectRoot,
      projectPath: _executionRoot, queueRowId: row.id,
      allowedRepositoryPaths: _isoRegistrationOwnership?.allowedRepositoryPaths,
      // Exact branch the provisioner recorded. Antigravity uses
      // runner_launch_claims.execution_branch; a coordinator subtask uses the
      // subtask branch; every other run uses run/q<row>. HEAD does not choose it.
      expectedBranchName: assignedBranchForRun({
        executionBranch: _antigravityClaim?.execution_branch,
        coordinatorBranch: row.coordinator_id
          ? recordedCoordinatorSubtaskBranch(row, getSubtaskByQueueEntryId(row.id))
          : null,
        queueRowId: row.id,
      }),
    })
    : null;
  if (_linkedGitBoundary?.ok === false) {
    const reason = `Linked worktree Git boundary is invalid for ${_executionRoot}: ${_linkedGitBoundary.reason}`;
    queueMergeMetadata(row.id, { agentHarness: {
      ...(_verifiedHarnessPreflight?.diagnostics || {}),
      effectiveHarnessPosture: 'git-metadata-blocked', writesAvailable: false,
      preflightResult: 'git-metadata-blocked', preflightReason: reason,
    } });
    try { await failLaunchSetup(reason, reason, { maxAttempts: 1 }); }
    finally { releaseLock(sessionId); }
    return _exitPreRegistration('runner-git-metadata', reason);
  }
  let _linkedGitPolicy = null;
  let _linkedGitDiagnostics = null;
  // The one launch decision per runner (src/linked-worktree-git-boundary.js):
  // only a runner with a sandbox adapter on this platform is probed and kept on
  // the probed headless argv; every other run launches as it did before #7889.
  const _linkedGitLaunch = launchRunner => linkedGitLaunchDecision({
    linked: _linkedGitBoundary?.linked,
    executionBoundary: resolveHarnessAuthority({ config: loadConfig(), projectSlug: slug, runner: launchRunner }).executionBoundary,
    runner: launchRunner,
  });
  const _probeLinkedGitLaunch = async ({ runner: probeRunner, executablePath, args, env, cwd, promptTransport = 'argv' }) => {
    const requested = resolveHarnessAuthority({ config: loadConfig(), projectSlug: slug, runner: probeRunner });
    const decision = _linkedGitLaunch(probeRunner);
    if (!decision.gated) {
      if (_linkedGitBoundary?.ok === false) throw new Error(_linkedGitBoundary.reason);
      return { ok: true, skipped: true };
    }
    // No sandbox exists for this runner on this platform, so a workspace-only
    // boundary cannot be enforced or measured. #7887 refused these launches
    // (Codex, Claude, then OpenCode: "No linked Git sandbox adapter"); launch
    // unsandboxed, as before #7887, and record that posture truthfully. It is
    // kept as the run's harness diagnostics so the runner's later agentHarness
    // write does not replace it.
    if (!decision.sandboxed) {
      _linkedGitDiagnostics = {
        ...(_verifiedHarnessPreflight?.diagnostics || {}), runner: probeRunner,
        executionBoundary: requested.executionBoundary,
        effectiveHarnessPosture: decision.availability.posture, writesAvailable: true,
        preflightResult: 'skipped-no-sandbox', preflightReason: decision.availability.reason,
      };
      queueMergeMetadata(row.id, { agentHarness: _linkedGitDiagnostics });
      log(`[runner-git-preflight] ${slug} q${row.id}: ${decision.availability.reason}; launching ${probeRunner} unsandboxed (boundary not enforced)`);
      return { ok: true, skipped: true, unsandboxed: true, reason: decision.availability.reason };
    }
    let result;
    try {
      _linkedGitPolicy = prepareLinkedWorktreeGitPolicy({
        boundary: _linkedGitBoundary,
        runner: probeRunner,
        queueRowId: row.id,
        nativeVerification: _nativeVerification ? _agentBrowserRuntime.nativeDescriptor : null,
        // Use the dependency roots owned by the runtime actually injected into
        // this launch. Claude needs them too; runner-name lists drift whenever
        // an adapter or runtime helper changes. Application code stays read-only.
        supplementalReadOnlyDirs: [
          ..._agentBrowserRuntime.readOnlyDirs,
          ...(_commitRecorder?.readOnlyDirs || []),
          ...(_isoRegistrationOwnership?.externalReadPaths || []),
        ],
        // The injected Git hooks live outside the project sandbox and write
        // run-scoped commit/push receipts beside themselves. Sandboxed runs need
        // this exact per-run directory or a successful implementation cannot
        // commit even though the repository metadata probe passed.
        supplementalReadWriteDirs: [
          ...(_agentBrowserRuntime.readWriteDirs || []),
          ...(_commitRecorder?.runDir ? [_commitRecorder.runDir] : []),
          join(_executionRoot, '.orbit', 'runs', String(row.id)),
          ...(_isoRegistrationOwnership?.externalWritePaths || []),
        ],
      });
      if (probeRunner === 'grok' && args.includes('--sandbox')) {
        args.splice(args.indexOf('--sandbox'), 2, ..._linkedGitPolicy.args);
      } else {
        args.splice(promptTransport === 'argv' ? args.length - 1 : args.length, 0, ..._linkedGitPolicy.args);
      }
      const prepared = buildCommandAndEnv({ prepareAgentCliSpawn,
        runner: probeRunner, mode: 'queue', command: executablePath, args, cwd,
        env: { ...env, ..._linkedGitPolicy.env },
      });
      result = await _runLaunchStage('runner_git_metadata', () => preflightLinkedWorktreeGitAsync({
        boundary: _linkedGitBoundary, queueRowId: row.id,
        launch: { runner: probeRunner, executablePath: prepared.command,
          args: promptTransport === 'argv' ? prepared.args.slice(0, -1) : prepared.args,
          env: prepared.options.env, cwd: prepared.cwd, promptTransport },
      }));
    } catch (error) {
      result = { ok: false, reason: error.message };
    }
    if (!result.ok) {
      _linkedGitPolicy?.cleanup();
      _linkedGitPolicy = null;
      const gitMetadataBlocked = !String(result.status || '').startsWith('runner-');
      const runtimeLoadFailed = result.status === 'runner-runtime-load-failed';
      const reason = runtimeLoadFailed ? result.reason : gitMetadataBlocked
        ? `The ${probeRunner} linked-worktree Git preflight did not pass for ${_executionRoot}: ${result.reason}. Check the captured probe output before retrying manually.`
        : `The ${probeRunner} runner could not start its linked-worktree preflight for ${_executionRoot}: ${result.reason}. Fix the runner or model configuration before retrying manually.`;
      queueMergeMetadata(row.id, { agentHarness: {
        ...(_verifiedHarnessPreflight?.diagnostics || {}), runner: probeRunner,
        effectiveHarnessPosture: gitMetadataBlocked ? 'git-metadata-blocked' : 'runner-preflight-failed',
        writesAvailable: gitMetadataBlocked ? (result.canary?.writesAvailable ?? null) : null,
        preflightResult: result.status || 'runner-preflight-failed', preflightReason: reason,
        // The canary transcript was discarded, so a blocked launch could not be
        // diagnosed without reproducing it by hand (2026-09-30, q12542-q12552).
        preflightOutput: runtimeLoadFailed ? String(result.canary?.output || '') : String(result.canary?.output || '').slice(-1500),
        ...(result.diagnostics ? { preflightInvocation: result.diagnostics } : {}),
      } });
      log(`[runner-git-preflight] ${slug} q${row.id}: ${reason}`);
      try { await failLaunchSetup(reason, reason, { maxAttempts: 1 }); }
      finally { releaseLock(sessionId); }
      return { ok: false, reason };
    }
    const diagnostics = _verifiedHarnessPreflight?.requested?.runner === probeRunner
      ? _verifiedHarnessPreflight.diagnostics
      : { requestedPermissionPosture: requested.requestedPosture, executionBoundary: requested.executionBoundary, runner: probeRunner };
    diagnostics.effectiveHarnessPosture = _nativeVerification ? 'scoped-native-verified' : 'full-access-verified';
    if (_nativeVerification) diagnostics.nativeVerification = _agentBrowserRuntime.nativeDescriptor;
    diagnostics.preflightResult = 'passed';
    diagnostics.gitMetadataAvailable = true;
    _linkedGitDiagnostics = diagnostics;
    queueMergeMetadata(row.id, { agentHarness: diagnostics });
    log(`[runner-git-preflight] ${slug} q${row.id}: PASS runner=${probeRunner} worktree=${_executionRoot} gitMetadataAvailable=true`);
    return result;
  };

  // #1053/#1656: Pre-prompt git pull with rollback on stash-pop conflicts.
  // Sprint 3.2: pre-pull dance is now async (spawnAgent-backed).
  // Sandbox prompts SKIP the pre-pull dance â€” the worktree was just branched
  // from the configured default branch and pulling/stash-popping into it is
  // both unnecessary and would muddy the live working tree's stash stack.
  let _coordinatorDependencyPrep = { ok: true, handled: false };
  if (!_sandboxCtx && !useAntigravity && !auditBypass && row.coordinator_id && _coordinatorCwdOverride
      && !/^COORDINATOR EXECUTION:/i.test(String(row.content || '').trim())) {
    _coordinatorDependencyPrep = await prepareCoordinatorSubtaskDependencies({
      projectRoot,
      queueEntryId: row.id,
      worktreePath: _coordinatorCwdOverride,
    });
    let _postDependencyLaunchGuard;
    try {
      _postDependencyLaunchGuard = assertCoordinatorChildLaunchable(row);
    } catch (guardErr) {
      _postDependencyLaunchGuard = { ok: false, childStatus: 'cleanup_required', reason: guardErr?.message || String(guardErr) };
    }
    if (_postDependencyLaunchGuard?.ok === false) {
      log(`[coordinator-guard] q${row.id} (${slug}): refusing spawn after dependency prep — ${_postDependencyLaunchGuard.reason}`);
      try { blockCoordinatorChildLaunch(row, _postDependencyLaunchGuard.childStatus || 'cancelled_with_parent', _postDependencyLaunchGuard.reason); } catch { /* best-effort */ }
      broadcastDeployEvent({ type: 'queue-updated', project: slug });
      releaseLock(sessionId);
      return _exitPreRegistration('coordinator-launch-guard-post-dependency', _postDependencyLaunchGuard.reason);
    }
    if (!_coordinatorDependencyPrep.ok) {
      const _prepMsg = `Coordinator dependency pre-spawn sync failed: ${_coordinatorDependencyPrep.error || 'unknown error'}`;
      log(`[coordinator-deps] queue_id=${row.id} slug=${slug}: ${_prepMsg}`);
      failLaunchSetup(_prepMsg, _prepMsg);
      _failCoordinatorChildDispatch(_prepMsg);
      releaseLock(sessionId);
      return _exitPreRegistration('coordinator-dependency-sync', _prepMsg);
    }
    if (_coordinatorDependencyPrep.handled) {
      log(`[coordinator-deps] queue_id=${row.id} slug=${slug}: merged ${(_coordinatorDependencyPrep.mergedParentBranches || []).length} parent branch(es) before spawn; skipping generic pre-pull`);
    }
  }
  if (!_sandboxCtx && !useAntigravity && !auditBypass && !isolatedSmokeRunnerEnabled) {
    const _dedicatedExecutionRoot = resolve(_executionRoot) !== resolve(projectRoot);
    const _claimedIsolatedExecution = Boolean(
      _dedicatedExecutionRoot
      && _isoRegistrationOwnership?.baselineCommit
      && _isoRegistrationOwnership?.runBranch,
    );
    if (!_coordinatorDependencyPrep.handled && _dedicatedExecutionRoot && !_claimedIsolatedExecution) {
      const _prePullResult = await _runLaunchStage(
        'pre_pull_sync',
        () => runIsolatedPrePromptSync(slug, row, _executionRoot, row.status || 'pending'),
      );
      if (_prePullResult?.blocked) {
        // Per-run sync restored this row to pending without ever taking the
        // canonical checkout lock. This is a deferral, not an unregistered launch.
        claim.released = true;
        _completeLaunchStage();
        releaseLock(sessionId);
        return _exitPreRegistration('pre-pull-sync', _prePullResult.reason || _prePullResult.error || 'Per-run pre-pull sync deferred the row.', undefined, { severity: 'info' });
      }
    }
    if (_claimedIsolatedExecution) {
      log(`[worktree-isolation] ${slug} q${row.id}: launch baseline already fixed at ${String(_isoRegistrationOwnership.baselineCommit).slice(0, 12)}; redundant pre-pull skipped`);
    }
    if (!_dedicatedExecutionRoot) {
      log(`[worktree-isolation] ${slug} q${row.id}: canonical pre-pull skipped because launch checkout ownership is integration-only`);
    }

    // Warn only: agents may intentionally inherit local changes, but the Queue
    // tab and logs should make that inheritance explicit before any CLI starts.
    if (_dedicatedExecutionRoot && !_claimedIsolatedExecution) {
      await _runLaunchStage(
        'repository_status',
        () => runGitPreflightDirtyCheck(slug, row, _executionRoot),
      );
    } else if (_claimedIsolatedExecution) {
      log(`[worktree-isolation] ${slug} q${row.id}: redundant dirty scan skipped after isolated worktree provisioning`);
    }
  } else if (useAntigravity) {
    log(`[agy-isolation] ${slug} q${row.id}: skipped canonical pre-pull/dirty inheritance; frozen base=${_antigravityClaim.canonical_head_at_claim.slice(0, 12)}`);
  } else if (auditBypass) {
    log(`[code] ${slug}: skipped git index, pre-pull, and dirty-worktree gates for audit/read-only prompt #${promptNumberFromRow(row) || row.id}`);
  } else if (isolatedSmokeRunnerEnabled) {
    log(`[release-gate] ${slug}: skipped unrelated pre-pull and dirty-worktree probes for deterministic smoke row q${row.id}`);
  }

  // Codex auto-loads AGENTS.md and Claude auto-loads CLAUDE.md from the
  // execution root, so #6850 converges the whole rule-file set for every runner
  // through the one authority. Materialize them BEFORE the repository ownership
  // snapshot so their expected path rewrite is launch baseline, not a false
  // concurrent edit created after ownership was frozen. Convergence is
  // non-destructive: custom files are preserved and reported, never rewritten.
  try {
    ensureAgentsMd(_executionRoot, projectConfig, slug);
  } catch (ruleErr) {
    // Codex has no fallback — without AGENTS.md it starts with no contract, so
    // keep failing the launch there. Every other runner receives the canonical
    // contract through prompt injection, so a disk-side failure must not block
    // the run or trigger a destructive emergency rewrite.
    if (useCodex) throw ruleErr;
    log(`[agent-rules] ${slug} q${row.id}: rule-file convergence skipped (${ruleErr.message}); the canonical contract is injected into the prompt instead.`);
  }

  // Capture latest commit hash BEFORE spawn to detect if this session produces a commit.
  // For sandbox prompts this snapshots the live project root (which we don't
  // expect to change) so the existing post-completion finalization keeps
  // working â€” sandbox commits live on the sub-branch and merge into the
  // session branch via runSandboxAccumulationMerge below.
  const _claimedIsolationBaseline = _isoRegistrationOwnership?.baselineCommit || null;
  // Launch-latency waste removal (mirrors the #6067 finalization-side fix): the
  // only consumer of this value is `.hash`. getLatestGitCommit(force:true)
  // spends THREE git spawns to produce it — the forced HEAD read plus
  // `diff-tree` and `show -s` for a files list and message nothing on this path
  // reads. _cheapHeadHash IS that same forced HEAD read (identical
  // `git log -1 --format=%h --no-merges`) and warms the same _gitHeadCache, so
  // the baseline hash is byte-identical and two spawns per launch disappear.
  const _gitBefore = _claimedIsolationBaseline
    ? { hash: _claimedIsolationBaseline }
    : {
      hash: await _runLaunchStage(
        'repository_snapshot',
        () => _cheapHeadHash(projectRoot, { force: true }),
      ),
    };
  const _hashBefore = _gitBefore?.hash || _claimedIsolationBaseline || null;
  const _ownedCanonicalRef = _isoRegistrationOwnership?.canonicalRef || _isolationClaimCtx?.canonicalRef || null;
  const _canonicalRefResult = _ownedCanonicalRef
    ? { status: 0, stdout: _ownedCanonicalRef }
    : await _runLaunchStage('repository_snapshot', () => execFileResult('git', ['symbolic-ref', '-q', 'HEAD'], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 5000,
      ...(process.platform === 'win32' && { windowsHide: true }),
    }));
  const _canonicalRef = _ownedCanonicalRef || (_canonicalRefResult.status === 0
    ? String(_canonicalRefResult.stdout || '').trim() || null
    : null);
  const _completionSourceNode = getLocalNodeName();

  // #4990 — establish the root lineage's durable byte/patch baseline before
  // any coding process receives the prompt. Fallbacks validate and inherit
  // this artifact; they never capture a fresh view of a shared worktree.
  let _protectedRunEnv = {};
  let _protectedRunTokenId = null;
  let _launchSnapshot = null;
  let _treeDebtClaimSnapshot = null;
  let _orbitWrittenContent = null;
  const _guardRetirement = _guardRetirementDecision({
    projectConfig,
    canonicalRoot: projectRoot,
    executionRoot: _executionRoot,
    telemetryRows: _isoListGuardRetirementTelemetry(getDb(), slug),
  });
  try {
    const _fastIsolatedSnapshotEligible = Boolean(
      _isoRegistrationOwnership?.baselineCommit
      && resolve(_executionRoot) !== resolve(projectRoot),
    );
    const _fallbackAttempt = Number(row?.fallback_attempt ?? row?.fallbackAttempt ?? 0) > 0
      || !!(row?.is_fallback ?? row?.isFallback);
    const _parentQueueRowId = row?.parent_queue_row_id ?? row?.parentQueueRowId ?? null;
    const _freshBaselineRedispatch = Number(row?.fresh_baseline_redispatch ?? row?.freshBaselineRedispatch ?? 0) === 1;
    const _missingProtectedBaseline = !row.initial_snapshot_id
      && (_fallbackAttempt || (_parentQueueRowId != null && !_freshBaselineRedispatch));
    const _fastSnapshotEligible = (isolatedSmokeRunnerEnabled || _fastIsolatedSnapshotEligible)
      && !_missingProtectedBaseline;
    const _writeHeadOnlySnapshot = ({ snapshotRow = row, repositoryRoot, snapshotsDir, rootQueueRowId = null, authoritativePromptNumber = null }) => {
      const head = _hashBefore || _isoRegistrationOwnership?.baselineCommit || null;
      const canonicalRoot = projectRepositoryBoundary(repositoryRoot)?.repositoryRoot || realpathSync.native(resolve(repositoryRoot));
      const gitExcludePath = resolveGitExcludePath(canonicalRoot);
      if (!gitExcludePath) throw new Error(`Cannot resolve Git ownership for isolated launch root: ${canonicalRoot}`);
      const commonGitDir = realpathSync(dirname(dirname(gitExcludePath)));
      const pathHash = value => createHash('sha256').update(String(value).toLowerCase()).digest('hex');
      const generatedBaseline = {};
      for (const generatedPath of ['AGENTS.md', 'ORBIT.md'].map(path =>
        _isoRegistrationOwnership?.projectRelativePath ? `${_isoRegistrationOwnership.projectRelativePath}/${path}` : path)) {
        const absolutePath = join(canonicalRoot, generatedPath);
        if (!existsSync(absolutePath)) continue;
        const bytes = readFileSync(absolutePath);
        generatedBaseline[generatedPath] = {
          kind: 'file',
          hash: createHash('sha256').update(bytes).digest('hex'),
          size: bytes.byteLength,
        };
      }
      return writeSnapshotAtomic({
        schemaVersion: REPOSITORY_SNAPSHOT_SCHEMA_VERSION,
        snapshotId: randomUUID(),
        rootQueueRowId: Number(rootQueueRowId || snapshotRow.root_queue_row_id || snapshotRow.id),
        authoritativePromptNumber: String(authoritativePromptNumber || snapshotRow.authoritative_prompt_number || snapshotRow.prompt_number || snapshotRow.id),
        capturedAt: new Date().toISOString(),
        repository: {
          rootHash: pathHash(canonicalRoot),
          commonGitDirHash: pathHash(commonGitDir),
          rootBasename: basename(canonicalRoot),
        },
        head,
        baselineHead: head,
        startedAt: new Date().toISOString(),
        baselineDirtyPaths: [],
        indexIdentity: null,
        statusIdentity: null,
        tracked: {},
        stagedPaths: [],
        unstagedPaths: [],
        untracked: {},
        generatedBaseline,
        submodules: [],
        nestedRepositories: [],
        exclusions: _fastIsolatedSnapshotEligible
          ? { isolatedWorktree: 'baseline guaranteed by claimed worktree ownership' }
          : { deterministicSmoke: 'head-only' },
      }, snapshotsDir);
    };
    const _ensureHeadOnlySnapshot = async ({ row: snapshotRow, repositoryRoot, snapshotsDir }) => {
      if (snapshotRow.initial_snapshot_id) {
        return { created: false, snapshot: readRepositorySnapshot(snapshotRow.initial_snapshot_id, snapshotsDir) };
      }
      return { created: true, snapshot: _writeHeadOnlySnapshot({ snapshotRow, repositoryRoot, snapshotsDir }) };
    };
    const _createHeadOnlyAttemptSnapshot = async (options) => _writeHeadOnlySnapshot({
      ...options,
      snapshotRow: row,
    });
    const provisioned = await _runLaunchStage('repository_snapshot', () => provisionProtectedRunLaunch({
      row: { ...row, session_id: sessionId },
      repositoryRoot: _executionRoot,
      snapshotsDir: repositorySnapshotsDir,
      ...(_fastSnapshotEligible ? {
        ensureSnapshot: _ensureHeadOnlySnapshot,
        createSnapshot: _createHeadOnlyAttemptSnapshot,
      } : {}),
    }));
    _launchSnapshot = provisioned.rootSnapshot;
    // Launch-latency: the snapshot capture immediately above already ran
    // `git status --porcelain=v2 -z --untracked-files=all` against this exact
    // root (src/repository-snapshot.js — statusIdentity is its hash), and the
    // tree-debt observation used to re-run the byte-identical command against
    // the same root microseconds later. That second full-tree scan is the
    // expensive half of `repository_snapshot` on a large working tree. Reuse
    // the scan the attempt already paid for; the check itself is unchanged and
    // still happens exactly once. A null reading means this attempt did NOT
    // capture a scan (an existing snapshot was read back from disk, or a
    // head-only synthetic snapshot was written) — never "the tree is clean" —
    // so that case still performs the real scan.
    const _reusableClaimPorcelain = _fastIsolatedSnapshotEligible
      ? null
      : capturedStatusPorcelainV2(provisioned.rootSnapshot);
    _treeDebtClaimSnapshot = _fastIsolatedSnapshotEligible
      ? { treeDebtStatus: 'captured', entries: [], source: 'isolated-claim-baseline' }
      : _reusableClaimPorcelain != null
        ? {
          treeDebtStatus: 'captured',
          entries: parsePorcelainV2Z(_reusableClaimPorcelain),
          source: 'launch-snapshot-scan-reuse',
        }
        : await _runLaunchStage(
            'repository_snapshot',
            () => captureTreeSnapshot(_executionRoot, { allowDuringHeavyOp: claim.heavyOpLabel }),
        );
    const _orbitWrittenController = new AbortController();
    _orbitWrittenAbort = _orbitWrittenController;
    try {
      _orbitWrittenContent = typeof captureOrbitWrittenContent === 'function'
        ? await _runLaunchStage(
          'orbit_written_content',
          () => captureOrbitWrittenContent(_executionRoot, { signal: _orbitWrittenController.signal }),
        )
        : null;
    } finally {
      _orbitWrittenAbort = null;
    }
    const _lineageStart = queueSetPromptLineageStart(
      row.id,
      _hashBefore,
      provisioned.rootSnapshot.snapshotId,
      claim.launchAttemptId,
    );
    const _attemptSnapshot = queueSetPromptAttemptLaunchSnapshot(
      row.id,
      provisioned.attemptSnapshot.snapshotId,
      claim.launchAttemptId,
    );
    if (!_lineageStart?.ok || !_attemptSnapshot?.ok) {
      const _snapshotOwnershipError = new LaunchAttemptOwnershipError('repository_snapshot');
      failLaunchSetup(_snapshotOwnershipError.message, _snapshotOwnershipError.message);
      releaseLock(sessionId);
      return _exitPreRegistration('repository-snapshot-ownership', _snapshotOwnershipError.message);
    }
    _protectedRunEnv = provisioned.env;
    _protectedRunTokenId = provisioned.protectedRun?.tokenId || null;
    row.protected_run_token_id = _protectedRunTokenId;
    rowMetadata.worktreeGuardRetirement = _guardRetirement;
    queueMergeMetadata(row.id, { worktreeGuardRetirement: _guardRetirement });
    log(provisioned.guardRetired
      ? `[protected-run] ${slug} q${row.id}: shared-tree guard retired for verified isolated execution (${_executionRoot})`
      : `[repository-snapshot] ${slug} q${row.id}: ownership=${provisioned.rootSnapshot.snapshotId} attempt=${provisioned.attemptSnapshot.snapshotId} root=q${provisioned.rootSnapshot.rootQueueRowId} head=${provisioned.rootSnapshot.head || 'none'}`);

    // #6108 — inject a run-scoped post-commit observer before the coding CLI
    // starts. It records the exact commit event; finalization no longer has to
    // guess ownership by scanning whatever else landed during the run.
    const _commitRecordIdentity = {
      runToken: _isoRegistrationOwnership?.runToken
        || _antigravityClaim?.run_token
        || row.launch_attempt_id
        || sessionId,
      runBranch: _isoRegistrationOwnership?.runBranch
        || _antigravityClaim?.execution_branch
        || _chainCtx?.branchName
        || null,
      baselineCommit: _isoRegistrationOwnership?.baselineCommit
        || _antigravityClaim?.canonical_head_at_claim
        || provisioned.attemptSnapshot?.head
        || provisioned.rootSnapshot?.head
        || _hashBefore,
    };
    _commitRecorder = await provisionRunCommitRecorder({
      queueRowId: row.id,
      project: slug,
      worktreePath: _executionRoot,
      repositoryScope: _isoRegistrationOwnership,
      baselineCommit: _commitRecordIdentity.baselineCommit,
      runToken: _commitRecordIdentity.runToken,
      launchAttemptId: row.launch_attempt_id || null,
      runBranch: _commitRecordIdentity.runBranch,
      queueDbPath: queueDb,
      promptNumber: row.authoritative_prompt_number || row.prompt_number,
      env: _protectedRunEnv,
    });
    _protectedRunEnv = _commitRecorder.env;
    rowMetadata.commitAttributionRecord = _commitRecorder.metadata;
    row.metadata = rowMetadata;
    queueMergeMetadata(row.id, { commitAttributionRecord: _commitRecorder.metadata });
    log(`[commit-record] ${slug} q${row.id}: armed post-commit attribution for run=${String(_commitRecordIdentity.runToken).slice(0, 12)} base=${String(_commitRecordIdentity.baselineCommit).slice(0, 12)}`);
    // Fleet is observation-only. This schedules a bounded background call and
    // returns synchronously; its result cannot change launch or guard state.
    try {
      _schedulePromptFleetIntent?.({
        row,
        slug,
        projectConfig,
        canonicalRef: _canonicalRef,
        worktreePath: _isolatedRunWorktree || _chainCtx?.worktreePath || null,
      });
    } catch (fleetError) {
      log(`[memtrace-fleet] ${slug} q${row.id} intent observation skipped: ${fleetError?.message || fleetError}`);
    }
  } catch (snapshotError) {
    if (_isFatalLaunchStageError(snapshotError)) {
      throw _throwPreRegistration('repository-snapshot', snapshotError.message, snapshotError);
    }
    const outcome = snapshotFailureOutcome(snapshotError);
    const reason = repositoryOverlapReason(outcome, {
      failureEvidence: snapshotFailureEvidence(snapshotError, 'provision-protected-run'),
    });
    const diagnostic = `${outcome}: ${snapshotError?.message || snapshotError}`;
    failLaunchSetup(diagnostic, reason.headline);
    queueSetTerminalReason(row.id, reason);
    releaseLock(sessionId);
    return _exitPreRegistration('repository-snapshot', diagnostic);
  }

  try {
    const cleanTree = evaluateCleanWorktreePrecondition(rowMetadata, _launchSnapshot);
    rowMetadata.requiresCleanWorktree = cleanTree.requiresCleanWorktree;
    rowMetadata.cleanWorktreeReason = cleanTree.cleanWorktreeReason;
    if (cleanTree.shouldStop) {
      const message = `This task requires a clean repository because ${cleanTree.cleanWorktreeReason}. Orbit did not alter any existing changes.`;
      failLaunchSetup(message, message);
      releaseLock(sessionId);
      return _exitPreRegistration('clean-worktree-precondition', message);
    }
  } catch (cleanMetadataError) {
    const message = `Invalid structured clean-worktree metadata: ${cleanMetadataError?.message || cleanMetadataError}`;
    failLaunchSetup(message, message);
    releaseLock(sessionId);
    return _exitPreRegistration('clean-worktree-metadata', message);
  }

  // A re-run of this row (Retry button / stall re-claim reuses the SAME id)
  // must not be judged against the previous attempt's result file — finalize
  // preserves existing files (_writeResultFileAtomicIfAbsent), so a stale
  // exit/commits=0 snapshot permanently pins a later successful retry to
  // 'failed' (q8447 retried and shipped #512 as f976f2c yet finalized FAILED,
  // 2026-07-07). A fresh spawn owns a fresh result file.
  try {
    const _staleResultPath = _resultFilePathForRow(projectRoot, row.id);
    if (_staleResultPath && existsSync(_staleResultPath)) {
      rmSync(_staleResultPath, { force: true });
      log(`[run-result] ${slug}: removed stale result file for queueRow=${row.id} before spawn`);
    }
  } catch (staleErr) {
    log(`[run-result] ${slug}: failed to remove stale result file for queueRow=${row.id} — ${staleErr?.message || staleErr}`);
  }

  await _enterLaunchStage('prompt_preparation');
  // Compute effective prompt content before spawn so it can be passed as a positional arg to Gemini.
  const _first10Lines = (row.content || '').split(/\r?\n/).slice(0, 10).map(l => l.trim()).filter(l => l);
  const _titleLineB = _first10Lines[0] || '';
  // #4034: explicit opt-out. A `no-coordinator: true` line in the first 10
  // lines forces coordinator mode off regardless of the tag or title, so the
  // user can write a normal implementation prompt *about* the coordinator
  // feature without tripping detection.
  const _isNoCoordinatorTag = _first10Lines.some(l => /^no-coordinator\s*:\s*true\s*$/i.test(l));
  const _isCoordinatorPromptTag = _first10Lines.some(l => /^coordinator\s*:\s*true\s*$/i.test(l));
  // #4034: narrowed title detection. Only fire when "Coordinator:" is the
  // first word of the description (start of line or immediately after the
  // em/en-dash that follows the prompt number), not anywhere mid-title.
  // "Coordinator: decompose X" triggers; "Fix the Coordinator merge bug" does not.
  const _isCoordinatorPromptTitle = /(?:^|[â€”â€“-]\s*)Coordinator\s*:/i.test(_titleLineB);
  // #5140: once an ambiguity answer exists, it is the sole typing authority.
  // Detection may ask, but title/header keyword detection may never override
  // the submitter's recorded standard/coordinator answer at launch time.
  const _recordedCoordinatorAnswer = row.coordinator_answer === 1
    ? true
    : row.coordinator_answer === 0
    ? false
    : null;
  const _detectedCoordinatorPrompt = _isCoordinatorPromptTag || _isCoordinatorPromptTitle;
  const _isCoordinatorPrompt = _recordedCoordinatorAnswer == null
    ? (!_isNoCoordinatorTag && _detectedCoordinatorPrompt)
    : _recordedCoordinatorAnswer;
  if (_recordedCoordinatorAnswer == null && _isNoCoordinatorTag && _detectedCoordinatorPrompt) {
    log(`[runner] ${slug}: coordinator mode suppressed by 'no-coordinator: true' tag`);
  }
  if (_isCoordinatorPrompt) {
    const coordinatorSource = _recordedCoordinatorAnswer === true
      ? `confirmation-action:${row.coordinator_confirmation_action_id || 'unknown'}`
      : (_isCoordinatorPromptTag ? 'tag' : 'title');
    log(`[runner] ${slug}: coordinator mode: triggered by ${coordinatorSource}`);
  } else if (_recordedCoordinatorAnswer === false) {
    log(`[runner] ${slug}: standard mode: copied from confirmation-action:${row.coordinator_confirmation_action_id || 'unknown'}`);
  }
  if (_recordedCoordinatorAnswer == null && _isCoordinatorPrompt && _isCoordinatorPromptTitle && !_isCoordinatorPromptTag) {
    log(`[runner] ${slug}: coordinator detected via title prefix â€” 'coordinator: true' tag missing from prompt (add it to follow proper format)`);
  }
  const _agentPromptNumber = completionPromptNumberFromRow(row);
  const _agentPromptRow = buildGhostShipGuardRow(slug, row, _agentPromptNumber);
  const _auditTitleWord      = (_first10Lines[0] || '').replace(/^(\[[^\]]+\]\s*)?(prompt\s*#\d+[a-z]?\s*[â€”-]\s*)/i, '').trim();
  const _isAuditPrompt       = /^(audit|diagnostic)/i.test(_auditTitleWord);
  const _coordinatorPrependBlock = _isCoordinatorPrompt
    ? `âš ï¸ COORDINATOR PROMPT â€” YOUR FIRST AND ONLY FIRST ACTION:\n\nDo NOT write any code. Do NOT edit any files. Do NOT proceed with implementation.\n\nYour ONLY first action is to call the orbit_decompose MCP tool with the task \nbreakdown described in this prompt. Create a coordinator job first. Everything \nelse comes after orbit_decompose returns a coordinator job ID.\n\nFailing to call orbit_decompose first = CRITICAL WORKFLOW VIOLATION.\n\n--- ORIGINAL PROMPT FOLLOWS ---\n`
    : '';
  const _effectiveContent = _coordinatorPrependBlock + (_agentPromptRow?.content || '')
    + (_nativeVerification ? nativeVerificationInstructions(_nativeVerification) : '');
  if (_isCoordinatorPrompt) log(`[runner] ${slug}: coordinator prompt detected â€” prepending orbit_decompose enforcement block`);

  // #1381: Periodic CLAUDE.md re-read reminder every 10 prompts per project.
  // Skip for audit/diagnostic prompts (no implementation work to drift from).
  let _finalEffectiveContent = _effectiveContent;
  if (!_isAuditPrompt) {
    try {
      const _remCount = Number(config.projects[slug]?.settings?.promptsSinceClaudeMdReminder) || 0;
      if (_remCount >= 10) {
        const _claudeMdPath = join(projectRoot, 'CLAUDE.md').replace(/\\/g, '/');
        const _globalClaudeMdPath = join(homedir(), '.claude', 'CLAUDE.md').replace(/\\/g, '/');
        const _reminderBlock = `âš ï¸ PERIODIC CONTEXT REFRESH â€” READ BEFORE PROCEEDING\n\nYou are 10+ prompts into this session. Before executing the task below, you MUST:\n\n1. Re-read ${_claudeMdPath} in full\n2. Re-read ${_globalClaudeMdPath} (global rules) if it exists\n3. Confirm you are following all conventions, numbering rules, and project-specific instructions defined there\n\nDo not skip this step. The task follows below.\n\n---\n\n`;
        _finalEffectiveContent = _reminderBlock + _effectiveContent;
        log(`[CLAUDE.md Reminder] Injected for project ${slug} after ${_remCount} prompts`);
        // Reset counter immediately on injection (not after completion)
        try {
          const _remDiskCfg = loadConfig();
          if (_remDiskCfg.projects[slug]) {
            if (!_remDiskCfg.projects[slug].settings) _remDiskCfg.projects[slug].settings = {};
            _remDiskCfg.projects[slug].settings.promptsSinceClaudeMdReminder = 0;
            saveConfig(_remDiskCfg);
          }
          if (config.projects[slug]) {
            if (!config.projects[slug].settings) config.projects[slug].settings = {};
            config.projects[slug].settings.promptsSinceClaudeMdReminder = 0;
          }
        } catch (_remSaveErr) { log(`[CLAUDE.md Reminder] counter reset failed (non-fatal): ${_remSaveErr.message}`); }
      }
    } catch (_remErr) { log(`[CLAUDE.md Reminder] check failed (non-fatal): ${_remErr.message}`); }
  }
  // #1759: prepend the sandbox preamble at the top of the prompt content
  // sent to the agent. Verbatim per spec v1.3 â€” must appear before any
  // other prepend (coordinator, CLAUDE.md reminder) that already wraps the
  // raw row.content. We intentionally re-wrap _finalEffectiveContent so the
  // sandbox warning is the very first text the agent sees.
  if (_sandboxCtx) {
    _finalEffectiveContent = _SANDBOX_PREAMBLE + '\n' + _finalEffectiveContent;
  }
  const _parkedQuestion = String(row.needs_input_question || '').trim();
  const _parkedAnswer = String(row.needs_input_answer || '').trim();
  if (_parkedQuestion && _parkedAnswer) {
    // This is intentionally dispatch-only. The stored prompt remains exactly
    // what the operator approved; an answer to the agent's own question is a
    // continuation record, not a prompt amendment or a new approval subject.
    _finalEffectiveContent = [
      '--- ORBIT NEEDS-INPUT RESPONSE ---',
      'Continue the approved task below. The prior agent paused only to ask this question.',
      `Question: ${_parkedQuestion}`,
      `Operator response: ${_parkedAnswer}`,
      'Treat this response as context for the existing task, not as a scope change.',
      '--- END ORBIT NEEDS-INPUT RESPONSE ---',
      '',
      _finalEffectiveContent,
    ].join('\n');
  }
  // Queue registration happens against the persistent project root before a
  // per-run worktree exists. Resolve the one diary storage location only now,
  // after the execution root is selected, so an agent cannot mistake its
  // worktree-relative context/diaries for the viewer's registered location.
  if (_finalEffectiveContent.includes('## ORBIT RUN DIARY')) {
    try {
      const _diaryOptions = resolveDiaryInstructionOptions({ project: projectConfig, content: _finalEffectiveContent })
        || resolveDiaryQueueOptions({ project: projectConfig, diary: true });
      _finalEffectiveContent = appendDiaryExecutionInstruction({
        content: _finalEffectiveContent,
        diaryOptions: _diaryOptions,
        assignedNumber: assignedRowNumber,
        executionRoot: _executionRoot,
      });
    } catch (error) {
      // The queue-time registration is already authoritative. Preserve the
      // original instruction rather than fabricating a second path if config
      // was changed after the row was approved.
      log(`[diary] ${slug} q${row.id}: execution location injection skipped — ${error?.message || error}`);
    }
  }
  const _verifiedRunToken = _isoRegistrationOwnership?.runToken
    || _antigravityClaim?.run_token
    || row.run_token
    || randomUUID();
  const _reportDelivery = prepareRunReport({ root: _executionRoot, queueRowId: row.id,
    launchAttemptId: claim.launchAttemptId, project: slug, runToken: _verifiedRunToken });
  rowMetadata.reportDelivery = _reportDelivery;
  queueMergeMetadata(row.id, { reportDelivery: _reportDelivery });
  const _agentPromptComposition = {};
  const _compositionRunner = runner === 'codewhale'
    ? 'codewhale'
    : Object.prototype.hasOwnProperty.call(API_EXECUTOR_PROVIDERS, resolvedProvider)
      ? 'api-executor'
      : runner;
  const _promptExecutionMode = (_chainCtx?.active && !_chainCtx.refused && _chainCtx.chainRecordMode === 'persistent_worktree')
    ? 'persistent_worktree'
    : resolve(_executionRoot) === resolve(projectRoot)
      ? 'shared'
      : 'isolated';
  const _codexRunAnchor = useCodex
    ? `${_CODEX_RUN_ANCHOR_PREFIX}${slug}:${row.id}:${sessionId}:${randomUUID()}`
    : null;
  let _boardDigest = null;
  try {
    _boardDigest = await buildBoardContextDigest?.({
      boardsDir,
      projectSlug: slug,
      projectId: projectConfig?.id || null,
      config,
      projectConfig,
    });
  } catch (error) {
    log(`[boards] digest injection skipped for ${slug}: ${error?.message || error}`);
  }
  // #8590 — two scorecard lines for this agent: its shipped rate here for this
  // task category (5-run floor) and the tool it stalled on most recently.
  let _scorecardContext = null;
  try {
    const _scorecard = scorecardSessionContext(getDb(), {
      project: slug,
      model: rowMetadata.resolvedModel || effectiveModel || row.model || null,
      content: row.content || _finalEffectiveContent,
    });
    if (_scorecard) {
      _scorecardContext = _scorecard.block;
      recordScorecardSurfaceEvent(SURFACE_SESSION_CONTEXT, 'shown');
    }
  } catch (error) {
    log(`[agent-scorecard] session context skipped for ${slug}: ${error?.message || error}`);
  }
  if (_isoRegistrationOwnership?.projectRelativePath) {
    _finalEffectiveContent += `\n\n## Registered nested project Git scope\nGit top-level: ${_isoRegistrationOwnership.repositoryRoot}\nManaged Git checkout: ${_isoRegistrationOwnership.worktreePath}\nProject cwd: ${_executionRoot}\nStage and commit only these repository-relative paths: ${JSON.stringify(_isoRegistrationOwnership.allowedRepositoryPaths)}. An empty path authorizes the named parent repository. Keep context, instructions, completion identity and ordinary edits rooted in this project. Preserve unrelated dirty canonical files and symlinks. Named external read paths: ${JSON.stringify(_isoRegistrationOwnership.externalReadPaths || [])}. Named external reconciliation paths: ${JSON.stringify(_isoRegistrationOwnership.externalWritePaths || [])}. These explicit approved scopes extend the generic active-project rule only for this prompt.\n`;
  }
  const _launchPreambleInputs = await runLaunchWorkerTask('preamble', {
    projectConfig, projectPath: _executionRoot, promptContent: _finalEffectiveContent,
    projectSlug: slug, runner: _compositionRunner,
  });
  // Claude's Linux sandbox hides the canonical checkout behind a writable
  // tmpfs, so its STEP 3 ff-merge would move the canonical ref and index while
  // the files vanish. Only that runner/platform pair gets the Orbit-integrates
  // instruction; macOS and Codex sandboxes refuse the write instead.
  const _canonicalCheckoutHidden = process.platform === 'linux'
    && _compositionRunner === 'claude'
    && _linkedGitLaunch('claude').sandboxed === true;
  const _promptCompositionOptions = {
    canonicalCheckoutHidden: _canonicalCheckoutHidden,
    lifecyclePublication: Boolean(_nativeVerification),
    publicationContract: resolvePublicationContract({ row: { ...row, metadata: rowMetadata }, projectConfig }),
    launchPreambleInputs: _launchPreambleInputs,
    isCodeSession: true,
    assignedPromptNumber: assignedRowNumber,
    launchAttemptId: row.launch_attempt_id,
    originalPromptNumber: originalRowNumber,
    runner: _compositionRunner,
    lifecycleMode: codingLifecycleMode({ row, sandbox: !!_sandboxCtx, coordinator: !!row.coordinator_id }),
    codingCapable: writeCapableRun,
    hasIsolatedGitIndex: !!_protectedRunEnv.GIT_INDEX_FILE,
    // #6025 — chain behavior comes from the declared chain record.
    chainRecordMode: (_chainCtx?.active && !_chainCtx.refused) ? _chainCtx.chainRecordMode : null,
    executionMode: _promptExecutionMode,
    boardDigest: _boardDigest,
    scorecardContext: _scorecardContext,
  };
  // Compose once before the briefing so its fixed PTY reserve is subtracted
  // from the actual dispatch payload rather than guessed from task text.
  const _baselineAgentPrompt = composeQueuedAgentPrompt({
    applyAgentPreamble,
    projectConfig,
    executionRoot: _executionRoot,
    promptContent: _finalEffectiveContent,
    projectSlug: slug,
    options: {
      ..._promptCompositionOptions,
      compositionMetadata: {},
    },
    runAnchor: _codexRunAnchor,
  });
  let _findingsBriefingMode = 'on';
  try {
    _findingsBriefingMode = await selectProjectFindingsBriefingMode({
      config,
      project: slug,
      projectConfig,
      loadConfig,
      db: getDb(),
      runId: row.id,
    });
  } catch (error) {
    log(`[findings] mode selection failed for ${slug}: ${error?.message || error}`);
  }
  let _findingsBriefing;
  try {
    _findingsBriefing = await prepareProjectFindingsBriefingForMode({
      mode: _findingsBriefingMode,
      db: getDb(),
      project: slug,
      projectConfig,
      runId: row.id,
      promptText: [_finalEffectiveContent, _boardDigest].filter(Boolean).join('\n\n'),
      canonicalRoot: projectRoot,
      basePromptCharacters: _baselineAgentPrompt.payload.length,
      findingsHome: getProjectFindingsRuntimeNode(slug),
      codeSearch: typeof memtraceProxy?.search === 'function'
        ? searchArgs => memtraceProxy.search({ ...searchArgs, project_slug: slug })
        : null,
      memtraceEnabled: config?.memtrace?.enabled === true,
    });
  } catch (error) {
    log(`[findings] briefing unavailable for ${slug}: ${error?.message || error}`);
    _findingsBriefing = {
      block: 'Findings briefing unavailable; continue the task without it.',
      record: { includedIds: [], excludedForBudgetIds: [], tokenCount: 0, canonicalCommitChecked: null, degraded: true, mode: 'unavailable' },
    };
  }
  const _agentSpawnPayloadCeiling = getQueuedSpawnPayloadByteCeiling(config);
  const _reportContract = runReportContract(_reportDelivery, { ultracode: _ultracodeRequested });
  const _composedAgentPrompt = composeQueuedAgentPromptWithinBudget({
    applyAgentPreamble,
    projectConfig,
    executionRoot: _executionRoot,
    promptContent: _finalEffectiveContent,
    projectSlug: slug,
    options: {
      ..._promptCompositionOptions,
      compositionMetadata: _agentPromptComposition,
      findingsBriefing: _findingsBriefing.block,
    },
    runAnchor: _codexRunAnchor,
  }, {
    payloadSuffix: _reportContract,
    byteCeiling: _agentSpawnPayloadCeiling,
  });
  const _agentEffectiveContent = _composedAgentPrompt.basePayload + _reportContract;
  const _codexAgentEffectiveContent = _composedAgentPrompt.payload + _reportContract;
  const _codexLastMessagePath = useCodex
    ? join(projectRoot, '.orbit', 'runs', `codex-last-message-${row.id}-${randomUUID()}.txt`)
    : null;
  const _agentSpawnPayload = _codexAgentEffectiveContent;
  const _agentSpawnPayloadBytes = Buffer.byteLength(_agentSpawnPayload || '', 'utf8');
  if (useCodex && _codexRunAnchor) {
    _agentPromptComposition.codexRunAnchorBytes = _agentPromptComposition.runAnchorBytes;
    // Recovery identity belongs to the durable queue row, never the mutable
    // activeCodeProcesses entry. Store the exact injected prompt suffix and
    // its dedicated output path with the row before the child can exit.
    _agentPromptComposition.codexRunAnchor = _codexRunAnchor;
    _agentPromptComposition.codexLastMessagePath = _codexLastMessagePath;
  }
  _agentPromptComposition.finalPayloadBytes = _agentSpawnPayloadBytes;
  _agentPromptComposition.payloadCeilingBytes = _agentSpawnPayloadCeiling;
  _agentPromptComposition.needsInputAnswerIncluded = Boolean(_parkedQuestion && _parkedAnswer);
  rowMetadata.findingsBriefing = _findingsBriefing.record;
  rowMetadata.agentPromptComposition = _agentPromptComposition;
  row.metadata = rowMetadata;
  try { getDb().prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(rowMetadata), row.id); } catch { /* non-critical */ }
  if (_agentSpawnPayloadBytes > _agentSpawnPayloadCeiling) {
    // #7189 — Cadenze #292b (q11646) burned three identical automatic launch
    // attempts on a 31863-byte payload against a 30000-byte ceiling before
    // parking as launch_failed. The payload size is deterministic (same
    // prompt, same injected context every attempt), so a retry cannot
    // succeed where the first attempt didn't — refuse on this first
    // detection instead of consuming the automatic retry budget.
    const _oversizeBreakdown = [
      ['system/rules', _agentPromptComposition.blockBytes],
      ['task body', _agentPromptComposition.taskBodyBytes],
      ['finalization contract', _agentPromptComposition.finalizationContractBytes],
      ['policy', _agentPromptComposition.policyBytes],
      ['board digest', _agentPromptComposition.boardDigestBytes],
      ['findings briefing', _agentPromptComposition.findingsBriefingBytes],
      ['run anchor', _agentPromptComposition.runAnchorBytes],
    ].filter(([, bytes]) => Number.isFinite(bytes) && bytes > 0)
      .map(([label, bytes]) => `${label}=${bytes}b`)
      .join(', ');
    const _oversizeReason = `Queued spawn payload too large: ${_agentSpawnPayloadBytes} bytes exceeds ${_agentSpawnPayloadCeiling} byte ceiling (injected context: ${_oversizeBreakdown || 'no breakdown available'}). This is deterministic and will not succeed on retry.`;
    log(`[runner] prompt #${row.id}: ${_oversizeReason}`);
    failLaunchSetup(_oversizeReason, _oversizeReason, { maxAttempts: 1 });
    releaseLock(sessionId);
    return _exitPreRegistration('prompt-payload', _oversizeReason);
  }

  let child;
  // Replaces the spawn-auth path-only diagnostic with a per-attempt snapshot;
  // no watcher, refresh, or new lifecycle policy. The file can still race the CLI.
  let _claudeCredentialObservation = null;
  let _nodeBin;
  let _agentSpawnCommand = null;
  let _agentSpawnArgs = [];
  let _agentSpawnCwd = null;
  let _codexSpawnDisplay = null;
  let _codexStdoutReader = null;
  let _codexCwdInfo = null;
  let _codexRunCwd = null;
  let _codexPtySpawnTrace = null;
  let _codexPtyFirstTurnDetected = false;
  let _codexPtyFirstTurnDetectedAt = null;
  let _codexPtyFirstTurnLogged = false;
  let _codexPtyFirstTurnTail = '';
  let _codexPtyStderrTail = '';
  let _codexPtyLaunchFailure = null;
  let _agentFirstOutputSeen = false;
  let _agentStdinClosedBeforeFirstOutput = false;
  // #4682 — deferred Codex PTY stdin close: instrumentation + the orchestrator
  // that owns the deferred close (assigned only in the Codex interactive-PTY
  // spawn branch; stays null for every other runner/path).
  let _agentStdinClosedBeforeFirstTurn = false;
  let _codexPtyStdinCloser = null;
  let _codexPretrustFailed = false;
  let _claudePretrustFailed = false;
  let _antigravityPretrustFailed = false;
  let _antigravitySessionCapSec = null;
  // #4960 — spawn-mode capture (PTY-vs-headless cost guard). Anthropic is metering
  // headless (--print) at API rates while the PTY/interactive launch runs on the
  // Claude subscription, so a SILENT headless fallback quietly bills API dollars.
  // These capture/persist/surface the decision ONLY — they never change which mode
  // is chosen. _spawnPretrustFailMsg carries the pretrust throw message (discarded
  // by the *PretrustFailed booleans) so the fallback reason can name the cause.
  let _spawnPretrustFailMsg = null;
  // Populated at each runner's [pty-diag] decision point (and re-recorded if a PTY
  // spawn later throws and falls back). Read by both finalize writers (handleProcessExit
  // and, via the entry, the parked-PTY git-verdict path) so the run result file records it.
  let _spawnDecisionRecord = { spawnMode: null, ptyFallbackReason: null };
  let _spawnFallbackSurfaced = false;
  let _childObservation = null;
  let _coordSubtaskId = null;
  let _coordLatencyFirstOutputLogged = false;
  const _coordToolNames = new Map(); // tool_use_id â†’ name for readable tool_result lines
  let _noOutputTimer = null;
  let stderrBuf = '';
  let stdoutTail = '';   // rolling buffer â€” captures last ~8KB for result extraction
  // Separate from stdoutTail on purpose. stdoutTail is what auth-loss detection, failure
  // sniffing and the session-result fallback read, and they all want RECENT output; this
  // one exists solely to hold the completion report, which needs the opposite policy.
  const _reportWindow = createReportCaptureWindow();
  let _sentinelDetected = false;  // true once NEEDS_INPUT sentinel found in output
  let _sentinelQuestion = '';     // extracted question text from sentinel
  let _sentinelRaw = '';          // #2352: raw sentinel JSON match (full m[0])
  let _stdoutLineBuf = '';        // line buffer for sentinel scanning
  let _assistantText = '';        // accumulated assistant text (from stream-json deltas)
  let _antigravityHeartbeat = null;
  // Imported for tests and shared normalization; kept here as a local alias
  // because older code paths refer to the runner-local name.
  const SENTINEL_RE = NEEDS_INPUT_SENTINEL_RE;
  let _antigravityReadline = null;
  let _exitHandled = false;
  let _exitObservation = null;
  let _operatorCancellationObservedAtExit = false;
  let _liveMonitorTerminationObservedAtExit = false;
  let _provenDeadAwaitingInputObservedAtExit = false;
  let _pendingExitTimer = null;
  let _agyIntegrationResult = null;
  let _agyIsolationCleanupStarted = false;
  let _isolatedRunExitHandled = false;
  let _linkedDependencyDriftRecorded = false;
  let _childObservationTarget = null;
  // Explicit process-exit seam. Accessors preserve the live bindings that
  // the former nested handler observed while making every dependency visible.
  const _processExitContext = {
    get _agentFirstOutputSeen() { return _agentFirstOutputSeen; },
    get _agentStdinClosedBeforeFirstOutput() { return _agentStdinClosedBeforeFirstOutput; },
    get _agentStdinClosedBeforeFirstTurn() { return _agentStdinClosedBeforeFirstTurn; },
    get _agyIntegrationResult() { return _agyIntegrationResult; },
    set _agyIntegrationResult(value) { _agyIntegrationResult = value; },
    get _antigravityClaim() { return _antigravityClaim; },
    get _antigravityHeartbeat() { return _antigravityHeartbeat; },
    get _antigravityReadline() { return _antigravityReadline; },
    set _antigravityReadline(value) { _antigravityReadline = value; },
    get _assistantText() { return _assistantText; },
    set _assistantText(value) { _assistantText = value; },
    get _chainCtx() { return _chainCtx; },
    get _cleanupAgyIsolationAfterExit() { return _cleanupAgyIsolationAfterExit; },
    get _codexLastMessagePath() { return _codexLastMessagePath; },
    get _codexLaunchAccepted() { return _codexLaunchAccepted; },
    get _codexLaunchAcceptedAt() { return _codexLaunchAcceptedAt; },
    get _codexLaunchNotAcceptedCopy() { return _codexLaunchNotAcceptedCopy; },
    get _codexPtyFirstTurnDetected() { return _codexPtyFirstTurnDetected; },
    get _codexPtyFirstTurnLogged() { return _codexPtyFirstTurnLogged; },
    set _codexPtyFirstTurnLogged(value) { _codexPtyFirstTurnLogged = value; },
    get _codexPtyFirstTurnTail() { return _codexPtyFirstTurnTail; },
    get _codexPtyLaunchFailure() { return _codexPtyLaunchFailure; },
    set _codexPtyLaunchFailure(value) { _codexPtyLaunchFailure = value; },
    get _codexPtySpawnTrace() { return _codexPtySpawnTrace; },
    get _codexPtyStderrTail() { return _codexPtyStderrTail; },
    get _codexPtyStdinCloser() { return _codexPtyStdinCloser; },
    get _codexRunAnchor() { return _codexRunAnchor; },
    get _codexStdoutReader() { return _codexStdoutReader; },
    set _codexStdoutReader(value) { _codexStdoutReader = value; },
    get _coordSubtaskId() { return _coordSubtaskId; },
    get _executionRoot() { return _executionRoot; },
    get _exitHandled() { return _exitHandled; },
    set _exitHandled(value) { _exitHandled = value; },
    get _exitObservation() { return _exitObservation; },
    set _exitObservation(value) { _exitObservation = value; },
    get _finalizeIsolatedRunAfterExit() { return _finalizeIsolatedRunAfterExit; },
    get _recordLinkedDependencyDriftAtExit() { return _recordLinkedDependencyDriftAtExit; },
    get _guardRetirement() { return _guardRetirement; },
    get _hashBefore() { return _hashBefore; },
    get _isCoordinatorPrompt() { return _isCoordinatorPrompt; },
    get _isolatedRunWorktree() { return _isolatedRunWorktree; },
    get _isolationClaimCtx() { return _isolationClaimCtx; },
    get _liveMonitorTerminationObservedAtExit() { return _liveMonitorTerminationObservedAtExit; },
    set _liveMonitorTerminationObservedAtExit(value) { _liveMonitorTerminationObservedAtExit = value; },
    get _noOutputTimer() { return _noOutputTimer; },
    set _noOutputTimer(value) { _noOutputTimer = value; },
    get _operatorCancellationObservedAtExit() { return _operatorCancellationObservedAtExit; },
    set _operatorCancellationObservedAtExit(value) { _operatorCancellationObservedAtExit = value; },
    get _pendingExitTimer() { return _pendingExitTimer; },
    set _pendingExitTimer(value) { _pendingExitTimer = value; },
    get _projPsettings() { return _projPsettings; },
    get _provenDeadAwaitingInputObservedAtExit() { return _provenDeadAwaitingInputObservedAtExit; },
    set _provenDeadAwaitingInputObservedAtExit(value) { _provenDeadAwaitingInputObservedAtExit = value; },
    get _rawComplexity() { return _rawComplexity; },
    get _reportWindow() { return _reportWindow; },
    get _sandboxCtx() { return _sandboxCtx; },
    get _sentinelDetected() { return _sentinelDetected; },
    set _sentinelDetected(value) { _sentinelDetected = value; },
    get _sentinelQuestion() { return _sentinelQuestion; },
    set _sentinelQuestion(value) { _sentinelQuestion = value; },
    get _spawnDecisionRecord() { return _spawnDecisionRecord; },
    get _spawnedEntry() { return _spawnedEntry; },
    get _spawnTimeIso() { return _spawnTimeIso; },
    get _stdoutLineBuf() { return _stdoutLineBuf; },
    get _treeDebtClaimSnapshot() { return _treeDebtClaimSnapshot; },
    get _orbitWrittenContent() { return _orbitWrittenContent; },
    get _tryAcceptCodexPtyLaunch() { return _tryAcceptCodexPtyLaunch; },
    get checkSentinel() { return checkSentinel; },
    get child() { return child; },
    get claim() { return claim; },
    get effectiveModel() { return effectiveModel; },
    get extractNeedsInputQuestion() { return extractNeedsInputQuestion; },
    get isClaude() { return isClaude; },
    get logWriter() { return logWriter; },
    get projectConfig() { return projectConfig; },
    get projectRoot() { return projectRoot; },
    get promptDesc() { return promptDesc; },
    get row() { return row; },
    get rowMetadata() { return rowMetadata; },
    get runner() { return runner; },
    get SENTINEL_RE() { return SENTINEL_RE; },
    get sessionId() { return sessionId; },
    get slug() { return slug; },
    get stderrBuf() { return stderrBuf; },
    set stderrBuf(value) { stderrBuf = value; },
    get stdoutTail() { return stdoutTail; },
    get useAntigravity() { return useAntigravity; },
    get useCodex() { return useCodex; },
  };

  function _bindChildObservation(target) {
    let handlers = null;
    let pending = [];
    let discarded = false;

    const capture = (type, ...args) => {
      if (discarded) return;
      if (handlers) {
        handlers[type]?.(...args);
        return;
      }
      pending.push({
        type,
        args: args.map((value) => Buffer.isBuffer(value) ? Buffer.from(value) : value),
      });
    };

    // Codex pipe mode already owns two readline observers. Bind both before
    // the generic stdout observer, preserving their existing delivery order.
    if (useCodex && target?._usesPipes && target.stdout) {
      for (let i = 0; i < 2; i += 1) {
        _codexStdoutReader = createInterface({
          input: target.stdout,
          crlfDelay: Infinity,
          terminal: false,
        });
        _codexStdoutReader.on('line', (rawLine) => capture('codexLine', rawLine));
      }
    }
    if (target?.stdout) target.stdout.on('data', (data) => capture('stdout', data));
    if (target?.stderr) target.stderr.on('data', (data) => capture('stderr', data));
    target.on('close', (code, signal) => capture('close', code, signal));
    target.on('exit', (code, signal) => capture('exit', code, signal));
    target.on('error', (error) => capture('error', error));

    return {
      activate(nextHandlers) {
        if (discarded || handlers) return;
        handlers = nextHandlers;
        const captured = pending;
        pending = [];
        for (const event of captured) handlers[event.type]?.(...event.args);
      },
      discard() {
        discarded = true;
        pending = [];
      },
    };
  }

  function _ensureChildObservation(target) {
    if (!target) throw new Error('Child observation requires an exact spawned process.');
    if (_childObservation) {
      if (_childObservationTarget !== target) {
        throw new Error('Child observation refused a different spawned process.');
      }
      return _childObservation;
    }
    const observation = _bindChildObservation(target);
    _childObservationTarget = target;
    _childObservation = observation;
    return observation;
  }

  const _handleEarlyQuotaDetected = async (quotaChunk, attempt = 0) => {
    const entry = activeCodeProcesses.get(sessionId);
    if (!entry) {
      if (attempt < 5) setTimeout(() => { void _handleEarlyQuotaDetected(quotaChunk, attempt + 1); }, 50);
      return;
    }
    if (entry.exitCode !== null || entry._quotaEarlyFired) return;
    log(`[quota-early] Quota wall detected in live stream for session ${sessionId} - retaining the session while Orbit checks for a harness fallback`);
    const _quotaReason = _detectQuotaWall(quotaChunk) || 'Provider quota/usage limit reached';
    const _usageMsg = `Provider usage blocked this live session - ${_quotaReason}`;
    let requested = false;
    try {
      requested = await _requestLiveMonitorTermination({
        entry,
        sessionId,
        kind: 'quota',
        reason: _usageMsg,
        provider: _quotaProviderKey(entry),
        quotaText: quotaChunk,
      });
    } catch (error) {
      log(`[quota-early] usage-block lifecycle request failed for session ${sessionId}: ${error?.message || error}`);
    }
    if (requested) entry._quotaEarlyFired = true;
    else if (attempt < 5) setTimeout(() => { void _handleEarlyQuotaDetected(quotaChunk, attempt + 1); }, 50);
  };
  // Extends the existing live-monitor termination path: record the exact logout
  // frame, enter its existing authDown pause, then stop through verified ownership.
  const _claudeLiveAuthExpiryObserver = createClaudeLiveAuthExpiryObserver();
  const _settleClaudeAuthExpiredMidRun = (observation, confirmation) => {
    const entry = activeCodeProcesses.get(sessionId);
    if (!entry || entry.exitCode !== null || entry._claudeAuthExpiredMidRun) return;
    const current = queueGetById(row.id);
    if (!current || !['running', 'awaiting_input'].includes(String(current.status || '').toLowerCase())) return;
    if (confirmation?.confirmed !== true) {
      log(`[claude-auth-expiry][WARN] ${slug}: q${row.id} suspicious frame ${JSON.stringify(String(observation?.line || '').slice(0, 512))}; confirmation unavailable (${confirmation?.reason || 'unknown'}); run continues`);
      _claudeLiveAuthExpiryObserver.reset();
      return;
    }
    const terminalReason = buildClaudeAuthExpiredMidRunTerminalReason({ line: observation?.line });
    entry._claudeAuthExpiredMidRun = { terminalReason, observedAt: terminalReason.observedAt };
    // Let the established verified stop finish its ownership revalidation while
    // the row is running. Its post-settlement phase expects a terminal row, so
    // authDown is entered immediately after that stop request settles.
    const termination = _requestLiveMonitorTermination({
      entry,
      sessionId,
      kind: 'auth',
      reason: terminalReason.headline,
      provider: 'claude',
    });
    queueSetTerminalReason(row.id, terminalReason);
    queueMergeMetadata(row.id, { claudeAuthExpiredMidRun: terminalReason });
    broadcastDeployEvent({
      type: 'claude-auth-expired-mid-run', project: slug, queueRowId: row.id,
      promptNumber: row.prompt_number || row.authoritative_prompt_number || row.id,
      message: `Row q${row.id}: Claude login expired mid-run`,
    });
    void Promise.resolve(termination)
      .catch(error => {
        log(`[claude-auth-expiry] ${slug}: q${row.id} verified stop request failed (${error?.message || error})`);
      })
      .finally(() => _enterClaudeAuthDown(slug, current, { reason: terminalReason.state }));
  };
  // #7936 — confirmation is an async login-status probe; it never blocks PTY data. One
  // confirmation per entry at a time; the observer stays latched until it settles.
  const _handleClaudeAuthExpiredMidRun = (observation) => {
    const entry = activeCodeProcesses.get(sessionId);
    if (!entry || entry.exitCode !== null || entry._claudeAuthExpiredMidRun) return false;
    if (entry._claudeAuthConfirming) return true;
    const current0 = queueGetById(row.id);
    if (!current0 || !['running', 'awaiting_input'].includes(String(current0.status || '').toLowerCase())) return false;
    entry._claudeAuthConfirming = true;
    void Promise.resolve()
      .then(() => _confirmClaudeAuthFailure())
      .catch(error => ({ confirmed: false, reason: `probe-error:${error?.message || error}` }))
      .then(confirmation => {
        entry._claudeAuthConfirming = false;
        _settleClaudeAuthExpiredMidRun(observation, confirmation);
      });
    return true;
  };
  const _scanProviderRefusal = createProviderRefusalScanner();
  const _scanHarnessModelFallback = createHarnessModelFallbackScanner();
  const _scanHarnessFallbackContinuation = createHarnessFallbackContinuationScanner();
  function _observeHarnessModelFallback(data, channel, cleanChunk = null) {
    const clean = cleanChunk != null ? cleanChunk : cleanProviderText(data);
    const continuationReady = _scanHarnessFallbackContinuation(data, clean);
    const fallback = _scanHarnessModelFallback(data, channel, clean);
    if (fallback) {
      const selectedModel = rowMetadata.resolvedModel || effectiveModel || row.model || null;
      const observed = {
        selectedModel,
        activeModel: fallback.model,
        effort: fallback.effort || null,
        reason: fallback.reason,
        message: fallback.message,
        observedAt: new Date().toISOString(),
      };
      rowMetadata.harnessModelFallback = observed;
      row.metadata = rowMetadata;
      try { queueMergeMetadata(row.id, { harnessModelFallback: observed }); } catch { /* live row still carries the observation */ }
      const entry = activeCodeProcesses.get(sessionId);
      if (entry && entry.exitCode === null) {
        entry._harnessModelFallback = observed;
        entry.resolvedModel = fallback.model;
      }
      log(`[provider-fallback] ${slug}: q${row.id} selected=${selectedModel || 'unknown'} active=${fallback.model} effort=${fallback.effort || 'default'} source=harness`);
      broadcastDeployEvent({ type: 'queue-updated', project: slug, queueRowId: row.id, harnessModelFallback: observed });
    }
    if (!continuationReady) return;
    const entry = activeCodeProcesses.get(sessionId);
    if (!entry || entry.exitCode !== null) return;
    void Promise.resolve().then(() => _autoContinueLiveUsageFallback({
      entry,
      sessionId,
      fallback: continuationReady.fallback?.reason === 'model-capacity'
        ? continuationReady.fallback
        : entry._harnessModelFallback || continuationReady.fallback,
      trigger: continuationReady.trigger,
      episode: continuationReady.episode,
    })).catch((error) => {
      log(`[provider-fallback] ${slug}: q${row.id} automatic continuation failed (${error?.message || error})`);
    });
  }
  function _observeProviderRefusal(data, channel, cleanChunk = null) {
    const clean = cleanChunk != null ? cleanChunk : cleanProviderText(data);
    _observeHarnessModelFallback(data, channel, clean);
    const failure = _scanProviderRefusal(data, channel, clean);
    const entry = activeCodeProcesses.get(sessionId);
    if (!failure || !entry || entry.exitCode !== null || entry._providerFailure) return;
    entry._providerFailure = failure;
    if (runner === 'claude' && failure.failureClass === 'auth' && _claudeCredentialObservation) {
      logClaudeCredentialObservation(log, 'run-auth-failure-observed', {
        rowId: row.id, sessionId, pid: child?.pid, channel,
        elapsedMs: Date.now() - _claudeCredentialObservation.observedAt,
        spawn: _claudeCredentialObservation.credential,
        current: readClaudeCredentialObservation(_claudeCredentialObservation.path),
        // An auth refusal is observable; an internal refresh attempt is not.
        rotatingActor: 'unproven',
      });
    }
    // The server turns quota into a resumable hold; other refusal classes retain
    // their existing monitor-owned handling.
    void _requestLiveMonitorTermination({ entry, sessionId, kind: failure.failureClass,
      reason: failure.message, provider: _quotaProviderKey(entry), quotaText: failure.quotaText || String(data || '') }).catch(() => {
      log(`[provider-refusal] ${slug}: q${row.id} lifecycle request failed; classified cause retained for the existing monitor`);
    });
  }
  function _markAgentFirstOutput() {
    _agentFirstOutputSeen = true;
  }
  function _markAgentStdinClosed() {
    if (!_agentFirstOutputSeen) _agentStdinClosedBeforeFirstOutput = true;
    // #4682 — first output and first turn are distinct signals; do not conflate.
    // Boolean latches only (idempotent), so repeated close events cannot double-record.
    if (!_codexPtyFirstTurnDetected) _agentStdinClosedBeforeFirstTurn = true;
  }
  let _codexLaunchAccepted = false;
  let _codexLaunchAcceptedAt = null;
  let _agentCliRegistered = false;
  // #5099 — an unanchored Codex PTY used to re-scan the session directory on
  // every output chunk forever. Keep this state per spawn, then permanently
  // short-circuit the hot data path once the bounded acceptance window expires.
  const _codexAnchorMaxAttempts = (() => {
    const parsed = Number.parseInt(process.env.ORBIT_CODEX_ANCHOR_MAX_ATTEMPTS || '', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 40;
  })();
  const _codexAnchorTimeoutMs = (() => {
    const parsed = Number.parseInt(process.env.ORBIT_CODEX_ANCHOR_TIMEOUT_MS || '', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 45_000;
  })();
  let _codexLaunchAnchorAttempts = 0;
  let _codexLaunchAnchorAbandoned = false;
  let _codexLaunchAnchorAbandonHandled = false;
  const _codexLaunchNotAcceptedCopy = 'Launch failed — Orbit started Codex in the terminal but did not detect an accepted first turn. No work ran, and it is safe to retry.';
  const _abandonCodexPtyLaunchAcceptance = async ({ why, elapsedMs, sessionJsonl }) => {
    if (_codexLaunchAnchorAbandonHandled) return;
    _codexLaunchAnchorAbandonHandled = true;
    const message = `Codex transcript anchor unavailable after ${elapsedMs}ms (${why}; ${sessionJsonl?.reason || 'unknown'}); process remains running awaiting delivery or exit.`;
    log(`[codex-pty-launch-acceptance] ${slug} q${row.id}: ${message}`);
    broadcastDeployEvent({ type: 'needs-input', project: slug, queueRowId: row.id, question: message });
  };
  const _tryAcceptCodexPtyLaunch = (why = 'unknown') => {
    if (_codexLaunchAnchorAbandoned) return false;
    if (!_agentCliRegistered) return false;
    if (!useCodex || !child?._ptyMode || !_codexPtySpawnTrace || _codexLaunchAccepted) return false;
    // MCP/server startup can emit banners and handshake progress long before
    // Codex paints its first-turn marker or creates the anchored JSONL. Bytes
    // prove this is a live PTY, so promote the row now; a silent PTY remains
    // subject to the bounded no-output launch watchdog.
    if (!_agentFirstOutputSeen) return false;
    if (!_codexPtyFirstTurnDetected) {
      _codexLaunchAccepted = true;
      _codexLaunchAcceptedAt = new Date().toISOString();
      const accepted = queueMarkLaunchRunning(row.id, {
        pid: child.pid,
        sessionId,
        cwd: _agentSpawnCwd || _codexRunCwd || _executionRoot,
        runner,
        model: effectiveModel || null,
        provider: resolvedProvider || null,
        harness: rowMetadata.resolvedHarness?.id || runner,
        initialHead: _hashBefore || null,
        canonicalRef: _canonicalRef,
        sourceNode: _completionSourceNode,
        launchAttemptId: claim.launchAttemptId,
      });
      if (accepted) _completeLaunchStage();
      const entry = activeCodeProcesses.get(sessionId);
      if (entry) {
        entry._launchAccepted = true;
        entry._launchAcceptedAt = _codexLaunchAcceptedAt;
        entry._launchAcceptedBy = 'pty-output-activity';
      }
      log(`[codex-pty-launch-acceptance] ${slug} q${row.id}: accepted=${accepted ? 'true' : 'already-promoted-or-missing'} reason=${why} activity=true firstTurn=false`);
      broadcastDeployEvent({ type: 'queue-updated', project: slug });
      return true;
    }
    if (!_codexRunAnchor) return false;
    const spawnMs = Date.parse(_codexPtySpawnTrace.spawnTs || '') || Date.now();
    const sessionJsonl = _resolveCodexSessionJsonlForRun({
      anchor: _codexRunAnchor,
      spawnTimeIso: _codexPtySpawnTrace.spawnTs,
      spawnTs: spawnMs,
      baselinePath: _codexPtySpawnTrace.sessionJsonlBaseline,
    });
    if (!sessionJsonl.ok || sessionJsonl.source !== 'anchor') {
      _codexLaunchAnchorAttempts += 1;
      const firstTurnMs = _codexPtyFirstTurnDetectedAt || spawnMs;
      const elapsedMs = Math.max(0, Date.now() - firstTurnMs);
      const exceededAttempts = _codexLaunchAnchorAttempts >= _codexAnchorMaxAttempts;
      const exceededTimeout = elapsedMs >= _codexAnchorTimeoutMs;
      if (exceededAttempts || exceededTimeout) {
        _codexLaunchAnchorAbandoned = true;
        // The child can emit exit before the queued abandon handler runs. Claim
        // the shared exit guard now so that exit cannot race us into a generic
        // failed state instead of the retryable launch-not-accepted terminal.
        const _launchEntry = activeCodeProcesses.get(sessionId);
        if (_launchEntry) {
          _launchEntry._launchFailureHandled = true;
          _launchEntry._codexLaunchAnchorAbandoned = true;
        }
        // Return from the PTY data callback before terminating/marking so the
        // breaker immediately stops all subsequent filesystem scans.
        setImmediate(() => _abandonCodexPtyLaunchAcceptance({ why, elapsedMs, sessionJsonl }));
        return false;
      }
      log(`[codex-pty-launch-acceptance] ${slug} q${row.id}: waiting for anchored JSONL after first turn (${why}); attempt=${_codexLaunchAnchorAttempts}/${_codexAnchorMaxAttempts} elapsed=${elapsedMs}ms reason=${sessionJsonl.reason || 'unknown'}`);
      return false;
    }
    _codexLaunchAccepted = true;
    _codexLaunchAcceptedAt = new Date().toISOString();
    const accepted = queueMarkLaunchRunning(row.id, {
      pid: child.pid,
      sessionId,
      cwd: _agentSpawnCwd || _codexRunCwd || _executionRoot,
      runner,
      model: effectiveModel || null,
      provider: resolvedProvider || null,
      harness: rowMetadata.resolvedHarness?.id || runner,
      initialHead: _hashBefore || null,
      canonicalRef: _canonicalRef,
      sourceNode: _completionSourceNode,
      launchAttemptId: claim.launchAttemptId,
    });
    if (accepted) _completeLaunchStage();
    const entry = activeCodeProcesses.get(sessionId);
    if (entry) {
      entry._launchAccepted = true;
      entry._launchAcceptedAt = _codexLaunchAcceptedAt;
      entry._codexAnchoredSessionJsonl = sessionJsonl.path || null;
      entry._codexStructuredLogPath = sessionJsonl.path || null;
      _writeCodeLogIdentity(promptLogPath, {
        runner,
        outputFormat,
        pty: true,
        codexSessionJsonl: sessionJsonl.path || null,
      });
    }
    log(`[codex-pty-launch-acceptance] ${slug} q${row.id}: accepted=${accepted ? 'true' : 'already-promoted-or-missing'} reason=${why} jsonl=${sessionJsonl.path || 'unknown'}`);
    broadcastDeployEvent({ type: 'queue-updated', project: slug });
    return true;
  };
  // #2850a: agy.exe streams raw text (PTY cli-raw, or raw stdout when headless) —
  // it does NOT emit the Python runner's JSONL. The 'antigravity-raw' label keeps
  // the replay/render paths off the retired antigravity-event JSONL parser
  // (runner === 'antigravity' still drives the dashboard's Antigravity detection).
  const outputFormat = useCommandCode
    ? (usePTYAgents && _agentPtyImpl ? 'commandcode-raw' : 'commandcode-jsonl')
    : useOpenCode ? 'opencode-raw' : useMuse ? 'muse-raw' : useAntigravity ? 'antigravity-raw' : useCodex ? 'codex-jsonl' : 'stream-json';
  // Code-log identity is written here â€” after `runner` (~line 7482) and
  // `outputFormat` (above) are both initialized. The original call site sat
  // ~490 lines earlier, before either const existed, which threw a
  // temporal-dead-zone crash ("Cannot access 'runner' before initialization")
  // on every spawn (#2128).
  _writeCodeLogIdentity(promptLogPath, { runner, outputFormat, pty: !!usePTYAgents });

  // #4960 — record the finalized PTY-vs-headless spawn decision. Capture/persist/
  // surface ONLY; the caller has ALREADY decided the mode. `spawnMode` is the mode
  // actually used ('pty'|'headless'); `ptyFallbackReason` is non-null ONLY when we
  // landed on headless while usePTYAgents was on (the cost-relevant unexpected
  // fallback). Persists onto the prompts row metadata (merged into rowMetadata so
  // nothing else is clobbered) and, on an unexpected fallback, emits exactly ONE
  // WARN + one pty-fallback broadcast per run.
  const _recordSpawnDecision = (spawnMode, ptyFallbackReason) => {
    const _reason = ptyFallbackReason || null;
    _spawnDecisionRecord = { spawnMode, ptyFallbackReason: _reason };
    try {
      rowMetadata.spawnModeCapture = { spawnMode, ptyFallbackReason: _reason, runner, outputFormat };
      row.metadata = rowMetadata;
      getDb().prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(rowMetadata), row.id);
    } catch { /* metadata persist is non-critical */ }
    if (spawnMode === 'headless' && usePTYAgents === true && !_spawnFallbackSurfaced) {
      _spawnFallbackSurfaced = true;
      try {
        broadcastDeployEvent({ type: 'pty-fallback', project: slug, queueRowId: row.id, runner, reason: _reason });
      } catch { /* broadcast best-effort */ }
      log(`[cost-guard] ${slug} q${row.id} ran HEADLESS despite usePTYAgents=true — reason=${_reason || 'unknown'} (headless bills metered API rates)`);
    }
  };
  // Reason token at the DECISION point (headless chosen while usePTYAgents on):
  // pretrust throw, or node-pty impl unavailable. Null when usePTYAgents is off or
  // the decision was 'pty'. The PTY-spawn catch paths supply their own token.
  const _headlessDecisionReason = (pretrustFailed) => {
    if (!usePTYAgents) return null;
    if (pretrustFailed) return `pretrust-failed:${_spawnPretrustFailMsg || ''}`;
    if (!_agentPtyImpl) return 'node-pty-unavailable';
    return null;
  };
  // Classify a thrown PTY-spawn error. Only Windows can report a byte-safe-shell
  // refusal; POSIX reaches this path only for a genuine node-pty/native spawn error.
  const _ptySpawnCatchReason = (err) => {
    const _msg = err?.message || String(err || '');
    return /byte-safe|quote/i.test(_msg) ? 'shell-not-quote-safe' : `pty-spawn-threw:${_msg}`;
  };
  const _stopPtyUnavailable = async ({ phase, error, reason }) => {
    const diagnosticReason = reason || (phase === 'load'
      ? `pty-load-failed:${error?.stack || error?.message || error || 'unknown native error'}`
      : _ptySpawnCatchReason(error));
    _recordSpawnDecision(null, diagnosticReason);
    log(`[agent-pty] ${slug} q${row.id} PTY ${phase || 'spawn'} unavailable; stopped before headless launch — ${error?.message || error || diagnosticReason}`);
    markPtyUnavailableRow({
      rowId: row.id,
      diagnosticReason,
      userReason: error?.message || diagnosticReason,
      runner,
      outputFormat,
      markLaunchNotAccepted: queueMarkLaunchNotAccepted,
    });
    try { broadcastDeployEvent({ type: 'queue-updated', project: slug }); } catch { /* best effort */ }
    _cleanupCaptureProxySession('pty-unavailable');
    releaseLock(sessionId);
    void logWriter?.close?.().catch((closeErr) => console.error(`[spawn] prompt log close failed after PTY-unavailable for prompt #${row.id}:`, closeErr));
  };

  let _captureProxyCleanup = null;
  let _captureProxySessionId = null;
  const _promptTaskIdForCapture = promptNumberFromRow(row) ? String(promptNumberFromRow(row)) : null;
  const _cleanupCaptureProxySession = (reason = 'terminal') => {
    if (!_captureProxyCleanup) return false;
    const cleanup = _captureProxyCleanup;
    _captureProxyCleanup = null;
    try {
      const cleaned = cleanup(reason);
      if (cleaned && _captureProxySessionId) log(`[capture-proxy] unregistered session ${_captureProxySessionId} (${reason})`);
      return cleaned;
    } catch {
      return false;
    }
  };
  const _rememberCaptureProxyRoute = (route) => {
    if (!route?.applied || typeof route.cleanup !== 'function') return route;
    _captureProxyCleanup = route.cleanup;
    _captureProxySessionId = route.sessionId || null;
    log(`[capture-proxy] registered session ${_captureProxySessionId || 'unknown'} for ${route.upstreamBaseUrl || 'upstream'}`);
    return route;
  };
  const _attachCaptureProxyCleanupToChild = (spawnedChild) => {
    if (!spawnedChild || !_captureProxyCleanup) return;
    try { spawnedChild.on?.('exit', () => _cleanupCaptureProxySession('exit')); } catch { /* ignore */ }
    try { spawnedChild.on?.('close', () => _cleanupCaptureProxySession('close')); } catch { /* ignore */ }
    try { spawnedChild.on?.('error', () => _cleanupCaptureProxySession('error')); } catch { /* ignore */ }
    if (typeof spawnedChild.kill === 'function' && !spawnedChild._captureProxyKillWrapped) {
      const originalKill = spawnedChild.kill.bind(spawnedChild);
      spawnedChild.kill = (...killArgs) => {
        _cleanupCaptureProxySession('kill');
        return originalKill(...killArgs);
      };
      spawnedChild._captureProxyKillWrapped = true;
    }
  };

  if (!['codewhale', 'grok', 'muse', 'opencode'].includes(runner) && Object.prototype.hasOwnProperty.call(API_EXECUTOR_PROVIDERS, resolvedProvider)) {
    const _providerCfg = API_EXECUTOR_PROVIDERS[resolvedProvider];
    const _apiModel = effectiveModel || null;
    const resolvedModel = _apiModel || null;
    if (resolvedModel && row?.id) setPromptModel(row.id, resolvedModel);
    const _apiKey = _providerCfg.keyAliases
      ? ((() => {
          try {
            return getProviderApiKey(getSecret, resolvedProvider, slug) || null;
          } catch {
            return null;
          }
        })())
      : null;
    const _providerDefaultBaseUrl = resolvedProvider === 'custom'
      ? (String(_tagCustomBaseUrl || '').trim() || null)
      : _providerCfg.baseUrl;
    const _optimizationProxy = loadConfig().settings?.optimizationProxy;
    const _deepseekRouting = resolvedProvider === 'deepseek'
      ? resolveDeepseekRouting({
          optimizationProxy: _optimizationProxy,
          providerDefault: _providerDefaultBaseUrl,
        })
      : null;
    const _apiBaseUrl = _deepseekRouting?.baseUrl || _providerDefaultBaseUrl;
    const _apiCaptureRoute = _deepseekRouting?.source === 'optimization_proxy'
      ? { applied: false, reason: 'optimization_proxy_active', upstreamBaseUrl: _apiBaseUrl }
      : _rememberCaptureProxyRoute(prepareCaptureProxyRoute({
          provider: resolvedProvider,
          authMode: _tagAuthMode || (_providerCfg.keyAliases ? 'api_key' : null),
          upstreamBaseUrl: _apiBaseUrl,
          model: _apiModel,
          project: slug,
          agent: resolvedProvider || 'api-executor',
          taskId: _promptTaskIdForCapture,
          capturePort: captureProxyPort,
          getStatus: getCaptureProxyStatus,
          register: registerCaptureSession,
          unregister: unregisterCaptureSession,
          log,
        }));
    const _apiRunBaseUrl = _apiCaptureRoute.applied ? _apiCaptureRoute.proxyBaseUrl : _apiBaseUrl;
    const _apiExecutionRouting = _apiCaptureRoute.applied
      ? { baseUrl: _apiRunBaseUrl, source: 'capture_proxy' }
      : (_deepseekRouting || { baseUrl: _apiRunBaseUrl, source: 'provider_default' });
    let _apiFacts = null;
    let _apiStatus = 'failed';
    let _apiSummary = '';
    const _apiCliLockAcquired = _tryAcquireApiExecutorCliLock(slug, sessionId);
    const _apiCliHighWaterBytes = 500 * 1024;
    let _apiCliBytes = 0;
    let _apiCliOverflowed = false;
    const _apiPublishAnsi = (text, reason = 'api-executor-live') => {
      const data = String(text || '');
      if (!data) return;
      try { logWriter?.append('stdout', data); } catch { /* prompt log remains best-effort */ }
      if (!_apiCliLockAcquired || _apiCliOverflowed) return;
      _apiCliBytes += Buffer.byteLength(data, 'utf8');
      if (_apiCliBytes > _apiCliHighWaterBytes) {
        _apiCliOverflowed = true;
        const warning = '\x1b[33m\n[Stream buffer overflow: viewing limited to log file]\n\x1b[0m';
        try {
          publishToCliStream(slug, sessionId, {
            type: 'cli-raw',
            project: slug,
            sessionId,
            queueRowId: row.id,
            ts: new Date().toISOString(),
            agent: resolvedProvider || 'api-executor',
            data: warning,
            channel: 'api-executor',
            reason: 'api-executor-overflow',
          });
        } catch { /* non-fatal */ }
        return;
      }
      publishToCliStream(slug, sessionId, {
        type: 'cli-raw',
        project: slug,
        sessionId,
        queueRowId: row.id,
        ts: new Date().toISOString(),
        agent: resolvedProvider || 'api-executor',
        data,
        channel: 'api-executor',
        reason,
      });
      _touchRunningRowOutput(activeCodeProcesses.get(sessionId), row.id);
    };
    const _apiTrimEdgeBlankLines = (value) => String(value || '')
      .replace(/^(?:[ \t]*\r?\n)+/, '')
      .replace(/(?:\r?\n[ \t]*)+$/, '');
    const _apiTryParseJson = (value) => {
      if (typeof value !== 'string') return value;
      const trimmed = value.trim();
      if (!/^[{[]/.test(trimmed)) return value;
      try { return JSON.parse(trimmed); } catch { return value; }
    };
    const _apiPreviewValue = (value, maxLength = 150) => {
      const parsed = _apiTryParseJson(value);
      let text = '';
      if (parsed && typeof parsed === 'object') {
        const content = Array.isArray(parsed.content) ? parsed.content : null;
        if (content) {
          text = content.map((part) => {
            if (typeof part === 'string') return part;
            if (typeof part?.text === 'string') return part.text;
            if (typeof part?.content === 'string') return part.content;
            return '';
          }).filter(Boolean).join('\n');
        }
        if (!text) {
          try { text = JSON.stringify(parsed); } catch { text = String(parsed); }
        }
      } else {
        text = String(parsed || '');
      }
      return text.replace(/\s+/g, ' ').trim().slice(0, maxLength);
    };
    const _apiDisplayTextChunk = (value) => {
      const text = _apiTrimEdgeBlankLines(value);
      if (!text.trim()) return '';
      const parsed = _apiTryParseJson(text);
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.content)) {
        return _apiPreviewValue(parsed, 10_000);
      }
      return text;
    };
    const _apiOnChunk = (chunk) => {
        try {
          if (!chunk || typeof chunk.content !== 'string') return;
          if (chunk.type === 'text') {
            const text = _apiDisplayTextChunk(chunk.content);
            if (!text) return;
            _apiPublishAnsi(text, 'api-executor-text');
            return;
          }
          if (chunk.type === 'status') {
            _apiPublishAnsi(chunk.content, 'api-executor-status');
            return;
          }
          if (chunk.type === 'tool_call') {
            let payload = null;
            try {
              payload = JSON.parse(chunk.content);
            } catch {
              _apiPublishAnsi(`\n\x1b[2m→ [tool call]\x1b[0m\n`, 'api-executor-tool-start');
              return;
            }
            if (payload?.phase === 'result') {
              const resultText = _apiPreviewValue(payload.result, 150);
              _apiPublishAnsi(`\n\x1b[2m← ${resultText}\x1b[0m\n`, 'api-executor-tool-result');
            } else {
              const toolName = payload?.toolName || 'tool';
              const argsSummary = payload?.argsSummary || '';
              _apiPublishAnsi(`\n\x1b[2m→ ${toolName}(${argsSummary})\x1b[0m\n`, 'api-executor-tool-start');
            }
          }
        } catch (err) {
          log(`[api-executor] ${slug}: onChunk publish failed for #${row.id}: ${err?.message || err}`);
        }
    };
    let _apiErr = null;
    try {
      log(`[api-executor] ${slug}: routing prompt #${row.id} provider=${resolvedProvider} model=${_apiModel || 'none'} baseUrl=${_apiRunBaseUrl || 'none'}`);
      _writeCodeLogIdentity(promptLogPath, { runner: resolvedProvider, outputFormat: 'api-executor-raw', pty: false });
      await _enterLaunchStage('process_registration');
      const _apiOwnerWriteAhead = await runLaunchPreflightStage(
        () => _persistLifecycleOwnerWriteAhead(row, process.pid, sessionId),
        { stage: 'api_process_owner_write_ahead', onStageMeasured: _recordPreclaimLaunchHold },
      );
      if (!_apiOwnerWriteAhead?.changed) {
        const error = new LaunchAttemptOwnershipError('process_registration');
        throw _throwPreRegistration('process-registration-ownership', error.message, error);
      }
      await yieldLaunchPreflight();
      if (_apiCliLockAcquired) {
        const promptDesc = promptDescriptionFromContent(row.content, promptNumberDisplayFromRow(row), 120);
        const _apiRegisteredAtMs = Date.now();
        const _apiObservedLiveness = createObservedLivenessState({ sessionStartMs: _apiRegisteredAtMs });
        observeLivenessSignal(_apiObservedLiveness, 'api-executor-start', _apiRegisteredAtMs);
        activeCodeProcesses.set(sessionId, {
          slug,
          pid: process.pid,
          startTime: _apiRegisteredAtMs,
          lastActivityTime: _apiRegisteredAtMs,
          logPath: promptLogPath,
          exitCode: null,
          error: null,
          dismissed: false,
          outputFormat: 'api-executor-raw',
          queueRowId: row.id,
          promptNumber: promptNumberDisplayFromRow(row),
          promptDesc,
          source: lockSource,
          sessionId,
          runner: resolvedProvider,
          resolvedModel: rowMetadata.resolvedModel || _apiModel || null,
          resolvedProvider: rowMetadata.resolvedProvider || resolvedProvider || null,
          _promptContent: String(promptDesc || '').slice(0, 160),
          _isParallel: false,
          _apiExecutor: true,
          _ptyMode: false,
          _hadOutput: false,
          _complexity: _authoritativeLivenessComplexity.complexity,
          _complexitySource: _authoritativeLivenessComplexity.source,
          _executionRoot,
          _executionRootSource: 'api-executor-cwd',
          _agentSpawnCwd: _executionRoot,
          _observedLiveness: _apiObservedLiveness,
          _worktreeLatestMtimeMs: null,
          _captureProxySessionId,
          _captureProxyCleanup: _captureProxyCleanup ? _cleanupCaptureProxySession : null,
          _destructiveCommandGuard: rowMetadata.destructiveCommandGuard || _destructiveGuardPreflight,
        });
        _apiPublishAnsi(`\x1b[2m[${_apiModel || resolvedProvider} — streaming]\x1b[0m\n`, 'api-executor-start');
      } else {
        log(`[api-executor] ${slug}: CLI stream lock unavailable for #${row.id}; buffering output to prompt log only`);
      }
      _launchStageController.assertActive('process_registration');
      const _apiMarkedRunning = queueMarkLaunchRunning(row.id, {
        pid: process.pid,
        sessionId,
        cwd: _executionRoot,
        runner: 'api-executor',
        model: _apiModel || null,
        provider: resolvedProvider || null,
        harness: 'api-executor',
        initialHead: _hashBefore || null,
        canonicalRef: _canonicalRef,
        sourceNode: _completionSourceNode,
        launchAttemptId: claim.launchAttemptId,
      });
      if (!_apiMarkedRunning) {
        activeCodeProcesses.delete(sessionId);
        const error = new LaunchAttemptOwnershipError('process_registration');
        throw _throwPreRegistration('process-registration-row', error.message, error);
      }
      _completeLaunchStage();
      claim.spawned = true;
      broadcastDeployEvent({ type: 'queue-updated', project: slug });
      _apiFacts = await runApiExecutor({
        launchAttemptId: row.launch_attempt_id,
        baseUrl: _apiRunBaseUrl,
        directBaseUrl: _providerDefaultBaseUrl,
        routing: _apiExecutionRouting,
        fullPath: _providerCfg.path,
        model: _apiModel,
        effort: effectiveEffort,
        apiKey: _apiKey,
        prompt: _agentEffectiveContent,
        projectRoot: _executionRoot,
        projectSlug: slug,
        queueRowId: row.id,
        complexity: _parsedComplexity,
        onChunk: _apiOnChunk,
        onRoutingDiagnostic: (_diagnostic) => {
          try {
            queueMergeMetadata(row.id, {
              aiRouting: {
                route: _diagnostic.route,
                fallbackUsed: _diagnostic.fallbackUsed,
                outcome: _diagnostic.outcome || null,
              },
            });
          } catch { /* execution remains authoritative when enrichment fails */ }
          if (_diagnostic.notice) {
            log(`[ai-routing] ${resolvedProvider}/${slug}: ${_diagnostic.notice}`);
            _apiPublishAnsi(`\x1b[33m${_diagnostic.notice}\x1b[0m\n`, 'ai-routing-warning');
            broadcastDeployEvent({
              type: 'ai-routing-warning',
              project: slug,
              queueRowId: row.id,
              message: _diagnostic.notice,
            });
          }
        },
      });
      if (_apiFacts?.agentSummary && /auth|unauthorized|invalid.*key|api.?key|401|credential/i.test(_apiFacts.agentSummary)) {
        _apiErr = new Error(_apiFacts.agentSummary);
      }
    } catch (err) {
      if (_isFatalLaunchStageError(err)) {
        throw _throwPreRegistration('api-process-registration', err.message, err);
      }
      _apiErr = err;
      _apiFacts = {
        exitCode: 1,
        headBefore: _hashBefore || null,
        headAfter: await _latestGitHashOrNull(_executionRoot),
        commits: [],
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, toolCalls: 0, iterations: 0 },
        agentSummary: `API executor failed: ${err?.message || err}`,
        needsInput: false,
      };
      _apiPublishAnsi(`\x1b[31m\n[${_apiModel || resolvedProvider} — failed: ${err?.message || err}]\n\x1b[0m`, 'api-executor-error');
    } finally {
      _cleanupCaptureProxySession('api-executor-terminal');
    }
    await new Promise((resolveDrain) => setImmediate(resolveDrain));

    const _isAuthErr = /auth|unauthorized|invalid.*key|api.?key|401|credential/i.test(
      String(_apiErr?.message || '')
    );
    if (_isAuthErr) {
      const authSummary = _apiErr?.message || 'API executor auth error';
      _apiFacts = {
        ...(_apiFacts || {}),
        exitCode: 1,
        partial: false,
        agentSummary: authSummary,
      };
    }

    _apiStatus = _apiFacts?.partial ? 'partial' : (Number(_apiFacts?.exitCode ?? 1) === 0 ? 'succeeded' : 'failed');
    if (_apiStatus === 'succeeded') {
      _apiPublishAnsi(`\n[${_apiModel || resolvedProvider} — completed]\n`, 'api-executor-completed');
    } else if (_apiStatus === 'partial') {
      _apiPublishAnsi(`\x1b[33m\n[${_apiModel || resolvedProvider} — partial: stream interrupted]\n\x1b[0m`, 'api-executor-partial');
    } else {
      _apiPublishAnsi(`\x1b[31m\n[${_apiModel || resolvedProvider} — failed: ${_apiFacts?.agentSummary || 'API executor failed'}]\n\x1b[0m`, 'api-executor-failed');
    }
    const _apiActiveEntry = activeCodeProcesses.get(sessionId);
    if (_apiActiveEntry?._apiExecutor) {
      _apiActiveEntry.exitCode = _apiStatus === 'succeeded' ? 0 : (_apiStatus === 'partial' ? 2 : 1);
      _apiActiveEntry.error = _apiStatus === 'succeeded' ? null : (_apiFacts?.agentSummary || 'API executor failed.');
      _apiActiveEntry.pid = null;
      _apiActiveEntry.lastActivityTime = Date.now();
    }
    try { await logWriter?.close?.(); } catch (closeErr) { log(`[api-executor] ${slug}: prompt log close failed for #${row.id}: ${closeErr?.message || closeErr}`); }

    const _apiHeadBefore = _apiFacts?.headBefore || _hashBefore || null;
    const _apiHeadAfter = _apiFacts?.headAfter || await _latestGitHashOrNull(_executionRoot, { force: true });
    const _apiCommits = Array.isArray(_apiFacts?.commits) && _apiFacts.commits.length
      ? _apiFacts.commits
      : await _runResultCommitsFromRange(_executionRoot, _apiHeadBefore, _apiHeadAfter);
    const _apiTokenUsage = _apiFacts?.tokenUsage || {};
    _apiSummary = String(_apiFacts?.agentSummary || (_apiStatus === 'completed' ? 'API executor completed.' : 'API executor failed.')).trim();
    if (_apiTokenUsage && Object.keys(_apiTokenUsage).length > 0) {
      const _usageLine = `API usage: input=${Number(_apiTokenUsage.inputTokens || 0)}, output=${Number(_apiTokenUsage.outputTokens || 0)}, total=${Number(_apiTokenUsage.totalTokens || 0)}, toolCalls=${Number(_apiTokenUsage.toolCalls || 0)}, iterations=${Number(_apiTokenUsage.iterations || 0)}.`;
      _apiSummary = _apiSummary ? `${_apiSummary}\n\n${_usageLine}` : _usageLine;
    }

    const _apiCommitHash = _apiCommits.length ? _apiCommits[_apiCommits.length - 1]?.hash : null;
    let _apiVerdict = { status: _apiStatus === 'succeeded' ? 'failed' : _apiStatus, commit: null, summary: _apiSummary };
    try {
      _apiVerdict = await _finalizeQueueStatusThroughGitVerdict({
        slug,
        projectRoot,
        row,
        runner: resolvedProvider,
        model: _apiModel,
        exitCode: Number.isFinite(Number(_apiFacts?.exitCode)) ? Number(_apiFacts.exitCode) : 1,
        signal: null,
        headBefore: _apiHeadBefore,
        headAfter: _apiHeadAfter,
        commits: _apiCommits,
        agentSummary: _apiSummary,
        label: 'api-executor',
        expectedOutcome: _apiStatus === 'succeeded' ? 'none' : null,
        directStatus: _apiStatus === 'succeeded' ? 'completed' : _apiStatus,
      });
    } catch (_apiLogErr) {
      log(`[git-finalize] ${slug}: api-executor verdict gate failed for queueRow=${row.id} - ${_apiLogErr?.message || _apiLogErr}`);
    }

    _apiStatus = _apiVerdict.status || _apiStatus;
    let _apiIsolationFinalization = null;
    if (_isolatedRunWorktree) {
      _apiIsolationFinalization = await _finalizeApiExecutorIsolation({
        isolatedWorktree: _isolatedRunWorktree,
        status: _apiStatus,
        attributedCommit: _apiVerdict.commit || _apiCommitHash || _apiHeadAfter,
        releaseOwner: () => _isoClearRunOwnerProcess(getDb(), row.id),
        integrate: (attributedCommit) => _isoIntegrateRun({
          db: getDb(),
          projectRoot,
          queueRowId: row.id,
          promptNumber: promptNumberFromRow(row),
          description: promptDescriptionFromContent(row.content, promptNumberDisplayFromRow(row), 120),
          attributedCommit,
          worktreeConfig: _isolationClaimCtx?.worktreeConfig || null,
          log,
          emitTelemetry: _emitIsolationTelemetry,
        }),
        cleanup: () => _isoCleanupRunWorktree({
          db: getDb(),
          projectRoot,
          queueRowId: row.id,
          worktreeConfig: _isolationClaimCtx?.worktreeConfig || null,
          emitTelemetry: _emitIsolationTelemetry,
          log,
        }),
      });
      _apiStatus = _apiIsolationFinalization.status;
      if (_apiIsolationFinalization.commit) {
        _apiVerdict = { ..._apiVerdict, commit: _apiIsolationFinalization.commit };
      }
      if (_apiStatus === 'finalizing_blocked') {
        const blocked = _apiIsolationFinalization.integrationOutcome;
        if (blocked?.state !== 'dependency-manifest-incompatible') {
          queueSetTerminalReason(row.id, {
            state: 'FINALIZING_BLOCKED',
            reason: 'run_branch_conflict',
            headline: blocked?.message || 'Isolated API-run work conflicts with newer canonical work. The run branch was preserved.',
            retryable: false,
            evidence: {
              conflictingPaths: blocked?.conflictFiles || [],
              stderr: blocked?.stderr || '',
              cleanAbort: blocked?.cleanAbort === true,
            },
          });
        }
        broadcastDeployEvent({ type: 'queue-updated', project: slug });
        if (_apiCliLockAcquired) {
          _tombstoneActiveCodeProcess(sessionId);
          _scheduleActiveCodeProcessDeletion(sessionId);
        }
        _releaseApiExecutorCliLock(slug, sessionId);
        releaseLock(sessionId);
        return _exitRegisteredProcess(
          blocked?.state === 'dependency-manifest-incompatible' ? 'api-dependency-manifest-incompatible' : 'api-integration-conflict',
          blocked?.message || 'The registered API run preserved a conflicting run branch.',
        );
      }
      if (_apiStatus === 'failed' && _apiIsolationFinalization.error) {
        _apiSummary = `Isolated API-run integration failed: ${_apiIsolationFinalization.error}`;
        _apiVerdict = { ..._apiVerdict, status: 'failed', summary: _apiSummary, commit: null };
      }
      const _apiProjectionEligible = ['completed', 'partial'].includes(_apiStatus)
        && ['integrated', 'already-done'].includes(_apiIsolationFinalization.integrationOutcome?.state);
      if (_apiProjectionEligible) {
        const _apiIntegrationOutcome = _apiIsolationFinalization.integrationOutcome;
        const _apiRunProjection = () => _isoProjectCompletionEntry({
          db: getDb(),
          projectRoot,
          worktreeConfig: _isoWorktreeConfigForProject(projectConfig),
          queueRowId: row.id,
          promptNumber: completionPromptNumberFromRow(row),
          description: promptDescriptionFromContent(row.content, promptNumberDisplayFromRow(row), 120),
          filesChanged: _apiIntegrationOutcome.verification?.changedPaths || [],
          runner: resolvedProvider,
          model: _apiModel || 'unknown',
          sourceNode: getLocalNodeName(),
          notes: _apiIntegrationOutcome.state === 'already-done'
            ? `Already-done (${_apiIntegrationOutcome.mode}); pre-existing commit ${String(_apiIntegrationOutcome.citedCommit || '').slice(0, 12)}.`
            : '',
          logRelativePath: projectConfig?.completion_log || 'COMPLETION_LOG.md',
          log,
          emitTelemetry: _emitIsolationTelemetry,
        });
        const _apiProjection = await _apiRunProjection();
        if (_apiProjection.state === 'retryable-failure') {
          log(`[worktree-projection] ${slug} q${row.id}: API projection failed (${_apiProjection.error}) — task REMAINS integrated; scheduling retries`);
          let _apiProjectionRetries = 0;
          const _apiRetryProjection = () => {
            const timer = setTimeout(async () => {
              _apiProjectionRetries += 1;
              try {
                const retryOutcome = await _apiRunProjection();
                const retryDecision = completionProjectionRetryDecision({ attempt: _apiProjectionRetries, outcome: retryOutcome });
                if (retryDecision.retry) _apiRetryProjection();
                else if (retryOutcome.state === 'projected') log(`[worktree-projection] ${slug} q${row.id}: API retry ${_apiProjectionRetries} projected ${retryOutcome.projectionCommit.slice(0, 12)}`);
                else if (retryDecision.escalated) {
                  log(`[worktree-projection] ${slug} q${row.id}: OPERATOR ACTION REQUIRED — ${retryDecision.operatorMessage}`);
                  broadcastDeployEvent({
                    type: 'completion-projection-retry-exhausted',
                    project: slug,
                    queueRowId: row.id,
                    code: retryDecision.code,
                    diff: retryDecision.diff,
                  });
                }
              } catch (retryErr) {
                log(`[worktree-projection] ${slug} q${row.id}: API retry ${_apiProjectionRetries} threw — ${retryErr?.message || retryErr}`);
                const retryDecision = completionProjectionRetryDecision({ attempt: _apiProjectionRetries, error: retryErr });
                if (retryDecision.retry) _apiRetryProjection();
                else if (retryDecision.escalated) log(`[worktree-projection] ${slug} q${row.id}: OPERATOR ACTION REQUIRED — ${retryDecision.operatorMessage}`);
              }
            }, 5 * 60 * 1000);
            if (typeof timer.unref === 'function') timer.unref();
          };
          _apiRetryProjection();
        }
        if (['projected', 'already-projected'].includes(_apiProjection.state)) {
          try {
            await runPostCompletionAutoPush(slug, projectRoot, row.id, row.content, promptNumberFromRow(row));
          } catch (pushErr) {
            log(`[worktree-projection] ${slug} q${row.id}: API post-projection push failed (non-fatal) — ${pushErr?.message || pushErr}`);
          }
        }
      }
    }
    if (_apiStatus === 'completed') {
      queueUpdateStatus(row.id, 'completed');
      triggerQAPipeline(row.id);
      broadcastDeployEvent({
        type: 'prompt-completed',
        project: slug,
        status: 'completed',
        promptNumber: promptNumberFromRow(row),
        queueRowId: row.id,
        commit: _apiVerdict.commit || _apiCommitHash,
        notes: _apiVerdict.summary || _apiSummary,
      });
    } else if (_apiStatus === 'partial') {
      queueUpdateStatus(row.id, 'partial', _apiVerdict.summary || _apiSummary, _apiVerdict.summary || _apiSummary);
      broadcastDeployEvent({
        type: 'prompt-completed',
        project: slug,
        status: 'partial',
        promptNumber: promptNumberFromRow(row),
        queueRowId: row.id,
        commit: _apiVerdict.commit || _apiCommitHash,
        notes: _apiVerdict.summary || _apiSummary,
      });
    } else {
      queueUpdateStatus(row.id, 'failed', _apiVerdict.summary || _apiSummary, _apiVerdict.summary || _apiSummary);
      broadcastDeployEvent({
        type: 'prompt-failed',
        project: slug,
        promptNum: promptNumberFromRow(row),
        error: _apiVerdict.summary || _apiSummary,
        reason: _apiVerdict.summary || _apiSummary,
        queueRowId: row.id,
      });
    }
    broadcastDeployEvent({ type: 'queue-updated', project: slug });
    if (_apiCliLockAcquired) {
      _tombstoneActiveCodeProcess(sessionId);
      _scheduleActiveCodeProcessDeletion(sessionId);
    }
    _releaseApiExecutorCliLock(slug, sessionId);
    releaseLock(sessionId);
    if (hasPending(slug)) {
      log(`[api-executor] ${slug}: pending prompts remain - re-spawning`);
      spawnClaudeCode(slug, 'on-exit');
    }
    return _exitRegisteredProcess('api-executor-terminal', `The registered API executor finished with status ${_apiStatus}.`);
  }

  if (useCodex) {
    // Use the execution cwd already selected for prompt discovery, Git scope and
    // commit recording. For a nested project this is <worktree>/<project subpath>,
    // while the parent worktree remains the lifecycle/Git top-level authority.
    _codexCwdInfo = resolveCodexExecutionCwd({
      rowId: row.id, slug, projectConfig,
      cwdOverride: _canonicalRoot,
    });
    if (!_codexCwdInfo.ok) {
      const errMsg = _codexCwdInfo.error;
      log(`[runner] Codex cwd guard failed: queue_id=${row.id} project=${slug || '(missing)'} error="${errMsg}"`);
      failLaunchSetup(errMsg, errMsg);
      releaseLock(sessionId);
      return _exitPreRegistration('codex-cwd-resolution', errMsg);
    }
    log(`[runner] Codex cwd guard: queue_id=${row.id} project=${slug} configured_path=${_codexCwdInfo.configuredPath} resolved_project_path=${_codexCwdInfo.resolvedPath} spawn_cwd=${_codexCwdInfo.spawnCwd}`);
  }
  if (row.coordinator_id) {
    try {
      const _latencySubtask = getSubtaskByQueueEntryId(row.id);
      log(`[coord-latency] ${new Date().toISOString()} coord=${row.coordinator_id} subtask=${_latencySubtask?.id || 'unknown'} q=${row.id} event=spawn_call_start runner=${runner || 'unknown'} source=${source}`);
    } catch {
      log(`[coord-latency] ${new Date().toISOString()} coord=${row.coordinator_id} subtask=unknown q=${row.id} event=spawn_call_start runner=${runner || 'unknown'} source=${source}`);
    }
  }
  // Final pre-spawn re-check after asynchronous routing/preflight work. Any
  // pause that arrived after the atomic claim returns the row to pending
  // before a CLI or in-process executor can start.
  if (holdQueuedDispatchForManualPause(slug, row, source)) {
    claim.released = true;
    releaseLock(sessionId);
    return _exitPreRegistration('manual-pause', 'Orbit paused the row during the final pre-spawn check.', undefined, { severity: 'info' });
  }
  if (usePTYAgents && !_agentPtyImpl) {
    const loadGate = await _runLaunchStage('session_bootstrap', () => launchCliWithPtyPolicy({
      ptyRequested: true,
      ptyModule: null,
      ptyLoadError: spawnState.ptyLoadError,
      spawnPty: async () => null,
      spawnHeadless: async () => { throw new Error('fail-closed violation: headless callback reached after PTY load failure'); },
      onUnavailable: _stopPtyUnavailable,
    }));
    if (loadGate.stopped) return _exitPreRegistration('pty-load', 'PTY loading was refused; the row was stamped with the native-load reason.');
  }
  const _verifiedComplexityForCap = _rawComplexity || parseComplexityLevel(row.content) || 'medium';
  const _verifiedMaxDurationMs = resolveProcessLeaseMaxDurationMs(config.settings, _verifiedComplexityForCap);
  _verifiedOwnershipIntent = prepareVerifiedRunnerLaunch(getDb(), {
    queueRowId: row.id,
    project: slug,
    runToken: _verifiedRunToken,
    launchAttemptId: claim.launchAttemptId,
    sessionId,
    runnerType: runner,
    maxDurationMs: _verifiedMaxDurationMs,
  });
  if (!_verifiedOwnershipIntent.ok) {
    const ownershipError = `Verified process ownership intent failed: ${_verifiedOwnershipIntent.reason}`;
    failLaunchSetup(ownershipError, ownershipError);
    releaseLock(sessionId);
    return _exitPreRegistration('verified-ownership-intent', ownershipError);
  }

  // #8610: ignored project env files are absent in isolated worktrees. Resolve
  // only opted-in database variables from the registered checkout, in memory.
  try {
    const databaseEnv = await _runLaunchStage('session_bootstrap', () => readProjectDatabaseEnvironment({
      projectRoot,
      enabled: projectConfig.settings?.['runner.databaseEnvironment'] === true,
      nativeVerification: _nativeVerification,
    }));
    if (databaseEnv) {
      _credentialSpawnEnv = applyProjectDatabaseEnvironment(
        _credentialSpawnEnv || getSpawnEnv(slug, _complexity, { tierAuthMode: _tagAuthMode }), databaseEnv);
      const evidence = { source: 'registered-project/.env.local', variables: Object.keys(databaseEnv) };
      queueMergeMetadata(row.id, { projectDatabaseEnvironment: evidence });
      log(`[project-database-env] ${slug} q${row.id}: supplied ${evidence.variables.join(', ')} from registered project`);
    }
  } catch (error) {
    return _exitPreRegistration('project-database-environment', error.message);
  }

  // ── #7396: browser policy, established BEFORE the agent spawn ─────────────
  //
  // The scope and every permitted profile are absolute and created here, not by
  // an agent-authored launcher. NODE_OPTIONS carries the guard through coding
  // CLIs into hand-written Node, Playwright and Puppeteer descendants.
  try {
    if (_nativeVerification && !_linkedGitBoundary?.linked) throw new Error('Scoped native verification requires an assigned linked worktree');
    _agentBrowserRuntime = prepareAgentBrowserRuntime({
      executionRoot: _executionRoot,
      queueRowId: row.id,
      promptNumber: row.prompt_number || row.authoritative_prompt_number || null,
      inheritedNodeOptions: _protectedRunEnv.NODE_OPTIONS || process.env.NODE_OPTIONS,
      inheritedPath: _protectedRunEnv.PATH || _protectedRunEnv.Path || process.env.PATH || process.env.Path,
      hostHooks: _commitRecorder?.hostHooks || {},
      nativeVerification: _nativeVerification,
      dependencyMode: _isolationClaimCtx?.worktreeConfig?.dependencyMode || null,
    });
    await _agentBrowserRuntime.ready();
    _agentBrowserRuntime.observe((browserEvent) => {
      try {
        queueMergeMetadata(row.id, { agentBrowser: browserEvent });
        broadcastDeployEvent({ type: 'queue-updated', project: slug, queueRowId: row.id });
        log(`[agent-browser] ${slug} q${row.id}: state=${browserEvent.state} attempt=${browserEvent.attempt || 'n/a'}/${browserEvent.maxAttempts} ${browserEvent.message || ''}`);
      } catch (error) {
        log(`[agent-browser] ${slug} q${row.id}: could not surface browser event — ${error?.message || error}`);
      }
    });
    // ORBIT_UNATTENDED_RUN marks an Orbit queue run (never an interactive
    // session). The user dcg allowlist scopes its stash-drop/stash-clear
    // allowances to this condition, so an unattended run cleaning its own
    // disposable worktree cannot stall for hours on a guard question nobody is
    // watching. Interactive sessions and canonical checkouts keep the warning.
    _protectedRunEnv = { ..._protectedRunEnv, ..._agentBrowserRuntime.env };
    _protectedRunEnv.ORBIT_UNATTENDED_RUN = '1';
  } catch (error) {
    const browserSetupError = `Managed browser policy setup failed: ${error?.message || error}`;
    failLaunchSetup(browserSetupError, browserSetupError);
    releaseLock(sessionId);
    return _exitPreRegistration('agent-browser-policy', browserSetupError);
  }

  // ── #7144: OS process-tree authority, established BEFORE the spawn ─────────
  //
  // Ownership of the whole descendant tree is a PRECONDITION of launching, not
  // a best effort. The job object is created here so that the only thing left
  // to do once the agent PID exists is a single assign call.
  //
  // A failure here defers the run with its own reason. It is not a provisioning
  // timeout and it does not consume the row's launch attempt.
  const _processTreeAuthority = getProcessTreeAuthority({ log });
  const _processTreeRunKey = `${slug}:${row.id}:${sessionId}`;
  const _processTreeAcquisition = await runLaunchPreflightStage(
    () => _processTreeAuthority.acquire({
      runKey: _processTreeRunKey,
      queueRowId: row.id,
      sessionId,
    }),
    { stage: 'process_tree_authority', onStageMeasured: _recordPreclaimLaunchHold },
  );
  if (!_processTreeAcquisition.ok) {
    const _treeDeferral = _processTreeAcquisition.deferral;
    // #8630 — the author sees why the launch is held, not the bare pipe error.
    const _treeHeldMessage = `Launch held: process tracker unavailable (${_treeDeferral.code}${_processTreeAcquisition.detail ? ` — ${_processTreeAcquisition.detail}` : ''}). Orbit retries automatically; no agent was started.`;
    log(`[process-tree] ${slug} q${row.id}: ${_treeDeferral.reason}; deferring launch rather than running unmanaged`);
    // Records the rejected-preflight lifecycle event through the one authority
    // for it, so this deferral is visible in the pipeline as its own gate rather
    // than as an unexplained re-queue. Attribution must never be what stops a
    // deferral from happening, hence the guard.
    try {
      launchPreflightDisposition({
        gate: PROCESS_TREE_AUTHORITY_GATE,
        candidateRow: row,
        evidence: { queueRowId: row.id, reason: _treeDeferral.reason },
        reason: _treeDeferral.reason,
      });
    } catch (dispositionError) {
      log(`[process-tree] ${slug} q${row.id}: deferral attribution failed — ${dispositionError?.message || dispositionError}`);
    }
    // Restore the row to `pending` WITHOUT marking it failed and WITHOUT
    // incrementing its failure count, so an assignment problem can never be
    // mistaken for — or accounted as — a provisioning timeout.
    releasePreSpawnClaimToPending(_treeHeldMessage, { type: 'queue-updated', project: slug });
    releaseLock(sessionId);
    return _exitPreRegistration('process-tree-authority-deferred', _treeHeldMessage, undefined, { severity: 'info' });
  }
  _processTreeJob = _processTreeAcquisition.job;

  try {
    if (useCodewhale) {
      const _codewhaleKey = (() => {
        try { return getSecret(DEEPSEEK_API_KEY_VAULT_SERVICE, slug) || null; } catch { return null; }
      })();
      if (!_codewhaleKey) {
        const errMsg = 'CodeWhale requires DEEPSEEK_API_KEY in Vault (service deepseek_api_key).';
        log(`[runner] ${errMsg} — failing prompt #${row.id}`);
        queueUpdateStatus(row.id, 'failed', errMsg, errMsg);
        releaseLock(sessionId);
        return _exitPreRegistration('codewhale-credential', errMsg);
      }
      const _codewhaleRequested = resolveHarnessAuthority({ config: loadConfig(), projectSlug: slug, runner: 'codewhale' });
      const _codewhaleAuthority = adapterAuthority({
        runner: 'codewhale', posture: _codewhaleRequested.requestedPosture,
        boundary: _codewhaleRequested.executionBoundary, interactive: Boolean(usePTYAgents && _agentPtyImpl),
      });
      const _codewhaleHome = resolveCodewhaleHome({ projectRoot: _executionRoot, queueRowId: row.id });
      const _codewhaleManaged = writeManagedCodewhaleConfig({
        home: _codewhaleHome,
        approvalPolicy: _codewhaleAuthority.approvalPolicy,
        sandboxMode: _codewhaleAuthority.sandboxMode,
        allowShell: true,
        orbitPort: config._port || config.port || resolveOrbitPort(),
        projectSlug: slug,
        selfReferentialReadOnly: slug === 'orbit',
        queueRowId: row.id,
      });
      const _codewhaleOrbitMcp = await checkRunnerOrbitMcpConnection({
        entry: _codewhaleManaged.orbitEntry,
        projectSlug: slug,
        configPath: _codewhaleManaged.mcpConfigPath,
        shape: 'codewhale-bridge',
      });
      rowMetadata.orbitMcp = { ..._codewhaleOrbitMcp, configPath: _codewhaleManaged.mcpConfigPath };
      try { getDb().prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(rowMetadata), row.id); } catch { /* display metadata is non-critical */ }
      const _operatorRequestedModel = row.model || effectiveModel || 'deepseek-flash';
      const _codewhaleBin = resolvedCodewhaleBin || 'codewhale';
      const _codewhaleVersion = getCodewhaleVersion(_codewhaleBin);
      const _resolveResult = await resolveCodewhaleModelOffThread({
        binaryPath: _codewhaleBin,
        model: _operatorRequestedModel,
        version: _codewhaleVersion,
        env: { ...process.env, DEEPSEEK_API_KEY: _codewhaleKey },
      });

      if (!_resolveResult.ok || _resolveResult.usedFallback || _resolveResult.resolved !== mapOrbitModelToCodewhale(_operatorRequestedModel)) {
        const refusalReason = _resolveResult.refusalReason ||
          `CodeWhale model resolution fallback refused: requested '${_operatorRequestedModel}', resolved to '${_resolveResult.resolved || 'unknown'}' (used_fallback: ${_resolveResult.usedFallback ?? true})`;
        log(`[runner] prompt #${row.id}: ${refusalReason} — failing prompt #${row.id}`);
        queueUpdateStatus(row.id, 'failed', refusalReason, refusalReason);
        releaseLock(sessionId);
        return _exitPreRegistration('codewhale-model-refusal', refusalReason);
      }

      const _codewhaleResolvedModel = _resolveResult.resolved;
      effectiveModel = _codewhaleResolvedModel;
      rowMetadata.requestedModel = _operatorRequestedModel;
      rowMetadata.resolvedModel = _codewhaleResolvedModel;
      rowMetadata.codewhaleVersion = _codewhaleVersion;
      if (rowMetadata.routingTruth) {
        if (rowMetadata.routingTruth.requested) rowMetadata.routingTruth.requested.model = _operatorRequestedModel;
        if (rowMetadata.routingTruth.resolved) rowMetadata.routingTruth.resolved.model = _codewhaleResolvedModel;
      }
      setPromptModel(row.id, _codewhaleResolvedModel);
      queueMergeMetadata(row.id, {
        requestedModel: _operatorRequestedModel,
        resolvedModel: _codewhaleResolvedModel,
        codewhaleVersion: _codewhaleVersion,
      });
      // CodeWhale takes no --effort flag; the tier's effort reaches it as the
      // `reasoning_effort` key in this run's own CodeWhale home (see
      // codewhale-runner.js for the measurement). Written unconditionally so a
      // reused home cannot carry a previous run's value into this one.
      const _codewhaleEffort = writeCodewhaleReasoningEffort({
        home: _codewhaleHome,
        effort: effectiveEffort,
      });
      const _codewhaleArgs = usePTYAgents && _agentPtyImpl
        ? buildCodewhaleTuiArgs({ cwd: _executionRoot, prompt: _agentEffectiveContent, model: _codewhaleResolvedModel, authorityArgs: _codewhaleAuthority.args })
        : buildCodewhaleExecArgs({ cwd: _executionRoot, prompt: _agentEffectiveContent, model: _codewhaleResolvedModel, authorityArgs: _codewhaleAuthority.args });
      const _codewhaleEnv = buildCodewhaleSpawnEnv({
        apiKey: _codewhaleKey,
        home: _codewhaleHome,
        managedConfigPath: _codewhaleManaged.managedConfigPath,
        requirementsPath: _codewhaleManaged.requirementsPath,
        allowShell: true,
        approvalPolicy: _codewhaleAuthority.approvalPolicy,
        sandboxMode: _codewhaleAuthority.sandboxMode,
        sourceEnv: buildChildEnv({
          ...(_credentialSpawnEnv || getSpawnEnv(slug, _complexity)),
          ..._protectedRunEnv,
          ORBIT_QUEUE_ROW_ID: String(row.id),
          ORBIT_PROMPT_NUMBER: String(row.prompt_number || row.authoritative_prompt_number || ''),
          ORBIT_PROJECT_SLUG: slug,
        }, true),
      });
      if (_linkedGitBoundary?.linked && _codewhaleRequested.executionBoundary === 'workspace-only') {
        const gitProbe = await _probeLinkedGitLaunch({
          runner: 'codewhale', executablePath: resolvedCodewhaleBin,
          args: _codewhaleArgs, env: _codewhaleEnv, cwd: _executionRoot,
        });
        if (!gitProbe.ok) return _exitPreRegistration('runner-git-metadata', gitProbe.reason);
      }
      const _codewhaleDiagnostics = _verifiedHarnessPreflight?.requested?.runner === 'codewhale'
        ? _verifiedHarnessPreflight.diagnostics
        : authorityDiagnostics({
        requested: _codewhaleRequested,
        effective: { ..._codewhaleAuthority, writesAvailable: true },
        detection: { cliDetected: true, executablePath: resolvedCodewhaleBin },
        preflight: { status: 'passed' },
      });
      queueMergeMetadata(row.id, { agentHarness: _linkedGitDiagnostics || _codewhaleDiagnostics });
      const _codewhaleFailure = autonomousAuthorityFailure(_codewhaleDiagnostics);
      if (_codewhaleRequested.requestedPosture === 'full-access' && _codewhaleFailure) throw new Error(_codewhaleFailure);
      log(`[runner] prompt #${row.id}: CodeWhale ${_codewhaleAuthority.invocationMode} bin=${resolvedCodewhaleBin} requested=${_operatorRequestedModel} resolved=${_codewhaleResolvedModel} codewhaleVersion=${_codewhaleVersion} model=${_codewhaleResolvedModel} posture=${_codewhaleAuthority.runtimePosture} sandbox=${_codewhaleAuthority.sandboxMode} effort=${_codewhaleEffort.applied} (requested ${_codewhaleEffort.requested})`);
      if (usePTYAgents && _agentPtyImpl) {
        child = await _runLaunchStage('process_spawn', async () => spawnAgentPtyAsChild({
          rawTranscriptPath: logWriter?.rawPtyPath,
          processTreeRunKey: _processTreeRunKey,
          agentHost: await _agentBrowserRuntime.handoff(),
          command: resolvedCodewhaleBin, args: _codewhaleArgs, cwd: _executionRoot, env: _codewhaleEnv,
          agentLabel: 'codewhale', sessionId, queueRowId: row.id,
          oversizedPrompt: { content: _agentEffectiveContent, argIndex: _codewhaleArgs.length - 1 },
          stdinFile: null,
          completionLogPath: join(projectRoot, projectConfig?.completion_log || 'COMPLETION_LOG.md'),
          quotaProviderKey: _quotaProviderKey(row, 'codewhale'), onQuotaDetected: _handleEarlyQuotaDetected,
          onCompletionSignal: (reason) => {
            broadcastDeployEvent({ type: 'pty-completion-log-updated', project: slug, sessionId, queueRowId: row.id });
            _markPtyParkedAndScheduleCompletion({ slug, sessionId, queueRowId: row.id, completionSignalReason: reason });
          },
        }));
      } else {
        _assertSpawnEligible('process_spawn');
        child = spawnAgentCli(buildCommandAndEnv({ prepareAgentCliSpawn, runner: 'codewhale', mode: 'queue', command: resolvedCodewhaleBin, args: _codewhaleArgs, cwd: _executionRoot, env: _codewhaleEnv, stdio: 'pipe' }));
        child._usesPipes = true;
        _ensureChildObservation(child);
      }
      child._usesPipes = !child._ptyMode;
      log(`[runner] CodeWhale spawned via ${child?._ptyMode ? 'PTY' : 'pipe'} spawn: pid=${child.pid}`);
    } else if (useGrok || useMuse || useOpenCode || useCommandCode) {
      const _nativeRunner = useGrok ? 'grok' : useMuse ? 'muse' : useCommandCode ? 'commandcode' : 'opencode';
      const _nativeBin = useGrok ? resolvedGrokBin : useMuse ? resolvedMuseBin : useCommandCode ? resolvedCommandCodeBin : resolvedOpenCodeBin;
      const _nativeRequested = resolveHarnessAuthority({ config: loadConfig(), projectSlug: slug, runner: _nativeRunner });
      const _nativeInteractive = Boolean(usePTYAgents && _agentPtyImpl && !_linkedGitLaunch(_nativeRunner).sandboxed);
      const _nativeAuthority = adapterAuthority({
        runner: _nativeRunner, posture: _nativeRequested.requestedPosture,
        boundary: _nativeRequested.executionBoundary, interactive: _nativeInteractive,
        explicitPermission: _nativeRequested.explicitPermission,
        writableRoots: _linkedGitBoundary?.ok && _linkedGitBoundary.linked ? [
          _linkedGitBoundary.commonDir, _linkedGitBoundary.gitDir,
          ...(_commitRecorder?.runDir ? [_commitRecorder.runDir] : []),
          dirname(_reportDelivery.path),
          ...(_isoRegistrationOwnership?.externalWritePaths || []),
        ] : [],
        deniedRoots: _linkedGitBoundary?.siblingGitDirs || [],
      });
      if (_nativeRunner === 'grok') {
        try {
          await _runLaunchStage('agent_trust', () => ensureGrokRegisteredTrust(projectRoot, _executionRoot));
          queueMergeMetadata(row.id, { grokTrust: { state: 'provisioned', path: _executionRoot, source: 'registered-worktree' } });
        } catch (error) {
          const validationFailed = error.code === 'GROK_WORKSPACE_INVALID' || /not an exact worktree|path traversal|module escapes/.test(error.message);
          const question = validationFailed
            ? `Grok launch workspace validation failed for ${_executionRoot}: ${error.message}. Review the registered project and assigned worktree in Needs You. Folder consent cannot repair this validation failure.`
            : `Grok folder trust setup failed for ${_executionRoot}: ${error.message}. Open Needs You, fix the host trust store, then use Trust and continue.`;
          const released = queueReleaseLaunchClaim(row.id, question, {
            status: 'needs_input', launchAttemptId: claim.launchAttemptId,
            failureStage: 'agent_trust',
          });
          if (released) {
            claim.released = true;
            _completeLaunchStage();
            queueMarkNeedsInput(row.id, question, `Grok folder trust setup failed for ${_executionRoot}: ${error.message}`);
            queueMergeMetadata(row.id, { grokTrust: { state: 'setup-required', path: _executionRoot, reason: error.message, validationFailed, launchAttemptId: claim.launchAttemptId, retryPolicy: 'operator-only' },
              launchPreparation: { stage: 'agent-trust', registered: false, reason: question } });
            broadcastDeployEvent({ type: 'needs-input', project: slug, queueRowId: row.id, question, source: 'grok-folder-trust', headless: true });
            broadcastDeployEvent({ type: 'pipeline-refresh', project: slug });
            broadcastDeployEvent({ type: 'apollo-taskbar', duration: 15000 });
          } else {
            failLaunchSetup(question, error.message);
          }
          releaseLock(sessionId);
          return _exitPreRegistration('agent-trust', question);
        }
      }
      const _nativeEnv = buildChildEnv({
        ...(_credentialSpawnEnv || getSpawnEnv(slug, _complexity)), ..._protectedRunEnv,
        ORBIT_QUEUE_ROW_ID: String(row.id), ORBIT_PROMPT_NUMBER: String(row.prompt_number || ''),
        ORBIT_PROJECT_SLUG: slug, PWD: _executionRoot, INIT_CWD: _executionRoot, ORBIT_PROJECT_ROOT: _executionRoot,
      }, true);
      if (_nativeRunner === 'opencode') {
        const _managedPath = join(_executionRoot, '.orbit', 'opencode', `q${row.id}`, 'opencode.json');
        const _runtimePermission = mergeOpenCodeRuntimePermission(_nativeAuthority.permission, _nativeEnv.OPENCODE_PERMISSION);
        const _openCodeBridgeEntry = buildOrbitCodexEntry({
          orbitPort: config._port || config.port || resolveOrbitPort(),
          projectSlug: slug,
          selfReferentialReadOnly: slug === 'orbit',
          queueRowId: row.id,
        });
        const _openCodeOrbitEntry = {
          type: 'remote',
          url: _openCodeBridgeEntry.url,
          headers: _openCodeBridgeEntry.http_headers,
          enabled: true,
        };
        // Read the operator's "provider" block from the REAL opencode.json before the
        // child env redirects XDG dirs. This carries self-hosted provider definitions
        // (llama.cpp, LM Studio, Ollama) into the managed config without copying any
        // credentials — only the provider metadata block. No-op if the file is absent.
        const _operatorProvider = readOpenCodeOperatorProviderBlock();
        writeManagedOpenCodeConfig({
          configPath: _managedPath,
          permission: _runtimePermission,
          orbitMcp: _openCodeOrbitEntry,
          ...(_operatorProvider ? { existingConfig: { provider: _operatorProvider } } : {}),
        });
        const _openCodeOrbitMcp = await checkRunnerOrbitMcpConnection({
          entry: _openCodeOrbitEntry,
          projectSlug: slug,
          configPath: _managedPath,
          shape: 'opencode-remote',
        });
        rowMetadata.orbitMcp = { ..._openCodeOrbitMcp, configPath: _managedPath };
        try { getDb().prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(rowMetadata), row.id); } catch { /* display metadata is non-critical */ }
        _nativeEnv.OPENCODE_CONFIG = _managedPath;
        _nativeEnv.OPENCODE_PERMISSION = JSON.stringify(_runtimePermission);
      }
      if (_nativeRunner === 'commandcode') {
        const _commandCodeBootstrap = await _runLaunchStage(
          'session_bootstrap',
          () => orbitSessionBootstrap.ensure({ projectSlug: slug, provider: 'commandcode' }),
        );
        rowMetadata.orbitMcp = {
          shape: 'commandcode-project-http',
          status: _commandCodeBootstrap.ok ? 'Local connection' : 'Unavailable',
          ok: _commandCodeBootstrap.ok,
          reason: _commandCodeBootstrap.reason,
          configPath: _commandCodeBootstrap.configPath,
        };
        try { getDb().prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(rowMetadata), row.id); } catch { /* display metadata is non-critical */ }
        log(`[orbit-mcp-bootstrap] commandcode/${slug}: ${_commandCodeBootstrap.reason} changed=${_commandCodeBootstrap.changed}`);
      }
      const _nativeArgs = _nativeRunner === 'grok'
        ? buildGrokArgs({ prompt: _agentEffectiveContent, model: effectiveModel, authorityArgs: _nativeAuthority.args, interactive: _nativeInteractive })
        : _nativeRunner === 'muse'
          ? buildMuseArgs({ cwd: _executionRoot, prompt: _agentEffectiveContent, model: effectiveModel, effort: effectiveEffort, authorityArgs: _nativeAuthority.args, interactive: _nativeInteractive })
          : _nativeRunner === 'commandcode'
            ? buildCommandCodeArgs({ prompt: _agentEffectiveContent, model: effectiveModel, effort: effectiveEffort, authorityArgs: _nativeAuthority.args, interactive: _nativeInteractive, prefixArgs: resolvedCommandCodePrefixArgs })
          : buildOpenCodeArgs({ prompt: _agentEffectiveContent, model: effectiveModel, authorityArgs: _nativeAuthority.args, interactive: _nativeInteractive });
      if (_linkedGitBoundary?.linked && _nativeRequested.executionBoundary === 'workspace-only') {
        const gitProbe = await _probeLinkedGitLaunch({
          runner: _nativeRunner, executablePath: _nativeBin, args: _nativeArgs,
          env: _nativeEnv, cwd: _executionRoot,
        });
        if (!gitProbe.ok) return _exitPreRegistration('runner-git-metadata', gitProbe.reason);
      }
      if (_openCodeGoTier) {
        // #7628 — the row records the exact id OpenCode is launched with. `--model`
        // and the row therefore come from one value, so the picker's "in use" set, the
        // model chip, and the completion record all read the SUBSCRIPTION route rather
        // than a bare model name that could belong to another provider.
        const _goModelArgIdx = _nativeArgs.indexOf('--model');
        const _goRecordedModel = _goModelArgIdx >= 0 ? (_nativeArgs[_goModelArgIdx + 1] || effectiveModel) : effectiveModel;
        rowMetadata.resolvedModel = _goRecordedModel;
        try {
          queueMergeMetadata(row.id, {
            resolvedModel: _goRecordedModel,
            resolvedProvider: OPENCODE_GO_PROVIDER_ID,
            opencodeGo: { provider: OPENCODE_GO_PROVIDER_ID, model: _goRecordedModel },
          });
        } catch { /* the in-memory row metadata and the args agree regardless */ }
        log(`[runner] prompt #${row.id}: OpenCode Go subscription route — model=${_goRecordedModel} harness=opencode`);
      }
      const _nativeDiagnostics = _verifiedHarnessPreflight?.requested?.runner === _nativeRunner
        ? _verifiedHarnessPreflight.diagnostics
        : authorityDiagnostics({
        requested: _nativeRequested,
        effective: { ..._nativeAuthority, writesAvailable: true },
        detection: _nativeRunner === 'grok' ? detectGrokCli({ configuredPath: _nativeBin }) : _nativeRunner === 'muse' ? detectMuseCli({ configuredPath: _nativeBin }) : _nativeRunner === 'commandcode' ? detectCommandCodeCli({ configuredPath: _nativeBin }) : detectOpenCode({ configuredPath: _nativeBin }),
        preflight: { status: 'passed' },
      });
      queueMergeMetadata(row.id, { agentHarness: _linkedGitDiagnostics || _nativeDiagnostics });
      log(`[runner] prompt #${row.id}: ${_nativeRunner} ${_nativeAuthority.invocationMode} bin=${_nativeBin} posture=${_nativeAuthority.runtimePosture} boundary=${_nativeRequested.executionBoundary}`);
      if (_nativeInteractive) {
        child = await _runLaunchStage('process_spawn', async () => spawnAgentPtyAsChild({
          rawTranscriptPath: logWriter?.rawPtyPath,
          processTreeRunKey: _processTreeRunKey,
          agentHost: await _agentBrowserRuntime.handoff(),
          command: _nativeBin, args: _nativeArgs, cwd: _executionRoot, env: _nativeEnv,
          agentLabel: _nativeRunner, sessionId, queueRowId: row.id,
          oversizedPrompt: { content: _agentEffectiveContent, argIndex: _nativeArgs.length - 1 },
          stdinFile: null, completionLogPath: join(projectRoot, projectConfig?.completion_log || 'COMPLETION_LOG.md'),
          quotaProviderKey: _quotaProviderKey(row, _nativeRunner), onQuotaDetected: _handleEarlyQuotaDetected,
          onCompletionSignal: (reason) => _markPtyParkedAndScheduleCompletion({ slug, sessionId, queueRowId: row.id, completionSignalReason: reason }),
        }));
      } else {
        // OpenCode `run`, Muse `exec`, and Command Code `--print` receive the prompt as argv and wait for EOF on stdin.
        // Keep stdout/stderr piped for lifecycle capture, but ignore stdin so a
        // headless run cannot wait on an open input pipe. Grok retains its pipe.
        const _nativeStdio = ['opencode', 'muse', 'commandcode'].includes(_nativeRunner)
          ? ['ignore', 'pipe', 'pipe']
          : 'pipe';
        _assertSpawnEligible('process_spawn');
        child = spawnAgentCli(buildCommandAndEnv({ prepareAgentCliSpawn, runner: _nativeRunner, mode: 'queue', command: _nativeBin, args: _nativeArgs, cwd: _executionRoot, env: _nativeEnv, stdio: _nativeStdio }));
        child._usesPipes = true;
        _ensureChildObservation(child);
      }
      child._nativeArgs = _nativeArgs;
    } else if (useAntigravity) {
      // #2850a: Antigravity runs through the agy.exe CLI, routed via the PTY
      // agent path so output streams live into the CLI tab — MIRRORS the Gemini
      // PTY block above (non-interactive, exits, spawnAgentPtyAsChild), NOT
      // Claude (parks) or Codex (interactive base mode).
      const resolved = antigravityCli || await resolveAntigravityCliAsync();
      if (!resolved) {
        // #8579 — Antigravity went missing after the earlier probe: the row waits, it is not failed.
        log(`[runner] Antigravity CLI (agy) not found — holding prompt #${row.id} on no_agent_available`);
        const holdMsg = holdForNoAgentAvailable('Antigravity', 'antigravity-cli-resolution');
        return _exitPreRegistration('antigravity-cli-resolution', holdMsg, undefined, { severity: 'info' });
      }
      const _antigravityBootstrap = await _runLaunchStage(
        'session_bootstrap',
        () => orbitSessionBootstrap.ensure({ projectSlug: slug, provider: 'antigravity' }),
      );
      if (!_antigravityBootstrap.ok) {
        // NON-FATAL: Orbit MCP access is optional for the provider spawn. Missing
        // credentials/config must never fail or block the queued Antigravity row.
        log(`[orbit-mcp-bootstrap] antigravity/${slug}: skipped (${_antigravityBootstrap.reason}) — running without Orbit MCP tools`);
      } else {
        log(`[orbit-mcp-bootstrap] antigravity/${slug}: ${_antigravityBootstrap.reason} changed=${_antigravityBootstrap.changed}`);
      }
      // Keep this runner's metadata tied to the Antigravity configuration it
      // actually wrote; it must never inherit the Codex config.toml entry.
      rowMetadata.orbitMcp = {
        shape: 'antigravity-bootstrap',
        status: _antigravityBootstrap.ok ? 'Local connection' : 'Unavailable',
        ok: _antigravityBootstrap.ok,
        reason: _antigravityBootstrap.reason,
        configPath: _antigravityBootstrap.configPath,
      };
      try { getDb().prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(rowMetadata), row.id); } catch { /* display metadata is non-critical */ }
      // #7609 — resolve the exact agy model id BEFORE anything is launched.
      // The interactive launch previously passed no `--model` at all, so agy
      // ran its own last-used model while the row claimed the tier's (#7602:
      // tier `gemini-3.8-flash` + High, agy footer "Gemini 3.7 Flash (Low)").
      // The id list comes from `agy models` through CLI discovery — off the
      // main thread, cached per agy version — and an id that is not in it
      // refuses the launch rather than letting agy choose.
      const _agyModel = await _runLaunchStage(
        'model_resolution',
        () => resolveAgyModelForLaunch({ model: effectiveModel, effort: effectiveEffort }),
      );
      if (!_agyModel.ok) {
        const errMsg = `Antigravity model resolution refused — ${_agyModel.reason}`;
        log(`[runner] prompt #${row.id}: ${errMsg}`);
        queueUpdateStatus(row.id, 'failed', errMsg, errMsg);
        _failCoordinatorChildDispatch(errMsg);
        releaseLock(sessionId);
        return _exitPreRegistration('antigravity-model-refusal', errMsg);
      }
      const _agyModelId = _agyModel.id;
      // The row must name the model agy is actually launched with. Recording
      // the requested id and the resolved one separately is what makes a
      // mismatch visible instead of invisible.
      effectiveModel = _agyModelId;
      rowMetadata.requestedModel = _agyModel.model;
      rowMetadata.resolvedModel = _agyModelId;
      rowMetadata.agyModel = agyModelRowMetadata(_agyModel);
      if (rowMetadata.routingTruth) {
        if (rowMetadata.routingTruth.requested) rowMetadata.routingTruth.requested.model = _agyModel.model;
        if (rowMetadata.routingTruth.resolved) rowMetadata.routingTruth.resolved.model = _agyModelId;
      }
      setPromptModel(row.id, _agyModelId);
      queueMergeMetadata(row.id, {
        requestedModel: _agyModel.model,
        resolvedModel: _agyModelId,
        agyModel: rowMetadata.agyModel,
      });
      log(`[runner] prompt #${row.id}: Antigravity model requested=${_agyModel.model || 'none'} effort=${_agyModel.effort || 'none'} -> agy id ${_agyModelId} (agy ${_agyModel.version || 'version-unknown'}, source=${_agyModel.source}${_agyModel.effortClamped ? `, effort '${_agyModel.effort}' clamped to '${_agyModel.passedEffort}'` : ''})`);
      // agy interactive mode takes the initial prompt as the
      // --prompt-interactive flag value, streams progress through the PTY, then
      // parks. #8632: there is no --print fallback. Queued agy is always a
      // subscription login here (API-key mode holds above), and Google's terms
      // forbid wrapping agy headless on a consumer login, so a run with no
      // terminal stops instead of going headless.
      // #6054 — sourced from sessionMaxMinutes until that duplicate wall-clock
      // cap was folded into sessionMaxRuntimeMinutes (Queue & Sessions > Max
      // runtime), which is now the single absolute session cap.
      _antigravitySessionCapSec = Math.max(60, (Number(config.settings?.sessionMaxRuntimeMinutes || 0) || 0) * 60 || 3600);
      // #4020 — agy 1.0.10: --prompt-interactive REQUIRES the prompt content as
      // a direct argv value. The old stdin/temp-file feed is removed below.
      const _antigravityInteractiveArgs = buildAntigravityInteractiveArgs({
        cwd: _executionRoot,
        prompt: _agentEffectiveContent,
        model: _agyModelId,
        effort: _agyModel.passedEffort,
      });
      const _antigravityInteractivePromptArgIndex = _antigravityInteractiveArgs.indexOf('--prompt-interactive') + 1;
      const _maskAgyPromptArg = (args) => args.map((arg, idx) => ['--print', '--prompt-interactive'].includes(args[idx - 1]) ? `[prompt:${String(arg).length} chars]` : arg);
      log(`[runner] Antigravity PTY args: ${JSON.stringify(_maskAgyPromptArg(_antigravityInteractiveArgs))}`);
      // Pre-trust (REQUIRED, mirror Codex). Without it agy hits its
      // workspace-trust / onboarding gate and the unattended PTY hangs (#2742).
      // The agent-pretrust 'antigravity' adapter seeds
      // ~/.gemini/antigravity-cli/settings.json trustedWorkspaces[] + onboarding.
      try {
        await _runLaunchStage('agent_trust', () => ensureAgentTrust('antigravity', _executionRoot));
      } catch (pretrustErr) {
        if (_isFatalLaunchStageError(pretrustErr)) {
          throw _throwPreRegistration('agent-trust', pretrustErr.message, pretrustErr);
        }
        log(`[agent-pretrust] antigravity trust check failed; Gemini needs a terminal, stopping: ${pretrustErr.message}`);
        _recordLaunchPreparationDiagnostic(row, 'agent-trust', `Antigravity trust setup failed: ${pretrustErr.message}`, { severity: 'info' });
        _antigravityPretrustFailed = true;
        _spawnPretrustFailMsg = pretrustErr.message;
      }
      const _ptyDecision = !_antigravityPretrustFailed && usePTYAgents && _agentPtyImpl ? 'pty' : 'headless';
      log(`[pty-diag] usePTYAgents=${usePTYAgents} _agentPtyImpl=${typeof _agentPtyImpl} ptyNode=${Boolean(_agentPtyImpl)} pretrust_failed=${_antigravityPretrustFailed} -> decision=${_ptyDecision}`);
      _recordSpawnDecision(_ptyDecision, _ptyDecision === 'headless' ? _headlessDecisionReason(_antigravityPretrustFailed) : null);
      log(`[queue-runner] spawning antigravity via ${_ptyDecision === 'pty' ? 'PTY' : 'headless pipe'}`);
      // #2850a item 6 / F3: agy --print EXITS (it does not park). Interactive
      // agy parks; primary completion is the COMPLETION_LOG chokidar ->
      // onCompletionSignal path (same as Gemini). Keep the exit-marker path as
      // a fallback for print/headless or unexpected early exits.
      // But agy may exit WITHOUT writing the log, and the PTY
      // shell used to remain open so the wrapped child would not emit 'exit' until
      // grace-cleanup kills it minutes later, leaving the row stuck in 'running'.
      // _agyCompletionSignalFired tracks the COMPLETION_LOG path; the exit-marker
      // watcher below finalizes promptly otherwise.
      let _agyCompletionSignalFired = false;
      const _finalizeAgyOnExit = (exitCode) => {
        if (_exitHandled) return;
        _agyCompletionSignalFired = true; // claim it so a late COMPLETION_LOG signal defers
        const _code = Number.isFinite(exitCode) ? exitCode : 0;
        // Isolated AGY runs cannot use the parked completion-log shortcut: that
        // path would stamp the canonical log before the sandbox branch had been
        // integrated. Close the parked shell and converge on the normal exit
        // finalizer, which serializes integration before any Shipped verdict.
        log(`[agent-pty] antigravity: agy exited code=${_code} — protected finalization for session ${sessionId}`);
        try { child?.kill?.('SIGTERM'); } catch { /* exit handler also stops descendants */ }
        handleProcessExit(_processExitContext, _code, null);
      };
      if (!_antigravityPretrustFailed && usePTYAgents && _agentPtyImpl) {
        try {
          // #4020 — prompt is carried in --prompt-interactive's argv value now,
          // so no stdin temp file is piped into the PTY (would double-feed agy).
          child = await _runLaunchStage('process_spawn', async () => spawnAgentPtyAsChild({
            rawTranscriptPath: logWriter?.rawPtyPath,
            processTreeRunKey: _processTreeRunKey,
          agentHost: await _agentBrowserRuntime.handoff(),
            command: resolved.cliPath,
            args: _antigravityInteractiveArgs,
            cwd: _executionRoot,
            env: {
              ...(_credentialSpawnEnv || getSpawnEnv(slug, _complexity, { tierAuthMode: _tagAuthMode })),
              ..._protectedRunEnv,
              ...(_sandboxCtx ? { ORBIT_SANDBOX: 'true' } : {}),
              LEAN_CTX_DISABLED: '1',
            },
            agentLabel: 'antigravity',
            sessionId,
            queueRowId: row.id,
            oversizedPrompt: {
              content: _antigravityInteractiveArgs[_antigravityInteractivePromptArgIndex],
              argIndex: _antigravityInteractivePromptArgIndex,
            },
            stdinFile: null,
            completionLogPath: join(_executionRoot, projectConfig?.completion_log || 'COMPLETION_LOG.md'),
            _executionRoot,
            projectRoot,
            quotaProviderKey: _quotaProviderKey(row, 'antigravity'),
            onQuotaDetected: _handleEarlyQuotaDetected,
            onCompletionSignal: (reason) => {
              broadcastDeployEvent({ type: 'pty-completion-log-updated', project: slug, sessionId, queueRowId: row.id });
              log(`[agy-isolation] ${slug} q${row.id}: sandbox completion signal (${reason || 'unknown'}); waiting on protected exit finalizer`);
              _finalizeAgyOnExit(0);
            },
          }));
          child._ptyMode = true;
          // Watch the per-shell exit marker (agy's $LASTEXITCODE, written the
          // instant agy returns). chokidar 'add' fires on creation, well before
          // the internal 1s marker poll deletes it; if the read loses that race
          // we default to exit 0 (treated as completed).
          if (child._ptyPidExpectedToken) {
            const _agyMarkerFile = child._ptyPidExpectedToken;
            let _agyMarkerWatcher = null;
            const _onAgyMarker = () => {
              if (_agyCompletionSignalFired || _exitHandled) {
                try { _agyMarkerWatcher?.close(); } catch { /* ignore */ }
                _agyMarkerWatcher = null;
                return;
              }
              let _agyExitCode = 0;
              try { _agyExitCode = parseInt(String(readFileSync(_agyMarkerFile, 'utf8')).trim(), 10); } catch { _agyExitCode = 0; }
              if (!Number.isFinite(_agyExitCode)) _agyExitCode = 0;
              try { _agyMarkerWatcher?.close(); } catch { /* ignore */ }
              _agyMarkerWatcher = null;
              _finalizeAgyOnExit(_agyExitCode);
            };
            try {
              _agyMarkerWatcher = chokidarWatch(_agyMarkerFile, { persistent: false, ignoreInitial: true, ignorePermissionErrors: true });
              _agyMarkerWatcher.on('add', _onAgyMarker);
              _agyMarkerWatcher.on('change', _onAgyMarker);
              _agyMarkerWatcher.on('error', (err) => {
                log(`[agent-pty] antigravity exit-marker watcher error for ${sessionId}: ${err?.message || err}`);
              });
              log(`[agent-pty] antigravity: watching agy exit-marker for completion: ${_agyMarkerFile}`);
            } catch (watchErr) {
              log(`[agent-pty] antigravity exit-marker watcher bind failed for ${sessionId}: ${watchErr?.message || watchErr}`);
            }
            child.on('exit', () => { try { _agyMarkerWatcher?.close(); } catch { /* ignore */ } _agyMarkerWatcher = null; });
          }
        } catch (ptyErr) {
          if (_isFatalLaunchStageError(ptyErr)) {
            throw _throwPreRegistration('pty-spawn', ptyErr.message, ptyErr);
          }
          const failedPty = await _runLaunchStage('process_spawn', () => launchCliWithPtyPolicy({
            ptyRequested: true,
            ptyModule: _agentPtyImpl,
            spawnPty: async () => { throw ptyErr; },
            spawnHeadless: async () => { throw new Error('fail-closed violation: Antigravity headless callback reached after PTY spawn failure'); },
            onUnavailable: _stopPtyUnavailable,
          }));
          if (failedPty.stopped) return _exitPreRegistration('pty-spawn', _ptySpawnCatchReason(ptyErr));
        }
      } else {
        // #8632 — no headless fallback: a subscription Gemini login needs a terminal.
        const _agyNoPtyDetail = _headlessDecisionReason(_antigravityPretrustFailed)
          || (usePTYAgents ? 'pty-unavailable' : 'usePTYAgents-off');
        const _agyNoPtyError = new GeminiHeadlessOnSubscriptionError(`no terminal for this launch: ${_agyNoPtyDetail}`);
        await _stopPtyUnavailable({ phase: 'spawn', error: _agyNoPtyError, reason: `gemini-needs-terminal:${_agyNoPtyDetail}` });
        return _exitPreRegistration('pty-spawn', _agyNoPtyError.message);
      }
      child._usesPipes = !child._ptyMode;
      log(`[runner] Antigravity spawned via ${child?._ptyMode ? 'PTY' : 'pipe'} spawn: pid=${child.pid}`);
    } else if (useCodex) {
      // Pre-execution cwd guard: the registered project path is authoritative.
      // If anything has handed us a different cwd, log loudly and override.
      // #1759: sandbox prompts must run in the sub-branch worktree, NEVER
      // the live project root, so the guard is bypassed when sandboxed.
      const codexCwd = _sandboxCtx
        ? _executionRoot
        : applyCodexCwdGuard({
            rowId: row.id,
            slug,
            registeredProjectRoot: _codexCwdInfo.resolvedPath,
            intendedCwd: _codexCwdInfo.spawnCwd,
            log,
          });
      if (_sandboxCtx) {
        log(`[runner] ${slug}: Codex sandbox cwd override â€” running in sub-branch worktree '${codexCwd}' (live root '${_codexCwdInfo.resolvedPath}' bypassed)`);
      }
      _codexRunCwd = codexCwd;
      const _codexBootstrap = await _runLaunchStage(
        'session_bootstrap',
        () => orbitSessionBootstrap.ensure({ projectSlug: slug, provider: 'codex' }),
      );
      if (!_codexBootstrap.ok) {
        log(`[orbit-mcp-bootstrap] codex/${slug}: configuration requires attention (${_codexBootstrap.reason})`);
      } else {
        log(`[orbit-mcp-bootstrap] codex/${slug}: ${_codexBootstrap.reason} changed=${_codexBootstrap.changed}`);
      }
      const _codexSourceBin = resolvedCodexBin || await resolveCodexBinaryAsync();
      // Probe the installed executable, then inventory/copy its package. A new
      // signed macOS copy is cold: q1602 hit the 5s probe cap; fresh copies
      // measured 3.62s/3.55s versus 47ms for the installed executable. Version
      // verification must not repeatedly cold-start a disposable runtime.
      const _codexCliVersion = await _runLaunchStage('session_bootstrap',
        () => _readCodexCliVersionAsync(_codexSourceBin, { cache: false }));
      const _codexRuntime = await _runLaunchStage('session_bootstrap', () => prepareCodexRunRuntime({
        executablePath: _codexSourceBin, scopeDir: _agentBrowserRuntime.scopeDir,
      }));
      const codexBin = _codexRuntime.command;
      if (_codexRuntime.version && !_codexCliVersion) {
        throw new Error('Codex CLI version probe did not return a version; inspect the probe failure before retrying. Package version compatibility could not be checked');
      }
      if (_codexRuntime.version && _codexCliVersion !== `codex-cli ${_codexRuntime.version}`) {
        throw new Error(`Codex CLI does not match its package descriptor (${_codexRuntime.version}); retry after the update completes`);
      }
      log(`[codex-run-runtime] ${slug} q${row.id}: source=${_codexSourceBin} executable=${codexBin} version=${_codexCliVersion} bytes=${_codexRuntime.bytes}`);
      if (_codexLastMessagePath) {
        try { mkdirSync(dirname(_codexLastMessagePath), { recursive: true }); } catch { /* best-effort */ }
      }
      const _codexEffort = mapCodexReasoningEffort(effectiveEffort, { model: effectiveModel, codexVersion: _codexCliVersion });
      const codexReasoningEffort = _codexEffort.applied;
      const _codexEffortRecord = { requested: _requestedEffort, applied: codexReasoningEffort,
        clampReason: [_effortResolution.clampReason, _codexEffort.clampReason].filter(Boolean).join(' ') || null };
      rowMetadata.codexEffortApplied = _codexEffortRecord;
      rowMetadata.resolvedEffort = codexReasoningEffort;
      queueMergeMetadata(row.id, { codexEffortApplied: _codexEffortRecord, resolvedEffort: codexReasoningEffort });
      if (_codexEffort.clampReason) _warnTierRouting(_codexEffort.clampReason);
      const _codexInheritedEnv = codexRunEnvironment({
        ...(_credentialSpawnEnv || getSpawnEnv(slug, _complexity)),
        ..._protectedRunEnv,
        ...(_sandboxCtx ? { ORBIT_SANDBOX: 'true' } : {}),
        ORBIT_QUEUE_ROW_ID: String(row.id),
        ORBIT_PROMPT_NUMBER: String(row.prompt_number || row.authoritative_prompt_number || ''),
        ORBIT_PROJECT_SLUG: slug,
        PWD: codexCwd,
        INIT_CWD: codexCwd,
        ORBIT_PROJECT_ROOT: codexCwd,
        ORBIT_CODEX_CWD: codexCwd,
      });
      const _codexCaptureRoute = _rememberCaptureProxyRoute(prepareCaptureProxyRoute({
        provider: resolvedProvider,
        authMode: _tagAuthMode,
        upstreamBaseUrl: _tagCustomBaseUrl || 'https://api.openai.com/v1',
        model: effectiveModel || null,
        project: slug,
        agent: 'codex',
        taskId: _promptTaskIdForCapture,
        capturePort: captureProxyPort,
        getStatus: getCaptureProxyStatus,
        register: registerCaptureSession,
        unregister: unregisterCaptureSession,
        log,
      }));
      const _codexResolvedRouting = resolveCodexRouting({
        captureProxy: _codexCaptureRoute,
        optimizationProxy: loadConfig().settings?.optimizationProxy,
        inheritedEnv: _codexInheritedEnv,
      });
      const _codexPreparedRouting = await preflightResolvedRouting({
        routing: _codexResolvedRouting,
        directRouting: resolveCodexRouting({
          optimizationProxy: { enabled: false },
          inheritedEnv: _codexInheritedEnv,
        }),
      });
      const _codexRouting = _codexPreparedRouting.routing;
      try { queueMergeMetadata(row.id, { aiRouting: { ..._codexPreparedRouting.metadata, outcome: _codexPreparedRouting.outcome } }); } catch { /* display enrichment is best effort */ }
      if (_codexPreparedRouting.notice) {
        log(`[ai-routing] codex/${slug}: ${_codexPreparedRouting.notice}`);
        broadcastDeployEvent({ type: 'ai-routing-warning', project: slug, queueRowId: row.id, message: _codexPreparedRouting.notice });
      }
      if (_codexRouting.warning) log(`[ai-routing] codex/${slug}: ${_codexRouting.warning}`);
      // #2922s: codex 0.135.0 REMOVED the `--reasoning-effort` flag — passing it makes
      // codex's arg parser reject the whole invocation ("unexpected argument
      // '--reasoning-effort'") and dump usage, so EVERY GPT/codex prompt insta-failed
      // with "no commit detected". Reasoning effort is now set via the stable `-c`
      // config override (model_reasoning_effort = "low"|"medium"|"high").
      const _codexBaseArgs = buildCodexExecArgs({
        codexCwd,
        lastMessagePath: _codexLastMessagePath,
        reasoningEffort: codexReasoningEffort,
        model: effectiveModel,
        memtraceCondition: memtraceConditionFromConfig(config),
        disableOrbitMcpWithMemtrace: false,
        executionOnly: true,
      });
      const _codexHeadlessRouting = applyCodexRoutingToSpawn({
        args: _codexBaseArgs,
        inheritedEnv: _codexInheritedEnv,
        routing: _codexRouting,
      });
      const codexArgs = _codexHeadlessRouting.args;
      codexArgs.push(_codexAgentEffectiveContent);
      const _codexRoutedEnv = _codexHeadlessRouting.env;
      // Bind only this run's CLI override; CODEX_HOME may be the desktop home.
      const { prepareCodexRunMcpConfig } = await import('../codex-config.js');
      // Configuration errors must fail launch, never inherit operator authority.
      const synced = await prepareCodexRunMcpConfig({
        codexDir: _codexRoutedEnv.CODEX_HOME || process.env.CODEX_HOME,
        projectSlug: slug, selfReferentialReadOnly: slug === 'orbit',
        orbitPort: config._port || config.port || resolveOrbitPort(),
        transport: config.settings?.codexMcpTransport === 'stdio' ? 'stdio' : 'http',
        queueRowId: row.id,
        enabled: _codexBootstrap.effectiveMode !== 'disabled',
      });
      const runEntry = synced.entry;
      rowMetadata.orbitMcp = { ...synced.connection, configPath: synced.configPath,
        ...(runEntry.enabled === false ? { status: 'Unavailable', ok: false, reason: 'Disabled in project settings' } : {}) };
      const _codexOrbitOverrideArgs = synced.overrideArgs;
      codexArgs.splice(codexArgs.length - 1, 0, ..._codexOrbitOverrideArgs);
      getDb().prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(rowMetadata), row.id);
      _codexRoutedEnv.ORBIT_TOOL_HEARTBEAT = _reportDelivery.heartbeat;
      log(`[runner] Codex spawn cwd: queue_id=${row.id} project=${slug} resolved_project_path=${_codexCwdInfo.resolvedPath} actual_spawn_cwd=${codexCwd}`);
      const _codexJsPath = resolveCodexJsEntry(codexBin);
      // The heartbeat hook also needs the exact Node executable even when Codex
      // itself resolves to a native binary rather than the npm JS entry point.
      const _codexNodeDiscovery = await resolveSystemNodeAsync({ detailed: true });
      const _codexNodeBin = typeof _codexNodeDiscovery === 'string' ? _codexNodeDiscovery : _codexNodeDiscovery?.path;
      // A node probe that failed under load is not "no node here". Without a
      // node path the heartbeat pretrust fails and the run goes headless at
      // metered rates, so retry the launch instead — the same treatment #8017
      // gave a Codex probe failure (#8031).
      const _codexNodeReason = String(_codexNodeDiscovery?.reason || '');
      if (!_codexNodeBin && _codexNodeReason.startsWith('probe-failed:')) {
        const errMsg = `System node discovery could not complete: ${_codexNodeReason}`;
        log(`[runner] ${errMsg}; releasing prompt #${row.id} to pending`);
        _completeLaunchStage();
        releasePreSpawnClaimToPending(errMsg);
        releaseLock(sessionId);
        return _exitPreRegistration('system-node-resolution', errMsg);
      }
      let _codexSpawnBin = codexBin;
      let _codexSpawnArgs = codexArgs;
      if (_codexJsPath && _codexNodeBin) {
        // Spawn node directly against the underlying codex JS entry point.
        // Bypasses the .cmd shim entirely so cmd.exe never re-parses arguments
        // (avoids Windows 8191-character command-line limit on large prompts).
        _codexSpawnBin = _codexNodeBin;
        _codexSpawnArgs = [_codexJsPath, ...codexArgs];
      } else if (!_codexJsPath) {
        log(`[runner] Codex JS entry not found for ${codexBin}; falling back to CLI shim`);
      } else {
        log('[runner] Codex JS entry found but system node.exe was not found; falling back to CLI shim');
      }
      _codexSpawnDisplay = `${_codexSpawnBin} ${_codexSpawnArgs[0] || ''}`.trim();
      try {
        await _runLaunchStage('agent_trust', () => ensureCodexLaunchTrust(_codexCwdInfo.resolvedPath, codexCwd));
        const _codexHookTrust = await _runLaunchStage('codex_hook_trust', () => pretrustCodexHooks({
          codexHome: _codexRoutedEnv.CODEX_HOME || process.env.CODEX_HOME,
          nodeExecutable: _codexNodeBin,
        }));
        if (!_codexHookTrust.ok) throw new Error(_codexHookTrust.error || 'Codex hook trust setup failed');
        const _heartbeatTrust = _codexHookTrust.heartbeat;
        log(`[codex-hook-pretrust] verified key=${_heartbeatTrust.key} hash=${_heartbeatTrust.hash} executable=${_heartbeatTrust.nodeExecutable} helper=${_heartbeatTrust.helperPath} helper_hash=${_heartbeatTrust.helperDigest} config=${_codexHookTrust.configPath} status=${_codexHookTrust.changed ? 'refreshed' : 'current'}`);
      } catch (pretrustErr) {
        if (_isFatalLaunchStageError(pretrustErr)) {
          throw _throwPreRegistration('agent-trust', pretrustErr.message, pretrustErr);
        }
        log(`[agent-pretrust] codex trust check failed; forcing headless: ${pretrustErr.message}`);
        _recordLaunchPreparationDiagnostic(row, 'agent-trust', `Codex trust setup failed; continuing headless: ${pretrustErr.message}`, { severity: 'info' });
        _codexPretrustFailed = true;
        _spawnPretrustFailMsg = pretrustErr.message;
      }
      const _codexLinkedGit = _linkedGitLaunch('codex');
      // A linked-worktree sandbox changes Codex's authority, not its transport.
      // The same tested permission profile is added to the interactive argv
      // below, so a safe linked-Git run can keep the native TUI/PTY.
      const _ptyDecision = !_codexPretrustFailed && usePTYAgents && _agentPtyImpl ? 'pty' : 'headless';
      log(`[pty-diag] usePTYAgents=${usePTYAgents} _agentPtyImpl=${typeof _agentPtyImpl} ptyNode=${Boolean(_agentPtyImpl)} pretrust_failed=${_codexPretrustFailed} -> decision=${_ptyDecision}`);
      _recordSpawnDecision(_ptyDecision, _ptyDecision === 'headless' ? _headlessDecisionReason(_codexPretrustFailed) : null);
      log(`[queue-runner] spawning codex via ${_ptyDecision === 'pty' ? 'PTY' : 'headless pipe'}`);
      const _codexHeadlessEnv = {
        ..._codexRoutedEnv,
        ...(_codexPretrustFailed ? { ANTHROPIC_API_KEY: undefined, CODEX_UNSAFE_ALLOW_NO_SANDBOX: undefined } : {}),
        PWD: codexCwd,
        INIT_CWD: codexCwd,
        ORBIT_PROJECT_ROOT: codexCwd,
        ORBIT_CODEX_CWD: codexCwd,
        NO_COLOR: '1',
        TERM: 'dumb',
      };
      if (_codexLinkedGit.sandboxed) {
        const bypassIndex = _codexSpawnArgs.indexOf('--dangerously-bypass-approvals-and-sandbox');
        if (bypassIndex >= 0) _codexSpawnArgs.splice(bypassIndex, 1);
        // Legacy sandbox_mode in user config wins over permission profiles.
        // Auth still comes from CODEX_HOME; the run's MCP and profile overrides
        // are already in argv, so exclude that conflicting sandbox authority.
        _codexSpawnArgs.splice(_codexSpawnArgs.length - 1, 0, '--ignore-user-config');
        _codexSpawnArgs = dropMcpEnabledOverrides(_codexSpawnArgs);
      }
      if (_codexLinkedGit.gated) {
        const gitProbe = await _probeLinkedGitLaunch({
          runner: 'codex', executablePath: _codexSpawnBin, args: _codexSpawnArgs,
          env: _codexHeadlessEnv, cwd: codexCwd,
        });
        if (!gitProbe.ok) return _exitPreRegistration('runner-git-metadata', gitProbe.reason);
      }
      const spawnCodexHeadless = () => {
        const spawnConfig = buildCommandAndEnv({ prepareAgentCliSpawn,
          runner: 'codex',
          mode: 'queue',
          command: _codexSpawnBin,
          args: _codexSpawnArgs,
          cwd: codexCwd,
          env: _codexHeadlessEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          shell: false,
          detached: false,
        });
        _assertSpawnEligible('process_spawn');
        const proc = spawnAgentCli(spawnConfig);
        proc._usesPipes = true;
        _ensureChildObservation(proc);
        return proc;
      };
      if (_ptyDecision === 'pty') {
        try {
        // Restore the native interactive Codex PTY. The ephemeral `exec --json`
        // transport introduced by #5801 produced machine JSONL in the human CLI
        // pane and proved unreliable at launch.
        const _codexPtyAuthorityArgs = _codexLinkedGit.sandboxed
          ? _linkedGitPolicy?.args
          : ['--yolo'];
        if (_codexLinkedGit.sandboxed && !_codexPtyAuthorityArgs?.length) {
          throw new Error('Codex linked-worktree PTY launch is missing its verified permission profile');
        }
        const _ptyCodexInteractiveArgs = buildCodexInteractiveArgs({
          codexCwd, authorityArgs: _codexPtyAuthorityArgs,
        });
        if (codexReasoningEffort) _ptyCodexInteractiveArgs.push('-c', `model_reasoning_effort="${codexReasoningEffort}"`);
        const _routedPtyCodexArgs = applyCodexRoutingToSpawn({
          args: _ptyCodexInteractiveArgs,
          routing: _codexRouting,
        }).args;
        _routedPtyCodexArgs.push(..._codexOrbitOverrideArgs);
        if (effectiveModel) _routedPtyCodexArgs.push('--model', effectiveModel);
        _routedPtyCodexArgs.push(_codexAgentEffectiveContent);
        // Use node + the Codex JS entry when required to bypass Windows command
        // length and quoting limits, matching the established pre-#5801 path.
        const _ptyCodexArgs = _codexSpawnBin !== codexBin
          ? [_codexJsPath, ..._routedPtyCodexArgs]
          : _routedPtyCodexArgs;
        const _codexPtySpawnTs = Date.now();
        const _codexPtySpawnIso = new Date(_codexPtySpawnTs).toISOString();
        const _codexPtySessionBaseline = _findLatestCodexSessionJsonl({ spawnTimeIso: _codexPtySpawnIso });
        const _codexPtyMaskedArgs = _maskCodexSpawnArgs(_ptyCodexArgs, _codexAgentEffectiveContent);
        const _codexPtyPromptBytes = Buffer.byteLength(_agentEffectiveContent || '', 'utf8');
        const _codexPtyPromptHash = createHash('sha1').update(_agentEffectiveContent || '', 'utf8').digest('hex').slice(0, 8);
        log(`[codex-pty-args] ${slug} q${row.id}: bin=${_codexSpawnBin} argCount=${_ptyCodexArgs.length} promptBytes=${_codexPtyPromptBytes} promptHash=${_codexPtyPromptHash} args=${JSON.stringify(_codexPtyMaskedArgs)}`);
        _codexPtySpawnTrace = {
          slug,
          projectSlug: slug,
          queueRowId: row.id,
          promptNumber: promptNumberFromRow(row) || null,
          promptBytes: _codexPtyPromptBytes,
          promptHash: _codexPtyPromptHash,
          cwd: codexCwd,
          ptyMode: true,
          headless: false,
          codexCliVersion: _codexCliVersion,
          resolvedCodexBinaryPath: await _resolveCommandPathForTraceAsync(codexBin),
          effectiveArgv: [_codexSpawnBin, ..._ptyCodexArgs],
          spawnBin: _codexSpawnBin,
          spawnArgs: _codexPtyMaskedArgs,
          spawnTs: _codexPtySpawnIso,
          sessionJsonlBaseline: _codexPtySessionBaseline.ok ? _codexPtySessionBaseline.path : null,
        };
        child = await _runLaunchStage('process_spawn', async () => spawnAgentPtyAsChild({
          rawTranscriptPath: logWriter?.rawPtyPath,
          processTreeRunKey: _processTreeRunKey,
          agentHost: await _agentBrowserRuntime.handoff(),
          command: _codexSpawnBin,
          args: _ptyCodexArgs,
          cwd: codexCwd,
          env: {
            ..._codexRoutedEnv,
          },
          agentLabel: 'codex',
          sessionId,
          queueRowId: row.id,
          oversizedPrompt: {
            content: _codexAgentEffectiveContent,
            argIndex: _ptyCodexArgs.length - 1,
            // Keeps the run anchor in the typed pointer when the prompt spills to
            // a temp file; without it the anchor lives only inside that file and
            // launch acceptance can never match the session. Codex-only.
            anchor: _codexRunAnchor,
          },
          stdinFile: null,
          completionLogPath: join(projectRoot, projectConfig?.completion_log || 'COMPLETION_LOG.md'),
          _executionRoot,
          projectRoot,
          quotaProviderKey: _quotaProviderKey(row, 'codex'),
          completionReportFirstTurnDetected: () => _codexPtyFirstTurnDetected,
          onPtyData: (buf) => {
            _agentFirstOutputSeen = true;
            _tryAcceptCodexPtyLaunch('pty-output-activity');
            if (_codexPtyFirstTurnDetected) {
              _tryAcceptCodexPtyLaunch('post-first-turn-pty-data');
              return;
            }
            _codexPtyFirstTurnTail = (_codexPtyFirstTurnTail + String(buf || '')).slice(-8192);
            const _elapsed = Date.now() - _codexPtySpawnTs;
            _codexPtyFirstTurnDetected = _detectCodexFirstTurn(_codexPtyFirstTurnTail);
            if (_codexPtyFirstTurnDetected) {
              const launchDelivery = activeCodeProcesses.get(sessionId)?._launchDelivery;
              if (launchDelivery) launchDelivery.acknowledged = true;
              _codexPtyFirstTurnDetectedAt = Date.now();
              _codexPtyFirstTurnLogged = true;
              log(`[codex-pty-firstturn] ${slug} q${row.id}: detected=true elapsed=${_elapsed}ms`);
              _tryAcceptCodexPtyLaunch('first-turn-pty-data');
              // #4682 — first turn reached: close the deferred Codex PTY stdin now
              // (no-op if the grace timeout already fired, or if not in deferred mode).
              _codexPtyStdinCloser?.onFirstTurn();
            }
          },
          onQuotaDetected: _handleEarlyQuotaDetected,
          onCompletionSignal: (reason) => {
            broadcastDeployEvent({ type: 'pty-completion-log-updated', project: slug, sessionId, queueRowId: row.id });
            if (reason === 'pty-completion-report') {
              _markPtyParkedAndScheduleCompletion({ slug, sessionId, queueRowId: row.id, completionSignalReason: reason });
              return;
            }
            _markPtyParkedAndScheduleCompletion({ slug, sessionId, queueRowId: row.id, completionSignalReason: reason });
          },
        }));
        child._ptyMode = true;
        if (_codexPtySpawnTrace) {
          _codexPtySpawnTrace.encodedCommandLength = child._ptyEncodedCommandLength || null;
          _codexPtySpawnTrace.markerFile = child._ptyPidExpectedToken || null;
        }
      } catch (ptyErr) {
        if (_isFatalLaunchStageError(ptyErr)) {
          throw _throwPreRegistration('pty-spawn', ptyErr.message, ptyErr);
        }
        const failedPty = await _runLaunchStage('process_spawn', () => launchCliWithPtyPolicy({
            ptyRequested: true,
            ptyModule: _agentPtyImpl,
            spawnPty: async () => { throw ptyErr; },
            spawnHeadless: async () => { throw new Error('fail-closed violation: Codex headless callback reached after PTY spawn failure'); },
            onUnavailable: _stopPtyUnavailable,
          }));
        if (failedPty.stopped) return _exitPreRegistration('pty-spawn', _ptySpawnCatchReason(ptyErr));
      }
    } else {
      child = await _runLaunchStage('process_spawn', () => spawnCodexHeadless());
    }
      child._usesPipes = !child._ptyMode;
      log(`[runner] Codex spawned via ${usePTYAgents && child?._ptyMode ? 'PTY' : 'pipe'} spawn: pid=${child.pid}`);
    } else {
      // Hard safety guard: abort if OpenAI model is passed to the Claude runner
      if (effectiveModel && (effectiveModel.toLowerCase().startsWith('gpt-') || effectiveModel.toLowerCase() === 'o3' || /^o4/.test(effectiveModel.toLowerCase()) || effectiveModel.toLowerCase().startsWith('openai/'))) {
        const errMsg = `Safety guard: Refusing to spawn Claude runner for OpenAI model '${effectiveModel}'.`;
        log(`[runner] prompt #${row.id}: ${errMsg}`);
        queueUpdateStatus(row.id, 'failed', errMsg, errMsg);
        releaseLock(sessionId);
        return _exitPreRegistration('runner-safety', errMsg);
      }

      // Claude Code explicit headless mode: --print + stream-json runs the prompt,
      // exits when done, and streams structured events for rich CLI display.
      // --verbose is required by Claude Code when using --output-format=stream-json with --print.
      if (!isolatedSmokeRunnerEnabled) {
        try {
          const _claudeBootstrap = await _runLaunchStage(
            'session_bootstrap',
            () => orbitSessionBootstrap.ensure({ projectSlug: slug, provider: 'claude' }),
          );
          if (!_claudeBootstrap.ok) {
            // NON-FATAL: optional self-referential MCP — run without Orbit MCP tools rather than
            // failing the spawn (#5227 regressed this into a hard, queue-blocking failure).
            log(`[orbit-mcp-bootstrap] claude/${slug}: skipped (${_claudeBootstrap.reason}) — running without Orbit MCP tools`);
          } else {
            log(`[orbit-mcp-bootstrap] claude/${slug}: ${_claudeBootstrap.reason} changed=${_claudeBootstrap.changed}`);
          }
        } catch (_mcpSyncErr) {
          // A genuine bootstrap exception is still non-fatal for the OPTIONAL MCP wiring.
          log(`[orbit-mcp-bootstrap] claude/${slug}: skipped (bootstrap error: ${_mcpSyncErr.message}) — running without Orbit MCP tools`);
        }
      }
      // Only pass a model flag that Claude recognises. We only reach this
      // branch when resolvedProvider is 'anthropic' â€” Gemini failures now
      // fail the prompt loudly instead of falling back here (#741). The
      // prior silent fallback hardcoded 'claude-sonnet-4-6', which quietly
      // burned Claude Max subscription quota on all-Gemini configs.
      const _claudeModelFlag = effectiveModel || VENDOR_DEFAULT_MODEL_IDS.anthropic;
      if (_claudeModelFlag) {
        if (resolvedProvider !== 'anthropic') {
          log(`[code] ${slug}: provider fallback â€” substituting medium-tier model ${_claudeModelFlag} for ${effectiveModel} (source: ${modelSource})`);
        } else {
          log(`[code] ${slug}: using model override: ${_claudeModelFlag} (source: ${modelSource})`);
        }
      }
      if (effectiveEffort && effectiveEffort !== 'default') {
        log(`[code] ${slug}: using effort level: ${effectiveEffort}`);
      }
      const spawnArgs = buildClaudePrintArgs({
        model: _claudeModelFlag,
        effort: effectiveEffort,
        executionOnly: true,
        projectPath: _canonicalRoot,
      });
      // #2725 superseded by the verified launch-arg PTY path (#2750). The old
      // PTY attempt launched Claude's TUI and injected the prompt into its input
      // box without submitting (keystroke injection → no output → watchdog kill).
      // The fix per context/specs/agent-launch-verified.md is to pass the prompt
      // as a POSITIONAL launch argument (`claude --permission-mode bypassPermissions
      // "<prompt>"`), which auto-runs the task interactively, and to PRE-SEED the
      // per-directory workspace-trust gate before spawn (bypassPermissions covers
      // permissions but NOT trust — an unseeded dir renders the trust dialog and
      // hangs the queue runner's own spawn forever). Headless --print remains valid
      // only when PTY mode is not requested (or for the existing trust-seed policy);
      // node-pty load/spawn failure is fail-closed. usePTYAgents stays false by default.
      //
      // Shared env for BOTH headless and PTY spawns — identical OAuth env so the
      // PTY path cannot diverge (ANTHROPIC_API_KEY deliberately absent in
      // subscription mode; reproducing the --bare OAuth break is a failure mode).
      const _claudeInheritedEnv = _releaseGateSyntheticAgent
        ? buildReleaseGateRunnerEnv(releaseGateRunner, process.env)
        : buildChildEnv(
            {
              ...(_credentialSpawnEnv || getSpawnEnv(slug, _complexity, { tierAuthMode: _tagAuthMode })),
              ..._protectedRunEnv,
              ...(_sandboxCtx ? { ORBIT_SANDBOX: 'true' } : {}),
              ORBIT_QUEUE_ROW_ID: String(row.id),
              ORBIT_PROMPT_NUMBER: String(row.prompt_number || row.authoritative_prompt_number || ''),
              ORBIT_PROJECT_SLUG: slug,
            },
            true
          );
      const _claudeResolvedRouting = resolveAnthropicRouting({
        optimizationProxy: loadConfig().settings?.optimizationProxy,
        inheritedEnv: _claudeInheritedEnv,
      });
      const _claudePreparedRouting = await preflightResolvedRouting({
        routing: _claudeResolvedRouting,
        directRouting: resolveAnthropicRouting({
          optimizationProxy: { enabled: false },
          inheritedEnv: _claudeInheritedEnv,
        }),
      });
      const _claudeRouting = _claudePreparedRouting.routing;
      try { queueMergeMetadata(row.id, { aiRouting: { ..._claudePreparedRouting.metadata, outcome: _claudePreparedRouting.outcome } }); } catch { /* display enrichment is best effort */ }
      if (_claudePreparedRouting.notice) {
        log(`[ai-routing] claude/${slug}: ${_claudePreparedRouting.notice}`);
        broadcastDeployEvent({ type: 'ai-routing-warning', project: slug, queueRowId: row.id, message: _claudePreparedRouting.notice });
      }
      if (_claudeRouting.warning) log(`[ai-routing] claude/${slug}: ${_claudeRouting.warning}`);
      const _claudeSpawnEnv = applyAnthropicRoutingToEnv(_claudeInheritedEnv, _claudeRouting);
      // #7936 — only Orbit's own login file is observed. In the shared default
      // configuration the file is the operator's, and Orbit does not open it.
      const _observedCredentialPath = _claudeSpawnEnv.CLAUDE_CONFIG_DIR ? join(_claudeSpawnEnv.CLAUDE_CONFIG_DIR, '.credentials.json') : null;
      _claudeCredentialObservation = {
        path: _observedCredentialPath,
        observedAt: Date.now(),
        credential: readClaudeCredentialObservation(_observedCredentialPath),
      };
      logClaudeCredentialObservation(log, 'spawn-credential-snapshot', {
        rowId: row.id, sessionId,
        credential: _claudeCredentialObservation.credential,
        remainingMs: _claudeCredentialObservation.credential.expiresAt == null ? null
          : _claudeCredentialObservation.credential.expiresAt - _claudeCredentialObservation.observedAt,
        source: _claudeSpawnEnv.CLAUDE_CONFIG_DIR ? 'isolated-file' : 'default-config',
        envCredentialPresent: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']
          .some(key => !!_claudeSpawnEnv[key]),
        enforcedRunBudgetMs: null,
      });
      _claudeSpawnEnv.ORBIT_TOOL_HEARTBEAT = _reportDelivery.heartbeat;
      const _claudeLinkedGit = _linkedGitLaunch('claude');
      _resolvedUltracode = await resolveUltracodeLaunch({ requested: _finalRoutingPlan.requestedUltracode,
        provider: resolvedProvider, model: effectiveModel,
        claudeVersion: _ultracodeRequested ? await _readClaudeCliVersionAsync(spawnState.claudePath) : null,
        env: _claudeSpawnEnv, cwd: _canonicalRoot });
      if (_resolvedUltracode.applied && (_claudeLinkedGit.sandboxed || !_agentPtyImpl)) {
        _resolvedUltracode = { ..._resolvedUltracode, applied: false, skipReason: 'Ultracode skipped: a watched PTY launch is unavailable (sandbox or PTY unavailable).' };
      } else if (_resolvedUltracode.applied) {
        // Only an eligible ultracode run changes transport. Version/model or
        // workflow skips retain the ordinary launch policy and still run.
        usePTYAgents = true;
      }
      if (_resolvedUltracode.skipReason) _warnTierRouting(_resolvedUltracode.skipReason);
      else if (_resolvedUltracode.applied) _warnTierRouting('Ultracode requested; workflows may be unavailable under plan defaults or organization policy. The tier runtime ceiling still applies.');
      const _claudeFinalSettings = { ...JSON.parse(heartbeatHookSettings()),
        deniedMcpServers: [{ serverName: 'memtrace' }],
        ...(_resolvedUltracode.applied ? { ultracode: true } : {}),
        ...(_claudeLinkedGit.sandboxed ? { permissions: { allow: ['Workflow'] } } : {}) };
      const _claudeFinalSettingsIndex = spawnArgs.length + 1;
      spawnArgs.push('--settings', JSON.stringify(_claudeFinalSettings));
      // Unsandboxed (native Windows): no permission-flag change and no forced
      // headless. q12588 ran --print with acceptEdits; nobody could approve, so
      // every node, npm and git call was refused for 34 minutes.
      if (_claudeLinkedGit.sandboxed) {
        const bypassIndex = spawnArgs.indexOf('--dangerously-skip-permissions');
        if (bypassIndex >= 0) spawnArgs.splice(bypassIndex, 1);
        spawnArgs.push('--permission-mode', 'acceptEdits');
      }
      if (_claudeLinkedGit.gated) {
        const gitProbe = await _probeLinkedGitLaunch({
          runner: 'claude', executablePath: spawnState.claudePath,
          args: spawnArgs, env: _claudeSpawnEnv, cwd: _canonicalRoot,
          promptTransport: 'stdin',
        });
        if (!gitProbe.ok) return _exitPreRegistration('runner-git-metadata', gitProbe.reason);
      }
      const spawnClaudeHeadless = () => {
        const smokeRunner = releaseGateRunner;
        const spawnConfig = buildCommandAndEnv({ prepareAgentCliSpawn,
          runner: 'claude',
          mode: 'queue',
          command: smokeRunner?.command || spawnState.claudePath,
          args: smokeRunner ? [...smokeRunner.args, _agentEffectiveContent] : spawnArgs,
          cwd: _canonicalRoot,
          env: _claudeSpawnEnv,
          stdio: 'pipe',
          windowsHide: process.platform === 'win32',
          detached: false,
        });
        _assertSpawnEligible('process_spawn');
        const proc = spawnAgentCli(spawnConfig);
        proc._usesPipes = true;
        _ensureChildObservation(proc);
        return proc;
      };
      // The deterministic release-gate runner is also allowed through the real
      // PTY finalization path. Production remains byte-identical: without the
      // isolated smoke override this is null and Claude receives its existing
      // command/argv unchanged.
      const _ptySmokeRunner = releaseGateRunner;
      // ATOMIC TRUST SEED: must run immediately before any PTY spawn decision.
      // ensureAgentTrust throws on failure; a throw forces headless so Claude is
      // never launched into an interactive trust dialog it cannot answer.
      // _canonicalRoot (OS-native real path) is used so the key written and the
      // spawn CWD are byte-identical after normalization. #8333: the trust and
      // Orbit's own MCP approval go to the config this run reads — its
      // CLAUDE_CONFIG_DIR (Orbit's isolated login) when set, else ~/.claude.json.
      if (!_ptySmokeRunner) log(`[agent-pretrust] pre-seeding trust for registered project "${slug}" at "${_canonicalRoot}"`);
      if (!_ptySmokeRunner && usePTYAgents && _agentPtyImpl) {
        try {
          const _claudeTrust = await _runLaunchStage('agent_trust', () => ensureAgentTrust('claude', _canonicalRoot, {
            projectRoot, configDir: _claudeSpawnEnv.CLAUDE_CONFIG_DIR || null,
          }));
          log(`[spawn-trust] ${slug} q${row.id}: claude launch trust seeded run="${_claudeTrust?.key}" root=${_claudeTrust?.root} orbitMcp=${_claudeTrust?.orbitMcp} config="${_claudeTrust?.configFile}"`);
        } catch (pretrustErr) {
          if (_isFatalLaunchStageError(pretrustErr)) {
            throw _throwPreRegistration('agent-trust', pretrustErr.message, pretrustErr);
          }
          if (pretrustErr?.code === 'CLAUDE_MCP_APPROVAL_REQUIRED') {
            // Orbit never approves a user's own .mcp.json server. Stop before the
            // spawn with a plain-language card instead of Claude's terminal question.
            const question = pretrustErr.message;
            const released = queueReleaseLaunchClaim(row.id, question, {
              status: 'needs_input', launchAttemptId: claim.launchAttemptId, failureStage: 'agent_trust',
            });
            if (released) {
              claim.released = true;
              _completeLaunchStage();
              queueMarkNeedsInput(row.id, question, question);
              queueMergeMetadata(row.id, { launchPreparation: { stage: 'agent-trust', registered: false, reason: question } });
              broadcastDeployEvent({ type: 'needs-input', project: slug, queueRowId: row.id, question, source: 'claude-mcp-approval', headless: true });
              broadcastDeployEvent({ type: 'pipeline-refresh', project: slug });
            } else {
              failLaunchSetup(question, question);
            }
            releaseLock(sessionId);
            return _exitPreRegistration('agent-trust', question);
          }
          log(`[agent-pretrust] claude trust seed failed; forcing headless: ${pretrustErr.message}`);
          _recordLaunchPreparationDiagnostic(row, 'agent-trust', `Claude trust setup failed; continuing headless: ${pretrustErr.message}`, { severity: 'info' });
          _claudePretrustFailed = true;
          _spawnPretrustFailMsg = pretrustErr.message;
        }
      }
      const _ordinaryClaudePtyEligible = !_claudeLinkedGit.sandboxed && !_releaseGateSyntheticAgent && !_claudePretrustFailed && usePTYAgents && _agentPtyImpl;
      const _releaseGateSyntheticPtyEligible = _releaseGateSyntheticAgent === true
        && Boolean(_ptySmokeRunner)
        && usePTYAgents === true
        && Boolean(_agentPtyImpl)
        && !_claudePretrustFailed;
      const _claudePtyEligible = Boolean(_ordinaryClaudePtyEligible || _releaseGateSyntheticPtyEligible);
      if (_resolvedUltracode.applied && !_claudePtyEligible) {
        _resolvedUltracode = { ..._resolvedUltracode, applied: false, skipReason: 'Ultracode skipped: PTY trust preparation did not permit a watched launch.' };
        delete _claudeFinalSettings.ultracode;
        spawnArgs[_claudeFinalSettingsIndex] = JSON.stringify(_claudeFinalSettings);
        _warnTierRouting(_resolvedUltracode.skipReason);
      }
      rowMetadata.resolvedUltracode = _resolvedUltracode;
      queueMergeMetadata(row.id, { resolvedUltracode: _resolvedUltracode });
      const _ptyDecision = _claudePtyEligible ? 'pty' : 'headless';
      log(`[pty-diag] usePTYAgents=${usePTYAgents} _agentPtyImpl=${typeof _agentPtyImpl} ptyNode=${Boolean(_agentPtyImpl)} pretrust_failed=${_claudePretrustFailed} -> decision=${_ptyDecision}`);
      _recordSpawnDecision(_ptyDecision, _ptyDecision === 'headless' ? _headlessDecisionReason(_claudePretrustFailed) : null);
      log(`[queue-runner] spawning ${_releaseGateSyntheticAgent ? 'release-gate synthetic agent' : 'claude-code'} via ${_ptyDecision === 'pty' ? 'PTY' : 'headless pipe'}`);
      if (_claudePtyEligible) {
        try {
          // Verified invocation: positional prompt auto-runs interactively.
          // NOT --print, NOT --bare, NOT keystroke injection.
          //
          // The shared transport prefers pwsh Standard argv. Windows 5.1
          // spills the prompt and JSON settings to files, then validates every
          // remaining native argument before allowing this interactive launch.
          const _releaseGatePtyReportFile = _ptySmokeRunner
            ? resolveReleaseGatePtyReportFile({
                configDir: releaseGateRunner.configDir,
                queueRowId: row.id,
                launchAttemptId: claim.launchAttemptId,
              })
            : null;
          const _ptyEffectiveContent = _releaseGatePtyReportFile
            ? bindReleaseGatePtyReportFile(_agentEffectiveContent, _releaseGatePtyReportFile)
            : _agentEffectiveContent;
          const _ptyClaudeArgs = _ptySmokeRunner
            ? [..._ptySmokeRunner.args, _ptyEffectiveContent]
            : ['--permission-mode', 'bypassPermissions', ...queuedRuleDiscoveryArgs('claude', _canonicalRoot)];
          const _claudeCompletionSessionId = _ptySmokeRunner ? null : randomUUID();
          if (!_ptySmokeRunner) _ptyClaudeArgs.push('--settings', JSON.stringify(_claudeFinalSettings));
          if (_claudeCompletionSessionId) _ptyClaudeArgs.push('--session-id', _claudeCompletionSessionId);
          if (!_ptySmokeRunner && _claudeModelFlag) _ptyClaudeArgs.push('--model', _claudeModelFlag);
          if (!_ptySmokeRunner && effectiveEffort && effectiveEffort !== 'default') _ptyClaudeArgs.push('--effort', effectiveEffort);
          if (!_ptySmokeRunner) _ptyClaudeArgs.push(_ptyEffectiveContent);
          child = await _runLaunchStage('process_spawn', async () => spawnAgentPtyAsChild({
            rawTranscriptPath: logWriter?.rawPtyPath,
            processTreeRunKey: _processTreeRunKey,
          agentHost: await _agentBrowserRuntime.handoff(),
            command: _ptySmokeRunner?.command || spawnState.claudePath,
            args: _ptyClaudeArgs,
            claudeCompletionSessionId: _claudeCompletionSessionId,
            launchAttemptId: row.launch_attempt_id || null,
            cwd: _canonicalRoot,
            env: _claudeSpawnEnv,
            ...(_releaseGateSyntheticAgent && _ptySmokeRunner ? { inheritParentEnv: false } : {}),
            agentLabel: 'claude',
            sessionId,
            queueRowId: row.id,
            oversizedPrompt: {
              content: _ptyEffectiveContent,
              argIndex: _ptyClaudeArgs.length - 1,
            },
            stdinFile: null,
            ...(_releaseGateSyntheticAgent && _ptySmokeRunner ? {
              completionReportFile: _releaseGatePtyReportFile,
            } : {}),
            completionLogPath: join(projectRoot, projectConfig?.completion_log || 'COMPLETION_LOG.md'),
            quotaProviderKey: _quotaProviderKey(row, 'claude'),
            onPtyData: (buf, ptyChild) => {
              const observation = _claudeLiveAuthExpiryObserver.observe(buf);
              if (!observation) return;
              // Output can arrive during the short registration window. Keep the
              // one observation on the child until the normal process entry exists.
              if (!_handleClaudeAuthExpiredMidRun(observation)) {
                ptyChild._pendingClaudeAuthExpiredMidRun = observation;
              }
            },
            onQuotaDetected: _handleEarlyQuotaDetected,
            onCompletionSignal: (reason) => {
              broadcastDeployEvent({ type: 'pty-completion-log-updated', project: slug, sessionId, queueRowId: row.id });
              if (reason === 'pty-completion-report') {
                _markPtyParkedAndScheduleCompletion({ slug, sessionId, queueRowId: row.id, completionSignalReason: reason });
                return;
              }
              _markPtyParkedAndScheduleCompletion({ slug, sessionId, queueRowId: row.id, completionSignalReason: reason });
            },
          }));
          try {
            const _claudePtyCapture = await writeClaudePtyLaunchCapture({
              projectRoot,
              queueRowId: row.id,
              effectiveContent: _ptyEffectiveContent,
              encodedWrapperLength: child._ptyEncodedCommandLength,
              compositionMetadata: _agentPromptComposition,
            });
            if (_claudePtyCapture) {
              _agentPromptComposition.claudePtyEncodedWrapperChars = _claudePtyCapture.encodedWrapperChars;
              _agentPromptComposition.claudePtyEffectiveContentBytes = _claudePtyCapture.effectiveContentBytes;
              _agentPromptComposition.claudePtyPayloadArtifact = _claudePtyCapture.path;
              rowMetadata.agentPromptComposition = _agentPromptComposition;
              row.metadata = rowMetadata;
              try { getDb().prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(rowMetadata), row.id); } catch { /* non-critical */ }
              log(`[agent-pty] claude launch capture stored q${row.id}: encodedWrapperChars=${_claudePtyCapture.encodedWrapperChars ?? 'unknown'} effectiveContentBytes=${_claudePtyCapture.effectiveContentBytes} artifact=${_claudePtyCapture.path}`);
            }
          } catch (captureErr) {
            log(`[agent-pty] claude launch capture failed q${row.id}: ${captureErr?.message || captureErr}`);
          }
          child._ptyMode = true;
        } catch (ptyErr) {
          if (_isFatalLaunchStageError(ptyErr)) {
            throw _throwPreRegistration('pty-spawn', ptyErr.message, ptyErr);
          }
          const failedPty = await _runLaunchStage('process_spawn', () => launchCliWithPtyPolicy({
            ptyRequested: true,
            ptyModule: _agentPtyImpl,
            spawnPty: async () => { throw ptyErr; },
            spawnHeadless: async () => { throw new Error('fail-closed violation: Claude headless callback reached after PTY spawn failure'); },
            onUnavailable: _stopPtyUnavailable,
          }));
          if (failedPty.stopped) return _exitPreRegistration('pty-spawn', _ptySpawnCatchReason(ptyErr));
        }
      } else {
        child = await _runLaunchStage('process_spawn', () => spawnClaudeHeadless());
      }
    }
  } catch (err) {
    _linkedGitPolicy?.cleanup();
    _linkedGitPolicy = null;
    if (!isFatalSpawnSetupError(err)) throw _throwPreRegistration('process-spawn', err.message, err);
    log(`[code] ${slug}: spawn failed (${runner}) â€” ${err.message}`);
    try {
      await _failUnregisteredLaunchClaim(
        claim,
        toUserFacingError(`Spawn failed: ${err.message}`, row.id),
        { setup: true },
      );
    } catch (dbErr) {
      console.error('DB Write failed during failure recovery', dbErr);
    }
    _cleanupCaptureProxySession('spawn-setup-error');
    killSpawnOrphan(activeCodeProcesses.get(sessionId) || child, { label: `prompt #${row.id}` });
    releaseLock(sessionId);
    void logWriter?.close?.().catch((closeErr) => console.error(`[spawn] prompt log close failed during failure recovery for prompt #${row.id}:`, closeErr));
    activeCodeProcesses.set(sessionId, { slug, pid: null, startTime: Date.now(), logPath: promptLogPath, exitCode: -1, error: err.message, dismissed: false, outputFormat, source: 'queue' });
    _tombstoneActiveCodeProcess(sessionId);
    _scheduleActiveCodeProcessDeletion(sessionId);
    return _exitPreRegistration('process-spawn', err.message);
  }

  claim.child = child;
  if (_linkedGitPolicy) {
    const policy = _linkedGitPolicy;
    if (child.exitCode != null) policy.cleanup();
    else child.once('close', () => policy.cleanup());
  }

  // A child can exit while process-tree assignment or identity registration is
  // still awaiting its holder. The normal observed-exit coordinator starts only
  // after registration, so settle this exact pre-registration owner directly
  // from the exit signal and let the existing finally path remain idempotent.
  const _settlePreRegistrationOwnerExit = (exitCode, exitSignal) => {
    if (claim.spawned || claim.released || claim.deadlineFencing || claim.failureSettlementPromise) return;
    const detail = `Launch owner exited before process registration (code=${exitCode ?? 'unknown'}${exitSignal ? `, signal=${exitSignal}` : ''}).`;
    claim.preRegistrationOwnerExit = true;
    claim.failureSettlementPromise = Promise.resolve(_abandonUnregisteredLaunchClaim(claim, detail, {
      failureStage: 'process_tree_assignment',
    })).then((handled) => {
      if (!handled) return handled;
      try { claim.releaseDispatchSlot?.(); } catch { /* finalization remains idempotent */ }
      try { releaseLock(sessionId); } catch { /* best effort after exact exit */ }
      return handled;
    });
  };
  try {
    if (typeof child.once === 'function') child.once('exit', _settlePreRegistrationOwnerExit);
    else child.on?.('exit', _settlePreRegistrationOwnerExit);
  } catch { /* the existing child observation remains the fallback */ }

  // `wrapPtyAsChild()` forwards node-pty's shell PID as child.pid.  Never
  // let a wrapper/fallback misattribute Orbit itself as that shell: the
  // acceptance watchdog would then observe its own Electron/server process
  // instead of an agent and leave an orphaned launch-failed card behind.
  const _spawnPidValidation = validateAgentSpawnPid(child?.pid, {
    orbitPid: process.pid,
    orbitOwnedPids: orbitServiceProcessPids(),
  });
  if (!_spawnPidValidation.ok) {
    const _pidSetupError = `Spawn setup rejected: agent PID ${_spawnPidValidation.pid ?? 'missing'} is ${_spawnPidValidation.reason}.`;
    log(`[spawn-pid-misattribution] ${slug} q${row.id}: ${_pidSetupError}`);
    try {
      await _failUnregisteredLaunchClaim(
        claim,
        toUserFacingError(_pidSetupError, row.id),
        { setup: true },
      );
    } catch (dbErr) {
      console.error('DB Write failed during spawn PID attribution recovery', dbErr);
    }
    _cleanupCaptureProxySession('spawn-pid-misattribution');
    killSpawnOrphan(child, { label: `prompt #${row.id} spawn-pid-misattribution` });
    releaseLock(sessionId);
    void logWriter?.close?.().catch((closeErr) => console.error(`[spawn] prompt log close failed during PID attribution recovery for prompt #${row.id}:`, closeErr));
    return _exitPreRegistration('process-registration-pid', _pidSetupError);
  }

  // ── #7144: assign the agent PID to this run's job, before ANY work reaches it
  //
  // Ordering matters and is load-bearing. This sits immediately after the PID
  // is proven to be a real agent process and strictly BEFORE the grant
  // authority, process registration, and — critically — prompt delivery. The
  // agent cannot have been asked to do anything yet, so it cannot yet have
  // spawned the dev server this whole mechanism exists to contain.
  //
  // KNOWN LIMIT, measured rather than assumed, and the reason this call cannot
  // move later. A Windows job captures descendants created AFTER assignment; it
  // does NOT retroactively pull in children the target already has. Assign a
  // fully-grown tree and the job contains exactly one pid — asserted in
  // tests/process-tree-authority-7144.test.mjs so it stays visible.
  //
  // node-pty gives Orbit no suspended start, so a window remains between
  // CreateProcess and this assign. Measured: 1-2ms steady state, ~140ms on a
  // holder's first request. Anything the agent spawns inside it escapes
  // permanently. The window sits before prompt delivery, against an agent that
  // has not been asked to do anything, so the dev servers and bundlers this
  // exists to contain are all started far later. Closing it completely would
  // require Orbit to create the process itself with CREATE_SUSPENDED, which is
  // incompatible with the pseudoconsole node-pty owns.
  // See context/process-tree-authority.md.
  if (_processTreeJob && _processTreeJob.owned) {
    const _assignment = await _processTreeJob.assign(child.pid);
    if (!_assignment.ok) {
      const _assignError = new ProcessTreeAssignmentError(_assignment.code, `pid=${child.pid} ${_assignment.detail || ''}`.trim());
      log(`[process-tree] ${slug} q${row.id}: ${_assignError.message}; refusing to run unmanaged`);
      // The child exists but owns nothing yet and has been given no prompt.
      // Fence it with the exact handle we hold, close the empty job, and let
      // the observed owner exit settle this attempt as launch_abandoned.
      await terminateSpawnedTreeBeforeUnwind({
        child,
        sessionId,
        activeCodeProcesses,
        label: `prompt #${row.id} process-tree-assignment-failure`,
        killProcessTreeAndWait,
        killProcessTree,
        killSpawnOrphan,
      });
      await _closeProcessTreeJob('assignment-failed');
      _cleanupCaptureProxySession('process-tree-assignment-failure');
      if (claim.failureSettlementPromise) {
        await claim.failureSettlementPromise;
      } else {
        await _abandonUnregisteredLaunchClaim(
          claim,
          `Process-tree assignment failed before process registration: ${_assignment.code}`,
          { failureStage: 'process_tree_assignment' },
        );
      }
      claim.released = true;
      releaseLock(sessionId);
      void logWriter?.close?.().catch((closeErr) => console.error(`[spawn] prompt log close failed during process-tree recovery for prompt #${row.id}:`, closeErr));
      return _exitPreRegistration('process-tree-authority-deferred', _assignError.message);
    }
  }
  if (claim.preRegistrationOwnerExit) {
    await _closeProcessTreeJob('pre-registration-owner-exit');
    _cleanupCaptureProxySession('pre-registration-owner-exit');
    releaseLock(sessionId);
    return _exitPreRegistration('pre-registration-owner-exit', 'The launch owner exited before process registration.');
  }

  // #6802 -- REGISTER THE OS CHILD HANDLE BEFORE THE GRANT AUTHORITY RUNS.
  //
  // This call used to sit ~220 lines further down, AFTER registration had
  // already been forced to prove the child's identity through the out-of-process
  // Windows inspector. Orbit was holding the strictly better proof the whole
  // time and refusing to look at it: while this handle is open the OS cannot
  // recycle the pid, so "is this still my process?" is answerable locally and
  // with certainty for this boot. The token is the SAME run token stored on the
  // ownership row, so the registry and the durable record agree by construction
  // (they used to diverge: this site fell back to launch_attempt_id/sessionId
  // while the ownership row fell back to row.run_token/randomUUID).
  const _processRegistrationToken = _verifiedOwnershipIntent?.identity?.runToken || null;
  if (_processRegistrationToken) {
    _registerLiveProcessHandle({ pid: child.pid, registrationToken: _processRegistrationToken, child });
  }

  await _enterLaunchStage('process_registration');
  const _registrationEvidence = {
    project: slug,
    runner,
    sessionId,
    launchAttemptId: claim.launchAttemptId,
    source,
  };
  let _verifiedRegistration;
  if (child?._ptyMode && typeof child._installVerifiedTerminationGrant === 'function') {
    const _grantAuthority = await runLaunchPreflightStage(() => establishPtyGrantAuthority({
      db: getDb(),
      queueRowId: row.id,
      launchAttemptId: claim.launchAttemptId,
      pid: child.pid,
      prepared: _verifiedOwnershipIntent,
      registrationEvidence: _registrationEvidence,
      pty: {
        _brokerSessionId: child._brokerSessionId,
        _brokerGeneration: child._brokerGeneration,
        _brokerExitContract: child._brokerExitContract,
        installTerminationGrant: (grant, options) => child._installVerifiedTerminationGrant(grant, options),
        queryControlResult: (requestId, payloadHash, timeoutMs) => child._queryPtyControlResult(requestId, payloadHash, timeoutMs),
        kill: (signal, options) => child._abortUnregisteredPty(signal, options),
      },
      emit: event => log(`[launch-authority] ${JSON.stringify(event)}`),
    }), { stage: 'process_identity_registration', onStageMeasured: _recordPreclaimLaunchHold });
    if (!_grantAuthority.ok) {
      // verified-process-runtime carries `detail` and `attempts` precisely so a
      // refusal can say WHY -- its own comment notes that without them "the
      // inspector timed out" and "the process was already gone" are
      // indistinguishable in the operator log, "which is exactly how this
      // defect stayed unexplained". They were being dropped here. 2026-08-29:
      // every launch across six projects died at process_registration with
      // nothing but the bare reason to go on.
      const _authorityDetail = [
        _grantAuthority.detail ? `detail=${_grantAuthority.detail}` : null,
        _grantAuthority.attempts != null ? `attempts=${_grantAuthority.attempts}` : null,
      ].filter(Boolean).join(' ');
      const _authorityError = (_grantAuthority.blocked
        ? `PTY grant reconciliation blocked: ${_grantAuthority.reason}`
        : `PTY grant authority did not register: ${_grantAuthority.reason}`)
        + (_authorityDetail ? ` (${_authorityDetail})` : '');
      log(`[verified-ownership] ${slug} q${row.id}: ${_authorityError}`);
      if (_grantAuthority.blocked) {
        // The durable RECONCILING/RECONCILING_BLOCKED attempt fences every
        // relaunch. Do not release ownership, increment failure counters, or
        // guess whether the exact child/grant survived.
        queueRecordBrokerReconciliationOutcome(row.id, {
          launchAttemptId: claim.launchAttemptId,
          reason: _authorityError,
          blocked: true,
        });
        releaseLock(sessionId);
        return;
      }
      try {
        releaseVerifiedRunnerProcess(getDb(), _verifiedOwnershipIntent, `pty-grant-${_grantAuthority.reason}`);
      } catch { /* durable attempt state remains the retry authority */ }
      const _retiredIsolation = await _retireUnregisteredIsolationOwnership(claim, queueGetById(row.id));
      if (!_retiredIsolation && claim.isolationRetirementBlock?.blocking) {
        log(`[launch-authority] ${slug} q${row.id}: exact child is dead but derived isolation owner remains live/unverifiable (${claim.isolationRetirementBlock.reason}); retry remains fenced`);
        releaseLock(sessionId);
        return;
      }
      queueRecordBrokerReconciliationOutcome(row.id, {
        launchAttemptId: claim.launchAttemptId,
        reason: _authorityError,
        blocked: false,
      });
      claim.released = true;
      releaseLock(sessionId);
      return _exitPreRegistration('pty-grant-authority', _authorityError, undefined, { severity: 'info', registered: true });
    }
    _verifiedRegistration = { ok: true, ownership: _grantAuthority.ownership };
    log(`[verified-ownership] ${slug} q${row.id}: broker ownership/review grant authoritative pid=${child.pid}`);
  } else {
    _verifiedRegistration = await runLaunchPreflightStage(
      () => registerVerifiedRunnerProcess(getDb(), _verifiedOwnershipIntent, {
        pid: child.pid,
        registrationEvidence: _registrationEvidence,
      }),
      { stage: 'process_identity_registration', onStageMeasured: _recordPreclaimLaunchHold },
    );
  }
  if (!_verifiedRegistration.ok) {
    const _identityError = `Verified process identity registration failed: ${_verifiedRegistration.reason}`
      + (_verifiedRegistration.detail
        ? ` (${_verifiedRegistration.detail}; ${_verifiedRegistration.attempts ?? 1} probe attempt(s))`
        : '');
    log(`[verified-ownership] ${slug} q${row.id}: ${_identityError}`);
    try {
      await _failUnregisteredLaunchClaim(claim, toUserFacingError(_identityError, row.id), { setup: true });
    } catch (dbErr) {
      console.error('DB write failed during verified ownership recovery', dbErr);
    }
    killSpawnOrphan(child, { label: `prompt #${row.id} verified-ownership-registration` });
    releaseLock(sessionId);
    return _exitPreRegistration('verified-ownership-registration', _identityError);
  }

  // Keep registration ordering intact (durable identity before any live
  // process entry), but give HTTP/SSE work a turn before the remaining
  // bookkeeping. This continuation can otherwise inherit a delayed DB write
  // and become a multi-second process_registration loop hold on Windows.
  await yieldLaunchPreflight();

  _childObservation = _ensureChildObservation(child);
  _attachCaptureProxyCleanupToChild(child);
  if (_isolatedRunWorktree && child?.pid) {
    try { await _isoBindRunOwnerProcessAsync(getDb(), row.id, child.pid); }
    catch (error) { log(`[worktree-isolation] ${slug} q${row.id}: failed to bind child ownership — ${error?.message || error}`); }
  }
  if (row.coordinator_id) {
    try {
      const _latencySubtask = getSubtaskByQueueEntryId(row.id);
      log(`[coord-latency] ${new Date().toISOString()} coord=${row.coordinator_id} subtask=${_latencySubtask?.id || 'unknown'} q=${row.id} event=spawn_call_returned runner=${runner || 'unknown'} pid=${child?.pid || 'unknown'}`);
    } catch {
      log(`[coord-latency] ${new Date().toISOString()} coord=${row.coordinator_id} subtask=unknown q=${row.id} event=spawn_call_returned runner=${runner || 'unknown'} pid=${child?.pid || 'unknown'}`);
    }
  }

  // Capture spawn time for post-completion coordinator verification (ISO string for SQLite comparison)
  const _spawnTimeIso = new Date().toISOString();

  // These are initial-prompt facts. The dashboard message queue only tracks
  // follow-up messages and cannot prove that an argv prompt was never delivered.
  const _launchDelivery = { startedAt: Date.now(), inputAccepting: true, delivered: true, acknowledged: _codexPtyFirstTurnDetected };
  // Write prompt content to stdin for CLIs that read prompts from stdin.
  if (child.stdin) {
    observeAgentStdinFault(child, { onFault: fault => {
      _markAgentStdinClosed();
      _launchDelivery.inputAccepting = false;
      log(`[agent-stdin] ${slug} q${row.id}: input channel closed (${fault.code || 'stream-error'}): ${fault.message}; process exit remains settlement authority`);
    } });
    try { child.stdin.once?.('close', _markAgentStdinClosed); } catch { /* diagnostic only */ }
    try { child.stdin.once?.('finish', _markAgentStdinClosed); } catch { /* diagnostic only */ }
  }
  if (child._ptyMode) {
    if (useCodex) {
      // Codex (interactive base mode, #2844) receives the prompt as a positional
      // argv arg and auto-runs it. On a PTY child, stdin.end() is NOT a pipe
      // EOF — it types a Ctrl-D keystroke into the TUI, and Codex quits the
      // session whenever its key reader processes that Ctrl-D: mid model-load
      // (the months-old intermittent empty-shutdown / LAUNCH_NOT_ACCEPTED race)
      // or right after first-turn detection (#4682 'deferred' — deterministic
      // "Shutting down..." ~1s into the turn, q8418 ×3 2026-07-07). Accepted
      // runs never needed it: Codex parks after the turn (markerExit=null on
      // every success) and the completion-report / parked teardown closes the
      // shell. Default mode is therefore 'never' — send nothing. Rollback
      // levers: ORBIT_CODEX_PTY_STDIN_CLOSE_MODE=deferred|on-spawn, or legacy
      // ORBIT_CODEX_DEFER_STDIN_CLOSE=0 for close-on-spawn.
      const _codexStdinCloseModeRaw = String(process.env.ORBIT_CODEX_PTY_STDIN_CLOSE_MODE ?? '').trim().toLowerCase();
      const _codexDeferStdinFlag = String(process.env.ORBIT_CODEX_DEFER_STDIN_CLOSE ?? '').trim().toLowerCase();
      const _codexLegacyOnSpawn = _codexDeferStdinFlag === '0' || _codexDeferStdinFlag === 'false' || _codexDeferStdinFlag === 'off';
      const _codexStdinCloseMode = (_codexStdinCloseModeRaw === 'never' || _codexStdinCloseModeRaw === 'deferred' || _codexStdinCloseModeRaw === 'on-spawn')
        ? _codexStdinCloseModeRaw
        : (_codexLegacyOnSpawn ? 'on-spawn' : 'never');
      _codexPtyStdinCloser = createCodexPtyStdinCloser({
        mode: _codexStdinCloseMode,
        graceMs: CODEX_PTY_STDIN_GRACE_MS,
        closeStdin: () => { try { child.stdin.end(); _markAgentStdinClosed(); } catch { /* ignore */ } },
      });
      // node-pty has already spawned by the time spawnAgentPtyAsChild returns.
      // Start the close orchestration now instead of relying on the wrapper's
      // synthetic spawn event; that keeps #4682 engaged on every Codex PTY run.
      _codexPtyStdinCloser.onSpawn();
      if (_codexPtyFirstTurnDetected) _codexPtyStdinCloser.onFirstTurn();
      if (_codexPtySpawnTrace) {
        _codexPtySpawnTrace.stdinCloseMode = _codexPtyStdinCloser.mode;
        _codexPtySpawnTrace.stdinCloseReason = _codexPtyStdinCloser.reason;
      }
      // Guarantee the grace timer is cancelled if the child dies before it fires.
      // The node-pty compatibility wrapper exposes `.on()` but not `.once()`.
      const _markCodexPtyChildDone = (() => {
        let done = false;
        return () => {
          if (done) return;
          done = true;
          _codexPtyStdinCloser.onChildDone();
        };
      })();
      const _bindCodexPtyDone = (event) => {
        try {
          if (typeof child.once === 'function') child.once(event, _markCodexPtyChildDone);
          else if (typeof child.on === 'function') child.on(event, _markCodexPtyChildDone);
        } catch { /* ignore */ }
      };
      _bindCodexPtyDone('exit');
      _bindCodexPtyDone('close');
      _bindCodexPtyDone('error');
    } else {
      // Claude and Antigravity PTY prompts are passed as positional/flag argv
      // values and auto-run. Leave the PTY input channel open: stdin.end() on
      // this wrapper types Ctrl-D into the live TUI, making a later
      // NEEDS_INPUT/native-selector resume impossible. Completion teardown
      // remains the sole close owner, and the wrapper still refuses writes
      // after the agent has finished so input cannot reach a bare shell.
    }
  } else if (useAntigravity) {
    // #4020 — agy 1.0.10: the prompt travels as the --prompt-interactive argv
    // value, so the prompt is no longer written to stdin.
    // Close stdin so agy never blocks waiting on EOF. Never bind this to a bare
    // child.on('spawn') — this site is many awaits downstream of the spawn call
    // and the event has already fired (see agent-stdin-close.js).
    const _agyStdinClose = closeAgentStdinWhenSpawned(child, { onClosed: _markAgentStdinClosed });
    log(`[runner] prompt #${row.id}: antigravity headless stdin close=${_agyStdinClose.timing}`);
  } else if (useCodex) {
    // Codex receives the prompt as a positional argv value in both headless
    // exec and interactive PTY modes. Close stdin so it never blocks on EOF.
    // q683 (endurance run 11) hung 31 minutes on "Reading additional input from
    // stdin..." because the old child.on('spawn') listener was attached after
    // the spawn event had already been emitted.
    if (!child._ptyMode) {
      const _codexStdinClose = closeAgentStdinWhenSpawned(child, { onClosed: _markAgentStdinClosed });
      log(`[runner] prompt #${row.id}: codex headless stdin close=${_codexStdinClose.timing}`);
    }
  } else if (useOpenCode || useMuse || useCommandCode) {
    _launchDelivery.delivered = true;
    _markAgentStdinClosed();
    log(`[runner] prompt #${row.id}: ${useMuse ? 'Muse Code' : useCommandCode ? 'Command Code' : 'OpenCode'} headless argv prompt delivery; stdin ignored`);
  } else {
    _launchDelivery.delivered = false;
    try { child.stdin.write(_agentEffectiveContent + '\n', 'utf8', error => {
      _launchDelivery.delivered = !error;
    }); } catch { /* explicit delivery failure is checked by the existing monitor */ }
    try { child.stdin.end(); _markAgentStdinClosed(); } catch { /* ignore */ }
  }

  // Extract a short description from the prompt content without using title identity.
  const promptDesc = promptDescriptionFromContent(row.content, promptNumberDisplayFromRow(row), 120);
  const _isParallel = hasRunningQueueSession(slug); // true if another queue/relay session already running for this project
  const _ownerWriteAhead = await runLaunchPreflightStage(
    () => _persistLifecycleOwnerWriteAhead(row, child.pid, sessionId),
    { stage: 'process_owner_write_ahead', onStageMeasured: _recordPreclaimLaunchHold },
  );
  if (!_ownerWriteAhead?.changed) {
    _childObservation?.discard();
    // #7835a — the attempt was released (q11608: by the project launch
    // deadline) while this child was alive. A root-pid SIGTERM left its
    // node.exe/codex.exe descendants running in the slot; end the whole tree.
    await fenceUnregisteredLaunchChild(claim, {
      label: `prompt #${row.id} stale launch attempt`,
      activeCodeProcesses,
      killProcessTreeAndWait,
      killProcessTree,
      killSpawnOrphan,
      log,
    });
    const error = new LaunchAttemptOwnershipError('process_registration');
    throw _throwPreRegistration('process-registration-ownership', error.message, error);
  }
  const _processStateStartedAtMs = Date.now();
  const _processStateHoldProbe = createEventLoopHoldProbe();
  let _processStateOutcome = 'success';
  try {
    _agentSpawnCwd = child._ptyCwd || (useCodex ? _codexRunCwd : (useAntigravity || useOpenCode || useMuse || useGrok || useCommandCode) ? _executionRoot : _canonicalRoot);
    const _livenessExecutionRoot = _agentSpawnCwd || _executionRoot;
    const _registeredAtMs = Date.now();
    const _observedLiveness = createObservedLivenessState({ sessionStartMs: _registeredAtMs });
    observeLivenessSignal(_observedLiveness, 'child-process-spawn', _registeredAtMs);
    activeCodeProcesses.set(sessionId, { slug, pid: child.pid, startTime: _registeredAtMs, lastActivityTime: _registeredAtMs, logPath: promptLogPath, exitCode: null, error: null, dismissed: false, outputFormat, queueRowId: row.id, launchAttemptId: row.launch_attempt_id || null, promptNumber: promptNumberDisplayFromRow(row), promptDesc, source: lockSource, sessionId, _relayMeta: rowMetadata.relay ? { relay: true, sourceNode: rowMetadata.sourceNode || null, sourceNodeId: rowMetadata.sourceNodeId || null, relayPromptId: rowMetadata.relayPromptId || null } : null, _child: child, retries: 0, _promptContent: String(promptDesc || '').slice(0, 160), _isParallel, runner, modelOverride: _tagModelOverride, resolvedModel: rowMetadata.resolvedModel || effectiveModel || null, resolvedProvider: rowMetadata.resolvedProvider || resolvedProvider || null, _hashBefore, headBefore: _hashBefore, _silentAlerted: false, _silentApolloMessage: null, _hadOutput: false, _quotaEarlyFired: false, _noOutputTimer: null, _laminarNoOutput120Timer: null, _costInputTokens: 0, _costOutputTokens: 0, _costDollars: 0, _complexity: _authoritativeLivenessComplexity.complexity, _complexitySource: _authoritativeLivenessComplexity.source, _executionRoot: _livenessExecutionRoot, _executionRootSource: 'spawn-cwd', _agentSpawnCwd, _observedLiveness, _worktreeLatestMtimeMs: null, _ptyMode: !!child._ptyMode, _spawnMode: _spawnDecisionRecord.spawnMode, _ptyFallbackReason: _spawnDecisionRecord.ptyFallbackReason, isHeadless: !!_codexPretrustFailed, _ptyCols: child._ptyMode ? 220 : null, _ptyRows: child._ptyMode ? 50 : null, _usesPipes: useCodex ? !!child._usesPipes : false, _captureProxySessionId, _captureProxyCleanup: _captureProxyCleanup ? _cleanupCaptureProxySession : null, _codexRunAnchor: _codexRunAnchor || null, _codexLastMessagePath: _codexLastMessagePath || null, _codexCwd: _codexRunCwd || null, _codexStreamContext: (useCodex && !child._ptyMode) ? { buffer: '', decoder: new StringDecoder('utf8') } : null, _codexLiveEventState: (useCodex && !child._ptyMode) ? { codexJsonState: { buffer: '' } } : null, _antigravityLiveEventState: (useAntigravity && !child._ptyMode) ? { lineBuffer: '' } : null, _agyRawPtyBytes: useAntigravity ? 0 : null, _agyRawPtyActivityMs: null, _waitLoopStallState: createWaitLoopStallState(_registeredAtMs), _launchDelivery });
    try { relayPromptStatus?.(rowMetadata, 'running'); } catch { /* relay progress is best effort */ }
    const _registeredEntry = activeCodeProcesses.get(sessionId);
    if (_registeredEntry) {
      _registeredEntry._inputChannelAvailable = !!child._ptyMode;
      _registeredEntry._processTreeRunKey = _processTreeRunKey;
      if (child?._pendingClaudeAuthExpiredMidRun) {
        const observation = child._pendingClaudeAuthExpiredMidRun;
        delete child._pendingClaudeAuthExpiredMidRun;
        _handleClaudeAuthExpiredMidRun(observation);
      }
    }
  } catch (error) {
    _processStateOutcome = 'failed';
    throw error;
  } finally {
    _recordPreclaimLaunchHold({
      stage: 'process_state_registration',
      durationMs: Date.now() - _processStateStartedAtMs,
      eventLoopHoldMs: _processStateHoldProbe.stop(),
      outcome: _processStateOutcome,
    });
  }
  await yieldLaunchPreflight();
  // PRE_REGISTRATION_EXIT_GATE_END — the registered process owns later exits.
  const _spawnedEntry = activeCodeProcesses.get(sessionId);
  if (_spawnedEntry) {
    _spawnedEntry._verifiedOwnership = _verifiedRegistration.ownership;
    _spawnedEntry._usesPipes = !!child._usesPipes;
    _spawnedEntry.resolvedHarness = rowMetadata.resolvedHarness || null;
    _spawnedEntry._promptLogWriter = logWriter;
    try { child._ptyAttachGeometryWriter?.(logWriter); } catch { /* geometry sidecar is best-effort */ }
    if (useAntigravity && _antigravityClaim) {
      await markAntigravityClaimRunning(getDb(), row.id, child.pid);
      _spawnedEntry._antigravityIsolation = {
        ...rowMetadata.antigravityIsolation,
        runToken: _antigravityClaim.run_token,
      };
    }
    _spawnedEntry._destructiveCommandGuard = rowMetadata.destructiveCommandGuard || _destructiveGuardPreflight;
    const _preRegistrationPtyActivity = typeof child?._ptyActivitySnapshot === 'function'
      ? child._ptyActivitySnapshot()
      : null;
    if (_preRegistrationPtyActivity?.hadOutput) {
      _touchRunningRowOutput(_spawnedEntry, row.id, _preRegistrationPtyActivity.lastActivityTime || Date.now());
    }
  }
  const _preRegistrationLatch = typeof child?._ptyLatchedCompletionReport === 'function'
    ? child._ptyLatchedCompletionReport()
    : null;
  if (_spawnedEntry && _preRegistrationLatch && !_spawnedEntry._latchedCompletionReport) {
    _spawnedEntry._latchedCompletionReport = _preRegistrationLatch;
  }
  if (useCodex && child?._ptyMode && _spawnedEntry?._hadOutput) {
    _tryAcceptCodexPtyLaunch('pre-registration-pty-output');
  }
  attachRunReport({ entry: _spawnedEntry, child, row: queueGetById(row.id), getRow: queueGetById,
    mergeMetadata: queueMergeMetadata, log,
    terminate: terminateVerifiedRunner,
  });
  // Interactive Codex emits its readable event stream into its own anchored
  // rollout JSONL while the PTY log contains only terminal repaint frames. Persist
  // that trusted transcript location with the prompt log so the CLI view can use
  // structured events live and during completed-session replay.
  if (useCodex && child?._ptyMode && _codexRunAnchor) {
    const codexTranscript = _resolveCodexSessionJsonlForRun({
      anchor: _codexRunAnchor,
      spawnTimeIso: _codexPtySpawnTrace?.spawnTs || new Date().toISOString(),
      spawnTs: Date.parse(_codexPtySpawnTrace?.spawnTs || '') || Date.now(),
      baselinePath: _codexPtySpawnTrace?.sessionJsonlBaseline || null,
    });
    if (codexTranscript.ok && codexTranscript.source === 'anchor') {
      _spawnedEntry._codexStructuredLogPath = codexTranscript.path;
      _writeCodeLogIdentity(promptLogPath, {
        runner,
        model: effectiveModel || null,
        provider: resolvedProvider || null,
        harness: rowMetadata.resolvedHarness?.id || runner,
        outputFormat,
        pty: true,
        codexSessionJsonl: codexTranscript.path,
      });
    }
  }
  if (_spawnedEntry && rowMetadata.heartbeat?.enrolled) {
    _spawnedEntry._heartbeat = { ...rowMetadata.heartbeat, notified: false, lastBeatMs: null, ageMinutes: 0 };
  }
  if (useAntigravity) {
    const _agyEntry = activeCodeProcesses.get(sessionId);
    _refreshRunningRowPromptLogBaselines(row, _agyEntry, _runningRowPromptLogStats(row, _agyEntry));
  }
  _lowerAgentPriority(child.pid); // #2922g: every queue agent runs below-normal so it can't starve Orbit's UI/server
  {
    const _laminarEntry = activeCodeProcesses.get(sessionId);
    if (_laminarEntry) {
      const _laminarMetadata = {
        sessionId,
        promptNumber: _laminarEntry.promptNumber,
        project: slug,
        model: effectiveModel || null,
        complexity: _laminarEntry._complexity,
      };
      startLaminarAgentSessionObservation(sessionId, _laminarMetadata);
      _laminarEntry._laminarNoOutput120Timer = setTimeout(() => {
        const e = activeCodeProcesses.get(sessionId);
        if (!e || e.exitCode !== null) return;
        const scanCoverage = e._child?._ptyScanCoverageSnapshot?.() || null;
        if (scanCoverage?.state === 'fault') {
          e._ptyScanCoverageFault = scanCoverage;
          log(`[agent-pty] SCANNER COVERAGE FAULT q${row.id} session=${sessionId} harness=${runner || 'unknown'} rawBytes=${scanCoverage.rawBytes} scanBytes=${scanCoverage.scanBytes} thresholdMs=${scanCoverage.thresholdMs}; terminating uncovered PTY`);
          broadcastDeployEvent({
            type: 'pty-scan-coverage-fault',
            project: slug,
            queueRowId: row.id,
            sessionId,
            harness: runner || null,
            scanCoverage,
          });
          // This is a local coverage invariant, not a liveness-monitor verdict.
          // Kill the verified entry directly so an unprotected session cannot
          // retain its dispatch slot while waiting for operator intervention.
          killProcessTree(e.pid, e._child, 'pty-scan-coverage-fault');
          return;
        }
        if (e._hadOutput) return;
        emitLaminarSignal(LAMINAR_SIGNAL.noOutput120s, _laminarMetadata, { elapsedSeconds: 120 });
      }, PTY_SCAN_COVERAGE_GRACE_MS);
    }
  }
  _agentSpawnCommand = child._ptyCommand || (useGrok ? resolvedGrokBin : useMuse ? resolvedMuseBin : useOpenCode ? resolvedOpenCodeBin : useCommandCode ? resolvedCommandCodeBin : useAntigravity ? (antigravityCli?.cliPath || 'agy') : useCodex ? _codexSpawnDisplay : spawnState.claudePath);
  if (_spawnedEntry) _spawnedEntry._closeProcessTreeJob = _closeProcessTreeJob;
  _agentSpawnArgs = child._ptyArgs || ((useOpenCode || useMuse || useCommandCode) ? child._nativeArgs || child._openCodeArgs || [] : []);
  try {
    await registerSpawnedProcess({
      assertLaunchStageActive: (stage) => _launchStageController.assertActive(stage),
      child,
      completeLaunchStage: _completeLaunchStage,
      launchAttemptId: claim.launchAttemptId,
      markLaunchRunning: queueMarkLaunchRunning,
      markLaunchRunningArgs: {
        queueRowId: row.id,
        pid: child.pid,
        sessionId,
        cwd: _agentSpawnCwd || _executionRoot,
        runner,
        model: effectiveModel || null,
        provider: resolvedProvider || null,
        harness: rowMetadata.resolvedHarness?.id || runner,
        initialHead: _hashBefore || null,
        canonicalRef: _canonicalRef,
        sourceNode: _completionSourceNode,
      },
      registerAgentCliProcess: _registerAgentCliProcess,
      getRegistration: () => ({
        sessionId,
        pid: child.pid,
        queueId: row.id,
        slug,
        startedAt: Date.now(),
        runner,
        command: _agentSpawnCommand,
        args: _agentSpawnArgs,
        cwd: _agentSpawnCwd,
      }),
      runLaunchStage: _runLaunchStage,
      setAgentCliRegistered: () => { _agentCliRegistered = true; },
      setClaimSpawned: () => { claim.spawned = true; },
      LaunchAttemptOwnershipError,
    });
    if (_connectionRouting) {
      queueMergeMetadata(row.id, { runnerConnectionRecovery: {
        ...recoveryMetadata(queueGetById(row.id)).runnerConnectionRecovery,
        state: 'recovered', latestLaunchAttemptId: claim.launchAttemptId,
      } });
    }
  } catch (registrationError) {
    _childObservation?.discard();
    // The child already exists at this point. A registration/mark-running
    // failure must never release the launch attempt while that exact process
    // tree can continue producing output. We still hold the child handle, so
    // PID reuse is not ambiguous here: fence the spawned tree synchronously and
    // use the orphan helper only as a last-resort root-process fallback.
    await fenceUnregisteredLaunchChild(claim, {
      label: `prompt #${row.id} process-registration-failure`,
      activeCodeProcesses,
      killProcessTreeAndWait,
      killProcessTree,
      killSpawnOrphan,
      log,
    });
    await _closeProcessTreeJob('process-registration-failure');
    log(`[launch-authority] ${slug} q${row.id}: process registration failed; exact spawned child tree fenced before claim settlement`);
    throw registrationError;
  }

  // The trust screen can arrive before the async row registration completes.
  // Reapply that one observed gate now that the exact live owner is durable.
  child._retryGrokTrustGatePark?.();

  // â”€â”€ Coordinator subtask: resolve subtaskId for ring buffer â”€â”€
  if (row.coordinator_id) {
    try {
      const _stRow = getSubtaskByQueueEntryId(row.id);
      if (_stRow) {
        _coordSubtaskId = _stRow.id;
        try { updateSubtaskStatus(_coordSubtaskId, 'running', { startedAt: new Date().toISOString() }); } catch { /* ignore */ }
      }
    } catch { /* ignore â€” buffer just won't be fed */ }
  }
  const _logCoordLatencyFirstOutput = (channel, chunk) => {
    if (!row.coordinator_id || _coordLatencyFirstOutputLogged) return;
    _coordLatencyFirstOutputLogged = true;
    const _bytes = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk || ''), 'utf8');
    log(`[coord-latency] ${new Date().toISOString()} coord=${row.coordinator_id} subtask=${_coordSubtaskId || 'unknown'} q=${row.id} event=first_agent_output runner=${runner || 'unknown'} channel=${channel} bytes=${_bytes} pid=${child?.pid || 'unknown'}`);
  };

  // â”€â”€ Per-session max-time cap â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // Legacy cap settings remain readable for compatibility, but elapsed age is
  // not proof of death. Aggregate observed liveness owns stall termination.
  const _rawComplexityForCap = _rawComplexity || parseComplexityLevel(row.content) || 'medium';
  const _defaultLimits = { low: 0, medium: 0, high: 0 };
  const _defaultMinForComplexity = _defaultLimits[_rawComplexityForCap] ?? 0;
  // #6054 — the flat override now reads the surviving Max runtime key; the
  // legacy per-complexity sessionMaxMinutes<Tier> keys stay readable.
  const _flatOverride = Number(config.settings?.sessionMaxRuntimeMinutes ?? 0);
  const _complexityKey = `sessionMaxMinutes${_rawComplexityForCap.charAt(0).toUpperCase() + _rawComplexityForCap.slice(1)}`;
  const _complexityOverride = Number(config.settings?.[_complexityKey] ?? 0);
  const _maxMin = _complexityOverride > 0 ? _complexityOverride : (_flatOverride > 0 ? _flatOverride : _defaultMinForComplexity);
  const _effectiveMaxMin = useAntigravity && _antigravitySessionCapSec
    ? Math.max(_maxMin, Math.ceil(_antigravitySessionCapSec / 60))
    : _maxMin;
  void _effectiveMaxMin;
  const _spawnedBin = useAntigravity ? `${antigravityCli?.cliPath || 'agy'} --prompt-interactive` : useCodex ? (_codexSpawnDisplay || resolvedCodexBin || 'codex') : spawnState.claudePath;
  log(`[code] ${slug}: spawned ${runner} pid=${child.pid} using "${_spawnedBin}" (source: ${source}, session: ${sessionId}, queue_id=${row.id})`);

  // â”€â”€ 10-minute no-output dead session detection â”€â”€
  // Zero PTY bytes alone is not a death signal. File-only work and silent
  // tool/model calls are evaluated by the aggregate watchdog.
  _noOutputTimer = null;

  // Keep SSE connection alive during Antigravity silent execution.
  _antigravityHeartbeat = useAntigravity ? setInterval(() => {
    broadcastDeployEvent({ type: 'output', project: slug, sessionId, data: '[antigravity] working...\n' });
  }, 30000) : null;

  /**
   * Extract the last user-facing question Claude printed before pausing for input.
   * Prefer assistant text; fall back to raw text only if no assistant text exists.
   */
  function extractNeedsInputQuestion(text) {
    if (!text) return '';
    const clean = text
      .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean) return '';

    const tail = clean.slice(-1200);
    const sentenceLimit = 320;
    let cutoff = -1;
    for (const punct of ['.', '!', '?']) {
      const idx = tail.lastIndexOf(punct, sentenceLimit);
      if (idx > cutoff) cutoff = idx;
    }

    let candidate = cutoff >= 0 ? tail.slice(0, cutoff + 1).trim() : tail.trim();
    if (!candidate) candidate = tail.trim();
    if (!candidate) return '';
    if (candidate.length > 4000) {
      const hardCut = candidate.slice(0, 4000).trimEnd();
      return hardCut || candidate.slice(0, 4000);
    }
    return candidate;
  }

  /**
   * Check a text chunk for the NEEDS_INPUT sentinel.
   * Works for both raw text and accumulated stream-json assistant text.
   */
  function checkSentinel(text) {
    if (_sentinelDetected) return;
    const _sentinelAcp = activeCodeProcesses.get(sessionId);
    if (_sentinelAcp?._codexStatusProbeInFlight) return;
    const found = findIdleNeedsInputSentinel(text);
    if (!found) {
      if (SENTINEL_RE.test(String(text || ''))) {
        log(`[runner] ${slug}: ignored needs_input sentinel embedded in read/edit context`);
      }
      return;
    }
    _sentinelRaw = found.raw || '';  // #2352: preserve the raw sentinel match
    let parsedQuestion = found.question || '';
    if (!parsedQuestion) parsedQuestion = extractNeedsInputQuestion((_assistantText || '').trim() || text.slice(0, found.index));
    if (isIgnoredNeedsInputQuestion(parsedQuestion)) {
      log(`[runner] ${slug}: ignored documentation-example needs_input sentinel`);
      return;
    }
    // #1454: coordinator subtasks can now pause for user input. Capture the
    // question so the coordinator panel can show it inline and let the user
    // respond without losing the whole phase.
    if (row.coordinator_id) {
      _sentinelDetected = true;
      _sentinelQuestion = parsedQuestion;
      log(`[runner] ${slug}: NEEDS_INPUT sentinel in coordinator subtask (row ${row.id}) — pausing subtask. Question: ${_sentinelQuestion.slice(0, 200)}`);
      // #2352: queueMarkNeedsInput writes the structured needs_input columns
      // and emits the canonical queue:needs_input typed event itself.
      queueMarkNeedsInput(row.id, _sentinelQuestion, _sentinelRaw);
      broadcastDeployEvent({ type: 'queue-update', project: slug });
      broadcastDeployEvent({ type: 'pipeline-refresh', project: slug });
      broadcastDeployEvent({ type: 'coordinator-subtask-needs-input', coordinatorId: row.coordinator_id, queueRowId: row.id, question: _sentinelQuestion });
      broadcastDeployEvent({ type: 'queue-updated', project: slug });
      return;
    }
    _sentinelDetected = true;
    _sentinelQuestion = parsedQuestion;
    log(`[runner] ${slug}: NEEDS_INPUT sentinel detected — question: ${_sentinelQuestion.slice(0, 200)}`);
    const acp = activeCodeProcesses.get(sessionId);
    const hasLiveInteractivePty = !!(acp && acp.pid !== null && acp.exitCode === null && acp._ptyMode && child?._ptyMode);
    if (hasLiveInteractivePty) {
      const parked = child?._parkAwaitingInputQuestion?.(_sentinelQuestion, _sentinelRaw, 'sentinel') === true;
      if (!parked) {
        log(`[runner] ${slug}: live NEEDS_INPUT sentinel could not bind to the exact PTY owner`);
        return;
      }
      const clearShared = acp._clearNeedsInput;
      acp._clearNeedsInput = (answer = null) => {
        const cleared = clearShared?.(answer) === true;
        if (!cleared) return false;
        _sentinelDetected = false;
        _sentinelQuestion = '';
        _sentinelRaw = '';
        return true;
      };
    } else {
      // The sentinel is direct wait evidence, but a live headless child is not
      // an ended/resumable needs_input row. Keep it running until the shared
      // sweep measures the verified Job Object tree. Only a complete quiet
      // sample may combine with this evidence to prove blocked_deterministic;
      // an unreadable or active tree remains live and indeterminate/progressing.
      const waitEvidence = {
        direct: true,
        source: 'needs-input-sentinel',
        question: _sentinelQuestion,
        raw: _sentinelRaw,
        observedAt: new Date().toISOString(),
      };
      if (acp) {
        acp._deterministicInputWait = waitEvidence;
        acp._inputChannelAvailable = false;
      }
      queueMergeMetadata(row.id, {
        runInputWaitEvidence: {
          ...waitEvidence,
          inputChannel: 'unavailable',
          classification: 'awaiting-process-tree-observation',
        },
      });
      broadcastDeployEvent({ type: 'queue-update', project: slug });
      broadcastDeployEvent({ type: 'pipeline-refresh', project: slug });
      if (acp) acp._needsInputQuestion = _sentinelQuestion;
      broadcastDeployEvent({
        type: 'needs-input',
        project: slug,
        queueRowId: row.id,
        sessionId,
        question: 'This session requested input without a usable input channel. Orbit is verifying its owned process tree before interruption.',
        headless: true,
      });
    }
    broadcastDeployEvent({ type: 'queue-updated', project: slug });
    broadcastDeployEvent({ type: 'apollo-taskbar', duration: 15000 });
  }

  function touchLiveStreamActivity(entry, deliveryEvidence = {}) {
    _touchRunningRowOutput(entry, row.id, Date.now(), deliveryEvidence);
  }

  // The wait-loop stall kill, in one place instead of the three near-identical
  // copies that used to sit in the Codex, stream-json and plain-text readers.
  function _requestWaitLoopStallTermination(entry, waitLoopSessionId, waitLoop) {
    const seconds = Math.round(Number(waitLoop?.waitMs || 0) / 1000);
    if (entry) entry._waitLoopStallRecoveryInFlight = true;
    _requestLiveMonitorTermination({
      entry,
      sessionId: waitLoopSessionId,
      kind: 'wait-loop-stall',
      reason: `Session killed: repeated wait-only loop for ${seconds} seconds`,
      event: { type: 'runaway', reason: 'wait-loop-stall' },
    });
  }

  // Codex-only: end the interactive PTY session as soon as Codex's own event
  // stream reports the turn finished (a `turn.completed` line in the anchored
  // session JSONL — see the persistence comment above this call site) AND
  function _handleCodexRawLine(line, _slug, _row, _sessionId, proc) {
    const _chunk = `${line}\n`;
    const _chunkBuf = Buffer.from(_chunk, 'utf8');
    stdoutTail += _chunk;
    if (stdoutTail.length > 8192) stdoutTail = stdoutTail.slice(-8192);
    _reportWindow.append(_chunk);
    const _cxAcp = activeCodeProcesses.get(_sessionId);
    if (_cxAcp) {
      touchLiveStreamActivity(_cxAcp);
      if (!_cxAcp._hadOutput) { _cxAcp._hadOutput = true; clearTimeout(_noOutputTimer); _noOutputTimer = null; _cxAcp._noOutputTimer = null; }
    }
    if (_cxAcp && !proc?._usesPipes && !_cxAcp._codexStreamContext) _cxAcp._codexStreamContext = { buffer: '', decoder: new StringDecoder('utf8') };
    const _liveCx = emitCodexLiveEvents(
      _chunkBuf,
      _cxAcp?._codexLiveEventState || { codexJsonState: { buffer: '' } },
      { project: _slug, sessionId: _sessionId, queueRowId: _row.id },
      broadcastDeployEvent
    );
    // Pipe transport is already line-assembled by readline. Keep the PTY
    // reconstruction formatter for legacy PTY streams, but skip it here.
    if (proc?._usesPipes) {
      if (_coordSubtaskId !== null) _coordSubtaskAppend(_coordSubtaskId, _chunk);
    } else {
      const _fmtCx = _fmtCodexStreamChunk(_chunkBuf, _cxAcp?._codexStreamContext || { buffer: '', decoder: new StringDecoder('utf8') });
      if (_fmtCx && !_liveCx.structured && !_liveCx.fallback) {
        emitEnvelopePair(
          broadcastDeployEvent,
          classifyRawEnvelope('codex', _fmtCx, { project: _slug, sessionId: _sessionId, queueRowId: _row.id }, { reason: 'codex-formatter-fallback', rawType: 'codex-formatter-fallback' })
        );
      }
      if (_coordSubtaskId !== null && _fmtCx) _coordSubtaskAppend(_coordSubtaskId, _fmtCx);
    }
      if (!_sentinelDetected) {
        try {
          const _cxEvt = JSON.parse(line);
          _observeStructuredLiveness(_cxAcp, _cxEvt);
          if (_cxAcp && _isWaitLoopMeaningfulProgressEvent(_cxEvt)) {
            _touchWaitLoopMeaningfulProgress(_cxAcp);
          }
          if (_cxEvt.type === 'agent.message' || _cxEvt.type === 'agent_message') {
            const _cxText = _codexAssistantText(_cxEvt);
            _assistantText += _cxText;
            checkSentinel(_assistantText);
            const _waitLoop = _recordWaitLoopAssistantText(_cxAcp, _cxText);
            if (_waitLoop.stalled) {
              _requestWaitLoopStallTermination(_cxAcp, _sessionId, _waitLoop);
              return;
            }
          }
        } catch {
          checkSentinel(line);
        }
      }
  }

  // #2850a: the Antigravity Python runner emitted JSONL, parsed here into
  // antigravity-event broadcasts. agy.exe (the replacement CLI) streams raw text
  // via the PTY cli-raw path (child._ptyMode branch in the stdout 'data' handler
  // below) or, on the headless fallback, via the raw cli-raw branch — never
  // JSONL. The JSONL readline parser is retired for Antigravity;
  // _antigravityReadline stays null (the exit-handler cleanup at the close event
  // is a safe no-op).

  function _handleObservedCodexLine(rawLine) {
    const line = rawLine.trimEnd();
    if (!line) return;
    _handleCodexRawLine(line, slug, row, sessionId, child);
  }

  // MCP startup diagnostics are emitted by the CLI after its prompt has already
  // been supplied. Observe the raw stream, record them, and continue the row;
  // the standing proceed-and-record guardrail bans turning this into a queue hold.
  const _mcpStartupScanners = new Map();
  const _mcpStartupFailureKeys = new Set();
  const _mcpStartupFailures = [];
  function _observeMcpStartupFailures(chunk, stream, flush = false) {
    const streamName = String(stream || 'unknown');
    let scanner = _mcpStartupScanners.get(streamName);
    if (!scanner) {
      scanner = createMcpStartupFailureScanner();
      _mcpStartupScanners.set(streamName, scanner);
    }
    for (const failure of (flush ? scanner.flush() : scanner.push(chunk))) {
      const server = String(failure.server || '').trim();
      const reason = String(failure.reason || '').trim();
      const key = `${server}\u0000${reason}`;
      if (!server || !reason || _mcpStartupFailureKeys.has(key)) continue;
      _mcpStartupFailureKeys.add(key);
      const record = { server, reason, stream: streamName };
      _mcpStartupFailures.push(record);
      rowMetadata.mcpStartupFailures = _mcpStartupFailures;
      row.metadata = rowMetadata;
      try { queueMergeMetadata(row.id, { mcpStartupFailures: _mcpStartupFailures }); } catch { /* degraded-toolset evidence is best effort */ }
      log(`[mcp-startup] ${slug} q${row.id}: server=${server} failed to start: ${reason}`);
      try {
        broadcastDeployEvent({
          type: 'mcp-startup-failure', project: slug, queueRowId: row.id, sessionId,
          failure: record, note: MCP_STARTUP_FALLBACK_NOTE,
        });
      } catch { /* warning delivery must never affect the run */ }
    }
  }

  function _handleChildStdout(d) {
    const _chunk = d.toString();
    const _cleanChunk = cleanProviderText(_chunk);
    _observeProviderRefusal(d, 'stdout', _cleanChunk);
    _observeMcpStartupFailures(d, 'stdout');
    _markAgentFirstOutput();
    _logCoordLatencyFirstOutput('stdout', d);
    try { logWriter?.append('stdout', d); } catch { /* ignore */ }
    if (child._ptyMode) {
      // Keep the PTY byte stream separate from the annotated durable log so a
      // completed-session replay can reproduce xterm's cursor/ANSI layout.
      try { if (!child._brokerOwnsRawTranscript) logWriter?.appendRawPty(d); } catch { /* raw replay capture is best-effort */ }
      stdoutTail += _chunk;
      if (stdoutTail.length > 8192) stdoutTail = stdoutTail.slice(-8192);
      _reportWindow.append(_chunk, _cleanChunk);
      const _ptyAcp = activeCodeProcesses.get(sessionId);
      if (_ptyAcp) {
        if (useAntigravity) noteAntigravityRawPtyBytes(_ptyAcp, d);
        touchLiveStreamActivity(_ptyAcp);
        _ptyAcp._lastPtyPromptTail = ((_ptyAcp._lastPtyPromptTail || '') + _cleanChunk).slice(-12000);
        if (!_ptyAcp._hadOutput) { _ptyAcp._hadOutput = true; clearTimeout(_noOutputTimer); _noOutputTimer = null; _ptyAcp._noOutputTimer = null; }
      }
      publishToCliStream(slug, sessionId, {
        type: 'cli-raw',
        project: slug,
        sessionId,
        queueRowId: row.id,
        ts: new Date().toISOString(),
        agent: runner || 'unknown',
        data: _chunk,
        channel: 'pty',
        reason: 'pty-live',
      });
      if (_coordSubtaskId !== null) _coordSubtaskAppend(_coordSubtaskId, _chunk);
      if (!_sentinelDetected) checkSentinel(_chunk);
      return;
    }
    if (useOpenCode || useMuse || useCommandCode) {
      stdoutTail += _chunk;
      if (stdoutTail.length > 8192) stdoutTail = stdoutTail.slice(-8192);
      _reportWindow.append(_chunk, _cleanChunk);
      const _ocAcp = activeCodeProcesses.get(sessionId);
      if (_ocAcp) {
        touchLiveStreamActivity(_ocAcp);
        if (!_ocAcp._hadOutput) { _ocAcp._hadOutput = true; clearTimeout(_noOutputTimer); _noOutputTimer = null; _ocAcp._noOutputTimer = null; }
      }
      publishToCliStream(slug, sessionId, {
        type: 'cli-raw', project: slug, sessionId, queueRowId: row.id,
        ts: new Date().toISOString(), agent: useMuse ? 'muse' : useCommandCode ? 'commandcode' : 'opencode', data: _chunk,
        channel: 'pipe', reason: useMuse ? 'muse-exec-raw' : useCommandCode ? 'commandcode-print-jsonl' : 'opencode-run-raw',
      });
      if (_coordSubtaskId !== null) _coordSubtaskAppend(_coordSubtaskId, _chunk);
      if (!_sentinelDetected) checkSentinel(_chunk);
      return;
    }
    if (useAntigravity) {
      // #2850a: headless agy fallback — stream raw text as cli-raw (no JSONL
      // parsing; the antigravity-event JSONL parser is retired). The PTY path is
      // handled by the _ptyMode branch above.
      stdoutTail += _chunk;
      if (stdoutTail.length > 8192) stdoutTail = stdoutTail.slice(-8192);
      _reportWindow.append(_chunk, _cleanChunk);
      const _agAcp = activeCodeProcesses.get(sessionId);
      if (_agAcp) {
        touchLiveStreamActivity(_agAcp);
        if (!_agAcp._hadOutput) { _agAcp._hadOutput = true; clearTimeout(_noOutputTimer); _noOutputTimer = null; _agAcp._noOutputTimer = null; }
      }
      publishToCliStream(slug, sessionId, {
        type: 'cli-raw',
        project: slug,
        sessionId,
        queueRowId: row.id,
        ts: new Date().toISOString(),
        agent: runner || 'antigravity',
        data: _chunk,
        channel: 'pipe',
        reason: 'antigravity-headless-raw',
      });
      if (_coordSubtaskId !== null) _coordSubtaskAppend(_coordSubtaskId, _chunk);
      if (!_sentinelDetected) checkSentinel(_chunk);
      return;
    }
    if (useCodex) {
      if (child._usesPipes) return;
      stdoutTail += _chunk;
      if (stdoutTail.length > 8192) stdoutTail = stdoutTail.slice(-8192);
      _reportWindow.append(_chunk, _cleanChunk);
      const _cxAcp = activeCodeProcesses.get(sessionId);
      if (_cxAcp) {
        touchLiveStreamActivity(_cxAcp);
        if (!_cxAcp._hadOutput) { _cxAcp._hadOutput = true; clearTimeout(_noOutputTimer); _noOutputTimer = null; _cxAcp._noOutputTimer = null; }
      }
      if (_cxAcp && !_cxAcp._codexStreamContext) _cxAcp._codexStreamContext = { buffer: '', decoder: new StringDecoder('utf8') };
      const _liveCx = emitCodexLiveEvents(
        d,
        _cxAcp?._codexLiveEventState || { codexJsonState: { buffer: '' } },
        { project: slug, sessionId, queueRowId: row.id },
        broadcastDeployEvent
      );
      const _fmtCx = _fmtCodexStreamChunk(d, _cxAcp?._codexStreamContext || { buffer: '', decoder: new StringDecoder('utf8') });
      if (_fmtCx && !_liveCx.structured && !_liveCx.fallback) {
        emitEnvelopePair(
          broadcastDeployEvent,
          classifyRawEnvelope('codex', _fmtCx, { project: slug, sessionId, queueRowId: row.id }, { reason: 'codex-formatter-fallback', rawType: 'codex-formatter-fallback' })
        );
      }
      if (_coordSubtaskId !== null && _fmtCx) _coordSubtaskAppend(_coordSubtaskId, _fmtCx);
      // Sentinel scanning for Codex JSONL
      if (!_sentinelDetected) {
        _stdoutLineBuf += _chunk;
        const _cxLines = _stdoutLineBuf.split(/\r?\n/);
        _stdoutLineBuf = _cxLines.pop() || '';
        for (const _cxLine of _cxLines) {
          if (!_cxLine.trim()) continue;
          try {
            const _cxEvt = JSON.parse(_cxLine);
            _observeStructuredLiveness(_cxAcp, _cxEvt);
            if (_cxEvt.type === 'turn.started') {
              if (_cxAcp?._launchDelivery) _cxAcp._launchDelivery.acknowledged = true;
              // A Codex turn-started event is harness protocol evidence, unlike
              // terminal repaint/spinner output. It can acknowledge one queued
              // live message only after that message's submit key was written.
              if (_cxAcp) touchLiveStreamActivity(_cxAcp, { acknowledgement: 'codex turn.started' });
            }
            if (_cxEvt.type === 'agent.message' || _cxEvt.type === 'agent_message') {
              if (_cxAcp?._launchDelivery) _cxAcp._launchDelivery.acknowledged = true;
              if (_cxAcp) touchLiveStreamActivity(_cxAcp, { acknowledgement: 'codex agent response' });
              const _cxText = _cxEvt.text || _cxEvt.content || '';
              _assistantText += _cxText;
              checkSentinel(_assistantText);
            }
          } catch { checkSentinel(_cxLine); }
        }
      }
      return;
    }
    if (_coordSubtaskId !== null) {
      const _raw = d.toString();
      const _fmtChunk = outputFormat === 'stream-json'
        ? _fmtCoordStreamChunk(_raw, _coordToolNames)
        : _raw;
      if (_fmtChunk) _coordSubtaskAppend(_coordSubtaskId, _fmtChunk);
    }
    // Token Opt: noise-filter plain-text output (never stream-json â€” would break JSON line parsing)
    let _tailChunk = d.toString();
    try {
      const _cfg = loadConfig();
      if (outputFormat === 'text' && _cfg.tokenOptimizations?.outputFiltering !== false) {
        const r = filterNoiseChunk(d);
        _tailChunk = r.text;
        const _fAcp = activeCodeProcesses.get(sessionId);
        if (_fAcp) {
          _fAcp._filterLinesStripped = (_fAcp._filterLinesStripped || 0) + r.stripped;
          _fAcp._filterBytesStripped = (_fAcp._filterBytesStripped || 0) + r.strippedBytes;
        }
      }
    } catch { /* ignore filter errors */ }
    // Keep the last ~8 KB of stdout for result extraction
    stdoutTail += _tailChunk;
    if (stdoutTail.length > 8192) stdoutTail = stdoutTail.slice(-8192);
    _reportWindow.append(_tailChunk, cleanProviderText(_tailChunk));
    // Track last activity for stuck-session detection; cancel no-output timer on first byte
    const acp = activeCodeProcesses.get(sessionId);
    if (acp) {
      touchLiveStreamActivity(acp); acp._silentAlerted = false; acp._silentApolloMessage = null; acp._heartbeatFlagged = false;
      if (!acp._hadOutput) { acp._hadOutput = true; clearTimeout(_noOutputTimer); _noOutputTimer = null; acp._noOutputTimer = null; }
    }

    // â”€â”€ NEEDS_INPUT sentinel scanning â”€â”€
    // Buffer incoming data and scan complete lines for the sentinel.
    if (!_sentinelDetected) {
      _stdoutLineBuf += d.toString();
      const lines = _stdoutLineBuf.split(/\r?\n/);
      _stdoutLineBuf = lines.pop() || ''; // keep incomplete trailing line in buffer
      for (const line of lines) {
        if (!line.trim()) continue;
        // For stream-json: parse event and extract assistant text from deltas
        if (outputFormat === 'stream-json') {
          try {
            const normalized = normalizeClaudeStreamJsonLine(line);
            const evt = normalized.ok ? normalized.event : JSON.parse(line);
            const _streamAcp = activeCodeProcesses.get(sessionId);
            _observeStructuredLiveness(_streamAcp, evt);
            if (_streamAcp && _isWaitLoopMeaningfulProgressEvent(evt)) {
              _touchWaitLoopMeaningfulProgress(_streamAcp);
            }
            const modelText = extractClaudeAssistantText(evt);
            if (modelText) {
              if (_streamAcp?._launchDelivery) _streamAcp._launchDelivery.acknowledged = true;
              _assistantText += modelText;
              if (_assistantText.length > 512 * 1024) _assistantText = _assistantText.slice(-512 * 1024);
              checkSentinel(_assistantText);
              if (_streamAcp && (evt.type === 'assistant' || evt.type === 'agent_message' || evt.type === 'agent.message')) {
                const waitLoop = _recordWaitLoopAssistantText(_streamAcp, modelText);
                if (waitLoop.stalled) {
                  _requestWaitLoopStallTermination(_streamAcp, sessionId, waitLoop);
                  return;
                }
              }
            } else if (evt.type === 'result' && evt.result) {
              checkSentinel(evt.result);
            }
            // â”€â”€ Cost tracking: extract token usage from stream-json events â”€â”€
            const _usageObj = evt.usage || evt.message?.usage;
            if (_usageObj) {
              const _cAcp = activeCodeProcesses.get(sessionId);
              if (_cAcp) {
                const _inTok  = _usageObj.input_tokens  || 0;
                const _outTok = _usageObj.output_tokens || 0;
                _cAcp._costInputTokens  += _inTok;
                _cAcp._costOutputTokens += _outTok;
                const _cRate = getModelCostRate(_cAcp.resolvedModel);
                if (_cRate) {
                  _cAcp._costDollars = (_cAcp._costInputTokens * _cRate.input + _cAcp._costOutputTokens * _cRate.output) / 1_000_000;
                }
                // â”€â”€ Cost ceiling check â”€â”€
                // Skip ceiling for subscription users; Claude Code still emits token
                // usage in stream-json, but that does not map to real charges.
                const _authMode = config.claudeAuthMode || config.settings?.claudeAuthMode || 'subscription';
                if (_authMode !== 'subscription' && _cAcp._costInputTokens > 0) {
                  _flushApiUsagePendingSession(_cAcp);
                }
                const _ceiling = _authMode === 'subscription'
                  ? 0
                  : (config.settings?.costCeilingDollars ?? DEFAULT_COST_CEILING);
                if (_ceiling > 0 && _cAcp._costDollars > _ceiling) {
                  log(`[cost-ceiling] Killed prompt #${row.id} after hitting $${_cAcp._costDollars.toFixed(2)} (ceiling: $${_ceiling.toFixed(2)})`);
                  const reason = `Cost ceiling exceeded: $${_cAcp._costDollars.toFixed(2)} (ceiling: $${_ceiling.toFixed(2)})`;
                  _requestLiveMonitorTermination({
                    entry: _cAcp,
                    sessionId,
                    kind: 'cost-ceiling',
                    reason,
                    event: { type: 'cost-ceiling', cost: _cAcp._costDollars, ceiling: _ceiling },
                  });
                }
                // â”€â”€ Per-session cost cap (separate from global costCeilingDollars) â”€â”€
                const _sessCost = _authMode === 'subscription'
                  ? 0
                  : Number(config.settings?.sessionMaxCostUSD ?? 0);
                if (_sessCost > 0 && _cAcp.pid && _cAcp._costDollars > _sessCost) {
                  const msg = `Killed: exceeded max session cost ($${_cAcp._costDollars.toFixed(2)} > $${_sessCost.toFixed(2)})`;
                  log(`[session-cap] ${msg} â€” session=${sessionId}`);
                  _requestLiveMonitorTermination({
                    entry: _cAcp,
                    sessionId,
                    kind: 'session-cap-cost',
                    reason: msg,
                    event: { type: 'session-cap', reason: 'cost', message: msg },
                  });
                }
              }
            }
          } catch { /* not valid JSON â€” check raw line */ }
        }
        // Also check raw line (works for plain-text runners)
        checkSentinel(line);
        if (outputFormat !== 'stream-json') {
          const _plainAcp = activeCodeProcesses.get(sessionId);
          if (_plainAcp) {
            const waitLoop = _recordWaitLoopAssistantText(_plainAcp, line);
            if (waitLoop.stalled) {
              _requestWaitLoopStallTermination(_plainAcp, sessionId, waitLoop);
              return;
            }
          }
        }
      }
    }
  }

  function _handleChildStderr(d) {
    const _chunk = d.toString();
    const _cleanChunk = cleanProviderText(_chunk);
    _observeProviderRefusal(d, 'stderr', _cleanChunk);
    _observeMcpStartupFailures(d, 'stderr');
    _markAgentFirstOutput();
    _logCoordLatencyFirstOutput('stderr', d);
    try { logWriter?.append('stderr', d); } catch { /* ignore */ }
    if (useOpenCode || useMuse || useCommandCode) {
      stderrBuf += _chunk;
      if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192);
      publishToCliStream(slug, sessionId, {
        type: 'cli-raw', project: slug, sessionId, queueRowId: row.id,
        ts: new Date().toISOString(), agent: useMuse ? 'muse' : useCommandCode ? 'commandcode' : 'opencode', data: _chunk,
        channel: 'stderr', reason: useMuse ? 'muse-exec-stderr' : useCommandCode ? 'commandcode-print-stderr' : 'opencode-run-stderr',
      });
      const _ocErrAcp = activeCodeProcesses.get(sessionId);
      if (_ocErrAcp) touchLiveStreamActivity(_ocErrAcp);
      return;
    }
    if (useAntigravity) {
      stderrBuf += _chunk;
      if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192);
      const _agErrAcp = activeCodeProcesses.get(sessionId);
      if (_agErrAcp) {
        noteAntigravityRawPtyBytes(_agErrAcp, d);
        touchLiveStreamActivity(_agErrAcp);
        if (!_agErrAcp._hadOutput) { _agErrAcp._hadOutput = true; clearTimeout(_noOutputTimer); _noOutputTimer = null; _agErrAcp._noOutputTimer = null; }
      }
      emitEnvelopePair(
        broadcastDeployEvent,
        classifyRawEnvelope('antigravity', _chunk, { project: slug, sessionId, queueRowId: row.id }, { reason: 'antigravity-stderr', rawType: 'antigravity-stderr' })
      );
      return;
    }
    if (useCodex) {
      log(`[codex stderr] ${slug}: ${_chunk.trimEnd()}`);
    }
    stderrBuf += _chunk;
    const acp = activeCodeProcesses.get(sessionId);
    if (acp) {
      touchLiveStreamActivity(acp); acp._silentAlerted = false; acp._silentApolloMessage = null; acp._heartbeatFlagged = false;
      if (!acp._hadOutput) { acp._hadOutput = true; clearTimeout(_noOutputTimer); _noOutputTimer = null; acp._noOutputTimer = null; }
    }
  }

  // Run completion handling on whichever of 'close' / 'exit' fires first.
  // 'exit' fires when the child process actually exits; 'close' waits until
  // stdio streams also close, which can be indefinitely delayed if a grandchild
  // inherited the stdio handles. For zero-stdout sessions (#810) this delay
  // caused stuck-session timeouts to fire on prompts that had already exited
  // cleanly. We prefer 'close' (drained stdout) but fall back to 'exit' after
  // a short grace period.
  async function _cleanupAgyIsolationAfterExit(terminalState = ANTIGRAVITY_CLAIM_STATES.FAILED) {
    if (!useAntigravity || !_antigravityClaim || _agyIsolationCleanupStarted) return;
    _agyIsolationCleanupStarted = true;
    const durableClaim = getAntigravityRunClaim(getDb(), row.id) || _antigravityClaim;
    const cleanup = await cleanupAntigravityWorktree({
      db: getDb(),
      canonicalRoot: projectRoot,
      claim: durableClaim,
      terminalState,
    });
    if (!cleanup.ok) log(`[agy-cleanup] ${slug} q${row.id}: cleanup pending — ${cleanup.error || 'worktree locked'}`);
  }
  function _recordLinkedDependencyDriftAtExit() {
    if (_linkedDependencyDriftRecorded || rowMetadata?.dependencyModeRequested !== 'link') return;
    _linkedDependencyDriftRecorded = true;
    let dependencyDriftAtExit = 'unknown';
    try {
      dependencyDriftAtExit = _isoLinkedDependencyDriftAtExit({
        worktreePath: _isolatedRunWorktree,
        dependencyIdentity: rowMetadata.dependencyIdentity,
      });
    } catch (error) {
      log(`[worktree-isolation] ${slug} q${row.id}: linked dependency drift check unavailable — ${error?.message || error}`);
    }
    rowMetadata.dependencyDriftAtExit = dependencyDriftAtExit;
    try { queueMergeMetadata(row.id, { dependencyDriftAtExit }); } catch { /* advisory evidence only */ }
  }
  // Process-exit bookkeeping only. The server's observed-exit coordinator
  // returns any pool slot directly from the child-handle exit path; verdict
  // publication and delayed sweeps never own that obligation.
  function _finalizeIsolatedRunAfterExit() {
    if (!_isolatedRunWorktree || _isolatedRunExitHandled) return;
    _isolatedRunExitHandled = true;
    _recordLinkedDependencyDriftAtExit();
    try {
      _isoClearRunOwnerProcess(getDb(), row.id);
    } catch (isoErr) {
      log(`[worktree-isolation] ${slug} q${row.id}: exit owner clear failed — ${isoErr?.message || isoErr}`);
    }
  }

  function _handleObservedChildClose(code, signal) {
    _observeMcpStartupFailures('', 'stdout', true);
    _observeMcpStartupFailures('', 'stderr', true);
    if ((_spawnedEntry?._releaseGateSuppressObservedExitForDeadAwaiting === true
        || _spawnedEntry?._releaseGateSuppressObservedExitForStalledRun === true) && !_exitHandled) {
      log(`[release-gate] ${slug}: q${row.id} suppressed natural close so the proven-dead coordinator handoff fixture owns observation`);
      return;
    }
    // #7144 — THE deterministic run-end boundary for the agent execution tree.
    //
    // Deliberately chained after the exit handler rather than fired alongside
    // it: `handleProcessExit` is where the completion report is harvested and
    // the run is settled, and a job close is a kernel-level kill of everything
    // still in the tree. Closing before that finished could cut off output
    // Orbit was still reading.
    //
    // Orbit's own finalization — commit guard, verification, git, completion
    // projection — runs in the SERVER process and in children the server
    // spawns. None of them are in this job, so none of them can be affected by
    // this close. That is structural, not a convention (see §4 of #7144 and
    // context/process-tree-authority.md).
    void settleObservedProcessExit({ child, settle: () => handleProcessExit(_processExitContext, code, signal),
      closeJob: reason => _closeProcessTreeJob(reason, child._brokerExitEvent?.()
        ? () => child._ptyChild.closeProcessTreeJob(reason) : null) });
  }

  function _handleObservedChildExit(code, signal) {
    if (_exitHandled) return;
    if (_spawnedEntry?._releaseGateSuppressObservedExitForDeadAwaiting === true
        || _spawnedEntry?._releaseGateSuppressObservedExitForStalledRun === true) {
      log(`[release-gate] ${slug}: q${row.id} suppressed natural exit so the proven-dead coordinator handoff fixture owns observation`);
      return;
    }
    // Give 'close' 2s to fire (so stdout/stderr can drain). If it doesn't â€”
    // typically because a grandchild inherited the stdio handles â€” force the
    // completion handler so the queue doesn't sit on an already-exited process.
    _pendingExitTimer = setTimeout(() => {
      if (_exitHandled) return;
      log(`[code] ${slug}: 'close' did not fire 2s after 'exit' (wrapperCode=${code} wrapperSignal=${signal || 'none'}) â€” running authoritative completion handler from 'exit' (#810)`);
      // This branch exists precisely because a grandchild inherited the stdio
      // handles and kept them open — the shape of the #7144 incident. Close the
      // job once the completion handler has settled.
      _handleObservedChildClose(code, signal);
    }, 2000);
  }

  function _handleObservedChildError(err) {
    try {
      if (useCodex && _codexStdoutReader) {
        try { _codexStdoutReader.close(); } catch { /* ignore readline cleanup */ }
        _codexStdoutReader = null;
      }
      const entry = activeCodeProcesses.get(sessionId);
      if (entry) { entry.exitCode = -1; entry.error = err.message; entry.pid = null; delete entry._codexStreamContext; }
      emitLaminarSignal(LAMINAR_SIGNAL.pipeClosedUnexpectedly, {
        sessionId,
        promptNumber: promptNumberDisplayFromRow(row),
        project: slug,
        model: effectiveModel || null,
        complexity: _rawComplexity || parseComplexityLevel(row.content) || 'medium',
      }, {
        error: err.message,
        runner,
      });
      queueUpdateStatus(row.id, 'failed', toUserFacingError(`Process error: ${err.message}`, row.id));
      log(`[code] ${slug}: error â€” ${err.message}`);
      _tombstoneActiveCodeProcess(sessionId);
      _scheduleActiveCodeProcessDeletion(sessionId);
    } finally {
      void _cleanupAgyIsolationAfterExit();
      _finalizeIsolatedRunAfterExit();
      void _closeProcessTreeJob('run-end-child-error');
      releaseLock(sessionId);
    }
  }

  if (_spawnedEntry) {
    _spawnedEntry._handoffProvenDeadAwaitingInput = (request) =>
      executeLatchedProvenDeadAwaitingInputHandoff({
        entry: _spawnedEntry,
        request,
        revalidate: () => {
          let freshRow = null;
          try { freshRow = queueGetById(row.id); } catch { /* refuse below */ }
          return revalidateProvenDeadAwaitingInputHandoff({
            request,
            row: freshRow,
            entry: _spawnedEntry,
            activeEntry: activeCodeProcesses.get(sessionId),
            child,
            sessionId,
            launchAttemptId: claim.launchAttemptId,
            confirmedDead: !isProcessAlive(request.originalPid),
            exitHandled: _exitHandled,
            completionReportTeardown: !!child?._ptyCompletionReportRequestedClose?.(),
            parkedDetectorTeardown: _spawnedEntry._ptyDetectorCloseRequested === true,
          });
        },
        handoff: () => handleProcessExit(_processExitContext, 1, null),
      });
  }

  // Registration is authoritative, but observation begins at spawn. Activate
  // only after every existing handler dependency is initialized, then replay
  // the ordered buffer before returning control to the event loop.
  wireStreamsAndTimers({
    child,
    childObservation: _childObservation,
    handlers: {
      codexLine: _handleObservedCodexLine,
      stdout: _handleChildStdout,
      stderr: _handleChildStderr,
      close: _handleObservedChildClose,
      exit: _handleObservedChildExit,
      error: _handleObservedChildError,
    },
  });
};
}
