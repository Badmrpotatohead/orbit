import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';

import { createWorkspaceRequestHandler } from '../electron/workspace-request.js';
import { ProjectOperationJournalV1 } from '../src/project-operation-routing.js';
import {
  createLocalWorkspaceDispatcher,
  createWorkspaceDelegationVerifier,
  createWorkspaceMcpDispatcher,
  mountWorkspaceNodeRoutes,
  verifyWorkspaceRegistration,
} from '../src/routes/workspace-node-operations.js';
import { createWorkspaceDesktopProofVerifier } from '../src/workspace-desktop-proof.js';

const sourceId = '11111111-1111-4111-8111-111111111111';
const targetId = '22222222-2222-4222-8222-222222222222';
const remoteRegistration = {
  projectId: 'project_33333333-3333-4333-8333-333333333333',
  registrationId: 'registration_44444444-4444-4444-8444-444444444444',
  registrationRevision: 7,
};
const localRegistration = {
  projectId: remoteRegistration.projectId,
  registrationId: 'registration_66666666-6666-4666-8666-666666666666',
  registrationRevision: 3,
};
const secret = 'workspace-fixture-shared-oauth-secret';

async function listening(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return server;
}

test('desktop bridge operates the selected clone and fences missing, stale, unauthorized and duplicate actions', async () => {
  let remoteSetting = 'remote-original';
  let sourceSetting = 'source-original';
  let remoteWrites = 0;
  let relayCalls = 0;
  let relayOffline = false;
  let relayAdmitsWorkspaceTool = true;
  let capability = true;
  const target = express();
  target.use(express.json());
  target.get('/projects', (_req, res) => res.json({ projects: [{ slug: 'orbit', path: '/remote/orbit' }] }));
  target.get('/api/project-groups', (_req, res) => res.json({ groups: ['Studio'], colors: { Studio: '#123456' } }));
  target.get('/git/orbit/status', (_req, res) => res.json({ branch: 'remote-main', clean: false }));
  target.get('/queue/orbit', (_req, res) => res.json([{ id: 7, project: 'orbit', content: 'remote row' }]));
  target.post('/api/projects/orbit/settings', (req, res) => {
    remoteWrites += 1;
    remoteSetting = req.body.value;
    res.json({ success: true, project: 'orbit', setting: remoteSetting });
  });
  const targetServer = await listening(target);
  let sourceServer;
  try {
    const readRemoteRegistration = () => remoteRegistration;
    const verifyRemoteRegistration = (operation) => verifyWorkspaceRegistration(operation, {
      readRegistration: readRemoteRegistration,
    });
    const targetDispatch = createWorkspaceMcpDispatcher({
      executeMcpTool: async () => ({ isError: true, content: [] }),
      verifyDelegation: createWorkspaceDelegationVerifier({
        readOwnership: () => ({ nodeId: targetId, accountId: 'one-account' }),
        readNodeId: () => targetId,
        readOauthSecret: () => secret,
      }),
      verifyRegistration: verifyRemoteRegistration,
      dispatchLocal: createLocalWorkspaceDispatcher({
        port: targetServer.address().port,
        readRegistration: readRemoteRegistration,
        verifyRegistration: verifyRemoteRegistration,
      }),
      journal: new ProjectOperationJournalV1({ persist: false }),
    });
    const source = express();
    const verifyDesktop = createWorkspaceDesktopProofVerifier({
      readOwnership: () => ({ nodeId: sourceId, accountId: 'one-account' }),
      readSecret: () => secret,
    });
    mountWorkspaceNodeRoutes(source, {
      requireLocalhost: (_req, _res, next) => next(),
      localNodeId: () => sourceId,
      listNodes: () => [{ nodeId: targetId, capabilities: capability ? ['node-workspace-v1'] : [] }],
      mintDelegation: () => {
        const issued = Math.floor(Date.now() / 1000);
        return { authorization: `Bearer ${jwt.sign({
          iss: 'orbit-node', sub: sourceId, aud: targetId, act: 'one-account',
          scope: 'workspace', cls: 'operator', jti: randomUUID(), iat: issued, exp: issued + 60,
        }, secret, { algorithm: 'HS256' })}` };
      },
      requestRemoteMcpTool: async (_targetNodeId, tool, operation, { headers }) => {
        relayCalls += 1;
        // The real relay admits a tool name before forwarding mcp:tool:call.
        // Model that gate here; direct target dispatch alone hid the failure.
        assert.equal(tool, 'orbit_workspace_operation');
        if (!relayAdmitsWorkspaceTool) throw Object.assign(
          new Error('Relay refused orbit_workspace_operation before target dispatch'),
          { code: 'UNKNOWN_TOOL' },
        );
        if (relayOffline) throw Object.assign(new Error('Relay disconnected'), { code: 'RELAY_UNAVAILABLE' });
        return targetDispatch(tool, operation, {}, {
          origin: 'relay', sourceNodeId: sourceId, forwardedCredential: headers,
        });
      },
      dispatchLocal: async (operation) => {
        if (operation.path === '/projects') return { status: 200, body: { projects: [{ slug: 'orbit', path: '/source/orbit', workspaceRegistration: localRegistration }] } };
        if (operation.path === '/queue/orbit') return { status: 200, body: [{ id: 7, project: 'orbit', content: 'source row' }] };
        if (operation.path === '/api/projects/orbit/settings') {
          sourceSetting = operation.body.value;
          return { status: 200, body: { success: true, setting: sourceSetting } };
        }
        return { status: 501, body: {} };
      },
      authorizeController: async (req, nodeId, operation) => verifyDesktop(
        req.headers['x-orbit-workspace-desktop-proof'],
        { nodeId, method: req.method, path: req.path, query: req.query, body: req.body ?? null,
          binding: operation?.binding || null, idempotencyKey: operation?.idempotencyKey || null },
      ),
    });
    sourceServer = await listening(source);
    const frame = { url: `http://127.0.0.1:${sourceServer.address().port}/dashboard.html` };
    const webContents = { mainFrame: frame };
    const window = { webContents, isDestroyed: () => false };
    const event = { sender: webContents, senderFrame: frame };
    const bridge = createWorkspaceRequestHandler({
      getWindow: () => window,
      getPort: () => sourceServer.address().port,
      readOwnership: () => ({ nodeId: sourceId, accountId: 'one-account' }),
      readSecret: () => secret,
    });
    const localProjects = await bridge(event, { nodeId: sourceId, method: 'GET', path: '/projects' });
    const remoteProjects = await bridge(event, { nodeId: targetId, method: 'GET', path: '/projects' });
    const remoteGroups = await bridge(event, { nodeId: targetId, method: 'GET', path: '/api/project-groups' });
    assert.equal(localProjects.body.projects[0].path, '/source/orbit');
    assert.equal(remoteProjects.body.projects[0].path, '/remote/orbit');
    assert.deepEqual(remoteProjects.body.projects[0].workspaceRegistration, remoteRegistration);
    assert.deepEqual(remoteGroups.body, { groups: ['Studio'], colors: { Studio: '#123456' } });
    relayAdmitsWorkspaceTool = false;
    const relayRefused = await bridge(event, { nodeId: targetId, method: 'GET', path: '/projects' });
    assert.equal(relayRefused.status, 502);
    assert.match(relayRefused.body.message, /Relay refused orbit_workspace_operation/);
    relayAdmitsWorkspaceTool = true;
    const remoteGit = await bridge(event, { nodeId: targetId, method: 'GET', path: '/git/orbit/status' });
    assert.equal(remoteGit.body.branch, 'remote-main');
    const localQueue = await bridge(event, { nodeId: sourceId, method: 'GET', path: '/queue/orbit' });
    const remoteQueue = await bridge(event, { nodeId: targetId, method: 'GET', path: '/queue/orbit' });
    assert.equal(localQueue.body[0].id, remoteQueue.body[0].id);
    assert.notEqual(localQueue.body[0].content, remoteQueue.body[0].content);
    assert.equal(localQueue.body[0].workspaceNodeId, sourceId);
    assert.equal(remoteQueue.body[0].workspaceNodeId, targetId);
    assert.equal(remoteQueue.body[0].executionNodeId, targetId);
    const action = { nodeId: targetId, method: 'POST', path: '/api/projects/orbit/settings',
      body: { key: 'memtraceRepoId', value: 'remote-updated' },
      binding: { slug: 'orbit', ...remoteRegistration },
      idempotencyKey: '77777777-7777-4777-8777-777777777777' };
    assert.equal((await bridge(event, action)).status, 200);
    assert.equal((await bridge(event, action)).status, 200);
    assert.equal(remoteWrites, 1);
    assert.equal(remoteSetting, 'remote-updated');
    assert.equal(sourceSetting, 'source-original');
    const callsBeforeForbidden = relayCalls;
    const forbidden = await bridge(event, { ...action,
      body: { key: 'authority', value: { nodeId: sourceId } },
      idempotencyKey: '99999999-9999-4999-8999-999999999998' });
    assert.equal(forbidden.status, 501);
    assert.equal(relayCalls, callsBeforeForbidden);
    assert.equal(remoteWrites, 1);
    assert.equal(remoteSetting, 'remote-updated');
    const stale = await bridge(event, { ...action, binding: { ...action.binding, registrationRevision: 6 },
      idempotencyKey: '88888888-8888-4888-8888-888888888888' });
    assert.equal(stale.status, 409);
    assert.equal(remoteWrites, 1);
    const missing = await bridge(event, { nodeId: '99999999-9999-4999-8999-999999999999', method: 'GET', path: '/projects' });
    assert.equal(missing.status, 404);
    capability = false;
    assert.equal((await bridge(event, { nodeId: targetId, method: 'GET', path: '/projects' })).status, 409);
    capability = true;
    relayOffline = true;
    assert.equal((await bridge(event, { nodeId: targetId, method: 'GET', path: '/projects' })).status, 502);
    relayOffline = false;
    const direct = await fetch(`http://127.0.0.1:${sourceServer.address().port}/api/workspace-nodes/v1/${targetId}/projects`);
    assert.equal(direct.status, 403);
    const directLocal = await fetch(`http://127.0.0.1:${sourceServer.address().port}/api/workspace-nodes/v1/${sourceId}/projects`);
    assert.equal(directLocal.status, 403);
    await assert.rejects(() => bridge({ sender: {}, senderFrame: frame }, { nodeId: targetId, method: 'GET', path: '/projects' }));
    assert.ok(relayCalls > 0);
  } finally {
    if (sourceServer) await new Promise((resolve) => sourceServer.close(resolve));
    await new Promise((resolve) => targetServer.close(resolve));
  }
});
