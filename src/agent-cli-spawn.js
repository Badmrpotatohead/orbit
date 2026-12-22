import { spawn } from './managed-child-process.js';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { VENDOR_DEFAULT_MODEL_IDS } from './apollo-model-catalog.js';
import { composeAgentGitEditorEnv } from './agent-git-environment.js';
import { mapOrbitModelToCodewhale } from './codewhale-runner.js';

export const QUEUE_SESSION_ENV_DENYLIST = Object.freeze([
  'ORBIT_MANAGED',
  'ORBIT_QUEUE_ROW_ID',
  'ORBIT_PROMPT_NUMBER',
  'ORBIT_PROJECT_SLUG',
  'ORBIT_SESSION_ID',
  'ORBIT_PROJECT_ROOT',
  'ORBIT_CODEX_CWD',
  'ORBIT_CODEX_RUN_ANCHOR',
  'ORBIT_SANDBOX',
  'ORBIT_TRUSTED_SESSION',
  'ORBIT_COMMIT_MODE',
]);

export const MEMTRACE_ENV_DENYLIST = Object.freeze([
  'MEMTRACE_LICENSE_KEY',
  'memtrace_license_key',
  'MEMTRACE_WORKSPACE',
  'MEMTRACE_WORKSPACE_PATH',
  'ORBIT_MEMTRACE_REPO_ID',
  'ORBIT_MEMTRACE_PREFLIGHT_DISABLED',
]);

const BASE_ENV_ALLOWLIST = Object.freeze([
  'PATH',
  'Path',
  'HOME',
  'USERPROFILE',
  'USERNAME',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'SystemRoot',
  'ComSpec',
  'windir',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramData',
  'ANTHROPIC_BASE_URL',
  'OPENAI_BASE_URL',
]);

function normalizeMemtraceCondition(value) {
  const condition = String(value || 'on').trim().toLowerCase();
  return condition === 'off' ? 'off' : 'on';
}

function copyDefined(target, source, keys) {
  for (const key of keys) {
    if (source[key] !== undefined) target[key] = source[key];
  }
  return target;
}

function buildBenchmarkBaseEnv(sourceEnv, overrides = {}) {
  const env = copyDefined({}, sourceEnv || {}, BASE_ENV_ALLOWLIST);
  copyDefined(env, overrides || {}, Object.keys(overrides || {}));
  if (process.platform === 'win32') {
    // Windows PowerShell uses PATHEXT to choose native execution vs. opening a
    // document through the shell. A stripped environment otherwise has only .CPL.
    for (const key of Object.keys(env)) {
      if (/^(?:comspec|pathext)$/i.test(key)) delete env[key];
    }
    const extensions = String(sourceEnv?.PATHEXT || '').toUpperCase().split(';').filter(Boolean);
    env.PATHEXT = [...new Set([...extensions, '.COM', '.EXE', '.BAT', '.CMD'])].join(';');
    env.ComSpec = join(process.env.SystemRoot, 'System32', 'cmd.exe');
  }
  return env;
}

export function buildVerificationEnv(overrides = {}) {
  const env = { ...buildBenchmarkBaseEnv(process.env), ...overrides };
  // Apply the same filter to defaults and replay-declared overrides.
  const deniedName = /(?:_(?:API_KEY|TOKEN|SECRET|DATABASE_URL)|^(?:DATABASE_URL|NODE_ENV|ELECTRON_RUN_AS_NODE))$/i;
  for (const key of Object.keys(env)) {
    // A child environment is serialized as name=value pairs.
    if (key.includes('=') || deniedName.test(key)) delete env[key];
  }
  return env;
}

export function buildBenchmarkAgentEnv(overrides = {}, { sourceEnv = process.env, memtraceCondition = 'on' } = {}) {
  const env = buildBenchmarkBaseEnv(sourceEnv, overrides);
  for (const key of QUEUE_SESSION_ENV_DENYLIST) delete env[key];
  delete env.ANTHROPIC_API_KEY;
  if (normalizeMemtraceCondition(memtraceCondition) === 'off') {
    for (const key of MEMTRACE_ENV_DENYLIST) delete env[key];
    env.ORBIT_BENCH_MEMTRACE_CONDITION = 'off';
    env.ORBIT_MEMTRACE_DISABLED = '1';
  } else {
    env.ORBIT_BENCH_MEMTRACE_CONDITION = 'on';
  }
  return env;
}

