import '../register.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpsRequest } from 'node:https';
import { get as httpGet } from 'node:http';
import { connect } from 'node:net';
import { startTwinServer } from '../twins/http.mjs';

const refused = { code: 'E2E_BLOCKED_HOST' };
test('unmapped hosts are refused across fetch, HTTP, HTTPS and TCP', async () => {
  await assert.rejects(fetch('https://outside.invalid'), refused);
  assert.throws(() => httpsRequest({ hostname: 'outside.invalid' }), refused);
  assert.throws(() => httpGet('http://outside.invalid'), refused);
  assert.throws(() => connect(80, 'outside.invalid'), refused);
});

test('mapped requests keep their method, payload and path, and outside redirects are refused', async t => {
  const twin = await startTwinServer(req => req.path === '/redirect'
    ? { status: 302, headers: { location: 'http://outside.invalid/' } }
    : { status: 200, body: [req.method, req.path, req.body] });
  t.after(twin.close);
  const previous = process.env.E2E_TWINS;
  t.after(() => { if (previous === undefined) delete process.env.E2E_TWINS; else process.env.E2E_TWINS = previous; });
  process.env.E2E_TWINS = JSON.stringify({ 'mapped.test': twin.url, '.r2.cloudflarestorage.com': twin.url,
    'misconfigured.test': 'http://outside.invalid' });
  const request = new Request('https://mapped.test//outside.invalid/path?q=1', { method: 'POST', body: 'hello' });
  assert.deepEqual(await (await fetch(request)).json(), ['POST', '//outside.invalid/path?q=1', 'hello']);
  const message = await new Promise((resolve, reject) => {
    const req = httpsRequest('https://bucket.account.r2.cloudflarestorage.com/file', { method: 'PUT' }, async res => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      resolve(JSON.parse(Buffer.concat(chunks)));
    });
    req.once('error', reject).end('audio');
  });
  assert.deepEqual(message, ['PUT', '/bucket/file', 'audio']);
  await assert.rejects(fetch('https://misconfigured.test'), refused);
  await assert.rejects(fetch(twin.url + '/redirect'), refused);
  const { neon } = await import('@neondatabase/serverless');
  assert.equal(typeof neon('postgres://127.0.0.1/test').transaction, 'function');
  await globalThis.__e2eEndNeonPools();
});
