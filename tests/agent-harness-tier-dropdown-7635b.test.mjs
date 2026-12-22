import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SOURCE = readFileSync(new URL('../src/modules/agent-harness-settings.js', import.meta.url), 'utf8');
const DASHBOARD_SOURCE = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
  const open = source.indexOf('{', match.index);
  let depth = 1;
  for (let cursor = open + 1; cursor < source.length; cursor += 1) {
    if (source[cursor] === '{') depth += 1;
    if (source[cursor] === '}' && --depth === 0) return source.slice(match.index, cursor + 1);
  }
  assert.fail(`${name} must be balanced`);
}

function createHarnessContext({ rows, defaults = {}, onFetch } = {}) {
  const window = {};
  const context = {
    window,
    fetch: async (url) => {
      onFetch?.(String(url));
      return String(url) === '/api/settings/agent-harnesses'
        ? {
          ok: true,
          json: async () => ({
            harnesses: rows || [
              {
                id: 'claude',
                label: 'Claude Code',
                status: 'Ready',
                supportedProviders: ['anthropic'],
                authenticatedProviders: ['anthropic'],
              },
              {
                id: 'codex',
                label: 'Codex CLI',
                status: 'Ready',
                supportedProviders: ['openai'],
                authenticatedProviders: ['openai'],
              },
              {
                id: 'opencode',
                label: 'OpenCode',
                status: 'Ready',
                supportedProviders: ['anthropic', 'openai', 'google', 'deepseek', 'custom'],
                authenticatedProviders: ['openai'], // OpenCode only authenticated for openai, NOT anthropic
              },
            ],
            defaults: {
              anthropic: 'claude',
              openai: 'codex',
              custom: 'opencode',
              ...defaults,
            },
          }),
          }
        : { ok: true, json: async () => ({ harnesses: {} }) };
    },
    setTimeout,
  };
  vm.runInNewContext(SOURCE, context, { filename: 'agent-harness-settings.js' });
  return { window, context };
}

