// ============================================================
// Prompt #7167a — published Glossary + Atlas website data
// ============================================================
// Guards the two ways this surface breaks quietly: the committed exports drift
// away from their source markdown, or a published page ends up pointing at
// something that no longer has a route.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPublicDocsData } from '../scripts/build-public-docs-data.mjs';
import { validatePublicDocsData } from '../scripts/validate-public-docs-data.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DOCS_ROOT = path.join(PROJECT_ROOT, 'landing', 'orbit-docs');

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, relativePath), 'utf8'));
}

test('public docs data: committed exports match the source markdown', async () => {
  await assert.doesNotReject(
    () => buildPublicDocsData({ check: true }),
    'landing/orbit-docs/src/data is stale; run `npm run docs:data:build`'
  );
});

test('public docs data: every reference and every source item is accounted for', async () => {
  const result = await validatePublicDocsData();
  assert.deepEqual(result.failures, []);
  assert.equal(result.glossaryPublished + result.glossaryExcluded, result.glossarySource);
  assert.equal(result.atlasPublished + result.atlasHeld, result.atlasSource);
  assert.ok(result.glossaryPublished > 300, `expected the full corpus, got ${result.glossaryPublished}`);
  assert.ok(result.atlasPublished >= 20, `expected the full Atlas, got ${result.atlasPublished}`);
});

test('public docs pages: the website routes read the exports and nothing else', () => {
  const pages = [
    'src/pages/glossary/index.astro',
    'src/pages/glossary/[slug].astro',
    'src/pages/atlas/index.astro',
    'src/pages/atlas/[slug].astro',
    'src/lib/public-content.js',
  ];

  // The public site must not reach into the Electron app or the dashboard.
  const forbidden = ['electron', 'src/modules/', 'src/dashboard', 'ipcRenderer', 'require(', 'localStorage'];

  for (const page of pages) {
    const full = path.join(DOCS_ROOT, page);
    assert.ok(fs.existsSync(full), `${page} is missing`);
    const content = fs.readFileSync(full, 'utf8');
    for (const token of forbidden) {
      assert.ok(!content.includes(token), `${page} references ${token}`);
    }
  }
});

test('public docs pages: term and path pages exist for every published item', () => {
  const glossary = readJson('landing/orbit-docs/src/data/public-glossary.json');
  const atlas = readJson('landing/orbit-docs/src/data/public-atlas-paths.json');
  const termPage = fs.readFileSync(path.join(DOCS_ROOT, 'src/pages/glossary/[slug].astro'), 'utf8');
  const pathPage = fs.readFileSync(path.join(DOCS_ROOT, 'src/pages/atlas/[slug].astro'), 'utf8');

  // getStaticPaths maps straight off the export, so route coverage is the
  // export's own count rather than a hand-maintained list.
  assert.match(termPage, /getStaticPaths/);
  assert.match(termPage, /entries\.map/);
  assert.match(pathPage, /getStaticPaths/);
  assert.match(pathPage, /paths\.map/);
  assert.ok(glossary.entries.every((entry) => typeof entry.slug === 'string' && entry.slug.length > 0));
  assert.ok(atlas.paths.every((item) => typeof item.slug === 'string' && item.slug.length > 0));
});

// Since #7831 the map is the interactive Learning Atlas (shared renderer,
// in-page navigation), not a build-time SVG. What this guards is unchanged:
// every path page ships the complete, ordered steps as server-rendered text
// outside the map, so search engines, screen readers and no-JS readers get
// the whole path, and the map only enhances it.
test('public Atlas path: interactive map augments an intact text-equivalent step list', () => {
  const pathPage = fs.readFileSync(path.join(DOCS_ROOT, 'src/pages/atlas/[slug].astro'), 'utf8');
  const mapComponent = fs.readFileSync(path.join(DOCS_ROOT, 'src/components/InteractiveAtlas.astro'), 'utf8');
  const mapScript = fs.readFileSync(path.join(DOCS_ROOT, 'src/lib/interactive-atlas.js'), 'utf8');

  // The map is mounted by its own component...
  assert.match(pathPage, /<InteractiveAtlas pathSlug=\{path\.slug\} \/>/);
  assert.match(mapComponent, /data-atlas-mount/);

  // ...and the full ordered step list is server-rendered on the page itself,
  // in the text region the map's "List view" points to.
  const textRegion = pathPage.indexOf('id="atlas-text"');
  assert.ok(textRegion > pathPage.indexOf('<InteractiveAtlas'), 'the step list must follow the map as page text');
  assert.match(pathPage, /<div class="ga-atlas-text" id="atlas-text" data-atlas-swap="text">/);
  assert.match(pathPage, /<ol class="ga-steps" id="path-steps"/);
  assert.match(pathPage, /path\.steps\.map\(\(step, index\)/, 'every step, in order');
  assert.match(pathPage, /Why this matters here/);
  assert.doesNotMatch(mapComponent, /ga-steps/, 'the step list must not live inside the map component');
  assert.match(mapScript, /href="#atlas-text">List view</);

  // In-page navigation must bring the target page's real text along with the
  // map, or the text below would describe a different path than the map.
  assert.match(mapScript, /\[data-atlas-swap\]/);
  assert.match(mapScript, /DOMParser/);
});

test('public docs data: held-back content is stated, not dropped', () => {
  const glossary = readJson('landing/orbit-docs/src/data/public-glossary.json');
  const atlas = readJson('landing/orbit-docs/src/data/public-atlas-paths.json');

  assert.ok(glossary.exclusionSummary.length > 0, 'exclusion reasons must be published with the data');
  for (const bucket of glossary.exclusionSummary) {
    assert.ok(bucket.classification, 'exclusion bucket needs a classification');
    assert.ok(bucket.reason, 'exclusion bucket needs a stated reason');
    assert.ok(bucket.count > 0, 'exclusion bucket needs a count');
  }

  for (const held of atlas.heldPaths) {
    assert.ok(held.title, 'a held Atlas path must still be named');
    assert.ok(held.reason, 'a held Atlas path must state why it is held');
  }

  const indexPage = fs.readFileSync(path.join(DOCS_ROOT, 'src/pages/glossary/index.astro'), 'utf8');
  assert.match(indexPage, /exclusionSummary/, 'the glossary index must render the exclusion counts');
});
