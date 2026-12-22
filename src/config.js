import { defaultAgentPreamble, migratePlatformAgentPreambles } from './platform-agent-preamble.js';
import { nativeCapabilityContext, nativeSubjectHash, isDispatchSettingEnabledValue, DISPATCH_SETTING } from './native-approval-authority.js';
import { randomUUID } from 'node:crypto';
export { isDispatchSettingEnabledValue } from './native-approval-authority.js';
// ============================================================
// Orbit — Config Management
// ============================================================
// Reads and writes the canonical Orbit config file (cross-platform).
// All project paths are stored and returned as absolute paths.

import { resolve, basename, join, dirname, relative, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync, appendFileSync, statSync, openSync, closeSync, unlinkSync, watch, watchFile, unwatchFile } from 'node:fs';
import {
  orbitDir,
  configPath as _configPath,
  globalContextDir as _globalContextDir,
  orbitLog,
} from './paths.js';
import {
  EMERGENCY_CURATED_MODELS_FALLBACK as REGISTRY_CURATED_MODELS,
  canonicalModelId as canonicalRegistryModelId,
  isRetiredModel,
  retiredModelNotice,
} from './model-registry.js';
// #7628 — the OpenCode Go provider id is declared beside the harness that serves it.
import { COMMAND_CODE_PROVIDER_ID, OPENCODE_GO_PROVIDER_ID } from './coding-runner-registry.js';
import { applySessionWarmupAlarmsMigration } from './session-warmup-config.js';
import { seedProjectNextPromptNumber } from './prompt-number-repo-floor.js';
import { PROJECT_ROLES, isBuildOnlyProject, validateProjectRoles } from './project-role.js';
import { disengageInactiveGuidedOnboarding } from './apollo/onboarding-state.js';
import { isValidLocalBranchName } from './worktree-isolation-contracts.js';
import { readProjectGitPublishMetadataSync } from './git-inspection.js';
import { writeConfigFileAtomic } from './config-file-integrity.js';
import { cloneProjectRecord, ensureProjectStableIds, projectLedgerKey, renameProjectRecord, retireProjectId } from './project-identity.js';
import { normalizeRemoteDebuggingConfig, readBootCdpState } from './remote-debugging.js';

const configApprovalBootCdpState = readBootCdpState();

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Returns the absolute path to the Orbit config file.
 * Always the canonical Orbit config file regardless of platform.
 * @returns {string}
 */
export function getConfigPath() {
  return _configPath;
}

/**
 * Returns the absolute path to the Orbit data directory.
 * @returns {string}
 */
export function getOrbitDir() {
  return orbitDir;
}

export function defaultProjectsRoot() {
  return join(homedir(), 'Projects');
}

// True when Orbit was pointed at a non-default data dir via ORBIT_CONFIG_DIR — i.e. a sandbox
// run (~/.orbit-sandbox), not the user's real install.
export function isSandboxDataDir() {
  const dir = _cleanPathSetting(orbitDir);
  return !!dir && dir !== _cleanPathSetting(join(homedir(), '.orbit'));
}

// A sandbox run must NEVER silently fall back to the real ~/Projects. It did: a guided
// onboarding run in ~/.orbit-sandbox resolved its projects root to ~/Projects, then created,
// overwrote and git-committed inside the user's real Qubic project — and step 12 of onboarding
// ("import a real project") would have reached the other 9 real projects sitting there.
//
// The launcher writes an explicit projectsRoot, so reaching the default here means that value
// was lost. We cannot guess where the user meant, and guessing is exactly what caused the
// damage — so fail loudly instead. Production (no ORBIT_CONFIG_DIR) is unaffected.
function _guardSandboxProjectsRoot(resolvedFromConfig) {
  if (resolvedFromConfig || !isSandboxDataDir()) return;
  throw new Error(
    `Refusing to default the projects root to ${defaultProjectsRoot()} while running against the `
    + `sandbox data dir ${orbitDir}. The launcher-written "projectsRoot" is missing from `
    + `${_configPath}, and defaulting would write into real project directories. `
    + `Set "projectsRoot" in that config to a sandbox-only path and relaunch.`,
  );
}

function _cleanPathSetting(value) {
  return typeof value === 'string' && value.trim() ? resolve(value.trim()) : null;
}

function _mostCommonRegisteredProjectParent(projects = {}) {
  const counts = new Map();
  for (const project of Object.values(projects || {})) {
    const projectPath = _cleanPathSetting(project?.path);
    if (!projectPath) continue;
    const parent = dirname(projectPath);
    counts.set(parent, (counts.get(parent) || 0) + 1);
  }
  let best = null;
  let bestCount = 0;
  for (const [parent, count] of counts) {
    if (count > bestCount) {
      best = parent;
      bestCount = count;
    }
  }
  return best;
}

export function resolveCanonicalProjectsRoot(config = {}) {
  const fromConfig = _cleanPathSetting(config.projectsRoot)
    || _cleanPathSetting(config.settings?.projectsRoot)
    || (config.memtrace?.workspaceMode !== 'single' ? _cleanPathSetting(config.memtrace?.workspacePath) : null)
    || _mostCommonRegisteredProjectParent(config.projects);
  _guardSandboxProjectsRoot(fromConfig);
  return fromConfig || defaultProjectsRoot();
}

export function setCanonicalProjectsRoot(config, projectsRoot) {
  const resolved = _cleanPathSetting(projectsRoot) || defaultProjectsRoot();
  config.projectsRoot = resolved;
  if (!config.memtrace || typeof config.memtrace !== 'object') config.memtrace = {};
  config.memtrace.workspaceMode = 'parent';
  config.memtrace.workspacePath = resolved;
  return resolved;
}

export function ensureCanonicalProjectsRoot(config) {
  const resolved = resolveCanonicalProjectsRoot(config);
  if (_cleanPathSetting(config.projectsRoot) !== resolved) {
    config.projectsRoot = resolved;
    return true;
  }
  return false;
}

