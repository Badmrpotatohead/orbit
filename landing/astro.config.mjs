import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';
import remarkGfm from 'remark-gfm';
import vercel from '@astrojs/vercel';
import { landingLastmod } from './src/lib/sitemap-dates.mjs';

// Admin carries noindex, and /pending only redirects to the signup form. The
// billing return pages (#8604) are where Stripe sends people back to; all noindex.
const SITEMAP_EXCLUDED = new Set([
  '/admin', '/pending',
  '/subscription/success', '/subscription/cancelled', '/billing/portal-return',
  '/topup/success', '/topup/cancelled',
]);
// /learn holds the unlisted feature-video pages the onboarding emails link to
// (noindex), so neither the index nor any video page is listed.
const isUnlisted = (pathname) => SITEMAP_EXCLUDED.has(pathname) || pathname === '/learn' || pathname.startsWith('/learn/');

// Every page's canonical tag uses the no-trailing-slash form (see
// src/lib/canonical.ts), so the sitemap must list that same form or Google
// reports the listed URL as an "alternate page".
const stripTrailingSlash = (url) => {
  const u = new URL(url);
  if (u.pathname !== '/') u.pathname = u.pathname.replace(/\/+$/, '');
  return u.toString();
};

export default defineConfig({
  site: 'https://www.orbitdev.app',
  output: 'server',
  adapter: vercel({ webAnalytics: { enabled: true } }),
  integrations: [
    mdx(),
    sitemap({
      filter: (page) => !isUnlisted(new URL(stripTrailingSlash(page)).pathname),
      serialize: (item) => {
        const url = stripTrailingSlash(item.url);
        const lastmod = landingLastmod(new URL(url).pathname);
        return lastmod ? { ...item, url, lastmod } : { ...item, url };
      },
    }),
  ],
  markdown: {
    remarkPlugins: [remarkGfm],
  },
});
