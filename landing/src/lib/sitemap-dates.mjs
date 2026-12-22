// Build-only source mapping. Dates come from editorial metadata or contentDates,
// never the build clock. Revision snapshots preserve history in shallow clones.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import matter from 'gray-matter';
import { contentDates } from './content-dates.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const date = (value) => value ? new Date(value).toISOString() : undefined;
const newest = (values) => values.filter(Boolean).sort().at(-1);
const sourceDate = (source) => {
  const dates = contentDates(resolve(root, source));
  return date(dates.updated ?? dates.published);
};
const required = (value, route) => {
  if (!value) throw new Error(`Missing editorial date for sitemap route ${route}`);
  return value;
};
const posts = new Map(readdirSync(resolve(root, 'src/content/blog')).filter((f) => /\.mdx?$/.test(f)).map((file) => {
  const { data } = matter(readFileSync(resolve(root, 'src/content/blog', file), 'utf8'));
  return [data.slug ?? file.replace(/\.mdx?$/, ''), date(data.updatedAt ?? data.updated ?? data.publishedAt)];
}));

export function landingLastmod(pathname) {
  if (pathname.startsWith('/blog/')) return required(posts.get(pathname.slice(6)), pathname);
  const page = `src/pages${pathname === '/' ? '/index' : pathname}.astro`;
  const sources = [sourceDate(page)];
  // A new prerendered page can be built before its first Git commit. Omit an
  // unknown editorial date rather than inventing one from the build clock.
  if (pathname === '/start') return newest([...sources, sourceDate('src/content/start-copy.mjs')]);
  if (['/windows', '/mac', '/linux'].includes(pathname)) {
    sources.push(...['src/lib/platforms.ts', 'src/components/PlatformPage.astro', 'src/styles/comparisons.css'].map(sourceDate));
  }
  // Comparison facts and shared rendering can change without a route edit.
  if (['/compare', '/vs/conductor', '/vs/claude-squad'].includes(pathname)) {
    sources.push(...['src/lib/comparisons.ts', 'src/components/ComparisonTable.astro', 'src/components/ComparisonFact.astro', 'src/styles/comparisons.css'].map(sourceDate));
    if (pathname.startsWith('/vs/')) sources.push(sourceDate('src/components/ComparisonPage.astro'));
  }
  if (existsSync(resolve(root, page)) && readFileSync(resolve(root, page), 'utf8').includes('content/site.json')) sources.push(sourceDate('src/content/site.json'));
  if (pathname === '/blog') sources.push(...posts.values());
  return required(newest(sources), pathname);
}

export function docsLastmod(pathname) {
  const slug = decodeURIComponent(pathname).replace(/^\/docs\/?/, '').replace(/\/$/, '') || 'index';
  if (/^(glossary|atlas)(\/|$)/.test(slug)) {
    const section = slug.split('/')[0];
    const data = section === 'glossary' ? 'public-glossary.json' : 'public-atlas-paths.json';
    const page = `orbit-docs/src/pages/${section}/${slug.includes('/') ? '[slug]' : 'index'}.astro`;
    return required(newest([sourceDate(`orbit-docs/src/data/${data}`), sourceDate(page)]), pathname);
  }
  for (const ext of ['md', 'mdx']) {
    const source = `orbit-docs/src/content/docs/${slug}.${ext}`;
    if (!existsSync(resolve(root, source))) continue;
    const { data } = matter(readFileSync(resolve(root, source), 'utf8'));
    const explicit = typeof data.lastUpdated === 'string' || data.lastUpdated instanceof Date ? data.lastUpdated : undefined;
    return required(date(data.updatedAt ?? data.updated ?? explicit) ?? sourceDate(source), pathname);
  }
  throw new Error(`No content source for docs sitemap route ${pathname}`);
}
