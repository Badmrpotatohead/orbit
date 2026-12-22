import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { DEFAULT_DEEP_REVIEW_PROMPT, deepReviewModelReadiness, effectiveDeepReviewPrompt, normalizeReviewPreferences, shouldAutoStartDeepReview } from '../src/review-settings.js';
import { installRetainedReviewDock } from './helpers/retained-review-dock.mjs';

const REVIEW_SETTINGS_SOURCE = readFileSync(new URL('../src/modules/review-settings.js', import.meta.url), 'utf8');
const SETTINGS_SOURCE = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');

const SHIPPED_PROMPT = 'Shipped rubric';
const CLAUDE_AGENT = { runnerId: 'claude', label: 'Claude Code', providers: ['anthropic'] };
const REVIEW_API_AGENT = { runnerId: 'anthropic-review-api', label: 'Review API', providers: ['anthropic'] };
const CODEX_AGENT = { runnerId: 'codex', label: 'Codex', providers: ['openai'] };

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

async function settle() {
  await new Promise(setImmediate);
  await new Promise(setImmediate);
}

/**
 * A dashboard host holding the real settings module (so saveSettingsDebounced,
 * the one debounced save path every Settings control uses, is the shipped one)
 * plus the real review-settings module rendered into a jsdom document. Timers
 * are captured instead of run, so a test can tell "still inside the debounce
 * window" apart from "already sent".
 */
