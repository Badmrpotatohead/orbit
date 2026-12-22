import { validatePromptHeader } from '../prompt-contract.js';
import { getSwarmRuntime } from '../swarm-runtime.js';
// ============================================================
// Orbit — Agent Sessions HTTP + WebSocket surface
// ============================================================
// The renderer's only way to reach a Session. Everything here is deliberately thin:
// the authority lives in src/agent-sessions/, and this module's job is to expose it
// without adding a second opinion about who may do what.
//
// Two properties this layer must not break:
//
//   1. The renderer never supplies a frame id, a sequence, an epoch or a lease. It
//      sends bytes; `session-runtime.js` mints the trusted identity. Invariant I6
//      requires ids come from trusted Orbit input code, and a renderer is untrusted.
//   2. A refusal is a first-class response, not an error. The outcome matrix
//      refusing a launch is a normal product state the UI has to explain honestly,
//      so `/admission` exists to ask BEFORE offering a button that would fail.

import { existsSync, mkdirSync, watch } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { log } from '../logger.js';
import { installNoteWaker } from '../note-wake.js';
import { createRetainedReviewCoordinator, deepReviewReadiness } from '../retained-review.js';
import { REVIEW_API_RUNNER } from '../agent-sessions/review-api-adapter.js';
import { bindRetainedReview } from '../agent-sessions/session-runtime.js';
import { getSecret } from '../vault.js';
import { readStandardReview } from '../prompt-review-store.js';
import { dirname, join, resolve } from 'node:path';

import { orbitDir } from '../paths.js';
// #7586 — publishing a review state change goes through the queue's own mutation
// path (cache invalidation + SSE), never a parallel one. queue.js does not import
// this module, so this edge cannot form an import cycle.
import { _broadcastQueueChanged } from '../queue.js';
import { getProject, loadConfig } from '../config.js';
import { ensureAgentSessionsSchema, openAgentSessionsDatabase } from '../agent-sessions/schema.js';
import { deleteRemoteBinding, readRemoteBindings, reconcileRemoteBindings, saveRemoteBinding } from '../agent-sessions/remote-bindings.js';
import { getContentKey, contentKeyBackendError, decryptContent } from '../agent-sessions/content-crypto.js';
import { surfaceComparison, describeSurface, SURFACE_KINDS, BILLING_SOURCES } from '../agent-sessions/session-identity.js';
import { captureSessionBase, computeSessionChanges, readSessionFileDiff, summarizeChanges } from '../agent-sessions/session-changes.js';
import { fullAccessDisclosureLines } from '../agent-sessions/capability-grant.js';
import { resolveConfigIsolation } from '../agent-config-isolation.js';
import {
  runnerReadiness,
  runnerReadinessMessage,
  configIsolationFor,
  recordingSupportFor,
  structuredModeSupportFor,
  defaultChannelModeFor,
  AGENT_SESSION_CONFIG_DIR_NAME,
  RECORDED_IMPLEMENTATION_GATES,
  recordedLaunchEnvironment,
  LAUNCH_VENDOR_POLICY_DISCLOSURES,
} from '../agent-sessions/recorded-outcomes.js';
import { agentPermissionConfigFor } from '../agent-sessions/agent-permission-config.js';
import {
  PROJECT_RECORDING_MODES,
  recordingPreferences,
  resolveRecordingPreference,
  setGlobalRecordingDefault,
  setProjectRecordingMode,
} from '../agent-sessions/recording-preferences.js';
import {
  lastUsedPreferences,
  recordLastUsedAgent,
  recordLastUsedChannelMode,
  recordLastUsedModel,
  recordLastUsedWorkspace,
} from '../agent-sessions/last-used.js';
import { VENDOR_DEFAULT_MODEL_IDS } from '../apollo-model-catalog.js';
import { CAPTURE_ADMISSION, evaluateRunnerCaptureAdmission } from '../agent-sessions/auth-boundary.js';
import { agentDefaultResolutionForLaunch, assertModelSupportsTools, checkConfigModelReachability, explicitLaunchModelId, runnerDefaultModelId, runnerDefaultModelIdAsync, runnerModelCatalogue, toolCapableModelsFor } from '../agent-sessions/runner-model-catalog.js';
import { agentSessionsAvailability, agentSessionsWithheldMessage } from '../agent-sessions/availability.js';
import { sanitizeForDisplay, sanitizePath, sanitizeSearchResult, sanitizeTitle } from '../agent-sessions/hostile-text.js';
import {
  BEST_EFFORT_DELETION_CLAIM,
  deleteTranscript,
  readSessionEvents,
  readSessionTitle,
  readRecordedRecovery,
  resolveReattachGrade,
  searchTranscript,
  setSessionTitle,
} from '../agent-sessions/transcript-store.js';
import {
  SAVE_AS_FORMATS,
  advanceSaveAsOperation,
  assertParentOutsideOrbitRoots,
  createSaveAsOperation,
  probeDestinationPrimitives,
  publishNoReplace,
  renderJsonlExport,
  renderTextExport,
  writePartial,
} from '../agent-sessions/save-as.js';
import { readVendorConversationCapture, vendorResumeSupportFor } from '../agent-sessions/session-manager.js';
import { getCodingRunnerDefinition } from '../coding-runner-registry.js';
import { resolveHarnessExecutable } from '../agent-harness-runtime.js';
import {
  enqueue as queueEnqueue,
  getDb as getQueueDb,
  editPendingPrompt,
} from '../queue.js';
import {
  DIRECT_EDITS_DISCLOSURE,
  PROVENANCE_LABELS,
  approveCandidate,
  buildDestinationBinding,
  candidateExpiryLabel,
  candidateRefusalCopy,
  claimTransfer,
  commitTransferToPipeline,
  failTransferForInvalidDestination,
  computeApprovalSubjectDigest,
  computeDestinationConfigRevision,
  createCandidate,
  destinationBindingDigest,
  discardCandidate,
  editCandidate,
  listCandidates,
  readCandidate,
  reconcileTransfer,
} from '../agent-sessions/pipeline-candidate.js';

const UNSUPPORTED_AGENT_SESSION_RUNNERS = Object.freeze(new Set(['codewhale']));
const MOBILE_VIEWER_DISCLOSURE = 'Session content can be shown on your paired phone. A Session can be started from your paired phone.';

const AGENT_SESSION_DISCOVERY_REFRESH_MS = 30_000;
const _agentSessionDiscoveryCache = {
  value: null,
  error: null,
  refresh: null,
  interval: null,
  debounce: null,
  watchers: [],
  watchedPaths: new Set(),
  reviewReady: null,
  reviewPreferences: null,
};
const _agentSessionSetupCache = new Map();

function refreshAgentSessionSetupCache() {
  for (const runnerId of agentSessionRunnerIds()) {
    const agentId = runnerId === 'claude' ? 'claude-code' : runnerId;
    try { _agentSessionSetupCache.set(agentId, agentSessionSetupPayload('', agentId)); }
    catch { /* discovery remains available even if setup preview is not */ }
  }
}

function agentSessionSetupPayload(projectId = '', agentId = 'claude-code') {
  let plan = null;
  try {
    plan = recordedLaunchEnvironment({ orbitDir, baseEnv: process.env, runnerId: agentId });
  } catch { plan = null; }
  return {
    access: {
      choice: { id: 'full_access', label: 'Full Access' },
      disclosures: [...fullAccessDisclosureLines({ normalConfiguration: plan?.authPlan.runnerId === 'claude' && !plan.isolated }), ...LAUNCH_VENDOR_POLICY_DISCLOSURES],
      unavailableExplanation: 'Project Access is not available because Orbit has not proved that boundary yet.',
    },
    configuration: plan ? {
      choice: plan.isolated
        ? { id: 'isolated', label: 'Isolated Session configuration' }
        : { id: 'shared', label: `Your existing ${plan.authPlan.label} login` },
      agentId,
      vendor: plan.authPlan.vendor,
      isolated: plan.isolated,
      reusesExistingLogin: plan.reusesExistingLogin,
      expectSignIn: plan.expectSignIn,
      mode: plan.authPlan.mode,
      reason: plan.authPlan.reason,
      headline: plan.disclosure,
      disclosures: plan.disclosureLines,
      environmentNeutralised: plan.neutralised,
      unavailableExplanation: plan.isolated
        ? 'Agent Sessions use an isolated configuration here because Orbit can give this agent its own credential without disturbing the login you already have.'
        : 'An isolated configuration is not offered for this agent, because isolating it would start the Session signed out while your terminal stayed signed in.',
    } : {
      choice: { id: 'isolated', label: 'Isolated Session configuration' },
      unavailableExplanation: 'Orbit could not work out this agent’s configuration plan, so it will not claim one.',
    },
    recording: {
      decidedAtLaunch: true,
      canStopDuringSession: true,
      canRestartDuringSession: false,
      defaultPreferenceAvailable: true,
      defaultPreferenceScope: 'global with a per-project override',
      explanation: 'Recording is chosen before the Session starts. If it stops, it cannot resume within that Session.',
      launchDisclosure: recordingLaunchDisclosure(projectId, agentId),
    },
    mobileViewer: {
      gate: RECORDED_IMPLEMENTATION_GATES.mobileViewer,
      phase: 'LAN_VIEWER',
      disclosure: MOBILE_VIEWER_DISCLOSURE,
      relayAvailable: false,
      rawTerminalAvailable: false,
    },
    provenance: {
      directSession: PROVENANCE_LABELS.DIRECT_SESSION,
      preparedCandidate: PROVENANCE_LABELS.PREPARED,
      approvedCandidate: PROVENANCE_LABELS.APPROVED,
      transferredCandidate: PROVENANCE_LABELS.TRANSFERRED,
      pipelineExecution: PROVENANCE_LABELS.PIPELINE,
      directEditsDisclosure: DIRECT_EDITS_DISCLOSURE,
    },
    deletion: { claim: BEST_EFFORT_DELETION_CLAIM },
    lastUsed: lastUsedPreferences(),
    billing: (() => {
      const surface = describeSurface({
        kind: SURFACE_KINDS.AGENT_SESSION,
        billingSource: BILLING_SOURCES.UNKNOWN,
      });
      return { source: surface.billingSource, established: false, line: surface.billingLine };
    })(),
    computedAt: Date.now(),
  };
}

function agentSessionRunnerIds() {
  return runnerReadiness().map(entry => entry.runnerId);
}

function agentSessionDiscoveryWatchTargets() {
  const targets = new Set([join(orbitDir, AGENT_SESSION_CONFIG_DIR_NAME)]);
  for (const runnerId of agentSessionRunnerIds()) {
    try {
      const plan = resolveConfigIsolation({ runnerId, env: process.env });
      if (plan.sharedConfigDir) targets.add(plan.sharedConfigDir);
      if (plan.credentialPath) targets.add(dirname(plan.credentialPath));
      const permission = agentPermissionConfigFor(runnerId, { orbitDir });
      if (permission?.filePath) targets.add(dirname(permission.filePath));
    } catch { /* the next interval refresh remains authoritative */ }
  }
  return [...targets].map(target => existsSync(target) ? target : dirname(target));
}

function scheduleAgentSessionDiscoveryRefresh() {
  if (_agentSessionDiscoveryCache.debounce) return;
  _agentSessionDiscoveryCache.debounce = setTimeout(() => {
    _agentSessionDiscoveryCache.debounce = null;
    refreshAgentSessionSetupCache();
    void refreshAgentSessionDiscovery();
  }, 250);
  _agentSessionDiscoveryCache.debounce.unref?.();
}

function ensureAgentSessionDiscoveryWatchers() {
  for (const target of agentSessionDiscoveryWatchTargets()) {
    if (_agentSessionDiscoveryCache.watchedPaths.has(target) || !existsSync(target)) continue;
    try {
      const watcher = watch(target, { persistent: false }, scheduleAgentSessionDiscoveryRefresh);
      watcher.on('error', () => {});
      watcher.unref?.();
      _agentSessionDiscoveryCache.watchers.push(watcher);
      _agentSessionDiscoveryCache.watchedPaths.add(target);
    } catch { /* the interval remains authoritative */ }
  }
}

async function computeAgentSessionDiscovery({ reviewReady, reviewPreferences }) {
  if (typeof reviewReady !== 'function' || typeof reviewPreferences !== 'function') {
    throw new Error('agent discovery review callbacks are unavailable');
  }
  const configRoot = join(orbitDir, AGENT_SESSION_CONFIG_DIR_NAME);
  const presence = new Map();
  for (const entry of runnerReadiness()) {
    let present = null;
    try {
      const definition = getCodingRunnerDefinition(entry.runnerId);
      if (definition) {
        const resolved = await resolveHarnessExecutable(definition);
        present = Boolean(resolved?.command);
      }
    } catch { present = null; }
    presence.set(entry.runnerId, present);
  }
  await Promise.all(runnerReadiness().map(entry => runnerDefaultModelIdAsync({ runnerId: entry.runnerId })
    .catch(() => null)));
  const agents = runnerReadiness().map((entry) => {
    const isolation = configIsolationFor(entry.runnerId);
    let signedIn = null;
    let authPlan = null;
    let launchPlan = null;
    try {
      authPlan = resolveConfigIsolation({ runnerId: entry.runnerId, env: process.env });
      launchPlan = recordedLaunchEnvironment({ orbitDir, baseEnv: process.env, runnerId: entry.runnerId });
      if (signedIn !== true && authPlan.credentialPath) signedIn = authPlan.credentialPresent;
      if (signedIn !== true && launchPlan.credential.hasCredential) signedIn = true;
    } catch { authPlan = null; launchPlan = null; }
    const structured = structuredModeSupportFor(entry.runnerId);
    const permissionConfig = agentPermissionConfigFor(entry.runnerId, { orbitDir });
    let permissionRules = null;
    try {
      const read = permissionConfig?.read();
        permissionRules = permissionConfig ? {
        file: permissionConfig.file,
        filePath: permissionConfig.filePath,
        format: permissionConfig.format,
        section: permissionConfig.section,
        availability: permissionConfig.availability,
          text: read?.text || '',
          silencesAsk: read?.silencesAsk || null,
          seededOrbitReadRules: read?.seededOrbitReadRules || [],
          alwaysAllowRules: read?.alwaysAllowRules || [],
      } : null;
    } catch (error) {
      permissionRules = permissionConfig ? {
        file: permissionConfig.file,
        filePath: permissionConfig.filePath,
        format: permissionConfig.format,
        section: permissionConfig.section,
        availability: { editable: false, reason: `Could not read this agent’s permission rules: ${error.message}` },
        text: '', silencesAsk: null,
      } : null;
    }
    const definition = getCodingRunnerDefinition(entry.runnerId);
    const runnerProviders = definition ? [...(definition.providers || [])] : [];
    return {
      ...entry,
      launchReason: runnerReadinessMessage(entry),
      recordingSupported: recordingSupportFor(entry.runnerId).supported,
      providers: runnerProviders,
      supportedModels: definition ? [...(definition.supportedModels || [])] : [],
      defaultModelId: runnerDefaultModelId({ runnerId: entry.runnerId })
        || VENDOR_DEFAULT_MODEL_IDS[runnerProviders[0]]
        || null,
      executablePresent: presence.has(entry.runnerId) ? presence.get(entry.runnerId) : null,
      configIsolationVerified: isolation.verified === true,
      authPlanMode: authPlan?.mode || null,
      authPlanReason: launchPlan ? launchPlan.disclosure : (authPlan?.reason || null),
      reusesExistingLogin: launchPlan ? launchPlan.reusesExistingLogin : null,
      expectSignIn: launchPlan ? launchPlan.expectSignIn : null,
      neutralisedCredentialVars: launchPlan ? [...launchPlan.credential.neutralisedCredentialVars] : [],
      signedIn,
      structuredMode: {
        supported: structured.supported === true,
        measuredCliVersion: structured.measuredCliVersion ?? null,
        reason: structured.reason ?? null,
        structuredSurfaces: structured.structuredSurfaces ? [...structured.structuredSurfaces] : null,
        measuredOn: structured.measuredOn ?? null,
        // #7641. A conversation surface that is a SEPARATE vendor mode has to say so on
        // the screen that offers it, so the sheet names the mode instead of implying the
        // CLI itself grew a conversation. Null for a runner whose conversation IS its
        // interactive mode, where there is nothing extra to disclose.
        label: structured.label ?? null,
        vendorStability: structured.vendorStability ?? null,
        separateFromInteractiveCli: structured.separateFromInteractiveCli === true,
        // #7642. When a runner's separate structured mode has been MEASURED and refused,
        // the sheet says which measurement refused it instead of "not available yet",
        // which reads as "nobody has looked". Null for every runner without such a
        // measurement, and never populated for a supported one.
        refusalNote: structured.supported === true ? null : (structured.refusalNote ?? null),
        blockingGate: structured.supported === true ? null : (structured.blockingGate ?? null),
      },
      // Which surface the sheet opens on before the person chooses. A capability is not a
      // preselection: Codex's app-server mode is offered and named, and the terminal stays
      // its default until the operator flips it.
      defaultChannelMode: defaultChannelModeFor(entry.runnerId),
      billing: 'your own subscription with this vendor',
      permissionRules,
    };
  });
  for (const agent of agents) agent.deepReview = deepReviewReadiness({
    runnerId: agent.runnerId, sessionsAvailable: true, authSource: 'subscription', model: agent.defaultModelId,
  });
  let reviewAgentReadiness;
  try {
    reviewAgentReadiness = reviewReady({ ...reviewPreferences(), runnerId: REVIEW_API_RUNNER, authSource: 'byok_api' });
  } catch {
    reviewAgentReadiness = { supported: false, reason: 'The credential store is unavailable.' };
  }
  const reviewAgents = [{ runnerId: REVIEW_API_RUNNER, label: 'Anthropic API review', reviewOnly: true,
    launchable: false, executablePresent: true, providers: ['anthropic'], defaultModelId: null,
    deepReview: reviewAgentReadiness,
    billing: 'your Anthropic API key', structuredMode: { supported: true },
  }];
  return { agents, reviewAgents, configRoot, recordingPreferences: recordingPreferences(), computedAt: Date.now() };
}

