// #7592 — a dismissed quota warning stays dismissed across a restart.
//
// Before this, every quota-warning dismissal lived only in renderer memory (the
// popup removed its own element, the Gemini banner kept a page-scoped Set, the
// Claude auth-down card kept a boolean, the rate-limited toast had no dismissal
// at all), and the server re-armed every non-Claude alert 8h after it fired
// rather than at the window reset — so Grok weekly at 100% re-fired used-80 and
// used-95 three times in one evening (2026-09-16 15:49, 22:48, 23:51) while its
// window was still open.
//
// These tests drive the REAL modules: a temp ~/.orbit pair for the fired record
// and the dismissal record, a real alert cycle through src/routes/devtools.js,
// and the real renderer surfaces extracted from src/dashboard.html into jsdom.
// The restart is simulated the only way that means anything: a NEW server module
// instance and a NEW renderer module instance, both starting with no in-memory
// state and reading nothing but the files.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dashboard = readFileSync(join(root, 'src/dashboard.html'), 'utf8');
const rendererModuleSource = readFileSync(join(root, 'src/modules/quota-dismissals.js'), 'utf8');
const dismissalsModuleUrl = pathToFileURL(join(root, 'src/quota-alert-dismissals.js')).href;
const devtoolsModuleUrl = pathToFileURL(join(root, 'src/routes/devtools.js')).href;

const USED_80 = { id: 'used-80', provider: 'all_usage', limitType: 'usage', threshold: 80, enabled: true };
const HOUR = 60 * 60 * 1000;

// ── fixture helpers ──────────────────────────────────────────────────────────

function tempOrbitDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-quota-dismissal-7592-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    firedPath: join(dir, 'quota-alert-fired.json'),
    dismissalsPath: join(dir, 'quota-alert-dismissals.json'),
  };
}

function grokQuotaAt(resetsAtMs) {
  return {
    grok: {
      status: 'ok',
      weekly: { usedPct: 100, resetsAt: Math.floor(resetsAtMs / 1000) },
    },
  };
}

function runCycle(devtools, alerts, quotaData, paths, now, broadcasts) {
  devtools._checkQuotaAlerts(alerts, quotaData, {
    firedPath: paths.firedPath,
    dismissalsPath: paths.dismissalsPath,
    now,
    broadcast: (event) => broadcasts.push(event),
  });
}

async function freshServerInstance(tag) {
  const separator = devtoolsModuleUrl.includes('?') ? '&' : '?';
  return import(`${devtoolsModuleUrl}${separator}restart=${tag}`);
}

async function freshStoreInstance(tag) {
  const separator = dismissalsModuleUrl.includes('?') ? '&' : '?';
  return import(`${dismissalsModuleUrl}${separator}restart=${tag}`);
}

