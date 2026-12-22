import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import postcss from 'postcss';
import { createMeetingAssistant } from '../src/plugins/meeting-assistant.js';
import { createCodexMeetingAgent } from '../src/plugins/codex-meeting-agent.js';
const require = createRequire(import.meta.url);
const { ApolloLiveRuntime, pluginTools } = require('../defaults/plugins/orbit-apollo-live/index.js');
const { PrivateAssistantSession, restoreAssistantState } = require('../defaults/plugins/orbit-apollo-live/private-assistant-session.js');
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const base = 'defaults/plugins/orbit-apollo-live/';
const uiSource = read(base + 'allowance-ui.js');
const tick = () => new Promise(resolve => setImmediate(resolve));
const tools = ['apollo_live_configure', 'apollo_live_join', 'apollo_live_assistant_select', 'apollo_live_assistant_check', 'apollo_live_assistant_message', 'apollo_live_assistant_suggestions', 'apollo_live_leave'];
const assistant = (overrides = {}) => ({ agent: 'sivants', provider: 'anthropic', model: 'claude-haiku-5-5',
  available: true, installed: true, supported: true, accountReady: true, connection: 'connected',
  allowance: { enabled: true, blocked: false, capUsd: 1, spentUsd: 0.4, remainingUsd: 0.6, windowHours: 5 }, ...overrides });
