import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { parse } from 'acorn';

const source = fs.readFileSync(new URL('../src/modules/apollo-live-host.js', import.meta.url), 'utf8');
const context = vm.createContext({});
vm.runInContext(source, context);
const create = context.ApolloLiveHostFactory.create;
const state = () => ({ session: { id: 'meeting-a', status: 'transcribing', assistant: { enabled: true } } });
const event = (extra = {}) => ({ pluginId: 'orbit-apollo-live', sessionId: 'meeting-a', status: 'transcribing', requestOpen: true, ...extra });

test('consented event opens once without focus', async () => {
  const calls = [];
  const host = create({ bridge: { open: payload => { calls.push({ ...payload }); return { ok: true }; } }, readStatus: async () => state() });
  await host.onState(event({ requestOpen: false }));
  await host.onState(event({ pluginId: 'other-plugin' }));
  assert.equal(calls.length, 0);
  await host.onState(event()); await host.onState(event());
  assert.deepEqual(calls, [{ sessionId: 'meeting-a', focus: false }]);
  await host.open({ sessionId: 'meeting-a', focus: true });
  assert.equal(calls[1].focus, true);
});

test('late auto-open is invalidated by clear, while normal lifecycle progress still opens', async () => {
  for (const status of ['cleared', 'waiting_for_transcript']) {
    let resolve; const opened = [];
    const host = create({ bridge: { open: p => opened.push(p) }, readStatus: () => new Promise(r => { resolve = r; }) });
    const pending = host.onState(event({ status: 'joining' }));
    await host.onState(event({ status, requestOpen: false }));
    resolve(state()); await pending;
    assert.equal(opened.length, status === 'cleared' ? 0 : 1);
  }
});

test('stale meeting and terminal state cannot auto-open; readonly history can be opened manually', async () => {
  let snapshot = state(); const opened = [];
  const host = create({ bridge: { open: p => opened.push(p) }, readStatus: async () => snapshot });
  snapshot.session.id = 'meeting-b';
  await assert.rejects(host.open({ sessionId: 'meeting-a' }), /no longer/);
  snapshot = state(); snapshot.session.status = 'stopped'; snapshot.session.assistant.enabled = false;
  await host.onState(event()); assert.equal(opened.length, 0);
  await host.open({ sessionId: 'meeting-a' }); assert.equal(opened.length, 1);
});

test('Apollo renderer does not duplicate dashboard handling and review forwards only exact identifiers', async () => {
  let reviewCallback; const opened = [], reviews = [];
  const bridge = { open: p => opened.push(p), onReview: cb => { reviewCallback = cb; return () => { reviewCallback = null; }; } };
  const host = create({ bridge, readStatus: async () => state(), openReview: p => reviews.push({ ...p }) });
  reviewCallback({ sessionId: 'meeting-a', draftId: '../../bad', text: 'not forwarded' });
  reviewCallback({ sessionId: 'meeting-a', draftId: 'draft-1', text: 'not forwarded' });
  assert.deepEqual(reviews, [{ sessionId: 'meeting-a', draftId: 'draft-1' }]);
  const child = create({ bridge, readStatus: async () => state(), isApollo: true });
  await child.onState(event()); assert.equal(opened.length, 0);
  host.destroy(); assert.equal(reviewCallback, null);
});

test('native refusal is shown and unavailable hosts never request a browser popup', async () => {
  const errors = [];
  const host = create({ bridge: { open: () => ({ ok: false, error: 'Workspace denied' }) }, readStatus: async () => state(), notify: e => errors.push(e) });
  await host.onState(event()); assert.deepEqual(errors, ['Workspace denied']);
  const absent = create({ readStatus: () => { throw new Error('must not read'); } });
  await absent.onState(event());
  await assert.rejects(absent.open({ sessionId: 'meeting-a' }), /unavailable/);
});

