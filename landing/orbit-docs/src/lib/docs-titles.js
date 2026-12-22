// Docs page titles keyed by their public path ("/docs/concepts/sandbox/"), so
// a bare docs path in glossary text can be rendered as a titled link.

import { getCollection } from 'astro:content';

let titles;

export async function docsTitles() {
  if (!titles) {
    const docs = await getCollection('docs');
    titles = new Map(
      docs.map((doc) => [doc.id === 'index' ? '/docs/' : `/docs/${doc.id.replace(/\/index$/, '')}/`, doc.data.title])
    );
  }
  return titles;
}