async function refreshAgentSessionDiscovery({ reviewReady, reviewPreferences } = {}) {
  if (_agentSessionDiscoveryCache.refresh) return _agentSessionDiscoveryCache.refresh;
  _agentSessionDiscoveryCache.refresh = computeAgentSessionDiscovery({
    reviewReady: reviewReady || _agentSessionDiscoveryCache.reviewReady,
    reviewPreferences: reviewPreferences || _agentSessionDiscoveryCache.reviewPreferences,
  })
    .then(value => {
      _agentSessionDiscoveryCache.value = value;
      _agentSessionDiscoveryCache.error = null;
      ensureAgentSessionDiscoveryWatchers();
      return value;
    })
    .catch(error => {
      _agentSessionDiscoveryCache.error = String(error?.message || error);
      throw error;
    })
    .finally(() => { _agentSessionDiscoveryCache.refresh = null; });
  return _agentSessionDiscoveryCache.refresh;
}

function startAgentSessionDiscovery({ reviewReady, reviewPreferences }) {
  _agentSessionDiscoveryCache.reviewReady = reviewReady;
  _agentSessionDiscoveryCache.reviewPreferences = reviewPreferences;
  if (!_agentSessionDiscoveryCache.interval) {
    _agentSessionDiscoveryCache.interval = setInterval(() => {
      refreshAgentSessionSetupCache();
      void refreshAgentSessionDiscovery({ reviewReady, reviewPreferences }).catch(() => {});
    }, AGENT_SESSION_DISCOVERY_REFRESH_MS);
    _agentSessionDiscoveryCache.interval.unref?.();
  }
  void refreshAgentSessionDiscovery({ reviewReady, reviewPreferences }).catch(() => {});
}
import {
  attachViewer,
  endAgentSession,
  getLiveSession,
  startIdleSweep,
  ensureAgentSessionSlot,
  inspectLaunchAdmission,
  listAgentSessions,
  probeSessionLiveness,
  sessionChrome,
  CHANNEL_MODES,
  startAgentSession,
  requestHandoffWrite,
  dismissHandoffTrigger,
  deliverFirstMessage,
  hasFreeAgentSessionSlot,
  wakeTargetState,
  deliverWakeMessage,
  verifyAgentSessionWakeToken,
  setSessionHandoff,
  notifySessionHandoff,
} from '../agent-sessions/session-runtime.js';
import {
  loadAgentSessionsSettings,
  saveAgentSessionsSettings,
  resetHandoffProtocolToDefault,
  resolveHandoffProtocolForProject,
  buildHandoffWriteMessage,
  DEFAULT_HANDOFF_THRESHOLD_PCT,
} from '../agent-sessions/handoff-protocol-settings.js';
import { updateCategorizedHandoff } from '../handoff.js';
import { describeNodePath } from '../agent-sessions/node-authority.js';
import { NODE_LINK_REQUESTS, nodeReadinessMessage } from '../agent-sessions/node-link.js';
import { bridgeRemoteAgentSession } from '../agent-sessions/remote-bridge.js';
import { createAgentSessionNodeHost } from '../agent-sessions/node-host.js';
import {
  createRemoteLink,
  fetchNodeReadiness,
  forwardLaunch,
  forwardSessionRequest,
  remoteSessions,
  resolveExplicitNodeOwner,
  fetchNodeProjects,
  fetchNodeHistory,
  resolveOwnerForWorkspace,
} from '../agent-sessions/node-session-service.js';

let _db = null;
let _contentKey = null;
// The desktop POST handler is the one launch authority. The paired-phone route
// calls this exact handler through `launchAgentSessionForMobile`; it must never
// grow a second set of runner, grant, recording, or process-start checks.
let _agentSessionLaunchHandler = null;

async function handleAgentSessionDiscoveryForWorkspace(req, res) {
  const owner = await resolveOwnerForWorkspace(String(req.query.root || '').trim());
  if (owner.refused) {
    res.status(409).json({
      refused: true, reason: owner.reason, message: owner.message,
      nodeLabel: owner.nodeLabel || null, ownerNodeId: owner.ownerNodeId || null,
      agents: [], reviewAgents: [],
    });
    return;
  }
  if (owner.remote) {
    const remote = await fetchNodeReadiness(owner);
    if (!remote || remote.refused) {
      res.status(409).json({
        refused: true,
        reason: remote?.reason || 'owner-node-offline',
        message: remote?.message || `Orbit could not read ${owner.nodeLabel}’s agents.`,
        nodeLabel: owner.nodeLabel, ownerNodeId: owner.ownerNodeId,
        agents: [], reviewAgents: [],
      });
      return;
    }
    res.json({
      ...remote,
      ownerNodeId: owner.ownerNodeId,
      nodeLabel: owner.nodeLabel,
      displayPath: owner.displayPath,
      remote: true,
      agents: (remote.agents || []).map((agent) => ({
        ...agent,
        nodeLabel: owner.nodeLabel,
        ownerNodeId: owner.ownerNodeId,
        launchReason: nodeReadinessMessage(agent, owner.nodeLabel) || agent.launchReason || null,
      })),
    });
    return;
  }
  const cached = _agentSessionDiscoveryCache.value;
  if (cached) return res.json(cached);
  return res.status(503).json({
    error: _agentSessionDiscoveryCache.error || 'Agent availability is still warming; retry shortly.',
    computedAt: null,
  });
}

/**
 * Run one Express handler in-process and collect its status and body.
 *
 * The paired phone has always used this shape to reach the launch handler without a
 * second launch authority; the owner-node host uses it for the same reason. A handler
 * invoked this way is the SAME function the HTTP route calls — same guards inside it,
 * same refusals, same sentences — so the node's answer to the desktop is the answer it
 * would have given a browser sitting on the node itself.
 */
export async function invokeAgentSessionRoute(handler, { params = {}, query = {}, body = {} } = {}) {
  if (typeof handler !== 'function') {
    return { statusCode: 501, body: { error: 'That Agent Sessions handler is not mounted.' } };
  }
  const response = {
    statusCode: 200,
    body: null,
    status(statusCode) { this.statusCode = statusCode; return this; },
    json(bodyValue) { this.body = bodyValue; return this; },
  };
  await handler({ params, query, body }, response);
  return response;
}

/**
 * #8480 — the brainstorm front door launches through this same handler. `internal`
 * carries the session's own brainstorm MCP entry; it is attached to the request
 * object, which no HTTP caller can set.
 */
export async function launchAgentSessionInternal(body, internal = null) {
  if (typeof _agentSessionLaunchHandler !== 'function') {
    return { status: 503, body: { ok: false, error: 'Agent Session launch authority is unavailable.' } };
  }
  const response = {
    statusCode: 200,
    body: null,
    status(statusCode) { this.statusCode = statusCode; return this; },
    json(bodyValue) { this.body = bodyValue; return this; },
  };
  await _agentSessionLaunchHandler({ params: {}, query: {}, body: body || {}, brainstormLaunch: internal, swarmLaunch: internal?.swarm || null }, response);
  return { status: response.statusCode, body: response.body };
}

// Orbit Swarm Phase 1 — wake-on-note relaunch. An ended Orbit-launched Session is
// started again with the vendor's own resume flag (the same Return path the
// sidebar uses) and the wake prompt is delivered as its first message. It keeps
// the original profile, project and agent; it never ends another Session to make
// room; and a Session with no resumable vendor memory is refused, never replaced
// by a fresh conversation.
function runnerIdForAgent(agentId) {
  const id = String(agentId || '').trim().toLowerCase();
  return id === 'claude-code' ? 'claude' : id;
}

export function agentSessionResumeSupported(sessionId) {
  try {
    const row = db().prepare('SELECT agent_id FROM agent_sessions WHERE session_id = ?').get(String(sessionId || ''));
    return Boolean(row) && vendorResumeSupportFor(runnerIdForAgent(row.agent_id)).supported;
  } catch {
    return false;
  }
}

export async function relaunchAgentSessionForWake(sessionId, text) {
  const id = String(sessionId || '').trim();
  const live = getLiveSession(id);
  if (live && !live.endedAt && !live.endInProgress) return { ok: false, reason: 'session-still-live' };
  if (typeof _agentSessionLaunchHandler !== 'function') return { ok: false, reason: 'launch-authority-unavailable' };
  if (!hasFreeAgentSessionSlot()) return { ok: false, reason: 'no-free-session-slot' };
  const row = db().prepare('SELECT session_id, project_id, agent_id, display_path_enc FROM agent_sessions WHERE session_id = ?').get(id);
  if (!row) return { ok: false, reason: 'session-not-found' };
  const runnerId = runnerIdForAgent(row.agent_id);
  if (!vendorResumeSupportFor(runnerId).supported) return { ok: false, reason: 'vendor-resume-unsupported' };
  const key = await contentKey();
  if (!key.ok) return { ok: false, reason: key.reason || 'content-key-unavailable' };
  const workspace = safeDecryptedPath(row, key.key);
  if (!workspace.readable || !workspace.value) return { ok: false, reason: 'workspace-unreadable' };
  const grant = db().prepare(`SELECT profile_kind FROM agent_session_capability_grants
    WHERE session_id = ? ORDER BY revision DESC LIMIT 1`).get(id);
  const identity = sessionProjectIdentity(workspace.value);
  const launchBody = {
    agentId: row.agent_id,
    workspaceRoot: workspace.value,
    projectId: identity.projectId,
    projectName: identity.projectName,
    profileKind: grant?.profile_kind || 'project_access',
    channelMode: structuredModeSupportFor(runnerId).supported ? CHANNEL_MODES.STRUCTURED : CHANNEL_MODES.PTY,
    returnFromSessionId: id,
    // The operator confirmed this Session's access when they first launched it;
    // the resumed conversation keeps that same profile.
    confirmationReceiptId: `note-wake:${id}:${Date.now()}`,
  };
  let launched;
  try { launched = await invokeAgentSessionRoute(_agentSessionLaunchHandler, { body: launchBody }); }
  catch (error) { return { ok: false, reason: String(error?.message || error) }; }
  const newSessionId = launched?.body?.sessionId;
  if (launched.statusCode >= 400 || launched.body?.ok === false || !newSessionId) {
    return { ok: false, reason: launched?.body?.reason || launched?.body?.error || 'launch-failed' };
  }
  let delivered;
  try { delivered = deliverFirstMessage(newSessionId, text); }
  catch (error) { delivered = { ok: false, reason: String(error?.message || error) }; }
  return delivered.ok
    ? { ok: true, sessionId: newSessionId }
    : { ok: false, reason: `resumed-but-not-delivered:${delivered.reason}`, sessionId: newSessionId };
}

export async function endAgentSessionById(sessionId, reason = 'ended') {
  return endAgentSession(db(), String(sessionId || ''), { reason });
}

export async function launchAgentSessionForMobile(body) {
  if (typeof _agentSessionLaunchHandler !== 'function') {
    return { statusCode: 503, body: { error: 'Agent Session launch authority is unavailable.' } };
  }
  return invokeAgentSessionRoute(_agentSessionLaunchHandler, { body: body || {} });
}

function agentSessionsDbPath() {
  return join(orbitDir, 'agent-sessions.db');
}

function db() {
  if (!_db) {
    _db = openAgentSessionsDatabase(agentSessionsDbPath());
    ensureAgentSessionsSchema(_db);
  }
  return _db;
}

function recordingLaunchDisclosure(projectId, agentId = 'claude-code') {
  // This is a present-tense setup preview only. startAgentSession() independently
  // evaluates the same gate after it has read the effective preference at launch.
  //
  // #7059: the credential to observe is the one the CHILD will read, which is no longer
  // always the isolated directory. Previewing the isolated path for a Session that will
  // share the existing login reported "not authenticated" for a Session that is in fact
  // signed in, and would have refused recording on a false reading.
  //
  // #7081: the preview must ask the same per-runner question startAgentSession() asks,
  // not a Claude-shaped stat. A preview that answered "authenticated" off a shared
  // store's pre-existing file, while the launch gate refuses, is the drift this pair of
  // call sites exists to avoid — and it would promise a recording the Session then
  // silently does not make.
  const runnerId = agentId === 'claude-code' ? 'claude' : String(agentId || '').trim().toLowerCase();
  const recordingSupport = recordingSupportFor(runnerId);
  const preference = resolveRecordingPreference(projectId);
  if (!recordingSupport.supported) {
    const recordingMessage = `This Session will not be recorded: recording is not yet proved for ${recordingSupport.label}.`;
    return {
      ...preference,
      recordingRequested: false,
      captureAdmission: CAPTURE_ADMISSION.REFUSED,
      captureReason: 'recording-not-proved-for-runner',
      recorded: false,
      message: `${recordingMessage} ${MOBILE_VIEWER_DISCLOSURE}`,
      mobileViewerDisclosure: MOBILE_VIEWER_DISCLOSURE,
    };
  }

  let plan = null;
  try {
    plan = recordedLaunchEnvironment({ orbitDir, baseEnv: process.env, runnerId: agentId });
  } catch { /* an unreadable plan refuses below rather than skipping the gate */ }
  const capture = preference.recordingRequested
    ? evaluateRunnerCaptureAdmission({
      runnerId: agentId,
      decision: plan?.authPlan || null,
      availability: plan?.credential || null,
      configDir: plan?.effectiveConfigDir || null,
    })
    : { admission: CAPTURE_ADMISSION.REFUSED, reason: 'recording-not-requested' };
  const recorded = preference.recordingRequested && capture.admission === CAPTURE_ADMISSION.ADMITTED;
  const recordingMessage = recorded
    ? 'This Session will be recorded.'
    : (preference.recordingRequested
      ? `This Session will not be recorded: ${capture.reason}.`
      : 'This Session will not be recorded: recording is off for this project.');
  return {
    ...preference,
    captureAdmission: capture.admission,
    captureReason: capture.reason,
    recorded,
    message: `${recordingMessage} ${MOBILE_VIEWER_DISCLOSURE}`,
    mobileViewerDisclosure: MOBILE_VIEWER_DISCLOSURE,
  };
}

/**
 * The content key is required even for an unrecorded Session, because grants,
 * workspace paths and display paths are encrypted regardless of transcript state.
 * If the OS credential store is unavailable the Session cannot start — it never
 * degrades to writing plaintext.
 */
async function contentKey() {
  if (_contentKey) return { ok: true, key: _contentKey };
  const resolved = await getContentKey();
  if (!resolved.ok) {
    return {
      ok: false,
      reason: resolved.reason,
      message: `Agent Sessions cannot start: the operating system credential store is unavailable (${resolved.reason}). ${contentKeyBackendError() || ''}`.trim(),
    };
  }
  _contentKey = resolved.key;
  return { ok: true, key: _contentKey };
}

function boundedHistoryLimit(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 100;
  return Math.min(500, Math.floor(number));
}

function safeDecryptedPath(row, key) {
  if (!row.display_path_enc) return { value: null, readable: true };
  const decrypted = decryptContent(key, row.display_path_enc);
  if (!decrypted.ok) return { value: null, readable: false };
  return { value: sanitizePath(decrypted.value), readable: true };
}

