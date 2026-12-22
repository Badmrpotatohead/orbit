// ============================================================
// Orbit — Prompt #7063: one reply painted once, nameable rows, a header that folds
// ============================================================
// Four operator findings on a live Claude Agent Session, 2026-09-03. Three of them are
// renderer defects that pass visual inspection while being wrong, so each gets a
// fixture that fails if the fix is reverted:
//
//   1. One assistant reply was painted four times. The CLI emitted it once; Orbit's
//      conversation surface folded it in once per LIVE SOCKET, and a re-attach opened a
//      socket without closing its predecessor. Fixed at the socket (one viewer per
//      window) and again in the fold (a byte-identical replay of an event already
//      folded in is dropped). The second half is what survives a replaying re-attach.
//   2. A Session could be renamed only from the history list, never from the sidebar,
//      so every sidebar row read as its workspace path. One rename, one route, one
//      store — asserted here rather than two behaviours that drift.
//   3. The session chrome occupied the window before any conversation was visible. It
//      folds, it remembers, and the fold NEVER takes the disclosures with it: the agent
//      and vendor, the access level, and whether recording is on.
//
// Run: node scripts/run-electron-node-test.mjs --test-force-exit \
//        tests/agent-sessions-chrome-7063.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const dashboardCss = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');

function functionSource(name) {
  const declaration = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = declaration.exec(dashboardSource);
  assert.ok(match, `${name} must exist`);
  const start = match.index;
  const paramsStart = dashboardSource.indexOf('(', start);
  let paramsDepth = 0;
  let paramsEnd = -1;
  for (let i = paramsStart; i < dashboardSource.length; i += 1) {
    if (dashboardSource[i] === '(') paramsDepth += 1;
    if (dashboardSource[i] === ')' && --paramsDepth === 0) { paramsEnd = i; break; }
  }
  assert.ok(paramsEnd > paramsStart, `could not bound ${name} parameters`);
  let depth = 0;
  const bodyStart = dashboardSource.indexOf('{', paramsEnd);
  for (let i = bodyStart; i < dashboardSource.length; i += 1) {
    if (dashboardSource[i] === '{') depth += 1;
    if (dashboardSource[i] === '}' && --depth === 0) return dashboardSource.slice(start, i + 1);
  }
  assert.fail(`could not bound ${name}`);
}

function memoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
  };
}

const CHROME_ROWS = [
  { id: 'surface', label: 'Agent Session', value: 'Orbit' },
  { id: 'workspace', label: 'Live workspace', value: 'C:\\Sivants Projects\\Orbit' },
  { id: 'profile', label: 'Access', value: 'Full Access', tone: 'warn' },
  { id: 'configuration', label: 'Agent configuration', value: 'Your normal CLI configuration' },
  { id: 'cli', label: 'Agent', value: 'Claude Code 1.0.0' },
  { id: 'process', label: 'Process', value: 'running' },
  { id: 'transcript', label: 'Recording', value: 'On' },
  { id: 'billing', label: 'Billing', value: 'Your Claude subscription', tone: 'user' },
  { id: 'pipeline', label: 'Pipeline', value: 'Work done here is not Pipeline-verified', tone: 'muted' },
];

function chromeContext({ storage = memoryStorage(), state = {} } = {}) {
  const context = vm.createContext({
    localStorage: storage,
    JSON,
    Object,
    Array,
    Number,
    String,
    _apolloAgentSessionState: Object.assign({
      chrome: { surface: { title: 'Orbit', subtitle: 'Claude Code', badge: 'Your account', impersonationGuard: 'Orbit never asks for your password inside a chat.' }, rows: CHROME_ROWS },
      chromeCollapsed: null,
      chromeCollapsedRendered: null,
      sawOutput: false,
      conv: null,
      setup: null,
    }, state),
    _apolloAgentSessionApplyChrome() { context._applied = (context._applied || 0) + 1; },
    _mtProviderIconSrc: () => '',
  });
  const disclosureStart = dashboardSource.indexOf('const _APOLLO_AGENT_SESSION_DISCLOSURE_FALLBACK');
  const disclosureEnd = dashboardSource.indexOf(']);', disclosureStart) + 3;
  vm.runInContext(dashboardSource.slice(disclosureStart, disclosureEnd), context);
  for (const name of ['_apolloAgentSessionEscape',
    '_apolloAgentSessionChromeCollapsed', '_apolloAgentSessionToggleChrome',
    '_apolloAgentSessionSyncChromeFold', '_apolloAgentSessionProviderKey',
    '_apolloAgentSessionAgentOrb', '_apolloAgentSessionProviderIcon',
    '_apolloAgentSessionChromeHtml']) {
    vm.runInContext(functionSource(name), context);
  }
  return context;
}

// ── 1. One reply, one block ────────────────────────────────────────────────────

