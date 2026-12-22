// Prompt #6065 — route-auth-tier inventory snapshot (Cleanup S1.6, safety-net
// series 6 of 6).
//
// SNAPSHOT ONLY. This test extracts every app.get/post/patch/delete/put(...)
// registration across src/server.js and src/routes/*.js — method, path, and
// its middleware/guard-name chain — and diffs it against the committed
// snapshot at tests/fixtures/route-auth-inventory.json. It exists purely to
// make an eventual "make auth guards uniform" pass (cleanup Series 6+) a
// reviewable diff against known-good current reality, NOT to judge whether
// any given route's guards are correct. It changes no route and no guard.
//
// Regenerate after an intentional route/guard change:
//   ROUTE_AUTH_INVENTORY_REGEN=1 node --test tests/route-auth-inventory-6065.test.mjs
//
// Extraction method: see tests/helpers/route-auth-inventory-extract.mjs for
// the full rationale (a real acorn AST, not regex/line scanning, because the
// terminal handler body can contain top-level commas that would fool a
// paren-depth regex). That file also documents scope: only direct
// `app.<method>(...)` calls are covered. This repo has no `express.Router()`
// sub-router indirection anywhere in src/server.js or src/routes/*.js as of
// this snapshot (asserted below) — every route module wires up routes
// through a `mount*Routes({ app, ... })` factory that calls straight through
// to the shared Express app instance, so that pattern is fully covered.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { extractRouteAuthInventory, listRouteSourceFiles } from './helpers/route-auth-inventory-extract.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOT_PATH = join(root, 'tests', 'fixtures', 'route-auth-inventory.json');

const REGEN_HINT = 'Regenerate with: ROUTE_AUTH_INVENTORY_REGEN=1 node --test tests/route-auth-inventory-6065.test.mjs';

function routeIdentity(route) {
  return `${route.method} ${route.path} (${route.file})`;
}

function inventoryDriftMessage(live, snapshot) {
  const liveByRoute = new Map(live.map((route) => [routeIdentity(route), route]));
  const snapshotByRoute = new Map(snapshot.map((route) => [routeIdentity(route), route]));
  const added = [...liveByRoute.keys()].filter((key) => !snapshotByRoute.has(key));
  const removed = [...snapshotByRoute.keys()].filter((key) => !liveByRoute.has(key));
  const changed = [...liveByRoute.keys()].filter((key) => {
    const before = snapshotByRoute.get(key);
    return before && JSON.stringify(liveByRoute.get(key)) !== JSON.stringify(before);
  });
  const lines = [
    'Live route extraction differs from the committed snapshot; review authorization changes before regenerating.',
    `Added routes: ${added.length}${added.length ? ` (${added.join(', ')})` : ''}`,
    `Removed routes: ${removed.length}${removed.length ? ` (${removed.join(', ')})` : ''}`,
    `Changed route metadata/guard chains: ${changed.length}${changed.length ? ` (${changed.join(', ')})` : ''}`,
    REGEN_HINT,
  ];
  return lines.join('\n');
}

const current = extractRouteAuthInventory(root);

test('route-auth inventory matches the committed snapshot', () => {
  if (process.env.ROUTE_AUTH_INVENTORY_REGEN === '1') {
    writeFileSync(SNAPSHOT_PATH, JSON.stringify(current, null, 2) + '\n');
    console.log(`[route-auth-inventory] snapshot regenerated: ${current.length} route registrations`);
    return;
  }
  assert.ok(existsSync(SNAPSHOT_PATH), `route-auth-inventory snapshot missing. ${REGEN_HINT}`);
  const snapshot = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8'));
  if (JSON.stringify(current) !== JSON.stringify(snapshot)) {
    assert.fail(inventoryDriftMessage(current, snapshot));
  }
});

