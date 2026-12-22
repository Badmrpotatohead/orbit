import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
const read = name => fs.readFileSync(new URL('../src/' + name, import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
function setup() {
  const dom = new JSDOM(read('apollo-live.html'), { runScripts: 'outside-only', url: 'http://localhost/apollo-live.html' });
  const w = dom.window, calls = [], native = [];
  let snapshot = { session: null }, callback;
  w.orbit = { apolloLive: {
    onOpen(cb) { native.push('subscribe'); callback = cb; return () => native.push('unsubscribe'); },
    ready() { native.push('ready'); }, minimize() { native.push('minimize'); }, close() { native.push('close'); },
    getState: async () => ({ pinned: true }), setPinned: async pinned => { native.push(['pin', pinned]); return { pinned }; },
    setMode: async mode => { native.push(['mode', mode]); }, updateMeetingState: async () => ({ ok: true }),
  } };
  w.fetch = async (_, options) => { const request = JSON.parse(options.body); calls.push(request); return { ok: true, json: async () => ({ result: structuredClone(snapshot) }) }; };
  w.eval(read('modules/apollo-live-mode.js')); w.eval(read('modules/apollo-live-window.js'));
  return { w, calls, native, setState(s) { snapshot = s; }, open(data) { return callback(data); }, cleanup() { w.ApolloLiveWindow.destroy(); w.close(); } };
}

test('#8390 chat and notes stay separate across polling, with unread advice and a preserved draft', async () => {
  const h = setup(); try {
    const s = { session: { id: 'meeting1', status: 'transcribing', assistant: { enabled: true, messages: [],
      memory: { issues: [{ title: 'Release owner', summary: 'Dana owns the launch.', status: 'answered' }] } } },
      assistant: { available: true }, capabilities: { privateAssistant: true, tools: ['apollo_live_assistant_message'] } };
    h.setState(s); h.open({ sessionId: 'meeting1' }); await tick(); await tick();
    const d = h.w.document, lane = d.querySelector('.al-lane'), notes = d.querySelector('.al-notes-panel'), input = d.querySelector('.al-input');
    assert.doesNotMatch(lane.textContent, /Dana owns/);
    assert.match(notes.textContent, /Dana owns/); assert.equal(notes.hidden, true);
    input.value = 'My unsent question';
    d.getElementById('al-notes-tab').click();
    assert.equal(lane.hidden, true); assert.equal(notes.hidden, false); assert.equal(d.querySelector('.al-composer').hidden, true);
    s.session.assistant.messages.push({ id: 'advice', role: 'assistant', kind: 'suggestion', text: 'Ask Dana about the release risk.' });
    h.setState(s); await h.w.ApolloLiveWindow.refresh();
    assert.equal(notes.hidden, false); assert.match(d.getElementById('al-conversation-tab').textContent, /1/);
    assert.doesNotMatch(notes.textContent, /Ask Dana/);
    d.getElementById('al-notes-tab').focus();
    d.querySelector('.al-view-tabs').dispatchEvent(new h.w.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    assert.equal(lane.hidden, false); assert.equal(d.activeElement.id, 'al-conversation-tab');
    assert.equal(input.value, 'My unsent question'); assert.match(lane.textContent, /Ask Dana/);
    s.session.status = 'ended';
    s.session.assistant.messages.push({ id: 'meeting1:summary', role: 'assistant', text: 'Closing recap: Dana will ship.' });
    h.setState(s); await h.w.ApolloLiveWindow.refresh();
    assert.doesNotMatch(lane.textContent, /Closing recap/); assert.match(notes.textContent, /Closing recap/);
  } finally { h.cleanup(); }
});
test('standalone starts Live with an idle state and subscribes before native ready', async () => {
  const h = setup(); try {
    await tick(); await h.w.ApolloLiveWindow.refresh();
    assert.equal(h.w.ApolloLiveWindow.getMode(), 'live');
    assert.equal(h.w.document.querySelectorAll('.al-view-tabs [role=tab]').length, 2); assert.equal(h.w.document.querySelector('#al-conversation-tab').getAttribute('aria-selected'), 'true');
    assert.equal(h.w.document.querySelector('.apollo-live-body').hidden, false);
    assert.match(h.w.document.querySelector('.al-state').textContent, /No active meeting/);
    assert.equal(h.w.document.querySelector('.al-input').disabled, true);
    assert.ok(h.native.indexOf('subscribe') < h.native.indexOf('ready'));
    h.w.ApolloLiveWindow.selectMode('chat'); assert.equal(h.w.ApolloLiveWindow.getMode(), 'live');
    assert.equal(h.w.document.querySelector('[aria-pressed]').getAttribute('aria-pressed'), 'true');
    h.w.document.querySelector('[aria-pressed]').click(); await tick();
    assert.deepEqual(h.native.find(n => Array.isArray(n) && n[0] === 'pin'), ['pin', false]);
  } finally { h.cleanup(); }
});
test('native open reads the existing session, sends privately, and closing never stops it', async () => {
  const h = setup(); try {
    h.setState({ session: { id: 'meeting1', status: 'transcribing', assistant: { enabled: true, messages: [{ id: 'm', role: 'assistant', text: 'Existing private advice' }] } }, assistant: { available: true }, capabilities: { privateAssistant: true, tools: ['apollo_live_assistant_message', 'apollo_live_leave'] } });
    h.open({ sessionId: 'meeting1' }); await tick(); await tick();
    assert.match(h.w.document.querySelector('.al-lane').textContent, /Existing private advice/);
    const input = h.w.document.querySelector('.al-input'); input.value = 'Question'; input.dispatchEvent(new h.w.Event('input'));
    Array.from(h.w.document.querySelectorAll('button')).find(b => b.textContent === 'Send').click(); await tick(); await tick();
    assert.equal(h.calls.find(c => c.tool === 'apollo_live_assistant_message').args.sessionId, 'meeting1');
    h.w.document.getElementById('apollo-live-minimize').click(); h.w.document.getElementById('apollo-live-close').click(); await tick();
    assert.ok(h.native.includes('minimize')); assert.ok(h.native.includes('close'));
    assert.equal(h.calls.filter(c => c.tool === 'apollo_live_leave').length, 0);
    assert.equal(input.value, '');
  } finally { h.cleanup(); }
});
test('standalone resolves the shared Orbit theme before paint and follows changes', () => {
  const dom = new JSDOM(read('apollo-live.html'), { runScripts: 'outside-only', url: 'http://localhost/apollo-live.html' });
  try {
    dom.window.localStorage.setItem('orbit-theme', 'dark');
    dom.window.eval(dom.window.document.querySelector('script').textContent);
    assert.ok(dom.window.document.documentElement.classList.contains('dark'));
    dom.window.localStorage.setItem('orbit-theme', 'light');
    dom.window.dispatchEvent(new dom.window.StorageEvent('storage', { key: 'orbit-theme' }));
    assert.ok(dom.window.document.documentElement.classList.contains('light'));
    assert.equal(dom.window.document.querySelector('script[src*=dashboard]'), null);
  } finally { dom.window.close(); }
});
