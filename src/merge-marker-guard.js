import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import chokidar from 'chokidar';
import { orbitDir } from './paths.js';

let activeWatcher = null;
let activeTimers = new Map();
let activeProjectRoot = null;
let activeOnIncident = null;

function orbitHome() {
  return process.env.ORBIT_HOME || orbitDir;
}

function normalizeSlashes(value) {
  return String(value || '').replace(/\\/g, '/');
}

function projectSlug(projectRoot) {
  return basename(resolve(projectRoot || process.cwd()));
}

function protectedWatchTargets(projectRoot) {
  const root = resolve(projectRoot);
  return [
    join(root, 'context'),
    join(root, 'CLAUDE.md'),
    join(root, 'COMPLETION_LOG.md'),
  ];
}

function isProtectedPath(filePath, projectRoot) {
  const root = resolve(projectRoot);
  const absolute = resolve(filePath);
  const rel = normalizeSlashes(relative(root, absolute));
  if (!rel || rel.startsWith('../') || rel === '..' || resolve(root, rel) !== absolute) return false;
  const comparableRel = process.platform === 'win32' ? rel.toLowerCase() : rel;
  if (comparableRel === (process.platform === 'win32' ? 'claude.md' : 'CLAUDE.md')) return true;
  if (comparableRel === (process.platform === 'win32' ? 'completion_log.md' : 'COMPLETION_LOG.md')) return true;
  const contextName = process.platform === 'win32' ? 'context' : 'context';
  return comparableRel === contextName || comparableRel.startsWith(`${contextName}/`);
}

function markerLineNumbers(content) {
  const found = {
    start: false,
    middle: false,
    end: false,
  };
  const lines = [];
  let inDiffFence = false;
  String(content).split(/\r?\n/).forEach((line, index) => {
    if (/^```\s*diff\b/i.test(line)) {
      inDiffFence = true;
      return;
    }
    if (inDiffFence && /^```\s*$/.test(line)) {
      inDiffFence = false;
      return;
    }
    if (inDiffFence) return;
    if (/^<<<<<<< /.test(line)) {
      found.start = true;
      lines.push(index + 1);
    } else if (/^=======$/.test(line)) {
      found.middle = true;
      lines.push(index + 1);
    } else if (/^>>>>>>> /.test(line)) {
      found.end = true;
      lines.push(index + 1);
    }
  });
  return found.start && found.middle && found.end
    ? { hasMarkers: true, markerLines: lines }
    : { hasMarkers: false, markerLines: [] };
}

export function scanContentForMergeMarkers(content) {
  return markerLineNumbers(String(content ?? ''));
}

export function scanForMergeMarkers(filePath) {
  const content = readFileSync(filePath, 'utf8');
  return scanContentForMergeMarkers(content);
}

function backupPrefixFor(filePath, projectRoot) {
  const root = resolve(projectRoot);
  const rel = normalizeSlashes(relative(root, resolve(filePath)));
  return rel.replace(/\//g, '_');
}

function findRecentBackup(filePath, projectRoot) {
  const slug = projectSlug(projectRoot);
  const dir = join(orbitHome(), 'backups', slug);
  if (!existsSync(dir)) return null;
  const prefix = `${backupPrefixFor(filePath, projectRoot)}.`;
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  let newest = null;
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(prefix) || !name.endsWith('.bak')) continue;
    const fullPath = join(dir, name);
    const stats = statSync(fullPath);
    if (stats.mtimeMs < cutoff) continue;
    if (!newest || stats.mtimeMs > newest.mtimeMs) {
      newest = { path: fullPath, mtimeMs: stats.mtimeMs };
    }
  }
  return newest?.path || null;
}

function writeIncident({ filePath, markerLines, projectRoot }) {
  const logsDir = join(orbitHome(), 'logs');
  mkdirSync(logsDir, { recursive: true });
  const entry = JSON.stringify({
    timestamp: new Date().toISOString(),
    projectSlug: projectSlug(projectRoot),
    filePath: resolve(filePath),
    markerLines,
  });
  appendFileSync(join(logsDir, 'merge-marker-incidents.log'), `${entry}\n`, 'utf8');
}

function reportIncident(filePath, scan, projectRoot) {
  const absolute = resolve(filePath);
  console.error(`[merge-marker-guard] Conflict markers detected in ${absolute} at lines ${scan.markerLines.join(', ')}`);
  const recentBackup = findRecentBackup(absolute, projectRoot);
  if (recentBackup) {
    console.error(`[merge-marker-guard] Recent backup available. Recommended restore command: Copy-Item -LiteralPath "${recentBackup}" -Destination "${absolute}"`);
  }
  writeIncident({ filePath: absolute, markerLines: scan.markerLines, projectRoot });
  if (typeof activeOnIncident === 'function') {
    activeOnIncident({
      type: 'merge-marker-incident',
      project: projectSlug(projectRoot),
      filePath: absolute,
      markerLines: scan.markerLines,
      recentBackup,
    });
  }
}

function scheduleScan(filePath) {
  const absolute = resolve(filePath);
  if (!activeProjectRoot || !isProtectedPath(absolute, activeProjectRoot)) return;
  if (activeTimers.has(absolute)) clearTimeout(activeTimers.get(absolute));
  activeTimers.set(absolute, setTimeout(() => {
    activeTimers.delete(absolute);
    try {
      if (!existsSync(absolute)) return;
      const scan = scanForMergeMarkers(absolute);
      if (scan.hasMarkers) reportIncident(absolute, scan, activeProjectRoot);
    } catch (err) {
      console.error(`[merge-marker-guard] Failed to scan ${absolute}: ${err.message}`);
    }
  }, 500));
}

export function startMergeMarkerGuard({ projectRoot, onIncident } = {}) {
  if (!projectRoot) throw new Error('startMergeMarkerGuard requires projectRoot');
  stopMergeMarkerGuard();
  activeProjectRoot = resolve(projectRoot);
  activeOnIncident = onIncident || null;
  activeWatcher = chokidar.watch(protectedWatchTargets(activeProjectRoot), {
    ignoreInitial: true,
    persistent: false,
    awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
  });
  activeWatcher.on('add', scheduleScan);
  activeWatcher.on('change', scheduleScan);
  activeWatcher.on('error', err => {
    console.error(`[merge-marker-guard] Watcher error: ${err.message}`);
  });
  return activeWatcher;
}

export function stopMergeMarkerGuard() {
  for (const timer of activeTimers.values()) clearTimeout(timer);
  activeTimers = new Map();
  if (activeWatcher) {
    const watcher = activeWatcher;
    activeWatcher = null;
    try { watcher.close(); } catch { /* ignore */ }
  }
  activeProjectRoot = null;
  activeOnIncident = null;
}

export const __mergeMarkerGuardInternals = {
  isProtectedPath,
  protectedWatchTargets,
  scanContentForMergeMarkers,
};
