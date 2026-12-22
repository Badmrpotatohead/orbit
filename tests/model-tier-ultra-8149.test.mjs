import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parse } from 'acorn';
import vm from 'node:vm';
import { MODEL_REGISTRY, canonicalModelId, modelEffortOptions, isUltracodeCapable, clampModelEffort, correctModelTier } from '../src/model-registry.js';
import { mapCodexReasoningEffort } from '../src/server.js';
import { resolveUltracodeLaunch } from '../src/ultracode-launch.js';
import { resolvePromptRoutingPlan } from '../src/prompt-routing-plan.js';
import { buildClaudePrintArgs, buildCodexExecArgs, prepareAgentCliSpawn, queuedRuleDiscoveryArgs } from '../src/agent-cli-spawn.js';
import { buildCommandAndEnv } from '../src/spawn/spawn-claude-code.js';
import { heartbeatHookSettings, runReportContract } from '../src/run-report-runtime.js';
import { readClaudeCredentialObservation, logClaudeCredentialObservation } from '../src/claude-credential-observation.js';

const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const ast = parse(spawnSource, { ecmaVersion: 'latest', sourceType: 'module' });
function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach(child => walk(child, visit));
    else if (value && typeof value === 'object') walk(value, visit);
  }
}
let codexBranch;
walk(ast, node => {
  if (node.type === 'IfStatement' && node.test.name === 'useCodex'
      && node.consequent.body?.some(stmt => stmt.declarations?.some(decl => decl.id.name === 'codexCwd'))) codexBranch = node;
});
assert.ok(codexBranch, 'real Codex spawn branch is required');
const finalStart = spawnSource.indexOf('  effectiveModel = _resolvedEffectiveModel;');
const finalEnd = spawnSource.indexOf('\n  if (isOrbitApollo)', finalStart);
const finalEffortSource = spawnSource.slice(finalStart, finalEnd);

