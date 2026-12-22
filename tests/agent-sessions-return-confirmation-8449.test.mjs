import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const routes = readFileSync(new URL('../src/routes/agent-sessions.js', import.meta.url), 'utf8');
const runtime = readFileSync(new URL('../src/agent-sessions/session-runtime.js', import.meta.url), 'utf8');

function functionSource(name) {
  const declaration = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = declaration.exec(dashboard);
  assert.ok(match, `${name} must exist`);
  const paramsStart = dashboard.indexOf('(', match.index);
  let paramsDepth = 0;
  let paramsEnd = -1;
  for (let i = paramsStart; i < dashboard.length; i += 1) {
    if (dashboard[i] === '(') paramsDepth += 1;
    if (dashboard[i] === ')' && --paramsDepth === 0) { paramsEnd = i; break; }
  }
  let depth = 0;
  const bodyStart = dashboard.indexOf('{', paramsEnd);
  for (let i = bodyStart; i < dashboard.length; i += 1) {
    if (dashboard[i] === '{') depth += 1;
    if (dashboard[i] === '}' && --depth === 0) return dashboard.slice(match.index, i + 1);
  }
  assert.fail(`could not bound ${name}`);
}

function makeResponse(body, ok = true) {
  return { ok, async json() { return body; } };
}

test('return row action shows Full Access consent without posting or minting a receipt', async () => {
  const calls = [];
  const state = {};
  const rendered = { count: 0 };
  const context = vm.createContext({
    _apolloAgentSessionState: state,
    _apolloCloseConvoMenu() {},
    _apolloAgentSessionOpenReturn() {},
    _apolloAgentSessionRenderMemoryReturnConfirmation() { rendered.count += 1; },
    _APOLLO_AGENT_SESSION_DISCLOSURE_FALLBACK: ['fallback disclosure'],
    encodeURIComponent,
    async fetch(url, options = {}) {
      calls.push({ url, options });
      if (url.startsWith('/api/agent-sessions/history/')) {
        return makeResponse({ session: {
          workspacePath: 'C:/Projects/Fixture', projectId: 'fixture',
          agentId: 'claude-code', agentLabel: 'Claude Code',
        } });
      }
      if (url.startsWith('/api/agent-sessions/setup?')) {
        return makeResponse({ access: { disclosures: ['Disclosure shown before consent'] } });
      }
      throw new Error(`Unexpected request: ${url}`);
    },
    showToast(message) { throw new Error(`Unexpected toast: ${message}`); },
  });
  vm.runInContext(functionSource('_apolloRowActionReturn'), context);

  await context._apolloRowActionReturn({ id: 'source-session', return: { canReturnWithAgentMemory: true } });

  assert.equal(calls.length, 2, 'only detail and consent-copy GETs are sent before confirmation');
  assert.ok(calls.every(({ options }) => !options.method || options.method === 'GET'));
  assert.equal(rendered.count, 1);
  assert.equal(state.pendingMemoryReturn.rowId, 'source-session');
  assert.deepEqual(Array.from(state.pendingMemoryReturn.disclosures), ['Disclosure shown before consent']);
  assert.equal(calls.some(({ url }) => url === '/api/agent-sessions'), false);
  assert.equal(JSON.stringify(state).includes('confirmationReceiptId'), false);
});

test('return consent renders the session identity and every disclosure line in the modal', () => {
  const state = { pendingMemoryReturn: {
    session: {
      workspacePath: 'C:/Projects/<Fixture>', projectId: 'fixture',
      agentId: 'claude-code', agentLabel: 'Claude Code & tools',
    },
    disclosures: ['First warning', 'Second warning'],
    rowId: 'source-session',
  } };
  const host = { innerHTML: '' };
  const context = vm.createContext({
    _apolloAgentSessionState: state,
    _apolloAgentSessionModalHost: () => host,
    _apolloAgentSessionEscape(value) {
      return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    },
  });
  vm.runInContext(functionSource('_apolloAgentSessionRenderMemoryReturnConfirmation'), context);
  context._apolloAgentSessionRenderMemoryReturnConfirmation();
  assert.match(host.innerHTML, /role="dialog"/);
  assert.match(host.innerHTML, /<h2>Project<\/h2>[\s\S]*fixture/);
  assert.match(host.innerHTML, /C:\/Projects\/&lt;Fixture&gt;/);
  assert.match(host.innerHTML, /Claude Code &amp; tools/);
  assert.match(host.innerHTML, /First warning[\s\S]*Second warning/);
  assert.match(host.innerHTML, /Cancel/);
  assert.match(host.innerHTML, /Agree and return/);
});

