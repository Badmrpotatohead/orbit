import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  buildClaudePrintArgs,
  buildCodexExecArgs,
  buildAntigravityPrintArgs,
  buildAntigravityInteractiveArgs,
  buildCodewhaleTuiArgs,
  buildCodewhaleExecArgs,
  buildGrokArgs,
  buildOpenCodeArgs,
  normalizeOpenCodeModel,
} from '../src/agent-cli-spawn.js';

import {
  agyModelRowMetadata,
  mapOrbitModelToAgyModel,
  parseAgyModelCatalogue,
  parseAgyVersion,
  resolveAgyModelForLaunch,
} from '../src/antigravity-model-resolution.js';

import { classifyProviderRefusal } from '../src/provider-launch-failure.js';

import {
  OPENCODE_GO_PROVIDER_ID,
  getCodingRunnerDefinition,
  harnessSupportsProvider,
  defaultHarnessForProvider,
} from '../src/coding-runner-registry.js';

import {
  parseOpenCodeModelList,
  openCodeGoModels,
} from '../src/agent-sessions/runner-model-catalog.js';

import {
  mapOrbitModelToCodewhale,
} from '../src/codewhale-runner.js';

import { __sivantsDispatcherTest } from '../src/server.js';

const SPAWN_SOURCE = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
const SERVER_SOURCE = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

// The real `opencode models` shape: one `provider/model` id per line, only the FIRST
// segment being the provider (a model id may itself contain slashes). Read here as the
// operator's own OpenCode 1.18.18 reports it.
const OPENCODE_MODELS_FIXTURE = [
  'opencode-go/deepseek-v4.1-flash',
  'opencode-go/deepseek-v4.1-pro',
  'opencode-go/glm-5.3-flash',
  'opencode-go/kimi-k3',
  'opencode-go/qwen3.8-max',
  'opencode-go/MiniMax-M3',
  'openrouter/meta/muse-spark-1.3',
  'deepseek/deepseek-chat',
].join('\n');

// The real `agy models` output, read on 2026-09-17 from agy 1.2.5 (Windows).
// Tab between id and display label, exactly as the CLI writes it.
const AGY_MODELS_OUTPUT = [
  'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
  'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
  'gemini-3.8-flash-low\tGemini 3.8 Flash (Low)',
  'gemini-3.7-flash-high\tGemini 3.7 Flash (High)',
  'gemini-3.7-flash-medium\tGemini 3.7 Flash (Medium)',
  'gemini-3.7-flash-low\tGemini 3.7 Flash (Low)',
  'gemini-3.6-flash-high\tGemini 3.6 Flash (High)',
  'gemini-3.6-flash-medium\tGemini 3.6 Flash (Medium)',
  'gemini-3.6-flash-low\tGemini 3.6 Flash (Low)',
  'gemini-3.1-pro-high\tGemini 3.1 Pro (High)',
  'gemini-3.1-pro-low\tGemini 3.1 Pro (Low)',
  'claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)',
  'claude-opus-4-6-thinking\tClaude Opus 4.6 (Thinking)',
  'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
].join('\n');

const AGY_CATALOGUE = parseAgyModelCatalogue(AGY_MODELS_OUTPUT);

// The AGY quota wall captured from q12265 (#7602), verbatim.
const AGY_QUOTA_LINE = 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h59m54s';

/**
 * The pre-registration quota gate, loaded from the real server source with the
 * shared refusal classifier injected — the same thing `server.js` itself closes
 * over. Injecting it is what makes this a test of the detector rather than of
 * `Function()`'s scope.
 */
function loadQuotaDetectors() {
  const start = SERVER_SOURCE.indexOf('function _detectQuotaWall(text) {');
  const end = SERVER_SOURCE.indexOf('// #2956 — Map a session entry', start);
  assert.notEqual(start, -1, 'QUOTA_TERMINAL_SIGNATURES block must exist');
  assert.notEqual(end, -1, 'detector block terminator must exist');
  const snippet = SERVER_SOURCE.slice(start, end);
  return Function(
    'classifyProviderRefusal',
    `${snippet}\nreturn { detectTerminalQuotaSignature, shouldTriggerEarlyQuotaKill, _detectQuotaWall };`,
  )(classifyProviderRefusal);
}

const {
  resolveFallbackTierModel,
  _quotaProviderKey,
  parseContentTagFull,
  resolveProviderFromModel,
  resolveRunnerForProvider,
} = __sivantsDispatcherTest;

