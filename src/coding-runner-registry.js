/**
 * #7628 — the OpenCode provider id the Go subscription bills against.
 *
 * Declared here, in the registry that owns provider ids and their harnesses, so the
 * tier provider, the OpenCode `providers` list, the auth parser and the model
 * catalogue all read one literal. A Go tier must never be confusable with the
 * per-token `deepseek` provider that happens to serve a model with the same name.
 */
export const OPENCODE_GO_PROVIDER_ID = 'opencode-go';
export const COMMAND_CODE_PROVIDER_ID = 'commandcode';

const CAPABILITY_KEYS = Object.freeze([
  'queuedHeadless',
  'pty',
  'shell',
  'mcp',
  'worktrees',
  'streaming',
]);

function capabilities(values = {}) {
  return Object.freeze(Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, values[key] === true])));
}

// This is the single runner/harness registry used by dispatch, Settings, PID
// recovery, and model-tier compatibility filtering. Availability is deliberately
// absent here: src/agent-harness-runtime.js probes these definitions so the UI
// and launch path cannot drift into separate detection implementations.
export const CODING_RUNNER_REGISTRY = Object.freeze([
  Object.freeze({
    id: 'claude', label: 'Claude Code', kind: 'cli', settingsVisible: true,
    managed: false, providers: Object.freeze(['anthropic']), supportedModels: Object.freeze(['claude-*']), executableNames: Object.freeze(['claude']),
    envOverride: 'ORBIT_CLAUDE_BIN', versionArgs: Object.freeze(['--version']),
    authMethod: 'Claude Code sign-in or Anthropic API key', installUrl: 'https://docs.anthropic.com/en/docs/claude-code/setup',
    permissionPosture: 'Orbit-managed workspace; CLI permission policy',
    capabilities: capabilities({ queuedHeadless: true, pty: true, shell: true, mcp: true, worktrees: true, streaming: true }),
  }),
  Object.freeze({
    id: 'codex', label: 'Codex CLI', kind: 'cli', settingsVisible: true,
    managed: false, providers: Object.freeze(['openai']), supportedModels: Object.freeze(['gpt-*', 'o3', 'o4-*']), executableNames: Object.freeze(['codex']),
    envOverride: 'ORBIT_CODEX_BIN', versionArgs: Object.freeze(['--version']), authProbeArgs: Object.freeze(['login', 'status']),
    authMethod: 'ChatGPT sign-in or OpenAI API key', installUrl: 'https://developers.openai.com/codex/cli',
    permissionPosture: 'Full workspace access; Orbit checks guard binary health, not CLI descendant commands',
    capabilities: capabilities({ queuedHeadless: true, pty: true, shell: true, mcp: true, worktrees: true, streaming: true }),
  }),
  Object.freeze({
    id: 'antigravity', label: 'AGY', kind: 'cli', settingsVisible: true,
    managed: false, providers: Object.freeze(['google']), supportedModels: Object.freeze(['gemini-*']), executableNames: Object.freeze(['agy', 'antigravity']),
    envOverride: 'ORBIT_AGY_BIN', versionArgs: Object.freeze(['--version']),
    authMethod: 'AGY-managed Google account', installUrl: 'https://antigravity.google/',
    permissionPosture: 'Orbit-managed workspace; unattended CLI policy',
    capabilities: capabilities({ queuedHeadless: true, pty: true, shell: true, mcp: true, worktrees: true, streaming: true }),
  }),
  Object.freeze({
    id: 'grok', label: 'Grok CLI', kind: 'cli', settingsVisible: true,
    managed: false, providers: Object.freeze(['xai']), supportedModels: Object.freeze(['grok-*']), executableNames: Object.freeze(['grok']),
    envOverride: 'ORBIT_GROK_BIN', versionArgs: Object.freeze(['--version']),
    authMethod: 'Grok CLI-managed xAI authentication', installUrl: 'https://docs.x.ai/',
    permissionPosture: 'External CLI policy within Orbit worktree',
    capabilities: capabilities({ queuedHeadless: true, pty: true, shell: true, mcp: false, worktrees: true, streaming: true }),
  }),
  Object.freeze({
    id: 'muse', label: 'Muse Code', kind: 'cli', settingsVisible: true,
    managed: false, providers: Object.freeze(['meta']), supportedModels: Object.freeze(['muse-*']), executableNames: Object.freeze(['muse']),
    envOverride: 'ORBIT_MUSE_BIN', versionArgs: Object.freeze(['--version']),
    authMethod: 'Meta account login via muse login', installUrl: 'https://dev.meta.ai/',
    permissionPosture: 'Orbit-managed workspace; unattended CLI policy',
    capabilities: capabilities({ queuedHeadless: true, pty: true, shell: true, worktrees: true, streaming: true }),
  }),
  Object.freeze({
    id: 'codewhale', label: 'CodeWhale', kind: 'cli', settingsVisible: true,
    managed: true, providers: Object.freeze(['deepseek']), supportedModels: Object.freeze(['deepseek-*']), executableNames: Object.freeze(['codewhale']),
    envOverride: 'ORBIT_CODEWHALE_BIN', versionArgs: Object.freeze(['--version']), exactVersion: '0.9.7',
    authMethod: 'DeepSeek API key from Vault', installUrl: 'https://github.com/Hmbown/CodeWhale/releases',
    permissionPosture: process.platform === 'win32'
      ? 'Managed workspace tool boundary; Windows OS sandbox unavailable'
      : 'Managed workspace; workspace-write sandbox when supported',
    capabilities: capabilities({ queuedHeadless: false, pty: true, shell: true, mcp: true, worktrees: true, streaming: true }),
  }),
  Object.freeze({
    id: 'opencode', label: 'OpenCode', kind: 'cli', settingsVisible: true,
    managed: false,
    // #7628 — `opencode-go` is the same CLI harness, reached through a subscription
    // provider instead of a per-token one. Listing it here is what makes OpenCode the
    // ONLY compatible harness for that provider, so the Model Tiers harness selector
    // cannot offer a runner that would bill a different account.
    providers: Object.freeze(['anthropic', 'openai', 'google', 'deepseek', 'xai', 'minimax', 'zhipu', 'custom', OPENCODE_GO_PROVIDER_ID]),
    supportedModels: Object.freeze(['provider/model']),
    executableNames: Object.freeze(['opencode']), envOverride: 'ORBIT_OPENCODE_BIN',
    versionArgs: Object.freeze(['--version']), authProbeArgs: Object.freeze(['auth', 'list']), minimumVersion: '1.0.0',
    authMethod: 'Provider credentials managed by OpenCode', installUrl: 'https://opencode.ai/docs/',
    permissionPosture: 'OpenCode agent policy within Orbit-assigned worktree',
    capabilities: capabilities({ queuedHeadless: true, pty: false, shell: true, mcp: true, worktrees: true, streaming: true }),
  }),
  Object.freeze({
    id: COMMAND_CODE_PROVIDER_ID, label: 'Command Code', kind: 'cli', settingsVisible: true,
    managed: false, providers: Object.freeze([COMMAND_CODE_PROVIDER_ID]),
    supportedModels: Object.freeze(['models from commandcode --list-models']),
    // `cmd` is deliberately absent. On Windows it names the command processor,
    // not this product; accepting it would turn a configured runner path into an
    // unrelated shell launch.
    executableNames: Object.freeze(['commandcode', 'command-code']),
    envOverride: 'ORBIT_COMMAND_CODE_BIN', versionArgs: Object.freeze(['--version']),
    authProbeArgs: Object.freeze(['status']),
    authMethod: 'Command Code account sign-in', installUrl: 'https://commandcode.ai/',
    permissionPosture: 'Orbit-managed workspace; Command Code permission mode',
    capabilities: capabilities({ queuedHeadless: true, pty: true, shell: true, mcp: true, worktrees: true, streaming: true }),
  }),
  Object.freeze({
    id: 'api-executor', label: 'Orbit API Executor', kind: 'tool-calling-api', settingsVisible: true,
    managed: true, builtIn: true,
    providers: Object.freeze(['anthropic', 'openai', 'google', 'deepseek', 'xai', 'minimax', 'zhipu', 'custom']),
    supportedModels: Object.freeze(['configured provider models']),
    executableNames: Object.freeze([]), authMethod: 'Provider API key from Vault or Sivants session', installUrl: null,
    permissionPosture: 'Orbit tool allowlist and destructive-command guard',
    capabilities: capabilities({ queuedHeadless: true, pty: false, shell: true, mcp: true, worktrees: true, streaming: true }),
  }),
  // Internal lifecycle adapters remain in the authoritative registry but do not
  // appear as selectable first-class harnesses in Settings.
  Object.freeze({ id: 'aider', label: 'Aider', kind: 'local-cli', settingsVisible: false, providers: Object.freeze(['local']), capabilities: capabilities({ queuedHeadless: true, shell: true, worktrees: true, streaming: true }) }),
]);