test('#7063 — a re-attach closes its predecessor rather than stacking viewers', () => {
  // The close itself is #7062's, shipped before this prompt landed, and is deliberately
  // NOT fixed a second time here. What this asserts is that it is still the ONE place a
  // socket is opened and that it still closes the predecessor first, because two live
  // sockets fold every frame into the same conversation twice — which is the same reply
  // painted twice, and the second viewer on a single window.
  const connect = functionSource('_apolloAgentSessionConnect');
  assert.match(connect, /const previous = _apolloAgentSessionState\.ws;/,
    'the previous socket must be taken and closed BEFORE another is opened');
  assert.match(connect, /previous\.close\(\)/, 'the predecessor must actually be closed');
  assert.match(connect, /previous\.onmessage = null/, 'a closing socket must stop delivering frames');
  assert.ok(connect.indexOf('previous.close()') < connect.indexOf('new WebSocket('),
    'the close must happen before the new socket is opened, not after');
  // #7063's own half: a close is asynchronous, so frames in flight during the handshake
  // would still land, and a superseded socket's own close must not tell the live view it
  // lost control.
  assert.match(connect, /_apolloAgentSessionState\.ws !== ws/,
    'frames arriving on a superseded socket must be ignored');
  const guards = connect.match(/_apolloAgentSessionState\.ws !== ws/g) || [];
  assert.equal(guards.length, 2, 'both onmessage and onclose must be guarded');
});

test('#7063 — the fold suppresses a replayed assistant event and nothing else', async () => {
  const g = { window: null };
  g.window = g;
  new Function(readFileSync(new URL('../src/modules/agent-session-conversation.js', import.meta.url), 'utf8'))
    .call(g);
  // The module installs itself on `globalThis` when run this way, so read it back
  // through the same helper the model's own fixtures use.
  const C = globalThis.OrbitAgentSessionConversation;
  assert.ok(C, 'the conversation module must install itself');

  const reply = {
    type: 'agent-event',
    kind: 'assistant',
    event: { message: { id: 'msg_01A', role: 'assistant' } },
    blocks: { text: ['The queue has four prompts waiting.'], toolUses: [], toolResults: [] },
  };
  const state = C.createConversation();
  C.reduceFrame(state, reply);
  C.reduceFrame(state, JSON.parse(JSON.stringify(reply)));
  C.reduceFrame(state, JSON.parse(JSON.stringify(reply)));
  const prose = state.items.filter(item => item.kind === C.ITEM_KINDS.PROSE);
  assert.equal(prose.length, 1, 'one assistant message renders exactly one block across a replaying re-attach');

  // The SAME words arriving inside a tool_result are the agent's INPUT, not a second
  // reply. A rule that collapsed those two would start deleting real content.
  C.reduceFrame(state, {
    type: 'agent-event',
    kind: 'assistant',
    event: { message: { id: 'msg_01B' } },
    blocks: { text: [], toolUses: [{ toolUseId: 'toolu_1', name: 'Bash', input: { command: 'orbit queue' } }], toolResults: [] },
  });
  C.reduceFrame(state, {
    type: 'agent-event',
    kind: 'user',
    event: { message: { id: 'msg_01A' } },
    blocks: { text: [], toolUses: [], toolResults: [{ toolUseId: 'toolu_1', isError: false, content: 'The queue has four prompts waiting.' }] },
  });
  const tools = state.items.filter(item => item.kind === C.ITEM_KINDS.TOOL);
  assert.equal(tools.length, 1, 'the tool call is one card');
  assert.equal(tools[0].result.content, 'The queue has four prompts waiting.',
    'the tool result is kept in full even though a reply said the same words');

  // Two events genuinely sharing one message id — prose then a tool_use, which is the
  // ordinary split shape — are two events, and both are kept.
  const split = C.createConversation();
  C.reduceFrame(split, { type: 'agent-event', kind: 'assistant', event: { message: { id: 'msg_02' } }, blocks: { text: ['Looking.'], toolUses: [], toolResults: [] } });
  C.reduceFrame(split, { type: 'agent-event', kind: 'assistant', event: { message: { id: 'msg_02' } }, blocks: { text: [], toolUses: [{ toolUseId: 'toolu_2', name: 'Read', input: {} }], toolResults: [] } });
  assert.equal(split.items.filter(item => item.kind === C.ITEM_KINDS.PROSE).length, 1);
  assert.equal(split.items.filter(item => item.kind === C.ITEM_KINDS.TOOL).length, 1);

  // No id of its own means nothing is suppressed. Inventing an identity here would
  // silently delete output.
  const anonymous = C.createConversation();
  const bare = { type: 'agent-event', kind: 'assistant', event: {}, blocks: { text: ['hello'], toolUses: [], toolResults: [] } };
  C.reduceFrame(anonymous, bare);
  C.reduceFrame(anonymous, bare);
  assert.equal(anonymous.items.filter(item => item.kind === C.ITEM_KINDS.PROSE).length, 2);
  assert.equal(C.assistantReplayKey(bare), null);
});

// ── 2. Rename from the sidebar ────────────────────────────────────────────────


