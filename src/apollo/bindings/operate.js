// ============================================================
// Orbit — Apollo Operate + Build Bindings (Phase 3 / Phase 4)
// ============================================================
// Seven Operate-tier bindings plus two Build-tier bindings. Server bindings,
// gitAddCommitPush and triggerDeploy are live; triggerBuild is a Dispatch
// cutover tombstone, and sandbox bindings remain Phase 3 surface stubs.
// Stub summaries carry a [STUB] marker and report no action occurred.
// withAudit + ServiceResult envelope pattern matches read.js / queue.js.

import { spawnSync } from '../../instrumented-child-process.js';
import { randomUUID } from 'node:crypto';
import { ok, failedRecoverable } from '../envelope.js';
import { assertAllBindingsDeclared } from '../registry.js';
import { isPathSafeStrict } from '../path-safety.js';
import { withAudit } from '../audit-wrapper.js';
import { saveConfig } from '../../config.js';
import { INAPPROPRIATE_WORDS } from '../inappropriateWords.js';
import { startServer as _startServer, stopServer as _stopServer } from '../../servers.js';
import { BUILD_STRATEGIES } from '../../build-runner.js';
import { resolveIntegrationKey } from '../../tools.js';
import { vercelDeploy, railwayDeploy } from '../../deploy.js';
import { getDb } from '../../queue.js';
import { generateMcpSetupDocFile, resolveKnownOrbitDoc } from '../setup-docs.js';
import { normalizeApolloGuidedOnboardingState } from '../onboarding-state.js';
import { rejectCredentialBearingStagePaths } from '../../project-credential-guard.js';
import { execGitInWorker } from '../../git-executor.js';
import {
  createSandboxSession as _createSession,
  discardSandboxSession as _discardSession,
  promoteSandboxSession as _promoteSession,
} from '../../sandbox-lifecycle.js';

assertAllBindingsDeclared([
  'orbit.saveOnboardingChoices', 'orbit.setOnboardingPath',
  'orbit.startServer', 'orbit.stopServer', 'orbit.createSandboxSession',
  'orbit.promoteSandbox', 'orbit.discardSandbox', 'orbit.gitAddCommitPush',
  'orbit.generateMcpSetupDoc', 'orbit.openFile', 'orbit.embedImage',
  'orbit.triggerBuild', 'orbit.triggerDeploy',
]);

// CTA proofs are deliberately process-local: they are capabilities issued only to the
// rendered dashboard session and consumed by the one path-choice write. They must not
// be persisted with onboarding state or exposed to the model tool surface.
const PATH_CHOICE_NONCES = new Map();
const PATH_CHOICE_NONCE_TTL_MS = 10 * 60 * 1000;

export function mintOnboardingPathChoiceNonce(sessionId) {
  if (!sessionId) return null;
  const now = Date.now();
  // The dashboard re-mints on every /api/onboarding/state poll while at the pre-choice screen,
  // and entries were only ever removed on consume — so PATH_CHOICE_NONCES grew unbounded until
  // process restart (review finding #5). Sweep expired nonces and drop any prior live nonce for
  // this session on each mint: at most one live nonce per session, and the latest mint wins.
  for (const [key, record] of PATH_CHOICE_NONCES) {
    if (!record || record.expiresAt < now || record.sessionId === sessionId) PATH_CHOICE_NONCES.delete(key);
  }
  const nonce = randomUUID();
  PATH_CHOICE_NONCES.set(nonce, { sessionId, expiresAt: now + PATH_CHOICE_NONCE_TTL_MS });
  return nonce;
}

function consumeOnboardingPathChoiceNonce(nonce, sessionId) {
  const record = PATH_CHOICE_NONCES.get(nonce);
  PATH_CHOICE_NONCES.delete(nonce);
  return !!record && record.sessionId === sessionId && record.expiresAt >= Date.now();
}

