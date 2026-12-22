import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const page = (route) => read(`../dist/client/${route ? route + '/' : ''}index.html`);
const nodes = (html) => [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>(.*?)<\/script>/gs)]
  .flatMap((match) => { const data = JSON.parse(match[1]); return data['@graph'] ?? [data]; });
const home = page('');
assert.match(home, /<h1[^>]*>[\s\S]*?<\/h1>[\s\S]*?<p[^>]*>Orbit is a free, open-source desktop app/);
assert.match(home, /class="wn-version"[^>]*>v\d/);
assert.match(home, /class="wn-date"[^>]*datetime="\d{4}-\d{2}-\d{2}"/);
for (const route of ['pricing', 'compare', 'faq', 'features']) {
  const html = page(route);
  assert.ok(nodes(html).some((node) => node['@type'] === 'WebPage' && node.datePublished && node.dateModified), `${route}: structured revision dates`);
  assert.ok((html.match(/<time\b/g) ?? []).length >= 2, `${route}: visible publication and revision dates`);
  assert.equal((html.match(/<main\b/g) ?? []).length, 1, `${route}: one main landmark`);
}
assert.ok(nodes(page('pricing')).some((node) => node['@type'] === 'SoftwareApplication' && node.offers.price === '0'));
assert.ok(nodes(page('compare')).some((node) => node['@type'] === 'FAQPage'));
assert.ok(page('compare').match(/<h2[^>]*>(.*?)<\/h2>/s)[1].includes('Which is better'));
for (const route of ['start/what-is-orbit', 'glossary/api', 'atlas/git-first-sync']) {
  const html = read(`../orbit-docs/dist/${route}/index.html`);
  assert.ok(nodes(html).some((node) => node['@type'] === 'WebPage' && node.datePublished && node.dateModified), `${route}: docs dates`);
  assert.ok((html.match(/<time\b/g) ?? []).length >= 2, `${route}: visible dates`);
}
const headers = JSON.parse(read('../vercel.json')).headers;
assert.ok(headers.some((rule) => rule.headers.some((header) => header.key === 'Content-Type' && header.value === 'text/html; charset=utf-8')));
console.log('Orbit raw HTML passed: definition, release, pricing/comparison schema, main landmarks, revision dates and UTF-8 deployment header.');