function snapshot(overrides = {}) {
  const a = assistant(); a.agents = [assistant(), assistant({ agent: 'codex', provider: 'openai', model: 'installed-model', allowance: null }),
    { agent: 'claude-api', available: false, installed: false, supported: false }];
  return { mode: 'shadow', service: 'byo', configured: { provider: 'vexa', baseUrl: 'https://vexa.example', hasApiKey: true },
    assistant: a, capabilities: { privateAssistant: true, managedMeeting: false, tools }, session: null, ...overrides };
}
async function panel(initial, { theme = 'light', width = 360 } = {}) {
  const dom = new JSDOM(read(base + 'panel.html'), { url: 'http://localhost/', runScripts: 'outside-only' });
  const w = dom.window, calls = []; let status = initial;
  Object.defineProperty(w, 'innerWidth', { value: width, configurable: true });
  w.matchMedia = () => ({ matches: theme === 'dark', addEventListener() {} });
  w.document.documentElement.dataset.theme = theme;
  w.fetch = async (_, options) => { const request = JSON.parse(options.body); calls.push(request);
    return { ok: true, json: async () => ({ ok: true, result: structuredClone(status) }) }; };
  w.eval(uiSource); w.eval(read(base + 'panel.js')); await tick();
  return { w, doc: w.document, calls, set: s => { status = s; }, close() { w.dispatchEvent(new w.Event('pagehide')); w.close(); } };
}
async function standalone(initial, { theme = 'light', width = 360 } = {}) {
  const dom = new JSDOM(read('src/apollo-live.html'), { url: 'http://localhost/apollo-live.html', runScripts: 'outside-only' });
  const w = dom.window, calls = []; let status = initial;
  Object.defineProperty(w, 'innerWidth', { value: width, configurable: true });
  w.localStorage.setItem('orbit-theme', theme); w.eval(w.document.querySelector('script').textContent);
  w.orbit = { apolloLive: { onOpen: () => () => {}, ready() {} } };
  w.fetch = async (_, options) => { const request = JSON.parse(options.body); calls.push(request); return { ok: true, json: async () => ({ result: structuredClone(status) }) }; };
  w.eval(uiSource); w.eval(read('src/modules/apollo-live-mode.js')); w.eval(read('src/modules/apollo-live-window.js')); await tick();
  return { w, doc: w.document, calls, set: s => { status = s; }, close() { w.ApolloLiveWindow.destroy(); w.close(); } };
}
test('headless light/dark narrow/expanded panel states retain independent provider controls and responsive theme rules', async () => {
  for (const theme of ['light', 'dark']) for (const width of [360, 1100]) {
    const h = await panel(snapshot(), { theme, width });
    try {
      assert.equal(h.doc.documentElement.dataset.theme, theme);
      assert.equal(h.doc.querySelectorAll('.live-service-choice').length, 2);
      assert.match(h.doc.querySelector('.capture-allowance').textContent, /two included hours per month/);
      assert.match(h.doc.querySelector('.assistant-allowance').textContent, /five-hour rolling/);
      assert.equal(h.doc.querySelector('[aria-label="Meeting assistant provider"]').disabled, false);
      const chooser = h.doc.querySelector('[aria-label="Meeting assistant provider"]'); chooser.focus();
      h.doc.getElementById('assistant-input').dispatchEvent(new h.w.Event('input'));
      assert.equal(h.doc.activeElement, chooser);
    } finally { h.close(); }
  }
  const pluginCss = postcss.parse(read(base + 'panel.css')), nativeCss = postcss.parse(read('src/modules/apollo-live-mode.css'));
  for (const sheet of [pluginCss, nativeCss]) {
    assert.ok(sheet.nodes.some(node => node.type === 'atrule' && node.name === 'media' && node.params.includes('650px')));
    assert.match(sheet.toString(), /grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
    assert.match(sheet.toString(), /overflow-wrap:anywhere/);
  }
  assert.match(read(base + 'panel.css'), /:root\[data-theme=dark\]/);
  assert.match(read('src/modules/apollo-live-mode.css'), /var\(--ap-on-surface\)/);
  for (const theme of ['light', 'dark']) for (const width of [360, 1100]) {
    const h = await standalone(snapshot(), { theme, width });
    try { assert.ok(h.doc.documentElement.classList.contains(theme)); assert.equal(h.doc.querySelectorAll('.live-service-choice').length, 2); }
    finally { h.close(); }
  }
});
test('capture and assistant never substitute balances, missing amounts, or backend availability', async () => {
  const h = await panel(snapshot());
  try {
    const capture = h.doc.querySelector('.capture-allowance').textContent;
    assert.match(capture, /billed by vexa/); assert.match(capture, /actual charges unavailable/);
    assert.doesNotMatch(capture, /\$0.6|remaining over 5/);
    assert.equal(h.doc.querySelector('option[value=managed]').disabled, true);
    for (const id of ['claude-api', 'muse-code', 'grok-build']) assert.equal(h.doc.querySelector(`.live-service-choices option[value="${id}"]`).disabled, true);
    assert.equal(h.doc.querySelector('.live-service-choices option[value=codex]').disabled, false);
    assert.match(h.doc.querySelector('.assistant-allowance').textContent, /memories are not inherited/);
    const ui = h.w.ApolloLiveAllowanceUI;
    const lines = ui.captureLines(snapshot({ entitlement: { includedMinutes: 120, usedMinutes: 121, spend: { authorized: false, limit: 0 },
      renewsAt: 'service renewal', creditBalance: 100 }, session: { usage: { aiCreditsCharged: 99 } } })).join(' ');
    assert.match(lines, /0 of 120/); assert.match(lines, /spending: off/); assert.match(lines, /limit: 0/); assert.match(lines, /Actual capture charges unavailable/);
    assert.doesNotMatch(lines, /99|100/);
  } finally { h.close(); }
});
test('all capture allowance boundaries gate joining without charging assistant usage to capture', async () => {
  const e = { subscriptionActive: true, includedMinutes: 120, usedMinutes: 120, creditBalance: 5, minimumToStart: 5,
    meetingRate: { display: 'Service rate' }, spend: { authorized: true, limit: 10, spentThisPeriod: 5 } };
  const cases = [
    [{ usedMinutes: 119, spend: { authorized: false } }, true],
    [{ usedMinutes: -1 }, false], [{ usedMinutes: NaN }, false],
    [{}, true], [{ creditBalance: 4.99 }, false], [{ creditBalance: 0 }, false],
    [{ minimumToStart: 0 }, false], [{ meetingRate: {} }, false],
    [{ spend: { authorized: false, limit: 10, spentThisPeriod: 5 } }, false],
    [{ spend: { authorized: true, limit: 9.99, spentThisPeriod: 5 } }, false],
    [{ spend: { authorized: true, limit: 10 } }, false], [{ subscriptionActive: false }, false],
  ];
  for (const [override, allowed] of cases) {
    const h = await panel(snapshot({ service: 'managed', serviceAvailable: true, account: { signedIn: true },
      capabilities: { privateAssistant: true, managedMeeting: true, creditSpending: true, tools },
      entitlement: { ...e, ...override } }));
    try {
      h.doc.getElementById('meeting-url').value = 'https://meet.google.com/abc-defg-hij';
      h.doc.getElementById('meeting-url').dispatchEvent(new h.w.Event('input'));
      h.doc.getElementById('host-speaker').value = 'Host'; h.doc.getElementById('consent').click();
      assert.equal(!h.doc.getElementById('join').disabled, allowed, JSON.stringify(override));
    } finally { h.close(); }
  }
});
test('standalone exhaustion, expired sign-in, paused suggestions, active capture and unconfirmed stop are separate states', async () => {
  const session = { id: 'meeting', status: 'transcribing', assistant: { enabled: true, model: 'claude-haiku-5-5', messages: [] } };
  const cases = [
    [snapshot({ session, assistant: assistant({ allowance: { blocked: true } }) }), /Assistant exhausted/, true],
    [snapshot({ session, assistant: assistant({ accountReady: false, connection: 'sign_in_required' }) }), /sign-in required/, true],
    [snapshot({ session: { ...session, assistant: { ...session.assistant, suggestionsEnabled: false } } }), /suggestions paused/, false],
    [snapshot({ session: { ...session, status: 'stop_unconfirmed' } }), /Stop not confirmed/, true],
  ];
  for (const [state, copy, disabled] of cases) {
    const h = await standalone(state);
    try {
      assert.match(h.doc.querySelector('.apollo-live-body').textContent, copy);
      assert.equal(h.doc.querySelector('.al-input').disabled, disabled);
      assert.equal([...h.doc.querySelectorAll('button')].find(b => b.textContent === 'Stop Apollo').disabled, false);
      assert.equal(h.doc.querySelector('[aria-label="Meeting assistant provider"]').disabled, true);
      assert.equal(h.calls.some(c => c.tool === 'apollo_live_leave'), false);
      assert.match(h.doc.querySelector('.al-state').textContent, /exhausted|sign-in required|suggestions paused|stop not confirmed/i);
    } finally { h.close(); }
  }
});
test('provider controls call only declared host tools, retain selected route, and disable on interrupted backend', async () => {
  const h = await standalone(snapshot());
  try {
    const select = h.doc.querySelector('[aria-label="Meeting assistant provider"]'); select.value = 'codex'; select.dispatchEvent(new h.w.Event('change'));
    await tick(); await tick();
    assert.deepEqual(h.calls.find(c => c.tool === 'apollo_live_assistant_select').args, { agent: 'codex' });
    assert.equal(h.calls.some(c => c.tool === 'apollo_live_join'), false);
    h.w.fetch = async () => { throw new Error('backend unavailable'); }; await h.w.ApolloLiveWindow.refresh();
    assert.equal(select.disabled, true);
    assert.match(h.doc.querySelector('.assistant-allowance').textContent, /Balances are not current/);
  } finally { h.close(); }
});
test('independent window saves an explicit Codex model, preserves newer input, and checks missing installation without inference', async () => {
  const agent = createCodexMeetingAgent({ getLaunch: async () => null, channelFactory: () => assert.fail('Installation discovery must not start a channel') });
  assert.equal((await agent.getInstallationStatus()).installed, false);
  const h = await standalone(snapshot({ configured: { provider: 'vexa', assistantAgent: 'codex', assistantModel: 'current-model' },
    assistant: assistant({ agent: 'codex', provider: 'openai', model: 'current-model', models: [{ id: 'supported-model', label: 'Supported' }] }) }));
  try {
    const input = h.doc.querySelector('[aria-label="Codex meeting model"]'); assert.equal(input.disabled, false);
    input.value = 'supported-model'; input.dispatchEvent(new h.w.Event('input'));
    await h.w.ApolloLiveWindow.refresh(); assert.equal(input.value, 'supported-model');
    [...h.doc.querySelectorAll('button')].find(b => b.textContent === 'Save Codex model').click(); await tick(); await tick();
    assert.deepEqual(h.calls.find(c => c.tool === 'apollo_live_configure').args, { assistantAgent: 'codex', assistantModel: 'supported-model' });
    assert.equal(h.calls.some(c => c.tool === 'apollo_live_join' || c.tool === 'apollo_live_assistant_message'), false);
  } finally { h.close(); }
});
test('host catalog preserves supported installations, provider/model, account and real rolling headroom without fallback', async () => {
  let blocked = false, calls = 0;
  const host = createMeetingAssistant({ resolveModel: () => 'claude-haiku-5-5', hasSession: () => true,
    provider: 'anthropic', call: async () => { calls++; throw Object.assign(new Error('private secret details'), { status: 429 }); },
    getAllowance: () => ({ blocked, windowHours: 5, remainingUsd: blocked ? 0 : 0.1 }),
    agents: { codex: { id: 'codex', getStatus: () => ({ available: true, installed: true, supported: true, provider: 'openai', model: 'codex-model' }) } } });
  const catalog = await host.getStatus({ includeAgents: true });
  assert.equal(catalog.provider, 'anthropic'); assert.equal(catalog.accountReady, true); assert.equal(catalog.allowance.windowHours, 5);
  assert.equal(catalog.agents.find(a => a.agent === 'claude-api').supported, false);
  assert.equal(catalog.agents.find(a => a.agent === 'codex').model, 'codex-model');
  assert.equal(host.getStatus({ agent: 'grok-build' }).available, false);
  const request = { sessionId: 'm', kind: 'reply', message: 'Question', segments: [], history: [] };
  await assert.rejects(host.ask(request), { code: 'MEETING_ASSISTANT_ALLOWANCE' }); assert.equal(calls, 1);
  blocked = true; await assert.rejects(host.ask(request), { code: 'MEETING_ASSISTANT_ALLOWANCE' }); assert.equal(calls, 1);
});
test('host preserves safe sign-in and allowance failures without leaking provider payloads or choosing another agent', async () => {
  for (const [httpStatus, code, gateCode] of [[401, 'MEETING_ASSISTANT_SIGN_IN'], [403, 'MEETING_ASSISTANT_SIGN_IN'], [402, 'MEETING_ASSISTANT_ALLOWANCE'],
    [null, 'MEETING_ASSISTANT_ALLOWANCE', 'SPEND_CREDITS_BLOCKED'], [null, 'MEETING_ASSISTANT_ALLOWANCE', 'SPEND_HARD_CEILING']]) {
    let calls = 0;
    const host = createMeetingAssistant({ resolveModel: () => 'claude-haiku-5-5', hasSession: () => true,
      call: async () => { calls++; throw Object.assign(new Error('secret provider payload'), { status: httpStatus, code: gateCode }); } });
    await assert.rejects(host.ask({ sessionId: 'm', kind: 'reply', message: 'Hello', segments: [], history: [] }), error => {
      assert.equal(error.code, code); assert.doesNotMatch(error.message, /secret/); return true;
    });
    assert.equal(calls, 1);
  }
});
test('runtime persists selection, rejects unsupported adapters and stale consent, and keeps active capture on allowance failure', async t => {
  await mkdir(resolve('.orbit/tmp'), { recursive: true }); const dir = await mkdtemp(join(resolve('.orbit/tmp'), 'allowance-8221-'));
  const secrets = new Map([['BASE_URL', 'https://vexa.example'], ['API_KEY', 'fixture']]); let leaves = 0;
  const runtime = new ApolloLiveRuntime({ getSecret: key => secrets.get(key), setSecret: (key, value) => secrets.set(key, value),
    getMeetingAssistantStatus: ({ agent }) => agent === 'claude-api' ? { available: false, installed: false } : assistant({ agent }),
    askMeetingAssistant: async () => { throw Object.assign(new Error('Exhausted'), { code: 'MEETING_ASSISTANT_ALLOWANCE' }); },
  }, { dataDir: dir, schedule: () => ({ unref() {} }), unschedule() {}, providerFactory: () => ({
    async join() {}, async leave() { leaves++; }, async checkStopped() { return false; }, async poll() { return []; }, status: {} }) });
  t.after(async () => { await runtime.dispose(); await rm(dir, { recursive: true, force: true }); }); await runtime.ready;
  await assert.rejects(runtime.selectAssistant({ agent: 'claude-api' }), /unavailable/);
  await runtime.selectAssistant({ agent: 'codex' }); assert.equal(secrets.get('ASSISTANT_AGENT'), 'codex');
  const args = { meetingUrl: 'https://meet.google.com/abc-defg-hij', hostSpeakerId: 'Host', consentConfirmed: true, assistantConsentConfirmed: true };
  await assert.rejects(runtime.join({ ...args, assistantAgent: 'sivants' }), /changed/);
  await runtime.join({ ...args, assistantAgent: 'codex' }); await runtime.pending;
  const captureState = runtime.record.status;
  await runtime.privateAssistant.send({ text: 'Hello', clientMessageId: 'm1' }); await runtime.privateAssistant.pending;
  assert.equal(runtime.record.status, captureState); assert.equal(leaves, 0);
  assert.equal(runtime.record.assistant.failureCode, 'MEETING_ASSISTANT_ALLOWANCE');
  await assert.rejects(runtime.privateAssistant.send({ text: 'Retry', clientMessageId: 'm2' }), /allowance/);
  assert.equal(restoreAssistantState(runtime.record.assistant).failureCode, 'MEETING_ASSISTANT_ALLOWANCE');
  await assert.rejects(runtime.selectAssistant({ agent: 'sivants' }), /locked/);
  await runtime.checkAssistant(); assert.equal(runtime.record.assistant.failureCode, undefined); assert.equal(leaves, 0);
  await runtime.leave(); assert.equal(runtime.record.status, 'stop_unconfirmed');
  await assert.rejects(runtime.selectAssistant({ agent: 'sivants' }), /locked/);
  const manifest = JSON.parse(read(base + 'manifest.json'));
  for (const tool of ['apollo_live_assistant_select', 'apollo_live_assistant_check']) { assert.ok(manifest.panelTools.includes(tool)); assert.equal(pluginTools[tool].panelOnly, true); }
});
