import { benchmarkSuiteTools } from './benchmark-suite-tools.js';
import { matchingProjects, projectLedgerKey } from './project-identity.js';
import { createWorkBoardToolCategory } from './mcp-tools/work-board.js';
import { getSwarmRuntime } from './swarm-runtime.js';
import { issueSwarmQueueCapability } from './swarm-queue-authority.js';
import { withSwarmMeteredSession } from './swarm-meter.js';
import { approvePrompt as approveSwarmPrompt } from './queue.js';
import { createBrainstormToolCategory } from './mcp-tools/brainstorm.js';
import { retiredProvisionalNumberOverrideError } from './prompt-number-options.js';
import { mergePromptEffortOverride } from './prompt-routing-plan.js';
import { cleanToolValue, withMcpProvenance } from './tool-result-provenance.js';
import { updatePromptEffort, emitQueueChanged } from './queue.js';
import { createApolloWorkspaceResolver } from './apollo/workspace.js';
import { validateDevToolsDiagnostic, runDevToolsDiagnostic } from './remote-debugging.js';
// ── MCP Streamable HTTP server (Phase 4 modular split) ──────────────────
// Extracted from src/server.js — see context/audits/audit-1792-server-split.md §55.
//
// THE LARGEST EXTRACTION IN THE ENTIRE PHASE 1/2/4 SERIES (~5,400 lines).
// executeMcpTool dispatches into every previously-extracted area: queue, deploy,
// billing, git, agent, coordinator, qa, settings, captures, devtools, onboarding.
// All those targets are now exported from peer modules and imported directly here.
// Closure-bound state (activeCodeProcesses-adjacent helpers, broadcastDeployEvent,
// spawnClaudeCode, late-init lets) is passed through factory params so the MCP
// server can dispatch to them without taking ownership.
//
// What this module owns:
//   • SSE transport (Streamable HTTP) — /mcp, /mcp-v2, /mcp-tools, /mcp-local
//   • JSON-RPC handlers — handleMcpPost, handleMcpGet, handleMcpDelete
//   • Auth middleware specific to /mcp-v2 — mcpV2IncomingTrace, mcpV2Auth
//   • Tool registry — buildRegisteredTools (~1,400 lines of tool schemas)
//   • Tool dispatcher — executeMcpTool plus the category registry in ./mcp-tools/
//   • MCP-specific helpers — _buildQueuedContent, _queueOrbitPrompt, _isCoordinatorPrompt,
//     _hasComplexity, _hasCoordTag, _hasCoordTitle,
//     prompt-routing helpers, ~80 more local helpers
//   • Session state — sessions Map, mcpSseClients Map, SSE keepalive
//
// What stays in src/server.js (passed via factory):
//   • All closure-bound state (activeCodeProcesses, _qaRegistry, _internalServerToken)
//   • Closure-bound functions (broadcastDeployEvent, spawnClaudeCode,
//     _kickOffMemtracePreflight, getSpawnEnv, getRemoteMcpDevBypassStatus,
//     _getOnboardingUrls, _getMcpDiscoveryUrls, shouldEscalateLowPromptReview,
//     _isPromptLabelTaken, _isPromptNumberTaken, _findAvailablePromptSuffix)
//   • Module-level helpers in server.js (callSivants, callGeminiReview,
//     parseComplexityLevel, getLocalNodeName from auth middleware, isLocalhost
//     from auth middleware)
//   • Late-init lets via getter (_claudePath set after createApp returns)
//   • pkg, memtraceProxy
//
// Bug-trap notes:
//   • deploy helpers are static peer imports from './deploy.js'. Do not use
//     parent-directory deploy dynamic imports from this module; they resolve outside src.
//   • 'chrome-remote-interface' dynamic import is a bare specifier — no fix needed.
//   • _claudePath used inline once; rewritten to getClaudePath() inside the body.

import express from 'express';
import { spawn } from './managed-child-process.js';
import { spawnSync } from './instrumented-child-process.js';
import { constants, accessSync, readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync, statSync, appendFileSync, readdirSync, lstatSync, renameSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join, dirname, basename, resolve, extname, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, hostname } from 'node:os';
import { isAsarPathSegment } from './no-asar-fs.js';
import crypto, { randomUUID, randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema, ErrorCode, McpError, LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';

import { log, logMcpOp, recordMcpTraceEvent, logCoordinator } from './logger.js';
import { whenPluginsSettled } from './plugins/plugin-loader.js';
import { SELF_REFERENTIAL_ORBIT_MCP_LOG_MESSAGE } from './orbit-mcp-access.js';
import { enabledPackTools, enabledPacksForSession, filterToolsByPacks } from './mcp-tool-packs.js';
import { getLiveProjects } from './utils/projects-config.js';
import {
  filterToolsForChatGpt,
  filterToolsForGeminiChat,
  filterToolsForAgent,
  filterToolsForOperatorCore,
  handleAgentGatewayTool,
  isChatGptMcpClient,
  isGeminiChatMcpClient,
  OPERATOR_TOOL_PROFILE_SETTING,
  resolveOperatorToolProfile,
  isAgentGatewayTool,
} from './mcp-agent-tool-profile.js';
import { isSocketLoopback } from './utils/network.js';
import { captureOrbitException } from './sentry.js';
import { resolveOrbitPort } from './orbit-port.js';
import {
  appendBridgeUnreadNotice,
  createBridgeUnreadNoticeCache,
} from './mcp-bridge-unread-notices.js';
import { createQueueHeartbeatMetadata } from './heartbeat-watchdog.js';
import { agentReviewMetadataPatch, agentReviewRequestValue } from './agent-review-settings.js';
import {
  promptSubmitterIdentity, readPromptSubmissionRevision, readDeepReviewDetail,
  acknowledgePromptRevision, pendingPromptRevisionNotices, appendPromptRevisionNotice,
} from './prompt-submission-revisions.js';
import { registerDiaryRun, registerExternalDiaryRun, resolveDiaryQueueOptions, spliceDiaryInstruction } from './diary-registration.js';
import { endAllSessionWorktrees, endSessionWorktree, inspectSessionWorktree, provisionSessionWorktree, withSessionWorktreeLifecycle } from './session-worktree-isolation.js';
import { samePhysicalPath } from './physical-path-identity.js';
import { rearmCanonicalDependencyIntegrityMonitor } from './canonical-dependency-integrity.js';
import {
  REPO_EFFECT_PROJECT_REPO_WRITE,
  extractWorkingSessionHandle,
  resolveMcpWorkingSessionForCall,
} from './mcp-session-worktree-provisioning.js';
import {
  WORKING_SESSION_REFUSALS,
  createMcpWorkingSessionRegistry,
  describeWorkingSession,
  isPathInsideWorkspace,
  mcpWorkingSessionCallerKey,
} from './mcp-working-session.js';
import {
  applyWorkingSessionSchema,
  assertWorkingSessionSchemaContract,
  toolCanRequireWorkingSession,
} from './mcp-working-session-schema.js';
import { resolveVerdict, statusForVerdict } from './queue.js';
import { isProtectedSourcePath } from './protected-paths.js';
import { isMcpDocumentationPath } from './mcp-repo-effect-classifier.js';
import { enqueueCanonicalTrackedChange } from './canonical-tracked-publication.js';
import { writeProjectContextFile } from './project-context-write.js';
import { createOrbitProject } from './project-create.js';
import { DEFAULT_CANONICAL_WRITE_PUSH_TIMEOUT_MS } from './canonical-tracked-publication.js';
import { finishMcpWorkingSession } from './mcp-session-finalization.js';
import { createRegisteredProject, getMissingScaffoldFiles, getScaffoldFileEntries, repairStubHandoffDefault, scaffoldHandoffDefault, scaffoldProject, sanitizeTemplateVar } from './project-scaffold.js';
import { ensureProjectOrbitMcpAccess } from './orbit-session-bootstrap-runtime.js';
import { isBuildOnlyProject } from './project-role.js';
import {
  BOARD_MCP_TOOL_DEFINITIONS,
  executeBoardMcpTool,
  isBoardMcpTool,
} from './mcp-board-tools.js';
import { classifyDecomposeResult } from './decompose-classify.js';
import { classifyDbWriteSql, pendingApprovalPayload, runWithClientApprovalChannel } from './destructive-op-gate.js';
import { clientSupportsFormElicitation, createClientApprovalBroker, isApprovalClientAllowed, isClientApprovalResponse } from './mcp-client-approval.js';
import { createMcpClientSessionStore } from './mcp-client-session-store.js';
import { getDiscordDestructiveArgumentError } from './discord-destructive-validation.js';
import { extractSubmittedPromptLabel } from './prompt-numbering.js';
import { validatePromptHeader } from './prompt-contract.js';
import { bootstrapProjectFromGit, getGitHistoryImportStatus, startGitHistoryImport } from './git-bootstrap.js';
import {
  PROTECTED_CONTEXT_NAMES,
  getHandoffContextError,
  contextToolHandoffNote,
  isHandoffContextName,
  resolveContextToolPath,
} from './context-tool-paths.js';
import {
  loadConfig, saveConfig, getCaptureConfig,
  getAllProjects, getGlobalContextDir, resolveCoordinatorAdvisorConfig,
  getReviewTimeoutConfig,
  resolveCanonicalProjectsRoot,
} from './config.js';
import {
  filterMcpToolsForAuthorization,
  isMcpToolAllowedForAuthorization,
  mcpToolRefusalMessage,
  isMcpAuthorizationReadOnly,
  isProjectAgentAuthorization,
  isLocalMcpOperatorRecoveryAllowed,
  mayReadSecretValues,
  resolveEffectiveMcpProjectSlug,
  resolveMcpRequestAuthorization,
  shouldBypassMcpV2BearerAuth,
  validateMcpV2HashedBearer,
} from './mcp-project-auth.js';
import { readCanonicalNodeOwnership } from './node-ownership.js';
import {
  HOST_SENSITIVE_READ_TOOL_DEFINITIONS,
  HOST_SENSITIVE_READ_TOOL_NAMES,
  executeHostSensitiveReadTool,
} from './mcp-host-read-tools.js';
import { SECURITY_MCP_TOOL_DEFINITIONS, isSecurityMcpTool } from './mcp-security-tool-definitions.js';
import { executeSecurityMcpTool } from './mcp-security-tools.js';
import { TRIAGE_MCP_TOOL_DEFINITIONS, TRIAGE_MCP_TOOL_NAMES, scopeTriageArgs } from './mcp-triage-tool-definitions.js';
import { ITSAPLAN_MCP_TOOL_DEFINITIONS, ITSAPLAN_MCP_TOOL_NAMES, scopeItsaplanArgs } from './mcp-itsaplan-tool-definitions.js';
import { callItsaplanAgentTool, callTriageAgentTool } from './plugins/plugin-loader.js';
// #7611 — one shared allowed-root rule for orbit_read_file / orbit_list_files
// (and its write-side counterpart), plus the image and pagination behaviour.
import {
  MAX_MCP_LIST_LIMIT,
  MCP_READ_EXTRA_FOLDERS_KEY,
  listWorkspaceDirectory,
  readWorkspaceFile,
  resolveReadAllowedRoots,
  resolveWriteAllowedRoots,
  allowedRootPaths,
  isPathAllowedByRoots,
} from './mcp-workspace-roots.js';
import {
  EFFECT_HOST_SENSITIVE_READ,
  EFFECT_READ,
  classifyMcpCommandEffect,
  commandMentionsRoot,
  commandReferencesOutsideRoot,
} from './mcp-command-effects.js';
import { buildAdvisorReviewInput } from './coordinator-advisor.js';
import { submitAgentDecomposition } from './coordinator-decompose-submit.js';
import { getSecret as defaultGetSecret, isVaultInitialized, loadVault as defaultLoadVault } from './vault.js';
import { getProviderApiKey } from './provider-key-aliases.js';
import { normalizeNodeRoster } from './node-roster.js';
import { auditVaultAccess, maskDeployEnvList, refreshVaultRedactionCache, resolveVaultEnv } from './vault-boundary.js';
import { createVaultExecDelegationStore, executeDelegatedVaultStep } from './vault-exec-delegation.js';
import { redactVaultToolResult } from './vault-redaction.js';
import {
  getDb,
  getById as queueGetById,
  editPendingPrompt as queueEditPendingPrompt,
  updateStatus as queueUpdateStatus,
  setVerdict as queueSetVerdict,
  getProjectionPromptRows,
  getTerminalReason as queueGetTerminalReason,
  updatePromptReview,
  enqueue as queueEnqueue,
  assignAndEnqueue as queueAssignAndEnqueue,
  waitForPromptNumberBlockForAllocation,
  registerCompletionRecord as queueRegisterCompletionRecord,
  confirmPendingPrompt as queueConfirmPendingPrompt,
  findPendingConfirmationTwin,
  getPromptStateTransitions,
  getCoordinator,
  getSubtasksByCoordinator as getCoordinatorSubtasks,
  createCoordinatorWithSubtasks,
  createFailedDecomposeCoordinator,
  createDecomposingCoordinator,
  finalizeDecomposingCoordinator,
  cancelCoordinatorCascade,
  listActive as queueListActive,
  countActive as queueCountActive,
  parseDependsOn,
  markCancelledByUser,
  setReviewSkipped,
  
} from './queue.js';
import {
  COORDINATOR_AMBIGUITY_MESSAGE,
  ERR_COORDINATOR_AMBIGUITY,
  coordinatorConfirmationMessage,
  coordinatorConfirmationRecipe,
  shouldHoldForCoordinatorConfirmation,
} from './coordinator-ambiguity.js';
import {
  applyCleanWorktreeUserResolution,
  createCleanWorktreeUserResolution,
} from './clean-worktree-execution-gate.js';
import { releaseLock } from './spawn-lock.js';
import {
  vercelStatus, vercelLogs, vercelDeploy,
  vercelEnvList, vercelEnvSet, vercelDomains,
  vercelGetEnvs, vercelSetEnv, vercelSyncEnvs, vercelDeleteEnv, vercelWriteEnv,
  vercelListProjects,
  railwayStatus, railwayLogs, railwayDeploy,
  railwayListProjects, railwayDeployments,
  railwayGetEnvs, railwaySetEnv, railwaySyncEnvs, railwayDeleteEnv,
  getDeploymentHealth,
  resolveVercelProjectBySlug,
  resolveRailwayProjectBySlug,
} from './deploy.js';
import { planEnvChanges, safeEnvWriteError, validateEnvBatch, VERCEL_TARGETS } from './mcp-deploy-env-approval.js';
import {
  discordListRoles,
  discordGetChannelPermissions,
  discordSetChannelPermission,
  discordSyncCategory,
} from './discord-permissions.js';
import {
  updateCategorizedHandoff,
  updateProjectHandoffDefault,
  updateSharedHandoffDefault,
  readCategorizedHandoff,
  readHandoffDefault,
  buildBootstrapHandoffReadText,
  listCategorizedHandoffs,
} from './handoff.js';
import { journeyLog, fireEvent } from './journey.js';
import { chatOnce } from './chat.js';
import {
  parseCompletionEntriesAsync, buildStatusForProjectAsync, formatStatusMarkdown,
  buildAllStatusesAsync,
} from './parser.js';
import { toViewEntry, computeNextPromptNumber, completionEntryMatchesNumber } from './completion-projection.js';
import { getOrBuildProjectionAsync } from './completion-projection-cache.js';
import {
  projectPromptNumberCorrectionState,
  inventoryPromptNumberCorrectionRepair,
  readPromptNumberCorrectionMirror,
  suppressedRangesFromLedger,
} from './prompt-number-correction-ledger.js';
import {
  mergeSuppressionSources,
  filterSuppressedCompletionEntries,
  resolveNextPromptNumber,
} from './completion-suppression.js';
import { promptNumberAssignmentCounterStateWithDb } from './prompt-number-block-leases.js';
import { attachQueueStatusSnapshot } from './queue-status-snapshot.js';
import {
  attachMcpQueueToolTimingToErrorResult,
  buildMcpQueueToolErrorResult,
  buildMcpQueueToolTimeoutResult,
  createMcpQueueToolTiming,
  shouldInstrumentMcpQueueTool,
} from './mcp-queue-tool-timing.js';
import { callGodotTool } from './godot-proxy.js';
import { fetchWebPage } from './tools.js';
import { crossProjectWriteDecision } from './mcp-write-scope.js';
import { sentryIssues, sentryErrors, sentryResolve } from './sentry.js';
import { DANCEOS_TOOL_DEFS, DANCEOS_TOOL_SPECS, executeDanceosTool, danceosToolsEnabled } from './danceos.js';
import {
  githubPrs, githubIssues, githubBranches, githubActions, githubCreatePr, githubCreateIssue,
  githubCreateRepo, validateGitHubRepoName, getGitHubToken, GitHubTimeoutError,
} from './github.js';
import {
  neonQuery, neonTables, neonSchema,
  supabaseQuery, supabaseSchema, supabaseStorage,
  firestoreQuery, firestoreCollections, firestoreSchema,
} from './database.js';
import { spawnAgent } from './spawn-helpers.js';
import {
  createMcpSessionEvictionFence,
  createMcpSessionToolCallBarrier,
  isMcpSessionCleanupSafe,
  selectMcpSessionsForReaping,
  MCP_SESSION_IDLE_TTL_MS,
  MCP_SESSION_MAX_TRACKED,
  MCP_SESSION_SWEEP_INTERVAL_MS,
} from './mcp-session-reaper.js';
import { listContextFiles, getContextFile, getAllContext, getGlobalContextFileResolved, listGlobalFilesWithSource, syncProjectCoreContextToDefaults } from './context.js';
import { getQaHistory, runQaScript } from './qa.js';
import { listConversations, loadConversation } from './chats.js';
import { playstoreStatus } from './playstore.js';
import { listCaptures, getCaptureMetadata, updateCaptureMetadata, deleteCapture, enforceRetention } from './capture-utils.js';
import { cleanupOldAgentLogs, previewOldAgentLogCleanup } from './agent-log-retention.js';
import { orbitDir, mcpWorkingSessionsPath, presenceChecksPath, semanticDiffsPath, capturePath, captureThumbPath } from './paths.js';
import { appstoreStatus, appstoreBuilds } from './appstore.js';
import { loadFileLocks, createFileLock, releaseFileLocks } from './file-locks.js';
import {
  recordPromptReviewAudit,
  resolveFreshPromptEditReviewPlan,
  resolvePromptReviewPolicy,
  scheduleFreshPromptEditReview,
  scheduleQueuedPromptReview,
} from './prompt-review-flow.js';
import { checkShippedWorkOverlapAsync } from './shipped-work-check.js';
import { buildPluginPromptContent, interpretQueueResult, readPluginQueuedPrompt, createPluginQueueService } from './plugins/plugin-queue.js';
import { findPluginQueuedPromptRow } from './plugins/plugin-queue-store.js';
import { runGitInWorker, runWithGitLane } from './git-executor.js';
import { normalizeGitPublishPolicy, redactGitDiagnostic } from './git-publish-state.js';
import { assertSubmissionActive, createQueueSubmissions, duplicateSubmissionResult, queueSubmissionContext, waitForSubmissionGit } from './queue-submission.js';
import { watchMemtraceProject } from './memtrace-watch.js';
import { ensureAllProjectsRegistered } from './memtrace-proxy.js';
import { resolveCodeSearchScope } from './memtrace-search-scope.js';
import { parseDecisionsPayload, rankDecisionsByQuery } from './memtrace-cortex.js';
import { readMcpSchemaVersion } from './mcp-schema.js';
import { imageStudioLiveDefinitions } from './mcp-tools/image-studio-live.js';
import { createBillingToolCategory } from './mcp-tools/billing.js';
import { createGitToolCategory } from './mcp-tools/git.js';
import { createInfraToolCategory } from './mcp-tools/infra.js';
import { createQueueToolCategory } from './mcp-tools/queue.js';
import { createMcpToolRegistry } from './mcp-tools/registry.js';
import { createLedgerToolCategory, LEDGER_TOOL_DEFINITIONS } from './mcp-tools/ledger.js';
import { createVaultToolCategory } from './mcp-tools/vault.js';
import { createFindingsToolCategory, readRecordedProjectDecisions } from './mcp-tools/findings.js';
import { getAiAccessGate } from './ai-access-gate.js';
import { findingsAddToolContract } from './project-findings.js';
import { createSetupStatusToolCategory } from './mcp-tools/setup-status.js';
import { createSkillsToolCategory } from './mcp-tools/skills.js';
import { COMPUTE_TOOL_DEFINITIONS, createComputeToolCategory } from './mcp-tools/compute.js';
import { DISPATCH_TOOL_DEFINITIONS, createDispatchToolCategory } from './mcp-tools/dispatch.js';
import { createWatchSessionsToolCategory } from './mcp-tools/watch-sessions.js';
import { createMachineHealthToolCategory } from './mcp-tools/machine-health.js';
import { createAppReadToolCategory } from './mcp-tools/app-read.js';
import { AGENT_WORK_TOOL_DEFINITIONS, createAgentWorkToolCategory } from './mcp-tools/agent-work.js';
import { AGENT_ACTIVITY_TOOL_DEFINITIONS, createAgentActivityToolCategory } from './mcp-tools/agent-activity.js';
import { createToolCallRecorder, runRecordedToolCall } from './agent-scorecard/record.js';
import { getProjectFindingsRuntimeNode } from './project-findings-home-runtime.js';
import { buildForwardedMcpCredential } from './mcp-connector-identity.js';
import { getSivantsNodeId, NODE_LABEL_VAULT_KEY } from './multi-node.js';
import {
  buildReadableNodeIdentity,
  NODE_IDENTITY_VAULT_SERVICES,
} from './node-identity-response.js';
import {
  attachMcpActingNodeEnvelope,
  isMcpSecretValueRead,
  shouldAttachMcpActingNode,
} from './mcp-tool-effects.js';
import { recordMcpFirstCall } from './setup-checklist.js';
import { getDb as getQueueDb } from './queue.js';
import { evaluateBlockedRowCancellation } from './quarantined-row-recovery.js';
import { listBenchmarkJobs as benchListJobs } from './benchmark-store.js';
import { readBenchmarkForMcp } from './benchmark-mcp-read.js';
import { createBenchmarkLifecycle } from './routes/benchmark.js';
import {
  acknowledgeNodeNote,
  announceWorkClaim,
  getAgentInboxHint,
  getNodeNoteUnreadSummary,
  identifyNoteAgent,
  joinNodeThread,
  listNodeNotes,
  lookupNodeThreadsForJoin,
  listNoteAgentPeers,
  listOpenWorkClaims,
  sendNodeNote,
} from './relay-client.js';
import { claimNoteAgentWakeTarget } from './note-wake.js';
import {
  NODE_NOTE_BODY_MAX_CHARS,
  NODE_NOTE_EVIDENCE_MAX_ITEMS,
  NODE_NOTE_EVIDENCE_MAX_BYTES,
  NODE_NOTE_EVIDENCE_VALUE_MAX_CHARS,
  NODE_NOTE_TYPES,
} from './node-notes.js';
import { DEFAULT_WORK_CLAIM_TTL_MS, MAX_WORK_CLAIM_TTL_MS, MIN_WORK_CLAIM_TTL_MS } from './work-claims.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const NODE_ROUTING_DESCRIPTION = " Use the 'node' parameter to target a specific machine when connected to the Node MCP endpoint.";
const NODE_PARAM_SCHEMA = {
  type: 'string',
  description: 'Node ID or node label of the machine to target. Defaults to your primary node if omitted. Call orbit_list_nodes to see available nodes and their IDs.',
};
const MAX_TOOL_RESULT_CHARS = 10000;
const HANDOFF_READ_RESULT_LIMIT_CHARS = 60 * 1024;
// Legacy marker retained so older stored review notes still report fallback use.
const REVIEW_FALLBACK_ATTRIBUTION_MARKER = 'Reviewed on Flash-Lite fallback after DeepSeek did not complete in time.';
// Legacy review rows can finalize well after the API call timestamp lands.
// Keep the fallback bounded, but much wider than the old 5 minute window.
const REVIEW_USAGE_PROXIMITY_MS = 60 * 60 * 1000;
const CDP_TIMEOUT_MS = 2000;
let ORBIT_RUNNING_COMMIT = 'unknown';
let ORBIT_RUNNING_BUILD = 'unknown';
let orbitRunningBuildInitialization = null;

// Git metadata is useful on MCP responses, but creating its Worker while this
// module is imported leaves a referenced MessagePort behind in consumers that
// only import server helpers. Start it when the MCP server is actually mounted.
function initializeOrbitRunningBuild() {
  if (orbitRunningBuildInitialization) return orbitRunningBuildInitialization;
  orbitRunningBuildInitialization = Promise.all([
    runGitInWorker(__dirname, ['rev-parse', 'HEAD'], { timeout: 5000 }),
    runGitInWorker(__dirname, ['log', '-1', '--format=%s', 'HEAD'], { timeout: 5000 }),
  ]).then(([headResult, subjectResult]) => {
    ORBIT_RUNNING_COMMIT = String(headResult.stdout || '').trim() || 'unknown';
    const subject = String(subjectResult.stdout || '').trim();
    const match = subject.match(/#(\d+[a-z]?)/i);
    ORBIT_RUNNING_BUILD = match ? `#${match[1]}` : ORBIT_RUNNING_COMMIT;
  }).catch(() => {
    ORBIT_RUNNING_BUILD = ORBIT_RUNNING_COMMIT;
  });
  return orbitRunningBuildInitialization;
}

class OrbitDevToolsConnectionError extends Error {
  constructor(stage, targetId, elapsedMs) {
    super(`CDP ${stage} timed out after ${elapsedMs}ms${targetId ? ` (target: ${targetId})` : ''}`);
    this.name = 'OrbitDevToolsConnectionError';
    this.stage = stage;
    this.targetId = targetId;
    this.elapsedMs = elapsedMs;
  }
}

const JSON_TRUNCATION_PLANS = [
  { stringLimit: 400, arrayLimit: 24, objectKeyLimit: 64, maxDepth: 6 },
  { stringLimit: 160, arrayLimit: 12, objectKeyLimit: 32, maxDepth: 4 },
  { stringLimit: 80, arrayLimit: 6, objectKeyLimit: 16, maxDepth: 3 },
];
// DB write classification is owned by ./destructive-op-gate.js.

// #8474 — a card that is still waiting is a success-shaped answer, never an
// error and never a rejection. The card stays up and the operation runs when
// the operator approves; the caller asks again with the same arguments.
function approvalPendingResponse(outcome) {
  return { content: [{ type: 'text', text: JSON.stringify(pendingApprovalPayload(outcome), null, 2) }] };
}

// The gate runs the operation itself (onApproved), once, and hands every
// waiter the same result. A gate that approved without running it leaves it to
// the caller, so the operation still runs exactly once.
function approvedOperationResult(outcome, run) {
  if (!outcome.executed) return run();
  if (outcome.error) throw outcome.error;
  return outcome.result;
}

const ENV_DISCLOSURE_SCHEMA = { type: 'boolean', description: 'Set false to show a non-secret value on the approval card. Credentials, sensitive variables and connection strings stay hidden.' };
const ENV_BATCH_SCHEMA = {
  type: 'array', minItems: 1, items: {
    type: 'object', required: ['key', 'value'],
    properties: { key: { type: 'string' }, value: { type: 'string' }, secret: ENV_DISCLOSURE_SCHEMA },
  },
};
const CATEGORY_B_NODE_TOOL_NAMES = new Set([
  'orbit_server_logs',
  'orbit_exec_shell',
  'orbit_git_status',
  'orbit_git_diff',
  'orbit_git_log',
  'orbit_git_show',
  'orbit_server_start',
  'orbit_server_stop',
  'orbit_server_register',
  'orbit_server_unregister',
  'orbit_server_status',
  'orbit_list_files',
  'orbit_read_file',
  'orbit_write_file',
  'orbit_delete_file',
  'orbit_open_url',
  'orbit_queue_prompt',
  'orbit_edit_prompt',
  'orbit_amend_prompt',
  'orbit_bootstrap_from_git',
  'orbit_cancel_prompt',
  'orbit_status',
  'orbit_chat_send',
  'orbit_write_context',
  'orbit_append_context',
  'orbit_write_global_context',
]);

// Identity/outcome fields a caller must have to act on a result. Truncation may never
// drop these: losing `id`/`assignedNumber` off a queue_prompt response made a
// SUCCESSFUL write read as a failure ("did it queue?"), because the generic pruner had
// no way to know which keys were load-bearing and which were filler.
const PROTECTED_RESULT_KEYS = new Set([
  'id', 'assignedNumber', 'confirm_id', 'queued', 'success', 'status', 'project',
  'error', 'code', 'nextNumber', 'total', 'showing', 'durableQueueRowId', 'failedQueueRowId',
  'HEAD', 'path_prefix', 'parser_version', 'commit_count', 'counts', 'counter_update', 'attestation', 'token',
]);
const PROTECTED_RESULT_OBJECT_KEYS = new Set([
  'actingNode', 'actingNodeResolution', 'nodeRouting',
]);

export function isMcpRequestDisconnected(req, res, requestDisconnected = false) {
  return Boolean(requestDisconnected || req.aborted || res.destroyed || res.writableEnded);
}

// Preserve load-bearing identity fields of a top-level object. Used by the
// last-resort fallback, which previously discarded the entire payload — including
// the id and acting node of a write that had already landed.
function pickProtectedFields(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (PROTECTED_RESULT_KEYS.has(key) && (value === null || typeof value !== 'object')) out[key] = value;
    if (PROTECTED_RESULT_OBJECT_KEYS.has(key) && value && typeof value === 'object') out[key] = value;
  }
  return out;
}

function truncateJsonValue(value, plan, depth = 0) {
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (value.length <= plan.stringLimit) return value;
    return `${value.slice(0, plan.stringLimit)}\n\n[truncated: ${value.length} chars total]`;
  }
  if (Array.isArray(value)) {
    const keep = Math.min(value.length, plan.arrayLimit);
    const out = [];
    for (let i = 0; i < keep; i++) out.push(truncateJsonValue(value[i], plan, depth + 1));
    if (value.length > keep) {
      out.push({ truncated: true, omittedItems: value.length - keep });
    }
    return out;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value);
    const limit = depth >= plan.maxDepth ? Math.min(entries.length, plan.objectKeyLimit) : entries.length;
    // Only when keys must actually be dropped, float the load-bearing ones to the
    // front so the slice below can never discard an id/verdict. Sort is stable, so
    // the relative order of everything else is preserved.
    if (limit < entries.length) {
      entries.sort(([a], [b]) => (PROTECTED_RESULT_KEYS.has(b) ? 1 : 0) - (PROTECTED_RESULT_KEYS.has(a) ? 1 : 0));
    }
    const out = {};
    for (let i = 0; i < limit; i++) {
      const [key, child] = entries[i];
      out[key] = truncateJsonValue(child, plan, depth + 1);
    }
    if (entries.length > limit) {
      out.truncated = true;
      out.omittedKeys = entries.length - limit;
    }
    return out;
  }
  return value;
}

function truncatePlainTextResult(text) {
  const value = String(text ?? '');
  if (value.length <= MAX_TOOL_RESULT_CHARS) return { text: value, truncated: false };
  return {
    text: `${value.slice(0, MAX_TOOL_RESULT_CHARS)}\n\n[truncated: ${value.length} chars total]`,
    truncated: true,
  };
}

function truncateJsonTextResult(text) {
  const originalText = String(text ?? '');
  const originalLength = originalText.length;
  const parsed = JSON.parse(originalText);

  for (const plan of JSON_TRUNCATION_PLANS) {
    const candidate = truncateJsonValue(parsed, plan);
    let candidateText = JSON.stringify(candidate, null, 2);
    if (candidateText.length > MAX_TOOL_RESULT_CHARS) continue;
    const lost = candidateText.length < originalLength;
    // Stamp the loss in-band at the TOP level. Deep `omittedItems` markers are easy to
    // miss, so a trimmed list read as a complete one. A caller must be able to tell a
    // partial answer from a whole one without inspecting every nested node.
    if (lost && candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      const stampedText = JSON.stringify({
        ...candidate,
        degraded: { truncated: true, reason: 'response_exceeded_transport_limit', originalChars: originalLength },
      }, null, 2);
      if (stampedText.length <= MAX_TOOL_RESULT_CHARS) candidateText = stampedText;
    }
    return { text: candidateText, truncated: lost };
  }

  if (Array.isArray(parsed)) {
    const fallbackPlan = JSON_TRUNCATION_PLANS[JSON_TRUNCATION_PLANS.length - 1];
    const kept = [];
    for (const item of parsed) {
      kept.push(truncateJsonValue(item, fallbackPlan));
      const preview = [...kept, { truncated: true, omittedItems: parsed.length - kept.length }];
      const previewText = JSON.stringify(preview, null, 2);
      if (previewText.length > MAX_TOOL_RESULT_CHARS) {
        kept.pop();
        break;
      }
    }
    const candidate = [...kept, { truncated: true, omittedItems: parsed.length - kept.length }];
    const candidateText = JSON.stringify(candidate, null, 2);
    if (candidateText.length <= MAX_TOOL_RESULT_CHARS) {
      return { text: candidateText, truncated: true };
    }
  }

  // Last resort. Previously this discarded the whole payload, so a queue_prompt whose
  // write had ALREADY landed came back with no id — the write succeeded and the caller
  // was told nothing. Keep the identity scalars; they are small and are the entire
  // reason the caller made the call.
  const fallback = {
    ...pickProtectedFields(parsed),
    degraded: {
      truncated: true,
      reason: 'response_exceeded_transport_limit',
      originalChars: originalLength,
      originalType: Array.isArray(parsed) ? 'array' : 'object',
      note: 'Response exceeded the transport limit; use narrower parameters. Any identity fields above are preserved and authoritative.',
    },
  };
  const fallbackText = JSON.stringify(fallback, null, 2);
  return { text: fallbackText, truncated: true };
}

function normalizeToolResultContent(handlerResult) {
  if (!handlerResult || !Array.isArray(handlerResult.content)) return { result: handlerResult, truncated: false };
  const allowUnmasked = handlerResult.vaultUnmaskAuthorized === true;
  const exemptServices = Array.isArray(handlerResult.vaultRedactionExemptServices)
    ? handlerResult.vaultRedactionExemptServices
    : [];
  const {
    vaultUnmaskAuthorized: _vaultUnmaskAuthorized,
    vaultRedactionExemptServices: _vaultRedactionExemptServices,
    ...publicResult
  } = handlerResult;
  const securedResult = redactVaultToolResult(publicResult, { allowUnmasked, exemptServices });
  if (!allowUnmasked && securedResult.structuredContent !== undefined) {
    securedResult.structuredContent = cleanToolValue(securedResult.structuredContent);
  }
  const allowTruncate = securedResult.noTruncate !== true;
  let truncated = false;
  let originalChars = 0;
  let changed = securedResult !== publicResult;
  const content = securedResult.content.map((item) => {
    if (!item || item.type !== 'text') return item;
    const rawText = String(item.text ?? '');
    if (!allowTruncate || rawText.length <= MAX_TOOL_RESULT_CHARS) return item;
    originalChars = Math.max(originalChars, rawText.length);

    let nextText = rawText;
    try {
      const trimmed = truncateJsonTextResult(rawText);
      nextText = trimmed.text;
      truncated = truncated || trimmed.truncated || nextText !== rawText;
    } catch {
      const trimmed = truncatePlainTextResult(rawText);
      nextText = trimmed.text;
      truncated = truncated || trimmed.truncated;
    }

    if (nextText === rawText) return item;
    changed = true;
    return { ...item, text: nextText };
  });

  return { result: changed ? { ...securedResult, content } : securedResult, truncated, originalChars };
}

function normalizeHandoffReadSessionCount(value) {
  if (value === undefined || value === null || value === '') return { count: null };
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1) {
    return { error: '"sessions" must be a positive integer when provided.' };
  }
  return { count };
}

function selectHandoffReadSessions(content, sessionCount) {
  const text = String(content ?? '').trim();
  if (!sessionCount) return text;

  const sessionHeaderRegex = /^#{2,3}\s+Session Summary\b[^\r\n]*$/gim;
  const stopHeaderRegex = /^#{2,3}\s+(?:Session Summary|Previous Sessions)\b[^\r\n]*$/gim;
  const matches = [...text.matchAll(sessionHeaderRegex)];
  if (!matches.length) {
    return text;
  }

  const prefix = text.slice(0, matches[0].index).trimEnd();
  const selected = matches.slice(0, sessionCount).map((match) => {
    const start = match.index;
    stopHeaderRegex.lastIndex = start + match[0].length;
    const next = stopHeaderRegex.exec(text);
    const end = next ? next.index : text.length;
    return text.slice(start, end).trim();
  }).filter(Boolean);

  return [prefix, selected.join('\n\n---\n\n')]
    .filter((part) => part && part.trim())
    .join('\n\n')
    .trim();
}

function capHandoffReadText(text) {
  const value = String(text ?? '');
  if (value.length <= HANDOFF_READ_RESULT_LIMIT_CHARS) return { text: value, truncated: false };
  return {
    text: `${value.slice(0, HANDOFF_READ_RESULT_LIMIT_CHARS)}\n\n[truncated: ${value.length} chars total]`,
    truncated: true,
  };
}

function getOrbitShippedHead() {
  try {
    const row = getQueueDb().prepare(`
      SELECT prompt_number
      FROM prompts
      WHERE project = 'orbit'
        AND status = 'completed'
        AND prompt_number IS NOT NULL
        AND TRIM(prompt_number) <> ''
      ORDER BY completed_at DESC, prompt_number DESC
      LIMIT 1
    `).get();
    return String(row?.prompt_number || 'unknown');
  } catch {
    return 'unknown';
  }
}

function attachOrbitBuildMetadata(result, projectSlug) {
  if (!(projectSlug == null || String(projectSlug).toLowerCase() === 'orbit')) return result;
  const payload = result && typeof result === 'object' && !Array.isArray(result)
    ? { ...result }
    : { content: [{ type: 'text', text: String(result ?? '') }] };
  payload._orbitBuild = {
    runningCommit: ORBIT_RUNNING_COMMIT,
    runningBuild: ORBIT_RUNNING_BUILD,
    shippedHead: getOrbitShippedHead(),
  };
  return payload;
}

async function _mcpFilesForCommit(projectRoot, hash) {
  try {
    const res = await runGitInWorker(projectRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', hash], { timeout: 5000 });
    return (res.stdout || '').trim().split(/\r?\n/).map(file => file.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

async function _mcpMarkSupersededIfRealCommit({ project, entry, projectRoot }) {
  const spawnTime = entry?.started_at ? new Date(entry.started_at).getTime() : null;
  if (!entry?.id || !Number.isFinite(spawnTime) || !projectRoot) return false;
  try {
    const res = await runGitInWorker(projectRoot, ['log', '-n200', '--no-merges', '--format=%h%x1f%cI%x1f%B%x1e'], { timeout: 8000 });
    if (res.status !== 0 || !res.stdout) return false;
    let realCommit = null;
    for (const rec of res.stdout.split('\x1e')) {
      const t = rec.replace(/^[\s\r\n]+/, '');
      if (!t.trim()) continue;
      const [hash = '', committedAt = ''] = t.split('\x1f');
      const committedMs = committedAt ? new Date(committedAt).getTime() : NaN;
      if (!hash.trim() || !Number.isFinite(committedMs) || committedMs < spawnTime - 60_000 || committedMs > Date.now()) continue;
      const files = await _mcpFilesForCommit(projectRoot, hash.trim());
      if (files.some(file => !String(file || '').includes('COMPLETION_LOG'))) {
        realCommit = { hash: hash.trim() };
        break;
      }
    }
    if (!realCommit?.hash) return false;
    const live = queueGetById(entry.id);
    if (!live || !['pending', 'pending_confirmation', 'pending_approval', 'pending_review', 'running', 'awaiting_input', 'needs_input', 'stuck', 'waiting'].includes(String(live.status || '').toLowerCase())) return false;
    const terminalReason = {
      state: 'SUPERSEDED',
      headline: 'Work shipped under a concurrent attempt',
      evidence: { source: 'mcp-concurrent-commit', commit: realCommit.hash },
    };
    const settled = queueSetVerdict(entry.id, 'superseded', {
      source: 'manual',
      verdictSource: 'manual',
      evidence: { writer: '_mcpMarkSupersededIfRealCommit', commit: realCommit.hash },
      terminalReason,
      correctionReason: live.verdict ? 'manual_override' : null,
      error: null,
      stderr: null,
    });
    if (settled?.changed) {
      log(`[mcp-cancel] ${project}: row=${entry.id} has real commit ${realCommit.hash} - marking superseded`);
      return true;
    }
  } catch {
    // Fail safe: preserve normal MCP cancel behavior if attribution cannot be checked.
  }
  return false;
}

export function mountMcpServer({
  app,
  config,
  pkg,
  ledgerService,
  // Closure-bound state (passed by reference):
  _qaRegistry,
  _internalServerToken,
  // Closure-bound functions:
  broadcastDeployEvent,
  spawnClaudeCode,
  getExecutionSlotStatus,
  activeCodeProcesses,
  killProcessTree,
  _kickOffMemtracePreflight,
  getSpawnEnv,
  getRemoteMcpDevBypassStatus,
  _getOnboardingUrls,
  _getMcpDiscoveryUrls,
  shouldEscalateLowPromptReview,
  _isPromptLabelTaken,
  _isPromptNumberTaken,
  _getTakenPromptLabels,
  _primeGitTagNumberCache,
  _findAvailablePromptSuffix,
  memtraceProxy,
  // Module-level / from auth middleware (passed via factory to avoid circular import):
  callSivants,
  callGeminiReview,
  callReviewFallback,
  _recordApiUsage,
  computePrimaryIsDeepSeek,
  parseComplexityLevel,
  getLocalNodeName,
  isLocalhost,
  // createApp-scoped helpers (cannot be imported; passed via factory):
  enrichWithColor,
  getProjectColor,
  applyPromptNumberToContent,
  detectClaudeFailure,
  runOauthDebugTest,
  // Late-init getter (set in startOrbit preflight):
  getClaudePath,
  // Late-init getter for the OAuth signing secret (set by loadCachedOauthSecretOnce in server.js):
  getCachedOauthSecret,
  // Module-level helpers in server.js (passed via factory to avoid circular import):
  normalizePromptReviewSettings,
  promptReviewTierForComplexity,
  LOW_PROMPT_REVIEW_ESCALATION_NOTE,
  // Closure-bound helper inside createApp:
  getNextPromptNumber,
  executeShellExec,
  getSecret = defaultGetSecret,
  loadVault = defaultLoadVault,
  setQueuePauseState,
  injectPromptAmendment,
  placeQueuedDependencyRow = null,
  deployFns = {},
  notifyFns = {},
  requireDestructiveOpApproval,
  uiActionQueue,
  // Called only after an external client successfully initializes a new MCP
  // session. The parent owns onboarding persistence and UI broadcasts.
  onExternalMcpSession,
  // Mounted Security routes object ({ getService, getStore, getProjects, readiness }).
  getSecurityMode = () => null,
  // #7593 — restarts Image Studio's Orbit-owned backend. Provided by server.js,
  // which owns the Electron-main handoff and the local fallback.
  restartImageStudio = null,
  // #8512 — read-only app views (settings, Needs You, daily summary, usage).
  // Provided by server.js; see src/mcp-tools/app-read.js.
  appReadSources = {},
  // #8582 — the agent work queue (orbit_agent_work_list / _complete).
  // Provided by server.js; see src/mcp-tools/agent-work.js.
  agentWorkSources = {},
  // Orbit Dispatch remote build bridge returned by mountReleaseRoutes.
  releaseDispatch = null,
  // #8585 — the local tool-call record (src/agent-scorecard/record.js). Tests
  // may inject one; otherwise it writes to Orbit's queue database.
  toolCallRecorder = null,
}) {
  void initializeOrbitRunningBuild();
  const _toolCallRecorder = toolCallRecorder || createToolCallRecorder({
    getDb: getQueueDb,
    projectSettings: (slug) => config.projects?.[slug]?.settings || null,
    log,
  });

  // ── #7611 — allowed roots for the workspace file tools ───────────────────
  // Two call sites used to build their own copy of this rule. They now call
  // these two functions, so a read widening cannot reach a write tool and the
  // two read tools cannot disagree. Read roots add the shared workspace parent
  // of two or more registered projects and the operator's Settings list;
  // write/delete roots are exactly the registered projects plus the canonical
  // global context directory, as before.
  const mcpReadAllowedRoots = () => resolveReadAllowedRoots({
    orbitDir,
    sandboxDir: join(homedir(), '.orbit-sandbox'),
    projects: config?.projects,
    extraFolders: config?.settings?.[MCP_READ_EXTRA_FOLDERS_KEY],
  });
  const mcpWriteAllowedRoots = () => resolveWriteAllowedRoots({
    orbitDir,
    projects: config?.projects,
  });

  function containingGitRoot(filePath) {
    let current = dirname(resolve(filePath));
    while (true) {
      if (existsSync(join(current, '.git'))) return current;
      const parent = dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }

  // ==========================================================================
  // MCP Streamable HTTP — mounted at /mcp
  // ==========================================================================

  // ── MCP server — fresh instance per request ──────────────────────────────
  // createMcpServer() is called once per POST request so that ListTools and
  // CallTool always execute on the same server/transport lifecycle. This
  // prevents the SDK's internal routing from misfiring when a shared Server
  // instance is reconnected to different transports across requests.
  //
  // buildRegisteredTools() runs once at startup; the result is reused.
  // sessions Map: sessionId → { lastUsed: timestamp, clientInfo?: { name, version }, geminiSanitized?: boolean }
  // ─────────────────────────────────────────────────────────────────────────

  const sessions = new Map();
  // #8566 — approval questions sent to the caller's own window (elicitation).
  const clientApprovalBroker = createClientApprovalBroker({ log });
  // #8570 — what each client said at initialize, so a session re-admitted
  // after a restart still knows its client and whether it can show a form.
  const mcpClientSessionStore = createMcpClientSessionStore({
    path: process.env.ORBIT_MCP_CLIENT_SESSIONS_PATH || join(orbitDir, 'mcp-client-sessions.json'),
    log,
  });
  // Transport session -> note agent id, so an agent that called
  // orbit_agent_identify need not repeat as_agent on every call in the same
  // connection. A reconnect gets a new transport id; the agent then passes
  // as_agent (or agent_id to orbit_agent_identify) explicitly.
  const noteAgentByTransportSession = new Map();
  const verifiedSwarmSessions = new Map();
  function withNoteAgent(args, mcpSessionId) {
    if (args?.as_agent || !mcpSessionId || mcpSessionId === 'local') return args;
    const agentId = noteAgentByTransportSession.get(mcpSessionId);
    return agentId ? { ...args, as_agent: agentId } : args;
  }
  // Working sessions (#7179a) are deliberately NOT keyed by transport session
  // id. An external client reconnects under a fresh transport id many times
  // during one task; keying provisioning by that id created a new worktree per
  // reconnect and answered every call with a provisioning instruction instead
  // of its result. Identity is an explicit Orbit-issued handle bound to the
  // authenticated caller, an explicit task scope, and a project, persisted so a
  // valid handle survives an Orbit restart.
  const mcpWorkingSessions = createMcpWorkingSessionRegistry({
    storePath: mcpWorkingSessionsPath,
    log,
  });
  const vaultExecDelegations = createVaultExecDelegationStore();
  const mcpSessionToolCalls = createMcpSessionToolCallBarrier();
  const activeMcpSseSessionCounts = new Map();
  const activeMcpSseSessionAdmissions = new Map();
  const mcpSessionEvictionFence = createMcpSessionEvictionFence();
  const pendingMcpSessionWorktreeCleanup = [];
  const pendingMcpSessionWorktreeCleanupTokens = new Map();
  const queuedMcpSessionWorktreeCleanupIds = new Set();
  let mcpSessionWorktreeCleanupRunning = false;

  function retainMcpSseSession(sessionId) {
    const id = String(sessionId || '').trim();
    if (!id) return () => {};
    const admission = mcpSessionEvictionFence.markLive(id);
    activeMcpSseSessionAdmissions.set(id, admission);
    activeMcpSseSessionCounts.set(id, (activeMcpSseSessionCounts.get(id) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (activeMcpSseSessionCounts.get(id) || 1) - 1;
      if (remaining > 0) {
        activeMcpSseSessionCounts.set(id, remaining);
        return;
      }
      activeMcpSseSessionCounts.delete(id);
      const finalAdmission = activeMcpSseSessionAdmissions.get(id);
      activeMcpSseSessionAdmissions.delete(id);
      if (finalAdmission && !sessions.has(id)) finalAdmission.release();
    };
  }

  function currentMcpToolCallSessionIds() {
    return mcpSessionToolCalls.activeSessionIds();
  }

  function currentMcpSseSessionIds() {
    return new Set(activeMcpSseSessionCounts.keys());
  }

  function enqueueMcpSessionWorktreeCleanup(tokens) {
    for (const token of tokens || []) {
      const id = String(token?.sessionId || '').trim();
      if (!id) continue;
      // Keep only the newest eviction generation for an id. If cleanup is
      // already in flight, its finally block requeues this replacement token.
      pendingMcpSessionWorktreeCleanupTokens.set(id, token);
      if (queuedMcpSessionWorktreeCleanupIds.has(id)) continue;
      queuedMcpSessionWorktreeCleanupIds.add(id);
      pendingMcpSessionWorktreeCleanup.push(id);
    }
    if (mcpSessionWorktreeCleanupRunning || pendingMcpSessionWorktreeCleanup.length === 0) return;
    mcpSessionWorktreeCleanupRunning = true;
    setImmediate(async () => {
      try {
        while (pendingMcpSessionWorktreeCleanup.length > 0) {
          const id = pendingMcpSessionWorktreeCleanup.shift();
          const token = pendingMcpSessionWorktreeCleanupTokens.get(id);
          const cleanupLease = mcpSessionEvictionFence.beginCleanup(token);
          try {
            const cleanupStillSafe = () => cleanupLease?.isCurrent?.() === true
              && (cleanupLease.isDestructive() || isMcpSessionCleanupSafe({
                sessionId: id,
                sessions,
                busySessionIds: currentMcpToolCallSessionIds(),
                connectedSessionIds: currentMcpSseSessionIds(),
              }));
            if (!cleanupLease || !cleanupStillSafe()) {
              log(`[MCP] reaped session worktree cleanup skipped after re-admission: session=${id}`);
            } else {
              const results = await endAllSessionWorktrees({
                sessionId: id,
                shouldContinue: cleanupStillSafe,
                enterDestructive: () => cleanupStillSafe() && cleanupLease.enterDestructive(),
              });
              for (const result of results) {
                if (!result.ok) log(`[MCP] reaped session worktree retained: session=${id} path=${result.worktreePath || 'unknown'} reason=${result.reason}`);
              }
            }
          } catch (error) {
            log(`[MCP] reaped session worktree cleanup failed: session=${id} error=${error?.message || error}`);
          } finally {
            cleanupLease?.finish?.();
            if (pendingMcpSessionWorktreeCleanupTokens.get(id) === token) {
              pendingMcpSessionWorktreeCleanupTokens.delete(id);
              queuedMcpSessionWorktreeCleanupIds.delete(id);
            } else {
              // A newer eviction arrived while this generation was in flight.
              pendingMcpSessionWorktreeCleanup.push(id);
            }
          }
          // Never release a large stale-session backlog as one event-loop turn.
          await new Promise(resolveImmediate => setImmediate(resolveImmediate));
        }
      } finally {
        mcpSessionWorktreeCleanupRunning = false;
        if (pendingMcpSessionWorktreeCleanup.length > 0) enqueueMcpSessionWorktreeCleanup([]);
      }
    });
  }

  function beginMcpToolCall(sessionId) {
    return mcpSessionToolCalls.begin(sessionId);
  }

  const MCP_RECENT_CLIENT_WINDOW_MS = 5 * 60_000;
  const getMcpActivitySnapshot = () => {
    const now = Date.now();
    let recentClientSessions = 0;
    for (const session of sessions.values()) {
      if (Number.isFinite(session?.lastUsed) && (now - session.lastUsed) <= MCP_RECENT_CLIENT_WINDOW_MS) {
        recentClientSessions += 1;
      }
    }
    return {
      activeToolCalls: mcpSessionToolCalls.activeCount(),
      activeToolCallSessions: mcpSessionToolCalls.activeSessionIds().size,
      activeSseSessions: activeMcpSseSessionCounts.size,
      recentClientSessions,
      recentClientWindowMs: MCP_RECENT_CLIENT_WINDOW_MS,
      trackedSessions: sessions.size,
      trackedSessionLimit: MCP_SESSION_MAX_TRACKED,
      trackedSessionGenerations: mcpSessionEvictionFence.trackedGenerationCount(),
      pendingSessionCleanup: pendingMcpSessionWorktreeCleanup.length,
    };
  };

  // Sessions are otherwise removed only by an explicit client DELETE, so any client that
  // vanishes without one leaks its entry forever. Observed: 60 tracked, 4 used in the
  // last five minutes. The POST handler re-admits unknown ids ("stale→re-admit"), so a
  // client returning after eviction reconnects rather than failing.
  function reapIdleMcpSessions(now = Date.now(), protectedSessionIds = []) {
    const busySessionIds = currentMcpToolCallSessionIds();
    for (const id of protectedSessionIds || []) busySessionIds.add(id);
    const expired = selectMcpSessionsForReaping({
      sessions,
      busySessionIds,
      connectedSessionIds: currentMcpSseSessionIds(),
      now,
    });
    const cleanupTokens = expired
      .map(id => mcpSessionEvictionFence.captureEviction(id))
      .filter(Boolean);
    for (const id of expired) {
      sessions.delete(id);
    }
    enqueueMcpSessionWorktreeCleanup(cleanupTokens);
    if (expired.length) {
      const snapshot = getMcpActivitySnapshot();
      console.log(`[mcp] Reaped ${expired.length} idle session(s) (${sessions.size} active, ${snapshot.recentClientSessions} used in the last 5m)`);
      log(`[MCP] Reaped ${expired.length} stale/overflow session(s); ${sessions.size}/${MCP_SESSION_MAX_TRACKED} remain (idle TTL ${MCP_SESSION_IDLE_TTL_MS}ms)`);
    }
    return expired.length;
  }

  const _mcpSessionSweepTimer = setInterval(() => {
    try { reapIdleMcpSessions(); }
    catch (err) { log(`[MCP] session sweep failed: ${err?.message || err}`); }
  }, MCP_SESSION_SWEEP_INTERVAL_MS);
  _mcpSessionSweepTimer.unref?.();

  function applyNodeRoutingSchema(toolDefs) {
    for (const tool of toolDefs) {
      if (!CATEGORY_B_NODE_TOOL_NAMES.has(tool.name)) continue;
      if (!tool.inputSchema || typeof tool.inputSchema !== 'object') continue;
      if (!tool.inputSchema.properties || typeof tool.inputSchema.properties !== 'object') {
        tool.inputSchema.properties = {};
      }
      tool.inputSchema.properties.node = { ...NODE_PARAM_SCHEMA };
      if (!Array.isArray(tool.inputSchema.required)) tool.inputSchema.required = [];
      tool.inputSchema.required = tool.inputSchema.required.filter((field) => field !== 'node');
      if (typeof tool.description === 'string' && !tool.description.includes(NODE_ROUTING_DESCRIPTION.trim())) {
        tool.description += NODE_ROUTING_DESCRIPTION;
      }
    }
    return toolDefs;
  }

  function getLocalNodeLabel() {
    if (process.env.SIVANTS_NODE_LABEL && String(process.env.SIVANTS_NODE_LABEL).trim()) {
      return String(process.env.SIVANTS_NODE_LABEL).trim();
    }
    try {
      const label = getSecret(NODE_LABEL_VAULT_KEY);
      if (label && String(label).trim()) return String(label).trim();
    } catch {
      /* vault unavailable: fall back to node ID only */
    }
    return null;
  }
  function getLocalNodeRosterEntry() {
    const rawNodeId = process.env.SIVANTS_NODE_ID || getSivantsNodeId();
    const rawNodeLabel = getLocalNodeLabel() || rawNodeId;
    const normalized = normalizeNodeRoster([{ node_id: rawNodeId, node_label: rawNodeLabel }], {
      resolveVaultReference: getSecret,
      fallbackHostname: hostname(),
    })[0];
    const identity = buildReadableNodeIdentity({
      nodeId: normalized.node_id,
      nodeLabel: normalized.node_label,
      platform: process.platform,
    });
    return {
      ...normalized,
      node_id: identity.nodeId,
      node_id_prefix: identity.nodeIdPrefix,
      node_label: identity.nodeLabel,
      platform: identity.platform,
    };
  }

  function getLocalActingNode() {
    const node = getLocalNodeRosterEntry();
    return buildReadableNodeIdentity({
      nodeId: node.node_id,
      nodeLabel: node.node_label,
      platform: node.platform,
    });
  }

  function getWorkingSessionNode() {
    try {
      const node = getLocalNodeRosterEntry();
      return { nodeId: node.node_id, nodeLabel: node.node_label, platform: node.platform };
    } catch {
      const fallback = String(getLocalNodeName?.() || hostname());
      return { nodeId: fallback, nodeLabel: fallback, platform: process.platform };
    }
  }

  function prepareEndpointIdentityResponse(name, handlerResult, args = {}, originContext = {}, forcePluginEnvelope = false) {
    if (!handlerResult || !Array.isArray(handlerResult.content)) return handlerResult;
    let prepared = handlerResult;
    const carriesActingNode = shouldAttachMcpActingNode(name) || forcePluginEnvelope;
    if (carriesActingNode) {
      let actingNode;
      try {
        actingNode = getLocalActingNode();
      } catch (error) {
        // Record, do not block: provenance is an annotation. The pre-push gate
        // enforces envelope coverage; identity resolution can never turn a
        // successful write into a runtime outage.
        log(`[mcp] acting-node identity resolution failed for ${name}; write result will carry an incomplete envelope: ${error?.message || error}`);
        actingNode = { platform: process.platform };
      }
      if (!actingNode?.nodeId || !actingNode?.nodeLabel) {
        log(`[mcp] acting-node identity incomplete for ${name}; write was not blocked`);
      }
      prepared = attachMcpActingNodeEnvelope(name, prepared, actingNode, {
        requestedNode: args?.node ?? originContext?.requestedNode,
        force: forcePluginEnvelope,
      });
    }
    if (carriesActingNode || ['orbit_list_nodes', 'orbit_note_list'].includes(name)) {
      prepared = { ...prepared, vaultRedactionExemptServices: NODE_IDENTITY_VAULT_SERVICES };
    }
    return prepared;
  }

  function validateIndividualMcpNodeParam(name, args, originContext) {
    if (!CATEGORY_B_NODE_TOOL_NAMES.has(name) || !args || !Object.prototype.hasOwnProperty.call(args, 'node')) {
      return null;
    }
    // Relay routing has already selected and authenticated the executing node.
    // Keep the caller's requested value for mismatch reporting, but never let
    // that request override or veto the server-derived acting-node identity.
    if (originContext?.origin === 'relay') return null;
    if (typeof args.node !== 'string') {
      throw new McpError(ErrorCode.InvalidParams, '"node" parameter must be a string when provided.');
    }
    const requestedNode = args.node;
    const localNode = getLocalNodeRosterEntry();
    const localNodeId = localNode.node_id;
    const localNodeLabel = localNode.node_label;
    if (requestedNode && requestedNode !== localNodeId && requestedNode !== localNodeLabel) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            error: 'NODE_ROUTING_NOT_AVAILABLE',
            message: 'This Individual MCP endpoint only serves this machine. Use the Node MCP endpoint (node.orbit.sivants.com/mcp-v2) to route to other nodes.',
            local_node_id: localNodeId,
            requested_node: requestedNode,
          }, null, 2),
        }],
        isError: true,
      };
    }
    return null;
  }

  // Track active SSE connections for orbit_decompose heartbeat
  // Map: sessionId → { res, lastWriteAt }
  const mcpSseClients = new Map();
  const mcpSseHeartbeatTimer = setInterval(() => {
    const now = Date.now();
    for (const [sid, client] of mcpSseClients) {
      const session = sessions.get(sid);
      const sessionActive = session && (now - session.lastUsed) < 60_000;
      const noRecentWrite = (now - client.lastWriteAt) >= 30_000;
      if (sessionActive && noRecentWrite && !client.res.writableEnded) {
        client.res.write(': heartbeat\n\n');
        client.lastWriteAt = now;
      }
    }
  }, 30_000);
  mcpSseHeartbeatTimer.unref?.();

  // ── Gemini MCP Schema Sanitization ──
  const GEMINI_TOOL_NAME_RE = /^[a-zA-Z0-9_.:-]{1,64}$/;

  /**
   * Recursively sanitizes a JSON schema for Gemini's strict OpenAPI parser.
   * Strips properties: additionalProperties, $schema, $ref (inlines), default, title, pattern, examples, format
   */
  function sanitizeSchemaForGemini(schema, root, path = [], seen = new Set()) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
      return { schema, stripped: [] };
    }

    const allStripped = new Set();
    const rootSchema = root || schema;

    // 1. Handle $ref (Gemini requires flattened inline definitions)
    if (schema.$ref && typeof schema.$ref === 'string') {
      const refPath = schema.$ref;
      if (seen.has(refPath)) {
        // Recursive reference — strip the whole property per requirements
        return { schema: undefined, stripped: ['$ref'] };
      }

      if (refPath.startsWith('#/')) {
        const parts = refPath.split('/').slice(1);
        let target = rootSchema;
        for (const part of parts) {
          target = target?.[part];
        }

        if (target && typeof target === 'object') {
          const newSeen = new Set(seen);
          newSeen.add(refPath);
          // Deep clone before inlining to avoid mutating the source
          const clonedTarget = JSON.parse(JSON.stringify(target));
          const { schema: inlined, stripped } = sanitizeSchemaForGemini(clonedTarget, rootSchema, path, newSeen);
          
          const combinedStripped = new Set(stripped);
          combinedStripped.add('$ref');
          return { schema: inlined, stripped: Array.from(combinedStripped) };
        }
      }
      
      // Unresolvable or external ref — strip it
      return { schema: undefined, stripped: ['$ref'] };
    }

    // 2. Strip forbidden properties
    const forbidden = ['additionalProperties', '$schema', 'default', 'title', 'pattern', 'examples', 'format'];
    for (const key of forbidden) {
      if (key in schema) {
        delete schema[key];
        allStripped.add(key);
      }
    }

    // 3. Recurse into nested structures
    if (schema.properties && typeof schema.properties === 'object') {
      for (const key in schema.properties) {
        const { schema: sanitized, stripped } = sanitizeSchemaForGemini(schema.properties[key], rootSchema, [...path, key], seen);
        if (sanitized === undefined) {
          delete schema.properties[key];
        } else {
          schema.properties[key] = sanitized;
        }
        stripped.forEach(s => allStripped.add(s));
      }
    }

    if (schema.items && typeof schema.items === 'object') {
      const { schema: sanitized, stripped } = sanitizeSchemaForGemini(schema.items, rootSchema, [...path, 'items'], seen);
      if (sanitized === undefined) {
        delete schema.items;
      } else {
        schema.items = sanitized;
      }
      stripped.forEach(s => allStripped.add(s));
    }

    ['oneOf', 'anyOf', 'allOf'].forEach(key => {
      if (Array.isArray(schema[key])) {
        const newArr = [];
        schema[key].forEach((item, i) => {
          const { schema: sanitized, stripped } = sanitizeSchemaForGemini(item, rootSchema, [...path, key, i], seen);
          if (sanitized !== undefined) newArr.push(sanitized);
          stripped.forEach(s => allStripped.add(s));
        });
        if (newArr.length > 0) {
          schema[key] = newArr;
        } else {
          delete schema[key];
        }
      }
    });

    return { schema, stripped: Array.from(allStripped) };
  }

  function sanitizeToolsForGemini(tools, sessionId, clientName, clientVersion, doLog) {
    const sanitizedTools = [];
    const allStrippedFields = new Set();
    let skippedCount = 0;

    for (const tool of tools) {
      // 1. Truncate name to 64 chars
      let name = tool.name;
      if (name.length > 64) {
        name = name.slice(0, 64);
      }

      // 2. Validate name
      if (!GEMINI_TOOL_NAME_RE.test(name)) {
        if (doLog) console.warn(`[MCP Sanitize] Skipping tool "${tool.name}" for Gemini: invalid name format after truncation`);
        skippedCount++;
        continue;
      }

      // Deep clone the whole tool
      const newTool = JSON.parse(JSON.stringify(tool));
      newTool.name = name;

      // 3. Sanitize inputSchema
      const { schema, stripped } = sanitizeSchemaForGemini(newTool.inputSchema);
      newTool.inputSchema = schema;
      stripped.forEach(f => allStrippedFields.add(f));

      sanitizedTools.push(newTool);
    }

    if (doLog) {
      console.log(`[MCP Sanitize] Gemini client detected: ${clientName} v${clientVersion} (session ${sessionId})`);
      console.log(`[MCP Sanitize] Sanitized ${sanitizedTools.length} tools for Gemini compatibility`);
      if (allStrippedFields.size > 0) {
        console.log(`[MCP Sanitize] Stripped fields: ${Array.from(allStrippedFields).join(', ')}`);
        log(`[MCP Sanitize] Gemini session ${sessionId}: stripped ${Array.from(allStrippedFields).join(', ')}`);
      }
      if (skippedCount > 0) {
        console.log(`[MCP Sanitize] Skipped ${skippedCount} tools due to invalid tool names`);
      }
    }

    return sanitizedTools;
  }

  function buildRegisteredTools() {
    const findingsAddContract = findingsAddToolContract();
    const rawToolDefs = [
        {
          name: 'orbit_findings_add',
          ...findingsAddContract,
        },
        {
          name: 'orbit_findings_search',
          description: 'Search the authenticated project’s findings lexically across assertion, detail, and evidence paths. Archived, stale, and retired findings are excluded unless explicitly requested. When Claude Code or Codex sessions Orbit did not run mention the same terms (recorded by orbit_watch_sessions_scan), they are returned beside the findings as `sessions` with their dates and session ids.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Optional compatibility field; must match the authenticated session project.' },
              run_id: { type: 'number', description: 'Optional queue row ID for the run performing this search. Supply it so pilot usage is attributed to this run and runner.' },
              query: { type: 'string' },
              paths: { type: 'array', items: { type: 'string' } },
              scope: { type: 'string' },
              status: { type: 'string', enum: ['lead', 'confirmed', 'stale', 'retired'] },
              include_archived: { type: 'boolean', default: false, description: 'Include usage-decayed archived findings; default false.' },
              limit: { type: 'number', minimum: 1, maximum: 25, description: 'Default 10; maximum 25.' },
            },
            required: ['query'],
          },
        },
        {
          name: 'orbit_findings_mark',
          description: 'Record a citation or retire/stale a finding in the authenticated project. Confirmed status cannot be set by this tool.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Optional compatibility field; must match the authenticated session project.' },
              id: { type: 'string' },
              action: { type: 'string', enum: ['cited', 'stale', 'retired'] },
              reason: { type: 'string', description: 'Required for stale and retired.' },
              run_id: { type: 'number', description: 'Queue row ID recording this action.' },
            },
            required: ['id', 'action', 'run_id'],
          },
        },
        {
          name: 'orbit_decision_supersede',
          description: 'Mark one of the authenticated project’s recorded decisions (findings added with decision: true) as superseded by another active decision. A reason is required. Raises a confirmation card on the Orbit dashboard; nothing changes until the operator approves. A superseded decision is still returned by decision reads, marked with its replacement and date, and is never treated as current.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Optional compatibility field; must match the authenticated session project.' },
              id: { type: 'string', description: 'Id of the active decision being superseded.' },
              replaced_by: { type: 'string', description: 'Id of the active decision that replaces it. Record it first with orbit_findings_add and decision: true.' },
              reason: { type: 'string', description: 'Why the decision changed. Required; at most 500 characters.' },
            },
            required: ['id', 'replaced_by', 'reason'],
          },
        },
        {
          name: 'orbit_plan_check',
          description: 'Check a plan against the authenticated project’s active recorded decisions before carrying it out. Send the plan as text; Orbit returns the active decisions it conflicts with, each with its source and date, plus related decisions that share its topic without contradicting it. Matching is deterministic first: what the plan adds or removes, and the files it names, compared with what each decision requires or rules out. A model reviews the same decisions only when the person has AI access; the reply’s method field says which path was used. Superseded decisions never count as conflicts.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Optional compatibility field; must match the authenticated session project.' },
              plan: { type: 'string', description: 'The plan, as text. At most 20000 characters.' },
              paths: { type: 'array', items: { type: 'string' }, description: 'Optional files the plan touches; paths written in the plan are found automatically.' },
              use_model: { type: 'boolean', description: 'Default true. Set false to keep to the deterministic check. A model is never used without AI access.' },
            },
            required: ['plan'],
          },
        },
        {
          name: 'orbit_machine_health',
          description: 'Read-only machine health from PerfWidget: what is slowing or hammering my machine, what is using my RAM/CPU, why is my PC slow, or what happened in the last hour. Shows app-level culprits, CPU/RAM/swap/GPU/disk pressure, single-core saturation, throttling and temperatures. Optional history_minutes returns the historical digest (60 for the last hour). Fed by Orbit’s managed PerfWidget sampler (or the desktop widget) on Windows, macOS and Linux; when no feed is live it reports the sampler status and reason without errors. Live reads never launch a process; history alone runs the trusted PerfWidget executable, preferring the hash-verified managed sampler.',
          inputSchema: {
            type: 'object',
            properties: {
              history_minutes: { type: 'number', description: 'Optional history window in minutes, clamped to 1–10080. Use 60 for the last hour.' },
            },
            required: [],
          },
        },
        // #8622 — shared compute between your own nodes.
        ...COMPUTE_TOOL_DEFINITIONS,
        // Orbit Dispatch remote build tools (wraps src/routes/release.js).
        ...DISPATCH_TOOL_DEFINITIONS,
        {
          name: 'orbit_skills_list',
          description: 'List skills from ~/.orbit/skills with their descriptions, SKILL.md paths, and sync status in each local agent CLI. Includes unmanaged collisions and managed conflicts, including those whose source has been deleted. Read-only.',
          inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
        },
        {
          name: 'orbit_setup_status',
          description: 'Read-only setup check for this computer (same check as `orbit doctor`): Orbit server and version, local MCP token and endpoint, whether Claude Code, Codex and Gemini are installed and have an Orbit MCP entry pointing at this server, registered projects and whether their folders exist and are git repos, Memtrace, and Sivants sign-in (informational; no account is needed). Returns checks as {id, label, status: ok|missing|warn|info|unknown, detail, fix}. Never writes config, never signs in, never starts anything.',
          inputSchema: {
            type: 'object',
            properties: {
              include_projects: { type: 'boolean', description: 'List the folder state of every registered project on the project-paths check, paged with offset/limit. Default false: OK projects are counted and only the ones that need attention are listed.' },
              offset: { type: 'number', minimum: 0, description: 'With include_projects: projects to skip. Default 0.' },
              limit: { type: 'number', minimum: 1, maximum: 100, description: 'With include_projects: projects per reply (default 40, max 100).' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_settings_get',
          description: 'Read-only: Orbit\'s global settings as the Settings screen reads them, plus the configured model tiers. Every secret, token, key, password and credential-looking value is replaced by a presence boolean ({redacted: true, present: true|false}). Harness sign-in status is not included because reading it probes the agent CLIs. Operator sessions only. Never writes or migrates settings. When the whole read does not fit one reply, the default is an overview (view "overview") and section reads the rest.',
          inputSchema: {
            type: 'object',
            properties: {
              section: { type: 'string', description: 'Optional: read one settings section (or one value) in full, still redacted and capped, e.g. "projects", or a dotted path such as "projects.orbit". "modelTiers" (or "modelTiers.<key>") reads the model tiers. Without it, a settings read too large for one reply returns an overview: small values, plus the name and size of each section.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_needs_you_list',
          description: 'Read-only: the Needs You list (decisions Orbit cannot resolve without a person) and its summary count, as the app\'s Needs You view builds them. Project-scoped sessions see only their own project\'s items. Listing only: it offers no dismiss, retry or repair, and records no alarms.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Optional project slug to filter to. A project-scoped session is always limited to its own project.' },
              summary_only: { type: 'boolean', description: 'Return only the summary (count and coverage), not the items. Default false.' },
              offset: { type: 'number', minimum: 0, description: 'Items to skip (paging). When a list is too large for one reply, leftOut names the offset that reads the rest. Default 0.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_daily_summary',
          description: 'Read-only: the Daily Summary numbers (shipped and failed prompts per project, totals, highs, milestone candidates) for the current day, last 24 hours or last 7 days, from the cached aggregate or the completion projection. Scope "fleet" (default, all nodes) or "local" (this machine\'s queue). The narrative needs a model call, so it is never generated here: an already generated narrative from the last 30 minutes is returned, otherwise narrative.status is "not_generated". Past calendar dates are not stored and cannot be read. Per-project rows are compact and paged (limit/offset); the quota snapshot is left out (use orbit_usage_quota); anything left out is listed in leftOut with the argument that reads it.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Optional project slug (e.g. "orbit") to filter the per-project rows to; matched against the slug of each row, or its name case-insensitively. A project-scoped session is always limited to its own project.' },
              window: { type: 'string', enum: ['day', '24h', '7d'], description: 'Summary window. Default "day" (the local calendar day).' },
              scope: { type: 'string', enum: ['fleet', 'local'], description: 'Default "fleet".' },
              limit: { type: 'number', minimum: 1, maximum: 100, description: 'Project rows per reply (default 20, max 100; fewer when rows are large). Rows are sorted by shipped count; summary.projectRows gives total and offset.' },
              offset: { type: 'number', minimum: 0, description: 'Project rows to skip (paging). Default 0.' },
              include_charts: { type: 'boolean', description: 'Include the sparkline and hourly arrays of each row. Default false (rows are compact; colours are never sent).' },
              milestone_limit: { type: 'number', minimum: 1, maximum: 50, description: 'Milestone candidates per reply (default 10, max 50).' },
              milestone_offset: { type: 'number', minimum: 0, description: 'Milestone candidates to skip (paging). Default 0.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_usage_quota',
          description: 'Read-only: plan usage and quota (Claude, Codex, Gemini/agy, Grok and other providers) as the DevTools quota drawer shows it, from values Orbit already holds in memory; it does not re-probe any provider, so values can be as old as their lastUpdated field. Also returns Orbit\'s recorded API usage summary when DevTools mode is on (the same gate as the app). By default the reply is a compact summary; use detail for the full quota or the API usage breakdown. Operator sessions only.',
          inputSchema: {
            type: 'object',
            properties: {
              range: { type: 'string', enum: ['1h'], description: 'Set to "1h" for the last hour of API usage instead of days.' },
              days: { type: 'number', minimum: 1, maximum: 30, description: 'API usage window in days (default 7).' },
              provider: { type: 'string', enum: ['gemini', 'anthropic', 'openai', 'deepseek'], description: 'Optional API usage provider filter.' },
              source: { type: 'string', enum: ['background', 'byok'], description: 'Optional API usage source filter.' },
              detail: { type: 'string', enum: ['summary', 'quota', 'api_usage'], description: 'Default "summary": a compact per-provider quota summary plus the API usage totals; heavy members are named in leftOut. "quota" returns the full quota (one provider with quota_provider). "api_usage" returns the detailed API usage breakdown (per call type, per provider, daily). Every view is capped to fit the reply and states what it left out.' },
              quota_provider: { type: 'string', description: 'With detail "quota": the one provider entry to return in full, e.g. "claude", "codex", "antigravity".' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_agent_sessions_list',
          description: 'Read-only: the live Sessions held by this Orbit process, as the Sessions workspace rail lists them: session id, project, agent (harness) id and label, process state, liveness, turn state, started and last-activity times, and pending permission asks. Newest activity first. Project-scoped sessions see only their own project. No transcript, and no saved history of ended Sessions (that needs the encrypted history store and other nodes).',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Optional project id to filter to. A project-scoped session is always limited to its own project.' },
              state: { type: 'string', enum: ['all', 'running', 'ended'], description: 'Default "all".' },
              limit: { type: 'number', minimum: 1, maximum: 50, description: 'Maximum sessions to return (default 20, max 50).' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_agent_session_get',
          description: 'Read-only: one live Session\'s summary and metadata (project, agent, process and turn state, workspace path, base commit and branch, viewers, input lease, pending asks, linked queue rows) and its latest one-line agent status (at most 300 characters). Never returns a transcript.',
          inputSchema: {
            type: 'object',
            properties: {
              session_id: { type: 'string', description: 'The Session id from orbit_agent_sessions_list.' },
              project: { type: 'string', description: 'Optional project id; a project-scoped session is always limited to its own project.' },
            },
            required: ['session_id'],
          },
        },
        {
          name: 'orbit_coordinator_plans_list',
          description: 'Read-only: Coordinator plans (multi-step decompositions) with their status, project, title, integration branch and times, newest update first, as the Coordinator view lists them. Project-scoped sessions see only their own project. Never approves, retries, cancels or merges.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Optional project slug to filter to.' },
              status: { type: 'array', items: { type: 'string' }, description: 'Optional coordinator statuses to include (e.g. ["executing","pending_gate2"]). Default: every status the Coordinator view shows.' },
              limit: { type: 'number', minimum: 1, maximum: 50, description: 'Maximum plans to return (default 20, max 50).' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_coordinator_plan_get',
          description: 'Read-only: one Coordinator plan with its steps (subtasks): each step\'s phase, status, dependencies, queue row, commit, QA status, retry count, error and file conflicts, plus the plan\'s parent state, status counts and cost projection. Prompt text is left out unless include_prompts is true (then a 400-character excerpt per step).',
          inputSchema: {
            type: 'object',
            properties: {
              id: { type: 'number', description: 'Coordinator id from orbit_coordinator_plans_list.' },
              include_prompts: { type: 'boolean', description: 'Include a short excerpt of each step\'s prompt. Default false.' },
              limit: { type: 'number', minimum: 1, maximum: 50, description: 'Maximum steps to return (default and max 50).' },
            },
            required: ['id'],
          },
        },
        {
          name: 'orbit_run_diary_read',
          description: 'Read-only: a project\'s Run Diary. Without `file`, lists the diary\'s runs (run id, file, status, created and updated times), newest first. With `file` (or for a single-file diary), returns that run\'s readable text, bounded (default the last 3,000 characters, max 6,000), plus its most recent feedback notes. Never writes feedback, metadata or shares.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug. Required for operator sessions; a project-scoped session is always limited to its own project.' },
              file: { type: 'string', description: 'A run\'s `file` value from the run list.' },
              limit: { type: 'number', minimum: 1, maximum: 50, description: 'Maximum runs to list (default 20, max 50).' },
              max_chars: { type: 'number', minimum: 1, maximum: 6000, description: 'Maximum diary text characters (default 3000, max 6000).' },
              from: { type: 'string', enum: ['end', 'start'], description: 'Which end of a long diary to keep. Default "end" (the latest entries).' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_version_status',
          description: 'Read-only: the Orbit version this process is running, the newest version known to be available, whether that availability is trustworthy (and why not), the startup git state, the runtime environment and the auto-update setting. Uses only state Orbit already holds: it never starts an update check, fetch or git read, so availability can be "not_checked_yet". The desktop auto-updater\'s download state is not included.',
          inputSchema: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
        // #8518 — third batch of read-only app views; see src/mcp-tools/app-read-history.js.
        {
          name: 'orbit_sweep_runs_list',
          description: 'Read-only: the Sweep convergence runs Orbit recorded, newest first: project, target, status, reason, iteration count, final verdict reference and whether the run is waiting for a person to merge (the dashboard\'s Sweep convergence alert). Never starts a Sweep. The Sweep viewer\'s own screenshots and findings live in the separate Sweep service and are not read. Project-scoped sessions see only their own project.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Optional project slug. A project-scoped session is always limited to its own project.' },
              status: { type: 'string', description: 'Optional exact run status to filter to.' },
              limit: { type: 'number', minimum: 1, maximum: 50, description: 'Maximum runs (default 20, max 50).' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_sweep_run_get',
          description: 'Read-only: one Sweep convergence run by id (from orbit_sweep_runs_list) with its recorded details (for example the actionable finding fingerprints or the error that stopped it). Never starts or resumes a Sweep.',
          inputSchema: {
            type: 'object',
            properties: {
              id: { type: 'number', description: 'Sweep run id.' },
              project: { type: 'string', description: 'Optional project slug the run must belong to.' },
            },
            required: ['id'],
          },
        },
        {
          name: 'orbit_timeline_list',
          description: 'Read-only: the History timeline feed, newest first: finished prompts (with status, model, commit and a notes excerpt), deploys, merged Coordinator plans and QA runs, plus (for one project, or with type "commit") commits imported from the project\'s git history with hash, date, author, subject, message excerpt and changed paths, and (for one project, or with type "session") Claude Code and Codex sessions Orbit did not run, recorded from local transcripts with their dates, session ids, prompts, final message and touched files. Use search to find when something changed or "what did we do about X". Reads the same feed as the History view without refreshing its shared cache. Project-scoped sessions see only their own project.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Optional project slug. A project-scoped session is always limited to its own project.' },
              type: { type: 'string', enum: ['prompt', 'deploy', 'coordinator', 'qa', 'commit', 'session'], description: 'Optional event type to filter to. "commit" lists imported git history (run orbit_bootstrap_from_git mode="history" to import it). "session" lists recorded outside Claude Code/Codex sessions (run orbit_watch_sessions_scan to record them).' },
              search: { type: 'string', description: 'Optional words to find in imported git history (subject, message excerpt, changed paths, author) and in recorded outside sessions (prompts, final message, touched files, session id); every word must match. Without a type it searches both; with type "commit" or "session" only that kind.' },
              limit: { type: 'number', minimum: 1, maximum: 100, description: 'Maximum events (default 30, max 100).' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_completion_run_log',
          description: 'Read-only: the end of a finished prompt\'s saved clean run log on this machine (what the app replays when you open a finished run), with credential-looking text removed. For the code change use orbit_get_completion_full (commit, files) and orbit_git_show (diff).',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug. A project-scoped session is always limited to its own project.' },
              number: { type: 'string', description: 'Prompt number, e.g. "1704" or "1704a".' },
              max_chars: { type: 'number', minimum: 1, maximum: 6000, description: 'Maximum log characters from the end (default 4000, max 6000).' },
            },
            required: ['number'],
          },
        },
        {
          name: 'orbit_queue_pause_status',
          description: 'Read-only: whether the queue is paused and why. Without a project: the fleet-wide manual pause plus every paused project (paused by a person or stopped by Orbit for safety) with its reason and who paused it. With a project: that project\'s pause, the fleet-wide pause, and its running and held counts. Never pauses or resumes anything.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Optional project slug. A project-scoped session is always limited to its own project.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_claim_work',
          description: 'Announce an advisory cross-machine work claim before investigating or implementing a topic. Claims expire automatically and never lock or block work.',
          inputSchema: {
            type: 'object',
            properties: {
              topic: { type: 'string', description: 'Short description of the problem or work being investigated.' },
              ttl_seconds: {
                type: 'number',
                description: `Optional claim lifetime in seconds (default ${DEFAULT_WORK_CLAIM_TTL_MS / 1000}; min ${MIN_WORK_CLAIM_TTL_MS / 1000}; max ${MAX_WORK_CLAIM_TTL_MS / 1000}).`,
              },
            },
            required: ['topic'],
          },
        },
        {
          name: 'orbit_list_work_claims',
          description: 'List unexpired advisory work claims observed from this node and other relay-connected nodes. During relay outages, returns the local TTL-bounded view with a staleness warning.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'orbit_swarm_propose',
          description: 'Propose a swarm for the owner to approve once in Orbit desktop Settings → Swarm. Does not launch or approve. Give each member an agentId, modelId, nodeId, project, workspaceRoot and role. Guardrails require wallClockMs, totalTokens and spendUsd; optional perMemberTokens and endAt (epoch milliseconds). queueMembers names member-1, member-2, etc.; defaults to nobody.',
          inputSchema: { type: 'object', additionalProperties: false, properties: {
            goal: { type: 'string' }, members: { type: 'array', items: { type: 'object', properties: {
              agentId: { type: 'string' }, modelId: { type: 'string' }, nodeId: { type: 'string' }, project: { type: 'string' }, workspaceRoot: { type: 'string' }, role: { type: 'string' },
            }, required: ['agentId', 'modelId', 'nodeId', 'project', 'workspaceRoot', 'role'] } },
            guardrails: { type: 'object', properties: { wallClockMs: { type: 'number' }, totalTokens: { type: 'number' }, spendUsd: { type: 'number' }, perMemberTokens: { type: 'number' }, endAt: { type: 'number' } }, required: ['wallClockMs', 'totalTokens', 'spendUsd'] },
            queueMembers: { type: 'array', items: { type: 'string' } },
          }, required: ['goal', 'members', 'guardrails'] },
        },
        {
          name: 'orbit_agent_identify',
          description: 'Who am I: register this coding-agent session (Claude Code, Codex, Gemini, Grok, ...) as a note recipient on this machine and get a stable agent id and address. Pass the id back as as_agent on orbit_note_send/list/ack, and as agent_id here after a reconnect to keep the same identity and inbox. Other agents, including ones on this same machine, message you at the returned address. After identifying, every Orbit tool reply on this connection ends with an [orbit notes] line whenever you have unread notes, so you notice mail without polling.',
          inputSchema: {
            type: 'object',
            properties: {
              agent_kind: { type: 'string', description: 'Short agent slug: claude, codex, gemini, grok, cursor or other. Inferred from the MCP client name when omitted.' },
              label: { type: 'string', maxLength: 120, description: 'Optional human label, e.g. the task or session title.' },
              agent_id: { type: 'string', description: 'An agent id returned earlier; resumes that identity instead of creating a new one.' },
              agent_session_id: { type: 'string', description: 'Orbit-launched sessions only: the value of the ORBIT_AGENT_SESSION_ID environment variable. With agent_session_token it lets Orbit wake this session when a note arrives for you (wake-on-note).' },
              agent_session_token: { type: 'string', description: 'Orbit-launched sessions only: the value of the ORBIT_AGENT_SESSION_TOKEN environment variable, proving the session id is yours.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_agent_peers',
          description: 'Read-only: list the coding agents registered for node notes on this machine and on every relay-connected machine, with their kind, label, last-seen time and note address. Use it to find another agent to message with orbit_note_send.',
          inputSchema: {
            type: 'object',
            properties: {
              agent_kind: { type: 'string', description: 'Optional filter, e.g. codex.' },
              local_only: { type: 'boolean', description: 'Only this machine; do not ask other machines.' },
              include_inactive: { type: 'boolean', description: 'Include agents not seen in the last 24 hours.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_note_send',
          description: 'Send a non-executable note to a machine, to one coding-agent session, or to every live agent of a kind (claude/codex/gemini/grok) on a machine, including agents on this same machine (delivered locally with no relay). Broadcast recipients are snapshotted at send time. Finding notes require structured evidence. Threads have an unattended exchange budget and may pause with thread_budget_exhausted until a human engages. After several notes in a row from you with no reply, the next one is refused with awaiting_reply until the other side answers; the thread stays open.',
          inputSchema: {
            type: 'object',
            properties: {
              to: { type: 'string', description: 'Stable node ID, an agent address "<nodeId>/<agentId>" or "<nodeId>/kind:<kind>", or "broadcast". Omit on a thread reply to preserve the thread participant set. With to_agent_kind and no to, this machine is assumed.' },
              to_agent: { type: 'string', description: 'Recipient agent id (from orbit_agent_peers). Combine with to = its node id for an agent on another machine.' },
              to_agent_kind: { type: 'string', description: 'Deliver to every live agent of this kind on the target machine (default: this machine).' },
              as_agent: { type: 'string', description: 'Your agent id from orbit_agent_identify. Required to message another agent on this machine; replies then come back to you alone.' },
              note_type: { type: 'string', enum: NODE_NOTE_TYPES, description: 'Required schema-level note type.' },
              body: { type: 'string', maxLength: NODE_NOTE_BODY_MAX_CHARS, description: `Note body, at most ${NODE_NOTE_BODY_MAX_CHARS} characters.` },
              evidence: {
                type: 'array', maxItems: NODE_NOTE_EVIDENCE_MAX_ITEMS,
                description: `Structured provenance, at most ${NODE_NOTE_EVIDENCE_MAX_ITEMS} items and ${NODE_NOTE_EVIDENCE_MAX_BYTES} serialized bytes. Required for finding notes.`,
                items: {
                  type: 'object',
                  properties: {
                    kind: { type: 'string', enum: ['log-line', 'query', 'file', 'commit', 'shell'] },
                    source_node_id: { type: 'string' },
                    source_tool: { type: 'string' },
                    source_ref: { type: 'object', additionalProperties: true },
                    value: { type: 'string', maxLength: NODE_NOTE_EVIDENCE_VALUE_MAX_CHARS },
                    observed_at: { type: 'string' },
                  },
                  required: ['kind', 'source_node_id', 'source_tool', 'source_ref', 'value', 'observed_at'],
                },
              },
              thread_id: { type: 'string', description: 'Optional existing thread UUID. Replies retain the original participant set.' },
              expand_participants: { type: 'boolean', description: 'Must be true to add a new node named by "to" to an existing thread.' },
            },
            required: ['note_type', 'body'],
          },
        },
        {
          name: 'orbit_note_list',
          description: 'List node notes and thread budget state from the durable local store, optionally unread-only, by thread, or by node. With as_agent, unread counts and filters are your own: notes addressed to another agent on this machine never show as unread for you. Paused threads return structured threadErrors.',
          inputSchema: {
            type: 'object',
            properties: {
              unread: { type: 'boolean' },
              as_agent: { type: 'string', description: 'Your agent id from orbit_agent_identify; gives you your own unread state.' },
              thread_id: { type: 'string' },
              node: { type: 'string', description: 'Stable sender or recipient node ID.' },
              limit: { type: 'number' },
              offset: { type: 'number' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_note_join',
          description: 'Join an internal Bridge thread (agent notes between your own machines) and get caught up. Use it whenever the user says "join bridge 2786", "join this thread" or "join the bridge": pass the 4-digit Bridge code, or nothing to join the one thread active in the last 24 hours. Identifies this session automatically if needed, returns the whole thread history oldest first, and tells the others you joined, so their replies reach you from then on. If several threads match it returns candidates: ask the user which one. Bridge channels with other people (relay_*) cannot be joined this way; they are invite-only.',
          inputSchema: {
            type: 'object',
            properties: {
              thread: { type: 'string', description: 'The 4-digit Bridge code (e.g. "2786" or "bridge 2786") or the thread UUID. Omit to join the one thread active in the last 24 hours.' },
              as_agent: { type: 'string', description: 'Your agent id from orbit_agent_identify. Optional: this session is identified automatically when omitted.' },
              history_limit: { type: 'number', description: 'Most recent notes to return, up to 200 (default 200).' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_note_ack',
          description: 'Mark a received node note read. Idempotent; sends a per-recipient read acknowledgement to the sender. A note addressed to an agent can only be acknowledged by that agent (pass as_agent).',
          inputSchema: {
            type: 'object',
            properties: {
              note_id: { type: 'string', description: 'Note UUID to mark read.' },
              as_agent: { type: 'string', description: 'Your agent id from orbit_agent_identify.' },
            },
            required: ['note_id'],
          },
        },
        {
          name: 'orbit_status',
          description:
            'Get the current Claude Code session status. ' +
            'Pass "project" to get one project, or omit for all projects. ' +
            'Returns: current prompt, last completed, code_status (working/idle/stale/waiting), prompts count.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug (optional). Omit for all projects.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_benchmark_results',
          description:
            'Read the results of a Benchmark Mode (API mode) job. Pass "jobId" for one job\'s ' +
            'assembled verdict + per-model table (pass@k, cost, tokens, timing, static health). ' +
            'Omit jobId and pass "project" to list recent benchmark jobs for that project.',
          inputSchema: {
            type: 'object',
            properties: {
              jobId: { type: 'number', description: 'benchmark_jobs.id to read. Omit to list jobs.' },
              project: { type: 'string', description: 'Project slug — required when listing (no jobId).' },
              limit: { type: 'number', description: 'Max jobs to list (default 20).' },
              runId: { type: 'number', description: 'Return one run with its archived response and scorecard.' },
              model: { type: 'string', description: 'Filter runs and model results by model ID or config label.' },
              includeResponses: { type: 'boolean', description: 'Include archived response content; default false.' },
              includeScorecards: { type: 'boolean', description: 'Include review scorecards; default false.' },
              maxChars: { type: 'number', description: 'Maximum serialized response characters; default 12000, cap 24000.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_benchmark_create',
          description:
            'Create and auto-launch a Benchmark Mode job. Payload shape: project (slug), prompt (benchmark task text), ' +
            'type ("code" or "prose"), verification_cmd or verificationCmd (optional shell command), mode ("api" or "agentic"), rows or configs array, ' +
            'runs_per_model or runsPerModel, cap_usd/capUsd/spendCap. Each rows[] entry accepts label, agent/provider/tier, ' +
            'model, effort, authMode/auth_mode, contextLoad/context_load, baseUrl/base_url. rows must be a real JSON array. ' +
            'images or attachments are supported in API mode and agentic prose mode. Agentic prose uses subscription CLIs claude, codex, opencode, grok, or agy in clean temporary directories. Grok image bytes appear in its process command line while running. MCP request bodies are limited to 100 KB, so send large images through the dashboard or REST endpoint. ' +
            'Agentic jobs check their setup before any model runs: each distinct row (agent + model) must start its CLI and answer a one-line request, and a replay must pass its self-check (hidden tests fail on base_commit, pass on fix_commit). ' +
            'If a row fails, the job stops with a plain reason and fix per row; set runPassingRows true to run only the rows that passed. ' +
            'Send dryRun true (or preflight true) with an agentic payload to run only that setup check: no job is created and the answer lists every row as ready or what is wrong and how to fix it. ' +
            'A replay whose last self-check failed is refused. Numbers may be sent as numbers or as digit strings.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug to benchmark.' },
              idempotencyKey: { type: 'string', description: 'Optional project-scoped request identity. Matching payload retries return the same job; changed payload conflicts.' },
              prompt: { type: 'string', description: 'Benchmark implementation prompt text.' },
              type: { type: 'string', enum: ['code', 'prose'], description: 'Benchmark type. Prose implies raw responses and uses only the supplied rubric.' },
              rubric: {
                type: 'array',
                description: 'Ordered user-authored prose criteria. Each item is { label, passCondition }. Orbit never auto-generates these.',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string', description: 'Short criterion label.' },
                    passCondition: { type: 'string', description: 'Plain-language condition for passing this criterion.' },
                  },
                  required: ['label', 'passCondition'],
                },
              },
              replay_id: { type: 'string', description: 'Saved coding replay ID (list them with GET /api/benchmark/replays). Supplies the prompt, hidden tests and verification command, and makes the job agentic code.' },
              verify_command: { type: 'string', description: 'Override the saved replay verification command. A changed command is self-checked again before any model runs.' },
              maxParallel: { type: 'integer', minimum: 1, maximum: 16, description: 'How many agentic runs at once (default 2). A digit string such as "4" is accepted.' },
              agentic_max_parallel: { type: 'integer', minimum: 1, maximum: 16, description: 'Alias for maxParallel.' },
              agenticTimeoutMinutes: { type: 'integer', minimum: 1, maximum: 60, description: 'Agentic per-job time limit in whole minutes (default 15).' },
              agentic_timeout_ms: { type: 'integer', minimum: 1, maximum: 60, description: 'Alias for agenticTimeoutMinutes.' },
              runPassingRows: { type: 'boolean', description: 'Agentic only. When the setup check fails some rows, run the rows that passed instead of stopping the job; failed rows are recorded as skipped with their reason. Alias: run_passing_rows.' },
              run_passing_rows: { type: 'boolean', description: 'Alias for runPassingRows.' },
              preflight: { type: 'boolean', description: 'Agentic only. Same as dryRun: run the setup check and create no job.' },
              verification_cmd: { type: 'string', description: 'Optional verification shell command.' },
              verificationCmd: { type: 'string', description: 'Alias for verification_cmd.' },
              mode: { type: 'string', enum: ['api', 'agentic'], description: 'API model calls or agentic subscription CLI runs.' },
              rows: {
                type: 'array',
                description: 'Model rows. Each item: { label, agent/provider/tier, model, effort?, authMode?, contextLoad?, baseUrl? }.',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string', description: 'Display label for this model row.' },
                    agent: { type: 'string', description: 'Provider/agent alias, e.g. openai, anthropic, gemini, deepseek, ollama.' },
                    provider: { type: 'string', description: 'Provider name, e.g. openai, anthropic, gemini, deepseek, ollama.' },
                    tier: { type: 'string', description: 'Provider/tier alias when rows are tier-shaped.' },
                    model: { type: 'string', description: 'Model identifier.' },
                    effort: { type: 'string', description: 'Optional reasoning effort.' },
                    authMode: { type: 'string', description: 'Optional auth mode override.' },
                    contextLoad: { type: 'string', description: 'Optional context loading mode override.' },
                    baseUrl: { type: 'string', description: 'Optional OpenAI-compatible base URL.' },
                  },
                  required: ['model'],
                },
              },
              configs: {
                type: 'array',
                description: 'Canonical config rows. API: { label?, provider, model, effort?, authMode?, contextLoad?, baseUrl? }. Agentic: { label?, agent (claude, codex, opencode, grok, agy; provider also accepted), model, tier (none, low, medium, high, xhigh, max; effort also accepted) }.',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string', description: 'Display label.' },
                    provider: { type: 'string', description: 'Provider name (API) or agent CLI (agentic).' },
                    agent: { type: 'string', description: 'Agentic CLI: claude, codex, opencode, grok or agy.' },
                    model: { type: 'string', description: 'Model identifier, e.g. claude-haiku-5-5 or opencode-go/glm-5.1.' },
                    tier: { type: 'string', description: 'Agentic reasoning tier: none, low, medium, high, xhigh or max.' },
                    effort: { type: 'string', description: 'Optional reasoning effort (alias for tier in agentic rows).' },
                    authMode: { type: 'string', description: 'Optional auth mode override.' },
                    contextLoad: { type: 'string', description: 'Optional context loading mode override.' },
                    baseUrl: { type: 'string', description: 'Optional OpenAI-compatible base URL.' },
                  },
                  required: ['model'],
                },
              },
              runs_per_model: { type: 'number', description: 'Runs per model row. Alias: runsPerModel.' },
              runsPerModel: { type: 'number', description: 'Alias for runs_per_model.' },
              cap_usd: { type: 'number', description: 'Optional spend cap in USD. Aliases: capUsd, spendCap.' },
              capUsd: { type: 'number', description: 'Alias for cap_usd.' },
              spendCap: { type: 'number', description: 'Alias for cap_usd.' },
              images: {
                type: 'array',
                description: 'Image uploads for API mode or agentic prose. Each item is { name: string, size: number (raw bytes), data: string (base64) }. Alias: attachments. MCP request bodies are limited to 100 KB; use the dashboard or REST endpoint for large images.',
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', description: 'Original image filename.' },
                    size: { type: 'number', description: 'Original image size in raw bytes.' },
                    data: { type: 'string', description: 'Base64-encoded image data.' },
                  },
                  required: ['name', 'size', 'data'],
                },
              },
              attachments: {
                type: 'array',
                description: 'Alias for images. Supported only in mode "api"; each item is { name: string, size: number (raw bytes), data: string (base64) }. MCP request bodies are limited to 100 KB; use the dashboard or REST endpoint for large images.',
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', description: 'Original image filename.' },
                    size: { type: 'number', description: 'Original image size in raw bytes.' },
                    data: { type: 'string', description: 'Base64-encoded image data.' },
                  },
                  required: ['name', 'size', 'data'],
                },
              },
              responseFormat: { type: 'string', enum: ['diff', 'raw'], description: 'How API-mode model responses are consumed. Omit for "diff"; use "raw" to preserve raw output. Alias: response_format.' },
              response_format: { type: 'string', enum: ['diff', 'raw'], description: 'Alias for responseFormat.' },
              dryRun: { type: 'boolean', description: 'API jobs: use the canned dry-run responder. Agentic jobs: run only the setup check (CLI found, one tiny turn per row, child-command check, replay self-check) and create no job; costs one short model turn per distinct row.' },
              reviewMode: { type: 'string', description: 'Set to "manual" to suppress auto-review for this job.' },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_benchmark_replay_check',
          description:
            'Self-check a saved coding replay before benchmarking with it: Orbit checks out base_commit in a temporary worktree, installs the hidden tests ' +
            'and runs the verify command, which must FAIL; then checks out fix_commit, where it must PASS. Uses the replay\'s verify_env and never installs packages. ' +
            'The result (checkedAt, basePassed, fixPassed, reason, which shell ran) is stored on the replay; a replay whose last check failed is refused by orbit_benchmark_create. Takes a few seconds to a few minutes.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug the replay belongs to.' },
              replay_id: { type: 'string', description: 'Saved replay ID, e.g. hereforit-1470.' },
              verify_command: { type: 'string', description: 'Optional verify command to check instead of the saved one.' },
            },
            required: ['project', 'replay_id'],
          },
        },
        {
          name: 'orbit_benchmark_reverify',
          description: 'Re-check archived code from an agentic replay job against the current hidden tests. Returns one row per selected run and retains earlier verdicts.',
          inputSchema: {
            type: 'object',
            properties: {
              jobId: { type: 'integer', minimum: 1 },
              runIds: { type: 'array', items: { type: 'integer', minimum: 1 } },
              reason: { type: 'string', minLength: 1 },
            },
            required: ['jobId', 'reason'],
          },
        },
        {
          name: 'orbit_benchmark_status',
          description: 'Read a bounded Benchmark Mode job summary and live per-run states. Narrow with runId or model; opt into responses or scorecards.',
          inputSchema: {
            type: 'object',
            properties: {
              jobId: { type: 'number', description: 'benchmark_jobs.id to read.' },
              runId: { type: 'number', description: 'Return one run with its archived response and scorecard.' },
              model: { type: 'string', description: 'Filter by model ID or config label.' },
              includeResponses: { type: 'boolean', description: 'Include archived response content; default false.' },
              includeScorecards: { type: 'boolean', description: 'Include review scorecards; default false.' },
              maxChars: { type: 'number', description: 'Maximum serialized response characters; default 12000, cap 24000.' },
            },
            required: ['jobId'],
          },
        },
        {
          name: 'orbit_benchmark_list',
          description: 'List Benchmark Mode jobs, most recent first. Parameters: optional project slug and optional limit (default 50, max 200).',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Optional project slug filter.' },
              limit: { type: 'number', description: 'Maximum jobs to list, default 50, max 200.' },
            },
            required: [],
          },
        },
        ...benchmarkSuiteTools,
        {
          name: 'orbit_benchmark_review',
          description:
            'Run the Benchmark Mode three-phase review for a job. Parameters: jobId plus optional provider, model, ' +
            'consolidatorProvider, consolidatorModel, timeoutMs, reviewConcurrency, dryRun.',
          inputSchema: {
            type: 'object',
            properties: {
              jobId: { type: 'number', description: 'benchmark_jobs.id to review.' },
              provider: { type: 'string', description: 'Optional evaluator provider.' },
              model: { type: 'string', description: 'Optional evaluator model.' },
              secondEvaluatorEnabled: { type: 'boolean' },
              secondEvaluatorProvider: { type: 'string' },
              secondEvaluatorModel: { type: 'string' },
              consolidatorProvider: { type: 'string', description: 'Optional consolidator provider.' },
              consolidatorModel: { type: 'string', description: 'Optional consolidator model.' },
              timeoutMs: { type: 'number', description: 'Optional model call timeout in milliseconds.' },
              reviewConcurrency: { type: 'number', description: 'Optional review fan-out concurrency.' },
              dryRun: { type: 'boolean', description: 'Use the existing dry-run review responder.' },
            },
            required: ['jobId'],
          },
        },
        {
          name: 'orbit_benchmark_cancel',
          description: 'Request cancellation for a Benchmark Mode job. Completed runs are kept; queued runs are abandoned by the runner.',
          inputSchema: {
            type: 'object',
            properties: {
              jobId: { type: 'number', description: 'benchmark_jobs.id to cancel.' },
            },
            required: ['jobId'],
          },
        },
        {
          name: 'orbit_benchmark_apply',
          description:
            'Apply a Benchmark Mode winner to the real project as UNCOMMITTED working-tree changes. ' +
            'Omit runId to apply the canonical server-side winner; pass a runId to apply a specific run ' +
            '(both validated against the same gates: terminal, not disqualified, artifact persisted, not truncated). ' +
            'Only agentic runs (which persist a unified diff) are applyable; API-mode runs are not. The project is ' +
            'resolved FROM THE JOB — it refuses a dirty tree, never auto-commits, and never runs the verification command.',
          inputSchema: {
            type: 'object',
            properties: {
              jobId: { type: 'number', description: 'benchmark_jobs.id whose winner to apply.' },
              runId: { type: 'number', description: 'Optional benchmark run id to apply instead of the canonical winner.' },
            },
            required: ['jobId'],
          },
        },
        {
          name: 'orbit_lock_file',
          description:
            'Lock a file or glob pattern in a project so queued prompts cannot modify it. ' +
            'The lock is enforced two ways: preamble injection (coding agents see the lock and self-enforce) ' +
            'and a post-execution diff check (Orbit rejects the completion if a locked file was committed).',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              pattern: {
                type: 'string',
                description:
                  'File path, glob, or basename to lock. Examples: "src/dashboard.html", ' +
                  '"src/modules/*.js", "dashboard.html" (basename matches anywhere).',
              },
              reason: {
                type: 'string',
                description:
                  'Optional. Shown to coding agents to explain why the file is locked. ' +
                  'Write reasons useful as guidance, e.g. "Pipeline redesign in progress — release after #2295 ships".',
              },
              queueRowId: {
                type: 'number',
                description:
                  'Optional. The queue row ID of the prompt creating this lock. When provided, Orbit ' +
                  'automatically releases the lock when that prompt exits, crashes, or is cancelled.',
              },
            },
            required: ['project', 'pattern'],
          },
        },
        {
          name: 'orbit_unlock_file',
          description:
            'Release a file lock. Provide id OR pattern. If both are given, id takes precedence and ' +
            'pattern is ignored. Releasing more than 5 locks at once via pattern requires confirm:true.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              id: { type: 'string', description: 'Optional. Exact lock ID to release.' },
              pattern: {
                type: 'string',
                description: 'Optional. Releases all locks whose stored pattern matches this string exactly (not glob-expanded).',
              },
              confirm: {
                type: 'boolean',
                description: 'Required (true) when a pattern would release more than 5 locks at once.',
              },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_list_locks',
          description: 'List active file locks. Pass "project" to filter by project slug, or omit for all projects.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug (optional). Omit for all projects.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_list_projects',
          description: 'List projects or filter the full registry by display name, current slug or former slug. Multiple matches are returned for disambiguation.',
          inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Case-insensitive name or slug filter.' } }, required: [] },
        },
        {
          name: 'orbit_list_nodes',
          description: 'List all nodes (machines) on this Sivants account with their online status, node IDs, and labels. Call this first in any multi-node session to discover available machines. On the Individual MCP endpoint, only the local node is returned.',
          inputSchema: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
        {
          name: 'orbit_code_search',
          description:
            'Search indexed source code through Memtrace semantic/hybrid search. ' +
            'Pass scope:"project" (or repo_id / an absolute file_path) when looking for something in the current project. ' +
            'The default is an unscoped workspace search, which ranks across every indexed repo — an exact symbol match ' +
            'in your project can lose to fuzzy name matches in a larger one, so unscoped results may come from the wrong repo. ' +
            'Use the default deliberately, for genuine cross-project questions. ' +
            'Returns matching symbols and file locations. Memtrace must be installed and indexed for useful results.',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Natural-language code query, symbol name, function name, or error text to search for.' },
              scope: { type: 'string', enum: ['workspace', 'project'], description: 'Search scope. "workspace" (default) searches every indexed project; "project" narrows to the current session project.' },
              repo_id: { type: 'string', description: 'Optional Memtrace repository id to constrain the search to a single repo.' },
              file_path: { type: 'string', description: 'Optional absolute file path to scope the search to the repo that contains it.' },
              limit: { type: 'number', description: 'Maximum results to return. Default: 20.' },
              include_diagnostics: { type: 'boolean', description: 'Include Memtrace diagnostic ranking fields when available. Default: false.' },
              allow_default_repo: { type: 'boolean', description: 'Orbit-internal opt-in to search the configured default Memtrace repo when no repo_id or project scope is available.' },
            },
            required: ['query'],
          },
        },
        {
          name: 'orbit_recall_decision',
          description:
            'Recall the WHY behind code from Memtrace Cortex — past decisions, bans, and conventions ' +
            'captured from commits, saves, and conversations. Use before changing unfamiliar code to check ' +
            'what governs it ("why is this here", "is there a decision against this approach"). Free-text query.',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Natural-language question or the code area you are about to change, e.g. "why is the queue single-threaded".' },
              project: { type: 'string', description: 'Optional project slug to scope decisions to that repo. Omit for machine-global recall.' },
              limit: { type: 'number', description: 'Maximum decisions to return. Default: 8.' },
            },
            required: ['query'],
          },
        },
        {
          name: 'orbit_why_here',
          description: 'Explain the governing Cortex decision/conversation lineage for one Memtrace symbol id. Use a symbol_id returned by Memtrace code search; CannotProve means unknown, not ungoverned.',
          inputSchema: {
            type: 'object',
            properties: {
              symbol_id: { type: 'string', description: 'Positive MemCortex symbol node id returned by Memtrace.' },
            },
            required: ['symbol_id'],
          },
        },
        {
          name: 'orbit_decision_detail',
          description: 'Verify a recalled Cortex decision and retrieve its implementing arc. Pass the decision_id returned by orbit_recall_decision; symbol names are not accepted.',
          inputSchema: {
            type: 'object',
            properties: {
              decision_id: { type: 'string', description: 'Positive Cortex decision id returned by orbit_recall_decision.' },
            },
            required: ['decision_id'],
          },
        },
        {
          name: 'relay_channels',
          description: 'List Bridge channels available to the current account',
          inputSchema: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
        {
          name: 'relay_poll',
          description: 'Poll for new inbound Bridge messages on a channel. If channel_id is omitted and exactly one active channel exists, it is selected automatically.',
          inputSchema: {
            type: 'object',
            properties: {
              channel_id: { type: 'string', description: 'Optional Bridge channel ID.' },
            },
            required: [],
          },
        },
        {
          name: 'relay_post',
          description: 'Create a pending outbound Bridge message. You MUST show the returned content exactly to the user and receive an explicit yes before calling relay_confirm. Never auto-confirm. If channel_id is omitted and exactly one active channel exists, it is selected automatically.',
          inputSchema: {
            type: 'object',
            properties: {
              channel_id: { type: 'string', description: 'Optional Bridge channel ID.' },
              content: { type: 'string', description: 'Outbound message content.' },
              artifact_type: {
                type: 'string',
                enum: ['query', 'finding', 'proposal', 'response', 'screenshot'],
                description: 'Optional artifact type. Defaults to response.',
              },
            },
            required: ['content'],
          },
        },
        {
          name: 'relay_confirm',
          description: 'Confirm and send a pending Bridge message only after showing its exact content to the user and receiving an explicit yes. user_confirmed must be true; any other value is rejected.',
          inputSchema: {
            type: 'object',
            properties: {
              pending_id: { type: 'string', description: 'Pending message ID returned by relay_post.' },
              user_confirmed: { type: 'boolean', description: 'Must be true only after the user explicitly approved the exact pending content.' },
            },
            required: ['pending_id', 'user_confirmed'],
          },
        },
        {
          name: 'relay_history',
          description: 'Fetch message history for a Bridge channel. If channel_id is omitted and exactly one active channel exists, it is selected automatically.',
          inputSchema: {
            type: 'object',
            properties: {
              channel_id: { type: 'string', description: 'Optional Bridge channel ID.' },
              limit: { type: 'number', description: 'Maximum messages to return. Default: 50.' },
            },
            required: [],
          },
        },
        {
          name: 'relay_status',
          description: 'Get status of a Bridge channel including participant count, budget used/total, and connection health. If channel_id is omitted and exactly one active channel exists, it is selected automatically.',
          inputSchema: {
            type: 'object',
            properties: {
              channel_id: { type: 'string', description: 'Optional Bridge channel ID.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_debug_oauth',
          description:
            'Run an internal localhost-only OAuth JWT diagnostic against /mcp-v2. ' +
            'Checks the expected audience, validates a correct test token, and confirms a wrong audience is rejected.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'orbit_create_project',
          description: 'Create and register a new Orbit project: scaffolds context files, bootstraps QA, and reports Git setup from registration settlement (including state and failure reason, or pending if still running). Do not run git init when the result is pending.',
          inputSchema: {
            type: 'object',
            properties: {
              slug: { type: 'string', description: 'Project identifier, lowercase, no spaces (e.g. "qubic").' },
              name: { type: 'string', description: 'Display name (e.g. "Qubic").' },
              path: { type: 'string', description: 'Absolute path for the project directory. If omitted, auto-creates under Orbit\'s configured projects root.' },
            },
            required: ['slug', 'name'],
          },
        },
        {
          name: 'orbit_status_markdown',
          description: 'Get session status formatted as readable markdown. Pass "project" for one, omit for all.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug (optional).' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_get_context',
          description:
            'Get all context for a project: merged global context + project-specific context files. ' +
            'Returns a single markdown document.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug (required).' },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_get_context_file',
          description:
            'Get a single context file by name, including subdirectory paths. Checks project context first, then global context. ' +
            'Use orbit_list_context to see available files.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              name: { type: 'string', description: 'File name without .md extension; subdirectories allowed (e.g. "audits/audit-2277-depends-on").' },
            },
            required: ['project', 'name'],
          },
        },
        {
          name: 'orbit_list_context',
          description:
            'List available context files. If "project" given, lists project + global files. ' +
            'Optional subdirectory/prefix filters narrow the listing, and recursive=true includes nested files.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug (optional).' },
              subdirectory: { type: 'string', description: 'Optional context subdirectory to list, e.g. "audits".' },
              prefix: { type: 'string', description: 'Alias for subdirectory, kept for compatibility with older clients.' },
              recursive: { type: 'boolean', description: 'If true, list all markdown files under the selected directory tree.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_get_completions',
          description:
            'Get prompt completion entries from the project\'s COMPLETION_LOG.md. ' +
            'Returns structured entries (newest first) with number, description, status, commit, date, notes, notesTruncated when applicable, and nextNumber. ' +
            'The nextNumber field always indicates the correct next prompt number to use - use this directly without additional calculation. ' +
            'Returns up to 500 entries. Use "number" param for specific lookups. ' +
            'Optional `search` param filters by keyword server-side (matches description, notes, or prompt number) — use this instead of fetching large counts when looking for a specific prompt. ' +
            'Large counts (>50) may still trim notes for context; counts >200 omit notes entirely and set notesTruncated.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              count: { type: 'number', description: 'Max entries to return. Default 20. Pass 9999 for all.' },
              number: { type: ['string', 'number'], description: 'If provided, return only the entry matching this prompt number (e.g. 150, "150a").' },
              search: { type: 'string', description: 'Optional keyword to filter entries by. Matches against description, notes, and prompt number. Server-side filter — does not increase token cost.' },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_bootstrap_from_git',
          description:
            'Deterministically parse a registered project\'s git history into visibly derived history entries. ' +
            'Run dryRun first to inspect native-format, foreign-format, excluded-auto, and unparseable counts. ' +
            'For large repos, pass the returned dryRunToken to the non-dry call. ' +
            'mode="history" imports ANY repo\'s recent commits (no Orbit commit convention needed) into Orbit\'s own record so orbit_timeline_list type="commit" can answer "what changed and when": ' +
            'commit hash, date, author name, subject, a scrubbed body excerpt and changed paths. It only reads the repo, never changes the prompt counter, ' +
            'skips commits already imported, and with dryRun=true reports the import status and what would be imported without writing.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Registered project slug.' },
              dryRun: { type: 'boolean', description: 'Persist only an attestation token; do not import entries or change the counter. In history mode: report status and a preview only.' },
              dryRunToken: { type: 'string', description: 'Token returned by dryRun. Required above the configured commit threshold (convention mode only).' },
              mode: { type: 'string', enum: ['convention', 'history'], description: 'convention (default): the "[Project] Prompt #N" importer. history: import an ordinary repo\'s recent commits; never touches prompt numbers.' },
              maxCommits: { type: 'number', minimum: 1, maximum: 20000, description: 'History mode: newest commits to read this run (default 2000).' },
              sinceDays: { type: 'number', minimum: 1, description: 'History mode: only commits from the last N days (default: no time window).' },
            },
            required: ['project', 'dryRun'],
          },
        },
        {
          name: 'orbit_watch_sessions_scan',
          description:
            'Record Claude Code and Codex sessions Orbit did not run. Reads this computer\'s local session transcripts ' +
            '(~/.claude/projects and ~/.codex/sessions) read-only, keeps the sessions whose working folder is a registered project or a worktree of it, ' +
            'and stores a summary of each in Orbit\'s own record: start/end time, harness, model, the user prompts (clipped), the final message, touched files and the session id. ' +
            'Never copies a transcript and sends nothing off this computer; every captured text passes Orbit\'s secret scan first. ' +
            'Sessions Orbit launched itself (queued runs) are skipped. Unchanged transcripts are skipped on later scans. ' +
            'Read the results with orbit_timeline_list type="session" (or search) and orbit_findings_search.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Optional project slug; default every registered project. A project-scoped session is always limited to its own project.' },
              dryRun: { type: 'boolean', description: 'Report what would be recorded without writing anything.' },
              force: { type: 'boolean', description: 'Re-read transcripts even when unchanged since the last scan.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_register_completion',
          description: 'Register an external or commitless terminal completion in the authoritative queue database. Shipped status requires a commit whose exact subject tag agrees with prompt_label. For a fix that only has a pull request, pass pr_number with the PR merge commit as commit_hash: the prompt-tag rule is replaced by a check that the commit is that PR\'s merge, and when prompt_label is omitted the next prompt number is assigned. Collision labels are suffixed without rewriting git history.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Registered project slug.' },
              prompt_label: { type: 'string', description: 'Requested exact prompt label, e.g. "567" or "567a". Omit together with pr_number to have the next number assigned.' },
              status: { type: 'string', description: 'Terminal status. "shipped" requires commit_hash; commitless statuses are allowed.' },
              summary: { type: 'string', description: 'Required completion summary.' },
              commit_hash: { type: 'string', description: 'Required when status is shipped. Must resolve in the project repository. With pr_number: the PR merge commit ("Merge pull request #N ..." or a squash subject ending "(#N)").' },
              pr_number: { type: 'number', description: 'For a fix that only has a pull request: the PR number its merge commit names.' },
              queue_row_id: { type: 'number', description: 'Optional stable queue row identity.' },
        launch_attempt_id: { type: 'string', description: 'Required for live run delivery: exact current launch attempt.' },
        run_token: { type: 'string', description: 'Required for live run delivery: exact run token from the delivery identity.' },
        report_text: { type: 'string', description: 'Full final report. Delivery ends the live turn; no project mutations afterwards.' },
              notes: { type: 'string', description: 'Optional completion notes.' },
              working_session: { type: 'string', description: 'Optional. Explicit working-session handle for validation. Completion registration does not end the session; use orbit_end_worktree_session.' },
            },
            required: ['project', 'status', 'summary'],
          },
        },
        {
          name: 'orbit_register_diary',
          description: 'Register an append-only run diary for terminal work outside the Orbit queue and return the complete agent instruction block.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Registered project slug.' },
              run_id: { type: 'string', description: 'Path-safe external run ID.' },
              diary_path: { type: 'string', description: 'Project-relative fallback used only when the project has no diary.path or diaryPath setting.' },
            },
            required: ['project', 'run_id'],
          },
        },
        {
          name: 'orbit_start_worktree_session',
          description:
            'Opt-in isolation: explicitly start an isolated project working session and receive its working_session handle. Ordinary calls run in the registered project path without a session. '
            + 'The handle is Orbit-issued, opaque, and bound to you, this task, and this project; it is the only thing that identifies the session. '
            + 'Pass it as working_session on every later call, including after a reconnect: a new transport connection is NOT a new session and must not start one. '
            + 'Every start creates an independent workspace, even when the task label matches an existing session. Use orbit_resume_worktree_session with the existing handle to re-attach. '
            + 'Use the returned working_directory for every file, shell, and git operation in this explicit session.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Registered project slug.' },
              task: { type: 'string', description: 'Optional descriptive task label, e.g. "issue-482-retry-backoff". Matching labels never reuse a workspace; every start creates an independent session.' },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_resume_worktree_session',
          description:
            'Re-attach to an existing working session after a reconnect or an Orbit restart. '
            + 'Orbit validates that the handle is yours, still active, scoped to the project you name, and backed by the workspace it claims. '
            + 'A handle that is unknown, ended, foreign, or whose workspace no longer matches its registration is refused; Orbit never silently starts a replacement session.',
          inputSchema: {
            type: 'object',
            properties: {
              working_session: { type: 'string', description: 'The working_session handle returned by orbit_start_worktree_session.' },
              project: { type: 'string', description: 'Optional registered project slug. When given, the session must be scoped to it.' },
            },
            required: ['working_session'],
          },
        },
        {
          name: 'orbit_end_worktree_session',
          description:
            'End one explicitly selected working session and its project worktree. Completion registration does not end workspaces. Pass the working_session handle: only that session is closed, and other sessions belonging to you are untouched. '
            + 'Uncommitted work is parked under refs/salvage before cleanup; committed session branches are retained. '
            + 'Ending is explicit — a transport disconnect never ends a working session. '
            + 'A validated local node operator may recover a stranded session: select its exact project and workspace_id, request recovery=preview, review the record and disk identity, then recovery=apply with expected_preview. Recovery retains dirty or live worktrees and preserves the branch; it never changes the original caller.',
          inputSchema: {
            type: 'object',
            properties: {
              working_session: { type: 'string', description: 'The working_session handle to close. Required to end a working session; without it Orbit can only clean up a pre-#7179a transport-keyed worktree.' },
              project: { type: 'string', description: 'Registered project slug. Only needed for the legacy handle-less cleanup path.' },
              workspace_id: { type: 'string', description: 'Exact registry workspace ID. Required with project for operator recovery; never inferred from caller/account.' },
              recovery: { type: 'string', enum: ['preview', 'apply'], description: 'Narrow local operator recovery. Preview is read-only; apply requires the unchanged preview digest.' },
              expected_preview: { type: 'string', description: 'Exact expected_preview returned by recovery preview. Required for recovery apply.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_finish_worktree_session',
          description: 'Commit explicitly selected files in your owned working session, merge the configured upstream there, and publish through Orbit’s existing canonical publication funnel with repository hooks enabled. Use preview first, then finish with its expected_head. User authorization to integrate is sufficient; do not ask again. Canonical checkout edits are preserved. The session stays open, and original verification/Partial evidence is not rewritten. A connector-only agent can use this tool without a separate terminal.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Registered project slug.' },
              working_session: { type: 'string', description: 'Your active handle from orbit_start_worktree_session. Foreign or stale handles are refused.' },
              paths: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Exact repository-relative files owned by this task. No directories, patterns, metadata or completion logs.' },
              message: { type: 'string', description: 'One-line task commit subject with the assigned prompt number.' },
              mode: { type: 'string', enum: ['preview', 'finish'], description: 'Defaults to preview, which makes no Git changes.' },
              expected_head: { type: 'string', description: 'Exact head returned by preview. Required for finish; changed heads are refused.' },
            },
            required: ['project', 'working_session', 'paths', 'message'],
          },
        },
        {
          name: 'orbit_rearm_dependency_guard',
          description: 'Explicitly re-verify every declared canonical dependency and re-arm a tripped dependency guard without restarting Orbit. This never installs or repairs packages and refuses to re-arm unless the full package verification succeeds.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Registered project slug.' },
              confirm: { type: 'boolean', description: 'Must be true to confirm this operator-initiated re-verification.' },
            },
            required: ['project', 'confirm'],
          },
        },
        {
          name: 'orbit_get_completion_full',
          description: 'Get the full completion log entry for a specific prompt number with untruncated notes. Use when orbit_get_completions notes appear cut off.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug' },
              number: { type: 'string', description: 'Prompt number e.g. "1704" or "1704a"' },
            },
            required: ['project', 'number'],
          },
        },
        {
          name: 'orbit_get_review_detail',
          description: 'Read Apollo and Deep Review sessions/integrations and content revisions, including the diff against submitted text. Reading all diff pages acknowledges the revision for its submitting agent.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              promptNumber: { type: ['string', 'number'], description: 'Prompt number e.g. "4662" or "4662a".' },
              revision_diff_offset: { type: 'number', minimum: 0, description: 'Continue the submitted-to-current diff at nextOffset returned by the previous page.' },
              revision_only: { type: 'boolean', description: 'Return only revision evidence and the diff, without large review histories.' },
            },
            required: ['project', 'promptNumber'],
          },
        },
        {
          name: 'orbit_git_status',
          description: 'Run git status --short in the registered project path. Returns the raw short-format status output and a clean boolean.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_vault_delegate_exec',
          description: 'Operator approval for one running queue row and one existing working session. Before confirming, review the exact project, node, working-session handle, ordered command intents, every environment-variable name and vault service alias, step count, and expiry. Each step is one-use and must run in order. The worker can run only these commands and cannot view or reuse vault values. No vault value is returned.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Exact registered project slug.' },
              queue_row_id: { type: 'integer', description: 'Exact running queue row to bind; its content revision is frozen at approval.' },
              working_session: { type: 'string', description: 'Exact active worker working-session handle returned by orbit_start_worktree_session.' },
              steps: { type: 'array', minItems: 1, maxItems: 8, description: 'Immutable, ordered allowlisted node-script command intents. Every invocation must be listed.', items: {
                type: 'object', properties: {
                  command: { type: 'string', description: 'Exact command to run once; the script file content is bound at approval.' },
                  vaultEnv: { type: 'object', description: 'Exact environment-variable names mapped to vault service aliases. No values.', additionalProperties: { type: 'string' } },
                }, required: ['command', 'vaultEnv'],
              } },
              expires_at: { type: 'string', description: 'ISO expiry, at most 15 minutes from approval.' },
              confirm: { type: 'boolean', description: 'Set true only after the operator reviews every field above.' },
            },
            required: ['project', 'queue_row_id', 'working_session', 'steps', 'expires_at', 'confirm'],
          },
        },
        {
          name: 'orbit_exec_shell',
          description: 'Run an allowlisted shell command in a registered project directory. Localhost only. Provide a "project" slug and the working directory is resolved automatically — no explicit cwd needed. Permitted: git read-only subcommands (including git grep), project-scoped git fetch, node, npm run, npm list, npm outdated, powershell Get-Content/Select-String/Get-ChildItem/Get-Location/Test-Path/Get-Date/Get-Process/Get-Service/Get-Item/Get-ItemProperty/Get-Command/Get-Module/Get-PSDrive/Get-Host/Get-Variable/Get-History/Get-Alias/Get-Culture/Get-TimeZone/Measure-Command, grep, rg, cat, ls, pwd, echo. Search output is capped at 200 lines and reports truncation explicitly. Apollo may run these read-only git commands directly: git stash list, git stash show -p [stash@{N}], git status, git log --oneline -10, git diff HEAD, git grep, and git ls-files (including -u, -m, -s, and -o). Apollo must run git stash list before any stash action, must ask which stash index to target when multiple stashes exist, and must not ask the user to run these allowlisted read-only git commands manually. For API keys, pass vaultEnv as ENV_NAME-to-vault-service mappings; Orbit resolves values inside the main process and never returns them over MCP.',
          inputSchema: {
            type: 'object',
            properties: {
              command: { type: 'string', description: 'Shell command to run. Use git fetch with project to refresh its configured remote-tracking branches. Only the configured remote may be named, and fetch flags, refspecs, cwd, and vaultEnv are not accepted for this command.' },
              project: { type: 'string', description: 'Project slug (e.g. "orbit"). When provided, cwd is auto-resolved from the registered project path — no explicit cwd needed.' },
              cwd: { type: 'string', description: 'Optional. Absolute path within a registered project, or a project slug. Omit when "project" is given.' },
              vaultEnv: { type: 'object', description: 'Optional environment-variable to vault-service map, e.g. { "RUNPOD_API_KEY": "runpod" }. Secret values are resolved server-side.', additionalProperties: { type: 'string' } },
              vault_grant: { type: 'string', description: 'Operator-issued one-use sequence handle; required for project-agent vaultEnv.' },
              vault_step: { type: 'integer', description: 'Next one-based step in the approved immutable sequence.' },
              queue_row_id: { type: 'integer', description: 'Exact queue row bound at operator approval.' },
            },
            required: ['command'],
          },
        },
        {
          name: 'orbit_stash_resolve',
          description: 'Resolve stale git stashes for a registered project. action=show runs git stash show -p [stash_index]. action=pop or action=drop is destructive and must only be called after explicit user approval in the chat history. The action must be explicitly provided and is strictly limited to show, pop, or drop. The tool reports stdout, stderr, exit code, and only clears the stale-stash queue pause after a successful pop/drop exit code 0.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              action: { type: 'string', enum: ['pop', 'drop', 'show'], description: 'Required stash action. show is read-only; pop/drop are destructive and require explicit user confirmation before calling.' },
              stash_id: { type: 'string', description: 'Optional stash reference, e.g. stash@{0}. Use when multiple stashes exist or the user selected a specific index.' },
              stash_index: { type: 'string', description: 'Deprecated alias for stash_id.' },
            },
            required: ['project', 'action'],
          },
        },
        {
          name: 'orbit_git_diff',
          description: 'Run git diff HEAD or git diff --stat HEAD in the registered project path. Accepts an optional stat flag. Output is capped at 50KB.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              stat: { type: 'boolean', description: 'If true, run git diff --stat HEAD instead of the full diff.' },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_git_log',
          description: 'Run git log --oneline with an optional count (default 10, max 50) in the registered project path. Returns parsed hash/message entries.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              count: { type: 'number', description: 'Optional commit count. Default 10, max 50.' },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_git_show',
          description: 'Run git show --stat for HEAD or an optional commit hash in the registered project path. Output is capped at 50KB.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              hash: { type: 'string', description: 'Optional commit hash. Defaults to HEAD.' },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_get_qa_results',
          description:
            'Get QA results for a specific prompt in a project. ' +
            'Returns run metadata and per-script results including pass/fail checks and failure details. ' +
            'Use this to diagnose QA failures or flaky results for a shipped prompt.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              prompt_number: { type: 'string', description: 'Prompt number to look up, e.g. "472" or "473a".' },
            },
            required: ['project', 'prompt_number'],
          },
        },
        {
          name: 'orbit_get_qa_history',
          description:
            'Get recent QA run history for a project. ' +
            'Returns a summary of the last N runs with pass/fail/flaky counts per run. ' +
            'Useful for spotting trends or flaky patterns across recent prompts.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              limit: { type: 'number', description: 'Max runs to return. Default 10.' },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_handoff',
          description:
            'Use orbit_handoff for all handoff operations; never use orbit_get_context_file for files in the handoffs/ directory. ' +
            'Reads or writes category-specific session handoff files under context/handoffs/<category>.md. ' +
            'mode is optional and defaults to "write"; use mode="read" to retrieve or list handoffs. ' +
            'Use mode="update_project_default" to replace an override project\'s handoff rules, or mode="update_shared_default" with confirm=true to replace the shared rules for every project. ' +
            'The deprecated mode="update_default" alias updates project rules only and never shared rules. ' +
            'In write mode, chat should always provide content: the tool then acts as a dumb assembler, reading the project\'s resolved shared or override handoff default fresh, adding the chat-drafted current session summary, and preserving previous sessions. ' +
            'If content is omitted or blank, the tool falls back to lower-quality auto-generated summary content. ' +
            'orbit_get_context_file remains the primary tool for non-handoff context files.',
          inputSchema: {
            type: 'object',
            properties: {
              mode: { type: 'string', enum: ['read', 'write', 'update_project_default', 'update_shared_default', 'update_default'], description: 'Optional handoff operation. Defaults to "write". update_default is a deprecated alias for update_project_default only.' },
              project: { type: 'string', description: 'Project slug. Required for write and project-default update modes. Do not pass it for update_shared_default. Optional for read mode; omit with category to search all registered projects.' },
              category: { type: 'string', description: 'Optional handoff category, e.g. apollo or general. In write mode, omission asks before writing. In read mode, omission lists available handoffs.' },
              sessions: { type: 'integer', description: 'Read mode only. Optional number of most recent Session Summary blocks to return.' },
              content: { type: 'string', description: 'write mode: current session summary drafted by chat (tool assembles full file). Default-update modes: the full new standing handoff rules, without Session Summary blocks.' },
              confirm: { type: 'boolean', description: 'update_shared_default only. Must be explicitly true before Orbit will change the shared rules for every project on this machine.' },
              force: { type: 'boolean', description: 'write mode only. If true, skip the header integrity check and write the new session summary regardless. Use when the existing file has CRLF/encoding differences that cause a header mismatch. Does not skip content assembly.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_scaffold',
          description:
            'Scaffold missing Orbit context files for an existing project. ' +
            'Creates CLAUDE.md, GEMINI.md, AGENTS.md, and other required scaffold files if absent; inherited projects do not require context/handoff-default.md. ' +
            'Never overwrites existing files unless repair_handoff_default=true detects the old generated stub on an override project. Use dry_run=true to preview what would be created without writing anything.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              dry_run: { type: 'boolean', description: 'If true, report what would be created without writing anything. Default: false.' },
              repair_handoff_default: { type: 'boolean', description: 'Override projects only. If true, replace context/handoff-default.md only when it is the old generated placeholder stub. Inherit projects are skipped and customized defaults are left untouched.' },
              selected_files: {
                type: 'array',
                description: 'Optional scaffold manifest paths to create in addition to required files. Optional entries are never selected by default.',
                uniqueItems: true,
                items: { type: 'string', enum: getScaffoldFileEntries().filter((entry) => !entry.required).map((entry) => entry.path) },
              },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_queue_list',
          description: 'List queued prompts for a project, newest first. Default returns only active entries (pending + running + awaiting approval). Use status="all" for everything. Results are capped by "limit" (default 50) and include showing/total plus a notice when more exist — pass a larger limit or narrower status to page.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              status: { type: 'string', enum: ['pending', 'running', 'awaiting_approval', 'all'], description: 'Filter by status. Default: returns pending + running + awaiting_approval only.' },
              limit: { type: 'number', description: 'Max entries to return, newest first. Default 20, max 500. Larger limits may exceed the transport limit and be trimmed (the response says so via "degraded").' },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_pipeline_errors',
          description: 'Get structured list of failed pipeline errors for a project.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              limit: { type: 'number', description: 'Optional. Max rows to return. Default: 20.' },
              include_retried: { type: 'boolean', description: 'Optional. If true, include rows with FAILED_RETRIED state. Default: false.' },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_queue_prompt',
          description: 'Effort and ultracode overrides are stored in metadata and follow the shared spawn routing plan. Queue a prompt, answer a pending coordinator confirmation, or resolve a pending clean-worktree confirmation in place. Dependencies must use a standalone `depends_on: #N` line within the first 10 lines; dependency prose is rejected. A bare number means this project; prefix another project slug to depend across projects (`depends_on: orbit#5577`). Use clean_worktree_resolution to record a shared-worktree decision when queuing a prompt.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              guided_first_task: { type: 'boolean', description: 'For the guided first task, set true, use project qubic and specify a model for the connected agent.' },
              idempotency_key: { type: 'string', description: 'Optional retry key. Reuse on timeout to return the existing row. Without one, identical content from the same caller is deduplicated for 15 minutes. Responses include the key to retry with.' },
              effort: { type: ['string', 'null'], enum: ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', null], description: 'Per-prompt reasoning effort in metadata. Omit/null inherits the tier; default explicitly sends no effort flag. Validated against the resolved provider/model/harness.' },
              ultracode: { type: ['boolean', 'null'], description: 'Per-prompt Claude ultracode override. Omit/null inherits; false explicitly disables. Available only on capable Claude Code runs. Coordinator subtasks do not inherit this override.' },
              agent_review: { type: ['boolean', 'null'], description: "Per-prompt agent review toggle. true reviews this prompt's finished work on the reviewer model set in Settings → Model Tiers → Agent Review; false skips it. Omit/null follows the tier's Agent review switch. The review is not a prompt: no queue row, number or approval." },
              review_with_other_provider: { type: ['boolean', 'null'], description: "Orbit Swarm: when true, the finished work is reviewed read-only by a model from a different provider than the one that did it (a Codex reviewer for Claude work and the other way round). The result lands on the card and on any Bridge thread linked to this prompt. Needs settings.swarmCrossProviderReview; agent_review false still turns review off." },
              model: { type: 'string', description: 'Optional structured model override; omit to follow the tier.' },
              content: { type: 'string', description: 'Full prompt content to queue. For dependencies, use exactly `depends_on: #5` (or `depends_on: #5, #6`) as a standalone line within the first 10 lines; prose such as `Depends on Project Prompt #5` is rejected. A bare number resolves in this project; to wait on another project use its slug, e.g. `depends_on: orbit#5577`.' },
              confirm_id: { type: 'number', description: 'Existing pending_confirmation queue row ID to answer in place.' },
              confirmation_action: { type: 'string', enum: ['confirm-as-standard', 'confirm-as-coordinator', 'run-shared-worktree', 'go-back-and-edit', 'cancel'], description: 'Required with confirm_id.' },
              clean_worktree_resolution: { type: 'string', enum: ['run-shared-worktree'], description: 'Optional explicit user decision to preserve shared-worktree protections rather than require a clean repository for this prompt.' },
              complexity: { type: 'string', enum: ['low', 'medium', 'high', 'ludicrous', 'local'], description: 'Optional queue-level complexity. Ludicrous enrolls the session heartbeat watchdog. Local routes to the operator-s local model server at $0 and refuses to launch, rather than falling back to a paid model, when that server is unreachable.' },
              heartbeat_enabled: { type: 'boolean', description: 'Optional. Explicitly enroll this prompt in state-file heartbeat monitoring.' },
              heartbeat_path: { type: 'string', description: 'Project-relative heartbeat file path or glob. Required with heartbeat_enabled unless the project has heartbeat.defaultPath.' },
              diary: { type: 'boolean', description: 'Optional. Register and seed a watchable run diary. Explicit false disables the project diary.defaultEnabled setting.' },
              sandbox_session_id: { type: 'string', description: 'Optional. If provided, routes this prompt to the specified sandbox session instead of the live queue. Get active session IDs via orbit_list_sandbox_sessions.' },
              expected_outcome: { type: 'string', enum: ['commit', 'file_write', 'db_change', 'deploy', 'none'], description: "Optional. Expected objective artifact. If omitted, Orbit infers it and returns the choice at queue time; set it explicitly for investigation/document-only work." },
              outcome_paths: { type: 'string', description: "Optional JSON array of project-relative file paths for expected_outcome='file_write'." },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_bypass_queue_prompt',
          description: 'Run exactly one queued prompt while its project is paused. Works only during the global manual pause or that project\'s user pause; it leaves pause flags set and uses the normal isolated launch path. If no project concurrency lane is free, it leaves the prompt queued and reports no_lane_available.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              prompt_id: { type: 'number', description: 'The SQLite queue row ID to run while paused.' },
            },
            required: ['project', 'prompt_id'],
          },
        },
        {
          name: 'orbit_list_sandbox_sessions',
          description: 'List sandbox sessions for a project. Returns session ID, branch name, port, status (healthy/stopped/error), and creation time.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug. If omitted, returns sessions across all projects.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_cancel_prompt',
          description: 'Cancel a queued prompt by ID. Works on pending, pending_confirmation, pending_approval, waiting, awaiting_input, and needs_input prompts, and on finalizing_blocked prompts that have no attributable commit or unpublished work — running prompts cannot be cancelled via this tool.',
          inputSchema: {
            type: 'object',
            properties: {
              prompt_id: { type: 'number', description: 'The SQLite row ID of the prompt to cancel (shown in Queue tab or returned by orbit_queue_prompt).' },
              project: { type: 'string', description: 'Project slug.' },
            },
            required: ['prompt_id', 'project'],
          },
        },
        {
          name: 'orbit_edit_prompt',
          description: 'Edit effort/ultracode without content, a content revision, re-review or reapproval. Content is optional when effort/ultracode is supplied; revision/hash is required only for content changes. Replace the complete content of a non-running pending queue row in place. Requires the content hash or revision last read by the caller; preserves row identity and metadata, invalidates content-bound review/approval evidence, and schedules a fresh review when policy requires it.',
          inputSchema: {
            type: 'object',
            properties: {
              prompt_id: { type: 'number', description: 'The SQLite queue row ID to edit in place.' },
              project: { type: 'string', description: 'Project slug; must match the queue row.' },
              effort: { type: ['string', 'null'], enum: ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', null], description: 'Per-prompt reasoning effort in metadata. Omit/null inherits the tier; default explicitly sends no effort flag. Validated against the resolved provider/model/harness.' },
              ultracode: { type: ['boolean', 'null'], description: 'Per-prompt Claude ultracode override. Omit/null inherits; false explicitly disables. Available only on capable Claude Code runs. Coordinator subtasks do not inherit this override.' },
              content: { type: 'string', description: 'Complete replacement prompt content.' },
              expected_content_hash: { type: 'string', description: 'SHA-256 content hash returned by a prior edit/read. Required for content changes unless expected_content_revision is provided; omitted for effort-only edits.' },
              expected_content_revision: { type: 'number', description: 'Content revision returned by a prior edit/read. Required for content changes unless expected_content_hash is provided; omitted for effort-only edits.' },
              model: { type: 'string', description: 'Optional model override; supported for parity with dashboard editing.' },
            },
            required: ['prompt_id', 'project'],
          },
        },
        {
          name: 'orbit_amend_prompt',
          description: 'Send an attributed amendment to the exact live agent for a running queue row. amended:true means the PTY accepted the submission and the prompt of record was appended. Otherwise delivered:false reports queued or disconnected; use the returned messageId with GET /api/queue/:id/live-message-status?messageId=... to check later delivery or undelivered state. An exited exact session is refused.',
          inputSchema: {
            type: 'object',
            properties: {
              prompt_id: { type: 'number', description: 'The running SQLite queue row ID.' },
              project: { type: 'string', description: 'Project slug; must match the queue row.' },
              amendment: { type: 'string', description: 'Correction or additional instruction to deliver.' },
            },
            required: ['prompt_id', 'project', 'amendment'],
          },
        },
        {
          name: 'orbit_set_onboarding_milestone',
          description: 'Mark an onboarding milestone as complete. Only use during guided onboarding when the user has just completed the described phase. Valid keys: readyForIcons (Step 4 started — unlocks Sivants Studio), qubicPlayed (user finished playing Qubic). Other milestones (qubicBuilt, firstApolloAction, completedOnboarding) fire automatically from server code paths and are NOT settable via this tool.',
          inputSchema: {
            type: 'object',
            properties: {
              key: { type: 'string', enum: ['readyForIcons', 'qubicPlayed'] },
            },
            required: ['key'],
          },
        },
        {
          name: 'orbit_journey_log',
          description: 'Get the onboarding journey log for this Orbit account. Returns events for the latest session by default.',
          inputSchema: {
            type: 'object',
            properties: {
              session_id: { type: 'string', description: 'Session ID (optional). Omit to use the latest recorded session.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_server_status',
          description: 'Get dev server status (running/stopped/crashed) for one project or all projects.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug (optional). Omit for all projects.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_server_register',
          description: 'Register a dev server config entry for a project. Duplicate names are rejected unless overwrite is true. Every new entry or overwrite raises a confirmation card showing the command, working directory and env key names; nothing is stored until the operator approves. Project-scoped sessions may register only for their own project.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              name: { type: 'string', description: 'Server name.' },
              command: { type: 'string', description: 'Legacy compatibility command. It is never executable on WSL without classification and approval.' },
              commandSpec: { type: 'object', description: 'Versioned typed managed-server CommandSpecV1 record.' },
              cwd: { type: 'string', description: 'Working directory, relative to the project root. Defaults to ".".' },
              port: { type: 'number', description: 'Expected server port.' },
              autostart: { type: 'boolean', description: 'Whether Orbit should autostart this server.' },
              overwrite: { type: 'boolean', description: 'Replace an existing server with the same name. Defaults to false.', default: false },
            },
            required: ['project', 'name'],
            anyOf: [{ required: ['commandSpec'] }, { required: ['command'] }],
          },
        },
        {
          name: 'orbit_server_unregister',
          description: 'Remove a stopped dev server config entry from a project. Refuses while that server is running.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              name: { type: 'string', description: 'Server name.' },
            },
            required: ['project', 'name'],
          },
        },
        {
          name: 'orbit_server_start',
          description: 'Start one or all dev servers for a project.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              server: { type: 'string', description: 'Server name (optional). Omit to start all servers for the project.' },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_server_stop',
          description: 'Stop one or all dev servers for a project.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              server: { type: 'string', description: 'Server name (optional). Omit to stop all servers for the project.' },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_server_logs',
          description: 'Tail the log output from a dev server process.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              server: { type: 'string', description: 'Server name.' },
              lines: { type: 'number', description: 'Number of log lines to return (default 50).' },
            },
            required: ['project', 'server'],
          },
        },
        {
          name: 'orbit_vault_list',
          description:
            'List all secrets stored in the Orbit vault. ' +
            'Returns service names, labels, project associations, and dates. ' +
            'Returns the full list with no pagination or omittedItems marker. ' +
            'NEVER returns key values — metadata only.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'orbit_vault_get',
          description:
            'Get masked metadata for a vault service by default. Prefer vaultEnv on orbit_exec_shell or orbit_run_script so secret values never cross MCP. ' +
            'Legacy full-value retrieval requires unmask:true and is written to the vault-access audit log.',
          inputSchema: {
            type: 'object',
            properties: {
              service: { type: 'string', description: 'Service name (e.g. "anthropic", "openai").' },
              unmask: { type: 'boolean', description: 'Explicitly return the full value for legacy callers. This access is audit-logged.' },
            },
            required: ['service'],
          },
        },
        {
          name: 'orbit_vault_search',
          description:
            'Search the Orbit vault by partial service or label match. Returns matching metadata entries, and when exactly one match is found also includes the decrypted value. Does not return values for multi-match results.',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Partial search text to match against service and label fields.' },
            },
            required: ['query'],
          },
        },
        {
          name: 'orbit_vault_set',
          description:
            'Create a new secret in the Orbit vault. Write-only — cannot overwrite or delete existing entries. ' +
            'Use orbit_vault_list to check for conflicts first.',
          inputSchema: {
            type: 'object',
            properties: {
              service: { type: 'string', description: 'Vault service name (e.g. "orbit-discord").' },
              key: { type: 'string', description: 'Key name within the service (e.g. "BOT_TOKEN").' },
              value: { type: 'string', description: 'The secret value to store.' },
              project: { type: 'string', description: 'Project slug to scope the entry. If omitted, stored as GLOBAL.' },
              label: { type: 'string', description: 'Human-readable description for the vault UI.' },
            },
            required: ['service', 'key', 'value'],
          },
        },
        {
          name: 'orbit_mcp_detect_services',
          description:
            'Scan the Orbit vault for recognized service keys and report which external MCP servers are available. ' +
            'Returns service names, categories, MCP URLs, and availability status. Does not return API keys or credentials.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'orbit_mcp_get_service_url',
          description:
            'Get the MCP server URL for a specific service. Returns the public URL and indicates authentication is required, ' +
            'but does not provide the credentials themselves.',
          inputSchema: {
            type: 'object',
            properties: {
              service: { type: 'string', description: 'Service name (e.g. "supabase", "stripe").' },
            },
            required: ['service'],
          },
        },
        {
          name: 'orbit_vault_detect_services',
          description:
            'Alias for orbit_mcp_detect_services. Scans vault for recognized service keys and reports MCP availability. ' +
            'Does not return API keys or credentials.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'orbit_chat_send',
          description:
            'Send a message to the Orbit chat and get a complete response. ' +
            'Uses API keys stored in the vault. Specify a project for context scoping. ' +
            'Returns the full assistant response text and token usage. ' +
            'Spend is tracked per session — after $1.00 accumulated, pass confirm_spend: true to ask the operator (dashboard approval) for another $1.00.',
          inputSchema: {
            type: 'object',
            properties: {
              project:       { type: 'string',  description: 'Project slug for context scoping.' },
              message:       { type: 'string',  description: 'The message to send.' },
              provider:      { type: 'string',  description: 'AI provider: anthropic, openai, google, or local. Defaults to anthropic.' },
              model:         { type: 'string',  description: 'Model ID. Defaults to provider\'s first model.' },
              confirm_spend: { type: 'boolean', description: 'After the per-session cap is reached, set to true to ask the operator to approve another $1.00 on the Orbit dashboard. It does not lift the cap by itself.' },
            },
            required: ['project', 'message'],
          },
        },
        {
          name: 'orbit_chat_history',
          description:
            'Retrieve chat conversation history for an Orbit project. ' +
            'Returns recent conversations with previews, or full conversation details by ID.',
          inputSchema: {
            type: 'object',
            properties: {
              project:         { type: 'string', description: 'Project name to retrieve chat history for.' },
              conversation_id: { type: 'string', description: 'Optional: specific conversation ID to retrieve full details.' },
              limit:           { type: 'number', description: 'Max conversations to return (default 10).' },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_web_fetch',
          description:
            'Fetch a public web URL and return the page content as clean plain text (HTML stripped). ' +
            'Use for browsing documentation, checking URLs, reading articles, fetching API responses. ' +
            'Public internet only: localhost, private-network and link-local addresses are refused, including via redirects. Supports http and https.',
          inputSchema: {
            type: 'object',
            properties: {
              url:      { type: 'string',  description: 'The URL to fetch.' },
              maxChars: { type: 'number',  description: 'Maximum characters to return (default 20000, max 50000).' },
            },
            required: ['url'],
          },
        },
        {
          name: 'orbit_tasks_create',
          description: 'Create a task in Orbit. Stores the task via the local /tasks REST API and returns the created task object.',
          inputSchema: {
            type: 'object',
            properties: {
              text: { type: 'string', description: 'Task text.' },
              project: { type: 'string', description: 'Optional project slug to associate with the task.' },
            },
            required: ['text'],
          },
        },
        {
          name: 'orbit_tasks_update',
          description: 'Update an Orbit task. Sends the provided fields to the local /tasks/:id REST API and returns the updated task object.',
          inputSchema: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Task ID.' },
              text: { type: 'string', description: 'Updated task text.' },
              done: { type: 'boolean', description: 'Updated completion state.' },
              project: { type: 'string', description: 'Updated project slug.' },
            },
            required: ['id'],
          },
        },
        {
          name: 'orbit_tasks_delete',
          description: 'Delete an Orbit task via the local /tasks/:id REST API and return a deletion acknowledgement.',
          inputSchema: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Task ID.' },
            },
            required: ['id'],
          },
        },
        {
          name: 'orbit_backlog_add',
          description: 'Save one to five backlog cards in the authenticated project. Never creates or queues a prompt. Source run is taken from this session. Secret-shaped text is refused.',
          inputSchema: { type: 'object', additionalProperties: false, properties: {
            project: { type: 'string' },
            cards: { type: 'array', minItems: 1, maxItems: 5, items: { type: 'object', additionalProperties: false,
              properties: { title: { type: 'string', maxLength: 160 }, body: { type: 'string', description: 'At most 8 KB UTF-8.' }, kind: { type: 'string', enum: ['issue', 'tech_debt', 'deferred', 'idea'] } }, required: ['title', 'body', 'kind'] } },
          }, required: ['cards'] },
        },
        {
          name: 'orbit_backlog_list',
          description: 'List capped backlog and open Work cards in the authenticated project, newest first. Read only.',
          inputSchema: { type: 'object', additionalProperties: false, properties: { project: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 200 } }, required: [] },
        },
        {
          name: 'orbit_card_comment',
          description: 'Add a comment to a Work card in the authenticated project. Cannot move, accept, send back, approve or queue work.',
          inputSchema: { type: 'object', additionalProperties: false, properties: { project: { type: 'string' }, card_key: { type: 'string' }, body: { type: 'string', description: 'Comment, at most 8 KB UTF-8; secrets rejected.' } }, required: ['card_key', 'body'] },
        },
        {
          name: 'orbit_brainstorm_save',
          description: 'Brainstorm sessions only: replace the brief (markdown, at most 16 KB) and the 0–12 starter cards of the draft this agent session was launched with. Refused for every other session, queued runs and Apollo. Never creates a project, writes files or adds Work board cards. Secret-shaped text is refused.',
          inputSchema: { type: 'object', additionalProperties: false, properties: {
            draftId: { type: 'string' },
            brief: { type: 'string', description: 'The whole brief as markdown, at most 16 KB.' },
            cards: { type: 'array', maxItems: 12, items: { type: 'object', additionalProperties: false,
              properties: { title: { type: 'string', maxLength: 160 }, body: { type: 'string', description: 'At most 8 KB UTF-8.' }, kind: { type: 'string', enum: ['issue', 'tech_debt', 'deferred', 'idea'] } }, required: ['title', 'body', 'kind'] } },
            project: { type: 'object', additionalProperties: false, properties: { name: { type: 'string', maxLength: 80 }, slug: { type: 'string', maxLength: 40, pattern: '^[a-z0-9-]+$' } }, required: ['name', 'slug'] },
          }, required: ['draftId', 'brief', 'cards'] },
        },
        {
          name: 'orbit_brainstorm_get',
          description: 'Brainstorm sessions only: read the saved brief and cards of the draft this agent session was launched with. Read only; refused for every other caller.',
          inputSchema: { type: 'object', additionalProperties: false, properties: { draftId: { type: 'string' } }, required: ['draftId'] },
        },
        {
          name: 'orbit_brainstorm_commit',
          description: 'Brainstorm sessions only: ask the user to approve turning the saved draft this agent session was launched with into a project. Raises one approval card on the Orbit dashboard listing the project, context/brief.md and every starter card; nothing is created until the user approves it. Refused for every other session, queued runs and Apollo.',
          inputSchema: { type: 'object', additionalProperties: false, properties: { draftId: { type: 'string' } }, required: ['draftId'] },
        },
        ...BOARD_MCP_TOOL_DEFINITIONS,
        ...HOST_SENSITIVE_READ_TOOL_DEFINITIONS,
        ...SECURITY_MCP_TOOL_DEFINITIONS,
        ...TRIAGE_MCP_TOOL_DEFINITIONS,
        ...ITSAPLAN_MCP_TOOL_DEFINITIONS,
        ...LEDGER_TOOL_DEFINITIONS,
        ...AGENT_WORK_TOOL_DEFINITIONS,
        ...AGENT_ACTIVITY_TOOL_DEFINITIONS,
        {
          name: 'orbit_image_generate',
          description: 'Generate an image using Sivants Studio. Calls the local Sivants Studio server. Returns file path and HTTP URL. Sivants Studio must be configured in the canonical Orbit config file. Spend is tracked per session — after $1.00 accumulated, pass confirm_spend: true to ask the operator (dashboard approval) for another $1.00.',
          inputSchema: {
            type: 'object',
            properties: {
              prompt:        { type: 'string',  description: 'Text prompt describing the image to generate.' },
              provider:      { type: 'string',  description: 'Provider: flux (default), sdxl, recraft, dalle, gpt.' },
              project:       { type: 'string',  description: 'Project slug to save the image into (optional).' },
              output_path:   { type: 'string',  description: 'Absolute output directory path (optional).' },
              confirm_spend: { type: 'boolean', description: 'After the per-session cap is reached, set to true to ask the operator to approve another $1.00 on the Orbit dashboard. It does not lift the cap by itself.' },
              model:   { type: 'string', description: 'Model variant (provider-specific, optional).' },
              quality: { type: 'string', description: 'Image quality: low, medium, high (optional, GPT default: medium).' },
              size:    { type: 'number', description: 'Base output size in pixels (optional, default: 1024).' },
              style:   { type: 'string', description: 'Style modifier applied as prompt prefix (optional).' },
            },
            required: ['prompt'],
          },
        },
        {
          name: 'orbit_image_models',
          description: 'List available image generation models/providers in Sivants Studio.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'orbit_image_studio_restart',
          description:
            'Restart Sivants Studio\'s backend so it picks up server.js changes. Orbit restarts a backend it owns '
            + 'and delegates a PM2-owned backend to Image Studio\'s guarded PM2 command. '
            + 'Refuses while a generation, render or batch is in progress unless force: true.',
          inputSchema: {
            type: 'object',
            properties: {
              force: {
                type: 'boolean',
                description: 'Restart even while Sivants Studio reports a generation, render or batch in progress.',
              },
            },
            required: [],
          },
        },

        // ── IS Shared API (Phase 1B / #1743) — wrapper tools that relay to
        // Image Studio at localhost:4854/api/*. Apollo and any direct MCP
        // consumer use these to drive IS programmatically. See
        // context/core/apollo-is-integration.md for behavioral notes (provider
        // names are internal, deploymentMode interpretation, balance shape,
        // pass workflow, [ACTION:...] shim relationship).
        ...imageStudioLiveDefinitions,
        {
          name: 'is_health',
          description: 'Phase 1B IS Shared API. Check Image Studio health and return its health response.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'is_list_projects',
          description: 'Phase 1B IS Shared API. List all Sivants Studio projects with their output directories.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'is_get_settings',
          description: 'Phase 1B IS Shared API. Return the current Image Studio settings.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'is_get_provider_modes',
          description: 'Phase 1B IS Shared API. Return Image Studio provider availability.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'is_get_transactions',
          description: 'Phase 1B IS Shared API. Get the user\'s Sivants Studio credit transaction history.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'is_get_img_pricing',
          description: 'Phase 1B IS Shared API. Get Sivants Studio image pricing.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'is_get_video_pricing',
          description: 'Phase 1B IS Shared API. Get Sivants Studio video pricing.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'is_list_videos',
          description: 'Phase 1B IS Shared API. List videos for an Sivants Studio project output directory.',
          inputSchema: {
            type: 'object',
            properties: {
              projectId: { type: 'string', description: 'Project id (slug).' },
              outputDir: { type: 'string', description: 'Absolute project output directory.' },
            },
            required: ['projectId', 'outputDir'],
          },
        },
        {
          name: 'is_list_worlds',
          description: 'Phase 1B IS Shared API. List worlds for an Sivants Studio project output directory.',
          inputSchema: {
            type: 'object',
            properties: {
              projectId: { type: 'string', description: 'Project id (slug).' },
              outputDir: { type: 'string', description: 'Absolute project output directory.' },
            },
            required: ['projectId', 'outputDir'],
          },
        },
        {
          name: 'is_list_icon_sessions',
          description: 'Phase 1B IS Shared API. List Sivants Studio icon-generation sessions.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'is_get_provider_status',
          description: 'Phase 1B IS Shared API. Return Image Studio provider availability.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'is_save_projects',
          description: 'Phase 1B IS Shared API. Save the Sivants Studio project list.',
          inputSchema: {
            type: 'object',
            properties: {
              projects: { type: 'array', items: { type: 'object' }, description: 'Complete Sivants Studio project list.' },
            },
            required: ['projects'],
          },
        },
        {
          name: 'is_save_icon_session',
          description: 'Phase 1B IS Shared API. Save an Sivants Studio icon-generation session.',
          inputSchema: {
            type: 'object',
            properties: {
              session: { type: 'object', description: 'Icon-generation session to save.' },
            },
            required: ['session'],
          },
        },
        {
          name: 'is_set_active_icon_session',
          description: 'Phase 1B IS Shared API. Set the active Sivants Studio icon-generation session.',
          inputSchema: {
            type: 'object',
            properties: {
              sessionId: { type: 'string', description: 'Icon-generation session id.' },
            },
            required: ['sessionId'],
          },
        },
        {
          name: 'is_create_character',
          description: 'Phase 1B IS Shared API. Create an Sivants Studio Character Library entry.',
          inputSchema: {
            type: 'object',
            properties: {
              name:         { type: 'string', description: 'Character name.' },
              notes: { type: 'string', maxLength: 500, description: 'Character notes.' },
              reference_images: {
                type: 'array', minItems: 1, maxItems: 4,
                description: 'Reference images; exactly one primary. New images require dataUri and must be at least 300px on both sides. Updates may retain existing paths.',
                items: {
                  type: 'object',
                  properties: {
                    dataUri: { type: 'string', pattern: '^data:image/' },
                    path: { type: 'string' },
                    angle: { type: 'string', enum: ['front', 'profile', '45deg', 'back', 'other'] },
                    is_primary: { type: 'boolean' },
                  },
                  required: ['angle', 'is_primary'],
                  anyOf: [{ required: ['dataUri'] }, { required: ['path'] }],
                },
              },
            },
            required: ['name', 'reference_images'],
          },
        },
        {
          name: 'is_update_character',
          description: 'Phase 1B IS Shared API. Update an Sivants Studio Character Library entry.',
          inputSchema: {
            type: 'object',
            properties: {
              id:           { type: 'string', description: 'Character id.' },
              name:         { type: 'string', description: 'Updated character name.' },
              notes: { type: 'string', maxLength: 500, description: 'Character notes.' },
              reference_images: {
                type: 'array', minItems: 1, maxItems: 4,
                description: 'Reference images; exactly one primary. New images require dataUri and must be at least 300px on both sides. Updates may retain existing paths.',
                items: {
                  type: 'object',
                  properties: {
                    dataUri: { type: 'string', pattern: '^data:image/' },
                    path: { type: 'string' },
                    angle: { type: 'string', enum: ['front', 'profile', '45deg', 'back', 'other'] },
                    is_primary: { type: 'boolean' },
                  },
                  required: ['angle', 'is_primary'],
                  anyOf: [{ required: ['dataUri'] }, { required: ['path'] }],
                },
              },
            },
            required: ['id'],
          },
        },
        {
          name: 'is_save_pass_metadata',
          description: 'Phase 1B IS Shared API. Save pass metadata for an Sivants Studio project output directory.',
          inputSchema: {
            type: 'object',
            properties: {
              outputDir: { type: 'string', description: 'Absolute project output directory.' },
              metadata:  { type: 'object', description: 'Pass metadata to save.' },
            },
            required: ['outputDir', 'metadata'],
          },
        },
        {
          name: 'is_save_winners',
          description: 'Phase 1B IS Shared API. Save the winning image paths for an Sivants Studio project output directory.',
          inputSchema: {
            type: 'object',
            properties: {
              projectId: { type: 'string', description: 'Project id (slug).' },
              outputDir: { type: 'string', description: 'Absolute project output directory.' },
              winners:   { type: 'array', items: { type: 'string' }, description: 'Winning image paths.' },
            },
            required: ['projectId', 'outputDir', 'winners'],
          },
        },
        {
          name: 'is_get_balance',
          description: 'Phase 1B IS Shared API. Return the Image Studio credit balance response.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'is_generate_image',
          description: 'Phase 1B IS Shared API. Generate an image through Image Studio. Supports workspace-scoped structural image-to-image references or style references, plus exact output dimensions. Style mode runs FLUX1.1 [pro] through /api/refine and refuses other requested models/providers; use structural mode for another model. The optional styleId may be created with is_create_recraft_style. Returns generated image paths and verified model/endpoint metadata when generation completes. Paid: counts against the per-session spend cap shared with orbit_image_generate and orbit_chat_send (priced from the Image Studio rate card, or $0.04 per image when it has no rate). Once the cap is reached, pass confirm_spend: true to ask the operator (dashboard approval) for another $1.00.',
          inputSchema: {
            type: 'object',
            properties: {
              confirm_spend: { type: 'boolean', description: 'After the per-session spend cap or call limit is reached, set to true to ask the operator to approve more on the Orbit dashboard. It does not lift the cap by itself.' },
              outputDir: { type: 'string', description: 'Absolute output directory in Image Studio.' },
              prompt:                { type: 'string',  description: 'Image prompt.' },
              model:                 { type: 'string',  description: 'Model key (e.g. flux-schnell, flux-pro, recraft-v3, gpt-image-1-5). Omit only for a style reference to use FLUX1.1 [pro].' },
              provider:              { type: 'string',  description: 'Optional provider key. Style references only support FAL for FLUX1.1 [pro].' },
              aspectRatio:           { type: 'string',  enum: ['square', 'landscape', 'portrait'], description: 'Output aspect ratio.' },
              width:                 { type: 'integer', minimum: 64, maximum: 4096, description: 'Exact output width in pixels. Provide together with height; exact dimensions take precedence over aspectRatio.' },
              height:                { type: 'integer', minimum: 64, maximum: 4096, description: 'Exact output height in pixels. Provide together with width; exact dimensions take precedence over aspectRatio.' },
              imagePath:             { type: 'string', description: 'Optional absolute path to a PNG, JPEG, or WEBP reference image inside a configured workspace or explicit image-path allowlist.' },
              referenceMode:         { type: 'string', enum: ['structural', 'style'], description: 'How to use imagePath: structural locks layout/composition through image-to-image; style supplies loose visual guidance with FLUX1.1 [pro] only and refuses other requested models/providers. Default structural.' },
              strength:              { type: 'number', minimum: 0, maximum: 1, description: 'Structural image-to-image deviation strength (0 preserves the source most strictly; 1 permits the most change; default 0.75). Not used in style mode.' },
              count:                 { type: 'number',  description: 'Number of images to generate (1–4, default 1).' },
              styleId:               { type: 'string',  description: 'Recraft style id (Recraft only).' },
            },
            required: ['prompt'],
            anyOf: [{ required: ['aspectRatio'] }, { required: ['width', 'height'] }],
          },
        },
        {
          name: 'is_generate_video',
          description: 'Phase 1B IS Shared API. Generate a video through Image Studio. Paid: Orbit has no price for this call, so it is refused once the per-session spend cap is reached and is limited to 10 calls per session. Pass confirm_spend: true to ask the operator (dashboard approval) to allow more.',
          inputSchema: {
            type: 'object',
            properties: {
              confirm_spend: { type: 'boolean', description: 'After the per-session spend cap or call limit is reached, set to true to ask the operator to approve more on the Orbit dashboard. It does not lift the cap by itself.' },
              provider:  { type: 'string', description: 'Sivants Studio video provider key.' },
              prompt:    { type: 'string', description: 'Video-generation prompt.' },
              imageToVideo:  { type: 'string', pattern: '^data:image/', description: 'Optional base64 image data URI for image-to-video generation; HTTP URLs are not accepted.' },
              duration:  { type: 'number', description: 'Optional video duration.' },
              projectId: { type: 'string', description: 'Optional project id (slug).' },
              outputDir: { type: 'string', description: 'Optional output directory.' },
            },
            required: ['provider', 'prompt'],
          },
        },
        {
          name: 'is_world_gen_start',
          description: 'Phase 1B IS Shared API. Start world generation through Image Studio. Paid: Orbit has no price for this call, so it is refused once the per-session spend cap is reached and is limited to 10 calls per session. Pass confirm_spend: true to ask the operator (dashboard approval) to allow more.',
          inputSchema: {
            type: 'object',
            properties: {
              confirm_spend: { type: 'boolean', description: 'After the per-session spend cap or call limit is reached, set to true to ask the operator to approve more on the Orbit dashboard. It does not lift the cap by itself.' },
              outputDir: { type: 'string', description: 'Absolute output directory in Image Studio.' },
              textPrompt:    { type: 'string', description: 'World-generation prompt.' },
              projectId: { type: 'string', description: 'Optional project id (slug).' },
            },
            required: ['textPrompt'],
          },
        },
        {
          name: 'is_skybox_generate',
          description: 'Phase 1B IS Shared API. Generate a skybox through Image Studio. Paid: Orbit has no price for this call, so it is refused once the per-session spend cap is reached and is limited to 10 calls per session. Pass confirm_spend: true to ask the operator (dashboard approval) to allow more.',
          inputSchema: {
            type: 'object',
            properties: {
              confirm_spend: { type: 'boolean', description: 'After the per-session spend cap or call limit is reached, set to true to ask the operator to approve more on the Orbit dashboard. It does not lift the cap by itself.' },
              outputDir: { type: 'string', description: 'Absolute output directory in Image Studio.' },
              prompt:  { type: 'string', description: 'Skybox-generation prompt.' },
              styleId: { type: 'string', description: 'Skybox style id from Blockade style metadata.' },
            },
            required: ['prompt', 'styleId'],
          },
        },
        {
          name: 'is_generate_icon_batch',
          description: 'Phase 1B IS Shared API. Generate an icon batch through Image Studio. Paid: Orbit has no price for this call, so it is refused once the per-session spend cap is reached and is limited to 10 calls per session. Pass confirm_spend: true to ask the operator (dashboard approval) to allow more.',
          inputSchema: {
            type: 'object',
            properties: {
              confirm_spend: { type: 'boolean', description: 'After the per-session spend cap or call limit is reached, set to true to ask the operator to approve more on the Orbit dashboard. It does not lift the cap by itself.' },
              outputDir: { type: 'string', description: 'Absolute output directory in Image Studio.' },
              sessionId: { type: 'string', description: 'Icon-generation session id.' },
              icons: {
                type: 'array', minItems: 1,
                description: 'Icons with individual names and generation prompts.',
                items: {
                  type: 'object',
                  properties: { name: { type: 'string' }, prompt: { type: 'string' } },
                  required: ['name', 'prompt'],
                  additionalProperties: false,
                },
              },
              provider:  { type: 'string', description: 'Sivants Studio provider key.' },
              style:     { type: 'string', description: 'Optional icon style.' },
            },
            required: ['sessionId', 'icons', 'provider'],
          },
        },
        {
          name: 'is_pixelart_generate',
          description: 'Generate one of Image Studio\'s nine Pixel Art asset types from an already-scoped structured plan. This skips chat classification, reuses the native PixelLab routes and their entitlement/provider validation, and returns either completed output or an explicit gate such as object-1dir candidate review. Paid: Orbit has no price for this call, so it is refused once the per-session spend cap is reached and is limited to 10 calls per session. Pass confirm_spend: true to ask the operator (dashboard approval) to allow more.',
          inputSchema: {
            type: 'object',
            properties: {
              confirm_spend: { type: 'boolean', description: 'After the per-session spend cap or call limit is reached, set to true to ask the operator to approve more on the Orbit dashboard. It does not lift the cap by itself.' },
              tool: {
                type: 'string',
                enum: ['tileset-topdown', 'tileset-sidescroller', 'tileset-isometric', 'map-objects', 'object-1dir', 'object-8dir', 'object-states', 'object-animation', 'sprites'],
                description: 'Exact Pixel Art generator to invoke.',
              },
              params: {
                type: 'object',
                description: 'Tool-scoped plan. The selected variant must match the chosen tool.',
                oneOf: [
                  {
                    title: 'tileset-topdown',
                    properties: {
                      lower_description: { type: 'string', minLength: 1, maxLength: 2000 },
                      upper_description: { type: 'string', minLength: 1, maxLength: 2000 },
                      transition_description: { type: 'string', maxLength: 2000 },
                      tile_size: { type: 'integer', enum: [16, 32] },
                      outline: { type: ['string', 'null'], enum: [null, 'single color black outline', 'single color outline', 'selective outline', 'lineless'] },
                      shading: { type: ['string', 'null'], enum: [null, 'flat shading', 'basic shading', 'medium shading', 'detailed shading', 'highly detailed shading'] },
                      detail: { type: ['string', 'null'], enum: [null, 'low detail', 'medium detail', 'highly detailed'] },
                      text_guidance_scale: { type: 'number', minimum: 1, maximum: 20 },
                      tile_strength: { type: 'number', minimum: 0.1, maximum: 2 },
                      tileset_adherence: { type: 'integer', minimum: 0, maximum: 500 },
                      tileset_adherence_freedom: { type: 'integer', minimum: 0, maximum: 900 },
                      transition_size: { type: 'number', enum: [0, 0.25, 0.5, 1] },
                      seed: { type: ['integer', 'null'] },
                    },
                    required: ['lower_description', 'upper_description', 'transition_description', 'tile_size', 'outline', 'shading', 'detail', 'text_guidance_scale', 'tile_strength', 'tileset_adherence', 'tileset_adherence_freedom', 'transition_size', 'seed'],
                    additionalProperties: false,
                  },
                  {
                    title: 'tileset-sidescroller',
                    properties: {
                      lower_description: { type: 'string', minLength: 1, maxLength: 2000 },
                      lower_base_tile_id: { type: ['string', 'null'], maxLength: 2000 },
                      transition_description: { type: 'string', maxLength: 2000 },
                      tile_size: { type: 'integer', enum: [16, 32] },
                      outline: { type: ['string', 'null'], enum: [null, 'single color black outline', 'single color outline', 'selective outline', 'lineless'] },
                      shading: { type: ['string', 'null'], enum: [null, 'flat shading', 'basic shading', 'medium shading', 'detailed shading', 'highly detailed shading'] },
                      detail: { type: ['string', 'null'], enum: [null, 'low detail', 'medium detail', 'highly detailed'] },
                      text_guidance_scale: { type: 'number', minimum: 1, maximum: 20 },
                      tile_strength: { type: 'number', minimum: 0.1, maximum: 2 },
                      tileset_adherence: { type: 'integer', minimum: 0, maximum: 500 },
                      tileset_adherence_freedom: { type: 'integer', minimum: 0, maximum: 900 },
                      transition_size: { type: 'number', enum: [0, 0.25, 0.5, 1] },
                      seed: { type: ['integer', 'null'] },
                    },
                    required: ['lower_description', 'lower_base_tile_id', 'transition_description', 'tile_size', 'outline', 'shading', 'detail', 'text_guidance_scale', 'tile_strength', 'tileset_adherence', 'tileset_adherence_freedom', 'transition_size', 'seed'],
                    additionalProperties: false,
                  },
                  {
                    title: 'tileset-isometric',
                    properties: {
                      description: { type: 'string', minLength: 1, maxLength: 2000 },
                      image_size: { type: 'object', properties: { width: { type: 'integer', minimum: 16, maximum: 64 }, height: { type: 'integer', minimum: 16, maximum: 64 } }, required: ['width', 'height'], additionalProperties: false },
                      isometric_tile_shape: { type: 'string', enum: ['thick tile', 'thin tile', 'block'] },
                      text_guidance_scale: { type: 'number', minimum: 1, maximum: 20 },
                      outline: { type: 'string', enum: ['lineless', 'single color outline', 'selective outline'] },
                      shading: { type: 'string', enum: ['flat shading', 'basic shading', 'medium shading', 'detailed shading', 'highly detailed shading'] },
                      detail: { type: 'string', enum: ['low detail', 'medium detail', 'highly detailed'] },
                      isometric_tile_size: { type: 'integer', enum: [16, 32] },
                      seed: { type: ['integer', 'null'] },
                      init_image_strength: { type: 'integer', minimum: 1, maximum: 999 },
                    },
                    required: ['description', 'image_size', 'isometric_tile_shape', 'text_guidance_scale', 'outline', 'shading', 'detail', 'isometric_tile_size', 'seed', 'init_image_strength'],
                    additionalProperties: false,
                  },
                  {
                    title: 'map-objects',
                    properties: {
                      description: { type: 'string', minLength: 1, maxLength: 2000 },
                      image_size: { type: 'object', properties: { width: { type: 'integer', minimum: 32, maximum: 400 }, height: { type: 'integer', minimum: 32, maximum: 400 } }, required: ['width', 'height'], additionalProperties: false },
                      view: { type: 'string', enum: ['low top-down', 'high top-down', 'side'] },
                      outline: { type: 'string', enum: ['single color outline', 'selective outline', 'lineless'] },
                      shading: { type: 'string', enum: ['flat shading', 'basic shading', 'medium shading', 'detailed shading'] },
                      detail: { type: 'string', enum: ['low detail', 'medium detail', 'high detail'] },
                      text_guidance_scale: { type: 'number', minimum: 1, maximum: 20 },
                      seed: { type: ['integer', 'null'], minimum: 0 },
                    },
                    required: ['description', 'image_size', 'view', 'outline', 'shading', 'detail', 'text_guidance_scale', 'seed'],
                    additionalProperties: false,
                  },
                  { title: 'object-1dir', properties: { description: { type: 'string', minLength: 1, maxLength: 2000 }, view: { type: 'string', enum: ['top-down', 'sidescroller'] }, size: { type: 'integer', minimum: 32, maximum: 256 } }, required: ['description', 'view', 'size'], additionalProperties: false },
                  { title: 'object-8dir', properties: { description: { type: 'string', minLength: 1, maxLength: 2000 } }, required: ['description'], additionalProperties: false },
                  { title: 'object-states', properties: { sourceObjectId: { type: 'string', minLength: 1 }, edit_description: { type: 'string', minLength: 1, maxLength: 1000 }, seed: { type: ['integer', 'null'] } }, required: ['sourceObjectId', 'edit_description'], additionalProperties: false },
                  { title: 'object-animation', properties: { sourceObjectId: { type: 'string', minLength: 1 }, animation_description: { type: 'string', minLength: 1, maxLength: 2000 }, directions: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', enum: ['south', 'south-east', 'east', 'north-east', 'north', 'north-west', 'west', 'south-west'] } }, frame_count: { type: 'integer', minimum: 1, maximum: 128 } }, required: ['sourceObjectId', 'animation_description', 'directions'], additionalProperties: false },
                  { title: 'sprites', properties: { prompt: { type: 'string', minLength: 1, maxLength: 2000 }, size: { type: 'integer', enum: [32, 64, 128, 200] } }, required: ['prompt', 'size'], additionalProperties: false },
                ],
              },
              outputDir: { type: 'string', description: 'Absolute project output directory for generated images and large native-result manifests.' },
            },
            required: ['tool', 'params', 'outputDir'],
            additionalProperties: false,
          },
        },
        {
          name: 'is_refine_image',
          description: 'Phase 1B IS Shared API. Refine an image through Image Studio. Paid: counts against the per-session spend cap shared with orbit_image_generate and orbit_chat_send (priced from the Image Studio rate card, or $0.04 per image when it has no rate). Once the cap is reached, pass confirm_spend: true to ask the operator (dashboard approval) for another $1.00.',
          inputSchema: {
            type: 'object',
            properties: {
              confirm_spend: { type: 'boolean', description: 'After the per-session spend cap or call limit is reached, set to true to ask the operator to approve more on the Orbit dashboard. It does not lift the cap by itself.' },
              outputDir: { type: 'string', description: 'Absolute output directory in Image Studio.' },
              imageUrl: { type: 'string', description: 'Source image URL.' },
              prompt:   { type: 'string', description: 'Refinement instructions.' },
              mode: { type: 'string', enum: ['variations', 'direction', 'style'], description: 'Refinement mode; strength is fixed by the endpoint for each mode.' },
              numImages: { type: 'integer', minimum: 1, maximum: 4, description: 'Number of images (default 1).' },
            },
            required: ['imageUrl', 'prompt', 'mode'],
          },
        },
        {
          name: 'is_upscale_image',
          description: 'Phase 1B IS Shared API. Upscale an image through Image Studio. Paid: counts against the per-session spend cap shared with orbit_image_generate and orbit_chat_send (priced from the Image Studio rate card, or $0.04 per image when it has no rate). Once the cap is reached, pass confirm_spend: true to ask the operator (dashboard approval) for another $1.00.',
          inputSchema: {
            type: 'object',
            properties: {
              confirm_spend: { type: 'boolean', description: 'After the per-session spend cap or call limit is reached, set to true to ask the operator to approve more on the Orbit dashboard. It does not lift the cap by itself.' },
              outputDir: { type: 'string', description: 'Absolute output directory in Image Studio.' },
              imageUrl: { type: 'string', description: 'Source image URL.' },
              scale:    { type: 'number', description: 'Optional upscale factor.' },
            },
            required: ['imageUrl'],
          },
        },
        {
          name: 'is_editor_kontext_edit',
          description: 'Phase 1B IS Shared API. Edit an image with Kontext through Image Studio. Paid: counts against the per-session spend cap shared with orbit_image_generate and orbit_chat_send (priced from the Image Studio rate card, or $0.04 per image when it has no rate). Once the cap is reached, pass confirm_spend: true to ask the operator (dashboard approval) for another $1.00.',
          inputSchema: {
            type: 'object',
            properties: {
              confirm_spend: { type: 'boolean', description: 'After the per-session spend cap or call limit is reached, set to true to ask the operator to approve more on the Orbit dashboard. It does not lift the cap by itself.' },
              imageDataUri:  { type: 'string', pattern: '^data:image/', description: 'Source image as a base64 image data URI.' },
              prompt:    { type: 'string', description: 'Edit instructions.' },
            },
            required: ['imageDataUri', 'prompt'],
          },
        },
        {
          name: 'is_editor_inpaint',
          description: 'Phase 1B IS Shared API. Inpaint a masked area through Image Studio. Paid: counts against the per-session spend cap shared with orbit_image_generate and orbit_chat_send (priced from the Image Studio rate card, or $0.04 per image when it has no rate). Once the cap is reached, pass confirm_spend: true to ask the operator (dashboard approval) for another $1.00.',
          inputSchema: {
            type: 'object',
            properties: {
              confirm_spend: { type: 'boolean', description: 'After the per-session spend cap or call limit is reached, set to true to ask the operator to approve more on the Orbit dashboard. It does not lift the cap by itself.' },
              imageDataUri: { type: 'string', pattern: '^data:image/', description: 'Source image as a base64 image data URI.' },
              maskDataUri:  { type: 'string', pattern: '^data:image/', description: 'Mask as a base64 image data URI.' },
              prompt:   { type: 'string', description: 'Inpainting instructions.' },
            },
            required: ['imageDataUri', 'maskDataUri', 'prompt'],
          },
        },
        {
          name: 'is_editor_outpaint',
          description: 'Phase 1B IS Shared API. Expand an image beyond its original bounds through Image Studio. Paid: counts against the per-session spend cap shared with orbit_image_generate and orbit_chat_send (priced from the Image Studio rate card, or $0.04 per image when it has no rate). Once the cap is reached, pass confirm_spend: true to ask the operator (dashboard approval) for another $1.00.',
          inputSchema: {
            type: 'object',
            properties: {
              confirm_spend: { type: 'boolean', description: 'After the per-session spend cap or call limit is reached, set to true to ask the operator to approve more on the Orbit dashboard. It does not lift the cap by itself.' },
              imageDataUri: { type: 'string', pattern: '^data:image/', description: 'Source image as a base64 image data URI.' },
              expandPx: { type: 'number', exclusiveMinimum: 0, description: 'Positive number of pixels to expand.' },
              direction: { type: 'string', enum: ['all', 'left', 'right', 'top', 'bottom'], description: 'Direction to expand.' },
              prompt: { type: 'string', description: 'Outpainting instructions.' },
            },
            required: ['imageDataUri', 'expandPx', 'direction', 'prompt'],
          },
        },
        {
          name: 'is_editor_restore_photo',
          description: 'Phase 1B IS Shared API. Restore an old or damaged photo through Image Studio. Paid: counts against the per-session spend cap shared with orbit_image_generate and orbit_chat_send (priced from the Image Studio rate card, or $0.04 per image when it has no rate). Once the cap is reached, pass confirm_spend: true to ask the operator (dashboard approval) for another $1.00.',
          inputSchema: {
            type: 'object',
            properties: {
              confirm_spend: { type: 'boolean', description: 'After the per-session spend cap or call limit is reached, set to true to ask the operator to approve more on the Orbit dashboard. It does not lift the cap by itself.' },
              imageDataUri: { type: 'string', pattern: '^data:image/', description: 'Source image as a base64 image data URI.' },
              scratch:  { type: 'boolean', default: false, description: 'Repair scratches (default false).' },
              colorize: { type: 'boolean', default: false, description: 'Colorize the photo (default false).' },
            },
            required: ['imageDataUri'],
          },
        },
        {
          name: 'is_cancel_generation',
          description: 'Phase 1B IS Shared API. Cancel Sivants Studio generation. Cancels the active generation globally; per-generation cancellation is not supported.',
          inputSchema: {
            type: 'object',
            properties: {
            },
            required: [],
          },
        },
        {
          name: 'is_cancel_icon_generation',
          description: 'Phase 1B IS Shared API. Cancel the active Sivants Studio icon generation.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'is_delete_world',
          description: 'Phase 1B IS Shared API. Delete an Sivants Studio world.',
          inputSchema: {
            type: 'object',
            properties: {
              projectId: { type: 'string', description: 'Project slug for the worlds directory.' },
              outputDir: { type: 'string', description: 'Absolute output directory in Image Studio.' },
              worldId: { type: 'string', description: 'World id to delete.' },
            },
            required: ['worldId'],
          },
        },
        {
          name: 'is_delete_character',
          description: 'Phase 1B IS Shared API. Delete an Sivants Studio Character Library entry.',
          inputSchema: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Character id to delete.' },
            },
            required: ['id'],
          },
        },
        {
          name: 'is_delete_icon_generation',
          description: 'Phase 1B IS Shared API. Delete one icon image inside the specified output directory.',
          inputSchema: {
            type: 'object',
            properties: {
              outputDir: { type: 'string', description: 'Absolute output directory in Image Studio.' },
              projectId: { type: 'string', description: 'Project slug (default default).' },
              filePath: { type: 'string', description: 'Absolute icon file path inside outputDir.' },
              fileName: { type: 'string', description: 'Icon filename inside outputDir; alternative to filePath.' },
            },
            required: ['outputDir'],
            anyOf: [{ required: ['filePath'] }, { required: ['fileName'] }],
          },
        },
        {
          name: 'is_topup_credits',
          description: 'Phase 1B IS Shared API. Top up Sivants Studio credits. amount_cents is in US cents (500 = $5.00), at most 50000 ($500.00). This can charge a real payment method. Operator sessions only: project-scoped and read-only sessions are refused. Every top-up raises a confirmation card on the Orbit dashboard showing the dollar amount, and nothing is sent to Image Studio until the operator approves it.',
          inputSchema: {
            type: 'object',
            properties: {
              amount_cents: { type: 'integer', minimum: 1, maximum: 50000, description: 'Positive integer amount in US cents, at most 50000 ($500.00).' },
            },
            required: ['amount_cents'],
          },
        },
        {
          name: 'is_generate_image_b64',
          description: 'Phase 1B IS Shared API. Generate an image through Image Studio with optional workspace-scoped structural or style reference input and optional exact dimensions, then attempt to include the first generated local file as an inline MCP image. Style mode runs FLUX1.1 [pro] through /api/refine and refuses other requested models/providers; use structural mode for another model. Returns generated image paths and verified model/endpoint metadata when generation completes. Paid: counts against the per-session spend cap shared with orbit_image_generate and orbit_chat_send (priced from the Image Studio rate card, or $0.04 per image when it has no rate). Once the cap is reached, pass confirm_spend: true to ask the operator (dashboard approval) for another $1.00.',
          inputSchema: {
            type: 'object',
            properties: {
              confirm_spend: { type: 'boolean', description: 'After the per-session spend cap or call limit is reached, set to true to ask the operator to approve more on the Orbit dashboard. It does not lift the cap by itself.' },
              outputDir: { type: 'string', description: 'Absolute output directory in Image Studio.' },
              prompt:                { type: 'string',  description: 'Image prompt.' },
              model:                 { type: 'string',  description: 'Model key (e.g. flux-schnell, flux-pro, recraft-v3, gpt-image-1-5). Omit only for a style reference to use FLUX1.1 [pro].' },
              provider:              { type: 'string',  description: 'Optional provider key. Style references only support FAL for FLUX1.1 [pro].' },
              aspectRatio:           { type: 'string',  enum: ['square', 'landscape', 'portrait'], description: 'Output aspect ratio.' },
              width:                 { type: 'integer', minimum: 64, maximum: 4096, description: 'Exact output width in pixels. Provide together with height; exact dimensions take precedence over aspectRatio.' },
              height:                { type: 'integer', minimum: 64, maximum: 4096, description: 'Exact output height in pixels. Provide together with width; exact dimensions take precedence over aspectRatio.' },
              imagePath:             { type: 'string', description: 'Optional absolute path to a PNG, JPEG, or WEBP reference image inside a configured workspace or explicit image-path allowlist.' },
              referenceMode:         { type: 'string', enum: ['structural', 'style'], description: 'How to use imagePath: structural locks layout/composition through image-to-image; style supplies loose visual guidance with FLUX1.1 [pro] only and refuses other requested models/providers. Default structural.' },
              strength:              { type: 'number', minimum: 0, maximum: 1, description: 'Structural image-to-image deviation strength (0 preserves the source most strictly; 1 permits the most change; default 0.75). Not used in style mode.' },
              count:                 { type: 'number',  description: 'Number of images to generate (1–4, default 1). Only the first image is inlined as a base64 block; all paths are listed in the JSON.' },
              styleId:               { type: 'string',  description: 'Recraft style id (Recraft only).' },
            },
            required: ['prompt'],
            anyOf: [{ required: ['aspectRatio'] }, { required: ['width', 'height'] }],
          },
        },
        {
          name: 'is_generate_preview',
          description: 'Phase 1B IS Shared API. Generate a Flux Schnell preview through Image Studio. Paid: counts against the per-session spend cap shared with orbit_image_generate and orbit_chat_send (priced from the Image Studio rate card, or $0.04 per image when it has no rate). Once the cap is reached, pass confirm_spend: true to ask the operator (dashboard approval) for another $1.00.',
          inputSchema: {
            type: 'object',
            properties: {
              confirm_spend: { type: 'boolean', description: 'After the per-session spend cap or call limit is reached, set to true to ask the operator to approve more on the Orbit dashboard. It does not lift the cap by itself.' },
              outputDir: { type: 'string', description: 'Absolute output directory in Image Studio.' },
              prompt:      { type: 'string', description: 'Image prompt.' },
              aspectRatio: { type: 'string', enum: ['square', 'landscape', 'portrait'], description: 'Output aspect ratio (default square).' },
            },
            required: ['prompt'],
          },
        },
        {
          name: 'is_list_passes',
          description: 'Phase 1B IS Shared API. List image-generation passes for a project. Returns all passes; pagination is not supported.',
          inputSchema: {
            type: 'object',
            properties: {
              outputDir: { type: 'string', description: 'Absolute output directory in Image Studio.' },
              projectId: { type: 'string', description: 'Project id (slug).' },
            },
            required: ['projectId'],
          },
        },
        {
          name: 'is_get_pass',
          description: 'Phase 1B IS Shared API. Get a pass by id.',
          inputSchema: {
            type: 'object',
            properties: {
              outputDir: { type: 'string', description: 'Absolute output directory in Image Studio.' },
              passId: { type: 'string', description: 'Pass id.' },
            },
            required: ['passId'],
          },
        },
        {
          name: 'is_remove_background',
          description: 'Phase 1B IS Shared API. Remove the background from a local image through Image Studio.',
          inputSchema: {
            type: 'object',
            properties: {
              filePath: { type: 'string', description: 'Absolute path to the source image.' },
            },
            required: ['filePath'],
          },
        },
        {
          name: 'is_delete_pass',
          description: 'Phase 1B IS Shared API. Delete a pass and its associated image files.',
          inputSchema: {
            type: 'object',
            properties: {
              outputDir: { type: 'string', description: 'Absolute output directory in Image Studio.' },
              passId: { type: 'string', description: 'Pass id to delete.' },
            },
            required: ['passId', 'outputDir'],
          },
        },
        {
          name: 'is_character_list',
          description: 'Phase 1B IS Shared API. List characters in the IS Character Library.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'is_character_get',
          description: 'Phase 1B IS Shared API. Get one character from the IS Character Library by id.',
          inputSchema: {
            type: 'object',
            properties: {
              characterId: { type: 'string', description: 'Character id.' },
            },
            required: ['characterId'],
          },
        },
        {
          name: 'is_create_recraft_style',
          description: 'Create a Recraft style from a reference image. Its style_id may be passed to is_generate_image. Returns Image Studio\'s style-creation response.',
          inputSchema: {
            type: 'object',
            properties: {
              imagePath: {
                type: 'string',
                description: 'Absolute local path to the reference image.'
              },
              imageUrl: {
                type: 'string',
                description: 'Optional public URL of the reference image.'
              },
              imageDataUri: {
                type: 'string',
                description: 'Optional base64 data URI of the reference image.'
              }
            },
            required: [],
            anyOf: [{ required: ['imagePath'] }, { required: ['imageUrl'] }, { required: ['imageDataUri'] }]
          }
        },

        {
          name: 'orbit_write_context',
          description: "Write (or overwrite) a context file in a project's context directory. Creates the file if it doesn't exist. The name may include forward-slash subdirectories inside context/. Note: Do NOT use this tool for handoffs. Use orbit_handoff instead.",
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              name:    { type: 'string', description: 'File name or forward-slash relative path without .md extension (e.g. "tech-stack" or "handoffs/general").' },
              content: { type: 'string', description: 'Full file content as a string.' },
            },
            required: ['project', 'name', 'content'],
          },
        },
        {
          name: 'orbit_append_context',
          description: "Append content to a context file in a project's context directory. Creates the file if it doesn't exist. The name may include forward-slash subdirectories inside context/. Note: Do NOT use this tool for handoffs. Use orbit_handoff instead.",
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              name:    { type: 'string', description: 'File name or forward-slash relative path without .md extension (e.g. "tech-stack" or "handoffs/general").' },
              content: { type: 'string', description: 'Content to append to the file.' },
            },
            required: ['project', 'name', 'content'],
          },
        },
        {
          name: 'orbit_write_global_context',
          description: 'ONLY for truly cross-cutting docs that every project should read: design-principles, ux-rubric, workflow, onboarding-vision, user-profile. For handoffs, specs, audits, or anything project-specific — use orbit_write_context with a project parameter instead. When in doubt, use orbit_write_context. Write (or overwrite) a context file in the global context directory (the canonical global context directory). Global files are shared across all projects. The name may include forward-slash subdirectories inside the global context directory.',
          inputSchema: {
            type: 'object',
            properties: {
              name:    { type: 'string', description: 'File name or forward-slash relative path without .md extension (e.g. "user-profile" or "handoffs/general").' },
              content: { type: 'string', description: 'Full file content as a string.' },
            },
            required: ['name', 'content'],
          },
        },
        {
          name: 'orbit_append_global_context',
          description: 'Append content to a context file in the global context directory (the canonical global context directory). Global files are shared across all projects. The name may include forward-slash subdirectories inside the global context directory.',
          inputSchema: {
            type: 'object',
            properties: {
              name:    { type: 'string', description: 'File name or forward-slash relative path without .md extension (e.g. "user-profile" or "handoffs/general").' },
              content: { type: 'string', description: 'Content to append to the file.' },
            },
            required: ['name', 'content'],
          },
        },
        {
          name: 'orbit_open_url',
          description: 'Navigate the Browser tab in the Orbit project detail window to a URL. Switches to the Browser tab automatically. Use to open a webpage, web app, or local dev server URL directly in Orbit.',
          inputSchema: {
            type: 'object',
            properties: {
              url:     { type: 'string', description: 'The URL to navigate to. Must include protocol (https:// or http://).' },
              project: { type: 'string', description: 'Project slug. The Browser tab in that project\'s detail window will be navigated.' },
            },
            required: ['url', 'project'],
          },
        },
        {
          name: 'orbit_read_file',
          description:
            'Read a local file from disk. Images (png, jpg/jpeg, webp, gif) are returned as image content so the caller can see them, up to 5 MB each; anything larger is refused with its size. '
            + 'Other files return UTF-8 text (default) or base64-encoded binary. '
            + 'Readable locations are the Orbit data directory, registered project directories, the shared parent folder of two or more registered projects, and any folder the operator added to Settings → MCP Servers → "Extra folders chats can read". '
            + 'A refusal names the allowed roots. For text files over 200KB, returns a preview only — use startLine/endLine for specific ranges.',
          inputSchema: {
            type: 'object',
            properties: {
              project:       { type: 'string', description: 'Optional registered project slug for a relative path.' },
              path:          { type: 'string', description: 'Absolute path, or a path relative to the registered project.' },
              encoding:      { type: 'string', description: '"text" (default) for UTF-8 text, or "base64" for other binary/base64-encoded content. Image extensions always return image content.' },
              startLine:     { type: 'number', description: 'First line to return (1-based). Use with endLine for specific ranges of large files.' },
              endLine:       { type: 'number', description: 'Last line to return (1-based, inclusive). Use with startLine for specific ranges of large files.' },
              max_dimension: { type: 'number', description: 'Optional. For images, downscale so the longer edge is at most this many pixels before returning. Ignored for non-images.' },
            },
            required: ['path'],
          },
        },
        {
          name: 'orbit_list_files',
          description:
            'List files and directories at a given path, one bounded page at a time. Entries carry name, relativePath, type, size, and modified; '
            + 'the response reports truncated and a nextCursor when more entries remain — pass that cursor back as `cursor` for the next page. '
            + 'Same readable locations as orbit_read_file; a refusal names the allowed roots.',
          inputSchema: {
            type: 'object',
            properties: {
              path:   { type: 'string', description: 'Absolute path to the directory to list.' },
              depth:  { type: 'number', description: 'How many levels deep to recurse (default: 1, max: 3). Deeper levels flatten into relativePath.' },
              limit:  { type: 'number', description: `Entries per page (default 40, max ${MAX_MCP_LIST_LIMIT}). A page is trimmed to stay well under the response size limit.` },
              cursor: { type: 'string', description: 'Opaque cursor from a previous page\'s nextCursor. Omit for the first page.' },
            },
            required: ['path'],
          },
        },
        // ── File Write/Delete Tools ──
        {
          name: 'orbit_write_file',
          description: 'WARNING: OVERWRITES the ENTIRE file. All existing content is destroyed. Use orbit_edit_file or str_replace for partial changes. Project documentation publishes through Orbit\'s detached Git funnel; Source writes use the registered project path unless an explicit working_session handle is supplied. An authenticated operator may also write an explicitly selected destination outside every Git repository, which is returned as unversioned. Critical system files are blocked.',
          inputSchema: {
            type: 'object',
            properties: {
              project:           { type: 'string', description: 'Optional registered project slug for a relative path.' },
              path:              { type: 'string', description: 'Absolute path, or a path relative to the registered project.' },
              content:           { type: 'string', description: 'File content as a UTF-8 string.' },
              createDirectories: { type: 'boolean', description: 'Create parent directories if missing (max 3 levels). Default: false.' },
              force:             { type: 'boolean', description: 'Set to true to bypass the confirmation gate and intentionally overwrite a protected file. Default: false.' },
            },
            required: ['path', 'content'],
          },
        },
        {
          name: 'orbit_delete_file',
          description: 'Delete a file from disk. Only files within registered project directories or the canonical global context directory can be deleted. Critical files (COMPLETION_LOG.md, CLAUDE.md, .gitignore, package.json, etc.) are protected.',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Absolute path to the file to delete.' },
            },
            required: ['path'],
          },
        },
        // ── Project Config Tools ──
        {
          name: 'orbit_get_project_settings',
          description: 'Get all configuration values for a specific Orbit project. Use this to inspect current settings (e.g. vercelProjectId, neon_connection_string) before writing.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Orbit project slug (e.g. "orbit", "hfi").' },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_set_project_setting',
          description: 'Set a configuration value for a specific Orbit project. Use this instead of asking the user to edit config.json manually. Protected keys (path, slug, id, color, colorIndex) cannot be overwritten. Snake_case aliases (e.g. "vercel_project_id") are auto-normalized to camelCase; dotted project settings (e.g. "findings.briefing") are stored under project.settings.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Orbit project slug.' },
              key: { type: 'string', description: 'Config key to set (e.g. "vercelProjectId", "railwayProjectId", or "findings.briefing"). Snake_case aliases are auto-normalized; dotted settings are stored under project.settings.' },
              value: { description: 'Value to set — string, number, boolean, or object.' },
            },
            required: ['project', 'key', 'value'],
          },
        },
        // ── Vercel Deploy Tools ──
        {
          name: 'orbit_vercel_list_projects',
          description: 'List Vercel projects. Requires VERCEL_TOKEN in vault. Returns project id, name, url, framework, and git repo info.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'orbit_vercel_get_envs',
          description: 'Get environment variables for a Vercel project. Returns key, targets, id, and a masked value (first 4 characters and length). unmask:true (full values) is operator-only: project-scoped and read-only sessions are refused and get no values. Operator unmask access is audit-logged like orbit_vault_get.',
          inputSchema: { type: 'object', properties: { projectId: { type: 'string', description: 'Vercel project ID or name.' }, unmask: { type: 'boolean', description: 'Operator-only. Return full values; refused for project-scoped and read-only sessions. Audit-logged.' } }, required: ['projectId'] },
        },
        {
          name: 'orbit_vercel_set_env',
          description: 'Create or update an environment variable on a Vercel project. Upserts by checking existing vars first. Targets default to production, preview AND development. WRITE tool — asks for confirmation in the Orbit app. Use orbit_vercel_set_env_batch to approve multiple variables for one environment together.',
          inputSchema: { type: 'object', properties: { projectId: { type: 'string', description: 'Vercel project ID or name.' }, key: { type: 'string', description: 'Env var name.' }, value: { type: 'string', description: 'Env var value.' }, secret: ENV_DISCLOSURE_SCHEMA, targets: { type: 'array', items: { type: 'string' }, description: 'Targets: production, preview, development. Defaults to all three.' } }, required: ['projectId', 'key', 'value'] },
        },
        {
          name: 'orbit_vercel_set_env_batch',
          description: 'Create or update variables on one Vercel project and environment. Returns pending_approval while one Orbit dashboard card covers the batch. Approval attempts each eligible write. Call again with identical arguments for per-key results.',
          inputSchema: { type: 'object', properties: { projectId: { type: 'string', description: 'Vercel project ID or name.' }, environment: { type: 'string', enum: VERCEL_TARGETS }, variables: ENV_BATCH_SCHEMA }, required: ['projectId', 'environment', 'variables'] },
        },
        {
          name: 'orbit_vercel_sync_envs',
          description: 'Batch upsert environment variables on a Vercel project from a key-value map, to production, preview and development. Does NOT delete vars not in the map. WRITE tool — asks for confirmation in the Orbit app: a person approves the whole batch (the card lists the variable names, never the values).',
          inputSchema: { type: 'object', properties: { projectId: { type: 'string', description: 'Vercel project ID or name.' }, envMap: { type: 'object', description: 'Key-value pairs to sync.' } }, required: ['projectId', 'envMap'] },
        },
        {
          name: 'orbit_vercel_delete_env',
          description: 'Delete an environment variable from a Vercel project by its env var ID. WRITE tool — asks for confirmation in the Orbit app: a person approves each deletion.',
          inputSchema: { type: 'object', properties: { projectId: { type: 'string', description: 'Vercel project ID or name.' }, envId: { type: 'string', description: 'The environment variable ID.' } }, required: ['projectId', 'envId'] },
        },
        {
          name: 'orbit_vercel_deploy',
          description: 'Trigger a new Vercel deployment for an Orbit project. WRITE tool — requires approval: the Orbit dashboard user must approve each deploy. Uses project\'s "vercel_project_id" from config. Also accepts raw "projectId" for backward compatibility.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug (looks up vercel_project_id from config).' }, projectId: { type: 'string', description: 'Raw Vercel project ID (backward compat).' } }, required: [] },
        },
        // ── Vercel Project-Slug Tools ──
        {
          name: 'orbit_vercel_status',
          description: 'Get the latest deployment status for a Vercel-connected Orbit project. Returns deployment id, state (READY/ERROR/BUILDING), url, and created timestamp.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' } }, required: ['project'] },
        },
        {
          name: 'orbit_vercel_logs',
          description: 'Get build and function logs for a Vercel deployment. If no deployment_id given, uses the latest deployment. Default 50 lines, max 500.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, deployment_id: { type: 'string', description: 'Vercel deployment ID (optional).' }, lines: { type: 'number', description: 'Number of log lines (default 50, max 500).' } }, required: ['project'] },
        },
        {
          name: 'orbit_vercel_env_list',
          description: 'List environment variable names for a Vercel-connected Orbit project. Returns key names and targets only — never values.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' } }, required: ['project'] },
        },
        {
          name: 'orbit_vercel_env_set',
          description: 'Create or update an environment variable on a Vercel-connected Orbit project. Writes to PRODUCTION unless "environment" says otherwise. WRITE tool — asks for confirmation in the Orbit app.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, key: { type: 'string', description: 'Env var name.' }, value: { type: 'string', description: 'Env var value.' }, secret: ENV_DISCLOSURE_SCHEMA, environment: { type: 'string', description: 'Target: production (default), preview, or development.' } }, required: ['project', 'key', 'value'] },
        },
        {
          name: 'orbit_vercel_domains',
          description: 'List domains and verification status for a Vercel-connected Orbit project.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' } }, required: ['project'] },
        },
        // ── Railway Deploy Tools ──
        {
          name: 'orbit_railway_list_projects',
          description: 'List Railway projects with their environments and services. Requires RAILWAY_TOKEN in vault.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'orbit_railway_get_envs',
          description: 'Get environment variables for a Railway service in a specific environment. Returns names and masked values (first 4 characters and length). unmask:true (full values) is operator-only: project-scoped and read-only sessions are refused and get no values. Operator unmask access is audit-logged like orbit_vault_get.',
          inputSchema: { type: 'object', properties: { projectId: { type: 'string', description: 'Railway project ID.' }, environmentId: { type: 'string', description: 'Railway environment ID.' }, serviceId: { type: 'string', description: 'Railway service ID.' }, unmask: { type: 'boolean', description: 'Operator-only. Return full values; refused for project-scoped and read-only sessions. Audit-logged.' } }, required: ['projectId', 'environmentId', 'serviceId'] },
        },
        {
          name: 'orbit_railway_set_env',
          description: 'Create or update an environment variable for a Railway service in a specific environment. WRITE tool — asks for confirmation in the Orbit app. Use orbit_railway_set_env_batch to approve multiple variables for one service and environment together.',
          inputSchema: { type: 'object', properties: { projectId: { type: 'string', description: 'Railway project ID.' }, environmentId: { type: 'string', description: 'Railway environment ID.' }, serviceId: { type: 'string', description: 'Railway service ID.' }, key: { type: 'string', description: 'Env var name.' }, value: { type: 'string', description: 'Env var value.' }, secret: ENV_DISCLOSURE_SCHEMA }, required: ['projectId', 'environmentId', 'serviceId', 'key', 'value'] },
        },
        {
          name: 'orbit_railway_set_env_batch',
          description: 'Create or update variables on one Railway project, service and environment. Returns pending_approval while one Orbit dashboard card covers the batch. Approval attempts each eligible write. Call again with identical arguments for per-key results.',
          inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, environmentId: { type: 'string' }, serviceId: { type: 'string' }, variables: ENV_BATCH_SCHEMA }, required: ['projectId', 'environmentId', 'serviceId', 'variables'] },
        },
        {
          name: 'orbit_railway_sync_envs',
          description: 'Batch upsert environment variables for a Railway service from a key-value map. Does NOT delete vars not in the map. WRITE tool — asks for confirmation in the Orbit app: a person approves the whole batch (the card lists the variable names, never the values).',
          inputSchema: { type: 'object', properties: { projectId: { type: 'string', description: 'Railway project ID.' }, environmentId: { type: 'string', description: 'Railway environment ID.' }, serviceId: { type: 'string', description: 'Railway service ID.' }, envMap: { type: 'object', description: 'Key-value pairs to sync.' } }, required: ['projectId', 'environmentId', 'serviceId', 'envMap'] },
        },
        {
          name: 'orbit_railway_delete_env',
          description: 'Delete an environment variable from a Railway service. WRITE tool — asks for confirmation in the Orbit app: a person approves each deletion.',
          inputSchema: { type: 'object', properties: { projectId: { type: 'string', description: 'Railway project ID.' }, environmentId: { type: 'string', description: 'Railway environment ID.' }, serviceId: { type: 'string', description: 'Railway service ID.' }, key: { type: 'string', description: 'Env var name to delete.' } }, required: ['projectId', 'environmentId', 'serviceId', 'key'] },
        },
        {
          name: 'orbit_railway_deploy',
          description: 'Trigger a redeploy of a Railway service. Preferred: pass "project" slug (Orbit project slug) — resolves IDs from config. Or pass projectId + serviceId + environmentId directly. WRITE tool — asks for confirmation in the Orbit app: a person approves each redeploy.',
          inputSchema: { type: 'object', properties: { projectId: { type: 'string', description: 'Railway project ID.' }, serviceId: { type: 'string', description: 'Railway service ID.' }, environmentId: { type: 'string', description: 'Railway environment ID.' }, project: { type: 'string', description: 'Orbit project slug. Resolves IDs from config.' } }, required: [] },
        },
        {
          name: 'orbit_railway_logs',
          description: 'Fetch recent deployment logs from a Railway service.',
          inputSchema: { type: 'object', properties: { projectId: { type: 'string', description: 'Railway project ID.' }, serviceId: { type: 'string', description: 'Railway service ID.' }, environmentId: { type: 'string', description: 'Railway environment ID.' }, lines: { type: 'number', description: 'Number of log lines (default 50, max 200).' } }, required: ['projectId', 'serviceId', 'environmentId'] },
        },
        {
          name: 'orbit_railway_deployments',
          description: 'List recent deployments for a Railway service.',
          inputSchema: { type: 'object', properties: { projectId: { type: 'string', description: 'Railway project ID.' }, serviceId: { type: 'string', description: 'Railway service ID.' }, environmentId: { type: 'string', description: 'Railway environment ID (optional).' }, limit: { type: 'number', description: 'Number of deployments (default 5).' } }, required: ['projectId', 'serviceId'] },
        },
        // ── GitHub Tools ──
        {
          name: 'orbit_github_prs',
          description: 'List pull requests for a GitHub-connected Orbit project. Requires "github_repo" in config and "github" token in vault.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, state: { type: 'string', description: 'PR state: open (default), closed, or all.' } }, required: ['project'] },
        },
        {
          name: 'orbit_github_pr',
          description: 'Create a pull request on a GitHub-connected Orbit project. WRITE tool — requires approval.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, title: { type: 'string', description: 'PR title.' }, body: { type: 'string', description: 'PR description (optional).' }, head: { type: 'string', description: 'Source branch name.' }, base: { type: 'string', description: 'Target branch (defaults to "main").' } }, required: ['project', 'title', 'head'] },
        },
        {
          name: 'orbit_github_issues',
          description: 'List issues for a GitHub-connected Orbit project. Requires "github_repo" in config.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, state: { type: 'string', description: 'Issue state: open (default), closed, or all.' } }, required: ['project'] },
        },
        {
          name: 'orbit_github_issue_create',
          description: 'Create an issue on a GitHub-connected Orbit project. WRITE tool — requires approval.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, title: { type: 'string', description: 'Issue title.' }, body: { type: 'string', description: 'Issue body (optional).' }, labels: { type: 'array', items: { type: 'string' }, description: 'Labels to apply (optional).' } }, required: ['project', 'title'] },
        },
        {
          name: 'orbit_github_actions',
          description: 'List recent GitHub Actions workflow runs for a GitHub-connected Orbit project.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' } }, required: ['project'] },
        },
        {
          name: 'orbit_github_branches',
          description: 'List branches for a GitHub-connected Orbit project.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' } }, required: ['project'] },
        },
        {
          name: 'orbit_github_create_repo',
          description: 'Create a new GitHub repository using the GitHub token from vault. WRITE tool — requires approval. Returns durable id/full_name identity plus sanitized clone and web URLs.',
          inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Repository name.' }, description: { type: 'string', description: 'Repository description (optional).' }, private: { type: 'boolean', description: 'Whether the repo is private (default: true).' } }, required: ['name'] },
        },
        // ── Sentry Error Monitoring Tools ──
        {
          name: 'orbit_sentry_errors',
          description: 'List recent error events from Sentry for an Orbit project. Requires "sentry_org_slug" and "sentry_project_slug" in config, and "sentry" token in vault.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, hours: { type: 'number', description: 'Look-back window in hours (default 24).' } }, required: ['project'] },
        },
        {
          name: 'orbit_sentry_issues',
          description: 'List Sentry issues for an Orbit project. Requires "sentry_org_slug" and "sentry_project_slug" in config.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, status: { type: 'string', description: 'Issue status: unresolved (default), resolved, or ignored.' } }, required: ['project'] },
        },
        {
          name: 'orbit_sentry_resolve',
          description: 'Resolve a Sentry issue by ID. WRITE tool — requires approval.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, issue_id: { type: 'string', description: 'Sentry issue ID to resolve.' } }, required: ['project', 'issue_id'] },
        },
        // ── Neon Database Tools ──
        {
          name: 'orbit_neon_query',
          description: 'Execute a SQL query against a Neon Postgres database. READ-only by default — write queries blocked unless wrapped in /* orbit:write */ comment. Returns rows (max 100), row count, execution time.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug (optional — defaults to sivants-api). Resolved via vault, Orbit config, or Neon API discovery.' }, sql: { type: 'string', description: 'SQL query to execute.' } }, required: ['sql'] },
        },
        {
          name: 'orbit_neon_tables',
          description: 'List all tables in the public schema of a Neon database with their sizes.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug (optional — defaults to sivants-api). Resolved via vault, Orbit config, or Neon API discovery.' } }, required: [] },
        },
        {
          name: 'orbit_neon_schema',
          description: 'Get schema info for a Neon database. If table provided: columns with types. If no table: all tables with column counts.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug (optional — defaults to sivants-api). Resolved via vault, Orbit config, or Neon API discovery.' }, table: { type: 'string', description: 'Table name (optional).' } }, required: [] },
        },
        // ── Supabase Database Tools ──
        {
          name: 'orbit_supabase_query',
          description: 'Execute a SQL query against a Supabase database. READ-only by default — write queries blocked unless wrapped in /* orbit:write */ comment. Returns rows (max 100), row count, execution time.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, sql: { type: 'string', description: 'SQL query to execute.' } }, required: ['project', 'sql'] },
        },
        {
          name: 'orbit_supabase_schema',
          description: 'Get schema for all Supabase tables via OpenAPI spec. Returns table names with column definitions.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' } }, required: ['project'] },
        },
        {
          name: 'orbit_supabase_storage',
          description: 'List Supabase storage buckets, or files in a specific bucket.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, bucket: { type: 'string', description: 'Bucket name (optional).' } }, required: ['project'] },
        },
        // ── Firestore Database Tools ──
        {
          name: 'orbit_firestore_query',
          description: 'Query a Firestore collection with optional filters, ordering, and limit. Returns documents with { id, ...fields }. Supports subcollection paths.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, collection: { type: 'string', description: 'Firestore collection path (e.g. "users" or "users/uid123/posts").' }, filters: { type: 'array', description: 'Optional filters: [{ field, operator, value }]. Operators: ==, <, <=, >, >=, !=, in, array-contains.', items: { type: 'object' } }, orderBy: { type: 'string', description: 'Field to order by (optional).' }, limit: { type: 'number', description: 'Max documents (default 20, max 100).' } }, required: ['project', 'collection'] },
        },
        {
          name: 'orbit_firestore_collections',
          description: 'List all top-level Firestore collections.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' } }, required: ['project'] },
        },
        {
          name: 'orbit_firestore_schema',
          description: 'Sample up to 10 documents from a Firestore collection and infer the schema — field names and types (string, number, boolean, timestamp, array, map, null).',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, collection: { type: 'string', description: 'Firestore collection path (supports subcollections).' } }, required: ['project', 'collection'] },
        },
        // ── Stripe Billing Tools (read-only) ──
        {
          name: 'orbit_stripe_summary',
          description: 'Get Stripe billing summary: active subscription count, MRR estimate, and last 5 charges. Read-only.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug (optional).' } }, required: [] },
        },
        {
          name: 'orbit_stripe_customers',
          description: 'List Stripe customers with email, name, and subscription status. Read-only. Max 25.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug (optional).' }, limit: { type: 'number', description: 'Number of customers (default 10, max 25).' } }, required: [] },
        },
        {
          name: 'orbit_stripe_revenue',
          description: 'Get total revenue, charge count, and average charge for a period. Read-only.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug (optional).' }, period: { type: 'string', enum: ['today', 'week', 'month'], description: 'Time period (default "month").' } }, required: [] },
        },
        // ── App Store + Play Store Status Tools (read-only) ──
        {
          name: 'orbit_appstore_status',
          description: 'Get App Store Connect status: latest build and app store version review state. Read-only.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' } }, required: ['project'] },
        },
        {
          name: 'orbit_appstore_builds',
          description: 'List recent TestFlight builds. Read-only. Max 25.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, limit: { type: 'number', description: 'Number of builds (default 5, max 25).' } }, required: ['project'] },
        },
        {
          name: 'orbit_playstore_status',
          description: 'Get Google Play Store status: production and internal testing tracks. Read-only.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' } }, required: ['project'] },
        },
        // ── Slack + Discord Notification Tools ──
        {
          name: 'orbit_slack_notify',
          description: 'Send a message to a Slack channel. WRITE tool — requires approval. Uses "slack" or "slack_webhook" from vault.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, channel: { type: 'string', description: 'Slack channel (e.g. "#deploys").' }, message: { type: 'string', description: 'Message text. Supports Slack markdown.' } }, required: ['project', 'channel', 'message'] },
        },
        {
          name: 'orbit_slack_deploy_notify',
          description: 'Post a formatted deploy status message to Slack. WRITE tool — requires approval. Fetches latest deploy info from Vercel or Railway automatically.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, channel: { type: 'string', description: 'Slack channel to post to.' } }, required: ['project', 'channel'] },
        },
        {
          name: 'orbit_discord_notify',
          description: 'Send a message to a Discord channel via webhook. WRITE tool — requires approval. Uses "discord_webhook_{project}" or "discord_webhook" from vault.',
          inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, message: { type: 'string', description: 'Message text. Supports Discord markdown.' } }, required: ['project', 'message'] },
        },
        {
          name: 'discord_list_roles',
          description: 'List Discord guild roles. Read-only. Requires Discord bot token in vault as "orbit-discord.BOT_TOKEN" or "discord_bot_token".',
          inputSchema: { type: 'object', properties: { guild_id: { type: 'string', description: 'Discord guild/server ID.' } }, required: ['guild_id'] },
        },
        {
          name: 'discord_get_channel_permissions',
          description: 'Get a Discord channel permission_overwrites array with role names resolved for readable audits. Read-only.',
          inputSchema: { type: 'object', properties: { channel_id: { type: 'string', description: 'Discord channel or category ID.' } }, required: ['channel_id'] },
        },
        {
          name: 'discord_set_channel_permission',
          description: 'Set a Discord role permission overwrite on a channel. WRITE tool — requires approval. allow/deny accept named permission strings such as "SEND_MESSAGES"; raw bitfields are not required.',
          inputSchema: {
            type: 'object',
            properties: {
              channel_id: { type: 'string', minLength: 1, description: 'Discord channel or category ID.' },
              role_id: { type: 'string', minLength: 1, description: 'Discord role ID for the overwrite.' },
              allow: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Permission name or names to allow.' },
              deny: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Permission name or names to deny.' },
            },
            required: ['channel_id', 'role_id'],
          },
        },
        {
          name: 'discord_sync_category',
          description: 'Copy a Discord category permission_overwrites onto each child channel. WRITE tool — requires approval. Attempts every child and reports per-channel success or failure.',
          inputSchema: { type: 'object', properties: { category_id: { type: 'string', minLength: 1, description: 'Discord category channel ID.' } }, required: ['category_id'] },
        },
        // ── Coordinator Decompose ──
        {
          name: 'orbit_decompose',
          description: 'Decompose a task into parallel subtasks. Orbit makes no model call: the first call creates a coordinator and returns job_id plus decompose_input (task, rules, project rules, submit schema) for YOU to write the plan; call again with job_id and subtasks to submit it for Gate 1 review. Each subtask includes a files_touched array listing files it will create, edit, or delete.',
          inputSchema: {
            type: 'object',
            properties: {
              task: { type: 'string', description: 'Full task description to decompose into subtasks.' },
              project: { type: 'string', description: 'Project slug.' },
              max_subtasks: { type: 'number', description: 'Maximum number of subtasks (default 5, max 8).' },
              job_id: { type: 'number', description: 'Follow-up call only: the job_id returned by the first call. Required together with subtasks to submit your plan.' },
              shared_context: { type: 'string', description: 'Follow-up call only: context all subtasks need.' },
              subtasks: { type: 'array', description: 'Follow-up call only: your plan. Each item: { title, prompt, phase, files_touched, depends_on, complexity }.', items: { type: 'object' } },
              advisor_revision: { type: 'object', description: 'Follow-up call only, optional: your self-reviewed revision { shared_context, subtasks, summary, changes } when the advisor audit made you change the plan.' },
            },
            required: ['task', 'project'],
          },
        },
        // ── QA Script Execution ──
        {
          name: 'orbit_run_script',
          description:
            'Run a QA verification script for a project. Scripts live in scripts/qa/ within the project directory. ' +
            'Built-in scripts: qa-git-clean, qa-broken-refs, qa-syntax-check (universal), qa-queue-health, ' +
            'qa-mcp-tools, qa-server-health, qa-completion-log, qa-config-schema (Orbit project only). ' +
            'Returns pass/fail with detailed check results.',
          inputSchema: {
            type: 'object',
            properties: {
              script_name: { type: 'string', description: 'Name of the script (without .mjs extension). Only alphanumeric + hyphens.' },
              project: { type: 'string', description: 'Project slug (optional — uses first project if omitted).' },
              vaultEnv: { type: 'object', description: 'Optional environment-variable to vault-service map. Secret values are resolved server-side.', additionalProperties: { type: 'string' } },
            },
            required: ['script_name'],
          },
        },
        {
          name: 'orbit_get_presence_checks',
          description: 'Get Tier 1.5 functional presence check results for a project. Returns up to 20 most recent entries (newest first). Each entry has: project, promptNumber, timestamp, status (passed|failed), verified, missing, partial.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              prompt_number: { type: 'string', description: 'If provided, return only entries for this prompt number, e.g. "1704" or "1704a".' },
            },
            required: ['project'],
          },
        },
        {
          name: 'orbit_get_semantic_diffs',
          description: 'Get Tier 3 semantic diff review results for a project. Returns up to 20 most recent entries (newest first). Each entry has: project, promptNumber, timestamp, match (full|partial|mismatch), missing, unintentional_deletions, notes.',
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug.' },
              prompt_number: { type: 'string', description: 'If provided, return only entries for this prompt number, e.g. "1704" or "1704a".' },
            },
            required: ['project'],
          },
        },
        // ── Capture tools ──────────────────────────────────────────────────────
        {
          name: 'orbit_list_captures',
          description: 'List captures stored in Orbit Mobile, with optional filtering. Each capture includes thumbUrl and source.',
          inputSchema: {
            type: 'object',
            properties: {
              tag:    { type: 'string',  description: 'Filter to captures whose tags array contains this value.' },
              source: { type: 'string',  description: 'Filter to captures matching this source (desktop, clipboard, mobile).' },
              limit:  { type: 'number',  description: 'Max results to return (default: 50).' },
              offset: { type: 'number',  description: 'Pagination offset (default: 0).' },
              sort:   { type: 'string',  description: '"asc" or "desc" by capturedAt (default: "desc").' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_get_capture',
          description: 'Get metadata for a specific capture by ID.',
          inputSchema: {
            type: 'object',
            properties: {
              captureId: { type: 'string', description: 'Capture ID (format: cap_{timestamp}_{4hex}).' },
            },
            required: ['captureId'],
          },
        },
        {
          name: 'orbit_update_capture',
          description: 'Update tags or notes on a capture.',
          inputSchema: {
            type: 'object',
            properties: {
              captureId: { type: 'string',              description: 'Capture ID.' },
              tags:      { type: 'array', items: { type: 'string' }, description: 'Replacement tags array.' },
              notes:     { type: 'string',              description: 'Replacement notes string.' },
            },
            required: ['captureId'],
          },
        },
        {
          name: 'orbit_delete_capture',
          description: 'Delete a capture and its thumbnail.',
          inputSchema: {
            type: 'object',
            properties: {
              captureId: { type: 'string', description: 'Capture ID.' },
            },
            required: ['captureId'],
          },
        },
        {
          name: 'orbit_get_capture_image',
          description: 'Get the full-resolution image of a specific capture as base64. Returns JSON metadata plus an MCP image content block for inline rendering. If the image is over 5MB, returns the thumbnail instead with usedThumbnail: true.',
          inputSchema: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Capture ID (format: cap_{timestamp}_{4hex}), from orbit_list_captures results.' },
            },
            required: ['id'],
          },
        },
        {
          name: 'orbit_capture_stats',
          description: 'Get storage stats and retention info for all captures.',
          inputSchema: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
        {
          name: 'orbit_enforce_retention',
          description: 'Manually trigger capture retention enforcement (delete old/excess captures).',
          inputSchema: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
        {
          name: 'orbit_cleanup_old_logs',
          description: 'Preview or delete per-prompt agent transcript logs older than maxAgeDays. Logs for currently-running prompts are skipped.',
          inputSchema: {
            type: 'object',
            properties: {
              maxAgeDays: { type: 'number', description: 'Age threshold in days. Defaults to 7.' },
              dryRun:     { type: 'boolean', description: 'When true, return what would be deleted without deleting files. Defaults to false.' },
            },
            required: [],
          },
        },
        {
          name: 'orbit_devtools',
          description:
            'Inspect and diagnose the running Orbit dashboard via Chrome DevTools Protocol (CDP). ' +
            'Requires "Remote Debugging" to be enabled in Settings → Developer Tools and Orbit restarted. ' +
            'The active port is auto-selected at startup (default 9222, increments if taken); check Settings → Developer Tools to see the active port. ' +
            'SECURITY: CDP exposes full JS execution in the Orbit window. Only enable on trusted local machines. ' +
            'Never expose the debugging port externally — Cloudflare Tunnel must not forward it. ' +
            'Named read-only diagnostics: dom_query (bounded DOM protocol read), screenshot (viewport PNG), ' +
            'console_logs and network_log (history availability). JavaScript evaluation is refused.',
          inputSchema: {
            type: 'object',
            properties: {
              action:     { type: 'string', enum: ['dom_query', 'screenshot', 'console_logs', 'network_log'], description: 'Action to perform.' },
              selector:   { type: 'string', description: 'CSS selector to query (action: dom_query).' },
              count:      { type: 'number', description: 'Max entries to return (actions: console_logs, network_log). Integer 1–20; default 20.' },
            },
            required: ['action'],
          },
        },
        // ── Godot MCP proxy tools ──
        {
          name: 'orbit_godot_list_projects',
          description: 'List Godot projects in a directory. Requires godot-mcp proxy to be configured in the canonical Orbit config file.',
          inputSchema: {
            type: 'object',
            properties: {
              directory: { type: 'string', description: 'Directory to search for Godot projects.' },
              recursive: { type: 'boolean', description: 'Whether to search recursively (default: false).' },
            },
            required: ['directory'],
          },
        },
        {
          name: 'orbit_godot_get_project_info',
          description: 'Get metadata about a Godot project: name, path, Godot version, and file structure counts.',
          inputSchema: {
            type: 'object',
            properties: {
              project_path: { type: 'string', description: 'Path to the Godot project directory.' },
            },
            required: ['project_path'],
          },
        },
        {
          name: 'orbit_godot_launch_editor',
          description: 'Launch the Godot editor for a specific project.',
          inputSchema: {
            type: 'object',
            properties: {
              project_path: { type: 'string', description: 'Path to the Godot project directory.' },
            },
            required: ['project_path'],
          },
        },
        {
          name: 'orbit_godot_run_project',
          description: 'Run a Godot project in debug mode. Use orbit_godot_get_debug_output to see output.',
          inputSchema: {
            type: 'object',
            properties: {
              project_path: { type: 'string', description: 'Path to the Godot project directory.' },
              scene:        { type: 'string', description: 'Specific scene to run (optional).' },
            },
            required: ['project_path'],
          },
        },
        {
          name: 'orbit_godot_stop_project',
          description: 'Stop the currently running Godot project.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'orbit_godot_get_debug_output',
          description: 'Get the current debug output and errors from a running Godot project.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'orbit_godot_get_version',
          description: 'Get the installed Godot engine version.',
          inputSchema: { type: 'object', properties: {}, required: [] },
        },
        {
          name: 'orbit_godot_create_scene',
          description: 'Create a new Godot scene file (.tscn) with a specified root node type.',
          inputSchema: {
            type: 'object',
            properties: {
              project_path:   { type: 'string', description: 'Path to the Godot project directory.' },
              scene_path:     { type: 'string', description: 'Path where the scene file will be saved (relative to project).' },
              root_node_type: { type: 'string', description: 'Type of the root node (e.g. Node2D, Node3D). Default: Node2D.' },
            },
            required: ['project_path', 'scene_path'],
          },
        },
        {
          name: 'orbit_godot_add_node',
          description: 'Add a node to an existing Godot scene.',
          inputSchema: {
            type: 'object',
            properties: {
              project_path:    { type: 'string', description: 'Path to the Godot project directory.' },
              scene_path:      { type: 'string', description: 'Path to the scene file (relative to project).' },
              node_type:       { type: 'string', description: 'Type of node to add (e.g. Sprite2D, CollisionShape2D).' },
              node_name:       { type: 'string', description: 'Name for the new node.' },
              parent_node_path: { type: 'string', description: 'Path to the parent node (e.g. "root" or "root/Player"). Optional.' },
              properties:      { type: 'object', description: 'Properties to set on the node (optional).' },
            },
            required: ['project_path', 'scene_path', 'node_type', 'node_name'],
          },
        },
        {
          name: 'orbit_godot_save_scene',
          description: 'Save changes to a Godot scene file. Optionally save to a new path to create a variant.',
          inputSchema: {
            type: 'object',
            properties: {
              project_path: { type: 'string', description: 'Path to the Godot project directory.' },
              scene_path:   { type: 'string', description: 'Path to the scene file (relative to project).' },
              new_path:     { type: 'string', description: 'New path to save the scene to (optional, for creating variants).' },
            },
            required: ['project_path', 'scene_path'],
          },
        },
        {
          name: 'orbit_prompt_number_repair_dry_run',
          description:
            'Dry-run prompt-number correction repair: inventory the completion log, git history, queue rows, and prompt-number assignments for a project and report every proposed canonical change (renumber, void, suppress, foreign-project exclusion) WITHOUT mutating anything. Returns a JSON report with stats, conflicts, diagnostics, and per-surface repair proposals. This is the pre-flight for a later portfolio-wide historical repair.' ,
          inputSchema: {
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project slug to inventory.' },
            },
            required: ['project'],
          },
        },
        // ── DanceOS Integration Tools (built-in MCP proxy — #2240) ──
        ...DANCEOS_TOOL_DEFS,
    ];

    // Validate each tool definition — catch malformed entries, log failures, register only valid tools
    let mcpFailCount = 0;
    applyNodeRoutingSchema(rawToolDefs);
    applyWorkingSessionSchema(rawToolDefs);
    assertWorkingSessionSchemaContract(rawToolDefs);

    const registeredTools = rawToolDefs.filter((def) => {
      try {
        if (!def || typeof def !== 'object') throw new Error('not an object');
        if (typeof def.name !== 'string' || !def.name) throw new Error('missing "name"');
        if (!def.inputSchema || typeof def.inputSchema !== 'object') throw new Error('missing "inputSchema"');
        if (!def.inputSchema.type) throw new Error('inputSchema missing "type"');
        if (!Array.isArray(def.inputSchema.required)) throw new Error('inputSchema missing "required" array');
        return true;
      } catch (err) {
        const toolName = def?.name || '(unknown)';
        captureOrbitException(err, {
          surface: 'mcp-server-startup',
          toolName,
        });
        console.error(`[MCP] Tool registration FAILED: ${toolName} — ${err.message}`);
        console.error(err.stack);
        mcpFailCount++;
        return false;
      }
    });
    console.log(`[MCP] ${registeredTools.length} tools registered successfully, ${mcpFailCount} failed`);
    return registeredTools;
  }

  const registeredTools = buildRegisteredTools();
  // DanceOS tools are opt-in (#8014): built and validated with every other
  // tool, then held aside and listed only while the vault holds a DanceOS key.
  // Without one they are dead weight in every client's tool list.
  const _danceosToolDefs = registeredTools.filter((t) => DANCEOS_TOOL_SPECS[t.name]);
  for (let i = registeredTools.length - 1; i >= 0; i--) {
    if (DANCEOS_TOOL_SPECS[registeredTools[i].name]) registeredTools.splice(i, 1);
  }
  let _danceosToolsListed = false;
  // Profile-key -> { source, tools } memo for tools/list (perf recovery lane
  // F). Shared across sessions; entries self-invalidate when the registered
  // tool array identity or length changes (both are in the key/validation).
  const _toolProfileListCache = new Map();

  // ── Plugin tool bridge (#2064) ────────────────────────────────────────────
  // Plugins export a `pluginTools` map; the plugin loader calls
  // registerPluginTool() once per tool after loading each plugin. Registered
  // tool defs are appended to registeredTools so they appear in tools/list
  // exactly like native tools — MCP clients cannot tell them apart. The
  // handler is held separately and dispatched by executeMcpTool.
  const _pluginToolHandlers = new Map(); // tool name -> async handler(args)
  const _optInPluginTools = []; // { def, isListed, listed } held aside until isListed()

  function registerPluginTool(toolDef) {
    if (!toolDef || typeof toolDef !== 'object') {
      throw new Error('plugin tool definition must be an object');
    }
    const { name, description, inputSchema, handler } = toolDef;
    if (typeof name !== 'string' || !name) {
      throw new Error('plugin tool definition missing "name"');
    }
    if (typeof handler !== 'function') {
      throw new Error(`plugin tool '${name}' missing handler function`);
    }
    if (!inputSchema || typeof inputSchema !== 'object' || !inputSchema.type) {
      throw new Error(`plugin tool '${name}' has an invalid inputSchema`);
    }
    if (!Array.isArray(inputSchema.required)) inputSchema.required = [];
    if (registeredTools.some((t) => t.name === name) || _pluginToolHandlers.has(name)) {
      throw new Error(`tool '${name}' is already registered`);
    }
    const def = {
      name,
      description: typeof description === 'string' ? description : '',
      inputSchema,
    };
    // Opt-in plugin tools (same rule as DanceOS #8014): a plugin may pass
    // isListed() so a tool is listed only while the plugin is usable, e.g.
    // has its credentials. The handler is always dispatchable; listing is
    // reconciled on every tools/list by _syncOptInPluginTools().
    if (typeof toolDef.isListed === 'function') {
      _optInPluginTools.push({ def, isListed: toolDef.isListed, listed: false });
    } else {
      registeredTools.push(def);
    }
    _pluginToolHandlers.set(name, handler);
    console.log(`[MCP] plugin tool registered: ${name}`);
    // Best-effort tools/list_changed for clients that already listed tools
    // during the vault-gated activation window. Streamable HTTP builds a
    // Server per request, so the durable fix is whenPluginsSettled() below.
    _notifyToolsChanged();
  }

  // #8050 — plugin queue capability (api.queuePrompt). Reuses the exact
  // orbit_queue_prompt entry point with the internal pluginQueue option, which
  // forces a human approval wait and marks the row so no auto-dispatch policy
  // can approve it. See src/plugins/plugin-queue.js.
  const { queuePluginPrompt, findPluginQueuedPromptByExternalRef } = createPluginQueueService({
    getById: queueGetById,
    findByExternalRef: (pluginId, ref, project) => findPluginQueuedPromptRow(getQueueDb(), config.projects, pluginId, ref, project),
    enqueue: enqueuePluginPrompt,
  });
  async function enqueuePluginPrompt({ pluginId, pluginName, project, title, body, externalRef, origin }) {
    const projectConfig = config.projects?.[project];
    if (!projectConfig) throw new Error(`Project '${project}' is not registered in Orbit.`);
    const content = buildPluginPromptContent({
      projectName: projectConfig.display_name || projectConfig.displayName || project,
      pluginName,
      title,
      body,
      origin,
    });
    const result = await executeMcpTool('orbit_queue_prompt', { project, content }, { pluginQueue: { pluginId: String(pluginId), externalRef } });
    return interpretQueueResult(result, project);
  }

  function getPluginQueuedPrompt(pluginId, id) {
    return readPluginQueuedPrompt(queueGetById, String(pluginId), id);
  }

  function _notifyToolsChanged() {
    for (const [sessionId, session] of sessions) {
      if (!session || typeof session.notifyToolsChanged !== 'function') continue;
      try { session.notifyToolsChanged(); }
      catch (err) { console.log(`[MCP] tools/list_changed notify failed for ${sessionId}: ${err.message}`); }
    }
  }

  // Add or remove the held-aside DanceOS tools when key presence changes.
  // danceosToolsEnabled() is a stat + memo lookup, so this is safe to run on
  // every listing.
  function _syncDanceosTools() {
    const enabled = danceosToolsEnabled();
    if (enabled === _danceosToolsListed) return;
    _danceosToolsListed = enabled;
    if (enabled) {
      registeredTools.push(..._danceosToolDefs);
    } else {
      for (let i = registeredTools.length - 1; i >= 0; i--) {
        if (DANCEOS_TOOL_SPECS[registeredTools[i].name]) registeredTools.splice(i, 1);
      }
    }
    log(`[MCP] DanceOS tools ${enabled ? 'listed (key present)' : 'hidden (no key)'}`);
    _notifyToolsChanged();
  }

  // List or hide each opt-in plugin tool as its isListed() answer changes.
  function _syncOptInPluginTools() {
    let changed = false;
    for (const entry of _optInPluginTools) {
      let listed = false;
      try { listed = entry.isListed() === true; } catch { listed = false; }
      if (listed === entry.listed) continue;
      entry.listed = listed;
      changed = true;
      if (listed) {
        registeredTools.push(entry.def);
      } else {
        const idx = registeredTools.indexOf(entry.def);
        if (idx !== -1) registeredTools.splice(idx, 1);
      }
    }
    if (changed) _notifyToolsChanged();
  }

  function _syncOptInTools() {
    _syncDanceosTools();
    _syncOptInPluginTools();
  }

  // #8520 — every tool executeMcpTool dispatches by name: the listed surface
  // plus the opt-in tools held out of tools/list (DanceOS without a key,
  // plugin tools whose isListed() is false). A direct call already reaches
  // those handlers, so the orbit_call gateway resolves against this same set
  // instead of the listing. Authorization is applied by the caller.
  function _mcpDispatchableTools() {
    const listed = new Set(registeredTools);
    const heldAside = [..._danceosToolDefs, ..._optInPluginTools.map((entry) => entry.def)]
      .filter((def) => !listed.has(def));
    return heldAside.length ? [...registeredTools, ...heldAside] : registeredTools;
  }

  // Every tool listing waits for plugins, then reconciles opt-in tools.
  async function _whenToolsSettled() {
    await whenPluginsSettled();
    _syncOptInTools();
  }

  const deployApi = {
    railwayLogs,
    railwayDeployments,
    railwayStatus,
    railwayListProjects,
    railwayGetEnvs,
    railwaySetEnv,
    railwaySyncEnvs,
    railwayDeleteEnv,
    railwayDeploy,
    vercelStatus,
    vercelGetEnvs,
    vercelDeploy,
    vercelSetEnv,
    vercelWriteEnv,
    vercelSyncEnvs,
    vercelDeleteEnv,
    vercelEnvSet,
    ...deployFns,
  };

  // Fingerprints bind the written values by digest. Displayable values travel
  // separately as an operator-facing preview, outside the gate's logged details.
  const DEPLOY_CARD_NAME_LIMIT = 20;

  function _deployCardValuesDigest(entries) {
    const sorted = entries
      .map(([name, value]) => [String(name), JSON.stringify(value ?? null)])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return crypto.createHash('sha256')
      .update(`orbit-deploy-env-values-v1\n${JSON.stringify(sorted)}`)
      .digest('hex')
      .slice(0, 32);
  }

  // Names shown on a card: capped, with the remainder counted. The values
  // digest still covers every name, so the cap never loosens the binding.
  function _deployCardNames(names) {
    const all = names.map(String);
    const shown = all.slice(0, DEPLOY_CARD_NAME_LIMIT);
    const more = all.length - shown.length;
    return { shown, more, text: more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ') };
  }

  // Returns { response } when the tool must answer now (pending or refused),
  // or { gate } (null for Orbit's own internal session) to run the operation.
  async function _requireDeployWriteApproval({ operation, toolName, subject, description, details, project, mcpSessionId, run, prepare, requireCard = false }) {
    if (!requireCard && sessions.get(mcpSessionId)?.isInternal === true) return { gate: null };
    const gate = await requireDestructiveOpApproval({
      operation,
      description,
      details,
      source: { mcpSessionId, project: project || '(global)', callerName: toolName },
      onApproved: run,
      prepare,
      defer: true,
    });
    if (gate.pending) return { response: approvalPendingResponse(gate) };
    if (!gate.approved) {
      const { reason } = gate;
      const messages = {
        rejected:                 `${subject} rejected by user.`,
        no_approval_ui_available: `${subject} requires approval but no Orbit dashboard is open. Open the dashboard and retry.`,
        server_restart:           'Server restarted before approval could be received.',
      };
      const message = messages[reason] || `${subject} not approved (reason: ${reason}).`;
      return { response: { content: [{ type: 'text', text: JSON.stringify({ error: 'destructive_op_rejected', message, reason }, null, 2) }], isError: true } };
    }
    return { gate };
  }

  function _deployWriteResult(card, run) {
    return card.gate ? approvedOperationResult(card.gate, run) : run();
  }

  const railwayEnvWrites = new Map();

  async function _serializeRailwayEnvWrite(projectId, environmentId, serviceId, run) {
    const target = JSON.stringify([projectId, environmentId, serviceId]);
    const previous = railwayEnvWrites.get(target) || Promise.resolve();
    const next = previous.catch(() => {}).then(run);
    railwayEnvWrites.set(target, next);
    try { return await next; }
    finally { if (railwayEnvWrites.get(target) === next) railwayEnvWrites.delete(target); }
  }

  async function _runDeployEnvWrite({ provider, entries, targets, loadExisting, matchAnyTarget, batch, run, ...approval }) {
    const readPlan = async () => planEnvChanges({ provider, entries, targets, matchAnyTarget, batch, existing: await loadExisting() });
    const safeRun = async (...args) => {
      try {
        const result = await run(...args);
        if (Array.isArray(result?.failed)) {
          return { ...result, failed: result.failed.map(({ key }) => ({ key, error: safeEnvWriteError().message })) };
        }
        return result;
      } catch (error) { throw safeEnvWriteError(error); }
    };
    try {
      const card = await _requireDeployWriteApproval({
        ...approval,
        run: safeRun,
        requireCard: batch,
        prepare: async () => {
          const plan = await readPlan();
          const envPreview = plan.map(item => item.preview).sort((a, b) => Number(b.risk === 'high') - Number(a.risk === 'high'));
          const apply = async () => {
            if (batch) return safeRun(plan, readPlan);
            try {
              const current = await readPlan();
              if (plan.some((item, index) => item.identity !== current[index].identity)) {
                throw safeEnvWriteError({ code: 'ENV_CHANGED' });
              }
              return await safeRun();
            } catch (error) { throw safeEnvWriteError(error); }
          };
          return {
            envPreview,
            severity: envPreview.some(item => item.risk === 'high') ? 'high' : 'low',
            onApproved: () => {
              if (provider !== 'railway') return apply();
              const { railway_project, service } = approval.details;
              return _serializeRailwayEnvWrite(railway_project, targets[0], service, apply);
            },
          };
        },
      });
      if (card.response) return card.response;
      const result = await _deployWriteResult(card, safeRun);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      const safe = safeEnvWriteError(error);
      return _mcpJsonError(safe.code, safe.message);
    }
  }

  async function _applyDeployEnvBatch(entries, plan, readPlan, write) {
    let current;
    try { current = await readPlan(); } catch (error) {
      return { results: entries.map(({ key }) => ({ key, status: 'failed', error: safeEnvWriteError(error) })) };
    }
    const results = [];
    for (const [index, { key, value }] of entries.entries()) {
      const { match, blocked, identity, preview } = plan[index];
      if (blocked || identity !== current[index].identity) {
        const error = blocked
          ? { code: 'SHARED_TARGETS', message: 'This variable also covers another environment. Adjust its targets before writing a batch.' }
          : safeEnvWriteError({ code: 'ENV_CHANGED' });
        results.push({ key, status: 'failed', error });
        continue;
      }
      try {
        await write(key, value, match);
        results.push({ key, status: preview.action === 'create' ? 'created' : 'updated' });
      } catch (error) {
        results.push({ key, status: 'failed', error: safeEnvWriteError(error) });
      }
    }
    return { results };
  }

  const RAILWAY_MCP_ID_RE = /^[A-Za-z0-9_-]{3,128}$/;
  const RAILWAY_MCP_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

  function _mcpJsonError(code, message) {
    return {
      content: [{ type: 'text', text: JSON.stringify({ error: true, code, message }, null, 2) }],
      isError: true,
    };
  }

  function _mcpRailwayValidationError(message) {
    return _mcpJsonError('VALIDATION_ERROR', message);
  }

  // #8057 — deploy-host env listings follow orbit_vault_get: values are masked
  // by default; unmask:true returns them and is written to the vault access
  // audit log, exactly like a vault_get unmask.
  // #8522 — checked before the provider is called, and again on the reply.
  function _mcpUnmaskRefusal(name, args, options) {
    if (!isMcpSecretValueRead(name, args) || mayReadSecretValues(options?.authorization)) return null;
    return {
      content: [{ type: 'text', text: JSON.stringify({
        error: 'unmask_operator_only',
        authority: options?.authorization?.authority || 'unknown',
        message: `${name} unmask:true is reserved for the node operator. Call it without unmask for masked values.`,
      }, null, 2) }],
      isError: true,
    };
  }

  function _mcpDeployEnvListReply(name, envs, args, { provider, target, mcpSessionId, effectiveProjectSlug, originContext, options }) {
    const unmaskRequested = args?.unmask === true;
    // #8522 — full values are operator-only, like orbit_vault_get. A project or
    // read-only session asking for them gets a refusal and no values; one that
    // did not ask still gets the masked list, even when masking is turned off.
    const operatorMayUnmask = mayReadSecretValues(options?.authorization);
    const refusal = _mcpUnmaskRefusal(name, args, options);
    if (refusal) return refusal;
    if (!unmaskRequested && (config.vault?.maskGetByDefault !== false || !operatorMayUnmask)) {
      return { content: [{ type: 'text', text: JSON.stringify(maskDeployEnvList(envs), null, 2) }] };
    }
    auditVaultAccess({
      service: `${provider}:env`,
      reason: unmaskRequested ? 'unmask_parameter' : 'config_disabled',
      callerContext: {
        tool: name,
        target,
        sessionId: mcpSessionId,
        project: effectiveProjectSlug || null,
        origin: originContext?.origin || 'individual',
        accountId: originContext?.accountId || null,
        socketLocal: options?.isSocketLocal === true,
      },
    });
    return { content: [{ type: 'text', text: JSON.stringify(envs, null, 2) }] };
  }

  function _mcpRailwayApiError(err) {
    return {
      content: [{ type: 'text', text: JSON.stringify(err?.error ? err : { error: true, code: 'API_ERROR', message: err?.message || String(err) }, null, 2) }],
      isError: true,
    };
  }

  function _isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function _validateRailwayIds(args, fields) {
    for (const field of fields) {
      const value = args?.[field];
      if (typeof value !== 'string' || !value.trim()) {
        return `"${field}" is required and must be a non-empty string.`;
      }
      if (value !== value.trim() || !RAILWAY_MCP_ID_RE.test(value)) {
        return `"${field}" is not a valid Railway ID.`;
      }
    }
    return null;
  }

  function _validateRailwayEnvName(value, field = 'key') {
    if (typeof value !== 'string' || !value.trim()) {
      return `"${field}" is required and must be a non-empty string.`;
    }
    if (value !== value.trim() || !RAILWAY_MCP_ENV_NAME_RE.test(value)) {
      return `"${field}" must be a valid environment variable name.`;
    }
    return null;
  }

  function _validateRailwayValue(value, field = 'value') {
    if (value === undefined || value === null) {
      return `"${field}" is required.`;
    }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      return `"${field}" must be a string, number, or boolean.`;
    }
    return null;
  }

  function _validateRailwayEnvMap(envMap) {
    if (!_isPlainObject(envMap)) {
      return '"envMap" is required and must be an object.';
    }
    if (!Object.keys(envMap).length) {
      return '"envMap" must contain at least one environment variable.';
    }
    for (const [key, value] of Object.entries(envMap)) {
      const keyError = _validateRailwayEnvName(key);
      if (keyError) return keyError;
      const valueError = _validateRailwayValue(value, key);
      if (valueError) return valueError;
    }
    return null;
  }

  let _bridgeChannelsCache = { ts: 0, channels: null };
  const _bridgePendingChannels = new Map();
  // #8076 — this cache is refreshed after a tool result is prepared. It is
  // intentionally never awaited by tool dispatch, so an unavailable Bridge
  // cannot delay or fail unrelated MCP tools.
  const _bridgeUnreadNoticeCache = createBridgeUnreadNoticeCache({
    fetchChannels: async () => {
      const response = await _bridgeRelay({
        path: '/api/bridge/channels/mine',
        timeoutMs: 1_500,
      });
      if (response?.isError) throw new Error('Bridge unread peek failed');
      return JSON.parse(response?.content?.[0]?.text || 'null');
    },
  });

  async function _bridgeRelay({ method = 'GET', path, body, query, timeoutMs = 30_000 }) {
    let url = `http://localhost:${resolveOrbitPort({ configuredPort: loadConfig().port })}${path}`;
    if (query && Object.keys(query).length) {
      const qs = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) qs.append(key, String(value));
      }
      const qStr = qs.toString();
      if (qStr) url += `?${qStr}`;
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const init = { method, headers: { 'Content-Type': 'application/json' }, signal: ctrl.signal };
      if (body !== undefined && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
        init.body = JSON.stringify(body);
      }
      const resp = await fetch(url, init);
      clearTimeout(timer);
      const text = await resp.text();
      let data;
      try { data = text ? JSON.parse(text) : null; } catch {
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: `Bridge returned non-JSON (HTTP ${resp.status})`, body: text.slice(0, 200) }, null, 2) }],
          isError: true,
        };
      }
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], isError: !resp.ok };
    } catch (err) {
      clearTimeout(timer);
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: 'Bridge proxy request failed.', message: err.message }, null, 2) }],
        isError: true,
      };
    }
  }

  function _bridgeResponse(payload, isError = false) {
    return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError };
  }

  function _bridgeExtractChannels(payload) {
    if (Array.isArray(payload)) return payload;
    if (Array.isArray(payload?.channels)) return payload.channels;
    if (Array.isArray(payload?.data?.channels)) return payload.data.channels;
    if (Array.isArray(payload?.result?.channels)) return payload.result.channels;
    return [];
  }

  async function _bridgeListChannelsCached() {
    const now = Date.now();
    if (Array.isArray(_bridgeChannelsCache.channels) && now - _bridgeChannelsCache.ts < 30_000) {
      return { ok: true, channels: _bridgeChannelsCache.channels };
    }

    const response = await _bridgeRelay({ path: '/api/bridge/channels/mine' });
    let payload = null;
    try {
      payload = JSON.parse(response?.content?.[0]?.text || 'null');
    } catch {
      return { ok: false };
    }

    if (response?.isError) {
      return { ok: false, payload };
    }

    const channels = _bridgeExtractChannels(payload);
    _bridgeChannelsCache = { ts: now, channels };
    return { ok: true, channels };
  }

  async function _bridgeResolveChannelId(args = {}) {
    if (args.channel_id && typeof args.channel_id === 'string') {
      return { ok: true, channelId: args.channel_id };
    }

    const result = await _bridgeListChannelsCached();
    if (!result.ok) {
      return {
        ok: false,
        response: _bridgeResponse({
          ok: false,
          error: 'Bridge channel_id could not be determined automatically. Pass channel_id explicitly.',
          details: result.payload || null,
        }, true),
      };
    }

    const activeChannels = result.channels.filter((channel) => channel?.status === 'active');
    if (activeChannels.length === 1) {
      return { ok: true, channelId: activeChannels[0].id };
    }

    if (activeChannels.length > 1) {
      return {
        ok: false,
        response: _bridgeResponse({
          ok: false,
          message: 'Multiple active Bridge channels exist for this account. Pass channel_id explicitly.',
          channels: activeChannels.map((channel) => ({ id: channel.id, name: channel.name })),
        }),
      };
    }

    return {
      ok: false,
      response: _bridgeResponse({
        ok: false,
        message: 'No active Bridge channels exist for this account.',
      }),
    };
  }

  function _parseReviewTimestampMs(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const raw = String(value).trim();
    if (!raw) return null;
    const numeric = Number(raw);
    if (Number.isFinite(numeric)) return numeric;
    const normalized = raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z';
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) ? ms : null;
  }

  function _reviewUsedFallback(reviewAttribution) {
    const text = String(reviewAttribution || '');
    return text.includes(REVIEW_FALLBACK_ATTRIBUTION_MARKER) || /reviewed on .* fallback/i.test(text);
  }

  function _parseReviewJson(reviewText) {
    if (!reviewText || typeof reviewText !== 'string') return { parsed: null, error: null };
    const trimmed = reviewText.trim();
    if (!trimmed) return { parsed: null, error: null };
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { parsed: null, error: 'review_text JSON is not an object' };
      }
      return { parsed, error: null };
    } catch (err) {
      return { parsed: null, error: err?.message || 'review_text is not valid JSON' };
    }
  }

  function _pickReviewFields(parsed) {
    return {
      verdict: parsed?.verdict ?? null,
      findings: Array.isArray(parsed?.findings) ? parsed.findings : [],
      patches: Array.isArray(parsed?.patches) ? parsed.patches : [],
      rubricChecks: parsed?.rubricChecks && typeof parsed.rubricChecks === 'object' && !Array.isArray(parsed.rubricChecks) ? parsed.rubricChecks : null,
      patchApplication: parsed?.patchApplication ?? null,
      reviewAttribution: parsed?.reviewAttribution ?? null,
      escalationNote: parsed?.escalationNote ?? null,
      shippedWorkWarning: parsed?.shippedWorkWarning ?? null,
    };
  }

function _queueReviewSessionId(projectSlug, queueRowId) {
  if (!projectSlug || queueRowId == null) return null;
  return `${projectSlug}--q${queueRowId}`;
}

function _mapReviewUsageRows(rows) {
  return rows.map(row => ({
    model: row.model || null,
    input_tokens: row.prompt_tokens ?? null,
    output_tokens: row.completion_tokens ?? null,
    cost: row.cost_usd ?? row.imputed_usd ?? null,
    call_type: row.call_type || null,
    timestamp: row.ts ?? null,
  }));
}

function _getReviewUsageRows(db, projectSlug, reviewTimestampMs, { queueRowId = null } = {}) {
  const reviewSessionId = _queueReviewSessionId(projectSlug, queueRowId);
  if (reviewSessionId) {
    const directRows = db.prepare(`
      SELECT model, prompt_tokens, completion_tokens, cost_usd, imputed_usd, call_type, ts
        FROM api_usage
       WHERE project = ?
         AND lower(call_type) = 'apollo_review'
         AND (session_id = ? OR task_id = ?)
       ORDER BY ts ASC, id ASC
    `).all(projectSlug, reviewSessionId, reviewSessionId);
    if (directRows.length > 0) return _mapReviewUsageRows(directRows);
  }
  if (!Number.isFinite(reviewTimestampMs)) return [];
  const rows = db.prepare(`
    SELECT model, prompt_tokens, completion_tokens, cost_usd, imputed_usd, call_type, ts
      FROM api_usage
     WHERE project = ?
       AND lower(call_type) = 'apollo_review'
       AND ABS(ts - ?) <= ?
     ORDER BY ABS(ts - ?) ASC, ts DESC
  `).all(projectSlug, reviewTimestampMs, REVIEW_USAGE_PROXIMITY_MS, reviewTimestampMs);
  return _mapReviewUsageRows(rows);
}

function _getReviewDetail({ projectSlug, promptNumber }, { diffOffset = 0 } = {}) {
    const db = getQueueDb();
    const number = String(promptNumber ?? '').replace(/^#/, '').trim().toLowerCase();
    if (!number) return { status: 'error', message: 'Missing required promptNumber.' };
    const row = db.prepare(`
      SELECT id, project, content, metadata, prompt_number, status, review_verdict, review_text, review_skipped, updated_at, created_at
        FROM prompts
       WHERE project = ? AND lower(CAST(prompt_number AS TEXT)) = ?
       ORDER BY created_at ASC, id ASC
       LIMIT 1
    `).get(projectSlug, number);
    if (!row) {
      return {
        status: 'not_found',
        project: projectSlug,
        promptNumber: String(promptNumber),
        message: `No queued prompt found for ${projectSlug} #${promptNumber}.`,
      };
    }
    const contentRevisions = readPromptSubmissionRevision(db, row, { diffOffset, diffLimit: MAX_TOOL_RESULT_CHARS / 2 });
    const deepReviews = readDeepReviewDetail(db, row.id);
    const revisionDetail = { contentRevisions, deepReviews };
    if (!row.review_verdict && !row.review_text && Number(row.review_skipped || 0) !== 1) {
      return {
        status: deepReviews.length ? 'deep_reviewed' : 'not_reviewed',
        project: row.project,
        promptNumber: row.prompt_number,
        queueRowId: row.id,
        ...revisionDetail,
        message: deepReviews.length ? 'No Apollo review was run; Deep Review sessions and integrations are included.' : 'No Apollo review was run for this prompt.',
      };
    }
    if (Number(row.review_skipped || 0) === 1 && !row.review_verdict && !row.review_text) {
      return {
        status: 'not_reviewed',
        project: row.project,
        promptNumber: row.prompt_number,
        queueRowId: row.id,
        message: 'Review was skipped for this prompt.',
        ...revisionDetail,
      };
    }
    const { parsed, error } = _parseReviewJson(row.review_text);
    const review = parsed ? _pickReviewFields(parsed) : _pickReviewFields(null);
    const reviewTimestampMs = _parseReviewTimestampMs(row.updated_at) || _parseReviewTimestampMs(row.created_at);
    return {
      status: error ? 'parse_error' : 'reviewed',
      project: row.project,
      promptNumber: row.prompt_number,
      queueRowId: row.id,
      ...revisionDetail,
      review_verdict: row.review_verdict || null,
      review_text: {
        verdict: review.verdict,
        findings: review.findings,
        patches: review.patches,
        rubricChecks: review.rubricChecks,
        patchApplication: review.patchApplication,
        reviewAttribution: review.reviewAttribution,
        escalationNote: review.escalationNote,
        shippedWorkWarning: review.shippedWorkWarning,
      },
      reviewAttribution: review.reviewAttribution,
      usedFallback: _reviewUsedFallback(review.reviewAttribution),
      apiUsage: _getReviewUsageRows(db, row.project, reviewTimestampMs, { queueRowId: row.id }),
      reviewCompletedAt: row.updated_at || null,
      ...(error ? { parseError: error, rawReviewText: row.review_text || null } : {}),
    };
  }

  // FUTURE: originContext.origin === 'relay' enables per-token scoping of tool execution.
  // Currently all calls execute with identical privileges regardless of origin.
  // See node-mcp-spec.md Phase N.0 for the scoped-token security model this will enforce.
  //
  // #2242a (Node MCP Phase N.3) — `originContext` is the 4th param because `options`
  // already occupies position 3. Shape: { origin: 'relay' | 'individual',
  // accountId: string, mcpTokenId: string | null }. Relay-originated calls pass
  // origin:'relay'; Individual MCP calls use the default below (origin:'individual',
  // mcpTokenId:null). Accepted but ignored in alpha — reserves the hook point so
  // future per-token tool allowlists / rate limiting / privilege scoping do not
  // require touching every dispatch call site.
  const categorizedToolRegistry = createMcpToolRegistry([
    createLedgerToolCategory({ config,service:ledgerService }),
    createBillingToolCategory({
      config,
      broadcastWorkspaceFn: broadcastDeployEvent,
      requestOperatorApprovalFn: requireDestructiveOpApproval,
      isInternalSessionFn: sessionId => sessions.get(sessionId)?.isInternal === true,
    }),
    createGitToolCategory({ config, setQueuePauseState, broadcastDeployEvent }),
    createInfraToolCategory({
      config,
      broadcastDeployEvent,
      // #8522 — orbit_server_register stores a command orbit_server_start runs.
      requestOperatorApprovalFn: requireDestructiveOpApproval,
      isInternalSessionFn: sessionId => sessions.get(sessionId)?.isInternal === true,
    }),
    createQueueToolCategory({ config, spawnClaudeCode, broadcastDeployEvent, getExecutionSlotStatus }),
    createVaultToolCategory({ config }),
    createFindingsToolCategory({
      getFindingsNode: getProjectFindingsRuntimeNode,
      // #8614 — orbit_decision_supersede goes behind the operator card.
      requestOperatorApprovalFn: requireDestructiveOpApproval,
      // #8614 — orbit_plan_check asks the #8581 gate first; with no access no
      // request is made and the reply says the deterministic path was used.
      planCheckModel: project => ({
        decide: () => getAiAccessGate().decide({ callType: 'plan_check', project }),
        call: body => callSivants('plan_check', body, { signal: AbortSignal.timeout(30000), callType: 'plan_check', project }),
      }),
    }),
    createWorkBoardToolCategory({ config }),
    // #8480 — routed here only to refuse: the general MCP path never carries a
    // brainstorm credential, so every caller but the brainstorm session is told why.
    createBrainstormToolCategory(),
    createSetupStatusToolCategory({ config }),
    createSkillsToolCategory(),
    createComputeToolCategory(),
    createDispatchToolCategory({ dispatch: releaseDispatch }),
    createWatchSessionsToolCategory({ log }),
    createMachineHealthToolCategory(),
    createAppReadToolCategory({ sources: appReadSources }),
    createAgentWorkToolCategory({ sources: agentWorkSources }),
    // #8586 — orbit_agent_activity: read-only scorecard and everyday views over
    // the local tool-call record, scoped to the caller's own project.
    createAgentActivityToolCategory({
      getDb: getQueueDb,
      projectSettings: (slug) => config.projects?.[slug]?.settings || null,
    }),
  ]);
  const loggedAuthorityRefusals = new Set();
  const loggedForwardedIdentityRefusals = new Set();
  const usedForwardedDelegationJtis = new Map();

  function logicalMcpTaskId(options = {}) {
    const value = options.logicalTaskId
      ?? options.mcpTaskId
      ?? options.relatedTaskId
      ?? options.headers?.['x-orbit-task-id']
      ?? null;
    return String(value ?? '').trim() || null;
  }

  function logicalMcpTaskIdFromRequest(req) {
    const meta = req?.body?.params?._meta;
    const relatedTask = meta?.['io.modelcontextprotocol/related-task'];
    const extensionTask = meta?.['io.modelcontextprotocol/tasks'];
    return String(
      req?.headers?.['x-orbit-task-id']
      ?? relatedTask?.taskId
      ?? extensionTask?.taskId
      ?? '',
    ).trim() || null;
  }

  function logForwardedIdentityRefusal(token, reason) {
    // The hash lets operators correlate a refusal without retaining a bearer in
    // logs. Each forwarded identity is logged once for each terminal reason.
    const identity = crypto.createHash('sha256').update(String(token || '')).digest('hex').slice(0, 16);
    const key = `${identity}:${reason}`;
    if (loggedForwardedIdentityRefusals.has(key)) return;
    loggedForwardedIdentityRefusals.add(key);
    log(`[mcp-forwarded-identity] refused identity=${identity} reason=${reason}`);
  }

  function resolveForwardedDelegation(token, secret, requestedProject) {
    let claims;
    const canonical = readCanonicalNodeOwnership();
    try {
      claims = jwt.verify(token, secret, {
        algorithms: ['HS256'], issuer: 'orbit-node', audience: canonical.nodeId, clockTolerance: 5,
      });
    } catch (error) {
      const reason = error?.name === 'TokenExpiredError'
        ? 'expired'
        : /audience/i.test(String(error?.message || '')) ? 'audience' : 'signature';
      logForwardedIdentityRefusal(token, reason);
      return { ...resolveMcpRequestAuthorization({ bearerPresented: true, bearerValidated: false, isSocketLocal: false, isTunneled: true, requestedProject }), reason };
    }
    const now = Math.floor(Date.now() / 1000);
    const source = String(claims?.sub || '').trim().toLowerCase();
    const accountId = String(claims?.act || '').trim();
    const exp = Number(claims?.exp);
    const iat = Number(claims?.iat);
    const jti = String(claims?.jti || '').trim();
    const cls = String(claims?.cls || '').trim();
    if (!source || !jti || !Number.isFinite(iat) || !Number.isFinite(exp) || iat > now + 5 || exp <= now - 5 || exp > now + 65 || exp > iat + 60 || claims?.scope !== 'findings') {
      logForwardedIdentityRefusal(token, 'signature');
      return { ...resolveMcpRequestAuthorization({ bearerPresented: true, bearerValidated: false, isSocketLocal: false, isTunneled: true, requestedProject }), reason: 'signature' };
    }
    for (const [seenJti, expiresAt] of usedForwardedDelegationJtis) {
      if (expiresAt <= Date.now()) usedForwardedDelegationJtis.delete(seenJti);
    }
    if (!accountId || !canonical.accountId || accountId !== canonical.accountId) {
      logForwardedIdentityRefusal(token, 'account mismatch');
      return { ...resolveMcpRequestAuthorization({ bearerPresented: true, bearerValidated: false, isSocketLocal: false, isTunneled: true, requestedProject }), reason: 'account mismatch' };
    }
    if (usedForwardedDelegationJtis.has(jti)) {
      logForwardedIdentityRefusal(token, 'replayed');
      return { ...resolveMcpRequestAuthorization({ bearerPresented: true, bearerValidated: false, isSocketLocal: false, isTunneled: true, requestedProject }), reason: 'replayed' };
    }
    if (!['operator', 'project-agent'].includes(cls)
        || (cls === 'project-agent' && String(claims?.project || '').trim() !== String(requestedProject || '').trim())) {
      logForwardedIdentityRefusal(token, 'class-exceeded');
      return { ...resolveMcpRequestAuthorization({ bearerPresented: true, bearerValidated: false, isSocketLocal: false, isTunneled: true, requestedProject }), reason: 'class-exceeded' };
    }
    usedForwardedDelegationJtis.set(jti, exp * 1000);
    if (cls === 'project-agent') {
      const projectAuthorization = resolveMcpRequestAuthorization({
        tokenEntry: { scope: `project:${requestedProject}` }, bearerPresented: true, bearerValidated: true,
        isSocketLocal: false, isTunneled: true, requestedProject,
      });
      return { ...projectAuthorization, accountId, credentialKind: 'project-agent-delegation', reason: 'delegated project authority' };
    }
    return {
      ...resolveMcpRequestAuthorization({
        bearerPresented: true, bearerValidated: true, jwtClaims: { accountId },
        jwtCredentialKind: 'operator-delegation', isSocketLocal: false, isTunneled: true, requestedProject,
      }),
      credentialKind: 'operator-delegation',
    };
  }

  async function resolveForwardedRelayAuthorization(originContext = {}, requestedProject = null) {
    const raw = originContext.forwardedCredential?.authorization;
    const match = /^Bearer\s+(.+)$/i.exec(String(raw || '').trim());
    const token = match?.[1] || '';
    if (!token) {
      return resolveMcpRequestAuthorization({
        bearerPresented: false, isSocketLocal: false, isTunneled: true, requestedProject,
      });
    }
    let snapshot = config;
    try { snapshot = loadConfig(); } catch { /* fail closed against the mounted snapshot */ }
    const hashed = await validateMcpV2HashedBearer(snapshot, token);
    if (hashed.ok) {
      return resolveMcpRequestAuthorization({
        tokenEntry: hashed.entry, bearerPresented: true, bearerValidated: true,
        isSocketLocal: false, isTunneled: true, requestedProject,
      });
    }
    const secret = getCachedOauthSecret();
    if (secret && jwt.decode(token)?.iss === 'orbit-node') return resolveForwardedDelegation(token, secret, requestedProject);
    logForwardedIdentityRefusal(token, 'signature');
    return { ...resolveMcpRequestAuthorization({ bearerPresented: true, bearerValidated: false, isSocketLocal: false, isTunneled: true, requestedProject }), reason: 'signature' };
  }

  function authorityRefusal(name, authorization, options = {}, originContext = {}) {
    const authority = authorization?.authority || 'unauthenticated';
    const identityKey = options.workingSessionHandle
      || options.mcpSessionId
      || originContext.mcpSessionId
      || originContext.transportSessionId
      || 'unknown';
    if (!loggedAuthorityRefusals.has(identityKey)) {
      loggedAuthorityRefusals.add(identityKey);
      log(`[mcp-authority] refused session=${identityKey} tool=${name} authority=${authority} reason=${authorization?.reason || 'none'}; validated operator or permitted project authority required`);
    }
    return {
      content: [{ type: 'text', text: JSON.stringify({
        error: 'mcp_authority_forbidden',
        authority,
        credentialKind: authorization?.credentialKind || 'none',
        reason: authorization?.reason || 'no validated credential',
        message: originContext.origin === 'relay' && authorization?.authority === 'unauthenticated'
          ? ({
              signature: 'Forwarded identity could not be verified.',
              audience: 'Forwarded identity was issued for a different node.',
              'account mismatch': 'Forwarded identity belongs to a different account.',
              expired: 'Forwarded identity has expired.',
              replayed: 'Forwarded identity has already been used.',
              'class-exceeded': 'Forwarded identity is not authorized for this project.',
            }[authorization?.reason] || 'Forwarded identity could not be verified.')
          : `Resolved authority is ${authority}; this operation requires a validated operator credential or a capability explicitly allowed for that authority.`,
      }, null, 2) }],
      isError: true,
    };
  }

  const queueSubmissions = createQueueSubmissions(getDb);

  // Tools whose own reply already reports the caller's note inbox.
  const NOTE_INBOX_SELF_REPORTING_TOOLS = new Set(['orbit_note_list', 'orbit_note_ack', 'orbit_note_send', 'orbit_note_join', 'orbit_agent_identify']);

  // Push without a push channel: an identified agent sees its unread-note
  // count on whatever Orbit tool it calls next. Fail-open; never alters the
  // tool's own content or error state.
  function appendNoteInboxHint(name, args, options, result) {
    try {
      if (NOTE_INBOX_SELF_REPORTING_TOOLS.has(name) || !Array.isArray(result?.content)) return result;
      const sessionId = options?.mcpSessionId;
      const agentId = (typeof args?.as_agent === 'string' && args.as_agent)
        || (sessionId && sessionId !== 'local' ? noteAgentByTransportSession.get(sessionId) : null);
      if (!agentId) return result;
      const hint = getAgentInboxHint(agentId);
      if (!hint) return result;
      return { ...result, content: [...result.content, { type: 'text', text: hint.text }] };
    } catch {
      return result;
    }
  }

  async function executeMcpTool(name, args = {}, options = {}, originContext = { origin: 'individual', accountId: null, mcpTokenId: null }) {
    const sessionId = verifiedSwarmSessions.get(options.mcpSessionId || options.sessionId);
    const unframed = appendNoteInboxHint(name, args, options, await withSwarmMeteredSession(sessionId, () => executeMcpToolUnframed(name, args, options, originContext)));
    if (name === 'orbit_queue_prompt' && unframed?.isError && args.guided_first_task === true) {
      broadcastDeployEvent({ type: 'guided-task-queue-failed', project: 'qubic' });
    }
    return withMcpProvenance(unframed, {
      source: 'orbit-hosted-mcp', tool: name, connection: options.mcpSessionId,
    });
  }

  async function executeMcpToolUnframed(name, args = {}, options = {}, originContext = { origin: 'individual', accountId: null, mcpTokenId: null }) {
      let authorization = options.authorization || null;
      if (originContext.origin === 'relay' && !authorization) {
        authorization = await resolveForwardedRelayAuthorization(originContext, args?.project || null);
        options = { ...options, authorization };
      }
      if (authorization && !isMcpToolAllowedForAuthorization(name, authorization)) {
        return authorityRefusal(name, authorization, options, originContext);
      }
      if (['operator-delegation', 'project-agent-delegation'].includes(authorization?.credentialKind)
          && !String(name).startsWith('orbit_findings_')) {
        return authorityRefusal(name, { ...authorization, reason: 'findings delegation scope' }, options, originContext);
      }
      if (name.startsWith('orbit_') && args.project) {
        args = { ...args, project: projectLedgerKey(config, args.project) || args.project };
      }
      if (authorization?.requestedProject) {
        authorization = { ...authorization, requestedProject: projectLedgerKey(config, authorization.requestedProject) || authorization.requestedProject };
        options = { ...options, authorization };
      }
      const mcpSessionId = options.mcpSessionId || options.sessionId || 'local';
      const promptSubmitter = promptSubmitterIdentity({ sessionId: mcpSessionId,
        callerKey: mcpWorkingSessionCallerKey(options, originContext), taskId: logicalMcpTaskId(options),
        sourceNode: typeof getLocalNodeName === 'function' ? getLocalNodeName() : null });
      const requestedSlug = resolveEffectiveMcpProjectSlug(args, options);
      const effectiveProjectSlug = projectLedgerKey(config, requestedSlug) || requestedSlug;
      if (TRIAGE_MCP_TOOL_NAMES.has(name)) {
        let result;
        try { result = await callTriageAgentTool(name, scopeTriageArgs(args, authorization)); }
        catch { result = { error: 'Triage request refused. Check the project scope and plugin connection.' }; }
        return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: !!result?.error };
      }
      if (ITSAPLAN_MCP_TOOL_NAMES.has(name)) {
        let result;
        try { result = await callItsaplanAgentTool(name, scopeItsaplanArgs(args, authorization)); }
        catch { result = { error: 'itsaplan request refused. Check the project scope and plugin connection.' }; }
        return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: !!result?.error };
      }

      // Working-session validation is opt-in. Calls without a handle never
      // look up a task or principal workspace, regardless of command effect.
      const workingSessionCallerKey = mcpWorkingSessionCallerKey(options, originContext);
      const workingSessionNode = getWorkingSessionNode();
      const publicWorkingSessionContractValid = !toolCanRequireWorkingSession(name)
        || Boolean(registeredTools.find(tool => tool.name === name)?.inputSchema?.properties?.working_session);
      const workingSessionGate = await resolveMcpWorkingSessionForCall({
        toolName: name,
        args,
        options,
        effectiveProjectSlug,
        projects: config.projects || {},
        callerKey: workingSessionCallerKey,
        registry: mcpWorkingSessions,
        nodeId: workingSessionNode.nodeId,
        publicContractValid: publicWorkingSessionContractValid,
      });
      if (workingSessionGate.refusal) {
        return {
          content: [{ type: 'text', text: JSON.stringify({
            error: workingSessionGate.refusal.code,
            ...workingSessionGate.refusal,
          }, null, 2) }],
          isError: true,
        };
      }
      const workingSessionWorkspaceRoot = workingSessionGate.effect === REPO_EFFECT_PROJECT_REPO_WRITE
        || ['orbit_exec_shell', 'orbit_read_file', 'orbit_write_file', 'orbit_list_files'].includes(name)
        ? workingSessionGate.workspaceRoot
        : null;

      // Authorize before joining a submission. Recursive dispatch carries an
      // unforgeable, server-owned context; clients cannot bypass validation.
      const guidedQubic = name === 'orbit_queue_prompt' && args.guided_first_task === true;
      if (guidedQubic && (args.confirm_id != null || args.sandbox_session_id || args.project !== 'qubic' || !args.model || !config.projects?.qubic?.tags?.includes('qubic'))) {
        return { isError: true, content: [{ type: 'text', text: 'Use the installed Qubic project and specify a model for your connected agent.' }] };
      }
      const submission = options[queueSubmissionContext];
      if (name === 'orbit_queue_prompt' && args.content && args.confirm_id == null && !submission) {
        try {
          const result = await queueSubmissions.run(args, promptSubmitter || { callerKey: workingSessionCallerKey, sessionId: mcpSessionId }, context =>
            executeMcpToolUnframed(name, args, { ...options, [queueSubmissionContext]: context }, originContext));
          return prepareEndpointIdentityResponse(name, result, args, originContext);
        } catch (error) {
          return prepareEndpointIdentityResponse(name, {
            content: [{ type: 'text', text: JSON.stringify({ error: error.message, code: error.code }) }], isError: true,
          }, args, originContext);
        }
      }

      // Per-handler timeout: 90s for most tools, 300s for IS generation tools (#1743).
      // Raised 30s -> 90s: Codex (codexMcpManaged) hard-stalls when a tool call is
      // reaped, so it dies on transient Orbit latency spikes (busy event loop / heavy
      // completion-log parse) that Claude/Gemini just wait out. 90s gives a call room
      // to recover instead of reaping the agent. Genuinely fast tools still return in ms.
      const TOOL_TIMEOUT_MS =
        (name === 'is_generate_image' || name === 'is_generate_image_b64' || name === 'is_generate_video' || name === 'is_generate_preview' || name === 'is_remove_background') ? 300_000 :
        name === 'is_pixelart_generate' ? 660_000 :
        name === 'is_generate_icon_batch' ? 180_000 :
        name === 'orbit_bootstrap_from_git' ? 600_000 :
        name === 'orbit_watch_sessions_scan' ? 600_000 :
        name === 'orbit_finish_worktree_session' ? DEFAULT_CANONICAL_WRITE_PUSH_TIMEOUT_MS :
        90_000;
      const effectiveToolTimeoutMs = Number.isFinite(options.toolTimeoutMs) ? options.toolTimeoutMs : TOOL_TIMEOUT_MS;
      const queueToolTiming = shouldInstrumentMcpQueueTool(name)
        ? createMcpQueueToolTiming(name, { timeoutMs: effectiveToolTimeoutMs })
        : null;
      const runQueueToolDbPhase = (phase, fn) => queueToolTiming
        ? queueToolTiming.measureDb(phase, fn)
        : fn();
      const runQueueToolProjectionPhase = (phase, fn) => queueToolTiming
        ? queueToolTiming.measureProjection(phase, fn)
        : fn();

      let timeoutId = null;
      let queueToolTimeoutFired = false;
      const timeoutPromise = new Promise((resolve) => {
        timeoutId = setTimeout(() => {
          console.warn(`[mcp] tool ${name} timed out for session ${mcpSessionId?.slice(0, 8) ?? 'none'}`);
          log(`[mcp] tool ${name} timed out for session ${mcpSessionId}`);
          if (queueToolTiming) {
            queueToolTimeoutFired = true;
            if (submission) submission.controller.abort(Object.assign(new Error('MCP queue response timed out; insertion abandoned.'), { code: 'QUEUE_MCP_TIMEOUT' }));
            log(queueToolTiming.logLine('timeout'));
            resolve(buildMcpQueueToolTimeoutResult(queueToolTiming, submission ? {
              idempotency_key: submission.retryKey,
              rowMayStillBeCreated: false,
              rowCreated: submission.rowId != null,
              id: submission.rowId,
            } : null));
            return;
          }
          resolve({
            content: [{ type: 'text', text: JSON.stringify({ error: 'Tool timed out — Orbit server may be busy. Try again in a moment.', tool: name }, null, 2) }],
            isError: true,
          });
        }, effectiveToolTimeoutMs);
      });

      const handlerResult = await Promise.race([
        (async () => {
      try {

      if (categorizedToolRegistry.has(name)) {
        return await categorizedToolRegistry.execute(name, args, {
          effectiveProjectSlug,
          sessionProjectSlug: options.sessionProjectSlug || options.authorization?.requestedProject || null,
          // #7238 — an external agent that already bound itself to a project
          // via orbit_start_worktree_session needs no project argument on
          // later findings calls; only findings.js reads this field today.
          workingSessionProjectSlug: workingSessionGate.session?.projectSlug || null,
          workingSessionWorkspaceRoot,
          mcpSessionId,
          options,
          originContext,
          runQueueToolDbPhase,
        });
      }

      // ── orbit_image_studio_restart (#7593) ──
      // Orbit spawns Sivants Studio's backend itself, so pm2 restarts nothing and
      // agents that reached for it silently kept running old code. This is the
      // tool the restart instruction points at.
      if (name === 'orbit_image_studio_restart') {
        if (typeof restartImageStudio !== 'function') {
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'Image Studio restart is unavailable in this Orbit process.' }, null, 2) }],
            isError: true,
          };
        }
        let report;
        try {
          report = await restartImageStudio({ force: args.force === true });
        } catch (error) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: error?.message || 'Image Studio restart failed' }, null, 2) }],
            isError: true,
          };
        }
        return {
          content: [{
            type: 'text',
            text: JSON.stringify(report, null, 2),
          }],
          ...(report?.ok === true ? {} : { isError: true }),
        };
      }

      // One project resolution for shell, file reads, and file writes.
      // Only a presented opt-in handle changes the registered checkout.
      const resolveProject = (slug) => {
        if (!slug) return { error: `"project" parameter is required.` };
        const p = config.projects[slug];
        if (!p) {
          const message = authorization?.authority === 'operator'
            ? `Operator authenticated, but project '${slug}' is not registered on this node.`
            : `Project '${slug}' not found. Available: ${Object.keys(config.projects).join(', ')}`;
          return { error: message };
        }
        if (workingSessionWorkspaceRoot && workingSessionGate.session?.projectSlug === slug) {
          return { project: { ...p, path: workingSessionWorkspaceRoot, canonicalPath: p.path } };
        }
        return { project: p };
      };
      const resolveProjectPath = (path) => {
        if (!path || isAbsolute(String(path))) return path;
        const slug = workingSessionGate.session?.projectSlug || args.project || effectiveProjectSlug;
        if (!slug) return path;
        const { project, error } = resolveProject(slug);
        if (error) throw new Error(error);
        return resolve(project.path, String(path));
      };
      const buildOnlyToolError = (slug) => ({
        content: [{ type: 'text', text: `Project '${slug}' is build-only on this node; authoring tools are disabled.` }],
        isError: true,
      });
      const buildOnlyProjectForPath = (absolutePath) => {
        const normalized = resolve(absolutePath).replace(/\\/g, '/').toLowerCase();
        return Object.entries(config.projects || {}).find(([, project]) => {
          if (!project?.path || !isBuildOnlyProject(project)) return false;
          const root = resolve(project.path).replace(/\\/g, '/').toLowerCase();
          return normalized === root || normalized.startsWith(`${root}/`);
        })?.[0] || null;
      };
      const SANDBOX_MCP_RUNNABLE_STATUSES = new Set(['active', 'healthy']);
      const normalizeSandboxMcpStatus = (status) => {
        if (status === 'active') return 'healthy';
        if (status === 'discarded' || status === 'promoted') return 'stopped';
        if (status === 'conflict') return 'error';
        return status || 'unknown';
      };
      const formatSandboxSessionForMcp = (row) => ({
        id: String(row.id),
        branch: row.branch || null,
        port: row.port ?? row.server_port ?? row.serverPort ?? row.dev_port ?? row.devPort ?? row.sandbox_port ?? row.sandboxPort ?? null,
        status: normalizeSandboxMcpStatus(row.status),
        project: row.project,
        createdAt: row.created_at || row.createdAt || null,
      });

      // ── orbit_status ──
      // Individual MCP serves only this machine; Node MCP handles remote routing.
      const nodeParamIntercept = validateIndividualMcpNodeParam(name, args, originContext);
      if (nodeParamIntercept) return nodeParamIntercept;

      if (name === 'orbit_list_nodes') {
        // #2242a — production-ready. Individual MCP serves exactly one node:
        // this machine, which is always online and always primary.
        // Identity values are resolved at read time; unavailable vault values
        // become a hostname or non-secret fingerprint, never a vault sentinel.
        const localNode = getLocalNodeRosterEntry();
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              nodes: [{
                ...localNode,
                online: true,      // always true — this node is responding
                is_primary: true,  // always true on Individual MCP — only node
              }],
            }, null, 2),
          }],
          vaultRedactionExemptServices: NODE_IDENTITY_VAULT_SERVICES,
        };
      }

      if (name === 'orbit_claim_work') {
        const ttlMs = args.ttl_seconds == null
          ? DEFAULT_WORK_CLAIM_TTL_MS
          : Number(args.ttl_seconds) * 1000;
        const result = announceWorkClaim(args.topic, { ttlMs });
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }

      if (name === 'orbit_list_work_claims') {
        return { content: [{ type: 'text', text: JSON.stringify(listOpenWorkClaims(), null, 2) }] };
      }

      if (name === 'orbit_swarm_propose') {
        try {
          const r = getSwarmRuntime(); if (!r) throw new Error('Swarm runtime is unavailable on this node');
          const plan = r.service.propose(args);
          return { content: [{ type: 'text', text: JSON.stringify(await r.service.view(plan.id)) }] };
        } catch (e) { return { isError: true, content: [{ type: 'text', text: e.message }] }; }
      }

      if (name === 'orbit_agent_identify') {
        try {
          const clientName = sessions.get(mcpSessionId)?.clientInfo?.name || originContext?.clientName || null;
          const result = identifyNoteAgent({ ...args, client_name: clientName });
          const wake = claimNoteAgentWakeTarget(result.agent.agentId, {
            agentSessionId: args?.agent_session_id || options?.agentSessionId || null,
            agentSessionToken: args?.agent_session_token || null,
          });
          if (wake) result.wakeOnNote = wake;
          if (wake?.bound && mcpSessionId !== 'local') verifiedSwarmSessions.set(mcpSessionId, wake.agentSessionId);
          if (mcpSessionId && mcpSessionId !== 'local') {
            noteAgentByTransportSession.set(mcpSessionId, result.agent.agentId);
            if (noteAgentByTransportSession.size > 2_000) {
              noteAgentByTransportSession.delete(noteAgentByTransportSession.keys().next().value);
            }
          }
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: error.code || 'NODE_NOTE_ERROR', message: error.message }, null, 2) }], isError: true };
        }
      }

      if (name === 'orbit_agent_peers') {
        try {
          return { content: [{ type: 'text', text: JSON.stringify(await listNoteAgentPeers(args), null, 2) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: error.code || 'NODE_NOTE_ERROR', message: error.message }, null, 2) }], isError: true };
        }
      }

      if (name === 'orbit_note_send') {
        try {
          const result = sendNodeNote(withNoteAgent(args, mcpSessionId));
          return {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            ...(result.threadError ? { isError: true } : {}),
          };
        } catch (error) {
          return { content: [{ type: 'text', text: JSON.stringify({
            error: error.error || (error.code === 'THREAD_BUDGET_EXHAUSTED' ? 'thread_budget_exhausted' : (error.code || 'NODE_NOTE_ERROR')),
            code: error.code || 'NODE_NOTE_ERROR', message: error.message,
            ...(error.threadState ? { threadState: error.threadState } : {}),
          }, null, 2) }], isError: true };
        }
      }

      if (name === 'orbit_note_list') {
        try {
          return { content: [{ type: 'text', text: JSON.stringify(listNodeNotes(withNoteAgent(args, mcpSessionId)), null, 2) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: error.code || 'NODE_NOTE_ERROR', message: error.message }, null, 2) }], isError: true };
        }
      }

      if (name === 'orbit_note_join') {
        try {
          if (args?.lookup_only === true) {
            return { content: [{ type: 'text', text: JSON.stringify(lookupNodeThreadsForJoin(args), null, 2) }] };
          }
          let joinArgs = withNoteAgent(args, mcpSessionId);
          if (!joinArgs?.as_agent) {
            const clientName = sessions.get(mcpSessionId)?.clientInfo?.name || originContext?.clientName || null;
            const identified = identifyNoteAgent({ client_name: clientName });
            if (mcpSessionId && mcpSessionId !== 'local') {
              noteAgentByTransportSession.set(mcpSessionId, identified.agent.agentId);
              if (noteAgentByTransportSession.size > 2_000) {
                noteAgentByTransportSession.delete(noteAgentByTransportSession.keys().next().value);
              }
            }
            joinArgs = { ...joinArgs, as_agent: identified.agent.agentId };
          }
          const result = await joinNodeThread(joinArgs);
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: JSON.stringify({
            error: error.code || 'NODE_NOTE_ERROR', message: error.message,
            ...(error.candidates ? { candidates: error.candidates } : {}),
          }, null, 2) }], isError: true };
        }
      }

      if (name === 'orbit_note_ack') {
        try {
          return { content: [{ type: 'text', text: JSON.stringify(acknowledgeNodeNote(args.note_id, withNoteAgent(args, mcpSessionId)), null, 2) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: error.code || 'NODE_NOTE_ERROR', message: error.message }, null, 2) }], isError: true };
        }
      }

      if (name === 'orbit_status') {
        const noteSummary = getNodeNoteUnreadSummary();
        if (args.project) {
          const { project, error } = resolveProject(args.project);
          if (error) return { content: [{ type: 'text', text: error }], isError: true };
          return { content: [{ type: 'text', text: JSON.stringify({ ...enrichWithColor(await buildStatusForProjectAsync(args.project, project)), slug: project.currentSlug || args.project, ...noteSummary }, null, 2) }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify((await buildAllStatusesAsync(config.projects)).map((status) => ({ ...enrichWithColor(status), slug: status.currentSlug || status.slug, ...noteSummary })), null, 2) }] };
      }

      // ── orbit_lock_file (#2293a) ──
      if (name === 'orbit_lock_file') {
        const { error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        if (!args.pattern || typeof args.pattern !== 'string' || !args.pattern.trim()) {
          return { content: [{ type: 'text', text: '"pattern" parameter is required.' }], isError: true };
        }
        try {
          const lock = createFileLock({ project: args.project, pattern: args.pattern, reason: args.reason, queueRowId: args.queueRowId });
          log(`[file-locks] ${lock.project}: locked '${lock.pattern}' via MCP (${lock.id})${lock.queueRowId != null ? ` queueRow=${lock.queueRowId}` : ''}`);
          broadcastDeployEvent({ type: 'locks-updated' });
          return { content: [{ type: 'text', text: JSON.stringify(lock, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }, null, 2) }], isError: true };
        }
      }

      // ── orbit_unlock_file (#2293a) ──
      if (name === 'orbit_unlock_file') {
        const { error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        if (!args.id && !args.pattern) {
          return { content: [{ type: 'text', text: 'Provide either "id" or "pattern" to release a lock.' }], isError: true };
        }
        try {
          const result = releaseFileLocks({
            project: args.project,
            id: args.id,
            pattern: args.pattern,
            confirm: args.confirm,
          });
          if (result.error) {
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: true };
          }
          if (result.released > 0) {
            log(`[file-locks] ${args.project}: released ${result.released} lock(s) via MCP`);
            broadcastDeployEvent({ type: 'locks-updated' });
          }
          return { content: [{ type: 'text', text: JSON.stringify({ released: result.released, locks: result.locks }, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }, null, 2) }], isError: true };
        }
      }

      // ── orbit_list_locks (#2293a) ──
      if (name === 'orbit_list_locks') {
        if (args.project) {
          const { error } = resolveProject(args.project);
          if (error) return { content: [{ type: 'text', text: error }], isError: true };
        }
        const locks = loadFileLocks(args.project || undefined);
        return { content: [{ type: 'text', text: JSON.stringify({ locks, total: locks.length }, null, 2) }] };
      }

      // ── orbit_list_projects ──
      if (name === 'orbit_list_projects') {
        fireEvent('step-1', 'mcp_probe');
        const statuses = await buildAllStatusesAsync(matchingProjects(config, args.query));
        const projects = statuses.map((s) => {
          const c = getProjectColor(s.slug);
          return {
            slug: config.projects[s.slug].currentSlug || s.slug,
            project_id: config.projects[s.slug].id,
            display_name: s.project,
            path: config.projects[s.slug]?.path,
            status: s.code_status,
            current_prompt: s.current_prompt,
            color: c.hex,
            colorIndex: c.colorIndex,
          };
        });
        return { content: [{ type: 'text', text: JSON.stringify(args.query ? { ambiguous: projects.length > 1, projects } : { projects }, null, 2) }] };
      }

      // ── orbit_code_search ──
      if (name === 'orbit_code_search') {
        try {
          const searchScope = await resolveCodeSearchScope({
            args,
            sessionProjectSlug: effectiveProjectSlug,
            projects: config.projects,
            memtraceProxy,
            restrictToSessionProject: !!effectiveProjectSlug,
          });
          if (searchScope.scopeError) {
            return {
              content: [{ type: 'text', text: JSON.stringify(searchScope.scopeError, null, 2) }],
              isError: true,
            };
          }
          const result = await memtraceProxy.search({
            query: args.query,
            limit: typeof args.limit === 'number' ? args.limit : 20,
            repo_id: searchScope.repoIdForSearch,
            file_path: args.file_path || null,
            include_diagnostics: !!args.include_diagnostics,
            scope_source: searchScope.scopeSource,
            searched_project_slug: searchScope.searchedProjectSlug,
            searched_repo_name: searchScope.searchedRepoName,
            project_slug: effectiveProjectSlug,
            allowDefaultRepo: searchScope.allowDefaultRepo === true,
            workspaceWide: searchScope.workspaceWide === true,
          });
          const indexCoverage = {
            state: result?.unavailable || result?.error || result?.isError ? 'unavailable' : 'shared-canonical',
            repositoryPath: config.projects?.[effectiveProjectSlug]?.path || null,
            repositoryId: result?.searchedRepoId || searchScope.repoIdForSearch || null,
            indexedRevision: result?.indexedRevision || result?.revision || null,
            currentWorktreeCoverage: false,
            message: 'Shared canonical index; your branch changes come from local files. An unreported indexed revision is unknown.',
          };
          if (Array.isArray(result?.content)) return { ...result, content: [...result.content,
            { type: 'text', text: JSON.stringify({ indexCoverage }) }] };
          return { content: [{ type: 'text', text: JSON.stringify({ ...result, indexCoverage }, null, 2) }] };
        } catch (err) {
          log(`[memtrace] orbit_code_search failed: ${err.message}`);
          return {
            content: [{ type: 'text', text: JSON.stringify({ error: err.message, tool: 'orbit_code_search' }, null, 2) }],
            isError: true,
          };
        }
      }

      // #8614 — the decisions Orbit records (findings with a decision status)
      // carry a project boundary, so a project agent's recall gets them with
      // their status even though Cortex stays unavailable to it below.
      if (effectiveProjectSlug && name === 'orbit_recall_decision') {
        const cortex = { status: 'unavailable', reason: 'Canonical Cortex has no verified project boundary; inspect local files.' };
        let recorded;
        try {
          recorded = await readRecordedProjectDecisions({
            project: effectiveProjectSlug, query: args.query, limit: typeof args.limit === 'number' ? args.limit : 8,
            getFindingsNode: getProjectFindingsRuntimeNode,
          });
        } catch (err) {
          recorded = { status: 'unavailable', reason: err.message, decisions: [] };
        }
        if (recorded.status === 'ok') {
          return { content: [{ type: 'text', text: JSON.stringify({ ...recorded, cortex }, null, 2) }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify({ ...cortex, recordedDecisions: recorded }, null, 2) }] };
      }

      // The installed Cortex global-id endpoints have no repository boundary,
      // and a repository query is not yet a proven filter on its decision stream.
      // Project agents must receive an explicit unavailable state, not broad data.
      if (effectiveProjectSlug && ['orbit_recall_decision', 'orbit_why_here', 'orbit_decision_detail'].includes(name)) {
        return { content: [{ type: 'text', text: JSON.stringify({ status: 'unavailable',
          reason: 'Canonical Cortex has no verified project boundary; inspect local files.',
        }) }] };
      }

      // ── orbit_recall_decision ──
      if (name === 'orbit_recall_decision') {
        // #8614 — a named project also gets the decisions Orbit records for it,
        // with their status, beside whatever Cortex answers.
        const recordedSlug = (typeof args.project === 'string' && args.project.trim()) ? args.project.trim() : null;
        let recordedDecisions = null;
        if (recordedSlug) {
          try {
            recordedDecisions = await readRecordedProjectDecisions({
              project: recordedSlug, query: args.query, limit: typeof args.limit === 'number' ? args.limit : 8,
              getFindingsNode: getProjectFindingsRuntimeNode,
            });
          } catch (err) {
            recordedDecisions = { status: 'unavailable', reason: err.message, decisions: [] };
          }
        }
        const withRecorded = payload => (recordedDecisions ? { ...payload, recordedDecisions } : payload);
        try {
          if (typeof memtraceProxy?.recallDecisions !== 'function') {
            return {
              content: [{ type: 'text', text: JSON.stringify(withRecorded({ error: 'Cortex recall unavailable — Memtrace 0.8.55+ required.', tool: 'orbit_recall_decision' }), null, 2) }],
              isError: !recordedDecisions,
            };
          }
          const limit = typeof args.limit === 'number' ? args.limit : 8;
          const slug = (typeof args.project === 'string' && args.project.trim()) ? args.project.trim() : effectiveProjectSlug;
          let repoId = null;
          if (slug && typeof memtraceProxy.resolveRepoIdForProjectSlug === 'function') {
            repoId = memtraceProxy.resolveRepoIdForProjectSlug(slug) || null;
          }
          const resp = await memtraceProxy.recallDecisions({ query: args.query, repo_id: repoId, limit });
          if (!resp?.ok) {
            const reason = resp?.warmingUp
              ? `Cortex ${resp?.cortexStatus?.snapshotState || 'warming'}`
              : (resp?.error || `status ${resp?.status || 'unknown'}`);
            return { content: [{ type: 'text', text: JSON.stringify(withRecorded({ status: resp?.warmingUp ? 'warming' : 'unavailable', reason, decisions: [] }), null, 2) }] };
          }
          const parsed = parseDecisionsPayload(resp.data);
          if (parsed.state === 'pending') {
            return { content: [{ type: 'text', text: JSON.stringify(withRecorded({ status: 'pending', message: 'Cortex is still warming its index — try again shortly.', decisions: [] }), null, 2) }] };
          }
          const ranked = rankDecisionsByQuery(parsed.decisions, args.query, limit);
          return { content: [{ type: 'text', text: JSON.stringify(withRecorded({
            status: 'ok',
            count: ranked.length,
            decisions: ranked,
            indexCoverage: { state: 'shared-canonical', repositoryId: repoId, currentWorktreeCoverage: false },
            followUp: { tool: 'orbit_decision_detail', parameter: 'decision_id' },
          }), null, 2) }] };
        } catch (err) {
          log(`[memtrace] orbit_recall_decision failed: ${err.message}`);
          return {
            content: [{ type: 'text', text: JSON.stringify({ error: err.message, tool: 'orbit_recall_decision' }, null, 2) }],
            isError: true,
          };
        }
      }

      if (name === 'orbit_why_here') {
        const symbolId = String(args.symbol_id || '').trim();
        if (!/^\d+$/.test(symbolId) || symbolId === '0') {
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'symbol_id must be a positive MemCortex node id', tool: 'orbit_why_here' }, null, 2) }], isError: true };
        }
        const response = await memtraceProxy?.whyIsThisHere?.({ symbol_id: symbolId });
        if (!response?.ok) {
          return { content: [{ type: 'text', text: JSON.stringify({ status: 'unavailable', reason: response?.error || 'Cortex unavailable' }, null, 2) }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify({ status: 'ok', symbol_id: symbolId, lineage: response.data }, null, 2) }] };
      }

      if (name === 'orbit_decision_detail') {
        const decisionId = String(args.decision_id || '').trim();
        if (!/^\d+$/.test(decisionId) || decisionId === '0') {
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'decision_id must be a positive Cortex decision id', tool: 'orbit_decision_detail' }, null, 2) }], isError: true };
        }
        const response = await memtraceProxy?.getDecisionDetail?.({ decision_id: decisionId });
        if (!response?.ok) {
          return { content: [{ type: 'text', text: JSON.stringify({ status: 'unavailable', reason: response?.error || 'Cortex unavailable' }, null, 2) }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify({ status: 'ok', ...response.data }, null, 2) }] };
      }

      if (name === 'relay_channels') {
        return _bridgeRelay({
          path: '/api/bridge/channels/mine',
        });
      }

      if (name === 'relay_poll') {
        const channel = await _bridgeResolveChannelId(args);
        if (!channel.ok) return channel.response;
        const response = await _bridgeRelay({
          path: `/api/bridge/channels/${encodeURIComponent(channel.channelId)}/poll`,
        });
        if (!response?.isError) _bridgeUnreadNoticeCache.markChannelRead(channel.channelId);
        return response;
      }

      if (name === 'relay_post') {
        if (!args.content || typeof args.content !== 'string') {
          return { content: [{ type: 'text', text: '"content" parameter is required.' }], isError: true };
        }
        const allowedArtifactTypes = new Set(['query', 'finding', 'proposal', 'response', 'screenshot']);
        const artifactType = args.artifact_type || 'response';
        if (!allowedArtifactTypes.has(artifactType)) {
          return { content: [{ type: 'text', text: '"artifact_type" must be one of: query, finding, proposal, response, screenshot.' }], isError: true };
        }
        const channel = await _bridgeResolveChannelId(args);
        if (!channel.ok) return channel.response;
        const response = await _bridgeRelay({
          method: 'POST',
          path: `/api/bridge/channels/${encodeURIComponent(channel.channelId)}/messages/pending`,
          body: { content: args.content, artifact_type: artifactType },
        });
        if (response?.isError) return response;

        let pending;
        try { pending = JSON.parse(response?.content?.[0]?.text || 'null'); } catch { pending = null; }
        const pendingId = typeof pending?.pending_id === 'string' ? pending.pending_id.trim() : '';
        if (!pendingId) {
          return _bridgeResponse({
            error: 'Bridge pending response did not include pending_id.',
          }, true);
        }
        _bridgePendingChannels.set(pendingId, channel.channelId);
        return _bridgeResponse({
          pending_id: pendingId,
          content: pending.content ?? args.content,
          artifact_type: pending.artifact_type || artifactType,
          status: 'pending_approval',
        });
      }

      if (name === 'relay_confirm') {
        const pendingId = typeof args.pending_id === 'string' ? args.pending_id.trim() : '';
        if (!pendingId) {
          return _bridgeResponse({ error: '"pending_id" parameter is required.' }, true);
        }
        if (args.user_confirmed !== true) {
          return _bridgeResponse({
            error: 'relay_confirm requires user_confirmed: true after the user explicitly approves the exact pending content.',
          }, true);
        }

        const channelId = _bridgePendingChannels.get(pendingId);
        if (!channelId) {
          return _bridgeResponse({
            error: 'Unknown or expired pending_id. Call relay_post again and ask the user to approve the newly returned content.',
          }, true);
        }
        const response = await _bridgeRelay({
          method: 'POST',
          path: `/api/bridge/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(pendingId)}/confirm`,
          body: { user_confirmed: true },
        });
        if (!response?.isError) _bridgePendingChannels.delete(pendingId);
        return response;
      }

      if (name === 'relay_history') {
        const channel = await _bridgeResolveChannelId(args);
        if (!channel.ok) return channel.response;
        const response = await _bridgeRelay({
          path: `/api/bridge/channels/${encodeURIComponent(channel.channelId)}/messages`,
          query: { limit: typeof args.limit === 'number' ? args.limit : 50 },
        });
        if (!response?.isError) _bridgeUnreadNoticeCache.markChannelRead(channel.channelId);
        return response;
      }

      if (name === 'relay_status') {
        const channel = await _bridgeResolveChannelId(args);
        if (!channel.ok) return channel.response;
        return _bridgeRelay({
          path: `/api/bridge/channels/${encodeURIComponent(channel.channelId)}/brief`,
        });
      }

      // ── orbit_debug_oauth ──
      if (name === 'orbit_debug_oauth') {
        try {
          const result = await runOauthDebugTest();
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ verdict: 'FAIL', error: err.message }, null, 2) }],
            isError: true,
          };
        }
      }

      // ── orbit_create_project ──
      if (name === 'orbit_create_project') {
        if (!args.slug) return { content: [{ type: 'text', text: JSON.stringify({ success: false, error: '"slug" parameter is required.' }) }], isError: true };
        if (!args.name) return { content: [{ type: 'text', text: JSON.stringify({ success: false, error: '"name" parameter is required.' }) }], isError: true };
        const slug = args.slug.toLowerCase().replace(/\s+/g, '-');
        try {
          // #8483 — the one creation path, shared with the brainstorm commit:
          // createRegisteredProject, MCP access, config.projects and memtrace.
          const result = await createOrbitProject({
            slug,
            name: args.name,
            projectPath: args.path || null,
            config,
            watchMemtraceProject,
            ensureMcpAccess: ensureProjectOrbitMcpAccess,
            registerMemtrace: ensureAllProjectsRegistered,
            log,
          });
          const resolvedPath = result.path;
          fireEvent('step-1', 'project_created', slug);
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                success: true,
                slug,
                name: args.name,
                path: resolvedPath,
                filesWritten: result.filesWritten,
                git: result.git,
                qaBootstrapped: result.qaBootstrapped,
              }, null, 2),
            }],
          };
        } catch (err) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ success: false, error: err.message }, null, 2) }],
            isError: true,
          };
        }
      }

      // ── orbit_scaffold ──
      if (name === 'orbit_scaffold') {
        const { project, error: projError } = resolveProject(args.project);
        if (projError) return { content: [{ type: 'text', text: projError }], isError: true };

        const dryRun = args.dry_run === true;
        const repairHandoffDefault = args.repair_handoff_default === true;
        const selectedFiles = args.selected_files;
        const projectPath = project.path;
        const projectName = project.display_name || args.project;
        const projectSlug = args.project;

        // Verify filesystem access before attempting writes
        try {
          accessSync(projectPath, constants.R_OK | constants.W_OK);
        } catch (err) {
          return { content: [{ type: 'text', text: `Filesystem permission error for ${projectPath}: ${err.message}` }], isError: true };
        }

        // Determine what's missing without writing.
        const scaffoldEntriesByPath = new Map(getScaffoldFileEntries(projectSlug).map((entry) => [entry.path, entry]));
        const missing = getMissingScaffoldFiles(projectPath, projectSlug, selectedFiles)
          .map((path) => {
            const entry = scaffoldEntriesByPath.get(path);
            return { rel: path, label: entry?.label || 'Scaffold file' };
          });

        if (missing.length === 0 && !repairHandoffDefault) {
          return { content: [{ type: 'text', text: `Project "${args.project}" is fully scaffolded — no files are missing.` }] };
        }

        if (dryRun) {
          const lines = missing.map(f => `  • ${f.rel} — ${f.label}`).join('\n');
          const repairLine = repairHandoffDefault
            ? project.handoffDefaultMode === 'override'
              ? '\nWould repair context/handoff-default.md only if it is the old generated stub.'
              : '\nHandoff-default repair would be skipped because this project inherits the shared default.'
            : '';
          return { content: [{ type: 'text', text: `Dry run for "${args.project}" (${projectPath}):\n\nWould create:\n${lines || '  (no missing files)'}${repairLine}\n\nRun with dry_run=false to apply.` }] };
        }

        const created = [];
        const errors = [];
        try {
          const result = await scaffoldProject(projectPath, projectName, projectSlug, { mode: 'repair', selectedFiles });
          created.push(...result.filesWritten);
          if (repairHandoffDefault) {
            const repair = repairStubHandoffDefault(projectPath, projectName, projectSlug, project.handoffDefaultMode);
            if (repair.repaired && !created.includes('context/handoff-default.md')) created.push('context/handoff-default.md');
          }
        } catch (err) {
          errors.push(err.message);
        }

        const summary = created.length > 0
          ? `Created ${created.length} file(s) for "${args.project}":\n${created.map(f => `  • ${f}`).join('\n')}`
          : `No new files created for "${args.project}".`;
        const errText = errors.length > 0 ? `\n\nErrors:\n${errors.map(e => `  ! ${e}`).join('\n')}` : '';
        return {
          content: [{ type: 'text', text: summary + errText }],
          isError: errors.length > 0 && created.length === 0,
        };
      }

      // ── orbit_status_markdown ──
      if (name === 'orbit_status_markdown') {
        if (args.project) {
          const { project, error } = resolveProject(args.project);
          if (error) return { content: [{ type: 'text', text: error }], isError: true };
          return { content: [{ type: 'text', text: formatStatusMarkdown(enrichWithColor(await buildStatusForProjectAsync(args.project, project))) }] };
        }
        const md = (await buildAllStatusesAsync(config.projects)).map(s => formatStatusMarkdown(enrichWithColor(s))).join('\n\n---\n\n');
        return { content: [{ type: 'text', text: md }] };
      }

      // ── orbit_get_context ──
      if (name === 'orbit_get_context') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const md = getAllContext(args.project, project, config.globalContextDir, config.defaultsGlobalDir, config.coreContextDir, { logger: log });
        return { content: [{ type: 'text', text: md }] };
      }

      // ── orbit_get_context_file ──
      if (name === 'orbit_get_context_file') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        if (!args.name) return { content: [{ type: 'text', text: '"name" parameter is required.' }], isError: true };

        const contextDir = join(project.path, project.context_dir);
        const file = getContextFile(contextDir, args.name, config.globalContextDir)
          || getContextFile(config.globalContextDir, args.name, config.globalContextDir)
          || getGlobalContextFileResolved(config.globalContextDir, config.defaultsGlobalDir, config.coreContextDir, args.name, { projectConfig: project });
        if (!file) {
          const projectFiles = listContextFiles(contextDir).map((f) => f.name);
          const globalFiles = listContextFiles(config.globalContextDir).map((f) => f.name);
          return {
            content: [{ type: 'text', text: `File '${args.name}' not found.\nProject files: ${projectFiles.join(', ') || 'none'}\nGlobal files: ${globalFiles.join(', ') || 'none'}` }],
            isError: true,
          };
        }
        return { content: [{ type: 'text', text: file.content }] };
      }

      // ── orbit_list_context ──
      if (name === 'orbit_list_context') {
        const subdirectory = typeof args.subdirectory === 'string'
          ? args.subdirectory
          : typeof args.prefix === 'string'
            ? args.prefix
            : '';
        const recursive = args.recursive === true;
        const globalFiles = listGlobalFilesWithSource(config.globalContextDir, config.defaultsGlobalDir, config.coreContextDir).map((f) => ({ ...f, source: 'global' }));

        if (!args.project) {
          return { content: [{ type: 'text', text: JSON.stringify({ files: globalFiles }, null, 2) }] };
        }

        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const contextDir = join(project.path, project.context_dir);
        const scopedGlobalFiles = listGlobalFilesWithSource(config.globalContextDir, config.defaultsGlobalDir, config.coreContextDir, { projectConfig: project }).map((f) => ({ ...f, source: 'global' }));
        const projectFiles = listContextFiles(contextDir, { recursive, subdirectory }).map((f) => ({ ...f, source: 'project' }));
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              project: project.display_name,
              files: [...scopedGlobalFiles, ...projectFiles],
            }, null, 2),
          }],
        };
      }

      // ── orbit_get_completions ──
      if (name === 'orbit_benchmark_results') {
        // Benchmark Mode Phase 1 (#3862) — read interface.
        try {
          if (args.jobId != null) {
            const read = readBenchmarkForMcp(getDb(), { ...args, kind: 'results' });
            return { content: [{ type: 'text', text: read.text || read.error }], isError: !!read.error };
          }
          const { project, error } = resolveProject(args.project);
          if (error) return { content: [{ type: 'text', text: error }], isError: true };
          const limit = Math.min(100, Number(args.limit) || 20);
          const jobs = benchListJobs(getDb(), { project: args.project, limit }).map((j) => ({
            id: j.id, status: j.status, dataset: j.dataset,
            headline: j.results?.verdict?.headline || null,
            createdAt: j.createdAt, completedAt: j.completedAt,
          }));
          return { content: [{ type: 'text', text: JSON.stringify({ project: args.project, count: jobs.length, jobs }, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `orbit_benchmark_results failed: ${err.message}` }], isError: true };
        }
      }

      if (name === 'orbit_benchmark_apply') {
        try {
          const benchmarkLifecycle = createBenchmarkLifecycle({
            getDb,
            resolveProject,
            getSecret,
            broadcast: broadcastDeployEvent,
            getConfig: () => config,
            recordApiUsage: _recordApiUsage,
          });
          // MCP array-stringify gotcha: coerce runId to a real number (or null).
          const runId = args.runId != null && args.runId !== '' ? Number(args.runId) : null;
          const result = benchmarkLifecycle.apply({
            jobId: Number(args.jobId),
            runId: Number.isFinite(runId) ? runId : null,
            actor: { type: 'mcp', name: 'orbit_benchmark_apply' },
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(result.body, null, 2) }],
            isError: result.statusCode >= 400,
          };
        } catch (err) {
          return { content: [{ type: 'text', text: `orbit_benchmark_apply failed: ${err.message}` }], isError: true };
        }
      }

      if (name === 'orbit_benchmark_reverify') {
        const port = resolveOrbitPort({ configuredPort: loadConfig().port });
        const response = await fetch(`http://localhost:${port}/api/benchmark/jobs/${encodeURIComponent(args.jobId)}/reverify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ runIds: args.runIds, reason: args.reason }),
        });
        return { content: [{ type: 'text', text: await response.text() }], isError: !response.ok };
      }
      if (benchmarkSuiteTools.some(tool => tool.name === name)) {
        const action = name.slice('orbit_benchmark_suite_'.length);
        const port = resolveOrbitPort({ configuredPort: loadConfig().port });
        const suffix = { create: '', status: '', results: '/results', cancel: '/cancel', rerun_cell: '/cells/rerun' }[action];
        const path = action === 'create' ? '' : '/' + encodeURIComponent(args.suiteId);
        const mutation = !['status','results'].includes(action);
        const response = await fetch(`http://localhost:${port}/api/benchmark/suites${path}${suffix}`,
          mutation ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args) } : {});
        return { content: [{ type: 'text', text: await response.text() }], isError: !response.ok };
      }
      if (name === 'orbit_benchmark_create' || name === 'orbit_benchmark_status' || name === 'orbit_benchmark_list' || name === 'orbit_benchmark_review' || name === 'orbit_benchmark_cancel' || name === 'orbit_benchmark_replay_check') {
        try {
          if ((name === 'orbit_benchmark_create') && (typeof args.rows === 'string' || typeof args.configs === 'string')) {
            return { content: [{ type: 'text', text: 'orbit_benchmark_create failed: rows/configs must be real JSON arrays, not stringified arrays.' }], isError: true };
          }
          const benchmarkLifecycle = createBenchmarkLifecycle({
            getDb,
            resolveProject,
            getSecret,
            broadcast: broadcastDeployEvent,
            getConfig: () => config,
          });
          let result;
          if (name === 'orbit_benchmark_create') result = await benchmarkLifecycle.create(args);
          else if (name === 'orbit_benchmark_status') {
            const read = readBenchmarkForMcp(getDb(), { ...args, kind: 'status' });
            return { content: [{ type: 'text', text: read.text || read.error }], isError: !!read.error };
          }
          else if (name === 'orbit_benchmark_list') result = benchmarkLifecycle.list({ project: args.project || null, limit: args.limit });
          else if (name === 'orbit_benchmark_review') result = await benchmarkLifecycle.review({ jobId: args.jobId, body: args });
          else if (name === 'orbit_benchmark_replay_check') result = await benchmarkLifecycle.checkReplay({ project: args.project, replayId: args.replay_id ?? args.replayId, verifyCommand: args.verify_command ?? null });
          else result = benchmarkLifecycle.cancel({ jobId: args.jobId });
          return {
            content: [{ type: 'text', text: JSON.stringify(result.body, null, 2) }],
            isError: result.statusCode >= 400,
          };
        } catch (err) {
          return { content: [{ type: 'text', text: `${name} failed: ${err.message}` }], isError: true };
        }
      }

      if (name === 'orbit_prompt_number_repair_dry_run') {
        // Dry-run prompt-number correction repair (#6478): inventories every
        // numbering surface for a project and reports the proposed canonical
        // changes WITHOUT mutating anything. The later data-migration prompt
        // uses this exact inventory to perform portfolio-wide historical repairs.
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        try {
          const logPath = join(project.path, project.completion_log || 'COMPLETION_LOG.md');
          let gitHistory = '';
          try {
            const result = await runGitInWorker(
              project.path,
              ['log', '--no-merges', '--format=%H%x1f%s'],
              {
                encoding: 'utf8',
                timeout: 15_000,
                maxBuffer: 16 * 1024 * 1024,
                label: 'prompt-number-repair-history',
              },
            );
            if (result.status === 0) gitHistory = String(result.stdout || '');
          } catch { /* Preserve the repair inventory's historical fail-open behavior. */ }
          const report = inventoryPromptNumberCorrectionRepair(project, {
            db: getDb(),
            readCompletionLogContent: () => {
              try { return readFileSync(logPath, 'utf8'); } catch { return ''; }
            },
            readGitHistory: () => gitHistory,
          });
          return {
            content: [{ type: 'text', text: JSON.stringify({
              dry_run: true,
              mutated: report.mutated,
              project: report.project,
              ledger_path: report.ledgerPath,
              ledger_source: report.ledgerSource,
              ledger_corrections: report.ledgerCorrections,
              legacy_imported: report.legacyImported,
              stats: report.stats,
              conflicts: report.conflicts,
              diagnostics: report.diagnostics,
              repairs: report.repairs.slice(0, 500),
            }, null, 2) }],
          };
        } catch (err) {
          return { content: [{ type: 'text', text: `prompt-number repair dry-run failed: ${err?.message || err}` }], isError: true };
        }
      }

      if (name === 'orbit_get_completions') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const MAX_COMPLETIONS = 500;
        const rawCount = typeof args.count === 'number' ? args.count : 20;
        const count = Math.min(rawCount, MAX_COMPLETIONS);
        const number = args.number != null ? args.number : undefined;
        const searchQuery = typeof args.search === 'string' ? args.search.toLowerCase().trim() : '';
        // Correction-ledger canonicalization (repository ledger + legacy config
        // import) — the same single source the floor and projection consume.
        const _correction = projectPromptNumberCorrectionState({
          ...(config.projects[args.project] || {}),
          slug: args.project,
        });
        // #6519 — the correction state above covers the repo ledger + legacy
        // config, but NOT the `prompt_number_corrections` DB mirror, which can
        // carry suppress-only rows recorded without a matching repo-ledger
        // entry. Reading only a subset made suppression node-dependent: the
        // same project answered differently on two machines. Merge every source
        // into ONE canonical range set and use it for every downstream decision.
        let _mirrorRanges = [];
        try {
          _mirrorRanges = suppressedRangesFromLedger(readPromptNumberCorrectionMirror(getDb(), args.project));
        } catch { _mirrorRanges = []; }
        const _mergedRanges = mergeSuppressionSources({
          correctionState: _correction,
          mirrorRanges: _mirrorRanges,
        });
        const _suppressedRanges = _mergedRanges.length ? _mergedRanges : null;
        const _renumberMap = Object.keys(_correction.renumberMap).length ? _correction.renumberMap : null;
        const _foreignCommitHashes = _correction.foreignCommitHashes.size ? _correction.foreignCommitHashes : null;
        // #3511 — source completions from the git+DB projection (ship-truth), NOT
        // the committed COMPLETION_LOG.md. The committed file freezes stale
        // bookkeeping-commit hashes (audit-3504 bucket 4) and lags an async render;
        // the projection attributes each prompt's REAL work commit. This is the same
        // data the dashboard Completions view reads (server.js _projectionViewEntries).
        // Read-only here: no setRowStatusFn, so reading completions never mutates the DB.
        let rawEntries = [];
        let _projectionError = null;
        try {
          // Async: the SYNC reader is cache-only and cannot rebuild, so a moved HEAD
          // (any [orbit-auto] chore commit) left it serving a stale/empty projection.
          // This handler is already async and is not the hot poll path, so it can
          // afford the rebuild and return CURRENT data.
          const payload = await getOrBuildProjectionAsync(args.project, {
            projectPath: project.path,
            completionLogPath: join(project.path, project.completion_log || 'COMPLETION_LOG.md'),
            displayName: project.display_name || null,
            suppressedRanges: _suppressedRanges,
            renumberMap: _renumberMap,
            foreignCommitHashes: _foreignCommitHashes,
            getPromptRows: (s) => { try { return getProjectionPromptRows(s); } catch { return []; } },
            getTerminalReasonFn: (id) => { try { return queueGetTerminalReason(id); } catch { return null; } },
            getRowStatusFn: (id) => { try { return queueGetById(id)?.status ?? null; } catch { return null; } },
          });
          // An UNAVAILABLE payload is a rebuild that failed with no cache to fall back
          // on. It is shaped like an empty project but is not one — treat it as the
          // error it is rather than reporting "0 entries / nextNumber:1".
          if (payload?.unavailable) throw new Error(payload.unavailableReason || 'projection unavailable');
          rawEntries = (payload.entries || []).map(toViewEntry);
        } catch (err) { _projectionError = err; rawEntries = []; }
        // A projection build failure must NOT masquerade as "0 completions, nextNumber:1".
        // Returning an empty set here caused prompt numbering to run blind and restart from #1
        // whenever the projection was transiently unavailable (e.g. DB busy, a broken
        // self-referential MCP credential path). Surface it as an error so callers do not
        // trust a bogus nextNumber. A genuinely empty project reaches here with no error.
        if (_projectionError) {
          return { content: [{ type: 'text', text: JSON.stringify({
            error: 'completion_projection_unavailable',
            message: 'Could not build the completion projection for this project. The completion set is temporarily unavailable — do NOT treat this as an empty project or use nextNumber. Retry shortly.',
            detail: String(_projectionError?.message || _projectionError),
            project: args.project,
          }, null, 2) }], isError: true };
        }
        // The single suppression choke point: applied to EVERY source the
        // projection merged (git spine, completion-log spine, archive overlays,
        // another node's entries, local queue stubs) BEFORE anything is counted,
        // sorted, paginated, focused, or used to derive a next number.
        let allEntries = filterSuppressedCompletionEntries(rawEntries, _mergedRanges);

        // #6519 — nextNumber comes from the AUTHORITATIVE assignment sequence,
        // never from the maximum visible or historical label. Deriving it from
        // the visible maximum is what let one node's stray failed queue stub
        // report 1599 while the DB sequence correctly assigned 1454.
        let _counterState = null;
        try {
          _counterState = promptNumberAssignmentCounterStateWithDb(getDb(), args.project, _mergedRanges);
        } catch { _counterState = null; }
        const { nextNumber } = resolveNextPromptNumber({
          counterState: _counterState,
          entries: allEntries,
          ranges: _mergedRanges,
          fallbackFn: computeNextPromptNumber,
        });

        // The parser used to filter to a single number; the projection returns all,
        // so apply the number filter here to preserve the tool's contract.
        if (number != null) {
          const needle = String(number).replace(/^#/, '').trim().toLowerCase();
          allEntries = allEntries.filter(e => completionEntryMatchesNumber(e, needle));
        }
        const capped = rawCount > MAX_COMPLETIONS;
        let entries = capped ? allEntries.slice(0, MAX_COMPLETIONS) : allEntries;
        if (searchQuery) {
          entries = entries.filter(e => {
            const desc = (e.description || e.title || '').toLowerCase();
            const notes = (e.notes || '').toLowerCase();
            const num = String(e.number || '');
            return desc.includes(searchQuery) || notes.includes(searchQuery) || num === searchQuery;
          });
        }
        const total = entries.length;
        if (count > 0) {
          entries = entries.slice(0, count);
        }

        // Fit the response to the BYTE budget. The old rule gated trimming on entry COUNT
        // (>50, >200), so a SMALL result with long notes still overflowed: imagestudio
        // returned 17187 chars for FOUR entries (~4300 each). The transport fallback then
        // dropped `entries` wholesale — it is not an identity key — leaving a truthful
        // `total` next to no data. That is bounding by ROW COUNT against a BYTE ceiling,
        // the same mistake Tier 2 fixed in queue_list.
        //
        // It also trimmed only `notes`, while an entry carries the SAME text up to three
        // times (notes, displaySummary, fieldNotes.text), so trimming one copy freed a
        // third of the bloat and the other two kept the response over the line.
        const _RESULT_BUDGET = Math.floor(MAX_TOOL_RESULT_CHARS * 0.9); // envelope + indent headroom
        const _trimEntryNotes = (e, limit) => {
          if (!Number.isFinite(limit)) return e;
          const out = { ...e };
          let touched = false;
          const cut = (s) => {
            if (typeof s !== 'string' || s.length <= limit) return s;
            touched = true;
            return limit === 0 ? undefined : `${s.slice(0, limit)}…`;
          };
          out.notes = cut(out.notes);
          out.displaySummary = cut(out.displaySummary);
          if (out.fieldNotes && typeof out.fieldNotes.text === 'string') {
            const t = cut(out.fieldNotes.text);
            out.fieldNotes = { ...out.fieldNotes, text: t };
            if (t === undefined) delete out.fieldNotes.text;
          }
          if (out.notes === undefined) delete out.notes;
          if (out.displaySummary === undefined) delete out.displaySummary;
          if (touched) out.notesTruncated = true;
          return out;
        };
        const _measure = (list) => JSON.stringify({ showing: list.length, total, nextNumber, entries: list }, null, 2).length;
        // A single explicit lookup (number param) is the "give me everything" path — never
        // trim it; that is what it exists for.
        const _fitToBudget = (list) => {
          if (number != null || list.length <= 1) return { entries: list, notesLimit: Infinity, dropped: 0 };
          // Perf recovery lane F: the previous implementation re-serialized the
          // ENTIRE pretty-printed array once per candidate level and once per
          // dropped tail entry (O(n) full stringifies) — measured as a 7.9s
          // event-loop block on POST /mcp-v2 with a rich 500-entry response.
          // Levels are now chosen by arithmetic size estimation with a slack
          // margin; each accepted level gets ONE exact verification, and the
          // tail-drop loop subtracts precomputed per-entry sizes instead of
          // re-measuring the whole array per pop.
          const fullSize = _measure(list);
          if (fullSize <= _RESULT_BUDGET) return { entries: list, notesLimit: Infinity, dropped: 0 };
          const _savingsAt = (e, limit) => {
            let saved = 0;
            for (const s of [e.notes, e.displaySummary, e.fieldNotes?.text]) {
              if (typeof s === 'string' && s.length > limit) saved += s.length - (limit === 0 ? 0 : limit + 1);
            }
            return saved;
          };
          const ESTIMATE_SLACK = 1.05; // JSON escaping makes raw lengths an underestimate
          for (const limit of [600, 300, 120, 0]) {
            const estimated = fullSize - list.reduce((sum, e) => sum + _savingsAt(e, limit), 0);
            if (estimated * ESTIMATE_SLACK > _RESULT_BUDGET && limit !== 0) continue;
            const trimmed = list.map(e => _trimEntryNotes(e, limit));
            if (_measure(trimmed) <= _RESULT_BUDGET) return { entries: trimmed, notesLimit: limit, dropped: 0 };
          }
          // Notes are gone and it still does not fit — drop whole entries from the tail
          // (oldest first) rather than let the transport drop them ALL silently.
          const trimmed = list.map(e => _trimEntryNotes(e, 0));
          const perEntrySize = trimmed.map(e => JSON.stringify(e, null, 2).length + 16);
          let size = _measure(trimmed);
          let dropped = 0;
          while (trimmed.length > 1 && size > _RESULT_BUDGET) {
            size -= perEntrySize[trimmed.length - 1];
            trimmed.pop();
            dropped += 1;
          }
          // One exact backstop for estimate error; pops here are rare singles.
          while (trimmed.length > 1 && _measure(trimmed) > _RESULT_BUDGET) { trimmed.pop(); dropped += 1; }
          return { entries: trimmed, notesLimit: 0, dropped };
        };
        const _fitted = _fitToBudget(entries);
        entries = _fitted.entries;
        const c = getProjectColor(args.project);
        const result = { showing: entries.length, total, nextNumber, entries, color: c.hex, colorIndex: c.colorIndex };
        if (searchQuery) result.search = searchQuery;
        if (capped) result.notice = `Showing ${MAX_COMPLETIONS} of ${(searchQuery ? total : allEntries.length)} entries. Use count param to paginate.`;
        // Declare any loss in-band, per the response contract (design-degradation-honesty.md).
        if (_fitted.notesLimit === 0) {
          result.notesTruncation = 'Notes omitted to fit the transport limit. Use the number param for full details on a specific entry.';
        } else if (Number.isFinite(_fitted.notesLimit)) {
          result.notesTruncation = `Notes trimmed to ${_fitted.notesLimit} chars to fit the transport limit. Use the number param for full details.`;
        }
        if (_fitted.dropped > 0) {
          result.degraded = { truncated: true, reason: 'entries_dropped_to_fit_transport_limit', droppedEntries: _fitted.dropped };
        }
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }

      if (name === 'orbit_register_completion') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        try {
          const result = await queueRegisterCompletionRecord({
            project: args.project,
            projectPath: project.path,
            promptLabel: args.prompt_label,
            status: args.status,
            summary: args.summary,
            commitHash: args.commit_hash ?? null,
            prNumber: args.pr_number ?? null,
            queueRowId: args.queue_row_id ?? null,
          launchAttemptId: args.launch_attempt_id ?? null,
          runToken: args.run_token ?? null,
          reportText: args.report_text ?? null,
            notes: args.notes ?? null,
            source: 'orbit_register_completion',
            projectConfig: project,
            logFn: (decision) => log(`[completion-registration] ${JSON.stringify(decision)}`),
          });
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify({
            error: 'completion_registration_refused',
            message: String(err?.message || err),
            project: args.project,
            prompt_label: args.prompt_label ?? null,
          }, null, 2) }], isError: true };
        }
      }

      if (name === 'orbit_register_diary') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        try {
          const result = registerExternalDiaryRun({
            project,
            runId: args.run_id,
            diaryPath: args.diary_path,
            // The viewer resolves a diary from config alone, so a path supplied only as
            // a tool argument leaves the run unreachable. Persist it on first use.
            persistDiaryPath: (resolvedPath) => {
              const slug = args.project;
              if (!slug) return;
              const diskConfig = loadConfig();
              if (diskConfig.projects?.[slug]) {
                diskConfig.projects[slug].diaryPath = resolvedPath;
                saveConfig(diskConfig);
              }
              if (config.projects?.[slug]) config.projects[slug].diaryPath = resolvedPath;
              log(`[diary] persisted diaryPath='${resolvedPath}' for ${slug} so the Diary tab can find this run`);
            },
          });
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify({
            error: 'diary_registration_refused',
            message: String(err?.message || err),
            project: args.project,
            run_id: args.run_id ?? null,
          }, null, 2) }], isError: true };
        }
      }

      if (name === 'orbit_start_worktree_session') {
        const canonicalProject = config.projects?.[args.project];
        if (!canonicalProject) {
          return { content: [{ type: 'text', text: `Project '${args.project}' not found. Available: ${Object.keys(config.projects || {}).join(', ')}` }], isError: true };
        }
        try {
          const started = await mcpWorkingSessions.start({
            callerKey: workingSessionCallerKey,
            taskScope: args.task,
            projectSlug: args.project,
            projectRoot: canonicalProject.path,
            node: workingSessionNode,
            provision: ({ workspaceId }) => provisionSessionWorktree({
              projectRoot: canonicalProject.path,
              projectId: canonicalProject.id,
              // Each explicit start gets its own workspace id. Reconnects
              // resume by handle instead of invoking this provisioning path.
              sessionId: workspaceId,
              kind: 'external-agent',
              configuredBranch: canonicalProject.settings?.worktree?.workspaceBranch
                ? canonicalProject.gitPublish?.branch ?? null
                : canonicalProject.settings?.worktree?.canonicalBranch ?? null,
            }),
          });
          const record = started.record;
          return { content: [{ type: 'text', text: JSON.stringify({
            working_session: started.handle,
            project: record.projectSlug,
            project_identity: { slug: record.projectSlug },
            node: {
              node_id: record.nodeId,
              node_label: record.nodeLabel,
              platform: record.nodePlatform,
            },
            task: record.taskScope,
            status: record.state,
            working_directory: record.worktreePath,
            branch: record.branch,
            canonical_ref: record.canonicalRef,
            baseline_commit: record.baselineCommit,
            reused: started.reused,
            dependency_pool_slot_consumed: false,
            canonical_warning: started.provisioned?.canonicalWarning ?? null,
            instruction: `Use ${record.worktreePath} as the working directory for file, shell, and git operations in this opt-in session. Pass working_session="${started.handle}" on every call that should use it. Calls without the handle use the registered project path.`,
          }, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify({
            error: 'session_worktree_provisioning_failed',
            message: String(err?.message || err),
            project: args.project,
          }, null, 2) }], isError: true };
        }
      }

      if (name === 'orbit_finish_worktree_session') {
        const slug = effectiveProjectSlug || args.project;
        if (args.project !== slug || !config.projects?.[slug]) return { content: [{ type: 'text', text: JSON.stringify({ error: 'working_session_project_mismatch' }) }], isError: true };
        const result = await finishMcpWorkingSession({
          registry: mcpWorkingSessions, callerKey: workingSessionCallerKey, nodeId: workingSessionNode.nodeId,
          projectSlug: slug, project: config.projects[slug], handle: args.working_session,
          paths: args.paths, message: args.message, expectedHead: args.expected_head, mode: args.mode,
          runGit: runGitInWorker, log,
        });
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: result.ok !== true };
      }

      if (name === 'orbit_resume_worktree_session') {
        const attachment = {
          handle: extractWorkingSessionHandle(args, options),
          callerKey: workingSessionCallerKey,
          projectSlug: args.project && config.projects?.[args.project] ? args.project : null,
          nodeId: workingSessionNode.nodeId,
        };
        const initial = mcpWorkingSessions.attach({ ...attachment, verify: false });
        const attached = initial.ok ? await withSessionWorktreeLifecycle({
          projectRoot: initial.record.projectRoot, kind: initial.record.kind, sessionId: initial.record.workspaceId,
        }, () => {
          const current = mcpWorkingSessions.attach(attachment);
          if (current.ok) mcpWorkingSessions.touch(current.record);
          return current;
        }) : initial;
        if (!attached.ok) {
          return { content: [{ type: 'text', text: JSON.stringify({
            error: attached.code,
            message: attached.message,
            active_working_sessions: mcpWorkingSessions.listForCaller(workingSessionCallerKey).length,
          }, null, 2) }], isError: true };
        }
        return { content: [{ type: 'text', text: JSON.stringify({
          resumed: true,
          ...describeWorkingSession(attached.record),
          instruction: `This working session is still yours. Continue in ${attached.record.worktreePath} and keep passing the same working_session handle.`,
        }, null, 2) }] };
      }

      if (name === 'orbit_end_worktree_session') {
        const presentedHandle = extractWorkingSessionHandle(args, options);
        if (args.recovery !== undefined || args.workspace_id !== undefined || args.expected_preview !== undefined) {
          const allowed = () => isLocalMcpOperatorRecoveryAllowed(config, options, originContext);
          if (!allowed()) return authorityRefusal(name, { ...authorization, reason: 'session recovery requires this node’s validated untunneled local operator token' }, options, originContext);
          if (!['preview', 'apply'].includes(args.recovery) || !args.project || !args.workspace_id) {
            return _mcpJsonError('session-recovery-selection-required', 'Select an exact project and workspace_id and recovery=preview or apply.');
          }
          const inspect = ({ record }) => {
            const selectedProject = config.projects?.[args.project];
            if (!allowed() || !selectedProject?.path || !samePhysicalPath(selectedProject.path, record.projectRoot)
              || getWorkingSessionNode().nodeId !== workingSessionNode.nodeId) {
              return { ok: false, retained: true, reason: 'session-recovery-project-mismatch' };
            }
            return inspectSessionWorktree({ record });
          };
          const selection = { handle: presentedHandle, workspaceId: args.workspace_id, projectSlug: args.project, nodeId: workingSessionNode.nodeId, inspect };
          try {
            const result = args.recovery === 'preview'
              ? await mcpWorkingSessions.previewEndForOperator(selection)
              : await mcpWorkingSessions.endForOperator({
                ...selection, expectedPreview: args.expected_preview, operatorKey: workingSessionCallerKey,
                end: ({ record, validateBeforeCleanup, onCleanupSuccess }) => endSessionWorktree({
                  projectRoot: record.projectRoot, sessionId: record.workspaceId, kind: record.kind,
                  expectedWorktreePath: record.worktreePath,
                  operatorRecovery: true, validateBeforeCleanup, onCleanupSuccess,
                }),
              });
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: !result.ok };
          } catch (error) {
            return _mcpJsonError('session-recovery-cleanup-failed', String(error?.message || error));
          }
        }
        if (presentedHandle) {
          try {
            const ended = await mcpWorkingSessions.end({
              handle: presentedHandle,
              callerKey: workingSessionCallerKey,
              nodeId: workingSessionNode.nodeId,
              end: ({ record }) => endSessionWorktree({
                projectRoot: record.projectRoot,
                sessionId: record.workspaceId,
                kind: record.kind,
              }),
            });
            if (!ended.ok) {
              return { content: [{ type: 'text', text: JSON.stringify({
                error: ended.code,
                message: ended.message,
              }, null, 2) }], isError: true };
            }
            return { content: [{ type: 'text', text: JSON.stringify({
              ...ended.result,
              project: ended.record.projectSlug,
              task: ended.record.taskScope,
              working_session_state: ended.record.state,
            }, null, 2) }], isError: ended.result?.ok !== true };
          } catch (err) {
            return { content: [{ type: 'text', text: JSON.stringify({
              error: 'session_worktree_cleanup_failed',
              message: String(err?.message || err),
            }, null, 2) }], isError: true };
          }
        }
        // Legacy path: a client from before #7179a whose worktree was keyed by
        // its transport session id. Kept so those worktrees stay cleanable.
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        try {
          const result = await endSessionWorktree({
            projectRoot: project.path,
            sessionId: mcpSessionId,
            kind: 'external-agent',
          });
          return { content: [{ type: 'text', text: JSON.stringify({
            ...result,
            working_session_handle_supplied: false,
            note: 'No working_session handle was supplied, so Orbit could only end a legacy transport-keyed session worktree. Pass the handle returned by orbit_start_worktree_session to end a working session.',
          }, null, 2) }], isError: result.ok !== true };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify({
            error: 'session_worktree_cleanup_failed',
            message: String(err?.message || err),
            project: args.project,
          }, null, 2) }], isError: true };
        }
      }

      if (name === 'orbit_rearm_dependency_guard') {
        if (authorization?.authority !== 'operator') return authorityRefusal(name, authorization, options, originContext);
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        if (args.confirm !== true) {
          return { content: [{ type: 'text', text: JSON.stringify({
            error: 'dependency_guard_rearm_confirmation_required',
            message: 'Set confirm=true only after the operator explicitly requests dependency guard re-verification.',
          }, null, 2) }], isError: true };
        }
        const result = rearmCanonicalDependencyIntegrityMonitor({ projectRoot: project.path });
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError: result.rearmed !== true,
        };
      }

      // ── orbit_get_completion_full ──
      if (name === 'orbit_get_completion_full') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        if (args.number == null || String(args.number).trim() === '') {
          return { content: [{ type: 'text', text: 'Missing required "number" parameter.' }], isError: true };
        }
        const logPath = join(project.path, project.completion_log);
        const entries = await parseCompletionEntriesAsync(logPath, 0, args.number, { notesLimit: Infinity });
        if (!entries.length) {
          return { content: [{ type: 'text', text: `No completion entry found for #${args.number}.` }], isError: true };
        }
        return { content: [{ type: 'text', text: JSON.stringify(entries[0], null, 2) }] };
      }

      // ── orbit_get_review_detail ──
      if (name === 'orbit_get_review_detail') {
        const { error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const promptNumber = args.promptNumber ?? args.prompt_number ?? args.number;
        let result = _getReviewDetail({ projectSlug: args.project, promptNumber }, { diffOffset: args.revision_diff_offset });
        if (args.revision_only === true && result.queueRowId) {
          result = { status: result.status, project: result.project, promptNumber: result.promptNumber,
            queueRowId: result.queueRowId, contentRevisions: result.contentRevisions };
        }
        // Bound using the serialized envelope, including JSON escaping. Diff
        // paging must remain readable even for quotes/control characters.
        const diff = result.contentRevisions?.diff;
        while (diff?.text.length > 1 && JSON.stringify(result, null, 2).length > MAX_TOOL_RESULT_CHARS) {
          diff.text = diff.text.slice(0, Math.floor(diff.text.length / 2));
          diff.truncated = true;
          diff.nextOffset = diff.offset + diff.text.length;
        }
        if (JSON.stringify(result, null, 2).length > MAX_TOOL_RESULT_CHARS && args.revision_only !== true) {
          result = { status: result.status, project: result.project, promptNumber: result.promptNumber, queueRowId: result.queueRowId,
            message: 'Review history exceeds the response budget. Use revision_only: true to read and acknowledge the diff.',
            deepReviews: result.deepReviews?.map(session => ({ sessionId: session.sessionId, state: session.state,
              baseHash: session.baseHash, currentHash: session.currentHash, integration: session.integration })),
            contentRevisions: result.contentRevisions };
        }
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: result.status === 'error' };
      }

      // ── operator-reviewed vault delegation ──
      const vaultDelegationQueueRow = (id) => {
        if (!Number.isSafeInteger(Number(id)) || Number(id) < 1) return null;
        const row = queueGetById(Number(id), { decorateDispatch: false });
        if (!row) return null;
        row.vaultContentRevision = Number(getDb().prepare(
          'SELECT COALESCE(MAX(revision), 0) AS revision FROM prompt_content_revisions WHERE queue_row_id = ?'
        ).get(row.id)?.revision || 0);
        return row;
      };
      if (name === 'orbit_vault_delegate_exec') {
        if (authorization?.authority !== 'operator') return authorityRefusal(name, authorization, options, originContext);
        const nodeId = workingSessionNode.nodeId;
        const session = mcpWorkingSessions.inspectForOperator(args.working_session);
        const queueRow = vaultDelegationQueueRow(args.queue_row_id);
        const result = vaultExecDelegations.create({
          authorization, operatorKey: workingSessionCallerKey, queueRow, session,
          sessionHandle: args.working_session, project: args.project, nodeId,
          steps: args.steps, expiresAt: args.expires_at, dryRun: args.confirm !== true,
        });
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: !result.ok };
      }

      // ── orbit_exec_shell ──
      if (name === 'orbit_exec_shell') {
        const selectedProject = args.project || effectiveProjectSlug || null;
        let resolvedProject = null;
        if (selectedProject) {
          const resolved = resolveProject(selectedProject);
          if (resolved.error) return { content: [{ type: 'text', text: resolved.error }], isError: true };
          resolvedProject = resolved.project;
        }
        // The same project root is used for every command effect.
        let cwd = resolveProjectPath(args.cwd);
        if (!cwd && args.vaultEnv && authorization?.authority === 'project-agent'
            && workingSessionGate.session) cwd = workingSessionGate.session.worktreePath;
        if (!cwd && resolvedProject) cwd = resolvedProject.path;
        if (workingSessionWorkspaceRoot && cwd && !isAbsolute(String(cwd))) {
          cwd = resolve(workingSessionWorkspaceRoot, String(cwd));
        }
        if (!cwd) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'Provide a "project" slug or an explicit "cwd".' }, null, 2) }], isError: true };
}
        if (workingSessionWorkspaceRoot
            && (!isPathInsideWorkspace(cwd, workingSessionWorkspaceRoot)
              || commandReferencesOutsideRoot(args.command, cwd, workingSessionWorkspaceRoot)
              || commandMentionsRoot(args.command, resolvedProject?.canonicalPath, process.platform))) {
          return {
            content: [{ type: 'text', text: JSON.stringify({
              error: WORKING_SESSION_REFUSALS.PATH_OUTSIDE_WORKSPACE,
              code: WORKING_SESSION_REFUSALS.PATH_OUTSIDE_WORKSPACE,
              tool: name,
              project: selectedProject,
              working_directory: workingSessionWorkspaceRoot,
              message: 'orbit_exec_shell must execute entirely inside the working session checkout. The cwd or command references a path outside that checkout.',
            }, null, 2) }],
            isError: true,
          };
        }
        const commandEffect = classifyMcpCommandEffect(args.command, {
          cwd,
          projectRoot: resolvedProject?.canonicalPath || resolvedProject?.path || null,
          orbitRoot: orbitDir,
        });
        if (commandEffect.effect === EFFECT_HOST_SENSITIVE_READ && authorization?.authority !== 'operator') {
          return authorityRefusal(name, authorization, options, originContext);
        }
        const delegatedVault = args.vaultEnv && authorization?.authority === 'project-agent';
        if (args.vaultEnv && authorization?.authority !== 'operator' && !delegatedVault) {
          return authorityRefusal(name, authorization, options, originContext);
        }
        if (commandEffect.effect === EFFECT_READ && !['operator', 'project-agent'].includes(authorization?.authority)) {
          return authorityRefusal(name, authorization, options, originContext);
        }
        if (authorization?.authority === 'project-agent'
            && resolvedProject
            && authorization.requestedProject !== selectedProject) {
          return {
            content: [{ type: 'text', text: JSON.stringify({
              error: 'project_scope_mismatch',
              authority: authorization.authority,
              message: `Project-agent credential is scoped to ${authorization.requestedProject}; ${selectedProject} is not allowed.`,
            }, null, 2) }],
            isError: true,
          };
        }
        const command = String(args.command || '').trim();
        if (/^git[ \t]+fetch(?:\s|$)/.test(command)) {
          if (!['operator', 'project-agent'].includes(authorization?.authority)) {
            return authorityRefusal(name, authorization, options, originContext);
          }
          const fetchRequest = /^git[ \t]+fetch(?:[ \t]+([a-zA-Z0-9][a-zA-Z0-9._/-]*))?$/.exec(command);
          const policy = normalizeGitPublishPolicy(resolvedProject);
          const remote = policy.remote || 'origin';
          const reply = (result) => ({
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: !result.ok,
          });
          if (!fetchRequest || !resolvedProject || args.cwd || args.vaultEnv
              || (fetchRequest[1] && fetchRequest[1] !== remote)
              || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(remote)) {
            return reply({ error: 'Use git fetch with a registered project and optionally its configured remote name.' });
          }
          const gitOptions = { timeout: policy.fetchTimeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } };
          delete gitOptions.env.GIT_DIR;
          delete gitOptions.env.GIT_WORK_TREE;
          const configuredRemote = await runGitInWorker(cwd, ['remote', 'get-url', '--', remote], gitOptions);
          if (configuredRemote.status !== 0) {
            return reply({ error: 'The project has no Git remote configured under that name.', remote });
          }
          const fetched = await runGitInWorker(cwd, [
            'fetch', '--no-tags', '--no-prune', '--no-prune-tags', '--no-recurse-submodules', '--refmap=',
            '--', remote, `refs/heads/*:refs/remotes/${remote}/*`,
          ], gitOptions);
          return reply({
            ok: fetched.status === 0,
            exitCode: fetched.status,
            remote,
            ...(fetched.status === 0 ? {} : { error: redactGitDiagnostic(fetched.stderr || fetched.error?.message) || 'Git fetch failed.' }),
          });
        }
        if (delegatedVault) {
          const session = workingSessionGate.session;
          const handle = extractWorkingSessionHandle(args, options);
          // Even read-classified commands must use the exact approved checkout.
          if (!session || !handle || !isPathInsideWorkspace(cwd, session.worktreePath)
              || resolve(cwd) !== resolve(session.worktreePath)) {
            return { content: [{ type: 'text', text: JSON.stringify({
              error: 'vault_grant_session_mismatch', message: 'Pass the approved working_session and run from its exact checkout.'
            }) }], isError: true };
          }
          const delegated = await executeDelegatedVaultStep({
            store: vaultExecDelegations,
            request: {
              grantHandle: args.vault_grant, step: Number(args.vault_step), command: args.command,
              vaultEnv: args.vaultEnv, authorization, actorKey: workingSessionCallerKey,
              project: selectedProject, nodeId: workingSessionNode.nodeId,
              session, sessionHandle: handle,
              queueRow: vaultDelegationQueueRow(args.queue_row_id),
            },
            getSecret,
            execute: executeShellExec,
          });
          return { content: [{ type: 'text', text: JSON.stringify(delegated.ok ? delegated.result : delegated, null, 2) }],
            isError: !delegated.ok || !!delegated.result?.error };
        }
        let resolvedVaultEnv;
        try {
          resolvedVaultEnv = resolveVaultEnv(args.vaultEnv, {
            getSecret,
            projectSlug: args.project || effectiveProjectSlug || null,
          });
        } catch {
          resolvedVaultEnv = { error: 'Vault provider failure; no process started.' };
        }
        if (resolvedVaultEnv.error) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: resolvedVaultEnv.error }, null, 2) }], isError: true };
        }
        try { refreshVaultRedactionCache(loadVault, { force: true }); } catch { /* vault resolution already succeeded */ }
        const allowInlineNode = ['operator', 'project-agent'].includes(authorization?.authority)
          && Boolean(workingSessionGate.session)
          && isPathInsideWorkspace(cwd, workingSessionGate.session.worktreePath);
        const result = await executeShellExec(args.command, cwd, {
          env: resolvedVaultEnv.env,
          allowInlineNode,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError: !!result.error,
        };
      }

      if (HOST_SENSITIVE_READ_TOOL_NAMES.has(name)) {
        return executeHostSensitiveReadTool(name, args, { authorization });
      }

      // ── orbit_security_* — same Security service/store as /api/security ──
      if (isSecurityMcpTool(name)) {
        return executeSecurityMcpTool(name, args, { securityMode: getSecurityMode(), authorization, mcpSessionId, confirmHuman: requireDestructiveOpApproval });
      }

      // ── orbit_get_qa_results ──
      if (name === 'orbit_get_qa_results') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const promptNumber = String(args.prompt_number);
        const runs = getQaHistory(args.project, 500);
        const run = runs.find(r => String(r.prompt_number) === promptNumber);
        if (!run) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: `No QA run found for prompt #${promptNumber} in project ${args.project}` }) }] };
        }
        const result = {
          run_id: run.id,
          prompt_number: run.prompt_number,
          triggered_by: run.triggered_by,
          scripts_run: run.scripts_run,
          pass_count: run.pass_count,
          fail_count: run.fail_count,
          flaky_count: run.flaky_count,
          skipped_count: run.skipped_count,
          created_at: run.started_at,
          results: (run.results || []).map(r => ({
            script_name: r.script_name,
            result: r.result,
            duration_ms: r.duration_ms,
            checks: r.checks_json,
            failed: r.failed_json,
            stderr: r.stderr || null,
          })),
        };
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }

      // ── orbit_get_qa_history ──
      if (name === 'orbit_get_qa_history') {
        const { error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const limit = typeof args.limit === 'number' ? args.limit : 10;
        const runs = getQaHistory(args.project, limit);
        const history = runs.map(r => ({
          run_id: r.id,
          prompt_number: r.prompt_number,
          pass_count: r.pass_count,
          fail_count: r.fail_count,
          flaky_count: r.flaky_count,
          created_at: r.started_at,
        }));
        return { content: [{ type: 'text', text: JSON.stringify(history, null, 2) }] };
      }

      // ── orbit_handoff ──
      if (name === 'orbit_handoff') {
        const mode = args.mode === undefined || args.mode === null ? 'write' : String(args.mode).trim().toLowerCase();
        if (mode !== 'read' && mode !== 'write' && mode !== 'update_project_default' && mode !== 'update_shared_default' && mode !== 'update_default') {
          return { content: [{ type: 'text', text: 'Invalid orbit_handoff mode. Use "read", "write", "update_project_default", or "update_shared_default".' }], isError: true };
        }

        const effectiveMode = mode === 'update_default' ? 'update_project_default' : mode;
        const deprecatedAlias = mode === 'update_default';
        if (deprecatedAlias) {
          console.warn('[orbit_handoff] mode="update_default" is deprecated; use mode="update_project_default".');
        }

        if (effectiveMode === 'update_project_default') {
          const { project, error: projError } = resolveProject(args.project);
          if (projError) return { content: [{ type: 'text', text: projError }], isError: true };

          const result = updateProjectHandoffDefault(project, args.content);
          if (result.error) return { content: [{ type: 'text', text: result.error }], isError: true };
          const notice = deprecatedAlias ? 'Deprecation notice: use mode="update_project_default"; mode="update_default" will be removed in a future release.\n\n' : '';
          return { content: [{ type: 'text', text: `${notice}Updated handoff rules for project "${args.project}".\nLength: ${result.length} chars\n\nNote: existing handoff files will embed the new default on their next write.` }] };
        }

        if (effectiveMode === 'update_shared_default') {
          if (args.confirm !== true) {
            const result = updateSharedHandoffDefault(args.content, { confirm: args.confirm });
            return { content: [{ type: 'text', text: result.error }], isError: true };
          }
          if (Object.prototype.hasOwnProperty.call(args, 'project')) {
            return { content: [{ type: 'text', text: 'update_shared_default does not accept a project. Remove project to update the shared handoff rules.' }], isError: true };
          }
          const result = updateSharedHandoffDefault(args.content, { confirm: true });
          if (result.error) return { content: [{ type: 'text', text: result.error }], isError: true };
          return { content: [{ type: 'text', text: `Updated the shared handoff rules for every project on this machine.\nLength: ${result.length} chars.` }] };
        }

        if (mode === 'read') {
          const sessionLimit = normalizeHandoffReadSessionCount(args.sessions);
          if (sessionLimit.error) {
            return { content: [{ type: 'text', text: sessionLimit.error }], isError: true };
          }
          const result = readCategorizedHandoff(args.project, args.category, config);
          if (result.ambiguous) {
            return { content: [{ type: 'text', text: result.message }] };
          }
          if (result.handoff) {
            const handoff = selectHandoffReadSessions(result.handoff, sessionLimit.count);
            const capped = capHandoffReadText(`Handoff: ${result.path}\nProject: ${result.project}\nCategory: ${result.category}\n\n${handoff}`);
            return { content: [{ type: 'text', text: capped.text }], noTruncate: true };
          }
          const shouldBootstrap = !result?.ambiguous && (!result?.error || /no handoff named|empty/i.test(result.error));
          if (shouldBootstrap) {
            const { project, error: projError } = resolveProject(args.project);
            if (!projError) {
              const handoffDefaultResult = readHandoffDefault(project);
              if (!handoffDefaultResult.error) {
                const bootstrapHandoff = buildBootstrapHandoffReadText(args.project, result?.category || args.category || 'general', handoffDefaultResult.content);
                if (bootstrapHandoff) {
                  const capped = capHandoffReadText(`Handoff: ${result?.path || join(project.path, project.context_dir || 'context', 'handoff-default.md')}\nProject: ${args.project}\nCategory: ${result?.category || args.category || 'general'}\n\n${bootstrapHandoff}`);
                  return { content: [{ type: 'text', text: capped.text }], noTruncate: true };
                }
              }
            }
          }
          const handoffs = result.handoffs || listCategorizedHandoffs(config, args.project).handoffs || [];
          const listText = handoffs.length
            ? `Available handoffs:\n${handoffs.map((item) => `- ${item.project}/${item.category}`).join('\n')}`
            : 'No handoffs are available across registered projects.';
          const prefix = result.error ? `${result.error}\n\n` : '';
          return { content: [{ type: 'text', text: `${prefix}${listText}` }], isError: Boolean(result.error) };
        }

        const { error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const result = updateCategorizedHandoff(args.project, args.category, args.content, config, { force: !!args.force });
        if (result.needsInput) {
          return { content: [{ type: 'text', text: result.question }], isError: false };
        }
        if (result.error) {
          return { content: [{ type: 'text', text: result.error }], isError: true };
        }
        const md = result.handoff;
        return { content: [{ type: 'text', text: `Updated handoff: ${result.path}\nCategory: ${result.category}\nPreserved summaries: ${result.preservedSummaries}\n\n${md}` }] };
      }

      // ── orbit_bootstrap_from_git ──
      if (name === 'orbit_bootstrap_from_git') {
        const { error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        try {
          const bootstrapConfig = loadConfig();
          const requesterIdentity = String(
            authorization?.accountId || options.authenticatedTokenId || mcpSessionId || 'individual-mcp',
          );
          // #8560 — history mode joins a background import already running
          // for this project instead of starting a second one.
          const historyMode = String(args.mode || '').toLowerCase() === 'history';
          const result = historyMode && args.dryRun !== true
            ? await startGitHistoryImport({
              db: getDb(),
              config: bootstrapConfig,
              project: args.project,
              maxCommits: args.maxCommits,
              sinceDays: args.sinceDays,
            }).promise
            : await bootstrapProjectFromGit({
              db: getDb(),
              config: bootstrapConfig,
              project: args.project,
              dryRun: args.dryRun === true,
              dryRunToken: args.dryRunToken || null,
              requesterIdentity,
              saveConfig,
              mode: historyMode ? 'history' : 'convention',
              maxCommits: args.maxCommits,
              sinceDays: args.sinceDays,
            });
          if (historyMode && result && typeof result === 'object') {
            result.import_status = getGitHistoryImportStatus(getDb(), args.project);
          }
          if (result.counter_update === 'raised' && config.projects?.[args.project]) {
            config.projects[args.project].nextPromptNumber = bootstrapConfig.projects[args.project].nextPromptNumber;
          }
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (bootstrapError) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ outcome: 'error', error: bootstrapError.message }, null, 2) }],
            isError: true,
          };
        }
      }

      // ── orbit_queue_prompt ──
      if (name === 'orbit_queue_prompt') {
        const swarmRuntime = getSwarmRuntime();
        const verifiedSessionId = verifiedSwarmSessions.get(mcpSessionId);
        const swarmCapability = verifiedSessionId ? issueSwarmQueueCapability(getDb(), verifiedSessionId, args.project) : null;
        if (swarmRuntime?.active() && (!swarmCapability || args.confirm_id != null)) {
          return { isError: true, content: [{ type: 'text', text: 'The active swarm only permits new prompts from owner-selected members in their approved project. Identify with this session’s launch token first.' }] };
        }
        const retiredOverride = retiredProvisionalNumberOverrideError(args);
        if (retiredOverride) return { content: [{ type: 'text', text: JSON.stringify(retiredOverride) }], isError: true };
        // #8050 — set only by queuePluginPrompt(), never from MCP arguments.
        const pluginQueue = options?.pluginQueue && typeof options.pluginQueue.pluginId === 'string' ? options.pluginQueue : null;
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        if (isBuildOnlyProject(project)) return buildOnlyToolError(args.project);
        if (pluginQueue && (args.confirm_id != null || args.sandbox_session_id != null || args.clean_worktree_resolution != null)) {
          return { content: [{ type: 'text', text: 'A plugin can only queue a new prompt.' }], isError: true };
        }
        if (args.confirm_id != null) {
          const confirmId = Number(args.confirm_id);
          const action = String(args.confirmation_action || '').trim().toLowerCase();
          if (!Number.isSafeInteger(confirmId) || confirmId <= 0 || !['confirm-as-standard', 'confirm-as-coordinator', 'run-shared-worktree', 'go-back-and-edit', 'cancel'].includes(action)) {
            return { content: [{ type: 'text', text: 'confirm_id requires confirmation_action: confirm-as-standard, confirm-as-coordinator, run-shared-worktree, go-back-and-edit, or cancel.' }], isError: true };
          }
          const pending = runQueueToolDbPhase('pending-confirmation-select', () => queueGetById(confirmId));
          if (!pending || pending.project !== args.project) {
            return { content: [{ type: 'text', text: `Pending confirmation #${confirmId} was not found in project '${args.project}'.` }], isError: true };
          }
          if (action === 'run-shared-worktree' || action === 'go-back-and-edit') {
            const resolved = runQueueToolDbPhase('clean-worktree-confirmation-update', () => applyCleanWorktreeUserResolution(pending, action, {
              resolvedBy: authorization?.accountId ? `mcp-submitter:${authorization.accountId}` : 'mcp-submitter',
            }));
            if (!resolved.ok) return { content: [{ type: 'text', text: JSON.stringify(resolved, null, 2) }], isError: true };
            runQueueToolDbPhase('clean-worktree-confirmation-persist', () => getDb().prepare(`
              UPDATE prompts
                 SET status = ?, metadata = ?, error = NULL, stderr = NULL,
                     needs_input_question = NULL, completed_at = NULL,
                     launch_state = NULL, claimed_by = NULL, lease_started_at = NULL,
                     launch_attempt_id = NULL
               WHERE id = ? AND status = 'pending_confirmation'
            `).run(resolved.status, JSON.stringify(resolved.metadata), confirmId));
            if (action === 'run-shared-worktree' && config.projects?.[args.project]) {
              const diskConfig = loadConfig();
              if (diskConfig.projects?.[args.project]) {
                diskConfig.projects[args.project].cleanWorktreeDefaultResolution = 'run-shared-worktree';
                saveConfig(diskConfig);
              }
              config.projects[args.project].cleanWorktreeDefaultResolution = 'run-shared-worktree';
            }
            broadcastDeployEvent({ type: 'queue-updated', project: args.project, id: confirmId });
            return { content: [{ type: 'text', text: JSON.stringify({
              queued: resolved.status === 'pending', status: resolved.status, project: args.project,
              id: confirmId, action, transitions: getPromptStateTransitions(confirmId),
              message: resolved.status === 'pending' ? 'Clean-worktree resolution recorded; queued for normal launch.' : 'Clean-worktree edit requested.',
            }, null, 2) }] };
          }
          const mode = action === 'confirm-as-standard' ? 'standard' : action === 'confirm-as-coordinator' ? 'coordinator' : 'cancel';
          const confirmed = runQueueToolDbPhase('pending-confirmation-update', () => queueConfirmPendingPrompt(confirmId, {
            mode,
            source: 'mcp-confirm-id',
            actor: authorization?.accountId ? `mcp-submitter:${authorization.accountId}` : 'mcp-submitter',
          }));
          if (!confirmed.ok) return { content: [{ type: 'text', text: JSON.stringify(confirmed, null, 2) }], isError: true };
          broadcastDeployEvent({ type: 'queue-updated', project: args.project, id: confirmId });
          return { content: [{ type: 'text', text: JSON.stringify({
            queued: mode !== 'cancel', status: confirmed.status, project: args.project,
            id: confirmId, action, transitions: getPromptStateTransitions(confirmId),
            message: mode === 'cancel' ? 'Pending confirmation cancelled.' : 'Confirmation recorded in place; awaiting dashboard approval.',
          }, null, 2) }] };
        }
        if (!args.content) return { content: [{ type: 'text', text: '"content" is required.' }], isError: true };
        const content = String(args.content);
        const hasExpectedOutcome = Object.prototype.hasOwnProperty.call(args, 'expected_outcome') && args.expected_outcome != null;
        const expectedOutcome = args.expected_outcome;
        const hasOutcomePaths = Object.prototype.hasOwnProperty.call(args, 'outcome_paths');
        let outcomePaths = args.outcome_paths ?? [];
        if (typeof outcomePaths === 'string') {
          try {
            outcomePaths = JSON.parse(outcomePaths);
          } catch {
            return { content: [{ type: 'text', text: 'Invalid outcome_paths: expected a JSON array of strings.' }], isError: true };
          }
        }
        if (hasExpectedOutcome && !['commit', 'file_write', 'db_change', 'deploy', 'none'].includes(String(expectedOutcome))) {
          return { content: [{ type: 'text', text: `Invalid expected_outcome '${expectedOutcome}'. Allowed values: commit, file_write, db_change, deploy, none.` }], isError: true };
        }
        if (!Array.isArray(outcomePaths) || !outcomePaths.every(p => typeof p === 'string')) {
          return { content: [{ type: 'text', text: 'Invalid outcome_paths: expected a JSON array of strings.' }], isError: true };
        }
        const agentReviewRequest = agentReviewRequestValue(args);
        if (!agentReviewRequest.ok) return { content: [{ type: 'text', text: `Invalid agent_review: ${agentReviewRequest.error}` }], isError: true };
        if (args.heartbeat_enabled === true && !String(args.heartbeat_path || config.projects?.[args.project]?.settings?.['heartbeat.defaultPath'] || '').trim()) {
          return { content: [{ type: 'text', text: 'heartbeat_path is required when heartbeat_enabled is true unless the project has heartbeat.defaultPath.' }], isError: true };
        }
        const rawSandboxSessionId = args.sandbox_session_id;
        let sandboxSessionId = null;
        let sandboxSession = null;
        if (rawSandboxSessionId != null && String(rawSandboxSessionId).trim() !== '') {
          sandboxSessionId = Number(String(rawSandboxSessionId).trim());
          if (!Number.isInteger(sandboxSessionId) || sandboxSessionId <= 0) {
            return { content: [{ type: 'text', text: `Sandbox session '${rawSandboxSessionId}' not found.` }], isError: true };
          }
          sandboxSession = runQueueToolDbPhase('sandbox-session-select', () => getDb().prepare(`SELECT * FROM sandbox_sessions WHERE id = ?`).get(sandboxSessionId));
          if (!sandboxSession) {
            return { content: [{ type: 'text', text: `Sandbox session '${rawSandboxSessionId}' not found.` }], isError: true };
          }
          if (sandboxSession.project !== args.project) {
            return { content: [{ type: 'text', text: `Sandbox session '${rawSandboxSessionId}' belongs to project '${sandboxSession.project}', not '${args.project}'.` }], isError: true };
          }
          if (!SANDBOX_MCP_RUNNABLE_STATUSES.has(sandboxSession.status)) {
            return { content: [{ type: 'text', text: `Sandbox session '${rawSandboxSessionId}' is not healthy or active (status: ${sandboxSession.status || 'unknown'}).` }], isError: true };
          }
        }

        // Block agent-generated file deletion prompts (#1197a)
        // Only reject prompts whose PRIMARY content is a bare file deletion — not prompts
        // that mention deletion as part of a larger task (complexity tag present = legitimate).
        const _deleteGuardRoutingLines = content.split(/\r?\n/).slice(0, 10);
        const _deleteGuardHasComplexity = _deleteGuardRoutingLines.some(l => /^complexity\s*:/i.test(l.trim()));
        const _primaryLine = content.trimStart().split(/\r?\n/, 1)[0].trim();
        if (!_deleteGuardHasComplexity && (/^FILE DELETE/i.test(_primaryLine) || /^(rm\s|del\s|Remove-Item\s)/i.test(_primaryLine))) {
          return { content: [{ type: 'text', text: 'Agents cannot queue file deletion prompts. Delete files directly in your session.' }], isError: true };
        }

        const header = validatePromptHeader(content);
        if (!header.valid) {
          return { content: [{ type: 'text', text: header.error }], isError: true };
        }
        try {
          parseDependsOn(content);
        } catch (dependencyError) {
          return {
            content: [{ type: 'text', text: `Error: ${dependencyError.message}` }],
            isError: true,
          };
        }

        // ── Audit prompt auto-injection ──
        // Only fires when title (line 1) explicitly contains "— Audit:" after the prompt
        // number. Strict single-line regex prevents false positives on standard coding prompts.
        const hasEffortOverride = Object.hasOwn(args, 'effort') || Object.hasOwn(args, 'ultracode');
        let promptContent = args.content;
        let auditInjected = false;
        let diaryOptions;
        try {
          diaryOptions = resolveDiaryQueueOptions({ project, diary: args.diary });
        } catch (err) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ error: err.message, code: err.code || 'command_validation_failed', details: err.details || null }) }],
            isError: true,
          };
        }
        const diaryInjected = diaryOptions.enabled === true;

        // ── Capture submitted prompt number for audit metadata; assignment is DB-authoritative. ──
        const _submittedAs = extractSubmittedPromptLabel(promptContent);
        const _submittedLabel = _submittedAs ? String(_submittedAs).toLowerCase() : null;
        const _submittedInt = _submittedLabel && /^\d+$/.test(_submittedLabel) ? parseInt(_submittedLabel, 10) : null;
        const _submittedSuffix = _submittedLabel && /^\d+[a-z]+$/.test(_submittedLabel) ? _submittedLabel : null;
        let _collisionSource = null;
        if (_submittedSuffix) {
          _collisionSource = _isPromptLabelTaken(args.project, _submittedSuffix);
        } else if (_submittedInt) {
          _collisionSource = _isPromptNumberTaken(args.project, _submittedInt);
        }

        // ── Coordinator tag auto-injection ──
        const _coordLines = promptContent.split('\n');
        const _coordTitle = _coordLines[0] || '';
        const _hasCoordTitle = /\bCoordinator\s*:/i.test(_coordTitle);
        const _hasCoordTag = _coordLines.slice(0, 10).some(l => /^coordinator\s*:\s*true\s*$/i.test(l));
        if (_hasCoordTitle && !_hasCoordTag) {
          _coordLines.splice(1, 0, 'coordinator: true');
          promptContent = _coordLines.join('\n');
          log(`[queue] Auto-injected coordinator: true tag into prompt`);
        }
        const effortRequest = hasEffortOverride ? mergePromptEffortOverride({ project: args.project, content: promptContent, model: args.model || null }, config, args, { actor: 'mcp-submitter' }) : null;
        if (effortRequest && !effortRequest.ok) return { content: [{ type: 'text', text: JSON.stringify(effortRequest) }], isError: true };
        const _buildQueuedContent = (content, assignedNumber) => {
          const numbered = applyPromptNumberToContent(content, assignedNumber);
          return spliceDiaryInstruction(numbered, diaryOptions, assignedNumber);
        };
        const _queuePromptErrorResult = (err) => {
          if (queueToolTiming) return buildMcpQueueToolErrorResult(name, err, queueToolTiming);
          const durableQueueRowId = err?.durableQueueRowId ?? null;
          const result = {
            content: [{
              type: 'text',
              text: durableQueueRowId
                ? `Error: ${err.message}\nDurable failed queue row ID: ${durableQueueRowId}`
                : `Error: ${err.message}`,
            }],
            isError: true,
          };
          if (durableQueueRowId) {
            result.durableQueueRowId = durableQueueRowId;
            result.failedQueueRowId = durableQueueRowId;
          }
          return result;
        };
        const _queueOrbitPrompt = async (status, extraMetadata = null) => {
          const effectiveCleanWorktreeResolution = args.clean_worktree_resolution
            || config.projects?.[args.project]?.cleanWorktreeDefaultResolution;
          const queueComplexity = typeof args.complexity === 'string' ? args.complexity.trim().toLowerCase() : null;
          const heartbeat = createQueueHeartbeatMetadata({
            complexity: queueComplexity,
            explicitEnabled: args.heartbeat_enabled === true,
            heartbeatPath: args.heartbeat_path || null,
            projectSettings: config.projects?.[args.project]?.settings || {},
          });
          let metadata = {
            sourceNode: getLocalNodeName(),
            ...(promptSubmitter ? { promptSubmitter } : {}),
            ...(hasEffortOverride ? { effortOverride: effortRequest.override } : {}),
            ...agentReviewMetadataPatch(args),
            ...(guidedQubic ? { guidedFirstTask: true, requiresHumanReceipt: true } : {}),
            ...(pluginQueue ? { queuedByPlugin: pluginQueue.pluginId, requiresHumanReceipt: true } : {}),
            ...(pluginQueue?.externalRef === undefined ? {} : { pluginExternalRef: pluginQueue.externalRef }),
            ...(extraMetadata || {}),
            ...(queueComplexity ? { complexity: queueComplexity } : {}),
            ...(heartbeat ? { heartbeat } : {}),
            ...(_submittedAs ? { submittedAs: _submittedAs } : {}),
            ...(_collisionSource ? { collisionSource: _collisionSource, originalNumber: String(_submittedAs) } : {}),
            ...(sandboxSessionId ? { sandboxSessionId } : {}),
          };
          // Inspect the source's complete display-history set before asking the
          // primary. The primary combines this snapshot with its own repository
          // evidence inside the atomic assignment transaction. An allocator
          // retry must never become a completed Pipeline job.
          if (typeof _primeGitTagNumberCache === 'function') await queueToolTiming.measureGit('gitTagPrimeMs', () =>
            waitForSubmissionGit(submission, () => runWithGitLane('interactive', () => _primeGitTagNumberCache(args.project, { queuePath: true }))));
          const sourceTakenLabels = typeof _getTakenPromptLabels === 'function'
            ? [..._getTakenPromptLabels(args.project)]
            : [];
          const promptNumberAssignment = await queueToolTiming.measureGit('authorityEvidenceMs', () => waitForSubmissionGit(submission, () => runWithGitLane('interactive', () => waitForPromptNumberBlockForAllocation(args.project, {
            sourceTakenLabels,
          }))));
          assertSubmissionActive(submission);
          const collisionSource = _isPromptNumberTaken(args.project, promptNumberAssignment.canonicalNumber ?? promptNumberAssignment.number);
          if (collisionSource) {
            throw new Error(`That task number is already in use. Check the task history for this project and try again.`);
          }
          const allocationCollisions = promptNumberAssignment.allocationCollisions || [];
          if (allocationCollisions.length) metadata = { ...metadata, skippedCollisionNumbers: allocationCollisions };
          const result = runQueueToolDbPhase('queue-assign-and-enqueue', () => queueAssignAndEnqueue(args.project, promptContent, metadata, status, args.model || null, {
              applyPromptNumber: _buildQueuedContent,
              requestedNumber: _submittedSuffix,
              explicitSuffixed: !!_submittedSuffix,
              sandboxSessionId,
              promptNumberAssignment,
              submission,
              ...(hasExpectedOutcome ? { expectedOutcome } : {}),
              ...(hasOutcomePaths ? { outcomePaths } : {}),
            }));
          if (result.duplicate) return { duplicate: true, ...result, assignedNumber: result.promptNumber };
          const allocationCollision = allocationCollisions.at(-1) || null;
          if (effectiveCleanWorktreeResolution === 'run-shared-worktree') {
            const stored = runQueueToolDbPhase('clean-worktree-queue-resolution', () => getDb().prepare('SELECT content, metadata FROM prompts WHERE id = ?').get(result.id));
            const decision = createCleanWorktreeUserResolution({ id: result.id, content: stored.content, metadata: stored.metadata }, stored.metadata, {
              resolvedBy: authorization?.accountId ? `mcp-submitter:${authorization.accountId}` : 'mcp-submitter',
            });
            if (!decision.ok) throw new Error(decision.error);
            const metadataWithDecision = {
              ...decision.metadata,
              cleanWorktreeResolutionRecord: decision.record,
              cleanWorktreeResolutionHistory: [
                ...(Array.isArray(decision.metadata.cleanWorktreeResolutionHistory) ? decision.metadata.cleanWorktreeResolutionHistory : []),
                { ...decision.record, action: 'run-shared-worktree', recordedAtQueue: true },
              ],
            };
            runQueueToolDbPhase('clean-worktree-queue-resolution-persist', () => getDb().prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadataWithDecision), result.id));
          }
          if (args.clean_worktree_resolution === 'run-shared-worktree' && config.projects?.[args.project]) {
            const diskConfig = loadConfig();
            if (diskConfig.projects?.[args.project]) {
              diskConfig.projects[args.project].cleanWorktreeDefaultResolution = 'run-shared-worktree';
              saveConfig(diskConfig);
            }
            config.projects[args.project].cleanWorktreeDefaultResolution = 'run-shared-worktree';
          }
          let diaryRegistration = null;
          if (diaryInjected) {
            try {
              diaryRegistration = registerDiaryRun({
                diaryOptions,
                assignedNumber: result.promptNumber,
                queueRowId: result.id,
              });
            } catch (error) {
              const message = `Diary registration failed: ${error.message}`;
              try { queueUpdateStatus(result.id, 'failed', message); } catch { /* durable row is still reported below */ }
              error.durableQueueRowId = result.id;
              throw error;
            }
          }
          return {
            success: true,
            project: args.project,
            id: result.id,
            status: result.status || status,
            model: null,
            assignedNumber: result.promptNumber,
            content: result.content,
            outcome: result.outcomeSummary,
            sandboxSession: sandboxSession ? formatSandboxSessionForMcp(sandboxSession) : null,
            allocationCollision,
            allocationCollisions,
            numberAllocationCollisionBumped: result.numberAllocationCollisionBumped,
            numberAllocationCollisions: result.numberAllocationCollisions,
            numberAllocationEmergency: result.numberAllocationEmergency === true,
            numberAllocationProvisional: result.numberAllocationProvisional === true,
            numberAllocationWarning: result.numberAllocationWarning || null,
            numberReconciliationRequired: result.numberReconciliationRequired === true,
            diaryRegistration,
            dependencyPlacement: result.dependencyPlacement || null,
          };
        };

        if (swarmCapability && !guidedQubic) {
          const result = await _queueOrbitPrompt('pending_approval');
          if (!result.duplicate) {
            const approved = approveSwarmPrompt(result.id, { surface: 'swarm', swarmCapability });
            if (!approved.ok) return { isError: true, content: [{ type: 'text', text: JSON.stringify({ id: result.id, error: approved.error }) }] };
            const member = swarmRuntime.node.list().flatMap(s => s.runtime.members.map(m => ({ s, m }))).find(x => x.m.sessionId === verifiedSessionId);
            if (member) getDb().prepare('INSERT OR IGNORE INTO node_note_prompt_links (thread_id, queue_row_id) VALUES (?, ?)').run(member.s.threadId, result.id);
            broadcastDeployEvent({ type: 'queue-updated', project: args.project, id: result.id });
          }
          return { content: [{ type: 'text', text: JSON.stringify({ ...result, status: queueGetById(result.id)?.status, approval: 'owner-approved swarm' }) }] };
        }

        console.log(`[queue] project=${args.project} content_len=${promptContent.length} audit_injected=${auditInjected} diary_injected=${diaryInjected}`);

        // ── Prompt review routing (#1482/#1580) ──
        const _complexity = parseComplexityLevel(promptContent);
        const _hasModelOverride = content.split(/\r?\n/).slice(0, 10).some(l => /^model\s*:/i.test(l.trim()));
        const _isCoordinatorPrompt = _hasCoordTag || _hasCoordTitle;
        if (shouldHoldForCoordinatorConfirmation(promptContent)) {
          const message = coordinatorConfirmationMessage(promptContent);
          const twin = runQueueToolDbPhase('pending-confirmation-duplicate-check', () => findPendingConfirmationTwin(args.project, promptContent));
          if (twin) {
            const confirmation = coordinatorConfirmationRecipe(args.project, twin.id);
            return { content: [{ type: 'text', text: JSON.stringify({
              queued: false, merged: true, status: 'pending_confirmation', project: args.project,
              id: twin.id, assignedNumber: twin.prompt_number,
              confirm_id: twin.id, confirmation,
              code: ERR_COORDINATOR_AMBIGUITY, error: ERR_COORDINATOR_AMBIGUITY,
              message: `${message}\n\nA matching pending confirmation already exists as queue row #${twin.id}; answer that row in place.\n\n${confirmation.text}`,
            }, null, 2) }], isError: true };
          }
          let result;
          try {
            result = await _queueOrbitPrompt('pending_confirmation', {
              coordinatorAmbiguity: true,
              coordinatorAmbiguityKind: message === COORDINATOR_AMBIGUITY_MESSAGE ? 'bare_word' : 'header_without_structure',
            });
          } catch (err) {
            return _queuePromptErrorResult(err);
          }
          if (result.duplicate) return duplicateSubmissionResult({ id: result.id, prompt_number: result.assignedNumber, status: result.status }, submission.retryKey);
          broadcastDeployEvent({ type: 'queue-updated', project: args.project });
          const response = {
            queued: false,
            status: 'pending_confirmation',
            project: args.project,
            id: result.id,
            confirm_id: result.id,
            assignedNumber: result.assignedNumber,
            number_allocation_provisional: result.numberAllocationProvisional === true,
            number_allocation_warning: result.numberAllocationWarning || null,
            number_reconciliation_required: result.numberReconciliationRequired === true,
            number_allocation_collision_bumped: result.numberAllocationCollisionBumped === true,
            ...(result.numberAllocationCollisions?.length ? { number_allocation_collisions: result.numberAllocationCollisions } : {}),
            ...(diaryInjected ? { diary_injected: true, runId: result.diaryRegistration.runId } : {}),
            code: ERR_COORDINATOR_AMBIGUITY,
            error: ERR_COORDINATOR_AMBIGUITY,
            confirmation: coordinatorConfirmationRecipe(args.project, result.id),
          };
          response.message = `${message}\n\n${response.confirmation.text}`;
          const responseWithSnapshot = await runQueueToolProjectionPhase('queue-status-snapshot', () => attachQueueStatusSnapshot(response, args.project, project));
          return { content: [{ type: 'text', text: JSON.stringify(responseWithSnapshot, null, 2) }], isError: true };
        }
        const _lowPromptEscalated = _complexity === 'low' && shouldEscalateLowPromptReview(promptContent);
        const _reviewCfg = normalizePromptReviewSettings(config.settings || {});
        const _reviewTier = promptReviewTierForComplexity(_complexity);
        const _reviewPolicy = (!_isCoordinatorPrompt && !_hasModelOverride)
          ? resolvePromptReviewPolicy({
              reviewCfg: {
                ..._reviewCfg,
                enabled: _reviewCfg.enabled !== false && config.settings?.requirePromptReview !== false,
              },
              tier: _reviewTier,
              // #8050 — a plugin-queued prompt always waits for a human.
              needsApproval: guidedQubic || pluginQueue ? true : config.settings?.requireQueueApproval !== false,
              securityFlag: _lowPromptEscalated,
            })
          : null;
        const _needsReview = _reviewPolicy?.shouldRunReview === true;
        const _needsManualReview = _reviewPolicy?.mode === 'manual';

        if (_needsReview) {
          let result;
          try {
            result = await _queueOrbitPrompt('pending_review');
          } catch (err) {
            return _queuePromptErrorResult(err);
          }
          if (result.duplicate) return duplicateSubmissionResult({ id: result.id, prompt_number: result.assignedNumber, status: result.status }, submission.retryKey);
          const _assignedNumber = result.assignedNumber;
          promptContent = result.content;
          fireEvent('step-1', 'prompt_queued');
          _kickOffMemtracePreflight(result.id, args.project, promptContent);
          broadcastDeployEvent({ type: 'queue-updated', project: args.project });
          // Phase 3c-2 (#1881b): typed queue:approval — row created in pending_review.
          broadcastDeployEvent({
            type: 'queue:approval',
            project: args.project,
            id: result.id,
            promptNumber: _assignedNumber || null,
          });

          // Shipped-work regression guard (#258/#2894 pattern): if this prompt reads
          // as a build/rebuild and names source files that already exist substantially
          // and were committed recently, surface a warning ABOVE the review so a
          // re-run of already-shipped work is caught before approval. Deterministic +
          // best-effort: any failure just yields no warning.
          let _shippedWorkWarning = '';
          try {
            const _projPath = config.projects[args.project]?.path;
            if (_projPath) {
              const fileStat = async (rel) => {
                const abs = join(_projPath, rel);
                try {
                  await stat(abs);
                  return { exists: true, lines: (await readFile(abs, 'utf8')).split('\n').length };
                } catch {
                  return { exists: false, lines: 0 };
                }
              };
              const gitLastCommit = async (rel) => {
                try {
                  const r = await runGitInWorker(_projPath, ['log', '-1', '--format=%h%x1f%cI%x1f%s', '--', rel], { timeout: 4000 });
                  if (r.status !== 0 || !r.stdout || !r.stdout.trim()) return null;
                  const [commit = '', dateIso = '', message = ''] = r.stdout.trim().split('\x1f');
                  return commit.trim() ? { commit: commit.trim(), dateIso: dateIso.trim(), message: message.trim() } : null;
                } catch { return null; }
              };
              _shippedWorkWarning = (await checkShippedWorkOverlapAsync({ promptContent, fileStat, gitLastCommit })).warning || '';
              if (_shippedWorkWarning) log(`[review] shipped-work guard flagged a possible rebuild for prompt ${result.id} (${args.project})`);
            }
          } catch (e) { log(`[review] shipped-work guard error: ${e?.message || e}`); }

          const _mcpRTimeouts = getReviewTimeoutConfig(loadConfig());
          const _mcpRIsDs = computePrimaryIsDeepSeek(_reviewCfg);
          scheduleQueuedPromptReview({
            promptId: result.id,
            promptContent,
            project: args.project,
            promptNumber: _assignedNumber || null,
            reviewCfg: _reviewCfg,
            lowPromptEscalated: _lowPromptEscalated,
            lowPromptEscalationNote: LOW_PROMPT_REVIEW_ESCALATION_NOTE,
            shippedWorkWarning: _shippedWorkWarning,
            callGeminiReview,
            callReviewFallback: _mcpRIsDs ? callReviewFallback : null,
            queueUpdateStatus,
            updatePromptReview,
            broadcastDeployEvent,
            getQueueEntry: queueGetById,
            resolvePostReviewPlacement: typeof placeQueuedDependencyRow === 'function'
              ? ({ promptId, intendedStatus }) => placeQueuedDependencyRow(promptId, intendedStatus, { source: 'mcp-review-complete-placement' })
              : null,
            log,
            reviewDeepseekTimeoutMs: _mcpRTimeouts.reviewDeepseekTimeoutMs,
            reviewOverallTimeoutMs: _mcpRTimeouts.reviewOverallTimeoutMs,
          });

          const _numChanged = _submittedAs && _submittedAs.toLowerCase() !== String(_assignedNumber).toLowerCase();
          const _allocationCollision = result.allocationCollision;
          const _allocationCollisions = result.allocationCollisions;
          const _numberAllocationCollisionBumped = result.numberAllocationCollisionBumped === true;
          const _numberAllocationCollisions = result.numberAllocationCollisions || [];
          if (_numChanged && !_collisionSource && _submittedInt) {
            _collisionSource = 'db_sequence_override';
            try {
              const _owner = runQueueToolDbPhase('collision-owner-select', () => getDb().prepare(
                `SELECT id FROM prompts WHERE project = ? AND lower(prompt_number) = ? AND status NOT IN ('cancelled','failed') LIMIT 1`,
              ).get(args.project, String(_submittedInt).toLowerCase()));
              log(`[queue] submitted #${_submittedAs} ignored — DB sequence assigned #${_assignedNumber}. Submitted slot owner: queue row ${_owner?.id ?? 'none'}.`);
              const _metaRow = runQueueToolDbPhase('collision-meta-select', () => getDb().prepare(`SELECT metadata FROM prompts WHERE id = ?`).get(result.id));
              const _meta = _metaRow?.metadata ? JSON.parse(_metaRow.metadata) : {};
              _meta.collisionSource = 'db_sequence_override';
              _meta.originalNumber = String(_submittedAs);
              runQueueToolDbPhase('collision-meta-update', () => getDb().prepare(`UPDATE prompts SET metadata = ? WHERE id = ?`).run(JSON.stringify(_meta), result.id));
            } catch { /* non-fatal */ }
          }
          const _collisionNote = _collisionSource ? ` [submitted as #${_submittedAs}, assigned #${_assignedNumber} by DB sequence (${_collisionSource})]` : '';
          const response = {
            queued: true, status: 'pending_review', reviewRunning: true,
            project: args.project, id: result.id, assignedNumber: _assignedNumber,
            collision_bumped: !!_collisionSource,
            number_allocation_collision_bumped: _numberAllocationCollisionBumped,
            ...(diaryInjected ? { diary_injected: true, runId: result.diaryRegistration.runId } : {}),
            ...(_allocationCollision ? { allocation_collision: _allocationCollision } : {}),
            ...(_allocationCollisions.length ? { allocation_collisions: _allocationCollisions } : {}),
            ...(_numberAllocationCollisions.length ? { number_allocation_collisions: _numberAllocationCollisions } : {}),
            outcome: result.outcomeSummary,
            message: `Prompt queued — AI review running. It will appear for approval shortly.${_numChanged && !_collisionNote ? ` [submitted as #${_submittedAs}]` : ''}${_collisionNote}${_allocationCollision ? ` [skipped assigned #${_allocationCollision.number}: ${_allocationCollision.source}; allocated #${_assignedNumber}]` : ''}`,
          };
          if (result.sandboxSession) {
            response.sandboxSessionId = result.sandboxSession.id;
            response.sandboxSession = result.sandboxSession;
            response.message = `Queued to sandbox: ${result.sandboxSession.branch || 'unknown branch'} (session ${result.sandboxSession.id}) — AI review running. It will appear for approval shortly.${_numChanged && !_collisionNote ? ` [submitted as #${_submittedAs}]` : ''}${_collisionNote}`;
          }
          if (_collisionSource && _submittedAs) {
            response.originalNumber = String(_submittedAs);
            response.warning = `Prompt number #${_submittedAs} was submitted as a suggestion (${_collisionSource}). Orbit assigned #${_assignedNumber} from the project queue.`;
          }
          if (_allocationCollision) {
            response.warning = `${response.warning ? `${response.warning} ` : ''}Orbit skipped assigned #${_allocationCollision.number}: ${_allocationCollision.source} already reports it taken; allocated #${_assignedNumber}.`;
          }
          if (_numberAllocationCollisionBumped) {
            response.warning = `${response.warning ? `${response.warning} ` : ''}Orbit skipped active queue number(s) ${_numberAllocationCollisions.map(collision => `#${collision.number}`).join(', ')} during atomic allocation; allocated #${_assignedNumber}.`;
          }
          const responseWithSnapshot = await runQueueToolProjectionPhase('queue-status-snapshot', () => attachQueueStatusSnapshot(response, args.project, project));
          return { content: [{ type: 'text', text: JSON.stringify(responseWithSnapshot, null, 2) }] };
        }

        // ── Normal queueing flow ──
        const needsApproval = guidedQubic || pluginQueue ? true : config.settings?.requireQueueApproval !== false;
        const status = _reviewPolicy?.status || (needsApproval ? 'pending_approval' : 'pending');
        let result;
        try {
          result = await _queueOrbitPrompt(status);
        } catch (err) {
          return _queuePromptErrorResult(err);
        }
        if (result.duplicate) return duplicateSubmissionResult({ id: result.id, prompt_number: result.assignedNumber, status: result.status }, submission.retryKey);
        const _assignedNumber = result.assignedNumber;
        const _allocationCollision = result.allocationCollision;
        const _allocationCollisions = result.allocationCollisions;
        const _numberAllocationCollisionBumped = result.numberAllocationCollisionBumped === true;
        const _numberAllocationCollisions = result.numberAllocationCollisions || [];
        const _numChanged = _submittedAs && _submittedAs.toLowerCase() !== String(_assignedNumber).toLowerCase();
        if (_numChanged && !_collisionSource && _submittedInt) {
          _collisionSource = 'db_sequence_override';
          try {
            const _owner = runQueueToolDbPhase('collision-owner-select', () => getDb().prepare(
              `SELECT id FROM prompts WHERE project = ? AND lower(prompt_number) = ? AND status NOT IN ('cancelled','failed') LIMIT 1`,
            ).get(args.project, String(_submittedInt).toLowerCase()));
            log(`[queue] submitted #${_submittedAs} ignored — DB sequence assigned #${_assignedNumber}. Submitted slot owner: queue row ${_owner?.id ?? 'none'}.`);
            const _metaRow = runQueueToolDbPhase('collision-meta-select', () => getDb().prepare(`SELECT metadata FROM prompts WHERE id = ?`).get(result.id));
            const _meta = _metaRow?.metadata ? JSON.parse(_metaRow.metadata) : {};
            _meta.collisionSource = 'db_sequence_override';
            _meta.originalNumber = String(_submittedAs);
            runQueueToolDbPhase('collision-meta-update', () => getDb().prepare(`UPDATE prompts SET metadata = ? WHERE id = ?`).run(JSON.stringify(_meta), result.id));
          } catch { /* non-fatal */ }
        }
        fireEvent('step-1', 'prompt_queued');
        _kickOffMemtracePreflight(result.id, args.project, result.content || promptContent);
        broadcastDeployEvent({ type: 'queue-updated', project: args.project });
        if (!needsApproval && result.status === 'pending') spawnClaudeCode(args.project, 'queue');

        // Manual mode: show reminder banner on the approval card, but never auto-review.
        if (_needsManualReview) {
        }
        if (_reviewPolicy && !_reviewPolicy.shouldRunReview) {
          recordPromptReviewAudit({
            promptId: result.id,
            policy: _reviewPolicy,
            updatePromptReview,
            setReviewSkipped,
            log,
          });
        }

        const _collisionNote = _collisionSource ? ` [submitted as #${_submittedAs}, assigned #${_assignedNumber} by DB sequence (${_collisionSource})]` : '';
        const commonResponse = {
          queued: true,
          status: result.status || status,
          project: args.project,
          id: result.id,
          assignedNumber: _assignedNumber,
          collision_bumped: !!_collisionSource,
          number_allocation_collision_bumped: _numberAllocationCollisionBumped,
          audit_injected: auditInjected,
          ...(diaryInjected ? { diary_injected: true, runId: result.diaryRegistration.runId } : {}),
          ...(_allocationCollision ? { allocation_collision: _allocationCollision } : {}),
          ...(_allocationCollisions.length ? { allocation_collisions: _allocationCollisions } : {}),
          ...(_numberAllocationCollisions.length ? { number_allocation_collisions: _numberAllocationCollisions } : {}),
          outcome: result.outcomeSummary,
        };
        const response = result.status === 'waiting'
          ? {
              ...commonResponse,
              dependencyBlocked: true,
              waitingFor: result.dependencyPlacement?.waitingFor || [],
              message: `Prompt queued in Waiting — ${result.dependencyPlacement?.waitingFor?.join(', ') || 'dependency unconfirmable - manual review required'}.`,
            }
          : needsApproval
            ? { ...commonResponse, message: `Prompt queued — ID: ${result.id}, assigned #${_assignedNumber}${_numChanged ? ` (submitted as #${_submittedAs})` : ''}${_collisionNote}${_allocationCollision ? ` [skipped assigned #${_allocationCollision.number}: ${_allocationCollision.source}]` : ''}, awaiting your approval in the Queue tab.` }
            : { ...commonResponse, ...(_collisionSource ? { message: `#${_submittedAs} was submitted as a suggestion (${_collisionSource}); assigned #${_assignedNumber}` } : _allocationCollision ? { message: `Skipped assigned #${_allocationCollision.number}: ${_allocationCollision.source}; allocated #${_assignedNumber}` } : {}) };
        if (result.sandboxSession) {
          response.sandboxSessionId = result.sandboxSession.id;
          response.sandboxSession = result.sandboxSession;
          response.message = needsApproval
            ? `Queued to sandbox: ${result.sandboxSession.branch || 'unknown branch'} (session ${result.sandboxSession.id}) — ID: ${result.id}, assigned #${_assignedNumber}${_numChanged ? ` (submitted as #${_submittedAs})` : ''}${_collisionNote}, awaiting your approval in the Queue tab.`
            : `Queued to sandbox: ${result.sandboxSession.branch || 'unknown branch'} (session ${result.sandboxSession.id})`;
        }
        if (_collisionSource && _submittedAs) {
          response.originalNumber = String(_submittedAs);
          response.warning = `Prompt number #${_submittedAs} was submitted as a suggestion (${_collisionSource}). Orbit assigned #${_assignedNumber} from the project queue.`;
        }
        if (_allocationCollision) {
          response.warning = `${response.warning ? `${response.warning} ` : ''}Orbit skipped assigned #${_allocationCollision.number}: ${_allocationCollision.source} already reports it taken; allocated #${_assignedNumber}.`;
        }
        if (_numberAllocationCollisionBumped) {
          response.warning = `${response.warning ? `${response.warning} ` : ''}Orbit skipped active queue number(s) ${_numberAllocationCollisions.map(collision => `#${collision.number}`).join(', ')} during atomic allocation; allocated #${_assignedNumber}.`;
        }
        const responseWithSnapshot = await runQueueToolProjectionPhase('queue-status-snapshot', () => attachQueueStatusSnapshot(response, args.project, project));
        return { content: [{ type: 'text', text: JSON.stringify(responseWithSnapshot, null, 2) }] };
      }

      // ── orbit_edit_prompt ──
      if (name === 'orbit_edit_prompt') {
        const { error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const id = Number(args.prompt_id);
        const effortActor = authorization?.accountId ? `mcp-operator:${authorization.accountId}`
          : options.authenticatedTokenId ? `mcp-token:${options.authenticatedTokenId}` : 'mcp-operator';
        const effortPatch = Object.fromEntries(['effort', 'ultracode'].filter(key => Object.hasOwn(args, key)).map(key => [key, args[key]]));
        if (args.content == null) {
          const result = updatePromptEffort({ ...effortPatch, id, project: args.project, config, actor: effortActor });
          if (result.ok) broadcastDeployEvent({ type: 'queue-updated', project: args.project, queueRowId: id });
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], ...(result.ok ? {} : { isError: true }) };
        }
        if (args.expected_content_hash == null && args.expected_content_revision == null) {
          const refused = {
            edited: false,
            rowId: Number.isSafeInteger(id) ? id : null,
            project: args.project,
            code: 'EXPECTED_CONTENT_REVISION_REQUIRED',
            error: 'expected_content_hash or expected_content_revision is required for compare-and-swap protection.',
          };
          return { content: [{ type: 'text', text: JSON.stringify(refused, null, 2) }], isError: true };
        }
        let actingNode;
        try { actingNode = getLocalActingNode(); }
        catch { actingNode = { platform: process.platform }; }
        const actor = authorization?.accountId
          ? `mcp-operator:${authorization.accountId}`
          : options.authenticatedTokenId
            ? `mcp-token:${options.authenticatedTokenId}`
            : 'mcp-operator';
        const replacementContent = String(args.content || '').trim();
        const reviewCfg = normalizePromptReviewSettings(config.settings || {});
        const reviewPlan = resolveFreshPromptEditReviewPlan({
          content: replacementContent,
          reviewCfg,
          parseComplexity: parseComplexityLevel,
          shouldEscalateLowPromptReview,
        });
        if (Object.keys(effortPatch).length) {
          const entry = queueGetById(id);
          const validation = mergePromptEffortOverride({ ...entry, content: replacementContent, model: args.model || entry?.model }, config, effortPatch);
          if (!validation.ok) return { content: [{ type: 'text', text: JSON.stringify(validation) }], isError: true };
        }
        const result = queueEditPendingPrompt({
          id,
          project: args.project,
          content: replacementContent,
          model: args.model,
          expectedContentHash: args.expected_content_hash,
          expectedContentRevision: args.expected_content_revision,
          actor,
          actingNode,
          surface: 'mcp',
          freshReviewScheduled: reviewPlan.policy.shouldRunReview,
        });
        if (!result.ok) {
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: true };
        }
        if (Object.keys(effortPatch).length) {
          const effortResult = updatePromptEffort({ ...effortPatch, id, project: args.project, config, actor });
          if (!effortResult.ok) return { content: [{ type: 'text', text: JSON.stringify(effortResult) }], isError: true };
          result.effortPlan = effortResult.effortPlan;
        }
        const reviewTimeouts = getReviewTimeoutConfig(loadConfig());
        const reviewPrimaryIsDeepSeek = computePrimaryIsDeepSeek(reviewCfg);
        const reviewScheduled = scheduleFreshPromptEditReview({
          editResult: result,
          content: result.content,
          project: args.project,
          reviewPlan,
          lowPromptEscalationNote: LOW_PROMPT_REVIEW_ESCALATION_NOTE,
          callGeminiReview,
          callReviewFallback: reviewPrimaryIsDeepSeek ? callReviewFallback : null,
          queueUpdateStatus,
          updatePromptReview,
          broadcastDeployEvent,
          getQueueEntry: queueGetById,
          resolvePostReviewPlacement: typeof placeQueuedDependencyRow === 'function'
            ? ({ promptId, intendedStatus }) => placeQueuedDependencyRow(promptId, intendedStatus, { source: 'mcp-edited-review-complete-placement' })
            : null,
          log,
          reviewDeepseekTimeoutMs: reviewTimeouts.reviewDeepseekTimeoutMs,
          reviewOverallTimeoutMs: reviewTimeouts.reviewOverallTimeoutMs,
        });
        broadcastDeployEvent({ type: 'queue-updated', project: args.project });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ...result,
              freshReviewScheduled: reviewScheduled,
            }, null, 2),
          }],
        };
      }

      // ── orbit_amend_prompt ──
      if (name === 'orbit_amend_prompt') {
        const { error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: JSON.stringify({ amended: false, delivered: false, status: 'disconnected', messageId: null, error }) }], isError: true };
        const id = Number(args.prompt_id);
        const entry = queueGetById(id);
        if (!entry || entry.project !== args.project) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ amended: false, delivered: false, id, project: args.project, status: 'disconnected', messageId: null, error: 'The queue row was not found in that project.' }, null, 2) }],
            isError: true,
          };
        }
        if (typeof injectPromptAmendment !== 'function') {
          return { content: [{ type: 'text', text: JSON.stringify({ amended: false, delivered: false, id, project: args.project, status: 'disconnected', messageId: null, error: 'Live amendment injection is unavailable.' }, null, 2) }], isError: true };
        }
        const actor = authorization?.accountId
          ? `mcp-operator:${authorization.accountId}`
          : options.authenticatedTokenId
            ? `mcp-token:${options.authenticatedTokenId}`
            : 'mcp-operator';
        const result = await injectPromptAmendment({ queueRowId: id, text: args.amendment, actor });
        if (!result.ok) {
          return { content: [{ type: 'text', text: JSON.stringify({ amended: false, delivered: false, id, project: args.project, status: result.status, messageId: result.messageId || null, statusCode: result.statusCode, error: result.error }, null, 2) }], isError: true };
        }
        return { content: [{ type: 'text', text: JSON.stringify({ amended: result.delivered, delivered: result.delivered, id, project: args.project, status: result.status, messageId: result.messageId, ...(result.delivered ? { timestamp: result.amendment.timestamp, actor: result.amendment.actor } : {}) }, null, 2) }] };
      }

      // ── orbit_cancel_prompt ──
      if (name === 'orbit_cancel_prompt') {
        const { error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        const id = Number(args.prompt_id);
        const entry = queueGetById(id);
        if (!entry) {
          const result = { cancelled: false, id, project: args.project, message: `Queue entry #${id} not found in project '${args.project}'.` };
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        }
        if (entry.project !== args.project) {
          const result = { cancelled: false, id, project: args.project, message: `Queue entry #${id} does not belong to project '${args.project}'.` };
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        }
        const isCoordinatorParent = entry.coordinator_id && /^COORDINATOR EXECUTION:/i.test(String(entry.content || '').trim());
        if (entry.status === 'running' && !isCoordinatorParent) {
          const result = { cancelled: false, id, project: args.project, message: `Prompt #${id} is currently running and cannot be cancelled via this tool.` };
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        }
        if (entry.status === 'cancelled') {
          const result = { cancelled: true, id, project: args.project, alreadyCancelled: true, message: `Prompt #${id} was already cancelled.` };
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        }
        if (entry.status === 'superseded') {
          const result = { cancelled: false, superseded: true, id, project: args.project, alreadySuperseded: true, message: `Prompt #${id} was already superseded.` };
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        }
        // #7835a — a finalizing_blocked row with nothing to protect (no
        // attributable commit, no unpublished work) is cancellable; one that
        // holds work is refused with the reason instead of a bare status.
        let blockedCancellation = null;
        if (entry.status === 'finalizing_blocked') {
          try {
            blockedCancellation = await evaluateBlockedRowCancellation({
              db: getQueueDb(),
              row: entry,
              projectRoot: config.projects?.[args.project]?.path || null,
            });
          } catch (evaluationError) {
            blockedCancellation = { applies: true, allowed: false, reason: `Orbit could not check this prompt for saved work (${evaluationError?.message || evaluationError}).` };
          }
          if (!blockedCancellation.allowed) {
            const result = { cancelled: false, id, project: args.project, status: entry.status, message: `Prompt #${id} is blocked and was not cancelled: ${blockedCancellation.reason}` };
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          }
        }
        if (entry.status !== 'pending' && entry.status !== 'pending_confirmation' && entry.status !== 'pending_approval' && entry.status !== 'waiting' && entry.status !== 'awaiting_input' && entry.status !== 'needs_input' && !(isCoordinatorParent && entry.status === 'running') && !blockedCancellation?.allowed) {
          const result = { cancelled: false, id, project: args.project, message: `Prompt #${id} has status '${entry.status}' and cannot be cancelled.` };
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        }
        const sessionId = `${args.project}--q${id}`;
        const proc = activeCodeProcesses?.get?.(sessionId) || null;
        if ((entry.status === 'needs_input' || entry.status === 'awaiting_input' || (isCoordinatorParent && entry.status === 'running')) && proc) {
          if (proc.pid !== null && proc.exitCode === null) {
            killProcessTree?.(proc.pid, proc._child, `mcp-cancel-needs-input: ${sessionId}`);
          }
          proc.exitCode = -1;
          proc.pid = null;
          proc.error = isCoordinatorParent ? 'Cancelled by user via coordinator parent cascade.' : 'Cancelled by user while awaiting input.';
          activeCodeProcesses.delete(sessionId);
        }
        try { releaseLock(sessionId); } catch { /* ignore stale lock cleanup */ }
        const superseded = entry.status === 'finalizing_blocked'
          ? false
          : await _mcpMarkSupersededIfRealCommit({
            project: args.project,
            entry,
            projectRoot: config.projects?.[args.project]?.path || null,
          });
        if (!superseded) {
          if (isCoordinatorParent) {
            cancelCoordinatorCascade(entry.coordinator_id, {
              reason: 'Coordinator parent cancelled via MCP',
              source: 'mcp-server:orbit_cancel_prompt',
            });
          }
          markCancelledByUser(id);
          queueUpdateStatus(id, 'cancelled', 'Cancelled by user');
        }
        broadcastDeployEvent({ type: 'queue-updated', project: args.project });
        const result = superseded
          ? { cancelled: false, superseded: true, id, project: args.project, message: `Prompt #${id} superseded because work shipped under a concurrent attempt.` }
          : { cancelled: true, id, project: args.project, message: `Prompt #${id} cancelled.` };
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }

      // ── orbit_set_onboarding_milestone ──
      // Restricted to AI-settable onboarding milestones. Server-driven milestones
      // (qubicBuilt, firstApolloAction, completedOnboarding) fire from their own code
      // paths and are intentionally excluded from this tool.
      if (name === 'orbit_set_onboarding_milestone') {
        const AI_SETTABLE = new Set(['readyForIcons', 'qubicPlayed']);
        const key = args?.key;
        if (!AI_SETTABLE.has(key)) {
          return { content: [{ type: 'text', text: `Invalid milestone key: ${key}. Only 'readyForIcons' and 'qubicPlayed' are settable via this tool.` }], isError: true };
        }
        try {
          const diskConfig = loadConfig();
          if (!diskConfig.settings) diskConfig.settings = {};
          if (!diskConfig.settings.onboardingMilestones) diskConfig.settings.onboardingMilestones = {};
          const prev = diskConfig.settings.onboardingMilestones[key];
          if (prev === true) {
            return { content: [{ type: 'text', text: JSON.stringify({ ok: true, noop: true, reason: 'already-true', key }) }] };
          }
          diskConfig.settings.onboardingMilestones[key] = true;
          saveConfig(diskConfig);
          config.settings = diskConfig.settings;
          log(`[onboarding] Milestone ${key} = true (fired by MCP)`);
          journeyLog('onboarding', `milestone fired: ${key}`);
          broadcastDeployEvent({ type: 'onboarding-milestone', key, value: true });
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, key, value: true }) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_journey_log ──
      if (name === 'orbit_journey_log') {
        try {
          let apiKey = null;
          try { if (isVaultInitialized()) apiKey = getSecret('sivants-api-key') || null; } catch {}
          if (!apiKey) {
            return { content: [{ type: 'text', text: JSON.stringify({ session_id: null, events: [], message: 'No sivants-api-key found in vault.' }) }] };
          }
          const sessionId = args.session_id || loadConfig().settings?.journey_session_id || null;
          if (!sessionId) {
            return { content: [{ type: 'text', text: JSON.stringify({ session_id: null, events: [] }) }] };
          }
          const _url = `https://api.sivants.com/journey/events?session_id=${encodeURIComponent(sessionId)}`;
          const _resp = await fetch(_url, { headers: { 'Authorization': `Bearer ${apiKey}` }, signal: AbortSignal.timeout(8000) });
          const _data = await _resp.json();
          return { content: [{ type: 'text', text: JSON.stringify(_data, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify({ session_id: null, events: [], error: err.message }) }] };
        }
      }

      // ── orbit_chat_history ──
      if (name === 'orbit_chat_history') {
        const { error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        // Support both snake_case (new) and camelCase (legacy) parameter names
        const convId = args.conversation_id || args.conversationId;
        if (convId) {
          const conv = loadConversation(args.project, convId);
          if (!conv) return { content: [{ type: 'text', text: `Conversation '${convId}' not found for project '${args.project}'.` }], isError: true };
          return { content: [{ type: 'text', text: JSON.stringify(conv, null, 2) }] };
        }
        const rawList = listConversations(args.project);
        const limit = (typeof args.limit === 'number' && args.limit > 0) ? args.limit : 10;
        const summaries = rawList.slice(0, limit).map(c => {
          const fullConv = loadConversation(args.project, c.id);
          const messageCount = fullConv?.messages?.length || 0;
          const firstUser = fullConv?.messages?.find(m => m.role === 'user');
          const preview = firstUser
            ? String(firstUser.content || '').trim().replace(/\s+/g, ' ').slice(0, 120)
            : (c.title || '');
          return { id: c.id, timestamp: c.updated, model: c.model, messageCount, preview };
        });
        return { content: [{ type: 'text', text: JSON.stringify({ project: args.project, conversations: summaries }, null, 2) }] };
      }

      // ── orbit_web_fetch ──
      if (name === 'orbit_web_fetch') {
        if (!args.url) return { content: [{ type: 'text', text: '"url" parameter is required.' }], isError: true };
        try {
          const text = await fetchWebPage(args.url, args.maxChars || 20000);
          return { content: [{ type: 'text', text: `[Fetched: ${args.url}]\n\n${text}` }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Fetch failed: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_tasks_create ──
      if (isBoardMcpTool(name)) {
        return executeBoardMcpTool(name, args, {
          port: resolveOrbitPort({ configuredPort: loadConfig().port }),
          mcpSessionId,
          queueRowId: options.queueRowId,
        });
      }

      if (name === 'orbit_tasks_create') {
        if (!args.text || !String(args.text).trim()) return { content: [{ type: 'text', text: '"text" parameter is required.' }], isError: true };
        try {
          const port = resolveOrbitPort({ configuredPort: loadConfig().port });
          const resp = await fetch(`http://localhost:${port}/tasks`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: args.text, project: args.project || null, source: 'mcp' }),
          });
          const data = await resp.json();
          if (!resp.ok) return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], isError: true };
          return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Task create failed: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_tasks_update ──
      if (name === 'orbit_tasks_update') {
        if (!args.id) return { content: [{ type: 'text', text: '"id" parameter is required.' }], isError: true };
        try {
          const port = resolveOrbitPort({ configuredPort: loadConfig().port });
          const payload = {};
          if (args.text !== undefined) payload.text = args.text;
          if (args.done !== undefined) payload.done = args.done;
          if (args.project !== undefined) payload.project = args.project;
          const resp = await fetch(`http://localhost:${port}/tasks/${encodeURIComponent(args.id)}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const data = await resp.json();
          if (!resp.ok) return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], isError: true };
          return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Task update failed: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_tasks_delete ──
      if (name === 'orbit_tasks_delete') {
        if (!args.id) return { content: [{ type: 'text', text: '"id" parameter is required.' }], isError: true };
        try {
          const port = resolveOrbitPort({ configuredPort: loadConfig().port });
          const resp = await fetch(`http://localhost:${port}/tasks/${encodeURIComponent(args.id)}`, {
            method: 'DELETE',
          });
          const data = await resp.json();
          if (!resp.ok) return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], isError: true };
          return { content: [{ type: 'text', text: JSON.stringify({ deleted: true, id: args.id }, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Task delete failed: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_write_context ──
      if (name === 'orbit_write_context') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        if (isBuildOnlyProject(project)) return buildOnlyToolError(args.project);
        if (!args.name) return { content: [{ type: 'text', text: '"name" parameter is required.' }], isError: true };
        if (typeof args.content !== 'string') return { content: [{ type: 'text', text: '"content" parameter is required.' }], isError: true };
        if (isHandoffContextName(args.name)) return { content: [{ type: 'text', text: getHandoffContextError('orbit_write_context') }], isError: true };
        try {
          // #8483 — the one context write, shared with the brainstorm commit's
          // brief step: the tracked publication path (#7607), never the
          // registered checkout. See src/project-context-write.js.
          const written = await writeProjectContextFile({
            projectSlug: args.project,
            project,
            name: args.name,
            content: args.content,
            toolName: 'orbit_write_context',
            runGit: runGitInWorker,
            log,
          });
          if (written.error) {
            return { content: [{ type: 'text', text: JSON.stringify({ error: written.error, name: args.name }, null, 2) }], isError: true };
          }
          const { name: safeName, path: filePath, bytes, publication } = written;
          logMcpOp('orbit_write_context', `project:${args.project}`, filePath, bytes, 'mcp');
          if (publication?.ok !== true) {
            return { content: [{ type: 'text', text: JSON.stringify({
              error: 'context_write_unpublished',
              reason: publication?.reason || 'unknown',
              retryable: publication?.retryable === true,
              project: args.project,
              name: safeName,
            }, null, 2) }], isError: true };
          }
          const response = { success: true, project: args.project, name: safeName, path: filePath };
          const note = contextToolHandoffNote(safeName);
          if (note) response.note = note;
          return { content: [{ type: 'text', text: JSON.stringify(response, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Write failed: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_append_context ──
      if (name === 'orbit_append_context') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        if (!args.name) return { content: [{ type: 'text', text: '"name" parameter is required.' }], isError: true };
        if (typeof args.content !== 'string') return { content: [{ type: 'text', text: '"content" parameter is required.' }], isError: true };
        if (isHandoffContextName(args.name)) return { content: [{ type: 'text', text: getHandoffContextError('orbit_append_context') }], isError: true };
        const contextDir = join(project.path, project.context_dir);
        const target = resolveContextToolPath({ baseDir: contextDir, name: args.name, toolName: 'orbit_append_context' });
        if (target.error) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: target.error, name: args.name }, null, 2) }], isError: true };
        }
        const safeName = target.name;
        try {
          mkdirSync(contextDir, { recursive: true });
          const filePath = target.path;
          mkdirSync(dirname(filePath), { recursive: true });
          appendFileSync(filePath, args.content, 'utf8');
          syncProjectCoreContextToDefaults(project, filePath, null, { logger: log });
          return { content: [{ type: 'text', text: JSON.stringify({ success: true, project: args.project, name: safeName, path: filePath }, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Append failed: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_write_global_context ──
      if (name === 'orbit_write_global_context') {
        if (!args.name) return { content: [{ type: 'text', text: '"name" parameter is required.' }], isError: true };
        if (typeof args.content !== 'string') return { content: [{ type: 'text', text: '"content" parameter is required.' }], isError: true };
        const globalDir = config.globalContextDir;
        const target = resolveContextToolPath({
          baseDir: globalDir,
          name: args.name,
          protectedNames: PROTECTED_CONTEXT_NAMES,
          toolName: 'orbit_write_global_context',
        });
        if (target.error) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: target.error, name: args.name }, null, 2) }], isError: true };
        }
        const safeName = target.name;
        try {
          mkdirSync(globalDir, { recursive: true });
          const filePath = target.path;
          mkdirSync(dirname(filePath), { recursive: true });
          writeFileSync(filePath, args.content, 'utf8');
          const bytes = Buffer.byteLength(args.content, 'utf8');
          log(`[orbit_write_global_context] path: ${filePath} | bytes: ${bytes} | session: mcp`);
          logMcpOp('orbit_write_global_context', 'global', filePath, bytes, 'mcp');
          return { content: [{ type: 'text', text: JSON.stringify({ success: true, scope: 'global', name: safeName, path: filePath }, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Write failed: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_append_global_context ──
      if (name === 'orbit_append_global_context') {
        if (!args.name) return { content: [{ type: 'text', text: '"name" parameter is required.' }], isError: true };
        if (typeof args.content !== 'string') return { content: [{ type: 'text', text: '"content" parameter is required.' }], isError: true };
        const globalDir = config.globalContextDir;
        const target = resolveContextToolPath({ baseDir: globalDir, name: args.name, toolName: 'orbit_append_global_context' });
        if (target.error) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: target.error, name: args.name }, null, 2) }], isError: true };
        }
        const safeName = target.name;
        try {
          mkdirSync(globalDir, { recursive: true });
          const filePath = target.path;
          mkdirSync(dirname(filePath), { recursive: true });
          appendFileSync(filePath, args.content, 'utf8');
          return { content: [{ type: 'text', text: JSON.stringify({ success: true, scope: 'global', name: safeName, path: filePath }, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Append failed: ${err.message}` }], isError: true };
        }
      }

      // ── Project Config Tools ─────────────────────────────────
      if (name === 'orbit_get_project_settings') {
        if (!args.project) return { content: [{ type: 'text', text: '"project" parameter is required.' }], isError: true };
        try {
          const port = resolveOrbitPort({ configuredPort: loadConfig().port });
          const resp = await fetch(`http://localhost:${port}/api/projects/${encodeURIComponent(args.project)}/settings`);
          const data = await resp.json();
          return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], isError: !data.success };
        } catch (err) {
          return { content: [{ type: 'text', text: `Config read failed: ${err.message}` }], isError: true };
        }
      }
      if (name === 'orbit_set_project_setting') {
        if (!args.project || args.key === undefined || args.value === undefined) {
          return { content: [{ type: 'text', text: '"project", "key", and "value" parameters are required.' }], isError: true };
        }
        // #8522 — managed-server entries hold commands orbit_server_start runs.
        // They are written only through orbit_server_register and its card.
        if (String(args.key).trim() === 'servers') {
          return { content: [{ type: 'text', text: JSON.stringify({
            error: 'use_orbit_server_register',
            message: 'Dev server entries cannot be set as a project setting. Use orbit_server_register, which asks the operator to approve the command.',
          }, null, 2) }], isError: true };
        }
        try {
          const port = resolveOrbitPort({ configuredPort: loadConfig().port });
          const key = String(args.key);
          const isNestedProjectSetting = key.includes('.');
          const endpoint = isNestedProjectSetting
            ? `/projects/${encodeURIComponent(args.project)}/settings`
            : `/api/projects/${encodeURIComponent(args.project)}/settings`;
          const body = isNestedProjectSetting
            ? { settings: { [key]: args.value } }
            : { key, value: args.value };
          const resp = await fetch(`http://localhost:${port}${endpoint}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          const data = await resp.json();
          const succeeded = data.success ?? data.ok;
          return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], isError: succeeded !== true };
        } catch (err) {
          return { content: [{ type: 'text', text: `Config write failed: ${err.message}` }], isError: true };
        }
      }

      // ── Vercel Deploy Tools ─────────────────────────────────
      if (name === 'orbit_vercel_list_projects') {
        try {
          const result = await vercelListProjects();
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }
      if (name === 'orbit_vercel_get_envs') {
        if (!args.projectId) return { content: [{ type: 'text', text: '"projectId" parameter is required.' }], isError: true };
        const unmaskRefusal = _mcpUnmaskRefusal(name, args, options);
        if (unmaskRefusal) return unmaskRefusal;
        try {
          const envs = await deployApi.vercelGetEnvs(args.projectId);
          return _mcpDeployEnvListReply(name, envs, args, { provider: 'vercel', target: String(args.projectId), mcpSessionId, effectiveProjectSlug, originContext, options });
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }
      if (name === 'orbit_vercel_set_env_batch' || name === 'orbit_railway_set_env_batch') {
        const railway = name === 'orbit_railway_set_env_batch';
        const { projectId, serviceId, environmentId, environment, variables } = args;
        const validationError = railway
          ? _validateRailwayIds(args, ['projectId', 'environmentId', 'serviceId'])
          : typeof projectId !== 'string' || !projectId.trim() || !VERCEL_TARGETS.includes(environment)
            ? 'Provide a Vercel projectId and one environment (production, preview, or development).'
            : null;
        const batchError = validationError || validateEnvBatch(variables);
        if (batchError) return _mcpJsonError('VALIDATION_ERROR', batchError);
        const provider = railway ? 'railway' : 'vercel';
        const host = railway ? 'Railway' : 'Vercel';
        const targets = [railway ? environmentId : environment];
        const providerIds = [projectId, environmentId, serviceId];
        const loadExisting = railway ? () => deployApi.railwayGetEnvs(...providerIds) : () => deployApi.vercelGetEnvs(projectId, { metadataOnly: true });
        const write = railway
          ? (key, value) => deployApi.railwaySetEnv(...providerIds, key, value, { skipDeploys: true })
          : (key, value, match) => deployApi.vercelWriteEnv(projectId, key, value, targets, match?.id,
              match?.type === 'sensitive' ? 'sensitive' : 'encrypted');
        return _runDeployEnvWrite({
          provider, entries: variables, targets, loadExisting, batch: true,
          operation: `${provider}_set_env_batch`, toolName: name, subject: `${host} env batch`,
          description: `Set ${variables.length} ${host} variables on ${projectId}${railway ? ` / ${serviceId}` : ''} for ${targets[0]}`,
          details: {
            host: provider, action: 'set_env_batch', tool: name,
            [`${provider}_project`]: projectId, targets, ...(railway && { service: serviceId }),
            values_digest: _deployCardValuesDigest(variables.map(({ key, value }) => [key, value])),
          },
          project: effectiveProjectSlug,
          mcpSessionId,
          run: (plan, readPlan) => _applyDeployEnvBatch(variables, plan, readPlan, write),
        });
      }
      if (name === 'orbit_vercel_set_env') {
        if (!args.projectId || !args.key || !args.value) return { content: [{ type: 'text', text: '"projectId", "key", and "value" parameters are required.' }], isError: true };
        // #8523 — the card names the effective targets: no "targets" means all three.
        const targets = args.targets || VERCEL_TARGETS;
        const runVercelSetEnv = () => deployApi.vercelSetEnv(args.projectId, args.key, args.value, args.targets);
        return _runDeployEnvWrite({
          provider: 'vercel', entries: [args], targets: [].concat(targets), loadExisting: () => deployApi.vercelGetEnvs(args.projectId, { metadataOnly: true }),
          operation: 'vercel_set_env',
          toolName: name,
          subject: 'Vercel env change',
          description: `Set Vercel variable ${args.key} on project ${args.projectId} for ${[].concat(targets).join(', ')}`,
          details: {
            host: 'vercel', action: 'set_env', tool: name,
            vercel_project: String(args.projectId), targets,
            variables: [String(args.key)],
            values_digest: _deployCardValuesDigest([[args.key, args.value]]),
          },
          project: effectiveProjectSlug,
          mcpSessionId,
          run: runVercelSetEnv,
        });
      }
      if (name === 'orbit_vercel_sync_envs') {
        if (!args.projectId || !args.envMap) return { content: [{ type: 'text', text: '"projectId" and "envMap" parameters are required.' }], isError: true };
        const entries = args.envMap && typeof args.envMap === 'object' ? Object.entries(args.envMap) : [];
        const names = _deployCardNames(entries.map(([key]) => key));
        const runVercelSyncEnvs = () => deployApi.vercelSyncEnvs(args.projectId, args.envMap);
        return _runDeployEnvWrite({
          provider: 'vercel', entries: entries.map(([key, value]) => ({ key, value })), targets: VERCEL_TARGETS,
          loadExisting: () => deployApi.vercelGetEnvs(args.projectId, { metadataOnly: true }),
          operation: 'vercel_sync_envs',
          toolName: name,
          subject: 'Vercel env sync',
          description: `Set ${entries.length} Vercel variable(s) on project ${args.projectId} for production, preview, development: ${names.text}`,
          details: {
            host: 'vercel', action: 'sync_envs', tool: name,
            vercel_project: String(args.projectId), targets: ['production', 'preview', 'development'],
            variable_count: entries.length,
            variables: names.shown,
            ...(names.more > 0 ? { more_variables: names.more } : {}),
            values_digest: _deployCardValuesDigest(entries),
          },
          project: effectiveProjectSlug,
          mcpSessionId,
          run: runVercelSyncEnvs,
        });
      }
      if (name === 'orbit_vercel_delete_env') {
        if (!args.projectId || !args.envId) return { content: [{ type: 'text', text: '"projectId" and "envId" parameters are required.' }], isError: true };
        // The tool takes only an env ID; resolving its name would need a
        // Vercel call before the card, so the card shows the ID.
        const runVercelDeleteEnv = async () => {
          try { return await deployApi.vercelDeleteEnv(args.projectId, args.envId); }
          catch (error) { throw safeEnvWriteError(error); }
        };
        const card = await _requireDeployWriteApproval({
          operation: 'vercel_delete_env',
          toolName: name,
          subject: 'Vercel env deletion',
          description: `Delete Vercel environment variable ${args.envId} from project ${args.projectId}`,
          details: { host: 'vercel', action: 'delete_env', tool: name, vercel_project: String(args.projectId), env_id: String(args.envId) },
          project: effectiveProjectSlug,
          mcpSessionId,
          run: runVercelDeleteEnv,
        });
        if (card.response) return card.response;
        try {
          const result = await _deployWriteResult(card, runVercelDeleteEnv);
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }
      if (name === 'orbit_vercel_deploy') {
        let vid = args.projectId;
        if (!vid && args.project) {
          const proj = config.projects[args.project];
          if (!proj) return { content: [{ type: 'text', text: `Project '${args.project}' not found.` }], isError: true };
          vid = proj.vercelProjectId || proj.vercel_project_id || proj.vercel?.projectId || proj.vercel?.project_id;
          if (!vid) return { content: [{ type: 'text', text: `Project '${args.project}' has no "vercel_project_id" in config.` }], isError: true };
        }
        if (!vid) return { content: [{ type: 'text', text: '"project" or "projectId" parameter is required.' }], isError: true };
        // #8057 — the description promises approval. Outside agents get the
        // dashboard approval card; Orbit's own internal session (and Apollo,
        // which stages its own per-call Approve) does not ask twice.
        const runVercelDeploy = () => deployApi.vercelDeploy(vid);
        let gate = null;
        if (sessions.get(mcpSessionId)?.isInternal !== true) {
          gate = await requireDestructiveOpApproval({
            operation: 'vercel_deploy',
            description: `Deploy to Vercel: ${args.project || vid}`,
            details: { project: args.project || null, vercelProjectId: vid },
            source: { mcpSessionId, project: args.project || '(global)', callerName: 'orbit_vercel_deploy' },
            onApproved: runVercelDeploy,
            defer: true,
          });
          if (gate.pending) return approvalPendingResponse(gate);
          const { approved, reason } = gate;
          if (!approved) {
            const messages = {
              rejected:                 'Vercel deploy rejected by user.',
              no_approval_ui_available: 'Vercel deploy requires approval but no Orbit dashboard is open. Open the dashboard and retry.',
              server_restart:           'Server restarted before approval could be received.',
            };
            const message = messages[reason] || `Vercel deploy not approved (reason: ${reason}).`;
            return { content: [{ type: 'text', text: JSON.stringify({ error: 'destructive_op_rejected', message, reason }, null, 2) }], isError: true };
          }
        }
        try {
          const result = gate ? await approvedOperationResult(gate, runVercelDeploy) : await runVercelDeploy();
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }

      // ── Vercel Project-Slug Tools ─────────────────────────────
      if (name === 'orbit_vercel_status' || name === 'orbit_vercel_logs' ||
          name === 'orbit_vercel_env_list' || name === 'orbit_vercel_env_set' ||
          name === 'orbit_vercel_domains') {
        if (!args.project) return { content: [{ type: 'text', text: '"project" parameter is required.' }], isError: true };
        // Check vault first (needed for both config and discovery paths)
        let vaultOk = false;
        try { vaultOk = !!(getSecret('vercel') || getSecret('VERCEL_TOKEN')); } catch {}
        if (!vaultOk) return { content: [{ type: 'text', text: JSON.stringify({ error: 'Vercel not configured', hint: 'Add vercel key to Orbit Vault' }, null, 2) }], isError: true };
        // Lookup order: Orbit config → Vercel API discovery
        let vid;
        const proj = config.projects?.[args.project];
        if (proj) {
          vid = proj.vercelProjectId || proj.vercel_project_id || proj.vercel?.projectId || proj.vercel?.project_id;
        }
        if (!vid) {
          try {
            const discovered = await resolveVercelProjectBySlug(args.project);
            vid = discovered.id;
          } catch (err) {
            return {
              content: [{ type: 'text', text: JSON.stringify(err?.error ? err : { error: true, code: 'NOT_FOUND', message: err?.message || String(err) }, null, 2) }],
              isError: true,
            };
          }
        }
        try {
          if (name === 'orbit_vercel_status') {
            const result = await vercelStatus(vid);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          }
          if (name === 'orbit_vercel_logs') {
            const result = await vercelLogs(vid, args.deployment_id, args.lines || 50);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          }
          if (name === 'orbit_vercel_env_list') {
            const result = await vercelEnvList(vid);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          }
          if (name === 'orbit_vercel_env_set') {
            if (!args.key || !args.value) return { content: [{ type: 'text', text: '"key" and "value" parameters are required.' }], isError: true };
            const environment = args.environment || 'production';
            const runVercelEnvSet = () => deployApi.vercelEnvSet(vid, args.key, args.value, environment);
            return _runDeployEnvWrite({
              provider: 'vercel', entries: [args], targets: [environment], matchAnyTarget: true,
              loadExisting: () => deployApi.vercelGetEnvs(vid, { metadataOnly: true }),
              operation: 'vercel_set_env',
              toolName: name,
              subject: 'Vercel env change',
              description: `Set Vercel variable ${args.key} on ${args.project} (project ${vid}) for ${environment}`,
              details: {
                host: 'vercel', action: 'set_env', tool: name,
                project: String(args.project), vercel_project: String(vid), targets: [environment],
                variables: [String(args.key)],
                values_digest: _deployCardValuesDigest([[args.key, args.value]]),
              },
              project: args.project,
              mcpSessionId,
              run: runVercelEnvSet,
            });
          }
          if (name === 'orbit_vercel_domains') {
            const result = await vercelDomains(vid);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          }
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }

      // ── Railway Deploy Tools ──────────────────────────────────
      if (name === 'orbit_railway_list_projects') {
        try {
          const result = await deployApi.railwayListProjects();
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return _mcpRailwayApiError(err);
        }
      }
      if (name === 'orbit_railway_get_envs') {
        const validationError = _validateRailwayIds(args, ['projectId', 'environmentId', 'serviceId']);
        if (validationError) return _mcpRailwayValidationError(validationError);
        const unmaskRefusal = _mcpUnmaskRefusal(name, args, options);
        if (unmaskRefusal) return unmaskRefusal;
        try {
          const result = await deployApi.railwayGetEnvs(args.projectId, args.environmentId, args.serviceId);
          return _mcpDeployEnvListReply(name, result, args, { provider: 'railway', target: `${args.projectId}/${args.environmentId}/${args.serviceId}`, mcpSessionId, effectiveProjectSlug, originContext, options });
        } catch (err) {
          return _mcpRailwayApiError(err);
        }
      }
      if (name === 'orbit_railway_set_env') {
        const idError = _validateRailwayIds(args, ['projectId', 'environmentId', 'serviceId']);
        if (idError) return _mcpRailwayValidationError(idError);
        const keyError = _validateRailwayEnvName(args.key);
        if (keyError) return _mcpRailwayValidationError(keyError);
        const valueError = _validateRailwayValue(args.value);
        if (valueError) return _mcpRailwayValidationError(valueError);
        const runRailwaySetEnv = () => deployApi.railwaySetEnv(args.projectId, args.environmentId, args.serviceId, args.key, args.value);
        return _runDeployEnvWrite({
          provider: 'railway', entries: [args], targets: [args.environmentId],
          loadExisting: () => deployApi.railwayGetEnvs(args.projectId, args.environmentId, args.serviceId),
          operation: 'railway_set_env',
          toolName: name,
          subject: 'Railway env change',
          description: `Set Railway variable ${args.key} on service ${args.serviceId} (environment ${args.environmentId}, project ${args.projectId})`,
          details: {
            host: 'railway', action: 'set_env', tool: name,
            railway_project: args.projectId, environment: args.environmentId, service: args.serviceId,
            variables: [args.key],
            values_digest: _deployCardValuesDigest([[args.key, args.value]]),
          },
          project: effectiveProjectSlug,
          mcpSessionId,
          run: runRailwaySetEnv,
        });
      }
      if (name === 'orbit_railway_sync_envs') {
        const idError = _validateRailwayIds(args, ['projectId', 'environmentId', 'serviceId']);
        if (idError) return _mcpRailwayValidationError(idError);
        const envMapError = _validateRailwayEnvMap(args.envMap);
        if (envMapError) return _mcpRailwayValidationError(envMapError);
        const entries = Object.entries(args.envMap);
        const names = _deployCardNames(entries.map(([key]) => key));
        const runRailwaySyncEnvs = () => deployApi.railwaySyncEnvs(args.projectId, args.environmentId, args.serviceId, args.envMap);
        return _runDeployEnvWrite({
          provider: 'railway', entries: entries.map(([key, value]) => ({ key, value })), targets: [args.environmentId],
          loadExisting: () => deployApi.railwayGetEnvs(args.projectId, args.environmentId, args.serviceId),
          operation: 'railway_sync_envs',
          toolName: name,
          subject: 'Railway env sync',
          description: `Set ${entries.length} Railway variable(s) on service ${args.serviceId} (environment ${args.environmentId}, project ${args.projectId}): ${names.text}`,
          details: {
            host: 'railway', action: 'sync_envs', tool: name,
            railway_project: args.projectId, environment: args.environmentId, service: args.serviceId,
            variable_count: entries.length,
            variables: names.shown,
            ...(names.more > 0 ? { more_variables: names.more } : {}),
            values_digest: _deployCardValuesDigest(entries),
          },
          project: effectiveProjectSlug,
          mcpSessionId,
          run: runRailwaySyncEnvs,
        });
      }
      if (name === 'orbit_railway_delete_env') {
        const idError = _validateRailwayIds(args, ['projectId', 'environmentId', 'serviceId']);
        if (idError) return _mcpRailwayValidationError(idError);
        const keyError = _validateRailwayEnvName(args.key);
        if (keyError) return _mcpRailwayValidationError(keyError);
        const runRailwayDeleteEnv = () => _serializeRailwayEnvWrite(args.projectId, args.environmentId, args.serviceId, async () => {
          try { return await deployApi.railwayDeleteEnv(args.projectId, args.environmentId, args.serviceId, args.key); }
          catch (error) { throw safeEnvWriteError(error); }
        });
        const card = await _requireDeployWriteApproval({
          operation: 'railway_delete_env',
          toolName: name,
          subject: 'Railway env deletion',
          description: `Delete Railway variable ${args.key} from service ${args.serviceId} (environment ${args.environmentId}, project ${args.projectId})`,
          details: {
            host: 'railway', action: 'delete_env', tool: name,
            railway_project: args.projectId, environment: args.environmentId, service: args.serviceId,
            variables: [args.key],
          },
          project: effectiveProjectSlug,
          mcpSessionId,
          run: runRailwayDeleteEnv,
        });
        if (card.response) return card.response;
        try {
          const result = await _deployWriteResult(card, runRailwayDeleteEnv);
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return _mcpRailwayApiError(err);
        }
      }
      if (name === 'orbit_railway_deploy') {
        let pid = args.projectId;
        let sid = args.serviceId;
        let eid = args.environmentId;
        // #8523 — names for the card, only when discovery already returned them.
        const discoveredNames = {};
        if (args.project) {
          // Lookup order: Orbit config → Railway API discovery
          const pc = config.projects?.[args.project];
          if (pc) {
            pid = pid || pc.railwayProjectId || pc.railway_project_id || pc.railway?.projectId || pc.railway?.project_id;
            sid = sid || pc.railwayServiceId || pc.railway_service_id || pc.railway?.serviceId || pc.railway?.service_id;
            eid = eid || pc.railwayEnvironmentId || pc.railway_environment_id || pc.railway?.environmentId || pc.railway?.environment_id;
          }
          // If projectId still missing, try Railway API discovery
          if (!pid) {
            try {
              const discovered = await resolveRailwayProjectBySlug(args.project);
              pid = discovered.id;
              if (discovered.name) discoveredNames.railway_project_name = discovered.name;
              // Auto-select environment/service when there's exactly one each
              if (!eid) {
                if (discovered.environments?.length === 1) {
                  eid = discovered.environments[0].id;
                  if (discovered.environments[0].name) discoveredNames.environment_name = discovered.environments[0].name;
                } else if (discovered.environments?.length > 1) {
                  return _mcpRailwayValidationError(
                    `Railway project '${args.project}' has multiple environments: ` +
                    `${discovered.environments.map(e => `${e.name} (${e.id})`).join(', ')}. Specify environmentId.`
                  );
                }
              }
              if (!sid) {
                if (discovered.services?.length === 1) {
                  sid = discovered.services[0].id;
                  if (discovered.services[0].name) discoveredNames.service_name = discovered.services[0].name;
                } else if (discovered.services?.length > 1) {
                  return _mcpRailwayValidationError(
                    `Railway project '${args.project}' has multiple services: ` +
                    `${discovered.services.map(s => `${s.name} (${s.id})`).join(', ')}. Specify serviceId.`
                  );
                }
              }
            } catch (err) {
              return _mcpRailwayApiError(err);
            }
          }
        }
        const idError = _validateRailwayIds({ projectId: pid, serviceId: sid, environmentId: eid }, ['projectId', 'serviceId', 'environmentId']);
        if (idError) return _mcpRailwayValidationError(args.project ? `${idError} Check railwayProjectId, railwayServiceId, and railwayEnvironmentId in project config.` : idError);
        const runRailwayDeploy = () => deployApi.railwayDeploy(pid, sid, eid);
        const serviceLabel = discoveredNames.service_name ? `${discoveredNames.service_name} (${sid})` : sid;
        const card = await _requireDeployWriteApproval({
          operation: 'railway_deploy',
          toolName: name,
          subject: 'Railway redeploy',
          description: `Redeploy Railway service ${serviceLabel}${args.project ? ` for ${args.project}` : ''} (environment ${eid}, project ${pid})`,
          details: {
            host: 'railway', action: 'redeploy', tool: name,
            project: args.project || null,
            railway_project: pid, environment: eid, service: sid,
            ...discoveredNames,
          },
          project: args.project || effectiveProjectSlug,
          mcpSessionId,
          run: runRailwayDeploy,
        });
        if (card.response) return card.response;
        try {
          const result = await _deployWriteResult(card, runRailwayDeploy);
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return _mcpRailwayApiError(err);
        }
      }
      if (name === 'orbit_railway_logs') {
        const validationError = _validateRailwayIds(args, ['projectId', 'serviceId', 'environmentId']);
        if (validationError) return _mcpRailwayValidationError(validationError);
        try {
          const result = await deployApi.railwayLogs(args.projectId, args.serviceId, Math.min(args.lines || 50, 200), args.environmentId);
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return _mcpRailwayApiError(err);
        }
      }
      if (name === 'orbit_railway_deployments') {
        const validationError = _validateRailwayIds(args, ['projectId', 'serviceId']);
        if (validationError) return _mcpRailwayValidationError(validationError);
        try {
          const result = await deployApi.railwayDeployments(args.projectId, args.serviceId);
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return _mcpRailwayApiError(err);
        }
      }

      // ── GitHub Tools ─────────���────────────────────────────────
      if (name === 'orbit_github_create_repo') {
        if (!args.name) return { content: [{ type: 'text', text: '"name" parameter is required.' }], isError: true };
        const repoNameError = validateGitHubRepoName(args.name);
        if (repoNameError) return { content: [{ type: 'text', text: JSON.stringify({ error: 'INVALID_REPO_NAME', message: repoNameError }, null, 2) }], isError: true };
        let ghToken;
        try { ghToken = getGitHubToken(); } catch {}
        if (!ghToken) return { content: [{ type: 'text', text: JSON.stringify({ error: 'GitHub not configured', hint: "No GitHub token configured. Add 'github' to Vault." }, null, 2) }], isError: true };
        const isInternalSession = sessions.get(mcpSessionId)?.isInternal === true;
        const runCreateRepo = () => githubCreateRepo(args.name, args.description, args.private !== false);
        let gate = null;
        if (!isInternalSession) {
          gate = await requireDestructiveOpApproval({
            operation: 'create_github_repo',
            description: `Create GitHub repository: ${args.name}`,
            details: { name: args.name, description: args.description || '', private: args.private !== false },
            source: { mcpSessionId, project: '(global)', callerName: 'orbit_github_create_repo' },
            onApproved: runCreateRepo,
          });
          if (gate.pending) return approvalPendingResponse(gate);
          const { approved, reason } = gate;
          if (!approved) {
            const messages = {
              rejected:                 'Repository creation rejected by user.',
              no_approval_ui_available: 'Repository creation requires approval but no Orbit dashboard is open. Open the dashboard and retry.',
              server_restart:           'Server restarted before approval could be received.',
              unknown_operation:        'Internal error: unknown operation type.',
            };
            const message = messages[reason] || `Repository creation not approved (reason: ${reason}).`;
            return { content: [{ type: 'text', text: JSON.stringify({ error: 'destructive_op_rejected', message, reason }, null, 2) }], isError: true };
          }
        } else {
          log(`[orbit_github_create_repo] internal-session bypass | name: ${args.name} | session: ${mcpSessionId}`);
        }
        try {
          const result = gate ? await approvedOperationResult(gate, runCreateRepo) : await runCreateRepo();
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          if (err instanceof GitHubTimeoutError) {
            return { content: [{ type: 'text', text: JSON.stringify({ error: true, code: 'TIMEOUT', message: err.message }, null, 2) }], isError: true };
          }
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }

      if (name === 'orbit_github_prs' || name === 'orbit_github_pr' ||
          name === 'orbit_github_issues' || name === 'orbit_github_issue_create' ||
          name === 'orbit_github_actions' || name === 'orbit_github_branches') {
        if (!args.project) return { content: [{ type: 'text', text: '"project" parameter is required.' }], isError: true };
        const proj = config.projects[args.project];
        if (!proj) return { content: [{ type: 'text', text: `Project '${args.project}' not found.` }], isError: true };
        const repo = proj.github_repo;
        if (!repo) return { content: [{ type: 'text', text: `Project '${args.project}' has no "github_repo" in config. Add it in format "owner/repo".` }], isError: true };
        // Check vault
        let ghToken;
        try { ghToken = getGitHubToken(proj); } catch {}
        if (!ghToken) return { content: [{ type: 'text', text: JSON.stringify({ error: 'GitHub not configured', hint: "No GitHub token configured. Add 'github' to Vault." }, null, 2) }], isError: true };
        try {
          if (name === 'orbit_github_prs') {
            const result = await githubPrs(repo, args.state || 'open');
            return { content: [{ type: 'text', text: JSON.stringify({ prs: result }, null, 2) }] };
          }
          if (name === 'orbit_github_pr') {
            if (!args.title || !args.head) return { content: [{ type: 'text', text: '"title" and "head" parameters are required.' }], isError: true };
            const result = await githubCreatePr(repo, args.title, args.body, args.head, args.base || 'main');
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          }
          if (name === 'orbit_github_issues') {
            const result = await githubIssues(repo, args.state || 'open');
            return { content: [{ type: 'text', text: JSON.stringify({ issues: result }, null, 2) }] };
          }
          if (name === 'orbit_github_issue_create') {
            if (!args.title) return { content: [{ type: 'text', text: '"title" parameter is required.' }], isError: true };
            const result = await githubCreateIssue(repo, args.title, args.body, args.labels);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          }
          if (name === 'orbit_github_actions') {
            const result = await githubActions(repo);
            return { content: [{ type: 'text', text: JSON.stringify({ runs: result }, null, 2) }] };
          }
          if (name === 'orbit_github_branches') {
            const result = await githubBranches(repo);
            return { content: [{ type: 'text', text: JSON.stringify({ branches: result }, null, 2) }] };
          }
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }

      // ── Sentry Error Monitoring Tools ──────────────────────────
      if (name === 'orbit_sentry_errors' || name === 'orbit_sentry_issues' || name === 'orbit_sentry_resolve') {
        if (!args.project) return { content: [{ type: 'text', text: '"project" parameter is required.' }], isError: true };
        const proj = config.projects[args.project];
        if (!proj) return { content: [{ type: 'text', text: `Project '${args.project}' not found.` }], isError: true };
        const sentryOrg = proj.sentry_org_slug;
        const sentryProj = proj.sentry_project_slug;
        if (!sentryOrg || !sentryProj) return { content: [{ type: 'text', text: `Project '${args.project}' needs "sentry_org_slug" and "sentry_project_slug" in config.` }], isError: true };
        // Check vault
        let tokenOk = false;
        try { tokenOk = !!(getSecret('sentry') || getSecret('SENTRY_TOKEN')); } catch {}
        if (!tokenOk) return { content: [{ type: 'text', text: JSON.stringify({ error: 'Sentry not configured', hint: 'Add sentry key to Orbit Vault (orbit vault set sentry)' }, null, 2) }], isError: true };
        try {
          if (name === 'orbit_sentry_errors') {
            const result = await sentryErrors(sentryOrg, sentryProj, args.hours || 24);
            return { content: [{ type: 'text', text: JSON.stringify({ errors: result }, null, 2) }] };
          }
          if (name === 'orbit_sentry_issues') {
            const result = await sentryIssues(sentryOrg, sentryProj, args.status || 'unresolved');
            return { content: [{ type: 'text', text: JSON.stringify({ issues: result }, null, 2) }] };
          }
          if (name === 'orbit_sentry_resolve') {
            if (!args.issue_id) return { content: [{ type: 'text', text: '"issue_id" parameter is required.' }], isError: true };
            const result = await sentryResolve(args.issue_id);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          }
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }

      // ── DanceOS Integration Tools (built-in MCP proxy — #2240) ──
      // executeDanceosTool routes orbit_danceos_commit_campaign_send through
      // Orbit's destructive-action confirmation surface; nothing here bypasses it.
      if (DANCEOS_TOOL_SPECS[name]) {
        const res = await executeDanceosTool(name, args || {}, { mcpSessionId });
        if (res.ok) {
          return { content: [{ type: 'text', text: JSON.stringify(res.result, null, 2) }] };
        }
        const errPayload = res.rejected
          ? { error: res.error, rejected: true, reason: res.reason }
          : { error: res.error };
        return { content: [{ type: 'text', text: JSON.stringify(errPayload, null, 2) }], isError: true };
      }

      // ── Neon Database Tools ──────────────────────────────────────
      if (name === 'orbit_neon_query') {
        if (!args.sql) return { content: [{ type: 'text', text: '"sql" parameter is required.' }], isError: true };
        try {
          const dbWriteClassification = classifyDbWriteSql(args.sql);
          const runNeonQuery = () => neonQuery(args.project || null, args.sql);
          let gate = null;
          if (dbWriteClassification === 'additive') {
            console.log('[db-write-gate] orbit_neon_query additive SQL; destructive approval skipped');
          } else {
            gate = await requireDestructiveOpApproval({
              operation: 'neon_query',
              description: 'Run Neon SQL query',
              details: {
                project: args.project || null,
                sql: args.sql,
              },
              source: {
                mcpSessionId,
                project: args.project || '(global)',
                callerName: 'orbit_neon_query',
              },
              onApproved: runNeonQuery,
            });
            if (gate.pending) return approvalPendingResponse(gate);
            const { approved, reason } = gate;

            if (!approved) {
              const messages = {
                rejected:                'Neon query rejected by user.',
                no_approval_ui_available: 'Neon query requires approval but no Orbit dashboard is open. Open the dashboard and retry.',
                server_restart:          'Server restarted before approval could be received.',
                unknown_operation:       'Internal error: unknown operation type.',
              };
              const message = messages[reason] || `Neon query not approved (reason: ${reason}).`;
              return {
                content: [{ type: 'text', text: JSON.stringify({ error: 'destructive_op_rejected', message, reason }, null, 2) }],
                isError: true,
              };
            }
          }
          const result = gate ? await approvedOperationResult(gate, runNeonQuery) : await runNeonQuery();
          if (result.error) return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: true };
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }
      if (name === 'orbit_neon_tables') {
        try {
          const result = await neonTables(args.project || null);
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }
      if (name === 'orbit_neon_schema') {
        try {
          const result = await neonSchema(args.project || null, args.table);
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }

      // ── Supabase Database Tools ───────────────────────────────────
      if (name === 'orbit_supabase_query') {
        if (!args.project) return { content: [{ type: 'text', text: '"project" parameter is required.' }], isError: true };
        if (!args.sql) return { content: [{ type: 'text', text: '"sql" parameter is required.' }], isError: true };
        try {
          const dbWriteClassification = classifyDbWriteSql(args.sql);
          const runSupabaseQuery = () => supabaseQuery(args.project, args.sql);
          let gate = null;
          if (dbWriteClassification === 'additive') {
            console.log('[db-write-gate] orbit_supabase_query additive SQL; destructive approval skipped');
          } else {
            gate = await requireDestructiveOpApproval({
              operation: 'supabase_query',
              description: 'Run Supabase SQL query',
              details: {
                project: args.project,
                sql: args.sql,
              },
              source: {
                mcpSessionId,
                project: args.project,
                callerName: 'orbit_supabase_query',
              },
              onApproved: runSupabaseQuery,
            });
            if (gate.pending) return approvalPendingResponse(gate);
            const { approved, reason } = gate;

            if (!approved) {
              const messages = {
                rejected:                 'Supabase query rejected by user.',
                no_approval_ui_available: 'Supabase query requires approval but no Orbit dashboard is open. Open the dashboard and retry.',
                server_restart:           'Server restarted before approval could be received.',
                unknown_operation:        'Internal error: unknown operation type.',
              };
              const message = messages[reason] || `Supabase query not approved (reason: ${reason}).`;
              return {
                content: [{ type: 'text', text: JSON.stringify({ error: 'destructive_op_rejected', message, reason }, null, 2) }],
                isError: true,
              };
            }
          }
          const result = gate ? await approvedOperationResult(gate, runSupabaseQuery) : await runSupabaseQuery();
          if (result.error) return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: true };
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }
      if (name === 'orbit_supabase_schema') {
        if (!args.project) return { content: [{ type: 'text', text: '"project" parameter is required.' }], isError: true };
        try {
          const result = await supabaseSchema(args.project);
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }
      if (name === 'orbit_supabase_storage') {
        if (!args.project) return { content: [{ type: 'text', text: '"project" parameter is required.' }], isError: true };
        try {
          const result = await supabaseStorage(args.project, args.bucket);
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }

      // ── Firestore Database Tools ───────────────────────────────────
      if (name === 'orbit_firestore_query') {
        if (!args.project) return { content: [{ type: 'text', text: '"project" parameter is required.' }], isError: true };
        if (!args.collection) return { content: [{ type: 'text', text: '"collection" parameter is required.' }], isError: true };
        try {
          const result = await firestoreQuery(args.project, args.collection, args.filters, args.orderBy, args.limit);
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }
      if (name === 'orbit_firestore_collections') {
        if (!args.project) return { content: [{ type: 'text', text: '"project" parameter is required.' }], isError: true };
        try {
          const result = await firestoreCollections(args.project);
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }
      if (name === 'orbit_firestore_schema') {
        if (!args.project) return { content: [{ type: 'text', text: '"project" parameter is required.' }], isError: true };
        if (!args.collection) return { content: [{ type: 'text', text: '"collection" parameter is required.' }], isError: true };
        try {
          const result = await firestoreSchema(args.project, args.collection);
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }

      // ── App Store + Play Store Status Tools (read-only) ────────
      if (name === 'orbit_appstore_status' || name === 'orbit_appstore_builds') {
        if (!args.project) return { content: [{ type: 'text', text: '"project" parameter is required.' }], isError: true };
        const proj = config.projects[args.project];
        if (!proj) return { content: [{ type: 'text', text: `Project '${args.project}' not found.` }], isError: true };
        try {
          if (name === 'orbit_appstore_status') {
            const result = await appstoreStatus(proj);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          }
          if (name === 'orbit_appstore_builds') {
            const result = await appstoreBuilds(proj, args.limit);
            return { content: [{ type: 'text', text: JSON.stringify({ builds: result }, null, 2) }] };
          }
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }
      if (name === 'orbit_playstore_status') {
        if (!args.project) return { content: [{ type: 'text', text: '"project" parameter is required.' }], isError: true };
        const proj = config.projects[args.project];
        if (!proj) return { content: [{ type: 'text', text: `Project '${args.project}' not found.` }], isError: true };
        try {
          const result = await playstoreStatus(proj);
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }

      if (
        name === 'discord_list_roles' ||
        name === 'discord_get_channel_permissions' ||
        name === 'discord_set_channel_permission' ||
        name === 'discord_sync_category'
      ) {
        try {
          const validationError = getDiscordDestructiveArgumentError(name, args);
          if (validationError) {
            const details = name === 'discord_set_channel_permission'
              ? { channel_id: args?.channel_id ?? null, role_id: args?.role_id ?? null, allow: args?.allow ?? null, deny: args?.deny ?? null }
              : { category_id: args?.category_id ?? null };
            log(`[destructive-op] ${name} rejected-invalid ${validationError.message} source=${originContext?.mcpSessionId || mcpSessionId} args=${JSON.stringify(details)}`);
            return {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  error: true,
                  code: validationError.code,
                  message: validationError.message,
                  operation: name,
                  terminal: true,
                }, null, 2),
              }],
              isError: true,
            };
          }

          const runDiscordWrite = () => (name === 'discord_set_channel_permission'
            ? discordSetChannelPermission(args.channel_id, args.role_id, { allow: args.allow, deny: args.deny })
            : discordSyncCategory(args.category_id));
          let gate = null;
          if (name === 'discord_set_channel_permission' || name === 'discord_sync_category') {
            const isInternalSession = sessions.get(mcpSessionId)?.isInternal === true;
            if (!isInternalSession) {
              const operation = name;
              gate = await requireDestructiveOpApproval({
                operation,
                description: name === 'discord_set_channel_permission'
                  ? `Set Discord role permission overwrite for channel ${args.channel_id}`
                  : `Sync Discord category permissions to child channels for category ${args.category_id}`,
                details: name === 'discord_set_channel_permission'
                  ? { channel_id: args.channel_id, role_id: args.role_id, allow: args.allow ?? null, deny: args.deny ?? null }
                  : { category_id: args.category_id },
                source: {
                  mcpSessionId: originContext?.mcpSessionId || mcpSessionId,
                  project: '(discord)',
                  callerName: name,
                  origin: originContext?.origin || 'local',
                  clientName: originContext?.clientName || null,
                  sourceIp: originContext?.sourceIp || null,
                  tunneled: originContext?.tunneled === true,
                },
                onApproved: runDiscordWrite,
              });
              if (gate.pending) return approvalPendingResponse(gate);
              const { approved, reason } = gate;
              if (!approved) {
                const messages = {
                  rejected:                 'Discord permission change rejected by user.',
                  no_approval_ui_available: 'Discord permission change requires approval but no Orbit dashboard is open. Open the dashboard and retry.',
                  server_restart:           'Server restarted before approval could be received.',
                  unknown_operation:        'Internal error: unknown Discord permission operation type.',
                };
                const message = messages[reason] || `Discord permission change not approved (reason: ${reason}).`;
                return { content: [{ type: 'text', text: JSON.stringify({ error: 'destructive_op_rejected', message, reason }, null, 2) }], isError: true };
              }
            } else {
              log(`[${name}] internal-session bypass | session: ${mcpSessionId}`);
            }
          }

          let result;
          if (name === 'discord_list_roles') result = await discordListRoles(args.guild_id);
          if (name === 'discord_get_channel_permissions') result = await discordGetChannelPermissions(args.channel_id);
          if (name === 'discord_set_channel_permission' || name === 'discord_sync_category') {
            result = gate ? await approvedOperationResult(gate, runDiscordWrite) : await runDiscordWrite();
          }
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return {
            content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: err.code || 'DISCORD_ERROR', message: err.message }, null, 2) }],
            isError: true,
          };
        }
      }

      // ── Slack + Discord Notification Tools ──────────────────────
      if (name === 'orbit_slack_notify' || name === 'orbit_slack_deploy_notify' || name === 'orbit_discord_notify') {
        if (!args.project) return { content: [{ type: 'text', text: '"project" parameter is required.' }], isError: true };
        const proj = config.projects[args.project];
        if (!proj) return { content: [{ type: 'text', text: `Project '${args.project}' not found.` }], isError: true };
        try {
          const notifyModule = (notifyFns.slackNotify && notifyFns.slackDeployNotify && notifyFns.discordNotify)
            ? notifyFns
            : await import('./notify.js');
          const { slackNotify, slackDeployNotify, discordNotify } = notifyModule;
          if (name === 'orbit_slack_notify') {
            if (!args.message) return { content: [{ type: 'text', text: '"message" parameter is required.' }], isError: true };
            const result = await slackNotify(args.channel, args.message);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          }
          if (name === 'orbit_slack_deploy_notify') {
            const vercelId = proj.vercelProjectId || proj.vercel_project_id || proj.vercel?.projectId || proj.vercel?.project_id;
            const railwayId = proj.railwayProjectId || proj.railway_project_id || proj.railway?.projectId || proj.railway?.project_id;
            const railwaySvc = proj.railwayServiceId || proj.railway_service_id || proj.railway?.serviceId || proj.railway?.service_id;
            let deployInfo;
            if (vercelId) {
              deployInfo = await deployApi.vercelStatus(vercelId);
            } else if (railwayId && railwaySvc) {
              deployInfo = await deployApi.railwayStatus(railwayId, railwaySvc);
            } else {
              return { content: [{ type: 'text', text: JSON.stringify({ error: true, code: 'NOT_CONFIGURED', message: `Project '${args.project}' has no "vercel_project_id" or "railway_project_id"+"railway_service_id" in config.` }, null, 2) }], isError: true };
            }
            if (deployInfo.error) return { content: [{ type: 'text', text: JSON.stringify(deployInfo, null, 2) }], isError: true };
            const result = await slackDeployNotify(args.project, args.channel, deployInfo);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          }
          if (name === 'orbit_discord_notify') {
            if (!args.message) return { content: [{ type: 'text', text: '"message" parameter is required.' }], isError: true };
            const result = await discordNotify(args.project, args.message);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
          }
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify(err.error ? err : { error: true, code: 'API_ERROR', message: err.message }, null, 2) }], isError: true };
        }
      }

      // ── orbit_write_file ──
      if (name === 'orbit_write_file') {
        if (!args.path) return { content: [{ type: 'text', text: '"path" parameter is required.' }], isError: true };
        if (typeof args.content !== 'string') return { content: [{ type: 'text', text: '"content" parameter is required and must be a string.' }], isError: true };
        const reportedPath = args.path;

        // 10MB limit
        const MAX_BYTES = 10 * 1024 * 1024;
        if (Buffer.byteLength(args.content, 'utf8') > MAX_BYTES) {
          return { content: [{ type: 'text', text: 'Content exceeds 10MB size limit.' }], isError: true };
        }

        // 1. Resolve to canonical absolute path
        const resolved = resolve(resolveProjectPath(args.path));

        // 2. Check allowed write roots: registered project paths + the canonical global context directory
        // #7611 — shared with orbit_delete_file and the symlink re-check below;
        // read-side widening (workspace parent, Settings extra folders) is
        // deliberately absent here.
        const writeRoots = mcpWriteAllowedRoots();
        if (workingSessionWorkspaceRoot) {
          writeRoots.push({ path: workingSessionWorkspaceRoot, kind: 'working-session' });
        }
        let isExternalArtifact = false;
        if (!isPathAllowedByRoots(resolved, writeRoots)) {
          // An operator-selected destination outside every Git repository is a
          // real unversioned artifact, not a fallback for a blocked project
          // write. Project-agent credentials remain repository-scoped.
          isExternalArtifact = authorization?.authority === 'operator' && !containingGitRoot(resolved);
        }
        if (!isPathAllowedByRoots(resolved, writeRoots) && !isExternalArtifact) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'Access denied. orbit_write_file can only write to registered project directories or the canonical global context directory.', path: resolved, allowedRoots: allowedRootPaths(writeRoots) }, null, 2) }], isError: true };
        }
        const buildOnlyWriteProject = buildOnlyProjectForPath(resolved);
        if (buildOnlyWriteProject) return buildOnlyToolError(buildOnlyWriteProject);

        // 3. Additional path safety: no .., null bytes, NTFS ADS, UNC
        if (resolved.includes('\0')) return { content: [{ type: 'text', text: 'Path contains null bytes.' }], isError: true };
        if (/::/.test(resolved)) return { content: [{ type: 'text', text: 'NTFS alternate data streams not allowed.' }], isError: true };
        if (/^\\\\/.test(resolved)) return { content: [{ type: 'text', text: 'UNC paths not allowed.' }], isError: true };
        if (resolved.split(/[/\\]/).includes('..')) return { content: [{ type: 'text', text: 'Path traversal (..) not allowed after resolve.' }], isError: true };

        const existsBeforeWrite = existsSync(resolved);
        let existingSize = null;
        if (existsBeforeWrite) {
          try {
            existingSize = statSync(resolved).size;
          } catch (err) {
            return { content: [{ type: 'text', text: JSON.stringify({ error: `Unable to read existing file size: ${err.message}`, path: resolved }, null, 2) }], isError: true };
          }
          if (existingSize > 5 * 1024 && args.force !== true) {
            const sizeKb = ((existingSize / 1024).toFixed(1)).replace(/\.0$/, '');
            return {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  status: 'requires_confirmation',
                  data: {
                    message: `This will overwrite ${basename(resolved)} (${sizeKb}KB). The existing content will be permanently replaced. Use orbit_edit_file to make partial changes instead. Confirm to proceed with full overwrite.`,
                    action_id: 'orbit_write_file_confirm',
                  },
                }, null, 2),
              }],
            };
          }
        }

        const protectedForceWriteBasenames = new Set(['.env', '.env.local', '.env.production', 'claude.md', 'completion_log.md', 'agents.md']);
        const resolvedBasename = basename(resolved).toLowerCase();
        if ((resolvedBasename.includes('.env') || protectedForceWriteBasenames.has(resolvedBasename)) && args.force !== true) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: `orbit_write_file blocked — '${basename(resolved)}' is a protected file. Use orbit_str_replace for targeted edits, or pass force=true to overwrite intentionally.`, path: resolved }, null, 2) }], isError: true };
        }

        // 4. Blocked files
        const blockedPaths = [
          resolve(join(orbitDir, 'vault.json')),
          resolve(join(orbitDir, 'queue.db')),
          resolve(join(orbitDir, 'config.json')),
          resolve(join(orbitDir, 'orbit.pid')),
          resolve(join(orbitDir, 'wake.flag')),
        ];
        const normResolved = resolved.replace(/\\/g, '/').toLowerCase();
        if (blockedPaths.some(bp => bp.replace(/\\/g, '/').toLowerCase() === normResolved)) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'This file is protected and cannot be written by orbit_write_file.', path: resolved }, null, 2) }], isError: true };
        }
        if (basename(resolved).toLowerCase().endsWith('.pid')) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: '.pid files are protected.', path: resolved }, null, 2) }], isError: true };
        }
        // Hard-block append-only protected files — use orbit_append_context instead
        const PROTECTED_OVERWRITE_BASENAMES = ['roadmap.md', 'backlog.md', 'business-model.md', 'plugin-ecosystem.md'];
        if (PROTECTED_OVERWRITE_BASENAMES.includes(basename(resolved).toLowerCase())) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: `${basename(resolved)} is a protected file and cannot be overwritten. Use orbit_append_context to append content, or ask the user to update it manually.`, path: resolved }, null, 2) }], isError: true };
        }

        // 5. Determine if this is a global write (bypasses gate) or a project write (requires approval)
        const globalRoot = resolve(join(orbitDir, 'global')).replace(/\\/g, '/').toLowerCase();
        const isGlobalWrite = normResolved === globalRoot || normResolved.startsWith(globalRoot + '/');

        let directWriteProject = isExternalArtifact ? 'external' : 'global';
        if (!isGlobalWrite && !isExternalArtifact) {
          // Find which project this path belongs to
          let projectSlugForWrite = null;
          let projectRootForWrite = null;
          if (workingSessionGate.session && isPathInsideWorkspace(resolved, workingSessionGate.session.worktreePath)) {
            projectSlugForWrite = workingSessionGate.session.projectSlug;
            projectRootForWrite = workingSessionGate.session.worktreePath;
          }
          for (const [slug, proj] of Object.entries(config.projects)) {
            if (projectSlugForWrite) break;
            if (proj.path) {
              const projRoot = resolve(proj.path).replace(/\\/g, '/').toLowerCase();
              if (normResolved === projRoot || normResolved.startsWith(projRoot + '/')) {
                projectSlugForWrite = slug;
                projectRootForWrite = resolve(proj.path);
                break;
              }
            }
          }
          if (!projectSlugForWrite) {
            return { content: [{ type: 'text', text: JSON.stringify({ error: 'Could not resolve path to a registered project. Cannot stage for approval.' }, null, 2) }], isError: true };
          }
          // #8573 — a caller bound to one project does not write another
          // project's files directly: project agents are refused, working
          // sessions have the write staged for operator approval.
          const crossScope = crossProjectWriteDecision({
            authorization,
            workingSessionProject: workingSessionGate.session?.projectSlug || null,
            targetProject: projectSlugForWrite,
          });
          if (crossScope?.action === 'refuse') {
            return { content: [{ type: 'text', text: JSON.stringify({ ...crossScope.body, path: resolved }, null, 2) }], isError: true };
          }
          const stageCrossProjectWrite = crossScope?.action === 'stage';

          const bytes = Buffer.byteLength(args.content, 'utf8');
          log(`[write:mcp:write_file] project=${projectSlugForWrite} path=${resolved} bytes=${bytes} caller=${mcpSessionId}`);
          if (!stageCrossProjectWrite && (workingSessionWorkspaceRoot || !isProtectedSourcePath(resolved, projectRootForWrite))) {
            directWriteProject = projectSlugForWrite;
          } else {

          // Stage for approval: store write params in queue metadata
          let beforeSize = null;
          try { beforeSize = existsSync(resolved) ? statSync(resolved).size : null; } catch { /* ignore */ }
          const contentPreview = args.content.slice(0, 500);
          const meta = {
            type: 'file_write',
            path: resolved,
            content: args.content,
            createDirectories: args.createDirectories || false,
            beforeSize,
            afterSize: bytes,
          };
          const queueContent = `FILE WRITE: ${basename(resolved)}\n\nPath: ${resolved}\nBefore: ${beforeSize !== null ? `${beforeSize} bytes` : '(new file)'} → After: ${bytes} bytes\n\nPreview (first 500 chars):\n${contentPreview}${args.content.length > 500 ? '\n...(truncated)' : ''}`;
          const rowId = queueEnqueue(projectSlugForWrite, queueContent, meta, 'pending_approval');
          _kickOffMemtracePreflight(rowId, projectSlugForWrite, queueContent);
          log(`[orbit_write_file] staged for approval | path: ${resolved} | queue_id: ${rowId} | session: ${mcpSessionId}${stageCrossProjectWrite ? ` | cross-project from ${crossScope.boundProject}` : ''}`);
          return {
            content: [{ type: 'text', text: JSON.stringify({
              staged: true, status: 'pending_approval', id: rowId, project: projectSlugForWrite,
              message: stageCrossProjectWrite
                ? `This working session belongs to ${crossScope.boundProject}, so a write into ${projectSlugForWrite} needs approval. Staged — ID: ${rowId}. Review and approve in the Queue tab.`
                : `Write staged — ID: ${rowId}. Review and approve in the Queue tab.`,
              ...(stageCrossProjectWrite ? { reason: 'cross_project_write', working_session_project: crossScope.boundProject } : {}),
              path: resolved, bytes,
            }, null, 2) }],
          };
          }
        }

        // Markdown and other report/documentation artifacts publish through
        // the existing detached canonical-tracked funnel. They do not need a
        // runtime dependency tree merely to author text, and the canonical
        // working tree is never opened for the mutation.
        if (!workingSessionWorkspaceRoot
            && directWriteProject !== 'global'
            && directWriteProject !== 'external'
            && isMcpDocumentationPath(resolved)) {
          const canonicalProject = config.projects[directWriteProject];
          const relativePath = relative(canonicalProject.path, resolved).replace(/\\/g, '/');
          const publication = await enqueueCanonicalTrackedChange({
            batchKey: `mcp-write-file:${directWriteProject}:${relativePath}`,
            tag: 'orbit_write_file',
            projectSlug: directWriteProject,
            projectRoot: canonicalProject.path,
            project: canonicalProject,
            paths: [relativePath],
            message: `MCP: publish ${relativePath}`,
            runGit: runGitInWorker,
            log,
            mutate: (worktreePath) => {
              const targetPath = join(worktreePath, ...relativePath.split('/'));
              mkdirSync(dirname(targetPath), { recursive: true });
              if (existsSync(targetPath) && readFileSync(targetPath, 'utf8') === args.content) return { changed: false };
              writeFileSync(targetPath, args.content, 'utf8');
              return { changed: true };
            },
          });
          if (publication?.ok !== true) {
            return { content: [{ type: 'text', text: JSON.stringify({
              error: 'documentation_publication_failed',
              reason: publication?.reason || 'unknown',
              retryable: publication?.retryable === true,
              path: resolved,
            }, null, 2) }], isError: true };
          }
          return { content: [{ type: 'text', text: JSON.stringify({
            path: resolved,
            written: true,
            versioning: 'published',
            commit: publication.commit || null,
            published_to: publication.publishedTo || null,
          }, null, 2) }] };
        }

        // Non-protected writes proceed immediately.
        // 6. Create parent directories if requested
        const parentDir = dirname(resolved);
        if (!existsSync(parentDir)) {
          if (!args.createDirectories) {
            return { content: [{ type: 'text', text: JSON.stringify({ error: 'Parent directory does not exist. Set createDirectories: true to create it.', path: resolved }, null, 2) }], isError: true };
          }
          // Count how many levels need creating (max 3)
          let checkDir = parentDir;
          let levelsNeeded = 0;
          while (!existsSync(checkDir)) {
            levelsNeeded++;
            const parent = dirname(checkDir);
            if (parent === checkDir) break; // filesystem root
            checkDir = parent;
          }
          if (levelsNeeded > 3) {
            return { content: [{ type: 'text', text: JSON.stringify({ error: `Would need to create ${levelsNeeded} directory levels (max 3).`, path: resolved }, null, 2) }], isError: true };
          }
          mkdirSync(parentDir, { recursive: true });
        }

        // 7. Atomic write: temp file in same directory, then rename
        const created = !existsBeforeWrite;
        const tmpName = `.orbit-tmp-${randomUUID()}`;
        const tmpPath = join(parentDir, tmpName);
        const bytes = Buffer.byteLength(args.content, 'utf8');
        log(`[write:mcp:write_file] project=${directWriteProject} path=${resolved} bytes=${bytes} caller=${mcpSessionId}`);
        try {
          writeFileSync(tmpPath, args.content, 'utf8');
          renameSync(tmpPath, resolved);
          if (config.projects?.[directWriteProject]) {
            syncProjectCoreContextToDefaults(config.projects[directWriteProject], resolved, args.content, { logger: log });
          }
        } catch (err) {
          // Clean up temp file on failure
          try { unlinkSync(tmpPath); } catch {}
          return { content: [{ type: 'text', text: `Write failed: ${err.message}` }], isError: true };
        }

        // 8. Audit log
        if (!created) {
          const sizeKb = ((existingSize / 1024).toFixed(1)).replace(/\.0$/, '');
          log(`[write-file] WARNING: overwrote existing file ${resolved} (${sizeKb}KB)`);
        }
        log(`[orbit_write_file] ${new Date().toISOString()} | path: ${resolved} | bytes: ${bytes} | created: ${created} | session: ${mcpSessionId}`);

        return { content: [{ type: 'text', text: JSON.stringify({
          path: reportedPath,
          written: true,
          bytes,
          created,
          ...(isExternalArtifact ? {
            versioning: 'unversioned',
            reason: 'selected_destination_outside_git',
          } : {}),
        }, null, 2) }] };
      }

      // ── orbit_delete_file ──
      if (name === 'orbit_delete_file') {
        if (!args.path) return { content: [{ type: 'text', text: '"path" parameter is required.' }], isError: true };

        // 1. Resolve to canonical absolute path
        const resolved = resolve(args.path);

        // 2. Check allowed roots (same as write) — #7611: one shared helper
        const deleteRoots = mcpWriteAllowedRoots();
        if (!isPathAllowedByRoots(resolved, deleteRoots)) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'Access denied. orbit_delete_file can only delete files within registered project directories or the canonical global context directory.', path: resolved, allowedRoots: allowedRootPaths(deleteRoots) }, null, 2) }], isError: true };
        }
        const buildOnlyDeleteProject = buildOnlyProjectForPath(resolved);
        if (buildOnlyDeleteProject) return buildOnlyToolError(buildOnlyDeleteProject);

        // 3. Path safety
        if (resolved.includes('\0')) return { content: [{ type: 'text', text: 'Path contains null bytes.' }], isError: true };
        if (/::/.test(resolved)) return { content: [{ type: 'text', text: 'NTFS alternate data streams not allowed.' }], isError: true };
        if (/^\\\\/.test(resolved)) return { content: [{ type: 'text', text: 'UNC paths not allowed.' }], isError: true };
        if (resolved.split(/[/\\]/).includes('..')) return { content: [{ type: 'text', text: 'Path traversal (..) not allowed after resolve.' }], isError: true };

        // 4. Protected files — never delete
        const protectedPaths = [
          resolve(join(orbitDir, 'vault.json')),
          resolve(join(orbitDir, 'queue.db')),
          resolve(join(orbitDir, 'config.json')),
        ];
        const normDelResolved = resolved.replace(/\\/g, '/').toLowerCase();
        if (protectedPaths.some(bp => bp.replace(/\\/g, '/').toLowerCase() === normDelResolved)) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'This file is protected and cannot be deleted.', path: resolved }, null, 2) }], isError: true };
        }
        const protectedNames = ['completion_log.md', 'claude.md', '.gitignore', 'package.json', 'cargo.toml', 'go.mod'];
        if (protectedNames.includes(basename(resolved).toLowerCase())) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: `${basename(resolved)} is a protected file and cannot be deleted.`, path: resolved }, null, 2) }], isError: true };
        }

        // 5. File existence check; the shared root check above already
        // canonicalized and validated any symlink/junction target.
        let fileSize = null;
        let fileLastModified = null;
        try {
          const st = lstatSync(resolved);
          // Must be a file, not a directory
          if (st.isDirectory()) {
            return { content: [{ type: 'text', text: JSON.stringify({ error: 'Path is a directory. orbit_delete_file only deletes files.', path: resolved }, null, 2) }], isError: true };
          }
          fileSize = st.size;
          fileLastModified = st.mtime.toISOString();
        } catch (err) {
          if (err.code === 'ENOENT') return { content: [{ type: 'text', text: JSON.stringify({ error: 'File not found.', path: resolved }, null, 2) }], isError: true };
          return { content: [{ type: 'text', text: `Delete failed: ${err.message}` }], isError: true };
        }

        // 6. Resolve project scope (used for logging context)
        let projectSlugForDelete = null;
        for (const [slug, proj] of Object.entries(config.projects)) {
          if (proj.path) {
            const projRoot = resolve(proj.path).replace(/\\/g, '/').toLowerCase();
            if (normDelResolved === projRoot || normDelResolved.startsWith(projRoot + '/')) {
              projectSlugForDelete = slug;
              break;
            }
          }
        }

        // #8573 — a project-agent credential deletes only in its own project.
        if (projectSlugForDelete) {
          const deleteScope = crossProjectWriteDecision({ authorization, targetProject: projectSlugForDelete });
          if (deleteScope?.action === 'refuse') {
            return { content: [{ type: 'text', text: JSON.stringify({ ...deleteScope.body, path: resolved }, null, 2) }], isError: true };
          }
        }

        // 7. Internal auth bypass — sessions initialized with the internal server token
        // (e.g. Orbit's own Electron process) skip the approval gate entirely.
        // NOTE: localhost alone is NOT sufficient — any local process could call this.
        const isInternalSession = sessions.get(mcpSessionId)?.isInternal === true;
        const runDelete = () => unlinkSync(resolved);
        let gate = null;

        if (!isInternalSession) {
          // 7a. Run approval gate (SSE popup to dashboard user)
          gate = await requireDestructiveOpApproval({
            operation: 'delete_file',
            description: `Delete file: ${basename(resolved)}`,
            details: {
              path: resolved,
              size: fileSize,
              lastModified: fileLastModified,
              projectScope: projectSlugForDelete,
            },
            source: {
              mcpSessionId,
              project: projectSlugForDelete || '(global)',
              callerName: 'orbit_delete_file',
            },
            onApproved: runDelete,
          });

          if (gate.pending) return approvalPendingResponse(gate);
          const { approved, reason } = gate;
          if (!approved) {
            const messages = {
              rejected:                'Delete rejected by user.',
              no_approval_ui_available: 'Delete requires approval but no Orbit dashboard is open. Open the dashboard and retry.',
              server_restart:          'Server restarted before approval could be received.',
              unknown_operation:       'Internal error: unknown operation type.',
            };
            const message = messages[reason] || `Delete not approved (reason: ${reason}).`;
            return {
              content: [{ type: 'text', text: JSON.stringify({ error: 'destructive_op_rejected', message, reason, path: resolved }, null, 2) }],
              isError: true,
            };
          }
        } else {
          log(`[orbit_delete_file] internal-session bypass | path: ${resolved} | session: ${mcpSessionId}`);
        }

        // 8. Execute delete (approved or internal bypass)
        try { if (gate) await approvedOperationResult(gate, runDelete); else runDelete(); } catch (err) {
          return { content: [{ type: 'text', text: `Delete failed: ${err.message}` }], isError: true };
        }
        log(`[orbit_delete_file] ${new Date().toISOString()} | path: ${resolved} | session: ${mcpSessionId} | approved=${!isInternalSession} auto_approved=false`);
        return { content: [{ type: 'text', text: JSON.stringify({ deleted: true, path: resolved }, null, 2) }] };
      }

      // ── orbit_open_url ──
      if (name === 'orbit_open_url') {
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        if (!args.url) return { content: [{ type: 'text', text: '"url" parameter is required.' }], isError: true };
        if (!/^https?:\/\//i.test(args.url)) return { content: [{ type: 'text', text: 'URL must include protocol (https:// or http://).' }], isError: true };
        uiActionQueue.push({ type: 'OPEN_URL', project: args.project, url: args.url });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, url: args.url, project: args.project }, null, 2) }] };
      }

      // ── orbit_read_file ──
      // #7611 — the allowed-root rule, image content blocks, the 5 MB image cap
      // and the resize path all live in ./mcp-workspace-roots.js so this handler
      // and orbit_list_files cannot drift apart.
      if (name === 'orbit_read_file') {
        return readWorkspaceFile({
          path: resolveProjectPath(args.path),
          encoding: args.encoding,
          startLine: args.startLine,
          endLine: args.endLine,
          maxDimension: args.max_dimension,
          roots: [...mcpReadAllowedRoots(), ...(workingSessionWorkspaceRoot ? [{ path: workingSessionWorkspaceRoot, kind: 'working-session' }] : [])],
        });
      }

      // ── orbit_list_files ──
      // #7611 — same shared rule, and the page bounds itself under the transport
      // backstop instead of being cut off by it.
      if (name === 'orbit_list_files') {
        return listWorkspaceDirectory({
          path: resolveProjectPath(args.path),
          depth: args.depth,
          cursor: args.cursor,
          limit: args.limit,
          roots: mcpReadAllowedRoots(),
        });
      }

      // ── orbit_decompose ──
      if (name === 'orbit_decompose') {
        const task = args.task;
        if (!task) return { content: [{ type: 'text', text: '"task" parameter is required.' }], isError: true };
        const { project, error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        if (!project.path) return { content: [{ type: 'text', text: `Project '${args.project}' has no path configured.` }], isError: true };

        const maxSubtasks = Math.min(Math.max(Math.floor(args.max_subtasks || 5), 1), 8);

        // Follow-up call: the agent hands its plan back and it is stored exactly
        // where the model-produced plan used to be (coordinator row -> Gate 1).
        if (args.subtasks !== undefined || args.job_id !== undefined) {
          return submitAgentDecomposition({ args, project, maxSubtasks, deps: { getCoordinator, finalizeDecomposingCoordinator, loadConfig, broadcast: broadcastDeployEvent, log: logCoordinator } });
        }

        // 1. Get git HEAD synchronously so we have it before returning the job_id.
        let baseCommit;
        {
          const _hr = await spawnAgent({
            cmd: 'git', args: ['rev-parse', 'HEAD'], cwd: project.path, projectRoot: project.path,
            timeoutMs: 10000, label: `git-rev-parse:${args.project}`,
          }).catch((err) => ({ code: -1, stderr: err?.message || '' }));
          if (_hr.code !== 0) {
            return { content: [{ type: 'text', text: `Git error: could not get HEAD for project '${args.project}'. Command: git rev-parse HEAD — exit ${_hr.code}` }], isError: true };
          }
          baseCommit = _hr.stdout.trim();
        }

        // 2. Create coordinator row immediately in 'decomposing' state so we can
        //    return a job_id to the MCP client without waiting for the CLI.
        let decomposingCoordId;
        try {
          decomposingCoordId = createDecomposingCoordinator({
            project: args.project,
            title: task.slice(0, 80).trim(),
            base_commit: baseCommit,
          });
        } catch (dbErr) {
          return { content: [{ type: 'text', text: `Database error creating coordinator: ${dbErr.message}` }], isError: true };
        }

        // Broadcast decompose-started so the dashboard shows immediate feedback.
        broadcastDeployEvent({ type: 'decompose-started', project: args.project, title: task.slice(0, 80).trim() });
        logCoordinator(`[decompose] coordinator=${decomposingCoordId} START project=${args.project} taskLen=${task.length} mode=agent-plan`);

        // 3. Orbit makes no model call. The calling agent is already a model:
        //    return the raw material a decomposer needs and let the agent submit
        //    its plan by calling orbit_decompose again with job_id + subtasks.
        let claudeMdContent = '';
        try {
          const claudeMdPath = join(project.path, 'CLAUDE.md');
          const stat = statSync(claudeMdPath);
          if (stat.size < 10000) claudeMdContent = (await readFile(claudeMdPath, 'utf8')).trim();
        } catch { /* missing or too large — skip */ }

        const advisorEnabled = resolveCoordinatorAdvisorConfig(loadConfig()).enabled;
        return { content: [{ type: 'text', text: JSON.stringify({
          job_id: decomposingCoordId,
          status: 'decomposing',
          message: `Coordinator #${decomposingCoordId} created. Orbit does not decompose the task itself: write the plan using decompose_input, then call orbit_decompose again with the same task and project plus job_id=${decomposingCoordId}, shared_context and subtasks to submit it for Gate 1 review.`,
          decompose_input: {
            task,
            max_subtasks: maxSubtasks,
            project_rules: claudeMdContent || null,
            rules: [
              `Break the task into at most ${maxSubtasks} parallel subtasks suitable for separate git worktrees.`,
              'Each subtask must be independently executable in its own worktree.',
              'Group subtasks into phases (positive integers starting at 1): same phase runs in parallel, higher phases wait for lower ones. Phase 1 subtasks must not depend on any other subtask.',
              'Each subtask needs a clear, specific title and a detailed prompt that a Claude Code session can execute.',
              'Include shared_context: anything all subtasks need (architecture notes, conventions).',
              'files_touched: every file the subtask will create, edit, or delete (relative paths); [] for read-only subtasks; list the most likely files if unknown.',
              'depends_on: 0-based indices into this same subtasks array that must complete first; [] if none.',
              'complexity: "low" (routine/single-file), "medium" (multi-file feature needing review) or "high" (architectural, security-critical, wide blast radius). When unsure choose "high".',
              'Omit "model" unless a subtask genuinely demands a specific model; complexity routes the model automatically.',
            ],
            submit_schema: {
              job_id: decomposingCoordId,
              shared_context: 'string — context all subtasks need',
              subtasks: [{
                title: 'string — short descriptive title (15-80 chars)',
                prompt: 'string — full detailed prompt for Claude Code (80+ chars)',
                phase: 1,
                files_touched: ['src/example.js'],
                depends_on: [],
                complexity: 'high',
              }],
            },
            instruction: 'Decompose task into subtasks following rules, then submit them with the submit_schema shape.',
          },
          advisor_review_input: advisorEnabled ? buildAdvisorReviewInput(maxSubtasks) : null,
        }, null, 2) }] };
      }

      // ── orbit_run_script ──
      if (name === 'orbit_run_script') {
        const scriptName = args.script_name;
        if (!scriptName) return { content: [{ type: 'text', text: '"script_name" parameter is required.' }], isError: true };
        if (args.vaultEnv && authorization?.authority !== 'operator') {
          return authorityRefusal(name, authorization, options, originContext);
        }

        let slug = args.project;
        if (!slug) slug = Object.keys(config.projects)[0];
        const { project, error } = resolveProject(slug);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        if (!project.path) return { content: [{ type: 'text', text: `Project '${slug}' has no path configured.` }], isError: true };

        try {
          const entry = _qaRegistry.get(scriptName);
          const scope = entry?.scope === 'universal' ? 'universal' : 'project';
          const resolvedVaultEnv = resolveVaultEnv(args.vaultEnv, { getSecret, projectSlug: slug });
          if (resolvedVaultEnv.error) {
            return { content: [{ type: 'text', text: JSON.stringify({ error: resolvedVaultEnv.error }, null, 2) }], isError: true };
          }
          refreshVaultRedactionCache(loadVault, { force: true });
          const result = await runQaScript(scriptName, project.path, { scope, env: resolvedVaultEnv.env });
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Script execution failed: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_get_presence_checks ──
      if (name === 'orbit_get_presence_checks') {
        const { error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        try {
          let raw = '';
          try { raw = await readFile(presenceChecksPath, 'utf8'); } catch { /* file may not exist */ }
          const lines = raw.split('\n').filter(l => l.trim());
          const entries = [];
          for (const line of lines) {
            try { entries.push(JSON.parse(line)); } catch { /* skip invalid */ }
          }
          const filtered = entries
            .filter(e => e.project === args.project && (args.prompt_number == null || String(e.promptNumber) === String(args.prompt_number)))
            .reverse()
            .slice(0, 20);
          return { content: [{ type: 'text', text: JSON.stringify(filtered, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Error reading presence checks: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_get_semantic_diffs ──
      if (name === 'orbit_get_semantic_diffs') {
        const { error } = resolveProject(args.project);
        if (error) return { content: [{ type: 'text', text: error }], isError: true };
        try {
          let raw = '';
          try { raw = await readFile(semanticDiffsPath, 'utf8'); } catch { /* file may not exist */ }
          const lines = raw.split('\n').filter(l => l.trim());
          const entries = [];
          for (const line of lines) {
            try { entries.push(JSON.parse(line)); } catch { /* skip invalid */ }
          }
          const filtered = entries
            .filter(e => e.project === args.project && (args.prompt_number == null || String(e.promptNumber) === String(args.prompt_number)))
            .reverse()
            .slice(0, 20);
          return { content: [{ type: 'text', text: JSON.stringify(filtered, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Error reading semantic diffs: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_list_captures ──
      if (name === 'orbit_list_captures') {
        try {
          const result = listCaptures({
            tag:    args.tag    || undefined,
            source: args.source || undefined,
            limit:  args.limit  != null ? Number(args.limit)  : 50,
            offset: args.offset != null ? Number(args.offset) : 0,
            sort:   ['asc', 'desc'].includes(args.sort) ? args.sort : 'desc',
          });
          const cfg = loadConfig();
          const tunnelBase = cfg.tunnel?.url || cfg.publicUrl || null;
          const baseUrl = (tunnelBase && tunnelBase.trim())
            ? tunnelBase.replace(/\/+$/, '')
            : `http://localhost:${resolveOrbitPort({ configuredPort: cfg.port })}`;
          const captures = result.captures.map(cap => ({
            ...cap,
            thumbUrl: `${baseUrl}/api/captures/${cap.id}/thumbnail`,
          }));
          return { content: [{ type: 'text', text: JSON.stringify({ ...result, captures }, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Error listing captures: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_get_capture ──
      if (name === 'orbit_get_capture') {
        try {
          const meta = getCaptureMetadata(args.captureId);
          return { content: [{ type: 'text', text: JSON.stringify(meta, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Capture not found: ${args.captureId}` }], isError: true };
        }
      }

      // ── orbit_update_capture ──
      if (name === 'orbit_update_capture') {
        try {
          const updated = updateCaptureMetadata(args.captureId, {
            tags:  args.tags,
            notes: args.notes,
          });
          return { content: [{ type: 'text', text: JSON.stringify(updated, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Error updating capture: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_delete_capture ──
      if (name === 'orbit_delete_capture') {
        try {
          deleteCapture(args.captureId);
          return { content: [{ type: 'text', text: JSON.stringify({ success: true, captureId: args.captureId }) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Error deleting capture: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_get_capture_image ──
      if (name === 'orbit_get_capture_image') {
        if (!args.id) return { content: [{ type: 'text', text: JSON.stringify({ error: '"id" parameter is required.' }) }], isError: true };
        let meta;
        try {
          meta = getCaptureMetadata(args.id);
        } catch {
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'Capture not found', id: args.id }) }], isError: true };
        }
        // Resolve image file path
        const SIZE_LIMIT = 5 * 1024 * 1024; // 5MB
        let imagePath = meta.storagePath || null;
        // Fall back: try common extensions at the captures root
        if (!imagePath || !existsSync(imagePath)) {
          imagePath = null;
          for (const ext of ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'bin']) {
            const p = capturePath(args.id, ext);
            if (existsSync(p)) { imagePath = p; break; }
          }
        }
        if (!imagePath) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'File not found on disk', id: args.id, filename: meta.originalFilename || null }) }], isError: true };
        }
        // Size guard — fall back to thumbnail if over 5MB
        let fileSize = 0;
        try { fileSize = statSync(imagePath).size; } catch { /**/ }
        let usedThumbnail = false;
        let usedThumbnailReason = null;
        let mediaType = meta.mimeType || 'image/jpeg';
        let readPath = imagePath;
        if (fileSize > SIZE_LIMIT) {
          const thumbPath = captureThumbPath(args.id);
          if (existsSync(thumbPath)) {
            readPath = thumbPath;
            mediaType = 'image/jpeg';
            usedThumbnail = true;
            usedThumbnailReason = `Image too large (${(fileSize / 1024 / 1024).toFixed(1)}mb)`;
          }
          // If no thumb either, still serve the full file
        }
        let imageData;
        try {
          imageData = readFileSync(readPath).toString('base64');
        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'File not found on disk', id: args.id, filename: meta.originalFilename || null }) }], isError: true };
        }
        const mimeType = mediaType || 'image/png';
        const imageDataUrl = `data:${mimeType};base64,${imageData}`;
        // Build thumbUrl
        const cfg = loadConfig();
        const tunnelBase = cfg.tunnel?.url || cfg.publicUrl || null;
        const baseUrl = (tunnelBase && tunnelBase.trim())
          ? tunnelBase.replace(/\/+$/, '')
          : `http://localhost:${resolveOrbitPort({ configuredPort: cfg.port })}`;
        const thumbUrl = `${baseUrl}/api/captures/${args.id}/thumbnail`;
        const jsonResult = {
          id: meta.id,
          project: 'orbit',
          capturedAt: meta.capturedAt || null,
          image: imageDataUrl,
          label: meta.label || meta.title || meta.originalFilename || null,
          notes: meta.notes || '',
          filename: meta.originalFilename || null,
          source: meta.source || null,
          mediaType: mimeType,
          thumbUrl,
          ...(usedThumbnail ? { usedThumbnail: true, reason: usedThumbnailReason } : {}),
        };
        return {
          content: [
            { type: 'text', text: JSON.stringify(jsonResult, null, 2) },
            { type: 'image', data: imageData, mimeType },
          ],
        };
      }

      // ── orbit_capture_stats ──
      if (name === 'orbit_capture_stats') {
        try {
          const cfg = getCaptureConfig();
          const { captures, total } = listCaptures({ limit: 99999 });
          const totalBytes = captures.reduce((s, m) => s + (m.fileSize || 0), 0);
          const oldest = captures.length ? captures[captures.length - 1]?.capturedAt : null;
          const newest = captures.length ? captures[0]?.capturedAt : null;
          const stats = {
            totalCaptures:    total,
            totalStorageMB:   Math.round(totalBytes / 1024 / 1024 * 100) / 100,
            oldestCapturedAt: oldest,
            newestCapturedAt: newest,
            retentionDays:    cfg.retentionDays,
            storageLimitMB:   cfg.storageLimit,
          };
          return { content: [{ type: 'text', text: JSON.stringify(stats, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Error getting capture stats: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_enforce_retention ──
      if (name === 'orbit_enforce_retention') {
        try {
          const result = enforceRetention();
          return { content: [{ type: 'text', text: JSON.stringify(result) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Error enforcing retention: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_cleanup_old_logs ──
      if (name === 'orbit_cleanup_old_logs') {
        try {
          const maxAgeDays = Number.isFinite(Number(args.maxAgeDays)) && Number(args.maxAgeDays) > 0
            ? Number(args.maxAgeDays)
            : 7;
          const dryRun = args.dryRun === true;
          const result = dryRun
            ? await previewOldAgentLogCleanup(maxAgeDays)
            : await cleanupOldAgentLogs(maxAgeDays);
          return { content: [{ type: 'text', text: JSON.stringify({ dryRun, ...result }, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Error cleaning old logs: ${err.message}` }], isError: true };
        }
      }

      // ── orbit_devtools ──
      if (name === 'orbit_devtools') {
        // Refuse arbitrary execution/unknown arguments BEFORE config, import,
        // health checks, CDP target discovery or socket connection.
        try { validateDevToolsDiagnostic(args); } catch (error) {
          return { content: [{ type: 'text', text: error.message }], isError: true };
        }
        const diskCfg = loadConfig();
        const remoteDebuggingEnabled = diskCfg.devtools?.remoteDebugging === true;
        // Read active port fresh every call — never cached — so a shifted port is
        // visible without restarting the Claude chat.
        const cdpPort = diskCfg.devtools?.remoteDebuggingPortActive ?? diskCfg.devtools?.remoteDebuggingPort ?? 9222;
        if (!remoteDebuggingEnabled) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ error: 'Remote debugging is disabled. Enable it in Settings → Developer Tools and restart Orbit.' }) }],
            isError: true,
          };
        }

        let CDP;
        try {
          CDP = (await import('chrome-remote-interface')).default;
        } catch (importErr) {
          return { content: [{ type: 'text', text: `chrome-remote-interface not available: ${importErr.message}` }], isError: true };
        }

        let client;
        try {
          // Retry loop: wait for CDP HTTP server to be ready (with backoff)
          let targets;
          let lastConnErr = null;
          let cdpReady = false;
          for (let attempt = 0; attempt < 5; attempt++) {
            try {
              // Health check: GET http://localhost:{cdpPort}/json/version with 2s timeout
              const healthCheck = await Promise.race([
                fetch(`http://localhost:${cdpPort}/json/version`),
                new Promise((_, reject) => setTimeout(() => reject(new Error('Health check timeout')), 2000)),
              ]);
              if (healthCheck.ok) {
                cdpReady = true;
                break;
              }
            } catch (healthErr) {
              lastConnErr = healthErr;
              if (attempt < 4) {
                // Wait 500ms before next attempt (except on the last failure)
                await new Promise(resolve => setTimeout(resolve, 500));
              }
            }
          }

          if (!cdpReady) {
            return {
              content: [{ type: 'text', text: JSON.stringify({ error: 'DevTools not ready — ensure Remote Debugging is enabled in Settings → Developer Tools and Orbit has fully loaded.' }) }],
              isError: true,
            };
          }

          // Now discover available targets on the debugging port (FM-B: 2s timeout)
          const _listStart = Date.now();
          try {
            targets = await Promise.race([
              CDP.List({ host: 'localhost', port: cdpPort }),
              new Promise((_, reject) =>
                setTimeout(() => reject(new OrbitDevToolsConnectionError('list', null, Date.now() - _listStart)), CDP_TIMEOUT_MS)
              ),
            ]);
          } catch (connErr) {
            if (connErr instanceof OrbitDevToolsConnectionError) throw connErr;
            if (connErr.code === 'ECONNREFUSED' || String(connErr).includes('ECONNREFUSED')) {
              return {
                content: [{ type: 'text', text: JSON.stringify({ error: `Cannot connect to CDP on port ${cdpPort}. Remote debugging may not be active — ensure the setting is enabled and Orbit has been restarted.` }) }],
                isError: true,
              };
            }
            throw connErr;
          }

          // Target the main Orbit dashboard window.
          // Filter out devtools internals + non-page targets, then prefer the
          // hash-less dashboard URL (http://host:port/) over hash-routed
          // sub-windows like Apollo (#apollo), which load the same
          // dashboard.html but render a different surface. Apollo's hidden
          // persistent window registers a page-type CDP target even when not
          // visible, and frequently enumerates BEFORE the main dashboard —
          // an unfiltered `find` was grabbing it and giving agents a useless
          // chat-only DOM with zero pipeline content.
          const pageTargets = targets.filter(t => t.type === 'page' && !t.url.startsWith('devtools://'));
          const mainTarget = pageTargets.find(t => {
            try { return !new URL(t.url).hash; } catch { return false; }
          });
          const target = mainTarget || pageTargets[0] || targets[0];
          if (!target) {
            return { content: [{ type: 'text', text: JSON.stringify({ error: `No debuggable page targets found on port ${cdpPort}.` }) }], isError: true };
          }

          // FM-A: connect with 2s timeout; if the race is lost, closes the orphaned socket
          const _connectCdp = async (targetId) => {
            const _connectStart = Date.now();
            let _timedOut = false;
            let _timer;
            const _connectPromise = CDP({ host: 'localhost', port: cdpPort, target: targetId }).then(
              (c) => { if (_timedOut) { try { c.close(); } catch { /* ignore */ } return null; } return c; }
            );
            const _timeoutPromise = new Promise((_, reject) => {
              _timer = setTimeout(() => {
                _timedOut = true;
                reject(new OrbitDevToolsConnectionError('connect', targetId, Date.now() - _connectStart));
              }, CDP_TIMEOUT_MS);
            });
            try {
              const c = await Promise.race([_connectPromise, _timeoutPromise]);
              clearTimeout(_timer);
              return c;
            } catch (err) {
              clearTimeout(_timer);
              throw err;
            }
          };

          // FM-C: single retry on stale target ID
          let _connectAttempt = 0;
          let _activeTarget = target;
          while (true) {
            _connectAttempt++;
            try {
              client = await _connectCdp(_activeTarget.id);
              break;
            } catch (connectErr) {
              if (connectErr instanceof OrbitDevToolsConnectionError) throw connectErr;
              if (_connectAttempt >= 2) {
                console.error(`[orbit_devtools] CDP connect failed after ${_connectAttempt} attempt(s). target=${_activeTarget.id} elapsed=${Date.now()}ms error=${connectErr.message}`);
                throw connectErr;
              }
              // Possibly stale target ID — refresh list once before retrying
              console.warn(`[orbit_devtools] CDP connect failed (attempt 1), refreshing target list. target=${_activeTarget.id} error=${connectErr.message}`);
              const _retryListStart = Date.now();
              const _freshTargets = await Promise.race([
                CDP.List({ host: 'localhost', port: cdpPort }),
                new Promise((_, reject) =>
                  setTimeout(() => reject(new OrbitDevToolsConnectionError('list-retry', null, Date.now() - _retryListStart)), CDP_TIMEOUT_MS)
                ),
              ]);
              const _freshPage = _freshTargets.filter(t => t.type === 'page' && !t.url.startsWith('devtools://'));
              const _freshMain = _freshPage.find(t => { try { return !new URL(t.url).hash; } catch { return false; } });
              _activeTarget = _freshMain || _freshPage[0] || _freshTargets[0];
              if (!_activeTarget) throw new Error(`No debuggable page targets found on port ${cdpPort} after retry.`);
            }
          }

          const diagnostic = await runDevToolsDiagnostic(client, args);
          return { content: [{ type: 'text', text: JSON.stringify(diagnostic) }] };

        } catch (err) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }], isError: true };
        } finally {
          if (client) {
            try { await client.close(); } catch { /* ignore */ }
          }
        }
      }

      // ── Godot MCP proxy tools ──
      if (name === 'orbit_godot_list_projects') {
        if (!args.directory) return { content: [{ type: 'text', text: '"directory" parameter is required.' }], isError: true };
        return callGodotTool('list_projects', { directory: args.directory, recursive: args.recursive || false });
      }

      if (name === 'orbit_godot_get_project_info') {
        if (!args.project_path) return { content: [{ type: 'text', text: '"project_path" parameter is required.' }], isError: true };
        return callGodotTool('get_project_info', { projectPath: args.project_path });
      }

      if (name === 'orbit_godot_launch_editor') {
        if (!args.project_path) return { content: [{ type: 'text', text: '"project_path" parameter is required.' }], isError: true };
        return callGodotTool('launch_editor', { projectPath: args.project_path });
      }

      if (name === 'orbit_godot_run_project') {
        if (!args.project_path) return { content: [{ type: 'text', text: '"project_path" parameter is required.' }], isError: true };
        const toolArgs = { projectPath: args.project_path };
        if (args.scene) toolArgs.scene = args.scene;
        return callGodotTool('run_project', toolArgs);
      }

      if (name === 'orbit_godot_stop_project') {
        return callGodotTool('stop_project', {});
      }

      if (name === 'orbit_godot_get_debug_output') {
        return callGodotTool('get_debug_output', {});
      }

      if (name === 'orbit_godot_get_version') {
        return callGodotTool('get_godot_version', {});
      }

      if (name === 'orbit_godot_create_scene') {
        if (!args.project_path || !args.scene_path) return { content: [{ type: 'text', text: '"project_path" and "scene_path" parameters are required.' }], isError: true };
        const toolArgs = { projectPath: args.project_path, scenePath: args.scene_path };
        if (args.root_node_type) toolArgs.rootNodeType = args.root_node_type;
        return callGodotTool('create_scene', toolArgs);
      }

      if (name === 'orbit_godot_add_node') {
        if (!args.project_path || !args.scene_path || !args.node_type || !args.node_name) {
          return { content: [{ type: 'text', text: '"project_path", "scene_path", "node_type", and "node_name" parameters are required.' }], isError: true };
        }
        const toolArgs = { projectPath: args.project_path, scenePath: args.scene_path, nodeType: args.node_type, nodeName: args.node_name };
        if (args.parent_node_path) toolArgs.parentNodePath = args.parent_node_path;
        if (args.properties) toolArgs.properties = args.properties;
        return callGodotTool('add_node', toolArgs);
      }

      if (name === 'orbit_godot_save_scene') {
        if (!args.project_path || !args.scene_path) return { content: [{ type: 'text', text: '"project_path" and "scene_path" parameters are required.' }], isError: true };
        const toolArgs = { projectPath: args.project_path, scenePath: args.scene_path };
        if (args.new_path) toolArgs.newPath = args.new_path;
        return callGodotTool('save_scene', toolArgs);
      }

      // ── Plugin tool dispatch (#2064) ──────────────────────────────────
      // Plugin-registered tools live in registeredTools (so they show up in
      // tools/list) with their handlers held in _pluginToolHandlers. A plugin
      // handler returns a plain JS value; wrap it in the MCP content shape
      // unless it already produced one. A throw is caught by the block below.
      {
        const pluginHandler = _pluginToolHandlers.get(name);
        if (pluginHandler) {
          const result = await pluginHandler(args || {});
          if (result && typeof result === 'object' && Array.isArray(result.content)) {
            return result;
          }
          const isErr = !!(result && typeof result === 'object' && 'error' in result);
          return {
            content: [{ type: 'text', text: JSON.stringify(result ?? null, null, 2) }],
            isError: isErr,
          };
        }
      }

      return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };

      } catch (handlerErr) {
        if (queueToolTiming) {
          console.error(`[MCP] Tool handler error: ${name} — ${handlerErr?.message}`);
          return buildMcpQueueToolErrorResult(name, handlerErr, queueToolTiming);
        }
        if (handlerErr instanceof McpError || typeof handlerErr?.code === 'number') {
          throw handlerErr;
        }
        console.error(`[MCP] Tool handler error: ${name} — ${handlerErr?.message}`);
        return { content: [{ type: 'text', text: JSON.stringify({ error: handlerErr?.message || 'Unknown error', tool: name }, null, 2) }], isError: true };
      }
        })(),
        timeoutPromise,
      ]);
      if (timeoutId) clearTimeout(timeoutId);
      const timedHandlerResult = queueToolTiming && handlerResult?.isError
        ? attachMcpQueueToolTimingToErrorResult(handlerResult, queueToolTiming, handlerResult?.content?.[0]?.text?.includes('"classification": "timeout"') ? 'timeout' : 'handler_exception')
        : handlerResult;
      if (queueToolTiming && !timedHandlerResult?.isError) log(queueToolTiming.logLine('success'));
      if (queueToolTiming && timedHandlerResult?.isError && !queueToolTimeoutFired) {
        let classification = 'handler_exception';
        try { classification = JSON.parse(timedHandlerResult.content?.[0]?.text || '{}')?.classification || classification; } catch { /* keep default */ }
        log(queueToolTiming.logLine(classification));
      }

      try { refreshVaultRedactionCache(loadVault); } catch { /* vault may be unavailable during bootstrap */ }
      const identityPreparedResult = prepareEndpointIdentityResponse(
        name,
        timedHandlerResult,
        args,
        originContext,
        _pluginToolHandlers.has(name),
      );
      _bridgeUnreadNoticeCache.refreshInBackground();
      // Reuse #8076's post-dispatch advisory response path. No remote request,
      // timer, approval hold or awaited background refresh is introduced.
      let revisionNotices = [];
      try { revisionNotices = pendingPromptRevisionNotices(getQueueDb(), promptSubmitter); } catch { /* advisory */ }
      const resultWithBridgeNotice = appendBridgeUnreadNotice(
        identityPreparedResult,
        _bridgeUnreadNoticeCache.notices(),
        name,
      );
      const normalizedResult = normalizeToolResultContent(resultWithBridgeNotice);
      if (!normalizedResult.truncated && !normalizedResult.result?.isError
        && ['orbit_get_review_detail', 'orbit_queue_list'].includes(name)) {
        try {
          const payload = JSON.parse(normalizedResult.result.content[0].text);
          const reads = name === 'orbit_queue_list' ? payload.entries || [] : [payload];
          for (const read of reads) {
            const id = Number(read.queueRowId || read.id);
            if (acknowledgePromptRevision(getQueueDb(), id, promptSubmitter, read.contentRevisions)) {
              emitQueueChanged(read.project);
            }
          }
          revisionNotices = pendingPromptRevisionNotices(getQueueDb(), promptSubmitter);
        } catch { /* a failed or truncated read must keep its notice */ }
      }
      if (normalizedResult.truncated) {
        // Post-Tier-2 the truncator is a BACKSTOP, not the bounding mechanism: handlers
        // bound their own reads in SQL. Reaching here means a handler returned an
        // unbounded payload and the transport had to salvage it — a bug with a named
        // owner, so log it as one rather than as routine housekeeping.
        console.warn(`[mcp] unbounded-response backstop fired: ${name} returned ${normalizedResult.originalChars} chars (limit ${MAX_TOOL_RESULT_CHARS}); the handler should bound its own read.`);
      }
      return attachOrbitBuildMetadata(appendPromptRevisionNotice(normalizedResult.result, revisionNotices), effectiveProjectSlug);
  }

  // Lightweight factory — creates a fresh Server instance for each request.
  // Handler functions close over registeredTools (built once above) and config.
  function createMcpServer(mcpSessionId, mcpRequestContext = {}) {
    const server = new Server(
      { name: 'orbit', version: pkg.version },
      { capabilities: { tools: { listChanged: true } } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      await _whenToolsSettled();
      const session = sessions.get(mcpSessionId);
      // #8616 — opt-in tool packs: which packs this session's project turned on.
      const _enabledPacks = enabledPacksForSession(
        getLiveProjects(),
        mcpRequestContext.sessionProjectSlug || mcpRequestContext.authorization?.requestedProject,
      );
      // Perf recovery lane F: this handler rebuilt the profile-filtered tool
      // list (~209 schemas; the Gemini sanitizer transforms every schema) on
      // EVERY tools/list request — measured 0.9-1.1s GET /mcp-v2 event-loop
      // blocks. The filter output depends only on the profile flags and the
      // registered-tool set, so it is memoized per profile; a length change
      // (late plugin registration) invalidates naturally via the cache key.
      const _toolProfileKey = [
        session?.geminiSanitized ? 'g1' : 'g0',
        isChatGptMcpClient(session?.clientInfo) ? 'c1' : 'c0',
        isGeminiChatMcpClient(session?.clientInfo, { remote: mcpRequestContext.isRemoteMcpV2 }) ? 'm1' : 'm0',
        isMcpAuthorizationReadOnly(mcpRequestContext.authorization) ? 'r1' : 'r0',
        (isProjectAgentAuthorization(mcpRequestContext.authorization) && !isMcpAuthorizationReadOnly(mcpRequestContext.authorization)) ? 'a1' : 'a0',
        `n${registeredTools.length}`,
        _danceosToolsListed ? 'd1' : 'd0',
        `p${_optInPluginTools.map((entry) => (entry.listed ? 1 : 0)).join('')}`,
        `k${_enabledPacks.join(',')}`,
        `o${mcpRequestContext.operatorToolProfile || 'full'}`,
      ].join('|');
      const _cachedProfile = _toolProfileListCache.get(_toolProfileKey);
      if (_cachedProfile && _cachedProfile.source === registeredTools) {
        mcpRequestContext.returnedToolCount = _cachedProfile.tools.length;
        if (mcpRequestContext.isRemoteMcpV2) {
          recordMcpTraceEvent({
            phase: 'list-response',
            sessionId: mcpSessionId,
            method: 'tools/list',
            auth: mcpRequestContext.authTrace || 'unknown',
            status: 200,
            requestId: mcpRequestContext.requestId,
            query: mcpRequestContext.discoveryQuery,
            filter: mcpRequestContext.discoveryFilter,
            clientName: session?.clientInfo?.name || null,
            clientVersion: session?.clientInfo?.version || null,
            toolCount: _cachedProfile.tools.length,
            note: 'tools-profile-cache-hit',
          });
        }
        return { tools: _toolCallRecorder.toolsFor(mcpRequestContext.sessionProjectSlug, _cachedProfile.tools) };
      }
      let toolsForClient = registeredTools;
      if (session?.geminiSanitized) {
        const doLog = !session.hasLoggedSanitization;
        if (doLog) session.hasLoggedSanitization = true;
        toolsForClient = sanitizeToolsForGemini(
          registeredTools,
          mcpSessionId,
          session.clientInfo?.name || 'Gemini',
          session.clientInfo?.version || 'unknown',
          doLog
        );
      }
      if (isMcpAuthorizationReadOnly(mcpRequestContext.authorization)) {
        const beforeCount = toolsForClient.length;
        toolsForClient = filterMcpToolsForAuthorization(toolsForClient, mcpRequestContext.authorization);
        if (!session?.hasLoggedSelfReferentialReadOnlyProfile) {
          if (session) session.hasLoggedSelfReferentialReadOnlyProfile = true;
          log(`[MCP Tool Profile] ${SELF_REFERENTIAL_ORBIT_MCP_LOG_MESSAGE}; tools/list reduced ${beforeCount} → ${toolsForClient.length}`);
        }
      }
      // Orbit-spawned coding agents get a minimal surface plus the discovery/
      // dispatch pair. Tool schemas are re-sent on every request, so handing a
      // local agent all ~209 spent most of its context window before it read
      // anything. Read-only self-referential sessions keep their own profile.
      if (isProjectAgentAuthorization(mcpRequestContext.authorization) && !isMcpAuthorizationReadOnly(mcpRequestContext.authorization)) {
        const beforeCount = toolsForClient.length;
        // Same as /mcp-local: operator-only tools are dropped before the
        // compact profile is built, so the gateway description never counts
        // tools this session cannot call.
        const authorizedTools = filterMcpToolsForAuthorization(toolsForClient, mcpRequestContext.authorization);
        toolsForClient = [...filterToolsForAgent(authorizedTools), ...enabledPackTools(authorizedTools, _enabledPacks)];
        if (session && !session.hasLoggedAgentToolProfile) {
          session.hasLoggedAgentToolProfile = true;
          log(`[MCP Tool Profile] project-scoped agent session; tools/list reduced ${beforeCount} → ${toolsForClient.length} (full surface reachable via orbit_list_tools/orbit_call)`);
        }
      } else if (isChatGptMcpClient(session?.clientInfo)) {
        const beforeCount = toolsForClient.length;
        toolsForClient = filterToolsForChatGpt(toolsForClient);
        if (session && !session.hasLoggedChatGptToolProfile) {
          session.hasLoggedChatGptToolProfile = true;
          log(`[MCP Tool Profile] OpenAI chat client; tools/list reduced ${beforeCount} → ${toolsForClient.length} (full surface reachable via orbit_list_tools/orbit_call)`);
        }
      } else if (isGeminiChatMcpClient(session?.clientInfo, { remote: mcpRequestContext.isRemoteMcpV2 })) {
        const beforeCount = toolsForClient.length;
        toolsForClient = filterToolsForGeminiChat(registeredTools);
        if (session && !session.hasLoggedGeminiChatToolProfile) {
          session.hasLoggedGeminiChatToolProfile = true;
          log(`[MCP Tool Profile] Gemini chat client; tools/list reduced ${beforeCount} → ${toolsForClient.length} (full surface reachable via orbit_list_tools/orbit_call)`);
        }
      } else if (mcpRequestContext.operatorToolProfile === 'core' && !isMcpAuthorizationReadOnly(mcpRequestContext.authorization)) {
        // #8634 — operator connection on the core profile: the everyday tools
        // plus the gateway pair. Every other tool is still dispatchable by name.
        const beforeCount = toolsForClient.length;
        toolsForClient = filterToolsForOperatorCore(toolsForClient);
        if (session && !session.hasLoggedOperatorCoreToolProfile) {
          session.hasLoggedOperatorCoreToolProfile = true;
          log(`[MCP Tool Profile] operator connection, core profile; tools/list reduced ${beforeCount} → ${toolsForClient.length} (full surface reachable via orbit_list_tools/orbit_call)`);
        }
      } else {
        // Full-list clients: pack tools are listed only for enabled packs.
        toolsForClient = filterToolsByPacks(toolsForClient, _enabledPacks);
      }
      if (_toolProfileListCache.size >= 32) _toolProfileListCache.clear();
      _toolProfileListCache.set(_toolProfileKey, { source: registeredTools, tools: toolsForClient });
      mcpRequestContext.returnedToolCount = toolsForClient.length;
      if (mcpRequestContext.isRemoteMcpV2) {
        recordMcpTraceEvent({
          phase: 'list-response',
          sessionId: mcpSessionId,
          method: 'tools/list',
          auth: mcpRequestContext.authTrace || 'unknown',
          status: 200,
          requestId: mcpRequestContext.requestId,
          query: mcpRequestContext.discoveryQuery,
          filter: mcpRequestContext.discoveryFilter,
          clientName: session?.clientInfo?.name || null,
          clientVersion: session?.clientInfo?.version || null,
          toolCount: toolsForClient.length,
          note: isChatGptMcpClient(session?.clientInfo)
            ? 'chatgpt-gateway-profile'
            : (toolsForClient.length > 0 ? 'tools-returned' : 'no-tools-returned'),
        });
      }
      return { tools: _toolCallRecorder.toolsFor(mcpRequestContext.sessionProjectSlug, toolsForClient) };
    });

    const handleToolRequest = async (request) => {
      const { name } = request.params;
      const args = request.params.arguments || {};
      // orbit_call routes back through this same handler's dispatcher, so the
      // authorization guard below still applies to the tool it targets.
      if (isAgentGatewayTool(name)) {
        _syncOptInTools();
        const gatewayResult = await handleAgentGatewayTool(name, args, {
          tools: _mcpDispatchableTools(),
          refusal: (targetName) => mcpToolRefusalMessage(targetName, mcpRequestContext.authorization),
          dispatch: (targetName, targetArgs) => {
            const refused = mcpToolRefusalMessage(targetName, mcpRequestContext.authorization);
            if (refused) {
              log(`[MCP Guard] blocked ${targetName} via orbit_call for MCP session ${mcpSessionId}`);
              return { content: [{ type: 'text', text: JSON.stringify({ error: refused }) }], isError: true };
            }
            return executeMcpTool(targetName, targetArgs, { mcpSessionId, ...mcpRequestContext });
          },
        });
        if (gatewayResult) return gatewayResult;
      }
      const refusedDirect = mcpToolRefusalMessage(name, mcpRequestContext.authorization);
      if (refusedDirect) {
        log(`[MCP Guard] blocked ${name} for MCP session ${mcpSessionId}`);
        return { content: [{ type: 'text', text: JSON.stringify({ error: refusedDirect }) }], isError: true };
      }
      if (mcpRequestContext.unauthenticatedDevBypass && (name === 'orbit_vault_get' || name === 'orbit_vault_set')) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: `${name} is blocked during unauthenticated remote MCP dev bypass.` }) }],
          isError: true,
        };
      }
      return executeMcpTool(name, args, { mcpSessionId, ...mcpRequestContext });
    };
    // #8585 — one tool-call record per tools/call; the handler receives the
    // recorder's arguments (intent removed when the project turned it on).
    const recordedToolRequest = (request) => {
      const requestArgs = request.params.arguments || {};
      const clientInfo = sessions.get(mcpSessionId)?.clientInfo;
      return runRecordedToolCall(_toolCallRecorder, {
        tool: request.params.name,
        args: requestArgs,
        project: requestArgs.project || mcpRequestContext.sessionProjectSlug || null,
        listProject: mcpRequestContext.sessionProjectSlug || null,
        sessionId: mcpSessionId && mcpSessionId !== 'unknown' ? mcpSessionId : null,
        clientName: clientInfo?.name || null,
        clientVersion: clientInfo?.version || null,
        transport: mcpRequestContext.isTunneled ? 'tunneled' : 'http',
        runId: mcpRequestContext.queueRowId,
        agentSessionId: mcpRequestContext.agentSessionId,
        refused: Boolean(mcpToolRefusalMessage(request.params.name, mcpRequestContext.authorization)),
      }, (args) => handleToolRequest(args === requestArgs
        ? request
        : { ...request, params: { ...request.params, arguments: args } }));
    };
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => withMcpProvenance(
      await runWithClientApprovalChannel(
        _clientApprovalChannelFor(mcpSessionId, mcpRequestContext, extra?.requestId),
        () => recordedToolRequest(request),
      ),
      { source: 'orbit-hosted-mcp', tool: request.params.name,
        invocation: extra?.requestId == null ? undefined : String(extra.requestId), connection: mcpSessionId },
    ));

    return server;
  }

  // #8566 — the approval channel for one tool call, or null. Offered only when
  // the call's response is a live stream, the client declared form
  // elicitation at initialize, and the client is one whose form a person
  // answers (see mcp-client-approval.js). Orbit's internal session never asks.
  function _clientApprovalChannelFor(mcpSessionId, mcpRequestContext, relatedRequestId) {
    // #8570 — when no form can be offered, the reason rides along so the gate
    // can log why only the dashboard card was raised.
    const session = sessions.get(mcpSessionId);
    if (!session) return { unavailable: 'session_unknown' };
    if (session.isInternal === true) return null;
    const transport = mcpRequestContext?.clientStreamTransport;
    if (!transport || relatedRequestId == null) return { unavailable: 'no_live_response_stream', clientName: session.clientInfo?.name || 'unknown-client' };
    if (!clientSupportsFormElicitation(session.clientCapabilities)) {
      return { unavailable: session.clientCapabilities ? 'client_did_not_offer_forms' : 'client_details_unknown', clientName: session.clientInfo?.name || 'unknown-client' };
    }
    let extraClients = '';
    try { extraClients = getSecret('approve_in_client_clients') || ''; } catch { /* vault may not be ready */ }
    if (!isApprovalClientAllowed(session.clientInfo, extraClients)) return { unavailable: 'client_not_listed', clientName: session.clientInfo?.name || 'unknown-client' };
    return {
      clientName: session.clientInfo?.name || 'unknown-client',
      ask: ({ message, requestedSchema, signal }) => clientApprovalBroker.ask({
        sessionId: mcpSessionId,
        send: (outgoing) => transport.send(outgoing, { relatedRequestId }),
        message,
        requestedSchema,
        signal,
      }),
    };
  }

  // registeredTools is built once above. createMcpServer() is called per request.

  // REST endpoint: expose MCP tool names so the dashboard can check availability
  app.get('/mcp-tools', async (_req, res) => {
    await _whenToolsSettled();
    res.json({ tools: registeredTools.map(t => t.name) });
  });

  app.post('/mcp-local', express.json(), async (req, res) => {
    if (!isLocalhost(req) || req.headers['x-orbit-tunneled'] === '1') return res.sendStatus(403);
    try {
      const { jsonrpc, id, method, params } = req.body || {};
      if (jsonrpc !== '2.0') return res.status(400).json({ error: 'Invalid JSON-RPC' });

      if (method === 'initialize') {
        const requestedVersion = params?.protocolVersion;
        const negotiatedVersion = (requestedVersion && SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion))
          ? requestedVersion
          : LATEST_PROTOCOL_VERSION;
        // Diagnostic: log raw initialize handshake buffers
        log(`[MCP-LOCAL] initialize REQUEST  clientInfo=${JSON.stringify(params?.clientInfo)} requestedVersion=${requestedVersion}`);
        // #8585 — /mcp-local has no session id; the tool-call record keys the
        // client by the run that launched it.
        _toolCallRecorder.noteClient(req.headers['x-orbit-queue-row-id']?.toString() || 'local', params?.clientInfo);
        const result = {
          protocolVersion: negotiatedVersion,
          serverInfo: { name: 'orbit', version: pkg.version },
          capabilities: { tools: { listChanged: true } },
        };
        log(`[MCP-LOCAL] initialize RESPONSE ${JSON.stringify(result)}`);
        return res.json({ jsonrpc: '2.0', id, result });
      }

      if (typeof method === 'string' && method.startsWith('notifications/')) {
        return res.status(204).end();
      }

      if (method === 'tools/list') {
        await _whenToolsSettled();
        const localAuthorization = resolveMcpRequestAuthorization({
          headers: req.headers, isSocketLocal: true, isTunneled: false,
        });
        let toolsForClient = filterMcpToolsForAuthorization(registeredTools, localAuthorization);
        // /mcp-local is the stdio bridge's HTTP hop. It must expose the same
        // compact project-agent profile as /mcp-v2, rather than re-expanding the
        // complete surface after the bridge has already supplied project scope.
        const _localPacks = enabledPacksForSession(getLiveProjects(), localAuthorization.requestedProject);
        if (isProjectAgentAuthorization(localAuthorization) && !isMcpAuthorizationReadOnly(localAuthorization)) {
          toolsForClient = [...filterToolsForAgent(toolsForClient), ...enabledPackTools(toolsForClient, _localPacks)];
        } else {
          toolsForClient = filterToolsByPacks(toolsForClient, _localPacks);
        }
        const tools = _toolCallRecorder.toolsFor(localAuthorization.requestedProject, toolsForClient).map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        }));
        return res.json({ jsonrpc: '2.0', id, result: { tools } });
      }

      if (method === 'ping') {
        return res.json({ jsonrpc: '2.0', id: req.body?.id, result: {} });
      }

      if (method === 'logging/setLevel') {
        return res.json({ jsonrpc: '2.0', id: req.body?.id, result: {} });
      }

      if (method === 'tools/call') {
        const { name, arguments: args } = params || {};
        if (!name) {
          return res.json({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'tool name required' },
          });
        }

        // Apollo Setup Arc (S.1): record the first Individual-MCP tool call
        // so the individual_mcp_added checklist item can auto-detect. Idempotent
        // and never throws — must not disturb tool dispatch.
        recordMcpFirstCall();

        const authorization = resolveMcpRequestAuthorization({
          headers: req.headers, isSocketLocal: true, isTunneled: false,
        });
        const localQueueRowId = req.headers['x-orbit-queue-row-id']?.toString() || null;
        const localSessionId = req.headers['mcp-session-id']?.toString() || null;
        const result = await runRecordedToolCall(_toolCallRecorder, {
          tool: name,
          args: args || {},
          project: args?.project || authorization.requestedProject || null,
          listProject: authorization.requestedProject || null,
          sessionId: localSessionId || (localQueueRowId ? `run:${localQueueRowId}` : null),
          clientKey: localQueueRowId || 'local',
          transport: 'local',
          runId: localQueueRowId,
          agentSessionId: req.headers['x-orbit-agent-session-id']?.toString() || null,
          refused: Boolean(mcpToolRefusalMessage(name, authorization)),
        }, async (callArgs) => {
          if (isAgentGatewayTool(name)) {
            _syncOptInTools();
            const gatewayResult = await handleAgentGatewayTool(name, callArgs || {}, {
              tools: _mcpDispatchableTools(),
              refusal: (targetName) => mcpToolRefusalMessage(targetName, authorization),
              dispatch: (targetName, targetArgs) => {
                const refused = mcpToolRefusalMessage(targetName, authorization);
                if (refused) {
                  return { content: [{ type: 'text', text: JSON.stringify({ error: refused }) }], isError: true };
                }
                return executeMcpTool(targetName, targetArgs, {
                  mcpSessionId: 'local', authorization,
                  sessionProjectSlug: projectLedgerKey(config, authorization.requestedProject) || authorization.requestedProject,
                  queueRowId: localQueueRowId,
                });
              },
            });
            if (gatewayResult) return gatewayResult;
          }
          return executeMcpTool(name, callArgs || {}, {
            mcpSessionId: 'local', authorization,
            sessionProjectSlug: projectLedgerKey(config, authorization.requestedProject) || authorization.requestedProject,
            queueRowId: localQueueRowId,
          });
        });
        return res.json({ jsonrpc: '2.0', id, result });
      }

      return res.json({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      if (err instanceof McpError || typeof err?.code === 'number') {
        return res.json({
          jsonrpc: '2.0',
          id: req.body?.id || null,
          error: { code: err.code, message: err.message, data: err.data },
        });
      }
      return res.json({
        jsonrpc: '2.0',
        id: req.body?.id || null,
        error: { code: -32603, message: err.message },
      });
    }
  });

  const mcpSchemaVersion = readMcpSchemaVersion();

  const mcpHttpPaths = ['/mcp', '/mcp-v2'];
  app.use(mcpHttpPaths, express.json());

  // Request logging
  app.use(mcpHttpPaths, (req, _res, next) => {
    const sid = req.headers['mcp-session-id']?.toString();
    const method = req.body?.method || '—';
    const known = sid ? sessions.has(sid) : false;
    console.log(`[mcp] ${req.method} method=${method} session=${sid ? sid.slice(0, 8) + '…' : 'none'} known=${known} active=${sessions.size}`);
    next();
  });

  app.use('/mcp-v2', (_req, res, next) => {
    res.set('X-MCP-Schema-Version', String(mcpSchemaVersion.schemaVersion));
    res.vary('X-MCP-Schema-Version');
    next();
  });

  function createMcpTransport(options) {
    const transport = new StreamableHTTPServerTransport(options);
    const webTransport = transport._webStandardTransport;
    if (webTransport && typeof webTransport.handlePostRequest === 'function') {
      const originalHandlePostRequest = webTransport.handlePostRequest.bind(webTransport);
      webTransport.handlePostRequest = (webRequest, requestOptions) => {
        // Source of the 406 is MCP SDK v1.28+:
        // dist/esm/server/webStandardStreamableHttp.js handlePostRequest() rejects POSTs
        // unless Accept includes both application/json and text/event-stream. Claude.ai's
        // cold initialize sends Accept: text/event-stream with Content-Type: application/json.
        // Force both to be present for the SDK's internal check via a Proxy so that any
        // client (including openai-mcp/ChatGPT) that sends only one or none still passes.
        const proxiedRequest = new Proxy(webRequest, {
          get(target, prop) {
            if (prop === 'headers') {
              // Extract original headers. The SDK's headers object might not be standard.
              // We return a new standard Headers object that includes the required fields.
              let h;
              const HeadersCtor = (typeof Headers !== 'undefined' ? Headers : null);
              if (!HeadersCtor) return target.headers; // Can't patch without Headers ctor

              try {
                h = new HeadersCtor(target.headers);
              } catch {
                h = new HeadersCtor();
                if (target.headers && typeof target.headers.get === 'function') {
                  ['content-type', 'mcp-session-id', 'authorization'].forEach(name => {
                    const val = target.headers.get(name);
                    if (val) h.set(name, val);
                  });
                }
              }
              h.set('accept', 'application/json, text/event-stream');
              return h;
            }
            return target[prop];
          }
        });
        return originalHandlePostRequest(proxiedRequest, requestOptions);
      };
    }
    return transport;
  }

  // Helper for /mcp-health in server.js
  const getMcpSessionCount = () => sessions.size;

  function normalizeRemoteMcpTraceMethod(method) {
    const value = typeof method === 'string' ? method.trim() : '';
    if (value === 'initialize') return 'initialize';
    if (value === 'notifications/initialized') return 'notifications/initialized';
    if (value === 'resources/list') return 'resources/list';
    if (value === 'tools/list') return 'tools/list';
    if (value === 'tools/call') return 'tools/call';
    if (value === 'ping') return 'ping';
    if (!value) return 'other';
    if (value.startsWith('notifications/')) return 'notifications/other';
    return 'other';
  }

  function sanitizeMcpTraceValue(value, maxLen = 120) {
    if (value === null || value === undefined) return null;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    const trimmed = String(text || '').replace(/\s+/g, ' ').trim();
    if (!trimmed) return null;
    return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}...` : trimmed;
  }

  function getMcpRequestId(body) {
    const id = body?.id;
    if (id === null || id === undefined) return null;
    if (typeof id === 'string' || typeof id === 'number') return String(id);
    return sanitizeMcpTraceValue(id, 32);
  }

  function getMcpDiscoveryTrace(params) {
    if (!params || typeof params !== 'object') return { query: null, filter: null };
    const query = params.query ?? params.search ?? params?.filter?.query ?? params?._meta?.query ?? null;
    const filterParts = {};
    for (const key of ['paths', 'path', 'filter', 'cursor', 'namespaces', 'namespace']) {
      if (params[key] !== undefined) filterParts[key] = params[key];
    }
    return {
      query: sanitizeMcpTraceValue(query, 64),
      filter: Object.keys(filterParts).length ? sanitizeMcpTraceValue(filterParts, 120) : null,
    };
  }

  function getMcpErrorShape(err) {
    if (!err) return null;
    const shape = {
      name: err.name || 'Error',
      code: err.code ?? err.error?.code ?? null,
      message: err.message || String(err),
    };
    return sanitizeMcpTraceValue(shape, 120);
  }

  function logMcpJson(prefix, payload) {
    try {
      log(`${prefix} ${JSON.stringify(payload)}`);
    } catch {
      log(prefix);
    }
  }

  function getRemoteMcpClientInfo(params) {
    const clientInfo = params && typeof params === 'object' && params.clientInfo && typeof params.clientInfo === 'object'
      ? params.clientInfo
      : null;
    return {
      name: typeof clientInfo?.name === 'string' && clientInfo.name.trim() ? clientInfo.name.trim() : null,
      version: typeof clientInfo?.version === 'string' && clientInfo.version.trim() ? clientInfo.version.trim() : null,
    };
  }

  async function handleMcpPost(req, res) {
    // Extend socket-level timeouts so long-running tools (e.g. orbit_decompose) aren't
    // dropped by Node/Express before the tool finishes.
    req.setTimeout(300000);  // 5 minutes
    res.setTimeout(300000);  // 5 minutes

    const sessionId = req.headers['mcp-session-id']?.toString();
    // #8566 — an answer to an Orbit approval question is not a call; the
    // broker matches it to the waiting question of the same session.
    if (isClientApprovalResponse(req.body)) {
      clientApprovalBroker.handleResponse(sessionId || null, req.body);
      return res.status(202).end();
    }
    const isInitRequest = req.body?.method === 'initialize';
    const isKnown = sessionId ? sessions.has(sessionId) : false;
    // #8570 — a session id Orbit lost in a restart gets its saved client
    // details back before the call runs, so a gated call can still offer the
    // approval form. Internal status is never restored; the header decides it.
    const restoredClient = sessionId && !isKnown && !isInitRequest ? mcpClientSessionStore.recall(sessionId) : null;
    if (restoredClient) {
      const restored = { lastUsed: Date.now(), clientInfo: restoredClient.clientInfo, clientCapabilities: restoredClient.clientCapabilities, restoredClientDetails: true };
      if ((restored.clientInfo?.name || '').toLowerCase().includes('gemini')) {
        restored.geminiSanitized = true;
        restored.hasLoggedSanitization = false;
      }
      if (!restored.clientInfo) delete restored.clientInfo;
      sessions.set(sessionId, restored);
      log(`[client-approval] session ${sessionId.slice(0, 8)}… re-admitted with saved client details client=${restoredClient.clientInfo?.name || 'unknown-client'} form=${clientSupportsFormElicitation(restoredClient.clientCapabilities) ? 'yes' : 'no'}`);
    }
    let requestDisconnected = Boolean(req.aborted || res.destroyed || res.writableEnded);
    const markRequestDisconnected = () => { requestDisconnected = true; };
    req.once('aborted', markRequestDisconnected);
    res.once('close', markRequestDisconnected);
    const admission = sessionId ? mcpSessionEvictionFence.markLive(sessionId) : null;
    let releaseMcpToolCall = () => {};

    try {
      // Re-admission invalidates queued/pre-destructive cleanup. If Git removal
      // already crossed its critical boundary, wait for it to settle before any
      // handler can provision or reuse this session's worktree.
      if (admission) await admission.waitForCleanup;
      if (isMcpRequestDisconnected(req, res, requestDisconnected)) return;

      const rpcMethod = req.body?.method || '—';
      releaseMcpToolCall = rpcMethod === 'tools/call'
        ? beginMcpToolCall(sessionId)
        : () => {};
      try {
        const stale = sessionId && !isKnown && !isInitRequest;
    log(`[MCP POST] method=${rpcMethod} session=${sessionId || '(none)'} known=${isKnown}${stale ? ' (stale→re-admit)' : ''}`);

    const isRemoteMcpV2 = req.path === '/mcp-v2' && (!isLocalhost(req) || req.headers['x-orbit-tunneled'] === '1');
    const traceMethod = normalizeRemoteMcpTraceMethod(rpcMethod);
    const traceClientInfo = isInitRequest ? getRemoteMcpClientInfo(req.body?.params) : null;
    let traceSessionId = sessionId || req.remoteMcpTraceSessionId || null;
    const traceAuth = req.remoteMcpAuthTrace || 'unknown';
    const traceRequestId = getMcpRequestId(req.body);
    const discoveryTrace = getMcpDiscoveryTrace(req.body?.params);

    // Journey: log inbound MCP calls
    if (rpcMethod === 'tools/call') {
      const _mcpToolName = req.body?.params?.name || 'unknown';
      journeyLog('mcp', `← ${_mcpToolName}`, { session: (sessionId || 'none').slice(0, 8), requestId: req.body?.id });
    } else if (rpcMethod === 'tools/list') {
      journeyLog('mcp', '← list_tools', { session: (sessionId || 'none').slice(0, 8), requestId: traceRequestId || undefined });
    }

    const _mcpCallStartAt = Date.now();
    const _mcpRequestId = req.body?.id;
    res.on('finish', () => {
      log(`[MCP POST] → ${res.statusCode} session=${sessionId || '(none)'}`);
      if (isRemoteMcpV2) {
        recordMcpTraceEvent({
          phase: 'response',
          sessionId: traceSessionId,
          method: traceMethod,
          auth: traceAuth,
          status: res.statusCode,
          clientName: traceClientInfo?.name || null,
          clientVersion: traceClientInfo?.version || null,
          requestId: traceRequestId,
          query: discoveryTrace.query,
          filter: discoveryTrace.filter,
          toolCount: rpcMethod === 'tools/list' ? (mcpRequestContext.returnedToolCount ?? registeredTools?.length ?? 0) : null,
          toolName: rpcMethod === 'tools/call' ? (req.body?.params?.name || 'unknown') : null,
        });
      }
      if (rpcMethod === 'tools/call') {
        const _ms = Date.now() - _mcpCallStartAt;
        const _toolName = req.body?.params?.name || 'unknown';
        if (res.statusCode < 400) {
          journeyLog('mcp', `→ response success`, { requestId: _mcpRequestId, ms: _ms });
        } else {
          journeyLog('mcp', `→ response error`, { requestId: _mcpRequestId, reason: `http-${res.statusCode}` });
        }
      } else if (rpcMethod === 'tools/list') {
        journeyLog('mcp', '→ list_tools response', { requestId: traceRequestId || undefined, toolsReturned: mcpRequestContext.returnedToolCount ?? registeredTools?.length ?? 0 });
      }
    });

    // Fresh server + transport per request — ensures ListTools and CallTool
    // always run on the same server/transport lifecycle.
    // mcpRequestContext is declared here so the res.on('finish') callback above
    // can read returnedToolCount after createMcpServer mutates it.
    const authorization = req.orbitMcpAuthorization || resolveMcpRequestAuthorization({
      tokenEntry: req.orbitMcpTokenEntry || null,
      bearerPresented: Boolean(req.headers.authorization || req.headers.Authorization),
      bearerValidated: req.remoteMcpValidatedBearer === true,
      jwtClaims: req.authContext || null,
      headers: req.headers,
      isSocketLocal: isSocketLoopback(req),
      isTunneled: req.headers['x-orbit-tunneled'] === '1',
      requestedProject: req.body?.params?.arguments?.project || null,
    });
    const mcpRequestContext = {
      unauthenticatedDevBypass: req.remoteMcpDevBypass === true,
      isTunneled: req.headers['x-orbit-tunneled'] === '1',
      isSocketLocal: isSocketLoopback(req),
      isRemoteMcpV2,
      isForwarded: Boolean(req.headers.forwarded || req.headers['x-forwarded-for'] || req.headers['x-forwarded-host']),
      authTrace: traceAuth,
      requestId: traceRequestId,
      discoveryQuery: discoveryTrace.query,
      discoveryFilter: discoveryTrace.filter,
      authorization,
      // #8634 — ?profile= / x-orbit-tool-profile / the global setting; read per
      // request, so a client's URL or header decides for its own connection.
      operatorToolProfile: resolveOperatorToolProfile({
        query: req.query, headers: req.headers,
        globalDefault: config.settings?.[OPERATOR_TOOL_PROFILE_SETTING],
      }),
      projectSlug: authorization.requestedProject,
      // Project selection is data returned by the resolver. Registration and
      // availability remain a separate resource lookup in each tool.
      sessionProjectSlug: projectLedgerKey(config, authorization.requestedProject) || authorization.requestedProject,
      authenticatedScope: req.orbitMcpTokenEntry?.scope || null,
      authenticatedTokenId: req.orbitMcpTokenEntry?.id || null,
      authenticatedTokenPrefix: req.orbitMcpTokenEntry?.prefix || null,
      queueRowId: req.headers['x-orbit-queue-row-id']?.toString() || null,
      // #8585 — a tracked agent session may name itself for the tool-call record.
      agentSessionId: req.headers['x-orbit-agent-session-id']?.toString() || null,
      // Preserve only the real credential evidence for #7477 home-node
      // forwarding. The destination resolves it again under #7423; no source
      // authority or role claim is forwarded.
      forwardedCredential: buildForwardedMcpCredential(req.headers),
      // #7179a — clients may carry the working-session handle out of band
      // instead of as a tool argument. Either form is equivalent; neither is
      // inferred from anything else about the connection.
      workingSessionHandle: req.headers['x-orbit-working-session']?.toString() || null,
      // MCP 2025 related-task metadata remains the interoperable task
      // correlation primitive; first-party Orbit clients on the stateless 2026
      // transport can send the equivalent private header.
      logicalTaskId: logicalMcpTaskIdFromRequest(req),
    };
    const server = createMcpServer(sessionId || 'unknown', mcpRequestContext);

    // orbit_decompose calls Anthropic Sonnet and can take 60-120s. Use SSE mode for that
    // tool so the transport keeps the connection alive instead of silently hanging
    // in JSON-response mode until the client's idle timeout fires.
    const isDecomposeCall = req.body?.method === 'tools/call' && req.body?.params?.name === 'orbit_decompose';
    const clientRequestsSse = req.headers.accept?.includes('text/event-stream');
    const useSse = isDecomposeCall || clientRequestsSse;

    const transport = createMcpTransport({
      sessionIdGenerator: sessionId ? () => sessionId : () => randomUUID(),
      enableJsonResponse: !useSse,
    });
    if (useSse) mcpRequestContext.clientStreamTransport = transport;

    // Register SSE heartbeat for long-running connections (SSE mode):
    // the background interval writes ': heartbeat\n\n' if no SSE data has been
    // sent in 30s, preventing proxies (Cloudflare/Railway) from closing the connection.
    if (useSse && sessionId) {
      const origWrite = res.write.bind(res);
      const releaseSseSession = retainMcpSseSession(sessionId);
      mcpSseClients.set(sessionId, { res, lastWriteAt: Date.now() });
      res.write = function(...args) {
        const entry = mcpSseClients.get(sessionId);
        if (entry) entry.lastWriteAt = Date.now();
        return origWrite(...args);
      };
      const cleanup = () => {
        mcpSseClients.delete(sessionId);
        releaseSseSession();
      };
      res.on('finish', cleanup);
      res.on('close', cleanup);
    }

    try {
      await server.connect(transport);

      // Prime AFTER connect() for any non-initialize request that carries a session ID.
      // This handles both:
      //  • Known sessions   — isKnown = true, prime so validateSession passes.
      //  • Stale sessions   — Claude cached an expired session ID; transparently re-admit
      //                       instead of returning "Server not initialized".
      // For fresh initialize requests: DO NOT prime — the SDK's handler sets _initialized=true
      // itself and assigns a new session ID.
      if (sessionId && !isInitRequest) {
        transport._webStandardTransport._initialized = true;
        transport._webStandardTransport.sessionId = sessionId;
      }

      await transport.handleRequest(req, res, req.body);

      // Track session: use transport.sessionId for initialize (SDK assigns it),
      // use the incoming sessionId for all other requests.
      const trackId = isInitRequest ? transport.sessionId : sessionId;
      if (trackId) {
        traceSessionId = trackId;
        const existed = sessions.has(trackId) && !(restoredClient && trackId === sessionId && !isKnown);
        const session = sessions.get(trackId) || { lastUsed: Date.now() };
        session.lastUsed = Date.now();

        if (isInitRequest) {
          const clientInfo = req.body?.params?.clientInfo;
          // #8566 — kept so a gated call knows whether this client can show
          // an approval form. #8570 — also saved to disk so it survives a restart.
          const clientCapabilities = req.body?.params?.capabilities;
          session.clientCapabilities = clientCapabilities && typeof clientCapabilities === 'object' ? clientCapabilities : null;
          if (req.headers['x-orbit-internal-token'] !== _internalServerToken) {
            mcpClientSessionStore.remember(trackId, { clientInfo, capabilities: session.clientCapabilities });
            let extraClients = '';
            try { extraClients = getSecret('approve_in_client_clients') || ''; } catch { /* vault may not be ready */ }
            log(`[client-approval] session ${trackId.slice(0, 8)}… client=${clientInfo?.name || 'unknown-client'} form=${clientSupportsFormElicitation(session.clientCapabilities) ? 'yes' : 'no'} listed=${isApprovalClientAllowed(clientInfo, extraClients) ? 'yes' : 'no'}`);
          }
          if (clientInfo) {
            session.clientInfo = clientInfo;
            const name = (clientInfo.name || '').toLowerCase();
            if (name.includes('gemini')) {
              session.geminiSanitized = true;
              session.hasLoggedSanitization = false; // reset log flag for new/re-init session
            }
          }
        }

        // Mark session as internal if the request carries the internal server token.
        // Internal sessions bypass the destructive-op approval gate.
        if (req.headers['x-orbit-internal-token'] === _internalServerToken) {
          session.isInternal = true;
        }

        sessions.set(trackId, session);
        if (!sessionId) mcpSessionEvictionFence.markLive(trackId);

        // Some clients create a fresh session for each tool call. Enforce the
        // session budget immediately instead of retaining hundreds until the
        // two-hour idle TTL elapses. The request's own session is protected.
        if (sessions.size > MCP_SESSION_MAX_TRACKED) {
          reapIdleMcpSessions(Date.now(), [trackId]);
        }

        if (!existed) {
          const label = isInitRequest ? 'created' : 're-admitted (stale)';
          console.log(`[mcp] Session ${label}: ${trackId.slice(0, 8)}… (${sessions.size} active)`);
          log(`[MCP] Session ${label}: ${trackId}`);
          // A fresh initialize is the authoritative proof that a user-facing
          // MCP client reached this Orbit endpoint. Re-admitted stale IDs are
          // not a new connection, and internal Orbit calls must never advance
          // the user's connector onboarding.
          if (isInitRequest && !session.isInternal && session.clientInfo?.name !== 'orbit-codex-self-test' && typeof onExternalMcpSession === 'function') {
            try {
              onExternalMcpSession({
                sessionId: trackId,
                clientInfo: session.clientInfo || null,
                endpoint: req.path,
              });
            } catch (callbackErr) {
              log(`[MCP] External session onboarding callback failed: ${callbackErr.message}`);
            }
          }
        }
      } else if (isInitRequest) {
        console.warn('[mcp] WARNING: no session ID assigned after initialize');
      }
    } catch (err) {
      captureOrbitException(err, {
        surface: 'mcp-server-startup',
        sessionId: sessionId || null,
        method: rpcMethod,
      });
      if (isRemoteMcpV2) {
        recordMcpTraceEvent({
          phase: 'error',
          sessionId: traceSessionId,
          method: traceMethod,
          auth: traceAuth,
          status: res.statusCode >= 400 ? res.statusCode : 500,
          requestId: traceRequestId,
          query: discoveryTrace.query,
          filter: discoveryTrace.filter,
          toolName: rpcMethod === 'tools/call' ? (req.body?.params?.name || 'unknown') : null,
          errorCode: err?.code ?? err?.error?.code ?? 'unknown',
          errorShape: getMcpErrorShape(err),
        });
      }
      console.error(`[mcp] Error (session=${sessionId?.slice(0, 8) ?? 'none'}):`, err?.message);
      log(`[MCP POST] ERROR session=${sessionId || '(none)'}: ${err?.message}`);
      if (!res.headersSent) res.status(500).json({ error: 'MCP server error' });
    } finally {
      // Always close the ephemeral transport. The shared server stays alive.
      transport.close().catch(() => {});
    }
      } finally {
        // This barrier represents the actual handler promise, not the socket.
        // A disconnected client cannot make DELETE remove a worktree while the
        // abandoned tool execution is still settling.
        releaseMcpToolCall();
      }
    } finally {
      if (admission && !sessions.has(sessionId)) admission.release();
      req.off?.('aborted', markRequestDisconnected);
      res.off?.('close', markRequestDisconnected);
    }
  }

  // ── MCP v2 remote auth gate ──
  // Localhost always passes unchanged. Remote connections must present a valid
  // Bearer token from config.tokens, unless the hidden Developer Tools temporary
  // bypass is active and backed by the local Founder Pro override.
  async function mcpV2Auth(req, res, next) {
    const auth = req.headers.authorization;
    const incomingToken = (auth && auth.startsWith('Bearer ')) ? auth.slice(7) : null;
    // CRIT-003: after the isLocalhost() fix, isLocalhost(req) already
    // returns false for tunnel-forwarded requests (the header makes them
    // non-localhost). The explicit `x-orbit-tunneled !== '1'` belt-and-
    // suspenders below makes the intent unambiguous regardless of how
    // isLocalhost is later refactored: never skip the bearer challenge
    // when X-Orbit-Tunneled is present.
    // Preserve broad loopback trust only for the legacy tokenless path. Once a
    // caller presents a bearer, localhost is no longer an authentication bypass.
    if (shouldBypassMcpV2BearerAuth({
      hasBearer: Boolean(incomingToken),
      isLocal: isLocalhost(req),
      isTunneled: req.headers['x-orbit-tunneled'] === '1',
    })) return next();
    const { protectedResourceUrl } = _getMcpDiscoveryUrls();
    const challenge = `Bearer realm="Orbit MCP", error="invalid_token", resource_metadata="${protectedResourceUrl}"`;
    const sendUnauthorized = () => res
      .set('WWW-Authenticate', challenge)
      .set('X-Orbit-MCP-Auth-Status', 'unauthenticated')
      .status(401).json({
      error: 'MCP_AUTH_REQUIRED',
      message: 'Orbit MCP connection is unauthenticated. Refresh or re-pair the client with a current bearer token.',
    });
    const traceSessionId = req.headers['mcp-session-id']?.toString() || req.remoteMcpTraceSessionId || null;
    const traceMethod = normalizeRemoteMcpTraceMethod(req.body?.method);
    const traceRequestId = getMcpRequestId(req.body);
    const discoveryTrace = getMcpDiscoveryTrace(req.body?.params);
    const traceAuthEvent = (auth, status, wwwAuthenticate = status === 401) => {
      if (req.path === '/mcp-v2') {
        recordMcpTraceEvent({
          phase: 'auth',
          sessionId: traceSessionId,
          method: traceMethod,
          auth,
          status,
          wwwAuthenticate,
          requestId: traceRequestId,
          query: discoveryTrace.query,
          filter: discoveryTrace.filter,
        });
      }
    };
    const expectedAlgorithms = ['HS256'];
    if (incomingToken) {
      let result = await validateMcpV2HashedBearer(config, incomingToken);
      if (!result.ok) {
        // Project credentials can be issued after the MCP server is mounted.
        // Refresh only the shared hashed-token collection; never cache plaintext.
        try {
          const persistedConfig = loadConfig();
          result = await validateMcpV2HashedBearer(persistedConfig, incomingToken);
          if (result.ok) config.tokens = persistedConfig.tokens;
        } catch {
          // Preserve the original rejection when persisted config is unavailable.
        }
      }
      if (result.ok) {
        req.orbitMcpTokenEntry = result.entry;
        req.remoteMcpValidatedBearer = true;
        req.orbitMcpAuthorization = resolveMcpRequestAuthorization({
          tokenEntry: result.entry,
          bearerPresented: true,
          bearerValidated: true,
          headers: req.headers,
          isSocketLocal: isSocketLoopback(req),
          isTunneled: req.headers['x-orbit-tunneled'] === '1',
        });
        req.remoteMcpAuthTrace = 'orbit-bearer-accepted';
        traceAuthEvent('orbit-bearer-accepted', 200, false);
        return next();
      }
    }
    if (incomingToken && getCachedOauthSecret()) {
      const normalize = url => String(url || '').replace(/\/+$/, '').toLowerCase();
      const expectedAud = _getOnboardingUrls().orbitUrl;
      const normalizedExpectedAud = normalize(expectedAud);
      const decodedJwt = (() => {
        try {
          const decoded = jwt.decode(incomingToken);
          return decoded && typeof decoded === 'object' && !Array.isArray(decoded) ? decoded : null;
        } catch {
          return null;
        }
      })();
      const logJwtRejection = (stage, err, payload = decodedJwt) => {
        log('[mcpV2Auth-debug] ' + JSON.stringify({
          stage,
          expectedAud,
          expectedAudNormalized: normalizedExpectedAud,
          decodedAud: payload?.aud ?? null,
          decodedIss: payload?.iss ?? null,
          error: {
            name: err?.name || 'Error',
            message: err?.message || String(err),
            stack: err?.stack || null,
          },
        }));
      };
      let payload;
      try {
        payload = jwt.verify(incomingToken, getCachedOauthSecret(), {
          algorithms: expectedAlgorithms,
          clockTolerance: 30,
        });
      } catch (err) {
        logJwtRejection('verify_failed', err);
        traceAuthEvent('rejected', 401, true);
        return sendUnauthorized();
      }

      const canonicalAud = normalizedExpectedAud;
      const rawAud = Array.isArray(payload?.aud) ? payload.aud[0] : payload?.aud;
      const claimAud = normalize(rawAud);
      const audAccepted = claimAud === canonicalAud || claimAud === `${canonicalAud}/mcp-v2`;
      if (payload?.iss !== 'https://api.sivants.com' || !audAccepted) {
        logJwtRejection('claims_mismatch', new Error(`JWT claims rejected: iss=${payload?.iss || 'null'} aud=${claimAud || 'null'} expectedAud=${canonicalAud}`), payload);
        traceAuthEvent('rejected', 401, true);
        return sendUnauthorized();
      }

      req.authContext = { accountId: payload.sub, scope: payload.scope, authMethod: 'oauth_jwt' };
      req.orbitMcpAuthorization = resolveMcpRequestAuthorization({
        bearerPresented: true,
        bearerValidated: true,
        jwtClaims: req.authContext,
        headers: req.headers,
        isSocketLocal: isSocketLoopback(req),
        isTunneled: req.headers['x-orbit-tunneled'] === '1',
      });
      if (req.orbitMcpAuthorization.authority !== 'operator') {
        logJwtRejection('account_mismatch', new Error(req.orbitMcpAuthorization.reason), payload);
        traceAuthEvent('rejected', 401, true);
        return sendUnauthorized();
      }
      req.remoteMcpAuthTrace = 'oauth-jwt-accepted';
      req.remoteMcpValidatedBearer = true;
      traceAuthEvent('oauth-jwt-accepted', 200, false);
      return next();
    }
    if (incomingToken) {
      traceAuthEvent('rejected', 401, true);
      return sendUnauthorized();
    }
    const ip = req.ip || req.connection?.remoteAddress || 'unknown';
    const bypass = getRemoteMcpDevBypassStatus({ persistExpiration: true });
    const oauthDebugForcesAuth = req.headers['x-orbit-oauth-debug-test'] === '1'
      && req.headers['x-orbit-internal-token'] === _internalServerToken;
    if (oauthDebugForcesAuth) {
      traceAuthEvent('rejected', 401, true);
      return sendUnauthorized();
    }
    if (bypass.active) {
      req.remoteMcpDevBypass = true;
      req.remoteMcpAuthTrace = 'dev-bypass-accepted';
      traceAuthEvent('dev-bypass-accepted', 200, false);
      console.warn('[mcp-dev-bypass] remote MCP request allowed (manual bypass active)');
      log('[mcp-dev-bypass] remote MCP request allowed (manual bypass active)');
      res.set('X-Auth-Warning', 'Remote MCP dev bypass active');
      return next();
    }
    traceAuthEvent('unauthenticated', 401, true);
    return sendUnauthorized();
  }

  const mcpV2IncomingTrace = (req, _res, next) => {
    const bypass = getRemoteMcpDevBypassStatus({ persistExpiration: false });
    const source = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || req.connection?.remoteAddress || 'unknown';
    const sessionId = req.headers['mcp-session-id']?.toString() || null;
    const method = normalizeRemoteMcpTraceMethod(req.body?.method);
    const traceClientInfo = req.body?.method === 'initialize' ? getRemoteMcpClientInfo(req.body?.params) : null;
    const traceRequestId = getMcpRequestId(req.body);
    const discoveryTrace = getMcpDiscoveryTrace(req.body?.params);
    req.remoteMcpTraceSessionId = sessionId;
    logMcpJson('[mcp-v2-incoming]', {
      method: req.method,
      rpcMethod: req.body?.method || null,
      requestId: traceRequestId,
      query: discoveryTrace.query,
      filter: discoveryTrace.filter,
      source,
      authHeaderPresent: Boolean(req.headers.authorization || req.headers.Authorization),
      accept: req.headers.accept || 'absent',
      contentType: req.headers['content-type'] || 'absent',
      tunneled: req.headers['x-orbit-tunneled'] || 'absent',
      mcpDevBypassActive: Boolean(bypass.active),
    });
    if (!isLocalhost(req) || req.headers['x-orbit-tunneled'] === '1') {
      recordMcpTraceEvent({
        phase: 'received',
        sessionId,
        method,
        auth: 'pending',
        status: 0,
        clientName: traceClientInfo?.name || null,
        clientVersion: traceClientInfo?.version || null,
        requestId: traceRequestId,
        query: discoveryTrace.query,
        filter: discoveryTrace.filter,
      });
    }
    next();
  };

  app.post('/mcp',    handleMcpPost);
  app.post('/mcp-v2', mcpV2IncomingTrace, mcpV2Auth, handleMcpPost);
  app.get('/mcp-v2/schema-version', mcpV2IncomingTrace, (_req, res) => {
    res.json({
      schemaVersion: mcpSchemaVersion.schemaVersion,
      updatedAt: mcpSchemaVersion.updatedAt,
    });
  });

  const handleMcpGet = (req, res) => {
    const acceptHeader = req.headers['accept'] || '';
    const sessionId = req.headers['mcp-session-id']?.toString() || req.remoteMcpTraceSessionId || null;
    const isRemoteMcpV2 = req.path === '/mcp-v2' && (!isLocalhost(req) || req.headers['x-orbit-tunneled'] === '1');
    const traceAuth = req.remoteMcpAuthTrace || 'unknown';

    if (acceptHeader.includes('text/event-stream')) {
      const releaseSseSession = retainMcpSseSession(sessionId);
      log(`[MCP GET] Accept=${acceptHeader} → 200 event-stream session=${sessionId || '(none)'}`);
      if (isRemoteMcpV2) {
        recordMcpTraceEvent({
          phase: 'response',
          sessionId,
          method: 'other',
          auth: traceAuth,
          status: 200,
        });
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': orbit stream ready\n\n');

      const heartbeat = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.write(': heartbeat\n\n');
        }
      }, 25000);

      const cleanup = () => {
        clearInterval(heartbeat);
        releaseSseSession();
      };
      req.on('aborted', cleanup);
      res.on('finish', cleanup);
      res.on('close', cleanup);
      return;
    }

    log(`[MCP GET] Accept=${acceptHeader || '(none)'} → 405`);
    res.set('Allow', 'POST, DELETE, OPTIONS');
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'GET not supported. Use POST for all MCP requests.' }, id: null });
  };
  const handleMcpDelete = async (req, res) => {
    const sessionId = req.headers['mcp-session-id']?.toString();
    log(`[MCP DELETE] session=${sessionId || '(none)'}`);
    console.log(`[mcp] DELETE session=${sessionId?.slice(0, 8)}…`);
    if (sessionId && sessions.has(sessionId)) {
      // Capture the live generation before removing the registry entry. A
      // concurrent stale-id POST then either cancels this cleanup before its
      // destructive boundary or waits for an already-started removal to
      // settle before it can provision the session again.
      const cleanupToken = mcpSessionEvictionFence.captureEviction(sessionId);
      sessions.delete(sessionId);
      const cleanupLease = mcpSessionEvictionFence.beginCleanup(cleanupToken);
      const cleanupStillCurrent = () => cleanupLease?.isCurrent?.() === true;
      let cleanup;
      try {
        // The lease is acquired before waiting, so POST admission cannot add a
        // new call behind DELETE. Only calls already running can hold this
        // barrier, and execution settlement releases it. A call which was
        // already running may track the session after DELETE's first removal,
        // so erase that late write once the execution barrier has drained.
        if (cleanupLease) {
          await mcpSessionToolCalls.waitForDrain(sessionId);
          sessions.delete(sessionId);
        }
        cleanup = cleanupLease
          ? await endAllSessionWorktrees({
            sessionId,
            shouldContinue: cleanupStillCurrent,
            enterDestructive: () => cleanupStillCurrent() && cleanupLease.enterDestructive(),
          })
          : [];
      } catch (error) {
        cleanup = [{
          ok: false,
          reason: 'cleanup-exception',
          error: error?.message || String(error),
        }];
      } finally {
        cleanupLease?.finish?.();
      }
      console.log(`[mcp] Session removed: ${sessionId.slice(0, 8)}… (${sessions.size} remaining)`);
      res.status(200).json({ ok: cleanup.every(result => result.ok), worktrees: cleanup });
    } else {
      res.status(404).json({ error: 'Session not found' });
    }
  };
  app.get('/mcp', handleMcpGet);
  app.get('/mcp-v2',    mcpV2IncomingTrace, mcpV2Auth, handleMcpGet);
  app.delete('/mcp', handleMcpDelete);
  app.delete('/mcp-v2', mcpV2IncomingTrace, mcpV2Auth, handleMcpDelete);

  function isMcpSessionWorktreeClaimed(kind, sessionId) {
    if (String(kind || '') !== 'external-agent') return false;
    const id = String(sessionId || '').trim();
    if (!id) return false;
    // #7179a — a registered working session claims its workspace regardless of
    // transport state. Its owner pid is dead after an Orbit restart and no
    // transport is connected between calls, so without this the orphan sweep
    // would reclaim a workspace whose handle is still valid and whose work is
    // not yet integrated.
    if (mcpWorkingSessions.isWorkspaceClaimed(kind, id)) return true;
    return sessions.has(id)
      || currentMcpToolCallSessionIds().has(id)
      || currentMcpSseSessionIds().has(id);
  }

  return {
    resolveApolloWorkspace: createApolloWorkspaceResolver({ registry: mcpWorkingSessions, projects: () => config.projects || {}, getNode: getWorkingSessionNode, provision: provisionSessionWorktree }),
    getMcpSessionCount,
    getMcpActivitySnapshot,
    isMcpSessionWorktreeClaimed,
    registerPluginTool,
    queuePluginPrompt,
    getPluginQueuedPrompt,
    findPluginQueuedPromptByExternalRef,
    // #2242a — exposed so server.js can register it with the relay client.
    // Relay-originated mcp:tool:call messages dispatch through this exact
    // function, so Node MCP reuses the Individual MCP handler code path with
    // zero tool-logic duplication.
    executeMcpTool,
    listRelayMcpTools: (_params, options = {}) => ({
      tools: filterMcpToolsForAuthorization(registeredTools, options.authorization),
    }),
  };
}
