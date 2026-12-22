import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

import Database from 'better-sqlite3';

import { NodeNoteStore } from '../src/node-notes.js';

const LOCAL = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = 'account-one';
const source = await readFile(new URL('../src/mcp-server.js', import.meta.url), 'utf8');

function extractFunction(text, name) {
  const start = text.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} missing`);
  let depth = 0;
  for (let i = text.indexOf('{', start); i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') { depth -= 1; if (depth === 0) return text.slice(start, i + 1); }
  }
  throw new Error(`${name} unterminated`);
}

function harness(hintFor) {
  const context = {
    NOTE_INBOX_SELF_REPORTING_TOOLS: new Set(['orbit_note_list', 'orbit_note_ack', 'orbit_note_send', 'orbit_agent_identify']),
    noteAgentByTransportSession: new Map([['transport-1', 'agent-a']]),
    getAgentInboxHint: hintFor,
    Array,
  };
  vm.createContext(context);
  vm.runInContext(extractFunction(source, 'appendNoteInboxHint'), context);
  return (name, args, options, result) => context.appendNoteInboxHint(name, args, options, result);
}

test('unreadCount is per agent and matches the unread summary', () => {
  const db = new Database(':memory:');
  const store = new NodeNoteStore(db);
  const a = store.registerAgent({ nodeId: LOCAL, agentKind: 'claude' });
  const b = store.registerAgent({ nodeId: LOCAL, agentKind: 'codex' });
  store.createOutgoing({ note_type: 'note', body: 'one' }, {
    fromNodeId: LOCAL, fromAgentId: a.agentId, accountId: ACCOUNT, targetAddresses: [`${LOCAL}/${b.agentId}`],
  });
  assert.equal(store.unreadCount(LOCAL, { agentId: b.agentId }), 1);
  assert.equal(store.unreadCount(LOCAL, { agentId: a.agentId }), 0);
  assert.equal(store.unreadCount(LOCAL, { agentId: b.agentId }), store.unreadSummary(LOCAL, { agentId: b.agentId }).unreadNotes);
  db.close();
});

test('an identified agent sees its unread count appended to any Orbit tool reply', () => {
  const calls = [];
  const append = harness((agentId) => { calls.push(agentId); return { unreadNotes: 2, text: '[orbit notes] You have 2 unread notes.' }; });
  const result = append('orbit_status', {}, { mcpSessionId: 'transport-1' }, { content: [{ type: 'text', text: '{}' }] });
  assert.equal(result.content.length, 2);
  assert.match(result.content[1].text, /\[orbit notes\] You have 2 unread notes/);
  assert.deepEqual(calls, ['agent-a']);
  // An explicit as_agent wins over the transport mapping (reconnects).
  append('orbit_git_status', { as_agent: 'agent-b' }, { mcpSessionId: 'other' }, { content: [] });
  assert.deepEqual(calls, ['agent-a', 'agent-b']);
});

test('no hint for unidentified clients, note tools, empty inboxes, or odd results', () => {
  const append = harness((agentId) => (agentId === 'agent-a' ? { unreadNotes: 1, text: 'hint' } : null));
  const base = { content: [{ type: 'text', text: 'x' }] };
  assert.equal(append('orbit_status', {}, { mcpSessionId: 'unknown' }, base), base);
  assert.equal(append('orbit_status', {}, { mcpSessionId: 'local' }, base), base);
  assert.equal(append('orbit_note_list', {}, { mcpSessionId: 'transport-1' }, base), base);
  assert.equal(append('orbit_status', { as_agent: 'agent-z' }, {}, base), base);
  assert.equal(append('orbit_status', {}, { mcpSessionId: 'transport-1' }, null), null);
  const throwing = harness(() => { throw new Error('db busy'); });
  assert.equal(throwing('orbit_status', {}, { mcpSessionId: 'transport-1' }, base), base, 'fail-open');
});

test('every tool reply passes through the hint before provenance framing', () => {
  assert.match(source, /const unframed = appendNoteInboxHint\(name, args, options, await executeMcpToolUnframed\(name, args, options, originContext\)\);/);
});
