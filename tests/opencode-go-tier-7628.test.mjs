// Prompt #7628 — OpenCode Go as a model-tier provider.
//
// OpenCode Go is a SUBSCRIPTION provider reached through the OpenCode harness. It is not
// a runner (OpenCode already was one) and not the per-token DeepSeek route that serves a
// model with the same name. The tests below cover the five required areas: the catalogue
// the tier offers, the picker's default/searched/grouped views, pin and hide through the
// EXISTING hide-list setting, the launch's exact `--model opencode-go/<id>`, and the two
// refusal paths (no Go credential, OpenCode not installed).
//
// WHERE THE TIER'S DATA COMES FROM (recorded here because it is the question that has to
// be answered before this file is written):
//   * the Provider list is a hardcoded <option> list inside _mtTierBody() in
//     src/dashboard.html, with the orbit-apollo entry conditional;
//   * a provider is considered valid only if it is a key of MODEL_TIER_MODELS, which is
//     derived in the browser from the server-injected ORBIT_MODEL_REGISTRY
//     (src/model-registry.js, `selectable: true` entries, injected by
//     modelRegistryBrowserPayload()/injectModelRegistry() in src/server.js);
//   * a provider's model list is getModelListForProvider(): state.settings.modelLists
//     (re-derived from the authoritative modelState) else MODEL_TIER_MODELS[provider],
//     with everything in modelHideList removed;
//   * modelHideList is a flat array of hidden model ids, a legacy MIRROR of modelState
//     where enabled === false means hidden. It is rebuilt by rebuildLegacyModelMirrors()
//     (src/config.js) on every modelState save, normalized by normalizeModelHideList()
//     (src/routes/settings.js), and applied only through filterVisibleModels()/
//     isModelHidden() in the dashboard;
//   * the last commit that added a provider to the tier Provider dropdown is 61e300c4a
//     "[Orbit] Prompt #4929 — Warn on missing model provider keys" (2026-07-09), which
//     added the xAI and Zhipu options.
//
// #7626 (Go usage in the quota drawer) has NOT landed, so no operator-editable Go limits
// table exists and the picker deliberately shows no monthly-limit figure. The test below
// asserts that absence rather than inventing a number.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

import {
  HARNESS_STATUSES,
  inspectHarness,
  parseOpenCodeAuthenticatedProviders,
  resolveHarnessRoute,
} from '../src/agent-harness-runtime.js';
import {
  OPENCODE_GO_PROVIDER_ID,
  goMakerForModelId,
  openCodeGoModels,
  parseOpenCodeModelList,
} from '../src/agent-sessions/runner-model-catalog.js';
import {
  MODEL_PIN_PREFIX,
  rebuildLegacyModelMirrors,
  resolveValidatedTierModel,
  stripModelHideListPins,
} from '../src/config.js';
import { CLI_DISCOVERY_TARGETS } from '../src/cli-discovery.js';
import { PERMISSION_POSTURES } from '../src/harness-permissions.js';
import { preflightNativeHarnessBeforeSlot } from '../src/runner-permission-preflight.js';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const settingsRoutes = readFileSync(new URL('../src/routes/settings.js', import.meta.url), 'utf8');
const catalogueSource = readFileSync(new URL('../src/agent-sessions/runner-model-catalog.js', import.meta.url), 'utf8');

// The operator's own `opencode models` answer on OpenCode 1.18.18: 27 `opencode-go/*`
// models plus hundreds of other providers'. Only the first three lines are needed to
// prove the filter, so the fixture carries two Go families, one nested-slash non-Go id
// (the shape that made a `startsWith` filter insufficient elsewhere), and one direct
// DeepSeek id — the per-token route a Go tier must never be served by.
const OPENCODE_MODELS_FIXTURE = [
  '\u001b[36mopencode-go/deepseek-v4.1-flash\u001b[39m',
  'opencode-go/glm-5.3-flash\tGLM 5.3 Flash',
  'opencode-go/kimi-k3',
  'opencode-go/qwen3.8-max',
  'opencode-go/MiniMax-M3',
  'openrouter/meta/muse-spark-1.3',
  'deepseek/deepseek-chat',
].join('\n');

