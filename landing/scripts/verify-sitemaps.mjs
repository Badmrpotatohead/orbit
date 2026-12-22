// Run from the repository root after npm run build --prefix landing.
// Use --save before a second build, then --compare after it.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { landingLastmod, docsLastmod } from '../src/lib/sitemap-dates.mjs';

const files = [
  'landing/.vercel/output/static/sitemap-0.xml',
  'landing/.vercel/output/static/sitemap-index.xml',
  'landing/public/docs/sitemap-0.xml',
  'landing/public/docs/sitemap-index.xml',
];
const snapshots = Object.fromEntries(files.map((file) => [file, readFileSync(file, 'utf8')]));
for (const file of [files[0], files[2]]) {
  const entries = [...snapshots[file].matchAll(/<url>([\s\S]*?)<\/url>/g)];
  assert(entries.length > 0);
  for (const [, entry] of entries) {
    const loc = entry.match(/<loc>([^<]+)<\/loc>/)?.[1];
    const lastmod = entry.match(/<lastmod>([^<]+)<\/lastmod>/)?.[1];
    assert(loc && lastmod, `Missing URL/date in ${file}`);
    const pathname = new URL(loc).pathname;
    assert.equal(new Date(lastmod).toISOString(), pathname.startsWith('/docs') ? docsLastmod(pathname) : landingLastmod(pathname));
  }
  console.log(`${file}: ${entries.length} URLs, all with source-derived lastmod`);
}
const snapshot = '.orbit/tmp/sitemaps-8353.json';
if (process.argv.includes('--save')) writeFileSync(snapshot, JSON.stringify(snapshots));
if (process.argv.includes('--compare')) {
  assert.deepEqual(snapshots, JSON.parse(readFileSync(snapshot, 'utf8')), 'Rebuilding unchanged content must preserve every sitemap byte');
  console.log('All four sitemap files are byte-identical across builds.');
}