function sessionProjectIdentity(workspaceRoot) {
  const rawPath = String(workspaceRoot || '').trim();
  if (!rawPath) return { projectId: 'session-folder', projectName: 'Session folder' };
  let normalized = null;
  try { normalized = resolve(rawPath).toLowerCase(); } catch { normalized = rawPath.toLowerCase(); }
  for (const [slug, project] of Object.entries(loadConfig().projects || {})) {
    const projectPath = String(project?.path || '').trim();
    if (!projectPath) continue;
    let configured = null;
    try { configured = resolve(projectPath).toLowerCase(); } catch { configured = projectPath.toLowerCase(); }
    if (configured === normalized) {
      return { projectId: slug, projectName: String(project?.display_name || slug) };
    }
  }
  // An arbitrary folder is its own project identity. Keeping the path here lets the
  // sidebar group it without inventing a registry entry or a placeholder label.
  return { projectId: rawPath, projectName: rawPath };
}

function migrateUnknownSessionProjects(database, key) {
  const rows = database.prepare("SELECT session_id, display_path_enc FROM agent_sessions WHERE project_id = 'unknown'").all();
  if (!rows.length) return;
  const update = database.prepare('UPDATE agent_sessions SET project_id = ?, updated_at = ? WHERE session_id = ?');
  for (const row of rows) {
    const path = safeDecryptedPath(row, key);
    const identity = path.value
      ? sessionProjectIdentity(path.value)
      : { projectId: `session:${row.session_id}`, projectName: `Session ${row.session_id}` };
    update.run(identity.projectId, new Date().toISOString(), row.session_id);
  }
}

// This is deliberately computed by the backend. The renderer gets only the grade,
// label and reason it may display; it never sees the vendor conversation identity.
function safeReturnState(database, row, key, { deliverContent = false } = {}) {
  const liveRecord = getLiveSession(row.session_id);
  const liveness = liveRecord ? probeSessionLiveness(liveRecord) : null;
  const recovery = deliverContent && !liveness?.alive ? readRecordedRecovery(database, row.session_id, key) : null;
  const reattach = resolveReattachGrade({
    supervisorAlive: liveness?.alive === true,
    transcriptState: row.transcript_state,
    hasValidSnapshot: recovery?.snapshotValidated === true,
    recoveryDelivered: recovery?.readOnly === true && Boolean(recovery.content),
  });
  const vendorConversation = readVendorConversationCapture(database, row.session_id, key);
  const resumeSupport = vendorResumeSupportFor(row.agent_id);
  return {
    grade: reattach.grade,
    recovery,
    reason: reattach.reason,
    canReturnWithAgentMemory: Boolean(
      resumeSupport.supported
      && vendorConversation.ok
      && vendorConversation.readable !== false
      && vendorConversation.vendorConversationId,
    ),
    label: reattach.grade === 'live_supervisor_reattach'
      ? 'Return to live Session'
      : (reattach.grade === 'recorded_restart'
        ? 'Open saved recording (read-only)'
        : (reattach.grade === 'raw_unrecorded_unavailable' ? 'This Session was never recorded' : 'Open read-only')),
  };
}

function safeHistoryRow(database, row, key) {
  // A history read is also an owner observation. Refresh the row after the probe
  // synchronously retires a known-dead process so this response cannot say Running.
  const returnState = safeReturnState(database, row, key);
  row = database.prepare('SELECT * FROM agent_sessions WHERE session_id = ?').get(row.session_id) || row;
  const title = readSessionTitle(database, row.session_id, key);
  const workspace = safeDecryptedPath(row, key);
  const recordingLabels = {
    recording: 'Recording',
    capture_stopped: 'Recording stopped',
    unrecorded: 'Never recorded',
    deleted: 'Transcript deleted',
  };
  const processLabels = {
    not_started: 'Not started',
    starting: 'Starting',
    running: 'Running',
    ending: 'Ending',
    ended: 'Ended',
    ownership_uncertain: 'Process status needs attention',
  };
  return {
    sessionId: row.session_id,
    projectId: row.project_id === 'unknown' ? (workspace.value || `session:${row.session_id}`) : row.project_id,
    agentId: row.agent_id,
    agentLabel: row.cli_identity || row.agent_id,
    cliVersion: row.cli_version,
    title: title.ok && title.readable ? sanitizeTitle(title.title) : null,
    titleReadable: title.readable !== false,
    workspacePath: workspace.value,
    folderExists: workspace.value ? existsSync(workspace.value) : null,
    recording: {
      state: row.transcript_state,
      label: recordingLabels[row.transcript_state] || 'Recording status unavailable',
    },
    process: {
      state: row.process_state,
      label: processLabels[row.process_state] || 'Process status unavailable',
    },
    // Only carried when the transcript is actually deleted, so the renderer never
    // has to hold or retype BEST_EFFORT_DELETION_CLAIM itself — it reads this field.
    deletionClaim: row.transcript_state === 'deleted' ? BEST_EFFORT_DELETION_CLAIM : null,
    // All four fields are content-free list organization metadata. They are returned
    // from the durable Session store rather than reconstructed from DOM position.
    sidebar: {
      starred: row.sidebar_starred === 1,
      group: typeof row.sidebar_group === 'string' && row.sidebar_group.trim() ? row.sidebar_group.trim() : null,
      order: Number.isFinite(row.sidebar_order) ? row.sidebar_order : null,
      archived: row.sidebar_archived === 1,
    },
    // This is only a durable provenance link. It says nothing about attention:
    // the renderer obtains that answer from the Needs You inventory itself.
    pipelineQueueRowIds: pipelineQueueRowIdsForSession(row.session_id),
    return: returnState,
    // #7927b — what the Changes pane is pinned to. Null for a Session launched before
    // the base was recorded; the pane then says so rather than diffing today's HEAD.
    baseCommit: row.base_commit || null,
    baseBranch: row.base_branch || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// The Sessions workspace's live list (GET /api/agent-sessions). #8515 — shared
// with orbit_agent_sessions_list / orbit_agent_session_get so the agent read and
// the dashboard read cannot drift. In-memory records plus one SELECT; no writes.
export function readLiveAgentSessions() {
  return listAgentSessions().map(session => ({
    ...session,
    pipelineQueueRowIds: pipelineQueueRowIdsForSession(session.sessionId),
  }));
}

function pipelineQueueRowIdsForSession(sessionId) {
  try {
    const rows = getQueueDb().prepare(`
      SELECT queue_row_id FROM agent_session_pipeline_transfers
       WHERE session_id = ? AND queue_row_id IS NOT NULL
    `).all(String(sessionId || ''));
    return rows.map(row => Number(row.queue_row_id)).filter(Number.isSafeInteger);
  } catch {
    // A pre-transfer or older queue schema has no link. It is not evidence that a
    // Session needs attention, so preserve the honest empty relation.
    return [];
  }
}

function sidebarUpdate(body) {
  const updates = {};
  if (Object.prototype.hasOwnProperty.call(body, 'starred')) updates.sidebar_starred = body.starred === true ? 1 : 0;
  if (Object.prototype.hasOwnProperty.call(body, 'archived')) updates.sidebar_archived = body.archived === true ? 1 : 0;
  if (Object.prototype.hasOwnProperty.call(body, 'group')) {
    const group = String(body.group ?? '').trim();
    if (group.length > 120) return { error: 'group is too long' };
    updates.sidebar_group = group || null;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'order')) {
    if (body.order == null || body.order === '') updates.sidebar_order = null;
    else if (!Number.isFinite(Number(body.order))) return { error: 'order must be a finite number' };
    else updates.sidebar_order = Number(body.order);
  }
  return { updates };
}

function safeSessionDetail(database, row, key) {
  const base = safeHistoryRow(database, row, key);
  const workspace = safeDecryptedPath(row, key);
  return {
    ...base,
    workspacePath: workspace.value,
    workspacePathReadable: workspace.readable,
    return: safeReturnState(database, row, key, { deliverContent: true }),
  };
}

function candidateProvenanceLabel(state) {
  if (state === 'pipeline_owned') return PROVENANCE_LABELS.TRANSFERRED;
  if (state === 'approved' || state === 'transferring' || state === 'transfer_error') {
    return PROVENANCE_LABELS.APPROVED;
  }
  return PROVENANCE_LABELS.PREPARED;
}

function safeCandidateDto(candidate) {
  if (!candidate) return null;
  const previewDigest = candidate.readable
    ? computeApprovalSubjectDigest({
      content: candidate.content,
      binding: candidate.binding,
      sessionId: candidate.row.session_id,
      sourceRanges: candidate.sourceRanges,
      artifactType: candidate.row.artifact_type,
      revision: candidate.row.revision,
    })
    : null;
  return {
    ok: true,
    candidateId: candidate.row.candidate_id,
    sessionId: candidate.row.session_id,
    artifactType: candidate.row.artifact_type,
    revision: candidate.row.revision,
    state: candidate.row.state,
    content: candidate.readable ? candidate.content : null,
    sourceRanges: candidate.readable ? candidate.sourceRanges : null,
    binding: candidate.readable ? candidate.binding : null,
    executionModeLabel: candidate.readable && candidate.binding ? 'Project default' : null,
    previewDigest,
    readable: candidate.readable,
    pipelineRowId: candidate.row.pipeline_row_id || null,
    provenanceLabel: candidateProvenanceLabel(candidate.row.state),
    expiresAt: candidate.row.expires_at || null,
    // "Kept until {date}" comes from the backend so the retention claim the UI
    // makes is the one Orbit's record actually supports.
    expiresAtLabel: candidateExpiryLabel(candidate.row.expires_at),
    directEditsDisclosure: DIRECT_EDITS_DISCLOSURE,
    createdAt: candidate.row.created_at,
    updatedAt: candidate.row.updated_at,
  };
}

function candidateForSession(database, sessionId, candidateId, key) {
  const candidate = readCandidate(database, candidateId, key);
  return candidate && candidate.row.session_id === String(sessionId || '') ? candidate : null;
}

let observeRetainedReviewQueueEvent = null;
export function notifyRetainedReviewQueueEvent(event) {
  if (observeRetainedReviewQueueEvent) queueMicrotask(() => observeRetainedReviewQueueEvent(event).catch(() => {}));
}

/**
 * The one handoff authority used by desktop and the paired PWA. The mobile route only
 * supplies authentication and delegates here; assembly, launch, delivery and ordering
 * must never drift between surfaces.
 */
export async function performAgentSessionHandoff(sessionId, body = {}) {
  const source = getLiveSession(sessionId);
  if (!source) return { statusCode: 404, body: { ok: false, step: 'lookup', reason: 'session-not-found' } };
  if (source.endedAt || source.endInProgress) {
    return { statusCode: 409, body: { ok: false, step: 'lookup', reason: 'session-already-ended' } };
  }

  const requestedAgentId = String(body.agentId || source.agentId || '').trim().toLowerCase();
  if (!requestedAgentId) return { statusCode: 400, body: { ok: false, step: 'lookup', reason: 'agentId is required' } };

  let project;
  try {
    project = getProject(source.projectId);
  } catch (error) {
    return { statusCode: 500, body: { ok: false, step: 'lookup', reason: String(error?.message || error) } };
  }
  const key = await contentKey();
  if (!key.ok) return { statusCode: 503, body: { ok: false, step: 'lookup', reason: key.reason, error: key.message } };

  const protocolResult = resolveHandoffProtocolForProject(project);
  let written;
  try {
    written = await requestHandoffWrite(sessionId, {
      protocolText: buildHandoffWriteMessage(protocolResult.protocol),
    });
  } catch (error) {
    return { statusCode: 500, body: { ok: false, step: 'write', reason: String(error?.message || error) } };
  }
  if (!written.ok) return { statusCode: 409, body: { ok: false, step: 'write', reason: written.reason } };

  let assembled;
  try {
    assembled = updateCategorizedHandoff(source.projectId, 'agent-session', written.text, loadConfig());
  } catch (error) {
    return { statusCode: 500, body: { ok: false, step: 'assemble', reason: String(error?.message || error) } };
  }
  if (assembled.error) return { statusCode: 409, body: { ok: false, step: 'assemble', reason: assembled.error } };

  const oldTitleInfo = readSessionTitle(db(), sessionId, key.key);
  const oldTitle = oldTitleInfo.ok && oldTitleInfo.readable && oldTitleInfo.title
    ? sanitizeTitle(oldTitleInfo.title)
    : sanitizeTitle(source.projectName || source.projectId || 'Agent Session');
  const newTitle = `Continue ${oldTitle}`;
  const pointer = `Continue ${oldTitle} from the previous session. First read ${assembled.path}, then carry on from its 'what to pick up next'.`;
  const runnerId = requestedAgentId === 'claude-code' ? 'claude' : requestedAgentId;
  const launchBody = {
    agentId: requestedAgentId,
    workspaceRoot: source.workspaceRoot,
    projectId: source.projectId,
    projectName: source.projectName,
    profileKind: source.profileKind || 'full_access',
    channelMode: structuredModeSupportFor(runnerId).supported ? CHANNEL_MODES.STRUCTURED : CHANNEL_MODES.PTY,
    confirmationReceiptId: `handoff:${sessionId}:${Date.now()}`,
  };
  const launchResponse = { statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; } };
  try {
    await _agentSessionLaunchHandler({ body: launchBody }, launchResponse);
  } catch (error) {
    return { statusCode: 500, body: { ok: false, step: 'launch', reason: String(error?.message || error) } };
  }
  if (launchResponse.statusCode >= 400 || launchResponse.body?.ok === false || !launchResponse.body?.sessionId) {
    return { statusCode: 409, body: {
      ok: false, step: 'launch',
      reason: launchResponse.body?.reason || launchResponse.body?.error || 'launch-failed',
      launchResponse: launchResponse.body,
    } };
  }
  const newSessionId = launchResponse.body.sessionId;
  const handoff = {
    pointer,
    marker: 'Sent by Orbit from the previous session',
    previousSessionId: sessionId,
    previousTitle: oldTitle,
    newSessionId,
    newTitle,
    handoffPath: assembled.path,
  };
  const metadata = setSessionHandoff(newSessionId, handoff);
  if (!metadata.ok) return { statusCode: 409, body: { ok: false, step: 'deliver', reason: metadata.reason, newSessionId } };

  let delivered;
  try { delivered = deliverFirstMessage(newSessionId, pointer); }
  catch (error) { delivered = { ok: false, reason: String(error?.message || error) }; }
  if (!delivered.ok) {
    return { statusCode: 409, body: { ok: false, step: 'deliver', reason: delivered.reason, newSessionId } };
  }

  notifySessionHandoff(sessionId, { newSessionId, newTitle });
  let ended;
  try { ended = await endAgentSession(db(), sessionId, { reason: 'handed-off' }); }
  catch (error) { ended = { ok: false, reason: String(error?.message || error) }; }

  return { statusCode: 200, body: {
    ok: true,
    newSessionId,
    oldSessionId: sessionId,
    oldSessionEnded: ended.ok !== false,
    handoffPath: assembled.path,
    pointer,
    marker: handoff.marker,
    oldTitle,
    newTitle,
    agentId: launchResponse.body.agentId,
    channelMode: launchResponse.body.channelMode,
  } };
}

/**
 * Desktop side: hand one per-session request to the owner node, or say the node is gone.
 *
 * Returns `false` when the Session is local, so a caller can fall straight through to the
 * unchanged local path. A remote Session NEVER falls through — a desktop that quietly
 * answered from its own database would be answering about a Session it does not have.
 *
 * The unreachable sentence is the mid-session one from node-authority.js and deliberately
 * does not say "ended": a dropped link is evidence about the link only.
 */
async function forwardRemoteSessionRequest(sessionId, kind, payload, res) {
  const binding = remoteSessions.get(String(sessionId || ''));
  if (!binding) return false;
  try {
    const result = await forwardSessionRequest(kind, binding, payload || {});
    if (result?.status !== 'completed') {
      res.status(409).json({
        refused: true,
        reason: result?.code === 'operation_unsupported' ? 'owner-node-operation-unsupported' : 'owner-node-offline',
        code: result?.code || 'node_offline',
        nodeLabel: binding.nodeLabel,
        ownerNodeId: binding.ownerNodeId,
        message: result?.error?.message
          || `${binding.nodeLabel || 'That node'} unreachable — the agent may still be running there; reconnecting`,
      });
      return true;
    }
    res.json({ ...(result.data && typeof result.data === 'object' ? result.data : { data: result.data }),
      remote: true, ownerNodeId: binding.ownerNodeId, nodeLabel: binding.nodeLabel });
  } catch (error) {
    res.status(500).json({ error: String(error?.message || error) });
  }
  return true;
}