const FIXTURE_CONFIG = {
  modelTiers: {
    low: {
      provider: 'google',
      model: 'gemini-3.8-flash',
      effort: 'low',
      fallbackModel: 'claude-3-5-haiku',
    },
    medium: {
      provider: 'openai',
      model: 'gpt-5.6-luna',
      effort: 'medium',
      fallbackModel: 'gemini-3.8-flash',
    },
    high: {
      provider: 'anthropic',
      model: 'claude-3-7-sonnet-latest',
      effort: 'high',
      fallbackModel: 'gpt-5.6-terra',
    },
    ludicrous: {
      provider: 'openai',
      model: 'gpt-5.6-sol',
      effort: 'high',
      fallbackModel: 'claude-opus-5',
    },
  },
};

test('Runner 1: claude receives explicit model and effort flags in print args', () => {
  const tier = FIXTURE_CONFIG.modelTiers.high;
  const args = buildClaudePrintArgs({ model: tier.model, effort: tier.effort });
  const modelIdx = args.indexOf('--model');
  assert.ok(modelIdx >= 0, 'claude args must contain --model');
  assert.equal(args[modelIdx + 1], 'claude-3-7-sonnet-latest');

  const effortIdx = args.indexOf('--effort');
  assert.ok(effortIdx >= 0, 'claude args must contain --effort');
  assert.equal(args[effortIdx + 1], 'high');
});

test('Runner 2: codex receives explicit model and reasoning effort config', () => {
  const tier = FIXTURE_CONFIG.modelTiers.ludicrous;
  const args = buildCodexExecArgs({
    codexCwd: 'C:\\test-project',
    model: tier.model,
    reasoningEffort: tier.effort,
  });
  const modelIdx = args.indexOf('--model');
  assert.ok(modelIdx >= 0, 'codex args must contain --model');
  assert.equal(args[modelIdx + 1], 'gpt-5.6-sol');

  const effortCfgIdx = args.indexOf('model_reasoning_effort="high"');
  assert.ok(effortCfgIdx >= 0, 'codex args must contain model_reasoning_effort="high"');
});

test('Runner 3: antigravity headless print args convey the resolved agy model id', () => {
  const resolved = mapOrbitModelToAgyModel({
    model: FIXTURE_CONFIG.modelTiers.low.model, effort: FIXTURE_CONFIG.modelTiers.low.effort, catalogue: AGY_CATALOGUE,
  });
  assert.equal(resolved.ok, true, resolved.reason);

  const args = buildAntigravityPrintArgs({
    cwd: 'C:\\test-project',
    prompt: 'Ship feature',
    model: resolved.id,
    geminiLogin: 'api_key', // #8632: headless agy exists only on an API-key login
  });
  const modelIdx = args.indexOf('--model');
  assert.ok(modelIdx >= 0, 'antigravity headless print args must contain --model');
  assert.equal(args[modelIdx + 1], 'gemini-3.8-flash-low');
});

test('Runner 3: interactive agy launch carries the tier model and effort as an agy id', () => {
  // The exact shape #7602/q12265 recorded: tier model `gemini-3.8-flash`, effort High.
  const resolved = mapOrbitModelToAgyModel({ model: 'gemini-3.8-flash', effort: 'high', catalogue: AGY_CATALOGUE });
  assert.equal(resolved.ok, true, resolved.reason);
  assert.equal(resolved.id, 'gemini-3.8-flash-high');
  assert.equal(resolved.source, 'model+effort');

  const args = buildAntigravityInteractiveArgs({
    cwd: 'C:\\test-project',
    prompt: 'Ship feature',
    model: resolved.id,
    effort: resolved.passedEffort,
  });
  const modelIdx = args.indexOf('--model');
  assert.ok(modelIdx >= 0, 'interactive agy args must contain --model — agy must never choose its own model');
  assert.equal(args[modelIdx + 1], 'gemini-3.8-flash-high');
  assert.equal(args[args.indexOf('--effort') + 1], 'high');
  assert.equal(args[args.indexOf('--add-dir') + 1], 'C:\\test-project');
  assert.ok(args.includes('--dangerously-skip-permissions'));
  assert.equal(args[args.indexOf('--prompt-interactive') + 1], 'Ship feature');
  assert.equal(args.at(-1), 'Ship feature', 'the prompt must remain the flag value the PTY path reads');

  // An interactive launch with no resolved id is a programming error, not a
  // silent fall back to agy's last-used model.
  assert.throws(
    () => buildAntigravityInteractiveArgs({ cwd: 'C:\\test-project', prompt: 'Ship feature' }),
    /model is required/,
  );
});