test('#7063 — a live session row reads its stored title, not its workspace path', () => {
  const context = vm.createContext({
    Object,
    _apolloAgentSessionState: {
      history: [{ sessionId: 'sess-1', title: '  Queue triage  ' }, { sessionId: 'sess-2', title: '' }],
    },
  });
  vm.runInContext(functionSource('_apolloAgentSessionStoredTitles'), context);
  const titles = vm.runInContext('_apolloAgentSessionStoredTitles()', context);
  assert.equal(titles['sess-1'], 'Queue triage');
  assert.equal(titles['sess-2'], undefined, 'an empty stored title is not a title');

  const rows = functionSource('_apolloAgentSessionUnifiedRows');
  assert.match(rows, /explicitTitle: titles\[session\.sessionId\] \|\| session\.title/,
    'the live row must prefer the stored title over the derived fallback');
  // The title is encrypted at rest and the sidebar must not make a second plaintext
  // copy of it anywhere — it reads the history payload the route already returned.
  const stored = functionSource('_apolloAgentSessionStoredTitles');
  assert.ok(!/localStorage|sessionStorage|indexedDB/.test(stored),
    'the sidebar must not persist a plaintext copy of a transcript title');
});

// ── 3. The header folds, and keeps its disclosures ────────────────────────────

test('#7214 — every Session starts collapsed and the fold is not persisted', () => {
  const storage = memoryStorage();
  const context = chromeContext({ storage });
  assert.equal(vm.runInContext('_apolloAgentSessionChromeCollapsed()', context), true,
    'a new Session opens collapsed');

  vm.runInContext('_apolloAgentSessionToggleChrome()', context);
  assert.equal(vm.runInContext('_apolloAgentSessionChromeCollapsed()', context), false);
  assert.equal(storage.getItem('orbit.agentSession.chromeCollapsed'), null,
    'the fold choice must not be persisted');

  // A fresh Session gets the collapsed default regardless of the previous viewer's
  // in-memory choice, and stale storage has no effect.
  storage.setItem('orbit.agentSession.chromeCollapsed', '0');
  const nextSession = chromeContext({ storage, state: { sawOutput: true } });
  assert.equal(vm.runInContext('_apolloAgentSessionChromeCollapsed()', nextSession), true,
    'a fresh Session never inherits a prior fold choice');
});

test('#7214 — the collapsed header keeps disclosures and places account with the pills', () => {
  const storage = memoryStorage();
  const context = chromeContext({ storage, state: { chromeCollapsed: true } });
  const html = vm.runInContext('_apolloAgentSessionChromeHtml()', context);
  assert.ok(html.includes('is-collapsed'), 'the collapsed header must render collapsed');
  assert.ok(html.includes('Claude Code 1.0.0'), 'the agent must stay visible');
  assert.ok(html.includes('Your Claude subscription'), 'whose account and plan this spends must stay visible');
  assert.ok(html.includes('Full Access'), 'the access level must stay visible');
  assert.ok(html.includes('Recording on'), 'whether recording is on must stay visible');
  assert.match(html, /apollo-as-pill-row[\s\S]*apollo-as-chip-user[\s\S]*Your account/,
    'the account badge belongs after the recording pill');
  assert.ok(!html.includes('apollo-as-badge'), 'the account badge must leave the header cluster');
  assert.ok(html.includes('Show details'), 'the collapsed control must say Show details');
  assert.ok(html.includes('Orbit never asks for your password inside a chat.'),
    'the impersonation guard is a disclosure and folds with nothing');
  // What is allowed to fold away.
  assert.ok(!html.includes('Work done here is not Pipeline-verified'));
  assert.ok(!html.includes('Your normal CLI configuration'));

  const off = chromeContext({ storage });
  off._apolloAgentSessionState.chrome = {
    surface: { title: 'Orbit', subtitle: 'Claude Code', badge: 'Your account', impersonationGuard: 'guard' },
    rows: CHROME_ROWS.map(row => (row.id === 'transcript' ? { ...row, value: 'Off' } : row)),
  };
  const offHtml = vm.runInContext('_apolloAgentSessionChromeHtml()', off);
  assert.ok(offHtml.includes('Recording off'),
    'recording OFF is a disclosure too — the collapsed header must say which it is');

  const expanded = chromeContext({ storage: memoryStorage(), state: { chromeCollapsed: false } });
  const expandedHtml = vm.runInContext('_apolloAgentSessionChromeHtml()', expanded);
  assert.ok(expandedHtml.includes('Work done here is not Pipeline-verified'),
    'the expanded header still shows everything it always did');
  assert.ok(expandedHtml.includes('apollo-as-chrome-fold'), 'the fold control is always reachable');
});

test('#7063 — the fold control and the sidebar rename field are styled', () => {
  assert.ok(dashboardCss.includes('.apollo-as-chrome-fold'), 'the fold control needs styling');
  assert.ok(dashboardCss.includes('.apollo-as-row-rename-input'), 'the sidebar rename field needs styling');
});