function buildReviewHost(options = {}) {
  const dom = new JSDOM('<body><main></main></body>');
  const timers = new Map();
  const requests = [];
  const toasts = [];
  const renders = [];
  const lifecycle = new dom.window.EventTarget();
  const state = { settings: structuredClone(options.settings || {}) };
  let nextTimerId = 1;

  // Mirrors the settings route: normalizeReviewPreferences merges over what is
  // stored, then deepReviewModelReadiness refuses a runner/model pair that does
  // not belong together. A payload this rejects would be a 400 in the real app.
  const serverFetch = async (url, init) => {
    if (url === '/api/agent-sessions/agents') return { ok: true, status: 200, json: async () => ({ agents: [] }) };
    if (url === '/api/reviews/defaults') return { ok: true, status: 200, json: async () => ({ prompt: SHIPPED_PROMPT }) };
    if (url === '/config/settings') {
      const patch = JSON.parse(init.body);
      const merged = normalizeReviewPreferences(patch.deepReview, state.settings.deepReview);
      const readiness = deepReviewModelReadiness(merged);
      if (!readiness.supported) return { ok: false, status: 400, json: async () => ({ error: readiness.reason }) };
      state.settings = { ...state.settings, ...patch, deepReview: merged };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const context = vm.createContext({
    console,
    document: dom.window.document,
    state,
    esc: escapeHtml,
    _mtPromptReviewBody: () => '<span>Existing standard controls</span>',
    _st2SectionLabel: text => `<div class="st2-section-label">${text}</div>`,
    _st2RowGroup: rows => rows.join(''),
    _st2Row: (title, helper, control) => `<div class="st2-row"><span>${title} ${helper}</span>${control}</div>`,
    _st2ToggleRow: (_title, _helper, _description, toggle = {}) => `<input type="checkbox" name="${toggle.formFieldName}"${toggle.checked ? ' checked' : ''} tabindex="-1" aria-hidden="true"><button type="button" class="ms-toggle${toggle.checked ? ' on' : ''}" role="switch" aria-checked="${toggle.checked ? 'true' : 'false'}" onclick="${toggle.onclick}"><span></span></button>`,
    _st2Disclose: (_id, _title, body, disclose = {}) => `<details>${disclose.summaryHtml || ''}<div class="st2-disclose-body">${body}</div></details>`,
    _st2Banner: (_title, message) => `<div>${message}</div>`,
    _st2PageHeader: title => `<h1>${title}</h1>`,
    getModelListForProvider: options.getModelListForProvider
      || (provider => (provider === 'anthropic' ? ['claude-test', 'claude-opus-5'] : provider === 'openai' ? ['gpt-test'] : [])),
    showToast: (message, tone) => toasts.push({ message, tone }),
    fetch: async (url, init) => {
      requests.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      return (options.fetch || serverFetch)(url, init);
    },
    setTimeout(callback, delay) {
      const id = nextTimerId++;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(callback) { callback(); return 1; },
    cancelAnimationFrame() {},
    localStorage: { getItem: () => null, setItem() {} },
    URL,
    history: { state: null, replaceState() {} },
  });
  context.window = context;
  context.globalThis = context;
  // window is the vm realm's own global, so the page-lifecycle hooks the module
  // registers land on this target and a test can fire a real pagehide.
  context.addEventListener = lifecycle.addEventListener.bind(lifecycle);
  context.removeEventListener = lifecycle.removeEventListener.bind(lifecycle);
  context.dispatchEvent = lifecycle.dispatchEvent.bind(lifecycle);
  context.orbit = { isElectron: false };

  vm.runInContext(SETTINGS_SOURCE, context, { filename: 'modules/settings.js' });
  vm.runInContext('__renders = []; rerenderSettingsContent = function (renderOptions) { __renders.push(renderOptions || {}); };', context);
  vm.runInContext(REVIEW_SETTINGS_SOURCE, context, { filename: 'modules/review-settings.js' });
  context.__renders = renders;
  // settings.js arms one load-time timer of its own; only timers armed from here
  // on belong to the test.
  timers.clear();

  const host = {
    dom,
    context,
    state,
    timers,
    requests,
    toasts,
    renders,
    lifecycle,
    /** Render the real Deep Review markup with a chosen inventory. */
    mount(mountOptions = {}) {
      vm.runInContext(`_reviewSettingsInventory = ${JSON.stringify(mountOptions.inventory || [CLAUDE_AGENT, REVIEW_API_AGENT, CODEX_AGENT])};`
        + `_reviewSettingsDefaults = { prompt: ${JSON.stringify(mountOptions.prompt ?? SHIPPED_PROMPT)} };`, context);
      renders.length = 0;
      timers.clear();
      dom.window.document.querySelector('main').innerHTML = context.renderReviewSettings();
      return dom.window.document.querySelector('form');
    },
    /** Simulate the operator having the Reviews tab open, then leaving it. */
    leaveReviewsTab() {
      vm.runInContext("_settingsSubTab = 'reviews';", context);
      context._settingsSetSubTab('general');
    },
    fireTimers() {
      const pending = [...timers.entries()];
      timers.clear();
      for (const [, timer] of pending) timer.callback();
      return pending.length;
    },
    settingsRequests() {
      return requests.filter(request => request.url === '/config/settings');
    },
    close() { dom.window.close(); },
  };
  return host;
}

// ── Pure preference logic (unchanged by autosave) ────────────────────────────

test('shipped default and user override remain separate across preference edits', () => {
  assert.equal(effectiveDeepReviewPrompt({}), DEFAULT_DEEP_REVIEW_PROMPT);
  const customized = normalizeReviewPreferences({ promptOverride: 'My review rubric', auto: { high: true } });
  const saved = normalizeReviewPreferences({ model: 'chosen-model', auto: { ludicrous: true } }, customized);
  assert.equal(effectiveDeepReviewPrompt(saved), 'My review rubric');
  assert.deepEqual(saved.auto, { high: true, ludicrous: true });
  assert.equal(effectiveDeepReviewPrompt(normalizeReviewPreferences({ promptOverride: null }, saved)), DEFAULT_DEEP_REVIEW_PROMPT);
});

test('automatic review is opt-in, new prompt only, independently enabled by tier', () => {
  const preferences = { runnerId: 'claude-code', model: 'chosen-model', authSource: 'subscription', auto: { high: true } };
  const request = { preferences, prompt: { status: 'pending_approval', complexity: 'high' }, event: 'queued', readiness: { supported: true } };
  assert.equal(shouldAutoStartDeepReview(request), true);
  for (const event of ['edited', 'restart', 'retry', 'settings_saved']) assert.equal(shouldAutoStartDeepReview({ ...request, event }), false);
  for (const complexity of ['low', 'medium', 'ludicrous']) assert.equal(shouldAutoStartDeepReview({ ...request, prompt: { ...request.prompt, complexity } }), false);
  assert.equal(shouldAutoStartDeepReview({ ...request, alreadyStarted: true }), false);
  assert.equal(shouldAutoStartDeepReview({ ...request, readiness: { supported: false } }), false);
  assert.equal(shouldAutoStartDeepReview({ ...request, preferences: { ...preferences, authSource: 'orbit_credits' } }), false);
  assert.equal(shouldAutoStartDeepReview({ ...request, preferences: { ...preferences, auto: { high: 'true' } } }), false);
});

test('Deep Review model readiness uses the selected reviewer model family', () => {
  assert.deepEqual(deepReviewModelReadiness({ runnerId: 'claude-code', model: 'claude-future-6' }), { supported: true, reason: null });
  assert.deepEqual(deepReviewModelReadiness({ runnerId: 'codex', model: 'gpt-future-6' }), { supported: true, reason: null });
  assert.deepEqual(deepReviewModelReadiness({ runnerId: 'anthropic-review-api', model: 'gpt-future-6' }), { supported: false, reason: 'Select an Anthropic Claude model.' });
  assert.deepEqual(deepReviewModelReadiness({ runnerId: 'claude-code', model: 'gpt-future-6' }), { supported: false, reason: 'Select a Claude model.' });
});

// ── Autosave wiring ─────────────────────────────────────────────────────────

test('the Deep Review page renders no Save button, no unsaved indicator and no draft cache', () => {
  const host = buildReviewHost();
  try {
    const form = host.mount();
    assert.equal(form.dataset.dirty, undefined, 'no dirty flag is tracked in markup');
    assert.equal(form.querySelector('[data-review-dirty-status]'), null);
    assert.equal(/Unsaved changes/i.test(form.innerHTML), false);
    const buttons = [...form.querySelectorAll('button')].map(button => button.textContent.trim());
    assert.equal(buttons.some(label => /^Save/.test(label)), false, `no Save button: ${buttons.join(' | ')}`);
    assert.equal(buttons.some(label => label === 'Test reviewer setup'), true, 'the readiness test button stays, renamed');
    assert.equal(buttons.some(label => label === 'Restore shipped prompt'), true, 'restoring the shipped prompt stays');
    assert.equal(typeof host.context.reviewSettingsCaptureDraft, 'undefined', 'the draft capture machinery is gone');
    assert.equal(typeof host.context.reviewSettingsHasUnsavedNonPromptFields, 'undefined');
    assert.equal(typeof host.context._reviewSettingsDraft, 'undefined');
    // The page writes config through the shared debounced save only. A second
    // debounce, queue or settings endpoint would show up here.
    assert.doesNotMatch(REVIEW_SETTINGS_SOURCE, /setTimeout/);
    assert.doesNotMatch(REVIEW_SETTINGS_SOURCE, /\/config\/settings/);
  } finally { host.close(); }
});

test('each control saves the complete deepReview object through the shared debounce, last edit winning', () => {
  const host = buildReviewHost({ settings: { deepReview: { runnerId: 'claude-code', model: 'claude-test', authSource: 'subscription' } } });
  try {
    const form = host.mount();
    host.context.reviewSettingsUpdateBillingHelper(form.elements.authSource);

    form.elements.effort.value = 'high';
    host.context.reviewSettingsPersist(form.elements.effort);
    assert.equal(host.timers.size, 1, 'the shared debounce holds one pending save');
    assert.equal(host.settingsRequests().length, 0, 'nothing is sent while the debounce window is open');

    const ludicrousSwitch = form.querySelector('input[name="autoLudicrous"] + button');
    host.context.reviewSettingsToggleAuto(ludicrousSwitch);
    assert.equal(form.elements.autoLudicrous.checked, true, 'the switch and its form mirror stay in sync');
    assert.equal(ludicrousSwitch.getAttribute('aria-checked'), 'true');
    form.elements.authSource.value = 'byok_api';
    host.context.reviewSettingsUpdateBillingHelper(form.elements.authSource);
    host.context.reviewSettingsPersist(form.elements.authSource);
    assert.equal(host.timers.size, 1, 'rapid edits coalesce into the one pending save');

    host.fireTimers();
    const saved = host.settingsRequests();
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0].body.deepReview, {
      promptOverride: null,
      runnerId: 'claude-code',
      model: 'claude-test',
      effort: 'high',
      authSource: 'byok_api',
      auto: { high: false, ludicrous: true },
    }, 'the whole object is sent, so no field is overwritten by a partial edit');
    assert.equal(host.toasts.length, 0);
  } finally { host.close(); }
});

test('an invalid model is not saved while the other fields still save', () => {
  const host = buildReviewHost({ settings: { deepReview: { runnerId: 'claude-code', model: 'claude-test', authSource: 'subscription', effort: 'default' } } });
  try {
    const form = host.mount();
    // The operator asks for a model the catalogue does not carry and types an id
    // the reviewer family does not accept.
    form.elements.model.value = '__review_custom__';
    host.context.reviewSettingsModelChoiceChanged(form.elements.model);
    assert.equal(form.elements.modelCustom.hidden, false, 'the custom id field opens for the new pick');
    form.elements.modelCustom.value = 'gpt-future-6';
    host.context.reviewSettingsModelChanged(form.elements.modelCustom);
    assert.equal(form.elements.modelCustom.value, 'gpt-future-6', 'the control keeps what the operator entered');
    assert.equal(form.elements.modelCustom.getAttribute('aria-invalid'), 'true');
    assert.equal(form.dataset.reviewModelValid, 'false');
    assert.match(form.querySelector('[data-review-model-error]').textContent, /Select a Claude model/);

    form.elements.effort.value = 'xhigh';
    host.context.reviewSettingsPersist(form.elements.effort);
    host.fireTimers();

    const saved = host.settingsRequests();
    assert.equal(saved.length, 1, 'the write goes out so the other fields can land');
    assert.equal(saved[0].body.deepReview.model, 'claude-test', 'the last valid saved model stays in effect');
    assert.notEqual(saved[0].body.deepReview.model, 'gpt-future-6');
    assert.equal(saved[0].body.deepReview.effort, 'xhigh', 'the other field still saves');
    assert.equal(host.toasts.length, 0, 'an unfinished model pick is not an error toast');
  } finally { host.close(); }
});

test('a reviewer change that leaves the model invalid keeps the saved pair and still saves the rest', () => {
  const host = buildReviewHost({ settings: { deepReview: { runnerId: 'claude-code', model: 'claude-test', authSource: 'subscription', effort: 'default' } } });
  try {
    const form = host.mount();
    form.elements.runnerId.value = 'codex';
    host.context.reviewSettingsAgentChanged(form.elements.runnerId);
    assert.equal(form.elements.runnerId.value, 'codex', 'the control keeps the operator pick');
    assert.equal(form.elements.model.value, 'claude-test');
    assert.match(form.querySelector('[data-review-model-error]').textContent, /Select a Codex model/);

    form.elements.effort.value = 'high';
    host.context.reviewSettingsPersist(form.elements.effort);
    host.fireTimers();

    // Orbit's settings route refuses a runner and model that do not belong
    // together, so the last saved pair stays in effect while the effort (and any
    // other field) still lands. Picking a valid model for the new reviewer saves
    // the pair together.
    const saved = host.settingsRequests()[0].body.deepReview;
    assert.equal(saved.runnerId, 'claude-code');
    assert.equal(saved.model, 'claude-test');
    assert.equal(saved.effort, 'high', 'the other field still saves');

    form.elements.model.value = 'gpt-test';
    host.context.reviewSettingsModelChoiceChanged(form.elements.model);
    host.fireTimers();
    const afterPair = host.settingsRequests()[1].body.deepReview;
    assert.equal(afterPair.runnerId, 'codex');
    assert.equal(afterPair.model, 'gpt-test');
    assert.equal(form.dataset.reviewModelValid, 'true');
  } finally { host.close(); }
});

test('the review prompt saves while typing and flushes on blur without disturbing the caret', () => {
  const host = buildReviewHost({ settings: { deepReview: { runnerId: 'claude-code', model: 'claude-test', authSource: 'subscription' } } });
  try {
    const form = host.mount();
    const textarea = form.elements.reviewPrompt;
    assert.equal(textarea.getAttribute('oninput'), 'reviewSettingsPromptChanged(this)');
    assert.equal(textarea.getAttribute('onchange'), 'reviewSettingsFlush(this)');

    textarea.setSelectionRange(0, 0);
    textarea.value = 'My own review rubric';
    textarea.setSelectionRange(4, 4);
    host.context.reviewSettingsPromptChanged(textarea);

    assert.equal(host.timers.size, 1, 'typing rides the shared debounce');
    assert.equal(host.settingsRequests().length, 0);
    assert.equal(form.elements.reviewPrompt, textarea, 'autosave never repaints the textarea');
    assert.equal(textarea.selectionStart, 4, 'the caret stays where the operator left it');
    assert.match(form.querySelector('[data-review-prompt-state]').textContent, /Customized/);

    textarea.dispatchEvent(new host.dom.window.Event('change'));
    host.context.reviewSettingsFlush(textarea);
    const saved = host.settingsRequests();
    assert.equal(saved.length, 1, 'blur commits without waiting out the debounce');
    assert.equal(saved[0].body.deepReview.promptOverride, 'My own review rubric');
    assert.equal(form.elements.reviewPrompt.value, 'My own review rubric');
  } finally { host.close(); }
});

test('restoring the shipped prompt is an ordinary autosave that stores no override', () => {
  const host = buildReviewHost({ settings: { deepReview: { promptOverride: 'Mine', runnerId: 'claude-code', model: 'claude-test', authSource: 'subscription', effort: 'high' } } });
  try {
    const form = host.mount();
    assert.equal(form.elements.reviewPrompt.value, 'Mine');
    const restoreButton = [...form.querySelectorAll('button')].find(button => /Restore shipped prompt/.test(button.textContent));
    assert.ok(restoreButton);
    host.context.reviewSettingsRestorePrompt(restoreButton);
    assert.equal(form.elements.reviewPrompt.value, SHIPPED_PROMPT);
    assert.match(form.querySelector('[data-review-prompt-state]').textContent, /Shipped default/);

    const saved = host.settingsRequests();
    assert.equal(saved.length, 1, 'restoring saves immediately, like any other committed change');
    assert.equal(saved[0].body.deepReview.promptOverride, null, 'the shipped default is stored as no override');
    assert.equal(saved[0].body.deepReview.effort, 'high', 'the rest of the form rides along');
  } finally { host.close(); }
});

test('a failed save shows the error toast and leaves the operator entry in place', async () => {
  const host = buildReviewHost({
    settings: { deepReview: { runnerId: 'claude-code', model: 'claude-test', authSource: 'subscription' } },
    fetch: async (url, init) => {
      if (url !== '/config/settings') return { ok: true, status: 200, json: async () => ({}) };
      JSON.parse(init.body);
      return { ok: false, status: 500, json: async () => ({ error: 'disk is read-only' }) };
    },
  });
  try {
    const form = host.mount();
    form.elements.effort.value = 'max';
    host.context.reviewSettingsPersist(form.elements.effort);
    host.fireTimers();
    await settle();

    assert.deepEqual(host.toasts.at(-1), { message: 'Could not save review settings. Your changes are still in the form.', tone: 'error' });
    assert.equal(form.elements.effort.value, 'max', 'the control still shows what the operator entered');
    assert.equal(host.state.settings.deepReview.effort, 'max', 'the entered value is kept for the next save, not rolled back');
    assert.equal(host.renders.length, 0, 'a failed save never repaints the form the operator is editing');
  } finally { host.close(); }
});

test('an agent change rebuilds the model row in place and saves without discarding the prompt being edited', () => {
  const host = buildReviewHost({ settings: { deepReview: { runnerId: 'claude-code', model: 'claude-test', authSource: 'subscription' } } });
  try {
    const form = host.mount();
    const textarea = form.elements.reviewPrompt;
    textarea.value = 'Half-written rubric';
    textarea.setSelectionRange(6, 6);

    form.elements.runnerId.value = 'anthropic-review-api';
    host.context.reviewSettingsAgentChanged(form.elements.runnerId);

    assert.equal(form.elements.reviewPrompt, textarea, 'the prompt being edited is not rebuilt');
    assert.equal(form.elements.reviewPrompt.value, 'Half-written rubric');
    assert.equal(form.elements.runnerId.value, 'anthropic-review-api');
    assert.equal(form.querySelector('[data-review-model-row]').querySelector('[data-review-model-control]')?.dataset.provider, 'anthropic');

    host.fireTimers();
    const saved = host.settingsRequests();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].body.deepReview.runnerId, 'anthropic-review-api', 'a valid reviewer change still autosaves');
    assert.equal(saved[0].body.deepReview.promptOverride, 'Half-written rubric');
  } finally { host.close(); }
});

