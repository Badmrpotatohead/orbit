// Run from the repo root after the landing build; --live checks the push deploy via curl.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const live = process.argv.includes('--live');
const read = (path) => live
  ? execFileSync(process.platform === 'win32' ? 'curl.exe' : 'curl', ['--fail', '--silent', '--show-error', '--location', '--max-time', '30', `https://www.orbitdev.app${path}`], { encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
  : readFileSync(`landing/.vercel/output/static${path.endsWith('.xml') ? path : `${path}/index.html`}`, 'utf8');
const link = (html, href) => assert(html.includes(`href="${href}"`), `Missing link ${href}`);
const sitemap = read('/sitemap-0.xml');
for (const route of ['windows', 'mac', 'linux']) {
  const html = read(`/${route}`);
  assert.equal((html.match(/<h1\b/g) || []).length, 1, `${route}: one H1`);
  assert(html.includes(`rel="canonical" href="https://www.orbitdev.app/${route}"`));
  for (const href of ['/install', '/docs/start/install/', '/windows', '/mac', '/linux']) link(html, href);
  link(html, route === 'windows' ? '/docs/atlas/windows-linux-shell-lane/' : route === 'mac' ? '/docs/how-to/multi-node-setup/' : '/docs/concepts/linux-projects/');
  if (route === 'linux') {
    link(html, '/docs/how-to/linux-project-setup/');
    assert(html.includes('Orbit is not a native Linux desktop app.'));
    assert(html.includes('with the Orbit window on Windows'));
  }
  for (const phrase of ['Windows 10 or later', 'Apple Silicon', 'Ubuntu 22.04 and 24.04', 'Orbit Linux helper']) assert(html.includes(phrase), `${route}: ${phrase}`);
  assert(html.includes('src="/images/screens/daily.webp"'));
  const schemas = [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)].map((match) => JSON.parse(match[1]));
  const faq = schemas.flatMap((schema) => schema['@graph'] || [schema]).find((schema) => schema['@type'] === 'FAQPage');
  assert.equal(faq?.mainEntity.length, 3, `${route}: FAQPage questions`);
  for (const question of faq.mainEntity) {
    assert(html.includes(question.name), `${route}: visible question`);
    assert(html.includes(question.acceptedAnswer.text), `${route}: visible answer`);
  }
  const entry = [...sitemap.matchAll(/<url>([\s\S]*?)<\/url>/g)].find((match) => match[1].includes(`<loc>https://www.orbitdev.app/${route}</loc>`));
  assert(entry && /<lastmod>[^<]+<\/lastmod>/.test(entry[1]), `${route}: sitemap lastmod`);
  console.log(`${route}: copy, links, screenshot, visible FAQ/schema and sitemap lastmod passed (${live ? 'live curl' : 'build output'})`);
}
const install = live ? read('/install') : readFileSync('landing/src/pages/install.astro', 'utf8');
const roundup = read('/blog/best-parallel-ai-coding-agent-tools-2026');
for (const route of ['windows', 'mac', 'linux']) {
  link(install, `/${route}`);
  link(roundup.split('id="orbit"')[1]?.split('<h2')[0] || '', `/${route}`);
}
console.log('Install and roundup Orbit entry link all three platform guides.');
