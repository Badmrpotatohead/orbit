// Renders the real renderReviewSettings() output in a small vm sandbox that
// wires in the actual settings-design-system helpers (src/modules/settings.js)
// and the actual Model Tiers prompt-review helpers (src/dashboard.html), so
// this test exercises the shipped markup rather than a hand-rolled stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_SRC = path.resolve(__dirname, '..');

function extractTopLevelFunction(source, name) {
  const marker = `function ${name}(`;
  const start = source.indexOf(`\n${marker}`);
  if (start === -1) throw new Error(`Could not find top-level function ${name}`);
  const braceStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(start + 1, i + 1);
    }
  }
  throw new Error(`Unbalanced braces extracting ${name}`);
}

function buildSandboxContext() {
  const dashboardSrc = fs.readFileSync(path.join(REPO_SRC, 'dashboard.html'), 'utf8');
  const settingsJsSrc = fs.readFileSync(path.join(REPO_SRC, 'modules/settings.js'), 'utf8');
  const reviewSettingsSrc = fs.readFileSync(path.join(REPO_SRC, 'modules/review-settings.js'), 'utf8');

  const mtHelperNames = ['_mtCostMeter', '_mtReviewMode', '_mtPromptReviewEnabled', '_mtPolicyChip', '_mtPromptReviewSummary', '_mtPromptReviewBody'];
  const mtHelpersSrc = mtHelperNames.map(name => extractTopLevelFunction(dashboardSrc, name)).join('\n');
  const escSrc = extractTopLevelFunction(dashboardSrc, 'esc');

  const sandbox = {
    console,
    state: { settings: {} },
    // _mtIcon's own visual output is not asserted by this test; a stub keeps
    // the extraction focused on the actual review-tier logic under test.
    _mtIcon: () => '',
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setTimeout,
    clearTimeout,
    localStorage: { getItem: () => null, setItem: () => {} },
    showToast: () => {},
    rerenderSettingsContent: () => {},
    getModelListForProvider: () => [],
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);

  vm.runInContext(escSrc, context, { filename: 'dashboard-esc.js' });
  vm.runInContext(mtHelpersSrc, context, { filename: 'dashboard-mt-helpers.js' });
  vm.runInContext(settingsJsSrc, context, { filename: 'modules/settings.js' });
  vm.runInContext(reviewSettingsSrc, context, { filename: 'modules/review-settings.js' });

  return context;
}

test('renderReviewSettings uses the settings design system with no raw h2/h3/section tags', () => {
  const ctx = buildSandboxContext();
  ctx.state.settings = {
    promptReview: { enabled: true, modes: { low: 'skip', medium: 'auto', high: 'manual' } },
    deepReview: {},
  };
  ctx._reviewSettingsDefaults = null; // still loading

  const html = ctx.renderReviewSettings();

  assert.doesNotMatch(html, /<h2[\s>]/i);
  assert.doesNotMatch(html, /<h3[\s>]/i);
  assert.doesNotMatch(html, /<section[\s>]/i);
});

test('renderReviewSettings shows a Ludicrous row under Standard Prompt Review', () => {
  const ctx = buildSandboxContext();
  ctx.state.settings = {
    promptReview: { enabled: true, modes: { low: 'skip', medium: 'auto', high: 'manual' } },
    deepReview: {},
  };
  ctx._reviewSettingsDefaults = null;

  const html = ctx.renderReviewSettings();

  assert.match(html, />Ludicrous</);
});

test('renderReviewSettings carries the billing-lane chips', () => {
  const ctx = buildSandboxContext();
  ctx.state.settings = {
    promptReview: { enabled: true, modes: {} },
    deepReview: {},
  };
  ctx._reviewSettingsDefaults = null;

  const html = ctx.renderReviewSettings();

  assert.match(html, /Covered by Sivants/);
  assert.match(html, /Your subscription or API key/);
});

test('renderReviewSettings shows the amber billing warning until a source is chosen, and a live consequence line once one is', () => {
  const ctx = buildSandboxContext();
  ctx.state.settings = {
    promptReview: { enabled: true, modes: {} },
    deepReview: { authSource: null },
  };
  ctx._reviewSettingsDefaults = { prompt: 'Shipped default prompt' };
  ctx._reviewSettingsInventory = [];

  const htmlUnset = ctx.renderReviewSettings();
  assert.match(htmlUnset, /Deep Review is off until you choose a billing source\./);

  ctx.state.settings.deepReview = { authSource: 'subscription', runnerId: '' };
  const htmlSet = ctx.renderReviewSettings();
  assert.match(htmlSet, /Deep Reviews will bill against your/);
});

test('renderReviewSettings autosaves every control and renders no Save button or unsaved indicator', () => {
  const ctx = buildSandboxContext();
  ctx.state.settings = {
    promptReview: { enabled: true, modes: {} },
    deepReview: { runnerId: 'claude-code', model: 'claude-test', authSource: 'subscription', auto: { high: false, ludicrous: false } },
  };
  ctx._reviewSettingsDefaults = { prompt: 'Shipped default prompt' };
  ctx._reviewSettingsInventory = [{ runnerId: 'claude', label: 'Claude Code', providers: ['anthropic'] }];

  const html = ctx.renderReviewSettings();

  // Every control rides the shared debounced settings save on change.
  assert.match(html, /data-review-settings-form/);
  assert.match(html, /onchange="reviewSettingsPersist\(this\)"/);
  assert.match(html, /onchange="reviewSettingsUpdateBillingHelper\(this\);reviewSettingsPersist\(this\)"/);
  assert.match(html, /onchange="reviewSettingsAgentChanged\(this\)"/);
  assert.match(html, /oninput="reviewSettingsModelChanged\(this\)"/);
  assert.match(html, /onchange="reviewSettingsFlush\(this\)"/);
  assert.match(html, /oninput="reviewSettingsPromptChanged\(this\)"/);
  assert.match(html, /onclick="reviewSettingsToggleAuto\(this\)"/);

  // Nothing on this page waits for a manual save any more.
  assert.doesNotMatch(html, /type="submit"/);
  assert.doesNotMatch(html, /Save review settings/);
  assert.doesNotMatch(html, /Unsaved changes/);
  assert.doesNotMatch(html, /data-review-dirty-status/);
  assert.doesNotMatch(html, /data-dirty/);

  // The two controls the operator keeps are still here.
  assert.match(html, />Test reviewer setup</);
  assert.match(html, />Restore shipped prompt</);
});
