// Run from the repository root after npm run build --prefix landing.
// --live reads only public production HTML via curl after the Git-triggered deploy.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { transformSync } from 'esbuild';

const source = readFileSync(new URL('../src/lib/comparisons.ts', import.meta.url), 'utf8');
const { code } = transformSync(source, { loader: 'ts', format: 'esm' });
const { products, dimensions, pairFaqs, CHECKED_ON } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
assert.equal(products.length, 7);
for (const product of products) {
  for (const fact of [...dimensions.map(([key]) => product.facts[key]), product.pick, product.ahead]) {
    assert.ok(fact.text && fact.sources.length && fact.checked === CHECKED_ON, `${product.name}: sourced and dated fact`);
    for (const source of fact.sources) assert.equal(new URL(source).protocol, 'https:');
  }
}
const live = process.argv.includes('--live');
const site = 'https://www.orbitdev.app';
const read = (route) => live
  ? execFileSync(process.platform === 'win32' ? 'curl.exe' : 'curl', ['--fail', '--silent', '--show-error', '--location', '--max-time', '45', `${site}/${route}`], { encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
  : readFileSync(new URL(`../dist/client/${route}/index.html`, import.meta.url), 'utf8');
const schema = (html) => [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>(.*?)<\/script>/gs)].flatMap((match) => {
  const value = JSON.parse(match[1]);
  return value['@graph'] ?? [value];
});
const compare = read('compare');
for (const route of ['compare', 'vs/conductor', 'vs/claude-squad']) {
  const html = route === 'compare' ? compare : read(route);
  const product = products.find((item) => item.route === `/${route}`);
  const columns = product ? [products[0], product] : products;
  assert.match(html, /<table\b/);
  assert.equal((html.match(/<td\b/g) ?? []).length, columns.length * dimensions.length, `${route}: all comparison cells`);
  const nodes = schema(html);
  const faq = nodes.find((item) => item['@type'] === 'FAQPage');
  assert.ok(faq?.mainEntity.length >= 3, `${route}: FAQ JSON-LD`);
  const page = nodes.find((item) => item['@type'] === 'WebPage');
  assert.equal(page?.url, `${site}/${route}`);
  assert.match(page.dateModified, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(html, new RegExp(`<link rel="canonical" href="${site}/${route}"`));
  for (const cell of html.matchAll(/<td\b[^>]*>(.*?)<\/td>/gs)) {
    assert.match(cell[1], /href="https:\/\//, `${route}: cell source link`);
    assert.ok(cell[1].includes(`datetime="${CHECKED_ON}"`), `${route}: cell check date`);
  }
  for (const item of faq.mainEntity) assert.ok(html.includes(item.name.replaceAll('&', '&amp;')), `${route}: visible FAQ question`);
  if (product) {
    assert.deepEqual(faq.mainEntity.map((item) => item.acceptedAnswer.text), pairFaqs(product).map((item) => item.a));
    assert.ok(html.includes(`Where ${product.name} is ahead`));
    assert.ok(html.includes('Where Orbit differs'));
    assert.ok(compare.includes(`href="/${route}"`));
  }
  if (route === 'vs/conductor') assert.ok(html.includes('Conductor alternatives'));
  assert.equal((html.match(/<main\b/g) ?? []).length, 1);
  console.log(`${live ? 'Live curl' : 'Built HTML'} ${route}: table, per-cell sources/dates, FAQPage, WebPage, canonical and content passed.`);
}
const sitemap = live ? read('sitemap-0.xml') : readFileSync(new URL('../.vercel/output/static/sitemap-0.xml', import.meta.url), 'utf8');
for (const route of ['compare', 'vs/conductor', 'vs/claude-squad']) {
  const entry = [...sitemap.matchAll(/<url>(.*?)<\/url>/gs)].find(([, value]) => value.includes(`<loc>${site}/${route}</loc>`))?.[1];
  assert.ok(entry?.includes('<lastmod>'), `${route}: canonical sitemap entry with lastmod`);
}
for (const route of ['features', ...(live ? [] : ['compare'])]) {
  const html = route === 'compare' ? compare : read(route);
  for (const path of ['/vs/conductor', '/vs/claude-squad']) assert.ok(html.includes(`href="${path}"`), `${route}: link to ${path}`);
}
console.log('Comparison sitemap entries and discovery links passed.');