export function buildAgentCliChildEnv({ mode, env = {}, sourceEnv = process.env, memtraceCondition = 'on' } = {}) {
  if (mode === 'queue') return composeAgentGitEditorEnv({ ...env,
    MEMTRACE_MCP_ATTACH_ONLY: '1', MEMTRACE_OWNER_ATTACH: '1', MEMTRACE_PRECOMMIT: 'off' });
  if (mode === 'benchmark') return composeAgentGitEditorEnv(buildBenchmarkAgentEnv(env, { sourceEnv, memtraceCondition }));
  if (mode === 'warmup') return composeAgentGitEditorEnv(buildWarmupAgentEnv(env, { sourceEnv }));
  throw new Error(`Unknown agent CLI spawn mode: ${mode || '(missing)'}`);
}

/**
 * Keep scheduled subscription warmups outside managed queue/session context.
 * The CLIs read their own user-level sign-in state, so no project or queue
 * environment needs to cross this boundary.
 */
export function buildWarmupAgentEnv(overrides = {}, { sourceEnv = process.env } = {}) {
  const env = copyDefined({}, sourceEnv || {}, BASE_ENV_ALLOWLIST);
  copyDefined(env, overrides || {}, Object.keys(overrides || {}));
  for (const key of QUEUE_SESSION_ENV_DENYLIST) delete env[key];
  for (const key of MEMTRACE_ENV_DENYLIST) delete env[key];
  delete env.ANTHROPIC_API_KEY;
  return env;
}

