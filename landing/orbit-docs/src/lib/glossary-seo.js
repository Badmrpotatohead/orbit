// Merges the website-only Glossary additions (src/data/glossary-seo.js) with a
// published entry. The generated entry always wins where both have a value.

import { noindex, relations, seeAlso, terms } from '../data/glossary-seo.js';

export const noindexGlossarySlugs = new Set(Object.keys(noindex));

export function glossaryTermSeo(entry) {
  const extra = terms[entry.slug] || {};
  return {
    answer: extra.answer || entry.shortDef,
    faq: extra.faq || [],
    relation: entry.fullEntry?.orbitRelation || relations[entry.slug] || '',
    seeAlso: seeAlso[entry.slug] || [],
    noindex: noindexGlossarySlugs.has(entry.slug),
  };
}