export const DEFAULT_HARNESS_BY_PROVIDER = Object.freeze({
  anthropic: 'claude',
  openai: 'codex',
  google: 'antigravity',
  deepseek: 'codewhale',
  xai: 'grok',
  meta: 'muse',
  minimax: 'api-executor',
  zhipu: 'api-executor',
  custom: 'api-executor',
  local: 'aider',
  // #7628 — the Go subscription is reached through OpenCode and nowhere else, so
  // "automatic" resolves to OpenCode and the tier's harness selector has one entry.
  [OPENCODE_GO_PROVIDER_ID]: 'opencode',
  [COMMAND_CODE_PROVIDER_ID]: COMMAND_CODE_PROVIDER_ID,
});

export function getCodingRunnerDefinition(id) {
  return CODING_RUNNER_REGISTRY.find((entry) => entry.id === String(id || '').trim().toLowerCase()) || null;
}

export function listAgentHarnessDefinitions() {
  return CODING_RUNNER_REGISTRY.filter((entry) => entry.settingsVisible === true);
}

export function harnessSupportsProvider(harnessId, provider) {
  const definition = getCodingRunnerDefinition(harnessId);
  if (!definition) return false;
  return definition.providers?.includes(String(provider || '').trim().toLowerCase()) === true;
}

export function defaultHarnessForProvider(provider) {
  return DEFAULT_HARNESS_BY_PROVIDER[String(provider || '').trim().toLowerCase()] || null;
}