export function projectPathIsInsideProjectsRoot(projectPath, projectsRoot, { platform = process.platform } = {}) {
  const project = _cleanPathSetting(projectPath);
  const root = _cleanPathSetting(projectsRoot);
  if (!project || !root) return false;
  const rel = relative(root, project);
  const outside = rel === '..' || rel.startsWith(`..${platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel);
  return !outside;
}

export function findProjectsOutsideProjectsRoot(projects = {}, projectsRoot = null) {
  const root = _cleanPathSetting(projectsRoot);
  if (!root) return [];
  return Object.entries(projects || {})
    .map(([slug, project]) => ({ slug, name: project?.display_name || slug, path: project?.path || '' }))
    .filter((project) => project.path && !projectPathIsInsideProjectsRoot(project.path, root));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toTitleCase(str) {
  return str
    .replace(/[-_]/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Apply default values to a raw project entry.
 * Only fills in fields that are missing.
 * @param {object} project — raw entry from config
 * @returns {object} — project with all fields populated
 */
function applyDefaults(project) {
  const rawProject = project && typeof project === 'object' ? project : {};
  const projectPath = typeof rawProject.path === 'string' ? rawProject.path : '';
  const memtraceRepoId = typeof rawProject.memtraceRepoId === 'string' && rawProject.memtraceRepoId.trim()
    ? rawProject.memtraceRepoId.trim()
    : null;
  return {
    id: null,
    display_name: projectPath ? toTitleCase(basename(projectPath)) : 'Untitled Project',
    completion_log: 'COMPLETION_LOG.md',
    completionLogArchiveThreshold: 1500,
    completionLogArchiveSliceSize: 500,
    completionLogAccountingCutoff: '2026-06-01',
    context_dir: 'context',
    agentPreamble: defaultAgentPreamble(),
    servers: [],
    status: 'active',
    progress: 0,
    autoDeployOnShip: false,
    memtraceRepoId: null,
    ...rawProject,
    path: projectPath,
    memtraceRepoId,
  };
}

const GIT_PUBLISH_POLICY_MODES = new Set(['push-upstream', 'commit-only', 'disabled']);

function projectHasRecordedGitRemote(project) {
  const git = project?.git;
  if (!git || typeof git !== 'object') return false;
  if (typeof git.primaryRemote === 'string' && git.primaryRemote.trim()) return true;
  return Array.isArray(git.remotes) && git.remotes.some((remote) => (
    typeof remote?.name === 'string' && remote.name.trim()
  ));
}

/**
 * Backfill the legacy implicit publish default. Existing repositories are not
 * provisioned or changed: recorded remote metadata selects push-upstream;
 * all other projects are explicitly recorded as local commit-only.
 */
export function migrateGitPublishPolicies(config) {
  let changed = false;
  for (const project of Object.values(config?.projects || {})) {
    if (!project || typeof project !== 'object') continue;
    const mode = project.gitPublish?.mode;
    if (!GIT_PUBLISH_POLICY_MODES.has(mode)) {
      project.gitPublish = {
        mode: projectHasRecordedGitRemote(project) ? 'push-upstream' : 'commit-only',
      };
      changed = true;
    }
    if (project.gitPublish.mode !== 'push-upstream') continue;
    const metadata = readProjectGitPublishMetadataSync(project.path);
    const remote = String(project.gitPublish.remote || '').trim()
      || (metadata.ok ? metadata.remote : '')
      || String(project.git?.primaryRemote || '').trim();
    const branch = String(project.gitPublish.branch || '').trim().replace(/^refs\/heads\//, '')
      || (metadata.ok ? metadata.branch : null)
      || String(project.git?.branch || '').trim().replace(/^refs\/heads\//, '');
    if (remote && project.gitPublish.remote !== remote) {
      project.gitPublish.remote = remote;
      changed = true;
    }
    if (branch && project.gitPublish.branch !== branch) {
      project.gitPublish.branch = branch;
      changed = true;
    }
  }
  return changed;
}

const PROJECT_SETTING_DEFAULTS_BY_SLUG = Object.freeze({
  orbit: Object.freeze({
    skipLiveVisualVerification: true,
  }),
});

const PROJECT_CONFIG_DEFAULTS_BY_SLUG = Object.freeze({
  imagestudio: Object.freeze({
    diaryPath: 'tools/worldgen-pipeline/results/diaries',
    diaryLegacyPaths: ['tools/worldgen-pipeline/results/progress.html'],
    diaryLegacyImagePrefixes: [
      { prefix: '/worldgen/files/', base: 'tools/worldgen-pipeline/' },
      { prefix: '/worldgen/pipeline-files/', base: 'tools/worldgen-pipeline/' },
    ],
  }),
});

const DISCORD_SETTINGS_DEFAULTS = Object.freeze({ changelogChannelId: '1528405208328179784' });

function applyDiscordSettingsDefaults(config) {
  if (!config || typeof config !== 'object') return false;
  if (!config.settings || typeof config.settings !== 'object' || Array.isArray(config.settings)) config.settings = {};
  if (!config.settings.discord || typeof config.settings.discord !== 'object' || Array.isArray(config.settings.discord)) config.settings.discord = {};
  let changed = false;
  for (const [key, value] of Object.entries(DISCORD_SETTINGS_DEFAULTS)) {
    if (config.settings.discord[key] === undefined) { config.settings.discord[key] = value; changed = true; }
  }
  return changed;
}

export const HANDOFF_DEFAULT_MODES = Object.freeze(['inherit', 'override']);
export const HANDOFF_DEFAULT_MODE_MIGRATION_KEY = '_handoffDefaultModeMigrationCompleted';
const HANDOFF_DEFAULT_MODE_SET = new Set(HANDOFF_DEFAULT_MODES);

const PROJECT_SETTING_VALIDATORS = Object.freeze({
  'findings.homeNode'(value) {
    return typeof value === 'string' && value.trim()
      ? null
      : 'findings.homeNode must be a non-empty node id.';
  },
  'findings.briefing'(value) {
    return ['on', 'off', 'alternate'].includes(value)
      ? null
      : 'findings.briefing must be "on", "off", or "alternate".';
  },
  'runner.databaseEnvironment'(value) {
    return typeof value === 'boolean' ? null : 'runner.databaseEnvironment must be true or false.';
  },
  role(value) {
    return PROJECT_ROLES.includes(value)
      ? null
      : 'role must be "owned" or "build-only".';
  },
  suppressedNumberRanges(value) {
    if (!Array.isArray(value)) {
      return 'suppressedNumberRanges must be an array of [start, end] integer pairs.';
    }
    for (const range of value) {
      if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isSafeInteger)) {
        return 'suppressedNumberRanges must be an array of [start, end] integer pairs.';
      }
      if (range[0] > range[1]) {
        return 'suppressedNumberRanges range starts must not exceed their ends.';
      }
    }
    return null;
  },
  nextPromptNumber(value) {
    return Number.isSafeInteger(value) && value > 0
      ? null
      : 'nextPromptNumber must be a positive integer.';
  },
});

export function validateWorkspaceBranchSettings(config) {
  for (const [slug, project] of Object.entries(config?.projects || {})) {
    const rawWorkspace = project?.settings?.worktree?.workspaceBranch;
    if (rawWorkspace == null || String(rawWorkspace).trim() === '') continue;
    const workspaceBranch = String(rawWorkspace).trim().replace(/^refs\/heads\//, '');
    const canonicalBranch = String(project?.gitPublish?.branch || '').trim().replace(/^refs\/heads\//, '');
    if (!isValidLocalBranchName(workspaceBranch)) {
      throw new Error(`Invalid workspaceBranch for project "${slug}": expected a valid local branch.`);
    }
    if (!isValidLocalBranchName(canonicalBranch)) {
      throw new Error(`Project "${slug}" configures workspaceBranch but has no valid gitPublish.branch.`);
    }
    if (workspaceBranch === canonicalBranch) {
      throw new Error(`Project "${slug}" workspaceBranch must be distinct from gitPublish.branch.`);
    }
    project.settings.worktree.workspaceBranch = workspaceBranch;
  }
  return true;
}

/**
 * Parse legacy JSON strings only when they represent a JSON value whose type
 * can be stored natively by config.json. Plain strings remain strings.
 */
export function normalizeProjectSettingValue(value) {
  if (typeof value !== 'string' || !value.trim()) return value;
  try {
    const parsed = JSON.parse(value.trim());
    if (Array.isArray(parsed)) return parsed;
    if (parsed !== null && typeof parsed === 'object') return parsed;
    if (typeof parsed === 'number' && Number.isFinite(parsed)) return parsed;
  } catch { /* not a JSON-encoded typed value — preserve the string */ }
  return value;
}

/**
 * Return a clear validation error for the small set of typed project settings,
 * or null for an unvalidated setting key.
 */
export function validateProjectSettingValue(key, value) {
  return PROJECT_SETTING_VALIDATORS[key]?.(value) || null;
}

/**
 * Heal legacy JSON-string project settings before the config is persisted.
 * The migration is deliberately limited to known typed keys so arbitrary user
 * strings are never unexpectedly parsed into a different setting value.
 */
export function migrateProjectSettingTypes(config, { log = _logToOrbit } = {}) {
  let changed = false;
  for (const [slug, project] of Object.entries(config?.projects || {})) {
    if (!project || typeof project !== 'object' || Array.isArray(project)) continue;
    for (const key of Object.keys(PROJECT_SETTING_VALIDATORS)) {
      const raw = project[key];
      const normalized = normalizeProjectSettingValue(raw);
      if (normalized === raw) continue;
      const validationError = validateProjectSettingValue(key, normalized);
      if (validationError) {
        log(`[config] Skipped invalid legacy ${key} for project "${slug}": ${validationError}`);
        continue;
      }
      project[key] = normalized;
      changed = true;
      log(`[config] Migrated project "${slug}" ${key} from a JSON string to a native ${Array.isArray(normalized) ? 'array' : typeof normalized}.`);
    }
  }
  return changed;
}

export function validateHandoffDefaultModes(config) {
  for (const [slug, project] of Object.entries(config?.projects || {})) {
    if (!project || typeof project !== 'object') continue;
    if (!Object.prototype.hasOwnProperty.call(project, 'handoffDefaultMode')) continue;
    if (!HANDOFF_DEFAULT_MODE_SET.has(project.handoffDefaultMode)) {
      throw new Error(`Invalid handoffDefaultMode for project "${slug}": expected "inherit" or "override".`);
    }
  }
  return true;
}

function warnForUnmigratedHandoffDefaultModes(config, warn) {
  for (const [slug, project] of Object.entries(config?.projects || {})) {
    if (!project || typeof project !== 'object') continue;
    if (!Object.prototype.hasOwnProperty.call(project, 'handoffDefaultMode')) {
      warn(`[config] Project "${slug}" has no handoffDefaultMode and is unmigrated; ownership was not inferred.`);
    }
  }
}

/**
 * One-time ownership migration for project handoff defaults. Every project
 * without an explicit handoffDefaultMode inherits Orbit's shared rules; a
 * project that owns its rules opts in through project settings. Values already
 * written by an earlier run are preserved. handoff-default.md files are never
 * inspected.
 */
export function migrateHandoffDefaultModes(config, { warn = _logToOrbit } = {}) {
  validateHandoffDefaultModes(config);
  if (config?.[HANDOFF_DEFAULT_MODE_MIGRATION_KEY] === true) {
    warnForUnmigratedHandoffDefaultModes(config, warn);
    return false;
  }
  if (!config || typeof config !== 'object') return false;

  for (const project of Object.values(config.projects || {})) {
    if (!project || typeof project !== 'object') continue;
    if (Object.prototype.hasOwnProperty.call(project, 'handoffDefaultMode')) continue;
    project.handoffDefaultMode = 'inherit';
  }
  config[HANDOFF_DEFAULT_MODE_MIGRATION_KEY] = true;
  return true;
}

function applyProjectSettingDefaults(config) {
  // Config loading is a normalization boundary. Repository inspection,
  // worktree-scaffold reconciliation, and pool provisioning belong to explicit
  // registration/provisioning call sites, never this all-project loop.
  if (!config?.projects || typeof config.projects !== 'object') return false;
  let changed = false;
  for (const [slug, defaults] of Object.entries(PROJECT_SETTING_DEFAULTS_BY_SLUG)) {
    const project = config.projects[slug];
    if (!project || typeof project !== 'object') continue;
    if (!project.settings || typeof project.settings !== 'object' || Array.isArray(project.settings)) {
      project.settings = {};
      changed = true;
    }
    for (const [key, value] of Object.entries(defaults)) {
      if (project.settings[key] === undefined) {
        project.settings[key] = value && typeof value === 'object' ? structuredClone(value) : value;
        changed = true;
      }
    }
  }
  return changed;
}

function applyProjectConfigDefaults(config) {
  if (!config?.projects || typeof config.projects !== 'object') return false;
  let changed = false;
  for (const [slug, defaults] of Object.entries(PROJECT_CONFIG_DEFAULTS_BY_SLUG)) {
    const project = config.projects[slug];
    if (!project || typeof project !== 'object') continue;
    for (const [key, value] of Object.entries(defaults)) {
      if (project[key] === undefined) {
        project[key] = value;
        changed = true;
      }
    }
  }
  return changed;
}

// #5378 — the legacy direct Mac URL was never a supported server transport.
// Relay node ids are selected through the authenticated roster instead.
export function migrateLegacyMobileMacNodeUrl(config) {
  if (!config?.projects || typeof config.projects !== 'object') return false;
  let changed = false;
  for (const project of Object.values(config.projects)) {
    const mobile = project?.mobile;
    if (!mobile || typeof mobile !== 'object' || Array.isArray(mobile)) continue;
    if (Object.prototype.hasOwnProperty.call(mobile, 'mac_node_url')) {
      delete mobile.mac_node_url;
      changed = true;
    }
    if (typeof mobile.preferred_mac_node_id !== 'string') continue;
    mobile.preferred_mac_node_id = mobile.preferred_mac_node_id.trim() || undefined;
    if (mobile.preferred_mac_node_id === undefined) { delete mobile.preferred_mac_node_id; changed = true; }
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Load / Save
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Model tier defaults
// ---------------------------------------------------------------------------

// Defaults for new installs: Gemini handles low-complexity prompts; Claude
// handles higher tiers unless the user changes Settings → Model Tiers.
// Phase 3 re-enables Gemini as the default low-complexity tier through PTY.
export const DEFAULT_MODEL_TIERS = {
  // #7615 — the local tier ships deliberately UNCONFIGURED: no host, no model.
  // An install with no local server therefore has no half-configured tier that
  // silently swallows a `complexity: local` prompt, and the launch refusal names
  // the "Show local model tier" toggle instead of blaming a missing server. The
  // Model Tiers card is hidden until the operator turns that toggle on.
  local:        { provider: 'local', model: '', effort: 'default', authMode: 'local', host: '', fallbackModel: null },
  low:          { provider: 'google', model: 'gemini-2.5-flash', effort: 'default', authMode: 'subscription', fallbackModel: null },
  medium:       { provider: 'anthropic', model: 'claude-sonnet-5',          effort: 'high',    authMode: 'subscription', fallbackModel: null },
  high:         { provider: 'anthropic', model: 'claude-opus-5-5',        effort: 'high',    authMode: 'subscription', fallbackModel: 'claude-sonnet-5' },
  ludicrous:    { provider: 'anthropic', model: 'claude-fable-5-2',         effort: 'high',    authMode: 'subscription', fallbackModel: 'claude-opus-5' },
  coordinatorReview: { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'high', authMode: 'subscription', fallbackModel: null },
};

// Prompt #5035 — tier routing is a trust boundary. Provider discovery may add
// arbitrary ids to modelState, but only curated/enabled chat models (or an
// explicit custom tier entry) may execute queued work.
export const BLOCKED_TIER_MODEL_IDS = new Set(['codex-auto-review']);
function isBlockedTierModel(model) {
  return BLOCKED_TIER_MODEL_IDS.has(model) || isRetiredModel(model);
}
export const SAFE_MODEL_TIER_DEFAULTS = Object.freeze({
  // #7615 — deliberately NO `local` key. This map is the last rung of
  // resolveModelForTier's fallback chain, and a local tier must never be
  // "healed" onto a paid provider. An unconfigured local tier fails closed in
  // the launch gate, before this chain is ever consulted.
  low: { provider: 'openai', model: 'gpt-6-luna' },
  // MUST be a currently-curated model. This is the last rung of resolveModelForTier's
  // fallback chain, so if it points at something decurated the tier cannot degrade —
  // it hard-fails with "no safe substitute is available". That is exactly what
  // happened when claude-sonnet-4-6 left the curated list while still sitting here.
  medium: { provider: 'anthropic', model: 'claude-sonnet-5' },
  high: { provider: 'anthropic', model: 'claude-opus-5-5' },
  ludicrous: { provider: 'anthropic', model: 'claude-fable-5-2' },
  coordinatorReview: { provider: 'anthropic', model: 'claude-opus-5-5' },
});

// The safe default above is one fixed provider per tier. When the operator is not
// signed in to that provider, substituting it turns "this model is unavailable"
// into "this prompt fails on an account you do not have" -- e.g. a Claude-only
// install whose Low tier healed onto OpenAI gpt-6-luna. So the substitute is
// picked from providers the operator is signed in to, in this order, using that
// provider's model for the same tier.
export const PROVIDER_TIER_DEFAULTS = Object.freeze({
  anthropic: Object.freeze({
    low: 'claude-haiku-5-5', medium: 'claude-sonnet-5', high: 'claude-opus-5-5',
    ludicrous: 'claude-fable-5-2', coordinatorReview: 'claude-opus-5-5',
  }),
  openai: Object.freeze({
    low: 'gpt-6-luna', medium: 'gpt-6-sol', high: 'gpt-6.1-sol',
    ludicrous: 'gpt-6.1-sol', coordinatorReview: 'gpt-6.1-sol',
  }),
  google: Object.freeze({ low: 'gemini-2.5-flash' }),
});
const SIGNED_IN_PROVIDER_PREFERENCE = Object.freeze(['anthropic', 'openai', 'google']);

const TIER_SETTING_LABELS = Object.freeze({
  local: 'Local', low: 'Low', medium: 'Medium', high: 'High', ludicrous: 'Ludicrous', coordinatorReview: 'Coordinator review',
});
/** Where the operator changes a tier's model, e.g. "Settings → Model Tiers & Agents → Low". */
export function tierSettingPath(tier) {
  const label = TIER_SETTING_LABELS[tier] || String(tier || 'tier');
  return `Settings → Model Tiers & Agents → ${label}`;
}

let _signedInProvidersResolver = null;
/**
 * The server registers a resolver that reports providers it can actually run
 * right now (Claude Code found, Codex found, an API key in the vault, ...).
 * Without one, only what config itself records is used.
 */
export function setSignedInProvidersResolver(fn) {
  _signedInProvidersResolver = typeof fn === 'function' ? fn : null;
}

/**
 * Providers the operator is signed in to, or null when Orbit has no evidence
 * either way (callers then keep the historical fixed default). The server
 * registers a live resolver and that is the only evidence it uses. Without one
 * (the Electron main process, before the server exists) the only evidence is a
 * configured `settings.claudePath` that exists on disk right now. Nothing is
 * persisted: a recorded list goes stale and must never rewrite tier models.
 */
export function resolveSignedInProviders(config) {
  const out = new Set();
  const add = (p) => { const v = String(p || '').trim().toLowerCase(); if (v) out.add(v); };
  if (_signedInProvidersResolver) {
    try { for (const p of _signedInProvidersResolver(config) || []) add(p); } catch { /* evidence only */ }
    return out.size ? out : null;
  }
  const settings = config?.settings || {};
  const claudePath = typeof settings.claudePath === 'string' ? settings.claudePath.trim() : '';
  if (claudePath && isAbsolute(claudePath)) {
    try { if (existsSync(claudePath)) add('anthropic'); } catch { /* ignore */ }
  }
  return out.size ? out : null;
}

/**
 * Choose the model a tier degrades to. With no signed-in evidence this is the
 * fixed SAFE_MODEL_TIER_DEFAULTS entry (unchanged behaviour). With evidence, it
 * is the first signed-in provider's model for this tier, and null when none of
 * them has one -- never a provider the operator cannot use.
 */
export function pickSignedInTierSubstitute(tier, {
  signedIn = null,
  isKnown = () => true,
} = {}) {
  const safeDefault = SAFE_MODEL_TIER_DEFAULTS[tier] || null;
  if (!signedIn || signedIn.size === 0) {
    if (!safeDefault || !isKnown(safeDefault.model)) return null;
    return { ...safeDefault };
  }
  const ordered = [
    ...(safeDefault ? [safeDefault.provider] : []),
    ...SIGNED_IN_PROVIDER_PREFERENCE,
    ...signedIn,
  ];
  const seen = new Set();
  for (const provider of ordered) {
    if (seen.has(provider)) continue;
    seen.add(provider);
    if (!signedIn.has(provider)) continue;
    const model = provider === safeDefault?.provider
      ? safeDefault.model
      : PROVIDER_TIER_DEFAULTS[provider]?.[tier];
    if (model && isKnown(model)) return { provider, model };
  }
  return null;
}

export const REPO_ID_MAP = Object.freeze({
  orbit: 'orbit',
});

export const DEFAULT_PROMPT_REVIEW_SETTINGS = {
  enabled: true,
  modes: { low: 'skip', medium: 'auto', high: 'manual' },
  model: 'gpt-6-luna',
  customModel: '',
  apiKeyService: 'prompt-review-api-key',
};

const LEGACY_ORBIT_LUNA_MODEL = 'gpt-5.6-luna';
export const ORBIT_LUNA_MODEL = 'gpt-6-luna';

// GPT-5.6 Luna was Orbit's built-in review model, not an operator-owned custom
// route. Carry that built-in selection forward when loading persisted config so
// changing the default also changes existing installs instead of only fresh ones.
export function normalizeOrbitLunaModel(model) {
  const raw = typeof model === 'string' ? model.trim() : model;
  return raw === LEGACY_ORBIT_LUNA_MODEL ? ORBIT_LUNA_MODEL : raw;
}

// Benchmark quality judging is independently configurable from prompt review.
// Keep the fallback explicit so a provider failure is retried once with a
// different transport and the model attribution remains durable.
export const DEFAULT_BENCHMARK_REVIEW_SETTINGS = Object.freeze({
  provider: 'openai',
  model: 'gpt-6-luna',
  fallbackProvider: 'anthropic',
  fallbackModel: 'claude-haiku-5-5',
  timeoutMs: 120_000,
  concurrency: 1,
  autoTrigger: true,
});

export const DEFAULT_UPDATES_SETTINGS = {
  autoUpdate: true,
};

// ── #3958 — Post-completion verification input-trim thresholds ───────────────
// Tunable knobs for the two cost-heavy verification passes (presence_check +
// semantic_diff). Both run on the cheapest model already, so the lever is input
// SIZE and FREQUENCY. Override any value via settings.verificationTrim in
// ~/.orbit/config.json without a code change.
//   • enabled                    — #4048 master kill-switch over ALL input trimming.
//                                    DEFAULT ON (trim is already live in prod). Set to
//                                    false for the manual rollback path: both passes
//                                    fall back to the exact pre-#4042 full-context
//                                    payloads. This is the documented revert lever.
//   • useTrimmedInputs           — feature flag for hunk/signature-only prompts.
//   • semanticDiffTargetTokens   — token cap for semantic_diff prompts.
//   • presenceCheckTargetTokens  — token cap for presence_check prompts.
//   • semanticDiffGuardrailMinSamples — min trimmed runs (and min baseline rows)
//                                    before the auto-revert guardrail can fire.
//   • semanticDiffRevertDropPct  — #4048 auto-revert threshold. When the rolling
//                                    trimmed flag rate drops MORE than this fraction
//                                    relative to the pre-trim baseline, the trim
//                                    auto-disables (full context) for 24h. Default 0.25
//                                    (25%). Configurable in (0,1).
//   • semanticDiffMaxChars        — legacy head+tail cap used when trimming is off.
//   • semanticDiffMinDiffLines    — skip semantic_diff when the diff changes fewer
//                                    lines than this (presence_check still runs).
//   • semanticDiffSkipLowComplexity — skip semantic_diff for low-complexity prompts.
export const DEFAULT_VERIFICATION_TRIM = {
  enabled: true,
  useTrimmedInputs: true,
  semanticDiffTargetTokens: 3000,
  presenceCheckTargetTokens: 4000,
  semanticDiffGuardrailMinSamples: 10,
  semanticDiffRevertDropPct: 0.25,
  semanticDiffMaxChars: 40000,
  semanticDiffMinDiffLines: 20,
  semanticDiffSkipLowComplexity: true,
  // #4080 — gate presence_check for low-complexity prompts (mirrors semanticDiffSkipLowComplexity).
  // Defaults to true (restrictive). Missing/malformed falls back to true per getVerificationTrimConfig.
  presenceCheckSkipLowComplexity: true,
};

// Resolve the verification-trim config from disk, clamping each value to a sane
// type and falling back to DEFAULT_VERIFICATION_TRIM for anything missing/invalid.
export function getVerificationTrimConfig(diskConfig) {
  const raw = diskConfig?.settings?.verificationTrim;
  const v = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const num = (x, d) => (Number.isFinite(Number(x)) && Number(x) > 0 ? Number(x) : d);
  // Fraction in the open interval (0,1); anything else falls back to the default.
  const frac = (x, d) => {
    const n = Number(x);
    return Number.isFinite(n) && n > 0 && n < 1 ? n : d;
  };
  return {
    enabled:
      v.enabled === false ? false
      : v.enabled === true ? true
      : DEFAULT_VERIFICATION_TRIM.enabled,
    useTrimmedInputs:
      v.useTrimmedInputs === false ? false
      : v.useTrimmedInputs === true ? true
      : DEFAULT_VERIFICATION_TRIM.useTrimmedInputs,
    semanticDiffTargetTokens: num(v.semanticDiffTargetTokens, DEFAULT_VERIFICATION_TRIM.semanticDiffTargetTokens),
    presenceCheckTargetTokens: num(v.presenceCheckTargetTokens, DEFAULT_VERIFICATION_TRIM.presenceCheckTargetTokens),
    semanticDiffGuardrailMinSamples: num(v.semanticDiffGuardrailMinSamples, DEFAULT_VERIFICATION_TRIM.semanticDiffGuardrailMinSamples),
    semanticDiffRevertDropPct: frac(v.semanticDiffRevertDropPct, DEFAULT_VERIFICATION_TRIM.semanticDiffRevertDropPct),
    semanticDiffMaxChars: num(v.semanticDiffMaxChars, DEFAULT_VERIFICATION_TRIM.semanticDiffMaxChars),
    semanticDiffMinDiffLines: num(v.semanticDiffMinDiffLines, DEFAULT_VERIFICATION_TRIM.semanticDiffMinDiffLines),
    semanticDiffSkipLowComplexity:
      v.semanticDiffSkipLowComplexity === false ? false
      : v.semanticDiffSkipLowComplexity === true ? true
      : DEFAULT_VERIFICATION_TRIM.semanticDiffSkipLowComplexity,
    // #4080 — missing or malformed value defaults to true (most restrictive: run checks).
    presenceCheckSkipLowComplexity:
      v.presenceCheckSkipLowComplexity === false ? false
      : v.presenceCheckSkipLowComplexity === true ? true
      : DEFAULT_VERIFICATION_TRIM.presenceCheckSkipLowComplexity,
  };
}

// ── #4071 — Configurable review timeouts ────────────────────────────────────
// The selected primary gets the first review window; the fallback gets the remaining
// overall budget when DeepSeek stalls or returns REVIEW_UNAVAILABLE.
export const DEFAULT_REVIEW_DEEPSEEK_TIMEOUT_MS = 120_000;
export const DEFAULT_REVIEW_OVERALL_TIMEOUT_MS = 150_000;
export const DEFAULT_REVIEW_TIMEOUTS = {
  reviewDeepseekTimeoutMs: DEFAULT_REVIEW_DEEPSEEK_TIMEOUT_MS,
  reviewOverallTimeoutMs: DEFAULT_REVIEW_OVERALL_TIMEOUT_MS,
};
export function getReviewTimeoutConfig(diskConfig) {
  const raw = diskConfig?.settings?.reviewTimeouts;
  const v = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const num = (x, d) => (Number.isFinite(Number(x)) && Number(x) > 0 ? Number(x) : d);
  const dsMs = num(v.reviewDeepseekTimeoutMs, DEFAULT_REVIEW_TIMEOUTS.reviewDeepseekTimeoutMs);
  const overallRaw = num(v.reviewOverallTimeoutMs, DEFAULT_REVIEW_TIMEOUTS.reviewOverallTimeoutMs);
  const overallMs = Math.max(overallRaw, dsMs + 1000);
  return { reviewDeepseekTimeoutMs: dsMs, reviewOverallTimeoutMs: overallMs };
}

// ── #3982 — Spend gate (two-threshold model) ────────────────────────────────
// Sivants-billed spend is governed by a soft cap and a hard ceiling:
//   • softCapUsd     — under this, Sivants-billed calls are subscription-covered
//                      (free). At/over it, calls fall through to Sivants Credits.
//   • hardCeilingUsd — at/over this, ALL Sivants spend (incl. credits) is blocked
//                      until a manual same-day override.
// BYOK and free/local Orbit ops are NEVER gated. Override any value via
// config.spendCap (or settings.spendCap) in ~/.orbit/config.json.
export const DEFAULT_SPEND_CAP = {
  enabled: true,
  softCapUsd: 5.00,      // owner default; subscriber default 0.50 pending verification
  hardCeilingUsd: 20.00,
  timezone: 'America/New_York',
  dayResetMode: 'calendar',
};

// Resolve the spendCap config from disk, clamping each value to a sane type and
// falling back to DEFAULT_SPEND_CAP for anything missing/invalid. Reads the
// top-level config.spendCap first, then settings.spendCap.
export function getSpendCapConfig(diskConfig) {
  const raw = (diskConfig?.spendCap && typeof diskConfig.spendCap === 'object' && !Array.isArray(diskConfig.spendCap))
    ? diskConfig.spendCap
    : (diskConfig?.settings?.spendCap && typeof diskConfig.settings.spendCap === 'object' && !Array.isArray(diskConfig.settings.spendCap))
      ? diskConfig.settings.spendCap
      : {};
  const num = (x, d) => (Number.isFinite(Number(x)) && Number(x) >= 0 ? Number(x) : d);
  return {
    enabled: raw.enabled === false ? false : DEFAULT_SPEND_CAP.enabled,
    softCapUsd: num(raw.softCapUsd, DEFAULT_SPEND_CAP.softCapUsd),
    hardCeilingUsd: num(raw.hardCeilingUsd, DEFAULT_SPEND_CAP.hardCeilingUsd),
    timezone: typeof raw.timezone === 'string' && raw.timezone.trim() ? raw.timezone.trim() : DEFAULT_SPEND_CAP.timezone,
    dayResetMode: raw.dayResetMode === 'rolling' ? 'rolling' : DEFAULT_SPEND_CAP.dayResetMode,
  };
}

// ── #4695 — Apollo chat rolling spend cap ───────────────────────────────────
// A short-window guard that is SEPARATE and ADDITIVE to the daily spend gate
// above. Apollo chat is scoped for brief operational tasks (fixing a git
// stash, "how does Image Studio work", navigating Orbit) — not sustained
// planning conversations. A small rolling cap over a trailing window is
// generous headroom for that intended use while catching abnormal usage.
//
// Unlike the daily cap this is a TRUE SLIDING SUM over the trailing
// windowHours of api_usage rows with call_type='apollo_chat' — not a
// fixed-bucket reset. It is scoped strictly to that one call_type; no other
// billed activity is affected. Override via config.apolloChatRollingCap (or
// settings.apolloChatRollingCap) in ~/.orbit/config.json.
export const DEFAULT_APOLLO_CHAT_ROLLING_CAP = {
  enabled: true,
  capUsd: 0.02,
  windowHours: 5,
};

// Resolve the Apollo chat rolling cap from disk, clamping each value and
// falling back to DEFAULT_APOLLO_CHAT_ROLLING_CAP for anything missing/invalid.
export function getApolloChatRollingCapConfig(diskConfig) {
  const raw = (diskConfig?.apolloChatRollingCap && typeof diskConfig.apolloChatRollingCap === 'object' && !Array.isArray(diskConfig.apolloChatRollingCap))
    ? diskConfig.apolloChatRollingCap
    : (diskConfig?.settings?.apolloChatRollingCap && typeof diskConfig.settings.apolloChatRollingCap === 'object' && !Array.isArray(diskConfig.settings.apolloChatRollingCap))
      ? diskConfig.settings.apolloChatRollingCap
      : {};
  const num = (x, d) => (Number.isFinite(Number(x)) && Number(x) > 0 ? Number(x) : d);
  return {
    enabled: raw.enabled === false ? false : DEFAULT_APOLLO_CHAT_ROLLING_CAP.enabled,
    capUsd: num(raw.capUsd, DEFAULT_APOLLO_CHAT_ROLLING_CAP.capUsd),
    windowHours: num(raw.windowHours, DEFAULT_APOLLO_CHAT_ROLLING_CAP.windowHours),
  };
}

// USD PER 1M TOKENS. Not display-only: the apollo_chat rolling spend cap, the
// Sivants dispatch allowlist, and queue cost imputation all compute against it.
//
// ⚠ THIS IS NOT THE ONLY PRICE TABLE, AND FOR MANY MODELS IT DOES NOT WIN. ⚠
// Orbit resolves an api_usage cost as:
//     PRICING_OVERRIDES (src/model-prices.js, USD per TOKEN)  -- consulted FIRST
//  -> this table                                              -- fallback only
// So for ANY model that also appears in PRICING_OVERRIDES, editing only this
// table is dead code for recorded cost. Overlapping models today:
// gemini-2.5-flash, gemini-3.1-flash-lite, gemini-3.5-flash, gemini-3.7-flash,
// claude-sonnet-4-6, claude-opus-4-7, claude-opus-4-8, claude-fable-5,
// claude-haiku-4-5, claude-haiku-5-5, deepseek-flash, deepseek-v4-pro,
// gpt-5.6-luna.
//
// This warning used to be attached to gemini-3.1-flash-lite alone. It was never
// generalized, and gpt-5.6-luna then drifted the same way: correct here, stale
// in PRICING_OVERRIDES, shadowed, and billed 3.75x high for ten days (#6618).
// The catalog-backed subset of PRICING_OVERRIDES is now derived from
// src/data/model-prices.json, and
// tests/model-pricing-consistency-6618.test.mjs fails on any new divergence.
export const DEFAULT_API_PRICING = {
  'claude-fable-5-2': { input: 8.00, output: 40.00, cachedInput: 0.20, cacheWriteInput: 10.00, cacheWrite1hInput: 16.00 },
  // #6618 moved no RATE here, only the comments above. #6619 DID move two:
  // claude-fable-5 ($5/$25 -> $10/$50) and gemini-3.5-flash-lite.cachedInput
  // ($0.05 -> $0.03), both against the providers' published pricing pages. The
  // stamp is bumped because the table genuinely changed — do not bump it for a
  // comment-only edit, which would rewrite every user's config.apiPricing for
  // nothing. Note that bumping the stamp does NOT refresh a user's existing
  // per-model rates; only a matching LEGACY_DEFAULT_API_PRICING entry does.
  _updatedAt: '2026-10-13',
  'gemini-2.5-flash-lite': { input: 0.10, output: 0.40 },
  'gemini-2.5-flash': { input: 0.30, output: 2.50 },
  'gemini-2.5-pro': { input: 1.25, output: 10.00 },
  // cachedInput per ai.google.dev/gemini-api/docs/pricing, "Gemini 3.1 Flash-Lite"
  // -> "Context caching price" ($0.025 / 1M text tokens, Standard tier). Verified
  // against the published page, not extrapolated from a sibling model.
  'gemini-3.1-flash-lite': { input: 0.25, output: 1.50, cachedInput: 0.025 },
  // Published pricing (verified 2026-07-22), replacing the launch-day estimate of 0.50/3.00.
  // That estimate ran ~67% high on input and 20% high on output, and because the apollo_chat
  // rolling spend gate computes against THIS table, it fired on a guided-onboarding run that
  // had actually spent $0.019 of its $0.02 cap. Estimates here are not display-only.
  // cachedInput corrected 2026-08-24 (#6619) from an unsourced $0.05 to the
  // published $0.03. Source: ai.google.dev/gemini-api/docs/pricing,
  // "Gemini 3.5 Flash-Lite" -> "Context caching price", Standard tier. (The
  // separate $1.00 / 1M tokens-per-hour cache STORAGE line is not modeled here,
  // same as gemini-3.1-flash-lite above.) MODEL_RATES already carried $0.03.
  'gemini-3.5-flash-lite': { input: 0.30, output: 2.50, cachedInput: 0.03 },
  'gemini-3.5-flash': { input: 1.50, output: 9.00, cachedInput: 0.15 },
  // Introductory pricing through 2026-12-31; $1.50/$7.50 begins 2027-01-01.
  'gemini-3.7-flash': { input: 0.75, output: 3.75, cachedInput: 0.075 },
  'gemini-3.8-flash': { input: 0.75, output: 3.75, cachedInput: 0.075 },
  // Gemini 4 Argon standard introductory rates through 2026-11-30; dated
  // service tiers are preserved in src/data/model-prices.json.
  'gemini-4-argon': { input: 2.00, output: 10.00, cachedInput: 0.10 },
  // Carbon introductory rates through 2026-11-30; the canonical catalog applies
  // Google's dated standard and Batch/Flex/Priority tiers for each event.
  'gemini-4-carbon': { input: 2.00, output: 10.00, cachedInput: 0.10 },
  // Hydrogen standard rates; model-prices.json preserves its Batch/Flex/Priority tiers.
  'gemini-helium': { input: 1.50, output: 7.50, cachedInput: 0.075 },
  'gemini-4-hydrogen': { input: 1.50, output: 7.50, cachedInput: 0.075 },
  // Neon standard rates; Batch/Flex/Priority remain named in the canonical catalog.
  'gemini-4-neon': { input: 3.00, output: 15.00, cachedInput: 0.15 },
  // DeepSeek off-peak base rates. peak-pricing.js applies the published 2x
  // weekday UTC multiplier during 01:00-04:00 and 06:00-10:00 UTC.
  'deepseek-flash': { input: 0.15, output: 0.60, cachedInput: 0.003 },
  // Keep the provider-accepted legacy Flash ids in the user config table so
  // existing saved rows migrate additively and never become unpriced.
  'deepseek-v4-flash': { input: 0.15, output: 0.60, cachedInput: 0.003 },
  'deepseek-v4-flash-vision-exp': { input: 0.15, output: 0.60, cachedInput: 0.003 },
  'deepseek-v4-pro': { input: 0.66, output: 1.98, cachedInput: 0.022 },
  // GPT-6 Astra official model page: $10/$1/$50 standard input/cache/output.
  // Long-context, cache-write, batch/flex, and fast-mode multipliers remain outside this flat table.
  'gpt-6-astra': { input: 10.00, output: 50.00, cachedInput: 1.00 },
  // GPT-6.2 Standard short-context rates; published request modes and context tiers are
  // recorded in src/data/model-prices.json instead of being collapsed here.
  'gpt-6.2-astra': { input: 8.00, output: 40.00, cachedInput: 0.40, cacheWriteInput: 10.00, cacheWrite12hInput: 20.00 },
  'gpt-6.3-astra': { input: 8.00, output: 40.00, cachedInput: 0.40, cacheWriteInput: 10.00, cacheWrite12hInput: 20.00 },
  'gpt-6.2-sol': { input: 2.00, output: 10.00, cachedInput: 0.10, cacheWriteInput: 2.50, cacheWrite12hInput: 5.00 },
  // GPT-6.1 Terra standard rates; long-context and service modes are tiered in model-prices.json.
  'gpt-6.1-terra': {
    input: 1.00, output: 5.00, cachedInput: 0.05, cacheWriteInput: 1.25, cacheWrite12hInput: 2.50,
    longContext: { input: 2.00, output: 7.50, cachedInput: 0.10, cacheWriteInput: 2.50, cacheWrite12hInput: 5.00 },
  },
  // GPT-6.1 Sol's top-level rate is its official standard short-context tier.
  // Long-context and cache-write prices stay explicit so API usage cannot
  // silently substitute one tier for the other.
  'gpt-6.1-sol': {
    input: 2.00, output: 10.00, cachedInput: 0.10, cacheWriteInput: 2.50,
    longContext: { input: 4.00, output: 15.00, cachedInput: 0.20, cacheWriteInput: 5.00 },
  },
  'gpt-6-sol': { input: 2.00, output: 10.00, cachedInput: 0.20 },
  'gpt-6-luna': { input: 0.10, output: 0.50, cachedInput: 0.01 },
  // OpenAI current model/compare pages: $4/$0.40/$20 standard input/cache/output.
  // This supersedes the $5/$30 GA rate #6619 verified on 2026-08-24; the catalog
  // (src/data/model-prices.json) carries the same $4/$20 and is canonical.
  'gpt-5.6-sol': { input: 4.00, output: 20.00, cachedInput: 0.40 },
  'gpt-5.6-terra': { input: 2.00, output: 12.00, cachedInput: 0.20 },
  // Matches src/data/model-prices.json and MODEL_RATES. PRICING_OVERRIDES held a
  // stale $0.75/$4.50 launch estimate here until #6618 and shadowed this value.
  'gpt-5.6-luna': { input: 0.20, output: 1.20, cachedInput: 0.02 },
  // Fable 5 is NOT Opus-tier priced. Both of Orbit's numbers for it were wrong:
  // $5/$25 here and in PRICING_OVERRIDES (Opus tier), $15/$75 in MODEL_RATES
  // (retired Opus 4.1 tier). Published 2026-08-24 at platform.claude.com/docs/
  // en/about-claude/pricing: $10 / MTok input, $50 / MTok output. All three
  // tables now carry $10/$50. See LEGACY_DEFAULT_API_PRICING for the migration
  // that lifts existing on-disk configs off the old $5/$25.
  // Fable 5.1 keeps that $10/$50 base and lowers cache reads to $0.25 / 1M.
  'claude-fable-5-1': { input: 10.00, output: 50.00, cachedInput: 0.25, cacheWriteInput: 12.50, cacheWrite1hInput: 20.00 },
  'claude-fable-5': { input: 10.00, output: 50.00, cachedInput: 1.00, cacheWriteInput: 12.50, cacheWrite1hInput: 20.00 },
  'claude-opus-5': { input: 5.00, output: 25.00, cachedInput: 0.50, cacheWriteInput: 6.25, cacheWrite1hInput: 10.00 },
  'claude-sonnet-5': { input: 2.00, output: 10.00, cachedInput: 0.20, cacheWriteInput: 2.50, cacheWrite1hInput: 4.00 },
  'claude-sonnet-5-5': { input: 2.00, output: 10.00, cachedInput: 0.10, cacheWriteInput: 2.50, cacheWrite1hInput: 4.00 },
  // MiniMax M3 permanent standard rate for <=512K context: $0.30/$1.20/$0.06 per 1M.
  // Context and priority variants remain provider-owned; no MiniMax proxy route is enabled.
  'minimax-m3': { input: 0.30, output: 1.20, cachedInput: 0.06 },
  'minimax-m3.1-flash': { input: 0.15, output: 0.60, cachedInput: 0.015 },
  // Claude Haiku 5.5: $0.10/$0.50 up to 100K prompt tokens and $0.50/$2.50
  // above 100K. Cache writes are $0.125/$0.625 (5m) and $0.20/$1.00 (1h);
  // batch processing halves every corresponding token rate.
  'claude-haiku-5-5': {
    input: 0.10, output: 0.50, cachedInput: 0.01, cacheWriteInput: 0.125, cacheWrite1hInput: 0.20,
    longContext: { input: 0.50, output: 2.50, cachedInput: 0.05, cacheWriteInput: 0.625, cacheWrite1hInput: 1.00 },
    batch: {
      shortContext: { input: 0.05, output: 0.25, cachedInput: 0.005, cacheWriteInput: 0.0625, cacheWrite1hInput: 0.10 },
      longContext: { input: 0.25, output: 1.25, cachedInput: 0.025, cacheWriteInput: 0.3125, cacheWrite1hInput: 0.50 },
    },
  },
  'claude-opus-4-6': { input: 5.00, output: 25.00, cachedInput: 0.50, cacheWriteInput: 6.25, cacheWrite1hInput: 10.00 },
  'claude-opus-4-7': { input: 5.00, output: 25.00, cachedInput: 0.50, cacheWriteInput: 6.25, cacheWrite1hInput: 10.00 },
  'claude-opus-4-8': { input: 5.00, output: 25.00, cachedInput: 0.50, cacheWriteInput: 6.25, cacheWrite1hInput: 10.00 },
  'claude-sonnet-4-5': { input: 3.00, output: 15.00, cachedInput: 0.30, cacheWriteInput: 3.75, cacheWrite1hInput: 6.00 },
  'claude-sonnet-4-6': { input: 3.00, output: 15.00, cachedInput: 0.30, cacheWriteInput: 3.75, cacheWrite1hInput: 6.00 },
  'claude-haiku-4-5': { input: 1.00, output: 5.00, cachedInput: 0.10, cacheWriteInput: 1.25, cacheWrite1hInput: 2.00 },
  'claude-haiku-4-5-20251001': { input: 1.00, output: 5.00, cachedInput: 0.10, cacheWriteInput: 1.25, cacheWrite1hInput: 2.00 },
  'grok-build-0.1': { input: 1.00, output: 2.00, cachedInput: 0.20 },
  'MiniMax-M4': { input: 0.80, output: 3.10, cachedInput: 0.05 },
  'MiniMax-M4-Highspeed': { input: 1.60, output: 6.20, cachedInput: 0.10 },
  'glm-5.4': { input: 1.40, output: 4.40, cachedInput: 0.26 },
  'glm-5.3': { input: 1.40, output: 4.40, cachedInput: 0.26 },
  // Official Z.AI GLM-5.3-Flash standard rates: $0.15 input, $0.03 cached input,
  // $0.50 output per 1M tokens.
  'glm-5.3-flash': { input: 0.15, output: 0.50, cachedInput: 0.03 },
  'glm-5.3-flashx': { input: 0.37, output: 1.25, cachedInput: 0.075 },
  'glm-5.2': { input: 1.40, output: 4.40, cachedInput: 0.26 },
  'glm-4.5': { input: 0.60, output: 2.20, cachedInput: 0.11 },
  // Meta Model API standard pricing; Wonder has no API Contributor mode.
  'muse-ember-1.1': { input: 0.07, output: 0.35, cachedInput: 0.002 },
  'muse-spark-1.3': { input: 1.25, output: 4.25, cachedInput: 0.15 },
  'muse-spark-1.3-contributor': { input: 0.10, output: 0.20, cachedInput: 0.002 },
  'muse-wonder-1.0': { input: 4.00, output: 20.00, cachedInput: 0.20 },
};

// Canonical model cost table for user-facing estimates. Values are USD per
// 1M tokens and must stay wired to DEFAULT_API_PRICING rather than a copied map.
export const COST_RATES = DEFAULT_API_PRICING;

// Generous lifecycle backstops. PTY stream activity and durable completion/git
// evidence remain the primary authorities; these deadlines only make abandoned
// rows eligible for the completion finalization coordinator.
export const DEFAULT_LIFECYCLE_STATE_DEADLINES_MS = Object.freeze({
  launching: 10 * 60_000,
  running: 48 * 60 * 60_000,
  finalizing: 5 * 60_000,
  evidence_incomplete: 30 * 60_000,
});

export function getLifecycleStateDeadlines(config = {}) {
  const overrides = config?.settings?.lifecycleStateDeadlinesMs;
  const result = { ...DEFAULT_LIFECYCLE_STATE_DEADLINES_MS };
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return result;
  for (const state of Object.keys(result)) {
    const value = Number(overrides[state]);
    if (Number.isFinite(value) && value >= 1_000) result[state] = Math.round(value);
  }
  return result;
}

// Whole-job coordinator Plan Review projections use a deliberately conservative,
// configurable per-subtask token estimate. This is not usage metering; it is only
// the pre-approval "what might this run cost?" projection shown before execution.
export const DEFAULT_COORDINATOR_COST_ESTIMATE = {
  inputTokensPerSubtask: 18000,
  outputTokensPerSubtask: 6000,
};

export function getCoordinatorCostEstimateConfig(diskConfig) {
  const raw = (diskConfig?.coordinatorCostEstimate && typeof diskConfig.coordinatorCostEstimate === 'object' && !Array.isArray(diskConfig.coordinatorCostEstimate))
    ? diskConfig.coordinatorCostEstimate
    : (diskConfig?.settings?.coordinatorCostEstimate && typeof diskConfig.settings.coordinatorCostEstimate === 'object' && !Array.isArray(diskConfig.settings.coordinatorCostEstimate))
      ? diskConfig.settings.coordinatorCostEstimate
      : {};
  const posInt = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
  };
  return {
    inputTokensPerSubtask: posInt(raw.inputTokensPerSubtask, DEFAULT_COORDINATOR_COST_ESTIMATE.inputTokensPerSubtask),
    outputTokensPerSubtask: posInt(raw.outputTokensPerSubtask, DEFAULT_COORDINATOR_COST_ESTIMATE.outputTokensPerSubtask),
  };
}

// Superseded default rates. applyApiPricingDefaults refreshes a user's on-disk
// config.apiPricing entry ONLY when it still matches the legacy values listed
// here — that is the sole mechanism by which a DEFAULT_API_PRICING correction
// reaches an existing install. A model corrected above but missing from this
// map is fixed for fresh configs and dead for everyone else.
const LEGACY_DEFAULT_API_PRICING = {
  _updatedAt: '2026-05-29',
  'gemini-2.5-flash': { input: 0.15, output: 0.60 },
  'gemini-2.5-pro': { input: 1.25, output: 5.00 },
  'gemini-3.1-flash-lite': { input: 0.10, output: 0.40 },
  'gemini-3.5-flash-lite': { input: 0.30, output: 2.50 }, // published 2026-07-22 (was a 0.20/0.80 estimate)
  'deepseek-flash': { input: 0.14, output: 0.28, cachedInput: 0.0028 },
  'deepseek-v4-flash': { input: 0.14, output: 0.28, cachedInput: 0.0028 },
  'deepseek-v4-pro': { input: 0.435, output: 0.87, cachedInput: 0.003625 },
  // #6619: the Opus-tier rate Fable 5 was wrongly given. Listing it here lets
  // the refresh lift existing configs to the published $10/$50. Once refreshed
  // the entry no longer matches this legacy row, so the migration reports no
  // further change and cannot turn every config READ into a WRITE.
  'claude-fable-5': { input: 5.00, output: 25.00 },
  // Expired GLM-5.3-Flash introductory rates through 2026-09-09. Listing them
  // here lifts existing configs to the current Z.AI standard $0.15/$0.03/$0.50.
  'glm-5.3-flash': { input: 0.075, output: 0.25, cachedInput: 0.015 },
};

// Default Gemini model per internal Sivants call type (#2745).
// Override via config.sivants_models in ~/.orbit/config.json or Dev Tools.
export const SIVANTS_MODEL_FALLBACK = 'gpt-6-luna';
export const SIVANTS_COVERED_MODEL_ALLOWLIST = Object.freeze([
  'gpt-6-luna',
  'gpt-5.6-luna',
  'claude-haiku-5-5',
  'deepseek-flash',
  'deepseek-v4-pro',
]);
export function isSivantsCoveredModel(model) {
  const normalized = String(model || '').trim();
  const canonical = normalized.toLowerCase().startsWith('deepseek')
    ? canonicalRegistryModelId('deepseek', normalized)
    : normalized;
  return SIVANTS_COVERED_MODEL_ALLOWLIST.includes(canonical);
}

export const SIVANTS_DEEPSEEK_TIER_MAP = {
  Low: 'deepseek-flash',
  High: 'deepseek-v4-pro',
};
// Automatic Apollo verdict work is intentionally independent of the user-facing
// DeepSeek tier picker. Reviews always use the covered Luna -> Haiku ladder;
// DeepSeek remains available only when a user selects it. (#8582 — evidence
// triage is agent work now and no longer dispatched.)
export const SIVANTS_AUTOMATIC_REVIEW_TRIAGE_CALL_TYPES = Object.freeze([
  'apollo_review',
]);
// Short, bounded background helpers have a fixed covered transport. Keep this
// separate from the user-configurable review tiers: these jobs are operational
// helpers, not a preference-controlled chat/review surface.
export const SIVANTS_HAIKU_HELPER_CALL_TYPES = Object.freeze([
  'presence_check',
  'semantic_diff',
  'qa_check',
  // #8614 — orbit_plan_check's gated model pass.
  'plan_check',
]);
export const SIVANTS_DEEPSEEK_CALLTYPE_TIER = {
  apollo_review: 'High',
  // #4691 — apollo_chat DEFAULT downgraded High → Low. Casual chat does not need
  // the pro-tier reasoning model, and defaulting to deepseek-v4-pro made every
  // turn needlessly expensive. Users can still explicitly pick DeepSeek V4 Pro
  // for chat via the Apollo model selector (settings.apolloModel), which always
  // wins over this tier default in _resolveApolloContextModel; that selection
  // stays under the same metered/capped accounting.
  apollo_chat: 'Low',
  code_impact: 'Low',
  qa_check: 'Low',
  // #3936 — split overloaded code_impact + label the former "other" bucket so
  // the API Usage panel can show true per-feature spend. Every callSivants call
  // site now bills under a distinct, descriptive callType; "other" is a true
  // last-resort that should essentially never be hit.
  other: 'Low',
  presence_check: 'Low',
  semantic_diff: 'Low',
  // #3957 — Settings → Vault API-key test path issues a one-off model-list call
  // to Anthropic/OpenAI to validate the key. Formerly billed under 'other'; now
  // a descriptive Low-tier callType so the API Usage panel attributes it.
  model_discovery: 'Low',
  // #8582 — sweep_fix_prompt, daily_summary, reference_delta, deploy_analysis,
  // handoff_summary and apollo_evidence_triage are agent work
  // items now (src/agent-work-kinds.js) and have no tier or model here.
};
export const SIVANTS_MODEL_DEFAULTS = {
  qa_check:                null,
  apollo_review:           null,
  code_impact:             null,
  other:                   null,
  apollo_chat:             null,
  // #3936 — new descriptive callTypes (see SIVANTS_DEEPSEEK_CALLTYPE_TIER note).
  presence_check:          null,
  semantic_diff:           null,
  // #3957 — Vault API-key validation model-list call (see tier map note).
  model_discovery:         null,
};

const SIVANTS_MODEL_CALL_ALIASES = {
  'qa-check': 'qa_check',
  'apollo-review': 'apollo_review',
  'code-impact': 'code_impact',
  'apollo-chat': 'apollo_chat',
  // #3936 — hyphen aliases for the new descriptive callTypes so hyphenated
  // call sites (e.g. legacy 'deploy-analysis') normalize cleanly.
  'presence-check': 'presence_check',
  'semantic-diff': 'semantic_diff',
  // #3989 — normalize the hyphenated audit-extraction call site so any legacy
  // caller still passing the hyphen form resolves to the registered key.
};

export function normalizeSivantsModelCallType(callType) {
  const key = typeof callType === 'string' ? callType.trim() : '';
  return SIVANTS_MODEL_CALL_ALIASES[key] || key;
}

export function getSivantsModelCallTypes() {
  return Object.keys(SIVANTS_MODEL_DEFAULTS);
}

export function getAvailableSivantsModels(pricing = DEFAULT_API_PRICING) {
  if (!pricing || typeof pricing !== 'object') return [];
  return Object.keys(pricing).filter((key) => key && !key.startsWith('_') && !isRetiredModel(key));
}

/**
 * Returns the list of selectable chat models derived from settings.modelState.
 * This is the single source of truth for model availability across Apollo picker,
 * Intelligence dropdowns, and the Model Selection panel.
 *
 * @param {object} config - the loaded Orbit config
 * @param {object} [options]
 * @param {boolean} [options.includeHidden=false] - include hidden (enabled:false) models
 * @param {boolean} [options.curatedOnly=false] - return only curated models
 * @param {string[]} [options.providers] - filter to specific providers
 * @param {string[]} [options.categories] - filter to specific categories (e.g. ['chat'])
 * @returns {Array<{ id, provider, displayName, curated, enabled, hidden, category, deprecated }>}
 */
export function getSelectableModelCatalog(config = {}, options = {}) {
  const { includeHidden = false, curatedOnly = false, providers, categories } = options;
  const modelState = config?.settings?.modelState;
  if (!modelState || typeof modelState !== 'object') return [];

  // modelState is deliberately stored as arrays keyed by provider. Flatten that
  // materialized per-provider state here; it is not a flat model-id map.
  return Object.entries(modelState)
    .flatMap(([provider, entries]) => {
      if (!Array.isArray(entries)) return [];
      return entries.map((entry) => {
        if (!entry || typeof entry !== 'object' || !entry.id) return null;
        const hidden = entry.hidden === true || entry.enabled === false;
        return {
          id: entry.id,
          provider: entry.provider || provider,
          displayName: entry.displayName || entry.id,
          curated: entry.curated === true,
          enabled: entry.enabled !== false,
          hidden,
          category: entry.category || 'chat',
          deprecated: entry.deprecated === true,
        };
      });
    })
    .filter((entry) => {
      if (!entry || isRetiredModel(entry.id)) return false;
      if (!includeHidden && entry.hidden) return false;
      if (curatedOnly && !entry.curated) return false;
      if (providers && !providers.includes(entry.provider)) return false;
      if (categories && !categories.includes(entry.category)) return false;
      return true;
    });
}

export function sanitizeSivantsModels(value, pricing = DEFAULT_API_PRICING) {
  const available = new Set(getAvailableSivantsModels(pricing));
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const out = {};
  for (const [callType, fallback] of Object.entries(SIVANTS_MODEL_DEFAULTS)) {
    const alias = callType.replace(/_/g, '-');
    const configured = Object.prototype.hasOwnProperty.call(input, callType)
      ? input[callType]
      : input[alias];
    const normalizedConfigured = normalizeOrbitLunaModel(configured);
    if (normalizedConfigured === null || normalizedConfigured === 'auto' || normalizedConfigured === 'default' || (fallback === null && normalizedConfigured === SIVANTS_MODEL_FALLBACK)) {
      out[callType] = null;
    } else {
      out[callType] = (typeof normalizedConfigured === 'string' && available.has(normalizedConfigured)) ? normalizedConfigured : fallback;
    }
  }
  return out;
}

export function applySivantsModelDefaults(config) {
  const before = JSON.stringify(config.sivants_models || null);
  config.sivants_models = sanitizeSivantsModels(config.sivants_models);
  return JSON.stringify(config.sivants_models) !== before;
}

// Returns the configured model for a Sivants internal call type.
// Reads diskConfig.sivants_models[callType] and falls back to defaults unless
// callers opt into preserving null/auto semantics.
export function getSivantsModel(callType, diskConfig, { honorNull = false } = {}) {
  const normalizedCallType = normalizeSivantsModelCallType(callType);
  const configured = diskConfig?.sivants_models?.[normalizedCallType] ?? diskConfig?.sivants_models?.[callType];
  if (honorNull && (configured === null || configured === undefined)) return null;
  if (typeof configured === 'string' && configured !== 'auto' && configured !== 'default') return isRetiredModel(configured) ? 'claude-haiku-5-5' : configured;
  return SIVANTS_MODEL_DEFAULTS[normalizedCallType] || SIVANTS_MODEL_FALLBACK;
}

// ============================================================================
// Orbit AI Engine — two independent tier pickers (#3899)
// ============================================================================
//
// Replaces the #3726 single "Model Routing" dropdown. Each tier is selected
// independently and is the single source of truth for the model that tier's
// call types use (Low: qa_check / code_impact; High:
// apollo_review / integrity_triage / prompt-review). Only Sivants-covered
// models are selectable so the gemini-3.5-flash spend regression (#3898) can
// never recur — GPT-6 Luna is the safe default for both tiers.
export const ORBIT_AI_LOW_TIER_MODELS = Object.freeze(['gpt-6-luna', 'claude-haiku-5-5', 'deepseek-flash']);
export const ORBIT_AI_HIGH_TIER_MODELS = Object.freeze(['gpt-6-luna', 'claude-haiku-5-5', 'deepseek-v4-pro']);
// Low-tier default + the universal safe-fallback when a value is off any allowlist.
export const ORBIT_AI_DEFAULT_TIER_MODEL = 'gpt-6-luna';
// High-tier default is Luna so fresh installs don't auto-enable DeepSeek.
// DeepSeek V4 Pro is still selectable in the High tier picker.
export const ORBIT_AI_HIGH_DEFAULT_TIER_MODEL = 'gpt-6-luna';
// Shared secondary rung for covered review and integrity-triage calls. Keeping
// this in settings.orbit_ai makes the entire review ladder operator-configured.
export const ORBIT_AI_REVIEW_FALLBACK_DEFAULT_MODEL = 'claude-haiku-5-5';

function _orbitAiTierAllowlist(tier) {
  return (tier === 'high' || tier === 'High') ? ORBIT_AI_HIGH_TIER_MODELS : ORBIT_AI_LOW_TIER_MODELS;
}

function _canonicalOrbitAiModel(model) {
  const raw = normalizeOrbitLunaModel(typeof model === 'string' ? model.trim() : '');
  return raw.toLowerCase().startsWith('deepseek')
    ? canonicalRegistryModelId('deepseek', raw)
    : raw;
}

// Per-tier DEFAULT model used when no selection exists or a value is off-list.
// Both tiers → GPT-6 Luna. (Superseded #3988's Flash-Lite/DeepSeek defaults;
// the constants below are the authority, not this comment.)
function _orbitAiTierDefault(tier) {
  return (tier === 'high' || tier === 'High') ? ORBIT_AI_HIGH_DEFAULT_TIER_MODEL : ORBIT_AI_DEFAULT_TIER_MODEL;
}

// Clamp a model to the tier's allowlist. Anything off-list (including any stray
// gemini-3.5-flash) falls back to the tier's default — GPT-6 Luna for both
// tiers — so an off-tier value can never leak.
export function clampOrbitAiTierModel(tier, model) {
  const allow = _orbitAiTierAllowlist(tier);
  const canonical = _canonicalOrbitAiModel(model);
  return allow.includes(canonical) ? canonical : _orbitAiTierDefault(tier);
}

// Derive the two tier models from the legacy #3726 single dropdown value
// (settings.sivantsDeepseekDispatcherEnabled). Used both by the migration and
// as a read-time fallback when settings.orbit_ai has not been written yet.
function _deriveOrbitAiFromLegacy(settings) {
  const deepseekOn = settings && settings.sivantsDeepseekDispatcherEnabled === true;
  return {
    low_tier_model: deepseekOn ? 'deepseek-flash' : ORBIT_AI_DEFAULT_TIER_MODEL,
    // With the legacy dispatcher flag off, BOTH tiers default to GPT-6 Luna
    // (ORBIT_AI_HIGH_DEFAULT_TIER_MODEL). #3988's DeepSeek V4 Pro high-tier
    // default applies only when that flag is on. Flash-Lite is never a tier
    // default and is used for a tier solely
    // when the operator picks it explicitly.
    high_tier_model: deepseekOn ? 'deepseek-v4-pro' : ORBIT_AI_HIGH_DEFAULT_TIER_MODEL,
    review_fallback_model: ORBIT_AI_REVIEW_FALLBACK_DEFAULT_MODEL,
  };
}

// Normalize an orbit_ai settings object to the locked schema, clamping both
// keys to their tier allowlists.
export function normalizeOrbitAiSettings(value) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const reviewFallback = _canonicalOrbitAiModel(input.review_fallback_model);
  return {
    low_tier_model: clampOrbitAiTierModel('low', typeof input.low_tier_model === 'string' ? input.low_tier_model : ''),
    high_tier_model: clampOrbitAiTierModel('high', typeof input.high_tier_model === 'string' ? input.high_tier_model : ''),
    review_fallback_model: [...ORBIT_AI_LOW_TIER_MODELS, ...ORBIT_AI_HIGH_TIER_MODELS].includes(reviewFallback)
      ? reviewFallback
      : ORBIT_AI_REVIEW_FALLBACK_DEFAULT_MODEL,
  };
}

// Read the configured model for a tier ('low' | 'high'). Reads settings.orbit_ai
// first; if absent (pre-migration config), derives from the legacy #3726 flag so
// resolution is correct even before the persisted migration runs. Always returns
// an allowlisted model (defaults to GPT-6 Luna for both tiers).
export function getOrbitAiTierModel(diskConfig, tier) {
  const settings = diskConfig?.settings || {};
  const key = (tier === 'high' || tier === 'High') ? 'high_tier_model' : 'low_tier_model';
  const orbitAi = settings.orbit_ai;
  let raw = orbitAi && typeof orbitAi === 'object' ? orbitAi[key] : null;
  if (typeof raw !== 'string' || !raw) {
    raw = _deriveOrbitAiFromLegacy(settings)[key];
  }
  return clampOrbitAiTierModel(tier, raw);
}

// ── #3913 — Coordinator advisor pass config ─────────────────────────────────
// The advisor is an optional second critic that revises the raw decompose plan
// before Plan Review. It NEVER executes or spawns anything. Default model is
// GPT-6 Luna routed through the Sivants dispatcher; Haiku is the
// covered-model fallback when Luna is unavailable. Claude Opus 5 is an opt-in
// for max quality and must use the user's Anthropic BYOK key, never Sivants coverage.
export const COORDINATOR_ADVISOR_DEFAULT_MODEL = 'gpt-6-luna';
export const COORDINATOR_ADVISOR_FALLBACK_MODEL = 'claude-haiku-5-5';
export const COORDINATOR_ADVISOR_OPUS_MODEL = 'claude-opus-5';
// This catalog owns both runtime validation and the Settings read model.
export const COORDINATOR_ADVISOR_MODEL_OPTIONS = Object.freeze([
  { id: COORDINATOR_ADVISOR_DEFAULT_MODEL, label: 'GPT-6 Luna', billingSource: 'sivants_covered' },
  { id: COORDINATOR_ADVISOR_FALLBACK_MODEL, label: 'Claude Haiku 5.5', billingSource: 'sivants_covered' },
  { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', billingSource: 'sivants_covered' },
  { id: COORDINATOR_ADVISOR_OPUS_MODEL, label: 'Claude Opus 5', billingSource: 'byok_anthropic' },
].map(Object.freeze));
export const COORDINATOR_ADVISOR_MODELS = Object.freeze(COORDINATOR_ADVISOR_MODEL_OPTIONS.map(option => option.id));

export function getCoordinatorAdvisorSettingsMetadata() {
  return {
    defaultModel: COORDINATOR_ADVISOR_DEFAULT_MODEL,
    fallbackModel: COORDINATOR_ADVISOR_FALLBACK_MODEL,
    models: COORDINATOR_ADVISOR_MODEL_OPTIONS,
    description: 'GPT-6 Luna, Claude Haiku 5.5 and DeepSeek V4 Pro are covered by Sivants. Haiku runs as a fallback if requested Luna or DeepSeek is unavailable. Claude Opus 5 requires your Anthropic BYOK key and is not covered by Sivants.',
  };
}

// Existing settings migration/save authority; no host-name inference or blanket
// Gemini rewrite. The repair option is supplied only by an authorized operation.
export function migrateCoordinatorAdvisorSettings(config, { repairIncompleteGpt6Transition = false } = {}) {
  if (!config || typeof config !== 'object') return false;
  config.settings ||= {};
  let changed = false;
  if (config.settings.coordinatorAdvisorModel == null || isRetiredModel(config.settings.coordinatorAdvisorModel)) {
    config.settings.coordinatorAdvisorModel = COORDINATOR_ADVISOR_DEFAULT_MODEL;
    changed = true;
  }
  if (repairIncompleteGpt6Transition && config._coordinatorAdvisorGpt6RepairCompleted !== true) {
    if (config.settings.coordinatorAdvisorModel === 'gemini-3.1-flash-lite') {
      config.settings.coordinatorAdvisorModel = COORDINATOR_ADVISOR_DEFAULT_MODEL;
    }
    // Top-level marker is outside the renderer's whole-settings saves. Future
    // supported choices survive both startup and repeated repair invocations.
    config._coordinatorAdvisorGpt6RepairCompleted = true;
    changed = true;
  }
  return changed;
}

// Clamp an advisor model to the allowlist; anything off-list falls back to the
// GPT-6 Luna default so a stray value can never pick an unintended model.
export function clampCoordinatorAdvisorModel(model) {
  const raw = typeof model === 'string' ? model.trim() : '';
  return COORDINATOR_ADVISOR_MODELS.includes(raw) ? raw : COORDINATOR_ADVISOR_DEFAULT_MODEL;
}

// Resolve { enabled, model } for the coordinator advisor pass from disk config.
// enabled defaults to true (on by default); model defaults to gpt-6-luna.
export function resolveCoordinatorAdvisorConfig(diskConfig) {
  const settings = diskConfig?.settings || {};
  const enabled = settings.coordinatorAdvisorEnabled !== false;
  const model = clampCoordinatorAdvisorModel(settings.coordinatorAdvisorModel);
  return { enabled, model };
}

// Migrate a settings object in place to the #3899 schema. Returns true if it
// mutated anything (so the caller can persist). Steps:
//   1. If orbit_ai is unset, map the #3726 single dropdown value to both tiers.
//   2. Otherwise re-normalize the existing keys (clamp off-list values).
//   3. Deprecate + delete the standalone promptReview.model / customModel keys —
//      the High tier picker is now the single source of truth (prevents the
//      #3898 divergence). promptReview.modes / apiKeyService are preserved.
//   4. Keep settings.sivantsDeepseekDispatcherEnabled in sync with the tiers so
//      the existing #3726 dispatcher wiring keeps working unchanged.
export function migrateOrbitAiSettings(settings) {
  if (!settings || typeof settings !== 'object') return false;
  let changed = false;

  const existing = settings.orbit_ai;
  const hasOrbitAi = existing && typeof existing === 'object' && !Array.isArray(existing)
    && (typeof existing.low_tier_model === 'string' || typeof existing.high_tier_model === 'string');

  let didInitialMigration = false;
  if (!hasOrbitAi) {
    settings.orbit_ai = _deriveOrbitAiFromLegacy(settings);
    changed = true;
    didInitialMigration = true;
  } else {
    const normalized = normalizeOrbitAiSettings(existing);
    if (JSON.stringify(normalized) !== JSON.stringify(existing)) {
      settings.orbit_ai = normalized;
      changed = true;
    }
  }

  // Deprecate + delete the standalone prompt-review model selection — a one-time
  // step at the initial migration only (the High tier picker is now the single
  // source of truth, and resolvePromptReviewModel no longer reads this key in
  // Sivants mode). Gating to the initial migration avoids churning the legacy
  // key off on every load when POST /config/settings re-adds the Flash-Lite
  // default via normalizePromptReviewSettings.
  if (didInitialMigration && settings.promptReview && typeof settings.promptReview === 'object' && !Array.isArray(settings.promptReview)) {
    if (Object.prototype.hasOwnProperty.call(settings.promptReview, 'model')) {
      delete settings.promptReview.model;
      changed = true;
    }
    if (Object.prototype.hasOwnProperty.call(settings.promptReview, 'customModel')) {
      delete settings.promptReview.customModel;
      changed = true;
    }
  }

  // Keep the legacy dispatcher flag in lockstep with the tier selections.
  const anyDeepseek = settings.orbit_ai.low_tier_model.startsWith('deepseek')
    || settings.orbit_ai.high_tier_model.startsWith('deepseek');
  if (settings.sivantsDeepseekDispatcherEnabled !== anyDeepseek) {
    settings.sivantsDeepseekDispatcherEnabled = anyDeepseek;
    changed = true;
  }

  return changed;
}

// BYOK validation against the #3899 schema. Evaluates, per tier, whether the
// configured model is Sivants-covered and whether BYOK is required/active. Both
// picker options are covered by the Sivants subscription, so BYOK is only
// "required" when the user is not signed into Sivants and has no review key.
export function getOrbitAiByokStatus(diskConfig, { hasSivantsJwt = false, hasReviewKey = false } = {}) {
  const evalTier = (tier) => {
    const model = getOrbitAiTierModel(diskConfig, tier);
    const sivantsCovered = _orbitAiTierAllowlist(tier).includes(model);
    const byokActive = !!hasReviewKey;
    const byokRequired = !sivantsCovered ? !byokActive : (!hasSivantsJwt && !byokActive);
    return {
      model,
      deepseek: model.startsWith('deepseek'),
      sivantsCovered,
      byokActive,
      byokRequired,
    };
  };
  return { low: evalTier('low'), high: evalTier('high') };
}

// Legacy review model aliases (#1950a). When DEFAULT_PROMPT_REVIEW_SETTINGS.model
// is renamed, add the old built-in name here so subscription auth still applies.
export const PROMPT_REVIEW_MODEL_ALIASES = {
  'gemini-3.1-flash-lite-preview': 'claude-haiku-5-5',
  'gpt-5.6-luna': 'gpt-6-luna',
};

export function normalizePromptReviewModel(model) {
  if (!model) return model;
  return isRetiredModel(model) ? 'claude-haiku-5-5' : (PROMPT_REVIEW_MODEL_ALIASES[model] || model);
}

// ============================================================================
// Model state — Settings → Model Selection (#1954b)
// ============================================================================
//
// Emergency bootstrap only: used for fresh installs with no network and no
// validated curated-model cache yet. This is not a maintained primary source.
// The validated server cache can recover curated entries during an outage;
// provider confirmation is still required before a recovered entry is current.
export const EMERGENCY_CURATED_MODELS_FALLBACK = REGISTRY_CURATED_MODELS;

export const CURATED_MODELS_CACHE_VERSION = 1;
export const CURATED_MODELS_SOURCE_URL = `${(process.env.SIVANTS_API_BASE_URL || process.env.SIVANTS_API_URL || 'https://api.sivants.com').replace(/\/+$/, '')}/api/models/curated/v1`;
export const CURATED_MODELS_CACHE_PATH = join(orbitDir, 'curated-models-cache.json');

let _curatedModels = _cloneCuratedModels(EMERGENCY_CURATED_MODELS_FALLBACK);
let _curatedModelsFetchInFlight = null;
let _curatedModelsSource = 'emergency';
let _curatedModelsCacheChecked = false;
let _curatedModelDisplayNames = {};
const _curatedModelListeners = new Set();

export function onCuratedModelsChanged(listener) {
  _curatedModelListeners.add(listener);
  return () => _curatedModelListeners.delete(listener);
}

function _notifyCuratedModelsChanged() {
  for (const listener of _curatedModelListeners) {
    try { listener(); } catch { /* a picker must not break catalog refresh */ }
  }
}

function _extractCuratedDisplayNames(payload) {
  const value = payload?.curatedModels || payload?.models || payload;
  const names = Object.create(null);
  for (const [provider, entries] of Object.entries(value || {})) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (entry && typeof entry === 'object' && typeof entry.id === 'string') {
        const name = entry.displayName || entry.name;
        if (typeof name === 'string' && name.trim()) {
          (names[provider] ||= Object.create(null))[entry.id.trim()] = name.trim();
        }
      }
    }
  }
  return names;
}

function _cloneCuratedModels(models) {
  const out = {};
  for (const [provider, ids] of Object.entries(models || {})) {
    out[provider] = Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === 'string' && id.trim() && !isRetiredModel(id)).map((id) => id.trim()))] : [];
  }
  return out;
}

function _normalizeCuratedModels(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const legacyAntigravityKey = ['gemini', 'cli'].join('-');
  const out = {};
  for (const [provider, ids] of Object.entries(value)) {
    const key = provider === legacyAntigravityKey ? 'antigravity' : provider;
    if (!Array.isArray(ids)) continue;
    const clean = [...new Set(ids.map((entry) => typeof entry === 'string' ? entry : entry?.id).filter((id) => typeof id === 'string' && id.trim() && !isRetiredModel(id)).map((id) => id.trim()))];
    if (clean.length > 0) out[key] = clean;
  }
  if (out[legacyAntigravityKey]) {
    out.antigravity = [...new Set([...(out.antigravity || []), ...out[legacyAntigravityKey]])];
    delete out[legacyAntigravityKey];
  }
  return Object.values(out).some((ids) => Array.isArray(ids) && ids.length > 0) ? out : null;
}

function _extractCuratedModelsPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  return _normalizeCuratedModels(payload.curatedModels || payload.models || payload);
}

function _validateCuratedModelsCache(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (!('version' in payload) || !payload.fetchedAt || !payload.sourceUrl) return null;
  const curatedModels = _normalizeCuratedModels(payload.curatedModels);
  if (!curatedModels) return null;
  return {
    version: payload.version,
    fetchedAt: String(payload.fetchedAt),
    sourceUrl: String(payload.sourceUrl),
    curatedModels,
    displayNames: _extractCuratedDisplayNames(payload),
  };
}

function _loadCuratedModelsFromCache() {
  _curatedModelsCacheChecked = true;
  try {
    const parsed = JSON.parse(readFileSync(CURATED_MODELS_CACHE_PATH, 'utf8'));
    const cache = _validateCuratedModelsCache(parsed);
    if (!cache) return null;
    _curatedModels = _cloneCuratedModels(cache.curatedModels);
    _curatedModelsSource = 'cache';
    _curatedModelDisplayNames = cache.displayNames;
    _notifyCuratedModelsChanged();
    return { ok: true, source: 'cache', cache };
  } catch {
    return null;
  }
}

function _writeCuratedModelsCache(curatedModels, sourceUrl) {
  const envelope = {
    version: CURATED_MODELS_CACHE_VERSION,
    fetchedAt: new Date().toISOString(),
    sourceUrl,
    curatedModels: Object.fromEntries(Object.entries(curatedModels).map(([provider, ids]) => [
      provider, ids.map(id => _curatedModelDisplayNames[provider]?.[id]
        ? { id, displayName: _curatedModelDisplayNames[provider][id] } : id),
    ])),
  };
  mkdirSync(orbitDir, { recursive: true });
  const tmp = `${CURATED_MODELS_CACHE_PATH}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(envelope, null, 2));
  renameSync(tmp, CURATED_MODELS_CACHE_PATH);
  return envelope;
}

