/** Shared exclusion policy for watchers that recurse through a project root. */

export const ROOT_WATCH_BOUNDARY_NAMES = Object.freeze(new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '.worktrees',
  'dist',
  'build',
  'out',
  'tmp',
  'temp',
  'coverage',
  '__pycache__',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '.output',
  '.venv',
  'venv',
  'target',
  '.gradle',
  '.parcel-cache',
  '.sass-cache',
  '.nyc_output',
  '.svelte-kit',
]));

export const ROOT_WATCH_BOUNDARY_PREFIXES = Object.freeze([
  '.orbit',
  '.tmp-',
  '.tmp',
]);

const BOUNDARY_NAME_ALTERNATION = [...ROOT_WATCH_BOUNDARY_NAMES]
  .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|');

/** Segment-aware ignore used by every project-root watcher. */
export const PROJECT_WATCH_IGNORED_RE = new RegExp(
  `(?:^|[/\\\\])(?:${BOUNDARY_NAME_ALTERNATION}|\\.orbit(?:[-.][^/\\\\]*)?|\\.tmp-[^/\\\\]*)(?:[/\\\\]|$)`,
  'i',
);

// Compatibility name for the Preview IPC surface.
export const PREVIEW_FILEWATCH_IGNORED_RE = PROJECT_WATCH_IGNORED_RE;

export function isIgnoredWatchSegment(segment) {
  const name = String(segment || '').trim();
  if (!name) return false;
  const lower = name.toLowerCase();
  if (ROOT_WATCH_BOUNDARY_NAMES.has(lower) || ROOT_WATCH_BOUNDARY_NAMES.has(name)) return true;
  return ROOT_WATCH_BOUNDARY_PREFIXES.some(prefix => lower.startsWith(prefix));
}

export function firstIgnoredWatchSegment(candidate) {
  for (const segment of String(candidate || '').split(/[/\\]+/)) {
    if (isIgnoredWatchSegment(segment)) return segment;
  }
  return null;
}

export function projectWatchIgnored(candidate) {
  const path = String(candidate || '');
  if (!path) return false;
  if (PROJECT_WATCH_IGNORED_RE.test(path)) return true;
  return firstIgnoredWatchSegment(path) != null;
}

export function previewFilewatchIgnored(candidate) {
  return projectWatchIgnored(candidate);
}

/**
 * True when `candidate` sits inside an ignored first-level directory of any
 * watch root. Used as the chokidar gate so artifact trees never receive
 * native watch handles.
 */
export function isIgnoredAtWatchRoot(candidate, watchRoots = []) {
  if (projectWatchIgnored(candidate)) return true;
  const abs = String(candidate || '');
  if (!abs || !Array.isArray(watchRoots)) return false;
  for (const root of watchRoots) {
    const base = String(root || '');
    if (!base) continue;
    const prefix = /[/\\]$/.test(base) ? base : `${base}${base.includes('\\') ? '\\' : '/'}`;
    const same = abs === base || abs.toLowerCase() === base.toLowerCase();
    if (same) continue;
    const starts = abs.startsWith(prefix)
      || abs.toLowerCase().startsWith(prefix.toLowerCase());
    if (!starts) continue;
    const relative = abs.slice(base.length).replace(/^[/\\]+/, '');
    const first = relative.split(/[/\\]/)[0];
    if (isIgnoredWatchSegment(first)) return true;
  }
  return false;
}

export function createProjectWatchIgnored(watchRoots = []) {
  const roots = Array.isArray(watchRoots) ? watchRoots.filter(Boolean) : [];
  return (candidate) => isIgnoredAtWatchRoot(candidate, roots);
}