// Per-launch only: retain user authentication and permissions, exclude ancestor
// project memory, and suppress the cwd-based Memtrace writer. The operator's global
// Claude memory remains enabled with the rest of the shared default configuration.
export function queuedRuleDiscoveryArgs(runner, projectPath) {
  if (runner === 'codex') return ['-c', 'project_doc_max_bytes=0', '-c',
    'mcp_servers.memtrace={command="memtrace",args=["mcp","--attach-only"],enabled=false}'];
  if (runner !== 'claude') return [];
  if (!projectPath) throw new Error('Queued Claude rule isolation requires a project path');
  const excludes = new Set();
  let directory = resolve(projectPath);
  for (;;) {
    excludes.add(join(directory, 'CLAUDE.md'));
    excludes.add(join(directory, 'CLAUDE.local.md'));
    excludes.add(join(directory, '.claude', 'CLAUDE.md'));
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  excludes.delete(resolve(homedir(), '.claude', 'CLAUDE.md'));
  return ['--settings', JSON.stringify({
    claudeMdExcludes: [...excludes].map((path) => path.replace(/\\/g, '/')),
    deniedMcpServers: [{ serverName: 'memtrace' }],
  })];
}

export function buildClaudePrintArgs({ model = null, effort = null, executionOnly = false, projectPath = null, imageInput = false } = {}) {
  const args = [
    '--print',
    '--output-format', 'stream-json',
    '--include-partial-messages',
    '--verbose',
    '--dangerously-skip-permissions',
  ];
  if (executionOnly) args.push(...queuedRuleDiscoveryArgs('claude', projectPath));
  if (imageInput) args.push('--input-format', 'stream-json', '--safe-mode', '--strict-mcp-config', '--tools', '');
  args.push('--model', model || VENDOR_DEFAULT_MODEL_IDS.anthropic);
  if (effort && effort !== 'default') args.push('--effort', effort);
  return args;
}

// --ignore-user-config is an exec-only option in Codex 0.162.1. The
// interactive CLI accepts the explicit named permission profile and approval
// overrides directly, retaining authentication, trust and other user settings.
export function buildCodexInteractiveArgs({ codexCwd, authorityArgs } = {}) {
  if (!codexCwd) throw new Error('codexCwd is required');
  if (!Array.isArray(authorityArgs) || !authorityArgs.length) throw new Error('Codex interactive authority is required');
  return ['--no-alt-screen', ...authorityArgs, '--cd', codexCwd,
    ...queuedRuleDiscoveryArgs('codex', codexCwd)];
}

export function buildCodexExecArgs({
  codexCwd,
  lastMessagePath = null,
  reasoningEffort = null,
  model = null,
  prompt = null,
  memtraceCondition = 'on',
  disableOrbitMcpWithMemtrace = true,
  executionOnly = false,
  imagePaths = [],
  cleanProse = false,
} = {}) {
  if (!codexCwd) throw new Error('codexCwd is required');
  const args = [
    'exec',
    // Orbit owns the durable run record. Do not add automated runs to the
    // Codex desktop task history, where full prompt titles overwhelm Recents.
    '--ephemeral',
    ...(cleanProse ? ['--sandbox', 'read-only'] : ['--dangerously-bypass-approvals-and-sandbox']),
    '--skip-git-repo-check',
    '--json',
    '--cd', codexCwd,
    // Orbit env (memtrace/orbit MCP overrides, API keys) travels in the spawn
    // environment. Codex applies a shell_environment_policy to the shells it
    // spawns for its own tools, and the default does not pass custom variables
    // through — tools then run without Orbit's env and fail in confusing ways.
    //
    // Observed 2026-07-28: #5877, #5878, #5879, #5882 and #5883 all completed their
    // work and all failed to commit. Orbit prompts on this machine committed cleanly
    // until ~/.codex/config.toml gained a [shell_environment_policy] section.
    //
    // Overridden per-invocation rather than via --ignore-user-config: that flag would
    // also discard [mcp_servers.*] (which the memtrace/orbit overrides below depend on
    // being defined), the per-project trust_level entries, and the default model.
    '-c', 'shell_environment_policy.inherit="all"',
  ];
  if (executionOnly) args.push(...queuedRuleDiscoveryArgs('codex', codexCwd));
  if (cleanProse) args.push('--ignore-user-config', '--ignore-rules', '-c', 'project_doc_max_bytes=0');
  if (lastMessagePath) args.push('--output-last-message', lastMessagePath);
  if (reasoningEffort) args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
  if (!cleanProse && normalizeMemtraceCondition(memtraceCondition) === 'off') {
    args.push('-c', 'mcp_servers.memtrace.enabled=false');
    if (disableOrbitMcpWithMemtrace) args.push('-c', 'mcp_servers.orbit.enabled=false');
  }
  if (model) args.push('--model', model);
  if (prompt !== null && prompt !== undefined) args.push(String(prompt));
  for (const imagePath of imagePaths) args.push('--image', imagePath);
  return args;
}

/**
 * With --ignore-user-config the user's [mcp_servers.*] tables are not loaded, so
 * a per-server `-c mcp_servers.<name>.enabled=false` override creates a server
 * with no transport and Codex 0.159 refuses to start ("invalid transport in
 * mcp_servers.memtrace", 2026-09-30, every linked-Git Codex launch). A server
 * that was never loaded needs no disabling; drop those overrides.
 */
export function dropMcpEnabledOverrides(args = []) {
  const isToggle = value => /^mcp_servers\.[\w-]+\.enabled=/.test(String(value || ''));
  return args.filter((value, index) => !isToggle(value) && !(value === '-c' && isToggle(args[index + 1])));
}

export function memtraceConditionFromConfig(config) {
  return config?.memtrace?.enabled === true ? 'on' : 'off';
}

export function buildCodewhaleTuiArgs({
  cwd,
  prompt = null,
  model = 'deepseek-v4-pro',
  authorityArgs = [],
} = {}) {
  if (!cwd) throw new Error('cwd is required');
  const targetModel = mapOrbitModelToCodewhale(model || 'deepseek-v4-pro');
  const args = [
    '--skip-onboarding',
    '--provider', 'deepseek',
    '--model', String(targetModel || 'deepseek-v4-pro'),
    '--telemetry', 'false',
    '--workspace', cwd,
    ...authorityArgs,
  ];
  if (prompt !== null && prompt !== undefined) args.push(String(prompt));
  if (args.includes('exec') || args.includes('--print') || args.includes('-p')) {
    throw new Error('CodeWhale TUI args must not use exec or print mode');
  }
  return args;
}

export function buildCodewhaleExecArgs({
  cwd,
  prompt = null,
  model = 'deepseek-v4-pro',
  authorityArgs = ['exec', '--auto'],
} = {}) {
  if (!cwd) throw new Error('cwd is required');
  const execIndex = authorityArgs.indexOf('exec');
  if (execIndex < 0 || !authorityArgs.includes('--auto')) {
    throw new Error('Autonomous CodeWhale headless args require exec --auto');
  }
  // CodeWhale parses provider/model/workspace/telemetry as global options.
  // They must precede the `exec` subcommand; exec-only flags such as --auto
  // and --output-format belong after it.
  const targetModel = mapOrbitModelToCodewhale(model || 'deepseek-v4-pro');
  const args = [
    ...authorityArgs.slice(0, execIndex),
    '--workspace', cwd,
    '--provider', 'deepseek',
    '--model', String(targetModel || 'deepseek-v4-pro'),
    '--telemetry', 'false',
    'exec',
    ...authorityArgs.slice(execIndex + 1),
    '--output-format', 'stream-json',
  ];
  if (prompt !== null && prompt !== undefined) args.push(String(prompt));
  return args;
}

export function buildGrokArgs({
  prompt = null,
  model = null,
  effort = null,
  authorityArgs = [],
  interactive = false,
  promptJson = null,
  proseOnly = false,
} = {}) {
  const args = [...authorityArgs];
  if (model) args.push('--model', String(model));
  // #8679 — without this Grok used its own default effort (job 152 showed
  // "(high)" on a medium row).
  if (effort && effort !== 'default') args.push('--reasoning-effort', String(effort));
  if (proseOnly) args.push('--disallowed-tools', '*', '--tools', '', '--disable-web-search', '--no-subagents', '--output-format', 'streaming-messages-json');
  if (promptJson !== null) args.push('--prompt-json', String(promptJson));
  else if (!interactive && !args.includes('-p')) args.push('-p');
  if (promptJson === null && prompt !== null && prompt !== undefined) args.push(String(prompt));
  return args;
}

export function buildOpenCodeArgs({
  prompt = null,
  model = null,
  effort = null,
  authorityArgs = [],
  interactive = false,
  imagePaths = [],
  proseOnly = false,
} = {}) {
  const args = [...authorityArgs];
  if (model) args.push('--model', normalizeOpenCodeModel(model));
  // #8679 — `opencode run` takes the variant (provider-specific effort) as a
  // flag. The TUI has no flag; see openCodeEffortConfigContent.
  if (effort && effort !== 'default' && !interactive) args.push('--variant', String(effort));
  if (proseOnly) args.push('--format', 'json', '--pure');
  if (prompt !== null && prompt !== undefined) {
    // `opencode [project]` treats a bare argument as the working directory. The
    // TUI therefore needs its explicit prompt flag; `opencode run` keeps its
    // documented positional message. The prompt value remains last for PTY spill.
    if (interactive) args.push('--prompt');
    args.push(String(prompt));
  }
  // -f is an array option: it consumes every later token, including prompts.
  for (const imagePath of imagePaths) args.push('-f', imagePath);
  return args;
}

export function buildMuseArgs({
  cwd,
  prompt = null,
  model = null,
  effort = null,
  authorityArgs = [],
  interactive = false,
} = {}) {
  if (!cwd) throw new Error('cwd is required');
  const args = [...authorityArgs];
  if (!interactive && args[0] !== 'exec') throw new Error('Muse headless execution requires exec');
  if (model) args.push('--model', String(model));
  if (effort) args.push('--reasoning-effort', String(effort));
  if (prompt !== null && prompt !== undefined) args.push(String(prompt));
  return args;
}

export function buildCommandCodeArgs({
  prompt = null,
  model = null,
  effort = null,
  authorityArgs = [],
  interactive = false,
  prefixArgs = [],
} = {}) {
  const args = [
    ...prefixArgs,
    '--trust',
    '--skip-onboarding',
    '--no-auto-update',
    '--tools-all',
    ...authorityArgs,
  ];
  if (!interactive) args.push('--print', '--output-format', 'json');
  if (model) args.push('--model', String(model));
  if (effort && effort !== 'default') args.push('--effort', String(effort));
  if (prompt !== null && prompt !== undefined) args.push(String(prompt));
  return args;
}

/**
 * #8679 — the OpenCode TUI has no effort flag. Its config schema gives an
 * agent a default `variant` that applies when the agent runs its configured
 * model, so the run's build agent is given the row's model and variant through
 * OPENCODE_CONFIG_CONTENT (merged over any inline config already set).
 */
export function openCodeEffortConfigContent({ model = null, effort = null, existing = null, agent = 'build' } = {}) {
  if (!effort || effort === 'default' || !model) return existing || null;
  let base = {};
  try { base = existing ? JSON.parse(existing) : {}; } catch { base = {}; }
  if (!base || typeof base !== 'object' || Array.isArray(base)) base = {};
  const agents = base.agent && typeof base.agent === 'object' ? base.agent : {};
  return JSON.stringify({ ...base, agent: { ...agents,
    [agent]: { ...(agents[agent] || {}), model: normalizeOpenCodeModel(model), variant: String(effort) } } });
}

export function normalizeOpenCodeModel(model) {
  const value = String(model || '').trim();
  if (!value || value.includes('/')) return value;
  if (/^grok-/i.test(value)) return `xai/${value}`;
  if (/^deepseek/i.test(value)) return `deepseek/${value}`;
  return value;
}

// #8632 — Google's Antigravity terms forbid wrapping agy headless mode
// (`--print` / `-p`) in a third-party app on a consumer (Pro/Ultra) login, and
// Google's abuse systems can disable the whole account. Headless agy is allowed
// only when the Gemini login is an API key: a Google AI Studio key, or a Cloud
// project routed through Vertex. Everything else is a subscription login and
// must drive the real CLI in a terminal.
export const GEMINI_HEADLESS_ON_SUBSCRIPTION = 'GEMINI_HEADLESS_ON_SUBSCRIPTION';

export class GeminiHeadlessOnSubscriptionError extends Error {
  constructor(detail = '') {
    super(`Gemini needs a terminal on a subscription login: Orbit refuses to run agy headless (--print/-p) unless Gemini is signed in with an API key${detail ? ` (${detail})` : ''}.`);
    this.name = 'GeminiHeadlessOnSubscriptionError';
    this.code = GEMINI_HEADLESS_ON_SUBSCRIPTION;
  }
}

const truthyEnv = (value) => /^(1|true|yes|on)$/i.test(String(value ?? '').trim());

/** 'api_key' for an AI Studio key or a Vertex Cloud project in `env`; otherwise 'subscription'. */
export function resolveGeminiLoginType(env = {}) {
  const source = env || {};
  if (String(source.GEMINI_API_KEY || '').trim() || String(source.GOOGLE_API_KEY || '').trim()) return 'api_key';
  if (truthyEnv(source.GOOGLE_GENAI_USE_VERTEXAI) && String(source.GOOGLE_CLOUD_PROJECT || '').trim()) return 'api_key';
  return 'subscription';
}

function isAgyHeadlessArg(arg) {
  const value = String(arg ?? '');
  return value === '--print' || value === '-p' || value.startsWith('--print=');
}

function isAgyCommand(runner, command) {
  if (['agy', 'antigravity', 'gemini'].includes(String(runner || '').trim().toLowerCase())) return true;
  const base = String(command || '').split(/[\\/]/).pop().toLowerCase();
  return base === 'agy' || base === 'agy.exe';
}

/**
 * The single choke point for agy headless mode. Every agy spawn that carries
 * `--print`/`-p` must pass this, and it throws GeminiHeadlessOnSubscriptionError
 * unless the login is explicitly an API key.
 */
export function assertAgyHeadlessAllowed({ geminiLogin = null, args = null, runner = 'agy', command = null } = {}) {
  if (Array.isArray(args) && (!isAgyCommand(runner, command) || !args.some(isAgyHeadlessArg))) return;
  if (geminiLogin === 'api_key') return;
  throw new GeminiHeadlessOnSubscriptionError(geminiLogin ? `login=${geminiLogin}` : 'login not declared');
}

export function buildAntigravityPrintArgs({
  cwd,
  prompt,
  timeoutSeconds = 3600,
  model = null,
  imagePath = null,
  proseOnly = false,
  agent = null,
  geminiLogin = null,
} = {}) {
  assertAgyHeadlessAllowed({ geminiLogin });
  if (!cwd) throw new Error('cwd is required');
  if (prompt === null || prompt === undefined) throw new Error('prompt is required');
  const seconds = Math.max(60, Number(timeoutSeconds) || 3600);
  const args = [
    '--add-dir', cwd,
    ...(proseOnly ? [] : ['--dangerously-skip-permissions']),
    '--print-timeout', `${seconds}s`,
  ];
  if (!model && imagePath) throw new Error('model is required: agy must never choose its own model');
  if (model) args.push('--model', String(model));
  if (agent) args.push('--agent', String(agent));
  if (proseOnly) args.push('--output-format', 'stream-json', '--disable-slash-commands', '--sandbox');
  args.push(proseOnly ? `--print=${String(prompt)}` : '--print', ...(proseOnly ? [] : [String(prompt)]));
  return args;
}

/**
 * Interactive (PTY) agy launch arguments.
 *
 * `--model` is REQUIRED, not optional. #7602/q12265 launched with no model
 * flag, so agy used its own last-used model while the queue row claimed the
 * tier's (`gemini-3.8-flash` + High recorded, `Gemini 3.7 Flash (Low)` in
 * agy's footer). The caller resolves one of the ids `agy models` reports before
 * it gets here — see antigravity-model-resolution.js — and refuses the launch
 * when there is no exact id. A null model here is a programming error, so it
 * throws rather than silently reverting to that failure.
 *
 * `effort` is passed only when the resolved id does not already encode it:
 * agy's ids carry the effort as a suffix (`gemini-3.8-flash-high`), so the two
 * channels are made to agree instead of being given a chance to disagree.
 */
export function buildAntigravityInteractiveArgs({
  cwd,
  prompt,
  model = null,
  effort = null,
} = {}) {
  if (!cwd) throw new Error('cwd is required');
  if (prompt === null || prompt === undefined) throw new Error('prompt is required');
  const resolved = String(model || '').trim();
  if (!resolved) throw new Error('model is required: agy must never choose its own model');
  const args = [
    '--add-dir', cwd,
    '--dangerously-skip-permissions',
    '--model', resolved,
  ];
  const requestedEffort = String(effort || '').trim().toLowerCase();
  if (requestedEffort) args.push('--effort', requestedEffort);
  args.push('--prompt-interactive', String(prompt));
  return args;
}

export function prepareAgentCliSpawn({
  runner,
  mode = 'queue',
  command,
  args = [],
  cwd,
  env = {},
  prompt = null,
  promptDelivery = 'none',
  stdio = 'pipe',
  windowsHide = process.platform === 'win32',
  shell = false,
  detached = false,
  memtraceCondition = 'on',
} = {}) {
  if (!runner) throw new Error('runner is required');
  if (!command) throw new Error('command is required');
  if (!Array.isArray(args)) throw new Error('args must be an array');
  if (!cwd) throw new Error('cwd is required');

  const spawnArgs = [...args];
  if (promptDelivery === 'argv') {
    if (prompt === null || prompt === undefined) throw new Error('prompt is required for argv delivery');
    spawnArgs.push(String(prompt));
  } else if (promptDelivery !== 'none') {
    throw new Error(`Unsupported prompt delivery: ${promptDelivery}`);
  }

  const childEnv = buildAgentCliChildEnv({ mode, env, memtraceCondition });
  // The login is read from the environment this child actually receives.
  assertAgyHeadlessAllowed({ geminiLogin: resolveGeminiLoginType(childEnv), args: spawnArgs, runner, command });

  return {
    runner,
    mode,
    command,
    args: spawnArgs,
    cwd,
    options: {
      cwd,
      stdio,
      windowsHide,
      shell,
      detached,
      env: childEnv,
    },
    promptDelivery,
    stdinPrompt: null,
  };
}

export function spawnAgentCli(spawnConfig, spawnImpl = spawn) {
  if (!spawnConfig?.command) throw new Error('spawnConfig.command is required');
  assertAgyHeadlessAllowed({ geminiLogin: resolveGeminiLoginType(spawnConfig.options?.env),
    args: spawnConfig.args || [], runner: spawnConfig.runner, command: spawnConfig.command });
  return spawnImpl(spawnConfig.command, spawnConfig.args || [], spawnConfig.options || {});
}
