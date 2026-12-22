// ============================================================
// Orbit — File Watcher (Multi-Project)
// ============================================================
// Watches COMPLETION_LOG.md and context/ for every registered
// project. Debounces at 500ms per project and calls
// onProjectChange(slug) when a file changes.
//
// Prompt queue changes are handled by SQLite (queue.db) — the
// watcher no longer monitors ORCHESTRATOR.md.

import { watch } from 'chokidar';
import { resolve, join, relative, sep } from 'node:path';
import { spawnSync } from './instrumented-child-process.js';
import { statSync, watch as watchDirectory } from 'node:fs';
import { runGitInWorker } from './git-executor.js';
import { isCompletionLogFamilyPath } from './projection-backpressure.js';
import { PROJECT_WATCH_IGNORED_RE } from './filewatch-ignore.js';

/**
 * Directories the project watcher must never descend into. Exported so the
 * regression test can assert it directly — the cost of getting this wrong is
 * invisible at runtime (it shows up only as a slow boot) so it needs a test that
 * fails loudly instead. See the comment at the `ignored:` option for the
 * measurements behind it.
 */
export const WATCHER_IGNORED_RE = PROJECT_WATCH_IGNORED_RE;

/**
 * Every directory under `projectRoot` that contains git-tracked content, at any
 * depth, as lowercase posix-relative strings. `''` (the repo root) is always
 * included. Returns null when the answer cannot be established — callers must
 * then watch everything, exactly as before.
 *
 * WHY a name-based ignore list is not enough: the pattern above only removes
 * directories someone thought to name. Measured across the 26 registered projects
 * on 2026-07-22, the watcher still traversed **144,599 files** after those rules —
 * and Orbit itself was only 12,062 of them. The real weight was elsewhere:
 * imagestudio 81,440 and cindershield 31,418. In imagestudio, git tracks 3,734
 * files while chokidar watched 81,440; a single untracked `tools/` directory held
 * 75,370 of them.
 *
 * Gitignore rules would NOT have caught it — `tools/` is not ignored, merely
 * untracked. Tracked-ness is the discriminator that actually separates source
 * from accumulated artifacts.
 *
 * This is also the regression mechanism behind "it was 15 seconds a few days ago":
 * no code changed, `tools/` just grew, and every file added to it taxed every boot
 * forever.
 */
// Parse `git ls-files -z` output into the set of directories (lowercase posix,
// including '') that contain tracked content at any depth. Pure — shared by the
// sync and async probes so they cannot diverge. Returns null on empty/garbage,
// because a repo reporting zero tracked files is a probe failure or a fresh
// checkout, and watching nothing there would be a silent regression.
function parseTrackedLsFiles(stdout) {
  const text = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout || '');
  const dirs = new Set(['']);
  let any = false;
  for (const entry of text.split('\0')) {
    if (!entry) continue;
    any = true;
    let dir = entry.replace(/\\/g, '/');
    let cut = dir.lastIndexOf('/');
    while (cut > 0) {
      dir = dir.slice(0, cut);
      const key = dir.toLowerCase();
      if (dirs.has(key)) break; // ancestors already recorded
      dirs.add(key);
      cut = dir.lastIndexOf('/');
    }
  }
  return any ? dirs : null;
}

const LS_FILES_ARGS = (projectRoot) => ['-C', projectRoot, 'ls-files', '-z'];
const LS_FILES_OPTS = { encoding: 'buffer', maxBuffer: 128 * 1024 * 1024, timeout: 15_000, windowsHide: true };

export function trackedDirectorySet(projectRoot, { runGit = spawnSync } = {}) {
  try {
    const result = runGit('git', LS_FILES_ARGS(projectRoot), LS_FILES_OPTS);
    if (!result || result.status !== 0 || !result.stdout) return null;
    return parseTrackedLsFiles(result.stdout);
  } catch {
    return null;
  }
}