// ── FAILURE CONDITION: an edit followed by navigation or reload ──────────────

test('a change made and then abandoned to another tab or a reload is still saved', () => {
  const baseSettings = () => ({
    deepReview: { runnerId: 'claude-code', model: 'claude-test', authSource: 'subscription', effort: 'default', auto: { high: false, ludicrous: false } },
  });
  const cases = [
    {
      field: 'Pay with',
      change: (form, host) => {
        form.elements.authSource.value = 'byok_api';
        host.context.reviewSettingsUpdateBillingHelper(form.elements.authSource);
        host.context.reviewSettingsPersist(form.elements.authSource);
      },
      expected: deepReview => assert.equal(deepReview.authSource, 'byok_api'),
    },
    {
      field: 'Reviewing agent',
      change: (form, host) => {
        form.elements.runnerId.value = 'anthropic-review-api';
        host.context.reviewSettingsAgentChanged(form.elements.runnerId);
      },
      expected: deepReview => assert.equal(deepReview.runnerId, 'anthropic-review-api'),
    },
    {
      field: 'Model',
      change: (form, host) => {
        form.elements.model.value = 'claude-opus-5';
        host.context.reviewSettingsModelChoiceChanged(form.elements.model);
      },
      expected: deepReview => assert.equal(deepReview.model, 'claude-opus-5'),
    },
    {
      field: 'Effort',
      change: (form, host) => {
        form.elements.effort.value = 'xhigh';
        host.context.reviewSettingsPersist(form.elements.effort);
      },
      expected: deepReview => assert.equal(deepReview.effort, 'xhigh'),
    },
    {
      field: 'Automatically Deep Review new High prompts',
      change: (form, host) => {
        host.context.reviewSettingsToggleAuto(form.querySelector('input[name="autoHigh"] + button'));
      },
      expected: deepReview => assert.equal(deepReview.auto.high, true),
    },
    {
      field: 'Automatically Deep Review new Ludicrous prompts',
      change: (form, host) => {
        host.context.reviewSettingsToggleAuto(form.querySelector('input[name="autoLudicrous"] + button'));
      },
      expected: deepReview => assert.equal(deepReview.auto.ludicrous, true),
    },
    {
      field: 'the review prompt text',
      change: (form, host) => {
        form.elements.reviewPrompt.value = 'Left mid-edit';
        host.context.reviewSettingsPromptChanged(form.elements.reviewPrompt);
      },
      expected: deepReview => assert.equal(deepReview.promptOverride, 'Left mid-edit'),
    },
  ];

  const paths = [
    {
      label: 'switching to another Settings tab',
      run: host => host.leaveReviewsTab(),
      assertImmediateWrite: (host, label) => assert.equal(host.settingsRequests().length, 1,
        `${label}: leaving Reviews commits the pending edit`),
    },
    {
      label: 'reloading the dashboard',
      run: host => host.lifecycle.dispatchEvent(new host.dom.window.Event('pagehide')),
      assertImmediateWrite: (host, label) => assert.equal(host.settingsRequests().length, 1,
        `${label}: unloading the page commits the pending edit`),
    },
  ];

  for (const path of paths) {
    for (const { field, change, expected } of cases) {
      const host = buildReviewHost({ settings: baseSettings() });
      try {
        const form = host.mount();
        change(form, host);
        assert.equal(host.settingsRequests().length, 0, `${field}: still inside the debounce window`);
        path.run(host);
        path.assertImmediateWrite(host, `${field} — ${path.label}`);
        const saved = host.settingsRequests()[0].body;
        expected(saved.deepReview);
        assert.ok(Object.prototype.hasOwnProperty.call(saved, 'deepReview'), 'the write rides the shared whole-settings payload');
      } finally { host.close(); }
    }
  }
});