// ════════════════════════════════════════════════════════════
// The owner node's half
// ════════════════════════════════════════════════════════════
// Everything above this line is the DESKTOP asking. Everything below is this process
// ANSWERING, for a Session whose agent it is actually holding — which on a WSL node is
// every Session for a Linux project the node has authority over.
//
// Registration is the piece that was missing. `node-host.js` existed, was unit-tested and
// was reachable by nothing: `onAgentSessionEvents` was never called, so a launch forwarded
// from the desktop hit relay-client's "this node is not offering Agent Sessions" branch
// even on a node whose capability list said otherwise. The capability was true and the
// wiring was absent, which is the worst combination — the roster invited a request the
// node could not answer.
//
// WHY THE MOUNT DOES IT. Registration belongs exactly where the HTTP surface is decided,
// because it is the same decision: `mountAgentSessionRoutes` returns early when the ship
// switch is off (availability.js layer 1), and returning early must also mean the node
// does not answer over the link. Registering from server.js separately would be a second
// place for the two to drift apart, and the drift would be silent.
//
// WHY EVERY NODE REGISTERS, NOT ONLY A WSL ONE. The relay addresses a request to a node
// id; a node only ever receives requests meant for it. Gating registration on
// `ORBIT_NODE_MODE=wsl-node` would add a condition that cannot be observed from the
// desktop and buys nothing, and `resolveAgentSessionOwner` already refuses to send a
// desktop folder anywhere.

/** Owner-side `agent-session:history` — this node's own Sessions list. */
async function ownerHistory({ projectId = '', limit } = {}) {
  const key = await contentKey();
  if (!key.ok) return { statusCode: 503, body: { error: key.message, reason: key.reason } };
  const bounded = boundedHistoryLimit(limit);
  migrateUnknownSessionProjects(db(), key.key);
  const wanted = String(projectId || '').trim();
  const rows = wanted
    ? db().prepare('SELECT * FROM agent_sessions WHERE project_id = ? ORDER BY created_at DESC LIMIT ?').all(wanted, bounded)
    : db().prepare('SELECT * FROM agent_sessions ORDER BY created_at DESC LIMIT ?').all(bounded);
  return { statusCode: 200, body: { sessions: rows.map(row => safeHistoryRow(db(), row, key.key)) } };
}

/** Owner-side `agent-session:history-detail`. */
async function ownerHistoryDetail({ sessionId } = {}) {
  const key = await contentKey();
  if (!key.ok) return { statusCode: 503, body: { error: key.message, reason: key.reason } };
  const row = db().prepare('SELECT * FROM agent_sessions WHERE session_id = ?').get(String(sessionId || ''));
  if (!row) {
    return { statusCode: 404, body: { reason: 'session_not_found', error: 'That Session is not on this node.' } };
  }
  return { statusCode: 200, body: { session: safeSessionDetail(db(), row, key.key) } };
}

/** Owner-side registered project choices for a remote New chat sheet. */
async function ownerProjects() {
  const projects = Object.entries(loadConfig().projects || {}).map(([projectId, project]) => {
    const workspaceRoot = String(project?.path || '').trim();
    return { projectId, label: sanitizeForDisplay(project?.display_name || projectId), workspaceRoot,
      displayPath: sanitizePath(workspaceRoot) };
  }).filter(project => project.workspaceRoot);
  return { statusCode: 200, body: { projects } };
}

/**
 * Owner-side `agent-session:transcript-delete`.
 *
 * The same refusals the local route gives, including the "end it first" one: a running
 * Session is still writing, and deleting under a live writer would leave the store
 * describing bytes that came back. The desktop holds no copy of a remote transcript, so
 * this node's answer is the whole answer.
 */
async function ownerTranscriptDelete({ sessionId } = {}) {
  const key = await contentKey();
  if (!key.ok) return { statusCode: 503, body: { error: key.message, reason: key.reason } };
  const id = String(sessionId || '');
  if (getLiveSession(id)) {
    return {
      statusCode: 409,
      body: {
        refused: true,
        reason: 'session-still-running',
        message: 'End this Session before deleting its transcript.',
      },
    };
  }
  const result = deleteTranscript(db(), id, { contentKey: key.key });
  if (!result.ok) {
    const status = result.reason === 'session-absent' ? 404 : (result.retryable ? 409 : 500);
    const blockedMatch = /^transcript-deletion-blocked:([^:]+):/.exec(result.reason || '');
    const blockingCandidateId = blockedMatch ? blockedMatch[1] : null;
    return {
      statusCode: status,
      body: {
        ...result,
        message: result.message || `The node refused to delete that transcript (${result.reason}).`,
        blockingCandidateId: blockingCandidateId && blockingCandidateId !== 'save-as-partial'
          ? blockingCandidateId
          : null,
      },
    };
  }
  return { statusCode: 200, body: { ...result, claim: BEST_EFFORT_DELETION_CLAIM } };
}

/** Owner-side `agent-session:candidates` — the list, or one by id. */
async function ownerCandidates({ sessionId, candidateId = null } = {}) {
  const key = await contentKey();
  if (!key.ok) return { statusCode: 503, body: { error: key.message, reason: key.reason } };
  const id = String(sessionId || '');
  if (candidateId) {
    const candidate = candidateForSession(db(), id, String(candidateId), key.key);
    if (!candidate) {
      return { statusCode: 404, body: { reason: 'candidate_not_found', error: 'candidate not found' } };
    }
    return { statusCode: 200, body: safeCandidateDto(candidate) };
  }
  const candidates = listCandidates(db(), id, key.key)
    .filter(candidate => candidate.row.state !== 'deleted')
    .map(safeCandidateDto);
  return { statusCode: 200, body: { ok: true, sessionId: id, candidates, current: candidates[0] || null } };
}

/**
 * Owner-side `agent-session:recording-toggle` — retention, decided where it is applied.
 *
 * The recording preference is read at the launch boundary IN THIS PROCESS, so a desktop
 * that wrote it into its own settings file would be configuring a machine that is not
 * going to run the agent. Same scope rules as the local route: global default, or one
 * project's mode, and an unrecognised scope is refused rather than defaulted.
 */
async function ownerRecordingToggle(payload = {}) {
  const scope = String(payload.scope || '');
  const saved = scope === 'global'
    ? setGlobalRecordingDefault(payload.default)
    : (scope === 'project'
      ? setProjectRecordingMode(payload.projectId, payload.mode)
      : { ok: false, reason: 'recording-preference-scope-invalid' });
  if (!saved.ok) {
    return {
      statusCode: saved.reason === 'project-not-found' ? 404 : 400,
      body: { ...saved, message: `The node refused that retention change (${saved.reason}).` },
    };
  }
  const projectId = scope === 'project' ? String(payload.projectId || '').trim() : '';
  const agentId = String(payload.agentId || 'claude-code').trim() || 'claude-code';
  return {
    statusCode: 200,
    body: { ...saved, launchDisclosure: recordingLaunchDisclosure(projectId, agentId) },
  };
}

/**
 * Register this process as an owner node on the relay link.
 *
 * `relay-client.js` is imported LAZILY for the same reason node-session-service.js does
 * it: the module opens sockets and reads the vault at import time, and the Agent Sessions
 * test suites import this file to exercise pure decisions. A top-level import would drag
 * a live relay into every one of them.
 */
export function registerAgentSessionNodeHost({ relay = null } = {}) {
  const host = createAgentSessionNodeHost({
    swarm: async payload => {
      const runtime = getSwarmRuntime();
      if (!runtime) return { statusCode: 503, body: { error: 'Swarm runtime is unavailable' } };
      if (payload.action === 'notify') { await runtime.service.sample(payload.swarmId); return { statusCode: 200, body: { ok: true } }; }
      return { statusCode: 200, body: await runtime.node.command(payload.action, payload) };
    },
    // The launch handler is the route's own, so a forwarded launch is admitted, granted,
    // readiness-checked and channel-decided by THIS node about THIS node.
    launch: (payload) => invokeAgentSessionRoute(_agentSessionLaunchHandler, { body: payload || {} }),
    attachViewer,
    endSession: endAgentSession,
    sessionChrome,
    readiness: async () => {
      const cached = _agentSessionDiscoveryCache.value;
      if (cached) return cached;
      return refreshAgentSessionDiscovery();
    },
    db,
    handoff: ({ sessionId, ...body }) => performAgentSessionHandoff(String(sessionId || ''), body),
    handoffDismiss: ({ sessionId }) => ({
      statusCode: 200,
      body: dismissHandoffTrigger(String(sessionId || '')),
    }),
    candidates: ownerCandidates,
    // CANDIDATE_ACTION is deliberately absent — see audit-040 §5. Approve and transfer
    // commit into a pipeline queue, and which node's queue that is, is a design question
    // this work did not answer. Absent means `operation_unsupported` by name, which is a
    // truthful refusal; a guess would be a wrong queue.
    history: ownerHistory,
    historyDetail: ownerHistoryDetail,
    projects: ownerProjects,
    transcriptDelete: ownerTranscriptDelete,
    recordingToggle: ownerRecordingToggle,
  });
  const bind = relay
    ? Promise.resolve(relay)
    : import('../relay-client.js').catch(() => null);
  const registered = Promise.resolve(bind).then((module) => {
    if (typeof module?.onAgentSessionEvents !== 'function') return false;
    module.onAgentSessionEvents({ onRequest: host.onRequest, onStream: host.onStream });
    return true;
  }).catch(() => false);
  return { host, registered };
}