function _useCuratedModelsFallback(reason) {
  const cache = _loadCuratedModelsFromCache();
  if (cache) return { ...cache, reason };
  _curatedModels = _cloneCuratedModels(EMERGENCY_CURATED_MODELS_FALLBACK);
  _curatedModelsSource = 'emergency';
  _curatedModelDisplayNames = {};
  _notifyCuratedModelsChanged();
  return { ok: true, source: 'emergency', reason };
}

function _startCuratedModelsFetch(sourceUrl) {
  if (_curatedModelsFetchInFlight) return _curatedModelsFetchInFlight;
  _curatedModelsFetchInFlight = fetch(sourceUrl, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  })
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      const curatedModels = _extractCuratedModelsPayload(payload);
      if (!curatedModels) throw new Error('invalid curated models payload');
      _curatedModels = _cloneCuratedModels(curatedModels);
      _curatedModelsSource = 'remote';
      _curatedModelDisplayNames = _extractCuratedDisplayNames(payload);
      _notifyCuratedModelsChanged();
      const cache = _writeCuratedModelsCache(curatedModels, sourceUrl);
      return { ok: true, source: 'remote', cache };
    })
    .finally(() => {
      _curatedModelsFetchInFlight = null;
    });
  return _curatedModelsFetchInFlight;
}

