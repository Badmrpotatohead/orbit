// Pre-seeds agent trust stores before spawning interactive terminal sessions.
// Supports claude, codex, antigravity, and grok agents.
// Zero side effects on the queue runner or headless spawn path.

import { dirname, join, normalize, isAbsolute, relative } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { isMainThread } from 'node:worker_threads';
import { execFileSync } from './instrumented-child-process.js';
import fs from 'node:fs';
import TOML from '@iarna/toml';
import { runLaunchWorkerTask } from './launch-worker-tasks.js';
import { projectRepositoryBoundary } from './project-repository-boundary.js';
import { resolveClaudeRunMcpServers } from './claude-project-mcp-config.js';
import { POOL_OWNER_MARKER } from './pool-owner-file-contract.js';
import { RUN_OWNER_MARKER } from './run-owner-file-contract.js';

// ─── Path validation ──────────────────────────────────────────────────────────

const SYSTEM_DIRS = [
  'C:\\Windows',
  'C:\\Program Files',
  'C:\\Program Files (x86)',
  '/usr', '/etc', '/bin', '/sbin', '/System', '/Library',
];

function validateDir(dir) {
  if (typeof dir !== 'string' || !dir.trim()) {
    throw new Error('dir must be a non-empty string');
  }
  if (!isAbsolute(dir)) {
    throw new Error(`dir must be an absolute path: ${dir}`);
  }
  // Check for traversal sequences in the raw string before normalization resolves them.
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(dir)) {
    throw new Error(`dir contains path traversal sequences: ${dir}`);
  }
  // Use OS-native realpathSync to get the canonical on-disk path: correct case on
  // Windows (via GetFinalPathNameByHandleW) and symlink resolution on all platforms.
  // This ensures the trust-map key matches what Claude Code observes as its CWD.
  const realpath = fs.realpathSync.native ?? fs.realpathSync;
  let canonical;
  try {
    canonical = realpath(dir);
  } catch (err) {
    if (err.code === 'EACCES') throw new Error(`Permission denied reading dir: ${dir}`);
    throw new Error(`dir does not exist or cannot be accessed: ${dir}`);
  }
  for (const blocked of SYSTEM_DIRS) {
    if (canonical.toLowerCase() === blocked.toLowerCase()) {
      throw new Error(`dir targets a sensitive system directory: ${canonical}`);
    }
  }
  let stat;
  try {
    stat = fs.statSync(canonical);
  } catch (err) {
    if (err.code === 'EACCES') throw new Error(`Permission denied reading dir: ${canonical}`);
    throw new Error(`dir does not exist or cannot be accessed: ${canonical}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`dir is not a directory: ${canonical}`);
  }
  return canonical;
}

// ─── Atomic write + backup ────────────────────────────────────────────────────
// Backs up the existing file to .bak.<timestamp>, then writes via tmp→rename.
// renameSync is atomic on POSIX, but on Windows a rename onto an existing path
// fails EPERM/EACCES/EBUSY whenever another process holds the destination open
// even for a moment — concurrent lanes seeding the same global
// ~/.codex/config.toml, or an antivirus scanner. Endurance run 11 lost the
// authority-git lane exactly this way: the EPERM demoted the run to headless
// billing and into the stdin-hang path. Retry the rename briefly before giving
// up; only a persistent failure is a real permission problem.

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRY_ATTEMPTS = 8;
const RENAME_RETRY_DELAY_MS = 25;

export function renameWithContentionRetry(from, to, {
  attempts = RENAME_RETRY_ATTEMPTS,
  delayMs = RENAME_RETRY_DELAY_MS,
  renameFn = fs.renameSync,
  sleepFn = null,
} = {}) {
  const maxAttempts = Math.max(1, Number(attempts) || 1);
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      renameFn(from, to);
      return { renamed: true, attempts: attempt };
    } catch (err) {
      lastError = err;
      if (!RENAME_RETRY_CODES.has(err?.code) || attempt === maxAttempts) throw err;
      if (sleepFn) sleepFn(delayMs);
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, delayMs));
    }
  }
  throw lastError;
}

function atomicWrite(filePath, content, label) {
  const dir = join(filePath, '..');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    if (err.code === 'EACCES') throw new Error(`${label}: Permission denied creating directory ${dir}`);
    throw err;
  }

  if (fs.existsSync(filePath)) {
    let bakPath = `${filePath}.bak.${Date.now()}`;
    if (fs.existsSync(bakPath)) bakPath = `${bakPath}.${randomUUID().slice(0, 8)}`;
    try {
      fs.copyFileSync(filePath, bakPath);
    } catch (err) {
      if (err.code === 'EACCES') throw new Error(`${label}: Permission denied writing backup ${bakPath}`);
      throw err;
    }
  }

  const tmp = `${filePath}.tmp.${randomUUID().slice(0, 8)}`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    renameWithContentionRetry(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    if (err.code === 'EACCES') throw new Error(`${label}: Permission denied writing ${filePath}`);
    throw err;
  }
}

// ─── File lock ────────────────────────────────────────────────────────────────
// Spinlock using O_EXCL-exclusive file creation; stale locks (> 30 s) are
// auto-cleared. 5 s timeout prevents infinite hangs under concurrent queue runs.

const LOCK_TIMEOUT_MS = 5_000;
const LOCK_STALE_MS   = 30_000;

async function withFileLock(filePath, fn) {
  const lockPath = `${filePath}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;

  for (;;) {
    // Evict stale lock left by a crashed process.
    try {
      if (Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
        try { fs.unlinkSync(lockPath); } catch { /* already gone */ }
      }
    } catch { /* lock absent — normal */ }

    try {
      const fd = fs.openSync(lockPath, 'wx');
      try { fs.writeSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
      break; // lock acquired
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out (${LOCK_TIMEOUT_MS} ms) waiting for lock on ${filePath}`);
      }
      await new Promise(r => setTimeout(r, 50));
    }
  }

  try {
    return await fn();
  } finally {
    try { fs.unlinkSync(lockPath); } catch { /* already gone — ok */ }
  }
}

// ─── JSON helpers ─────────────────────────────────────────────────────────────

function readJsonOrNull(filePath, label) {
  if (!fs.existsSync(filePath)) return null;
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err.code === 'EACCES') throw new Error(`${label}: Permission denied reading ${filePath}`);
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`${label}: Failed to parse JSON in ${filePath}: ${err.message}`);
  }
}

// ─── Claude adapter ───────────────────────────────────────────────────────────
// ~/.claude.json → projects map, key = forward-slash path, case preserved
// Writes: hasTrustDialogAccepted: true

function normClaude(dir) {
  return dir.replace(/\\/g, '/');
}

function getClaudeCodeVersion() {
  try {
    const raw = execFileSync('claude', ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const version = String(raw || '').match(/\d+(?:\.\d+){1,3}/)?.[0];
    return version || '2.1.0';
  } catch {
    return '2.1.0';
  }
}

// The config file Claude reads: $CLAUDE_CONFIG_DIR/.claude.json when the run
// sets CLAUDE_CONFIG_DIR (Orbit's isolated login, #7936), else ~/.claude.json.
function claudeConfigFile(homeDir, configDir) {
  return join(configDir || homeDir, '.claude.json');
}

function withName(list, name) {
  return [...new Set([...(Array.isArray(list) ? list : []), name])];
}

// orbitMcp: 'approve' | 'disable' | null — only ever about Orbit's own server.
function applyClaudeTrust(data, key, { orbitMcp = null } = {}) {
  data.projects ||= {};
  const project = data.projects[key] ||= {};
  project.hasTrustDialogAccepted = true;
  project.hasCompletedProjectOnboarding = true;
  data.hasCompletedOnboarding = true;
  if (orbitMcp === 'approve') project.enabledMcpjsonServers = withName(project.enabledMcpjsonServers, 'orbit');
  if (orbitMcp === 'disable') project.disabledMcpjsonServers = withName(project.disabledMcpjsonServers, 'orbit');
}

// The one Claude trust writer (#8333). Both the plain ~/.claude.json case and
// the isolated CLAUDE_CONFIG_DIR case go through here; the former bulk
// seedSpawnTrust writer is gone.
async function trustClaude(dir, homeDir, options = {}) {
  const label = 'claude';
  const filePath = claudeConfigFile(homeDir, options.configDir);
  const key = normClaude(dir);

  // Log the full normalization chain so path mismatches are debuggable.
  process.stderr.write(`[agent-pretrust] claude: canonical-input="${dir}" trust-key="${key}"\n`);

  return withFileLock(filePath, async () => {
    let data = readJsonOrNull(filePath, label);
    if (data === null) {
      process.stderr.write(`[agent-pretrust] claude: ${filePath} absent — creating minimal config\n`);
      data = {};
    }
    if (typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(`${label}: Unexpected root type in ${filePath}`);
    }
    const before = JSON.stringify(data);
    const claudeVersion = getClaudeCodeVersion();
    applyClaudeTrust(data, key, options);
    data.lastOnboardingVersion = claudeVersion;
    const changed = before !== JSON.stringify(data);

    if (!changed) {
      process.stderr.write(`[agent-pretrust] claude: already trusted — key="${key}"\n`);
      return { agent: 'claude', status: 'already_trusted', key, configFile: filePath };
    }

    atomicWrite(filePath, JSON.stringify(data, null, 2), label);
    process.stderr.write(`[agent-pretrust] claude: trust seeded — key="${key}"\n`);
    return { agent: 'claude', status: 'trusted', key, configFile: filePath };
  });
}

// ─── Codex adapter ────────────────────────────────────────────────────────────
// ~/.codex/config.toml → [projects."<key>"] table
// Key = Codex's canonical path key: case-insensitive on Windows, case-preserved
// on macOS/Linux (backslashes are preserved on Windows; @iarna/toml escapes them
// in output).
// Writes: trust_level = "trusted"

export function normCodex(dir, platform = process.platform) {
  return platform === 'win32' ? dir.toLowerCase() : dir;
}

async function trustCodex(dir, homeDir) {
  const label = 'codex';
  const codexDir = join(homeDir, '.codex');
  const filePath = join(codexDir, 'config.toml');
  const key = normCodex(dir);

  let data = {};
  if (fs.existsSync(filePath)) {
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err.code === 'EACCES') throw new Error(`${label}: Permission denied reading ${filePath}`);
      throw err;
    }
    try {
      data = TOML.parse(raw);
    } catch (err) {
      process.stderr.write(`[agent-pretrust] ${label}: Failed to parse TOML in ${filePath}: ${err.message}\n`);
      throw new Error(`${label}: Failed to parse TOML in ${filePath}: ${err.message}`);
    }
  }

  if (!data.projects) data.projects = {};

  let migrated = false;
  const legacyKey = dir.toLowerCase();
  if (
    key !== legacyKey &&
    !Object.prototype.hasOwnProperty.call(data.projects, key) &&
    Object.prototype.hasOwnProperty.call(data.projects, legacyKey)
  ) {
    data.projects[key] = data.projects[legacyKey];
    delete data.projects[legacyKey];
    migrated = true;
    process.stderr.write(`[agent-pretrust] ${label}: migrated legacy lowercase key="${legacyKey}" to key="${key}"\n`);
  }

  if (data.projects[key] && data.projects[key].trust_level === 'trusted') {
    if (migrated) atomicWrite(filePath, TOML.stringify(data), label);
    return { agent: 'codex', status: 'already_trusted', key };
  }

  if (!data.projects[key]) data.projects[key] = {};
  data.projects[key].trust_level = 'trusted';
  atomicWrite(filePath, TOML.stringify(data), label);
  return { agent: 'codex', status: 'trusted', key };
}

// ─── Antigravity adapter ──────────────────────────────────────────────────────
// ~/.gemini/antigravity-cli/settings.json → trustedWorkspaces[]
// Key = path as-is, case preserved (JSON.stringify handles backslash escaping)
// Also seeds ~/.gemini/antigravity-cli/cache/onboarding.json

function normAntigravity(dir) {
  return dir;
}

async function trustAntigravity(dir, homeDir) {
  const label = 'antigravity';
  const agyHome = join(homeDir, '.gemini', 'antigravity-cli');
  const settingsPath = join(agyHome, 'settings.json');
  const cachePath = join(agyHome, 'cache');
  const onboardingPath = join(cachePath, 'onboarding.json');
  const key = normAntigravity(dir);

  // Safety: agyHome must not be a symlink or plain file
  if (fs.existsSync(agyHome)) {
    let stat;
    try {
      stat = fs.lstatSync(agyHome);
    } catch (err) {
      if (err.code === 'EACCES') throw new Error(`${label}: Permission denied stat-ing ${agyHome}`);
      throw err;
    }
    if (!stat.isDirectory()) {
      throw new Error(
        `${label}: ${agyHome} exists but is not a directory (found symlink or file) — aborting to prevent clobbering`
      );
    }
  }

  try {
    fs.mkdirSync(agyHome, { recursive: true });
    fs.mkdirSync(cachePath, { recursive: true });
  } catch (err) {
    if (err.code === 'EACCES') throw new Error(`${label}: Permission denied creating directories under ${agyHome}`);
    throw err;
  }

  const results = [];

  // Onboarding
  let onboarding = readJsonOrNull(onboardingPath, label);
  if (onboarding === null) onboarding = {};
  if (onboarding.onboardingComplete !== true || onboarding.consumerOnboardingComplete !== true) {
    onboarding.onboardingComplete = true;
    onboarding.consumerOnboardingComplete = true;
    atomicWrite(onboardingPath, JSON.stringify(onboarding, null, 2), label);
    results.push('onboarding_seeded');
  } else {
    results.push('onboarding_already_done');
  }

  // Trust
  let settings = readJsonOrNull(settingsPath, label);
  if (settings === null) settings = {};
  if (!Array.isArray(settings.trustedWorkspaces)) settings.trustedWorkspaces = [];

  if (settings.trustedWorkspaces.includes(key)) {
    results.push('trust_already_set');
    const allDone = results.every(r => r.endsWith('_already_done') || r.endsWith('_already_set'));
    return { agent: 'antigravity', status: allDone ? 'already_trusted' : 'partial', results, key };
  }

  settings.trustedWorkspaces.push(key);
  atomicWrite(settingsPath, JSON.stringify(settings, null, 2), label);
  results.push('trust_added');
  return { agent: 'antigravity', status: 'trusted', results, key };
}

// Grok 1.0.30 stores folder consent in the real account home. A queued child
// with a workspace-only boundary cannot persist this file after it starts.
async function trustGrok(dir, homeDir) {
  const filePath = join(homeDir, '.grok', 'trusted_folders.toml');
  fs.mkdirSync(join(homeDir, '.grok'), { recursive: true });
  return withFileLock(filePath, async () => {
    let data = {};
    if (fs.existsSync(filePath)) {
      try { data = TOML.parse(fs.readFileSync(filePath, 'utf8')); }
      catch (error) { throw new Error(`grok: Cannot parse ${filePath}: ${error.message}`); }
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(`grok: Unexpected root type in ${filePath}`);
    }
    if (!data.folders) data.folders = {};
    if (data.folders[dir]?.trusted === true) return { agent: 'grok', status: 'already_trusted', key: dir };
    data.folders[dir] = { ...(data.folders[dir] || {}), trusted: true, decided_at: Math.floor(Date.now() / 1000) };
    atomicWrite(filePath, TOML.stringify(data), 'grok');
    return { agent: 'grok', status: 'trusted', key: dir };
  });
}

// ─── Public API ───────────────────────────────────────────────────────────────

const ADAPTERS = { claude: trustClaude, codex: trustCodex, antigravity: trustAntigravity, grok: trustGrok };

/**
 * Pre-seed agent trust stores before spawning an interactive terminal session.
 *
 * Real work here is sync filesystem I/O (read/write/backup config files) and,
 * for Claude, a synchronous `claude --version` child process — exactly the
 * blocking operations the launch-hold measurements (#7297) attributed to the
 * `agent_trust` stage. Off the server main thread this executes directly;
 * called FROM the main thread it hops through the existing scan-executor
 * worker seam (see launch-worker-operations.js) so none of that blocking work
 * holds the event loop other launches depend on.
 *
 * Claude launch mode (#8333): pass `projectRoot` (the registered project) and
 * `dir` = the run's cwd, plus `configDir` = the run's CLAUDE_CONFIG_DIR (omit
 * when the run does not set one). Trust and Orbit's MCP approval are then
 * written to the config file that run actually reads — see claudeLaunchTrust.
 *
 * @param {'claude'|'codex'|'antigravity'|'grok'} agent
 * @param {string} dir  Absolute path to the project directory to trust.
 * @param {{ homeDir?: string, projectRoot?: string, configDir?: string|null }} [opts]
 * @returns {Promise<{agent: string, status: string, key: string, results?: string[]}>}
 */
export async function ensureAgentTrust(agent, dir, { homeDir = homedir(), projectRoot = null, configDir = null } = {}) {
  const launch = projectRoot ? { projectRoot, configDir: configDir || null } : {};
  if (isMainThread) return runLaunchWorkerTask('agent-trust', { agent, dir, homeDir, ...launch });
  return ensureAgentTrustImpl(agent, dir, homeDir, launch);
}

const samePath = (left, right) => (process.platform === 'win32'
  ? left.toLowerCase() === right.toLowerCase() : left === right);

// A run cwd other than the registered root gets trust only when it is an exact
// Git worktree of that root carrying an Orbit run or dependency-pool owner
// marker, i.e. a folder Orbit created and manages for queued runs.
function assertOrbitManagedClaudeRunPath(root, runPath) {
  let verified;
  try { verified = verifiedGrokWorkspace(root, runPath); }
  catch (error) { throw new Error(String(error.message).replace(/^grok: /, 'claude: ')); }
  const owned = [POOL_OWNER_MARKER, RUN_OWNER_MARKER].some((name) => {
    let marker = null;
    try { marker = readJsonOrNull(join(verified.repositoryWorkspace, name), 'claude run owner'); } catch { /* unreadable is not proof */ }
    return Number(marker?.queueRowId) > 0 && typeof marker?.runToken === 'string' && marker.runToken.length > 0;
  });
  if (!owned) throw new Error(`claude: ${runPath} is not an Orbit-managed run folder for ${root}`);
}

function readJsonQuiet(filePath) {
  try { return readJsonOrNull(filePath, 'claude settings') || {}; } catch { return {}; }
}

// Every place Claude looks for a per-folder .mcp.json decision for this run:
// the legacy per-project entry in the config the run reads, the run folder's
// project and local settings, and the run's user settings.
function claudeMcpDecisions({ config, runKey, runPath, homeDir, configDir }) {
  const sources = [
    config.projects?.[runKey] || {},
    readJsonQuiet(join(runPath, '.claude', 'settings.json')),
    readJsonQuiet(join(runPath, '.claude', 'settings.local.json')),
    readJsonQuiet(configDir ? join(configDir, 'settings.json') : join(homeDir, '.claude', 'settings.json')),
  ];
  const names = (field) => new Set(sources.flatMap((source) => (Array.isArray(source[field]) ? source[field] : [])));
  return {
    all: sources.some((source) => source.enableAllProjectMcpServers === true),
    enabled: names('enabledMcpjsonServers'),
    disabled: names('disabledMcpjsonServers'),
  };
}

export const CLAUDE_MCP_APPROVAL_REQUIRED = 'CLAUDE_MCP_APPROVAL_REQUIRED';

/**
 * Per-launch Claude trust (#8333). Writes to the config file the run reads
 * ($CLAUDE_CONFIG_DIR/.claude.json when set, else ~/.claude.json):
 *   - the run folder, when it is the registered root or an Orbit-managed run
 *     folder of it;
 *   - the registered root as well, but under CLAUDE_CONFIG_DIR only when the
 *     user already trusted it (their ~/.claude.json, or the isolated file);
 *     without isolation it is seeded as before;
 *   - Orbit's own "orbit" MCP server approved for the run folder, only when the
 *     effective entry is the one Orbit wrote (managed-marker fingerprint).
 * Any other unapproved .mcp.json server is never approved: the launch fails
 * with CLAUDE_MCP_APPROVAL_REQUIRED so Orbit can show a card instead of letting
 * Claude stop at its terminal question.
 */
async function claudeLaunchTrust(projectRoot, spawnCwd, homeDir, configDir) {
  const root = validateDir(projectRoot);
  const runPath = validateDir(spawnCwd);
  const runIsRoot = samePath(root, runPath);
  if (!runIsRoot) assertOrbitManagedClaudeRunPath(root, runPath);

  const configFile = claudeConfigFile(homeDir, configDir);
  const config = readJsonOrNull(configFile, 'claude') || {};
  const rootKey = normClaude(root);
  const runKey = normClaude(runPath);
  let rootTrust = 'seeded';
  if (configDir) {
    const user = readJsonQuiet(join(homeDir, '.claude.json'));
    rootTrust = user.projects?.[rootKey]?.hasTrustDialogAccepted === true
      || config.projects?.[rootKey]?.hasTrustDialogAccepted === true
      ? 'copied-user-trust' : 'skipped-not-trusted-by-user';
  }
  if (runIsRoot && rootTrust === 'skipped-not-trusted-by-user') {
    throw new Error(`claude: ${root} has not been trusted in Claude yet, and Orbit only copies trust the user already gave`);
  }

  const mcp = await resolveClaudeRunMcpServers(runPath);
  const decisions = claudeMcpDecisions({ config, runKey, runPath, homeDir, configDir });
  const pending = decisions.all ? [] : mcp.names.filter((name) => !(name === 'orbit' && mcp.orbit)
    && !decisions.enabled.has(name) && !decisions.disabled.has(name));
  if (pending.length) {
    const error = new Error(`This project's .mcp.json lists MCP servers that Orbit did not set up: ${pending.join(', ')}. `
      + 'Claude would stop at the start of the run to ask whether to use them, and Orbit does not answer that for you. '
      + 'To let Orbit runs use them, add their names to "enabledMcpjsonServers" in the project\'s .claude/settings.json '
      + '(or to "disabledMcpjsonServers" to leave them off), commit that file, then retry this prompt.');
    error.code = CLAUDE_MCP_APPROVAL_REQUIRED;
    throw error;
  }

  const run = await trustClaude(runPath, homeDir, { configDir, orbitMcp: mcp.orbit });
  if (!runIsRoot && rootTrust !== 'skipped-not-trusted-by-user') await trustClaude(root, homeDir, { configDir });
  return {
    ...run,
    root: runIsRoot ? 'same-as-run' : rootTrust,
    orbitMcp: mcp.orbit === 'approve' ? 'approved' : mcp.orbit === 'disable' ? 'disabled' : 'not-present',
  };
}

// Codex can ask to trust the main repository root even when it starts in an
// isolated Git worktree. Seed that root as well as the actual spawn directory.
export async function ensureCodexLaunchTrust(projectRoot, spawnCwd, options = {}) {
  const root = await ensureAgentTrust('codex', projectRoot, options);
  const workspace = projectRoot === spawnCwd
    ? root
    : await ensureAgentTrust('codex', spawnCwd, options);
  return { root, workspace };
}

function verifiedGrokWorkspace(projectRoot, spawnCwd) {
  const root = validateDir(projectRoot);
  const workspace = validateDir(spawnCwd);
  const same = (left, right) => process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase() : left === right;
  const project = projectRepositoryBoundary(root);
  const execution = projectRepositoryBoundary(workspace);
  if (!project || !execution || !same(project.commonDir, execution.commonDir)
      || !same(project.projectRelativePath, execution.projectRelativePath)) {
    throw new Error(`grok: ${workspace} is not an exact worktree of registered project ${root}`);
  }
  // Resolve the apparent owning root separately: a module junction into the
  // canonical checkout (or another registered worktree) must not masquerade
  // as the selected linked module merely because its resolved subpath matches.
  let apparentRoot = normalize(spawnCwd);
  for (const part of project.projectRelativePath.split('/').filter(Boolean)) apparentRoot = dirname(apparentRoot);
  const suppliedSubpath = relative(apparentRoot, normalize(spawnCwd)).replaceAll('\\', '/');
  if (!same(suppliedSubpath, project.projectRelativePath)
      || !same(validateDir(apparentRoot), execution.repositoryRoot)) {
    throw new Error(`grok: ${workspace} is not an exact worktree of registered project ${root} (module escapes its owning root)`);
  }
  if (!same(root, workspace)) {
    let listed;
    try {
      listed = execFileSync('git', ['-C', root, 'worktree', 'list', '--porcelain'], {
        encoding: 'utf8', timeout: 5000, windowsHide: true,
      });
    } catch (error) {
      throw new Error(`grok: Cannot verify registered worktrees for ${root}: ${error.message}`);
    }
    const linked = String(listed).split(/\r?\n/)
      .filter(line => line.startsWith('worktree '))
      .map(line => line.slice('worktree '.length))
      .some(path => {
        try { return same(validateDir(path), execution.repositoryRoot); } catch { return false; }
      });
    if (!linked) throw new Error(`grok: ${workspace} is not an exact worktree of registered project ${root}`);
  }
  return { root, workspace, repositoryRoot: project.repositoryRoot, repositoryWorkspace: execution.repositoryRoot };
}

/**
 * Trust the registered checkout and the exact launch worktree.
 *
 * Grok 1.0.41 resolves linked worktrees back to their canonical repository
 * before consulting trusted_folders.toml. Older builds used the spawn cwd.
 * Seeding both verified identities keeps either behavior non-interactive while
 * still refusing every path that is not the registered checkout or one of its
 * exact Git worktrees.
 */
async function ensureGrokRegisteredTrustImpl(projectRoot, spawnCwd, options = {}) {
  let verified;
  try { verified = verifiedGrokWorkspace(projectRoot, spawnCwd); }
  catch (error) { error.code = 'GROK_WORKSPACE_INVALID'; throw error; }
  const { root, workspace, repositoryRoot, repositoryWorkspace } = verified;
  const homeDir = options.homeDir ?? homedir();
  // Nested projects keep their exact module scope, while Grok may consult the
  // owning Git roots. The validator proves both module paths belong to the
  // same repository and occupy the same subpath before any trust is written.
  for (const path of new Set([repositoryRoot, repositoryWorkspace])) {
    if (path !== root && path !== workspace) await trustGrok(path, homeDir);
  }
  const rootTrust = await trustGrok(root, homeDir);
  const same = process.platform === 'win32'
    ? root.toLowerCase() === workspace.toLowerCase()
    : root === workspace;
  const workspaceTrust = same
    ? rootTrust
    : await trustGrok(workspace, homeDir);
  // Preserve the legacy top-level status/key contract used by canary cleanup:
  // it describes the launch workspace, while the nested fields expose both
  // host-side writes for diagnostics.
  return { ...workspaceTrust, root: rootTrust, workspace: workspaceTrust };
}

export async function ensureGrokRegisteredTrust(projectRoot, spawnCwd, options = {}) {
  if (isMainThread) {
    const launchWorkerTask = options.launchWorkerTask ?? runLaunchWorkerTask;
    try {
      return await launchWorkerTask('grok-registered-trust', {
        projectRoot,
        spawnCwd,
        homeDir: options.homeDir ?? homedir(),
      });
    } catch (error) {
      // The shared scan pool also hosts expensive repository inventories. A
      // momentarily full pool is scheduling pressure, not a Grok permission
      // failure, and must never become a user-facing trust question. This
      // narrow fallback performs the already bounded, lock-protected trust
      // write on the host; genuine validation and filesystem errors still
      // propagate through the normal needs-input path.
      if (!/^scan executor is saturated \(\d+ in flight\)$/.test(String(error?.message || error))) throw error;
      process.stderr.write(`[agent-pretrust] grok: scan executor saturated; applying registered trust on host for "${spawnCwd}"\n`);
      return ensureGrokRegisteredTrustImpl(projectRoot, spawnCwd, options);
    }
  }
  return ensureGrokRegisteredTrustImpl(projectRoot, spawnCwd, options);
}

async function ensureAgentTrustImpl(agent, dir, homeDir, launch = {}) {
  const valid = Object.keys(ADAPTERS);
  if (!valid.includes(agent)) {
    throw new Error(`Unknown agent "${agent}". Valid: ${valid.join(', ')}`);
  }
  if (agent === 'claude' && launch.projectRoot) {
    return claudeLaunchTrust(launch.projectRoot, dir, homeDir, launch.configDir || null);
  }
  const safeDir = validateDir(dir);
  return ADAPTERS[agent](safeDir, homeDir);
}