test('a change left inside the debounce window still lands on the shared debounce alone', () => {
  const host = buildReviewHost({ settings: { deepReview: { runnerId: 'claude-code', model: 'claude-test', authSource: 'subscription' } } });
  try {
    const form = host.mount();
    form.elements.effort.value = 'medium';
    host.context.reviewSettingsPersist(form.elements.effort);
    assert.equal(host.settingsRequests().length, 0);
    assert.equal(host.fireTimers(), 1, 'the shared timer carries the save even with no navigation');
    assert.equal(host.settingsRequests()[0].body.deepReview.effort, 'medium');
  } finally { host.close(); }
});

test('hiding and unloading a page does not post the same edit twice', () => {
  const host = buildReviewHost({ settings: { deepReview: { runnerId: 'claude-code', model: 'claude-test', authSource: 'subscription' } } });
  try {
    const form = host.mount();
    form.elements.effort.value = 'low';
    host.context.reviewSettingsPersist(form.elements.effort);
    host.lifecycle.dispatchEvent(new host.dom.window.Event('pagehide'));
    host.lifecycle.dispatchEvent(new host.dom.window.Event('pagehide'));
    assert.equal(host.settingsRequests().length, 1, 'the second event finds nothing left to flush');
  } finally { host.close(); }
});

// ── Retained review panel (untouched) ───────────────────────────────────────