test('only explicit return confirmation posts a receipt; cancel clears pending work', async () => {
  const posted = [];
  const state = { pendingMemoryReturn: {
    rowId: 'source-session',
    session: {
      workspacePath: 'C:/Projects/Fixture', projectId: 'fixture',
      agentId: 'claude-code', agentLabel: 'Claude Code',
    },
    disclosures: ['shown'],
  } };
  const host = { removed: false, remove() { this.removed = true; } };
  const context = vm.createContext({
    _apolloAgentSessionState: state,
    document: { getElementById: id => id === 'apollo-as-modal-host' ? host : null },
    crypto: { randomUUID: () => 'confirmed-by-human' },
    async fetch(url, options) {
      posted.push({ url, options });
      return makeResponse({ ok: true, sessionId: 'returned-session' });
    },
    _apolloAgentSessionOpenExisting(sessionId) { context.openedSessionId = sessionId; },
    showToast(message) { throw new Error(`Unexpected toast: ${message}`); },
  });
  vm.runInContext(functionSource('_apolloAgentSessionConfirmMemoryReturn'), context);
  vm.runInContext(functionSource('_apolloAgentSessionCloseSetup'), context);

  context._apolloAgentSessionCloseSetup();
  assert.equal(state.pendingMemoryReturn, null);
  assert.equal(host.removed, true);
  assert.equal(posted.length, 0, 'cancel sends no launch request');
  await context._apolloAgentSessionConfirmMemoryReturn();
  assert.equal(posted.length, 0, 'a stale confirm action after cancel remains inert');

  state.pendingMemoryReturn = {
    rowId: 'source-session',
    session: {
      workspacePath: 'C:/Projects/Fixture', projectId: 'fixture',
      agentId: 'claude-code', agentLabel: 'Claude Code',
    },
    disclosures: ['shown'],
  };
  await context._apolloAgentSessionConfirmMemoryReturn();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].url, '/api/agent-sessions');
  const body = JSON.parse(posted[0].options.body);
  assert.equal(body.returnFromSessionId, 'source-session');
  assert.equal(body.confirmationReceiptId, 'apollo-explicit-full-access-confirmed-by-human');
  assert.equal(context.openedSessionId, 'returned-session');
});

test('server forwards return identity and explicit receipt through the runtime confirmation gate', () => {
  const handlerStart = routes.indexOf('const agentSessionLaunchHandler = async');
  const handlerEnd = routes.indexOf('\n  _agentSessionLaunchHandler = agentSessionLaunchHandler;', handlerStart);
  const handler = routes.slice(handlerStart, handlerEnd);
  const launchStart = handler.indexOf('const started = startAgentSession(db(), {');
  assert.ok(launchStart >= 0, 'return route must call startAgentSession');
  const launchEnd = handler.indexOf('\n      });', launchStart);
  const launchCall = handler.slice(launchStart, launchEnd);
  assert.match(handler.slice(0, launchStart), /returnFromSessionId/);
  assert.match(launchCall, /confirmationReceiptId:\s*body\.confirmationReceiptId/);
  assert.match(runtime, /if \(!confirmationReceiptId\)[\s\S]{0,240}reason: 'confirmation-required'/);
  assert.ok(launchCall.indexOf('confirmationReceiptId: body.confirmationReceiptId') > -1,
    'the confirmed return receipt must reach the runtime call after the route resolves its return memory');
});