// Execute the actual production resolution and complete launch branches, with
// only external services/child creation replaced. Assertions inspect the argv
// received by spawnAgentCli / spawnAgentPtyAsChild, not just an argv builder.
async function launch({ provider = 'openai', model = 'gpt-6.1-sol', effort = 'ultra', version = '0.162.0',
  ultracode = false, override = null, pty = false, ptyAvailable = true, sandboxed = false, trustFails = false, env = {}, cwd = process.cwd() } = {}) {
  const calls = [], warnings = [], metadata = override ? { effortOverride: override } : {}, logs = [];
  const noop = () => {};
  const routing = () => ({ args: [], env: {} });
  const ctx = {
    resolvePromptRoutingPlan, clampModelEffort, mapCodexReasoningEffort, resolveUltracodeLaunch, heartbeatHookSettings,
    readClaudeCredentialObservation, logClaudeCredentialObservation,
    buildClaudePrintArgs, buildCodexExecArgs, prepareAgentCliSpawn, buildCommandAndEnv, queuedRuleDiscoveryArgs,
    join, resolve, dirname, createHash, randomUUID, Buffer, process,
    projectRoot: cwd, projectConfig: {}, slug: 'fixture', row: { id: 8149, prompt_number: 8149, content: 'complexity: medium' }, rowMetadata: metadata,
    effectiveModel: model, _resolvedEffectiveModel: model, effectiveEffort: effort,
    _promptRoutingConfig: { modelTiers: { medium: { model, provider, effort, ultracode } } },
    resolvedProvider: provider, runner: provider === 'openai' ? 'codex' : provider === 'anthropic' ? 'claude' : 'other',
    usePTYAgents: pty, _agentPtyImpl: ptyAvailable ? {} : null, _harnessTierCfg: { ultracode },
    queueMergeMetadata: (_id, fields) => Object.assign(metadata, structuredClone(fields)),
    log: line => logs.push(line), broadcastDeployEvent: event => warnings.push(event),
    modelSource: 'tier config', sessionId: 'fixture-session', _complexity: 'medium',
    _sandboxCtx: null, _canonicalRoot: cwd, _executionRoot: cwd,
    _credentialSpawnEnv: env, _protectedRunEnv: {}, getSpawnEnv: () => env,
    _reportDelivery: { heartbeat: 'fixture-heartbeat' }, _linkedGitLaunch: () => ({ sandboxed, gated: false }),
    _runLaunchStage: async (_stage, fn) => fn(), _assertSpawnEligible: noop, _ensureChildObservation: noop,
    _isFatalLaunchStageError: () => false,
    _recordLaunchPreparationDiagnostic: noop, _recordSpawnDecision: noop, _headlessDecisionReason: () => null,
    _releaseGateSyntheticAgent: false, isolatedSmokeRunnerEnabled: false, releaseGateRunner: null,
    orbitSessionBootstrap: { ensure: async () => ({ ok: true, reason: 'fixture', effectiveMode: 'disabled' }) },
    resolvedCodexBin: 'codex.exe', _readCodexCliVersionAsync: async () => version,
    _readClaudeCliVersionAsync: async () => version, spawnState: { claudePath: 'claude.exe' },
    applyCodexCwdGuard: ({ intendedCwd }) => intendedCwd,
    _codexCwdInfo: { resolvedPath: cwd, spawnCwd: cwd }, _codexLastMessagePath: null, _codexRunCwd: null,
    _codexAgentEffectiveContent: 'Execute fixture.', _agentEffectiveContent: 'Execute fixture.',
    _codexRunAnchor: null, _promptTaskIdForCapture: null, captureProxyPort: null, _tagAuthMode: null, _tagCustomBaseUrl: null,
    getCaptureProxyStatus: noop, registerCaptureSession: noop, unregisterCaptureSession: noop,
    _rememberCaptureProxyRoute: value => value, prepareCaptureProxyRoute: () => ({}),
    loadConfig: () => ({ settings: {} }), config: { settings: {}, modelTiers: { medium: { model, provider, effort, ultracode } } }, memtraceConditionFromConfig: () => false,
    resolveCodexRouting: routing, resolveAnthropicRouting: routing,
    preflightResolvedRouting: async input => ({ routing: input.routing, metadata: {} }),
    applyCodexRoutingToSpawn: ({ args, inheritedEnv }) => ({ args: [...args], env: { ...inheritedEnv } }),
    applyAnthropicRoutingToEnv: inheritedEnv => ({ ...inheritedEnv }), buildChildEnv: value => ({ ...value }),
    syncCodexMcpConfig: async () => { throw new Error('fixture MCP unavailable'); },
    getDb: () => ({ prepare: () => ({ run: noop }) }),
    resolveCodexJsEntry: () => null, resolveSystemNodeAsync: async () => 'node.exe',
    ensureCodexLaunchTrust: async () => {}, pretrustCodexHooks: async () => ({ ok: true, heartbeat: {} }),
    _codexSpawnDisplay: null, _codexPretrustFailed: false, _spawnPretrustFailMsg: null,
    _codexPtyAuthorityArgs: [], _findLatestCodexSessionJsonl: () => ({ ok: false }),
    _maskCodexSpawnArgs: args => args, promptNumberFromRow: row => row.prompt_number,
    _resolveCommandPathForTraceAsync: async command => command, _codexPtySpawnTrace: null,
    logWriter: {}, _processTreeRunKey: 'fixture', _quotaProviderKey: () => provider,
    _handleEarlyQuotaDetected: noop,
    _claudePretrustFailed: false,
    ensureAgentTrust: async () => { if (trustFails) throw new Error('fixture trust failure'); }, realpathSync: value => value,
    writeClaudePtyLaunchCapture: async () => null,
    spawnAgentCli: spec => { calls.push({ transport: 'headless', ...spec }); return { pid: 1 }; },
    spawnAgentPtyAsChild: async spec => { calls.push({ transport: 'pty', ...spec }); return { pid: 1 }; },
    child: null,
  };
  const branch = provider === 'openai' ? codexBranch.consequent : codexBranch.alternate;
  assert.equal(branch.type, 'BlockStatement');
  const branchSource = spawnSource.slice(branch.start, branch.end)
    .replace("import('../codex-config.js')", 'Promise.resolve({ syncCodexMcpConfig: ctx.syncCodexMcpConfig })');
  const execute = Function('ctx', `with (ctx) { return (async () => { ${finalEffortSource}\n${branchSource} })(); }`);
  await execute(ctx);
  assert.equal(calls.length, 1, 'one real spawn call must be reached');
  return { call: calls[0], metadata, warnings, logs, ctx };
}