test('snapshot drift explains the authorization-sensitive delta and exact regeneration command', () => {
  const before = [{ method: 'GET', path: '/before', file: 'src/routes/example.js', guards: ['requireAuth'] }];
  const after = [
    { method: 'GET', path: '/before', file: 'src/routes/example.js', guards: ['requireAdmin'] },
    { method: 'POST', path: '/new', file: 'src/routes/example.js', guards: ['requireAuth'] },
  ];
  const message = inventoryDriftMessage(after, before);
  assert.match(message, /Added routes: 1 \(POST \/new/);
  assert.match(message, /Changed route metadata\/guard chains: 1 \(GET \/before/);
  assert.match(message, new RegExp(REGEN_HINT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('every extracted route path is statically resolvable, except the two documented dynamic ones', () => {
  // These two are the only route registrations in the repo (as of this
  // snapshot) whose path is built from a variable rather than a plain
  // string/template literal — both are `for (...) of [static array]` loops
  // registering N routes with a computed suffix. Statically resolving them
  // would require tracing the enclosing loop's iterable, which this
  // extractor deliberately does not attempt (see helpers file). Documented
  // here instead of silently dropped, per the prompt's failure condition.
  const EXPECTED_DYNAMIC = [
    // src/routes/onboarding.js — `for (const assetFile of [...]) app.get(`/${assetFile}`, ...)`
    { method: 'GET', path: '<dynamic:`/${assetFile}`>', file: 'src/routes/onboarding.js' },
    // src/routes/devtools.js — `for (const [path, field] of [...]) app.post(`/api/dev/admin/pixellab-ledger/${path}`, ...)`
    { method: 'POST', path: '<dynamic:`/api/dev/admin/pixellab-ledger/${path}`>', file: 'src/routes/devtools.js' },
    // The Swarm owner operations register start, extend and stop from one fixed array.
    { method: 'POST', path: '<dynamic:`/api/swarms/:id/${action}`>', file: 'src/routes/swarms.js' },
  ];
  const dynamic = current.filter((r) => r.isDynamicPath).map(({ method, path, file }) => ({ method, path, file }));
  assert.deepEqual(
    dynamic,
    EXPECTED_DYNAMIC,
    'The set of dynamically-pathed route registrations changed. If this is a new dynamic route, add it to ' +
      'EXPECTED_DYNAMIC here with a comment explaining why it cannot be statically resolved — do not let it pass silently.',
  );
});

test('no route source files are missed by the file walk (server.js + every non-test src/routes/*.js)', () => {
  // listRouteSourceFiles builds paths with join(), so on Windows they come back
  // separated by backslashes and neither the root strip nor the 'src/...'
  // comparisons below match. Normalise to forward slashes first, or this
  // subtest fails on Windows only — which would make a local pre-push hook
  // running this gate unusable on that platform.
  const toPosix = (value) => value.split('\\').join('/');
  const rootPrefix = `${toPosix(root)}/`;
  const files = listRouteSourceFiles(root).map((f) => toPosix(f).replace(rootPrefix, ''));
  assert.ok(files.includes('src/server.js'));
  const routesDirFiles = readdirSync(join(root, 'src', 'routes')).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js'));
  for (const f of routesDirFiles) {
    assert.ok(files.includes(`src/routes/${f}`), `route file src/routes/${f} not covered by the walk`);
  }
});

test('no src/routes/*.js or src/server.js file uses express.Router() (extraction scope assumption)', () => {
  // If this ever fires, a route file started sub-routing via express.Router()
  // and app.use('/prefix', router) — this extractor only walks direct
  // app.<method>(...) calls and would silently miss routes registered that
  // way. Fix: extend the extractor's callee-matching to also resolve routers
  // mounted via app.use(), not just literal `app`.
  for (const abs of listRouteSourceFiles(root)) {
    const src = readFileSync(abs, 'utf8');
    assert.ok(!/express\.Router\(\)/.test(src), `${abs} uses express.Router() — extraction scope assumption violated, see comment above`);
  }
});

test('proof: a scratch route registration makes the snapshot comparison fail (extraction actually runs live, not cached)', async () => {
  const { extractRoutesFromSource } = await importHelpers();
  const scratchSrc = "app.get('/__scratch_route_for_proof__', requireLocalhost, (req, res) => { res.sendStatus(200); });\n";
  const scratchRoutes = extractRoutesFromSource(scratchSrc, 'scratch.js');
  const withScratch = [...current, ...scratchRoutes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  assert.throws(
    () => assert.deepEqual(withScratch, current),
    assert.AssertionError,
    'adding a scratch route to the live-extracted set should no longer equal the unmodified current inventory — it did, meaning the comparison is not actually sensitive to route changes',
  );
});

async function importHelpers() {
  return import('./helpers/route-auth-inventory-extract.mjs');
}
