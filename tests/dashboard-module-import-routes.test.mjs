// Every ES-module import the dashboard's module graph makes from this origin
// must resolve to a route this server registers.
//
// tests/dashboard-root-asset-routes-7572.test.mjs gates the <script src> and
// <link href> tags in src/dashboard.html. It cannot see one hop further down:
// src/modules/glossary-ui.js (loaded as <script type="module">) statically
// imports `../glossary/atlas-renderer.js`, which the browser requests as
// /glossary/atlas-renderer.js. No route served src/glossary/, so that request
// 404'd, the whole glossary-ui module failed to evaluate, and the Atlas never
// rendered in the desktop dashboard. The website demo's dev server served
// /glossary/ as a workaround, which is how the gap showed. That was the third
// instance of the "browser asset with no route" class (#843-followup, #7572,
// this one), so this gate follows the import graph rather than adding a route
// and moving on.
//
// The walk mirrors collectDashboardRequestRoots in src/server.js (the tunnel
// policy deriver): every served path /a/b.js is read from src/a/b.js, and its
// static `import ... from`, `export ... from`, and literal `import('...')`
// specifiers are resolved against the request URL, exactly as a browser does.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { extractRouteAuthInventory } from './helpers/route-auth-inventory-extract.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(root, 'src');
const DASHBOARD_PATH = join(SRC, 'dashboard.html');
const SNAPSHOT_PATH = join(root, 'tests', 'fixtures', 'route-auth-inventory.json');

const REGEN_HINT =
  'Register the route in src/server.js (match /modules/:file: filename validation, no separators) and regenerate the snapshot: '
  + 'ROUTE_AUTH_INVENTORY_REGEN=1 node --test tests/route-auth-inventory-6065.test.mjs';

