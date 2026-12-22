// One canonical form for every landing page: absolute, on the site origin, no
// trailing slash (the root stays "/"). Both /faq and /faq/ serve the same page,
// so without this the tag echoed whichever form was requested and Google saw
// two self-canonical copies. The sitemap serializer in astro.config.mjs strips
// the slash the same way so the two always agree.
export function canonicalUrl(pathOrUrl: string, site: URL | undefined): string {
  const url = new URL(pathOrUrl, site ?? 'https://www.orbitdev.app');
  if (url.pathname !== '/') url.pathname = url.pathname.replace(/\/+$/, '');
  url.search = '';
  url.hash = '';
  return url.toString();
}
