#!/usr/bin/env node
// Bundle Sweep (visual-QA harness) source into resources/sweep/ for the Orbit installer.
// Copies Sweep SOURCE only (excluding dev/agent cruft + node_modules) so electron-builder
// packages it. Deps + the Playwright browser are provisioned on FIRST RUN, not staged here.
// Cross-platform: uses Node fs.cpSync instead of robocopy so Mac builds work.
// Mirrors scripts/bundle-image-studio.mjs.
//
// REQUIREMENT: Sweep must be cloned/pulled to ../Sweep (sibling of the Orbit repo),
// or Dispatch must set ORBIT_SWEEP_SOURCE to that canonical sibling. Isolated
// worktrees live under tmp/orbit-release-builds, so the relative sibling of the
// worktree is never Sweep — those builds must receive an explicit source.
// Missing Sweep is a hard failure. Silent skip shipped both platforms without it.

import { execFileSync } from '../src/managed-child-process.js';
import { existsSync, mkdirSync, rmSync, cpSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ORBIT_ROOT = resolve(__dirname, '..');

const EXCLUDE_NAMES = new Set([
  'node_modules', 'out', 'dist', 'logs', '__tmp__', 'pipeline-tests',
  'COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md',
  'AGENTS.md', 'CLAUDE.md', 'CODEX.md', 'GEMINI.md', 'ORBIT.md',
  'ORCHESTRATOR.md', 'AI_README.md', '.mcp.json',
]);

const EXCLUDE_TOP_LEVEL_DIRS = new Set([
  'context',
]);

const EXCLUDE_PATH_SUFFIXES = [join('scripts', 'qa')];
const MAX_STAGED_MB = 60;

export function isSweepCheckout(dir, exists = existsSync) {
  const root = resolve(String(dir || ''));
  return exists(join(root, 'viewer', 'serve.js')) && exists(join(root, 'harness', 'check.js'));
}

export function readGitCommonDir(orbitRoot, { execGit = execFileSync } = {}) {
  try {
    const raw = String(execGit('git', ['rev-parse', '--git-common-dir'], {
      cwd: orbitRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }) || '').trim();
    return raw ? resolve(orbitRoot, raw) : null;
  } catch {
    return null;
  }
}

export function canonicalOrbitRootFromGit(orbitRoot, gitCommonDir) {
  if (!gitCommonDir) return resolve(orbitRoot);
  const common = resolve(orbitRoot, gitCommonDir);
  return basename(common) === '.git' ? dirname(common) : resolve(orbitRoot);
}

export function resolveSweepSource({
  orbitRoot = DEFAULT_ORBIT_ROOT,
  env = process.env,
  argv = process.argv,
  exists = existsSync,
  gitCommonDir = undefined,
} = {}) {
  const argSource = argv.find(arg => arg.startsWith('--source='))?.slice('--source='.length);
  const discoveredCommonDir = gitCommonDir === undefined ? readGitCommonDir(orbitRoot) : gitCommonDir;
  const canonicalRoot = canonicalOrbitRootFromGit(orbitRoot, discoveredCommonDir);
  const candidates = [
    argSource,
    env.ORBIT_SWEEP_SOURCE,
    join(orbitRoot, '..', 'Sweep'),
    join(canonicalRoot, '..', 'Sweep'),
  ].filter(Boolean).map(path => resolve(String(path)));
  const unique = [...new Set(candidates)];
  for (const dir of unique) {
    if (isSweepCheckout(dir, exists)) return { source: dir, found: true, candidates: unique };
  }
  return {
    source: unique[0] || resolve(orbitRoot, '..', 'Sweep'),
    found: false,
    candidates: unique,
  };
}

function stripLongPathPrefix(path) {
  const raw = String(path || '');
  return raw.startsWith('\\\\?\\') ? raw.slice(4) : raw;
}

export function isExcluded(src, sweepSrc) {
  const name = basename(stripLongPathPrefix(src));
  if (name.startsWith('.')) return true;
  if (EXCLUDE_NAMES.has(name)) return true;
  const rel = relative(resolve(stripLongPathPrefix(sweepSrc)), resolve(stripLongPathPrefix(src)));
  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) return false;
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  if (EXCLUDE_TOP_LEVEL_DIRS.has(parts[0] || '')) return true;
  const norm = parts.join(sep);
  for (const suffix of EXCLUDE_PATH_SUFFIXES) {
    if (norm === suffix || norm.endsWith(sep + suffix)) return true;
  }
  return false;
}

function dirSizeBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(full);
    else {
      try { total += statSync(full).size; } catch {}
    }
  }
  return total;
}

export function bundleSweep({
  orbitRoot = DEFAULT_ORBIT_ROOT,
  env = process.env,
  argv = process.argv,
  exists = existsSync,
  gitCommonDir = undefined,
  dest = null,
  pull = env.ORBIT_SWEEP_NO_PULL !== '1' && !argv.includes('--no-pull'),
  log = console,
} = {}) {
  const resolved = resolveSweepSource({ orbitRoot, env, argv, exists, gitCommonDir });
  if (!resolved.found) {
    const looked = resolved.candidates.join(', ');
    log.error(`[bundle-sweep] ERROR: Sweep source not found. Looked at: ${looked || resolved.source}`);
    log.error('[bundle-sweep] Isolated Dispatch builds must set ORBIT_SWEEP_SOURCE to the canonical sibling Sweep checkout (../Sweep next to the Orbit repo).');
    log.error('[bundle-sweep] Clone Sweep as a sibling of the Orbit repo, or pass --source=/path/to/Sweep.');
    return { status: 1, source: resolved.source, found: false, candidates: resolved.candidates };
  }

  const sweepSrc = resolved.source;
  const destination = resolve(dest || env.ORBIT_SWEEP_DESTINATION || join(orbitRoot, 'resources', 'sweep'));

  if (pull) {
    log.log('[bundle-sweep] Pulling latest Sweep from origin...');
    try {
      execFileSync('git', ['pull', '--ff-only'], { cwd: sweepSrc, stdio: 'inherit' });
    } catch (err) {
      log.warn(`[bundle-sweep] WARNING: git pull failed — bundling existing checkout. (${err.message})`);
    }
  }

  log.log('[bundle-sweep] Clearing resources/sweep/ ...');
  if (existsSync(destination)) rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });

  log.log(`[bundle-sweep] Copying Sweep source → ${destination} ...`);
  cpSync(sweepSrc, destination, {
    recursive: true,
    filter: (src) => !isExcluded(src, sweepSrc),
  });

  log.log('[bundle-sweep] Checking staged tree size...');
  const stagedBytes = dirSizeBytes(destination);
  const stagedMB = stagedBytes / (1024 * 1024);
  if (stagedMB > MAX_STAGED_MB) {
    const topEntries = readdirSync(destination)
      .map(name => {
        const full = join(destination, name);
        try {
          const s = statSync(full);
          return { name, bytes: s.isDirectory() ? dirSizeBytes(full) : s.size };
        } catch { return { name, bytes: 0 }; }
      })
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 10);
    log.error(`[bundle-sweep] ERROR: Staged tree is ${stagedMB.toFixed(1)} MB — exceeds ${MAX_STAGED_MB} MB limit.`);
    log.error('[bundle-sweep] Largest top-level entries:');
    for (const { name, bytes } of topEntries) {
      log.error(`[bundle-sweep]   ${name}: ${(bytes / 1024 / 1024).toFixed(1)} MB`);
    }
    return { status: 1, source: sweepSrc, dest: destination, found: true };
  }
  log.log(`[bundle-sweep] Staged tree size: ${stagedMB.toFixed(1)} MB (limit: ${MAX_STAGED_MB} MB) ✓`);
  log.log('[bundle-sweep] Done — resources/sweep/ is ready for electron-builder (source only; deps provisioned on first run).');
  return { status: 0, source: sweepSrc, dest: destination, found: true };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exit(bundleSweep().status);
}