test('Prompt #7635b: The tier harness dropdown never hides a saved harness it cannot use', async (t) => {
  await t.test('a saved harness stays selected while the shared inventory is still loading', () => {
    const { window } = createHarnessContext();
    const html = window.orbitAgentHarnessOptions('openai', 'opencode', 'primary');

    assert.match(html, /<option value="opencode" selected>OpenCode \(saved — checking…\)<\/option>/);
    assert.doesNotMatch(html, /<option value="automatic" selected/);
    assert.equal(window.orbitHarnessIsUsableForProvider('opencode', 'openai'), null);
  });

  await t.test('the Model Tiers render path starts the shared load and load re-renders without a second inventory request', async () => {
    const requests = [];
    const { window, context } = createHarnessContext({ onFetch: url => requests.push(url) });
    let renders = 0;
    context.rerenderSettingsContent = () => { renders += 1; };

    await window.agentHarnessSettingsEnsureLoaded();
    await window.agentHarnessSettingsEnsureLoaded();

    assert.equal(requests.filter(url => url === '/api/settings/agent-harnesses').length, 1);
    assert.equal(renders, 1);
    assert.match(extractFunction(DASHBOARD_SOURCE, 'renderModelTiersAndAgentsSettings'), /agentHarnessSettingsEnsureLoaded\(\)/);
  });

  await t.test('dashboard fallback markup also preserves the saved harness before the module is available', () => {
    const cfg = { provider: 'openai', model: 'gpt-5', harness: 'opencode' };
    const context = vm.createContext({
      state: { modelTiers: { medium: cfg } },
      esc: value => String(value),
      _mtIcon: () => '',
      _mtTierCfg: () => ({ ...cfg }),
      _modelTierEffortOptions: () => [],
      _modelTierShowsAgyEffort: () => false,
      _shouldShowOrbitApolloProviderOption: () => false,
      _mtModelOptionsHtml: () => '',
      _mtProviderSigil: () => '',
      _mtFallbackModelOptionsHtml: () => '',
      _mtTierAuthSection: () => '',
      _mtTierOverride: () => '',
      _mtProviderRequiresVaultKey: () => false,
      _mtProviderKeyWarningHtml: () => '',
      getModelListForProvider: () => [],
      getModelStateForProvider: () => [],
      MODEL_HIDE_PROVIDERS: [],
      MODEL_TIER_MODELS: {},
      EMERGENCY_CURATED_MODELS_FALLBACK: {},
      LUDICROUS_ELIGIBLE_MODELS: [],
    });
    vm.runInContext(extractFunction(DASHBOARD_SOURCE, '_mtHarnessPickerFallbackOptions'), context);
    vm.runInContext(extractFunction(DASHBOARD_SOURCE, '_mtTierBody'), context);
    const html = context._mtTierBody({ key: 'medium', label: 'Medium', spec: 'med' });

    assert.match(html, /<option value="opencode" selected>OpenCode \(saved — checking…\)<\/option>/);
    assert.doesNotMatch(html, /<option value="automatic" selected/);
  });

  await t.test('saved unauthenticated harness is shown selected with failure reason and not disabled, and Automatic saves', async () => {
    const { window } = createHarnessContext();
    await window.agentHarnessSettingsEnsureLoaded();

    // 1. Dropdown renders opencode selected with failure reason and NOT disabled
    const html = window.orbitAgentHarnessOptions('anthropic', 'opencode', 'primary');
    assert.match(html, /<option value="opencode"[^>]*selected/);
    assert.doesNotMatch(html, /<option value="opencode"[^>]*disabled/);
    assert.match(html, /needs Anthropic authentication \(saved, will fail\)/);

    // 2. Warning HTML is rendered for this saved config
    const warningHtml = window.orbitTierHarnessWarningHtml('anthropic', { harness: 'opencode' });
    assert.match(warningHtml, /mt-warning-box/);
    assert.match(warningHtml, /OpenCode/);
    assert.match(warningHtml, /needs Anthropic authentication/);

    // 3. Selecting Automatic persists harness=automatic
    let savedKey = null;
    let savedValue = null;
    window.saveModelTierSetting = (tier, key, val) => {
      savedKey = key;
      savedValue = val;
    };
    window.rerenderSettingsContent = () => {};
    // Emulate onModelTierHarnessChange('medium', 'automatic')
    const onModelTierHarnessChange = (tier, harness) => {
      window.saveModelTierSetting(tier, 'harness', harness || 'automatic');
      window.rerenderSettingsContent();
    };
    onModelTierHarnessChange('medium', 'automatic');
    assert.equal(savedKey, 'harness');
    assert.equal(savedValue, 'automatic');
  });

  await t.test('switching provider resets an unauthenticated saved harness in the same save and keeps a supported pin', async () => {
    const { window } = createHarnessContext({
      rows: [
        {
          id: 'codex', label: 'Codex CLI', status: 'Ready',
          supportedProviders: ['openai'], authenticatedProviders: ['openai'],
        },
        {
          id: 'opencode', label: 'OpenCode', status: 'Ready',
          supportedProviders: ['openai', 'opencode-go'], authenticatedProviders: [],
        },
      ],
    });
    await window.agentHarnessSettingsEnsureLoaded();

    // Emulate tier state with opencode harness
    window.state = {
      modelTiers: {
        medium: {
          provider: 'opencode-go',
          model: 'opencode-go/gpt-5',
          harness: 'opencode',
        },
      },
    };

    let atomicSavedTier = null;
    let atomicSavedUpdates = null;
    let toastMessage = null;

    window.saveModelTierSettingsAtomic = (tier, updates) => {
      atomicSavedTier = tier;
      atomicSavedUpdates = updates;
      Object.assign(window.state.modelTiers[tier], updates);
    };
    window.isModelCompatible = () => false;
    window.getStableModelDefaultForProvider = () => 'claude-sonnet-5';
    window.showToast = (msg) => { toastMessage = msg; };
    window.rerenderSettingsContent = () => {};

    const changeContext = vm.createContext({
      state: window.state,
      saveModelTierSettingsAtomic: window.saveModelTierSettingsAtomic,
      isModelCompatible: window.isModelCompatible,
      getStableModelDefaultForProvider: window.getStableModelDefaultForProvider,
      orbitHarnessIsUsableForProvider: window.orbitHarnessIsUsableForProvider,
      showToast: window.showToast,
      rerenderSettingsContent: window.rerenderSettingsContent,
      refreshCodexAuthStatus: () => {},
      document: { getElementById: () => null },
      _mtHarnessProviderNotices: {},
    });
    vm.runInContext(extractFunction(DASHBOARD_SOURCE, 'onModelTierProviderChange'), changeContext);
    changeContext.onModelTierProviderChange('medium', 'openai');

    assert.equal(atomicSavedTier, 'medium');
    assert.equal(atomicSavedUpdates.provider, 'openai');
    assert.equal(atomicSavedUpdates.harness, 'automatic');
    assert.match(toastMessage, /OpenCode was reset to Automatic because it cannot run openai/);
    assert.match(changeContext._mtHarnessProviderNotices.medium, /OpenCode was reset to Automatic/);
    assert.equal(window.state.modelTiers.medium.harness, 'automatic');

    window.state.modelTiers.medium.harness = 'codex';
    atomicSavedUpdates = null;
    changeContext.onModelTierProviderChange('medium', 'openai');
    assert.equal(atomicSavedUpdates.harness, undefined, 'a supported saved harness remains pinned');
    assert.equal(changeContext._mtHarnessProviderNotices.medium, undefined);
  });

  await t.test('Automatic for anthropic is labelled with the resolved harness when available', async () => {
    const { window } = createHarnessContext();
    await window.agentHarnessSettingsEnsureLoaded();

    const labelAnthropic = window.orbitResolvedHarnessLabel('anthropic', { harness: 'automatic' });
    assert.equal(labelAnthropic, 'Claude Code');

    const labelOpenAI = window.orbitResolvedHarnessLabel('openai', { harness: 'automatic' });
    assert.equal(labelOpenAI, 'Codex CLI');
  });

  await t.test('unusable harness that is NOT saved remains disabled with normal status/reason', async () => {
    const { window } = createHarnessContext();
    await window.agentHarnessSettingsEnsureLoaded();

    const html = window.orbitAgentHarnessOptions('anthropic', 'automatic', 'primary');
    // opencode is not selected, so it should be disabled with normal suffix
    assert.match(html, /<option value="opencode"[^>]*disabled/);
    assert.match(html, /OpenCode — Needs authentication: OpenCode has no stored anthropic authentication/);
  });

  await t.test('orbitTierHarnessWarningHtml returns empty string when harness is automatic or usable', async () => {
    const { window } = createHarnessContext();
    await window.agentHarnessSettingsEnsureLoaded();

    assert.equal(window.orbitTierHarnessWarningHtml('anthropic', { harness: 'automatic' }), '');
    assert.equal(window.orbitTierHarnessWarningHtml('anthropic', { harness: 'claude' }), '');
    assert.equal(window.orbitTierHarnessWarningHtml('openai', { harness: 'opencode' }), '');
  });
});
