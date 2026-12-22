import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceDesktopProof, createWorkspaceDesktopProofVerifier } from '../src/workspace-desktop-proof.js';
import { createWorkspaceRequestHandler } from '../electron/workspace-request.js';

const local = '11111111-1111-4111-8111-111111111111';
const target = '22222222-2222-4222-8222-222222222222';
const auth = {
  readOwnership: () => ({ nodeId: local, accountId: 'account-a' }),
  readSecret: () => 'test-only-signing-secret',
};
const operation = { nodeId: target, method: 'POST', path: '/config/settings', query: {}, body: { maxParallel: 2 } };

test('desktop proof binds target, action, payload and registration, expires and rejects replay', () => {
  let current = 1000;
  const deps = { ...auth, now: () => current };
  const proof = createWorkspaceDesktopProof(operation, deps);
  const verify = createWorkspaceDesktopProofVerifier(deps);
  for (const changed of [
    { ...operation, nodeId: local },
    { ...operation, method: 'GET' },
    { ...operation, idempotencyKey: '33333333-3333-4333-8333-333333333333' },
    { ...operation, body: { maxParallel: 5 } },
    { ...operation, binding: { slug: 'other', projectId: 'project-other', registrationId: 'registration-other', registrationRevision: 2 } },
  ]) assert.equal(verify(proof, changed), false);
  assert.equal(verify(proof, operation), true);
  assert.equal(verify(proof, operation), false);
  const expired = createWorkspaceDesktopProof(operation, deps);
  current += 61;
  assert.equal(verify(expired, operation), false);
  const foreign = createWorkspaceDesktopProofVerifier({ ...deps, readOwnership: () => ({ nodeId: local, accountId: 'other' }) });
  assert.equal(foreign(createWorkspaceDesktopProof(operation, deps), operation), false);
});

test('desktop bridge rejects child frames and foreign pages before creating credentials or requests', async () => {
  const mainFrame = { url: 'http://127.0.0.1:4853/' };
  const webContents = { mainFrame };
  let requests = 0;
  const handler = createWorkspaceRequestHandler({
    getWindow: () => ({ isDestroyed: () => false, webContents }), getPort: () => 4853,
    ...auth, fetchFn: async () => { requests++; throw new Error('unexpected request'); },
  });
  await assert.rejects(handler({ sender: {}, senderFrame: mainFrame }, operation), /Only the main/);
  await assert.rejects(handler({ sender: webContents, senderFrame: { url: mainFrame.url } }, operation), /Only the main/);
  mainFrame.url = 'https://other.example/';
  await assert.rejects(handler({ sender: webContents, senderFrame: mainFrame }, operation), /Only the main/);
  mainFrame.url = 'http://127.0.0.1:4853/embedded-page';
  await assert.rejects(handler({ sender: webContents, senderFrame: mainFrame }, operation), /Only the main/);
  assert.equal(requests, 0);
});

test('trusted dashboard IPC reaches only loopback gateway and returns no credential', async () => {
  const mainFrame = { url: 'http://127.0.0.1:4853/?view=settings' };
  const webContents = { mainFrame };
  const verify = createWorkspaceDesktopProofVerifier(auth);
  const handler = createWorkspaceRequestHandler({
    getWindow: () => ({ isDestroyed: () => false, webContents }), getPort: () => 4853,
    ...auth, fetchFn: async (url, init) => {
      assert.equal(url, `http://127.0.0.1:4853/api/workspace-nodes/v1/${target}/config/settings`);
      assert.equal(init.redirect, 'manual');
      assert.equal(verify(init.headers['x-orbit-workspace-desktop-proof'], operation), true);
      assert.deepEqual(JSON.parse(init.body), operation.body);
      return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
    },
  });
  const result = await handler({ sender: webContents, senderFrame: mainFrame }, operation);
  assert.deepEqual(result, { status: 200, contentType: 'application/json', body: { ok: true } });
  await assert.rejects(handler({ sender: webContents, senderFrame: mainFrame }, { ...operation, path: '/../config' }), /Invalid workspace/);
});

test('bridge permits encoded server names but refuses encoded traversal and separators', async () => {
  const mainFrame = { url: 'http://127.0.0.1:4853/' };
  const webContents = { mainFrame };
  const requested = [];
  const handler = createWorkspaceRequestHandler({
    getWindow: () => ({ isDestroyed: () => false, webContents }), getPort: () => 4853,
    ...auth, fetchFn: async url => { requested.push(url); return Response.json({ ok: true }); },
  });
  const event = { sender: webContents, senderFrame: mainFrame };
  await handler(event, { ...operation, path: '/servers/orbit/My%20Server/start' });
  assert.match(requested[0], /My%20Server\/start$/);
  for (const path of ['/servers/orbit/%2e%2e/start', '/servers/orbit/a%2fb/start', '/servers/orbit/a%5cb/start', '/servers/orbit/%00/start', '/servers/orbit/%zz/start']) {
    await assert.rejects(handler(event, { ...operation, path }), /Invalid workspace/, path);
  }
  assert.equal(requested.length, 1);
});
