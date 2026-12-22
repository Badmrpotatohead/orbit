// ── Studio map scanner ───────────────────────────────────────────────────
// Powers GET /studio-map — the live data feed for the Planetarium app
// (src/planetarium/index.html, ORBIT mode).
//
// Ported from orrery/generate-studio.mjs (now a stale fork). Reads the live
// Orbit config + walks each registered project on disk and returns the SAME
// JSON shape generate-studio.mjs wrote to studio-data.json, so index.html
// consumes it unchanged.
//
// SECURITY: the returned object is whitelisted by construction. Every field
// below is display-only — project display names, computed counts/metrics,
// status, and a bounded set of top-level subdirectory names (moons) that the
// visualization renders. It NEVER returns raw config.json contents (tokens,
// project IDs, deploy hooks, secrets), absolute filesystem paths, or full
// recursive directory listings. The `source` field is deliberately a constant
// marker, not the on-disk config path.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { isAsarPathSegment } from './no-asar-fs.js';
import { parseCompletionEntriesInWorker } from './parser.js';

const SKIP = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', '.astro', '.cache',
  'coverage', '.vercel', '.turbo', '.expo', '.gradle', '.idea', '.vscode',
  '__pycache__', '.claude', 'context', '.orbit', 'release', 'releases', '.firebase',
]);
const MAX_FILES_PER_PROJECT = 6000; // counting cap — keeps the scan fast
const MAX_DEPTH = 5;
const MAX_MOONS = 7;

const CACHE_TTL_MS = 30_000;
let _cache = null;        // { data, expires }

function walk(dir, depth, acc) {
  if (depth > MAX_DEPTH || acc.files >= MAX_FILES_PER_PROJECT) return acc;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    if (acc.files >= MAX_FILES_PER_PROJECT) break;
    if (e.name.startsWith('.') && depth > 0) continue;
    if (e.isDirectory() && !isAsarPathSegment(path.join(dir, e.name))) {
      if (SKIP.has(e.name)) continue;
      walk(path.join(dir, e.name), depth + 1, acc);
    } else if (e.isFile()) {
      acc.files++;
      try {
        const m = statSync(path.join(dir, e.name)).mtimeMs;
        if (m > acc.latest && m <= Date.now() + 86400e3) acc.latest = m;
      } catch { /* ignore */ }
    }
  }
  return acc;
}

function detectStack(projPath) {
  const stack = new Set();
  const pkgPath = path.join(projPath, 'package.json');
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const has = (n) => Object.keys(deps).some((d) => d === n || d.startsWith(n + '/') || d.includes(n));
    if (has('next')) stack.add('Next.js');
    else if (has('react')) stack.add('React');
    if (has('electron')) stack.add('Electron');
    if (has('@capacitor')) stack.add('Capacitor');
    if (has('firebase')) stack.add('Firebase');
    if (has('express')) stack.add('Express');
    if (has('stripe')) stack.add('Stripe');
    if (has('pg') || has('postgres') || has('@neondatabase')) stack.add('Postgres');
    if (has('three')) stack.add('Three.js');
    if (stack.size === 0) stack.add('Node');
  } catch {
    // no package.json — peek for other markers
    try {
      const names = readdirSync(projPath);
      if (names.some((n) => n.endsWith('.py'))) stack.add('Python');
      else if (names.some((n) => n === 'project.godot')) stack.add('Godot');
      else if (names.some((n) => n.endsWith('.html'))) stack.add('HTML');
      else stack.add('?');
    } catch { stack.add('?'); }
  }
  return [...stack].slice(0, 4);
}

function countPrompts(projPath, logName) {
  try {
    return parseCompletionEntriesInWorker(
      path.join(projPath, logName || 'COMPLETION_LOG.md'),
      0,
      undefined,
      { skipNotesSanitize: true },
    ).length;
  } catch { return 0; }
}