test('registry effort ceilings and aliases are per model', () => {
  for (const model of ['gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6', 'gpt-5.6-terra']) {
    assert.equal(modelEffortOptions('openai', model).at(-1), 'ultra', model);
  }
  assert.equal(canonicalModelId('openai', 'gpt-5.6'), 'gpt-5.6-sol');
  for (const model of ['gpt-6-luna', 'gpt-5.6-luna', 'custom-gpt']) assert.equal(modelEffortOptions('openai', model).at(-1), 'max');
  assert.equal(modelEffortOptions('openai', 'gpt-5.5').at(-1), 'xhigh');
  for (const model of MODEL_REGISTRY.anthropic) {
    const legacy = /4-5/.test(model.id), limited = /4-6/.test(model.id);
    assert.equal(modelEffortOptions('anthropic', model.id).includes('xhigh'), !legacy && !limited, model.id);
    assert.equal(isUltracodeCapable('anthropic', model.id), !legacy && !limited, model.id);
    if (legacy) assert.deepEqual(modelEffortOptions('anthropic', model.id), []);
  }
  assert.deepEqual(modelEffortOptions('anthropic', 'unknown-claude'), []);
  assert.equal(isUltracodeCapable('openai', 'gpt-6.1-sol'), false);
});

test('exported Codex mapping preserves Ultra and records every clamp', () => {
  assert.deepEqual(mapCodexReasoningEffort('ultra', { model: 'gpt-5.6', codexVersion: 'codex-cli 0.162.0' }), { applied: 'ultra', clampReason: null });
  for (const [model, version, applied] of [
    ['gpt-6-luna', '0.162.0', 'max'], ['gpt-5.6-luna', '0.162.0', 'max'],
    ['gpt-5.5', '0.162.0', 'xhigh'], ['custom-gpt', '0.162.0', 'max'],
    ['gpt-6.1-sol', null, 'max'], ['gpt-6.1-sol', '0.143.9', 'max'],
  ]) {
    const result = mapCodexReasoningEffort('ultra', { model, codexVersion: version });
    assert.equal(result.applied, applied);
    assert.ok(result.clampReason);
  }
  assert.equal(mapCodexReasoningEffort('ultra', { model: 'gpt-6-sol', codexVersion: '0.144.0' }).applied, 'ultra');
});

test('Ultra reaches real Codex headless and interactive spawn calls, including all clamps', async () => {
  for (const pty of [false, true]) {
    for (const [model, version, applied] of [
      ['gpt-6.1-sol', '0.162.0', 'ultra'], ['gpt-5.6', '0.162.0', 'ultra'],
      ['gpt-6-luna', '0.162.0', 'max'], ['gpt-5.6-luna', '0.162.0', 'max'],
      ['gpt-5.5', '0.162.0', 'xhigh'], ['custom-gpt', '0.162.0', 'max'],
      ['gpt-6-sol', null, 'max'], ['gpt-6-sol', '0.143.9', 'max'],
    ]) {
      const { call, metadata, warnings } = await launch({ model, version, pty });
      assert.equal(call.transport, pty ? 'pty' : 'headless');
      assert.ok(call.args.includes(`model_reasoning_effort="${applied}"`), JSON.stringify(call.args));
      assert.equal(metadata.codexEffortApplied.requested, 'ultra');
      assert.equal(metadata.codexEffortApplied.applied, applied);
      assert.equal(metadata.resolvedEffort, applied);
      assert.equal(!!metadata.codexEffortApplied.clampReason, applied !== 'ultra');
      assert.equal(warnings.some(event => event.type === 'ai-routing-warning' && event.message), applied !== 'ultra');
    }
  }
});