const INAPPROPRIATE_PATTERNS = [
  /\b(fuck|shit|ass|bitch|cunt|dick|pussy|cock)\b/gi,
  ...INAPPROPRIATE_WORDS.map((word) => new RegExp(`\\b${String(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi')),
];

const MAX_INPUT_LENGTH = 200;

export let _saveConfig = saveConfig;
export function _setSaveConfig(fn) { _saveConfig = fn; }

export function sanitizeOnboardingInput(input) {
  if (!input || typeof input !== 'string') return null;

  let clean = input.slice(0, MAX_INPUT_LENGTH).trim();
  const hasInappropriate = INAPPROPRIATE_PATTERNS.some((p) => {
    p.lastIndex = 0;
    return p.test(clean);
  });
  if (hasInappropriate) return '[custom]';

  clean = clean.replace(/<[^>]*>/g, '');
  return clean || null;
}

function normalizeOnboardingChoicesParam(params) {
  if (params?.choices && typeof params.choices === 'object') return params.choices;
  return params && typeof params === 'object' ? params : {};
}

function normalizeOnboardingPathParam(path) {
  if (path == null || path === '') return 'guided';
  return path === 'guided' || path === 'power' ? path : null;
}

export const saveOnboardingChoices = withAudit('orbit.saveOnboardingChoices', async function saveOnboardingChoices(config, params = {}) {
  const choices = normalizeOnboardingChoicesParam(params);
  const path = normalizeOnboardingPathParam(params?.path);
  if (!path) {
    return failedRecoverable(
      'path must be "guided" or "power"',
      'Onboarding choices were not saved because the path was invalid.',
    );
  }
  const hasAllAnswers =
    typeof choices.pieces === 'string' && choices.pieces.trim() &&
    typeof choices.vibe === 'string' && choices.vibe.trim() &&
    typeof choices.celebration === 'string' && choices.celebration.trim() &&
    typeof choices.themeToggle === 'boolean';

  if (!hasAllAnswers) {
    return failedRecoverable(
      'All four onboarding answers are required before saving.',
      'Onboarding choices were not saved because the four-question set is incomplete.',
    );
  }

  const sanitized = {
    pieces: sanitizeOnboardingInput(choices.pieces),
    vibe: sanitizeOnboardingInput(choices.vibe),
    themeToggle: choices.themeToggle,
    celebration: sanitizeOnboardingInput(choices.celebration),
  };

  config.onboarding = config.onboarding || {};
  config.onboarding.userChoices = sanitized;
  config.onboarding.pathChosen = path;
  config.settings = config.settings || {};
  config.settings.onboardingPath = path;
  _saveConfig(config);

  return ok(sanitized, 'Onboarding choices saved');
});

export const setOnboardingPath = withAudit('orbit.setOnboardingPath', async function setOnboardingPath(config, params = {}) {
  const path = params.path;
  if (path !== 'guided' && path !== 'power') {
    return failedRecoverable(
      'path must be "guided" or "power"',
      'Onboarding path was not saved because the path was invalid.',
    );
  }
  if (!consumeOnboardingPathChoiceNonce(params.nonce, params.sessionId)) {
    return failedRecoverable('invalid-path-choice-proof', 'Choose a setup path using one of the buttons shown in Apollo.');
  }
  config.onboarding = config.onboarding || {};
  config.settings = config.settings || {};
  const storedPath = config.settings.onboardingPath;
  const configuredPath = config.onboarding.pathChosen;
  if (storedPath || configuredPath) {
    return failedRecoverable('path-already-chosen', 'An onboarding path has already been selected.');
  }
  const { state: guidedState } = normalizeApolloGuidedOnboardingState(config);
  if (!['opening', 'path_choice'].includes(guidedState.currentStep)) {
    return failedRecoverable('not-at-path-choice', 'Choose an onboarding path only from the opening path-choice screen.');
  }
  config.onboarding.pathChosen = path;
  config.settings.onboardingPath = path;
  if (!config.settings.onboardingMilestones) config.settings.onboardingMilestones = {};
  if (path === 'power') {
    config.settings.onboardingPlanner = 'apollo';
    normalizeApolloGuidedOnboardingState(config);
    const guidedState = config.settings.apolloGuidedOnboarding;
    guidedState.currentStep = 'foundation_agent';
    guidedState.completedOnboarding = false;
    guidedState.progress = { ...(guidedState.progress || {}) };
    guidedState.foundationNarrated = {};
    Object.assign(config.settings.onboardingMilestones, {
      q1_vibe_chosen: true,
      q3_theme_chosen: true,
      qubicBuildQueued: true,
      qubicBuilt: true,
      qubicPlayed: true,
      iconsEmbedded: true,
      appIconSet: true,
      worldsUnlocked: true,
    });
  }
  _saveConfig(config);
  return ok({ pathChosen: path }, `Onboarding path saved: ${path}`);
});

export const generateMcpSetupDoc = withAudit('orbit.generateMcpSetupDoc', async function generateMcpSetupDoc(config, { projectName } = {}) {
  const result = await generateMcpSetupDocFile(config, { projectName });
  if (!result.ok) {
    return failedRecoverable(result.error, result.error);
  }
  return ok(result, `Generated ${result.filename}`);
});

export const openOrbitFile = withAudit('orbit.openFile', async function openOrbitFile(_config, { filename } = {}) {
  const resolved = resolveKnownOrbitDoc(filename);
  if (!resolved.ok) {
    return failedRecoverable(resolved.error, resolved.error);
  }
  return ok(resolved, `Ready to open ${resolved.filename}`);
});

function resolveProject(config, slug) {
  if (!slug || typeof slug !== 'string' || !slug.trim()) {
    return { error: '"projectSlug" is required' };
  }
  const p = config?.projects?.[slug];
  if (!p) {
    return { error: `Project '${slug}' not found. Available: ${Object.keys(config?.projects ?? {}).join(', ')}` };
  }
  return { project: p };
}

// ── orbit.startServer ────────────────────────────────────────────────────

export let _serverStart = _startServer;
export let _serverStop = _stopServer;

export function _setServerStart(fn) { _serverStart = fn; }
export function _setServerStop(fn) { _serverStop = fn; }

export const startServer = withAudit('orbit.startServer', async function startServer(config, { projectSlug, serverName } = {}) {
  if (!projectSlug || typeof projectSlug !== 'string' || !projectSlug.trim()) {
    return failedRecoverable('"projectSlug" is required', 'Cannot start server: no projectSlug specified');
  }
  if (!serverName || typeof serverName !== 'string' || !serverName.trim()) {
    return failedRecoverable('"serverName" is required', 'Cannot start server: no serverName specified');
  }
  const { project, error } = resolveProject(config, projectSlug);
  if (error) return failedRecoverable(error, `Cannot start server: ${error}`);
  const serverConfig = (project.servers || []).find(s => s.name === serverName);
  if (!serverConfig) {
    return failedRecoverable(
      `Server "${serverName}" not found in project ${projectSlug} — check Servers tab`,
      `Cannot start "${serverName}" on ${projectSlug}: server config not found`,
    );
  }

  const result = await _serverStart(projectSlug, serverName, { ...serverConfig, _projectPath: project.path });
  if (result?.ok === true) {
    return ok(
      { started: true, pid: result.pid, serverName },
      `Started "${serverName}" on ${projectSlug} (PID ${result.pid})`,
    );
  }
  return failedRecoverable(result?.error || 'Unknown server start failure', `Failed to start "${serverName}" on ${projectSlug}`);
});

// ── orbit.stopServer ─────────────────────────────────────────────────────

export const stopServer = withAudit('orbit.stopServer', async function stopServer(config, { projectSlug, serverName } = {}) {
  if (!projectSlug || typeof projectSlug !== 'string' || !projectSlug.trim()) {
    return failedRecoverable('"projectSlug" is required', 'Cannot stop server: no projectSlug specified');
  }
  if (!serverName || typeof serverName !== 'string' || !serverName.trim()) {
    return failedRecoverable('"serverName" is required', 'Cannot stop server: no serverName specified');
  }
  const { error } = resolveProject(config, projectSlug);
  if (error) return failedRecoverable(error, `Cannot stop server: ${error}`);

  const result = _serverStop(projectSlug, serverName);
  if (result?.ok === true) {
    return ok(
      { stopped: true, serverName },
      `Stopped "${serverName}" on ${projectSlug}`,
    );
  }
  return failedRecoverable(result?.error || 'Unknown server stop failure', `Failed to stop "${serverName}" on ${projectSlug}`);
});

// ── Sandbox lifecycle injectables ────────────────────────────────────────
// Live runs delegate to src/sandbox-lifecycle.js (the same module server.js
// route handlers use). Tests override these via _setSandboxCreate/_setSandbox-
// Discard/_setSandboxPromote so no test invokes the real lifecycle, git, or DB.

export let _sandboxCreate  = (args, deps) => _createSession(args, deps);
export let _sandboxDiscard = (args, deps) => _discardSession(args, deps);
export let _sandboxPromote = (args, deps) => _promoteSession(args, deps);
export function _setSandboxCreate(fn)  { _sandboxCreate = fn; }
export function _setSandboxDiscard(fn) { _sandboxDiscard = fn; }
export function _setSandboxPromote(fn) { _sandboxPromote = fn; }

// Build the dependency object the lifecycle module expects. broadcastDeploy-
// Event and log are intentionally omitted — the lifecycle module no-ops them
// when absent (no SSE broadcast from the Apollo path).
function _sandboxLifecycleDeps(config) {
  return { getDb, getConfig: () => config, spawnSync };
}

// ── orbit.createSandboxSession ───────────────────────────────────────────

export const createSandboxSession = withAudit('orbit.createSandboxSession', async function createSandboxSession(config, { projectSlug, name } = {}) {
  if (!projectSlug || typeof projectSlug !== 'string' || !projectSlug.trim()) {
    return failedRecoverable('"projectSlug" is required', 'Cannot create sandbox: no projectSlug specified');
  }
  if (!name || typeof name !== 'string' || !name.trim()) {
    return failedRecoverable('"name" is required', 'Cannot create sandbox: no name specified');
  }
  const result = await _sandboxCreate({ project: projectSlug, name }, _sandboxLifecycleDeps(config));
  if (result.ok) {
    return ok(
      { session: result.session, name },
      `Created sandbox session "${name}" for ${projectSlug}`,
    );
  }
  return failedRecoverable(result.error, `Failed to create sandbox session for ${projectSlug}`);
});

// ── orbit.promoteSandbox ─────────────────────────────────────────────────

export const promoteSandbox = withAudit('orbit.promoteSandbox', async function promoteSandbox(config, { projectSlug, sessionId } = {}) {
  if (!projectSlug || typeof projectSlug !== 'string' || !projectSlug.trim()) {
    return failedRecoverable('"projectSlug" is required', 'Cannot promote sandbox: no projectSlug specified');
  }
  if (sessionId === undefined || sessionId === null || sessionId === '') {
    return failedRecoverable('"sessionId" is required', 'Cannot promote sandbox: no sessionId specified');
  }
  const result = await _sandboxPromote({ sessionId }, _sandboxLifecycleDeps(config));
  if (result.ok) {
    return ok(
      { session: result.session, default_branch: result.default_branch, live_status_warning: result.live_status_warning },
      `Promoted sandbox session ${sessionId} to ${result.default_branch} for ${projectSlug}`,
    );
  }
  if (result.conflict === true) {
    return failedRecoverable(
      `Merge conflict — resolve in ${result.promoteTmp} then retry`,
      `Conflict promoting session ${sessionId}`,
    );
  }
  return failedRecoverable(result.error, `Failed to promote sandbox session`);
});

// ── orbit.discardSandbox ─────────────────────────────────────────────────

export const discardSandbox = withAudit('orbit.discardSandbox', async function discardSandbox(config, { projectSlug, sessionId } = {}) {
  if (!projectSlug || typeof projectSlug !== 'string' || !projectSlug.trim()) {
    return failedRecoverable('"projectSlug" is required', 'Cannot discard sandbox: no projectSlug specified');
  }
  if (sessionId === undefined || sessionId === null || sessionId === '') {
    return failedRecoverable('"sessionId" is required', 'Cannot discard sandbox: no sessionId specified');
  }
  const result = await _sandboxDiscard({ sessionId }, _sandboxLifecycleDeps(config));
  if (result.ok) {
    return ok(
      { session: result.session, removedPaths: result.removedPaths, removedBranches: result.removedBranches },
      `Discarded sandbox session ${sessionId} for ${projectSlug}`,
    );
  }
  return failedRecoverable(result.error, `Failed to discard sandbox session`);
});

// ── orbit.gitAddCommitPush ───────────────────────────────────────────────

// Injectable git runner. Real runs use execFileSync with an arg array — no
// shell interpolation, ever. `message` and `paths` are LLM/user-supplied and
// are passed strictly as literal array elements. Tests override this via
// _setRunGit so no test shells out to a real repository.
export let _runGit = async (args, cwd) => {
  const result = await execGitInWorker(cwd, args, { encoding: 'utf8', label: 'apollo-operate' });
  return result.stdout;
};

/** Test injection only — replace the git runner with a mock. */
export function _setRunGit(fn) { _runGit = fn; }

export const gitAddCommitPush = withAudit('orbit.gitAddCommitPush', async function gitAddCommitPush(config, { projectSlug, message, paths, allowProtectedBranch = false } = {}) {
  // ── Step 1 — validate params ────────────────────────────────────────────
  const { project, error } = resolveProject(config, projectSlug);
  if (error) return failedRecoverable(error, `Cannot commit: ${error}`);
  if (!message || typeof message !== 'string' || !message.trim()) {
    return failedRecoverable('"message" is required for gitAddCommitPush', 'Cannot commit: no commit message specified');
  }
  if (paths !== undefined && paths !== null) {
    if (!Array.isArray(paths) || paths.length === 0 || !paths.every(p => typeof p === 'string')) {
      return failedRecoverable('"paths" must be a non-empty array of strings when provided', 'Cannot commit: invalid paths parameter');
    }
  }
  const protectedPaths = rejectCredentialBearingStagePaths(paths);
  if (protectedPaths.length > 0) {
    return failedRecoverable(
      `Refusing to stage credential-bearing path(s): ${protectedPaths.join(', ')}`,
      'Credential-bearing paths cannot be staged by Commit & Push. Remove them from this action and rotate any exposed credential.',
    );
  }

  // ── Step 2 — project path ───────────────────────────────────────────────
  const cwd = project.path;

  // ── Step 3 — protected branch guard ─────────────────────────────────────
  let branch;
  try {
    branch = String(await _runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)).trim();
  } catch (err) {
    return failedRecoverable(
      `Could not determine current branch: ${err.message}`,
      'Branch lookup failed — git unavailable or not a repository',
    );
  }
  const PROTECTED = ['main', 'master'];
  if (PROTECTED.includes(branch) && !allowProtectedBranch) {
    return failedRecoverable(
      `Refusing to commit+push to protected branch "${branch}". Switch to a feature branch, or pass allowProtectedBranch: true to override.`,
      `Protected branch guard: "${branch}" is protected`,
    );
  }

  // ── Step 4 — resolve remote ─────────────────────────────────────────────
  let remote = 'origin';
  try {
    remote = String(await _runGit(['config', '--get', `branch.${branch}.remote`], cwd)).trim() || 'origin';
  } catch { /* no upstream configured — default to origin */ }

  // ── Step 5 — execute git operations ─────────────────────────────────────
  // 1. git add
  try {
    const addArgs = paths && paths.length
      ? ['add', '--', ...paths]
      : ['add', '-A'];
    await _runGit(addArgs, cwd);
  } catch (err) {
    return failedRecoverable(`git add failed: ${err.message}`, 'Stage step failed — nothing committed');
  }

  // 2. git commit
  // Note: if git add staged nothing, git commit exits non-zero with "nothing to
  // commit". This is caught here as a generic commit failure — callers cannot
  // distinguish it from a real commit error. Known coarse-grained signal;
  // acceptable for Phase 3.
  let commitHash;
  try {
    // Keep a caller's explicit pathspec boundary through the commit itself.
    // This is defense in depth for shared worktrees: a pre-existing staged
    // entry must never be swept into a path-scoped Orbit commit.
    await _runGit(paths && paths.length
      ? ['commit', '--only', '-m', message, '--', ...paths]
      : ['commit', '-m', message], cwd);
    commitHash = String(await _runGit(['rev-parse', '--short', 'HEAD'], cwd)).trim();
  } catch (err) {
    return failedRecoverable(`git commit failed: ${err.message}`, 'Commit step failed — nothing pushed');
  }

  // 3. git push
  // Uses --set-upstream origin HEAD to handle branches with no upstream
  // configured. This is the common case for newly created feature branches.
  try {
    await _runGit(['push', '--set-upstream', 'origin', 'HEAD'], cwd);
  } catch (err) {
    const stderr = err.stderr ?? err.message ?? '';
    const isConflict = stderr.includes('rejected') || stderr.includes('non-fast-forward');
    const recovery = isConflict
      ? 'Push rejected — run git pull, resolve conflicts, then retry.'
      : 'Push failed — check remote access and try again.';
    return failedRecoverable(`git push failed: ${stderr}`, recovery);
  }

  // ── Step 6 — return envelope ────────────────────────────────────────────
  return ok(
    { committed: true, pushed: true, message, commitHash, branch, remote, filesStaged: paths ?? 'all' },
    `Committed and pushed to ${remote}/${branch}: "${message}" (${commitHash})`,
  );
});

// ── orbit.triggerBuild (Build tier) ──────────────────────────────────────

// Terminal build results keyed by operationId. triggerBuild returns a
// `pending` envelope immediately; the build runs asynchronously and writes
// its result here when it finishes.
// ── orbit.embedImage ──────────────────────────────────────────────────────

export let _embedImage = _embedImageLive;
export function _setEmbedImage(fn) { _embedImage = fn; }

export async function _embedImageLive(config, { projectSlug, sourcePath, targetPath } = {}) {
  if (!projectSlug || typeof projectSlug !== 'string' || !projectSlug.trim()) {
    return failedRecoverable('"projectSlug" is required', 'embedImage: no projectSlug specified');
  }
  if (!sourcePath || typeof sourcePath !== 'string' || !sourcePath.trim()) {
    return failedRecoverable('"sourcePath" is required', 'embedImage: no sourcePath specified');
  }
  if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim()) {
    return failedRecoverable('"targetPath" is required', 'embedImage: no targetPath specified');
  }

  const projectConfig = config.projects?.[projectSlug];
  if (!projectConfig?.path) {
    return failedRecoverable(
      `Project '${projectSlug}' not found or has no path configured`,
      'embedImage: project not found',
    );
  }

  const projectRoot = projectConfig.path;
  const { copyFileSync, mkdirSync, existsSync } = await import('node:fs');
  const { dirname, resolve } = await import('node:path');

  const resolvedSource = resolve(projectRoot, sourcePath);
  if (!existsSync(resolvedSource)) {
    return failedRecoverable(
      `Source image not found: ${resolvedSource}`,
      'embedImage: source not found',
    );
  }

  const { safe, resolvedAbsolutePath: resolvedTarget } = isPathSafeStrict(projectRoot, targetPath);
  if (!safe || !resolvedTarget) {
    return failedRecoverable(
      'Target path must be within the project directory',
      'embedImage: target outside project root',
    );
  }

  try {
    mkdirSync(dirname(resolvedTarget), { recursive: true });
    copyFileSync(resolvedSource, resolvedTarget);
    return ok(
      { sourcePath: resolvedSource, targetPath: resolvedTarget, projectSlug },
      `Copied image to ${targetPath} in ${projectSlug}`,
    );
  } catch (err) {
    return failedRecoverable(
      `Failed to copy image: ${err.message}`,
      'embedImage: copy failed',
    );
  }
}

export const embedImage = withAudit('orbit.embedImage', async function embedImage(config, params) {
  return _embedImage(config, params);
});

const _buildResults = new Map();

// Retained only as a test seam for the quarantined implementation below. The
// public binding returns the Dispatch cutover response before this can run.
export let _buildRunnerFactory = () => { throw new Error('Legacy BuildRunner starts are retired; use Dispatch.'); };
export function _setBuildRunnerFactory(fn) { _buildRunnerFactory = fn; }

// Injectable active-build probe. Defaults to the real build-runner registry.
// Made injectable so the "build already active" path is testable without
// spawning a real build.
export let _getActiveBuild = () => null;
export function _setGetActiveBuild(fn) { _getActiveBuild = fn; }

// getBuildResult is exported for testing and future Phase-3 watch consumption.
// It is NOT registered in the Apollo binding registry.
export function getBuildResult(operationId) { return _buildResults.get(operationId) || null; }

export const triggerBuild = withAudit('orbit.triggerBuild', async function triggerBuild(config, { projectSlug, platform } = {}) {
  if (!projectSlug || typeof projectSlug !== 'string' || !projectSlug.trim()) {
    return failedRecoverable('"projectSlug" is required', 'Missing projectSlug');
  }
  if (!platform || typeof platform !== 'string' || !platform.trim()) {
    return failedRecoverable('"platform" is required', 'Missing platform');
  }

  const validTargets = Object.keys(BUILD_STRATEGIES);
  if (!validTargets.includes(platform)) {
    return failedRecoverable(
      `Unknown build target "${platform}". Valid targets: ${validTargets.join(', ')}`,
      `Invalid platform: ${platform}`,
    );
  }

  const { project, error } = resolveProject(config, projectSlug);
  if (error) return failedRecoverable(error, `Cannot trigger build: ${error}`);

  return failedRecoverable(
    'Direct mobile build starts moved to Dispatch. Open the project Dispatch tab and choose a configured release target.',
    'Release start moved to Dispatch',
  );
});

// ── orbit.triggerDeploy (Build tier) ─────────────────────────────────────

// Injectable deploy functions — real runs hit Vercel/Railway APIs. Tests
// override these via _setVercelDeploy / _setRailwayDeploy.
export let _vercelDeploy = vercelDeploy;
export let _railwayDeploy = railwayDeploy;
export function _setVercelDeploy(fn) { _vercelDeploy = fn; }
export function _setRailwayDeploy(fn) { _railwayDeploy = fn; }

export const triggerDeploy = withAudit('orbit.triggerDeploy', async function triggerDeploy(config, { projectSlug, target } = {}) {
  if (!projectSlug || typeof projectSlug !== 'string' || !projectSlug.trim()) {
    return failedRecoverable('"projectSlug" is required', 'Missing projectSlug');
  }
  if (!target || typeof target !== 'string' || !target.trim()) {
    return failedRecoverable('"target" is required. Use "vercel", "railway", or "auto"', 'Missing target');
  }

  const { project, error } = resolveProject(config, projectSlug);
  if (error) return failedRecoverable(error, `Cannot trigger deploy: ${error}`);

  const VALID_TARGETS = ['vercel', 'railway', 'auto'];
  if (!VALID_TARGETS.includes(target)) {
    return failedRecoverable(
      `Unknown deploy target "${target}". Use "vercel", "railway", or "auto".`,
      `Invalid target: ${target}`,
    );
  }

  // Resolve config field values using the canonical helper (handles
  // camelCase + snake_case aliases).
  const vercelProjectId  = resolveIntegrationKey(project, 'vercelProjectId', projectSlug);
  const railwayProjectId = resolveIntegrationKey(project, 'railwayProjectId', projectSlug);
  const railwayServiceId = resolveIntegrationKey(project, 'railwayServiceId', projectSlug);
  const railwayEnvId     = resolveIntegrationKey(project, 'railwayEnvironmentId', projectSlug);

  const hasVercel  = !!vercelProjectId;
  const hasRailway = !!(railwayProjectId && railwayServiceId && railwayEnvId);

  // Determine effective provider.
  let provider;
  if (target === 'vercel') provider = 'vercel';
  else if (target === 'railway') provider = 'railway';
  else { // auto
    if (hasVercel) provider = 'vercel';
    else if (hasRailway) provider = 'railway';
    else return failedRecoverable(
      'No deploy provider configured for this project. Add vercelProjectId or railwayProjectId/railwayServiceId/railwayEnvironmentId in project settings.',
      'No deploy provider configured',
    );
  }

  if (provider === 'vercel') {
    if (!hasVercel) return failedRecoverable(
      'Vercel project ID not configured for this project. Add vercelProjectId in project settings.',
      'Missing vercelProjectId',
    );
    let result;
    try {
      result = await _vercelDeploy(vercelProjectId, 'production', projectSlug);
    } catch (err) {
      return failedRecoverable(err?.message || String(err), `Vercel deploy failed for ${projectSlug}`);
    }
    if (result?.error) {
      return failedRecoverable(result.message || result.error, `Vercel deploy failed: ${result.error}`);
    }
    return ok(
      { deploymentId: result.deploymentId, url: result.url, provider: 'vercel', state: result.state },
      `Vercel deploy started for ${projectSlug} — deployment ${result.deploymentId}`,
    );
  }

  // Railway
  if (!hasRailway) return failedRecoverable(
    'Railway project/service/environment IDs not fully configured for this project. Add railwayProjectId, railwayServiceId, and railwayEnvironmentId in project settings.',
    'Missing Railway config',
  );
  let result;
  try {
    result = await _railwayDeploy(railwayProjectId, railwayServiceId, railwayEnvId);
  } catch (err) {
    return failedRecoverable(err?.message || String(err), `Railway deploy failed for ${projectSlug}`);
  }
  if (!result?.deployed) {
    return failedRecoverable(
      `Railway deploy did not confirm success (deployed: ${result?.deployed})`,
      `Railway deploy failed for ${projectSlug}`,
    );
  }
  return ok(
    { deployed: result.deployed, serviceId: result.serviceId, provider: 'railway', latest: result.latest },
    `Railway deploy triggered for ${projectSlug}`,
  );
});
