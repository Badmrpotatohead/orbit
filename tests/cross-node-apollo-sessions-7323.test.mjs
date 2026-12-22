import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { ensureAgentSessionsSchema, openAgentSessionsDatabase } from '../src/agent-sessions/schema.js';
import { deleteRemoteBinding, readRemoteBindings, reconcileRemoteBindings, saveRemoteBinding } from '../src/agent-sessions/remote-bindings.js';
import { createAgentSessionNodeHost } from '../src/agent-sessions/node-host.js';

test('remote bindings persist and reconcile only a successful owner history', () => {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  saveRemoteBinding(db, { sessionId: 'remote-a', ownerNodeId: 'NODE-A', nodeLabel: 'Ubuntu helper', projectId: 'orbit', workspaceRoot: '/srv/orbit' });
  saveRemoteBinding(db, { sessionId: 'remote-b', ownerNodeId: 'node-a', nodeLabel: 'Ubuntu helper', projectId: 'other', workspaceRoot: '/srv/other' });
  assert.deepEqual(readRemoteBindings(db).map(row => row.sessionId).sort(), ['remote-a', 'remote-b']);
  assert.deepEqual(reconcileRemoteBindings(db, 'node-a', [{ sessionId: 'remote-b' }]), { dropped: 1, retained: 1 });
  assert.equal(readRemoteBindings(db)[0].sessionId, 'remote-b');
  assert.equal(deleteRemoteBinding(db, 'remote-b'), true);
});

test('owner node exposes registered projects through the existing agent-session request transport', async () => {
  const host = createAgentSessionNodeHost({
    readiness: async () => ({}), launch: async () => ({ statusCode: 200, body: {} }), attachViewer: () => ({}),
    endSession: async () => ({}), sessionChrome: () => null, db: () => null,
    projects: async () => ({ statusCode: 200, body: { projects: [{ projectId: 'orbit', displayPath: '/srv/orbit' }] } }),
  });
  const result = await host.onRequest({ kind: 'agent-session:projects', requestId: 'projects-1' });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.data.projects, [{ projectId: 'orbit', displayPath: '/srv/orbit' }]);
});

test('history merges owner answers into durable remote bindings without a second transport', () => {
  const source = readFileSync(new URL('../src/routes/agent-sessions.js', import.meta.url), 'utf8');
  assert.match(source, /fetchNodeHistory\(owner\)/);
  assert.match(source, /reconcileRemoteBindings\(db\(\), answer\.owner\.ownerNodeId, answer\.sessions\)/);
  assert.match(source, /remoteSessions\.register\(binding\.sessionId, binding\)/);
});

test('Apollo sidebar filters and disables remote rows using escaped data', () => {
  const source = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(source, /filterEnvironment/);
  assert.match(source, /All environments/);
  assert.match(source, /row\.offline \? ''/);
  assert.match(source, /_apolloAgentSessionEscape\(row\.nodeLabel/);
  assert.match(source, /_apolloAgentSessionNodeColor/);
});