// Async twin. startWatcher runs one of these per project root, and the 26 calls
// were the last big serial cost on the boot loop: a CPU profile on 2026-07-22 put
// this at 6.4s of spawnSync — 26 short `git ls-files` calls run back-to-back,
// blocking the event loop the whole time. Issued concurrently through async
// execFile, wall time collapses to roughly the slowest single call and none of it
// blocks the loop. Same fail-toward-watching contract: any failure resolves null.
export async function trackedDirectorySetAsync(projectRoot) {
  try {
    const result = await runGitInWorker(projectRoot, LS_FILES_ARGS(projectRoot), {
      ...LS_FILES_OPTS,
      label: 'watcher-tracked-directories',
    });
    if (result.status !== 0 || !result.stdout) return null;
    return parseTrackedLsFiles(result.stdout);
  } catch {
    return null;
  }
}

/**
 * True when `absolutePath` sits in a directory with no git-tracked content.
 * Fails OPEN: an unknown project, or a project whose tracked set could not be
 * built, is never ignored on this basis.
 */
export function isOutsideTrackedTree(absolutePath, projectRoot, trackedDirs, { isDirectory = null } = {}) {
  if (!trackedDirs) return false;
  const rel = relative(projectRoot, absolutePath).replace(/\\/g, '/').toLowerCase();
  if (!rel || rel === '.' || rel.startsWith('../')) return false;
  if (trackedDirs.has(rel)) return false; // a directory holding tracked content, at any depth

  // Directory-ness is REQUIRED, not a nicety. `tools` and `notes.md` are both
  // root-relative names whose parent is the repo root; the first is a 75,370-file
  // artifact tree to drop, the second is a new file to keep. Deciding from the
  // path string alone silently kept every top-level artifact directory.
  let directory = isDirectory;
  if (directory === null) {
    try { directory = statSync(absolutePath).isDirectory(); } catch { return false; } // unknowable -> fail open
  }

  // A directory absent from the tracked set holds no tracked content anywhere
  // beneath it, so the whole subtree is artifacts.
  if (directory) return true;

  // A file is kept when its own directory holds tracked content — this is what
  // lets an agent's brand-new source file still be observed.
  const cut = rel.lastIndexOf('/');
  return !trackedDirs.has(cut > 0 ? rel.slice(0, cut) : '');
}

