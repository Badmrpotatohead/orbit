import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(import.meta.url);
const express = req('express');
const source = readFileSync(join(root, 'src', 'plugins', 'plugin-webhooks.js'), 'utf8');
const pipeline = readFileSync(join(root, 'src', 'middleware', 'request-pipeline.js'), 'utf8');

async function ingressModule() {
  globalThis.__apolloIngressExpress = express;
  try {
    return await import('data:text/javascript;base64,' + Buffer.from(source.replace("import express from 'express';", 'const express = globalThis.__apolloIngressExpress;')).toString('base64'));
  } finally { delete globalThis.__apolloIngressExpress; }
}

test('webhook ingress mounts before global JSON parsing and never dispatches panel tools', async () => {
  assert.ok(pipeline.indexOf('mountPluginWebhookIngress(app)') < pipeline.indexOf("app.use(express.json({ limit: '50mb' }))"));
  const ingress = await ingressModule();
  const app = express();
  const received = [];
  ingress.registerPluginWebhooks('orbit-apollo-live', { webhooks: ['recall'] }, {
    recall: async (bytes, headers) => {
      received.push({ bytes, headers });
      return { accepted: headers['x-test-signature'] === 'valid' };
    },
  });
  ingress.registerPluginMedia('orbit-apollo-live', { media: true }, ({ token }) => token === 'private' ? { authorized: true, body: 'ok' } : null);
  ingress.mountPluginWebhookIngress(app);
  app.use(express.json());
  const server = await new Promise((resolve) => {
    const bound = app.listen(0, '127.0.0.1', () => resolve(bound));
  });
  try {
    const address = server.address();
    const base = 'http://127.0.0.1:' + address.port;
    const payload = Buffer.from('{"meeting":"abc","signed":true}');
    const send = (path, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: payload });
    assert.equal((await send('/api/plugins/orbit-apollo-live/webhooks/missing')).status, 404);
    assert.equal((await send('/api/plugins/orbit-apollo-live/webhooks/recall')).status, 401);
    assert.equal((await send('/api/plugins/orbit-apollo-live/webhooks/recall', { 'x-test-signature': 'valid' })).status, 200);
    assert.equal(Buffer.isBuffer(received[0].bytes), true);
    assert.deepEqual(received[0].bytes, payload);
    assert.equal((await send('/api/plugins/orbit-apollo-live/webhooks/apollo_live_execute_draft')).status, 404);
    assert.equal((await fetch(base + '/api/plugins/orbit-apollo-live/media/wrong/player')).status, 404);
    assert.equal((await fetch(base + '/api/plugins/orbit-apollo-live/media/private/player')).status, 200);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});