export function getCuratedModels() {
  return _cloneCuratedModels(_curatedModels);
}

export function getCuratedModelsForProvider(provider) {
  if (!_curatedModelsCacheChecked && _curatedModelsSource !== 'remote') _loadCuratedModelsFromCache();
  return Array.isArray(_curatedModels?.[provider]) ? [..._curatedModels[provider]] : [];
}

export function getCuratedModelCandidatesForProvider(provider) {
  return getCuratedModelsForProvider(provider).map(id => ({
    id, ...(_curatedModelDisplayNames[provider]?.[id]
      ? { displayName: _curatedModelDisplayNames[provider][id] } : {}),
  }));
}

function _curatedModelsSnapshot(value) {
  if (!value) return getCuratedModels();
  return _extractCuratedModelsPayload(value) || _normalizeCuratedModels(value) || {};
}

function _curatedModelsForProviderFrom(snapshot, provider) {
  return Array.isArray(snapshot?.[provider]) ? [...snapshot[provider]] : [];
}

export async function refreshCuratedModelCandidates({ timeoutMs = 1500, sourceUrl = CURATED_MODELS_SOURCE_URL } = {}) {
  const fetchPromise = _startCuratedModelsFetch(sourceUrl);
  fetchPromise.catch(() => {});
  const timeoutPromise = new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
    timer.unref?.();
  });
  try {
    const result = await Promise.race([fetchPromise, timeoutPromise]);
    if (result?.timedOut) return _useCuratedModelsFallback('timeout');
    return result;
  } catch (err) {
    return _useCuratedModelsFallback(err?.message || 'fetch failed');
  }
}