function settingsFlags(args) {
  return args.flatMap((arg, index) => arg === '--settings' ? [JSON.parse(args[index + 1])] : []);
}
function assertClaude(call, effort, ultracode) {
  const settings = settingsFlags(call.args);
  assert.equal(settings.length, 2, 'existing discovery settings and final heartbeat settings only');
  assert.ok(settings.at(-1).hooks.PostToolUse[0].hooks[0].command.includes('touch-run-heartbeat'));
  assert.deepEqual(settings.at(-1).deniedMcpServers, [{ serverName: 'memtrace' }]);
  assert.equal(settings.at(-1).ultracode === true, ultracode);
  if (effort) assert.equal(call.args[call.args.indexOf('--effort') + 1], effort);
  else assert.equal(call.args.includes('--effort'), false);
  assert.equal(call.args.includes('ultracode'), false);
  assert.equal(call.args.includes('ultra'), false);
}

test('ultracode forces the real Claude spawn onto the PTY and preserves tier effort and last settings', async () => {
  const result = await launch({ provider: 'anthropic', model: 'claude-fable-5.1', effort: 'high', version: '2.1.284', ultracode: true });
  assert.equal(result.call.transport, 'pty');
  assertClaude(result.call, 'high', true);
  assert.deepEqual(result.metadata.resolvedUltracode, { requested: true, applied: true, skipReason: null });
  assert.ok(result.warnings.some(event => /may be unavailable/.test(event.message)));
  assert.ok(result.warnings.some(event => /tier runtime ceiling/.test(event.message)));
});

test('Claude ultra clamps once to max; no-effort models drop effort with a warning; defaults stay off', async () => {
  for (const pty of [false, true]) {
    const max = await launch({ provider: 'anthropic', model: 'claude-opus-5', effort: 'ultra', version: '2.1.284', pty });
    assertClaude(max.call, 'max', false);
    assert.ok(max.warnings.some(event => /Ultra is available only on Codex/.test(event.message)));
    const legacy = await launch({ provider: 'anthropic', model: 'claude-haiku-4-5', effort: 'high', pty });
    assertClaude(legacy.call, null, false);
    assert.ok(legacy.warnings.some(event => /no effort/.test(event.message)));
  }
});

