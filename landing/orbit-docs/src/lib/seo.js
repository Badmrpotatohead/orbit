// ============================================================
// Search metadata helpers for the Glossary and Learning Atlas pages
// ============================================================
// Every structured-data value built here must match what the page shows: a
// FAQ answer in JSON-LD is the same text the reader sees, with a docs path
// replaced by the title of the page it links to.

export const SITE = 'https://www.orbitdev.app';

export function absoluteUrl(pathname) {
  return new URL(pathname, SITE).href;
}

/**
 * Meta descriptions over ~160 characters are cut off in results. Keep whole
 * sentences while they fit; otherwise cut at a word boundary.
 */
export function clampDescription(text, max = 160) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const sentences = clean.match(/[^.!?]+[.!?]+(\s|$)/g) || [];
  let kept = '';
  for (const sentence of sentences) {
    if ((kept + sentence).trim().length > max) break;
    kept += sentence;
  }
  if (kept.trim().length >= 60) return kept.trim();
  const cut = clean.slice(0, max - 1);
  return `${cut.slice(0, cut.lastIndexOf(' ')).replace(/[\s,;:–—-]+$/, '')}…`;
}

const DOCS_PATH = /\/docs\/[a-z0-9-]+(?:\/[a-z0-9-]+)*\//g;

/**
 * Split text into plain and link segments. A bare docs path such as
 * "/docs/reference/project-window/" becomes a link whose label is that page's
 * title; a path with no known page stays plain text rather than a dead link.
 */
export function docsLinkSegments(text, titles) {
  const source = String(text || '');
  const segments = [];
  let last = 0;
  for (const match of source.matchAll(DOCS_PATH)) {
    const href = match[0];
    const label = titles.get(href);
    if (!label) continue;
    if (match.index > last) segments.push({ text: source.slice(last, match.index) });
    segments.push({ href, text: label });
    last = match.index + href.length;
  }
  if (last < source.length) segments.push({ text: source.slice(last) });
  return segments;
}

/** The visible text of `docsLinkSegments`, for JSON-LD that must match the page. */
export function docsLinkText(text, titles) {
  return docsLinkSegments(text, titles)
    .map((segment) => segment.text)
    .join('');
}

export function breadcrumbList(items) {
  return {
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.name,
      item: absoluteUrl(item.href),
    })),
  };
}

export function faqPage(faq) {
  return {
    '@type': 'FAQPage',
    mainEntity: faq.map(({ q, a }) => ({
      '@type': 'Question',
      name: q,
      acceptedAnswer: { '@type': 'Answer', text: a },
    })),
  };
}

/** A Starlight head entry carrying JSON-LD; nodes become one @graph. */
export function jsonLdHead(...nodes) {
  const body = nodes.length === 1 ? { '@context': 'https://schema.org', ...nodes[0] } : { '@context': 'https://schema.org', '@graph': nodes };
  return {
    tag: 'script',
    attrs: { type: 'application/ld+json' },
    content: JSON.stringify(body).replace(/</g, '\\u003c'),
  };
}

/** Per-page share card, replacing the site-wide og-default.png from the config head. */
export function ogImageHead(pathname, alt) {
  const url = absoluteUrl(pathname);
  return [
    { tag: 'meta', attrs: { property: 'og:image', content: url } },
    { tag: 'meta', attrs: { property: 'og:image:width', content: '1200' } },
    { tag: 'meta', attrs: { property: 'og:image:height', content: '630' } },
    { tag: 'meta', attrs: { property: 'og:image:alt', content: alt } },
    { tag: 'meta', attrs: { name: 'twitter:image', content: url } },
  ];
}

export const NOINDEX_HEAD = { tag: 'meta', attrs: { name: 'robots', content: 'noindex, follow' } };

/**
 * Starlight titles every page "<title> | Orbit Docs". Past ~60 characters the
 * result is truncated in search results, so long page titles get a shorter
 * <title> while the visible heading keeps the full text.
 */
export function shortTitleHead(title, shortTitle) {
  const suffix = ' | Orbit Docs';
  if (`${title}${suffix}`.length <= 60) return [];
  const short = shortTitle || title;
  return [{ tag: 'title', content: `${short}${suffix}` }];
}