test('dashboard integration parses and the Apollo window launches standalone Live', () => {
  const html = fs.readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
    if (/\bsrc\s*=|application\/ld\+json/.test(match[1]) || !match[2].trim()) continue;
    parse(match[2], { ecmaVersion: 'latest', sourceType: /type=["']module/.test(match[1]) ? 'module' : 'script', allowReturnOutsideFunction: true });
  }
  const start = html.indexOf('async function initApolloAI()');
  assert.ok(start >= 0);
  assert.doesNotMatch(html, /ApolloLiveMode\?\.mount/);
  assert.doesNotMatch(html, /addEventListener\('apollo-live:mode-changed'/);
  assert.ok(html.indexOf('liveButton.onclick = apolloOpenLiveWindow', start) < html.indexOf("send?.('apollo:renderer-ready')", start));
  assert.ok(html.indexOf('entryButton.onclick = apolloOpenLiveWindow', start) < html.indexOf("send?.('apollo:renderer-ready')", start));
  assert.match(html, /_sseRouter\.on\('apollo:live-state'/);
  assert.match(html, /url\.searchParams\.set\('reviewSession', review\.sessionId\)/);
});

function dashboardDeclaration(name) {
  const html = fs.readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
    if (/\bsrc\s*=|application\/ld\+json/.test(match[1]) || !match[2].includes(name)) continue;
    const tree = parse(match[2], { ecmaVersion: 'latest', sourceType: 'script' });
    const node = tree.body.find(n => n.id?.name === name);
    if (node) return match[2].slice(node.start, node.end);
  }
  throw new Error('Declaration missing: ' + name);
}

test('the Apollo window renders only the Live entry and both launchers open Live', async () => {
  const elements = {}, sent = [];
  const element = (tag) => ({ tag, children: [], attributes: {}, append(...nodes) { this.children.push(...nodes); },
    setAttribute(name, value) { this.attributes[name] = value; } });
  const body = { set innerHTML(value) { this.html = value; elements['apollo-titlebar-bar'] = element('div'); elements['apollo-live-entry'] = element('div'); }, get innerHTML() { return this.html; } };
  const ctx = vm.createContext({
    document: { body, createElement: element, getElementById: id => elements[id] || null },
    window: { orbit: { send: channel => sent.push(channel) } },
    apolloOpenLiveWindow: function openLive() {}, _apolloInstallTitlebarTips() {},
  });
  vm.runInContext(dashboardDeclaration('initApolloAI'), ctx);
  await ctx.initApolloAI();
  assert.doesNotMatch(body.html, /apollo-input|apollo-messages|apollo-sidebar|apollo-send-btn/);
  const titlebarButton = elements['apollo-titlebar-bar'].children[0].children[0];
  const entryButton = elements['apollo-live-entry'].children[0];
  assert.equal(titlebarButton.onclick, ctx.apolloOpenLiveWindow);
  assert.equal(entryButton.onclick, ctx.apolloOpenLiveWindow);
  assert.equal(entryButton.textContent, 'Open Apollo Live');
  assert.deepEqual(sent, ['apollo:renderer-ready']);
});

test('ordinary Apollo chat code is gone while the Live launcher remains', () => {
  const html = fs.readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  for (const removed of ['function apolloSend(', 'class ApolloVoiceSession', 'function _apolloVoiceSpeak(', 'function apolloRenderMessages(', 'function apolloStreamChat(']) {
    assert.equal(html.includes(removed), false, removed + ' must be removed with the desktop chat');
  }
  assert.match(dashboardDeclaration('apolloOpenLiveWindow'), /apollo_live_status/);
});


test('regular Apollo Live launcher reads only on click and passes the current session to validated host', async () => {
  const calls = [], opened = [], errors = [];
  let snapshot = state();
  const ctx = vm.createContext({ window: { orbit: { apolloLive: { open() {} } }, ApolloLiveHost: { open: async p => opened.push({ ...p }) } },
    AbortSignal, fetch: async (_url, options) => { calls.push(JSON.parse(options.body)); return { ok: true, json: async () => ({ result: snapshot }) }; },
    showToast: message => errors.push(message) });
  vm.runInContext(dashboardDeclaration('apolloOpenLiveWindow'), ctx);
  assert.equal(calls.length, 0);
  await ctx.apolloOpenLiveWindow();
  assert.deepEqual(opened, [{ sessionId: 'meeting-a', focus: true }]);
  assert.deepEqual(calls, [{ tool: 'apollo_live_status', args: {} }]);
  snapshot = { session: null };
  await ctx.apolloOpenLiveWindow();
  assert.equal(opened.length, 1); assert.match(errors[0], /Join a meeting/);
  snapshot = state(); ctx.window.ApolloLiveHost.open = async () => { throw new Error('This meeting is no longer available'); };
  await ctx.apolloOpenLiveWindow(); assert.match(errors[1], /no longer/);
});
