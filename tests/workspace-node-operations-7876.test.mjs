import assert from 'node:assert/strict';
import { test } from 'node:test';
import jwt from 'jsonwebtoken';
import express from 'express';
import { ProjectOperationJournalV1 } from '../src/project-operation-routing.js';

import {
  createLocalWorkspaceDispatcher,
  createWorkspaceDelegationVerifier,
  createWorkspaceMcpDispatcher,
  mountWorkspaceNodeRoutes,
  validateWorkspaceOperation,
  verifyWorkspaceRegistration,
} from '../src/routes/workspace-node-operations.js';

const local = '11111111-1111-4111-8111-111111111111';
const remote = '22222222-2222-4222-8222-222222222222';
const projectId = 'project_33333333-3333-4333-8333-333333333333';
const registrationId = 'registration_44444444-4444-4444-8444-444444444444';
const binding = { slug: 'orbit', projectId, registrationId, registrationRevision: 7 };
const actionKey = '55555555-5555-4555-8555-555555555555';

test('workspace gateway allows only finite exact method/path pairs', () => {
  assert.ok(validateWorkspaceOperation({ method: 'GET', path: '/projects' }));
  assert.ok(validateWorkspaceOperation({ method: 'GET', path: '/api/project-groups' }));
  assert.equal(validateWorkspaceOperation({ method: 'POST', path: '/api/project-groups', body: { name: 'Studio' }, idempotencyKey: actionKey }), null);
  assert.ok(validateWorkspaceOperation({ method: 'GET', path: '/config' }));
  assert.ok(validateWorkspaceOperation({ method: 'POST', path: '/prompt/orbit', body: { content: 'one' }, binding, idempotencyKey: actionKey }));
  assert.ok(validateWorkspaceOperation({ method: 'GET', path: '/files/orbit/tree', query: { path: 'src' } }));
  assert.equal(validateWorkspaceOperation({ method: 'POST', path: '/projects' }), null);
  assert.equal(validateWorkspaceOperation({ method: 'GET', path: '/files/orbit/raw' }), null);
  assert.equal(validateWorkspaceOperation({ method: 'POST', path: '/config/settings', body: { pipelineFeedMode: 'all', updates: {} }, idempotencyKey: actionKey }), null);
  assert.equal(validateWorkspaceOperation({ method: 'PUT', path: '/config/project-field/orbit', body: { field: 'authority', value: {} }, binding, idempotencyKey: actionKey }), null);
  assert.equal(validateWorkspaceOperation({ method: 'PUT', path: '/config/project-field/orbit', body: { field: 'services', value: {} }, binding, idempotencyKey: actionKey }), null);
  assert.ok(validateWorkspaceOperation({ method: 'PUT', path: '/config/project-field/orbit', body: { field: 'color', value: '#fff' }, binding, idempotencyKey: actionKey }));
  assert.ok(validateWorkspaceOperation({ method: 'DELETE', path: '/config/project/orbit', binding, idempotencyKey: actionKey }));
  assert.ok(validateWorkspaceOperation({ method: 'DELETE', path: '/config/project/orbit', idempotencyKey: actionKey }));
  assert.ok(validateWorkspaceOperation({ method: 'POST', path: '/queue/approve-all', body: { project: 'orbit' }, binding, idempotencyKey: actionKey }));
  assert.equal(validateWorkspaceOperation({ method: 'POST', path: '/queue/approve-all', body: {}, binding, idempotencyKey: actionKey }), null);
  assert.equal(validateWorkspaceOperation({ method: 'GET', path: '/api/secret' }), null);
  assert.equal(validateWorkspaceOperation({ method: 'GET', path: '/files/orbit/%2e%2e/secret' }), null);
});