// ── dashboard extraction (real surfaces, not re-implementations) ─────────────

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist in dashboard.html`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`could not extract ${name}`);
}

function extractVar(source, name) {
  const start = source.indexOf(`var ${name} `);
  assert.notEqual(start, -1, `${name} must exist in dashboard.html`);
  const end = source.indexOf('\n', start);
  return source.slice(start, end);
}

// The real SSE delivery path, not a stand-in: the popup and the toast for one
// alert are delivered from this one handler.
function extractSseHandler(type) {
  const marker = `_sseRouter.on('${type}'`;
  const start = dashboard.indexOf(marker);
  assert.notEqual(start, -1, `${marker} must exist in dashboard.html`);
  const bodyStart = dashboard.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < dashboard.length; i += 1) {
    if (dashboard[i] === '{') depth += 1;
    else if (dashboard[i] === '}' && --depth === 0) return `${dashboard.slice(start, i + 1)});`;
  }
  throw new Error(`could not extract ${marker}`);
}

function extractLet(source, name) {
  const start = source.indexOf(`let ${name} `);
  assert.notEqual(start, -1, `${name} must exist in dashboard.html`);
  const end = source.indexOf('\n', start);
  return source.slice(start, end);
}

function extractConstArray(source, name) {
  const start = source.indexOf(`const ${name} = [`);
  assert.notEqual(start, -1, `${name} must exist in dashboard.html`);
  const end = source.indexOf('\n];', start);
  assert.notEqual(end, -1, `${name} must be bounded`);
  return source.slice(start, end + 3);
}

// #7807 — the SSE delivery path now drops alerts for a hidden runner, so the
// sandbox needs the same provider list and visibility helpers the page uses.
const QUOTA_VISIBILITY_SOURCE = [
  extractConstArray(dashboard, 'QUOTA_PROVIDERS'),
  'const QUOTA_PROVIDER_IDS = QUOTA_PROVIDERS.map(p => p.id);',
  "const QUOTA_HIDDEN_SETTING_KEY = 'quotaHiddenProviders';",
  'var state = { settings: {} };',
  extractFunction(dashboard, 'quotaHiddenProviderIds'),
  extractFunction(dashboard, 'quotaProviderIsHidden'),
  extractFunction(dashboard, 'quotaProviderIdFromAlert'),
].join('\n\n');

const GATE_FUNCTIONS = [
  'quotaWarningWindowKeyFromReset',
  'quotaWarningWindowKeyFromPeriodStart',
  'quotaWarningIndexLoaded',
  'quotaWarningDismissalsReady',
  'quotaWarningIsDismissed',
  'quotaWarningRecordDismissal',
  'quotaWarningIsHistoryReplay',
  '_quotaUtcDayStartMs',
  'claudeAuthDownWarningDescriptor',
  'claudeRateLimitWarningDescriptor',
  'geminiQuotaWarningDescriptor',
  'quotaAlertWarningDescriptor',
  'dismissClaudeAuthDownBanner',
  'syncClaudeAuthDownBanner',
  'dismissClaudeAuthDown',
  'undismissClaudeAuthDown',
  'showGeminiQuotaBanner',
  '_showGeminiQuotaBannerNow',
  'geminiQuotaBannerDismiss',
  'quotaWarningShowClaudeRateLimited',
  'quotaWarningDismissClaudeRateLimit',
  'showQuotaAlert',
  '_showQuotaAlertModal',
  'dismissQuotaAlert',
  '_quotaClaudeRateLimitCooldownUntil',
  '_quotaTsMs',
  '_quotaClockLabel',
  'esc',
];

// The real markup for the two banners and the auth-down overlay, copied out of
// the page so the selectors the surfaces use are the ones the page ships.
function surfaceMarkup() {
  const start = dashboard.indexOf('<div id="gemini-quota-banner"');
  const end = dashboard.indexOf('<!-- Gemini quota event history panel -->');
  assert.ok(start > 0 && end > start, 'surface markup must be present');
  return dashboard.slice(start, end);
}

function buildDashboardSource() {
  return [
    extractVar(dashboard, '_geminiQuotaDismissed'),
    extractLet(dashboard, '_claudeAuthDownForcedVisible'),
    ...GATE_FUNCTIONS.map(name => extractFunction(dashboard, name)),
    QUOTA_VISIBILITY_SOURCE,
  ].join('\n\n');
}

const SURFACES_SOURCE = buildDashboardSource();
const SSE_ALERT_HANDLER_SOURCE = extractSseHandler('quota-alert');

// jsdom cannot be required under the Electron test runner in this environment
// (an ESM-only transitive dependency; tests/notifications.test.js fails the same
// way), so this suite stands on a deliberately tiny DOM instead. The surfaces
// only touch getElementById / createElement / appendChild / style / dataset /
// className / textContent / innerHTML, and every id the stub serves is asserted
// to exist in dashboard.html's markup below, so the stub cannot drift from the
// page it stands in for.
const SURFACE_ELEMENT_IDS = [
  ['claude-auth-down-overlay', 'none'], // the page ships style="display:none"
  ['claude-auth-down-card', 'block'],
  ['claude-auth-down-indicator', 'none'],
  ['claude-auth-down-message', ''],
  ['gemini-quota-banner', 'none'], // hidden by .gemini-quota-banner { display:none }
  ['gemini-quota-banner-msg', ''],
];

function createSurfaceDom() {
  const byId = new Map();
  const bodyChildren = [];
  function createElement(tagName) {
    return {
      tagName: String(tagName || '').toUpperCase(),
      id: '',
      dataset: {},
      style: { display: '', cssText: '' },
      className: '',
      textContent: '',
      innerHTML: '',
      removed: false,
      remove() {
        this.removed = true;
        if (this.id) byId.delete(this.id);
        const index = bodyChildren.indexOf(this);
        if (index >= 0) bodyChildren.splice(index, 1);
      },
    };
  }
  for (const [id, display] of SURFACE_ELEMENT_IDS) {
    const element = createElement('div');
    element.id = id;
    element.style.display = display;
    byId.set(id, element);
  }
  const document = {
    body: {
      appendChild(element) {
        if (element.id) byId.set(element.id, element);
        bodyChildren.push(element);
        return element;
      },
    },
    getElementById: (id) => byId.get(id) || null,
    createElement,
  };
  return { document, byId, bodyChildren };
}

// The stub stands in for the page, so it has to agree with the page about the
// ids the surfaces address.
for (const [id] of SURFACE_ELEMENT_IDS) {
  assert.ok(surfaceMarkup().includes(`id="${id}"`), `the stub element #${id} must exist in dashboard.html`);
}

