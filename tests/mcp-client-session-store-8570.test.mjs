import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createMcpClientSessionStore,
  MCP_CLIENT_SESSION_MAX_ENTRIES,
  MCP_CLIENT_SESSION_TTL_MS,
} from '../src/mcp-client-session-store.js';

mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/client-session-store-8570-'));
let n = 0;
const freshPath = () => join(root, `store-${n++}.json`);

test('details survive a new store reading the same file (a restart)', () => {
  const path = freshPath();
  const first = createMcpClientSessionStore({ path });
  first.remember('s1', { clientInfo: { name: 'claude-code', version: '2.1' }, capabilities: { elicitation: { form: { x: 1 } }, roots: {} } });
  first.flush();
  const second = createMcpClientSessionStore({ path });
  assert.deepEqual(second.recall('s1'), {
    clientInfo: { name: 'claude-code', version: '2.1' },
    clientCapabilities: { elicitation: { form: {} } },
  });
  assert.equal(second.recall('unknown'), null);
});

test('a client without elicitation is restored as unable to show forms', () => {
  const path = freshPath();
  const store = createMcpClientSessionStore({ path });
  store.remember('s2', { clientInfo: { name: 'codex' }, capabilities: {} });
  store.flush();
  assert.deepEqual(createMcpClientSessionStore({ path }).recall('s2'), { clientInfo: { name: 'codex' }, clientCapabilities: {} });
});

test('only the name, version and elicitation modes are written; nothing else', () => {
  const path = freshPath();
  const store = createMcpClientSessionStore({ path });
  store.remember('s3', { clientInfo: { name: 'claude-code', version: '1', secret: 'x' }, capabilities: { elicitation: {}, sampling: { a: 1 } } });
  store.flush();
  const raw = readFileSync(path, 'utf8');
  assert.equal(raw.includes('secret'), false);
  assert.equal(raw.includes('sampling'), false);
  assert.equal(raw.includes('isInternal'), false);
});

test('old entries expire and the table is capped, oldest first', () => {
  let clock = 1_000_000;
  const path = freshPath();
  const store = createMcpClientSessionStore({ path, now: () => clock });
  store.remember('old', { clientInfo: { name: 'claude-code' }, capabilities: { elicitation: {} } });
  clock += MCP_CLIENT_SESSION_TTL_MS + 1;
  assert.equal(store.recall('old'), null, 'expired entries are not restored');
  for (let i = 0; i < MCP_CLIENT_SESSION_MAX_ENTRIES + 5; i++) store.remember(`s${i}`, { clientInfo: { name: 'c' } });
  store.flush();
  const saved = JSON.parse(readFileSync(path, 'utf8')).sessions;
  assert.equal(Object.keys(saved).length, MCP_CLIENT_SESSION_MAX_ENTRIES);
  assert.equal(saved.s0, undefined);
  assert.ok(saved[`s${MCP_CLIENT_SESSION_MAX_ENTRIES + 4}`]);
});

test('an unreadable file starts empty instead of failing', () => {
  const path = freshPath();
  writeFileSync(path, '{not json');
  const logs = [];
  const store = createMcpClientSessionStore({ path, log: line => logs.push(line) });
  assert.equal(store.recall('s1'), null);
  assert.match(logs[0], /unreadable/);
  store.remember('s1', { clientInfo: { name: 'claude-code' } });
  store.flush();
  assert.ok(JSON.parse(readFileSync(path, 'utf8')).sessions.s1);
});
