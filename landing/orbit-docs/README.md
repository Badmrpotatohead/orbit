# Orbit Docs

Documentation site for **Orbit by Sivants** — the solo developer's mission control. Built with [Astro](https://astro.build) + [Starlight](https://starlight.astro.build), themed to the Sivants Studio brand, and configured to live at **`orbitdev.app/docs`**.

## Develop

```sh
npm install
npm run dev      # http://localhost:4321/docs
```

## Build

```sh
npm run build    # static output to ./dist
npm run preview  # preview the production build at /docs
```

Configured with `site: 'https://orbitdev.app'` and `base: '/docs'`, so every page URL and asset path is prefixed with `/docs`.

## Deploy at orbitdev.app/docs

### Option A — drop into the orbitdev.app site (simplest, no extra config)

Because the site is built with `base: '/docs'`, its files and URLs line up exactly with a `/docs` folder in the marketing site's static output:

1. `npm run build` here.
2. Copy the entire `dist/` into the orbitdev.app Astro project's `public/docs/` folder.
3. Commit and deploy orbitdev.app as usual. The docs serve at `orbitdev.app/docs` with no rewrites.

Re-run these three steps (scriptable) whenever the docs change.

### Option B — separate Vercel project + rewrite (keeps repos decoupled)

1. Deploy this repo as its own Vercel project (preset: Astro, output: `dist`). Add a `vercel.json` here so the based files self-serve:
   ```json
   { "rewrites": [{ "source": "/docs/:path*", "destination": "/:path*" }] }
   ```
2. On the **orbitdev.app** Vercel project, proxy the path:
   ```json
   { "rewrites": [{ "source": "/docs/:path*", "destination": "https://<this-deployment>.vercel.app/docs/:path*" }] }
   ```
   The browser URL stays `orbitdev.app/docs/...`; assets and links all resolve through the proxy.

## Add a link from the marketing site

The orbitdev.app landing page is a separate project — add a nav/footer link there pointing to `/docs` so visitors can reach these.

## Structure

- `astro.config.mjs` — site + base config, and the full sidebar (Getting Started, Concepts, How-to, Reference, Troubleshooting).
- `src/content/docs/` — all pages as Markdown / MDX, mirroring the sidebar.
- `src/styles/orbit.css` — Sivants Studio brand theme (cream `#fbf9f4`, amber `#8d4b00`, Plus Jakarta Sans + JetBrains Mono).
- `src/assets/`, `public/` — wordmark and favicon.

## Source of truth

Content is derived from Orbit's feature registry (`context/core/orbit-reference-v2.md`). When a feature ships, update the reference, then reconcile the matching page here.
