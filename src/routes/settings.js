import { normalizeOperatorToolProfile } from '../mcp-agent-tool-profile.js';
import { isDispatchSettingEnabledValue } from '../native-approval-authority.js';
import { normalizeNightlyReleaseSettings } from '../nightly-release-check.js';
export function containsDispatchPolicyEnable(value) {
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) =>
    (key.split('.').at(-1) === 'dispatchWithoutHumanApproval' && isDispatchSettingEnabledValue(child))
    || containsDispatchPolicyEnable(child));
}
import { DEFAULT_DEEP_REVIEW_PROMPT, deepReviewModelReadiness, normalizeReviewPreferences } from '../review-settings.js';
// ── Settings + config + project management routes (Phase 2h-1 modular split) ──
// Extracted from src/server.js — see context/audits/audit-1792-server-split.md §47.
//
// Mounts ~22 routes from 8 originally-non-contiguous regions. The settings
// area in server.js is heavily interleaved with non-settings concerns
// (devtools endpoints, tasks, /node/info, /api/system-flags,
// /api/memtrace/state, /logs/recent) that all stay in server.js.
//
// Routes mounted, grouped by sub-area:
//   Layout persistence:
//     • GET/POST /config/settings, /config/captures
//   Settings API:
//     • GET  /api/settings/codex/auth-status
//     • GET  /api/settings/google-cli/health-status
//     • GET  /api/settings/models/refresh    — live model discovery (#1427)
//     • PATCH /api/settings                  — alias for POST /config/settings
//     • GET  /api/settings/mcp-servers/runpod/tools
//     • PUT  /api/settings/mcp-servers/runpod/disabled-tools
//   Model tiers:
//     • GET/POST /config/model-tiers
//   UI/dashboard layout:
//     • GET/POST /config/layout, /config/project-order
//     • GET/POST /config/sub-tab-colors, /config/pd-tab-configs
//   Project mgmt:
//     • POST   /config/reload                          — re-read config.json
//     • POST   /config/progress/:project               — update progress
//     • PUT    /config/project-field/:project          — set a single field
//     • DELETE /config/project/:project                — remove a project
//     • POST   /config/project/:slug/init-path         — set path + init files
//     • POST   /api/projects/:slug/regenerate-agent-files
//     • POST   /projects/:slug/settings                — per-project settings
//     • POST   /api/mcp-servers/test                   — read-only MCP tools/list test
//
// What deliberately STAYS in src/server.js:
//   • The orphan /api/projects/:slug/{sidebar-icon, settings GET/POST} routes
//     at server.js:9322-9385 — sit 7,000 lines before the main cluster, and
//     splicing them too would create unnecessary churn. Future Phase 2i could
//     consolidate them with this file.
//   • /api/system-flags, /api/memtrace/state, /logs/recent, /node/info,
//     /tasks (all 4 CRUD), all /api/dev/* and /api/devtools/*
//     — different concerns even though they sit between settings regions.
//   • Closure-bound helpers: broadcastDeployEvent, syncProjectsFromDisk,
//     getRemoteMcpDevBypassStatus.
//   • Late-initialized lets: _claudePath (set in startOrbit preflight),
//     _claudeCliFound (set when Claude CLI resolves). Passed as getters and
//     called lazily so the routes always read the current value.

import express from 'express';
import { readFileSync, writeFileSync, mkdirSync, existsSync, constants as fsConstants } from 'node:fs';
import fsp from 'node:fs/promises';
import { join, dirname, basename, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes as cryptoRandomBytes } from 'node:crypto';
import { runGitInWorker } from '../git-executor.js';
import { getGitCapability } from '../git-capability.js';
import { log } from '../logger.js';
import {
  createSwarmSettingsService,
  NODE_SWARM_SETTINGS_CAPABILITY,
  SWARM_SETTINGS_KEYS,
} from '../node-swarm-settings.js';
import { correctModelTier } from '../model-registry.js';
import { syncCodexMcpConfig } from '../codex-config.js';
import { resolveOrbitPort } from '../orbit-port.js';
import { writeClaudeProjectMcpConfig } from '../claude-project-mcp-config.js';
import { ORBIT_PROJECT_MCP_HEADER, ORBIT_SELF_MCP_PROJECT_HEADER, ORBIT_SELF_MCP_SCOPE_HEADER } from '../orbit-mcp-access.js';
// #7611 — the extra read folders that chats may browse are validated by the
// same module that enforces the read roots, so a value that could never be
// used as a root can never be saved either.
import { MCP_READ_EXTRA_FOLDERS_KEY, normalizeExtraReadFolders } from '../mcp-workspace-roots.js';
import { getCodexAuthStatus } from '../codex-auth-status.js';
import { getGrokAuthStatus } from '../grok-auth-status.js';
import { providerCliChecksPausedReason } from '../provider-cli-check-policy.js';
// #7216b: an operator-configured executable location is a new question, not a
// stale answer, so a harness settings change drops what discovery recorded.
import { invalidateCliDiscovery, discoverCli, CLI_DISCOVERY_STATE } from '../cli-discovery.js';
import { getDb } from '../queue.js';
import { resolveCodewhaleBinarySync } from '../codewhale-runner.js';
import { detectCodexCli, detectCodewhaleCli, detectGrokCli, detectMuseCli, detectOpenCode } from '../native-harness-runners.js';
import { authorityDiagnostics, resolveHarnessAuthority } from '../harness-permissions.js';
import { buildProjectScaffoldPlan, renderHandoffDefaultTemplate, scaffoldHandoffDefault, scaffoldProject, writeProjectScaffold } from '../project-scaffold.js';
import {
  loadConfig,
  saveConfig,
  getCaptureConfig,
  refreshProviderModelState,
  rebuildLegacyModelMirrors,
  normalizeModelState,
  EMERGENCY_CURATED_MODELS_FALLBACK,
  getCuratedModels,
  getCuratedModelsForProvider,
  refreshCuratedModelCandidates,
  MODEL_STATE_PROVIDERS,
  migrateOrbitAiSettings,
  normalizeOrbitAiSettings,
  getOrbitAiByokStatus,
  clampCoordinatorAdvisorModel,
  getCoordinatorAdvisorSettingsMetadata,
  mutateConfig,
  resolveCanonicalProjectsRoot,
  projectPathIsInsideProjectsRoot,
  HANDOFF_DEFAULT_MODES,
  validateProjectSettingValue,
} from '../config.js';
import { getRemoteDebuggingReadModel, setRemoteDebuggingPreference } from '../remote-debugging.js';
import { cloneProjectRecord, projectLedgerKey, renameProjectRecord, retireProjectId } from '../project-identity.js';
import { PROJECT_ROLE_OWNED, normalizeProjectRole } from '../project-role.js';
import { STABLE_ANTIGRAVITY_MODELS } from '../shared/gemini-models.js';
// #7615 — live local model list. The endpoint is the only authority for what a
// local server serves; these helpers never run on a timer.
import {
  LOCAL_TIER_DEFAULT_BASE_URLS,
  LOCAL_TIER_FALLBACK_LABEL,
  LOCAL_TIER_REQUEST_TIMEOUT_MS,
  fetchLocalModelList,
  isLocalTierProvider,
} from '../local-model-tier.js';
import { getSecret, setSecret, isVaultInitialized, listSecrets, loadVault, awaitVaultReady } from '../vault.js';
import { orbitDir } from '../paths.js';
import {
  startGitHubOAuth,
  cancelGitHubOAuth,
  disconnectGitHub,
  getGitHubConnectionStatus,
} from '../auth/github-oauth.js';
import {
  GITHUB_RECONNECT_REQUIRED_ERROR,
  GITHUB_RECONNECT_REQUIRED_MESSAGE,
  observeSavedGitHubTokenResponse,
} from '../auth/github-connection-state.js';
import { syncProjectIssues } from '../github-issues-sync.js';
import { getMemtraceActivityState } from '../memtrace-activity.js';
import { bootstrapProjectFromGit, getGitHistoryImportStatus, startGitHistoryImport } from '../git-bootstrap.js';
import { PROJECT_REGISTRATION_SOURCES, registerProject, getProjectGitSetupStatus, retryProjectGitSetup } from '../project-registration.js';
import { refreshPublicationWriterLaneForConfiguredProject } from '../publication-writer-gate.js';
import { configureUserGitIdentity, ORBIT_INITIAL_COMMIT_REQUIRED_PATHS } from '../project-git-initializer.js';
import { clearHarnessProbeCache, inspectAllHarnesses, inspectHarness, HARNESS_STATUSES } from '../agent-harness-runtime.js';
import { COMMAND_CODE_PROVIDER_ID, OPENCODE_GO_PROVIDER_ID } from '../coding-runner-registry.js';
import { commandCodeModels, openCodeGoModels } from '../agent-sessions/runner-model-catalog.js';
import {
  declineRemoteBackup,
  getRemoteBackupSnapshot,
  requestRemoteBackup,
} from '../project-remote-backup.js';
import {
  computeNextRunAt,
  createAlarm,
  isMaterialEdit,
  validateAlarm,
} from '../session-warmup-config.js';
import { writeJsonAtomic as _writeJsonAtomic } from '../utils/atomic-json.js';
import { enumerateRunpodMcpToolsForOperator } from '../runpod-mcp.js';
import runpodMcpPolicy from '../runpod-mcp-policy.cjs';
import {
  normalizeOptimizationProxy,
  OptimizationProxyConfigError,
} from '../ai-routing.js';
import {
  _modelProfileRows,
  _modelProfilePublicRow,
  _validateModelProfileConfig,
} from '../model-profile-utils.js';
import { normalizeQuotaHiddenProviders } from '../quota-provider-visibility.js';
import { validateAgentScorecardSetting } from '../agent-scorecard/record.js';
import { validateToolPackSetting } from '../mcp-tool-packs.js';
import { AGENT_REVIEW_SHIPPED_DEFAULTS, AGENT_REVIEW_TIER_KEY, DEFAULT_AGENT_REVIEW_INSTRUCTIONS, validateAgentReviewTierField } from '../agent-review-settings.js';

  let _latestConfig = null;
let _saveConfigQueue = Promise.resolve();
  let _claudeDesktopSyncQueue = Promise.resolve();
  let _claudeCodeSyncQueue = Promise.resolve();
const SETTINGS_ERROR_CODE = 'config_error';
const SETTINGS_ERROR_MESSAGE = "Orbit couldn't read this setting. Try restarting.";
const RUNPOD_CONFIG_REVISION_HEADER = 'X-Orbit-Config-Revision';
const {
  disabledToolsFromConfig,
  findRunpodServer,
  getRunpodToolRisk,
  normalizeRunpodDisabledTools,
  runpodDisabledToolsRevision,
} = runpodMcpPolicy;
const DEFAULT_APOLLO_SIVANTS_SETTINGS = { mode: 'proxy', credits_provider: 'anthropic', credits_model: 'claude-sonnet-5' };
const APOLLO_PERSONALITY_VALUES = new Set(['collaborative', 'professional', 'casual', 'pirate']);
const CLAUDE_AUTH_MODE_VALUES = new Set(['subscription', 'api_key', 'sivants_managed']);
const SETTINGS_PORT_MIN = 1024;
const SETTINGS_PORT_MAX = 65535;
const SETTINGS_PORT_ERROR = `port must be a whole number from ${SETTINGS_PORT_MIN} to ${SETTINGS_PORT_MAX}.`;
const QUEUE_POLL_INTERVAL_MIN = 5;
const QUEUE_POLL_INTERVAL_MAX = 120;
const QUEUE_POLL_INTERVAL_ERROR = `queuePollInterval must be a finite integer from ${QUEUE_POLL_INTERVAL_MIN} to ${QUEUE_POLL_INTERVAL_MAX}.`;

export function normalizeSettingsPort(value) {
  const raw = typeof value === 'string' ? value.trim() : value;
  const supportedType = typeof raw === 'number' || typeof raw === 'string';
  const port = !supportedType || raw === '' || raw === null || raw === undefined ? NaN : Number(raw);
  if (!Number.isInteger(port) || port < SETTINGS_PORT_MIN || port > SETTINGS_PORT_MAX) {
    throw new Error(SETTINGS_PORT_ERROR);
  }
  return port;
}

export function normalizeQueuePollInterval(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)
    || value < QUEUE_POLL_INTERVAL_MIN || value > QUEUE_POLL_INTERVAL_MAX) {
    throw new Error(QUEUE_POLL_INTERVAL_ERROR);
  }
  return value;
}

function normalizeDeepReviewUpdate(value, previous) {
  const normalized = normalizeReviewPreferences(value, previous);
  const readiness = deepReviewModelReadiness(normalized);
  return readiness.supported
    ? { ok: true, value: normalized }
    : { ok: false, error: readiness.reason };
}

function _anthropicSubscriptionModels() {
  const curated = getCuratedModelsForProvider('anthropic');
  return curated.length > 0
    ? curated
    : ['claude-fable-5-2', 'claude-fable-5', 'claude-opus-5', 'claude-sonnet-5', 'claude-opus-4-8', 'claude-haiku-4-5-20251001'];
}
const USER_MODEL_TIER_SCHEMA_VERSION = 1;
const MIN_PROJECT_PARALLEL_SESSIONS = 1;
const MAX_PROJECT_PARALLEL_SESSIONS = 5;
let _githubAutoBindAllStarted = false;
let _githubAutoBindAllInFlight = null;

function settingsError(extra = {}) {
  return { ...extra, error: SETTINGS_ERROR_CODE, message: SETTINGS_ERROR_MESSAGE };
}

function normalizeOptimizationProxyUpdate(updates) {
  if (!updates || !Object.prototype.hasOwnProperty.call(updates, 'optimizationProxy')) return;
  updates.optimizationProxy = normalizeOptimizationProxy(updates.optimizationProxy);
}

function sendSettingsWriteError(res, err) {
  if (err instanceof OptimizationProxyConfigError) {
    return res.status(400).json({ error: err.message, field: err.field });
  }
  return res.status(500).json(settingsError());
}

function validateProjectParallelSessions(settings) {
  if (!settings || typeof settings !== 'object'
    || !Object.prototype.hasOwnProperty.call(settings, 'maxParallelSessions')) return null;
  const value = settings.maxParallelSessions;
  if (!Number.isInteger(value) || value < MIN_PROJECT_PARALLEL_SESSIONS || value > MAX_PROJECT_PARALLEL_SESSIONS) {
    return `maxParallelSessions must be an integer from ${MIN_PROJECT_PARALLEL_SESSIONS} to ${MAX_PROJECT_PARALLEL_SESSIONS}.`;
  }
  return null;
}