test('remote project settings preserve ordinary preferences but refuse authority and role writes', () => {
  const readRegistration = () => ({ projectId, registrationId, registrationRevision: 7 });
  const operation = (path, body) => validateWorkspaceOperation({
    method: 'POST', path, body, binding, idempotencyKey: actionKey,
  });
  for (const [path, body] of [
    ['/api/projects/orbit/settings', { key: 'authority', value: { nodeId: remote } }],
    ['/api/projects/orbit/settings', { key: 'role', value: 'owned' }],
    ['/api/projects/orbit/settings', { settings: { authority: { nodeId: remote } } }],
    ['/api/projects/orbit/settings', { settings: { memtraceRepoId: 'repo', role: 'owned' } }],
    ['/api/projects/orbit/settings', { key: 'vercelProjectId', value: 'project' }],
    ['/api/projects/orbit/settings', { key: 'publicationTarget', value: 'other' }],
    ['/projects/orbit/settings', { role: 'owned' }],
    ['/projects/orbit/settings', { settings: { role: 'owned' } }],
    ['/projects/orbit/settings', { settings: { 'findings.homeNode': remote } }],
    ['/projects/orbit/settings', { settings: { defaultTier: 'fast', authority: remote } }],
  ]) {
    assert.equal(operation(path, body), null, `${path} must refuse ${JSON.stringify(body)}`);
  }
  for (const [path, body] of [
    ['/api/projects/orbit/settings', { key: 'memtraceRepoId', value: 'repo' }],
    ['/api/projects/orbit/settings', { settings: { handoffDefaultMode: 'inherit' } }],
    ['/projects/orbit/settings', { autoExecute: false }],
    ['/projects/orbit/settings', { settings: { defaultTier: 'fast', maxParallelSessions: 2 } }],
  ]) {
    const accepted = operation(path, body);
    assert.ok(accepted, `${path} should accept ${JSON.stringify(body)}`);
    assert.equal(verifyWorkspaceRegistration(accepted, { readRegistration }), null);
    assert.equal(verifyWorkspaceRegistration({ ...accepted, binding: null }, { readRegistration })?.body.error,
      'workspace_registration_conflict');
  }
});

test('selected node server status bypasses same-slug WSL authority projection', async () => {
  let forwarded = 0;
  const dispatch = createLocalWorkspaceDispatcher({
    port: 1,
    fetchFn: async () => { forwarded += 1; throw new Error('WSL projection must not run'); },
    readLocalServers: (slug) => slug === 'orbit'
      ? [{ slug: 'orbit', name: 'web', status: 'stopped', port: 4100 }]
      : null,
  });
  const result = await dispatch(validateWorkspaceOperation({ method: 'GET', path: '/servers/orbit' }));
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, [{ slug: 'orbit', name: 'web', status: 'stopped', port: 4100 }]);
  assert.equal(forwarded, 0);
});