const STATIC_IMPORT = /\b(?:import|export)\s+(?:[^;'"`]+?\s+from\s+)?['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*['"]([^'"`]+)['"]\s*\)/g;
const MODULE_SCRIPT_SRC = /<script\b(?=[^>]*\btype\s*=\s*["']module["'])[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi;
const INLINE_MODULE_SCRIPT = /<script\b(?=[^>]*\btype\s*=\s*["']module["'])(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;

// Same-origin request path for a specifier, or null for bare specifiers
// (import maps / CDN), absolute URLs and data: URLs — not this server's to serve.
function resolveSpecifier(specifier, basePath) {
  if (!/^(?:\/|\.\/|\.\.\/)/.test(specifier) || specifier.startsWith('//')) return null;
  return new URL(specifier, `http://orbit.local${basePath}`).pathname;
}

function importSpecifiers(source) {
  return [...source.matchAll(STATIC_IMPORT), ...source.matchAll(DYNAMIC_IMPORT)].map((m) => m[1]);
}

// Entry points: <script type="module" src> plus imports inside inline module scripts.
function moduleEntryPaths(html) {
  const markup = html.replace(/<!--[\s\S]*?-->/g, '');
  const paths = new Set();
  for (const m of markup.matchAll(MODULE_SCRIPT_SRC)) {
    const p = resolveSpecifier(/^[./]/.test(m[1]) ? m[1] : `./${m[1]}`, '/dashboard.html');
    if (p) paths.add(p);
  }
  for (const m of markup.matchAll(INLINE_MODULE_SCRIPT)) {
    for (const spec of importSpecifiers(m[1])) {
      const p = resolveSpecifier(spec, '/dashboard.html');
      if (p) paths.add(p);
    }
  }
  return [...paths].sort();
}

// Breadth-first over the served module graph. Returns every request path the
// browser makes, each with the module that imported it.
function walkModuleGraph(entryPaths, readSource) {
  const edges = new Map(entryPaths.map((p) => [p, '/dashboard.html']));
  const queue = [...entryPaths];
  while (queue.length) {
    const requestPath = queue.shift();
    const source = readSource(requestPath);
    if (source === null) continue;
    for (const spec of importSpecifiers(source)) {
      const next = resolveSpecifier(spec, requestPath);
      if (!next || edges.has(next)) continue;
      edges.set(next, requestPath);
      queue.push(next);
    }
  }
  return edges;
}

function readServedSource(requestPath) {
  const filePath = resolve(SRC, `.${requestPath}`);
  const rel = relative(SRC, filePath);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  try { return readFileSync(filePath, 'utf8'); } catch { return null; }
}

// Exact paths plus positional :param segments, as in the #7572 gate.
function routeMatcher(routes) {
  const exact = new Set();
  const patterns = [];
  for (const route of routes) {
    if (route.method !== 'GET' || !route.path.startsWith('/')) continue;
    if (route.path.includes(':')) patterns.push(route.path.split('/'));
    else exact.add(route.path);
  }
  return (path) => {
    if (exact.has(path)) return true;
    const segments = path.split('/');
    return patterns.some(
      (pattern) =>
        pattern.length === segments.length
        && pattern.every((segment, i) => (segment.startsWith(':') ? segments[i] !== '' : segment === segments[i])),
    );
  };
}

function unroutedImports(edges, routes) {
  const matches = routeMatcher(routes);
  return [...edges].filter(([path]) => !matches(path)).map(([path, from]) => `${path} (imported by ${from})`);
}

function dashboardGraph() {
  return walkModuleGraph(moduleEntryPaths(readFileSync(DASHBOARD_PATH, 'utf8')), readServedSource);
}

test('every module the dashboard imports, transitively, is a registered GET route', () => {
  const edges = dashboardGraph();
  // Guard the walk itself: if entry extraction or import parsing broke, an
  // empty graph would pass forever.
  assert.ok(edges.has('/modules/glossary-ui.js'), 'glossary-ui.js must be reached as a module entry point');
  assert.equal(
    edges.get('/glossary/atlas-renderer.js'),
    '/modules/glossary-ui.js',
    'the walk must follow glossary-ui.js to its ../glossary/ import — the edge that 404\'d',
  );
  assert.ok(edges.has('/utils/html.js'), 'the walk must follow transitive imports');

  const missing = unroutedImports(edges, extractRouteAuthInventory(root));
  assert.deepEqual(missing, [], `the dashboard module graph imports paths no route serves, so the browser gets a 404: ${missing.join(', ')}. ${REGEN_HINT}`);
});

test('the committed route snapshot also covers the dashboard module graph', () => {
  // The tunnel allowlist test derives registered roots from this snapshot.
  const missing = unroutedImports(dashboardGraph(), JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8')));
  assert.deepEqual(missing, [], `the committed route snapshot lacks routes for module imports: ${missing.join(', ')}. ${REGEN_HINT}`);
});

test('the gate is sensitive: an unrouted transitive import is reported with its importer', () => {
  const sources = {
    '/modules/entry.js': "import { a } from '../nowhere-9999/a.js';\nexport { b } from './b.js';\nconst c = import('/modules/c.js');",
    '/modules/b.js': "import x from 'bare-package';\nimport y from 'https://cdn.example/y.js';",
  };
  const edges = walkModuleGraph(['/modules/entry.js'], (p) => sources[p] ?? null);
  assert.deepEqual([...edges.keys()].sort(), ['/modules/b.js', '/modules/c.js', '/modules/entry.js', '/nowhere-9999/a.js']);

  const routes = [{ method: 'GET', path: '/modules/:file' }];
  assert.deepEqual(unroutedImports(edges, routes), ['/nowhere-9999/a.js (imported by /modules/entry.js)']);

  // Before this change the inventory had no /glossary route; that state must fail.
  assert.deepEqual(
    unroutedImports(new Map([['/glossary/atlas-renderer.js', '/modules/glossary-ui.js']]), routes),
    ['/glossary/atlas-renderer.js (imported by /modules/glossary-ui.js)'],
  );
});

test('/glossary/:file serves flat .js files only — no traversal, no subdirectories', () => {
  const server = readFileSync(join(SRC, 'server.js'), 'utf8');
  const block = server.slice(server.indexOf("app.get('/glossary/:file'"));
  const pattern = new RegExp(block.match(/if \(!\/(.+?)\/\.test\(f\)\)/)[1]);

  for (const ok of ['atlas-renderer.js', 'autolink.js']) assert.ok(pattern.test(ok), `${ok} should be served`);
  for (const bad of ['../server.js', '..\\server.js', 'data/terms.json', 'ui/x.js', '__tests__/x.js', 'atlas-renderer.js.map', 'x.cjs', '']) {
    assert.equal(pattern.test(bad), false, `${JSON.stringify(bad)} must be rejected`);
  }
  assert.match(block.slice(0, 600), /join\(__dirname, 'glossary', f\)/);
});