function parseGitHubRepoFromRemote(remoteUrl) {
  const raw = String(remoteUrl || '').trim();
  if (!raw) return null;
  let pathPart = '';
  const ssh = /^git@github\.com:([^#?]+)$/i.exec(raw);
  if (ssh) {
    pathPart = ssh[1];
  } else {
    try {
      const url = new URL(raw);
      const host = url.hostname.toLowerCase();
      if (host !== 'github.com' && host !== 'www.github.com') return null;
      pathPart = url.pathname.replace(/^\/+/, '');
    } catch {
      return null;
    }
  }
  pathPart = pathPart.replace(/\.git$/i, '').replace(/\/+$/, '');
  const parts = pathPart.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const owner = parts[0];
  const name = parts[1];
  if (!owner || !name || /\s/.test(owner) || /\s/.test(name)) return null;
  return { owner, name, repoFullName: `${owner}/${name}` };
}

async function readProjectGitOrigin(projectPath) {
  if (!projectPath) return { ok: false, error: 'Project path is not configured.' };
  try {
    const result = await runGitInWorker(projectPath, ['remote', 'get-url', 'origin'], { timeout: 5000 });
    if (result.status !== 0) return { ok: false, error: result.stderr.trim() || 'No origin remote found.' };
    return { ok: true, remoteUrl: result.stdout.trim() };
  } catch (error) {
    return { ok: false, error: error?.message || 'Could not read git remote.' };
  }
}

async function verifyGitHubRepoAccess(repoFullName, token) {
  if (!token) return { ok: false, status: 400, error: 'GitHub not connected.' };
  const resp = await fetch(`https://api.github.com/repos/${encodeURIComponent(repoFullName).replace('%2F', '/')}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'User-Agent': 'Orbit',
      Accept: 'application/vnd.github+json',
    },
  });
  await observeSavedGitHubTokenResponse(token, resp.status);
  if (resp.ok) return { ok: true };
  if (resp.status === 404 || resp.status === 403) {
    return { ok: false, status: resp.status, error: `Signed-in GitHub account cannot access ${repoFullName}.` };
  }
  const text = await resp.text().catch(() => '');
  return { ok: false, status: resp.status, error: `GitHub API error (${resp.status}): ${text || 'no body'}` };
}

async function persistProjectGithubRepo(slug, repoFullName) {
  const trimmed = String(repoFullName || '').trim();
  const m = /^([^/\s]+)\/([^/\s]+)$/.exec(trimmed);
  if (!m) {
    const err = new Error('repoFullName must be in the form owner/repo.');
    err.statusCode = 400;
    throw err;
  }
  const [, owner, name] = m;
  const { config: savedConfig } = await _updateConfigSafe((diskConfig) => {
    if (!diskConfig.projects || !diskConfig.projects[slug]) {
      const err = new Error(`Project '${slug}' not found.`);
      err.statusCode = 404;
      throw err;
    }
    diskConfig.projects[slug].github_repo = trimmed;
    diskConfig.projects[slug].github_repo_owner = owner;
    diskConfig.projects[slug].github_repo_name = name;
  });

  const webhookKey = `github_webhook_secret_${slug}`;
  let webhookSecret = null;
  try { webhookSecret = getSecret(webhookKey); }
  catch { /* vault uninit — fall through to generate below */ }
  if (!webhookSecret) {
    webhookSecret = cryptoRandomBytes(32).toString('hex');
    try { await setSecret(webhookKey, webhookSecret, `GitHub webhook secret for ${slug}`); }
    catch (err) { log(`[github-oauth] could not persist webhook secret: ${err.message}`); }
  }

  const projectConfig = savedConfig.projects[slug];
  (async () => {
    try { await syncProjectIssues(slug, projectConfig); }
    catch (err) { log(`[github-oauth] initial sync for ${slug} failed: ${err.message}`); }
  })();

  return { savedConfig, repoFullName: trimmed, owner, name, webhookSecret };
}

async function autoBindMissingProjectGithubRepos(liveConfig) {
  if (_githubAutoBindAllInFlight) return _githubAutoBindAllInFlight;
  _githubAutoBindAllInFlight = (async () => {
    let token = null;
    try { token = getSecret('github_token'); } catch { /* vault uninit */ }
    if (!token) return { checked: 0, bound: 0 };

    const diskConfig = loadConfig();
    const projects = Object.entries(diskConfig.projects || {});
    let checked = 0;
    let bound = 0;
    for (const [slug, project] of projects) {
      if (project?.github_repo) continue;
      checked += 1;
      try {
        const origin = await readProjectGitOrigin(project.path);
        if (!origin.ok) continue;
        const parsed = parseGitHubRepoFromRemote(origin.remoteUrl);
        if (!parsed) continue;
        const access = await verifyGitHubRepoAccess(parsed.repoFullName, token);
        if (!access.ok) {
          log(`[github-oauth] auto-bind skipped ${slug}: ${access.error}`);
          continue;
        }
        const { savedConfig, repoFullName } = await persistProjectGithubRepo(slug, parsed.repoFullName);
        if (liveConfig) liveConfig.projects = savedConfig.projects;
        bound += 1;
        log(`[github-oauth] auto-bound ${slug} to ${repoFullName}`);
      } catch (err) {
        log(`[github-oauth] auto-bind failed for ${slug}: ${err.message || String(err)}`);
      }
    }
    return { checked, bound };
  })().finally(() => {
    _githubAutoBindAllInFlight = null;
  });
  return _githubAutoBindAllInFlight;
}
const SETTINGS_DEFAULTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'defaults');
const CLAUDE_DESKTOP_CONFIG_PATH = join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  const CLAUDE_CODE_MCP_FILENAME = '.mcp.json';
  const CLAUDE_CODE_MCP_MANAGED_FILENAME = join('.orbit', 'claude-code-mcp-managed.json');
  const RESERVED_MCP_SERVER_NAMES = new Set(['orbit', 'memtrace']);
  const MCP_STDIO_ALLOWED_COMMANDS = new Set(['npx', 'npx.cmd', 'docker', 'docker.exe', 'node', 'node.exe']);

  async function _syncOrbitCodexMcpServers(servers) {
    return syncCodexMcpConfig({ mcpServers: servers, orbitPort: resolveOrbitPort({ configuredPort: loadConfig().port }) });
  }

function _mergeAnthropicSubscriptionFloor(modelLists) {
  const lists = modelLists && typeof modelLists === 'object' && !Array.isArray(modelLists) ? { ...modelLists } : {};
  const existing = Array.isArray(lists.anthropic) ? lists.anthropic.filter(Boolean) : [];
  const floor = _anthropicSubscriptionModels();
  lists.anthropic = [...floor, ...existing.filter((id) => !floor.includes(id))];
  return lists;
}

function _isSubscriptionClaudeAuth(diskConfig) {
  const authMode = diskConfig?.claudeAuthMode || diskConfig?.settings?.claudeAuthMode || 'subscription';
  return authMode !== 'api_key';
}

// #8512 — the response projection of GET /config/settings, shared with
// orbit_settings_get. Pure: reads its inputs and returns a new object.
export function buildSettingsResponseBody(settings, diskConfig, {
  remoteDebugging,
  normalizePromptReviewModel,
  hasReviewKey = false,
} = {}) {
  const responseSettings = {
    ...settings,
    devtoolsRemoteDebugging: remoteDebugging.devtoolsRemoteDebugging,
    _devtoolsActivePort: remoteDebugging._devtoolsActivePort,
    deepReview: normalizeReviewPreferences(settings.deepReview),
    updates: diskConfig.updates && typeof diskConfig.updates === 'object' && !Array.isArray(diskConfig.updates)
      ? {
          autoUpdate: diskConfig.updates.autoUpdate === false ? false : true,
        }
      : { autoUpdate: true },
    promptReview: settings.promptReview
      ? {
          ...settings.promptReview,
          normalizedModel: normalizePromptReviewModel(settings.promptReview.model || ''),
        }
      : settings.promptReview,
  };
  // #3899 — surface the normalized tier selections + per-tier BYOK status so
  // the Orbit AI Engine pickers and BYOK card render against the new schema.
  responseSettings.orbit_ai = normalizeOrbitAiSettings(settings.orbit_ai);
  responseSettings.coordinatorAdvisorModel = clampCoordinatorAdvisorModel(settings.coordinatorAdvisorModel);
  responseSettings._coordinatorAdvisor = getCoordinatorAdvisorSettingsMetadata();
  responseSettings.optimizationProxy = normalizeOptimizationProxy(settings.optimizationProxy);
  responseSettings._orbitAiByok = getOrbitAiByokStatus(diskConfig, {
    hasSivantsJwt: settings._hasSivantsJwt,
    hasReviewKey,
  });
  if (_isSubscriptionClaudeAuth(diskConfig)) {
    responseSettings.modelLists = _mergeAnthropicSubscriptionFloor(responseSettings.modelLists);
  }
  // #7611 — the Settings list of extra read folders always reaches the UI as
  // an array, so the renderer never has to guess between absent and empty.
  responseSettings.mcpReadExtraFolders = Array.isArray(settings.mcpReadExtraFolders)
    ? settings.mcpReadExtraFolders
    : [];
  responseSettings.apolloPersonality = APOLLO_PERSONALITY_VALUES.has(settings.apolloPersonality)
    ? settings.apolloPersonality
    : 'casual';
  return responseSettings;
}

// #8512 — the config-only part of GET /config/model-tiers, shared with
// orbit_settings_get. The route adds the Gemini CLI binary check itself.
export function buildModelTiersReadModel(diskConfig) {
  const tiers = { ...(diskConfig.modelTiers || {}) };
  // Coerce legacy high_ui/high_backend to high if present and high is absent
  if (!tiers.high && (tiers.high_ui || tiers.high_backend)) {
    tiers.high = tiers.high_ui || tiers.high_backend;
  }
  delete tiers.high_ui;
  delete tiers.high_backend;
  const _detectedAgents = Array.isArray(diskConfig.onboarding?.detectedAgents)
    ? diskConfig.onboarding.detectedAgents
    : [];
  // #8479 — the shipped review instructions and tier switch defaults, so the
  // Agent Review card can show and restore them without a second copy.
  const _agentReviewDefaults = { instructions: DEFAULT_AGENT_REVIEW_INSTRUCTIONS, tierDefaults: AGENT_REVIEW_SHIPPED_DEFAULTS,
    projects: Object.keys(diskConfig.projects || {}).sort() };
  return { tiers, _detectedAgents, _agentReviewDefaults };
}

function _migrateApolloDrivingMode(settings) {
  if (!settings || typeof settings !== 'object') return false;
  if (!Object.prototype.hasOwnProperty.call(settings, 'apolloDrivingMode')) return false;

  const drivingMode = settings.apolloDrivingMode === true;
  delete settings.apolloDrivingMode;
  if (drivingMode) {
    settings.apolloVoiceContinuous = true;
    settings.apolloVoiceOutputEnabled = true;
    settings.apolloVoiceVerbosity = 'summary';
  }
  return true;
}

function _templateContent(templateFile, projectName, projectSlug, projectPath = '') {
  if (templateFile === 'handoff-default.md.template') {
    return renderHandoffDefaultTemplate(projectName, projectSlug, projectPath);
  }
  const templatePath = join(SETTINGS_DEFAULTS_DIR, templateFile);
  if (!existsSync(templatePath)) return null;
  return readFileSync(templatePath, 'utf8')
    .replace(/\{PROJECT_NAME\}/g, projectName)
    .replace(/\{PROJECT_SLUG\}/g, projectSlug)
    .replace(/\{PROJECT_PATH\}/g, projectPath);
}

function _materializeHandoffDefaultOverride(project, projectSlug) {
  if (!project?.path) {
    throw new Error(`Project '${projectSlug}' has no path configured for a handoff override.`);
  }
  return scaffoldHandoffDefault(
    project.path,
    project.display_name || projectSlug,
    projectSlug,
  );
}

function _saveConfigSafe(configToSave) {
  _latestConfig = configToSave;
  const saveOp = _saveConfigQueue.then(() => {
    const toSave = _latestConfig;
    return Promise.resolve().then(() => saveConfig(toSave));
  });
  _saveConfigQueue = saveOp.catch((err) => {
    if (!err?.statusCode || err.statusCode >= 500) {
      console.error('SaveConfig failed, queue recovered:', err);
    }
  });
  return saveOp;
}

function _updateConfigSafe(mutator) {
  const saveOp = _saveConfigQueue.then(() => mutateConfig(mutator));
  _saveConfigQueue = saveOp.catch((err) => {
    if (!err?.statusCode || err.statusCode >= 500) {
      console.error('SaveConfig failed, queue recovered:', err);
    }
  });
  return saveOp;
}

const SESSION_WARMUP_PATCH_FIELDS = Object.freeze(['label', 'enabled', 'providers', 'days', 'time', 'recurring']);

function _sessionWarmupAlarms(config) {
  return Array.isArray(config?.settings?.sessionWarmupAlarms)
    ? config.settings.sessionWarmupAlarms
    : [];
}

function _sessionWarmupError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function _publishSessionWarmupAlarms(broadcastDeployEvent, alarms) {
  if (typeof broadcastDeployEvent !== 'function') return;
  broadcastDeployEvent({
    type: 'session-warmup-alarms:updated',
    alarms: structuredClone(alarms),
  });
}

/**
 * The only config mutation path for settings.sessionWarmupAlarms. HTTP routes
 * and the scheduler's internal one-time completion callback both use this
 * service, so validation, revision semantics, atomic config persistence, and
 * renderer broadcasts cannot drift apart.
 */
export async function mutateSessionWarmupAlarms(operation, {
  broadcastDeployEvent = null,
  liveConfig = null,
  now = new Date(),
} = {}) {
  const mutationNow = now instanceof Date ? now : new Date(now);
  const { config: savedConfig, result } = await _updateConfigSafe((diskConfig) => {
    if (!diskConfig.settings || typeof diskConfig.settings !== 'object') diskConfig.settings = {};
    const existing = _sessionWarmupAlarms(diskConfig);
    let alarms;
    let alarm = null;

    if (operation?.type === 'create') {
      try {
        alarm = createAlarm(operation.input || {}, { now: mutationNow, existingAlarms: existing });
      } catch (error) {
        throw _sessionWarmupError(error.message);
      }
      const validation = validateAlarm(alarm, { mode: 'create', existingAlarms: existing });
      if (!validation.ok) throw _sessionWarmupError(validation.errors.join('; '));
      alarms = [...existing, alarm];
    } else {
      const index = existing.findIndex((candidate) => candidate?.id === operation?.id);
      if (index === -1) throw _sessionWarmupError('Session warmup alarm not found.', 404);
      const current = existing[index];
      if (operation.expectedRevision != null && current.revision !== operation.expectedRevision) {
        throw _sessionWarmupError('Session warmup alarm revision changed.', 409);
      }

      if (operation.type === 'delete') {
        alarms = existing.filter((_, alarmIndex) => alarmIndex !== index);
      } else if (operation.type === 'patch') {
        const input = operation.input && typeof operation.input === 'object' ? operation.input : {};
        const draft = { ...current };
        for (const field of SESSION_WARMUP_PATCH_FIELDS) {
          if (Object.prototype.hasOwnProperty.call(input, field)) draft[field] = input[field];
        }
        const material = isMaterialEdit(current, draft);
        alarm = {
          ...draft,
          id: current.id,
          createdAt: current.createdAt,
          revision: material ? current.revision + 1 : current.revision,
          nextRunAt: material || operation.advanceNextRunAt
            ? computeNextRunAt(draft, mutationNow)
            : current.nextRunAt,
        };
        const validation = validateAlarm(alarm, { mode: 'edit', existingAlarms: existing });
        if (!validation.ok) throw _sessionWarmupError(validation.errors.join('; '));
        alarms = existing.map((candidate, alarmIndex) => alarmIndex === index ? alarm : candidate);
      } else {
        throw _sessionWarmupError('Unknown session warmup alarm mutation.');
      }
    }

    diskConfig.settings.sessionWarmupAlarms = alarms;
    return { alarm, alarms, deletedId: operation.type === 'delete' ? operation.id : null };
  });

  if (liveConfig) applyDiskConfigToLive(savedConfig, liveConfig);
  _publishSessionWarmupAlarms(broadcastDeployEvent, result.alarms);
  return result;
}

export function patchSessionWarmupAlarm(id, input, options = {}) {
  return mutateSessionWarmupAlarms({
    type: 'patch',
    id,
    input,
    expectedRevision: options.expectedRevision,
    advanceNextRunAt: options.advanceNextRunAt === true,
  }, options);
}

async function _saveWholeSettingsProtectingAlarms(candidateConfig) {
  return _updateConfigSafe((latestConfig) => {
    const latestAlarms = structuredClone(_sessionWarmupAlarms(latestConfig));
    const candidateSettings = candidateConfig.settings && typeof candidateConfig.settings === 'object'
      ? candidateConfig.settings
      : {};
    candidateConfig.settings = {
      ...candidateSettings,
      sessionWarmupAlarms: latestAlarms,
    };
    Object.assign(latestConfig, candidateConfig);
  });
}

function _mergeTopLevelUpdatesSettings(diskConfig, settingsUpdates) {
  if (!settingsUpdates || !Object.prototype.hasOwnProperty.call(settingsUpdates, 'updates')) return;
  const incomingUpdates = settingsUpdates.updates && typeof settingsUpdates.updates === 'object' && !Array.isArray(settingsUpdates.updates)
    ? settingsUpdates.updates
    : {};
  diskConfig.updates = {
    ...(diskConfig.updates && typeof diskConfig.updates === 'object' && !Array.isArray(diskConfig.updates) ? diskConfig.updates : {}),
    autoUpdate: incomingUpdates.autoUpdate === false ? false : true,
  };
  delete settingsUpdates.updates;
}

let _projectGroupMutationInFlight = false;
let _projectGroupAssignmentInFlight = false;

function _normalizeProjectGroupColors(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const [name, color] of Object.entries(value)) {
    if (typeof name !== 'string' || !name.trim()) continue;
    if (typeof color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(color.trim())) {
      out[name] = color.trim().toUpperCase();
    }
  }
  return out;
}

function _normalizeHexColor(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return /^#[0-9A-Fa-f]{6}$/.test(trimmed) ? trimmed.toUpperCase() : undefined;
}

function _isPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

// Returns true when config.settings.modelState has no entries for any provider.
// Used to decide whether to auto-seed from the emergency curated fallback on first load.
function _isModelStateEmpty(diskConfig) {
  const ms = diskConfig?.settings?.modelState;
  if (!ms || typeof ms !== 'object') return true;
  return MODEL_STATE_PROVIDERS.every(
    (p) => !Array.isArray(ms[p]) || ms[p].length === 0,
  );
}

export function applyDiskConfigToLive(diskConfig, liveConfig, { onProjectsChanged } = {}) {
  if (!_isPlainObject(diskConfig) || !_isPlainObject(liveConfig)) return liveConfig;

  for (const key of Object.keys(diskConfig)) {
    const diskValue = diskConfig[key];
    if (diskValue == null) continue;

    if (key === 'projects') {
      if (!_isPlainObject(diskValue)) continue;
      if (!_isPlainObject(liveConfig.projects)) liveConfig.projects = {};

      for (const [slug, proj] of Object.entries(diskValue)) {
        liveConfig.projects[slug] = { ...(liveConfig.projects[slug] || {}), ...proj };
      }
      for (const slug of Object.keys(liveConfig.projects)) {
        if (!diskValue[slug]) delete liveConfig.projects[slug];
      }
      if (typeof onProjectsChanged === 'function') onProjectsChanged();
    } else {
      liveConfig[key] = diskValue ?? liveConfig[key];
    }
  }

  return liveConfig;
}

function _readClaudeDesktopConfigSync() {
  if (!existsSync(CLAUDE_DESKTOP_CONFIG_PATH)) return {};
  let raw;
  try {
    raw = readFileSync(CLAUDE_DESKTOP_CONFIG_PATH, 'utf8');
  } catch (err) {
    console.error('[mcp-servers] Claude Desktop config read failed:', err);
    throw new Error('Claude Desktop config is not readable. Check the server log.');
  }
  let parsed;
  try {
    parsed = raw.trim() ? JSON.parse(raw) : {};
  } catch (err) {
    console.error('[mcp-servers] Claude Desktop config parse failed:', err);
    throw new Error('Claude Desktop config contains invalid JSON.');
  }
  if (!_isPlainObject(parsed)) {
    throw new Error('Claude Desktop config must be a JSON object.');
  }
  if (parsed.mcpServers !== undefined && !_isPlainObject(parsed.mcpServers)) {
    throw new Error('Claude Desktop config mcpServers must be a JSON object.');
  }
  return parsed;
}

async function _writeClaudeDesktopConfigAtomic(configObject) {
  const configDir = dirname(CLAUDE_DESKTOP_CONFIG_PATH);
  const tmpPath = join(configDir, `claude_desktop_config.json.orbit-${process.pid}-${Date.now()}.tmp`);
  const json = JSON.stringify(configObject, null, 2) + '\n';
  await fsp.mkdir(configDir, { recursive: true });
  if (existsSync(CLAUDE_DESKTOP_CONFIG_PATH)) {
    await fsp.access(CLAUDE_DESKTOP_CONFIG_PATH, fsConstants.R_OK | fsConstants.W_OK);
  } else {
    await fsp.access(configDir, fsConstants.W_OK);
  }
  try {
    await fsp.writeFile(tmpPath, json, { encoding: 'utf8', flag: 'wx' });
    await fsp.rename(tmpPath, CLAUDE_DESKTOP_CONFIG_PATH);
  } catch (err) {
    try { await fsp.unlink(tmpPath); } catch { /* cleanup best-effort */ }
    throw err;
  }
}

async function _readJsonObjectFile(filePath, label) {
  if (!existsSync(filePath)) return {};
  let raw;
  try {
    raw = await fsp.readFile(filePath, 'utf8');
  } catch (err) {
    console.error(`[mcp-servers] ${label} read failed:`, err);
    throw new Error(`${label} is not readable. Check the server log.`);
  }
  let parsed;
  try {
    parsed = raw.trim() ? JSON.parse(raw) : {};
  } catch (err) {
    console.error(`[mcp-servers] ${label} parse failed:`, err);
    throw new Error(`${label} contains invalid JSON.`);
  }
  if (!_isPlainObject(parsed)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  return parsed;
}

function _resolveMcpVaultSecret(vaultKey) {
  const key = _sanitizeMcpField(vaultKey, 'Stored credential', { required: true, max: 160 });
  const vault = loadVault();
  const keySlug = key.toLowerCase();
  const entry = vault.secrets?.[keySlug] || Object.values(vault.secrets || {}).find((item) => (
    item && !item.disabled && String(item.service || '').toLowerCase() === keySlug
  ));
  const secret = entry && !entry.disabled ? entry.key : null;
  if (!secret) {
    const err = new Error(`Stored credential "${key}" was not found in the Vault.`);
    err.statusCode = 400;
    throw err;
  }
  if (/[\u0000-\u001F\u007F]/.test(String(secret))) {
    const err = new Error(`Stored credential "${key}" contains control characters and cannot be written to MCP config.`);
    err.statusCode = 400;
    throw err;
  }
  return String(secret);
}

function _mcpTestHeaders(authType, vaultKey, headerName) {
  const normalizedAuthType = String(authType || 'none').trim().toLowerCase();
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (normalizedAuthType === 'bearer') {
    headers.Authorization = `Bearer ${_resolveMcpVaultSecret(vaultKey)}`;
  } else if (normalizedAuthType === 'header') {
    const normalizedHeaderName = _sanitizeMcpField(headerName, 'Header name', {
      required: true,
      max: 80,
      pattern: /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/,
    });
    headers[normalizedHeaderName] = _resolveMcpVaultSecret(vaultKey);
  } else if (normalizedAuthType !== 'none') {
    throw new Error('Authentication method is invalid.');
  }
  return headers;
}

function _normalizeMcpCommand(command) {
  const normalized = _sanitizeMcpField(command, 'Command', {
    required: true,
    max: 120,
    pattern: /^[A-Za-z0-9._-]+$/,
  });
  if (normalized.includes('..') || /[\\/]/.test(normalized)) {
    const err = new Error('Command must be a safe base binary name, not a path.');
    err.statusCode = 400;
    throw err;
  }
  if (!MCP_STDIO_ALLOWED_COMMANDS.has(normalized.toLowerCase())) {
    const err = new Error(`Command "${normalized}" is not allowed. Allowed commands: ${[...MCP_STDIO_ALLOWED_COMMANDS].join(', ')}.`);
    err.statusCode = 400;
    throw err;
  }
  return normalized;
}

function _normalizeMcpArgs(args) {
  if (args === undefined || args === null || args === '') return [];
  if (!Array.isArray(args)) throw new Error('Arguments must be a JSON array of strings.');
  return args.map((arg) => _sanitizeMcpField(arg, 'Argument', { required: false, max: 500 }));
}

function _sanitizeMcpEnvKey(key) {
  return _sanitizeMcpField(key, 'Environment variable name', {
    required: true,
    max: 120,
    pattern: /^[A-Za-z_][A-Za-z0-9_]*$/,
  });
}

function _mcpVaultPlaceholder(vaultKey) {
  const key = _sanitizeMcpField(vaultKey, 'Vault key', { required: true, max: 160, pattern: /^[^{}]+$/ });
  return `{vault:${key}}`;
}

function _parseMcpVaultPlaceholder(value) {
  const match = String(value || '').match(/^\{vault:([^}]+)\}$/);
  return match ? match[1] : null;
}

function _normalizeMcpEnv(env) {
  if (env === undefined || env === null || env === '') return {};
  if (!_isPlainObject(env)) throw new Error('Environment variables must be an object.');
  const normalized = {};
  for (const [rawKey, rawValue] of Object.entries(env)) {
    const key = _sanitizeMcpEnvKey(rawKey);
    const vaultKey = _parseMcpVaultPlaceholder(rawValue);
    normalized[key] = vaultKey
      ? _mcpVaultPlaceholder(vaultKey)
      : _sanitizeMcpField(rawValue, 'Environment variable value', { required: false, max: 2000 });
  }
  return normalized;
}

function _resolveMcpEnv(env) {
  const resolved = {};
  for (const [rawKey, rawValue] of Object.entries(_normalizeMcpEnv(env))) {
    const key = _sanitizeMcpEnvKey(rawKey);
    const vaultKey = _parseMcpVaultPlaceholder(rawValue);
    resolved[key] = vaultKey ? _resolveMcpVaultSecret(vaultKey) : String(rawValue || '');
  }
  return resolved;
}

function _extractMcpToolsList(payload) {
  if (payload && Array.isArray(payload.result?.tools)) return payload.result.tools;
  if (payload && Array.isArray(payload.tools)) return payload.tools;
  return null;
}

function _parseMcpToolsListResponse(text, contentType = '') {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  if (String(contentType || '').toLowerCase().includes('text/event-stream')) {
    for (const line of trimmed.split(/\r?\n/)) {
      const match = line.match(/^data:\s*(.+)$/);
      if (!match || match[1] === '[DONE]') continue;
      try {
        const tools = _extractMcpToolsList(JSON.parse(match[1]));
        if (tools) return tools;
      } catch {
        // Keep scanning; some SSE frames are comments or non-JSON control data.
      }
    }
    return null;
  }
  return _extractMcpToolsList(JSON.parse(trimmed));
}

async function _testMcpServerConnection({ url, authType, vaultKey, headerName }) {
  let parsedUrl;
  try {
    parsedUrl = new URL(String(url || '').trim());
  } catch {
    const err = new Error('Invalid URL');
    err.statusCode = 400;
    throw err;
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    const err = new Error('Invalid URL');
    err.statusCode = 400;
    throw err;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(parsedUrl.href, {
      method: 'POST',
      headers: _mcpTestHeaders(authType, vaultKey, headerName),
      body: JSON.stringify({ jsonrpc: '2.0', id: 'orbit-mcp-test', method: 'tools/list', params: {} }),
      signal: controller.signal,
    });
    if (response.status === 401 || response.status === 403) {
      return { ok: false, error: 'auth_failed' };
    }
    if (!response.ok) {
      return { ok: false, error: 'unreachable' };
    }
    const text = await response.text();
    const tools = _parseMcpToolsListResponse(text, response.headers.get('content-type') || '');
    if (!Array.isArray(tools)) {
      return { ok: false, error: 'unreachable' };
    }
    return { ok: true, toolCount: tools.length };
  } catch (err) {
    if (err?.name === 'AbortError') return { ok: false, error: 'timeout' };
    return { ok: false, error: 'unreachable' };
  } finally {
    clearTimeout(timeout);
  }
}

function _stdioTestEnv(env) {
  const safeBase = {};
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'PATHEXT', 'TEMP', 'TMP']) {
    if (process.env[key]) safeBase[key] = process.env[key];
  }
  return { ...safeBase, ..._resolveMcpEnv(env) };
}

async function _testMcpStdioConnection({ command, args, env }) {
  const normalizedCommand = _normalizeMcpCommand(command);
  const normalizedArgs = _normalizeMcpArgs(args);
  const normalizedEnv = _normalizeMcpEnv(env);

  return await new Promise((resolveTest) => {
    let settled = false;
    let child;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child?.kill('SIGTERM'); } catch { /* best effort */ }
      resolveTest({ ok: false, error: 'timeout', message: 'Process taking too long.' });
    }, 5000);

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolveTest(result);
    };

    try {
      child = spawn(normalizedCommand, normalizedArgs, {
        cwd: orbitDir,
        env: _stdioTestEnv(normalizedEnv),
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      clearTimeout(timeout);
      if (err?.code === 'EACCES' || err?.code === 'EPERM') return resolveTest({ ok: false, error: 'access_denied', message: 'Access denied.' });
      if (err?.code === 'ENOENT') return resolveTest({ ok: false, error: 'command_not_found', message: 'Command not found.' });
      return resolveTest({ ok: false, error: SETTINGS_ERROR_CODE, message: SETTINGS_ERROR_MESSAGE });
    }

    child.once('error', (err) => {
      if (err?.code === 'EACCES' || err?.code === 'EPERM') return finish({ ok: false, error: 'access_denied', message: 'Access denied.' });
      if (err?.code === 'ENOENT') return finish({ ok: false, error: 'command_not_found', message: 'Command not found.' });
      return finish({ ok: false, error: SETTINGS_ERROR_CODE, message: SETTINGS_ERROR_MESSAGE });
    });

    child.once('exit', (code, signal) => {
      if (code === 0) return finish({ ok: true, toolCount: 0 });
      if (signal) return finish({ ok: false, error: 'terminated', message: `Process terminated by signal ${signal}.` });
      return finish({ ok: false, error: 'exit_code', message: `Process terminated with exit code ${code}.` });
    });
  });
}

function _claudeDesktopEntryFromMcpServer(server) {
  const normalized = _normalizeMcpServerInput(server || [], []);
  if (RESERVED_MCP_SERVER_NAMES.has(normalized.name)) {
    throw new Error(`"${normalized.name}" is managed by Orbit and cannot be configured here.`);
  }
  if (normalized.type === 'stdio') {
    const entry = {
      command: normalized.command,
      args: normalized.args,
    };
    const env = _resolveMcpEnv(normalized.env);
    if (Object.keys(env).length > 0) entry.env = env;
    return { name: normalized.name, entry };
  }
  const entry = { url: normalized.url };
  if (normalized.authType === 'bearer') {
    entry.headers = { Authorization: `Bearer ${_resolveMcpVaultSecret(normalized.vaultKey)}` };
  } else if (normalized.authType === 'header') {
    entry.headers = { [normalized.headerName]: _resolveMcpVaultSecret(normalized.vaultKey) };
  }
  return { name: normalized.name, entry };
}

function _claudeCodeEntryFromMcpServer(server) {
  const normalized = _normalizeMcpServerInput(server || [], []);
  if (RESERVED_MCP_SERVER_NAMES.has(normalized.name)) {
    throw new Error(`"${normalized.name}" is managed by Orbit and cannot be configured here.`);
  }
  if (normalized.type === 'stdio') {
    const entry = {
      type: 'stdio',
      command: normalized.command,
      args: normalized.args,
    };
    const env = _resolveMcpEnv(normalized.env);
    if (Object.keys(env).length > 0) entry.env = env;
    return { name: normalized.name, entry };
  }
  const entry = {
    type: 'http',
    url: normalized.url,
  };
  if (normalized.authType === 'bearer') {
    entry.headers = { Authorization: `Bearer ${_resolveMcpVaultSecret(normalized.vaultKey)}` };
  } else if (normalized.authType === 'header') {
    entry.headers = { [normalized.headerName]: _resolveMcpVaultSecret(normalized.vaultKey) };
  }
  return { name: normalized.name, entry };
}

function _syncClaudeDesktopMcpServers(servers, { removeNames = [] } = {}) {
  const syncOp = _claudeDesktopSyncQueue.then(async () => {
    const existingConfig = _readClaudeDesktopConfigSync();
    const nextMcpServers = _isPlainObject(existingConfig.mcpServers) ? { ...existingConfig.mcpServers } : {};
    for (const name of removeNames) {
      const normalizedName = _sanitizeMcpSlug(name);
      if (!RESERVED_MCP_SERVER_NAMES.has(normalizedName)) delete nextMcpServers[normalizedName];
    }
    for (const server of Array.isArray(servers) ? servers : []) {
      if (server.enabled === false) {
        try {
          const name = _sanitizeMcpSlug(server.name);
          delete nextMcpServers[name];
        } catch { /* best effort */ }
      } else {
        const { name, entry } = _claudeDesktopEntryFromMcpServer(server);
        nextMcpServers[name] = entry;
      }
    }
    const nextConfig = { ...existingConfig, mcpServers: nextMcpServers };
    await _writeClaudeDesktopConfigAtomic(nextConfig);
    return { configPath: CLAUDE_DESKTOP_CONFIG_PATH };
  });
  _claudeDesktopSyncQueue = syncOp.catch((err) => {
    console.error('[mcp-servers] Claude Desktop sync failed:', err);
  });
  return syncOp;
}

function _readManagedClaudeCodeMcpNames(projectRoot) {
  const managedPath = join(projectRoot, CLAUDE_CODE_MCP_MANAGED_FILENAME);
  if (!existsSync(managedPath)) return new Set();
  try {
    const raw = readFileSync(managedPath, 'utf8');
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    if (Array.isArray(parsed?.names)) {
      return new Set(parsed.names.map((name) => {
        // #3835 — RESERVED managed servers (orbit/memtrace) are valid managed
        // names but _sanitizeMcpSlug THROWS on them, which would silently drop
        // them from the managed set on every read and let an external sync strip
        // the injected entry. Preserve them explicitly.
        const lower = String(name || '').trim().toLowerCase();
        if (RESERVED_MCP_SERVER_NAMES.has(lower)) return lower;
        try { return _sanitizeMcpSlug(name); } catch { return null; }
      }).filter(Boolean));
    }
  } catch {
    // Ignore corrupt metadata rather than risking removal of user-owned entries.
  }
  return new Set();
}

async function _writeManagedClaudeCodeMcpNames(projectRoot, names) {
  const managedPath = join(projectRoot, CLAUDE_CODE_MCP_MANAGED_FILENAME);
  await _writeJsonAtomic(managedPath, {
    managedBy: 'orbit',
    target: CLAUDE_CODE_MCP_FILENAME,
    names: [...names].sort(),
    updatedAt: new Date().toISOString(),
  });
}

export function getClaudeCodeMcpConfigPath(projectRoot) {
  return join(projectRoot, CLAUDE_CODE_MCP_FILENAME);
}

export async function syncClaudeCodeMcpServersForProject(projectRoot, servers, { removeNames = [] } = {}) {
  const resolvedProjectRoot = resolve(projectRoot || '');
  const syncOp = _claudeCodeSyncQueue.then(async () => {
    const configPath = getClaudeCodeMcpConfigPath(resolvedProjectRoot);
    const existingConfig = await _readJsonObjectFile(configPath, 'Claude Code project MCP config');
    if (existingConfig.mcpServers !== undefined && !_isPlainObject(existingConfig.mcpServers)) {
      throw new Error('Claude Code project MCP config mcpServers must be a JSON object.');
    }
    const nextMcpServers = _isPlainObject(existingConfig.mcpServers) ? { ...existingConfig.mcpServers } : {};
    const managedNames = _readManagedClaudeCodeMcpNames(resolvedProjectRoot);
    const currentNames = new Set();
    for (const server of Array.isArray(servers) ? servers : []) {
      try {
        if (server.enabled !== false) {
          currentNames.add(_normalizeMcpServerInput(server || {}, []).name);
        }
      } catch { /* validated below for real errors */ }
    }
    for (const managedName of [...managedNames]) {
      // #3835 — RESERVED managed servers (orbit/memtrace) are injected by Orbit
      // itself, never via the external-connector list, so they must survive a
      // sync that doesn't mention them. Without this guard they'd be stripped on
      // every external-connector edit.
      if (RESERVED_MCP_SERVER_NAMES.has(managedName)) continue;
      if (!currentNames.has(managedName)) {
        delete nextMcpServers[managedName];
        managedNames.delete(managedName);
      }
    }
    for (const name of removeNames) {
      const normalizedName = _sanitizeMcpSlug(name);
      if (!RESERVED_MCP_SERVER_NAMES.has(normalizedName) && managedNames.has(normalizedName)) {
        delete nextMcpServers[normalizedName];
        managedNames.delete(normalizedName);
      }
    }
    for (const server of Array.isArray(servers) ? servers : []) {
      if (server.enabled === false) continue;
      const { name, entry } = _claudeCodeEntryFromMcpServer(server);
      nextMcpServers[name] = entry;
      managedNames.add(name);
    }
    const nextConfig = { ...existingConfig, mcpServers: nextMcpServers };
    await _writeJsonAtomic(configPath, nextConfig);
    await _writeManagedClaudeCodeMcpNames(resolvedProjectRoot, managedNames);
    return { configPath };
  });
  _claudeCodeSyncQueue = syncOp.catch((err) => {
    console.error('[mcp-servers] Claude Code project sync failed:', err.message);
  });
  return syncOp;
}

/**
 * #3835 — Inject the Orbit-managed `orbit` MCP server into a project's Claude
 * Code .mcp.json so headless runner-spawned sessions get the full orbit tool
 * surface (incl. orbit_decompose). Reuses the #3581 local-MCP shape (http url +
 * Bearer token). Idempotent; preserves user connectors; records `orbit` as a
 * managed name (which the sync now never strips) so future syncs keep it and do
 * not mistake it for a user entry.
 *
 * memtrace is intentionally NOT injected here. User-level Claude settings
 * auto-config (src/local-mcp-auto-config.js) preserves every server Orbit does
 * not own, including memtrace; this project-level writer still has no defined
 * Claude memtrace entry to invent. Serialized on the same queue as the
 * external sync.
 */
export async function injectManagedOrbitMcpServers(projectRoot, { mcpUrl, token, selfReferentialReadOnly = false } = {}) {
  const resolvedProjectRoot = resolve(projectRoot || '');
  const url = String(mcpUrl || '').trim();
  const bearer = String(token || '').trim();
  if (!url || !bearer) {
    throw new Error('injectManagedOrbitMcpServers requires mcpUrl and token');
  }
  const syncOp = _claudeCodeSyncQueue.then(async () => {
    return writeClaudeProjectMcpConfig({
      projectRoot: resolvedProjectRoot,
      mode: 'enabled',
      endpoint: url,
      credential: bearer,
      projectSlug: selfReferentialReadOnly ? 'orbit' : '',
      includeProjectHeader: false,
      selfReferentialReadOnly,
      // Preserve the legacy injector's overwrite semantics. The new bootstrap
      // calls the primitive directly with collision protection enabled.
      protectUserEntry: false,
    });
  });
  _claudeCodeSyncQueue = syncOp.catch((err) => {
    console.error('[mcp-servers] Orbit managed MCP injection failed:', err.message);
  });
  return syncOp;
}

async function _syncClaudeCodeMcpServersForConfiguredProjects(diskConfig, servers, options = {}) {
  const projects = diskConfig?.projects && typeof diskConfig.projects === 'object' ? diskConfig.projects : {};
  const results = [];
  for (const [slug, project] of Object.entries(projects)) {
    if (!project?.path) continue;
    try {
      const result = await syncClaudeCodeMcpServersForProject(project.path, servers, options);
      results.push({ slug, configPath: result.configPath });
    } catch (err) {
      results.push({ slug, error: SETTINGS_ERROR_CODE, message: SETTINGS_ERROR_MESSAGE });
    }
  }
  return { targets: results };
}

function _sanitizeMcpSlug(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(raw)) {
    throw new Error('Name must be a lowercase slug using letters, numbers, dashes, or underscores.');
  }
  if (RESERVED_MCP_SERVER_NAMES.has(raw)) {
    throw new Error(`"${raw}" is managed by Orbit and cannot be configured here.`);
  }
  return raw;
}

function _sanitizeMcpField(value, label, { required = false, max = 128, pattern = null } = {}) {
  const raw = String(value || '').trim();
  if (!raw && required) throw new Error(`${label} is required.`);
  if (!raw) return '';
  if (raw.length > max) throw new Error(`${label} is too long.`);
  if (/[\u0000-\u001F\u007F]/.test(raw)) {
    throw new Error(`${label} cannot contain control characters.`);
  }
  if (pattern && !pattern.test(raw)) throw new Error(`${label} is invalid.`);
  return raw;
}

function _normalizeMcpServerInput(input, existingServers = [], originalName = null) {
  const name = _sanitizeMcpSlug(input?.name);
  const original = originalName ? _sanitizeMcpSlug(originalName) : null;
  if (existingServers.some((server) => server && server.name === name && server.name !== original)) {
    const err = new Error('Duplicate name');
    err.statusCode = 409;
    throw err;
  }

  const type = String(input?.type || 'http').trim().toLowerCase();
  if (!['http', 'stdio'].includes(type)) {
    throw new Error('Server type is invalid.');
  }
  if (type === 'stdio') {
    return {
      name,
      type: 'stdio',
      command: _normalizeMcpCommand(input?.command),
      args: _normalizeMcpArgs(input?.args),
      env: _normalizeMcpEnv(input?.env),
      enabled: input?.enabled !== false,
    };
  }

  let url;
  try {
    url = new URL(String(input?.url || '').trim());
  } catch {
    const err = new Error('Invalid URL');
    err.statusCode = 400;
    throw err;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    const err = new Error('Invalid URL');
    err.statusCode = 400;
    throw err;
  }

  const authType = String(input?.authType || 'none').trim().toLowerCase();
  if (!['none', 'bearer', 'header'].includes(authType)) {
    throw new Error('Authentication method is invalid.');
  }

  const normalized = { name, url: url.href, authType };
  if (authType !== 'none') {
    normalized.vaultKey = _sanitizeMcpField(input?.vaultKey, 'Stored credential', { required: true, max: 160 });
  }
  if (authType === 'header') {
    normalized.headerName = _sanitizeMcpField(input?.headerName, 'Header name', {
      required: true,
      max: 80,
      pattern: /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/,
    });
  }
  normalized.enabled = input?.enabled !== false;
  return normalized;
}

export function mountSettingsRoutes({
  app,
  config,
  requireLocalhost,
  conflictState = new Map(),
  // Closure-bound helpers (declared at createApp scope, used by non-settings
  // code as well — passing via factory avoids duplication):
  broadcastDeployEvent,
  syncProjectsFromDisk,
  getRemoteMcpDevBypassStatus,
  // Module-level helpers in server.js (passing via factory avoids circular
  // import — server.js already imports this file):
  resolveSivantsJwt,
  resolveCodexBinary,
  resolveGrokBinary,
  resolveGeminiBinary,
  antigravityHealthCheck,
  // Late-initialized lets in server.js (set AFTER createApp returns, in
  // startOrbit preflight). Passed as getters so the routes always read the
  // current value, never a stale capture.
  getClaudePath,
  getClaudeCliFound,
  // Prompt-review helpers — defined in server.js alongside DEFAULT_PROMPT_REVIEW_SETTINGS;
  // passed here so POST /config/settings can merge without a circular import.
  normalizePromptReviewSettings,
  normalizePromptReviewModel,
  PROMPT_REVIEW_KEY_SERVICE,
  ensureProjectOrbitMcpAccess,
  ensureAgentsMd,
  onMemtraceGovernanceSettingChanged = () => {},
  releaseGateRunnerEnabled = false,
  onProjectRoleChanged = async () => {},
  onMachinePressureSettingChanged = () => {},
  onMachineHealthSamplerSettingChanged = () => {},
  // For path resolution (server.js's __dirname is the src/ dir; this file
  // sits in src/routes/ but the routes' relative paths assume src/):
  __dirname: parentDirname,
  // Testing seams — optional overrides for loadConfig / _saveConfigSafe
  // (undefined in production; injected by unit tests):
  _loadConfigOverride = null,
  _saveConfigOverride = null,
  enumerateRunpodToolsForOperator = enumerateRunpodMcpToolsForOperator,
  githubTokenReader = () => getSecret('github_token'),
  githubConnectionStatusReader = getGitHubConnectionStatus,
  githubConnectionObserver = observeSavedGitHubTokenResponse,
}) {
  // Re-bind __dirname so the moved code (which used the original module-local
  // const __dirname inside server.js) keeps working unchanged.
  const __dirname = parentDirname;
  const _lc = _loadConfigOverride || loadConfig;
  const _sc = _saveConfigOverride || _saveConfigSafe;
  const applyLiveConfigFromDisk = (diskConfig) => applyDiskConfigToLive(diskConfig, config, {
    onProjectsChanged: () => {
      if (typeof assignProjectColors === 'function') assignProjectColors();
    },
  });
  async function refreshProjectPublicationPath(project, repositoryPath) {
    const result = await refreshPublicationWriterLaneForConfiguredProject({ project, repositoryPath });
    if (result?.ok !== true && result?.skipped !== true) {
      throw new Error(`Publication identity refresh failed: ${result?.reason || result?.result || 'unknown error'}`);
    }
  }

  // #7611 — who may configure "Extra folders chats can read".
  // The authorized configurer is the Orbit OPERATOR at this machine: the human
  // using the Settings UI. `requireLocalhost` already restricts the write to
  // this machine; this adds the second half of the definition by refusing a
  // request that identifies itself as an agent session through the cooperative
  // MCP identity headers. Coding agents (project agents or a read-only
  // self-referential Orbit session) can reach localhost, and none of them may
  // widen what a chat can read.
  function isAgentClaimedSettingsRequest(req) {
    const headers = req?.headers || {};
    const header = (name) => headers[String(name).toLowerCase()] ?? headers[name];
    return header(ORBIT_SELF_MCP_SCOPE_HEADER) !== undefined
      || header(ORBIT_SELF_MCP_PROJECT_HEADER) !== undefined
      || header(ORBIT_PROJECT_MCP_HEADER) !== undefined;
  }

  // #7611 — "Extra folders chats can read" is validated here rather than
  // trusted from the renderer: every entry must be an absolute, existing
  // directory that is not a filesystem root, volume root, home directory,
  // system directory, or credential directory. One helper, called by both
  // write paths (POST /config/settings and its PATCH /api/settings alias), so
  // the alias cannot become a bypass. Returns false after responding when the
  // update is refused.
  function applyExtraReadFoldersUpdate(req, updates, res) {
    if (!Object.prototype.hasOwnProperty.call(updates, MCP_READ_EXTRA_FOLDERS_KEY)) return true;
    if (isAgentClaimedSettingsRequest(req)) {
      res.status(403).json({
        error: 'Only the Orbit operator can configure "Extra folders chats can read". This request identified itself as an agent session.',
      });
      return false;
    }
    const normalizedFolders = normalizeExtraReadFolders(updates[MCP_READ_EXTRA_FOLDERS_KEY]);
    if (!normalizedFolders.ok) {
      res.status(400).json({ error: normalizedFolders.error });
      return false;
    }
    updates[MCP_READ_EXTRA_FOLDERS_KEY] = normalizedFolders.value;
    return true;
  }
  function normalizeModelHideList(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((model) => typeof model === 'string' && model.trim()).map((model) => model.trim()))];
  }

  app.get('/api/reviews/defaults', requireLocalhost, (_req, res) => res.json({ prompt: DEFAULT_DEEP_REVIEW_PROMPT }));

  app.get('/api/settings/session-warmup-alarms', requireLocalhost, (_req, res) => {
    try {
      res.json({ alarms: structuredClone(_sessionWarmupAlarms(loadConfig())) });
    } catch (error) {
      res.status(500).json({ error: 'session_warmup_read_failed', message: error.message });
    }
  });

  app.post('/api/settings/session-warmup-alarms', requireLocalhost, async (req, res) => {
    try {
      const result = await mutateSessionWarmupAlarms({ type: 'create', input: req.body || {} }, {
        broadcastDeployEvent,
        liveConfig: config,
      });
      res.status(201).json(result);
    } catch (error) {
      res.status(error.statusCode || 500).json({ error: 'session_warmup_mutation_failed', message: error.message });
    }
  });

  app.patch('/api/settings/session-warmup-alarms/:id', requireLocalhost, async (req, res) => {
    try {
      const input = req.body && typeof req.body === 'object' ? req.body : {};
      if (input.id != null && input.id !== req.params.id) {
        throw _sessionWarmupError('Session warmup alarm id does not match the request path.');
      }
      const result = await patchSessionWarmupAlarm(req.params.id, input, {
        broadcastDeployEvent,
        liveConfig: config,
        // #5342 — dashboard edits send the current revision with the id. Older
        // callers that omit it remain supported, while UI edits are protected
        // from silently overwriting a scheduler or second-window mutation.
        expectedRevision: Number.isInteger(input.revision) ? input.revision : undefined,
      });
      res.json(result);
    } catch (error) {
      res.status(error.statusCode || 500).json({ error: 'session_warmup_mutation_failed', message: error.message });
    }
  });

  app.delete('/api/settings/session-warmup-alarms/:id', requireLocalhost, async (req, res) => {
    try {
      const result = await mutateSessionWarmupAlarms({ type: 'delete', id: req.params.id }, {
        broadcastDeployEvent,
        liveConfig: config,
      });
      res.json(result);
    } catch (error) {
      res.status(error.statusCode || 500).json({ error: 'session_warmup_mutation_failed', message: error.message });
    }
  });

  app.get('/api/settings/mcp-servers', requireLocalhost, (_req, res) => {
    try {
      const diskConfig = loadConfig();
      res.json({ servers: Array.isArray(diskConfig.mcpServers) ? diskConfig.mcpServers : [] });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  app.get('/api/settings/mcp-servers/runpod/tools', requireLocalhost, async (_req, res) => {
    try {
      const enumeration = await enumerateRunpodToolsForOperator();
      if (!enumeration?.ok || !Array.isArray(enumeration.tools)) {
        return res.status(503).json({
          error: 'runpod_mcp_unavailable',
          message: 'RunPod tools could not be refreshed. Try again after the RunPod connection is available.',
        });
      }

      // Read after the network handshake so the disabled flags and revision
      // describe one current on-disk policy snapshot.
      const diskConfig = loadConfig();
      const disabledTools = disabledToolsFromConfig(diskConfig);
      const disabled = new Set(disabledTools);
      res.set(RUNPOD_CONFIG_REVISION_HEADER, runpodDisabledToolsRevision(disabledTools));
      return res.json(enumeration.tools
        .filter((tool) => typeof tool?.name === 'string' && tool.name.length > 0)
        .map((tool) => ({
          name: tool.name,
          description: typeof tool.description === 'string' ? tool.description : '',
          disabled: disabled.has(tool.name),
          risk: getRunpodToolRisk(tool.name),
        })));
    } catch {
      return res.status(500).json(settingsError());
    }
  });

  app.put('/api/settings/mcp-servers/runpod/disabled-tools', requireLocalhost, async (req, res) => {
    try {
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        const error = new Error('Request body must be an object.');
        error.statusCode = 400;
        throw error;
      }
      const bodyKeys = Object.keys(body);
      if (bodyKeys.some((key) => key !== 'disabledTools' && key !== 'revision')) {
        const error = new Error('Only disabledTools and revision may be updated.');
        error.statusCode = 400;
        throw error;
      }
      if (typeof body.revision !== 'string' || !body.revision) {
        const error = new Error('A config revision is required.');
        error.statusCode = 400;
        throw error;
      }

      let requested;
      try {
        requested = normalizeRunpodDisabledTools(body.disabledTools);
      } catch (cause) {
        const error = new Error(cause.message);
        error.statusCode = 400;
        throw error;
      }
      if (requested.some((name, index) => name !== body.disabledTools[index])) {
        const error = new Error('disabledTools must contain exact protocol names.');
        error.statusCode = 400;
        throw error;
      }

      const enumeration = await enumerateRunpodToolsForOperator();
      const enumeratedNames = new Set(
        enumeration?.ok && Array.isArray(enumeration.tools)
          ? enumeration.tools.map((tool) => tool?.name).filter((name) => typeof name === 'string')
          : [],
      );

      const { config: savedConfig, result } = await _updateConfigSafe((diskConfig) => {
        const runpodServer = findRunpodServer(diskConfig);
        if (!runpodServer) {
          const error = new Error('RunPod MCP server is not configured.');
          error.statusCode = 404;
          throw error;
        }
        const current = disabledToolsFromConfig(diskConfig);
        if (runpodDisabledToolsRevision(current) !== body.revision) {
          const error = new Error('RunPod tool policy changed. Refresh before saving.');
          error.statusCode = 409;
          throw error;
        }

        // A currently configured exact value can be retained during an upstream
        // outage, but new values must come from the latest unfiltered listing.
        const currentNames = new Set(current);
        const invalid = requested.find((name) => !enumeratedNames.has(name) && !currentNames.has(name));
        if (invalid) {
          const error = new Error('disabledTools contains a name that is not in the current RunPod tool inventory.');
          error.statusCode = enumeration?.ok ? 400 : 503;
          throw error;
        }

        runpodServer.disabledTools = requested;
        return {
          disabledTools: requested,
          revision: runpodDisabledToolsRevision(requested),
        };
      });
      config.mcpServers = savedConfig.mcpServers;
      res.set(RUNPOD_CONFIG_REVISION_HEADER, result.revision);
      return res.json(result);
    } catch (error) {
      const statusCode = error?.statusCode || 500;
      if (statusCode === 409) {
        return res.status(409).json({
          error: 'revision_conflict',
          message: 'RunPod tool policy changed. Refresh before saving.',
          refresh: true,
        });
      }
      if (statusCode === 400 || statusCode === 404 || statusCode === 503) {
        return res.status(statusCode).json({
          error: statusCode === 503 ? 'runpod_mcp_unavailable' : 'invalid_runpod_tool_policy',
          message: error.message,
        });
      }
      return res.status(500).json(settingsError());
    }
  });

  app.get('/api/settings/mcp-servers/vault-keys', requireLocalhost, (_req, res) => {
    try {
      const keys = listSecrets()
        .map((secret) => secret && secret.service)
        .filter((key) => typeof key === 'string' && key.trim())
        .map((key) => key.trim())
        .sort((a, b) => a.localeCompare(b));
      res.json({ keys: [...new Set(keys)] });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  app.post('/api/mcp-servers/test', requireLocalhost, async (req, res) => {
    try {
      const body = req.body || {};
      const result = String(body.type || 'http').trim().toLowerCase() === 'stdio'
        ? await _testMcpStdioConnection(body)
        : await _testMcpServerConnection(body);
      res.json({
        ok: !!result.ok,
        toolCount: result.ok ? result.toolCount : 0,
        error: result.ok ? null : result.error,
        message: result.message || null,
      });
    } catch (err) {
      res.status(err.statusCode || 500).json({
        ok: false,
        toolCount: 0,
        error: SETTINGS_ERROR_CODE,
        message: SETTINGS_ERROR_MESSAGE,
      });
    }
  });

  app.post('/api/settings/mcp-servers', requireLocalhost, async (req, res) => {
    try {
      const { config: savedConfig, result } = await _updateConfigSafe((diskConfig) => {
        const existing = Array.isArray(diskConfig.mcpServers) ? diskConfig.mcpServers : [];
        const server = _normalizeMcpServerInput(req.body || {}, existing);
        diskConfig.mcpServers = [...existing, server];
        return server;
      });
      const sync = await _syncClaudeDesktopMcpServers(savedConfig.mcpServers || []);
      const claudeCodeSync = await _syncClaudeCodeMcpServersForConfiguredProjects(savedConfig, savedConfig.mcpServers || []);
      const codexSync = await _syncOrbitCodexMcpServers(savedConfig.mcpServers || []);
      config.mcpServers = savedConfig.mcpServers;
      res.json({ ok: true, server: result, servers: savedConfig.mcpServers || [], sync, claudeCodeSync, codexSync });
    } catch (err) {
      res.status(err.statusCode || 500).json(settingsError());
    }
  });

  app.put('/api/settings/mcp-servers/:name', requireLocalhost, async (req, res) => {
    try {
      const originalName = _sanitizeMcpSlug(req.params.name);
      const { config: savedConfig, result } = await _updateConfigSafe((diskConfig) => {
        const existing = Array.isArray(diskConfig.mcpServers) ? diskConfig.mcpServers : [];
        const index = existing.findIndex((server) => server && server.name === originalName);
        if (index === -1) {
          const err = new Error('MCP server not found.');
          err.statusCode = 404;
          throw err;
        }
        const server = _normalizeMcpServerInput(req.body || {}, existing, originalName);
        diskConfig.mcpServers = existing.map((item, i) => i === index ? server : item);
        return server;
      });
      const removeNames = result.name === originalName ? [] : [originalName];
      const sync = await _syncClaudeDesktopMcpServers(savedConfig.mcpServers || [], { removeNames });
      const claudeCodeSync = await _syncClaudeCodeMcpServersForConfiguredProjects(savedConfig, savedConfig.mcpServers || [], { removeNames });
      const codexSync = await _syncOrbitCodexMcpServers(savedConfig.mcpServers || []);
      config.mcpServers = savedConfig.mcpServers;
      res.json({ ok: true, server: result, servers: savedConfig.mcpServers || [], sync, claudeCodeSync, codexSync });
    } catch (err) {
      res.status(err.statusCode || 500).json(settingsError());
    }
  });

  app.delete('/api/settings/mcp-servers/:name', requireLocalhost, async (req, res) => {
    try {
      const name = _sanitizeMcpSlug(req.params.name);
      const { config: savedConfig } = await _updateConfigSafe((diskConfig) => {
        const existing = Array.isArray(diskConfig.mcpServers) ? diskConfig.mcpServers : [];
        const next = existing.filter((server) => server && server.name !== name);
        if (next.length === existing.length) {
          const err = new Error('MCP server not found.');
          err.statusCode = 404;
          throw err;
        }
        diskConfig.mcpServers = next;
      });
      const sync = await _syncClaudeDesktopMcpServers(savedConfig.mcpServers || [], { removeNames: [name] });
      const claudeCodeSync = await _syncClaudeCodeMcpServersForConfiguredProjects(savedConfig, savedConfig.mcpServers || [], { removeNames: [name] });
      const codexSync = await _syncOrbitCodexMcpServers(savedConfig.mcpServers || []);
      config.mcpServers = savedConfig.mcpServers;
      res.json({ ok: true, servers: savedConfig.mcpServers || [], sync, claudeCodeSync, codexSync });
    } catch (err) {
      res.status(err.statusCode || 500).json(settingsError());
    }
  });
  // Re-bind late-init lets via the getters so the moved source compiles
  // unchanged. These properties are read lazily — each access calls the getter.
  // Using a Proxy keeps "_claudePath" usage in the moved source working as if
  // it were the original module-level let.
  // (Simpler alternative: rewrite the 1 _claudePath reference and 4
  // _claudeCliFound references in the moved source to call the getters
  // directly. We do that below for clarity.)

  // ── Region R1: lines 16402-16516 of pre-extraction server.js (/config/settings + /config/captures) ──
  // ── Layout persistence (read-modify-write) ────────────────────────────────
  app.get('/config/settings', async (_req, res) => {
    try {
      const diskConfig = loadConfig();
      const settings = diskConfig.settings || {};
      if (diskConfig.vaultBackupSchedule && !settings.vaultBackupSchedule) {
        settings.vaultBackupSchedule = diskConfig.vaultBackupSchedule;
      }
      if (!settings.vaultBackupSchedule) {
        settings.vaultBackupSchedule = 'off';
      }
      const removedDeveloperKeysPresent = 'devToolsSidebarVisible' in settings || 'showDiagnostics' in settings;
      delete settings.devToolsSidebarVisible;
      delete settings.showDiagnostics;
      diskConfig.settings = settings;
      config.settings = settings;
      if (removedDeveloperKeysPresent) {
        await _saveConfigSafe(diskConfig);
      }
      if (_migrateApolloDrivingMode(settings)) {
        diskConfig.settings = settings;
        config.settings = settings;
        await _saveConfigSafe(diskConfig);
      }
      // Migrate: requireChatApproval → requireQueueApproval
      if ('requireChatApproval' in settings && !('requireQueueApproval' in settings)) {
        settings.requireQueueApproval = settings.requireChatApproval;
        delete settings.requireChatApproval;
        diskConfig.settings = settings;
        await _saveConfigSafe(diskConfig);
        config.settings = settings;
      }
      // #3899 — Migrate the legacy #3726 single "Model Routing" value to the two
      // independent tier keys (settings.orbit_ai.{low,high}_tier_model) and
      // deprecate the standalone promptReview.model. Persist if anything changed.
      if (migrateOrbitAiSettings(settings)) {
        diskConfig.settings = settings;
        config.settings = settings;
        await _saveConfigSafe(diskConfig);
      }
      if (diskConfig.modelTiers && Object.keys(diskConfig.modelTiers).length > 0 && !settings.modelTierSettingsVersion && !settings.modelTierSettingsLastUpdated) {
        settings.modelTierSettingsVersion = USER_MODEL_TIER_SCHEMA_VERSION;
        settings.modelTierSettingsLastUpdated = new Date().toISOString();
        diskConfig.settings = settings;
        await _saveConfigSafe(diskConfig);
        config.settings = settings;
        log('[model-tiers] marked existing tier settings as user-owned; discovery defaults will not overwrite them');
      }
      // Include detected claude path and configured port for the Settings UI
      settings._detectedClaudePath = getClaudePath();
      settings._claudeCliFound = getClaudeCliFound();
      settings._configuredPort = diskConfig.port || resolveOrbitPort();
      settings.claudeAuthMode = diskConfig.claudeAuthMode || 'subscription';
      settings._hasSivantsJwt = !!resolveSivantsJwt();
      const remoteDebugging = getRemoteDebuggingReadModel(diskConfig);
      settings.remoteMcpDevBypass = getRemoteMcpDevBypassStatus({ persistExpiration: true });

      // BYOK first-install gate: if no JWT and bg features haven't been defaulted yet,
      // initialize background intelligence features to OFF so BYOK users don't incur
      // costs without opting in.
      if (!settings._hasSivantsJwt && !diskConfig.settings?.bgFeaturesGated) {
        const _bgKeys = ['apolloSemanticDiff', 'apolloFunctionalPresence', 'apolloAuditExtraction'];
        diskConfig.settings = diskConfig.settings || {};
        for (const k of _bgKeys) {
          if (!(k in diskConfig.settings)) {
            diskConfig.settings[k] = false;
            settings[k] = false;
          }
        }
        diskConfig.settings.bgFeaturesGated = true;
        await _saveConfigSafe(diskConfig);
        config.settings = diskConfig.settings;
      }

      let _hasReviewKey = false;
      try { _hasReviewKey = !!getSecret(PROMPT_REVIEW_KEY_SERVICE); } catch { _hasReviewKey = false; }
      res.json(buildSettingsResponseBody(settings, diskConfig, {
        remoteDebugging,
        normalizePromptReviewModel,
        hasReviewKey: _hasReviewKey,
      }));
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  // #8512 — the same Settings read model for orbit_settings_get, without any
  // of the GET route's one-time migrations or saves. Works on a copy of the
  // on-disk settings; nothing is written to disk or to the live config. The
  // caller redacts secrets before returning anything to an agent.
  function readSettingsForAgents() {
    const diskConfig = _lc();
    const settings = JSON.parse(JSON.stringify(diskConfig.settings || {}));
    if (diskConfig.vaultBackupSchedule && !settings.vaultBackupSchedule) {
      settings.vaultBackupSchedule = diskConfig.vaultBackupSchedule;
    }
    if (!settings.vaultBackupSchedule) settings.vaultBackupSchedule = 'off';
    delete settings.devToolsSidebarVisible;
    delete settings.showDiagnostics;
    _migrateApolloDrivingMode(settings);
    if ('requireChatApproval' in settings && !('requireQueueApproval' in settings)) {
      settings.requireQueueApproval = settings.requireChatApproval;
      delete settings.requireChatApproval;
    }
    migrateOrbitAiSettings(settings);
    settings._detectedClaudePath = getClaudePath();
    settings._claudeCliFound = getClaudeCliFound();
    settings._configuredPort = diskConfig.port || resolveOrbitPort();
    settings.claudeAuthMode = diskConfig.claudeAuthMode || 'subscription';
    settings._hasSivantsJwt = !!resolveSivantsJwt();
    settings.remoteMcpDevBypass = getRemoteMcpDevBypassStatus({ persistExpiration: false });
    if (!settings._hasSivantsJwt && !diskConfig.settings?.bgFeaturesGated) {
      for (const k of ['apolloSemanticDiff', 'apolloFunctionalPresence', 'apolloAuditExtraction']) {
        if (!(k in settings)) settings[k] = false;
      }
    }
    let hasReviewKey = false;
    try { hasReviewKey = !!getSecret(PROMPT_REVIEW_KEY_SERVICE); } catch { hasReviewKey = false; }
    return {
      settings: buildSettingsResponseBody(settings, diskConfig, {
        remoteDebugging: getRemoteDebuggingReadModel(diskConfig),
        normalizePromptReviewModel,
        hasReviewKey,
      }),
      modelTiers: buildModelTiersReadModel(diskConfig),
    };
  }

  app.get('/api/sivants/apollo-settings', requireLocalhost, (_req, res) => {
    try {
      const diskConfig = _lc();
      res.json(diskConfig.sivants?.apollo || { ...DEFAULT_APOLLO_SIVANTS_SETTINGS });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  app.post('/api/sivants/apollo-settings', requireLocalhost, async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const { config: savedConfig, result } = await _updateConfigSafe((diskConfig) => {
        const current = diskConfig.sivants?.apollo && typeof diskConfig.sivants.apollo === 'object'
          ? diskConfig.sivants.apollo
          : DEFAULT_APOLLO_SIVANTS_SETTINGS;
        const updates = {};
        if ('mode' in body && ['proxy', 'credits'].includes(body.mode)) updates.mode = body.mode;
        if ('credits_provider' in body && typeof body.credits_provider === 'string' && body.credits_provider.trim()) {
          updates.credits_provider = body.credits_provider.trim();
        }
        if ('credits_model' in body && typeof body.credits_model === 'string' && body.credits_model.trim()) {
          updates.credits_model = body.credits_model.trim();
        }
        diskConfig.sivants = { ...(diskConfig.sivants || {}) };
        diskConfig.sivants.apollo = { ...DEFAULT_APOLLO_SIVANTS_SETTINGS, ...current, ...updates };
        return diskConfig.sivants.apollo;
      });
      applyLiveConfigFromDisk(savedConfig);
      res.json(result);
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  app.post('/config/settings', requireLocalhost, async (req, res) => {
    if (containsDispatchPolicyEnable(req.body)) return res.status(403).json({ ok: false, code: 'dispatch_auto_approval_human_authorization_required', error: 'Use native desktop confirmation to enable automatic dispatch.' });
    const updates = req.body || {};
    if (Object.prototype.hasOwnProperty.call(updates, 'devtoolsRemoteDebugging') && typeof updates.devtoolsRemoteDebugging !== 'boolean') {
      return res.status(400).json({ error: 'Remote Debugging must be a boolean.' });
    }
    const machinePressureSettingIncluded = Object.prototype.hasOwnProperty.call(updates, 'machinePressureIndicator');
    const machineHealthSamplerSettingIncluded = Object.prototype.hasOwnProperty.call(updates, 'machineHealthSampler');
    const hasSetPort = Object.prototype.hasOwnProperty.call(updates, '_setPort');
    try {
      const diskConfig = loadConfig();
      if (Object.prototype.hasOwnProperty.call(updates, 'queuePollInterval')) {
        try {
          normalizeQueuePollInterval(updates.queuePollInterval);
        } catch (error) {
          return res.status(400).json({ error: error.message });
        }
      }
      // sessionWarmupAlarms is owned exclusively by the targeted CRUD API.
      // Never trust or merge a renderer's stale whole-settings copy.
      delete updates.sessionWarmupAlarms;
      // #8612 — the same holds for wake-on-note, which another machine can now
      // change: /api/swarm-settings is the only writer of these keys.
      for (const key of SWARM_SETTINGS_KEYS) delete updates[key];
      if ('nightlyReleaseCheck' in updates) {
        try { updates.nightlyReleaseCheck = normalizeNightlyReleaseSettings(updates.nightlyReleaseCheck); }
        catch (error) { return res.status(400).json({ error: error.message }); }
      }
      // #7611 — operator-only, validated before it can be persisted.
      if (!applyExtraReadFoldersUpdate(req, updates, res)) return;
      // Handle special _setPort key — writes to config.port, not config.settings
      if (hasSetPort) {
        let port;
        try {
          port = normalizeSettingsPort(updates._setPort);
        } catch (error) {
          return res.status(400).json({ error: error.message });
        }
        diskConfig.port = port;
        delete updates._setPort;
      }
      // Strip runtime-only keys that shouldn't be persisted
      delete updates._detectedClaudePath;
      delete updates._claudeCliFound;
      delete updates._configuredPort;
      delete updates._devtoolsActivePort;
      delete updates._hasSivantsJwt;
      delete updates._orbitAiByok; // #3899 — runtime-derived BYOK status, never persisted
      delete updates._coordinatorAdvisor;
      if (Object.prototype.hasOwnProperty.call(updates, 'devtoolsRemoteDebugging')) {
        setRemoteDebuggingPreference(diskConfig, updates.devtoolsRemoteDebugging);
        delete updates.devtoolsRemoteDebugging;
      }
      delete updates.devToolsSidebarVisible;
      delete updates.showDiagnostics;
      // This is deliberately a local machine/operator preference. Normalize it
      // here so a renderer or API caller can never persist a truthy non-boolean
      // value that changes queue authority policy fleet-wide by accident.
      if ('queueWithProvisionalNumbersWhenPrimaryOffline' in updates) {
        updates.queueWithProvisionalNumbersWhenPrimaryOffline = updates.queueWithProvisionalNumbersWhenPrimaryOffline === true;
      }
      // #7615 — "Show local model tier" is a display preference for the Model
      // Tiers card list. Normalize it so a renderer can never persist a truthy
      // non-boolean, and so its absence reads as OFF for operators who have no
      // local models.
      if ('showLocalModelTier' in updates) {
        updates.showLocalModelTier = updates.showLocalModelTier === true;
      }
      _migrateApolloDrivingMode(updates);
      if ('apolloPersonality' in updates) {
        const personality = String(updates.apolloPersonality || '').toLowerCase();
        if (!APOLLO_PERSONALITY_VALUES.has(personality)) {
          return res.status(400).json({ error: 'Invalid apolloPersonality. Expected collaborative, professional, casual, or pirate.' });
        }
        updates.apolloPersonality = personality;
      }
      // claudeAuthMode lives at top-level of diskConfig (not inside settings)
      if ('claudeAuthMode' in updates) {
        const requestedMode = String(updates.claudeAuthMode || '');
        const mode = CLAUDE_AUTH_MODE_VALUES.has(requestedMode) ? requestedMode : 'subscription';
        diskConfig.claudeAuthMode = mode;
        delete updates.claudeAuthMode;
      }
      if ('deepReview' in updates) {
        const deepReview = normalizeDeepReviewUpdate(updates.deepReview, diskConfig.settings?.deepReview);
        if (!deepReview.ok) return res.status(400).json({ error: deepReview.error });
        updates.deepReview = deepReview.value;
      }
      if (updates.promptReview && typeof updates.promptReview === 'object' && !Array.isArray(updates.promptReview)) {
        delete updates.promptReview.normalizedModel;
        const currentReview = normalizePromptReviewSettings(diskConfig.settings || {});
        const incomingModes = updates.promptReview.modes && typeof updates.promptReview.modes === 'object'
          ? updates.promptReview.modes
          : {};
        const mode = (value, fallback) => ['skip', 'auto', 'manual'].includes(value) ? value : fallback;
        updates.promptReview = {
          ...currentReview,
          ...updates.promptReview,
          // One-way switch bug: the old form only honoured an incoming `false`
          // and otherwise re-read the STORED value, so once prompt review was
          // off, `enabled: true` evaluated `currentReview.enabled !== false` ->
          // false and the save returned 200 having changed nothing. It could be
          // turned off and never back on, from the UI or the API. The dashboard
          // was sending the right payload all along; the server dropped it.
          // Omitted still means "keep current"; explicit wins in BOTH directions.
          enabled: Object.prototype.hasOwnProperty.call(updates.promptReview, 'enabled')
            ? updates.promptReview.enabled !== false
            : currentReview.enabled !== false,
          modes: {
            low: mode(incomingModes.low, currentReview.modes.low),
            medium: mode(incomingModes.medium, currentReview.modes.medium),
            high: mode(incomingModes.high, currentReview.modes.high),
            ludicrous: mode(incomingModes.ludicrous, currentReview.modes.ludicrous),
          },
          apiKeyService: PROMPT_REVIEW_KEY_SERVICE,
        };
      }
      if ('modelHideList' in updates) {
        updates.modelHideList = normalizeModelHideList(updates.modelHideList);
      }
      // #3899 — server-side clamp of the Orbit AI Engine tier selections to their
      // allowlists (defense in depth: nothing off-list, including 3.5-flash, can
      // be persisted), and keep the #3726 dispatcher flag in sync with the tiers.
      if ('orbit_ai' in updates) {
        updates.orbit_ai = normalizeOrbitAiSettings(updates.orbit_ai);
        updates.sivantsDeepseekDispatcherEnabled = updates.orbit_ai.low_tier_model.startsWith('deepseek')
          || updates.orbit_ai.high_tier_model.startsWith('deepseek');
      }
      // #3913/#4064 — clamp the coordinator advisor model to its allowlist
      // (DeepSeek default, Flash-Lite fallback, Opus BYOK opt-in) so a stray
      // value can never pin an unintended model.
      if ('coordinatorAdvisorModel' in updates) {
        updates.coordinatorAdvisorModel = clampCoordinatorAdvisorModel(updates.coordinatorAdvisorModel);
      }
      if ('autoUpdateMemtrace' in updates) {
        updates.autoUpdateMemtrace = updates.autoUpdateMemtrace === true;
        if (updates.autoUpdateMemtrace && diskConfig.settings?.autoUpdateMemtrace !== true) {
          const activityState = getMemtraceActivityState();
          if (!activityState.idleDetectionReliable || !activityState.idle) {
            return res.status(409).json({
              ok: false,
              error: 'Memtrace is still working or activity tracking is not ready. Auto-update was not enabled.',
              ...activityState,
            });
          }
        }
      }
      // #8634 — global default MCP tool profile for operator connections.
      if ('mcpToolProfile' in updates) {
        const profile = normalizeOperatorToolProfile(updates.mcpToolProfile);
        if (!profile) return res.status(400).json({ error: 'mcpToolProfile must be "full" or "core".' });
        updates.mcpToolProfile = profile;
      }
      if ('memtraceAutoRestart' in updates) updates.memtraceAutoRestart = updates.memtraceAutoRestart !== false;
      if ('memtraceGovernanceIntakeEnabled' in updates) updates.memtraceGovernanceIntakeEnabled = updates.memtraceGovernanceIntakeEnabled !== false;
      // #7223 — governor defaults ON, receipts default OFF.
      if ('memtraceCpuGovernorEnabled' in updates) updates.memtraceCpuGovernorEnabled = updates.memtraceCpuGovernorEnabled !== false;
      if ('memtraceDesktopReceiptsEnabled' in updates) updates.memtraceDesktopReceiptsEnabled = updates.memtraceDesktopReceiptsEnabled === true;
      // #7807 — usage-drawer hide list: closed provider vocabulary, normalized on
      // write so no caller can persist an unknown id or duplicate.
      if ('quotaHiddenProviders' in updates) {
        updates.quotaHiddenProviders = normalizeQuotaHiddenProviders(updates.quotaHiddenProviders);
      }
      normalizeOptimizationProxyUpdate(updates);
      _mergeTopLevelUpdatesSettings(diskConfig, updates);
      let modelStatePatched = false;
      if ('modelState' in updates) {
        const normalized = normalizeModelState(updates.modelState);
        if (normalized) {
          updates.modelState = normalized;
          modelStatePatched = true;
        } else {
          delete updates.modelState;
        }
      }
      diskConfig.settings = { ...(diskConfig.settings || {}), ...updates };
      delete diskConfig.settings.devToolsSidebarVisible;
      delete diskConfig.settings.showDiagnostics;
      if (modelStatePatched) {
        // modelState is authoritative — re-derive legacy mirrors so UI helpers
        // and any consumer that still reads modelLists/modelHideList stays
        // consistent with the user's choices.
        rebuildLegacyModelMirrors(diskConfig);
      }
      const { config: savedConfig } = await _saveWholeSettingsProtectingAlarms(diskConfig);
      applyLiveConfigFromDisk(savedConfig);
      if (machinePressureSettingIncluded) {
        onMachinePressureSettingChanged(savedConfig.settings?.machinePressureIndicator === true);
      }
      if (machineHealthSamplerSettingIncluded) {
        onMachineHealthSamplerSettingChanged(savedConfig.settings?.machineHealthSampler !== false);
      }
      if ('memtraceGovernanceIntakeEnabled' in updates) {
        onMemtraceGovernanceSettingChanged(savedConfig.settings?.memtraceGovernanceIntakeEnabled !== false);
      }
      res.json({ ok: true });
    } catch (err) {
      sendSettingsWriteError(res, err);
    }
  });

  // GET /config/captures — return current captures config with defaults applied
  app.get('/config/captures', requireLocalhost, (req, res) => {
    try { res.json(getCaptureConfig()); }
    catch (err) { res.status(500).json(settingsError()); }
  });

  // POST /config/captures — merge-write captures config block
  app.post('/config/captures', requireLocalhost, express.json(), async (req, res) => {
    try {
      const updates    = req.body || {};
      const diskConfig = loadConfig();
      const existing   = diskConfig.capture || {};
      // Deep-merge retention so partial updates don't wipe other source settings
      if (updates.retention) {
        updates.retention = {
          ...existing.retention,
          ...updates.retention,
          desktop:   { ...(existing.retention?.desktop   || {}), ...(updates.retention.desktop   || {}) },
          clipboard: { ...(existing.retention?.clipboard || {}), ...(updates.retention.clipboard || {}) },
          mobile:    { ...(existing.retention?.mobile    || {}), ...(updates.retention.mobile    || {}) },
        };
      }
      diskConfig.capture = { ...existing, ...updates };
      await _saveConfigSafe(diskConfig);
      res.json({ ok: true });
    } catch (err) { res.status(500).json(settingsError()); }
  });


  // ── Region R2: lines 16518-16529 of pre-extraction server.js (/api/settings/codex/auth-status) ──
  // ── GET /api/settings/codex/auth-status ─────────────────────────────────────
  app.get('/api/settings/codex/auth-status', async (req, res) => {
    try {
      const pausedReason = providerCliChecksPausedReason();
      if (pausedReason) return res.json({ authenticated: false, binaryFound: false, paused: true, reason: pausedReason });
      // #7216b - `resolveCodexBinary` used to run `codex --version` inline and
      // block this handler. It is now awaited: server.js injects the
      // worker-backed resolver, and tests inject a plain function, so both a
      // value and a promise are accepted here.
      //
      // AUTHENTICATION IS UNAFFECTED BY DISCOVERY. `authenticated` comes from
      // the credentials FILE, which this route reads without any subprocess, so
      // a slow or failing binary probe cannot produce a false signed-out
      // answer. Only `binaryFound` depends on discovery.
      const binaryPath = (await resolveCodexBinary()) || null;
      const status = getCodexAuthStatus({ resolveBinary: () => binaryPath });
      res.json(status);
    } catch (err) {
      console.error('[codex-auth] auth-status endpoint error:', err.message);
      res.json(settingsError({ authenticated: false, binaryFound: false }));
    }
  });

  // ── GET /api/settings/grok/auth-status ──────────────────────────────────────
  // Same contract as the codex route above, and for the same reason: Model
  // Tiers had no way to ask whether the Grok CLI was signed in, so xAI fell
  // through to a hardcoded vault-key list and reported "Key needed" to users
  // holding a live subscription. Authentication comes from the credentials
  // FILE and never a subprocess; only binaryFound depends on discovery.
  app.get('/api/settings/grok/auth-status', async (req, res) => {
    try {
      const pausedReason = providerCliChecksPausedReason();
      if (pausedReason) return res.json({ authenticated: false, binaryFound: false, paused: true, reason: pausedReason });
      const binaryPath = typeof resolveGrokBinary === 'function' ? ((await resolveGrokBinary()) || null) : null;
      res.json(getGrokAuthStatus({ resolveBinary: () => binaryPath }));
    } catch (err) {
      console.error('[grok-auth] auth-status endpoint error:', err.message);
      res.json(settingsError({ authenticated: false, binaryFound: false }));
    }
  });

  // ── GET /api/settings/google-cli/health-status ────────────────────────────
  // Forces a fresh Antigravity health check for the settings UI.
  app.get('/api/settings/google-cli/health-status', requireLocalhost, async (_req, res) => {
    try {
      const healthy = await antigravityHealthCheck({ force: true });
      res.json({ healthy, checkedAt: Date.now() });
    } catch (err) {
      console.error('[antigravity-health] health-status endpoint error:', err.message);
      res.status(500).json(settingsError({ healthy: false }));
    }
  });

  // Requested authority is configuration; effective authority is populated only
  // from a real preflight/run receipt. Never label a requested Full access value
  // as effective merely because it was saved in Settings.
  app.get('/api/settings/agent-harness/diagnostics', requireLocalhost, (_req, res) => {
    try {
      const cfg = loadConfig();
      const codewhalePath = resolveCodewhaleBinarySync();
      const detections = {
        codex: detectCodexCli({ configuredPath: cfg.settings?.agentHarnesses?.codex?.executablePath }),
        codewhale: detectCodewhaleCli({ configuredPath: cfg.settings?.agentHarnesses?.codewhale?.executablePath, managedPath: codewhalePath }),
        grok: detectGrokCli({ configuredPath: cfg.settings?.agentHarnesses?.grok?.executablePath }),
        muse: detectMuseCli({ configuredPath: cfg.settings?.agentHarnesses?.muse?.executablePath }),
        opencode: detectOpenCode({ configuredPath: cfg.settings?.agentHarnesses?.opencode?.executablePath }),
      };
      const rows = Object.fromEntries(Object.entries(detections).map(([runner, detection]) => [runner, authorityDiagnostics({
        requested: resolveHarnessAuthority({ config: cfg, runner }),
        effective: { runtimePosture: null, allowShell: null, writesAvailable: null, invocationMode: null },
        detection,
        preflight: { status: 'not-run' },
      })]));
      res.json({ ok: true, harnesses: rows });
    } catch (err) {
      res.status(500).json(settingsError({ harnesses: {} }));
    }
  });


  // ── Region R3: lines 16562-16697 of pre-extraction server.js (/api/settings/models/refresh + /api/settings PATCH) ──
  // ── GET /api/settings/models/refresh — live model discovery (#1427) ─────────
  async function _refreshModelListsFromProviders({ waitForVault = true } = {}) {
    if (waitForVault) {
      const vaultState = await awaitVaultReady({ reason: 'model discovery startup' });
      if (!vaultState?.ok) {
        log(`[models/refresh] deferred startup discovery skipped: ${vaultState?.reason || 'vault unavailable'}`);
        return { updated: [], skipped: ['Vault (not ready)'], message: 'Model discovery skipped because Vault was not ready.' };
      }
    }
    const ANTHROPIC_KEYS = ['anthropic', 'anthropic-api', 'ANTHROPIC_API_KEY'];
    const GOOGLE_KEYS    = ['sivants-google-api-key', 'google', 'gemini', 'google-api', 'gemini-api', 'GOOGLE_API_KEY'];
    const OPENAI_KEYS    = ['openai', 'openai-api-key', 'OPENAI_API_KEY'];
    // Keep discovery on the same vault seam as every other provider. Do not
    // read a process environment fallback here: a configured vault key is the
    // user-visible source of truth for model selection.
    const DEEPSEEK_KEYS  = ['deepseek', 'deepseek_api_key', 'deepseek-api', 'deepseek-api-key', 'DEEPSEEK_API_KEY'];
    await refreshCuratedModelCandidates({ timeoutMs: 10_000 });
    const curatedModels = getCuratedModels();

    const stableGeminiModels = [...STABLE_ANTIGRAVITY_MODELS];

    function tryVaultKeys(keys) {
      if (!isVaultInitialized()) return null;
      for (const k of keys) {
        try { const val = getSecret(k); if (val) return val; } catch { /* skip */ }
      }
      return null;
    }

    const anthropicKey = tryVaultKeys(ANTHROPIC_KEYS);
    const googleKey    = tryVaultKeys(GOOGLE_KEYS);
    const openaiKey    = tryVaultKeys(OPENAI_KEYS);
    const deepseekKey  = tryVaultKeys(DEEPSEEK_KEYS);

    const results = {};
    const modelFetchState = {};
    const updated = [];
    const skipped = [];
    const fetches = [];

    // Antigravity's CLI capability set is independent from the Gemini API.
    // Keep it materialized on every refresh so an API response that omits a
    // valid AGY model cannot retire that local curated entry.
    results.antigravity = [...stableGeminiModels];
    modelFetchState.antigravity = 'stable';
    updated.push('Antigravity');

    if (anthropicKey) {
      fetches.push(
        fetch('https://api.anthropic.com/v1/models', {
          headers: { 'x-api-key': anthropicKey, 'anthropic-version': '2023-06-01' },
          signal: AbortSignal.timeout(10_000),
        })
        .then(r => r.ok ? r.json() : null)
        .then(data => {
          if (data && Array.isArray(data.data)) {
            results.anthropic = data.data
              .map(m => m.id)
              .filter(id => id && id.startsWith('claude-'))
              .sort();
            updated.push('Anthropic');
          }
        })
        .catch(() => { skipped.push('Anthropic (fetch error)'); })
      );
    } else {
      if (_isSubscriptionClaudeAuth(loadConfig())) {
        results.anthropic = _anthropicSubscriptionModels();
        updated.push('Anthropic (subscription)');
      } else {
        skipped.push('Anthropic (no key in vault)');
      }
    }

    if (googleKey) {
      fetches.push(
        fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(googleKey)}`, {
          signal: AbortSignal.timeout(10_000),
        })
        .then(r => r.ok ? r.json() : null)
        .then(data => {
          if (data && Array.isArray(data.models)) {
            const EXCLUDE = ['embedding', 'aqa', 'attribution'];
            const googleModels = data.models
              .map(m => m.name || '')
              .filter(n => n.startsWith('models/gemini-') && !EXCLUDE.some(x => n.includes(x)))
              .map(n => n.replace('models/', ''))
              .sort();
            if (googleModels.length > 0) {
              results.google = googleModels;
              modelFetchState.google = 'api';
              updated.push('Google');
            } else {
              modelFetchState.google = 'fallback';
              skipped.push('Google (empty model list)');
            }
          } else {
            modelFetchState.google = 'fallback';
            skipped.push('Google (invalid response)');
          }
        })
        .catch(() => {
          modelFetchState.google = 'fallback';
          skipped.push('Google (fetch error)');
        })
      );
    } else {
      modelFetchState.google = 'fallback';
      skipped.push('Google (no key in vault)');
    }

    if (openaiKey) {
      fetches.push(
        fetch('https://api.openai.com/v1/models', {
          headers: { 'Authorization': `Bearer ${openaiKey}` },
          signal: AbortSignal.timeout(10_000),
        })
        .then(r => r.ok ? r.json() : null)
        .then(data => {
          if (data && Array.isArray(data.data)) {
            const OPENAI_CODING_PREFIXES = ['gpt-4o', 'o3', 'o4', 'gpt-5'];
            results.openai = data.data
              .filter(m => m.id
                && OPENAI_CODING_PREFIXES.some(p => m.id.startsWith(p))
                && !/-\d{4}-\d{2}-\d{2}$/.test(m.id))
              .sort((a, b) => (b.created || 0) - (a.created || 0))
              .map(m => m.id);
            updated.push('OpenAI');
          }
        })
        .catch(() => { skipped.push('OpenAI (fetch error)'); })
      );
    } else {
      skipped.push('OpenAI (no key in vault)');
    }

    if (deepseekKey) {
      fetches.push(
        fetch('https://api.deepseek.com/models', {
          headers: { 'Authorization': `Bearer ${deepseekKey}` },
          signal: AbortSignal.timeout(10_000),
        })
        .then(async (r) => {
          if (!r.ok) {
            modelFetchState.deepseek = 'failed';
            skipped.push(`DeepSeek (API ${r.status})`);
            return null;
          }
          return r.json();
        })
        .then((data) => {
          if (data && Array.isArray(data.data)) {
            const deepseekModels = data.data
              .map((model) => model?.id)
              .filter((id) => typeof id === 'string' && id.trim())
              .sort();
            // An empty, valid response is still a successful provider answer:
            // it is the only state allowed to retire a previously confirmed id.
            results.deepseek = deepseekModels;
            modelFetchState.deepseek = 'api';
            updated.push('DeepSeek');
          } else if (modelFetchState.deepseek !== 'failed') {
            modelFetchState.deepseek = 'failed';
            skipped.push('DeepSeek (invalid response)');
          }
        })
        .catch(() => {
          modelFetchState.deepseek = 'failed';
          skipped.push('DeepSeek (fetch error)');
        })
      );
    } else {
      modelFetchState.deepseek = 'missing_key';
      skipped.push('DeepSeek (no key in vault)');
    }

    await Promise.all(fetches);

    // Supplement OpenAI list with Codex CLI's local model cache (#4942).
    // Codex fetches from a product-specific endpoint using its own OAuth auth,
    // so its cache can include models not yet visible on the public /v1/models
    // endpoint for the vault API key. Best-effort: missing or unparseable file
    // is silently ignored — falls back to /v1/models-only behavior.
    if (!providerCliChecksPausedReason()) {
      try {
        const codexCachePath = join(homedir(), '.codex', 'models_cache.json');
        const codexRaw = await fsp.readFile(codexCachePath, 'utf8');
        const codexParsed = JSON.parse(codexRaw);
        if (codexParsed && Array.isArray(codexParsed.models)) {
          const codexSlugs = codexParsed.models
            .map(m => m.slug)
            .filter(s => typeof s === 'string' && s.length > 0);
          if (codexSlugs.length > 0) {
            if (!Array.isArray(results.openai)) results.openai = [];
            const openaiSet = new Set(results.openai);
            for (const slug of codexSlugs) {
              if (!openaiSet.has(slug)) { results.openai.push(slug); openaiSet.add(slug); }
            }
            if (!updated.includes('OpenAI')) updated.push('OpenAI');
          }
        }
      } catch {
        // File absent, unreadable, or unparseable — silently skip
      }
    }

    const now = new Date().toISOString();
    try {
      const diskConfig = loadConfig();
      diskConfig.settings = diskConfig.settings || {};
      // Additive refresh (#1954b): merge each provider's API list into
      // modelState. Sticky enabled/dismissedAt/notifiedAt are preserved.
      // refreshProviderModelState() also rebuilds legacy modelLists +
      // modelHideList from modelState so existing UI helpers stay consistent.
      for (const [provider, ids] of Object.entries(results)) {
        if (!Array.isArray(ids)) continue;
        refreshProviderModelState(diskConfig, provider, ids, { curatedModels });
      }
      if (diskConfig.modelTiers && Object.keys(diskConfig.modelTiers).length > 0) {
        diskConfig.settings.modelTierSettingsVersion = diskConfig.settings.modelTierSettingsVersion || USER_MODEL_TIER_SCHEMA_VERSION;
        diskConfig.settings.modelTierSettingsLastUpdated = diskConfig.settings.modelTierSettingsLastUpdated || now;
        log('[models/refresh] preserved user-configured model tiers while refreshing discovered model lists');
      }
      diskConfig.settings.modelListsUpdatedAt = now;
      await _saveConfigSafe(diskConfig);
      config.settings = diskConfig.settings;
    } catch (err) {
      log(`[models/refresh] config save failed: ${err.message}`);
    }

    const responseModelLists = _mergeAnthropicSubscriptionFloor({
      ...(config.settings && config.settings.modelLists ? config.settings.modelLists : {}),
      ...(results || {}),
    });
    responseModelLists.antigravity = [...stableGeminiModels];
    if (modelFetchState.google !== 'api') {
      responseModelLists.google = [...stableGeminiModels];
      modelFetchState.google = modelFetchState.google || 'fallback';
    }

    const hasGeminiFallback = modelFetchState.google !== 'api';
    const keysMissing = skipped.filter(s => s.includes('no key')).map(s => s.split(' (')[0]);
    const message = hasGeminiFallback
      ? `Failed to load models; using stable Gemini fallback.${keysMissing.length > 0 ? ` ${keysMissing.join(', ')}: key not found in vault.` : ''}`
      : (updated.length > 0
        ? `Updated: ${updated.join(', ')}.${keysMissing.length > 0 ? ` ${keysMissing.join(', ')}: key not found in vault.` : ''}`
        : 'No providers updated — add API keys to Vault to enable model discovery.');

    return {
      modelLists: responseModelLists,
      modelState: config.settings && config.settings.modelState ? config.settings.modelState : null,
      modelFetchState,
      updatedAt: now,
      updated,
      skipped,
      message,
    };
  }

  app.get('/api/settings/models/refresh', requireLocalhost, async (_req, res) => {
    res.json(await _refreshModelListsFromProviders());
  });

  // ── GET /api/settings/local-models — what a local endpoint actually serves (#7615) ──
  // One request, on demand. The Model Tiers dropdown calls this when it opens and
  // when the configured host changes; nothing calls it on a timer. A failure is
  // reported as a fallback, not as an empty list, so the caller can label the
  // built-in names as undetected rather than pretend they are installed.
  app.get('/api/settings/local-models', requireLocalhost, async (req, res) => {
    try {
      const provider = String(req.query?.provider || 'ollama').trim().toLowerCase();
      if (!isLocalTierProvider(provider)) {
        res.status(400).json({ error: `Provider "${provider}" is not a local provider.` });
        return;
      }
      const requestedHost = String(req.query?.host || '').trim();
      const baseUrl = requestedHost || LOCAL_TIER_DEFAULT_BASE_URLS[provider] || null;
      const result = await fetchLocalModelList({ baseUrl, provider, timeoutMs: LOCAL_TIER_REQUEST_TIMEOUT_MS });
      res.json({
        ok: result.ok,
        provider,
        baseUrl: result.endpoint?.baseUrl || null,
        url: result.url,
        source: result.source,
        label: result.label,
        fallbackLabel: result.source === 'fallback' ? LOCAL_TIER_FALLBACK_LABEL : null,
        models: result.models,
        error: result.error,
      });
    } catch (err) {
      res.status(500).json({ error: err?.message || 'Local model list failed.' });
    }
  });

  if (!releaseGateRunnerEnabled) {
    const startupModelRefreshTimer = setTimeout(() => {
      _refreshModelListsFromProviders({ waitForVault: true })
        .then((data) => {
          log(`[models/refresh] startup auto-refresh completed (${(data?.updated || []).join(', ') || 'no providers updated'})`);
        })
        .catch((err) => {
          log(`[models/refresh] startup auto-refresh skipped: ${err?.message || err}`);
        });
    }, 15_000);
    startupModelRefreshTimer.unref?.();
  } else {
    log('[models/refresh] startup auto-refresh skipped for isolated deterministic smoke runner');
  }

  // ── PATCH /api/settings — alias for POST /config/settings (#625) ──────────
  // #8612 — wake-on-note (Settings -> Swarm). One typed service owns
  // swarmWakeOnNote and swarmWakeCapPerThread for this machine: the local row
  // uses these routes, and another machine reaches the same service through the
  // node workspace transport (workspace-node-operations.js), which logs the
  // requesting node. The waker reads loadConfig() live, so no restart is needed.
  const swarmSettings = createSwarmSettingsService({
    loadSettings: () => _lc().settings || {},
    persistSettings: async (patch) => {
      const { config: savedConfig } = await _updateConfigSafe((diskConfig) => {
        diskConfig.settings = { ...(diskConfig.settings || {}), ...patch };
      });
      applyLiveConfigFromDisk(savedConfig);
    },
    log,
  });
  if (app.locals && typeof app.locals === 'object') app.locals.swarmSettings = swarmSettings;
  app.get('/api/swarm-settings', requireLocalhost, (_req, res) => {
    res.json({ capability: NODE_SWARM_SETTINGS_CAPABILITY, settings: swarmSettings.read() });
  });
  app.put('/api/swarm-settings', requireLocalhost, express.json({ limit: '4kb' }), async (req, res) => {
    // An owner action: a request that identifies itself as an agent session is
    // refused here just as it is for "Extra folders chats can read".
    if (isAgentClaimedSettingsRequest(req)) {
      return res.status(403).json({ error: 'swarm_settings_owner_only', message: 'Only a person can change wake-on-note. This request identified itself as an agent session.' });
    }
    try {
      const result = await swarmSettings.write(req.body, { origin: 'local' });
      if (!result.ok) return res.status(400).json({ error: result.code, message: result.error });
      res.json(result);
    } catch (err) {
      sendSettingsWriteError(res, err);
    }
  });

  app.patch('/api/settings', requireLocalhost, async (req, res) => {
    if (containsDispatchPolicyEnable(req.body)) return res.status(403).json({ ok: false, code: 'dispatch_auto_approval_human_authorization_required', error: 'Use native desktop confirmation to enable automatic dispatch.' });
    const updates = req.body || {};
    if (Object.prototype.hasOwnProperty.call(updates, 'devtoolsRemoteDebugging') && typeof updates.devtoolsRemoteDebugging !== 'boolean') {
      return res.status(400).json({ error: 'Remote Debugging must be a boolean.' });
    }
    const hasSetPort = Object.prototype.hasOwnProperty.call(updates, '_setPort');
    try {
      const diskConfig = loadConfig();
      if (Object.prototype.hasOwnProperty.call(updates, 'queuePollInterval')) {
        try {
          normalizeQueuePollInterval(updates.queuePollInterval);
        } catch (error) {
          return res.status(400).json({ error: error.message });
        }
      }
      delete updates.sessionWarmupAlarms;
      for (const key of SWARM_SETTINGS_KEYS) delete updates[key]; // #8612 — /api/swarm-settings only
      // #7611 — the PATCH alias shares the operator-only validation.
      if ('nightlyReleaseCheck' in updates) {
        try { updates.nightlyReleaseCheck = normalizeNightlyReleaseSettings(updates.nightlyReleaseCheck); }
        catch (error) { return res.status(400).json({ error: error.message }); }
      }
      if (!applyExtraReadFoldersUpdate(req, updates, res)) return;
      if (hasSetPort) {
        let port;
        try {
          port = normalizeSettingsPort(updates._setPort);
        } catch (error) {
          return res.status(400).json({ error: error.message });
        }
        diskConfig.port = port;
        delete updates._setPort;
      }
      delete updates._detectedClaudePath;
      delete updates._claudeCliFound;
      delete updates._configuredPort;
      delete updates._devtoolsActivePort;
      delete updates._hasSivantsJwt;
      delete updates._orbitAiByok; // #3899 — runtime-derived BYOK status, never persisted
      delete updates._coordinatorAdvisor;
      if (Object.prototype.hasOwnProperty.call(updates, 'devtoolsRemoteDebugging')) {
        setRemoteDebuggingPreference(diskConfig, updates.devtoolsRemoteDebugging);
        delete updates.devtoolsRemoteDebugging;
      }
      delete updates.devToolsSidebarVisible;
      delete updates.showDiagnostics;
      if ('queueWithProvisionalNumbersWhenPrimaryOffline' in updates) {
        updates.queueWithProvisionalNumbersWhenPrimaryOffline = updates.queueWithProvisionalNumbersWhenPrimaryOffline === true;
      }
      // #7615 — "Show local model tier" is a display preference for the Model
      // Tiers card list. Normalize it so a renderer can never persist a truthy
      // non-boolean, and so its absence reads as OFF for operators who have no
      // local models.
      if ('showLocalModelTier' in updates) {
        updates.showLocalModelTier = updates.showLocalModelTier === true;
      }
      _migrateApolloDrivingMode(updates);
      if ('apolloPersonality' in updates) {
        const personality = String(updates.apolloPersonality || '').toLowerCase();
        if (!APOLLO_PERSONALITY_VALUES.has(personality)) {
          return res.status(400).json({ error: 'Invalid apolloPersonality. Expected collaborative, professional, casual, or pirate.' });
        }
        updates.apolloPersonality = personality;
      }
      if ('claudeAuthMode' in updates) {
        const requestedMode = String(updates.claudeAuthMode || '');
        const mode = CLAUDE_AUTH_MODE_VALUES.has(requestedMode) ? requestedMode : 'subscription';
        diskConfig.claudeAuthMode = mode;
        delete updates.claudeAuthMode;
      }
      if ('deepReview' in updates) {
        const deepReview = normalizeDeepReviewUpdate(updates.deepReview, diskConfig.settings?.deepReview);
        if (!deepReview.ok) return res.status(400).json({ error: deepReview.error });
        updates.deepReview = deepReview.value;
      }
      if (updates.promptReview && typeof updates.promptReview === 'object' && !Array.isArray(updates.promptReview)) {
        delete updates.promptReview.normalizedModel;
        const currentReview = normalizePromptReviewSettings(diskConfig.settings || {});
        const incomingModes = updates.promptReview.modes && typeof updates.promptReview.modes === 'object'
          ? updates.promptReview.modes
          : {};
        const mode = (value, fallback) => ['skip', 'auto', 'manual'].includes(value) ? value : fallback;
        updates.promptReview = {
          ...currentReview,
          ...updates.promptReview,
          // One-way switch bug: the old form only honoured an incoming `false`
          // and otherwise re-read the STORED value, so once prompt review was
          // off, `enabled: true` evaluated `currentReview.enabled !== false` ->
          // false and the save returned 200 having changed nothing. It could be
          // turned off and never back on, from the UI or the API. The dashboard
          // was sending the right payload all along; the server dropped it.
          // Omitted still means "keep current"; explicit wins in BOTH directions.
          enabled: Object.prototype.hasOwnProperty.call(updates.promptReview, 'enabled')
            ? updates.promptReview.enabled !== false
            : currentReview.enabled !== false,
          modes: {
            low: mode(incomingModes.low, currentReview.modes.low),
            medium: mode(incomingModes.medium, currentReview.modes.medium),
            high: mode(incomingModes.high, currentReview.modes.high),
            ludicrous: mode(incomingModes.ludicrous, currentReview.modes.ludicrous),
          },
          apiKeyService: PROMPT_REVIEW_KEY_SERVICE,
        };
      }
      if ('modelHideList' in updates) {
        updates.modelHideList = normalizeModelHideList(updates.modelHideList);
      }
      // #3899 — server-side clamp of the Orbit AI Engine tier selections to their
      // allowlists (defense in depth: nothing off-list, including 3.5-flash, can
      // be persisted), and keep the #3726 dispatcher flag in sync with the tiers.
      if ('orbit_ai' in updates) {
        updates.orbit_ai = normalizeOrbitAiSettings(updates.orbit_ai);
        updates.sivantsDeepseekDispatcherEnabled = updates.orbit_ai.low_tier_model.startsWith('deepseek')
          || updates.orbit_ai.high_tier_model.startsWith('deepseek');
      }
      // #3913/#4064 — clamp the coordinator advisor model to its allowlist
      // (DeepSeek default, Flash-Lite fallback, Opus BYOK opt-in) so a stray
      // value can never pin an unintended model.
      if ('coordinatorAdvisorModel' in updates) {
        updates.coordinatorAdvisorModel = clampCoordinatorAdvisorModel(updates.coordinatorAdvisorModel);
      }
      if ('autoUpdateMemtrace' in updates) {
        updates.autoUpdateMemtrace = updates.autoUpdateMemtrace === true;
        if (updates.autoUpdateMemtrace && diskConfig.settings?.autoUpdateMemtrace !== true) {
          const activityState = getMemtraceActivityState();
          if (!activityState.idleDetectionReliable || !activityState.idle) {
            return res.status(409).json({
              ok: false,
              error: 'Memtrace is still working or activity tracking is not ready. Auto-update was not enabled.',
              ...activityState,
            });
          }
        }
      }
      if ('memtraceAutoRestart' in updates) updates.memtraceAutoRestart = updates.memtraceAutoRestart !== false;
      if ('memtraceGovernanceIntakeEnabled' in updates) updates.memtraceGovernanceIntakeEnabled = updates.memtraceGovernanceIntakeEnabled !== false;
      // #7223 — governor defaults ON, receipts default OFF.
      if ('memtraceCpuGovernorEnabled' in updates) updates.memtraceCpuGovernorEnabled = updates.memtraceCpuGovernorEnabled !== false;
      if ('memtraceDesktopReceiptsEnabled' in updates) updates.memtraceDesktopReceiptsEnabled = updates.memtraceDesktopReceiptsEnabled === true;
      // #7807 — usage-drawer hide list: closed provider vocabulary, normalized on
      // write so no caller can persist an unknown id or duplicate.
      if ('quotaHiddenProviders' in updates) {
        updates.quotaHiddenProviders = normalizeQuotaHiddenProviders(updates.quotaHiddenProviders);
      }
      normalizeOptimizationProxyUpdate(updates);
      _mergeTopLevelUpdatesSettings(diskConfig, updates);
      let modelStatePatched = false;
      if ('modelState' in updates) {
        const normalized = normalizeModelState(updates.modelState);
        if (normalized) {
          updates.modelState = normalized;
          modelStatePatched = true;
        } else {
          delete updates.modelState;
        }
      }
      diskConfig.settings = { ...(diskConfig.settings || {}), ...updates };
      delete diskConfig.settings.devToolsSidebarVisible;
      delete diskConfig.settings.showDiagnostics;
      if (modelStatePatched) rebuildLegacyModelMirrors(diskConfig);
      const { config: savedConfig } = await _saveWholeSettingsProtectingAlarms(diskConfig);
      applyLiveConfigFromDisk(savedConfig);
      if ('memtraceGovernanceIntakeEnabled' in updates) {
        onMemtraceGovernanceSettingChanged(savedConfig.settings?.memtraceGovernanceIntakeEnabled !== false);
      }
      res.json({ ok: true });
    } catch (err) {
      sendSettingsWriteError(res, err);
    }
  });


  // ── Region R4: lines 16919-16961 of pre-extraction server.js (/config/model-tiers) ──
  // ── Model tiers ────────────────────────────────────────────────────────────

  function _logModelTierChanges(oldTiers, newTiers, req) {
    const ts = new Date().toISOString();
    const ip = req?.ip || 'unknown';
    const origin = req?.headers?.origin || '-';
    const ua = req?.headers?.['user-agent'] || '-';
    const tunneled = req?.headers?.['x-orbit-tunneled'] || '-';
    const node = req?.headers?.['x-orbit-node'] || req?.headers?.['x-source-node'] || req?.headers?.['x-node'] || '-';
    const allKeys = new Set([...Object.keys(oldTiers || {}), ...Object.keys(newTiers || {})]);
    for (const key of allKeys) {
      const o = oldTiers?.[key];
      const n = newTiers?.[key];
      const oldStr = o ? `${o.provider || '-'}/${o.model || '-'}` : 'none';
      const newStr = n ? `${n.provider || '-'}/${n.model || '-'}` : 'none';
      if (oldStr !== newStr) {
        log(`[model-tiers] WRITE ${key}: ${oldStr} -> ${newStr} ip=${ip} origin=${origin} ua=${ua} tunneled=${tunneled} node=${node} ts=${ts}`);
      }
    }
  }

  app.get('/config/model-tiers', async (_req, res) => {
    try {
      let diskConfig = loadConfig();
      // Auto-seed emergency curated models into modelState on fresh install so the Model
      // Tiers dropdowns are never empty before the user clicks "Refresh Models".
      if (_isModelStateEmpty(diskConfig)) {
        try {
          const { config: seeded } = await _updateConfigSafe((cfg) => {
            if (_isModelStateEmpty(cfg)) {
              cfg.settings = cfg.settings || {};
              for (const p of MODEL_STATE_PROVIDERS) {
                refreshProviderModelState(cfg, p, EMERGENCY_CURATED_MODELS_FALLBACK[p] || []);
              }
              log('[model-tiers] auto-seeded modelState from EMERGENCY_CURATED_MODELS_FALLBACK on first load');
            }
          });
          diskConfig = seeded;
        } catch (seedErr) {
          log(`[model-tiers] auto-seed failed (graceful): ${seedErr?.message}`);
        }
      }
      const { tiers, _detectedAgents, _agentReviewDefaults } = buildModelTiersReadModel(diskConfig);
      const geminiBin = resolveGeminiBinary ? resolveGeminiBinary() : null;
      res.json({ ...tiers, _geminiCliBinaryStatus: !!geminiBin, _detectedAgents, _agentReviewDefaults });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  // Authoritative harness diagnostics. Both this Settings surface and queued
  // dispatch call src/agent-harness-runtime.js; the renderer never performs its
  // own executable or authentication detection.
  app.get('/api/settings/agent-harnesses', requireLocalhost, async (req, res) => {
    try {
      if (req.query?.refresh === '1') {
        clearHarnessProbeCache();
        invalidateCliDiscovery(null, 'harness-probe-refresh');
      }
      const credentialHints = {
        deepseek: (() => { try { return !!getSecret('deepseek_api_key'); } catch { return false; } })(),
      };
      const cfg = loadConfig();
      const configuredPaths = Object.fromEntries(
        Object.entries(cfg.settings?.agentHarnesses || {}).map(([id, entry]) => [id, entry?.executablePath])
      );
      const result = await inspectAllHarnesses({
        force: req.query?.refresh === '1',
        credentialHints,
        configuredPaths,
      });
      res.json(result);
    } catch (error) {
      log(`[agent-harnesses] settings probe failed: ${error?.message || error}`);
      res.status(500).json({ error: 'harness_probe_failed', message: 'Agent harness detection failed.' });
    }
  });

  app.post('/api/settings/agent-harnesses/:id/test', requireLocalhost, async (req, res) => {
    try {
      clearHarnessProbeCache();
      invalidateCliDiscovery(null, 'harness-test-requested');
      const provider = String(req.body?.provider || '').trim().toLowerCase() || null;
      const cfg = loadConfig();
      const configuredPath = cfg.settings?.agentHarnesses?.[req.params.id]?.executablePath;
      const result = await inspectHarness(req.params.id, {
        provider,
        force: true,
        configuredPath,
        credentialHints: {
          deepseek: (() => { try { return !!getSecret('deepseek_api_key'); } catch { return false; } })(),
        },
      });
      res.status(result.status === 'Error' ? 503 : 200).json(result);
    } catch (error) {
      res.status(500).json({ error: 'harness_test_failed', message: 'Harness test failed.' });
    }
  });

  /**
   * #7628 — the OpenCode Go model list, for the Model Tiers picker.
   *
   * Three facts, reported separately because they fail separately:
   *   installed    — the OpenCode CLI was found (the harness probe is the authority)
   *   credentialed — OpenCode holds an OpenCode Go subscription credential
   *   models       — the `opencode-go/*` entries OpenCode reports
   *
   * The list is read through cli-discovery's scan worker (`opencode models`,
   * cached and off the server thread, exactly like `agy models`); when that probe
   * cannot answer, runner-model-catalog.js reads the same catalogue from
   * OpenCode's own models.json through the reader #7612 already built. Nothing here
   * spawns a process on the server thread, and no credential VALUE is read — only
   * whether one exists.
   *
   * A provider whose CLI is missing is still reported (installed:false) rather than
   * 404'd: the picker keeps OpenCode Go visible and marks it Setup required, which is
   * the state the operator has to see to fix it.
   */
  app.get('/api/settings/opencode-go-models', requireLocalhost, async (req, res) => {
    try {
      const refresh = req.query?.refresh === '1';
      const cfg = loadConfig();
      const configuredPath = cfg.settings?.agentHarnesses?.opencode?.executablePath;
      const probe = await inspectHarness('opencode', {
        provider: OPENCODE_GO_PROVIDER_ID,
        force: refresh,
        configuredPath,
      });
      const installed = probe.status !== HARNESS_STATUSES.NOT_INSTALLED && probe.status !== HARNESS_STATUSES.ERROR;
      const credentialed = probe.status === HARNESS_STATUSES.READY;
      const common = {
        provider: OPENCODE_GO_PROVIDER_ID,
        installed,
        credentialed,
        status: probe.status || null,
        label: probe.label || 'OpenCode',
        harnessReason: probe.reason || null,
      };
      if (!installed) {
        return res.json({ ...common, models: [], source: 'not-installed', reason: probe.reason || 'opencode-not-installed' });
      }
      let stdout = null;
      try {
        if (refresh) invalidateCliDiscovery('opencodeModels', 'opencode-go-models-refresh');
        const found = await discoverCli('opencodeModels');
        if (found.state === CLI_DISCOVERY_STATE.AVAILABLE) stdout = found.stdout || null;
      } catch { /* the catalogue reader below is the fallback, not a second authority */ }
      const listed = openCodeGoModels({ stdout });
      res.json({ ...common, models: listed.models, source: listed.source, reason: listed.reason });
    } catch (error) {
      log(`[opencode-go] model list failed: ${error?.message || error}`);
      res.status(500).json({ error: 'opencode_go_models_failed', message: 'OpenCode Go model list could not be read.' });
    }
  });

  app.get('/api/settings/command-code-models', requireLocalhost, async (req, res) => {
    try {
      const refresh = req.query?.refresh === '1';
      const cfg = loadConfig();
      const configuredPath = cfg.settings?.agentHarnesses?.commandcode?.executablePath;
      const probe = await inspectHarness('commandcode', {
        provider: COMMAND_CODE_PROVIDER_ID,
        force: refresh,
        configuredPath,
      });
      const installed = probe.status !== HARNESS_STATUSES.NOT_INSTALLED && probe.status !== HARNESS_STATUSES.ERROR;
      const credentialed = probe.status === HARNESS_STATUSES.READY;
      const common = {
        provider: COMMAND_CODE_PROVIDER_ID,
        installed,
        credentialed,
        status: probe.status || null,
        label: probe.label || 'Command Code',
        harnessReason: probe.reason || null,
      };
      if (!installed) return res.json({ ...common, models: [], source: 'not-installed', reason: probe.reason || 'commandcode-not-installed' });
      let stdout = null;
      try {
        if (refresh) invalidateCliDiscovery('commandcodeModels', 'command-code-models-refresh');
        const found = await discoverCli('commandcodeModels');
        if (found.state === CLI_DISCOVERY_STATE.AVAILABLE) stdout = found.stdout || null;
      } catch { /* the response below preserves the probe status */ }
      const listed = commandCodeModels({ stdout });
      res.json({ ...common, models: listed.models, source: listed.source, reason: listed.reason || probe.reason || null });
    } catch (error) {
      log(`[commandcode] model list failed: ${error?.message || error}`);
      res.status(500).json({ error: 'command_code_models_failed', message: 'Command Code model list could not be read.' });
    }
  });

  app.post('/config/model-tiers', requireLocalhost, async (req, res) => {
    const updates = req.body || {};
    try {
      const { config: savedConfig } = await _updateConfigSafe((diskConfig) => {
        // Canonical-keys-only merge. The dashboard sends one tier at a time
        // (e.g. { medium: {...} }), so a full overwrite would wipe siblings.
        // A naive shallow merge let legacy keys like `high` persist forever
        // and silently route prompts to Opus/Sonnet (see #737 post-mortem —
        // a zombie `high` tier burned $60 before being caught). Strict
        // whitelist prevents resurrection regardless of what the client sends.
        // #8479 — `agentReview` is the reviewer card (its own model, never a
        // prompt's tier); work tiers also carry their Agent review switch.
        // #8480 — `brainstorm` is the brainstorm session's model (its own card).
        const CANONICAL = ['local', 'low', 'medium', 'high', 'ludicrous', 'coordinatorReview', AGENT_REVIEW_TIER_KEY, 'brainstorm'];
        const TIER_FIELDS = new Set(['provider', 'model', 'effort', 'ultracode', 'authMode', 'custom', 'customBaseUrl', 'host', 'fallbackModel', 'harness', 'harnessFallback',
          'agentReview', 'instructions', 'projectInstructions']);
        const badRequest = (message) => {
          const err = new Error(message);
          err.statusCode = 400;
          throw err;
        };
        if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
          badRequest('Model tier updates must be a JSON object.');
        }
        for (const [key, value] of Object.entries(updates)) {
          if (!CANONICAL.includes(key)) badRequest(`Unknown model tier key "${key}".`);
          if (!value || typeof value !== 'object' || Array.isArray(value)) {
            badRequest(`Model tier "${key}" must be an object.`);
          }
          for (const [field, fieldValue] of Object.entries(value)) {
            if (!TIER_FIELDS.has(field)) badRequest(`Unknown model tier field "${key}.${field}".`);
            const agentReviewError = validateAgentReviewTierField(key, field, fieldValue);
            if (agentReviewError) badRequest(agentReviewError);
            if (agentReviewError === null) continue;
            if (field === 'ultracode') {
              if (typeof fieldValue !== 'boolean') badRequest(`Model tier field "${key}.${field}" must be a boolean.`);
              continue;
            }
            const nullable = field === 'fallbackModel' || field === 'harnessFallback';
            if (fieldValue !== null && typeof fieldValue !== 'string') {
              badRequest(`Model tier field "${key}.${field}" must be a string${nullable ? ' or null' : ''}.`);
            }
            if (fieldValue === null && !nullable) {
              badRequest(`Model tier field "${key}.${field}" must be a string.`);
            }
          }
        }
        const current = _isPlainObject(diskConfig.modelTiers) ? diskConfig.modelTiers : {};
        // One-shot migration: coerce legacy high_ui/high_backend to high.
        const effectiveCurrent = { ...current };
        if (!effectiveCurrent.high && (effectiveCurrent.high_ui || effectiveCurrent.high_backend)) {
          effectiveCurrent.high = effectiveCurrent.high_ui || effectiveCurrent.high_backend;
        }
        const merged = {};
        for (const key of CANONICAL) {
          const existing = _isPlainObject(effectiveCurrent[key]) ? effectiveCurrent[key] : null;
          if (Object.prototype.hasOwnProperty.call(updates, key)) {
            merged[key] = correctModelTier({ ...(existing || {}), ...updates[key] }, { key, log });
          } else if (existing) {
            merged[key] = existing;
          }
        }
        _logModelTierChanges(effectiveCurrent, merged, req);
        diskConfig.modelTiers = merged;
        diskConfig.settings = diskConfig.settings || {};
        diskConfig.settings.modelTierSettingsVersion = USER_MODEL_TIER_SCHEMA_VERSION;
        diskConfig.settings.modelTierSettingsLastUpdated = new Date().toISOString();
      });
      config.modelTiers = savedConfig.modelTiers;
      config.settings = savedConfig.settings;
      broadcastDeployEvent({ type: 'model-tiers-changed' });
      broadcastDeployEvent({ type: 'queue-updated' });
      res.json({ ok: true, modelTiers: savedConfig.modelTiers });
    } catch (err) {
      if (err.statusCode === 400) {
        res.status(400).json({ error: err.message, message: err.message });
        return;
      }
      res.status(500).json(settingsError());
    }
  });

  app.get('/config/model-tier-profiles', requireLocalhost, (_req, res) => {
    try {
      res.json({ profiles: _modelProfileRows().map(_modelProfilePublicRow) });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  app.post('/config/model-tier-profiles', requireLocalhost, (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Profile name is required.' });
    if (name.length > 80) return res.status(400).json({ error: 'Profile name must be 80 characters or fewer.' });
    try {
      const configJson = JSON.stringify(_validateModelProfileConfig(req.body?.config));
      const db = getDb();
      const existing = db.prepare(`SELECT id FROM model_profiles WHERE lower(name) = lower(?)`).get(name);
      if (existing) {
        return res.status(409).json({ error: 'A profile with this name already exists. Please choose a different name.' });
      }
      const result = db.prepare(`
        INSERT INTO model_profiles (name, config, read_only)
        VALUES (?, ?, 0)
      `).run(name, configJson);
      const row = db.prepare(`
        SELECT id, name, config, created_at, read_only
        FROM model_profiles
        WHERE id = ?
      `).get(result.lastInsertRowid);
      res.json({ ok: true, profile: _modelProfilePublicRow(row), profiles: _modelProfileRows().map(_modelProfilePublicRow) });
    } catch (err) {
      res.status(400).json(settingsError());
    }
  });

  app.put('/config/model-tier-profiles/:id', requireLocalhost, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid profile id.' });
    try {
      const db = getDb();
      const existing = db.prepare(`SELECT id FROM model_profiles WHERE id = ?`).get(id);
      if (!existing) return res.status(404).json({ error: 'Profile not found.' });
      const configJson = JSON.stringify(_validateModelProfileConfig(req.body?.config));
      db.prepare(`UPDATE model_profiles SET config = ? WHERE id = ?`).run(configJson, id);
      const row = db.prepare(`
        SELECT id, name, config, created_at, read_only
        FROM model_profiles
        WHERE id = ?
      `).get(id);
      res.json({ ok: true, profile: _modelProfilePublicRow(row), profiles: _modelProfileRows().map(_modelProfilePublicRow) });
    } catch (err) {
      res.status(400).json(settingsError());
    }
  });

  app.post('/config/model-tier-profiles/:id/apply', requireLocalhost, (_req, res) => {
    const id = Number(_req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid profile id.' });
    try {
      const db = getDb();
      const applyProfile = db.transaction(() => {
        const row = db.prepare(`
          SELECT id, name, config, created_at, read_only
          FROM model_profiles
          WHERE id = ?
        `).get(id);
        if (!row) {
          const err = new Error('Profile not found.');
          err.statusCode = 404;
          throw err;
        }
        let parsed;
        try {
          parsed = JSON.parse(row.config);
        } catch {
          const err = new Error('Profile config is invalid. Current tier settings were not changed.');
          err.statusCode = 400;
          throw err;
        }
        const normalized = _validateModelProfileConfig(parsed);
        const diskConfig = loadConfig();
        const current = (diskConfig.modelTiers && typeof diskConfig.modelTiers === 'object') ? diskConfig.modelTiers : {};
        const applied = {};
        for (const [key, tier] of Object.entries(normalized)) {
          applied[key] = correctModelTier({ ...(current[key] || {}), ...tier }, { key, log });
        }
        diskConfig.modelTiers = { ...current, ...applied };
        _logModelTierChanges(current, diskConfig.modelTiers, _req);
        diskConfig.settings = diskConfig.settings || {};
        diskConfig.settings.activeProfile = row.name;
        diskConfig.settings.modelTierSettingsVersion = USER_MODEL_TIER_SCHEMA_VERSION;
        diskConfig.settings.modelTierSettingsLastUpdated = new Date().toISOString();
        saveConfig(diskConfig);
        config.modelTiers = diskConfig.modelTiers;
        config.settings = diskConfig.settings;
        return { row, normalized: applied, settings: diskConfig.settings };
      });
      const result = applyProfile();
      broadcastDeployEvent({ type: 'model-tiers-changed' });
      broadcastDeployEvent({ type: 'queue-updated' });
      res.json({ ok: true, profile: _modelProfilePublicRow(result.row), modelTiers: result.normalized, settings: result.settings });
    } catch (err) {
      res.status(err.statusCode || 500).json(settingsError());
    }
  });

  app.delete('/config/model-tier-profiles/:id', requireLocalhost, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid profile id.' });
    try {
      const db = getDb();
      const row = db.prepare(`SELECT id FROM model_profiles WHERE id = ?`).get(id);
      if (!row) return res.status(404).json({ error: 'Profile not found.' });
      db.prepare(`DELETE FROM model_profiles WHERE id = ?`).run(id);
      res.json({ ok: true, profiles: _modelProfileRows().map(_modelProfilePublicRow) });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });


  // ── Region R5: lines 17008-17051 of pre-extraction server.js (/config/layout + /config/project-order) ──
  app.get('/config/layout', (_req, res) => {
    try {
      const diskConfig = loadConfig();
      // #5058 — return windowSessions (multi-project tabs, additive) alongside
      // the legacy windowLayout. Null when not yet written; the client
      // synthesizes it from windowLayout via migrateToWindowSessions().
      res.json({
        windowLayout: diskConfig.windowLayout || null,
        windowSessions: diskConfig.windowSessions || null,
      });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  app.post('/config/layout', requireLocalhost, async (req, res) => {
    const { windowLayout, windowSessions, allowEmpty } = req.body || {};
    if (!windowLayout) return res.status(400).json({ error: '"windowLayout" field is required.' });
    try {
      const diskConfig = loadConfig();
      // Persistence safety guard (audit: window-restore-system). Refuse to
      // overwrite an existing non-empty window layout with an empty array
      // unless the client explicitly authorized it. The legitimate
      // "user closed every window" case passes allowEmpty:true; without
      // that flag an empty write is treated as accidental data loss.
      const existingWindows = diskConfig.windowLayout?.windows;
      const incomingWindows = windowLayout.windows;
      const existingNonEmpty = Array.isArray(existingWindows) && existingWindows.length > 0;
      const incomingEmpty = !Array.isArray(incomingWindows) || incomingWindows.length === 0;
      if (existingNonEmpty && incomingEmpty && !allowEmpty) {
        console.warn('[config/layout] refused empty-overwrite of non-empty window layout (no allowEmpty flag)');
        return res.status(409).json({
          error: 'Refusing to overwrite a non-empty window layout with an empty layout without the allowEmpty flag.',
          skipped: true,
        });
      }
      diskConfig.windowLayout = windowLayout;
      // #5058 — persist windowSessions additively (multi-project tabs, audit §9).
      // Mirror the empty-overwrite guard: never replace a stored non-empty
      // session record with an empty/absent one produced by a transient empty
      // startup, unless the caller explicitly authorized the empty write.
      if (Array.isArray(windowSessions)) {
        const existingSessions = diskConfig.windowSessions;
        const existingSessionsNonEmpty = Array.isArray(existingSessions) && existingSessions.length > 0;
        if (windowSessions.length === 0 && existingSessionsNonEmpty && !allowEmpty) {
          console.warn('[config/layout] preserved non-empty windowSessions against empty overwrite (no allowEmpty flag)');
        } else {
          diskConfig.windowSessions = windowSessions;
        }
      }
      await _saveConfigSafe(diskConfig);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  // ── GET/POST /config/project-order — persist sidebar project ordering ──
  app.get('/config/project-order', (_req, res) => {
    try {
      const diskConfig = loadConfig();
      res.json(diskConfig.projectOrder || []);
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  app.post('/config/project-order', requireLocalhost, async (req, res) => {
    const order = req.body;
    if (!Array.isArray(order)) return res.status(400).json({ error: 'Body must be an array of project slugs.' });
    try {
      const diskConfig = loadConfig();
      diskConfig.projectOrder = order;
      await _saveConfigSafe(diskConfig);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  // ── Project Groups API endpoints (── #2912) ──
  app.get('/api/project-groups', requireLocalhost, (_req, res) => {
    try {
      const diskConfig = loadConfig();
      res.json({
        groups: diskConfig.projectGroups || [],
        colors: _normalizeProjectGroupColors(diskConfig.projectGroupColors),
      });
    } catch (err) { res.status(500).json(settingsError()); }
  });

  app.post('/api/project-groups', requireLocalhost, express.json(), async (req, res) => {
    const { name } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim())
      return res.status(400).json({ error: 'Group name is required.' });
    const trimmed = name.trim();
    try {
      const { config: diskConfig } = await _updateConfigSafe((nextConfig) => {
        const groups = nextConfig.projectGroups || [];
        if (groups.some(g => g.toLowerCase() === trimmed.toLowerCase())) {
          const err = new Error(`A group named "${trimmed}" already exists.`);
          err.statusCode = 409;
          throw err;
        }
        nextConfig.projectGroups = [...groups, trimmed];
        nextConfig.projectGroupColors = _normalizeProjectGroupColors(nextConfig.projectGroupColors);
      });
      config.projectGroups = diskConfig.projectGroups;
      config.projectGroupColors = _normalizeProjectGroupColors(diskConfig.projectGroupColors);
      broadcastDeployEvent({ type: 'project-groups-updated' });
      res.json({ ok: true, groups: diskConfig.projectGroups, colors: config.projectGroupColors });
    } catch (err) { res.status(err.statusCode || 500).json(settingsError()); }
  });

  app.patch('/api/project-groups/:name', requireLocalhost, express.json(), async (req, res) => {
    const groupName = decodeURIComponent(req.params.name);
    const { name, color } = req.body || {};
    const wantsRename = Object.prototype.hasOwnProperty.call(req.body || {}, 'name');
    const wantsColor = Object.prototype.hasOwnProperty.call(req.body || {}, 'color');
    const newName = wantsRename && typeof name === 'string' ? name.trim() : null;
    const normalizedColor = wantsColor ? _normalizeHexColor(color) : undefined;
    if (wantsRename && !newName) return res.status(400).json({ error: 'Group name is required.' });
    if (wantsColor && normalizedColor === undefined) return res.status(400).json({ error: 'Color must be a valid #RRGGBB value.' });
    try {
      const { config: diskConfig } = await _updateConfigSafe((nextConfig) => {
        const groups = nextConfig.projectGroups || [];
        const index = groups.findIndex(g => g === groupName);
        if (index === -1) {
          const err = new Error(`Group "${groupName}" not found.`);
          err.statusCode = 404;
          throw err;
        }
        const colors = _normalizeProjectGroupColors(nextConfig.projectGroupColors);
        if (wantsRename && newName !== groupName) {
          if (groups.some(g => g.toLowerCase() === newName.toLowerCase())) {
            const err = new Error(`A group named "${newName}" already exists.`);
            err.statusCode = 409;
            throw err;
          }
          groups[index] = newName;
          for (const slug of Object.keys(nextConfig.projects || {})) {
            if (nextConfig.projects[slug].group === groupName) nextConfig.projects[slug].group = newName;
          }
          if (Object.prototype.hasOwnProperty.call(colors, groupName)) {
            colors[newName] = colors[groupName];
            delete colors[groupName];
          }
        }
        const targetName = wantsRename ? newName : groupName;
        if (wantsColor) {
          if (normalizedColor === null) delete colors[targetName];
          else colors[targetName] = normalizedColor;
        }
        nextConfig.projectGroups = groups;
        nextConfig.projectGroupColors = colors;
      });
      config.projectGroups = diskConfig.projectGroups || [];
      config.projectGroupColors = _normalizeProjectGroupColors(diskConfig.projectGroupColors);
      for (const [slug, project] of Object.entries(diskConfig.projects || {})) {
        if (config.projects[slug]) config.projects[slug].group = project.group;
      }
      broadcastDeployEvent({ type: 'project-groups-updated' });
      res.json({ ok: true, groups: config.projectGroups, colors: config.projectGroupColors });
    } catch (err) { res.status(err.statusCode || 500).json(settingsError()); }
  });

  app.delete('/api/project-groups/:name', requireLocalhost, async (req, res) => {
    const groupName = decodeURIComponent(req.params.name);
    if (_projectGroupMutationInFlight || _projectGroupAssignmentInFlight) {
      return res.status(409).json({ error: 'A project group change is already in progress. Try again in a moment.' });
    }
    _projectGroupMutationInFlight = true;
    try {
      const { config: diskConfig } = await _updateConfigSafe((nextConfig) => {
        const groups = nextConfig.projectGroups || [];
        if (!groups.some(g => g === groupName)) {
          const err = new Error(`Group "${groupName}" not found.`);
          err.statusCode = 404;
          throw err;
        }
        const colors = _normalizeProjectGroupColors(nextConfig.projectGroupColors);
        nextConfig.projectGroups = groups.filter(g => g !== groupName);
        delete colors[groupName];
        nextConfig.projectGroupColors = colors;
        for (const slug of Object.keys(nextConfig.projects || {})) {
          if (nextConfig.projects[slug].group === groupName) delete nextConfig.projects[slug].group;
        }
      });
      config.projectGroups = diskConfig.projectGroups;
      config.projectGroupColors = _normalizeProjectGroupColors(diskConfig.projectGroupColors);
      for (const slug of Object.keys(config.projects || {})) {
        if (config.projects[slug].group === groupName) delete config.projects[slug].group;
      }
      broadcastDeployEvent({ type: 'project-groups-updated' });
      res.json({ ok: true, groups: diskConfig.projectGroups, colors: config.projectGroupColors });
    } catch (err) { res.status(err.statusCode || 500).json(settingsError()); }
    finally { _projectGroupMutationInFlight = false; }
  });


  // ── Region R6: lines 17104-17151 of pre-extraction server.js (/config/sub-tab-colors + /config/pd-tab-configs) ──
  // ── GET/POST /config/sub-tab-colors — persist sub-tab color coding ──
  app.get('/config/sub-tab-colors', (_req, res) => {
    try {
      const diskConfig = loadConfig();
      res.json({ subTabColors: diskConfig.subTabColors || {} });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  app.post('/config/sub-tab-colors', requireLocalhost, async (req, res) => {
    const { subTabColors } = req.body || {};
    if (!subTabColors || typeof subTabColors !== 'object') return res.status(400).json({ error: '"subTabColors" field is required.' });
    try {
      const diskConfig = loadConfig();
      diskConfig.subTabColors = subTabColors;
      await _saveConfigSafe(diskConfig);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  // ── GET/POST /config/pd-tab-configs — persist per-project tab order & closed tabs ──
  app.get('/config/pd-tab-configs', (_req, res) => {
    try {
      const diskConfig = loadConfig();
      res.json(diskConfig.pdTabConfigs || {});
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  app.post('/config/pd-tab-configs', requireLocalhost, async (req, res) => {
    const { slug, config: tabCfg } = req.body || {};
    if (!slug || !tabCfg || typeof tabCfg !== 'object') {
      return res.status(400).json({ error: '"slug" and "config" fields are required.' });
    }
    try {
      const diskConfig = loadConfig();
      if (!diskConfig.pdTabConfigs) diskConfig.pdTabConfigs = {};
      diskConfig.pdTabConfigs[slug] = tabCfg;
      await _saveConfigSafe(diskConfig);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });


  // ── Region R7: lines 17153-17305 of pre-extraction server.js (/config/reload + progress + project-field + project DELETE + project init-path) ──
  // ── POST /config/reload — re-read config.json from disk into memory ──
  app.post('/config/reload', requireLocalhost, async (_req, res) => {
    try {
      const fresh = _lc();
      for (const [project, entry] of Object.entries(fresh.projects || {})) {
        if (entry?.path && entry.path !== config.projects?.[project]?.path) {
          await refreshProjectPublicationPath(project, entry.path);
        }
      }
      applyLiveConfigFromDisk(fresh);
      res.json({ ok: true, projects: Object.keys(config.projects).length });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  // ── POST /config/progress/:project — update project progress from roadmap panel ──
  app.post('/config/progress/:project', async (req, res) => {
    const slug = req.params.project;
    const project = config.projects[slug];
    if (!project) return res.status(404).json({ error: `Project "${slug}" not found.` });
    const { progress } = req.body || {};
    if (typeof progress !== 'number' || progress < 0 || progress > 100) {
      return res.status(400).json({ error: 'progress must be a number 0–100' });
    }
    config.projects[slug].progress = progress;
    try {
      const diskConfig = loadConfig();
      if (diskConfig.projects[slug]) { diskConfig.projects[slug].progress = progress; await _saveConfigSafe(diskConfig); }
      res.json({ ok: true });
    } catch (err) { res.status(500).json(settingsError()); }
  });

  // ── PUT /config/project-field/:project — set a single field on a project entry ──
  app.put('/config/project-field/:project', async (req, res) => {
    const slug = req.params.project;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project "${slug}" not found.` });
    const { field, value } = req.body || {};
    if (!field || typeof field !== 'string') return res.status(400).json({ error: 'field is required' });
    if (field === 'handoffDefaultMode' && !HANDOFF_DEFAULT_MODES.includes(value)) {
      return res.status(400).json({ error: 'handoffDefaultMode must be "inherit" or "override".' });
    }
    if (field === 'handoffDefaultMode' && value === 'override') {
      try {
        const diskProject = loadConfig().projects?.[slug] || config.projects[slug];
        _materializeHandoffDefaultOverride(diskProject, slug);
      } catch (err) {
        return res.status(500).json(settingsError());
      }
    }
    if (field === 'group' && _projectGroupMutationInFlight) {
      return res.status(409).json({ error: 'A project group is being deleted. Group changes are temporarily blocked.' });
    }
    if (field === 'group') _projectGroupAssignmentInFlight = true;
    const normalizedValue = field === 'memtraceRepoId'
      ? (typeof value === 'string' && value.trim() ? value.trim() : null)
      : value;
    if (normalizedValue === null || normalizedValue === undefined || normalizedValue === '') {
      delete config.projects[slug][field];
    } else {
      config.projects[slug][field] = normalizedValue;
    }
    try {
      const diskConfig = _lc();
      if (diskConfig.projects[slug]) {
        if (normalizedValue === null || normalizedValue === undefined || normalizedValue === '') delete diskConfig.projects[slug][field];
        else diskConfig.projects[slug][field] = normalizedValue;
        await _sc(diskConfig);
      }
      if (field === 'path' && normalizedValue) {
        await refreshProjectPublicationPath(slug, normalizedValue);
      }
      broadcastDeployEvent({ type: 'config-updated', project: slug, field });
      res.json({ ok: true });
    } catch (err) { res.status(500).json(settingsError()); }
    finally { if (field === 'group') _projectGroupAssignmentInFlight = false; }
  });

  app.post('/config/project/:slug/rename', requireLocalhost, express.json(), async (req, res) => {
    const oldSlug = String(req.params.slug || '').trim();
    const newSlug = req.body?.slug ?? req.body?.new_slug;
    try {
      const { config: diskConfig, result } = await _updateConfigSafe(latest => {
        const key = projectLedgerKey(latest, oldSlug);
        const previous = latest.projects[key]?.currentSlug || key;
        const renamed = renameProjectRecord(latest, oldSlug, newSlug, { displayName: req.body?.display_name });
        return { key, previous, renamed };
      });
      const { key, previous, renamed } = result;
      config.projectSlugAliases = diskConfig.projectSlugAliases;
      const live = config.projects[key] ||= { ...renamed };
      Object.assign(live, { id: renamed.id, display_name: renamed.display_name, currentSlug: renamed.currentSlug });
      const slug = renamed.currentSlug || key;
      try {
        broadcastDeployEvent?.({ type: 'config-updated', project: slug, previousProject: previous, field: slug === previous ? 'display_name' : 'slug' });
      } catch (error) { console.error('Could not broadcast saved project rename:', error); }
      return res.json({ ok: true, project: slug, display_name: renamed.display_name, project_id: renamed.id, settings: renamed.settings || {} });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : 'Could not save the project rename.' });
    }
  });

  app.post('/config/project/:slug/clone', requireLocalhost, express.json(), async (req, res) => {
    const sourceSlug = String(req.params.slug || '').trim();
    const targetSlug = String(req.body?.slug || req.body?.new_slug || '').trim().toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(targetSlug)) {
      return res.status(400).json({ error: 'new slug must be lowercase alphanumeric with optional internal hyphens.' });
    }
    try {
      const diskConfig = _lc();
      const clone = cloneProjectRecord(diskConfig, sourceSlug, targetSlug, {
        displayName: req.body?.display_name,
        path: req.body?.path,
      });
      await _sc(diskConfig);
      applyLiveConfigFromDisk(diskConfig);
      broadcastDeployEvent?.({ type: 'config-updated', project: targetSlug, field: 'clone' });
      return res.status(201).json({ ok: true, project: targetSlug, project_id: clone.id, knowledge: 'empty' });
    } catch (err) {
      return res.status(err.message?.includes('already exists') ? 409 : 400).json({ error: err.message || 'Project clone failed.' });
    }
  });

  // ── DELETE /config/project/:project — remove a project from Orbit (keeps files on disk) ──
  app.delete('/config/project/:project', requireLocalhost, async (req, res) => {
    const slug = req.params.project;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project "${slug}" not found.` });
    retireProjectId(config, config.projects[slug]?.id);
    delete config.projects[slug];
    conflictState.delete(slug);
    try {
      const diskConfig = loadConfig();
      let diskChanged = false;
      if (diskConfig.projects[slug]) {
        retireProjectId(diskConfig, diskConfig.projects[slug].id);
        delete diskConfig.projects[slug];
        diskChanged = true;
        // Also clean up projectOrder references
        if (Array.isArray(diskConfig.projectOrder)) {
          diskConfig.projectOrder = diskConfig.projectOrder.filter(s => s !== slug);
        }
      }
      if (Array.isArray(diskConfig.windowLayout?.windows)) {
        const beforeCount = diskConfig.windowLayout.windows.length;
        diskConfig.windowLayout.windows = diskConfig.windowLayout.windows.filter(win =>
          !Array.isArray(win.tabs) || !win.tabs.some(tab => tab?.type === 'project-detail' && tab.project === slug)
        );
        if (diskConfig.windowLayout.windows.length !== beforeCount) {
          diskChanged = true;
          if (diskConfig.windowLayout.activeWindowId && !diskConfig.windowLayout.windows.some(win => win.id === diskConfig.windowLayout.activeWindowId)) {
            diskConfig.windowLayout.activeWindowId = diskConfig.windowLayout.windows[0]?.id || null;
          }
        }
      }
      if (diskConfig.pdTabConfigs?.[slug]) {
        delete diskConfig.pdTabConfigs[slug];
        diskChanged = true;
      }
      if (diskChanged) await _saveConfigSafe(diskConfig);
      // Clean up in-memory projectOrder too
      if (Array.isArray(config.projectOrder)) {
        config.projectOrder = config.projectOrder.filter(s => s !== slug);
      }
      app.locals?.statusProjection?.bump('project-removed');
      res.json({ ok: true });
    } catch (err) { res.status(500).json(settingsError()); }
  });

  // ── POST /config/project/:slug/init-path — update path + create missing Orbit files ──
  app.post('/config/project/:slug/init-path', requireLocalhost, async (req, res) => {
    const { slug } = req.params;
    const { path: newPath } = req.body || {};
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });
    if (!newPath || typeof newPath !== 'string') return res.status(400).json({ error: 'path is required' });
    try {
      if (!existsSync(newPath)) return res.status(400).json({ error: 'Directory does not exist' });
      // Update in-memory and disk config
      config.projects[slug].path = newPath;
      const diskConfig = _lc();
      if (diskConfig.projects[slug]) {
        diskConfig.projects[slug].path = newPath;
        await _sc(diskConfig);
      }
      await refreshProjectPublicationPath(slug, newPath);
      const projectName = config.projects[slug].display_name || slug;
      const projectSlug = slug;
      const scaffoldResult = await scaffoldProject(newPath, projectName, projectSlug, { mode: 'repair' });
      const referenceDocPath = `context/${projectSlug}-reference.md`;
      res.json({
        ok: true,
        path: newPath,
        referenceDoc: scaffoldResult.filesWritten.includes(referenceDocPath) ? referenceDocPath : null,
      });
    } catch (err) { res.status(500).json(settingsError()); }
  });

  // GET /api/new-project/scaffold-preview?name=X&slug=Y
  // Returns rendered content for all standard scaffold files so the wizard can preview them.
  app.get('/api/new-project/scaffold-preview', requireLocalhost, (req, res) => {
    const name = typeof req.query.name === 'string' ? req.query.name.trim() : '';
    const slug = typeof req.query.slug === 'string' ? req.query.slug.trim() : '';
    const projectPath = typeof req.query.path === 'string' ? req.query.path.trim() : '';
    if (!name || !slug) {
      return res.status(400).json({ error: 'name and slug are required' });
    }
    try {
      const rawSelection = req.query.selectedFiles;
      const selectedFiles = rawSelection === undefined
        ? undefined
        : (Array.isArray(rawSelection) ? rawSelection : [rawSelection]);
      const plan = buildProjectScaffoldPlan({ projectName: name, projectSlug: slug, projectPath, selectedFiles });
      res.json(plan);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/new-project/default-path', requireLocalhost, (req, res) => {
    try {
      const diskConfig = loadConfig();
      const root = resolveCanonicalProjectsRoot(diskConfig);
      const slug = typeof req.query.slug === 'string' ? req.query.slug.trim() : '';
      const name = typeof req.query.name === 'string' ? req.query.name.trim() : '';
      const folder = slug || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'new-project';
      res.json({ ok: true, projectsRoot: root, path: join(root, folder) });
    } catch (err) {
      res.status(500).json(settingsError({ ok: false }));
    }
  });

  app.post(['/api/projects', '/projects/create'], requireLocalhost, express.json(), async (req, res) => {
    const {
      projectName,
      slug,
      localPath,
      selectedFiles,
      scaffoldFiles,
      createFolder = false,
      type = 'other',
      stack = '',
      role = PROJECT_ROLE_OWNED,
      colorOverride = null,
    } = req.body || {};

    const cleanName = typeof projectName === 'string' ? projectName.trim() : '';
    const cleanSlug = typeof slug === 'string' ? slug.trim() : '';
    const requestedProjectDir = typeof localPath === 'string' ? localPath.trim() : '';
    const requestedRole = normalizeProjectRole(role);
    if (!cleanName || !cleanSlug) {
      return res.status(400).json({ ok: false, error: 'projectName and slug are required.' });
    }
    if (!requestedRole) {
      return res.status(400).json({ ok: false, error: 'role must be "owned" or "build-only".' });
    }
    try {
      const projectsRoot = resolveCanonicalProjectsRoot(loadConfig());
      const projectDir = requestedProjectDir ? resolve(requestedProjectDir) : join(projectsRoot, cleanSlug);
      if (requestedRole !== 'build-only') {
        const capability = await getGitCapability({ directory: projectDir });
        if (!capability.ready) return res.status(409).json({ ok: false, error: capability.message,
          setup: { setupReady: false, capability, failureStage: capability.cause, message: capability.message }, slug: cleanSlug });
      }
      if (!requestedProjectDir && !projectPathIsInsideProjectsRoot(projectDir, projectsRoot)) {
        return res.status(400).json({ ok: false, error: 'Default project path resolved outside the configured projects root.' });
      }
      if (createFolder || !existsSync(projectDir)) mkdirSync(projectDir, { recursive: true });
      if (!existsSync(projectDir)) return res.status(400).json({ ok: false, error: 'Project directory does not exist.' });

      // Legacy renderers sent { path, content } objects. Accept only their paths;
      // content is always rendered from the canonical manifest on this side.
      const requestedFiles = selectedFiles ?? (Array.isArray(scaffoldFiles)
        ? scaffoldFiles.map((file) => file?.path)
        : undefined);
      const scaffoldResult = requestedRole === 'build-only'
        ? { selectedFiles: [], filesWritten: [] }
        : writeProjectScaffold(projectDir, cleanName, cleanSlug, {
            selectedFiles: requestedFiles,
          });
      const referencePath = `context/${cleanSlug}-reference.md`;
      const referenceDoc = scaffoldResult.selectedFiles.includes(referencePath) ? referencePath : null;

      const registration = registerProject({
        slug: cleanSlug,
        path: projectDir,
        displayName: cleanName,
        contextDir: 'context',
        completionLog: 'COMPLETION_LOG.md',
        status: 'active',
        progress: 0,
        handoffDefaultMode: 'inherit',
        type,
        stack,
        color: typeof colorOverride?.hex === 'string' ? colorOverride.hex : undefined,
        role: requestedRole,
        source: PROJECT_REGISTRATION_SOURCES.NEW_LOCAL_IMPORT,
      }, {
        // Register first so the MCP writers can resolve the durable project
        // identity, but run every Orbit-owned writer before registration's
        // asynchronous Git finalizer can create its first commit.
        beforeFinalize: async () => {
          const latestConfig = loadConfig();
          const project = latestConfig.projects?.[cleanSlug] || null;
          if (requestedRole !== 'build-only' && typeof ensureAgentsMd === 'function') {
            ensureAgentsMd(projectDir, project, cleanSlug);
          }
          if (requestedRole !== 'build-only') {
            const bootstrapResults = await ensureProjectOrbitMcpAccess(cleanSlug);
            const failedBootstrap = bootstrapResults.find((result) => result?.ok !== true);
            if (failedBootstrap) {
              throw new Error(`Orbit MCP setup failed for ${failedBootstrap.provider || 'a provider'}: ${failedBootstrap.reason || 'configuration could not be written'}.`);
            }
          }
          return { requiredInitialCommitPaths: ORBIT_INITIAL_COMMIT_REQUIRED_PATHS };
        },
      });
      const diskConfig = loadConfig();
      config.projects = diskConfig.projects;
      try {
        const milestone = mutateConfig((latest) => {
          if (!latest.settings) latest.settings = {};
          if (!latest.settings.onboardingMilestones) latest.settings.onboardingMilestones = {};
          if (latest.settings.onboardingMilestones.firstProjectImported) return false;
          latest.settings.onboardingMilestones.firstProjectImported = true;
          return true;
        });
        if (milestone.result) {
          config.settings = milestone.config.settings;
          log(`[onboarding] Milestone firstProjectImported = true (fired by /api/projects for ${cleanSlug})`);
          broadcastDeployEvent({ type: 'onboarding-milestone', key: 'firstProjectImported', value: true });
        }
      } catch (mileErr) {
        log(`[onboarding] firstProjectImported milestone fire failed: ${mileErr.message} (non-fatal)`);
      }
      const registrationSettlement = await registration.settlement;
      const setup = registrationSettlement?.result;
      if (registrationSettlement?.status !== 'succeeded' || !setup?.setupReady) {
        return res.status(409).json({
          ok: false,
          error: setup?.message || `Project setup needs attention. ${registrationSettlement?.error || 'Orbit could not create the initial Git commit.'}`,
          setup: setup || null,
          slug: cleanSlug,
          projectDir,
        });
      }
      // #8560 — import the folder's existing git history into Orbit's record
      // in the background (read-only on the repo; never touches prompt numbers).
      let historyImport = null;
      if (requestedRole !== 'build-only') {
        try {
          historyImport = startGitHistoryImport({ db: getDb(), config: loadConfig(), project: cleanSlug, log }).status;
        } catch (historyError) {
          log(`[git-history-import] ${cleanSlug} could not start: ${historyError.message} (non-fatal)`);
        }
      }
      res.json({ ok: true, setupPending: true, slug: cleanSlug, projectDir, referenceDoc, filesWritten: scaffoldResult.filesWritten, registrationId: registration.registrationId, historyImport });
    } catch (err) {
      log(`[config] Project creation failed for ${cleanSlug || '(missing slug)'}: ${err.message}`);
      if (/scaffold file (?:selection|path)/i.test(err.message)) {
        return res.status(400).json({ ok: false, error: err.message });
      }
      res.status(500).json(settingsError({ ok: false }));
    }
  });

  app.get('/api/projects/:slug/git-setup', requireLocalhost, async (req, res) => {
    try { res.json(await getProjectGitSetupStatus(req.params.slug)); }
    catch (error) { res.status(404).json({ error: error.message }); }
  });

  app.post('/api/projects/:slug/git-setup', requireLocalhost, express.json(), async (req, res) => {
    const project = loadConfig().projects?.[req.params.slug];
    if (!project?.path) return res.status(404).json({ error: 'Project not found.' });
    try {
      if (req.body?.identity) await configureUserGitIdentity(project.path, req.body.identity);
      const setup = await retryProjectGitSetup(req.params.slug);
      config.projects = loadConfig().projects;
      res.json(setup);
    } catch (error) { res.status(400).json({ error: error.message }); }
  });

  app.get('/api/projects/:slug/remote-backup', requireLocalhost, async (req, res) => {
    try {
      const snapshot = await getRemoteBackupSnapshot(req.params.slug);
      res.json({ ok: true, remoteBackup: snapshot });
    } catch (error) {
      const status = error?.code === 'PROJECT_NOT_FOUND' ? 404 : 500;
      res.status(status).json({
        ok: false,
        error: status === 404 ? 'project_not_found' : 'remote_backup_unavailable',
      });
    }
  });

  app.post(
    '/api/projects/:slug/remote-backup',
    requireLocalhost,
    express.json(),
    async (req, res) => {
      const action = String(req.body?.action || '').trim();
      try {
        if (action === 'decline') {
          const remoteBackup = declineRemoteBackup(req.params.slug);
          return res.json({ ok: true, remoteBackup });
        }
        if (action !== 'create' && action !== 'retry') {
          return res.status(400).json({ ok: false, error: 'invalid_remote_backup_action' });
        }
        const remoteBackup = await requestRemoteBackup(req.params.slug, {
          requestedName: req.body?.requestedName,
        });
        return res.status(202).json({ ok: true, remoteBackup });
      } catch (error) {
        const code = String(error?.code || '').toLowerCase();
        const status = error?.code === 'PROJECT_NOT_FOUND'
          ? 404
          : ['INVALID_REPO_NAME', 'REPOSITORY_UNAVAILABLE', 'GIT_REMOTE_PRESENT', 'LARGE_FILE', 'LFS_UNAVAILABLE']
            .includes(error?.code)
            ? 422
            : error?.code === 'AUTH_FAILED'
              ? 401
              : 500;
        return res.status(status).json({
          ok: false,
          error: code || 'remote_backup_unavailable',
        });
      }
    },
  );


  // ── Region R8: lines 17307-17384 of pre-extraction server.js (/api/projects/:slug/regenerate-agent-files + /projects/:slug/settings) ──
  // ── POST /api/projects/:slug/regenerate-agent-files ──
  app.post('/api/projects/:slug/regenerate-agent-files', requireLocalhost, (req, res) => {
    const { slug } = req.params;
    syncProjectsFromDisk();
    const project = config.projects[slug];
    if (!project) return res.status(404).json({ error: `Project '${slug}' not found.` });
    if (!project.path) return res.status(400).json({ error: `Project '${slug}' has no path configured.` });

    try {
      if (typeof ensureAgentsMd !== 'function') throw new Error('Project rule-file generator is unavailable.');
      const result = ensureAgentsMd(project.path, project, slug);
      const regenerated = (result.changedPaths || []).map(filePath => basename(filePath));
      for (const name of regenerated) log(`[config] Regenerated ${name} for ${slug}`);
      // #6850: custom and blocked files are reported, never silently rewritten,
      // so the UI can tell "converged" apart from "left alone on purpose".
      const preserved = (result.preservedPaths || []).map(filePath => basename(filePath));
      const blocked = (result.blockedPaths || []).map(filePath => basename(filePath));
      for (const name of preserved) log(`[config] Preserved custom ${name} for ${slug} (not overwritten)`);
      res.json({
        ok: true,
        regenerated,
        unchanged: (result.unchangedPaths || []).map(filePath => basename(filePath)),
        preserved,
        blocked,
        contractVersion: result.contractVersion,
        overall: result.overall,
        actions: result.actions || [],
        backupDir: result.backupDir || null,
      });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  // #8560 — import an ordinary repo's git history into Orbit's own record.
  // GET reports the plain status; POST starts (or joins) a background import.
  // Both are local writes to Orbit's database only; the repo is only read.
  app.get('/api/projects/:slug/git-history-import', requireLocalhost, (req, res) => {
    const slug = String(req.params.slug || '').toLowerCase();
    if (!loadConfig().projects?.[slug]) return res.status(404).json({ ok: false, error: `Project '${slug}' not found.` });
    try { return res.json({ ok: true, ...getGitHistoryImportStatus(getDb(), slug) }); }
    catch (error) { return res.status(500).json({ ok: false, error: error.message }); }
  });

  app.post('/api/projects/:slug/git-history-import', requireLocalhost, express.json(), (req, res) => {
    const slug = String(req.params.slug || '').toLowerCase();
    const diskConfig = loadConfig();
    if (!diskConfig.projects?.[slug]) return res.status(404).json({ ok: false, error: `Project '${slug}' not found.` });
    try {
      const started = startGitHistoryImport({
        db: getDb(),
        config: diskConfig,
        project: slug,
        maxCommits: req.body?.maxCommits,
        sinceDays: req.body?.sinceDays,
        log,
      });
      return res.status(202).json({ ok: true, started: started.started, alreadyRunning: started.alreadyRunning, ...started.status });
    } catch (error) {
      return res.status(400).json({ ok: false, error: error.message });
    }
  });

  app.post('/api/projects/:slug/git-bootstrap', requireLocalhost, express.json(), async (req, res) => {
    const { slug } = req.params;
    const controller = new AbortController();
    const abortIfDisconnected = () => {
      if (!res.writableEnded) controller.abort();
    };
    req.once('aborted', abortIfDisconnected);
    res.once('close', abortIfDisconnected);
    try {
      const diskConfig = loadConfig();
      if (!diskConfig.projects?.[slug]) {
        return res.status(404).json({ outcome: 'error', error: `Project '${slug}' not found.` });
      }
      const result = await bootstrapProjectFromGit({
        db: getDb(),
        config: diskConfig,
        project: slug,
        dryRun: req.body?.dryRun === true,
        dryRunToken: req.body?.dryRunToken || null,
        requesterIdentity: 'desktop-settings',
        saveConfig,
        signal: controller.signal,
      });
      if (controller.signal.aborted || res.destroyed) return;
      if (result.counter_update === 'raised' && config.projects?.[slug]) {
        config.projects[slug].nextPromptNumber = diskConfig.projects[slug].nextPromptNumber;
      }
      const status = result.outcome === 'too_large'
        ? 413
        : result.outcome === 'error' || result.outcome === 'integrity_error' ? 400 : 200;
      return res.status(status).json(result);
    } catch (error) {
      if (controller.signal.aborted || res.destroyed) return;
      return res.status(400).json({ outcome: 'error', error: error.message });
    } finally {
      req.removeListener('aborted', abortIfDisconnected);
      res.removeListener('close', abortIfDisconnected);
    }
  });

  // ── Per-project settings ──────────────────────────────────────────────────
  app.post('/projects/:slug/settings', async (req, res) => {
    if (containsDispatchPolicyEnable(req.body)) return res.status(403).json({ ok: false, code: 'dispatch_auto_approval_human_authorization_required', error: 'Use native desktop confirmation to enable automatic dispatch.' });
    const { slug } = req.params;
    const { autoExecute, handoffDefaultMode, role, settings } = req.body || {};

    if (handoffDefaultMode !== undefined && !HANDOFF_DEFAULT_MODES.includes(handoffDefaultMode)) {
      return res.status(400).json({ ok: false, error: 'handoffDefaultMode must be "inherit" or "override".' });
    }
    const requestedRole = role === undefined ? undefined : normalizeProjectRole(role);
    if (role !== undefined && !requestedRole) {
      return res.status(400).json({ ok: false, error: 'role must be "owned" or "build-only".' });
    }
    if (settings && typeof settings === 'object' && !Array.isArray(settings)) {
      for (const [key, value] of Object.entries(settings)) {
        if (key === 'findings.homeNode') {
          return res.status(400).json({ ok: false, error: 'Use the confirmed Move wiki home action to change findings.homeNode.' });
        }
        // #8582 — the Wiki curator's per-project switch (default on).
        if (key === 'wikiCurator' && value !== null && value !== 'global' && typeof value !== 'boolean') {
          return res.status(400).json({ ok: false, error: 'wikiCurator must be true or false.' });
        }
        // #8585 — tool-call record settings (toolCallLogging, toolIntentField,
        // toolCallRetentionDays).
        const scorecardSettingError = validateAgentScorecardSetting(key, value);
        if (scorecardSettingError) return res.status(400).json({ ok: false, error: scorecardSettingError });
        // #8616 — opt-in tool packs (toolPacks.<id> true/false).
        const toolPackSettingError = validateToolPackSetting(key, value);
        if (toolPackSettingError) return res.status(400).json({ ok: false, error: toolPackSettingError });
        if (!['findings.briefing', 'runner.databaseEnvironment'].includes(key) || value === null || value === undefined) continue;
        const error = validateProjectSettingValue(key, value);
        if (error) return res.status(400).json({ ok: false, error });
      }
    }
    const maxParallelSessionsError = validateProjectParallelSessions(settings);
    if (maxParallelSessionsError) {
      return res.status(400).json({ ok: false, error: maxParallelSessionsError });
    }

    // Step 1: Check disk config FIRST — no live mutation until disk write succeeds.
    let diskConfig;
    try {
      diskConfig = _lc();
    } catch (err) {
      return res.status(500).json(settingsError());
    }
    if (!diskConfig.projects?.[slug]) {
      return res.status(404).json({ ok: false, error: 'Project not found in persisted config.' });
    }
    if (handoffDefaultMode === 'override') {
      try {
        _materializeHandoffDefaultOverride(diskConfig.projects[slug], slug);
      } catch (err) {
        return res.status(500).json(settingsError({ ok: false }));
      }
    }

    // Step 2: Build updated disk state.
    if (typeof autoExecute === 'boolean') {
      diskConfig.projects[slug].autoExecute = autoExecute;
    }
    if (handoffDefaultMode !== undefined) {
      diskConfig.projects[slug].handoffDefaultMode = handoffDefaultMode;
    }
    if (requestedRole !== undefined) {
      diskConfig.projects[slug].role = requestedRole;
    }
    if (settings && typeof settings === 'object') {
      if (!diskConfig.projects[slug].settings) diskConfig.projects[slug].settings = {};
      for (const [k, v] of Object.entries(settings)) {
        if (v === 'global' || v === null || v === undefined) {
          delete diskConfig.projects[slug].settings[k];
        } else {
          diskConfig.projects[slug].settings[k] = v;
        }
      }
    }

    // Step 3: Write to disk — live config stays untouched until confirmed.
    try {
      await _sc(diskConfig);
    } catch (err) {
      return res.status(500).json(settingsError());
    }

    // Step 4: Mirror to live config only after confirmed disk write.
    if (!config.projects[slug]) config.projects[slug] = {};
    if (typeof autoExecute === 'boolean') {
      config.projects[slug].autoExecute = autoExecute;
    }
    if (handoffDefaultMode !== undefined) {
      config.projects[slug].handoffDefaultMode = handoffDefaultMode;
    }
    if (requestedRole !== undefined) {
      config.projects[slug].role = requestedRole;
      try {
        await onProjectRoleChanged(slug, requestedRole);
      } catch (err) {
        log(`[config] Project role watcher update failed for ${slug}: ${err.message}`);
      }
    }
    if (settings && typeof settings === 'object') {
      if (!config.projects[slug].settings) config.projects[slug].settings = {};
      for (const [k, v] of Object.entries(settings)) {
        if (v === 'global' || v === null || v === undefined) {
          delete config.projects[slug].settings[k];
        } else {
          config.projects[slug].settings[k] = v;
        }
      }
    }

    res.json({ ok: true, project_id: config.projects[slug].id || null, autoExecute: config.projects[slug].autoExecute, handoffDefaultMode: config.projects[slug].handoffDefaultMode, role: config.projects[slug].role || PROJECT_ROLE_OWNED, settings: config.projects[slug].settings || {} });
  });

  // POST /api/vault/recovery-backup — #2183. Produce a recovery-phrase-sealed
  // backup via the #2167 backup writer (vault-backup.js _runBackup) and stream
  // it back as a download. This is what the Vault panel's "Export Encrypted
  // Backup" action now calls: the file produced is a version-2
  // vault-backup-*.json that /api/vault/restore CAN restore, sealed by the
  // user's active recovery phrase — no separate per-file password. The phrase
  // is loaded from OS secure storage at startup when available. The
  // crypto is entirely #2167's (wrapMasterPassword), invoked unchanged.
  app.post('/api/vault/recovery-backup', requireLocalhost, async (_req, res) => {
    if (!isVaultInitialized()) {
      return res.status(400).json({ error: 'vault_not_initialized' });
    }
    try {
      const recovery = await import('../vault-recovery.js');
      if (!recovery.hasRecoveryPassphrase()) {
        return res.status(400).json({ error: 'no_recovery_phrase' });
      }
      const { _runBackup } = await import('../vault-backup.js');
      const { listVaultBackups } = await import('../vault-restore.js');
      await _runBackup(orbitDir);
      // _runBackup writes vault-backup-<ts>.json; pick the newest. Because a
      // recovery phrase is set (checked above), it carries a recovery envelope.
      const newest = listVaultBackups(orbitDir)[0];
      if (!newest || !newest.hasRecovery) {
        return res.status(500).json({
          error: 'backup_failed',
          detail: 'no recovery-sealed backup was produced (vault may be locked)',
        });
      }
      const bytes = await fsp.readFile(newest.path);
      log(`[vault] recovery-sealed backup produced for download: ${newest.file}`);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${newest.file}"`);
      return res.send(bytes);
    } catch (err) {
      return res.status(500).json(settingsError({ detail: SETTINGS_ERROR_MESSAGE }));
    }
  });

  // GET /api/vault/autobackup-status — #2184. The configured cadence
  // (off|daily|weekly) plus the last scheduled run and whether it was
  // recovery-phrase-sealed. The Vault panel surfaces this; the schedule
  // itself is set via POST /api/vault/backup-schedule { schedule }.
  app.get('/api/vault/autobackup-status', requireLocalhost, async (_req, res) => {
    try {
      const sched = await import('../vault-backup-scheduler.js');
      res.json(sched.getAutobackupStatus(orbitDir));
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  app.post('/api/vault/backup-schedule', requireLocalhost, async (req, res) => {
    try {
      const { schedule } = req.body || {};
      if (!['off', 'daily', 'weekly'].includes(schedule)) {
        return res.status(400).json({ error: 'schedule must be off, daily, or weekly' });
      }
      const diskConfig = loadConfig();
      diskConfig.vaultBackupSchedule = schedule;
      diskConfig.settings = diskConfig.settings || {};
      diskConfig.settings.vaultBackupSchedule = schedule;
      await _saveConfigSafe(diskConfig);
      config.vaultBackupSchedule = schedule;
      config.settings = diskConfig.settings;
      log(`[vault] backup schedule set to: ${schedule}`);
      res.json({ ok: true, schedule });
    } catch (err) {
      log(`[vault] backup-schedule save error: ${err.message}`);
      res.status(500).json(settingsError());
    }
  });

  // ── GitHub OAuth — install-wide connection (#2670a) ───────────────────────
  // One GitHub connection per Orbit install unlocks GitHub features across
  // all projects. POST /api/github/connect kicks off the flow and returns
  // immediately; the callback handler resolves through the SSE
  // `github-connected` event so the UI can update without polling.

  app.get('/api/github/connection', requireLocalhost, (_req, res) => {
    try {
      const status = githubConnectionStatusReader();
      if (status?.connected && !_githubAutoBindAllStarted) {
        _githubAutoBindAllStarted = true;
        autoBindMissingProjectGithubRepos(config)
          .then(result => log(`[github-oauth] auto-bind pass complete: checked=${result.checked} bound=${result.bound}`))
          .catch(err => log(`[github-oauth] auto-bind pass failed: ${err.message || String(err)}`));
      }
      res.json(status);
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  app.post('/api/github/connect', requireLocalhost, async (req, res) => {
    try {
      const scope = String(req.body?.scope || 'public_repo');
      // startGitHubOAuth returns once the listener is bound + the auth URL is
      // built — the OAuth code exchange happens in the background `completion`
      // promise. The renderer opens authUrl, the listener resolves through
      // SSE github-connected (or github-connect-failed).
      const { authUrl } = await startGitHubOAuth(scope, { broadcastDeployEvent });
      res.json({ started: true, authUrl });
    } catch (err) {
      log(`[github-oauth] connect failed: ${err.message}`);
      res.status(500).json(settingsError());
    }
  });

  app.post('/api/github/connect/cancel', requireLocalhost, (_req, res) => {
    try {
      const result = cancelGitHubOAuth();
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  app.post('/api/github/disconnect', requireLocalhost, async (_req, res) => {
    try {
      await disconnectGitHub({ broadcastDeployEvent });
      _githubAutoBindAllStarted = false;
      res.json({ ok: true });
    } catch (err) {
      log(`[github-oauth] disconnect failed: ${err.message}`);
      res.status(500).json(settingsError());
    }
  });

  // GET /api/github/repos — list user repos via the stored access token.
  // Returns the 100 most recently updated repos plus a `truncated` flag the
  // UI uses to render the "search on GitHub" hint when the user has more.
  app.get('/api/github/repos', requireLocalhost, async (_req, res) => {
    try {
      let token = null;
      try { token = githubTokenReader(); } catch { /* vault uninit */ }
      if (!token) return res.status(400).json({ error: 'GitHub not connected.' });
      const resp = await fetch('https://api.github.com/user/repos?per_page=100&sort=updated', {
        headers: {
          Authorization: `Bearer ${token}`,
          'User-Agent': 'Orbit',
          Accept: 'application/vnd.github+json',
        },
      });
      await githubConnectionObserver(token, resp.status);
      if (resp.status === 401) {
        return res.status(401).json({
          error: GITHUB_RECONNECT_REQUIRED_ERROR,
          message: GITHUB_RECONNECT_REQUIRED_MESSAGE,
        });
      }
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        return res.status(resp.status).json({ error: `GitHub API error (${resp.status}): ${text || 'no body'}` });
      }
      const repos = await resp.json();
      const total = Array.isArray(repos) ? repos.length : 0;
      const mapped = (Array.isArray(repos) ? repos : []).map((r) => ({
        fullName: r.full_name,
        isPrivate: !!r.private,
        defaultBranch: r.default_branch || 'main',
      }));
      const linkHeader = resp.headers.get('link') || '';
      const hasNextPage = /rel="next"/.test(linkHeader);
      res.json({ repos: mapped, truncated: hasNextPage || total >= 100 });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  // POST /api/projects/:slug/github-repo — wire a repo to a project. Writes
  // both github_repo (legacy field consumed by syncProjectIssues / github.js)
  // and the new github_repo_owner / github_repo_name fields. Generates a
  // per-project webhook secret in vault if one does not exist yet.
  app.post('/api/projects/:slug/github-repo', requireLocalhost, async (req, res) => {
    try {
      const { slug } = req.params;
      const { repoFullName } = req.body || {};
      if (!repoFullName || typeof repoFullName !== 'string') {
        return res.status(400).json({ error: 'repoFullName is required.' });
      }
      const { savedConfig, repoFullName: savedRepo, owner, name, webhookSecret } = await persistProjectGithubRepo(slug, repoFullName);
      config.projects = savedConfig.projects;
      res.json({ ok: true, repoFullName: savedRepo, owner, name, webhookSecret });
    } catch (err) {
      res.status(err.statusCode || 500).json(settingsError());
    }
  });

  // POST /api/projects/:slug/github-repo/auto — infer the GitHub repo from
  // the project's local git origin and persist the normal github_repo fields.
  app.post('/api/projects/:slug/github-repo/auto', requireLocalhost, async (req, res) => {
    try {
      const { slug } = req.params;
      const diskConfig = loadConfig();
      const project = diskConfig?.projects?.[slug];
      if (!project) return res.status(404).json({ error: `Project '${slug}' not found.` });

      if (project.github_repo) {
        return res.json({
          ok: true,
          auto: false,
          repoFullName: project.github_repo,
          owner: project.github_repo_owner || null,
          name: project.github_repo_name || null,
        });
      }

      let token = null;
      try { token = getSecret('github_token'); } catch { /* vault uninit */ }
      if (!token) return res.status(400).json({ error: 'GitHub not connected.' });

      const origin = await readProjectGitOrigin(project.path);
      if (!origin.ok) return res.status(404).json({ error: 'git_remote_missing', message: origin.error });
      const parsed = parseGitHubRepoFromRemote(origin.remoteUrl);
      if (!parsed) {
        return res.status(422).json({
          error: 'github_remote_missing',
          message: 'Project origin is not a GitHub repository.',
          remoteUrl: origin.remoteUrl,
        });
      }

      const access = await verifyGitHubRepoAccess(parsed.repoFullName, token);
      if (!access.ok) return res.status(access.status || 500).json({ error: 'github_repo_inaccessible', message: access.error });

      const { savedConfig, repoFullName, owner, name, webhookSecret } = await persistProjectGithubRepo(slug, parsed.repoFullName);
      config.projects = savedConfig.projects;
      res.json({ ok: true, auto: true, repoFullName, owner, name, webhookSecret });
    } catch (err) {
      res.status(err.statusCode || 500).json(settingsError());
    }
  });

  // GET /api/projects/:slug/github — snapshot for the per-project UI section.
  // Reads the vault secret on every call so the UI can re-render the value
  // (the secret is never "displayed once only").
  app.get('/api/projects/:slug/github', requireLocalhost, (req, res) => {
    try {
      const { slug } = req.params;
      const diskConfig = loadConfig();
      const project = diskConfig?.projects?.[slug];
      if (!project) return res.status(404).json({ error: `Project '${slug}' not found.` });

      const repoFullName = project.github_repo || null;
      const owner = project.github_repo_owner || null;
      const name = project.github_repo_name || null;
      let webhookSecret = null;
      try { webhookSecret = getSecret(`github_webhook_secret_${slug}`) || null; }
      catch { /* vault may not be initialized yet — UI still renders */ }

      const tunnelUrlRaw = diskConfig.tunnel?.url || diskConfig.publicUrl
        || `http://localhost:${resolveOrbitPort({ configuredPort: config._port || diskConfig.port })}`;
      const tunnelBase = String(tunnelUrlRaw).replace(/\/+$/, '');
      const webhookUrl = `${tunnelBase}/api/webhook/github/${slug}`;

      res.json({
        repoFullName,
        owner,
        name,
        webhookUrl,
        webhookSecret,
      });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  // POST /api/projects/:slug/github/regenerate-secret — rotate the per-project
  // webhook secret. The new value MUST be re-pasted into GitHub → Webhooks.
  app.post('/api/projects/:slug/github/regenerate-secret', requireLocalhost, async (req, res) => {
    try {
      const { slug } = req.params;
      const diskConfig = loadConfig();
      if (!diskConfig?.projects?.[slug]) {
        return res.status(404).json({ error: `Project '${slug}' not found.` });
      }
      const fresh = cryptoRandomBytes(32).toString('hex');
      await setSecret(`github_webhook_secret_${slug}`, fresh, `GitHub webhook secret for ${slug}`);
      res.json({ ok: true, webhookSecret: fresh });
    } catch (err) {
      res.status(500).json(settingsError());
    }
  });

  return { readSettingsForAgents };
}
