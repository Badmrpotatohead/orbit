import '../register.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startApiServer, startWorker } from '../index.mjs';

test('a rewritten API route receives the body, query and original URL', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'twins-api-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'api'));
  await writeFile(path.join(root, 'vercel.json'), JSON.stringify({
    rewrites: [{ source: '/api/booking/:id', destination: '/api/handler?bookingId=:id' }],
  }));
  await writeFile(path.join(root, 'api/handler.js'), 'module.exports = (req, res) => res.status(201).json([req.url, req.body, req.query]);');
  const api = await startApiServer({ root });
  t.after(api.close);
  const response = await fetch(api.url + '/api/booking/24?q=a', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: '{"title":"hello"}' });
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), ['/api/booking/24?q=a', { title: 'hello' }, { q: 'a', bookingId: '24' }]);
});

test('the worker serves requests and inherits the outside-host guard', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'twins-worker-'));
  let worker;
  t.after(async () => {
    try { await worker?.stop(); } finally { await rm(cwd, { recursive: true, force: true }); }
  });
  await writeFile(path.join(cwd, 'worker.mjs'), `
    import http from 'node:http';
    const server = http.createServer(async (_, res) => {
      try { await fetch('http://outside.invalid'); res.end('unexpected'); }
      catch (error) { res.end(error.code); }
    });
    server.listen(process.env.WORKER_PORT, '127.0.0.1', () => console.log('Ready for requests'));
  `);
  worker = await startWorker({ cwd, entry: 'worker.mjs', portEnv: 'WORKER_PORT', ready: 'Ready for requests' });
  assert.equal(await (await fetch(worker.url)).text(), 'E2E_BLOCKED_HOST');
});