export const MODEL_STATE_PROVIDERS = ['anthropic', 'openai', 'google', 'deepseek', 'minimax', 'moonshot', 'xai', 'meta', 'zhipu', 'antigravity'];

// Used for category grouping only. NEVER consulted to decide auto-enable —
// curated promotion is exclusively driven by provider-confirmed membership in
// the current curated candidate list.
export function classifyModelCategory(id) {
  const s = String(id || '').toLowerCase();
  if (/audio/.test(s))                return 'audio';
  if (/realtime/.test(s))             return 'realtime';
  if (/tts|text-to-speech/.test(s))   return 'tts';
  if (/image|dall-e|imagen/.test(s))  return 'image';
  if (/robotics/.test(s))             return 'robotics';
  if (/transcribe|whisper/.test(s))   return 'transcribe';
  if (/embed/.test(s))                return 'embedding';
  return 'chat';
}

// Per-model state schema:
//   { id, provider, category, enabled, curated, lastSeenAt, deprecated,
//     discoveryStatus, selectionChanged,
//     notifiedAt, dismissedAt }
//
//   enabled: true (user enabled) | false (user hidden) | null (undecided / dismissed)
//   curated: true if in the validated curated cache or confirmed in API
//   lastSeenAt: ISO timestamp, refreshed every time the API includes this id
//   deprecated: previously seen but missing from the latest successful API response
//   discoveryStatus: 'unconfirmed' (cache only) | 'confirmed' | 'retired'
//   selectionChanged: true once a user explicitly changed the checkbox
//   notifiedAt: when the "new model available" notification first surfaced
//     (set once per model, never changed after first set)
//   dismissedAt: when the user dismissed the new-model notification
//     (separate from notifiedAt so dismissal stays durable across future refreshes)
//
// Global precedence rule (applies everywhere): enabled:false wins over
// curated:true in every view filter. A hidden model is hidden in Curated and
// All views, regardless of its curated value. It is visible ONLY in Hidden view.
export function applyModelStateMigration(config) {
  if (!config.settings) config.settings = {};
  const settings = config.settings;
  const modelLists = settings.modelLists && typeof settings.modelLists === 'object'
    ? settings.modelLists
    : {};
  const hideList = Array.isArray(settings.modelHideList) ? settings.modelHideList : [];
  const hideSet = new Set(hideList);
  const now = new Date().toISOString();

  const nextState = (settings.modelState && typeof settings.modelState === 'object')
    ? settings.modelState
    : {};
  let retiredRemoved = false;

  for (const provider of MODEL_STATE_PROVIDERS) {
    if (Array.isArray(nextState[provider])) {
      const current = nextState[provider];
      nextState[provider] = current.filter(entry => !isRetiredModel(entry?.id));
      retiredRemoved ||= nextState[provider].length !== current.length;
    }
    retiredRemoved ||= Array.isArray(modelLists[provider]) && modelLists[provider].some(id => isRetiredModel(id));
    if (Array.isArray(nextState[provider]) && nextState[provider].length > 0) continue;
    const ids = Array.isArray(modelLists[provider]) ? modelLists[provider] : [];
    nextState[provider] = ids.filter(id => !isRetiredModel(id)).map((id) => ({
      id,
      provider,
      category: classifyModelCategory(id),
      // Precedence rule on migration: enabled:false wins over curated candidate
      // membership. Refresh will later set curated:true once the API confirms
      // the id, but enabled stays sticky.
      enabled: hideSet.has(id) ? false : null,
      curated: false,
      lastSeenAt: now,
      deprecated: false,
      notifiedAt: null,
      dismissedAt: null,
    }));
  }

  for (const provider of MODEL_STATE_PROVIDERS) {
    if (!Array.isArray(nextState[provider])) nextState[provider] = [];
  }

  settings.modelState = nextState;
  const seeded = seedCuratedModelStateFromCache(config);
  if (retiredRemoved) rebuildLegacyModelMirrors(config);
  return retiredRemoved || seeded;
}

// Recover catalog entries from the last validated server curated-model cache.
// A cache entry is deliberately stale until a provider confirms it again, but
// it remains available and curated so a temporary vault/auth outage cannot
// erase the user's curated catalog. Entries retired by a successful provider
// refresh are already deprecated and are never re-curated here.
export function seedCuratedModelStateFromCache(config) {
  if (!_curatedModelsCacheChecked) _loadCuratedModelsFromCache();
  if (!config?.settings || (_curatedModelsSource !== 'cache' && _curatedModelsSource !== 'remote')) return false;

  const settings = config.settings;
  const hidden = new Set(Array.isArray(settings.modelHideList) ? settings.modelHideList : []);
  const now = new Date().toISOString();
  let changed = false;

  for (const provider of MODEL_STATE_PROVIDERS) {
    const curatedIds = _curatedModelsForProviderFrom(_curatedModels, provider);
    if (curatedIds.length === 0) continue;
    const list = Array.isArray(settings.modelState?.[provider]) ? settings.modelState[provider] : [];
    const byId = new Map(list.map((entry) => [entry.id, entry]));

    for (const id of curatedIds) {
      const existing = byId.get(id);
      if (existing) {
        // Do not revive a model a successful discovery retired, or alter a
        // user's explicitly-hidden model.
        if (!existing.deprecated && existing.enabled !== false && !existing.curated) {
          existing.curated = true;
          changed = true;
        }
        continue;
      }

      const isHidden = hidden.has(id);
      list.push({
        id,
        provider,
        category: classifyModelCategory(id),
        // A curated cache is the operational default until a provider can
        // confirm it. Mark it active rather than rendering an undecided
        // checkbox solely because discovery is temporarily unavailable.
        enabled: isHidden ? false : true,
        curated: !isHidden,
        lastSeenAt: now,
        // Cache membership is not evidence that a provider removed a model.
        // Keep that distinct from a model omitted by a successful API fetch.
        deprecated: false,
        discoveryStatus: 'unconfirmed',
        selectionChanged: false,
        notifiedAt: null,
        dismissedAt: null,
      });
      changed = true;
    }
    settings.modelState[provider] = list;
  }

  if (changed) rebuildLegacyModelMirrors(config);
  return changed;
}

// Apply an additive refresh of modelState for one provider, given the fresh
// list of model IDs from the provider API. Mutates config in place.
//
// Rules:
//   • For each id in apiIds: update lastSeenAt, clear deprecated, refresh
//     category, upgrade curated:true when the provider-confirmed id is also in
//     the curated candidate list.
//   • New curated id: insert with enabled:true, curated:true (silent — no
//     notification).
//   • New non-curated chat id: insert with enabled:null, curated:false,
//     notifiedAt:now (will surface in the notification UI).
//   • New non-chat id: insert with enabled:null, curated:false, no notify.
//   • Existing models missing from the current curated candidate list have only
//     curated cleared; enabled / dismissedAt / notifiedAt are NEVER overwritten.
//   • Local models not in apiIds: marked deprecated:true (enabled unchanged).
//
// After mutating modelState, rebuilds legacy mirrors (modelLists and
// modelHideList) so existing UI helpers continue to work without changes.
export function refreshProviderModelState(config, provider, apiIds, { curatedModels = null, fetchSucceeded = true } = {}) {
  applyModelStateMigration(config);
  // A missing key, transport error, or invalid response is not an empty
  // catalog. Leave both legacy lists and modelState exactly as they were.
  if (!fetchSucceeded) return;
  const list = config.settings.modelState[provider] || [];
  const apiSet = new Set(apiIds);
  const curatedSet = new Set(_curatedModelsForProviderFrom(_curatedModelsSnapshot(curatedModels), provider));
  const now = new Date().toISOString();
  const byId = new Map(list.map((m) => [m.id, m]));

  for (const id of apiIds.filter(id => !isRetiredModel(id))) {
    const existing = byId.get(id);
    if (existing) {
      const wasUnconfirmedCacheEntry = existing.discoveryStatus === 'unconfirmed'
        || (existing.deprecated === true && !existing.discoveryStatus);
      existing.lastSeenAt = now;
      existing.deprecated = false;
      existing.discoveryStatus = 'confirmed';
      existing.category = classifyModelCategory(id);
      if (curatedSet.has(id)) {
        existing.curated = true;
        // A recovered cache entry becomes a normal curated model once its
        // provider confirms it. Never override an explicit hidden choice.
        if (wasUnconfirmedCacheEntry && existing.enabled === null) existing.enabled = true;
      }
      // Never touch enabled, dismissedAt, notifiedAt on existing entries.
    } else {
      const inCurated = curatedSet.has(id);
      const category = classifyModelCategory(id);
      const entry = {
        id,
        provider,
        category,
        enabled: inCurated ? true : null,
        curated: inCurated,
        lastSeenAt: now,
        deprecated: false,
        discoveryStatus: 'confirmed',
        selectionChanged: false,
        notifiedAt: (!inCurated && category === 'chat') ? now : null,
        dismissedAt: null,
      };
      list.push(entry);
      byId.set(id, entry);
    }
  }

  for (const entry of list) {
    if (entry.curated && !curatedSet.has(entry.id)) entry.curated = false;
    if (!apiSet.has(entry.id)) {
      // A cache-seeded model was never observed in a provider response, so an
      // omission cannot truthfully say it was removed. Only retire an ID that
      // an earlier successful discovery explicitly confirmed.
      if (entry.discoveryStatus === 'confirmed') {
        entry.deprecated = true;
        entry.discoveryStatus = 'retired';
      } else {
        entry.deprecated = false;
        entry.discoveryStatus = 'unconfirmed';
      }
    }
    if (isBlockedTierModel(entry.id)) {
      entry.enabled = false;
      entry.curated = false;
      entry.deprecated = true;
    }
  }

  config.settings.modelState[provider] = list;
  rebuildLegacyModelMirrors(config);
}

// #7628 — a pinned picker entry rides in the same `modelHideList` array as a hidden
// one, prefixed. Nothing else may write this prefix, and `stripModelHideListPins`
// below is the only reader, so a model id can never be mistaken for a pin (no model
// id begins with `pin:`). The prefix exists because the alternative was a second
// preference store for one boolean per model.
export const MODEL_PIN_PREFIX = 'pin:';

/** The pins carried in a `modelHideList` value, in order. */
export function stripModelHideListPins(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry) => typeof entry === 'string' && entry.startsWith(MODEL_PIN_PREFIX))
    .map((entry) => entry.slice(MODEL_PIN_PREFIX.length))
    .filter(Boolean);
}

// Re-derive legacy modelLists and modelHideList from the authoritative
// modelState so any helper that still reads the old shapes stays correct.
export function rebuildLegacyModelMirrors(config) {
  if (!config.settings) config.settings = {};
  if (!config.settings.modelState) return;
  if (!config.settings.modelLists || typeof config.settings.modelLists !== 'object') {
    config.settings.modelLists = {};
  }
  const hidden = [];
  for (const provider of MODEL_STATE_PROVIDERS) {
    const list = config.settings.modelState[provider] || [];
    config.settings.modelLists[provider] = list.map((m) => m.id).sort();
    for (const m of list) {
      if (m.enabled === false) hidden.push(m.id);
    }
  }
  // #7628 — the derived set is the HIDDEN models. Pins are not derived from
  // modelState (a Go model has no modelState row), so they are preserved rather than
  // recomputed; dropping them here is what would make a pin last exactly until the
  // next model-list save.
  const pins = stripModelHideListPins(config.settings.modelHideList).map((id) => `${MODEL_PIN_PREFIX}${id}`);
  config.settings.modelHideList = [...new Set([...hidden, ...pins])];
}

// Normalize an incoming modelState payload from the dashboard. Drops unknown
// providers and unknown fields, coerces shapes, leaves user intent intact.
export function normalizeModelState(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  for (const provider of MODEL_STATE_PROVIDERS) {
    const raw = Array.isArray(value[provider]) ? value[provider] : [];
    const seen = new Set();
    const list = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!id || isRetiredModel(id) || seen.has(id)) continue;
      seen.add(id);
      const enabled =
        entry.enabled === true ? true :
        entry.enabled === false ? false : null;
      list.push({
        id,
        provider,
        category: typeof entry.category === 'string' ? entry.category : classifyModelCategory(id),
        enabled: isBlockedTierModel(id) ? false : enabled,
        curated: isBlockedTierModel(id) ? false : entry.curated === true,
        lastSeenAt: typeof entry.lastSeenAt === 'string' ? entry.lastSeenAt : new Date().toISOString(),
        deprecated: isBlockedTierModel(id) ? true : entry.deprecated === true,
        discoveryStatus: isBlockedTierModel(id)
          ? 'retired'
          : (entry.discoveryStatus === 'confirmed' || entry.discoveryStatus === 'retired' || entry.discoveryStatus === 'unconfirmed'
            ? entry.discoveryStatus
            : (entry.deprecated === true ? 'unconfirmed' : 'confirmed')),
        selectionChanged: entry.selectionChanged === true,
        notifiedAt: typeof entry.notifiedAt === 'string' ? entry.notifiedAt : null,
        dismissedAt: typeof entry.dismissedAt === 'string' ? entry.dismissedAt : null,
      });
    }
    out[provider] = list;
  }
  return out;
}

function _tierCatalogEntries(config) {
  const entries = [];
  const state = config?.settings?.modelState;
  if (state && typeof state === 'object') {
    for (const [provider, list] of Object.entries(state)) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) entries.push({ provider, ...entry });
    }
  }
  return entries;
}

function _knownCuratedTierModels(config, curated = getCuratedModels()) {
  const known = new Map();
  for (const [provider, ids] of Object.entries(curated || {})) {
    for (const id of Array.isArray(ids) ? ids : []) {
      if (id && !isBlockedTierModel(id)) known.set(id, provider);
    }
  }
  for (const entry of _tierCatalogEntries(config)) {
    const canonicalId = entry?.provider
      ? canonicalRegistryModelId(entry.provider, entry.id)
      : entry?.id;
    if (entry?.id && entry.curated === true && entry.enabled !== false
        && entry.deprecated !== true && (entry.category || 'chat') === 'chat'
        && !isBlockedTierModel(entry.id)) {
      known.set(canonicalId, entry.provider);
    }
  }
  return known;
}

/**
 * Resolve and validate one model tier without mutating config.
 * Explicit `custom` values are user-confirmed by definition. Discovered ids
 * are trusted only after curation; an unsafe primary is substituted with a
 * safe configured fallback/default, or blocked when none exists.
 */
export function resolveValidatedTierModel(config, tier, tierConfig = null, curatedModels = getCuratedModels()) {
  const cfg = tierConfig || config?.modelTiers?.[tier] || {};
  const custom = typeof cfg.custom === 'string' ? cfg.custom.trim() : '';
  const requestedModel = custom || (typeof cfg.model === 'string' ? cfg.model.trim() : '');
  if (requestedModel === 'claude-fable-5-1') return {
    allowed: true, model: 'claude-fable-5-2', provider: 'anthropic', substituted: true, reason: 'retired-model',
    warning: retiredModelNotice(requestedModel),
  };
  if (isRetiredModel(requestedModel)) return {
    allowed: false, model: null, provider: null, substituted: false, reason: 'retired-model',
    warning: retiredModelNotice(requestedModel),
  };
  const known = _knownCuratedTierModels(config, curatedModels);
  const isKnown = (model) => !!model && known.has(model) && !isBlockedTierModel(model);
  const canonicalizeKnownModel = (model) => {
    const provider = String(cfg.provider || '').trim().toLowerCase()
      || (String(model || '').toLowerCase().startsWith('deepseek') ? 'deepseek' : '');
    return provider ? canonicalRegistryModelId(provider, model) : model;
  };
  // #7628 — an OpenCode Go tier's model is an `opencode-go/<id>` entry from the
  // operator's own Go subscription. It is NOT a curated chat model, so the curated
  // registry cannot vouch for it and `isKnown` below is always false for it. Falling
  // through would substitute the tier's safe default — a per-token provider model —
  // which is precisely the substitution that would let a tier labelled OpenCode Go
  // run somewhere else. So this tier is validated by shape only, and fails closed:
  // an id that is not `opencode-go/...` is refused rather than healed onto another
  // provider. Whether the id can be launched is settled at the launch gate against
  // the live Go catalogue, never here.
  if (String(cfg.provider || '').trim().toLowerCase() === OPENCODE_GO_PROVIDER_ID) {
    if (/^opencode-go\//i.test(requestedModel)) {
      return {
        allowed: true, model: requestedModel, provider: OPENCODE_GO_PROVIDER_ID,
        substituted: false, warning: null, reason: 'user-confirmed-opencode-go',
      };
    }
    return {
      allowed: false,
      model: null,
      provider: null,
      substituted: false,
      reason: 'unknown-or-uncurated',
      warning: `Tier "${tier}" is OpenCode Go but its model "${requestedModel || '(unset)'}" is not an opencode-go/ id, and Orbit will not substitute a per-token provider for a subscription tier. `
        + 'Choose a model from the OpenCode Go list in Settings → Model Tiers.',
    };
  }
  if (String(cfg.provider || '').trim().toLowerCase() === COMMAND_CODE_PROVIDER_ID) {
    if (requestedModel) {
      return {
        allowed: true, model: requestedModel, provider: COMMAND_CODE_PROVIDER_ID,
        substituted: false, warning: null, reason: 'commandcode-cli-model',
      };
    }
    return {
      allowed: false,
      model: null,
      provider: null,
      substituted: false,
      reason: 'unknown-or-uncurated',
      warning: `Tier "${tier}" uses Command Code but has no model. Choose a model reported by commandcode --list-models in Settings → Model Tiers.`,
    };
  }
  const explicitCustomProvider = ['custom', 'local', 'ollama', 'lmstudio'].includes(String(cfg.provider || '').toLowerCase());
  if (custom || (explicitCustomProvider && requestedModel)) {
    return { allowed: true, model: requestedModel, provider: cfg.provider || 'custom', substituted: false, warning: null, reason: 'user-confirmed-custom' };
  }
  const canonicalRequestedModel = canonicalizeKnownModel(requestedModel);
  if (isKnown(canonicalRequestedModel)) {
    return { allowed: true, model: canonicalRequestedModel, provider: cfg.provider || known.get(canonicalRequestedModel) || null, substituted: false, warning: null, reason: 'curated' };
  }

  const fallback = typeof cfg.fallbackModel === 'string' ? cfg.fallbackModel.trim() : '';
  const canonicalFallback = canonicalizeKnownModel(fallback);
  // A fallback the operator configured is used as configured. Signed-in
  // detection only knows anthropic/openai/google, so it must not veto a
  // deepseek, grok, minimax or local fallback; it only chooses the substitute
  // when no fallback is configured.
  const configuredFallbackUsable = isKnown(canonicalFallback);
  const signedIn = configuredFallbackUsable ? null : resolveSignedInProviders(config);
  const tierDefault = configuredFallbackUsable
    ? null
    : pickSignedInTierSubstitute(tier, { signedIn, isKnown });
  const substitute = configuredFallbackUsable
    ? { model: canonicalFallback, provider: known.get(canonicalFallback), source: 'configured fallback' }
    : (tierDefault
      ? { ...tierDefault, source: signedIn ? 'signed-in provider default' : 'known-good tier default' }
      : null);
  const badModel = requestedModel || '(unset)';
  if (!substitute) {
    const signedInNote = signedIn
      ? ` None of your signed-in providers (${[...signedIn].join(', ')}) has a model for this tier.`
      : '';
    return {
      allowed: false,
      model: null,
      provider: null,
      substituted: false,
      reason: 'unknown-or-uncurated',
      warning: `Tier "${tier}" resolved to unknown/uncurated model "${badModel}" and no safe substitute is available.`
        + `${signedInNote} Choose a model in ${tierSettingPath(tier)}.`,
    };
  }
  return {
    allowed: true,
    model: substitute.model,
    provider: substitute.provider,
    substituted: true,
    reason: 'unknown-or-uncurated',
    warning: `Tier "${tier}" model "${badModel}" is unknown/uncurated; using ${substitute.source} "${substitute.model}".`,
  };
}