test('every ultracode skip still reaches a real Claude spawn with explicit warning', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-ultracode-settings-'));
  try {
    const cwd = join(root, 'project'), configDir = join(root, 'child-config'), ignored = join(root, 'ignored-config');
    for (const dir of [join(cwd, '.claude'), configDir, ignored]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(ignored, 'settings.json'), JSON.stringify({ disableWorkflows: true }));
    const base = { provider: 'anthropic', model: 'claude-opus-5', effort: 'medium', version: '2.1.284', ultracode: true, cwd, env: { CLAUDE_CONFIG_DIR: configDir } };
    for (const options of [{ version: null }, { version: '2.1.283' }, { model: 'claude-opus-4-6' }, { model: 'custom-claude' },
      { env: { ...base.env, CLAUDE_CODE_DISABLE_WORKFLOWS: '1' } }, { sandboxed: true }, { ptyAvailable: false }, { trustFails: true }]) {
      const result = await launch({ ...base, ...options });
      assertClaude(result.call, options.model === 'custom-claude' ? null : 'medium', false);
      assert.equal(result.metadata.resolvedUltracode.applied, false);
      assert.ok(result.metadata.resolvedUltracode.skipReason);
      assert.ok(result.warnings.some(event => event.message === result.metadata.resolvedUltracode.skipReason));
      if (options.sandboxed) {
        assert.equal(result.call.transport, 'headless');
        assert.deepEqual(settingsFlags(result.call.args).at(-1).permissions.allow, ['Workflow']);
        assert.equal(result.call.args[result.call.args.indexOf('--permission-mode') + 1], 'acceptEdits');
      }
    }
    for (const file of [join(configDir, 'settings.json'), join(cwd, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.local.json')]) {
      for (const setting of [{ disableWorkflows: true }, { enableWorkflows: false }]) {
        const text = JSON.stringify(setting); writeFileSync(file, text);
        const result = await launch(base);
        assertClaude(result.call, 'medium', false);
        assert.ok(result.metadata.resolvedUltracode.skipReason.includes(file));
        assert.equal(readFileSync(file, 'utf8'), text, 'settings file stays unchanged');
        rmSync(file);
      }
    }
    const allowed = await launch(base);
    assertClaude(allowed.call, 'medium', true);
    assert.equal(readFileSync(join(ignored, 'settings.json'), 'utf8'), '{"disableWorkflows":true}');
    const defaultHome = join(root, 'default-home'); mkdirSync(join(defaultHome, '.claude'), { recursive: true });
    writeFileSync(join(defaultHome, '.claude', 'settings.json'), '{"disableWorkflows":true}');
    const defaults = await resolveUltracodeLaunch({ requested: true, provider: 'anthropic', model: 'claude-opus-5', claudeVersion: '2.1.284', cwd, home: defaultHome });
    assert.match(defaults.skipReason, /workflows disabled/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('non-Anthropic ultracode is skipped with persisted diagnostics and still spawns', async () => {
  const result = await launch({ ultracode: true });
  assert.equal(result.metadata.resolvedUltracode.applied, false);
  assert.match(result.metadata.resolvedUltracode.skipReason, /Claude Code harness/);
  assert.ok(result.warnings.some(event => event.message === result.metadata.resolvedUltracode.skipReason));
});

test('report contract waits for started workflows before delivery can kill the process', () => {
  const identity = { directory: '/fixture', path: '/fixture/report.md' };
  assert.match(runReportContract(identity, { ultracode: true }), /do not deliver the run report until every workflow you started has finished/);
  assert.doesNotMatch(runReportContract(identity), /every workflow/);
  assert.match(spawnSource, /runReportContract\(_reportDelivery, \{ ultracode: _ultracodeRequested \}\)/);
});

test('Claude version probe caches by binary path and parses version output', async () => {
  const start = server.indexOf('  async function _readClaudeCliVersionAsync(command)');
  const end = server.indexOf('\n  function _resolveCommandPathForTrace', start);
  const { parseHarnessVersion } = await import('../src/agent-harness-runtime.js');
  const calls = [];
  const read = Function('_claudeCliVersionCache', 'execFileResult', 'parseHarnessVersion', 'process',
    `${server.slice(start, end)}; return _readClaudeCliVersionAsync;`)(new Map(), async cmd => { calls.push(cmd); return { status: 0, stdout: '2.1.284 (Claude Code)' }; }, parseHarnessVersion, process);
  assert.deepEqual(await Promise.all([read('a.exe'), read('a.exe'), read('b.exe')]), ['2.1.284', '2.1.284', '2.1.284']);
  assert.deepEqual(calls, ['a.exe', 'b.exe']);
});

test('dashboard registry helpers, switches and atomic saves enforce model capabilities', async () => {
  const start = dashboard.indexOf('function _modelTierEffortOptions(');
  const end = dashboard.indexOf('function _modelTierShowsAgyEffort', start);
  const ctx = vm.createContext({ ORBIT_MODEL_REGISTRY: MODEL_REGISTRY });
  vm.runInContext(dashboard.slice(start, end), ctx);
  assert.equal(ctx._modelTierEffortOptions('openai', 'gpt-5.6').at(-1), 'ultra');
  assert.equal(ctx._modelTierEffortOptions('openai', 'gpt-6-luna').includes('ultra'), false);
  assert.equal(ctx._modelTierEffortOptions('openai', 'gpt-5.5').includes('ultra'), false);
  assert.match(ctx._modelTierEffortSelectOptions('openai', 'gpt-5.6', 'ultra'), /value="ultra" selected>Ultra/);
  const cfg = { provider: 'anthropic', model: 'claude-opus-5' };
  for (const key of ['low', 'medium', 'high', 'ludicrous']) {
    const html = ctx._modelTierUltracodeSwitch(key, cfg);
    assert.match(html, /role="switch"/); assert.doesNotMatch(html, / checked/);
  }
  for (const key of ['coordinatorReview', 'local']) assert.equal(ctx._modelTierUltracodeSwitch(key, cfg), '');
  assert.equal(ctx._modelTierUltracodeSwitch('low', { ...cfg, provider: 'openai' }), '');
  assert.equal(ctx._modelTierUltracodeSwitch('low', { ...cfg, model: 'claude-opus-4-6' }), '');
  assert.match(ctx._modelTierAgentUsageNote('openai', 'gpt-6-sol'), /Runs several agents at once and uses your limits much faster. Best on runs you're watching./);
  const saves = [];
  Object.assign(ctx, { state: { modelTiers: {}, settings: {} }, _modelTierSaveInFlight: {},
    _cloneModelTierConfig: structuredClone, _setModelTierSaving: () => {}, requestAnimationFrame: fn => fn(),
    fetch: async (_url, options) => { saves.push(JSON.parse(options.body)); return { ok: true, json: async () => ({}) }; },
  });
  const saveStart = dashboard.indexOf('function saveModelTierSetting(');
  const saveEnd = dashboard.indexOf('// #2906', saveStart);
  vm.runInContext(dashboard.slice(saveStart, saveEnd), ctx);
  for (const update of [{ provider: 'openai', model: 'gpt-6-luna' }, { model: 'claude-opus-4-6' }, { custom: 'private-model' }]) {
    ctx.state.modelTiers.high = { ...cfg, effort: 'ultra', ultracode: true };
    await ctx.saveModelTierSettingsAtomic('high', update);
    const saved = saves.at(-1).high;
    assert.equal(saved.ultracode, false);
    assert.equal(saved.effort, update.custom ? 'default' : 'max');
  }
  ctx.state.modelTiers.high = { provider: 'openai', model: 'gpt-6-sol' };
  await ctx.saveModelTierSettingsAtomic('high', { effort: 'high' });
  assert.equal(saves.at(-1).high.ultracode, false, 'dashboard always sends explicit boolean');
  assert.match(dashboard, /function onModelTierUltracodeChange[\s\S]*?saveModelTierSetting\(tier, 'ultracode'/);
});

test('#8150 per-prompt overrides reach actual Codex and Claude launch arguments through the final shared plan', async () => {
  for (const pty of [false, true]) {
    const enabled = await launch({ effort: 'low', override: { effort: 'ultra' }, pty });
    assert.ok(enabled.call.args.includes('model_reasoning_effort="ultra"'));
    assert.equal(enabled.metadata.effortSource, 'override');
    const stale = await launch({ effort: 'low', model: 'gpt-6-luna', override: { effort: 'ultra' }, pty });
    assert.ok(stale.call.args.includes('model_reasoning_effort="max"'));
    assert.equal(stale.metadata.effortSource, 'override');
    assert.ok(stale.warnings.some(event => /using max/.test(event.message)));
    const claude = await launch({ provider: 'anthropic', model: 'claude-opus-5', effort: 'medium', override: { effort: 'ultra' }, version: '2.1.284', pty });
    assert.equal(claude.call.args[claude.call.args.indexOf('--effort') + 1], 'medium');
    assert.ok(!claude.call.args.includes('ultra'));
    assert.equal(claude.metadata.effortSource, 'tier');
    assert.ok(claude.warnings.some(event => /Ultra.*unavailable/.test(event.message)));
  }
  const disabled = await launch({ provider: 'anthropic', model: 'claude-opus-5', effort: 'high', ultracode: true, override: { effort: 'default', ultracode: false }, version: '2.1.284' });
  assert.ok(!disabled.call.args.includes('--effort'));
  assert.equal(disabled.metadata.resolvedUltracode.applied, false);
  assert.ok(settingsFlags(disabled.call.args).every(settings => settings.ultracode !== true));
  assert.equal(disabled.metadata.effortSource, 'override');
  assert.equal(disabled.metadata.ultracodeSource, 'override');
});
test('tier correction uses effective custom model and never rejects supported field types', () => {
  const tier = { provider: 'anthropic', model: 'claude-opus-5', effort: 'xhigh', ultracode: true };
  assert.deepEqual(correctModelTier(tier, { key: 'high' }), tier);
  assert.deepEqual(correctModelTier({ ...tier, model: 'claude-opus-4-6' }, { key: 'high' }), { ...tier, model: 'claude-opus-4-6', effort: 'max', ultracode: false });
  assert.equal(correctModelTier({ ...tier, custom: 'unknown' }, { key: 'high' }).ultracode, false);
});
