import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';

const source = readFileSync(new URL('../src/pages/api/indexnow.ts', import.meta.url), 'utf8');
const { code } = transformSync(source, { loader: 'ts', format: 'esm' });
const { GET } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const originalFetch = globalThis.fetch;
const originalSecret = process.env.CRON_SECRET;
const originalLog = console.log;
const calls = [];
const logs = [];
const host = 'www.orbitdev.app';
const xml = (loc, lastmod = '') => `<url><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>`;
const invoke = (query = '', auth = 'Bearer test-secret') => GET({ request: new Request(`https://${host}/api/indexnow${query}`, { headers: { authorization: auth } }) });
try {
  process.env.CRON_SECRET = 'test-secret';
  console.log = (...args) => logs.push(args);
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    if (options?.method === 'POST') return new Response('', { status: calls.filter((c) => c.options?.method === 'POST').length === 1 ? 202 : 429 });
    if (url.endsWith('sitemap-index.xml')) {
      return new Response(`<sitemapindex><sitemap><loc>${url.replace('sitemap-index.xml', 'sitemap-0.xml')}</loc></sitemap></sitemapindex>`);
    }
    if (url.includes('/docs/')) return new Response(`<urlset>${Array.from({ length: 10001 }, (_, i) => xml(`https://${host}/docs/page-${i}/`)).join('')}${xml(`https://${host}/`)}${xml('https://other.invalid/')}</urlset>`);
    return new Response(`<urlset>${xml(`https://${new URL(url).host}/`)}${xml(`https://${new URL(url).host}/recent`, '2026-10-22')}${xml(`https://${new URL(url).host}/old`, '2000-01-01')}${xml(`https://${new URL(url).host}/future`, '2999-01-01')}</urlset>`);
  };
  assert.equal((await invoke('?backfill=www.orbitdev.app', 'Bearer wrong')).status, 404);
  assert.equal(calls.length, 0, 'Unauthorized backfill must not fetch');
  assert.equal((await invoke('?backfill=all')).status, 400);
  assert.equal(calls.length, 0, 'Invalid flag must not fetch');
  const result = await (await invoke('?backfill=www.orbitdev.app')).json();
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].submitted, 10005);
  assert.deepEqual(result.results[0].batches.map((b) => [b.submitted, b.status]), [[10000, 202], [5, 429]]);
  assert.equal(logs.filter((l) => l[0] === '[indexnow:batch]').length, 2);
  assert(calls.every((c) => new URL(c.url).host === host || c.url === 'https://api.indexnow.org/indexnow'));
  calls.length = 0;
  // Fix the look-back reference without consulting the wall clock.
  const originalNow = Date.now;
  Date.now = () => Date.parse('2026-10-23T12:00:00Z');
  try {
    const daily = await (await invoke()).json();
    for (const other of daily.results.filter((r) => r.host !== host)) {
      assert.equal(other.submitted, 1);
      assert.deepEqual(other.urls, [`https://${other.host}/recent`]);
    }
    assert(calls.some((c) => c.url === `https://${host}/docs/sitemap-index.xml`));
  } finally { Date.now = originalNow; }
} finally {
  globalThis.fetch = originalFetch;
  console.log = originalLog;
  if (originalSecret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = originalSecret;
}
console.log('IndexNow passed: authentication, guarded Orbit-only backfill, docs, deduplication, host filtering, 10,000-URL batches, status logs and other-site look-back.');