export const CODING_LIFECYCLE_MODES = Object.freeze([
  'root-attempt',
  'same-provider-fallback',
  'cross-provider-fallback',
  'retry',
  'recovered-row',
  'coordinator-subtask',
  'sandbox',
  'oversized-prompt',
  'pointer-payload',
]);

export const NON_CODING_RUNNER_REGISTRY = Object.freeze([
  { id: 'chat-only', reason: 'conversation without repository mutation' },
  { id: 'read-only', reason: 'execution mode cannot edit or commit' },
  { id: 'non-repository', reason: 'job has no repository lifecycle' },
]);

export function codingLifecycleMode({ row = {}, sandbox = false, coordinator = false } = {}) {
  if (sandbox || row.sandbox_session_id) return 'sandbox';
  if (coordinator || row.coordinator_id) return 'coordinator-subtask';
  const metadata = typeof row.metadata === 'object' && row.metadata ? row.metadata : {};
  if (metadata.recovered === true || row.recovered_at) return 'recovered-row';
  if (Number(row.retries || row.retry_count || 0) > 0) return 'retry';
  if (Number(row.fallback_attempt || 0) > 0 || row.is_fallback) {
    const original = metadata.original_provider || null;
    const current = metadata.resolvedProvider || metadata.resolved_provider || null;
    return original && current && original !== current ? 'cross-provider-fallback' : 'same-provider-fallback';
  }
  return 'root-attempt';
}
