// Daily IndexNow submission for the three Sivants marketing sites.
//
// IndexNow tells Bing (and Yandex, Seznam, Naver) that a URL changed, so the
// change is crawled in hours instead of whenever the sitemap is next read.
// ChatGPT search and Copilot answer from Bing's index, so this is how new pages
// reach them quickly.
//
// One job serves all three sites so HereForIt and TellSafe need nothing but a
// key file: each site hosts /<key>.txt, and this route reads each sitemap and
// submits only URLs whose <lastmod> falls inside the look-back window. The
// window is wider than the daily schedule so a missed run is caught by the
// next one; resubmitting an unchanged URL once or twice is harmless.
//
// Runs from the Vercel cron in vercel.json. Vercel sends
// `Authorization: Bearer $CRON_SECRET`; without a matching secret the route
// does nothing, so it cannot be used to spam the IndexNow endpoint.

import type { APIRoute } from 'astro';

export const prerender = false;

const LOOKBACK_MS = 72 * 60 * 60 * 1000;
// IndexNow protocol: at most 10,000 URLs per POST (indexnow.org/documentation).
const BATCH_SIZE = 10_000;
const ORBIT_HOST = 'www.orbitdev.app';
const ENDPOINT = 'https://api.indexnow.org/indexnow';

const SITES = [
  { host: 'www.orbitdev.app', key: 'e1b9b1cff37a1fea4b0afe65c590c08a', sitemaps: ['https://www.orbitdev.app/sitemap-index.xml', 'https://www.orbitdev.app/docs/sitemap-index.xml'] },
  { host: 'www.tellsafe.app', key: 'd1416148fcfd398fe7b8cebaa90bb5e2', sitemaps: ['https://www.tellsafe.app/sitemap.xml'] },
  { host: 'hereforit.app', key: 'd4fac09ad4fc4d38bb51f9b3f582dc0d', sitemaps: ['https://hereforit.app/sitemap.xml'] },
];

type Entry = { loc: string; lastmod?: string };

const tag = (block: string, name: string) =>
  block.match(new RegExp(`<${name}>\\s*([^<]+?)\\s*</${name}>`))?.[1];

/** Read a sitemap (following a sitemap index one level) into loc/lastmod pairs. */
async function readSitemap(url: string, depth = 0): Promise<Entry[]> {
  const res = await fetch(url, { headers: { 'cache-control': 'no-cache' } });
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  const xml = await res.text();
  if (xml.includes('<sitemapindex') && depth === 0) {
    const children = [...xml.matchAll(/<sitemap>([\s\S]*?)<\/sitemap>/g)].map((m) => tag(m[1], 'loc')).filter(Boolean) as string[];
    return (await Promise.all(children.map((c) => readSitemap(c, 1)))).flat();
  }
  return [...xml.matchAll(/<url>([\s\S]*?)<\/url>/g)].map((m) => ({ loc: tag(m[1], 'loc') ?? '', lastmod: tag(m[1], 'lastmod') }));
}

async function submitSite(site: (typeof SITES)[number], now: number, backfill = false) {
  const entries = (await Promise.all(site.sitemaps.map((url) => readSitemap(url)))).flat();
  const urlList = [...new Set(entries
    .filter((e) => e.loc && (backfill || (e.lastmod && now - Date.parse(e.lastmod) <= LOOKBACK_MS && Date.parse(e.lastmod) <= now)))
    .map((e) => e.loc)
    // IndexNow rejects the whole batch if any URL is on another host.
    .filter((loc) => {
      try { return new URL(loc).host === site.host; } catch { return false; }
    }))];
  if (urlList.length === 0) return { host: site.host, scanned: entries.length, submitted: 0 };
  const batches = [];
  for (let offset = 0; offset < urlList.length; offset += BATCH_SIZE) {
    const urls = urlList.slice(offset, offset + BATCH_SIZE);
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ host: site.host, key: site.key, keyLocation: `https://${site.host}/${site.key}.txt`, urlList: urls }),
    });
    const batch = { batch: batches.length + 1, submitted: urls.length, status: res.status };
    console.log('[indexnow:batch]', JSON.stringify({ host: site.host, backfill, ...batch }));
    batches.push(batch);
  }
  return { host: site.host, scanned: entries.length, submitted: urlList.length, batches, urls: urlList };
}

export const GET: APIRoute = async ({ request }) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return new Response('Not found', { status: 404 });
  }
  // Explicit, authenticated, Orbit-only one-off operation. Other sites are not
  // contacted during backfill; the normal cron retains their look-back behavior.
  const flag = new URL(request.url).searchParams.get('backfill');
  if (flag !== null && flag !== ORBIT_HOST) return new Response('Invalid backfill host', { status: 400 });
  const backfill = flag === ORBIT_HOST;
  const sites = backfill ? SITES.filter((site) => site.host === ORBIT_HOST) : SITES;
  const now = Date.now();
  const results = await Promise.all(
    sites.map((site) => submitSite(site, now, backfill).catch((error) => ({ host: site.host, error: String(error) }))),
  );
  console.log('[indexnow]', JSON.stringify(results));
  return new Response(JSON.stringify({ ranAt: new Date(now).toISOString(), results }), {
    headers: { 'content-type': 'application/json' },
  });
};
