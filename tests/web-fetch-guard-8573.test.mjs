import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { isBlockedAddress, assertFetchableUrl, createGuardedFetch, WEB_FETCH_BLOCKED_CODE } from '../src/web-fetch-guard.js';

// #8573 — orbit_web_fetch reaches only the public internet.

test('local, private, link-local and reserved addresses are blocked', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1',
    '::1', '::', 'fc00::1', 'fd12::3', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '64:ff9b::a00:1']) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(isBlockedAddress(ip), false, ip);
  }
  assert.equal(isBlockedAddress('not-an-ip'), true);
});

test('URLs naming this machine or a private address are refused before any request', () => {
  for (const url of ['http://localhost:4853/x', 'http://app.localhost/', 'http://127.0.0.1/', 'http://[::1]/',
    'http://2130706433/', 'http://0x7f000001/', 'http://169.254.169.254/latest/meta-data/', 'http://[::ffff:127.0.0.1]/', 'http://localhost./']) {
    assert.throws(() => assertFetchableUrl(url), err => err.code === WEB_FETCH_BLOCKED_CODE, url);
  }
  for (const url of ['file:///etc/passwd', 'ftp://example.com/', 'http://user:pw@example.com/', 'not a url']) {
    assert.throws(() => assertFetchableUrl(url), err => err.code === 'WEB_FETCH_INVALID_URL', url);
  }
  assert.equal(assertFetchableUrl('https://example.com/a').hostname, 'example.com');
});

async function withServer(handler, fn) {
  const hits = [];
  const server = http.createServer((req, res) => { hits.push(req.url); handler(req, res); });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try { return await fn(server.address().port, hits); } finally { server.closeAllConnections(); server.close(); }
}

test('a public-looking name that resolves to a local address is refused at connect (DNS rebinding)', async () => {
  await withServer((req, res) => res.end('secret'), async (port, hits) => {
    const fetchIt = createGuardedFetch({ lookup: (host, opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]) });
    await assert.rejects(fetchIt(`http://public.example:${port}/`), err => err.code === WEB_FETCH_BLOCKED_CODE);
    assert.deepEqual(hits, []);
  });
});

test('a redirect to a private address is refused without following it', async () => {
  // Treat only 10.x as private so the loopback test server can stand in for a public site.
  const isBlocked = ip => String(ip).startsWith('10.');
  await withServer((req, res) => { res.writeHead(302, { location: 'http://10.0.0.5/admin' }); res.end(); }, async (port, hits) => {
    const fetchIt = createGuardedFetch({ isBlocked });
    await assert.rejects(fetchIt(`http://127.0.0.1:${port}/start`), err => err.code === WEB_FETCH_BLOCKED_CODE);
    assert.deepEqual(hits, ['/start']);
  });
});

test('public fetches and safe redirects still work', async () => {
  const isBlocked = () => false;
  await withServer((req, res) => {
    if (req.url === '/start') { res.writeHead(301, { location: '/page' }); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end('hello world');
  }, async (port, hits) => {
    const res = await createGuardedFetch({ isBlocked })(`http://127.0.0.1:${port}/start`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'hello world');
    assert.deepEqual(hits, ['/start', '/page']);
  });
});

test('redirect loops stop after five hops', async () => {
  await withServer((req, res) => { res.writeHead(302, { location: '/again' }); res.end(); }, async (port, hits) => {
    await assert.rejects(createGuardedFetch({ isBlocked: () => false })(`http://127.0.0.1:${port}/`), /Too many redirects/);
    assert.equal(hits.length, 6);
  });
});

test('fetchWebPage (Apollo and orbit_web_fetch) refuses a local URL', async () => {
  const { fetchWebPage } = await import('../src/tools.js');
  await assert.rejects(fetchWebPage('http://127.0.0.1:4853/api/settings'), err => err.code === WEB_FETCH_BLOCKED_CODE);
});