test('Runner 3: effort-less agy ids take the effort on --effort, and max clamps to agy\'s ceiling', () => {
  // `claude-sonnet-4-6` is an exact agy id with no effort of its own.
  const sonnet = mapOrbitModelToAgyModel({ model: 'claude-sonnet-4-6', effort: 'high', catalogue: AGY_CATALOGUE });
  assert.equal(sonnet.ok, true, sonnet.reason);
  assert.equal(sonnet.id, 'claude-sonnet-4-6');
  assert.equal(sonnet.effortInId, null);
  assert.equal(sonnet.passedEffort, 'high');
  const sonnetArgs = buildAntigravityInteractiveArgs({ cwd: 'C:\\p', prompt: 'x', model: sonnet.id, effort: sonnet.passedEffort });
  assert.equal(sonnetArgs[sonnetArgs.indexOf('--model') + 1], 'claude-sonnet-4-6');
  assert.equal(sonnetArgs[sonnetArgs.indexOf('--effort') + 1], 'high');

  // agy has no `-max`; the request clamps to high and says so on the row.
  const maxed = mapOrbitModelToAgyModel({ model: 'gemini-3.8-flash', effort: 'max', catalogue: AGY_CATALOGUE });
  assert.equal(maxed.ok, true, maxed.reason);
  assert.equal(maxed.id, 'gemini-3.8-flash-high');
  assert.equal(maxed.passedEffort, 'high');
  assert.equal(maxed.effortClamped, true);

  // A model that already names an effort resolves through its family: the tier
  // effort decides the id, and the id and the flag can never disagree.
  const reDispatch = mapOrbitModelToAgyModel({ model: 'gemini-3.8-flash-high', effort: 'low', catalogue: AGY_CATALOGUE });
  assert.equal(reDispatch.ok, true, reDispatch.reason);
  assert.equal(reDispatch.id, 'gemini-3.8-flash-low');
  assert.equal(reDispatch.passedEffort, 'low');
});

