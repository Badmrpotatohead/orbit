// Prompt #7807 — one runner list, with show/hide controls inside the Usage
// drawer. These tests exercise the real sources (dashboard.html functions are
// extracted and run, not re-implemented) to guard the load-bearing contracts:
//   - the drawer and the sidebar both render from ONE ordered provider list;
//   - the persisted settings hide list is the single visibility authority;
//   - a hidden runner is filtered out of BOTH surfaces and every probe path;
//   - the drawer (not Settings) carries the hide control and the "Hidden (N)"
//     row with a one-click Show;
//   - the server's background pollers and retry routes honor the same list.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  QUOTA_PROVIDER_IDS,
  normalizeQuotaHiddenProviders,
  isQuotaProviderHidden,
  stripHiddenQuotaProviders,
} from '../src/quota-provider-visibility.js';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const devtoolsRoute = readFileSync(new URL('../src/routes/devtools.js', import.meta.url), 'utf8');
const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const grokModule = readFileSync(new URL('../src/quota-grok.js', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const declaration = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = declaration.exec(source);
  assert.ok(match, `${name} declaration not found`);
  const start = match.index;
  // Skip the parameter list first (it may itself contain `{...}` defaults or
  // destructuring), then brace-match the function BODY after the params close.
  const parenStart = source.indexOf('(', start);
  let parenDepth = 0;
  let bodyOpenSearchFrom = -1;
  for (let i = parenStart; i < source.length; i += 1) {
    if (source[i] === '(') parenDepth += 1;
    if (source[i] === ')' && --parenDepth === 0) { bodyOpenSearchFrom = i + 1; break; }
  }
  assert.ok(bodyOpenSearchFrom >= 0, `could not find parameter list end for ${name}`);
  let depth = 0;
  for (let i = source.indexOf('{', bodyOpenSearchFrom); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  assert.fail(`could not bound ${name}`);
}

function extractArrayConst(source, name) {
  const start = source.indexOf(`const ${name} = [`);
  assert.notEqual(start, -1, `${name} not found`);
  const end = source.indexOf('\n];', start);
  assert.notEqual(end, -1, `${name} not bounded`);
  return source.slice(start, end + 3);
}

function buildVisibilitySandbox(state) {
  const factory = new Function('state', `
    ${extractArrayConst(dashboard, 'QUOTA_PROVIDERS')}
    const QUOTA_PROVIDER_IDS = QUOTA_PROVIDERS.map(p => p.id);
    const QUOTA_HIDDEN_SETTING_KEY = 'quotaHiddenProviders';
    ${extractFunction(dashboard, 'quotaProviderDef')}
    ${extractFunction(dashboard, 'quotaHiddenProviderIds')}
    ${extractFunction(dashboard, 'quotaProviderIsHidden')}
    ${extractFunction(dashboard, 'quotaProviderIsAvailable')}
    ${extractFunction(dashboard, 'quotaShownProviderIds')}
    ${extractFunction(dashboard, 'quotaProviderIdFromAlert')}
    return {
      QUOTA_PROVIDERS, QUOTA_PROVIDER_IDS,
      shown: quotaShownProviderIds,
      isHidden: quotaProviderIsHidden,
      hiddenIds: quotaHiddenProviderIds,
      isAvailable: quotaProviderIsAvailable,
      alertId: quotaProviderIdFromAlert,
    };
  `);
  return factory(state);
}

const CREDENTIALED_SNAPSHOT = {
  claude: { status: 'ok' },
  codex: { status: 'ok' },
  antigravity: { status: 'ok' },
  grok: { status: 'ok' },
  opencodeGo: { credentialed: true, status: 'ok', models: [] },
  commandCode: { installed: true, credentialed: true, status: 'ok', usageReported: false },
};

// Renders the REAL sidebar-chip and hidden-row markup in a tiny sandbox: the
// provider list, the visibility helpers, and the two renderers come from
// dashboard.html; everything they touch outside that is stubbed.
function buildRenderSandbox(state, chipsSink = { html: null }) {
  const context = {
    state,
    esc: (value) => String(value ?? '')
      .replaceAll('&', '&amp;').replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;').replaceAll('"', '&quot;'),
    _quotaIcon: (name) => `<i data-icon="${name}"></i>`,
    QD_ACCENT: {
      claude: { fg: '#1' }, codex: { fg: '#2' }, antigravity: { fg: '#3' },
      grok: { fg: '#4' }, opencodeGo: { fg: '#5' }, commandCode: { fg: '#6' },
    },
    document: {
      getElementById: (id) => {
        if (id === 'sqw-chips') return chipsSink;
        if (id === 'sidebar-quota-widget') return { id };
        return null;
      },
    },
    quotaSidebarWidgetVisible: () => true,
    quotaSidebarWidgetProvider: (id, data) => ({
      value: `${id}:${data ? 'data' : 'none'}`, label: id, stale: false, unconfigured: false,
    }),
  };
  const factory = new Function('context', `
    const { state, esc, _quotaIcon, QD_ACCENT, document, quotaSidebarWidgetVisible, quotaSidebarWidgetProvider } = context;
    ${extractArrayConst(dashboard, 'QUOTA_PROVIDERS')}
    const QUOTA_PROVIDER_IDS = QUOTA_PROVIDERS.map(p => p.id);
    const QUOTA_HIDDEN_SETTING_KEY = 'quotaHiddenProviders';
    ${extractFunction(dashboard, 'quotaHiddenProviderIds')}
    ${extractFunction(dashboard, 'quotaProviderIsHidden')}
    ${extractFunction(dashboard, 'quotaProviderIsAvailable')}
    ${extractFunction(dashboard, '_sqwChipTitle')}
    ${extractFunction(dashboard, '_sqwChipOnclickAction')}
    ${extractFunction(dashboard, '_sqwChipHtml')}
    ${extractFunction(dashboard, 'renderSqw')}
    ${extractFunction(dashboard, '_quotaHiddenRowHtml')}
    return { renderSqw, hiddenRow: _quotaHiddenRowHtml };
  `);
  return factory(context);
}

test('#7807 — default visibility: shown unless hidden, OpenCode Go only when credentialed', () => {
  const s = buildVisibilitySandbox({ settings: {} });
  assert.deepEqual(s.shown(null), ['claude', 'codex', 'antigravity', 'grok', 'commandCode']);
  assert.deepEqual(s.shown(CREDENTIALED_SNAPSHOT), ['claude', 'codex', 'antigravity', 'grok', 'opencodeGo', 'commandCode']);
  assert.equal(s.isAvailable('opencodeGo', { opencodeGo: { credentialed: false } }), false);
});

test('#7807 — the persisted hide list is normalized: unknown ids and duplicates dropped', () => {
  assert.deepEqual(normalizeQuotaHiddenProviders(['grok', 'grok', 'nope', '', 42]), ['grok']);
  assert.deepEqual(normalizeQuotaHiddenProviders('grok'), []);
  const s = buildVisibilitySandbox({ settings: { quotaHiddenProviders: ['grok', 'grok', 'nope'] } });
  assert.deepEqual(s.hiddenIds(), ['grok']);
  assert.equal(s.isHidden('grok'), true);
  assert.equal(s.isHidden('claude'), false);
});

test('#7807 — one shown list drives both surfaces; hiding removes a runner from it', () => {
  const s = buildVisibilitySandbox({ settings: { quotaHiddenProviders: ['grok'] } });
  const shown = s.shown(CREDENTIALED_SNAPSHOT);
  assert.ok(!shown.includes('grok'), 'hidden Grok must leave the shared shown list');
  assert.deepEqual(shown, ['claude', 'codex', 'antigravity', 'opencodeGo', 'commandCode']);
});

test('#7807 — the sidebar and the drawer both derive from the shared list and hide set', () => {
  // Sidebar: renderSqw filters QUOTA_PROVIDERS by availability + hide list.
  const renderSqw = extractFunction(dashboard, 'renderSqw');
  assert.match(renderSqw, /QUOTA_PROVIDERS/);
  assert.match(renderSqw, /quotaProviderIsAvailable/);
  assert.match(renderSqw, /quotaProviderIsHidden/);
  assert.doesNotMatch(renderSqw, /updateChip\(/, 'per-provider updateChip calls are gone');
  assert.doesNotMatch(dashboard, /id="sqw-chip-(claude|codex|agy|grok)"/, 'hard-coded chip markup is gone');
  assert.match(dashboard, /<div id="sqw-chips"/, 'chips render into a generated container');

  // Drawer: cards come from the same list and the same predicates.
  const drawerRender = extractFunction(dashboard, 'quotaDrawerRender');
  assert.match(drawerRender, /QUOTA_PROVIDERS\.filter\(p => quotaProviderIsAvailable\(p\.id, d\) && !quotaProviderIsHidden\(p\.id\)\)/);
  assert.match(drawerRender, /shownProviders\.map\(p => _quotaProviderCardHtml/);
  assert.match(drawerRender, /shownProviders\.filter\(p => connectedById\[p\.id\]\)\.length/, 'connected count counts only shown runners');
});

test('#7807 — the hide control lives in the drawer card head, not in Settings', () => {
  const head = extractFunction(dashboard, '_quotaProviderHead');
  assert.match(head, /_quotaHideButtonHtml\(id, name\)/);
  const setupCard = extractFunction(dashboard, '_quotaGenericSetupCard');
  assert.match(setupCard, /_quotaHideButtonHtml\(cfg\.provider, cfg\.title\)/);
  const hideButton = extractFunction(dashboard, '_quotaHideButtonHtml');
  assert.match(hideButton, /quotaProviderSetHidden\('\$\{id\}', true\)/);
  // The control is a drawer affordance only: the Settings page never renders it
  // and never writes the visibility setting.
  const settingsModule = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
  assert.doesNotMatch(settingsModule, /quotaHiddenProviders|quotaProviderSetHidden/);
});

test('#7807 — hidden runners are collected in a bottom-of-drawer row with a one-click Show', () => {
  const drawerRender = extractFunction(dashboard, 'quotaDrawerRender');
  assert.match(drawerRender, /\+ _quotaHiddenRowHtml\(\)[\s\S]*?'<\/div>'/, 'Hidden row is the last card in the drawer');
  const row = extractFunction(dashboard, '_quotaHiddenRowHtml');
  assert.match(row, /Hidden \(\$\{hidden\.length\}\)/);
  assert.match(row, /quotaProviderSetHidden\('\$\{p\.id\}', false\)/, 'one click shows the runner again');
  assert.match(row, /QUOTA_PROVIDERS\.filter\(p => quotaProviderIsHidden\(p\.id\)\)/);
});

test('#7807 — hiding is persisted in Orbit settings and revealing probes exactly once', () => {
  const setHidden = extractFunction(dashboard, 'quotaProviderSetHidden');
  assert.match(setHidden, /state\.settings\[QUOTA_HIDDEN_SETTING_KEY\]/);
  assert.match(setHidden, /saveSettingsDebounced\(\{ rejectOnError: true \}\)/, 'the save is awaited before any probe decision');
  assert.doesNotMatch(setHidden, /localStorage/, 'visibility is settings, never localStorage');
  assert.match(setHidden, /await quotaProviderProbeOnShow\(id\)/);

  const probeOnShow = extractFunction(dashboard, 'quotaProviderProbeOnShow');
  assert.match(probeOnShow, /dtQuotaRetryClaude\(\{ force: true \}\)/);
  assert.match(probeOnShow, /dtQuotaRetryCodex\(\{ force: true \}\)/);
  assert.match(probeOnShow, /dtQuotaRetryAgy\(\)/);
  assert.match(probeOnShow, /dtQuotaRetryGrok\(\)/);
});

test('#7807 — a hidden runner is not probed: drawer init only probes the shown list', () => {
  const drawerInit = extractFunction(dashboard, 'quotaDrawerInit');
  assert.match(drawerInit, /quotaShownProviderIds\(getQuotaSnapshot\(\)\)\.map\(id => refreshQuotaProvider\(id\)\)/);
  assert.doesNotMatch(drawerInit, /refreshQuotaProvider\('grok'\)/, 'the old unconditional per-provider probes are gone');

  // Every quota snapshot fetch tells the server which runners are hidden.
  const refreshSnapshot = extractFunction(dashboard, 'refreshQuotaSnapshot');
  assert.match(refreshSnapshot, /_quotaHiddenQuerySuffix\(\)/);
  const suffix = extractFunction(dashboard, '_quotaHiddenQuerySuffix');
  assert.match(suffix, /quotaHiddenProviderIds\(\)/);
  assert.match(suffix, /hidden=\$\{encodeURIComponent\(hidden\.join\(','\)\)\}/);
});

test('#7807 — the SSE alert surface ignores alerts for a hidden runner', () => {
  const s = buildVisibilitySandbox({ settings: { quotaHiddenProviders: ['antigravity'] } });
  assert.equal(s.alertId('agy'), 'antigravity');
  assert.equal(s.alertId('claude'), 'claude');
  assert.equal(s.alertId('nope'), null);
  assert.match(dashboard, /const alertProvider = quotaProviderIdFromAlert\(evt\.provider \|\| evt\.meta\?\.provider\);/);
  assert.match(dashboard, /if \(alertProvider && quotaProviderIsHidden\(alertProvider\)\) return;/);
});

test('#7807 — the sidebar renders only shown chips, including OpenCode Go', () => {
  const state = { settings: {} };
  const sink = { innerHTML: '' };
  const r = buildRenderSandbox(state, sink);

  r.renderSqw(CREDENTIALED_SNAPSHOT);
  assert.match(sink.innerHTML, /id="sqw-chip-claude"/);
  assert.match(sink.innerHTML, /id="sqw-chip-codex"/);
  assert.match(sink.innerHTML, /id="sqw-chip-antigravity"/);
  assert.match(sink.innerHTML, /id="sqw-chip-grok"/);
  assert.match(sink.innerHTML, /id="sqw-chip-opencodeGo"/, 'OpenCode Go must appear in the sidebar when credentialed');
  assert.match(sink.innerHTML, /id="sqw-chip-commandCode"/, 'Command Code must appear in the sidebar when authenticated');
  assert.match(sink.innerHTML, /Orbit&#x27;s estimate|Orbit's estimate/, 'the Go chip is labelled an estimate');
  // Claude/Codex keep their window toggles.
  assert.match(sink.innerHTML, /onclick="sqwToggleClaude\(\)"/);
  assert.match(sink.innerHTML, /onclick="sqwToggleCodex\(\)"/);

  state.settings.quotaHiddenProviders = ['grok'];
  r.renderSqw(CREDENTIALED_SNAPSHOT);
  assert.doesNotMatch(sink.innerHTML, /id="sqw-chip-grok"/, 'a hidden Grok chip must disappear from the sidebar');
  assert.match(sink.innerHTML, /id="sqw-chip-claude"/, 'the other chips stay');

  state.settings.quotaHiddenProviders = [];
  r.renderSqw({ opencodeGo: { credentialed: false } });
  assert.doesNotMatch(sink.innerHTML, /id="sqw-chip-opencodeGo"/, 'without a credential Go is not listed');
});

test('#7807 — the OpenCode Go chip figure comes from the drawer card and is an estimate', () => {
  // Same extraction technique as tests/quota-consolidation-5277.test.mjs: the
  // real formatter, run with stubs only for localStorage and the DOM.
  const backing = {};
  const localStorage = {
    getItem: (k) => (k in backing ? backing[k] : null),
    setItem: (k, v) => { backing[k] = String(v); },
    removeItem: (k) => { delete backing[k]; },
  };
  const provider = new Function('localStorage', `
    const QUOTA_WIDGET_STALE_MS = 20 * 60 * 1000;
    const QUOTA_CLAUDE_LASTGOOD_KEY = 'orbit-quota-claude-lastgood-v1';
    var _quotaClaudeLastGood = null;
    ${extractFunction(dashboard, '_quotaClaudeHasUsage')}
    ${extractFunction(dashboard, '_quotaPct')}
    ${extractFunction(dashboard, '_quotaTsMs')}
    ${extractFunction(dashboard, 'quotaSidebarWidgetIsStale')}
    ${extractFunction(dashboard, 'quotaSidebarWidgetFormatValue')}
    ${extractFunction(dashboard, '_quotaAgyGroupEntries')}
    ${extractFunction(dashboard, 'quotaSidebarWidgetProvider')}
    return quotaSidebarWidgetProvider;
  `)(localStorage);

  const priced = provider('opencodeGo', {
    credentialed: true,
    status: 'ok',
    models: [{
      modelId: 'deepseek-v4.1-flash',
      windows: {
        fiveHour: { estimatedCostUsd: 6, limitUsd: 12, costUnknown: false },
        week: { estimatedCostUsd: 3, limitUsd: 30, costUnknown: false },
        month: { estimatedCostUsd: 15, limitUsd: 60, costUnknown: false },
      },
    }],
  });
  assert.equal(priced.value, '~50%', 'the chip carries the highest estimated window utilisation, marked as an estimate');
  assert.equal(priced.estimate, true, 'the chip title must be able to say it is an Orbit estimate');
  assert.equal(priced.unconfigured, false);

  const unpriced = provider('opencodeGo', {
    credentialed: true,
    status: 'ok',
    models: [{ modelId: 'new', windows: { fiveHour: { requests: 3, estimatedCostUsd: null, limitUsd: null, costUnknown: true } } }],
  });
  assert.equal(unpriced.value, 'N/A', 'no priced window means N/A, never a guessed figure');
  assert.equal(unpriced.estimate, true);
});

test('#7807 — the Hidden (N) row lists every hidden runner with a one-click Show', () => {
  const state = { settings: { quotaHiddenProviders: ['grok', 'codex'] } };
  const r = buildRenderSandbox(state);
  const html = r.hiddenRow();
  assert.match(html, /Hidden \(2\)/);
  assert.match(html, /id="qd-show-grok"/);
  assert.match(html, /id="qd-show-codex"/);
  assert.match(html, /onclick="quotaProviderSetHidden\('grok', false\)"/);
  assert.match(html, /onclick="quotaProviderSetHidden\('codex', false\)"/);
  assert.match(html, /visibility_off/);

  state.settings.quotaHiddenProviders = [];
  assert.equal(r.hiddenRow(), '', 'no hidden runners means no row');
});

test('#7807 — Claude/Codex window toggles in the widget still work', () => {
  for (const [id, fn] of [['claude', 'sqwToggleClaude'], ['codex', 'sqwToggleCodex']]) {
    assert.match(dashboard, new RegExp(`function ${fn}\\(\\)`));
    const chipHtml = extractFunction(dashboard, '_sqwChipOnclickAction');
    assert.ok(chipHtml.includes(`'${fn}()'`), `${id} chip must keep its window toggle`);
  }
});

test('#7807 — the server strips hidden providers from alerts and their notifications', () => {
  const original = {
    claude: { fiveHour: { usedPct: 99 } },
    grok: { weekly: { usedPct: 99 } },
    opencodeGo: { credentialed: true },
  };
  assert.equal(stripHiddenQuotaProviders(original, { quotaHiddenProviders: ['grok'] }).grok, undefined);
  assert.equal(stripHiddenQuotaProviders(original, { quotaHiddenProviders: ['grok'] }).claude, original.claude);
  assert.equal(stripHiddenQuotaProviders(original, { quotaHiddenProviders: ['grok'] }).opencodeGo, original.opencodeGo);
  assert.equal(stripHiddenQuotaProviders(original, { quotaHiddenProviders: [] }), original, 'no hide list is a no-op');
  assert.match(devtoolsRoute, /stripHiddenQuotaProviders\(quotaData, _configRef\?\.settings\)/);
  assert.match(devtoolsRoute, /stripHiddenQuotaProviders\(getQuotaData\(\), config\.settings\)/);
  assert.match(devtoolsRoute, /getQuotaData: \(\) => stripHiddenQuotaProviders\(getQuotaData\(\), _configRef\?\.settings\)/,
    'the daily-summary cron reads through a stripping accessor');
});

test('#7807 — every server-side probe path checks the hide list', () => {
  // Background pollers
  assert.match(serverSource, /if \(isQuotaProviderHidden\(config\.settings, 'claude'\)\) \{/);
  assert.match(serverSource, /if \(isQuotaProviderHidden\(config\.settings, 'antigravity'\)\) \{/);
  assert.match(serverSource, /if \(isQuotaProviderHidden\(config\.settings, 'grok'\)\) \{/);
  // The retry-claude route refuses to probe a hidden runner.
  const retryClaudeAt = serverSource.indexOf("app.post('/api/devtools/quota/retry-claude'");
  assert.notEqual(retryClaudeAt, -1);
  const retryClaudeBlock = serverSource.slice(retryClaudeAt, retryClaudeAt + 1200);
  assert.match(retryClaudeBlock, /isQuotaProviderHidden\(config\.settings, 'claude'\)/);
  // Retry routes
  for (const id of ['codex', 'antigravity', 'grok']) {
    assert.ok(devtoolsRoute.includes(`_quotaProviderHiddenInSettings('${id}')`), `retry route for ${id} must check the hide list`);
  }
  // The OpenCode Go TTL read is skipped when the provider is hidden.
  assert.match(devtoolsRoute, /_quotaProviderHiddenForRequest\(req, 'opencodeGo'\)/);
  assert.match(devtoolsRoute, /_quotaProviderHiddenForRequest\(req, 'commandCode'\)/);
  // Pollers that stay armed must consult the gate at tick time.
  assert.match(grokModule, /if \(_pollEnabled && !_pollEnabled\(\)\) return;/);
  assert.match(devtoolsRoute, /isEnabled: \(\) => !_quotaProviderHiddenInSettings\('grok'\)/);
  assert.match(devtoolsRoute, /isEnabled: \(\) => !_quotaProviderHiddenInSettings\('antigravity'\)/);
});

test('#7807 — settings writes normalize the hide list (closed provider vocabulary)', async () => {
  const settingsRoute = readFileSync(new URL('../src/routes/settings.js', import.meta.url), 'utf8');
  const occurrences = settingsRoute.match(/updates\.quotaHiddenProviders = normalizeQuotaHiddenProviders\(updates\.quotaHiddenProviders\);/g) || [];
  assert.equal(occurrences.length, 2, 'both settings write paths normalize the value');
  const { normalizeQuotaHiddenProviders: imported } = await import('../src/quota-provider-visibility.js');
  assert.deepEqual(imported(['opencodeGo', 'grok']), ['opencodeGo', 'grok']);
});

test('#7807 — the provider vocabulary is shared between the two sides', () => {
  assert.deepEqual(QUOTA_PROVIDER_IDS, ['claude', 'codex', 'antigravity', 'grok', 'opencodeGo', 'commandCode']);
  const s = buildVisibilitySandbox({ settings: {} });
  assert.deepEqual(s.QUOTA_PROVIDER_IDS, QUOTA_PROVIDER_IDS, 'dashboard list and server module must not drift');
  assert.equal(isQuotaProviderHidden({ quotaHiddenProviders: ['opencodeGo'] }, 'opencodeGo'), true);
});