/** One-time additive boot repair for unsafe tier ids and the known bad model. */
export function applyUnsafeModelTierSelfHeal(config) {
  let changed = false;
  const warnings = [];
  const now = new Date().toISOString();
  const openai = config?.settings?.modelState?.openai;
  if (Array.isArray(openai)) {
    let bad = openai.find((entry) => entry?.id === 'codex-auto-review');
    if (!bad) {
      bad = { id: 'codex-auto-review', provider: 'openai', category: 'chat', lastSeenAt: null, notifiedAt: null, dismissedAt: now };
      openai.push(bad);
      changed = true;
    }
    if (bad.enabled !== false || bad.curated !== false || bad.deprecated !== true) {
      bad.enabled = false;
      bad.curated = false;
      bad.deprecated = true;
      bad.dismissedAt = bad.dismissedAt || now;
      changed = true;
    }
  }

  for (const [tier, cfg] of Object.entries(config?.modelTiers || {})) {
    if (!cfg || typeof cfg !== 'object') continue;
    const configuredModel = typeof cfg.model === 'string' ? cfg.model.trim() : '';
    // The known incident id gets the tier's canonical safe default at boot,
    // even when the compromised profile also supplied a fallback.
    const validationCfg = isBlockedTierModel(configuredModel)
      ? { ...cfg, fallbackModel: null }
      : cfg;
    const result = resolveValidatedTierModel(config, tier, validationCfg);
    if (!result.allowed || !result.substituted) continue;
    const previous = cfg.custom || cfg.model || '(unset)';
    delete cfg.custom;
    cfg.model = result.model;
    if (result.provider) cfg.provider = result.provider;
    warnings.push(`[model-tiers] boot self-heal ${tier}: ${previous} -> ${result.model} (${result.reason})`);
    changed = true;
  }
  if (changed) rebuildLegacyModelMirrors(config);
  return { changed, warnings };
}

/**
 * Merge modelTiers defaults into a config object (in-place).
 * Only fills in missing tiers — does not overwrite user customizations.
 */
export function applyModelTierDefaults(config) {
  if (!config.modelTiers) config.modelTiers = {};
  for (const [tier, def] of Object.entries(DEFAULT_MODEL_TIERS)) {
    if (!config.modelTiers[tier]) {
      config.modelTiers[tier] = { ...def };
    } else {
      if (config.modelTiers[tier].fallbackModel === undefined) {
        config.modelTiers[tier].fallbackModel = null;
      }
    }
  }
}

// Onboarding first-launch flags (#2361). Non-destructive — only fills in
// keys that are missing so the onboarding flow's own writes (set by the
// first-launch overlay and Phase 1c) are never clobbered on a later load.
export const DEFAULT_FIRST_LAUNCH_FLAGS = {
  firstLaunchAttempted: false,
  firstLaunchCompleted: false,
  alphaCodeAccepted: false,
  resumeBannerSuppressed: false,
  resumeBannerDismissCount: 0,
};

export const DEFAULT_ONBOARDING_CONFIG = {
  userChoices: {
    pieces: null,
    vibe: null,
    themeToggle: null,
    celebration: null,
  },
  pathChosen: null,
  qubicArcCompleted: false,
  foundationCompleted: false,
  agentSetupPending: false,
};

/**
 * Merge first-launch onboarding flag defaults into a config object (in-place).
 * Only fills in keys that are absent — never overwrites an existing value.
 */
export function applyFirstLaunchDefaults(config) {
  for (const [key, def] of Object.entries(DEFAULT_FIRST_LAUNCH_FLAGS)) {
    if (config[key] === undefined) config[key] = def;
  }
}

export function applyOnboardingDefaults(config) {
  if (!config.onboarding || typeof config.onboarding !== 'object') config.onboarding = {};
  if (!config.onboarding.userChoices || typeof config.onboarding.userChoices !== 'object') {
    config.onboarding.userChoices = {};
  }
  for (const [key, def] of Object.entries(DEFAULT_ONBOARDING_CONFIG.userChoices)) {
    if (config.onboarding.userChoices[key] === undefined) config.onboarding.userChoices[key] = def;
  }
  for (const [key, def] of Object.entries(DEFAULT_ONBOARDING_CONFIG)) {
    if (key === 'userChoices') continue;
    if (config.onboarding[key] === undefined) config.onboarding[key] = def;
  }
}

export const AGENT_HARNESS_PERMISSION_SCHEMA_VERSION = 2;

// #6449 — one-time upgrade behavior is intentionally different from fresh-install
// defaults. Existing Orbit installations already ran queued coding agents with
// autonomous authority, so native harnesses are migrated to explicit Full access.
// A config created by this version starts at Ask and must be elevated by the user.
export function migrateAgentHarnessPermissions(config, { freshInstall = false } = {}) {
  let changed = false;
  if (!config.settings || typeof config.settings !== 'object' || Array.isArray(config.settings)) {
    config.settings = {};
    changed = true;
  }
  const settings = config.settings;
  if (Number(settings.agentHarnessPermissionSchemaVersion) >= AGENT_HARNESS_PERMISSION_SCHEMA_VERSION) return changed;
  const existing = settings.agentHarnesses && typeof settings.agentHarnesses === 'object'
    ? settings.agentHarnesses : {};
  const permissionPosture = freshInstall ? 'ask' : 'full-access';
  settings.agentHarnesses = { ...existing };
  for (const runner of ['codewhale', 'grok', 'muse', 'opencode']) {
    const current = existing[runner] && typeof existing[runner] === 'object' ? existing[runner] : {};
    settings.agentHarnesses[runner] = {
      permissionPosture,
      executionBoundary: 'workspace-only',
      ...current,
    };
  }
  settings.agentHarnessPermissionSchemaVersion = AGENT_HARNESS_PERMISSION_SCHEMA_VERSION;
  changed = true;
  return changed;
}

export function applyDailySumDefaults(config) {
  if (!config.dailySum || typeof config.dailySum !== 'object') config.dailySum = {};
  if (config.dailySum.weeklyRecord === undefined) config.dailySum.weeklyRecord = null;
}

export // Two pricing entries are the same when every rate they mention is numerically
// equal. Used to keep the legacy-refresh below from reporting a change it did
// not make.
function _samePricingEntry(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  for (const rateKey of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (Number(a[rateKey]) !== Number(b[rateKey])) return false;
  }
  return true;
}

// MUST return true only when config actually changed. loadConfig calls
// saveConfig whenever any migration reports a change, so a migration that
// reports one every time turns every READ into a WRITE.
//
// This one did. The legacy-refresh test asks "are this model's rates still at
// the LEGACY defaults?" by iterating the LEGACY keys only. For
// gemini-3.5-flash-lite the legacy rates (input 0.30, output 2.50) are
// identical to the current defaults — the newer table only ADDED cachedInput.
// So the test stayed true after every refresh, the entry was rewritten with the
// value it already held, and `changed` came back true on every single load.
//
// Measured: loadConfig() rewrote ~125KB of byte-identical config on every call,
// taking the config write lock each time. Under load that starved the lock,
// stalled the Electron main process ~19s, and crashed with
// "Timed out waiting for config write lock" out of _pollMemtraceStatus.
export function applyApiPricingDefaults(config) {
  let changed = false;
  if (!config.apiPricing || typeof config.apiPricing !== 'object' || Array.isArray(config.apiPricing)) {
    config.apiPricing = {};
    changed = true;
  }
  for (const [key, value] of Object.entries(DEFAULT_API_PRICING)) {
    if (!Object.prototype.hasOwnProperty.call(config.apiPricing, key)) {
      config.apiPricing[key] = typeof value === 'object' && value !== null ? { ...value } : value;
      changed = true;
    } else if (key === '_updatedAt' && config.apiPricing[key] !== value) {
      config.apiPricing[key] = value;
      changed = true;
    } else if (typeof value === 'object' && value !== null) {
      const current = config.apiPricing[key];
      const legacy = LEGACY_DEFAULT_API_PRICING[key];
      if (current && typeof current === 'object' && !Array.isArray(current)) {
        let shouldRefresh = false;
        if (legacy && typeof legacy === 'object') {
          shouldRefresh = Object.entries(legacy).every(([rateKey, rateValue]) => Number(current[rateKey]) === Number(rateValue));
        }
        if (shouldRefresh && !_samePricingEntry(current, value)) {
          config.apiPricing[key] = { ...value };
          changed = true;
        } else if (value.cachedInput !== undefined && current.cachedInput === undefined) {
          config.apiPricing[key] = { ...current, cachedInput: value.cachedInput };
          changed = true;
        }
      }
    }
  }
  return changed;
}

export function applyPromptReviewDefaults(config) {
  if (!config.settings) config.settings = {};
  // UI-only model picker filter. Server-side tier routing must continue to read modelTiers directly.
  if (!Array.isArray(config.settings.modelHideList)) config.settings.modelHideList = [];
  const current = config.settings.promptReview || {};
  const mode = (value, fallback) => ['skip', 'auto', 'manual'].includes(value) ? value : fallback;
  const next = {
    ...DEFAULT_PROMPT_REVIEW_SETTINGS,
    ...current,
    model: normalizeOrbitLunaModel(current.model || DEFAULT_PROMPT_REVIEW_SETTINGS.model),
    enabled: current.enabled === false ? false : DEFAULT_PROMPT_REVIEW_SETTINGS.enabled,
    modes: {
      low: mode(current.modes?.low, DEFAULT_PROMPT_REVIEW_SETTINGS.modes.low),
      medium: mode(current.modes?.medium, DEFAULT_PROMPT_REVIEW_SETTINGS.modes.medium),
      high: mode(current.modes?.high, DEFAULT_PROMPT_REVIEW_SETTINGS.modes.high),
      // No shipped default: an install with no saved ludicrous mode falls
      // back to High at resolution time (modes.ludicrous ?? modes.high ??
      // 'manual' — see resolvePromptReviewPolicy), not a forced 'manual' here.
      ludicrous: mode(current.modes?.ludicrous, undefined),
    },
    apiKeyService: DEFAULT_PROMPT_REVIEW_SETTINGS.apiKeyService,
  };
  const changed = JSON.stringify(config.settings.promptReview || {}) !== JSON.stringify(next);
  config.settings.promptReview = next;
  return changed;
}

export function applyBenchmarkReviewDefaults(config) {
  const current = config.benchmarkReview && typeof config.benchmarkReview === 'object' && !Array.isArray(config.benchmarkReview)
    ? config.benchmarkReview
    : {};
  const next = {
    ...DEFAULT_BENCHMARK_REVIEW_SETTINGS,
    ...current,
    model: isRetiredModel(current.model) ? DEFAULT_BENCHMARK_REVIEW_SETTINGS.model : normalizeOrbitLunaModel(current.model || DEFAULT_BENCHMARK_REVIEW_SETTINGS.model),
    ...(isRetiredModel(current.model) ? { provider: DEFAULT_BENCHMARK_REVIEW_SETTINGS.provider } : {}),
    ...(isRetiredModel(current.fallbackModel) ? { fallbackProvider: DEFAULT_BENCHMARK_REVIEW_SETTINGS.fallbackProvider, fallbackModel: DEFAULT_BENCHMARK_REVIEW_SETTINGS.fallbackModel } : {}),
  };
  const changed = JSON.stringify(config.benchmarkReview || {}) !== JSON.stringify(next);
  config.benchmarkReview = next;
  return changed;
}

export function applyUpdatesDefaults(config) {
  let changed = false;
  const current = config.updates && typeof config.updates === 'object' && !Array.isArray(config.updates)
    ? config.updates
    : {};
  if (config.updates !== current) changed = true;
  const next = {
    ...DEFAULT_UPDATES_SETTINGS,
    ...current,
    autoUpdate: current.autoUpdate === false ? false : DEFAULT_UPDATES_SETTINGS.autoUpdate,
  };
  if (JSON.stringify(config.updates || {}) !== JSON.stringify(next)) changed = true;
  config.updates = next;
  return changed;
}

export function applyGoogleCliRunnerDefault(config) {
  if (!config.settings) config.settings = {};
  config.settings.googleCliRunner = 'antigravity';
}

// PTY-backed agent runner. Top-level on the global server config so the queue
// runner can branch between PTY-backed agent spawns and the headless pipe
// path. Missing or malformed values default to PTY; an explicit boolean false
// remains the only opt-out.
export function applyPTYAgentsDefault(config) {
  if (config.usePTYAgents !== undefined) return false;
  config.usePTYAgents = true;
  return true;
}

const APOLLO_LEGACY_PREFIX = 'fl' + 'ash';
const RETIRED_FEED_SETTING_SUFFIX = ['Milestone', 'Cards'].join('');
const RETIRED_FEED_ROOT_FIELDS = [
  ['milestone', 'Cards'].join(''),
  ['milestone', 'Metadata'].join(''),
  ['dismissed', 'Milestone', 'Cards'].join(''),
];
const APOLLO_SETTINGS_MIGRATION_MAP = {
  [`${APOLLO_LEGACY_PREFIX}UseOwnKey`]: 'apolloUseOwnKey',
  [`${APOLLO_LEGACY_PREFIX}WindowOnCompletion`]: 'apolloWindowOnCompletion',
  [`${APOLLO_LEGACY_PREFIX}WindowOnStuck`]: 'apolloWindowOnStuck',
  [`${APOLLO_LEGACY_PREFIX}FunctionalPresence`]: 'apolloFunctionalPresence',
  [`${APOLLO_LEGACY_PREFIX}SemanticDiff`]: 'apolloSemanticDiff',
  [`${APOLLO_LEGACY_PREFIX}AuditExtraction`]: 'apolloAuditExtraction',
  [`${APOLLO_LEGACY_PREFIX}ThinkingLevel`]: 'apolloThinkingLevel',
  [`${APOLLO_LEGACY_PREFIX}Model`]: 'apolloModel',
};

function _apolloKeyForLegacyKey(key) {
  if (!key || !key.startsWith(APOLLO_LEGACY_PREFIX)) return null;
  return `apollo${key.slice(APOLLO_LEGACY_PREFIX.length)}`;
}

function migrateLegacySettingsToApollo(config) {
  if (!config || config._apolloMigrated === true) return false;

  let changed = false;
  const settings = config.settings && typeof config.settings === 'object' ? config.settings : null;
  if (settings) {
    const dynamicKeys = Object.keys(settings).filter((key) => key.startsWith(APOLLO_LEGACY_PREFIX));
    for (const oldKey of dynamicKeys) {
      const newKey = APOLLO_SETTINGS_MIGRATION_MAP[oldKey] || _apolloKeyForLegacyKey(oldKey);
      if (!newKey) continue;
      if (!Object.prototype.hasOwnProperty.call(settings, newKey)) {
        settings[newKey] = settings[oldKey];
      }
      delete settings[oldKey];
      changed = true;
    }
  }

  const legacyRoot = config[APOLLO_LEGACY_PREFIX];
  if (legacyRoot && typeof legacyRoot === 'object') {
    config.apollo = { ...(config.apollo || {}) };
    for (const [key, value] of Object.entries(legacyRoot)) {
      if (!Object.prototype.hasOwnProperty.call(config.apollo, key)) {
        config.apollo[key] = value;
      }
    }
    delete config[APOLLO_LEGACY_PREFIX];
    changed = true;
  }

  config._apolloMigrated = true;
  return true;
}

function _isRetiredFeedKey(key) {
  const normalized = String(key || '').replace(/[^a-z]/gi, '').toLowerCase();
  return normalized.startsWith(APOLLO_LEGACY_PREFIX)
    && normalized.includes('milestone')
    && normalized.includes('card');
}

export function purgeRetiredMilestoneFeedData(config, {
  dismissedPath = join(orbitDir, ['milestone', 'cards', 'dismissed.json'].join('-')),
  exists = existsSync,
  remove = unlinkSync,
} = {}) {
  if (!config || typeof config !== 'object') {
    return { changed: false, removedKeys: [], removedFile: false };
  }
  const removedKeys = [];
  const removeKey = (owner, key, path) => {
    if (!owner || typeof owner !== 'object' || !Object.prototype.hasOwnProperty.call(owner, key)) return;
    delete owner[key];
    removedKeys.push(path);
  };

  for (const key of RETIRED_FEED_ROOT_FIELDS) removeKey(config, key, key);
  for (const key of Object.keys(config)) {
    if (_isRetiredFeedKey(key)) removeKey(config, key, key);
  }

  const settings = config.settings;
  if (settings && typeof settings === 'object') {
    const retiredApolloSetting = `apollo${RETIRED_FEED_SETTING_SUFFIX}`;
    removeKey(settings, retiredApolloSetting, `settings.${retiredApolloSetting}`);
    for (const key of Object.keys(settings)) {
      if (_isRetiredFeedKey(key)) removeKey(settings, key, `settings.${key}`);
    }
  }

  for (const [rootName, rootValue] of [
    [APOLLO_LEGACY_PREFIX, config[APOLLO_LEGACY_PREFIX]],
    ['apollo', config.apollo],
  ]) {
    if (!rootValue || typeof rootValue !== 'object') continue;
    for (const key of Object.keys(rootValue)) {
      const normalized = key.replace(/[^a-z]/gi, '').toLowerCase();
      if (normalized.includes('milestone') && normalized.includes('card')) {
        removeKey(rootValue, key, `${rootName}.${key}`);
      }
    }
  }

  let removedFile = false;
  try {
    if (exists(dismissedPath)) {
      remove(dismissedPath);
      removedFile = true;
    }
  } catch {
    // Best-effort cleanup: a locked legacy file cannot restore data into config.
  }
  return { changed: removedKeys.length > 0 || removedFile, removedKeys, removedFile };
}

function removeRetiredApolloSettings(config) {
  const settings = config?.settings;
  if (!settings || typeof settings !== 'object') return false;
  let changed = false;
  for (const key of [
    'apolloRoadmapMaintenance',
    'apolloDriftDetection',
    `${APOLLO_LEGACY_PREFIX}RoadmapMaintenance`,
    `${APOLLO_LEGACY_PREFIX}DriftDetection`,
  ]) {
    if (Object.prototype.hasOwnProperty.call(settings, key)) {
      delete settings[key];
      changed = true;
    }
  }
  return changed;
}