export function mountAgentSessionRoutes({ app, requireLocalhost }) {
  // Refuse to mount rather than defaulting to an open pass-through. A missing guard
  // would silently publish every Session endpoint — including the one that STARTS a
  // Full Access process — to anything that can reach the port. Failing loudly at
  // boot is the only acceptable behaviour for that class of mistake.
  //
  // The middleware is also referenced by its real parameter name at each call site,
  // not through a local alias: `tests/fixtures/route-auth-inventory.json` records
  // the guard identity per route, and an alias would reduce every entry to the
  // uninformative string "guard", defeating the inventory's whole purpose.
  if (typeof requireLocalhost !== 'function') {
    throw new Error('mountAgentSessionRoutes requires the requireLocalhost middleware');
  }

  // Layer 1 of the kill switch (src/agent-sessions/availability.js): when Sessions are
  // switched off (ORBIT_AGENT_SESSIONS=0), mount NOTHING. Not a guard on each route, not a
  // 403 — no surface at all, so there is no endpoint to reach even with a crafted request.
  // The other two layers exist so that a mistake here cannot be the only thing standing
  // between a switched-off build and a live agent.
  const availability = agentSessionsAvailability();
  if (!availability.available) {
    console.log(agentSessionsWithheldMessage(availability));
    return { mounted: false, reason: availability.reason };
  }

  // What surfaces exist and who pays for each. Drives the Apollo chrome so the
  // user is never guessing whether a conversation spends their quota or ours.
  app.get('/api/agent-sessions/surfaces', requireLocalhost, (req, res) => {
    res.json({
      comparison: surfaceComparison(),
      apollo: describeSurface({ kind: SURFACE_KINDS.APOLLO_CHAT }),
      agentSessionExample: describeSurface({
        kind: SURFACE_KINDS.AGENT_SESSION,
        billingSource: BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION,
        agentLabel: 'Claude Code',
      }),
    });
  });

  // Only proved choices are represented as choices. The unavailable explanations are
  // copy, not disabled controls that could accidentally become launch authority.
  app.get('/api/agent-sessions/setup', requireLocalhost, (req, res) => {
    const agentId = String(req.query.agentId || req.query.agent || 'claude-code').trim() || 'claude-code';
    const cached = _agentSessionSetupCache.get(agentId) || _agentSessionSetupCache.get('claude-code');
    if (!cached) return res.status(503).json({ error: 'Agent session setup is still warming; retry shortly.' });
    // Discovery is cached, but the last-used folder is a live filesystem fact.
    // Re-read it for every sheet open so a deleted workspace is never silently
    // preselected from a warm setup payload.
    const lastUsed = lastUsedPreferences();
    const lastUsedFolderExists = lastUsed.workspaceRoot
      ? existsSync(lastUsed.workspaceRoot)
      : null;
    res.json({ ...cached, lastUsed, lastUsedFolderExists });
    return;
  });

  // Which agents can actually run, and what each one still needs.
  //
  // The UI must never present an agent it cannot launch as if it were a choice, and it
  // must never present one as unavailable without saying why. Readiness comes from the
  // recorded set rather than from anything the renderer knows, and sign-in state is a
  // filesystem fact rather than a guess: an agent is signed in when its isolated config
  // directory holds credentials.
  const reviewPreferences = () => loadConfig().settings?.deepReview || {};
  const reviewReady = preferences => deepReviewReadiness({ ...preferences,
    hasApiKey: preferences.runnerId === REVIEW_API_RUNNER && Boolean(getSecret('anthropic')), sessionsAvailable: agentSessionsAvailability().available });
  refreshAgentSessionSetupCache();
  startAgentSessionDiscovery({ reviewReady, reviewPreferences });
  app.get('/api/reviews/readiness', requireLocalhost, (_req, res) => {
    try { res.json(reviewReady(reviewPreferences())); }
    catch { res.status(503).json({ supported: false, reason: 'The credential store is unavailable.' }); }
  });
  let reviews = null;
  const reviewCoordinator = () => {
    if (!reviews) reviews = createRetainedReviewCoordinator({
      db: getQueueDb(), editPrompt: editPendingPrompt, settings: reviewPreferences, readiness: reviewReady,
      bind: bindRetainedReview, isLive: id => Boolean(getLiveSession(id) && !getLiveSession(id).endedAt),
      end: id => endAgentSession(db(), id, { reason: 'deep-review-closed' }),
      // #7586 — a review state change is a change to what that prompt's card
      // says, so it is published on the queue's existing item update path: a
      // forced queue:changed invalidates the /queue/all caches (the next poll
      // rebuilds the item from the store) and patches the card already on
      // screen. No new poll, no new event type, no second review store.
      notify: (promptId, deepReview) => {
        try {
          const row = getQueueDb().prepare('SELECT id, project FROM prompts WHERE id = ?').get(Number(promptId));
          if (!row) return;
          _broadcastQueueChanged({
            type: 'queue:changed', project: row.project, id: row.id, queueRowId: row.id, deepReview,
          }, { forceEmit: true });
        } catch { /* a broadcast failure never fails the review action that produced it */ }
      },
      launch: async ({ session, preferences }) => {
        const key = await contentKey();
        if (!key.ok) return key;
        const workspaceRoot = join(orbitDir, 'review-snapshots', session.id);
        mkdirSync(workspaceRoot, { recursive: true });
        let native = {};
        if (preferences.runnerId !== REVIEW_API_RUNNER) {
          const definition = getCodingRunnerDefinition(preferences.runnerId === 'claude-code' ? 'claude' : preferences.runnerId);
          if (!definition) return { ok: false, reason: 'review-runner-unknown' };
          const resolved = await resolveHarnessExecutable(definition);
          if (!resolved.command) return { ok: false, reason: 'review-runner-not-installed' };
          native = { command: resolved.command, args: resolved.args || [], reviewNative: { reviewSessionId: session.id, authSource: preferences.authSource, effort: preferences.effort } };
        }
        const slot = await ensureAgentSessionSlot(db());
        if (!slot.ok) return slot;
        const started = startAgentSession(db(), {
          ...native,
          projectId: session.project, projectName: session.project, workspaceRoot,
          agentId: preferences.runnerId, modelId: preferences.model, orbitDir,
          channelMode: 'structured', confirmationReceiptId: `deep-review:${session.id}`, contentKey: key.key,
          reviewApi: preferences.runnerId === REVIEW_API_RUNNER ? { reviewSessionId: session.id, apiKey: getSecret('anthropic') } : null,
        });
        if (started.ok) {
          try { await getLiveSession(started.sessionId)?.channel?.ready; }
          catch {
            await endAgentSession(db(), started.sessionId, { reason: 'review-handshake-failed' });
            return { ok: false, reason: 'review-handshake-failed' };
          }
        }
        return slot.yielded ? { ...started, slotYield: slot.yielded } : started;
      },
    });
    return reviews;
  };
  app.get('/api/prompts/:id/deep-review', requireLocalhost, (req, res) => {
    try {
      const row = getQueueDb().prepare('SELECT status FROM prompts WHERE id = ?').get(Number(req.params.id));
      res.json({
        session: reviewCoordinator().get(Number(req.params.id)),
        standard: readStandardReview(getQueueDb(), Number(req.params.id)),
        automatic: reviewCoordinator().automaticStatus(Number(req.params.id)),
        readiness: reviewReady(reviewPreferences()),
        // The modal's own permission to start/apply — distinct from whether the
        // modal itself may open (#7234). null means the prompt no longer exists.
        promptStatus: row?.status ?? null,
      });
    }
    catch { res.status(503).json({ error: 'Review status is unavailable.' }); }
  });
  app.post('/api/prompts/:id/deep-review', requireLocalhost, async (req, res) => {
    try { res.json({ session: await reviewCoordinator().start(Number(req.params.id)) }); }
    catch (error) { res.status(409).json({ error: error.code || 'Review could not start.' }); }
  });
  app.post('/api/prompts/:id/deep-review/actions', requireLocalhost, async (req, res) => {
    try { res.json({ session: await reviewCoordinator().action(Number(req.params.id), req.body || {}) }); }
    catch (error) { res.status(409).json({ error: error.code || 'Review action could not complete.' }); }
  });
  observeRetainedReviewQueueEvent = event => reviewCoordinator().observe(event);
  const reviewMaintenance = setInterval(() => {
    if (reviews) reviews.reconcile().catch(() => {});
  }, 5000);
  reviewMaintenance.unref?.();

  app.get('/api/agent-sessions/agents', requireLocalhost, (req, res) => {
    if (String(req.query.root || '').trim()) {
      void handleAgentSessionDiscoveryForWorkspace(req, res).catch(error => {
        res.status(500).json({ error: String(error?.message || error) });
      });
      return;
    }
    const cached = _agentSessionDiscoveryCache.value;
    if (cached) return res.json(cached);
    return res.status(503).json({
      error: _agentSessionDiscoveryCache.error || 'Agent availability is still warming; retry shortly.',
      computedAt: null,
    });
  });

  app.get('/api/agent-sessions/preferences', requireLocalhost, (req, res) => {
    const projectId = String(req.query.projectId || '').trim();
    const agentId = String(req.query.agentId || req.query.agent || 'claude-code').trim() || 'claude-code';
    res.json({ ...recordingPreferences(), launchDisclosure: recordingLaunchDisclosure(projectId, agentId) });
  });

  app.put('/api/agent-sessions/preferences/recording', requireLocalhost, (req, res) => {
    const body = req.body || {};
    const scope = String(body.scope || '');
    const saved = scope === 'global'
      ? setGlobalRecordingDefault(body.default)
      : (scope === 'project'
        ? setProjectRecordingMode(body.projectId, body.mode)
        : { ok: false, reason: 'recording-preference-scope-invalid' });
    if (!saved.ok) return res.status(saved.reason === 'project-not-found' ? 404 : 400).json(saved);
    const projectId = scope === 'project' ? String(body.projectId || '').trim() : '';
    const agentId = String(body.agentId || 'claude-code').trim() || 'claude-code';
    return res.json({ ...saved, launchDisclosure: recordingLaunchDisclosure(projectId, agentId) });
  });

  // #7219a — Preferences → Agent sessions → "Handoff protocol". `projectId` is optional:
  // when given and that project has its own context/core/handoff-default.md override,
  // the response reports the effective (project-won) text but the SAVED user setting
  // underneath is left untouched — the editor always edits the user's own setting, the
  // help text explains when a project is overriding it.
  app.get('/api/agent-sessions/preferences/handoff-protocol', requireLocalhost, (req, res) => {
    try {
      const settings = loadAgentSessionsSettings();
      const projectId = String(req.query.projectId || '').trim();
      const project = projectId ? getProject(projectId) : null;
      const effective = project ? resolveHandoffProtocolForProject(project) : null;
      res.json({
        handoffProtocol: settings.handoffProtocol,
        handoffThresholdPct: settings.handoffThresholdPct,
        defaultThresholdPct: DEFAULT_HANDOFF_THRESHOLD_PCT,
        projectOverride: effective?.source === 'project-override'
          ? { active: true, path: effective.path, protocol: effective.protocol }
          : { active: false },
      });
    } catch (error) {
      res.status(500).json({ error: String(error?.message || error) });
    }
  });

  app.put('/api/agent-sessions/preferences/handoff-protocol', requireLocalhost, (req, res) => {
    const body = req.body || {};
    try {
      const saved = saveAgentSessionsSettings({
        handoffProtocol: body.handoffProtocol === undefined ? undefined : String(body.handoffProtocol),
        handoffThresholdPct: body.handoffThresholdPct,
      });
      res.json(saved);
    } catch (error) {
      res.status(500).json({ error: String(error?.message || error) });
    }
  });

  app.post('/api/agent-sessions/preferences/handoff-protocol/reset', requireLocalhost, (req, res) => {
    try {
      res.json(resetHandoffProtocolToDefault());
    } catch (error) {
      res.status(500).json({ error: String(error?.message || error) });
    }
  });

  app.get('/api/agent-sessions/agents/:runnerId/permission-config', requireLocalhost, (req, res) => {
    const adapter = agentPermissionConfigFor(req.params.runnerId, { orbitDir });
    if (!adapter) return res.status(404).json({ error: 'Unknown agent runner.' });
    try {
      const current = adapter.read();
      return res.json({
        runnerId: req.params.runnerId,
        file: adapter.file,
        filePath: adapter.filePath,
        format: adapter.format,
        section: adapter.section,
        availability: adapter.availability,
        ...current,
      });
    } catch (error) {
      return res.status(400).json({ error: `Could not read the agent permission configuration: ${error.message}` });
    }
  });

  app.put('/api/agent-sessions/agents/:runnerId/permission-config', requireLocalhost, (req, res) => {
    const adapter = agentPermissionConfigFor(req.params.runnerId, { orbitDir });
    if (!adapter) return res.status(404).json({ error: 'Unknown agent runner.' });
    if (!adapter.availability.editable) {
      return res.status(409).json({ error: adapter.availability.reason, availability: adapter.availability });
    }
    const action = String(req.body?.action || 'write');
    const saved = action === 'stop-orbit-read-preallow'
      ? adapter.stopPreallowingOrbitReads()
      : action === 'remove-always-allow'
        ? adapter.removeAlwaysAllowRule(req.body?.toolName)
        : adapter.write(req.body?.text);
    if (!saved.ok) return res.status(saved.status || 400).json({ error: saved.reason });
    return res.json({
      runnerId: req.params.runnerId,
      file: adapter.file,
      filePath: adapter.filePath,
      format: adapter.format,
      section: adapter.section,
      availability: adapter.availability,
      text: saved.text,
        silencesAsk: saved.silencesAsk,
      seededOrbitReadRules: saved.seededOrbitReadRules || [],
      alwaysAllowRules: saved.alwaysAllowRules || [],
    });
  });

  // Ask whether a launch would be permitted, without attempting one.
  app.get('/api/agent-sessions/admission', requireLocalhost, async (req, res) => {
    const workspaceRoot = String(req.query.root || '').trim();
    if (!workspaceRoot) return res.status(400).json({ error: 'root query parameter is required' });
    try {
      // A folder another node owns cannot be confirmed from this machine: the
      // desktop's own admission check would report it missing and the New chat
      // sheet would stop at "the folder could not be confirmed" before the launch
      // ever reached the owner. Ownership is decided first, exactly as the launch
      // route does; the owner node re-runs the real admission at launch.
      const owner = await resolveOwnerForWorkspace(workspaceRoot);
      if (owner.refused) {
        return res.json({
          admitted: false, reason: owner.reason, message: owner.message,
          label: 'Raw Foundation Preview', blockers: [],
          nodeLabel: owner.nodeLabel || null, ownerNodeId: owner.ownerNodeId || null,
        });
      }
      if (owner.remote) {
        return res.json({
          admitted: true, reason: 'owner-node-admits-at-launch',
          message: `${owner.nodeLabel} owns this folder and confirms it when the Session starts.`,
          label: 'Raw Foundation Preview', blockers: [],
          remote: true, nodeLabel: owner.nodeLabel, ownerNodeId: owner.ownerNodeId,
          displayPath: owner.displayPath,
        });
      }
      res.json(inspectLaunchAdmission(db(), { sessionId: 'admission-probe', workspaceRoot }));
    } catch (error) {
      res.status(500).json({ error: String(error?.message || error) });
    }
  });

  app.get('/api/agent-sessions', requireLocalhost, (req, res) => {
    res.json({ sessions: readLiveAgentSessions() });
  });

  // Project containers are sidebar organization, so persist their collapsed state
  // alongside #7078's row state rather than in browser storage.
  app.get('/api/agent-sessions/sidebar-sections', requireLocalhost, (req, res) => {
    const sections = db().prepare(`
      SELECT section_key, collapsed FROM agent_session_sidebar_sections
      LIMIT 500
    `).all().reduce((result, row) => {
      result[row.section_key] = row.collapsed === 1;
      return result;
    }, {});
    res.json({ sections });
  });

  app.put('/api/agent-sessions/sidebar-sections/:sectionKey', requireLocalhost, (req, res) => {
    const sectionKey = String(req.params.sectionKey || '').trim();
    if (!/^project:[^\s]{1,240}$/.test(sectionKey)) {
      return res.status(400).json({ error: 'section key must name one project' });
    }
    const collapsed = req.body?.collapsed === true;
    db().prepare(`
      INSERT INTO agent_session_sidebar_sections (section_key, collapsed, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(section_key) DO UPDATE SET collapsed = excluded.collapsed, updated_at = excluded.updated_at
    `).run(sectionKey, collapsed ? 1 : 0, new Date().toISOString());
    res.json({ sectionKey, collapsed });
  });

  app.get('/api/agent-sessions/history', requireLocalhost, async (req, res) => {
    const key = await contentKey();
    if (!key.ok) return res.status(503).json({ error: key.message, reason: key.reason });
    try {
      migrateUnknownSessionProjects(db(), key.key);
      const projectId = String(req.query.projectId || '').trim();
      const limit = boundedHistoryLimit(req.query.limit);
      const rows = projectId
        ? db().prepare('SELECT * FROM agent_sessions WHERE project_id = ? ORDER BY created_at DESC LIMIT ?').all(projectId, limit)
        : db().prepare('SELECT * FROM agent_sessions ORDER BY created_at DESC LIMIT ?').all(limit);
      const local = rows.map(row => safeHistoryRow(db(), row, key.key));
      const bindings = readRemoteBindings(db());
      const byOwner = new Map();
      for (const binding of bindings) {
        if (!byOwner.has(binding.ownerNodeId)) byOwner.set(binding.ownerNodeId, binding);
      }
      const remoteAnswers = await Promise.all([...byOwner.values()].map(async owner => ({
        owner, sessions: await fetchNodeHistory(owner),
      })));
      const remoteById = new Map();
      for (const answer of remoteAnswers) {
        if (!answer.sessions) continue;
        reconcileRemoteBindings(db(), answer.owner.ownerNodeId, answer.sessions);
        for (const row of answer.sessions) remoteById.set(`${answer.owner.ownerNodeId}|${row.sessionId || row.session_id}`, row);
      }
      const remote = readRemoteBindings(db()).map(binding => {
        remoteSessions.register(binding.sessionId, binding);
        const row = remoteById.get(`${binding.ownerNodeId}|${binding.sessionId}`);
        return row ? { ...row, remote: true, ownerNodeId: binding.ownerNodeId, nodeLabel: binding.nodeLabel,
          offline: false, projectId: row.projectId || binding.projectId } : {
        sessionId: binding.sessionId, projectId: binding.projectId, title: null, agentLabel: 'Remote agent',
        process: { state: 'ownership_uncertain', label: 'Remote Session' }, recording: { state: 'unrecorded', label: 'Remote recording status unavailable' },
        createdAt: binding.createdAt, updatedAt: binding.createdAt, remote: true, ownerNodeId: binding.ownerNodeId,
        nodeLabel: binding.nodeLabel, offline: true, offlineReason: 'Node offline or not offering Session history.', sidebar: {},
      };
      });
      res.json({ sessions: [...local, ...remote] });
    } catch (error) {
      res.status(500).json({ error: String(error?.message || error) });
    }
  });

  app.get('/api/agent-sessions/node-projects', requireLocalhost, async (req, res) => {
    const owner = await resolveExplicitNodeOwner(req.query.nodeId);
    if (owner.refused) return res.status(409).json({ refused: true, reason: owner.reason, message: owner.message });
    if (!owner.remote) {
      return res.json({ projects: Object.entries(loadConfig().projects || {}).map(([projectId, project]) => ({
        projectId, label: sanitizeForDisplay(project?.display_name || projectId), workspaceRoot: String(project?.path || ''), displayPath: sanitizePath(project?.path || ''),
      })).filter(project => project.workspaceRoot) });
    }
    const result = await fetchNodeProjects(owner);
    if (result.refused) return res.status(409).json(result);
    res.json(result);
  });

  app.get('/api/agent-sessions/history/:sessionId', requireLocalhost, async (req, res) => {
    if (await forwardRemoteSessionRequest(req.params.sessionId,
      NODE_LINK_REQUESTS.HISTORY_DETAIL, {}, res)) return;
    const key = await contentKey();
    if (!key.ok) return res.status(503).json({ error: key.message, reason: key.reason });
    try {
      const row = db().prepare('SELECT * FROM agent_sessions WHERE session_id = ?').get(String(req.params.sessionId));
      if (!row) return res.status(404).json({ error: 'session not found' });
      res.json({ session: safeSessionDetail(db(), row, key.key) });
    } catch (error) {
      res.status(500).json({ error: String(error?.message || error) });
    }
  });

  app.put('/api/agent-sessions/history/:sessionId/title', requireLocalhost, async (req, res) => {
    const key = await contentKey();
    if (!key.ok) return res.status(503).json({ error: key.message, reason: key.reason });
    const title = String(req.body?.title ?? '');
    if (title.length > 10_000) return res.status(400).json({ error: 'title is too long' });
    try {
      const result = setSessionTitle(db(), String(req.params.sessionId), title, key.key);
      if (!result.ok) return res.status(result.reason === 'session-absent' ? 404 : 409).json(result);
      res.json({ ...result, title: sanitizeTitle(title) });
    } catch (error) {
      res.status(500).json({ error: String(error?.message || error) });
    }
  });

  // The unified sidebar stores only list organization here. It never writes title
  // content, a vendor conversation id, or a DOM-derived order through this route.
  app.put('/api/agent-sessions/history/:sessionId/sidebar', requireLocalhost, (req, res) => {
    const parsed = sidebarUpdate(req.body || {});
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const entries = Object.entries(parsed.updates);
    if (!entries.length) return res.status(400).json({ error: 'sidebar metadata required' });
    const sets = entries.map(([column]) => `${column} = ?`).join(', ');
    const result = db().prepare(`UPDATE agent_sessions SET ${sets} WHERE session_id = ?`)
      .run(...entries.map(([, value]) => value), String(req.params.sessionId));
    if (!result.changes) return res.status(404).json({ error: 'session not found' });
    const row = db().prepare('SELECT sidebar_starred, sidebar_group, sidebar_order, sidebar_archived FROM agent_sessions WHERE session_id = ?')
      .get(String(req.params.sessionId));
    return res.json({
      ok: true,
      sidebar: {
        starred: row.sidebar_starred === 1,
        group: row.sidebar_group || null,
        order: Number.isFinite(row.sidebar_order) ? row.sidebar_order : null,
        archived: row.sidebar_archived === 1,
      },
    });
  });

  app.get('/api/agent-sessions/history/:sessionId/search', requireLocalhost, async (req, res) => {
    const key = await contentKey();
    if (!key.ok) return res.status(503).json({ error: key.message, reason: key.reason });
    try {
      const sessionId = String(req.params.sessionId);
      const exists = db().prepare('SELECT 1 FROM agent_sessions WHERE session_id = ?').get(sessionId);
      if (!exists) return res.status(404).json({ error: 'session not found' });
      res.json(searchTranscript(db(), sessionId, String(req.query.q || ''), {
        contentKey: key.key,
        sanitize: sanitizeSearchResult,
        limit: req.query.limit,
      }));
    } catch (error) {
      res.status(500).json({ error: String(error?.message || error) });
    }
  });

  // -- Save As (spec 10.4, 12.9) --------------------------------------------
  //
  // Until #7052 the history row drew a `Save as...` button with no handler at all: a
  // control that rendered, invited a click and did nothing. The module behind it
  // (`save-as.js`) was already complete and the axis already reads SAVE_AS_APPROVED,
  // so the only missing piece was this route.
  //
  // The three states the design and STRINGS.md single out are the whole point:
  // `published` is a proved write, `ambiguous` is an outcome Orbit could not prove
  // either way and MUST NOT be dressed as success, and `error` is a proved failure.
  // Each is returned with HTTP 200 -- they are outcomes of an operation that ran, not
  // transport faults -- and the renderer reads `state`, never the status code.
  app.post('/api/agent-sessions/history/:sessionId/save-as', requireLocalhost, async (req, res) => {
    const key = await contentKey();
    if (!key.ok) return res.status(503).json({ error: key.message, reason: key.reason });

    const sessionId = String(req.params.sessionId);
    const parentDir = String(req.body?.parentDir || '');
    const fileName = String(req.body?.fileName || '');
    const format = String(req.body?.format || 'rendered_text_utf8');

    if (!SAVE_AS_FORMATS[format]) return res.status(400).json({ error: 'unknown format' });
    if (!parentDir) return res.status(400).json({ error: 'a destination folder is required' });
    if (!fileName || /[\\/]/.test(fileName)) return res.status(400).json({ error: 'a file name without a path separator is required' });
    if (fileName.length > 200) return res.status(400).json({ error: 'file name is too long' });

    const exists = db().prepare('SELECT 1 FROM agent_sessions WHERE session_id = ?').get(sessionId);
    if (!exists) return res.status(404).json({ error: 'session not found' });

    try {
      const outside = assertParentOutsideOrbitRoots(parentDir, { orbitRoots: [orbitDir] });
      if (!outside.ok) {
        return res.json({
          state: 'unsupported_destination',
          reason: outside.reason,
          message: 'That folder is inside Orbit’s own storage. Choose a folder outside it.',
        });
      }

      const probe = probeDestinationPrimitives(parentDir);
      const parentIdentity = probe.ok && probe.parentIdentity
        ? probe.parentIdentity
        : { path: outside.parent, dev: '0', ino: '0' };

      const operation = createSaveAsOperation(db(), {
        sessionId,
        sourceRevision: 0,
        selectedRanges: null,
        format,
        parentIdentity,
        finalName: fileName,
      }, key.key);

      if (!probe.ok || !probe.supported) {
        advanceSaveAsOperation(db(), operation.operationId, 'unsupported_destination', {
          primitive_profile: JSON.stringify(probe.profile || {}),
          error_code: probe.reason || 'destination-unsupported',
        });
        return res.json({
          operationId: operation.operationId,
          state: 'unsupported_destination',
          reason: probe.reason,
          message: 'Orbit cannot write here without the risk of replacing a file that is already there. Choose another folder.',
        });
      }

      const events = readSessionEvents(db(), sessionId, { fromSequence: 0, limit: 20000 }, key.key)
        .filter(entry => entry.readable !== false)
        .map(entry => ({
          sequence: entry.row?.sequence ?? 0,
          epochId: entry.row?.epoch_id ?? null,
          occurredAt: entry.row?.occurred_at ?? null,
          kind: entry.row?.event_kind ?? null,
          provenance: entry.row?.provenance ?? null,
          role: entry.payload && typeof entry.payload === 'object' ? (entry.payload.role ?? null) : null,
          text: entry.payload == null
            ? ''
            : (typeof entry.payload === 'string' ? entry.payload : (entry.payload.text ?? '')),
        }));

      const rendered = format === 'canonical_events_jsonl'
        ? renderJsonlExport(events)
        : renderTextExport(events, { sanitize: (text) => sanitizeForDisplay(text) });

      advanceSaveAsOperation(db(), operation.operationId, 'planned', {
        primitive_profile: JSON.stringify(probe.profile || {}),
        expected_digest: rendered.digest,
      });

      const partial = writePartial(parentDir, { bytes: rendered.bytes });
      if (!partial.ok) {
        return res.json({
          operationId: operation.operationId,
          state: 'error',
          reason: partial.reason,
          message: 'Nothing was written. Orbit could not create its own temporary file in that folder.',
        });
      }
      advanceSaveAsOperation(db(), operation.operationId, 'partial_created', {
        partial_identity: partial.identityEnvelope,
      });
      advanceSaveAsOperation(db(), operation.operationId, 'flushed', {});

      const finalPath = join(outside.parent, fileName);
      const published = publishNoReplace(partial.path, finalPath);
      if (published.ok && published.published) {
        advanceSaveAsOperation(db(), operation.operationId, 'published', { user_owned: 1 });
        return res.json({
          operationId: operation.operationId,
          state: 'published',
          eventCount: rendered.eventCount,
          digest: rendered.digest,
          partialRemoved: published.partialRemoved !== false,
          message: 'Saved.',
        });
      }

      // Only a genuinely unknown outcome becomes `ambiguous`. `destination-exists` and
      // an unsupported no-replace primitive are both PROVED failures -- the file was
      // not written -- so they are errors, and the Orbit-owned partial is left in place
      // for reconciliation rather than cleaned up on a guess.
      const proved = published.reason === 'destination-exists'
        || published.reason === 'no-replace-primitive-unsupported';
      const nextState = proved ? 'error' : 'ambiguous';
      advanceSaveAsOperation(db(), operation.operationId, nextState, {
        error_code: published.reason || 'publish-failed',
      });
      return res.json({
        operationId: operation.operationId,
        state: nextState,
        reason: published.reason,
        message: published.reason === 'destination-exists'
          ? 'A file with that name is already there. Orbit will not replace it, so nothing was saved.'
          : (published.reason === 'no-replace-primitive-unsupported'
            ? 'That folder does not support the safe write Orbit uses, so nothing was saved.'
            : 'Orbit could not confirm whether the file was written. It will not claim it was.'),
      });
    } catch (error) {
      res.status(500).json({ error: String(error?.message || error) });
    }
  });

  app.delete('/api/agent-sessions/history/:sessionId/transcript', requireLocalhost, async (req, res) => {
    // The bytes are on the node. Deleting here would delete nothing and report success.
    if (await forwardRemoteSessionRequest(req.params.sessionId,
      NODE_LINK_REQUESTS.TRANSCRIPT_DELETE, {}, res)) return;
    const key = await contentKey();
    if (!key.ok) return res.status(503).json({ error: key.message, reason: key.reason });
    try {
      const sessionId = String(req.params.sessionId);
      if (getLiveSession(sessionId)) {
        return res.status(409).json({
          refused: true,
          reason: 'session-still-running',
          message: 'End this Session before deleting its transcript.',
        });
      }
      const result = deleteTranscript(db(), sessionId, { contentKey: key.key });
      if (!result.ok) {
        const status = result.reason === 'session-absent' ? 404 : (result.retryable ? 409 : 500);
        // `transcript-deletion-blocked:<candidateId>:<action>` is deleteTranscript()'s
        // internal encoding (transcript-store.js §8). Parse it here, once, so the
        // renderer gets a structured `blockingCandidateId` field and never has to
        // parse the reason string itself.
        const blockedMatch = /^transcript-deletion-blocked:([^:]+):/.exec(result.reason || '');
        const blockingCandidateId = blockedMatch ? blockedMatch[1] : null;
        return res.status(status).json({
          ...result,
          blockingCandidateId: blockingCandidateId && blockingCandidateId !== 'save-as-partial' ? blockingCandidateId : null,
        });
      }
      res.json({ ...result, claim: BEST_EFFORT_DELETION_CLAIM });
    } catch (error) {
      res.status(500).json({ error: String(error?.message || error) });
    }
  });

  app.post('/api/agent-sessions/:sessionId/candidates', requireLocalhost, async (req, res) => {
    const key = await contentKey();
    if (!key.ok) return res.status(503).json({ error: key.message, reason: key.reason });
    const sessionId = String(req.params.sessionId || '');
    const session = db().prepare('SELECT session_id FROM agent_sessions WHERE session_id = ?').get(sessionId);
    if (!session) return res.status(404).json({ error: 'session not found' });
    try {
      const body = req.body || {};
      if (body.artifactType === 'selected_transcript') {
        return res.status(400).json({
          ok: false,
          reason: 'Selected-transcript candidates are deferred; prepare a prompt-only candidate.',
        });
      }
      if (!String(body.content ?? '').trim()) {
        return res.status(400).json({ ok: false, reason: 'candidate-content-required' });
      }
      // The destination configuration revision is Orbit's fact about the project,
      // never the renderer's. A client-supplied value could bind an approval to a
      // configuration that was never current.
      const destinationProject = String(body.destinationProject || '');
      const projectSettings = destinationProject ? getProject(destinationProject) : null;
      // audit-045 Finding 1: an unregistered destination must never reach
      // createCandidate. Binding a candidate to a project string Orbit has no
      // record of is exactly the gap that let a transfer land in "not-a-project"
      // on 2026-09-09 (queue row q11924).
      if (destinationProject && !projectSettings) {
        return res.status(400).json({
          ok: false,
          reason: 'destination-project-unknown',
          message: `Orbit has no registered project named "${destinationProject}", so a candidate cannot be prepared for it.`,
        });
      }
      const binding = buildDestinationBinding({
        destinationProject: body.destinationProject,
        destinationConfigRevision: computeDestinationConfigRevision(projectSettings),
        executionMode: body.executionMode || 'default',
        baseSelectionPolicy: body.baseSelectionPolicy || (body.baseCommit ? 'exact_commit' : 'dispatch_time_policy'),
        baseCommit: body.baseCommit || null,
        configuredRef: body.configuredRef || null,
      });
      const created = createCandidate(db(), {
        sessionId,
        artifactType: body.artifactType || 'prompt_only',
        content: String(body.content ?? ''),
        binding,
        sourceRanges: body.sourceRanges ?? null,
        expiresAt: body.expiresAt || null,
      }, key.key);
      if (!created.ok) return res.status(400).json(created);
      return res.status(201).json(safeCandidateDto(readCandidate(db(), created.candidateId, key.key)));
    } catch (error) {
      return res.status(400).json({ ok: false, error: String(error?.message || error) });
    }
  });

  // Candidate rediscovery. The renderer holds a candidate in memory; a reload,
  // a reopened Session or a renderer crash loses it. A `transferring` or
  // `transfer_error` candidate BLOCKS transcript deletion, so losing the handle
  // strands the user with a deletion they cannot explain and a "Resolve this"
  // they cannot reach. This route is the way back.
  app.get('/api/agent-sessions/:sessionId/candidates', requireLocalhost, async (req, res) => {
    if (await forwardRemoteSessionRequest(req.params.sessionId,
      NODE_LINK_REQUESTS.CANDIDATES, {}, res)) return;
    const key = await contentKey();
    if (!key.ok) return res.status(503).json({ error: key.message, reason: key.reason });
    try {
      const sessionId = String(req.params.sessionId || '');
      const candidates = listCandidates(db(), sessionId, key.key)
        .filter(candidate => candidate.row.state !== 'deleted')
        .map(safeCandidateDto);
      return res.json({ ok: true, sessionId, candidates, current: candidates[0] || null });
    } catch (error) {
      return res.status(500).json({ error: String(error?.message || error) });
    }
  });

  app.get('/api/agent-sessions/:sessionId/candidates/:candidateId', requireLocalhost, async (req, res) => {
    const key = await contentKey();
    if (!key.ok) return res.status(503).json({ error: key.message, reason: key.reason });
    try {
      const candidate = candidateForSession(db(), req.params.sessionId, req.params.candidateId, key.key);
      if (!candidate) return res.status(404).json({ error: 'candidate not found' });
      return res.json(safeCandidateDto(candidate));
    } catch (error) {
      return res.status(500).json({ error: String(error?.message || error) });
    }
  });

  app.post('/api/agent-sessions/:sessionId/candidates/:candidateId/approve', requireLocalhost, async (req, res) => {
    const key = await contentKey();
    if (!key.ok) return res.status(503).json({ error: key.message, reason: key.reason });
    try {
      const candidate = candidateForSession(db(), req.params.sessionId, req.params.candidateId, key.key);
      if (!candidate) return res.status(404).json({ error: 'candidate not found' });
      if (!candidate.readable || !candidate.binding) {
        return res.status(409).json({ ok: false, reason: 'candidate-unreadable' });
      }
      const previewDigest = String(req.body?.previewDigest || '');
      if (!previewDigest) return res.status(400).json({ ok: false, reason: 'preview-digest-required' });
      const approved = approveCandidate(db(), {
        candidateId: candidate.row.candidate_id,
        binding: candidate.binding,
        previewDigest,
      }, key.key);
      if (!approved.ok) {
        // A refusal is a product state. Expiry in particular is a disclosure Orbit
        // already made ("Kept until …"), so it comes back as that sentence rather
        // than as `candidate-expired`.
        return res.status(409).json({ ...approved, message: candidateRefusalCopy(approved.reason) });
      }
      return res.json({
        ok: true,
        reason: approved.reason,
        subjectDigest: approved.subjectDigest,
        candidate: safeCandidateDto(readCandidate(db(), candidate.row.candidate_id, key.key)),
        provenanceLabel: PROVENANCE_LABELS.APPROVED,
      });
    } catch (error) {
      return res.status(500).json({ error: String(error?.message || error) });
    }
  });

  app.post('/api/agent-sessions/:sessionId/candidates/:candidateId/transfer', requireLocalhost, async (req, res) => {
    const key = await contentKey();
    if (!key.ok) return res.status(503).json({ error: key.message, reason: key.reason });
    try {
      const candidate = candidateForSession(db(), req.params.sessionId, req.params.candidateId, key.key);
      if (!candidate) return res.status(404).json({ error: 'candidate not found' });
      if (!candidate.readable || !candidate.binding) {
        return res.status(409).json({ ok: false, reason: 'candidate-unreadable' });
      }
      const header = validatePromptHeader(candidate.content);
      if (!header.valid) return res.status(400).json({ code: 'INVALID_PROMPT_HEADER', error: header.error });

      const activeApprovals = db().prepare(`
        SELECT approval_nonce
          FROM agent_session_candidate_transfers
         WHERE candidate_id = ? AND session_id = ?
           AND nonce_state = 'active' AND claim_state = 'unclaimed'
         ORDER BY approved_at DESC
         LIMIT 2
      `).all(candidate.row.candidate_id, candidate.row.session_id);
      if (activeApprovals.length !== 1) {
        return res.status(409).json({
          ok: false,
          reason: activeApprovals.length ? 'multiple-active-approvals' : 'active-approval-required',
        });
      }
      const approvalNonce = activeApprovals[0].approval_nonce;
      const claimed = claimTransfer(db(), { approvalNonce });
      if (!claimed.ok) return res.status(409).json(claimed);
      if (claimed.transfer.candidate_id !== candidate.row.candidate_id) {
        return res.status(409).json({ ok: false, reason: 'approval-candidate-mismatch' });
      }

      // audit-045 Finding 1: fail closed. The destination could have been
      // deregistered, or (a registered project with no path configured, like the
      // operator's "danceos" slug) never had anywhere to dispatch into, since
      // approval was granted. The nonce is already permanently consumed by
      // claimTransfer above, so there is no going back to `draft` here — the
      // candidate must land in `transfer_error`, never `pipeline_owned`, and
      // nothing may be enqueued.
      const destinationProjectAtTransfer = String(candidate.binding?.destinationProject || '');
      const destinationSettingsAtTransfer = destinationProjectAtTransfer
        ? getProject(destinationProjectAtTransfer) : null;
      if (!destinationSettingsAtTransfer || !String(destinationSettingsAtTransfer.path || '').trim()) {
        const failed = failTransferForInvalidDestination(db(), {
          candidateId: candidate.row.candidate_id,
          approvalNonce,
          reason: destinationSettingsAtTransfer
            ? 'destination-project-no-path'
            : 'destination-project-unknown',
        });
        const currentAfterFailure = readCandidate(db(), candidate.row.candidate_id, key.key);
        return res.status(409).json({
          ok: false,
          result: failed.result,
          reason: failed.reason,
          message: `Orbit could not transfer this candidate: "${destinationProjectAtTransfer}" ${
            destinationSettingsAtTransfer ? 'has no configured project path' : 'is not a registered project'
          }.`,
          candidate: safeCandidateDto(currentAfterFailure),
          provenanceLabel: candidateProvenanceLabel(currentAfterFailure?.row?.state),
        });
      }

      const subjectDigest = computeApprovalSubjectDigest({
        content: candidate.content,
        binding: candidate.binding,
        sessionId: candidate.row.session_id,
        sourceRanges: candidate.sourceRanges,
        artifactType: candidate.row.artifact_type,
        revision: candidate.row.revision,
      });
      const committed = commitTransferToPipeline(getQueueDb(), {
        originKey: claimed.originKey,
        sessionId: candidate.row.session_id,
        candidateId: candidate.row.candidate_id,
        candidateRevision: candidate.row.revision,
        approvalNonce,
        bindingDigest: destinationBindingDigest(candidate.binding),
        subjectDigest,
        enqueue: () => ({
          id: queueEnqueue(candidate.binding.destinationProject, String(candidate.content), {
            source: 'agent-session-pipeline-transfer',
            sessionId: candidate.row.session_id,
            candidateId: candidate.row.candidate_id,
            originKey: claimed.originKey,
            pipelineDestinationBinding: candidate.binding,
            approvalSubjectDigest: subjectDigest,
            executionMode: candidate.binding.executionMode,
            provenanceLabel: PROVENANCE_LABELS.PIPELINE,
          }, 'pending_approval'),
        }),
      });
      const reconciled = reconcileTransfer(db(), getQueueDb(), { candidateId: candidate.row.candidate_id });
      const current = readCandidate(db(), candidate.row.candidate_id, key.key);
      const resolved = reconciled.ok === true;
      const status = resolved ? (reconciled.result === 'pipeline_owned' ? 201 : 200) : 409;
      return res.status(status).json({
        ok: resolved,
        result: reconciled.result || null,
        transfer: committed,
        dispatchApprovalRequired: true,
        reconciliation: reconciled,
        candidate: safeCandidateDto(current),
        provenanceLabel: candidateProvenanceLabel(current?.row?.state),
      });
    } catch (error) {
      return res.status(500).json({ error: String(error?.message || error) });
    }
  });

  // Edit a draft. `editCandidate` bumps the revision, which invalidates any
  // approval bound to the previous one — so after this the state is `draft` and
  // the user must review and approve again against a FRESH preview digest.
  app.post('/api/agent-sessions/:sessionId/candidates/:candidateId/edit', requireLocalhost, async (req, res) => {
    const key = await contentKey();
    if (!key.ok) return res.status(503).json({ error: key.message, reason: key.reason });
    try {
      const candidate = candidateForSession(db(), req.params.sessionId, req.params.candidateId, key.key);
      if (!candidate) return res.status(404).json({ error: 'candidate not found' });
      const body = req.body || {};
      if (!String(body.content ?? '').trim()) {
        return res.status(400).json({ ok: false, reason: 'candidate-content-required' });
      }
      let binding;
      if (body.destinationProject !== undefined || body.baseSelectionPolicy !== undefined) {
        const destinationProject = String(body.destinationProject || candidate.binding?.destinationProject || '');
        binding = buildDestinationBinding({
          destinationProject,
          destinationConfigRevision: computeDestinationConfigRevision(
            destinationProject ? getProject(destinationProject) : null,
          ),
          executionMode: body.executionMode || candidate.binding?.executionMode || 'default',
          baseSelectionPolicy: body.baseSelectionPolicy
            || candidate.binding?.baseSelectionPolicy
            || (body.baseCommit ? 'exact_commit' : 'dispatch_time_policy'),
          baseCommit: body.baseCommit || null,
          configuredRef: body.configuredRef || candidate.binding?.configuredRef || null,
        });
      }
      const edited = editCandidate(db(), {
        candidateId: candidate.row.candidate_id,
        content: String(body.content ?? ''),
        ...(binding ? { binding } : {}),
      }, key.key);
      if (!edited.ok) {
        return res.status(409).json({ ...edited, message: candidateRefusalCopy(edited.reason) });
      }
      return res.json({
        ok: true,
        reason: edited.reason,
        candidate: safeCandidateDto(readCandidate(db(), candidate.row.candidate_id, key.key)),
        provenanceLabel: PROVENANCE_LABELS.PREPARED,
      });
    } catch (error) {
      return res.status(400).json({ ok: false, error: String(error?.message || error) });
    }
  });

  // Discard. Draft and approved only; `transferring`, `transfer_error` and
  // `pipeline_owned` refuse with the reason said in plain words.
  app.post('/api/agent-sessions/:sessionId/candidates/:candidateId/discard', requireLocalhost, async (req, res) => {
    const key = await contentKey();
    if (!key.ok) return res.status(503).json({ error: key.message, reason: key.reason });
    try {
      const candidate = candidateForSession(db(), req.params.sessionId, req.params.candidateId, key.key);
      if (!candidate) return res.status(404).json({ error: 'candidate not found' });
      const discarded = discardCandidate(db(), { candidateId: candidate.row.candidate_id });
      if (!discarded.ok) {
        return res.status(409).json({ ...discarded, message: candidateRefusalCopy(discarded.reason) });
      }
      return res.json({ ok: true, reason: discarded.reason, candidateId: candidate.row.candidate_id, candidate: null });
    } catch (error) {
      return res.status(500).json({ error: String(error?.message || error) });
    }
  });

  app.post('/api/agent-sessions/:sessionId/candidates/:candidateId/resolve', requireLocalhost, async (req, res) => {
    const key = await contentKey();
    if (!key.ok) return res.status(503).json({ error: key.message, reason: key.reason });
    try {
      const candidate = candidateForSession(db(), req.params.sessionId, req.params.candidateId, key.key);
      if (!candidate) return res.status(404).json({ error: 'candidate not found' });
      const reconciliation = reconcileTransfer(db(), getQueueDb(), { candidateId: candidate.row.candidate_id });
      const current = readCandidate(db(), candidate.row.candidate_id, key.key);
      return res.status(reconciliation.ok ? 200 : 409).json({
        ok: reconciliation.ok,
        reconciliation,
        candidate: safeCandidateDto(current),
        provenanceLabel: candidateProvenanceLabel(current?.row?.state),
      });
    } catch (error) {
      return res.status(500).json({ error: String(error?.message || error) });
    }
  });

  // ── #7927b — the Sessions workspace's read-only Changes pane ────────────────────
  //
  // Where is this Session's tree, and what is it pinned to? A live local Session answers
  // from its runtime record; an ended one from its durable row, whose folder path is
  // decrypted with the content key exactly as Session history does. A Session owned by
  // another node is not diffed from here: this node cannot see that node's disk.
  async function sessionTreeFor(sessionId) {
    const id = String(sessionId || '');
    if (remoteSessions.get(id)) return { remote: true };
    const live = getLiveSession(id);
    if (live) return { workspaceRoot: live.workspaceRoot, baseCommit: live.baseCommit || null, baseBranch: live.baseBranch || null };
    const row = db().prepare('SELECT * FROM agent_sessions WHERE session_id = ?').get(id);
    if (!row) return { missing: true };
    const key = await contentKey();
    if (!key.ok) return { locked: true, message: key.message };
    const workspace = safeDecryptedPath(row, key.key);
    return { workspaceRoot: workspace.value || null, baseCommit: row.base_commit || null, baseBranch: row.base_branch || null };
  }

  function refuseTree(tree, res) {
    if (tree.remote) {
      res.status(409).json({ refused: true, reason: 'remote-session', message: 'This Session runs on another node; its changes are shown on that node.' });
      return true;
    }
    if (tree.missing) { res.status(404).json({ error: 'session not found' }); return true; }
    if (tree.locked) { res.status(503).json({ error: tree.message || 'The Session store is locked.' }); return true; }
    return false;
  }

  app.get('/api/agent-sessions/changes-summary', requireLocalhost, async (req, res) => {
    try {
      const summaries = {};
      for (const session of listAgentSessions()) {
        if (!session?.sessionId || !session.workspacePath) continue;
        const changes = await computeSessionChanges({
          workspaceRoot: session.workspacePath, baseCommit: session.baseCommit, baseBranch: session.baseBranch,
        });
        summaries[session.sessionId] = summarizeChanges(changes);
      }
      res.json({ summaries });
    } catch (error) {
      res.status(500).json({ error: String(error?.message || error) });
    }
  });

  app.get('/api/agent-sessions/:sessionId/changes', requireLocalhost, async (req, res) => {
    try {
      const tree = await sessionTreeFor(req.params.sessionId);
      if (refuseTree(tree, res)) return;
      res.json(await computeSessionChanges(tree));
    } catch (error) {
      res.status(500).json({ error: String(error?.message || error) });
    }
  });

  app.get('/api/agent-sessions/:sessionId/changes/diff', requireLocalhost, async (req, res) => {
    try {
      const tree = await sessionTreeFor(req.params.sessionId);
      if (refuseTree(tree, res)) return;
      const diff = await readSessionFileDiff({ ...tree, filePath: String(req.query.path || '') });
      if (!diff.ok) return res.status(diff.reason === 'file-not-in-change-list' ? 404 : 409).json(diff);
      // The absolute path is for "Open in editor" only, and it is the file the change
      // list already named inside this Session's own folder.
      res.json({ ...diff, absolutePath: tree.workspaceRoot ? join(tree.workspaceRoot, diff.file.path) : null });
    } catch (error) {
      res.status(500).json({ error: String(error?.message || error) });
    }
  });

  app.get('/api/agent-sessions/:sessionId/chrome', requireLocalhost, (req, res) => {
    const remote = remoteSessions.get(String(req.params.sessionId));
    if (remote) {
      void forwardSessionRequest(NODE_LINK_REQUESTS.CHROME, remote, {}).then(result => {
        if (result?.status !== 'completed' || !result?.data) {
          return res.status(409).json({
            refused: true, reason: 'owner-node-offline', nodeLabel: remote.nodeLabel,
            message: `${remote.nodeLabel || 'That node'} unreachable — the agent may still be running there; reconnecting`,
          });
        }
        return res.json({
          ...result.data,
          remote: true,
          ownerNodeId: remote.ownerNodeId,
          nodeLabel: remote.nodeLabel,
          workspaceLabel: describeNodePath(remote.nodeLabel, result.data.workspaceRoot || remote.workspaceRoot),
        });
      }).catch(error => res.status(500).json({ error: String(error?.message || error) }));
      return;
    }
    const chrome = sessionChrome(String(req.params.sessionId));
    if (!chrome) return res.status(404).json({ error: 'session not found' });
    res.json(chrome);
  });

  const agentSessionLaunchHandler = async (req, res) => {
    const body = req.body || {};
    // Swarm authorization is in-process only. A receipt in JSON is never a
    // capability to grow the roster while an approved swarm is running.
    if (getSwarmRuntime()?.active() && !req.swarmLaunch) {
      return res.status(403).json({ refused: true, reason: 'swarm-roster-fixed', message: 'Stop the active swarm before starting additional Orbit sessions.' });
    }
    // #8480 — an in-process brainstorm launch adds the session's own MCP entry. It is
    // read from the request object, never from the body, so an HTTP caller cannot
    // supply launch arguments.
    const brainstormLaunch = req.brainstormLaunch && Array.isArray(req.brainstormLaunch.extraArgs)
      && req.brainstormLaunch.extraArgs.every(arg => typeof arg === 'string') ? req.brainstormLaunch : null;
    const requestedAgentId = String(body.agentId || '').trim().toLowerCase();
    if (!requestedAgentId) {
      return res.status(400).json({ error: 'agentId is required' });
    }
    if (UNSUPPORTED_AGENT_SESSION_RUNNERS.has(requestedAgentId)) {
      return res.status(409).json({
        refused: true,
        reason: 'runner-no-longer-supported',
        agentId: requestedAgentId,
        message: 'This agent is no longer supported in Orbit.',
        error: 'This agent is no longer supported in Orbit.',
      });
    }
    const runnerId = requestedAgentId === 'claude-code' ? 'claude' : requestedAgentId;
    const definition = getCodingRunnerDefinition(runnerId);
    if (!definition) {
      return res.status(400).json({ error: `unknown agent: ${requestedAgentId}` });
    }
    // ── Ownership BEFORE readiness ───────────────────────────────────────────
    //
    // `runnerReadiness()` and `resolveHarnessExecutable()` describe THIS COMPUTER. If
    // they ran first, a Linux project whose node has Codex installed and signed in would
    // be refused with "Codex CLI is not available yet" because the Windows desktop does
    // not have Codex — a sentence about the wrong machine, refusing a launch that would
    // have worked. So the folder's owner is resolved first, and a remote launch leaves
    // for the node before this process says anything about what it has installed.
    const workspaceRoot = String(body.workspaceRoot || '').trim();
    if (!workspaceRoot) {
      return res.status(400).json({ error: 'workspaceRoot is required' });
    }
    const identity = sessionProjectIdentity(workspaceRoot);
    const owner = body.ownerNodeId ? await resolveExplicitNodeOwner(body.ownerNodeId) : await resolveOwnerForWorkspace(workspaceRoot);
    if (owner.refused) {
      return res.status(409).json({
        refused: true,
        reason: owner.reason,
        message: owner.message,
        error: owner.message,
        nodeLabel: owner.nodeLabel || null,
        ownerNodeId: owner.ownerNodeId || null,
      });
    }
    if (owner.remote && req.swarmLaunch) {
      return res.status(409).json({ refused: true, reason: 'swarm-workspace-node-mismatch',
        message: 'The approved workspace belongs to another node. Propose the member on its workspace owner.' });
    }
    if (owner.remote && brainstormLaunch) {
      return res.status(409).json({ refused: true, reason: 'brainstorm-workspace-not-local',
        message: 'A brainstorm runs in a scratch folder on this computer.', error: 'A brainstorm runs in a scratch folder on this computer.' });
    }
    if (owner.remote) {
      const forwarded = await forwardLaunch(owner, body);
      if (!forwarded.ok) {
        return res.status(409).json({
          refused: true,
          reason: forwarded.reason,
          code: forwarded.code,
          message: forwarded.message,
          error: forwarded.message,
          nodeLabel: forwarded.nodeLabel,
          ownerNodeId: forwarded.ownerNodeId,
        });
      }
      remoteSessions.register(forwarded.remoteSessionId, {
        ownerNodeId: forwarded.ownerNodeId,
        remoteSessionId: forwarded.remoteSessionId,
        nodeLabel: forwarded.nodeLabel,
        workspaceRoot,
        displayPath: forwarded.displayPath,
      });
      saveRemoteBinding(db(), { sessionId: forwarded.remoteSessionId, ownerNodeId: forwarded.ownerNodeId,
        nodeLabel: forwarded.nodeLabel, projectId: identity.projectId, workspaceRoot, displayPath: forwarded.displayPath });
      try { recordLastUsedWorkspace(workspaceRoot); } catch { /* the Session still ran */ }
      try { recordLastUsedAgent(requestedAgentId); } catch { /* the Session still ran */ }
      return res.json({
        ...forwarded.started,
        ok: true,
        sessionId: forwarded.remoteSessionId,
        ownerNodeId: forwarded.ownerNodeId,
        remoteSessionId: forwarded.remoteSessionId,
        nodeLabel: forwarded.nodeLabel,
        displayPath: forwarded.displayPath,
        remote: true,
      });
    }

    const readiness = runnerReadiness().find((entry) => entry.runnerId === definition.id);
    if (!readiness) {
      return res.status(400).json({ error: `unknown agent: ${requestedAgentId}` });
    }
    if (!readiness.launchable) {
      const message = runnerReadinessMessage(readiness);
      return res.status(409).json({
        refused: true,
        reason: 'runner-not-launchable',
        agentId: definition.id === 'claude' ? 'claude-code' : definition.id,
        runnerId: definition.id,
        message,
        error: message,
        needs: readiness.needs,
      });
    }
    // The route owns runner identity. The renderer may select an id, but it may not
    // substitute another executable or label through command/agentLabel fields.
    const agentId = definition.id === 'claude' ? 'claude-code' : definition.id;
    const agentLabel = definition.label;
    const agentVendor = readiness.vendor;
    const structuredSupport = structuredModeSupportFor(runnerId);
    const measuredCliVersion = structuredSupport.measuredCliVersion
      || readiness.measuredCliVersion
      || null;

    // Resolve the agent's binary HERE rather than trusting the caller.
    //
    // The renderer has no business knowing where claude.exe lives, and a UI that has to
    // supply an absolute path is a UI that will eventually supply the wrong one. Orbit
    // already has one probe for this — the same one Settings uses — so resolving through
    // it keeps the launch path and the availability display from drifting into two
    // different answers about whether an agent is installed.
    let command = '';
    let args = [];
    let harnessAuthenticatedProviders = [];
    const resolved = await resolveHarnessExecutable(definition);
    if (!resolved.command) {
      return res.status(409).json({
        refused: true,
        reason: 'agent-not-installed',
        error: `${definition.label} is not installed on this machine.`,
        message: `${definition.label} could not be found. Install it, or set ${definition.envOverride}.`,
      });
    }
    command = resolved.command;
    // A shim resolves to an interpreter plus an entry path; those args come first.
    if (resolved.args?.length) args = [...resolved.args];
    harnessAuthenticatedProviders = resolved.authenticatedProviders || [];
    if (brainstormLaunch) args = [...args, ...brainstormLaunch.extraArgs];

    // ── The chosen model, refused or passed on ────────────────────────────────
    //
    // FOUND 2026-09-03: the sheet has always sent `modelId`, and this route has always
    // REMEMBERED it and then dropped it. Nothing turned it into an argument, so for a
    // runner with no default of its own the operator's choice had no effect at all and
    // the Session ran on whatever the CLI picked.
    //
    // Worse than inert: an Agent Session exists to run commands, and a model that cannot
    // call tools produces a Session that starts, looks healthy, accepts a prompt and can
    // never do the thing the product is for. That failure is silent from Orbit's side —
    // the vendor explains it on its own screen, which Orbit does not read. Refusing at
    // launch with a sentence naming the reason is strictly better, and the judgement is
    // the vendor's own `tool_call` flag rather than anything Orbit invents.
    const chosenModelId = explicitLaunchModelId(body.modelId);
    if (chosenModelId) {
      const toolCheck = assertModelSupportsTools({
        runnerId, modelId: chosenModelId, authenticatedProviders: harnessAuthenticatedProviders,
      });
      if (!toolCheck.ok) {
        return res.status(409).json({
          refused: true, reason: toolCheck.reason, error: toolCheck.message, message: toolCheck.message,
        });
      }
      // The sheet only offers models from Orbit's own catalogue. Pass that explicit
      // choice through for every runner; the catalogue is not limited to runners that
      // also expose a runner-specific capability catalogue (Claude is the important
      // example). A caller-supplied flag remains authoritative for resume/compatibility.
      const hasModelFlag = args.some(arg => arg === '--model' || arg.startsWith('--model='));
      if (!hasModelFlag) {
        args = [...args, '--model', chosenModelId];
      }
      // If the chosen model came from the operator's local config (e.g. a llama.cpp
      // provider), verify the server is actually listening before we hand a session
      // key back. A 409 here is recoverable; a session that starts and then stalls
      // silently because the local inference process is not running is not.
      const _listed = toolCapableModelsFor({ runnerId, authenticatedProviders: harnessAuthenticatedProviders });
      const reachCheck = await checkConfigModelReachability({ modelId: chosenModelId, listed: _listed });
      if (reachCheck.reachable === false) {
        return res.status(409).json({
          refused: true,
          reason: 'config-model-server-unreachable',
          error: `local model server at ${reachCheck.baseURL} is not running`,
          message: `local model server at ${reachCheck.baseURL} is not running`,
        });
      }
    }

    const key = await contentKey();
    if (!key.ok) return res.status(503).json({ error: key.message, reason: key.reason });

    // Return uses the vendor's own saved conversation identity without ever exposing
    // that encrypted identifier to the renderer. It is bound to the same project and
    // agent; a mismatch is a refusal, never a silent fresh launch.
    let resumeVendorConversationId = null;
    const returnFromSessionId = String(body.returnFromSessionId || '').trim();
    if (returnFromSessionId) {
      migrateUnknownSessionProjects(db(), key.key);
      const source = db().prepare('SELECT project_id, agent_id, display_path_enc FROM agent_sessions WHERE session_id = ?')
        .get(returnFromSessionId);
      if (!source) {
        return res.status(404).json({ refused: true, reason: 'return-session-not-found', message: 'That Session is no longer available to return to.' });
      }
      const requestedProjectId = sessionProjectIdentity(safeDecryptedPath(source, key.key).value).projectId;
      if (source.project_id !== requestedProjectId || source.agent_id !== agentId) {
        return res.status(409).json({
          refused: true,
          reason: 'return-binding-mismatch',
          message: 'Return is available only for the same project and coding agent.',
        });
      }
      const captured = readVendorConversationCapture(db(), returnFromSessionId, key.key);
      if (!captured.ok || captured.readable === false || !captured.vendorConversationId) {
        return res.status(409).json({
          refused: true,
          reason: 'return-memory-unavailable',
          message: 'The coding agent did not leave memory that Orbit can return to.',
        });
      }
      resumeVendorConversationId = captured.vendorConversationId;
    }

    // Which channel the caller wants. Validated against the closed set and REFUSED
    // when it is neither, rather than defaulting: silently handing back a terminal to
    // a caller that asked for a conversation is the same confusing failure the runtime
    // refuses to produce for an unmeasured runner.
    const requestedChannel = body.channelMode == null ? CHANNEL_MODES.PTY : String(body.channelMode);
    if (requestedChannel !== CHANNEL_MODES.PTY && requestedChannel !== CHANNEL_MODES.STRUCTURED) {
      return res.status(400).json({ error: `unknown channelMode: ${requestedChannel}` });
    }

    try {
      // #7927b — read the base BEFORE the agent exists, so nothing it does can move it.
      // A failure here is "no base", never a refused launch. It is read before the slot
      // yield, not between the yield and the start: nothing may await in that window,
      // or a concurrent launch could take the slot this request just freed.
      const base = await captureSessionBase(workspaceRoot).catch(() => ({ baseCommit: null, baseBranch: null }));
      // All launch inputs have been validated by this point. Yielding here means a
      // failed admission or missing confirmation never ends an unrelated Session.
      const slot = body.confirmationReceiptId ? await ensureAgentSessionSlot(db()) : { ok: true, yielded: null };
      if (!slot.ok) return res.status(409).json(slot);
      const started = startAgentSession(db(), {
        baseCommit: base.baseCommit,
        baseBranch: base.baseBranch,
        projectId: identity.projectId,
        projectName: identity.projectName,
        sessionTitle: body.sessionName ?? body.title ?? null,
        workspaceRoot,
        agentId,
        agentLabel,
        agentVendor,
        command,
        args,
        cols: Number(body.cols) || 120,
        rows: Number(body.rows) || 30,
        orbitDir,
        cliVersion: measuredCliVersion,
        profileKind: String(body.profileKind || 'full_access'),
        confirmationReceiptId: body.confirmationReceiptId == null ? null : String(body.confirmationReceiptId),
        swarmLaunch: req.swarmLaunch || null,
        // The renderer may not turn recording on. Resolve the durable setting at
        // this exact launch boundary, rather than reusing a setup-screen value.
        recordingRequested: resolveRecordingPreference(identity.projectId).recordingRequested
          && recordingSupportFor(runnerId).supported,
        contentKey: key.key,
        resumeVendorConversationId,
        channelMode: requestedChannel,
        modelId: chosenModelId || null,
      });
      // A refusal is a 409, not a 500: the request was well formed and the product
      // declined it for a reason the user is entitled to read.
      if (!started.ok) return res.status(started.refused ? 409 : 500).json(started);
      if (req.swarmLaunch) {
        const memberRecord = getLiveSession(started.sessionId);
        if (memberRecord) memberRecord.swarmId = req.swarmLaunch.id;
      }
      // Remember the folder and the model THAT ACTUALLY STARTED, not the ones the
      // sheet was showing: a dialog the user opened and cancelled is not a choice
      // they made. Best-effort — a Session that is running must not be reported as
      // failed because a preference could not be written.
      // #8480 — a brainstorm's scratch folder is not a folder the user chose, so it
      // never becomes the next sheet's remembered workspace or choices.
      if (!brainstormLaunch) { try { recordLastUsedWorkspace(workspaceRoot); } catch { /* the Session still ran */ } }
      if (!brainstormLaunch) { try { recordLastUsedAgent(agentId); } catch { /* the Session still ran */ } }
      // Remember the SURFACE that actually started, on the same rule as the folder and
      // the model: what ran, not what a dialog was showing. Without this the operator
      // re-picks Codex's conversation on every launch, because its declared default is
      // the terminal.
      if (!brainstormLaunch) { try { recordLastUsedChannelMode(agentId, requestedChannel); } catch { /* the Session still ran */ } }
      try {
        const chosenModel = explicitLaunchModelId(body.modelId);
        if (chosenModel && !brainstormLaunch) recordLastUsedModel(agentId, chosenModel);
      } catch { /* the Session still ran */ }
      // Echo the channel back so the client renders the surface it actually got rather
      // than the one it asked for. They are the same today; they would not be if a
      // future runner's structured support were withdrawn.
      res.json({ ...started, agentId, agentLabel, agentVendor, modelId: chosenModelId || null, channelMode: requestedChannel,
        ...(slot.yielded ? { slotYield: slot.yielded } : {}) });
    } catch (error) {
      res.status(500).json({ error: String(error?.message || error) });
    }
  };
  _agentSessionLaunchHandler = agentSessionLaunchHandler;
  app.post('/api/agent-sessions', requireLocalhost, agentSessionLaunchHandler);
  // Compatibility contract for source fixtures: the durable preference is resolved at the
  // launch boundary from the project id, never from renderer-supplied recording state.
  // recordingRequested is resolved from the canonical slug-or-folder identity above.

  /**
   * The models an agent may actually be launched on.
   *
   * Exists because the launch sheet's Model dropdown was empty for OpenCode and said so.
   * It is filled by matching Orbit's own catalogue against each runner's recorded
   * `supportedModels`, and OpenCode's is the literal string `provider/model` — a
   * description of the format, not a pattern that matches an id. So the operator chose
   * OpenCode's model outside Orbit, which is how a Session ended up on an image model
   * that could not run a single command.
   *
   * Every model returned here is tool-capable by the vendor's own record, and the list is
   * scoped to providers that vendor reports as signed in. Provider names only; no
   * credential is read to build this.
   */
  app.get('/api/agent-sessions/runner-models', requireLocalhost, async (req, res) => {
    try {
      const agentId = String(req.query.agentId || 'claude-code');
      const runnerId = agentId === 'claude-code' ? 'claude' : agentId;
      if (!runnerModelCatalogue(runnerId)) {
        return res.json({ agentId, models: [], reason: 'no-model-catalogue-for-runner', providersScoped: false });
      }
      let authenticatedProviders = [];
      const definition = getCodingRunnerDefinition(runnerId);
      if (definition) {
        try {
          const resolved = await resolveHarnessExecutable(definition);
          authenticatedProviders = resolved.authenticatedProviders || [];
        } catch { /* an unprobed harness yields an unscoped list, which says so below */ }
      }
      // Same reason as the runner list above: warm the worker-backed lookup
      // before the synchronous catalogue read consults it.
      const configuredDefault = await runnerDefaultModelIdAsync({ runnerId }).catch(() => null);
      const listed = toolCapableModelsFor({ runnerId, authenticatedProviders });
      // Display only. An isolated launch does not read the operator's settings,
      // and a missing field stays unknown rather than a catalogue stand-in.
      let agentDefaultModel = null;
      try {
        const plan = resolveConfigIsolation({ runnerId, env: process.env });
        agentDefaultModel = agentDefaultResolutionForLaunch({
          runnerId,
          isolate: plan.isolate === true,
        });
      } catch { agentDefaultModel = null; }
      res.json({
        agentId,
        models: listed.models,
        defaultModelId: listed.defaultModelId || configuredDefault || runnerDefaultModelId({ runnerId }),
        agentDefaultModel,
        providersScoped: listed.providersScoped,
        authenticatedProviders,
        rejectedForTools: listed.rejectedForTools ?? 0,
        reason: listed.reason,
      });
    } catch (error) {
      res.status(500).json({ error: String(error?.message || error) });
    }
  });

  app.post('/api/agent-sessions/:sessionId/end', requireLocalhost, async (req, res) => {
    const remote = remoteSessions.get(String(req.params.sessionId));
    if (remote) {
      const result = await forwardSessionRequest(NODE_LINK_REQUESTS.END, remote, {
        reason: String(req.body?.reason || 'user-requested'),
      });
      if (result?.status !== 'completed') {
        return res.status(409).json({
          refused: true,
          reason: 'owner-node-offline',
          nodeLabel: remote.nodeLabel,
          message: `${remote.nodeLabel || 'That node'} unreachable — the agent may still be running there; Orbit did not end it.`,
        });
      }
      remoteSessions.forget(String(req.params.sessionId));
      deleteRemoteBinding(db(), String(req.params.sessionId));
      return res.json({ ...result.data, remote: true, ownerNodeId: remote.ownerNodeId });
    }
    const key = await contentKey();
    if (!key.ok) return res.status(503).json({ error: key.message });
    try {
      const ended = await endAgentSession(db(), String(req.params.sessionId), {
        reason: String(req.body?.reason || 'user-requested'),
      });
      res.json(ended);
    } catch (error) {
      res.status(500).json({ error: String(error?.message || error) });
    }
  });

  // #7219a — "Not now" on the context-meter handoff-trigger modal: re-arms the trigger
  // at the fixed 90% tier rather than staying silently disarmed for the rest of the
  // epoch (see handoff-trigger.js).
  app.post('/api/agent-sessions/:sessionId/handoff/dismiss', requireLocalhost, async (req, res) => {
    if (await forwardRemoteSessionRequest(req.params.sessionId,
      NODE_LINK_REQUESTS.HANDOFF_DISMISS, {}, res)) return;
    res.json(dismissHandoffTrigger(String(req.params.sessionId || '')));
  });

  // #7219a — the "Hand off" flow, fired by the trigger modal's Yes or by the header
  // button at any time. Every step is sequential and any failure leaves the OLD Session
  // running and reports exactly which step failed:
  //   write     — the governed message to the running agent (session-runtime.js)
  //   assemble  — src/handoff.js's own assembler; never a second copy of that logic
  //   launch    — the SAME launch authority every other Agent Session goes through
  //   deliver   — the handoff as the new Session's first message
  // Only after `deliver` succeeds is the old Session ended (reason 'handed-off').
  app.post('/api/agent-sessions/:sessionId/handoff', requireLocalhost, async (req, res) => {
    // A remote handoff runs ENTIRELY on the owner node: the governed write to the running
    // agent, the assembly, the new launch and the delivery all need the agent, the
    // content key and the launch authority, and exactly one machine has all three.
    if (await forwardRemoteSessionRequest(req.params.sessionId,
      NODE_LINK_REQUESTS.HANDOFF, req.body || {}, res)) return;
    const sharedOutcome = await performAgentSessionHandoff(String(req.params.sessionId || ''), req.body || {});
    return res.status(sharedOutcome.statusCode).json(sharedOutcome.body);

  });

  // The link half of the surface. Mounted routes and an answering node are one decision:
  // this line runs only after the ship switch let the routes mount, and only after
  // `_agentSessionLaunchHandler` is bound, so a request that arrives over the link finds
  // the same launch authority a local POST would.
  const nodeHost = registerAgentSessionNodeHost();

  return { agentSessionsDbPath, nodeHost };
}