const GO_MODELS = openCodeGoModels({ stdout: OPENCODE_MODELS_FIXTURE }).models;
const GO_IDS = GO_MODELS.map((model) => model.id);

function extractFunction(source, name) {
  const declaration = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = declaration.exec(source);
  assert.ok(match, `${name} declaration not found in dashboard.html`);
  const start = match.index;
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  assert.fail(`could not bound ${name}`);
}

function extractVarStatement(source, name) {
  const match = new RegExp(`var ${name} = [^;]+;`).exec(source);
  assert.ok(match, `${name} declaration not found in dashboard.html`);
  return match[0];
}

/**
 * The dashboard's own Go picker, running against a real `modelHideList` value. Nothing
 * here reimplements a rule: every reader below is extracted from src/dashboard.html, so
 * a change to the pin/hide split in the shipped code is what this test measures.
 */
function loadGoPicker({ modelTiers = {}, hideList = [], query = '' } = {}) {
  const state = { settings: { modelHideList: hideList }, modelTiers };
  const saves = [];
  const rerenders = [];
  const goState = { installed: true, credentialed: true, status: HARNESS_STATUSES.READY, reason: '', models: GO_MODELS, source: 'opencode-models', error: '' };
  const ctx = vm.createContext({
    state,
    _mtGoState: goState,
    _mtGoQueries: query ? { medium: query } : {},
    _mtGoAllOpen: {},
    _mtGoInFlight: null,
    esc: (value) => String(value ?? ''),
    escJsAttr: (value) => String(value ?? ''),
    _mtIcon: () => '<i></i>',
    saveSettingsDebounced: (options) => { saves.push(options || {}); },
    rerenderSettingsContent: (options) => { rerenders.push(options || {}); },
    document: { getElementById: () => null },
  });
  vm.runInContext([
    extractVarStatement(dashboard, 'MT_MODEL_PIN_PREFIX'),
    extractFunction(dashboard, 'getModelHideList'),
    extractFunction(dashboard, 'getModelHideSet'),
    extractFunction(dashboard, 'getModelPinSet'),
    extractFunction(dashboard, '_mtGoPinEntries'),
    extractFunction(dashboard, '_mtGoModelIds'),
    extractFunction(dashboard, '_mtGoModelById'),
    extractFunction(dashboard, '_mtGoLoading'),
    extractFunction(dashboard, '_mtGoUnavailableReason'),
    extractFunction(dashboard, '_mtGoStatusLine'),
    extractFunction(dashboard, '_mtGoInUseModelIds'),
    extractFunction(dashboard, '_mtGoDefaultModelIds'),
    extractFunction(dashboard, '_mtGoListRowsHtml'),
    extractFunction(dashboard, '_mtGoModelField'),
    extractFunction(dashboard, '_setModelListEntry'),
    extractFunction(dashboard, 'mtToggleOpenCodeGoPin'),
    extractFunction(dashboard, 'mtToggleOpenCodeGoHide'),
    extractFunction(dashboard, 'mtGoSearch'),
  ].join('\n'), ctx, { filename: 'dashboard-opencode-go.js' });
  return { ctx, state, saves, rerenders, goState };
}