function applyVaultSecurityDefaults(config) {
  let changed = false;
  if (!config.vault || typeof config.vault !== 'object' || Array.isArray(config.vault)) {
    config.vault = {};
    changed = true;
  }
  if (typeof config.vault.maskGetByDefault !== 'boolean') {
    config.vault.maskGetByDefault = true;
    changed = true;
  }
  return changed;
}

function applyMissingProjectPromptNumberSeeds(config) {
  let changed = false;
  for (const project of Object.values(config?.projects || {})) {
    if (isBuildOnlyProject(project)) continue;
    const raw = project?.nextPromptNumber;
    const current = typeof raw === 'number'
      ? raw
      : (typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN);
    if (Number.isFinite(current) && current > 0) continue;
    seedProjectNextPromptNumber(project);
    changed = true;
  }
  return changed;
}

/**
 * Load the config file. Returns a default config object if not found.
 * modelTiers defaults are merged in automatically on every load.
 * Every caller receives a private mutable copy.
 * @returns {object}
 */
// HOTPATH-002 / #7424 — retain loadConfig()'s private-copy contract while also
// caching a deeply frozen parsed snapshot for peekConfig(). A profile against
// the current 208,759-byte config measured 252ms of JSON parsing and a 297ms
// worst event-loop hold across 500 hot reads. Directory notifications
// invalidate immediately; watchFile covers dropped/coalesced rename
// notifications; a bounded synchronous mtime check remains as the final
// correctness backstop rather than caching forever.
export const CONFIG_CACHE_STAT_REVALIDATE_MS = 5_000;
export const CONFIG_CACHE_WATCHFILE_INTERVAL_MS = 250;
const CONFIG_CACHE_UNWATCHED_REVALIDATE_MS = 100;
let _configCache = null; // { sig, json, value, source }
let _configCacheDirty = true;
let _configCacheValidatedAt = 0;
let _configDirectoryWatcher = null;
let _configFileWatcherActive = false;
const _configCacheMetrics = {
  cacheHits: 0,
  diskReads: 0,
  statChecks: 0,
  invalidations: 0,
  watcherInvalidations: 0,
  internalWrites: 0,
};

function _configSignature() {
  _configCacheMetrics.statChecks += 1;
  const st = statSync(getConfigPath());
  return `${st.mtimeMs}:${st.size}`;
}

function _deepFreezeConfigSnapshot(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Reflect.ownKeys(value)) _deepFreezeConfigSnapshot(value[child]);
  return Object.freeze(value);
}

function _cacheConfigSnapshot(config, sig, { json = null, source = 'disk-read' } = {}) {
  const serialized = json == null ? JSON.stringify(config) : String(json);
  _configCache = {
    sig,
    json: serialized,
    // Parse the exact serialized representation once when the cache changes.
    // This both detaches caller-owned references and guarantees peekConfig()
    // observes the same value that a later disk read would return.
    value: _deepFreezeConfigSnapshot(JSON.parse(serialized)),
    source,
  };
  _configCacheDirty = false;
  _configCacheValidatedAt = Date.now();
}

function _cloneCachedConfig() {
  _configCacheMetrics.cacheHits += 1;
  return JSON.parse(_configCache.json);
}

/**
 * Return the current shared parsed config without cloning it.
 *
 * Mutation contract: the snapshot and every nested object/array are frozen.
 * Read-only hot paths may retain it only until the next cache invalidation;
 * writers must continue to use loadConfig()/saveConfig() or mutateConfig().
 */
export function peekConfig() {
  const fresh = _freshConfigIfStale();
  if (_configCache?.value) {
    _configCacheMetrics.cacheHits += 1;
    return _configCache.value;
  }
  return _deepFreezeConfigSnapshot(structuredClone(fresh));
}

// Mutation listener for the /status semantic revision: every config
// invalidation (internal saveConfig write-through lands here via the directory
// watcher; external CLI writes land here via watch/watchFile) is a real config
// mutation, so the server can bump its status revision without ever polling.
// Registered via DI so config.js never imports server state. Invocation never
// throws — mirrors the queue-mutation listener convention (#3507).
let _configInvalidationListener = null;
export function setConfigInvalidationListener(fn) {
  _configInvalidationListener = typeof fn === 'function' ? fn : null;
}

export function invalidateConfigCache({ drop = false, source = 'explicit' } = {}) {
  if (drop) _configCache = null;
  _configCacheDirty = true;
  _configCacheValidatedAt = 0;
  _configCacheMetrics.invalidations += 1;
  if (source === 'watch' || source === 'watch-file') _configCacheMetrics.watcherInvalidations += 1;
  if (_configInvalidationListener) {
    try { _configInvalidationListener(source); } catch { /* never throw from a mutation path */ }
  }
}

function _ensureConfigCacheWatchers() {
  const target = getConfigPath();
  if (!_configDirectoryWatcher && existsSync(dirname(target))) {
    try {
      _configDirectoryWatcher = watch(dirname(target), { persistent: false, encoding: 'utf8' }, (_event, filename) => {
        const observed = filename == null ? null : basename(String(filename));
        if (observed == null || observed.toLowerCase() === basename(target).toLowerCase()) {
          invalidateConfigCache({ source: 'watch' });
        }
      });
      _configDirectoryWatcher.on('error', () => {
        try { _configDirectoryWatcher?.close(); } catch { /* best effort */ }
        _configDirectoryWatcher = null;
        invalidateConfigCache({ source: 'watch' });
      });
      _configDirectoryWatcher.unref?.();
    } catch { _configDirectoryWatcher = null; }
  }
  if (!_configFileWatcherActive) {
    try {
      watchFile(target, { persistent: false, interval: CONFIG_CACHE_WATCHFILE_INTERVAL_MS }, (current, previous) => {
        if (current.mtimeMs !== previous.mtimeMs || current.size !== previous.size || current.ino !== previous.ino) {
          invalidateConfigCache({ source: 'watch-file' });
        }
      });
      _configFileWatcherActive = true;
    } catch { _configFileWatcherActive = false; }
  }
}

export function getConfigCacheDiagnostics() {
  return {
    ..._configCacheMetrics,
    cached: _configCache != null,
    dirty: _configCacheDirty,
    directoryWatcherActive: _configDirectoryWatcher != null,
    fileWatcherActive: _configFileWatcherActive,
    revalidateMs: _configDirectoryWatcher || _configFileWatcherActive
      ? CONFIG_CACHE_STAT_REVALIDATE_MS
      : CONFIG_CACHE_UNWATCHED_REVALIDATE_MS,
  };
}

export function resetConfigCacheForTests() {
  try { _configDirectoryWatcher?.close(); } catch { /* best effort */ }
  _configDirectoryWatcher = null;
  if (_configFileWatcherActive) {
    try { unwatchFile(getConfigPath()); } catch { /* best effort */ }
  }
  _configFileWatcherActive = false;
  _configCache = null;
  _configCacheDirty = true;
  _configCacheValidatedAt = 0;
  for (const key of Object.keys(_configCacheMetrics)) _configCacheMetrics[key] = 0;
}

export function loadConfig() {
  _ensureConfigCacheWatchers();
  const now = Date.now();
  const revalidateMs = _configDirectoryWatcher || _configFileWatcherActive
    ? CONFIG_CACHE_STAT_REVALIDATE_MS
    : CONFIG_CACHE_UNWATCHED_REVALIDATE_MS;
  if (_configCache && !_configCacheDirty && now - _configCacheValidatedAt < revalidateMs) {
    return _cloneCachedConfig();
  }
  let sig = null;
  try {
    sig = _configSignature();
    if (_configCache && !_configCacheDirty && _configCache.sig === sig) {
      _configCacheValidatedAt = now;
      return _cloneCachedConfig();
    }
  } catch { /* config absent — fall through, sig stays null (no caching) */ }
  let cfg;
  let freshInstall = false;
  try {
    const raw = readFileSync(getConfigPath(), 'utf8');
    _configCacheMetrics.diskReads += 1;
    cfg = JSON.parse(raw);
  } catch {
    freshInstall = true;
    cfg = {
      port: 4853,
      global_context_dir: _globalContextDir,
      projects: {},
      tokenOptimizations: {
        enabled: true,
        maxThinkingTokensLow: 5000,
        maxThinkingTokensMedium: 15000,
        subagentModel: 'haiku',
        outputFiltering: true,
      },
    };
  }
  validateProjectRoles(cfg);
  const migratedProjectStableIds = ensureProjectStableIds(cfg, { orbitDataDir: getOrbitDir() });
  validateWorkspaceBranchSettings(cfg);
  applyModelTierDefaults(cfg);
  const migratedPromptReview = applyPromptReviewDefaults(cfg);
  const migratedOrbitAiSettings = migrateOrbitAiSettings(cfg.settings);
  const migratedCoordinatorAdvisor = migrateCoordinatorAdvisorSettings(cfg);
  const migratedBenchmarkReview = applyBenchmarkReviewDefaults(cfg);
  const migratedUpdates = applyUpdatesDefaults(cfg);
  applyGoogleCliRunnerDefault(cfg);
  const migratedPTY = applyPTYAgentsDefault(cfg);
  const migratedModelState = applyModelStateMigration(cfg);
  const unsafeTierHeal = applyUnsafeModelTierSelfHeal(cfg);
  for (const warning of unsafeTierHeal.warnings) _logToOrbit(warning);
  applyFirstLaunchDefaults(cfg);
  applyOnboardingDefaults(cfg);
  const migratedAgentHarnessPermissions = migrateAgentHarnessPermissions(cfg, { freshInstall });
  const migratedPlatformPreambles = migratePlatformAgentPreambles(cfg, { log: _logToOrbit });
  const disengagedGuidedOnboarding = disengageInactiveGuidedOnboarding(cfg, {
    log: (message) => _logToOrbit(message),
  });
  applyDailySumDefaults(cfg);
  const migratedProjectSettingDefaults = applyProjectSettingDefaults(cfg);
  const migratedProjectConfigDefaults = applyProjectConfigDefaults(cfg);
  const migratedDiscordSettings = applyDiscordSettingsDefaults(cfg);
  const migratedLegacyMobileMacNodeUrl = migrateLegacyMobileMacNodeUrl(cfg);
  const migratedHandoffDefaultModes = migrateHandoffDefaultModes(cfg);
  const migratedProjectsRoot = ensureCanonicalProjectsRoot(cfg);
  let syncedMemtraceProjectsRoot = false;
  // 'named' is an explicit, registry-backed group of repos with its own data dir
  // (`memtrace start --workspace <NAME>`), used to scope the index to the few
  // repos actually in play instead of every repo under the projects root. Like
  // 'single' it must survive this sync, which otherwise force-rewrites any
  // non-'parent' mode back to the canonical root on every config load — silently
  // undoing the setting.
  const _memtraceModeOptsOutOfRootSync = cfg.memtrace?.workspaceMode === 'single'
    || cfg.memtrace?.workspaceMode === 'named';
  if (!_memtraceModeOptsOutOfRootSync) {
    const canonicalRoot = resolveCanonicalProjectsRoot(cfg);
    if (!cfg.memtrace || typeof cfg.memtrace !== 'object') cfg.memtrace = {};
    if (cfg.memtrace.workspaceMode !== 'parent' || _cleanPathSetting(cfg.memtrace.workspacePath) !== canonicalRoot) {
      cfg.memtrace.workspaceMode = 'parent';
      cfg.memtrace.workspacePath = canonicalRoot;
      syncedMemtraceProjectsRoot = true;
    }
  }
  const migratedApiPricing = applyApiPricingDefaults(cfg);
  const migratedSivantsModels = applySivantsModelDefaults(cfg);
  const retiredMilestoneFeedCleanup = purgeRetiredMilestoneFeedData(cfg);
  const migratedToApollo = migrateLegacySettingsToApollo(cfg);
  const removedRetiredApolloSettings = removeRetiredApolloSettings(cfg);
  const migratedVaultSecurity = applyVaultSecurityDefaults(cfg);
  const migratedProjectSettingTypes = migrateProjectSettingTypes(cfg);
  const migratedGitPublishPolicies = migrateGitPublishPolicies(cfg);
  const seededProjectPromptNumbers = applyMissingProjectPromptNumberSeeds(cfg);
  // #5311 — one-time migration of the legacy singular sessionWarmup shape into
  // the new multi-alarm settings.sessionWarmupAlarms array (and the status file).
  // Folded into the save condition exactly like the other migrations above.
  const migratedSessionWarmupAlarms = applySessionWarmupAlarmsMigration(cfg);
  const migratedRemoteDebugging = normalizeRemoteDebuggingConfig(cfg);
  if (!['api_key', 'subscription', 'sivants_managed'].includes(cfg.claudeAuthMode)) {
    cfg.claudeAuthMode = 'subscription';
  }
  const configMigrationRequired = migratedModelState || migratedPlatformPreambles || migratedProjectStableIds || migratedPromptReview || migratedOrbitAiSettings || migratedCoordinatorAdvisor || migratedToApollo || migratedBenchmarkReview || migratedUpdates || migratedPTY || migratedAgentHarnessPermissions || unsafeTierHeal.changed || migratedProjectSettingDefaults || migratedProjectConfigDefaults || migratedDiscordSettings || migratedLegacyMobileMacNodeUrl || migratedHandoffDefaultModes || migratedProjectsRoot || syncedMemtraceProjectsRoot || migratedApiPricing || migratedSivantsModels || retiredMilestoneFeedCleanup.changed || removedRetiredApolloSettings || migratedVaultSecurity || migratedProjectSettingTypes || migratedGitPublishPolicies || seededProjectPromptNumbers || migratedSessionWarmupAlarms || migratedRemoteDebugging || disengagedGuidedOnboarding.changed;
  if (configMigrationRequired) {
    saveConfig(cfg);
  }
  // A successful migration save installs its own current-signature cache. If a
  // migration write failed, do not associate the migrated object with the old
  // file signature; the next call must retry the disk path.
  if (!configMigrationRequired && sig != null) {
    _cacheConfigSnapshot(cfg, sig);
  }
  return cfg;
}

// ---------------------------------------------------------------------------
// #7220 — read-only project accessor for hot read paths
// ---------------------------------------------------------------------------
// loadConfig() hands every caller its own deep copy so mutation is safe. That
// copy is a JSON.parse of the entire config on every call, and a request path
// that only wants one project entry pays for every project, every model tier,
// and every persisted setting. A CPU profile of the slot-capacity endpoint
// attributed ~1.2s of a 10.8s sample to exactly this clone.
//
// This accessor keeps the same freshness rules and mutation safety: it copies
// only the requested project entry from the deeply frozen cache snapshot. Only
// peekConfig() exposes that snapshot, under its explicit read-only contract.
let _configProjectsView = null; // { value, projects }

function _cachedProjectsView() {
  if (!_configCache) return null;
  if (_configProjectsView?.value !== _configCache.value) {
    _configProjectsView = {
      value: _configCache.value,
      projects: _configCache.value?.projects && typeof _configCache.value.projects === 'object'
        ? _configCache.value.projects
        : {},
    };
  }
  return _configProjectsView.projects;
}

// Re-run loadConfig() only when the cache is cold, dirty, or past its
// revalidation window. Shared by every narrow accessor below so each pays the
// full clone (signature check + migrations + cache install) at most once per
// revalidation window rather than once per read.
function _freshConfigIfStale() {
  const now = Date.now();
  const revalidateMs = _configDirectoryWatcher || _configFileWatcherActive
    ? CONFIG_CACHE_STAT_REVALIDATE_MS
    : CONFIG_CACHE_UNWATCHED_REVALIDATE_MS;
  if (_configCache && !_configCacheDirty && now - _configCacheValidatedAt < revalidateMs) return null;
  return loadConfig();
}

/**
 * Return a private copy of a single project entry from the current config, or
 * null when the project is not registered.
 *
 * Prefer this over `loadConfig().projects[slug]` on any path that runs per
 * request. Write semantics are unchanged: mutate a config obtained from
 * loadConfig() and persist it with saveConfig() as before.
 */
export function loadProjectEntry(slug) {
  const key = String(slug || '').trim();
  if (!key) return null;
  const fresh = _freshConfigIfStale();
  // A missing config file, or a migration write that failed, leaves no cached
  // snapshot. Fall back to the freshly loaded object rather than reporting the
  // project as unregistered.
  const projects = _cachedProjectsView() || fresh?.projects || loadConfig()?.projects;
  const entry = projects?.[key];
  if (!entry || typeof entry !== 'object') return null;
  return structuredClone(entry);
}

/**
 * Return a private copy of every project entry from the current config,
 * without cloning the rest of the config (#7217a — settings, model tiers,
 * pricing tables, and every other section are never parsed for this read).
 *
 * Prefer this over `loadConfig().projects` on any path that runs per request
 * or on a poll interval. Write semantics are unchanged: mutate a config
 * obtained from loadConfig() and persist it with saveConfig() as before.
 */
export function loadProjects() {
  const fresh = _freshConfigIfStale();
  const projects = _cachedProjectsView() || fresh?.projects || loadConfig()?.projects;
  return structuredClone(projects && typeof projects === 'object' ? projects : {});
}

// Same parse-once-per-cached-JSON strategy as _cachedProjectsView, scoped to
// settings instead of projects.
let _configSettingsView = null; // { value, settings }

function _cachedSettingsView() {
  if (!_configCache) return null;
  if (_configSettingsView?.value !== _configCache.value) {
    _configSettingsView = {
      value: _configCache.value,
      settings: _configCache.value?.settings && typeof _configCache.value.settings === 'object'
        ? _configCache.value.settings
        : {},
    };
  }
  return _configSettingsView.settings;
}

/**
 * Return a private copy of the config's `settings` section, without cloning
 * the rest of the config (#7217a). Prefer this over `loadConfig().settings`
 * on any path that runs per request or on a poll interval.
 */
export function loadSettings() {
  const fresh = _freshConfigIfStale();
  const settings = _cachedSettingsView() || fresh?.settings || loadConfig()?.settings;
  return structuredClone(settings && typeof settings === 'object' ? settings : {});
}

// ---------------------------------------------------------------------------
// Safe config write — atomic, validated, backed-up
// ---------------------------------------------------------------------------

const _configBackupPath = join(orbitDir, 'config.backup.json');
const _configLockPath   = _configPath + '.lock';

function _logToOrbit(msg) {
  try {
    const ts = new Date().toISOString();
    appendFileSync(orbitLog, `[${ts}] ${msg}\n`, 'utf8');
  } catch { /* best-effort */ }
}

const MODEL_TIER_AUDIT_FIELDS = Object.freeze([
  'provider',
  'model',
  'effort',
  'ultracode',
  'authMode',
  'custom',
  'customBaseUrl',
  'host',
  'fallbackModel',
  'harness',
  'harnessFallback',
]);

function _modelTierAuditRoute(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const route = {};
  for (const field of MODEL_TIER_AUDIT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(value, field)) route[field] = value[field];
  }
  return route;
}

/**
 * Return every persisted model-tier route that changed between two complete
 * config snapshots. Keeping this pure makes the canonical write audit easy to
 * verify without relying on a particular settings route.
 */
export function diffModelTierRoutes(beforeConfig = {}, afterConfig = {}) {
  const beforeTiers = beforeConfig?.modelTiers && typeof beforeConfig.modelTiers === 'object'
    ? beforeConfig.modelTiers
    : {};
  const afterTiers = afterConfig?.modelTiers && typeof afterConfig.modelTiers === 'object'
    ? afterConfig.modelTiers
    : {};
  const tierNames = [...new Set([...Object.keys(beforeTiers), ...Object.keys(afterTiers)])].sort();
  const changes = [];
  for (const tier of tierNames) {
    const before = _modelTierAuditRoute(beforeTiers[tier]);
    const after = _modelTierAuditRoute(afterTiers[tier]);
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    changes.push({ tier, before, after });
  }
  return changes;
}

function _logCanonicalModelTierWrites(changes, { source, caller }) {
  for (const change of changes) {
    _logToOrbit(
      `[model-tiers] CANONICAL_WRITE tier=${change.tier} source=${source} pid=${process.pid}`
      + ` before=${change.before === null ? 'absent' : JSON.stringify(change.before)}`
      + ` after=${change.after === null ? 'absent' : JSON.stringify(change.after)}`
      + ` caller=${caller}`,
    );
  }
}

function _sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function _acquireConfigWriteLock({ timeoutMs = 10_000, staleMs = 60_000 } = {}) {
  const started = Date.now();
  while (true) {
    try {
      const fd = openSync(_configLockPath, 'wx');
      writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), 'utf8');
      return () => {
        try { closeSync(fd); } catch { /* ignore */ }
        try { unlinkSync(_configLockPath); } catch { /* ignore */ }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const stat = statSync(_configLockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          unlinkSync(_configLockPath);
          continue;
        }
      } catch (statErr) {
        if (statErr?.code !== 'ENOENT') throw statErr;
        continue;
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error('Timed out waiting for config write lock');
      }
      _sleepSync(25);
    }
  }
}