/**
 * WebSocket attach. Called from the server's upgrade handler after auth.
 *
 * Deliberately does no authority work of its own — it hands the socket to the
 * runtime, which owns the lease and the broker.
 */
export function handleAgentSessionTerminalConnection(socket, sessionId, viewerKind = 'desktop') {
  const binding = remoteSessions.get(String(sessionId || ''));
  if (binding) {
    const viewerId = randomUUID();
    return {
      ok: true,
      remote: true,
      ownerNodeId: binding.ownerNodeId,
      bridge: createRemoteLink(binding).then((link) => bridgeRemoteAgentSession({
        socket, binding, link, viewerId, viewerKind,
      })),
    };
  }
  // Pass the database so a dead process found at reattach is recorded DURABLY, not just
  // reported to this one viewer. Without it the finding lives only in the frame sent to
  // whoever happened to reconnect first, and the next viewer probes again from scratch —
  // or worse, startup reconciliation never learns the epoch is dead.
  if (viewerKind === 'desktop') return attachViewer(String(sessionId || ''), socket, db());
  return attachViewer(String(sessionId || ''), socket, db(), { viewerKind });
}

/**
 * Start the background maintenance an Agent Sessions host needs.
 *
 * Lives here rather than in server.js because this module owns the database handle, and
 * handing that out purely so the caller can pass it back is how two sources of truth for
 * one connection get created. server.js calls this once at startup and holds the handle
 * so it can be stopped.
 *
 * Until this was called, the idle policy was dead code: every Session ever opened kept a
 * live PTY and a real CLI process for as long as the server ran, with no cap and no
 * reaping — the leak the sweep was written to prevent.
 */
/** Connect Bridge wake-on-note to this process's Session runtime. Off until the setting is on. */
export function installAgentSessionNoteWaker() {
  return installNoteWaker({
    getSettings: () => loadConfig().settings || {},
    log,
    ops: {
      targetState: (sessionId) => wakeTargetState(sessionId),
      typeInto: (sessionId, text) => deliverWakeMessage(sessionId, text),
      resumeSupported: (sessionId) => agentSessionResumeSupported(sessionId),
      relaunch: (sessionId, text) => relaunchAgentSessionForWake(sessionId, text),
      verifyToken: (sessionId, token) => verifyAgentSessionWakeToken(sessionId, token),
    },
  });
}

export function startAgentSessionMaintenance() {
  // Nothing to maintain when the feature was never mounted — and touching db() here
  // would create the Sessions database on a machine that is not allowed to have
  // Sessions at all.
  const availability = agentSessionsAvailability();
  if (!availability.available) return { stop: () => {}, started: false, reason: availability.reason };
  return startIdleSweep(db(), { onSweep: () => getSwarmRuntime()?.tick() });
}
