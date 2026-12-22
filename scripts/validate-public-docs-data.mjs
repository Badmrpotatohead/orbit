// ============================================================
// Validate the published Glossary + Atlas data and its website routes
// ============================================================
// Catches the two failures the exports can hide: a reference that points at
// nothing, and content that quietly stops being accounted for. Run it after
// `docs:data:build`; it reads only the committed JSON and the Astro page files.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGlossaryStrict } from '../src/glossary/parser.js';
import { parseAtlasPathsMarkdown } from '../src/glossary/atlas-export.js';
import { getInternalOnlyTerms, normalizeVisibilityKey } from '../src/glossary/public-visibility.js';
import { validateAtlasPathsMeta, validateAtlasVideos } from '../landing/orbit-docs/src/lib/atlas-videos.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DOCS_ROOT = path.join(PROJECT_ROOT, 'landing', 'orbit-docs');
const GLOSSARY_JSON = path.join(DOCS_ROOT, 'src', 'data', 'public-glossary.json');
const ATLAS_JSON = path.join(DOCS_ROOT, 'src', 'data', 'public-atlas-paths.json');
const ATLAS_VIDEOS_JSON = path.join(DOCS_ROOT, 'src', 'data', 'atlas-videos.json');
const ATLAS_META_JSON = path.join(DOCS_ROOT, 'src', 'data', 'atlas-paths-meta.json');

const REQUIRED_PAGES = [
  'src/pages/glossary/index.astro',
  'src/pages/glossary/[slug].astro',
  'src/pages/atlas/index.astro',
  'src/pages/atlas/[slug].astro',
];

async function readJson(filePath) {
  return JSON.parse(await fs.readFile(filePath, 'utf8'));
}