/** A stand-in for the OpenCode CLI: one spawn shape, two answers. */
function openCodeCli({ authList = '', version = '1.18.18' } = {}) {
  return (command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    const output = args.includes('auth') ? authList : `${version}\n`;
    process.nextTick(() => {
      child.stdout.emit('data', output);
      child.emit('exit', 0, null);
    });
    return child;
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// 1. The catalogue the tier offers
// ═══════════════════════════════════════════════════════════════════════════════

test('#7628 — the tier offers the opencode-go models and nothing else', () => {
  const listed = openCodeGoModels({ stdout: OPENCODE_MODELS_FIXTURE });
  assert.equal(listed.ok, true, listed.reason || 'the fixture must parse');
  assert.equal(listed.source, 'opencode-models', 'the CLI answer is the primary reader');
  assert.deepEqual(GO_IDS, [
    'opencode-go/deepseek-v4.1-flash',
    'opencode-go/glm-5.3-flash',
    'opencode-go/kimi-k3',
    'opencode-go/qwen3.8-max',
    'opencode-go/MiniMax-M3',
  ]);
  assert.ok(GO_IDS.every((id) => id.startsWith('opencode-go/')));
  assert.ok(!GO_IDS.some((id) => id.startsWith('openrouter/')), 'no openrouter model may reach the tier');
  assert.ok(!GO_IDS.includes('deepseek/deepseek-chat'), 'the per-token direct route is a different provider');
  // The ANSI gutter and a trailing display column survive parsing; a nested-slash id is
  // still one entry.
  assert.ok(parseOpenCodeModelList(OPENCODE_MODELS_FIXTURE)
    .some((entry) => entry.id === 'openrouter/meta/muse-spark-1.3'));
  assert.deepEqual(GO_MODELS.map((model) => model.maker), ['DeepSeek', 'GLM', 'Kimi', 'Qwen', 'MiniMax']);
  assert.equal(goMakerForModelId('opencode-go/some-future-model-9'), 'Some');
});

test('#7628 — the list is read through the existing reader and the same catalogue declaration', () => {
  // Reuse, not a second reader: the Go list goes through #7612's reader when the CLI
  // cannot answer, and OpenCode's cache path is still written down exactly once.
  assert.match(catalogueSource, /const catalogue = toolCapableModelsFor\(\{/);
  assert.match(catalogueSource, /modelsArgs: Object\.freeze\(\['models'\]\)/,
    'the CLI command lives in the same catalogue declaration as the cache path');
  assert.equal((catalogueSource.match(/cachePath:\s*\(env, home\) =>/g) || []).length, 1,
    'the OpenCode cache path is declared exactly once, and the Go reader reuses it');
  assert.ok(CLI_DISCOVERY_TARGETS.opencodeModels, 'the CLI probe is a declared discovery target');
  assert.deepEqual([...CLI_DISCOVERY_TARGETS.opencodeModels.args], ['models']);
  assert.equal(CLI_DISCOVERY_TARGETS.opencodeModels.captureStdout, true);
  // The cache fallback returns the same ids, through the #7612 reader.
  const cache = {
    'opencode-go': { models: { 'deepseek-v4.1-flash': { name: 'DeepSeek V4.1 Flash', tool_call: true } } },
    openrouter: { models: { 'meta/muse-spark-1.3': { name: 'Muse', tool_call: true } } },
  };
  const fs = {
    readFileSync(path) {
      if (String(path).includes('models.json')) return JSON.stringify(cache);
      if (String(path).includes('opencode.json')) return '{}';
      const error = new Error('ENOENT');
      error.code = 'ENOENT';
      throw error;
    },
  };
  const fallback = openCodeGoModels({ stdout: null, fs, env: {}, home: '/home' });
  assert.equal(fallback.source, 'catalogue');
  assert.deepEqual(fallback.models.map((model) => model.id), ['opencode-go/deepseek-v4.1-flash']);
});

// ═══════════════════════════════════════════════════════════════════════════════
// 2. The picker: pinned + in use by default, searchable and grouped behind one control
// ═══════════════════════════════════════════════════════════════════════════════

test('#7628 — the default view is pinned models plus what a tier already uses', () => {
  const picker = loadGoPicker({
    modelTiers: {
      medium: { provider: 'opencode-go', model: 'opencode-go/deepseek-v4.1-flash' },
      low: { provider: 'anthropic', model: 'claude-sonnet-5' },
    },
    hideList: [`${MODEL_PIN_PREFIX}opencode-go/kimi-k3`],
  });
  assert.deepEqual(Array.from(picker.ctx._mtGoDefaultModelIds()),
    ['opencode-go/kimi-k3', 'opencode-go/deepseek-v4.1-flash'],
    'pinned first, then the model the tier runs — and nothing else');
  const html = picker.ctx._mtGoModelField('medium', 'medium', 'opencode-go/deepseek-v4.1-flash');
  assert.match(html, /id="model-dropdown-medium"/);
  assert.ok(html.includes('<option value="opencode-go/kimi-k3"'), 'the pin is offered');
  assert.ok(html.includes('<option value="opencode-go/deepseek-v4.1-flash" selected'), 'the in-use model is selected');
  for (const id of ['opencode-go/glm-5.3-flash', 'opencode-go/qwen3.8-max', 'opencode-go/MiniMax-M3']) {
    assert.ok(!html.includes(id), `${id} must not be in the default view`);
  }
  assert.match(html, /Show all Go models/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /Pin this model/);
  // No limits figure: #7626's operator-editable Go limits table has not landed, so the
  // honest answer is to show nothing rather than a number nobody can edit.
  assert.doesNotMatch(html, /\$\s?\d|monthly limit/i);
});

test('#7628 — "Show all Go models" is searchable and grouped by maker', () => {
  const picker = loadGoPicker();
  const all = picker.ctx._mtGoListRowsHtml('medium');
  for (const maker of ['DeepSeek', 'GLM', 'Kimi', 'Qwen', 'MiniMax']) {
    assert.match(all, new RegExp(`mt-go-group-label">${maker}<`), `${maker} must be its own group`);
  }
  for (const id of GO_IDS) assert.ok(all.includes(id), `${id} must be listed once the control is used`);
  assert.ok(!all.includes('openrouter/'), 'the full list is still Go-only');
  // Search narrows to the matching model without a re-render of the input.
  picker.ctx._mtGoQueries.medium = 'glm';
  const searched = picker.ctx._mtGoListRowsHtml('medium');
  assert.ok(searched.includes('opencode-go/glm-5.3-flash'));
  assert.ok(!searched.includes('opencode-go/kimi-k3'));
  // The query is per tier card: a second disclosed list is not filtered by the first.
  assert.ok(picker.ctx._mtGoListRowsHtml('high').includes('opencode-go/kimi-k3'));
  // A search that matches nothing says so rather than showing everything.
  picker.ctx._mtGoQueries.medium = 'zzz-not-a-model';
  assert.match(picker.ctx._mtGoListRowsHtml('medium'), /No OpenCode Go models match your search/);
});

// ═══════════════════════════════════════════════════════════════════════════════
// 3. Pin / hide through the existing hide-list setting, and no new store
// ═══════════════════════════════════════════════════════════════════════════════

test('#7628 — pin and hide persist through modelHideList, not a new preference store', () => {
  assert.equal(MODEL_PIN_PREFIX, 'pin:');
  const picker = loadGoPicker({ hideList: [] });
  picker.ctx.mtToggleOpenCodeGoPin('opencode-go/kimi-k3');
  assert.deepEqual(Array.from(picker.state.settings.modelHideList), ['pin:opencode-go/kimi-k3']);
  assert.equal(picker.saves.length, 1, 'the pin is written through the settings save');
  assert.equal(picker.saves[0].flush, true, 'the edit is flushed, not merely debounced');
  assert.deepEqual(Array.from(picker.ctx.getModelPinSet()).filter(Boolean).sort(), ['opencode-go/kimi-k3']);
  assert.equal(picker.ctx.getModelPinSet().has('opencode-go/kimi-k3'), true);
  assert.equal(picker.ctx.getModelHideSet().has('opencode-go/kimi-k3'), false,
    'a pin is not a hidden model');

  picker.ctx.mtToggleOpenCodeGoHide('opencode-go/glm-5.3-flash');
  assert.deepEqual(Array.from(picker.state.settings.modelHideList),
    ['pin:opencode-go/kimi-k3', 'opencode-go/glm-5.3-flash']);
  assert.equal(picker.ctx.getModelHideSet().has('opencode-go/glm-5.3-flash'), true);
  // A hidden model is out of the default view even when it is pinned; enabled:false wins
  // over curated:true everywhere else in this panel, and the Go tier follows it.
  assert.ok(!Array.from(picker.ctx._mtGoDefaultModelIds()).includes('opencode-go/glm-5.3-flash'));

  picker.ctx.mtToggleOpenCodeGoPin('opencode-go/kimi-k3');
  assert.deepEqual(Array.from(picker.state.settings.modelHideList), ['opencode-go/glm-5.3-flash'],
    'unpinning removes exactly the pin entry');
  assert.equal(picker.ctx.getModelPinSet().has('opencode-go/kimi-k3'), false);
});

test('#7628 — the server-side mirror keeps pins when it re-derives the hidden set', () => {
  const config = {
    settings: {
      modelHideList: ['claude-opus-4-8', `${MODEL_PIN_PREFIX}opencode-go/kimi-k3`],
      modelState: {
        anthropic: [
          { id: 'claude-opus-4-8', provider: 'anthropic', enabled: false, curated: true, category: 'chat' },
          { id: 'claude-sonnet-5', provider: 'anthropic', enabled: true, curated: true, category: 'chat' },
        ],
      },
    },
  };
  rebuildLegacyModelMirrors(config);
  assert.ok(config.settings.modelHideList.includes('claude-opus-4-8'), 'derived hidden models survive');
  assert.ok(config.settings.modelHideList.includes(`${MODEL_PIN_PREFIX}opencode-go/kimi-k3`),
    'a pin has no modelState row, so it must be preserved rather than recomputed');
  assert.deepEqual(stripModelHideListPins(config.settings.modelHideList), ['opencode-go/kimi-k3']);
  // Idempotent: a second rebuild does not duplicate the pin.
  rebuildLegacyModelMirrors(config);
  assert.deepEqual(config.settings.modelHideList,
    ['claude-opus-4-8', `${MODEL_PIN_PREFIX}opencode-go/kimi-k3`]);
});

test('#7628 — no second preference store and no second catalogue reader were added', () => {
  assert.doesNotMatch(dashboard, /state\.settings\.(opencodeGo|goModelPins|modelPins|goModels)\b/,
    'the Go picker must store nothing but modelHideList');
  assert.match(dashboard, /state\.settings\.modelHideList = next;/);
  assert.match(settingsRoutes, /app\.get\('\/api\/settings\/opencode-go-models', requireLocalhost/,
    'the new route is a read');
  assert.doesNotMatch(settingsRoutes, /app\.post\('\/api\/settings\/opencode-go-models'/,
    'the new route is a read, never a write');
  assert.doesNotMatch(catalogueSource, /models\.json[^\n]*JSON\.parse[\s\S]{0,200}opencode-go/,
    'no second reader of OpenCode\'s cache was introduced for the Go provider');
});

// ═══════════════════════════════════════════════════════════════════════════════
// 4. The Go tier model is shape-validated and never substituted
// ═══════════════════════════════════════════════════════════════════════════════

test('#7628 — a Go tier model is accepted by shape and refused rather than substituted', () => {
  const goTier = { provider: 'opencode-go', model: 'opencode-go/deepseek-v4.1-flash' };
  const accepted = resolveValidatedTierModel({ settings: {} }, 'low', goTier);
  assert.equal(accepted.allowed, true);
  assert.equal(accepted.model, 'opencode-go/deepseek-v4.1-flash');
  assert.equal(accepted.substituted, false, 'the curated registry cannot vouch for a Go id, and must not replace it');

  const bare = resolveValidatedTierModel({ settings: {} }, 'low', { provider: 'opencode-go', model: 'deepseek-v4.1-flash' });
  assert.equal(bare.allowed, false);
  assert.equal(bare.model, null, 'a subscription tier must never be healed onto a per-token model');
  assert.match(bare.warning, /not an opencode-go\/ id/);
  // The low tier has a known-good default (gpt-5.6-luna); the Go branch deliberately does
  // not use it, because that is exactly the substitution this provider exists to prevent.
  assert.doesNotMatch(bare.warning, /gpt-5\.6-luna/);
});

test('#7632 — switching to OpenCode Go clears the stale Claude chip and rerenders the seeded Go id', () => {
  const start = dashboard.indexOf('function onModelTierProviderChange(tier, provider)');
  const end = dashboard.indexOf('\nfunction onModelTierCustomBaseUrlChange', start);
  assert.ok(start > 0 && end > start, 'the provider switch handler must be present');
  const handler = dashboard.slice(start, end);
  assert.match(handler, /const updates = \{ provider, model: '', custom: ''/,
    'switching providers must not leave the previous Claude model in the card');
  assert.match(handler, /const goModels = mtEnsureOpenCodeGoModels\(false\);/);
  assert.match(handler, /saveModelTierSettingsAtomic\(tier, updates\)\)\.then\(\(\) => goModels\)/);
  assert.match(handler, /saveModelTierSettingsAtomic\(tier, \{ model: seed \}\)[\s\S]{0,180}rerenderSettingsContent/,
    'the card must repaint after the exact opencode-go/<model> id is saved');

  const cardStart = dashboard.indexOf('function _mtTierCard(tier)');
  const cardEnd = dashboard.indexOf('\nfunction _mtTierBody', cardStart);
  const card = dashboard.slice(cardStart, cardEnd);
  assert.match(card, /const effModel = cfg\.custom \|\| cfg\.model \|\| '\(default\)'/);
  assert.match(card, /title="\$\{esc\(effModel\)\}"/);
});

// ═══════════════════════════════════════════════════════════════════════════════
// 5. Credential refusal, and the provider staying visible when OpenCode is missing
// ═══════════════════════════════════════════════════════════════════════════════

test('#7628 — no Go credential refuses the launch, with a message that names the fix', async () => {
  // `opencode auth list` for an operator signed into Anthropic but not Go.
  assert.deepEqual(parseOpenCodeAuthenticatedProviders('  Anthropic\n'), ['anthropic']);
  assert.ok(!parseOpenCodeAuthenticatedProviders('  Anthropic\n').includes(OPENCODE_GO_PROVIDER_ID));

  const denied = await inspectHarness('opencode', {
    provider: OPENCODE_GO_PROVIDER_ID,
    force: true,
    configuredPath: process.execPath,
    env: {},
    spawnImpl: openCodeCli({ authList: 'Anthropic\n' }),
  });
  assert.equal(denied.status, HARNESS_STATUSES.NEEDS_AUTH);
  assert.match(denied.reason, /OpenCode Go subscription credential/);
  assert.match(denied.reason, /opencode auth login/);

  // The same probe with the credential present reports the subscription as available.
  // `opencode auth list` prints the provider for a human, so both spellings count.
  for (const listing of ['OpenCode Go api\n', 'opencode-go\n']) {
    assert.ok(parseOpenCodeAuthenticatedProviders(listing).includes(OPENCODE_GO_PROVIDER_ID),
      `${JSON.stringify(listing)} must read as the Go credential`);
    const allowed = await inspectHarness('opencode', {
      provider: OPENCODE_GO_PROVIDER_ID,
      force: true,
      configuredPath: process.execPath,
      env: {},
      spawnImpl: openCodeCli({ authList: listing }),
    });
    assert.equal(allowed.status, HARNESS_STATUSES.READY, listing);
  }

  // And the decision the launch path makes from that probe: no fallback harness, no launch.
  const refused = await resolveHarnessRoute({
    requestedHarness: 'opencode',
    fallbackHarness: null,
    provider: OPENCODE_GO_PROVIDER_ID,
    inspect: async () => ({ status: HARNESS_STATUSES.NEEDS_AUTH, label: 'OpenCode', reason: denied.reason }),
  });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /Setup Required/);
  assert.match(refused.reason, /OpenCode Go subscription credential/);
});

test('#7628 — the pre-claim preflight refuses a Go tier with no Go credential, before the canary', () => {
  // The native-runner preflight previously accepted "some provider is signed in" for
  // OpenCode, so a Go tier on a machine signed into Anthropic but not Go spent a whole
  // permission canary before the launch gate refused it. This drives the real preflight.
  const spawnSyncStub = (command, args) => ({
    status: 0,
    stdout: args.includes('auth') ? 'Anthropic\n' : '1.18.18\n',
    stderr: '',
  });
  const config = {
    settings: {
      agentHarnesses: {
        opencode: { executablePath: process.execPath, permissionPosture: PERMISSION_POSTURES.FULL_ACCESS },
      },
    },
  };
  let canaryCalls = 0;
  const refused = preflightNativeHarnessBeforeSlot({
    runner: 'opencode',
    config,
    model: 'opencode-go/deepseek-v4.1-flash',
    env: {},
    versionSpawnSync: spawnSyncStub,
    runCanary: () => { canaryCalls += 1; return { ok: true, status: 'passed' }; },
  });
  assert.equal(canaryCalls, 0, 'the Go credential must be checked before any canary process starts');
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 'configuration-failure');
  assert.match(refused.reason, /OpenCode Go subscription credential/);
  assert.match(refused.reason, /opencode auth login/);

  // The control: the same tier WITH the Go credential passes the credential gate, so the
  // refusal above is about the missing subscription and not about the provider itself.
  const withCredential = preflightNativeHarnessBeforeSlot({
    runner: 'opencode',
    config,
    model: 'opencode-go/deepseek-v4.1-flash',
    env: {},
    versionSpawnSync: (command, args) => ({
      status: 0,
      stdout: args.includes('auth') ? 'OpenCode Go api\n' : '1.18.18\n',
      stderr: '',
    }),
    runCanary: () => { canaryCalls += 1; return { ok: true, status: 'passed', writesAvailable: true, shellAvailable: true }; },
  });
  assert.equal(canaryCalls, 1, 'with the credential present the preflight proceeds to the canary');
  assert.notEqual(withCredential.reason, refused.reason);
  // And a non-Go OpenCode model is unaffected by the Go gate.
  const deepseekRoute = preflightNativeHarnessBeforeSlot({
    runner: 'opencode',
    config,
    model: 'deepseek-v4.1-flash',
    env: {},
    versionSpawnSync: spawnSyncStub,
    runCanary: () => { canaryCalls += 1; return { ok: true, status: 'passed', writesAvailable: true, shellAvailable: true }; },
  });
  assert.equal(canaryCalls, 2, 'the per-token OpenCode route still only needs some OpenCode auth');
  assert.notEqual(deepseekRoute.reason, refused.reason);
});

test('#7628 — the provider stays visible when OpenCode is missing, and cannot launch', async () => {
  const home = mkdtempSync(join(tmpdir(), 'orbit-go-7628-'));
  let probe;
  try {
    probe = await inspectHarness('opencode', {
      provider: OPENCODE_GO_PROVIDER_ID,
      force: true,
      configuredPath: null,
      env: { PATH: '', PATHEXT: '' },
      home,
      platform: 'win32',
      spawnImpl: openCodeCli(),
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  assert.equal(probe.status, HARNESS_STATUSES.NOT_INSTALLED);

  // Visible: the provider is offered in the tier's Provider dropdown unconditionally, and
  // the entry is labelled for the state the operator is actually in.
  assert.match(dashboard, /<option value="opencode-go" \$\{provider==='opencode-go'\?'selected':''\}>/);
  assert.match(dashboard, /_mtGoState\.installed === false\) \? 'OpenCode Go — Setup required' : 'OpenCode Go'/);
  // Launch prevented: the harness route refuses before any process is built.
  const refused = await resolveHarnessRoute({
    requestedHarness: 'opencode',
    fallbackHarness: null,
    provider: OPENCODE_GO_PROVIDER_ID,
    inspect: async () => ({ status: HARNESS_STATUSES.NOT_INSTALLED, label: 'OpenCode', reason: probe.reason }),
  });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /Setup Required/);

  // And the picker says why, in the same words.
  const picker = loadGoPicker();
  picker.ctx._mtGoState = { installed: false, credentialed: false, status: HARNESS_STATUSES.NOT_INSTALLED, reason: probe.reason, models: [], source: 'not-installed', error: '' };
  assert.match(picker.ctx._mtGoStatusLine(), /Setup required/);
  assert.match(picker.ctx._mtGoUnavailableReason(), /not installed/);
  const html = picker.ctx._mtGoModelField('medium', 'medium', '');
  assert.match(html, /id="model-dropdown-medium"[^>]*disabled/,
    'the model control is disabled while OpenCode is missing');
});
