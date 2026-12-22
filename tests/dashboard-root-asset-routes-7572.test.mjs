// Prompt #7572 — every static asset src/dashboard.html loads from this origin
// must resolve to a route this server actually registers.
//
// Why this gate exists now (the standing "build the mechanism at the second
// instance" rule — this is the second instance of the class):
//
// src/dashboard.html loads `completion-verdict-reader.cjs` as a root-relative
// script. src/server.js served every other root-level dashboard asset through
// an explicit handler (theme-tokens.css, dashboard.css, dashboard.generated.css,
// glossary.css, boards-panel.css, vendor/*) but had no handler for that one, so
// the request 404'd. The reader is what installs
// `window.OrbitCompletionVerdictAuthority`; with the script missing, the page's
// copy of pipeline-action-policy.cjs captured a null verdict authority, produced
// empty completion evidence for every row, skipped every evidence-keyed branch
// and fell through to 'no-work' — "This job didn't produce any work." — on
// History cards for rows whose commits had already landed on origin/master.
// /queue/all evaluated the same rows in Node (where the reader loads through
// module.require, not the network) and reached commit-positive branches, which
// is exactly the page/feed disagreement #7572 was reported for. The same missing
// route also made the tunnel allowlist treat the path as unroutable
// (tests/tunnel-dashboard-allowlist-5358.test.mjs was failing at HEAD for it).
//
// The rule this gate enforces, so the class cannot come back silently: every
// static <script src>/<link href> the dashboard document loads from this origin
// must resolve to a registered route — either an exact path, or a positional
// match through a :param route such as /modules/:file.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { extractRouteAuthInventory, extractStaticMountPrefixes } from './helpers/route-auth-inventory-extract.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const DASHBOARD_PATH = join(root, 'src', 'dashboard.html');
const SNAPSHOT_PATH = join(root, 'tests', 'fixtures', 'route-auth-inventory.json');

const REGEN_HINT =
  'If the route is intentional, register it in src/server.js (or src/routes/*.js) and regenerate the snapshot: '
  + 'ROUTE_AUTH_INVENTORY_REGEN=1 node --test tests/route-auth-inventory-6065.test.mjs';

// The document markup only. Inline script bodies build HTML as strings at
// runtime (and a couple of them assemble tag text), so matching tags inside
// them would report refs the document never loads and the server never has to
// serve. Comments are dropped for the same reason.
function documentMarkup(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b(?![^>]*\bsrc\s*=)[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
}

// Every <script src="..."> and <link href="..."> reference in the document.
function staticAssetRefs(html) {
  const refs = new Set();
  for (const match of documentMarkup(html).matchAll(/<script\b[^>]*?\bsrc\s*=\s*"([^"]+)"/gi)) refs.add(match[1]);
  for (const match of documentMarkup(html).matchAll(/<link\b[^>]*?\bhref\s*=\s*"([^"]+)"/gi)) refs.add(match[1]);
  return [...refs].sort();
}

// A same-origin request path, or null for references this server is not
// supposed to serve: absolute URLs, protocol-relative URLs, fragments, and
// runtime template placeholders.
function requestPathOf(ref) {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)) return null;
  if (!ref || ref.includes('${')) return null;
  const bare = ref.split('#')[0].split('?')[0];
  if (!bare) return null;
  return bare.startsWith('/') ? bare : `/${bare}`;
}

// Exact paths plus positional :param patterns. The extractor keeps `:file`
// style segments literal in `path`, so /modules/pipeline.js matches
// /modules/:file but /assets/onboarding/x.png does not match /icons/:file.
// Paths under an `app.use('<prefix>', express.static(...))` mount also match:
// /vendor/fonts/fonts.css is served by the /vendor/fonts mount (#7813), which
// the app.<method>-only route inventory cannot see.
function routeMatcher(routes, staticMounts = []) {
  const exact = new Set();
  const patterns = [];
  for (const route of routes) {
    if (!route.path.startsWith('/')) continue; // <dynamic:...> placeholders
    if (route.path.includes(':')) patterns.push(route.path.split('/'));
    else exact.add(route.path);
  }
  return (path) => {
    if (exact.has(path)) return true;
    if (staticMounts.some((prefix) => path.startsWith(`${prefix}/`))) return true;
    const segments = path.split('/');
    return patterns.some(
      (pattern) =>
        pattern.length === segments.length
        && pattern.every((segment, index) => (segment.startsWith(':') ? segments[index] !== '' : segment === segments[index])),
    );
  };
}