test('retained review panel starts only on explicit action and separates integration from approval', async () => {
  const dom = new JSDOM('<main></main>');
  // #7585 — the panel is docked, so the harness installs the dashboard's
  // right-rail dock: the module renders into #retained-review-root and never
  // opens a modal of its own.
  const dock = { document: dom.window.document, setTimeout: (...args) => dom.window.setTimeout(...args) };
  installRetainedReviewDock(dock);
  const calls = [];
  let session = null;
  const context = vm.createContext({ document: dom.window.document, window: dock, ...dock,
    esc: value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;'),
    crypto: { randomUUID: () => 'user-action' }, setTimeout: () => 1, clearTimeout() {},
    fetch: async (url, options) => {
      calls.push({ url, options });
      if (options?.method === 'POST') {
        session = options.body === '{}' ? { id: 'review', state: 'awaiting_user_decision', model: 'claude-test', authSource: 'byok_api',
          review: { findings: [{ id: 'f1', message: '<script>bad()</script>', evidence: 'Evidence', correction: 'Correction' }] } }
          : { ...session, state: 'awaiting_prompt_approval', integration: { finalPrompt: 'Updated prompt', summary: 'One finding integrated' } };
      }
      return { ok: true, json: async () => ({ session, readiness: { supported: true } }) };
    },
  });
  vm.runInContext(readFileSync(new URL('../src/modules/retained-review.js', import.meta.url), 'utf8'), context);
  await context.openRetainedReview(42);
  const panelRoot = dom.window.document.getElementById('retained-review-root');
  assert.ok(panelRoot, 'the panel renders into the dock');
  assert.equal(dom.window.document.querySelectorAll('dialog').length, 0, 'no modal is opened');
  assert.equal(calls.filter(call => call.options?.method === 'POST').length, 0);
  await panelRoot.querySelector('[data-action="start"]').onclick();
  assert.equal(dom.window.document.querySelector('script'), null);
  await panelRoot.querySelector('[data-action="integration"]').onclick();
  assert.match(dom.window.document.body.textContent, /Accepting findings has not approved it/);
  assert.equal(calls.some(call => call.url.includes('/approve')), false);
  assert.equal(JSON.parse(calls.filter(call => call.options?.method === 'POST')[1].options.body).action, 'integration');
  panelRoot.querySelector('[data-close]').onclick();
  dom.window.close();
});

test('shipped default is the bundled prompt review guide plus Deep Review operating rules', () => {
  assert.ok(DEFAULT_DEEP_REVIEW_PROMPT.startsWith('# Orbit Prompt Review Guide'));
  assert.match(DEFAULT_DEEP_REVIEW_PROMPT, /Skip-risk reorder/);
  assert.match(DEFAULT_DEEP_REVIEW_PROMPT, /## Deep Review operating rules/);
  assert.match(DEFAULT_DEEP_REVIEW_PROMPT, /Do not edit files, approve the task, or run it/);
  assert.ok(DEFAULT_DEEP_REVIEW_PROMPT.length < 32000, 'must fit the review prompt textarea limit');
});
