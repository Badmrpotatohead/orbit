// ============================================================
// Public Glossary + Learning Atlas — shared page data helpers
// ============================================================
// Reads only the deterministic exports produced by
// `npm run docs:data:build` at the repository root. Nothing here touches the
// Orbit dashboard, Electron, or any runtime module: the website is built from
// static JSON and nothing else.

import glossaryData from '../data/public-glossary.json';
import atlasData from '../data/public-atlas-paths.json';
import atlasMeta from '../data/atlas-paths-meta.json';

const RAW_BASE = String(import.meta.env.BASE_URL || '/');

/** Site base without a trailing slash, e.g. `/docs`. */
export const BASE = RAW_BASE.replace(/\/+$/, '');

export const glossary = glossaryData;
export const atlas = atlasData;

export function glossaryHref(slug) {
  return slug ? `${BASE}/glossary/${slug}/` : `${BASE}/glossary/`;
}

export function atlasHref(slug) {
  return slug ? `${BASE}/atlas/${slug}/` : `${BASE}/atlas/`;
}

export function docsHref(pathname) {
  return `${BASE}/${String(pathname || '').replace(/^\/+/, '')}`;
}

const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

/** Every published entry, A–Z by term. */
export const entries = [...glossary.entries].sort((a, b) => collator.compare(a.term, b.term));

const entriesBySlug = new Map(entries.map((entry) => [entry.slug, entry]));

/** Every published path, in the editorial order of the source draft. */
export const paths = [...atlas.paths].sort((a, b) => a.sourceOrder - b.sourceOrder);

export const categories = [...new Set(entries.map((entry) => entry.category).filter(Boolean))].sort((a, b) =>
  collator.compare(a, b)
);

export const pathCategories = [...new Set(paths.map((item) => item.category).filter(Boolean))].sort((a, b) =>
  collator.compare(a, b)
);

/**
 * Bucket letter for the A–Z rail. Anything that does not start with a Latin
 * letter (".env", "12-factor", "llama.cpp" is fine, "#" is not) collects under
 * "0-9" so no entry can fall out of the index.
 */
export function bucketLetter(term) {
  const first = String(term || '').trim().charAt(0).toUpperCase();
  return /^[A-Z]$/.test(first) ? first : '0-9';
}

export const ALPHABET = ['0-9', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')];

/** Ordered [letter, entries] groups, letters with no entries omitted. */
export function groupedEntries(list = entries) {
  const groups = new Map();
  for (const entry of list) {
    const letter = bucketLetter(entry.term);
    if (!groups.has(letter)) groups.set(letter, []);
    groups.get(letter).push(entry);
  }
  return ALPHABET.filter((letter) => groups.has(letter)).map((letter) => [letter, groups.get(letter)]);
}

/** slug -> the published paths that teach that term, in editorial order. */
export function pathsByTermSlug() {
  const index = new Map();
  for (const path of paths) {
    for (const step of path.steps) {
      const slug = step.resolvedGlossarySlug;
      if (!slug) continue;
      if (!index.has(slug)) index.set(slug, []);
      const bucket = index.get(slug);
      if (!bucket.some((item) => item.slug === path.slug)) bucket.push(path);
    }
  }
  return index;
}

/**
 * Free-text haystack for the client-side filter. Kept to the fields a reader
 * would search by so the rendered attribute stays small on a phone.
 */
export function searchHaystack(entry) {
  return [entry.term, ...(entry.synonyms || []), entry.category, entry.shortDef].filter(Boolean).join(' ').toLowerCase();
}

export function pathSearchHaystack(path) {
  return [path.title, path.category, ...(path.tags || []), ...path.steps.map((step) => step.term)]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

/** Website-only metadata for a path (hand-written description, video id). */
export function pathMeta(slug) {
  return atlasMeta.paths?.[slug] || {};
}

/**
 * One-line description for a path: the hand-written description from
 * atlas-paths-meta.json, else one derived from real data rather than invented.
 */
export function pathBlurb(path) {
  const summary = String(pathMeta(path.slug).description || path.summary || path.description || '').trim();
  if (summary) return summary;
  const first = path.steps[0];
  const last = path.steps[path.steps.length - 1];
  if (!first || !last) return `${path.steps.length} ordered steps.`;
  if (path.steps.length === 1) return `A single step: ${first.term}.`;
  return `${path.steps.length} ordered steps, from ${first.term} to ${last.term}.`;
}

export const glossaryCounts = {
  published: glossary.entryCount,
  source: glossary.sourceEntryCount ?? glossary.entryCount + glossary.blockedTermCount,
  excluded: glossary.blockedTermCount,
  categories: categories.length,
  exclusionSummary: glossary.exclusionSummary || [],
};

export const atlasCounts = {
  published: atlas.pathCount,
  source: atlas.sourcePathCount ?? atlas.pathCount + (atlas.heldPathCount || 0),
  held: atlas.heldPathCount || 0,
  heldPaths: atlas.heldPaths || [],
};