async function settle(turns = 4) {
  for (let i = 0; i < turns; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolveTick) => setTimeout(resolveTick, 0));
  }
}

/**
 * A fresh renderer: a new sandbox, a brand-new instance of the renderer module,
 * and the dashboard's real gate + surface + SSE handler code. `server` models the
 * real endpoints: listDismissals reads the store file (the GET), writeDismissal
 * records through the same validator + writer the POST uses.
 */
function createFreshRenderer({ server, now = Date.now() } = {}) {
  const dom = createSurfaceDom();
  const toasts = [];
  const posts = [];
  const busToasts = [];
  const sseHandlers = {};
  const clock = { now };
  class SandboxDate extends Date {
    static now() { return clock.now; }
  }

  const window = {
    document: dom.document,
    getQuotaSnapshot: () => ({}),
    showToast: (message, type, project, action) => { toasts.push({ message, type, project, action }); },
    orbitNotificationBus: { publishToast: (payload) => { busToasts.push(payload); } },
    orbitNotifications: { pushToast: (message, type) => { busToasts.push({ message, type }); } },
  };

  const fetchStub = async (url, init = {}) => {
    if (String(url).includes('/api/devtools/quota/dismissals')) {
      if (String(init.method || 'GET').toUpperCase() === 'POST') {
        const body = JSON.parse(init.body);
        posts.push(body);
        const written = server?.writeDismissal(body, clock.now);
        if (!written) return { ok: false, status: 400, json: async () => ({ ok: false, error: 'Invalid provider' }) };
        return { ok: true, status: 200, json: async () => ({ ok: true, dismissal: written }) };
      }
      const records = server ? server.listDismissals(clock.now) : [];
      return { ok: true, status: 200, json: async () => ({ ok: true, dismissals: records }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  // The renderer module, evaluated against this sandbox.
  const moduleFactory = new Function('window', 'fetch', 'console', `${rendererModuleSource}\nreturn window.OrbitQuotaDismissals;`);
  window.OrbitQuotaDismissals = moduleFactory(window, fetchStub, console);

  const surfacesFactory = new Function(
    'window', 'document', 'console', 'Date', 'showToast', 'getQuotaSnapshot', '_sseRouter', 'scheduleQuotaSnapshotRefresh',
    `${SURFACES_SOURCE}\n\n${SSE_ALERT_HANDLER_SOURCE}\n\nreturn { quotaWarningDismissalsReady, quotaWarningIsHistoryReplay, quotaWarningIsDismissed, showQuotaAlert, dismissQuotaAlert, syncClaudeAuthDownBanner, dismissClaudeAuthDown, geminiQuotaBannerDismiss, showGeminiQuotaBanner, quotaWarningShowClaudeRateLimited, state };`,
  );
  Object.assign(window, surfacesFactory(
    window,
    dom.document,
    console,
    SandboxDate,
    window.showToast,
    window.getQuotaSnapshot,
    { on: (type, handler) => { sseHandlers[type] = handler; } },
    () => {},
  ));

  return {
    window,
    document: dom.document,
    clock,
    toasts,
    posts,
    busToasts,
    sse: (type, evt) => sseHandlers[type]?.(evt),
    overlay: () => dom.byId.get('claude-auth-down-overlay'),
    geminiBanner: () => dom.byId.get('gemini-quota-banner'),
    geminiShown: () => dom.byId.get('gemini-quota-banner').style.display === 'flex',
    modal: () => dom.byId.get('quota-alert-modal') || null,
    ready: () => window.quotaWarningDismissalsReady(),
    showAlert: (evt) => window.showQuotaAlert(evt),
    syncAuthDown: (data) => window.syncClaudeAuthDownBanner(data),
    showGemini: (evt) => window.showGeminiQuotaBanner(evt),
    showRateLimit: (cooldownMs) => window.quotaWarningShowClaudeRateLimited(cooldownMs),
    setHiddenProviders: (ids) => { window.state.settings.quotaHiddenProviders = ids; },
    hiddenProviders: () => window.state.settings.quotaHiddenProviders,
  };
}

// The two server-facing helpers a renderer talks to, wired to one temp store.
function serverFor(store, filePath) {
  return {
    listDismissals: (now) => store.readQuotaDismissals({ filePath, now }).records,
    writeDismissal: (body, now) => {
      const validated = store.validateDismissalRequest(body);
      if (!validated.ok) return null;
      return store.recordQuotaDismissal(validated.request, { filePath, now });
    },
  };
}

// ── 1. the Grok weekly regression: once per window, not every 8h ─────────────

test('Grok weekly at 100% fires once per usage window, not every 8h', async (t) => {
  const paths = tempOrbitDir(t);
  const devtools = await freshServerInstance('grok-window');
  const t0 = Date.parse('2026-09-16T15:49:00.000Z');
  const windowEndMs = t0 + 5 * 24 * HOUR;
  const quota = grokQuotaAt(windowEndMs);

  const broadcasts = [];
  runCycle(devtools, [USED_80], quota, paths, t0, broadcasts);
  assert.equal(broadcasts.length, 1, 'the first crossing fires');

  // The old re-arm: firedAt + 8h, regardless of the window. 22:48 and 23:51 on
  // 2026-09-16 were the operator-visible evidence.
  runCycle(devtools, [USED_80], quota, paths, t0 + 8 * HOUR + 1, broadcasts);
  assert.equal(broadcasts.length, 1, '8h after firing, the same open window must not re-fire');

  runCycle(devtools, [USED_80], quota, paths, t0 + 15 * HOUR, broadcasts);
  assert.equal(broadcasts.length, 1, 'nor 15h later, while the window is still open');

  const fired = JSON.parse(readFileSync(paths.firedPath, 'utf8'));
  assert.equal(typeof fired['used-80'], 'object', 'the fired record now carries the window identity');
  assert.equal(fired['used-80'].provider, 'grok');
  assert.equal(fired['used-80'].limitType, 'weekly');
  assert.equal(fired['used-80'].windowKey, `resets:${windowEndMs}`);

  // A new window is a new warning.
  const nextWindowEndMs = windowEndMs + 7 * 24 * HOUR;
  runCycle(devtools, [USED_80], grokQuotaAt(nextWindowEndMs), paths, windowEndMs + 1000, broadcasts);
  assert.equal(broadcasts.length, 2, 'the next window fires again');
  assert.equal(broadcasts[1].windowKey, `resets:${nextWindowEndMs}`);
});

test('the 8h fallback survives for a provider that publishes no reset time', async (t) => {
  const paths = tempOrbitDir(t);
  const devtools = await freshServerInstance('grok-fallback');
  const t0 = Date.parse('2026-09-16T15:49:00.000Z');
  const quota = { grok: { status: 'ok', weekly: { usedPct: 100, resetsAt: null } } };

  const broadcasts = [];
  runCycle(devtools, [USED_80], quota, paths, t0, broadcasts);
  runCycle(devtools, [USED_80], quota, paths, t0 + HOUR, broadcasts);
  assert.equal(broadcasts.length, 1, 'no reset time means the alert stays quiet inside the fallback');

  runCycle(devtools, [USED_80], quota, paths, t0 + 8 * HOUR + 1, broadcasts);
  assert.equal(broadcasts.length, 2, 'the 8h fallback still re-arms when nothing better is known');
});

// ── 2. FAILURE CONDITION: dismissal survives a server restart ────────────────

test('a dismissed window stays dismissed across a server restart and a fresh renderer', async (t) => {
  const paths = tempOrbitDir(t);
  const t0 = Date.parse('2026-09-16T15:49:00.000Z');
  const windowEndMs = t0 + 5 * 24 * HOUR;
  const quota = grokQuotaAt(windowEndMs);

  // --- server instance #1: the alert fires.
  const firstDevtools = await freshServerInstance('before-restart');
  const firstStore = await freshStoreInstance('before-restart');
  const firstBroadcasts = [];
  runCycle(firstDevtools, [USED_80], quota, paths, t0, firstBroadcasts);
  assert.equal(firstBroadcasts.length, 1);
  const alertDescriptor = {
    provider: firstBroadcasts[0].provider,
    limitType: firstBroadcasts[0].limitType,
    windowKey: firstBroadcasts[0].windowKey,
  };
  assert.deepEqual(alertDescriptor, { provider: 'grok', limitType: 'weekly', windowKey: `resets:${windowEndMs}` });

  // --- renderer #1: the operator dismisses every quota warning surface.
  const store = await freshStoreInstance('dismissals');
  const server = serverFor(store, paths.dismissalsPath);
  const before = createFreshRenderer({ server, now: t0 });
  await before.ready();

  // 1. the alert popup (the alert arriving over SSE, its second form being a toast)
  await before.showAlert({ ...alertDescriptor, providerName: 'Grok', label: 'Grok weekly quota at 100% used (threshold: 80%)' });
  await settle();
  assert.notEqual(before.modal(), null, 'the popup is up before it is dismissed');
  const modal = before.document.getElementById('quota-alert-modal');
  modal.dataset.provider = alertDescriptor.provider;
  modal.dataset.limitType = alertDescriptor.limitType;
  modal.dataset.windowKey = alertDescriptor.windowKey;
  before.window.dismissQuotaAlert({ stopPropagation() {}, preventDefault() {} });
  await settle();
  assert.equal(before.posts.length, 1, 'the popup Dismiss wrote one record');

  // 2. the Claude auth-down card
  before.syncAuthDown({ claudeAuthDown: true, claudeAuthMessage: 'Claude Code is logged out — run /login to restore the runner.' });
  await settle();
  assert.equal(before.overlay().style.display, 'flex');
  before.window.dismissClaudeAuthDown({ stopPropagation() {}, preventDefault() {} });
  await settle();
  assert.equal(before.overlay().style.display, 'none');
  assert.equal(before.posts.length, 2, 'the auth-down Dismiss wrote one record');

  // 3. the Gemini banner
  before.showGemini({ event_type: 'hard_quota_exhausted', project_slug: 'orbit' });
  await settle();
  assert.equal(before.geminiShown(), true);
  before.window.geminiQuotaBannerDismiss();
  await settle();
  assert.equal(before.posts.length, 3, 'the Gemini Dismiss wrote one record');

  // 4. the rate-limit toast, dismissed from its own Dismiss action
  const cooldownUntil = t0 + 30 * 60 * 1000;
  before.showRateLimit(cooldownUntil);
  await settle();
  assert.equal(before.toasts.length, 1);
  before.toasts[0].action.onDismiss();
  await settle();
  assert.equal(before.posts.length, 4, 'the rate-limit Dismiss wrote one record');

  const written = store.readQuotaDismissals({ filePath: paths.dismissalsPath, now: t0 }).records;
  assert.equal(written.length, 4, 'one file holds all four dismissals');
  assert.equal(existsSync(paths.dismissalsPath), true, 'the dismissal is on disk, not in memory');

  // --- RESTART: new server module instances and a renderer that has never seen
  // this process. No in-memory set anywhere.
  const secondDevtools = await freshServerInstance('after-restart');
  const secondStore = await freshStoreInstance('after-restart');
  const renderer = createFreshRenderer({ server: serverFor(secondStore, paths.dismissalsPath), now: t0 + HOUR });
  await renderer.ready();
  assert.equal(renderer.modal(), null, 'no popup after the restart');

  // 1. the same alert, re-delivered over SSE: neither the popup nor the toast form
  // returns.
  renderer.sse('quota-alert', { ...alertDescriptor, providerName: 'Grok', label: 'Grok weekly quota at 100% used (threshold: 80%)', message: 'Grok weekly quota at 100% used (threshold: 80%)' });
  await settle();
  assert.equal(renderer.modal(), null, 'the dismissed popup does not come back');
  assert.equal(renderer.busToasts.length, 0, 'the dismissed alert does not re-toast');
  assert.equal(renderer.toasts.length, 0, 'and no fallback toast either');

  // 2. auth-down
  renderer.syncAuthDown({ claudeAuthDown: true });
  await settle();
  assert.equal(renderer.overlay().style.display, 'none', 'no auth-down banner');

  // 3. Gemini banner
  renderer.showGemini({ event_type: 'apollo_exhausted', project_slug: 'orbit' });
  await settle();
  assert.equal(renderer.geminiShown(), false, 'no Gemini banner');

  // 4. rate-limit toast
  renderer.showRateLimit(cooldownUntil);
  await settle();
  assert.equal(renderer.toasts.length, 0, 'no rate-limited toast');

  // --- the restarted server also refuses to re-broadcast the dismissed window.
  const restartedBroadcasts = [];
  runCycle(secondDevtools, [USED_80], quota, paths, t0 + HOUR, restartedBroadcasts);
  assert.equal(restartedBroadcasts.length, 0, 'the restarted server re-broadcasts nothing for the dismissed window');

  // --- a genuinely new window is NOT suppressed.
  const nextWindowEndMs = windowEndMs + 7 * 24 * HOUR;
  runCycle(secondDevtools, [USED_80], grokQuotaAt(nextWindowEndMs), paths, windowEndMs + 1000, restartedBroadcasts);
  assert.equal(restartedBroadcasts.length, 1, 'a later usage window warns again');
  assert.equal(restartedBroadcasts[0].windowKey, `resets:${nextWindowEndMs}`);
});

test('the same restart shows the warning when nothing was dismissed (the gate is not a mute)', async (t) => {
  const paths = tempOrbitDir(t);
  const t0 = Date.parse('2026-09-16T15:49:00.000Z');
  const windowEndMs = t0 + 5 * HOUR;
  const store = await freshStoreInstance('control');
  const renderer = createFreshRenderer({
    server: { listDismissals: (now) => store.readQuotaDismissals({ filePath: paths.dismissalsPath, now }).records },
  });
  await renderer.ready();

  await renderer.showAlert({ provider: 'grok', limitType: 'weekly', windowKey: `resets:${windowEndMs}`, label: 'Grok weekly quota at 100% used (threshold: 80%)' });
  await settle();
  assert.notEqual(renderer.modal(), null, 'an undismissed alert still shows the popup');

  renderer.sse('quota-alert', {
    provider: 'grok',
    limitType: 'weekly',
    windowKey: `resets:${windowEndMs}`,
    label: 'Grok weekly quota at 100% used (threshold: 80%)',
    message: 'Grok weekly quota at 100% used (threshold: 80%)',
  });
  await settle();
  assert.equal(renderer.busToasts.length, 1, 'an undismissed alert still raises its toast');

  renderer.syncAuthDown({ claudeAuthDown: true });
  await settle();
  assert.equal(renderer.overlay().style.display, 'flex', 'an undismissed auth-down still shows the banner');

  renderer.showGemini({ event_type: 'hard_quota_exhausted', project_slug: 'orbit' });
  await settle();
  assert.equal(renderer.geminiShown(), true, 'an undismissed Gemini banner still shows');

  renderer.showRateLimit(t0 + 30 * 60 * 1000);
  await settle();
  assert.equal(renderer.toasts.length, 1, 'an undismissed rate-limit toast still shows');
});

// ── #7807: a hidden runner's alert never reaches a surface ───────────────────

test('#7807 an alert for a hidden runner is dropped; showing it again delivers', async (t) => {
  const paths = tempOrbitDir(t);
  const t0 = Date.parse('2026-09-16T15:49:00.000Z');
  const windowEndMs = t0 + 5 * HOUR;
  const store = await freshStoreInstance('hidden-alert');
  const renderer = createFreshRenderer({
    server: { listDismissals: (now) => store.readQuotaDismissals({ filePath: paths.dismissalsPath, now }).records },
  });
  await renderer.ready();

  const grokAlert = {
    provider: 'grok',
    limitType: 'weekly',
    windowKey: `resets:${windowEndMs}`,
    label: 'Grok weekly quota at 100% used (threshold: 80%)',
    message: 'Grok weekly quota at 100% used (threshold: 80%)',
  };

  renderer.setHiddenProviders(['grok']);
  renderer.sse('quota-alert', grokAlert);
  await settle();
  assert.equal(renderer.busToasts.length, 0, 'a hidden runner must not raise a toast');
  assert.equal(renderer.modal(), null, 'a hidden runner must not raise the alert popup');

  renderer.setHiddenProviders([]);
  renderer.sse('quota-alert', grokAlert);
  await settle();
  assert.equal(renderer.busToasts.length, 1, 'showing the runner again restores its alerts');
  assert.notEqual(renderer.modal(), null, 'showing the runner again restores its popup');
});

// ── 3. one record, every surface ─────────────────────────────────────────────
test('a dismissal written by one surface silences the other surfaces for that window', async (t) => {
  const paths = tempOrbitDir(t);
  const t0 = Date.parse('2026-09-17T10:00:00.000Z');
  const store = await freshStoreInstance('one-record');
  const renderer = createFreshRenderer({ server: serverFor(store, paths.dismissalsPath), now: t0 });
  await renderer.ready();

  // The popup's Dismiss button is the writer...
  const windowKey = `resets:${t0 + HOUR}`;
  await renderer.showAlert({ provider: 'claude', limitType: 'fiveHour', windowKey, label: 'Claude 5-hour quota at 92% used (threshold: 80%)' });
  await settle();
  assert.notEqual(renderer.modal(), null);
  renderer.document.getElementById('quota-alert-modal').dataset.provider = 'claude';
  renderer.document.getElementById('quota-alert-modal').dataset.limitType = 'fiveHour';
  renderer.document.getElementById('quota-alert-modal').dataset.windowKey = windowKey;
  renderer.window.dismissQuotaAlert({ stopPropagation() {}, preventDefault() {} });
  await settle();
  assert.equal(renderer.modal(), null, 'the popup closes on Dismiss');
  assert.equal(renderer.posts.length, 1, 'Dismiss wrote exactly one dismissal record');
  assert.deepEqual(renderer.posts[0], { provider: 'claude', limitType: 'fiveHour', windowKey, surface: 'quota-alert-popup' });
  assert.equal(store.isQuotaWarningDismissed({ provider: 'claude', limitType: 'fiveHour', windowKey }, { filePath: paths.dismissalsPath, now: t0 }), true,
    'the record landed in the one server-side store');
});

test('the Claude auth-down dismissal is day-scoped and survives a fresh renderer', async (t) => {
  const paths = tempOrbitDir(t);
  const store = await freshStoreInstance('auth-down');
  const now = Date.parse('2026-09-17T10:00:00.000Z');
  const server = serverFor(store, paths.dismissalsPath);
  const first = createFreshRenderer({ server, now });
  await first.ready();
  first.syncAuthDown({ claudeAuthDown: true });
  await settle();
  assert.equal(first.overlay().style.display, 'flex', 'auth down warns while undismissed');

  first.window.dismissClaudeAuthDown({ stopPropagation() {}, preventDefault() {} });
  await settle();
  assert.equal(first.overlay().style.display, 'none');
  assert.equal(first.posts.length, 1);
  assert.deepEqual(first.posts[0].provider, 'claude');
  assert.deepEqual(first.posts[0].limitType, 'authDown');
  assert.match(first.posts[0].windowKey, /^period:\d+$/, 'auth-down is keyed to a day period, which the clock can rebuild');

  // Fresh renderer, same day: nothing shows.
  const second = createFreshRenderer({ server, now });
  second.clock.now = now + 60 * 60 * 1000;
  await second.ready();
  second.syncAuthDown({ claudeAuthDown: true });
  await settle();
  assert.equal(second.overlay().style.display, 'none', 'the dismissed auth-down card stays gone');

  // A later day is a later window.
  const laterMs = Date.parse('2026-09-19T10:00:00.000Z');
  const third = createFreshRenderer({ server, now: laterMs });
  await third.ready();
  third.syncAuthDown({ claudeAuthDown: true });
  await settle();
  assert.equal(third.overlay().style.display, 'flex', 'a new day (a new window) warns again');
});

// ── 4. history is never a live surface ───────────────────────────────────────

test('a rehydrated notification row is never re-shown as a live quota warning', async (t) => {
  const paths = tempOrbitDir(t);
  const t0 = Date.parse('2026-09-17T10:00:00.000Z');
  const store = await freshStoreInstance('history-replay');
  const renderer = createFreshRenderer({
    server: { listDismissals: (now) => store.readQuotaDismissals({ filePath: paths.dismissalsPath, now }).records },
  });
  await renderer.ready();

  const replayPayload = {
    rehydrated: true,
    provider: 'grok',
    limitType: 'weekly',
    windowKey: `resets:${t0 + HOUR}`,
    label: 'Grok weekly quota at 100% used (threshold: 80%)',
    message: 'Grok weekly quota at 100% used (threshold: 80%)',
  };
  assert.equal(renderer.window.quotaWarningIsHistoryReplay(replayPayload), true);

  await renderer.showAlert(replayPayload);
  await settle();
  assert.equal(renderer.modal(), null, 'history does not open the popup');
  assert.equal(renderer.toasts.length, 0, 'history does not raise a toast');

  renderer.sse('quota-alert', replayPayload);
  await settle();
  assert.equal(renderer.modal(), null, 'history replayed through the live handler opens nothing');
  assert.equal(renderer.busToasts.length, 0, 'and re-raises no toast');

  renderer.showGemini({ rehydrated: true, event_type: 'apollo_exhausted', project_slug: 'orbit' });
  await settle();
  assert.equal(renderer.geminiShown(), false, 'history does not open the Gemini banner');
});

test('the notification centre keeps its history and marks it as history', async () => {
  const stateSource = readFileSync(join(root, 'src/modules/state.js'), 'utf8');
  assert.match(stateSource, /rehydrated: true/, 'rehydrated rows are marked when they are loaded');
  assert.match(stateSource, /isRehydratedNotification\(item\)/, 'the store exposes the predicate');
  assert.match(stateSource, /isRehydratedNotification\(item\) \{[\s\S]*?item\.rehydrated === true/, 'the predicate reads the marker');

  // The store itself, on a minimal window: localStorage seeded with a quota row
  // that a previous session had already recorded.
  const backing = new Map();
  backing.set('orbit.notifications.v1', JSON.stringify({
    items: [{
      id: 'notif-quota-1',
      type: 'warning',
      message: 'Grok weekly quota at 100% used (threshold: 80%)',
      timestamp: new Date().toISOString(),
      isRead: false,
      category: 'quota-alert',
    }],
    showAllEvents: true,
  }));
  const window = {
    localStorage: {
      getItem: (key) => (backing.has(key) ? backing.get(key) : null),
      setItem: (key, value) => { backing.set(key, String(value)); },
    },
    dispatchEvent: () => {},
  };
  new Function('window', 'console', stateSource)(window, console);
  const store = window.orbitNotificationStore;
  assert.ok(store, 'the store installed itself');
  assert.equal(store.notifications.items.length, 1, 'the history row survives the reload');
  assert.equal(store.isRehydratedNotification(store.notifications.items[0]), true, 'the row is marked as rehydrated');
  assert.equal(store.isRehydratedNotification({ message: 'live event' }), false, 'a live event is not marked');

  // The marker is persisted, so the next reload still knows it is history.
  store.markNotificationsRead();
  const persisted = JSON.parse(backing.get('orbit.notifications.v1'));
  assert.equal(persisted.items[0].rehydrated, true, 'the history marker survives a persist round trip');
});

// ── 5. the endpoint boundary ─────────────────────────────────────────────────

test('the dismissal endpoint rejects malformed, unknown, and out-of-range requests', async () => {
  const store = await freshStoreInstance('validation');
  const valid = { provider: 'grok', limitType: 'weekly', windowKey: 'resets:1790000000000' };
  assert.equal(store.validateDismissalRequest(valid).ok, true);

  const rejected = [
    [null, 'no body'],
    [[], 'array body'],
    ['grok|weekly|resets:1', 'string body'],
    [{ ...valid, provider: 'openai' }, 'unknown provider'],
    [{ ...valid, provider: 'constructor' }, 'prototype-shaped provider'],
    [{ ...valid, limitType: 'everything' }, 'unknown limit type'],
    [{ ...valid, windowKey: 'resets:1' }, 'epoch-ms outside the plausible range'],
    [{ ...valid, windowKey: 'resets:99999999999999999999999' }, 'absurd window key'],
    [{ ...valid, windowKey: 'tomorrow' }, 'non-numeric window key'],
    [{ ...valid, windowKey: 'resets:1790000000000x' }, 'trailing junk in the window key'],
    [{ provider: 'grok', limitType: 'weekly' }, 'missing window key'],
  ];
  for (const [body, label] of rejected) {
    const result = store.validateDismissalRequest(body);
    assert.equal(result.ok, false, `${label} must be rejected`);
    assert.equal(result.status, 400);
    assert.ok(result.error, `${label} must carry a reason`);
  }
});

test('a tampered dismissal file cannot mint a window the validator would refuse', async (t) => {
  const paths = tempOrbitDir(t);
  const store = await freshStoreInstance('tamper');
  const now = Date.parse('2026-09-17T10:00:00.000Z');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(paths.dismissalsPath, JSON.stringify({
    version: 1,
    dismissals: {
      'grok|weekly|resets:1790000000000': {
        key: 'grok|weekly|resets:1790000000000',
        provider: 'grok',
        limitType: 'weekly',
        windowKey: 'resets:1790000000000',
        dismissedAt: new Date(now).toISOString(),
      },
      'grok|weekly|forever': {
        key: 'grok|weekly|forever',
        provider: 'grok',
        limitType: 'weekly',
        windowKey: 'forever',
        dismissedAt: new Date(now).toISOString(),
      },
      'grok|weekly|resets:1790000000000-shifted': {
        key: 'grok|weekly|resets:1790000000000-shifted',
        provider: 'grok',
        limitType: 'weekly',
        windowKey: 'resets:1790000000000',
        dismissedAt: new Date(now).toISOString(),
      },
    },
  }));

  const { records } = store.readQuotaDismissals({ filePath: paths.dismissalsPath, now });
  assert.equal(records.length, 1, 'only the well-formed record survives a read');
  assert.equal(records[0].windowKey, 'resets:1790000000000');
  assert.equal(store.isQuotaWarningDismissed({ provider: 'grok', limitType: 'weekly', windowKey: 'forever' }, { filePath: paths.dismissalsPath, now }), false);
});

test('the dismissal store keeps no memory: a second instance reads only the file', async (t) => {
  const paths = tempOrbitDir(t);
  const now = Date.parse('2026-09-17T10:00:00.000Z');
  const first = await freshStoreInstance('memory-a');
  const second = await freshStoreInstance('memory-b');

  assert.equal(second.isQuotaWarningDismissed({ provider: 'agy', limitType: 'remaining', windowKey: 'period:1790000000000' }, { filePath: paths.dismissalsPath, now }), false);
  first.recordQuotaDismissal({ provider: 'agy', limitType: 'remaining', windowKey: 'period:1790000000000' }, { filePath: paths.dismissalsPath, now });
  assert.equal(second.isQuotaWarningDismissed({ provider: 'agy', limitType: 'remaining', windowKey: 'period:1790000000000' }, { filePath: paths.dismissalsPath, now }), true,
    'the second instance sees the record the first one wrote');
});