export async function validatePublicDocsData() {
  const failures = [];
  const fail = (message) => failures.push(message);

  const glossary = await readJson(GLOSSARY_JSON);
  const atlas = await readJson(ATLAS_JSON);
  const atlasVideos = await readJson(ATLAS_VIDEOS_JSON);
  const atlasMeta = await readJson(ATLAS_META_JSON);

  // ---- Source accounting: nothing may vanish between source and export ----
  const glossarySource = parseGlossaryStrict(
    await fs.readFile(path.join(PROJECT_ROOT, 'context', 'orbit-glossary-v1.md'), 'utf8')
  );
  const atlasSource = parseAtlasPathsMarkdown(
    await fs.readFile(path.join(PROJECT_ROOT, 'context', 'atlas-paths-draft.md'), 'utf8')
  );

  if (glossary.sourceEntryCount !== glossarySource.entries.length) {
    fail(
      `glossary sourceEntryCount ${glossary.sourceEntryCount} does not match the ${glossarySource.entries.length} entries parsed from context/orbit-glossary-v1.md`
    );
  }
  if (glossary.entryCount + glossary.blockedTermCount !== glossary.sourceEntryCount) {
    fail(
      `glossary accounting is off: ${glossary.entryCount} published + ${glossary.blockedTermCount} excluded !== ${glossary.sourceEntryCount} source entries`
    );
  }
  if (glossary.entryCount !== glossary.entries.length) {
    fail(`glossary entryCount ${glossary.entryCount} does not match ${glossary.entries.length} exported entries`);
  }
  if (glossary.blockedTermCount > 0 && glossary.exclusionSummary.length === 0) {
    fail('glossary excludes entries but reports no exclusion reasons');
  }
  const summedExclusions = glossary.exclusionSummary.reduce((total, bucket) => total + bucket.count, 0);
  if (summedExclusions !== glossary.blockedTermCount) {
    fail(`glossary exclusionSummary totals ${summedExclusions}, expected ${glossary.blockedTermCount}`);
  }

  if (atlas.sourcePathCount !== atlasSource.paths.length) {
    fail(
      `atlas sourcePathCount ${atlas.sourcePathCount} does not match the ${atlasSource.paths.length} paths parsed from context/atlas-paths-draft.md`
    );
  }
  if (atlas.pathCount + atlas.heldPathCount !== atlas.sourcePathCount) {
    fail(
      `atlas accounting is off: ${atlas.pathCount} published + ${atlas.heldPathCount} held !== ${atlas.sourcePathCount} source paths`
    );
  }
  if (atlas.heldPathCount !== atlas.heldPaths.length) {
    fail(`atlas heldPathCount ${atlas.heldPathCount} does not match ${atlas.heldPaths.length} listed held paths`);
  }

  // ---- Entry shape and unique routes ----
  const slugs = new Set();
  for (const entry of glossary.entries) {
    if (!entry.term) fail(`a glossary entry has no term (slug ${entry.slug})`);
    if (!entry.slug) fail(`glossary entry "${entry.term}" has no slug, so it has no page`);
    if (!entry.shortDef) fail(`glossary entry "${entry.term}" has no short definition`);
    if (!entry.category) fail(`glossary entry "${entry.term}" has no category, so no filter reaches it`);
    if (slugs.has(entry.slug)) fail(`duplicate glossary slug "${entry.slug}" would collide on one page route`);
    slugs.add(entry.slug);

    for (const reference of entry.goingDeeper || []) {
      if (!/^https?:\/\//i.test(String(reference.url || ''))) {
        fail(`glossary entry "${entry.term}" publishes a non-URL going-deeper reference`);
      }
    }
  }

  // ---- Cross-links must land on a real page ----
  for (const entry of glossary.entries) {
    for (const related of entry.relatedTerms || []) {
      if (related.status === 'resolved') {
        if (!slugs.has(related.slug)) {
          fail(`glossary entry "${entry.term}" links to missing term page "${related.slug}"`);
        }
      } else if (related.status !== 'external-candidate') {
        fail(`glossary entry "${entry.term}" has unexpected related-term status "${related.status}"`);
      } else if (!related.reason) {
        fail(`glossary entry "${entry.term}" has an unresolved relation with no reason`);
      }
    }
  }

  const pathSlugs = new Set();
  for (const item of atlas.paths) {
    if (!item.slug) fail(`atlas path "${item.title}" has no slug`);
    if (pathSlugs.has(item.slug)) fail(`duplicate atlas slug "${item.slug}" would collide on one page route`);
    pathSlugs.add(item.slug);
    if (!item.steps.length) fail(`atlas path "${item.title}" is published with no steps`);

    const orders = item.steps.map((step) => step.order);
    if (orders.some((order, index) => index > 0 && order <= orders[index - 1])) {
      fail(`atlas path "${item.title}" has steps out of order`);
    }

    for (const step of item.steps) {
      if (!step.why) fail(`atlas path "${item.title}" step "${step.term}" has no explanation`);
      if (step.resolvedGlossarySlug && !slugs.has(step.resolvedGlossarySlug)) {
        fail(`atlas path "${item.title}" links step "${step.term}" to missing term page "${step.resolvedGlossarySlug}"`);
      }
    }
  }

  for (const failure of validateAtlasVideos(atlasVideos, pathSlugs)) {
    fail(`atlas videos: ${failure}`);
  }
  for (const failure of validateAtlasPathsMeta(atlasMeta, pathSlugs)) {
    fail(`atlas path metadata: ${failure}`);
  }

  // ---- Nothing internal may reach public data ----
  const publishedJson = JSON.stringify({ entries: glossary.entries, paths: atlas.paths }).toLowerCase();
  for (const internalTerm of getInternalOnlyTerms()) {
    if (publishedJson.includes(internalTerm)) {
      fail(`internal-only term "${internalTerm}" appears in published data`);
    }
  }
  const publishedKeys = new Set(glossary.entries.map((entry) => normalizeVisibilityKey(entry.term)));
  for (const internalTerm of getInternalOnlyTerms()) {
    if (publishedKeys.has(internalTerm)) fail(`internal-only term "${internalTerm}" was published as an entry`);
  }

  // ---- The routes that render all of this must exist ----
  for (const page of REQUIRED_PAGES) {
    try {
      await fs.access(path.join(DOCS_ROOT, page));
    } catch (_err) {
      fail(`missing website route file landing/orbit-docs/${page}`);
    }
  }

  return {
    failures,
    glossaryPublished: glossary.entryCount,
    glossaryExcluded: glossary.blockedTermCount,
    glossarySource: glossary.sourceEntryCount,
    atlasPublished: atlas.pathCount,
    atlasHeld: atlas.heldPathCount,
    atlasSource: atlas.sourcePathCount,
    termPages: slugs.size,
    pathPages: pathSlugs.size,
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isMain) {
  validatePublicDocsData()
    .then((result) => {
      if (result.failures.length > 0) {
        for (const failure of result.failures) console.error(`[public-docs-validate] ${failure}`);
        console.error(`[public-docs-validate] ${result.failures.length} problem(s) found`);
        process.exit(1);
      }
      console.log(
        `[public-docs-validate] ok: ${result.glossaryPublished}/${result.glossarySource} glossary entries published (${result.glossaryExcluded} excluded), ` +
          `${result.atlasPublished}/${result.atlasSource} Atlas paths published (${result.atlasHeld} held); ` +
          `${result.termPages} term pages and ${result.pathPages} path pages will be generated`
      );
    })
    .catch((err) => {
      console.error(`[public-docs-validate] failed: ${err.message}`);
      process.exit(1);
    });
}