function unroutedPaths(refs, routes, staticMounts = []) {
  const matches = routeMatcher(routes, staticMounts);
  return refs.map(requestPathOf).filter((path) => path !== null && !matches(path));
}

function readDashboard() {
  return readFileSync(DASHBOARD_PATH, 'utf8');
}

function readSnapshot() {
  return JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8'));
}

test('#7572 every static asset the dashboard document loads is a registered server route', () => {
  const refs = staticAssetRefs(readDashboard());
  const routes = extractRouteAuthInventory(root);

  // Guard the parse itself: a markup change that stopped the extraction from
  // finding tags would make an empty check pass forever.
  assert.ok(refs.length >= 50, `expected the dashboard to load a substantial static asset set, found ${refs.length}`);
  assert.ok(
    refs.map(requestPathOf).includes('/completion-verdict-reader.cjs'),
    'the completion verdict reader must stay loaded as a static root asset — the page and /queue/all must evaluate the same evidence',
  );

  const missing = unroutedPaths(refs, routes, extractStaticMountPrefixes(root));
  assert.deepEqual(
    missing,
    [],
    `src/dashboard.html loads static assets this server never registers, so the browser gets a 404: ${missing.join(', ')}. ${REGEN_HINT}`,
  );
});

test('#7572 the committed route snapshot also covers every dashboard static asset', () => {
  // The tunnel path policy derives its allowed roots from this snapshot
  // (tests/tunnel-dashboard-allowlist-5358.test.mjs), so the snapshot missing a
  // route is its own failure mode even while the live server has it.
  const refs = staticAssetRefs(readDashboard());
  // Static mounts are not in the snapshot by design (it inventories
  // app.<method> routes only); the tunnel allowlist test supplies them the
  // same way, through staticMountRoots.
  const missing = unroutedPaths(refs, readSnapshot(), extractStaticMountPrefixes(root));
  assert.deepEqual(
    missing,
    [],
    `the committed route snapshot lacks routes for dashboard assets: ${missing.join(', ')}. ${REGEN_HINT}`,
  );
});

test('#7572 the gate is sensitive: an unrouted root asset is reported, externals are ignored', () => {
  const routes = readSnapshot();

  assert.deepEqual(
    unroutedPaths(['definitely-not-a-real-asset-9999.js'], routes),
    ['/definitely-not-a-real-asset-9999.js'],
    'the gate must report a root asset that has no route — otherwise it cannot catch the #7572 class',
  );
  // The whole chain — parse the markup, normalise the ref, match the route — is
  // sensitive, not just the final comparison.
  assert.deepEqual(
    unroutedPaths(staticAssetRefs('<script src="also-not-real-9999.js"></script>'), routes),
    ['/also-not-real-9999.js'],
  );

  // Off-origin and runtime-built references are not this server's to serve.
  assert.equal(requestPathOf('https://cdn.jsdelivr.net/npm/marked@9/marked.min.js'), null);
  assert.equal(requestPathOf('//cdnjs.cloudflare.com/ajax/libs/mermaid/10.9.0/mermaid.min.js'), null);
  assert.equal(requestPathOf('${assetFile}'), null);
  assert.equal(requestPathOf('/theme-tokens.css?v=3#x'), '/theme-tokens.css');

  // The exact ref that regressed is routable in the committed snapshot too.
  assert.equal(unroutedPaths(['completion-verdict-reader.cjs'], routes).length, 0);

  // Static mounts are read from source and credit only paths beneath them.
  const staticMounts = extractStaticMountPrefixes(root);
  assert.ok(staticMounts.includes('/vendor/fonts'), `the /vendor/fonts express.static mount must be extracted, got ${staticMounts.join(', ')}`);
  assert.deepEqual(unroutedPaths(['/vendor/fonts/fonts.css'], routes, staticMounts), []);
  assert.deepEqual(unroutedPaths(['/vendor/fonts/fonts.css'], routes), ['/vendor/fonts/fonts.css'], 'without the mount the font sheet is unrouted');
  assert.deepEqual(
    unroutedPaths(['/vendor/fontsx/a.css', '/vendor/fonts'], routes, staticMounts),
    ['/vendor/fontsx/a.css', '/vendor/fonts'],
    'a mount must not credit a sibling prefix or its own bare path',
  );
});