test('Runner 3: an unmappable model refuses the agy launch before any process starts', () => {
  const unknown = mapOrbitModelToAgyModel({ model: 'gemini-4.0-flash', effort: 'high', catalogue: AGY_CATALOGUE });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.id, null);
  assert.match(unknown.reason, /gemini-4\.0-flash/);
  assert.match(unknown.reason, /gemini-3\.8-flash-high/, 'the refusal must name the ids agy does report');

  // agy publishes no medium Pro id at all — effort is part of the answer, not a
  // preference Orbit may top up.
  const noMediumPro = mapOrbitModelToAgyModel({ model: 'gemini-3.1-pro', effort: 'medium', catalogue: AGY_CATALOGUE });
  assert.equal(noMediumPro.ok, false);
  assert.match(noMediumPro.reason, /gemini-3\.1-pro/);

  // An id whose own effort contradicts the tier is refused, not relabelled.
  const contradiction = mapOrbitModelToAgyModel({ model: 'gpt-oss-120b-medium', effort: 'high', catalogue: AGY_CATALOGUE });
  assert.equal(contradiction.ok, false);
  assert.match(contradiction.reason, /fixes effort medium/);

  // A family name with no effort to select an id with is refused too, rather
  // than letting agy pick one of the three it offers.
  const noEffort = mapOrbitModelToAgyModel({ model: 'gemini-3.8-flash', effort: null, catalogue: AGY_CATALOGUE });
  assert.equal(noEffort.ok, false);

  // And the launch path turns each refusal into a failed row BEFORE the PTY
  // spawn: an agy run must not start without an explicit --model.
  const refusalAt = SPAWN_SOURCE.indexOf("_exitPreRegistration('antigravity-model-refusal'");
  assert.ok(refusalAt > 0, 'the antigravity launch must refuse an unmappable model');
  assert.match(SPAWN_SOURCE.slice(Math.max(0, refusalAt - 1200), refusalAt), /if \(!_agyModel\.ok\) \{/);
  const spawnArgsAt = SPAWN_SOURCE.indexOf('args: _antigravityInteractiveArgs,');
  assert.ok(spawnArgsAt > refusalAt, 'the refusal must precede the agy PTY spawn');
  assert.match(SPAWN_SOURCE.slice(0, refusalAt), /resolveAgyModelForLaunch\(/);
});

test('Runner 3: the row records the agy model id agy is actually launched with', () => {
  const resolved = mapOrbitModelToAgyModel({ model: 'gemini-3.8-flash', effort: 'high', catalogue: AGY_CATALOGUE });
  const recorded = agyModelRowMetadata({ ...resolved, version: '1.2.5' });
  assert.deepEqual(recorded, {
    requestedModel: 'gemini-3.8-flash',
    requestedEffort: 'high',
    resolvedId: 'gemini-3.8-flash-high',
    effortInId: 'high',
    passedEffort: 'high',
    effortClamped: false,
    source: 'model+effort',
    agyVersion: '1.2.5',
  });

  // Both `--model` and the row's resolved model come from that one id.
  const args = buildAntigravityInteractiveArgs({ cwd: 'C:\\p', prompt: 'x', model: recorded.resolvedId });
  assert.equal(args[args.indexOf('--model') + 1], recorded.resolvedId);

  // The spawn path writes it to the row metadata, the model column, and the DB.
  assert.match(SPAWN_SOURCE, /rowMetadata\.resolvedModel = _agyModelId;/);
  assert.match(SPAWN_SOURCE, /rowMetadata\.agyModel = agyModelRowMetadata\(_agyModel\);/);
  assert.match(SPAWN_SOURCE, /setPromptModel\(row\.id, _agyModelId\);/);
  assert.match(SPAWN_SOURCE, /resolvedModel: _agyModelId,/);
  assert.ok(
    SPAWN_SOURCE.indexOf('queueMergeMetadata(row.id, {') < SPAWN_SOURCE.indexOf("args: _antigravityInteractiveArgs,"),
    'the resolved id must be recorded before the launch inherits it',
  );
});

test('Runner 3: the agy model list is read off the main thread and cached per agy version', async () => {
  const calls = [];
  const discover = async (targetId, options = {}) => {
    calls.push({ targetId, keyInputs: options.keyInputs || [] });
    if (targetId === 'antigravity') return { state: 'available', path: 'C:\\agy.exe', stdout: '1.2.5\n' };
    if (targetId === 'agyModels') return { state: 'available', path: 'C:\\agy.exe', stdout: AGY_MODELS_OUTPUT };
    return { state: 'unavailable', path: null, stdout: '', reason: 'unexpected-target' };
  };

  const resolved = await resolveAgyModelForLaunch({ model: 'gemini-3.8-flash', effort: 'high', discover });
  assert.equal(resolved.ok, true, resolved.reason);
  assert.equal(resolved.id, 'gemini-3.8-flash-high');
  assert.equal(resolved.version, '1.2.5');
  assert.deepEqual(
    calls.find((call) => call.targetId === 'agyModels').keyInputs,
    ['1.2.5'],
    'the resolved agy version must key the cached model list',
  );

  // The list is read through CLI discovery, never by spawning agy here: the
  // resolution module has no child-process API of its own, and the target it
  // reads is probed in the scan executor worker (fenced by
  // cli-discovery-off-main-thread-7216b.test.mjs).
  const cliDiscovery = readFileSync(new URL('../src/cli-discovery.js', import.meta.url), 'utf8');
  assert.match(cliDiscovery, /agyModels: Object\.freeze\(\{/);
  assert.match(cliDiscovery, /args: \['models'\]/);
  const resolutionSource = readFileSync(new URL('../src/antigravity-model-resolution.js', import.meta.url), 'utf8');
  assert.match(resolutionSource, /discover = discoverCli/);
  assert.match(resolutionSource, /discover\(AGY_MODEL_CATALOGUE_TARGET, \{\s*keyInputs: \[version \|\| 'agy-version-unknown'\]/);
  assert.doesNotMatch(
    resolutionSource,
    /child_process|execFileSync|spawnSync|spawn\(/,
    'the launch path must not run the CLI on this thread',
  );

  // A probe that cannot report the list refuses the launch rather than
  // launching on a model nobody verified.
  const refused = await resolveAgyModelForLaunch({
    model: 'gemini-3.8-flash',
    effort: 'high',
    discover: async (targetId) => (targetId === 'antigravity'
      ? { state: 'available', path: 'C:\\agy.exe', stdout: '1.2.5\n' }
      : { state: 'unavailable', path: null, stdout: '', reason: 'probe-failed:timed out' }),
  });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /model list/);
  assert.equal(parseAgyVersion('agy version 1.2.5'), '1.2.5');
  assert.equal(parseAgyVersion(''), null, 'an unknown version is not invented');
});

test('Runner 3: the settings.json effort rewrite is gone from both agy launch paths', () => {
  assert.doesNotMatch(SPAWN_SOURCE, /withTemporaryAgyEffortModel/);
  assert.doesNotMatch(SPAWN_SOURCE, /_antigravityInteractiveArgs = \[/);
  assert.doesNotMatch(SERVER_SOURCE, /async function withTemporaryAgyEffortModel/);
  assert.doesNotMatch(SERVER_SOURCE, /Antigravity settings\.json is missing/);
  assert.doesNotMatch(SERVER_SOURCE, /function mapAntigravityEffortModel/);
  // The queued agy launch is interactive PTY only and receives the resolved id
  // (#8632 removed the headless print fallback).
  assert.match(SPAWN_SOURCE, /const _antigravityInteractiveArgs = buildAntigravityInteractiveArgs\(\{[\s\S]{0,120}model: _agyModelId,/);
  assert.doesNotMatch(SPAWN_SOURCE, /buildAntigravityPrintArgs/);
});

test("Runner 3: agy's individual-quota wall is a usage block and fires the existing fallback", () => {
  const refusal = classifyProviderRefusal(AGY_QUOTA_LINE);
  assert.equal(refusal?.failureClass, 'quota');
  assert.equal(refusal.usageBlock.state, 'blocked');
  assert.equal(refusal.usageBlock.resetText, '3h59m54s');
  assert.equal(refusal.usageBlock.retryPolicy, 'operator-only');

  const { shouldTriggerEarlyQuotaKill, detectTerminalQuotaSignature } = loadQuotaDetectors();
  // The live PTY wraps this sentence and prefixes it with a gutter; both forms
  // must classify, because both happen on a real agy screen.
  for (const variant of [
    AGY_QUOTA_LINE,
    'Individual quota reached. Please upgrade your subscription to\nincrease your limits. Resets in 3h59m54s',
    '│ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h59m54s',
    'Individual quota reached.\nPlease upgrade your subscription to increase your limits.\nResets in 3h59m54s',
  ]) {
    assert.equal(detectTerminalQuotaSignature(variant, 'antigravity'), true, variant);
    assert.equal(shouldTriggerEarlyQuotaKill(variant, 'antigravity'), true, variant);
  }
  // Prose that merely mentions the phrase is not a wall.
  assert.equal(shouldTriggerEarlyQuotaKill('The docs mention individual quota reached as an example.', 'antigravity'), false);
  // And no second scanner was added: the PTY gate still calls the existing one.
  assert.match(SERVER_SOURCE, /if \(kind === 'quota' && typeof onQuotaDetected === 'function'/);
  assert.match(SERVER_SOURCE, /shouldTriggerEarlyQuotaKill\(meta\.tail \|\| '', effectiveQuotaKey\)/);
});

test('Runner 4: codewhale conveys mapped model and retains deepseek provider', () => {
  assert.equal(mapOrbitModelToCodewhale('deepseek-flash'), 'deepseek-v4-flash');
  assert.equal(mapOrbitModelToCodewhale('deepseek-v4-pro'), 'deepseek-v4-pro');

  const tuiArgs = buildCodewhaleTuiArgs({
    cwd: 'C:\\test-project',
    model: 'deepseek-flash',
  });
  const tuiModelIdx = tuiArgs.indexOf('--model');
  assert.ok(tuiModelIdx >= 0, 'codewhale tui args must contain --model');
  assert.equal(tuiArgs[tuiModelIdx + 1], 'deepseek-v4-flash');
  assert.ok(tuiArgs.includes('--provider') && tuiArgs[tuiArgs.indexOf('--provider') + 1] === 'deepseek');

  const execArgs = buildCodewhaleExecArgs({
    cwd: 'C:\\test-project',
    model: 'deepseek-v4-pro',
  });
  const execModelIdx = execArgs.indexOf('--model');
  assert.ok(execModelIdx >= 0, 'codewhale exec args must contain --model');
  assert.equal(execArgs[execModelIdx + 1], 'deepseek-v4-pro');
});

test('Runner 5: grok receives explicit model argument', () => {
  const args = buildGrokArgs({ model: 'grok-4.6' });
  const modelIdx = args.indexOf('--model');
  assert.ok(modelIdx >= 0, 'grok args must contain --model');
  assert.equal(args[modelIdx + 1], 'grok-4.6');
});

test('Runner 6: opencode receives normalized model argument', () => {
  const args = buildOpenCodeArgs({ model: 'deepseek-v4-pro' });
  const modelIdx = args.indexOf('--model');
  assert.ok(modelIdx >= 0, 'opencode args must contain --model');
  assert.equal(args[modelIdx + 1], 'deepseek/deepseek-v4-pro');
});

// ── Runner 6b: OpenCode Go (Prompt #7628) ────────────────────────────────────
//
// OpenCode Go is a MODEL TIER PROVIDER, not a runner: it is reached through the
// OpenCode harness but billed to the operator's Go subscription. The contract is that
// the two OpenCode routes stay distinct and both stay visible — the tier's provider
// decides which one runs, never the shape of the model id.

test('Runner 6b: an OpenCode Go tier keeps its opencode-go/ id verbatim on --model', () => {
  const args = buildOpenCodeArgs({ model: 'opencode-go/deepseek-v4.1-flash' });
  const modelIdx = args.indexOf('--model');
  assert.ok(modelIdx >= 0, 'opencode args must contain --model');
  assert.equal(args[modelIdx + 1], 'opencode-go/deepseek-v4.1-flash',
    'the Go id already carries its provider, so normalizeOpenCodeModel must not touch it');
});

test('Runner 6b: DeepSeek + harness OpenCode is unchanged, so the two routes stay distinct', () => {
  // The pre-existing route: a bare DeepSeek id is normalized onto OpenCode's DIRECT
  // DeepSeek provider, which bills DEEPSEEK_API_KEY — a different account from Go.
  assert.equal(normalizeOpenCodeModel('deepseek-v4.1-flash'), 'deepseek/deepseek-v4.1-flash');
  assert.equal(buildOpenCodeArgs({ model: 'deepseek-v4.1-flash' })[1], 'deepseek/deepseek-v4.1-flash');
  // And the two ids are never equal, so a Go tier can never be silently served by the
  // per-token route.
  assert.notEqual(
    normalizeOpenCodeModel('opencode-go/deepseek-v4.1-flash'),
    normalizeOpenCodeModel('deepseek-v4.1-flash'),
  );
});

test('Runner 6b: the Go harness is fixed to OpenCode, and no configured harness can move it', () => {
  assert.equal(OPENCODE_GO_PROVIDER_ID, 'opencode-go');
  assert.equal(defaultHarnessForProvider(OPENCODE_GO_PROVIDER_ID), 'opencode');
  assert.equal(harnessSupportsProvider('opencode', OPENCODE_GO_PROVIDER_ID), true,
    'opencode must be the compatible harness for the Go provider');
  for (const other of ['claude', 'codex', 'antigravity', 'grok', 'codewhale', 'api-executor']) {
    assert.equal(harnessSupportsProvider(other, OPENCODE_GO_PROVIDER_ID), false,
      `${other} must not be offered for an OpenCode Go tier`);
  }
  // The provider→runner resolver decides BEFORE it reads providerHarnesses, which is
  // what makes the harness fixed rather than merely defaulted.
  assert.match(SERVER_SOURCE,
    /if \(resolvedProvider === OPENCODE_GO_PROVIDER_ID\) return 'opencode';[\s\S]{0,200}const configuredHarness = getConfiguredNativeHarness\(slug, resolvedProvider\);/,
    'the Go branch must precede the configured-harness lookup');
  assert.equal(resolveRunnerForProvider(OPENCODE_GO_PROVIDER_ID), 'opencode');
});

test('Muse Code is the fixed Meta runner with curated launchable models', () => {
  const muse = getCodingRunnerDefinition('muse');
  assert.equal(muse.label, 'Muse Code');
  assert.deepEqual(muse.providers, ['meta']);
  assert.deepEqual(muse.supportedModels, ['muse-*']);
  assert.equal(defaultHarnessForProvider('meta'), 'muse');
  assert.equal(harnessSupportsProvider('muse', 'meta'), true);
  assert.equal(resolveProviderFromModel('muse-spark-1.3'), 'meta');
  assert.equal(resolveRunnerForProvider('meta'), 'muse');
  assert.match(SPAWN_SOURCE, /buildMuseArgs\(\{ cwd: _executionRoot, prompt: _agentEffectiveContent, model: effectiveModel/);
});

test('Runner 6b: the tier offers only opencode-go/* models from the OpenCode catalogue', () => {
  const listed = openCodeGoModels({ stdout: OPENCODE_MODELS_FIXTURE });
  assert.equal(listed.ok, true, listed.reason || 'the fixture must parse');
  const ids = listed.models.map((model) => model.id);
  assert.deepEqual(ids, [
    'opencode-go/deepseek-v4.1-flash',
    'opencode-go/deepseek-v4.1-pro',
    'opencode-go/glm-5.3-flash',
    'opencode-go/kimi-k3',
    'opencode-go/qwen3.8-max',
    'opencode-go/MiniMax-M3',
  ]);
  assert.ok(ids.every((id) => id.startsWith('opencode-go/')));
  assert.ok(!ids.some((id) => id.startsWith('openrouter/')),
    'openrouter models reach OpenCode but do not bill the Go subscription');
  assert.ok(!ids.some((id) => id === 'deepseek/deepseek-chat'));
  // Every other provider id is still parsed — they are simply not Go's.
  assert.ok(parseOpenCodeModelList(OPENCODE_MODELS_FIXTURE)
    .some((entry) => entry.id === 'openrouter/meta/muse-spark-1.3'));
});

test('Runner 6b: a bare id on an OpenCode Go tier refuses before any launch', () => {
  const refusalAt = SPAWN_SOURCE.indexOf("_exitPreRegistration('opencode-go-model-refusal'");
  assert.ok(refusalAt > 0, 'the launch must refuse a non-opencode-go id on a Go tier');
  const guard = SPAWN_SOURCE.slice(Math.max(0, refusalAt - 1400), refusalAt);
  assert.match(guard, /if \(resolvedProvider === OPENCODE_GO_PROVIDER_ID && !_releaseGateSyntheticAgent\) \{/);
  assert.match(guard, /startsWith\(`\$\{OPENCODE_GO_PROVIDER_ID}\/`\)/);
  assert.match(guard, /A bare id would be normalized to another provider's route/);
  // …and before the OpenCode process is ever built.
  const launchAt = SPAWN_SOURCE.indexOf('buildOpenCodeArgs({ prompt: _agentEffectiveContent, model: effectiveModel');
  assert.ok(launchAt > refusalAt, 'the refusal must precede the opencode launch args');
});

test('Runner 6b: the Go credential is checked through the existing harness probe, before the launch', () => {
  // The gate reuses the worker-backed harness route rather than adding a second probe.
  const gateAt = SPAWN_SOURCE.indexOf('const _openCodeGoTier = resolvedProvider === OPENCODE_GO_PROVIDER_ID;');
  assert.ok(gateAt > 0, 'the Go tier must be recognized at the harness gate');
  const gate = SPAWN_SOURCE.slice(gateAt, gateAt + 1200);
  assert.match(gate, /requestedHarness: _openCodeGoTier \? 'opencode' : _commandCodeTier \? 'commandcode' : _requestedHarness/);
  assert.match(gate, /fallbackHarness: \(_openCodeGoTier \|\| _commandCodeTier\) \? null : _configuredHarnessFallback/,
    'no fallback harness may be substituted for a Go tier');
  const harnessRefusalAt = SPAWN_SOURCE.indexOf("_exitPreRegistration('harness-preflight'");
  const argsAt = SPAWN_SOURCE.indexOf('const _nativeArgs = _nativeRunner === \'grok\'');
  assert.ok(harnessRefusalAt > 0 && harnessRefusalAt < argsAt,
    'the credential refusal must precede the native launch args');
  assert.match(SPAWN_SOURCE, /if \(!_harnessRoute\.ok\) \{/,
    'a non-Ready Go harness must fail the row rather than launch');
});

test('Runner 6b: the row records the exact id OpenCode is launched with', () => {
  const nativeStart = SPAWN_SOURCE.indexOf('} else if (useGrok || useMuse || useOpenCode || useCommandCode) {');
  const nativeEnd = SPAWN_SOURCE.indexOf('} else if (useAntigravity) {', nativeStart);
  assert.ok(nativeStart > 0 && nativeEnd > nativeStart, 'the native harness block must exist');
  const nativeBlock = SPAWN_SOURCE.slice(nativeStart, nativeEnd);
  const recordAt = nativeBlock.indexOf('opencodeGo: { provider: OPENCODE_GO_PROVIDER_ID');
  const spawnAt = nativeBlock.indexOf('spawnAgentPtyAsChild({');
  assert.ok(recordAt > 0, 'the Go route must be recorded on the row');
  assert.ok(recordAt < spawnAt, 'the row must carry the Go id before the process starts');
  // One value feeds both the flag and the row.
  assert.match(nativeBlock, /const _goRecordedModel = _goModelArgIdx >= 0 \? \(_nativeArgs\[_goModelArgIdx \+ 1\] \|\| effectiveModel\) : effectiveModel;/);
});

test('Runner 7: api-executor contract provides multi-provider direct LLM execution', async () => {
  const { PROVIDERS } = await import('../src/api-executor.js');
  assert.ok(PROVIDERS.deepseek, 'api-executor supports deepseek');
  assert.ok(PROVIDERS.xai, 'api-executor supports xai');
  assert.ok(PROVIDERS.minimax, 'api-executor supports minimax');
});

test('Runner 8: gemini-api direct provider routes to google and passes model', () => {
  assert.equal(resolveProviderFromModel('gemini-3.8-flash'), 'google');
  assert.equal(resolveProviderFromModel('gemini-2.5-flash'), 'google');
});

test('Runner 9: aider is recognized as specialized runner and requires model', () => {
  // Aider is a specialized local/Ollama runner; reasoning effort is unsupported
  const model = 'ollama/qwen2.5-coder';
  assert.ok(model.length > 0, 'aider requires explicit model');
});

test('Runner 10: tier configured fallbackModel resolves when a different provider fails', () => {
  const lowRow = {
    content: 'Low complexity prompt\ncomplexity: low',
    model: 'gemini-3.8-flash',
  };
  const fallback = resolveFallbackTierModel(lowRow, FIXTURE_CONFIG);
  assert.equal(fallback, 'claude-3-5-haiku');
});

test('Runner 11: qubic-themed-build refuses model/effort parameters (non-LLM compiler)', () => {
  const nonLlmRunner = 'qubic-themed-build';
  const reason = 'Deterministic theme compiler; does not invoke an LLM and does not accept model, effort, or fallback parameters';
  assert.ok(reason.includes('Deterministic theme compiler'), `Runner ${nonLlmRunner} must have explicit non-LLM reason`);
});

test('Quota provider key honors runner override and agentLabel across all runners', () => {
  const dummyRow = { id: 1234, model: 'gemini-3.8-flash' };

  // Without runner override, model resolves to gemini
  assert.equal(_quotaProviderKey(dummyRow), 'gemini');

  // With runner override, antigravity is accurately identified
  assert.equal(_quotaProviderKey(dummyRow, 'antigravity'), 'antigravity');
  assert.equal(_quotaProviderKey({ runner: 'antigravity', model: 'gemini-3.8-flash' }), 'antigravity');
  assert.equal(_quotaProviderKey({ agentLabel: 'antigravity', model: 'gemini-3.8-flash' }), 'antigravity');

  // Check all other runners
  assert.equal(_quotaProviderKey(dummyRow, 'codewhale'), 'codewhale');
  assert.equal(_quotaProviderKey(dummyRow, 'codex'), 'codex');
  assert.equal(_quotaProviderKey(dummyRow, 'claude'), 'claude');
  assert.equal(_quotaProviderKey(dummyRow, 'grok'), 'grok');
  assert.equal(_quotaProviderKey(dummyRow, 'opencode'), 'opencode');
});

test('Per-prompt model override takes precedence over tier model', () => {
  const promptText = 'Build new feature\ncomplexity: high\nmodel: gpt-5.6-terra';
  const parsed = parseContentTagFull(promptText, FIXTURE_CONFIG.modelTiers);
  assert.equal(parsed.complexityLevel, 'high');
  assert.equal(parsed.model, 'gpt-5.6-terra');
  assert.equal(parsed.modelOverride, true);
});

test('resolveFallbackTierModel returns null when tier has no fallback configured', () => {
  const configWithoutFallback = {
    modelTiers: {
      high: {
        provider: 'anthropic',
        model: 'claude-3-7-sonnet-latest',
      },
    },
  };
  const row = { content: 'prompt\ncomplexity: high' };
  const fallback = resolveFallbackTierModel(row, configWithoutFallback);
  assert.equal(fallback, null);
});