function normalizeWatchPath(filePath) {
  const normalized = resolve(String(filePath || '')).replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Start watching all registered project files for changes.
 *
 * @param {Record<string, object>} projects
 *   Dict of slug -> project config with defaults applied.
 *   Each project has: { path, completion_log, context_dir }
 * @param {(slug: string, details?: object) => void} onProjectChange
 *   Called with the project slug when any of its files change.
 * @returns {import('chokidar').FSWatcher | null}
 */
export async function startWatcher(projects, onProjectChange, { onObservedWrite = null } = {}) {
  // The watcher paths and slug resolver are fixed at startup, so projection
  // classification must use the same snapshot. The live registry can change
  // while an fs event is queued (for example during external completion sync);
  // reading projects[slug] here would otherwise race a removal/replacement and
  // can dereference an undefined or unrelated project record.
  const entries = Object.entries(projects).map(([slug, project]) => [slug, { ...project }]);
  const projectsBySlug = new Map(entries);

  if (entries.length === 0) {
    console.log('[watcher] No projects configured — nothing to watch.');
    return null;
  }

  // Status/projection invalidation is driven by completion-log writes. Watching
  // every project root (or every context subtree) makes chokidar open one native
  // handle per nested directory and can exceed thousands of handles at idle.
  // Keep this list to the explicit active logs; the shallow native watchers
  // below cover archive rotation without recursive descent.
  const watchPaths = [];
  for (const [, project] of entries) {
    const completionLogPath = join(project.path, project.completion_log);
    watchPaths.push(completionLogPath);
  }

  // Debounce timers per project slug
  const debounceTimers = new Map();

  /**
   * Resolve which project owns a changed file path.
   */
  function resolveSlug(changedPath) {
    const normalized = changedPath.replace(/\\/g, '/');
    for (const [slug, project] of entries) {
      const projectBase = project.path.replace(/\\/g, '/');
      if (normalized.startsWith(projectBase + '/') || normalized.startsWith(projectBase + sep)) {
        return slug;
      }
      // Exact file match
      const logPath = join(project.path, project.completion_log).replace(/\\/g, '/');
      if (normalized === logPath) {
        return slug;
      }
    }
    return null;
  }

  const isProjectionPath = (slug, changedPath) => {
    const project = projectsBySlug.get(slug);
    if (!project) return false;
    const normalized = normalizeWatchPath(changedPath);
    const logPath = normalizeWatchPath(join(project.path, project.completion_log));
    const projectRelative = relative(project.path, changedPath);
    const completionFamily = !projectRelative.startsWith('..') && isCompletionLogFamilyPath(projectRelative);
    return normalized === logPath || completionFamily;
  };

  const debouncedChange = (changedPath, event = 'change') => {
    const atomicMarker = '.orbit-operation-';
    const atomicMarkerIndex = changedPath.lastIndexOf(atomicMarker);
    const logicalPath = atomicMarkerIndex >= 0
      ? changedPath.slice(0, atomicMarkerIndex)
      : changedPath;
    const slug = resolveSlug(logicalPath);
    if (!slug) {
      console.log(`[watcher] Changed file not matched to any project: ${logicalPath}`);
      return;
    }

    if (typeof onObservedWrite === 'function') {
      try { onObservedWrite(slug, { changedPath: logicalPath, event, generated: false }); } catch { /* evidence recording is best effort */ }
    }

    if (!isProjectionPath(slug, logicalPath)) return;

    const existing = debounceTimers.get(slug);
    if (existing) clearTimeout(existing);

    debounceTimers.set(slug, setTimeout(() => {
      debounceTimers.delete(slug);
      const displayPath = logicalPath.split(/[/\\]/).slice(-2).join('/');
      console.log(`[watcher] [${slug}] ${displayPath} changed`);
      onProjectChange(slug, {
        changedPath: logicalPath,
        displayPath,
        source: 'project-watcher',
        event: atomicMarkerIndex >= 0 ? 'change' : event,
      });
    }, 500));
  };

  const watcher = watch(watchPaths, {
    persistent: true,
    ignoreInitial: true,
    ignorePermissionErrors: true,
    awaitWriteFinish: {
      stabilityThreshold: 300,
      pollInterval: 100,
    },
    atomic: true,
    ignored: (candidate, stats) => {
      return PROJECT_WATCH_IGNORED_RE.test(candidate);
    },
  });

  watcher.on('change', path => debouncedChange(path, 'change'));
  watcher.on('add', path => debouncedChange(path, 'add'));
  watcher.on('unlink', path => debouncedChange(path, 'delete'));

  // Chokidar v4 no longer expands glob strings, so a `COMPLETION_LOG.*.md`
  // watch silently misses files created after startup. A shallow native watch
  // on each project root observes only direct children (constant watch-handle
  // cost, no recursive traversal) and filters the dynamic filename family.
  const completionFamilyWatchers = [];
  for (const [, project] of entries) {
    try {
      const familyWatcher = watchDirectory(project.path, { persistent: true }, (event, fileName) => {
        const name = String(fileName || '');
        const logicalName = name.includes('.orbit-operation-')
          ? name.slice(0, name.indexOf('.orbit-operation-'))
          : name;
        if (!isCompletionLogFamilyPath(logicalName)) return;
        debouncedChange(join(project.path, name), event === 'rename' ? 'change' : event);
      });
      familyWatcher.on('error', err => console.warn(`[watcher] completion-log family warning: ${err.message}`));
      completionFamilyWatchers.push(familyWatcher);
    } catch (err) {
      console.warn(`[watcher] completion-log family unavailable for ${project.path}: ${err.message}`);
    }
  }
  const closeChokidar = watcher.close.bind(watcher);
  watcher.close = async () => {
    for (const familyWatcher of completionFamilyWatchers) familyWatcher.close();
    return closeChokidar();
  };
  watcher.on('ready', () => {
    console.log(`[watcher] Watching ${entries.length} project(s) (${watchPaths.length} path(s))`);
  });

  watcher.on('error', (err) => {
    console.warn(`[watcher] Error: ${err.message}`);
  });

  return watcher;
}
