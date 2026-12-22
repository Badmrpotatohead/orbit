import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createPluginBridge } from '../src/modules/plugin-bridge.js';
const { JSDOM } = createRequire(import.meta.url)('jsdom');
const wait = () => new Promise(r => setTimeout(r, 25));
const html = readFileSync(new URL('../defaults/plugins/orbit-apollo-live/panel.html', import.meta.url), 'utf8');
const script = readFileSync(new URL('../defaults/plugins/orbit-apollo-live/panel.js', import.meta.url), 'utf8');
const draft = { id: 'd1', sessionId: 's1', intent: 'outward', summary: 'Reviewed work', target: 'orbit', body: 'Work', status: 'approved_for_rehearsal', revision: 1, digest: 'digest', executable: false, needsApproval: true };
const state = () => ({ mode: 'shadow', configured: { baseUrl: 'https://vexa.test', hasApiKey: true }, assistant: { available: true }, capabilities: { privateAssistant: true, tools: ['apollo_live_assistant_message','apollo_live_assistant_suggestions'] }, session: { id: 's1', status: 'transcribing', segments: [], drafts: [draft], assistant: { enabled: true, suggestionsEnabled: true, messages: [] } } });
async function panel(url, parent) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
  if (parent) Object.defineProperty(dom.window, 'parent', { value: parent });
  dom.window.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: state() }) });
  dom.window.eval(script); await wait();
  return { dom, close() { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); } };
}
test('only registered Apollo Live panel can ask status or open the native companion', async () => {
  const calls = [], replies = [];
  const bridge = createPluginBridge({ openApolloLive: payload => { calls.push(payload); return { opened: true }; } });
  const source = { postMessage: response => replies.push(response) }, other = { postMessage: response => replies.push(response) };
  bridge.registerPanel('orbit-apollo-live', source); bridge.registerPanel('other', other);
  await bridge.handleMessage({ source: {}, data: { type: 'plugin:openApolloLive', requestId: 'unknown', sessionId: 's1' } });
  assert.equal(replies.length, 0);
  await bridge.handleMessage({ source: other, data: { type: 'plugin:apolloLiveStatus', requestId: 'other' } });
  assert.match(replies.at(-1).error, /first-party/);
  await bridge.handleMessage({ source: other, data: { type: 'plugin:openApolloLive', requestId: 'other-open', sessionId: 's1' } });
  assert.equal(calls.length, 0);
  await bridge.handleMessage({ source, data: { type: 'plugin:apolloLiveStatus', requestId: 'status' } });
  assert.deepEqual(replies.at(-1).result, { available: true });
  await bridge.handleMessage({ source, data: { type: 'plugin:openApolloLive', requestId: 'open', sessionId: 's1', privateText: 'omit' } });
  assert.deepEqual(calls, [{ sessionId: 's1' }]);
});
test('review links select only exact fresh meeting and draft including approved filter', async () => {
  for (const query of ['reviewSession=other&reviewDraft=d1', 'reviewSession=s1&reviewDraft=other', 'reviewSession=../bad&reviewDraft=d1']) {
    const p = await panel('http://localhost/?' + query);
    try { assert.equal(p.dom.window.document.getElementById('view-review').hidden, true); assert.match(p.dom.window.document.getElementById('notice').textContent, /unavailable/); } finally { p.close(); }
  }
  const p = await panel('http://localhost/?reviewSession=s1&reviewDraft=d1');
  try {
    const doc = p.dom.window.document;
    assert.equal(doc.getElementById('view-review').hidden, false);
    assert.equal(doc.querySelector('[data-draft-filter="approved_for_rehearsal"]').getAttribute('aria-pressed'), 'true');
    assert.equal(doc.activeElement.textContent, 'Edit');
  } finally { p.close(); }
});
test('Open in Apollo handshake rejects wrong origin/source/request and opens exact session', async () => {
  const requests = [], parent = { postMessage: payload => requests.push(payload) };
  const p = await panel('http://localhost/', parent);
  try {
    const status = requests.find(r => r.type === 'plugin:apolloLiveStatus'), w = p.dom.window;
    const respond = (source, origin, requestId) => w.dispatchEvent(new w.MessageEvent('message', { source, origin, data: { type: 'plugin:response', requestId, result: { available: true } } }));
    respond({}, 'http://localhost', status.requestId); respond(parent, 'http://evil.test', status.requestId); respond(parent, 'http://localhost', 'wrong'); await wait();
    assert.equal(w.document.getElementById('open-apollo-live').hidden, true);
    respond(parent, 'http://localhost', status.requestId); await wait();
    const button = w.document.getElementById('open-apollo-live'); assert.equal(button.hidden, false); button.click();
    const open = requests.find(r => r.type === 'plugin:openApolloLive'); assert.equal(open.sessionId, 's1');
    w.dispatchEvent(new w.MessageEvent('message', { source: parent, origin: 'http://localhost', data: { type: 'plugin:response', requestId: open.requestId, result: { opened: true } } })); await wait();
  } finally { p.close(); }
});