test('remote gateway refuses anonymous callers before minting node delegation', async () => {
  const app = express();
  let minted = 0;
  let remoteCalls = 0;
  mountWorkspaceNodeRoutes(app, {
    requireLocalhost: (_req, _res, next) => next(),
    localNodeId: () => local,
    listNodes: () => [{ nodeId: remote, capabilities: ['node-workspace-v1'] }],
    mintDelegation: () => { minted += 1; return { authorization: 'Bearer signed' }; },
    requestRemoteMcpTool: async () => {
      remoteCalls += 1;
      return { content: [{ type: 'text', text: JSON.stringify({ status: 200, body: { projects: [] } }) }] };
    },
    dispatchLocal: async () => ({ status: 200, body: { projects: [] } }),
    authorizeController: async (req) => req.headers.authorization === 'Bearer operator',
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/workspace-nodes/v1/${remote}/projects`;
    const denied = await fetch(url);
    assert.equal(denied.status, 403);
    assert.equal(minted, 0);
    const allowed = await fetch(url, { headers: { authorization: 'Bearer operator' } });
    assert.equal(allowed.status, 200);
    assert.equal(minted, 1);
    assert.equal(remoteCalls, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('workspace delegation binds account, source, target and one use', () => {
  let current = 1000;
  const verify = createWorkspaceDelegationVerifier({
    readOwnership: () => ({ nodeId: remote, accountId: 'account-one' }),
    readNodeId: () => remote,
    readOauthSecret: () => 'shared-secret',
    now: () => current,
  });
  const token = jwt.sign({
    iss: 'orbit-node', sub: local, aud: remote, act: 'account-one',
    scope: 'workspace', cls: 'operator', jti: 'request-one', iat: current, exp: current + 60,
  }, 'shared-secret', { algorithm: 'HS256' });
  const origin = { origin: 'relay', sourceNodeId: local, forwardedCredential: { authorization: `Bearer ${token}` } };
  assert.equal(verify({ ...origin, sourceNodeId: remote }), false);
  assert.equal(verify(origin), true);
  assert.equal(verify(origin), false);
  current += 66;
  assert.equal(verify(origin), false);
});

test('target registration and queue identity are checked before writes', () => {
  const operation = validateWorkspaceOperation({ method: 'POST', path: '/prompt/orbit', body: { content: 'one' }, binding, idempotencyKey: actionKey });
  const readRegistration = () => ({ projectId, registrationId, registrationRevision: 7 });
  assert.equal(verifyWorkspaceRegistration(operation, { readRegistration }), null);
  const remove = validateWorkspaceOperation({ method: 'DELETE', path: '/config/project/orbit', binding, idempotencyKey: actionKey });
  assert.equal(verifyWorkspaceRegistration(remove, { readRegistration }), null);
  assert.equal(verifyWorkspaceRegistration({ ...remove, binding: null }, { readRegistration })?.body.error, 'workspace_registration_conflict');
  assert.equal(verifyWorkspaceRegistration({ ...operation, binding: null }, { readRegistration })?.body.error, 'workspace_registration_conflict');
  assert.equal(verifyWorkspaceRegistration(operation, { readRegistration: () => ({ projectId, registrationId, registrationRevision: 8 }) })?.body.error, 'workspace_registration_conflict');
  const rowAction = validateWorkspaceOperation({ method: 'POST', path: '/api/queue/42/amend', body: { content: 'x' }, binding, idempotencyKey: actionKey });
  assert.equal(verifyWorkspaceRegistration(rowAction, { readRegistration, resolveQueueProject: () => 'other' })?.body.error, 'workspace_row_conflict');
  const cancel = validateWorkspaceOperation({ method: 'POST', path: '/queue/orbit/42/cancel', binding, idempotencyKey: actionKey });
  assert.equal(verifyWorkspaceRegistration(cancel, { readRegistration, resolveQueueProject: () => 'other' })?.body.error, 'workspace_row_conflict');
  assert.equal(verifyWorkspaceRegistration(cancel, { readRegistration, resolveQueueProject: () => 'orbit' }), null);
  const bulk = validateWorkspaceOperation({ method: 'POST', path: '/queue/orbit/bulk-approve', body: { ids: [41, 42] }, binding, idempotencyKey: actionKey });
  assert.equal(verifyWorkspaceRegistration(bulk, { readRegistration, resolveQueueProject: (id) => id === 41 ? 'orbit' : 'other' })?.body.error, 'workspace_row_conflict');
  assert.equal(verifyWorkspaceRegistration(bulk, { readRegistration, resolveQueueProject: () => 'orbit' }), null);
});

test('target journal replays a remote mutation and rejects reused action identity', async () => {
  let writes = 0;
  const dispatch = createWorkspaceMcpDispatcher({
    executeMcpTool: async () => ({ content: [] }),
    verifyDelegation: () => true,
    verifyRegistration: () => null,
    journal: new ProjectOperationJournalV1({ persist: false }),
    dispatchLocal: async () => { writes += 1; return { status: 200, body: { id: writes } }; },
  });
  const args = { method: 'POST', path: '/prompt/orbit', body: { content: 'one' }, binding, idempotencyKey: actionKey };
  const first = await dispatch('orbit_workspace_operation', args, {}, { sourceNodeId: local });
  const second = await dispatch('orbit_workspace_operation', args, {}, { sourceNodeId: local });
  assert.deepEqual(second, first);
  assert.equal(writes, 1);
  const conflict = await dispatch('orbit_workspace_operation', { ...args, body: { content: 'different' } }, {}, { sourceNodeId: local });
  assert.equal(conflict.isError, true);
  assert.equal(writes, 1);
  const secondSource = await dispatch('orbit_workspace_operation', args, {}, { sourceNodeId: remote });
  assert.equal(secondSource.isError, false);
  assert.equal(writes, 2);
});

test('internal workspace tool refuses ordinary MCP calls and unsupported operations', async () => {
  let executed = 0;
  const dispatch = createWorkspaceMcpDispatcher({
    executeMcpTool: async () => ({ content: [] }),
    verifyDelegation: (origin) => origin.authorized === true,
    verifyRegistration: () => null,
    dispatchLocal: async () => { executed += 1; return { status: 200, body: { ok: true } }; },
  });
  const denied = await dispatch('orbit_workspace_operation', { method: 'GET', path: '/projects' }, {}, { origin: 'individual' });
  assert.equal(denied.isError, true);
  const unsupported = await dispatch('orbit_workspace_operation', { method: 'GET', path: '/api/secret' }, {}, { authorized: true });
  assert.equal(unsupported.isError, true);
  const allowed = await dispatch('orbit_workspace_operation', { method: 'GET', path: '/projects' }, {}, { authorized: true });
  assert.equal(allowed.isError, false);
  assert.equal(executed, 1);
});