/**
 * Validate that a config write won't wipe important data.
 * Returns an error string if the write should be aborted, or null if OK.
 */
function _validateConfigWrite(newConfig) {
  let existing;
  try {
    existing = JSON.parse(readFileSync(getConfigPath(), 'utf8'));
  } catch {
    return null; // No existing config — any write is fine
  }

  // Guard: don't wipe projects
  const oldProjects = existing.projects || {};
  const newProjects = newConfig.projects;
  const oldCount = Object.keys(oldProjects).length;
  if (oldCount > 0 && newProjects !== undefined) {
    const newCount = Object.keys(newProjects || {}).length;
    if (newCount === 0) {
      return 'Config write aborted — would have wiped all projects';
    }
  }

  // Guard: don't lose >50% of top-level keys
  const oldKeys = Object.keys(existing);
  const newKeys = Object.keys(newConfig);
  if (oldKeys.length > 0 && newKeys.length < oldKeys.length * 0.5) {
    return `Config write aborted — would lose ${oldKeys.length - newKeys.length} of ${oldKeys.length} top-level keys`;
  }

  return null;
}

// Main receives this in-process persistence adapter, never a capability or secret.
export const nativeConfigAuthority = Object.freeze({
  snapshot(project) { return policySubject(_loadConfigForMutation(), project); },
  findOperation(id) { return _loadConfigForMutation().nativeApprovalOperations?.[id] || null; },
  withSnapshotLock(commitRows) {
    // Config identity/policy and the queue graph are one confirmation subject.
    // Reuse the canonical write lock across the synchronous SQLite commit.
    const release = _acquireConfigWriteLock();
    try { invalidateConfigCache(); return commitRows(); }
    finally { release(); }
  },
  commit(operation, capability) {
    const release = _acquireConfigWriteLock();
    try {
      const config = _loadConfigForMutation();
      const prior = config.nativeApprovalOperations?.[operation.operationId];
      if (prior) {
        if (prior.subject_hash !== operation.hash || prior.action !== operation.subject.action
          || prior.project !== operation.subject.project) throw new Error('Operation identity conflict.');
        return JSON.parse(prior.result_json);
      }
      if (!nativeCapabilityContext(capability, { owner: nativeConfigAuthority, action: 'enable-policy',
        project: operation.subject.project, subjectHash: operation.hash })) {
        const error = new Error('Native human authorization required.');
        error.code = 'dispatch_auto_approval_human_authorization_required';
        throw error;
      }
      if (nativeSubjectHash(policySubject(config, operation.subject.project)) !== operation.hash) throw new Error('Setting subject changed during confirmation.');
      config.projects[operation.subject.project].settings ||= {};
      config.projects[operation.subject.project].settings[DISPATCH_SETTING] = true;
      _saveConfigUnlocked(config, { seedProjectPromptNumbers: false, auditSource: 'native-confirmation',
        nativeOperation: operation, nativeCapability: capability });
      return JSON.parse(config.nativeApprovalOperations[operation.operationId].result_json);
    } finally { release(); }
  },
});

// All full, nested, bulk, CLI, MCP, relay and migration writes converge here.
function validateDispatchPolicyWrite(before, next, operation = null, capability = null) {
  const reject = () => {
    const error = new Error('Enabling dispatchWithoutHumanApproval requires native human confirmation.');
    error.code = 'dispatch_auto_approval_human_authorization_required';
    throw error;
  };
  const enabling = [];
  const audit = [...(before.dispatchWithoutHumanApprovalAudit || [])];
  const walk = (value, path = []) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      const location = [...path, key];
      if (key === DISPATCH_SETTING && isDispatchSettingEnabledValue(child)
        && !(location.length === 4 && location[0] === 'projects' && location[2] === 'settings')) reject();
      if (!['nativeApprovalOperations', 'dispatchWithoutHumanApprovalAudit'].includes(key)) walk(child, location);
    }
  };
  walk(next);
  for (const [slug, project] of Object.entries(next.projects || {})) {
    const old = before.projects?.[slug];
    const prior = old?.settings?.[DISPATCH_SETTING];
    const value = project?.settings?.[DISPATCH_SETTING];
    // A destination/import cannot carry source approval policy or operation journal.
    if (!old || (old.id && project.id !== old.id)) {
      project.settings = { ...project.settings, [DISPATCH_SETTING]: false };
      continue;
    }
    if (isDispatchSettingEnabledValue(value) && !isDispatchSettingEnabledValue(prior)) enabling.push(slug);
    if (isDispatchSettingEnabledValue(prior) && !isDispatchSettingEnabledValue(value)) {
      audit.push({ project: slug, projectId: old.id, priorValue: true, newValue: false,
        authority: 'authenticated-config-write', classification: 'automation', operationId: randomUUID(),
        receiptEvent: null, verifiedSurface: null, currentPolicy: false, bootCdpState: configApprovalBootCdpState,
        subjectHash: nativeSubjectHash(policySubject(before, slug)), result: 'policy-disabled', revocationLineage: null });
    }
  }
  if (enabling.length) {
    if (enabling.length !== 1 || !operation || operation.subject.project !== enabling[0]
      || !nativeCapabilityContext(capability, { owner: nativeConfigAuthority, action: 'enable-policy',
        project: enabling[0], subjectHash: operation.hash })) reject();
    if (nativeSubjectHash(policySubject(before, enabling[0])) !== operation.hash) reject();
    audit.push({ project: enabling[0], projectId: before.projects[enabling[0]].id,
      priorValue: false, newValue: true, authority: 'human_approved', eventType: 'approved', surface: 'native',
      operationId: operation.operationId, subjectHash: operation.hash, classification: 'human_approved',
      receiptEvent: 'approved', verifiedSurface: 'native', currentPolicy: true,
      bootCdpState: nativeCapabilityContext(capability, { owner: nativeConfigAuthority, action: 'enable-policy',
        project: enabling[0], subjectHash: operation.hash }).bootCdpState,
      result: 'policy-enabled', revocationLineage: null });
  }
  // Callers cannot forge or erase committed confirmations or audit evidence.
  next.nativeApprovalOperations = { ...(before.nativeApprovalOperations || {}) };
  if (operation) {
    next.nativeApprovalOperations[operation.operationId] = {
      action: operation.subject.action, project: operation.subject.project,
      subject_hash: operation.hash, result_json: JSON.stringify({ ok: true, operationId: operation.operationId }),
    };
  }
  next.dispatchWithoutHumanApprovalAudit = audit;
}
function policySubject(config, project) {
  const record = config.projects?.[project];
  if (!record) throw new Error('Project not found.');
  return { action: 'enable-policy', project, record,
    effect: 'Allow policy automation to approve and dispatch this project.' };
}


/**
 * Write config to disk safely:
 *   1. Validates the write won't destroy data
 *   2. Writes atomically (tmp → rename)
 *   3. Preserves the last parseable config before publishing its replacement
 *
 * @param {object} config — the FULL config object to persist. Read-modify-write
 *   callers should use mutateConfig() so the write lock covers the read too.
 */
function _saveConfigUnlocked(config, { seedProjectPromptNumbers = true, auditSource = 'saveConfig', nativeOperation = null, nativeCapability = null } = {}) {
  // Guard the caller's submitted shape before write-time defaults can add keys
  // and hide a destructive partial config replacement.
  const err = _validateConfigWrite(config);
  if (err) {
    _logToOrbit(err);
    throw new Error(err);
  }
  const persistedPolicyConfig = _loadConfigForMutation();
  // Full-snapshot writers may have read before a rename. Only the locked
  // registry mutation owns the public slug and its alias history.
  if (auditSource === 'saveConfig' && persistedPolicyConfig.projectSlugAliases) {
    config.projectSlugAliases = { ...persistedPolicyConfig.projectSlugAliases };
    for (const [key, project] of Object.entries(config.projects || {})) {
      const latest = persistedPolicyConfig.projects?.[key];
      if (latest?.currentSlug && latest.id === project.id) {
        if (project.currentSlug !== latest.currentSlug) project.display_name = latest.display_name;
        project.currentSlug = latest.currentSlug;
      }
    }
  }
  validateDispatchPolicyWrite(persistedPolicyConfig, config, nativeOperation, nativeCapability);
  ensureProjectStableIds(config, { orbitDataDir: getOrbitDir() });
  for (const [alias, id] of Object.entries(config.projectSlugAliases || {})) {
    if (config.projects[alias] && config.projects[alias].id !== id) {
      throw new Error(`Project '${alias}' already exists as a reserved slug.`);
    }
  }
  validateHandoffDefaultModes(config);
  validateProjectRoles(config);
  validateWorkspaceBranchSettings(config);
  mkdirSync(getOrbitDir(), { recursive: true });
  migrateProjectSettingTypes(config);
  purgeRetiredMilestoneFeedData(config);
  applyUpdatesDefaults(config);
  applySivantsModelDefaults(config);
  // Project registration paths (including /api/nodes/import) converge here.
  // Seed only missing counters so an existing higher canonical value never regresses.
  if (seedProjectPromptNumbers) applyMissingProjectPromptNumberSeeds(config);
  let existingConfig = {};
  let hasExistingConfig = false;
  // Log projectOrder changes for debugging persistence regressions
  try {
    existingConfig = JSON.parse(readFileSync(getConfigPath(), 'utf8'));
    hasExistingConfig = true;
    const oldOrder = JSON.stringify(existingConfig.projectOrder || []);
    const newOrder = JSON.stringify(config.projectOrder || []);
    if (oldOrder !== newOrder) {
      const caller = new Error().stack.split('\n').slice(1, 4).map(l => l.trim()).join(' | ');
      _logToOrbit(`projectOrder changed: ${oldOrder} → ${newOrder} [${caller}]`);
    }
    // Warn if projectOrder was present and is being dropped
    if (existingConfig.projectOrder && !config.projectOrder) {
      const caller = new Error().stack.split('\n').slice(1, 4).map(l => l.trim()).join(' | ');
      _logToOrbit(`WARNING: projectOrder dropped from config! [${caller}]`);
    }
  } catch { /* first write or parse error — skip logging */ }

  const modelTierChanges = diffModelTierRoutes(hasExistingConfig ? existingConfig : {}, config);
  const modelTierAuditCaller = new Error().stack.split('\n').slice(2, 5).map(l => l.trim()).join(' | ');

  const json = JSON.stringify(config, null, 2);

  try {
    // #7377 established the fsync + readback + atomic-publish pattern for the
    // vault. Config previously bypassed that protection and even copied over
    // the live file when rename failed. Preserve the last parseable version
    // first, then publish only a complete, fsynced, parse-verified temp file.
    if (hasExistingConfig) {
      writeConfigFileAtomic(_configBackupPath, JSON.stringify(existingConfig, null, 2));
    }
    writeConfigFileAtomic(getConfigPath(), json);
    let writtenSig = null;
    try { writtenSig = _configSignature(); } catch { /* watcher/fallback validation will retry */ }
    _cacheConfigSnapshot(config, writtenSig, { json, source: 'internal-write' });
    _configCacheMetrics.internalWrites += 1;
    _ensureConfigCacheWatchers();
    _logCanonicalModelTierWrites(modelTierChanges, {
      source: auditSource,
      caller: modelTierAuditCaller || 'unknown',
    });

    // A fresh install has no prior version to preserve, so establish its first
    // known-good backup after the live publish.
    if (!hasExistingConfig) {
      try {
        writeConfigFileAtomic(_configBackupPath, json);
      } catch {
        _logToOrbit('Warning: failed to create initial config backup');
      }
    }
  } catch (saveErr) {
    _logToOrbit(`Warning: failed to save config atomically (${saveErr?.message || saveErr})`);
    throw saveErr;
  }
}

/**
 * Persist a complete config object through the canonical config lock.
 * Read-modify-write callers should use mutateConfig() so the same lock spans
 * their read and mutation as well as this atomic write.
 */
export function saveConfig(config) {
  const releaseConfigWriteLock = _acquireConfigWriteLock();
  try {
    _saveConfigUnlocked(config);
  } finally {
    releaseConfigWriteLock();
  }
}

function _loadConfigForMutation() {
  try {
    return JSON.parse(readFileSync(getConfigPath(), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw error;
  }
}

/**
 * Run one synchronous read -> mutate -> write transaction while holding the
 * same lock used by saveConfig(). Mutators must stay synchronous: retaining a
 * filesystem lock across an await would block every Orbit config writer.
 */
export function mutateConfig(mutator) {
  if (typeof mutator !== 'function') throw new TypeError('mutateConfig requires a function');
  const releaseConfigWriteLock = _acquireConfigWriteLock();
  try {
    const config = _loadConfigForMutation();
    const result = mutator(config);
    if (result && typeof result.then === 'function') {
      throw new TypeError('mutateConfig mutators must be synchronous');
    }
    // Transactional field mutations must stay free of hidden repository
    // inspection. loadConfig()/ordinary full saves retain the legacy prompt-floor
    // seeding behavior; registration supplies nextPromptNumber canonically.
    _saveConfigUnlocked(config, { seedProjectPromptNumbers: false, auditSource: 'mutateConfig' });
    return { config, result };
  } finally {
    releaseConfigWriteLock();
  }
}

/**
 * Patch exactly one project record against the latest config on disk. The
 * follow-up Git finalizer must use this helper when it begins writing git*
 * fields; replacing a previously-loaded full config can erase newer milestones.
 */
export function patchProject(slug, patch) {
  const projectSlug = String(slug || '').trim();
  if (!projectSlug) throw new TypeError('patchProject requires a project slug');
  if (typeof patch !== 'function' && (!patch || typeof patch !== 'object' || Array.isArray(patch))) {
    throw new TypeError('patchProject requires an object or function patch');
  }
  return mutateConfig((config) => {
    const current = config.projects?.[projectSlug];
    if (!current) return null;
    const changes = typeof patch === 'function' ? patch({ ...current }) : patch;
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
      throw new TypeError('patchProject patch functions must return an object');
    }
    const next = { ...current };
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    config.projects[projectSlug] = next;
    return next;
  }).result;
}

/**
 * On startup, repair config.json before anything reads or writes it.
 *
 * - Unparseable config.json: move it aside as config.corrupt-<epoch>.json
 *   (never deleted — it is the user's only copy of anything the backup lacks),
 *   then restore config.backup.json when that parses. With no usable backup the
 *   live path is left absent, which loadConfig()/saveConfig() treat as a fresh
 *   install. Leaving the corrupt file in place made every later saveConfig()
 *   throw SyntaxError from _loadConfigForMutation(); thrown from a boot timer
 *   that killed the server child before it came online, on every restart.
 * - Parseable config with no projects: restore a backup that has projects.
 *
 * Call this once during Orbit boot.
 */
export function recoverConfigIfNeeded({ now = Date.now } = {}) {
  let release;
  try {
    release = _acquireConfigWriteLock();
  } catch (e) {
    _logToOrbit(`Config recovery skipped: ${e.message}`);
    return false;
  }
  try {
    return _recoverConfigUnlocked(now);
  } finally {
    release();
  }
}

function _readBackupConfig() {
  try {
    const backup = JSON.parse(readFileSync(_configBackupPath, 'utf8'));
    return backup && typeof backup === 'object' && !Array.isArray(backup) ? backup : null;
  } catch {
    return null;
  }
}

function _recoverConfigUnlocked(now) {
  const configFile = getConfigPath();
  let config;
  let corrupt = false;
  try {
    config = JSON.parse(readFileSync(configFile, 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) corrupt = true;
  } catch (error) {
    if (error?.code === 'ENOENT') config = null;
    else corrupt = true;
  }

  if (corrupt) {
    const quarantinePath = join(getOrbitDir(), `config.corrupt-${now()}.json`);
    try {
      renameSync(configFile, quarantinePath);
    } catch (e) {
      _logToOrbit(`Config recovery failed: could not move corrupt config aside (${e.message})`);
      return false;
    }
    invalidateConfigCache({ drop: true, source: 'recovery' });
    _logToOrbit(`Config was unreadable — moved to ${quarantinePath}`);
  } else if (config && Object.keys(config.projects || {}).length > 0) {
    return false;
  }

  const backup = _readBackupConfig();
  const backupProjects = backup?.projects && typeof backup.projects === 'object' ? backup.projects : {};
  const backupProjectCount = Object.keys(backupProjects).length;
  // An empty-but-valid config is only replaced by a backup that has projects;
  // a corrupt one is replaced by any backup that parses.
  if (!backup || (!corrupt && backupProjectCount === 0)) {
    if (corrupt) _logToOrbit('Config recovery: no usable backup — starting from a fresh config');
    return corrupt;
  }

  // Unattended recovery is an import, not new human authorization.
  for (const project of Object.values(backupProjects)) {
    if (project && typeof project === 'object') {
      project.settings = { ...project.settings, dispatchWithoutHumanApproval: false };
    }
  }
  delete backup.nativeApprovalOperations;
  try {
    writeConfigFileAtomic(configFile, JSON.stringify(backup, null, 2));
    invalidateConfigCache({ drop: true, source: 'recovery' });
    _logToOrbit(`Config recovered from backup — restored ${backupProjectCount} project(s)`);
    return true;
  } catch (e) {
    _logToOrbit(`Config recovery failed: ${e.message}`);
    return corrupt;
  }
}

// ---------------------------------------------------------------------------
// Project CRUD
// ---------------------------------------------------------------------------

/**
 * Remove a project from config and save.
 * @param {string} slug
 */
export function removeProject(slug) {
  mutateConfig((config) => {
    ensureProjectStableIds(config, { orbitDataDir: getOrbitDir() });
    const project = config.projects?.[slug];
    if (!project) return;
    retireProjectId(config, project.id);
    delete config.projects[slug];
  });
}

/**
 * Rename a project record without changing its stable identity or any of the
 * project-scoped settings stored inside that record.
 */
export function renameProject(oldSlug, newSlug, options = {}) {
  return mutateConfig((config) => renameProjectRecord(config, oldSlug, newSlug, options)).result;
}

/** Create a new project record with a fresh identity; project-scoped stores are not copied. */
export function cloneProject(sourceSlug, targetSlug, options = {}) {
  return mutateConfig((config) => cloneProjectRecord(config, sourceSlug, targetSlug, options)).result;
}

/**
 * Get a single project with defaults applied.
 * Returns null if the slug doesn't exist.
 * @param {string} slug
 * @returns {object|null}
 */
export function getProject(slug) {
  const config = loadConfig();
  const key = projectLedgerKey(config, slug);
  const project = key && config.projects[key];
  if (!project) return null;
  return applyDefaults(project);
}

/**
 * Get all projects as a dict of slug → project-with-defaults.
 * @returns {Record<string, object>}
 */
export function getAllProjects() {
  const config = loadConfig();
  const result = {};
  for (const [slug, project] of Object.entries(config.projects || {})) {
    result[slug] = applyDefaults(project);
  }
  return result;
}

/**
 * Get the global context directory path.
 * @returns {string}
 */
export function getGlobalContextDir() {
  const config = loadConfig();
  return config.global_context_dir || _globalContextDir;
}

// ---------------------------------------------------------------------------
// Capture config
// ---------------------------------------------------------------------------

const CAPTURE_DEFAULTS = {
  retentionDays:  21,
  storageLimit:   500,   // MB (legacy key — kept for enforceRetention compat)
  storageLimitMB: 500,   // MB (Settings UI canonical key)
  unsortedDir:    '_unsorted',
  thumbWidth:     200,
  uploadToken:    null,
  retention: {
    desktop:   { enabled: false, keepLast: 100 },
    clipboard: { enabled: false, keepLast: 50 },
    mobile:    { enabled: false, keepLast: 200 },
  },
};

/**
 * Returns the capture.* config block with defaults applied.
 * Callers should use this instead of reading config.capture directly
 * to guarantee all keys are present.
 */
export function getCaptureConfig() {
  const config  = loadConfig();
  const userCfg = config.capture || {};
  const merged  = { ...CAPTURE_DEFAULTS, ...userCfg };
  // Deep-merge retention so partial user overrides preserve other source defaults
  merged.retention = {
    desktop:   { ...CAPTURE_DEFAULTS.retention.desktop,   ...(userCfg.retention?.desktop   || {}) },
    clipboard: { ...CAPTURE_DEFAULTS.retention.clipboard, ...(userCfg.retention?.clipboard || {}) },
    mobile:    { ...CAPTURE_DEFAULTS.retention.mobile,    ...(userCfg.retention?.mobile    || {}) },
  };
  // storageLimitMB (Settings UI) takes precedence over legacy storageLimit
  if (userCfg.storageLimitMB !== undefined) merged.storageLimit = userCfg.storageLimitMB;
  else merged.storageLimitMB = merged.storageLimit;
  return merged;
}

/**
 * Returns the completion log config for a project.
 * @param {string} slug
 * @returns {{ threshold: number, sliceSize: number }}
 */
export function getCompletionLogConfig(slug) {
  const proj = getProject(slug);
  return {
    threshold: proj?.completionLogArchiveThreshold || 1500,
    sliceSize: proj?.completionLogArchiveSliceSize || 500,
  };
}
