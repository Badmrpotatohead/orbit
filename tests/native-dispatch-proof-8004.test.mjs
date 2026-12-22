import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeDispatchTransport } from './helpers/native-dispatch-transport.mjs';
import express from 'express';
import { createServer } from 'node:http';

const action = { operationId: 'fixture-operation', targets: [
  { action: 'clear-dependency', project: 'fixture', rowId: 233, parameters: {} },
] };

test('real desktop signer and server verifier agree for queue actions and existing Bypass', async () => {
  const h = nativeDispatchTransport();
  assert.equal((await h.dispatchQueueActions(action)).ok, true);
  assert.equal((await h.dispatchBypass({ project: 'fixture', rowId: 233, operationId: 'bypass-fixture' })).launched, true);
  assert.deepEqual(h.requests.map(req => req.path), ['/api/queue/native-actions', '/api/queue/233/bypass']);
});

test('real proof rejects changed path, method, operation, selection, or missing token', async () => {
  for (const mutateRequest of [
    req => ({ ...req, path: '/api/queue/233/bypass', params: { id: '233' } }),
    req => ({ ...req, method: 'PATCH' }),
    req => ({ ...req, body: { ...req.body, nativeOperationId: 'substituted' } }),
    req => ({ ...req, body: { ...req.body, targets: [{ ...req.body.targets[0], rowId: 232 }] } }),
    req => ({ ...req, headers: {} }),
  ]) {
    await assert.rejects(nativeDispatchTransport({ mutateRequest }).dispatchQueueActions(action), /exact Orbit desktop click/);
  }
});

test('fifty actual signed deliveries each verify once and refuse replay', async () => {
  const h = nativeDispatchTransport();
  const results = await Promise.all(Array.from({ length: 50 }, (_, i) => h.dispatchQueueActions({ ...action, operationId: 'stress-' + i })));
  assert.equal(results.filter(item => item.ok).length, 50);
  assert.equal(h.requests.filter(req => h.verify(req)).length, 0);
});

test('actual localhost HTTP preserves the main signature through Express request routing', async t => {
  const app = express();
  let transport;
  for (const path of ['/api/queue/native-actions', '/api/queue/:id/bypass']) {
    app.post(path, express.json(), (req, res) => {
      if (!transport.verify(req)) return res.status(403).json({ error: 'An exact Orbit desktop click is required.' });
      res.json({ ok: true, launched: true });
    });
  }
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  transport = nativeDispatchTransport({ fetchImpl: fetch, port: server.address().port });
  assert.equal((await transport.dispatchQueueActions(action)).ok, true);
  assert.equal((await transport.dispatchBypass({ project: 'fixture', rowId: 233, operationId: 'network-bypass' })).launched, true);
});