function scanProject(key, cfg) {
  const p = cfg.path;
  if (!p || typeof p !== 'string') return null;
  let exists = false;
  try { exists = statSync(p).isDirectory(); } catch { /* missing */ }
  if (!exists) return null;

  const acc = walk(p, 0, { files: 0, latest: 0 });
  const promptsLogged = countPrompts(p, cfg.completion_log);
  const promptsCounter = Number(cfg.nextPromptNumber) || 0;
  const prompts = Math.max(promptsLogged, promptsCounter > 1 ? promptsCounter - 1 : 0);

  // moons = real top-level subdirectories, ranked by direct child count.
  // Only top-level relative names + a count — never absolute paths or a
  // recursive listing.
  let moons = [];
  try {
    moons = readdirSync(p, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !SKIP.has(e.name) && !e.name.startsWith('.'))
      .map((e) => {
        let n = 0;
        try { n = readdirSync(path.join(p, e.name)).length; } catch { /* ignore */ }
        return { name: e.name, items: n };
      })
      .sort((a, b) => b.items - a.items)
      .slice(0, MAX_MOONS);
  } catch { /* ignore */ }

  const integrations =
    (cfg.railway || cfg.railwayProjectId ? 1 : 0) +
    (cfg.vercelProjectId || cfg.vercel_project_id ? 1 : 0) +
    (cfg.sentry_org_slug ? 1 : 0) +
    (Array.isArray(cfg.servers) ? cfg.servers.length : 0) +
    (cfg.vercelDeployHookUrl ? 1 : 0);

  let status = cfg.status || 'paused';
  const progress = Number(cfg.progress) || 0;
  if (progress >= 100) status = 'shipped';

  // Whitelisted, display-only projection — built field by field so nothing
  // from the raw config object can leak through.
  return {
    id: key,
    name: cfg.display_name || key,
    status,
    progress,
    color: cfg.color || '#888888',
    prompts,
    files: acc.files,
    sizeMetric: Math.max(prompts, Math.round(acc.files / 4), 1),
    lastActivity: acc.latest ? new Date(acc.latest).toISOString() : (cfg.last_drift_check || cfg.created_at || null),
    stack: detectStack(p),
    moons,
    integrations,
    group: cfg.group || null,
    created: cfg.created_at || null,
  };
}

// Build the studio map from a config object (live, never cached at this level).
export function buildStudioMap(config) {
  const HUB_KEY = 'orbit';
  const projects = [];
  let hub = { name: 'Mission Control', subtitle: 'Orbit — the studio hub' };
  const skipped = [];

  for (const [key, cfg] of Object.entries(config?.projects || {})) {
    if (!cfg || typeof cfg !== 'object') continue;
    if (cfg.hiddenUntilBuilt) { skipped.push(key + ' (hidden)'); continue; }
    const scanned = scanProject(key, cfg);
    if (!scanned) { skipped.push(key + ' (path missing)'); continue; }
    if (key === HUB_KEY) {
      hub = {
        name: 'Mission Control',
        subtitle: 'Orbit — every project here is built through it',
        prompts: scanned.prompts,
        progress: scanned.progress,
        lastActivity: scanned.lastActivity,
        stack: scanned.stack,
        moons: scanned.moons,
      };
      continue; // the hub is the star, not a planet
    }
    projects.push(scanned);
  }

  projects.sort((a, b) => b.sizeMetric - a.sizeMetric);

  return {
    generatedAt: new Date().toISOString(),
    // Deliberately NOT the on-disk config path — a constant marker so the
    // shape matches studio-data.json without leaking a filesystem path.
    source: 'orbit-live',
    hub,
    sunProject: 'Orbit',
    projects,
    skipped,
  };
}

// Cached entry point used by the route. Re-scans at most once per CACHE_TTL_MS.
export function getStudioMap(config) {
  const now = Date.now();
  if (_cache && _cache.expires > now) return _cache.data;
  const data = buildStudioMap(config);
  _cache = { data, expires: now + CACHE_TTL_MS };
  return data;
}
