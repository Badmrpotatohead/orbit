/**
 * Shared allowed-root policy for Orbit's file-browser and MCP workspace reads
 * (#7611, #7802).
 *
 * WHY THIS MODULE EXISTS
 * `orbit_read_file` and `orbit_list_files` each carried their own copy of the
 * allowed-root rule, and the rule was simply "~/.orbit plus each registered
 * project path". Two consequences, both observed on the Mac mini on
 * 2026-09-17: a ChatGPT client asked `orbit_list_files` for a Screenshots
 * folder that sits beside the registered projects (its parent `StudioAnchor`
 * is not itself a project) and was refused; and because `orbit_read_file`
 * returned text only, even a readable image could not be viewed.
 *
 * The root rule and the open-time read contract live here once, so HTTP,
 * Apollo, local-tool, and MCP reads cannot drift from each other again.
 *
 * READ vs WRITE
 *   - READ roots  = Orbit data dir, the sandbox dir, the shared workspace
 *                   parent of two or more projects, operator-configured extra
 *                   folders (#7611), and registered project paths.
 *   - WRITE roots = registered project paths plus the canonical global context
 *                   directory. This is deliberately unchanged: no read-side
 *                   widening (workspace parent, extra folders) is reachable
 *                   from `orbit_write_file` / `orbit_delete_file`.
 */

import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';

import { isAsarPathSegment } from './no-asar-fs.js';

/** Settings key holding the operator's explicitly configured read folders. */
export const MCP_READ_EXTRA_FOLDERS_KEY = 'mcpReadExtraFolders';

/** Settings label reused by the refusal payload and the Settings renderer. */
export const EXTRA_FOLDERS_SETTINGS_LABEL = 'Extra folders chats can read';

/** Image extensions returned as MCP image content rather than text. */
export const MCP_IMAGE_MIME_TYPES = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
});

/** Images above this size are refused with the size named (5 MB). */
export const MAX_MCP_IMAGE_BYTES = 5 * 1024 * 1024;

/** Base64 mode for non-image binaries keeps its pre-existing 500 KB ceiling. */
export const MAX_MCP_BASE64_BYTES = 500 * 1024;

/**
 * The transport applies a 10,000-character backstop to every tool result
 * (`MAX_TOOL_RESULT_CHARS` in src/mcp-server.js) and logs it as a handler bug
 * when it fires: on the Mac mini it fired three times on `orbit_list_files`
 * with 18k / 42k / 10.7k character payloads. A page is therefore trimmed here,
 * before serialization, to stay under 9,000 characters.
 *
 * Measured 2026-09-17 on this branch. Reproducible from the committed fixture
 * in tests/mcp-workspace-read-roots-7611 (300 files named
 * `capture-NNNN-screenshot-of-a-window.png`): 8 pages at limit 40, largest page
 * 8,854 chars, none degraded by the transport. The wider probe (`6000 files
 * named capture-NNNNN-screenshot-name.png`, 6,000-entry directory at limit
 * 100): 143 pages, largest 8,935 chars; a 40-entry page is 8,515 chars and a
 * single entry 439. 9,000 therefore fits a normal 40-entry page without
 * trimming while never approaching the 10,000 backstop.
 */
export const MAX_MCP_LIST_RESPONSE_CHARS = 9000;

/** Default and maximum page sizes for `orbit_list_files` (see above). */
export const DEFAULT_MCP_LIST_LIMIT = 40;
export const MAX_MCP_LIST_LIMIT = 100;

/**
 * Upper bound on entries walked in one listing. Measured 2026-09-17: walking
 * 20,000 entries (stat per entry) takes 956 ms and yields a 6,757-char page at
 * limit 40. The cap therefore keeps a pathological directory from stalling the
 * call at roughly a second of work; a listing that reaches it returns
 * `scanTruncated: true` with the limit rather than pretending to be complete.
 * The returned page is bounded independently by MAX_MCP_LIST_RESPONSE_CHARS.
 */
export const MAX_MCP_LIST_SCAN_ENTRIES = 20000;

/** How many allowed roots are spelled out in a refusal message. */
export const MAX_NAMED_ROOTS = 12;

// ── Location safety ──────────────────────────────────────────────────────────

const POSIX_SYSTEM_TREES = Object.freeze([
  '/System', '/Library', '/bin', '/sbin', '/usr', '/etc', '/var', '/private',
  '/boot', '/opt', '/dev', '/proc', '/sys', '/cores', '/tmp', '/Network',
  '/Applications',
]);

/** Rejected as a whole, but their *contents* may be legitimate (volumes). */
const POSIX_CONTAINER_ROOTS = Object.freeze(['/Volumes', '/Users', '/home']);

const CREDENTIAL_DIRS = Object.freeze(['.ssh', '.gnupg', '.aws', '.kube', '.docker', '.config/gh']);

const WINDOWS_HARD_TREES = Object.freeze([
  'C:/Program Files', 'C:/Program Files (x86)', 'C:/ProgramData', 'C:/PerfLogs',
  'C:/Recovery', 'C:/$Recycle.Bin', 'C:/System Volume Information',
]);

/**
 * Canonical path via the OS, not Node's JS walker. The JS `realpathSync` does
 * not follow a junction whose target is a volume GUID, so an allowed root registered under the junction and a read arriving
 * by its real drive path never compared equal and the read was refused.
 */
function nativeRealpath(value) {
  return (realpathSync.native || realpathSync)(value);
}

function toSlashes(value) {
  return String(value ?? '').replace(/\\/g, '/');
}

/**
 * True for a path that is already absolute in either style — a POSIX/UNC path
 * or a Windows drive path. Such a path is kept as written, because
 * `node:path.resolve` would rewrite it into the host's own style
 * (`/Volumes/x` becomes `C:\Volumes\x` on Windows) and make the `platform`
 * option meaningless. Relative input is still resolved against the host cwd.
 */
function isAbsoluteInAnyStyle(value) {
  return /^[a-zA-Z]:[\\/]/.test(value) || /^[\\/]/.test(value);
}

function asAbsolute(value) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return '';
  return isAbsoluteInAnyStyle(trimmed) ? trimmed : resolve(trimmed);
}

/**
 * Case-folded, separator-normalised, trailing-slash-free form used only for
 * containment comparisons. The native path is always what reaches the
 * filesystem. Empty input returns '' rather than the process cwd.
 */
export function normalizePathForComparison(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  let text = toSlashes(asAbsolute(value));
  const unc = text.startsWith('//');
  text = text.replace(/\/{2,}/g, '/');
  if (unc && !text.startsWith('//')) text = `/${text}`;
  while (text.length > 1 && text.endsWith('/')) text = text.slice(0, -1);
  if (/^[a-zA-Z]:$/.test(text)) text += '/';
  return text.toLowerCase();
}

/** True when `target` is `root` itself or lives inside it. */
export function isPathWithinRoot(target, root) {
  const t = normalizePathForComparison(target);
  let r = normalizePathForComparison(root);
  if (!t || !r) return false;
  if (r === '/') return t.startsWith('/');
  if (!r.endsWith('/')) r += '/';
  return t === r.slice(0, -1) || t.startsWith(r);
}

function segments(canonicalPath) {
  return canonicalPath.split('/').filter(Boolean);
}

function isWindowsVolumeRoot(canonicalPath) {
  if (/^[a-z]:\/?$/.test(canonicalPath)) return true;
  // UNC volume root: //host/share and nothing beneath it
  return /^\/\/[^/]+\/[^/]+\/?$/.test(canonicalPath);
}

/**
 * Classifies a location that must never become a read root.
 * Returns a reason string, or null when the location is acceptable.
 */
export function describeUnsafeReadRoot(candidate, { platform = process.platform, homeDir = homedir() } = {}) {
  const c = normalizePathForComparison(candidate);
  if (!c) return 'an unusable path';
  if (c === '/') return 'the filesystem root';

  const home = normalizePathForComparison(homeDir) || normalizePathForComparison(homedir());
  const homeAccount = home ? basename(home) : '';

  if (platform === 'win32') {
    if (isWindowsVolumeRoot(c)) return 'a volume root';
    const windir = normalizePathForComparison(process.env.SystemRoot || process.env.windir || 'C:\\Windows');
    for (const tree of [windir, ...WINDOWS_HARD_TREES]) {
      const t = normalizePathForComparison(tree);
      if (t && isPathWithinRoot(c, t)) return `the system directory ${tree}`;
    }
    if (/^[a-z]:\/(users|documents and settings)$/.test(c)) {
      return 'the container holding user home directories';
    }
    const otherWindowsHome = /^[a-z]:\/users\/([^/]+)/.exec(c);
    if (otherWindowsHome && homeAccount && otherWindowsHome[1] !== homeAccount && otherWindowsHome[1] !== 'shared' && otherWindowsHome[1] !== 'public') {
      return "another user's home directory";
    }
  } else {
    if (isWindowsVolumeRoot(c)) return 'a volume root';
    for (const tree of POSIX_SYSTEM_TREES) {
      if (isPathWithinRoot(c, tree)) return `the system directory ${tree}`;
    }
    for (const container of POSIX_CONTAINER_ROOTS) {
      const canonicalContainer = normalizePathForComparison(container);
      if (c === canonicalContainer) return `${container} as a whole`;
      const prefix = `${canonicalContainer}/`;
      if (!c.startsWith(prefix)) continue;
      const rest = c.slice(prefix.length);
      const account = rest.split('/')[0];
      const deeper = rest.includes('/');
      if (container === '/Volumes') {
        // /Volumes/<name> IS the volume root; a folder inside that volume is
        // an ordinary folder and is judged on its own merits.
        if (!deeper) return `the volume root ${c}`;
        continue;
      }
      // /Users and /home: the first segment is an account, so the child of the
      // container is that account's home directory, not a volume root.
      if (account === homeAccount) {
        if (!deeper) return 'a home directory';
        continue;
      }
      if (account === 'shared') continue;
      return "another user's home directory";
    }
  }

  if (home) {
    if (c === home) return 'a home directory';
    if (isPathWithinRoot(home, c)) return 'a parent of a home directory';
    for (const dir of CREDENTIAL_DIRS) {
      if (isPathWithinRoot(c, `${home}/${dir}`)) return `the credential directory ~/${dir}`;
    }
  }
  return null;
}

/** True when `candidate` is a mount point of a different volume than its parent. */
export function isFilesystemMountPoint(candidate, { statSync: stat = statSync } = {}) {
  try {
    const resolved = resolve(candidate);
    const parent = dirname(resolved);
    if (parent === resolved) return true;
    return stat(resolved).dev !== stat(parent).dev;
  } catch {
    return false;
  }
}

// ── Registered project paths ─────────────────────────────────────────────────

/** Accepts config.projects, an array of {path}, or an array of strings. */
export function projectPathsFrom(projects) {
  const out = [];
  const push = (value) => {
    if (typeof value === 'string' && value.trim()) out.push(resolve(value.trim()));
  };
  if (Array.isArray(projects)) {
    for (const entry of projects) {
      if (typeof entry === 'string') push(entry);
      else if (entry && typeof entry === 'object') push(entry.path);
    }
  } else if (projects && typeof projects === 'object') {
    for (const entry of Object.values(projects)) {
      if (entry && typeof entry === 'object') push(entry.path);
      else if (typeof entry === 'string') push(entry);
    }
  }
  return [...new Set(out)];
}

/**
 * The nearest common parent folder shared by two or more registered projects,
 * or null. This is the folder the caller asked about: the Mac mini's projects
 * are `.../StudioAnchor/<app>` and the Screenshots folder is their sibling, so
 * `.../StudioAnchor` is the root that makes it reachable.
 *
 * Never walks above that parent: the candidate is a prefix of the project
 * paths themselves and is refused outright when it resolves to a volume root,
 * the filesystem root, a home directory, a system directory, or to an existing
 * project path (which would add no reach).
 */
export function resolveSharedWorkspaceParent(projectPaths, options = {}) {
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir || homedir();
  const stat = options.statSync || statSync;
  const paths = (Array.isArray(projectPaths) ? projectPaths : [])
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean)
    .map((p) => asAbsolute(p));
  const unique = [...new Set(paths)];
  if (unique.length < 2) return null;

  const canonical = unique.map(normalizePathForComparison);
  const canonicalSegments = canonical.map(segments);
  let commonCount = canonicalSegments[0].length;
  for (const parts of canonicalSegments.slice(1)) {
    let i = 0;
    while (i < commonCount && i < parts.length && canonicalSegments[0][i] === parts[i]) i += 1;
    commonCount = i;
  }
  if (!commonCount) return null;

  // Rebuild the candidate from the first ORIGINAL path so the message and the
  // filesystem call keep the real casing; only the comparison form is folded.
  // The leading prefix is taken from the comparison form, because joining
  // filtered segments drops it: a Windows drive ("C:/a/b") and a UNC share
  // ("//host/share") must not be rewritten as root-relative paths.
  const nativeSegments = toSlashes(unique[0]).split('/').filter(Boolean).slice(0, commonCount);
  const prefix = canonical[0].startsWith('//') ? '//' : (canonical[0].startsWith('/') ? '/' : '');
  let candidate = `${prefix}${nativeSegments.join('/')}`;
  if (/^[a-zA-Z]:$/.test(candidate)) candidate += '/';
  if (candidate === '/') return null;
  const canonicalCandidate = normalizePathForComparison(candidate);
  if (!canonicalCandidate || canonicalCandidate === '/') return null;

  if (canonical.includes(canonicalCandidate)) return null;
  if (describeUnsafeReadRoot(candidate, { platform, homeDir })) return null;
  if (isFilesystemMountPoint(candidate, { statSync: stat })) return null;
  try {
    if (!stat(candidate).isDirectory()) return null;
  } catch {
    return null;
  }
  // A foreign-style absolute path is returned as written so the `platform`
  // option and its tests mean what they say; a host-style path is normalised
  // through resolve so callers get a native path.
  const foreignStyleOnHost = process.platform === 'win32' && candidate.startsWith('/');
  return foreignStyleOnHost ? candidate : resolve(candidate);
}

// ── Extra folders (Settings) ─────────────────────────────────────────────────

/**
 * Validates one operator-configured extra read folder.
 *
 * Rejected: non-absolute or empty values, missing paths, files, the filesystem
 * root, volume roots and mount points, home directories and their parents,
 * system directories and everything inside them, and credential directories.
 *
 * @returns {{ ok: true, path: string } | { ok: false, error: string }}
 */
export function validateExtraReadFolder(entry, options = {}) {
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir || homedir();
  const stat = options.statSync || statSync;
  const exists = options.existsSync || existsSync;

  if (typeof entry !== 'string' || !entry.trim()) {
    return { ok: false, error: 'Each extra read folder must be a non-empty path string.' };
  }
  const raw = entry.trim();
  if (raw.includes('\0')) {
    return { ok: false, error: `"${raw}" contains a null byte.` };
  }
  if (!isAbsolute(raw)) {
    return { ok: false, error: `"${raw}" must be an absolute path.` };
  }
  const resolved = resolve(raw);
  // Both forms are classified: the path as the operator wrote it, and its
  // resolved form. The resolved form catches traversal that hides a root
  // ("C:/Profiles/example/../.."), and the written form keeps the reason accurate
  // where the host would rewrite it ("\/" on Windows resolves to the drive
  // root, but the operator typed the filesystem root).
  const unsafe = describeUnsafeReadRoot(raw, { platform, homeDir })
    || describeUnsafeReadRoot(resolved, { platform, homeDir });
  if (unsafe) {
    return { ok: false, error: `"${raw}" is refused because it is ${unsafe}.` };
  }
  if (isFilesystemMountPoint(resolved, { statSync: stat })) {
    return { ok: false, error: `"${raw}" is refused because it is a volume root.` };
  }
  if (!exists(resolved)) {
    return { ok: false, error: `"${raw}" does not exist.` };
  }
  try {
    if (!stat(resolved).isDirectory()) {
      return { ok: false, error: `"${raw}" is not a directory.` };
    }
  } catch (err) {
    return { ok: false, error: `"${raw}" could not be inspected: ${err?.message || 'unknown error'}.` };
  }
  return { ok: true, path: resolved };
}

/**
 * Validates a whole Settings list. Duplicates collapse; any invalid entry
 * fails the list so the operator sees the reason instead of a silent drop.
 *
 * @returns {{ ok: true, value: string[] } | { ok: false, error: string }}
 */
export function normalizeExtraReadFolders(value, options = {}) {
  if (value === undefined || value === null) return { ok: true, value: [] };
  if (!Array.isArray(value)) {
    return { ok: false, error: `"${MCP_READ_EXTRA_FOLDERS_KEY}" must be an array of absolute directory paths.` };
  }
  if (value.length > 50) {
    return { ok: false, error: `"${MCP_READ_EXTRA_FOLDERS_KEY}" accepts at most 50 folders.` };
  }
  const out = [];
  for (const entry of value) {
    const result = validateExtraReadFolder(entry, options);
    if (!result.ok) return result;
    if (!out.includes(result.path)) out.push(result.path);
  }
  return { ok: true, value: out };
}

// ── Root sets ────────────────────────────────────────────────────────────────

function dedupeNestedRoots(entries) {
  const kept = [];
  for (const entry of entries) {
    const candidate = normalizePathForComparison(entry.path);
    if (!candidate) continue;
    if (kept.some((k) => isPathWithinRoot(candidate, k.path))) continue;
    kept.push(entry);
  }
  return kept;
}

/**
 * READ roots. Order matters for the refusal message and for nesting: the
 * workspace parent is listed before the project paths it contains, so nested
 * project roots collapse into it.
 */
export function resolveReadAllowedRoots({
  orbitDir,
  sandboxDir,
  projects,
  extraFolders,
  homeDir = homedir(),
  platform = process.platform,
  statSync: stat = statSync,
} = {}) {
  const entries = [];
  if (orbitDir) entries.push({ path: resolve(orbitDir), kind: 'orbit-data' });
  if (sandboxDir) entries.push({ path: resolve(sandboxDir), kind: 'orbit-sandbox' });

  const projectPaths = projectPathsFrom(projects);
  const sharedParent = resolveSharedWorkspaceParent(projectPaths, { platform, homeDir, statSync: stat });
  if (sharedParent) entries.push({ path: sharedParent, kind: 'workspace' });

  const extras = normalizeExtraReadFolders(extraFolders, { platform, homeDir, statSync: stat });
  for (const folder of extras.value || []) entries.push({ path: folder, kind: 'extra' });
  for (const projectPath of projectPaths) entries.push({ path: projectPath, kind: 'project' });

  return dedupeNestedRoots(entries);
}

/**
 * WRITE roots — registered project paths plus the canonical global context
 * directory. Unchanged by #7611; the read-side widening deliberately does not
 * appear here.
 */
export function resolveWriteAllowedRoots({ orbitDir, projects } = {}) {
  const entries = [];
  if (orbitDir) entries.push({ path: resolve(join(orbitDir, 'global')), kind: 'global-context' });
  for (const projectPath of projectPathsFrom(projects)) entries.push({ path: projectPath, kind: 'project' });
  return dedupeNestedRoots(entries);
}

/**
 * Resolve through existing parent directories when the final path does not
 * exist yet. This keeps write paths safe when a symlink/junction is used in a
 * parent directory while still allowing creation of a new file below a real
 * root.
 */
function resolveRealPath(target) {
  const absolute = asAbsolute(target);
  if (!absolute) return '';
  const suffix = [];
  let current = absolute;
  while (true) {
    try {
      const resolved = nativeRealpath(current);
      return suffix.length ? join(resolved, ...suffix) : resolved;
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      suffix.unshift(basename(current));
      current = parent;
    }
  }
}

function readContainmentError(message, code, cause = null) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = code;
  if (cause?.code) error.fsCode = cause.code;
  return error;
}

function canonicalReadRoots(roots) {
  const canonical = [];
  for (const root of Array.isArray(roots) ? roots : []) {
    const path = root?.path ?? root;
    try {
      canonical.push({ entry: root, path: nativeRealpath(path) });
    } catch {
      // A missing/unreadable root grants no access. Other valid roots remain.
    }
  }
  return canonical;
}

function containedCanonicalPath(path, canonicalRoots) {
  return canonicalRoots.find((root) => isPathWithinRoot(path, root.path)) || null;
}

/**
 * Strict read-side resolution. Unlike resolvePathByRoots (which deliberately
 * resolves through an existing parent for writes), the target and its allowed
 * root must both exist and resolve completely. Broken links therefore fail
 * closed instead of becoming an apparently in-root lexical path.
 */
export function resolveExistingReadPathByRoots(target, roots) {
  const requestedPath = asAbsolute(target);
  if (!requestedPath) {
    throw readContainmentError('Read path is empty.', 'READ_PATH_INVALID');
  }
  const canonicalRoots = canonicalReadRoots(roots);
  let canonicalPath;
  try {
    canonicalPath = nativeRealpath(requestedPath);
  } catch (error) {
    throw readContainmentError(
      `Read path could not be resolved: ${error?.message || 'unknown error'}`,
      error?.code === 'ENOENT' ? 'READ_PATH_NOT_FOUND' : 'READ_PATH_UNRESOLVABLE',
      error,
    );
  }
  const matched = containedCanonicalPath(canonicalPath, canonicalRoots);
  if (!matched) {
    throw readContainmentError('Read path resolves outside every allowed root.', 'READ_PATH_OUTSIDE_ROOT');
  }
  return {
    requestedPath,
    path: canonicalPath,
    root: matched.entry,
    canonicalRoot: matched.path,
    canonicalRoots,
  };
}

function sameFileIdentity(left, right) {
  if (!left || !right) return false;
  if (Number.isFinite(left.dev) && Number.isFinite(left.ino)
      && Number.isFinite(right.dev) && Number.isFinite(right.ino)
      && (left.ino !== 0 || right.ino !== 0)) {
    return left.dev === right.dev && left.ino === right.ino;
  }
  return left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.mode === right.mode;
}

function verifyStableReadPath(resolved, openedStat = null, fd = null) {
  let currentPath;
  try {
    currentPath = nativeRealpath(resolved.requestedPath);
  } catch (error) {
    throw readContainmentError('Read path changed or disappeared during access.', 'READ_PATH_CHANGED', error);
  }
  if (normalizePathForComparison(currentPath) !== normalizePathForComparison(resolved.path)) {
    throw readContainmentError('Read path target changed during access.', 'READ_PATH_CHANGED');
  }
  if (!containedCanonicalPath(currentPath, resolved.canonicalRoots)) {
    throw readContainmentError('Read path escaped its allowed root during access.', 'READ_PATH_OUTSIDE_ROOT');
  }

  if (openedStat) {
    let currentStat;
    try {
      currentStat = statSync(currentPath);
    } catch (error) {
      throw readContainmentError('Read path changed or disappeared during access.', 'READ_PATH_CHANGED', error);
    }
    if (!sameFileIdentity(openedStat, currentStat)) {
      throw readContainmentError('Read path identity changed during access.', 'READ_PATH_CHANGED');
    }
  }

  // Linux exposes the object actually held by the descriptor. This closes the
  // swap-and-restore gap that pathname rechecks alone cannot detect. Other
  // platforms retain the no-follow open plus before/after canonical and file
  // identity checks above.
  if (fd !== null && process.platform === 'linux') {
    let openedPath;
    try {
      openedPath = realpathSync(`/proc/self/fd/${fd}`);
    } catch (error) {
      throw readContainmentError('Opened file identity could not be verified.', 'READ_PATH_CHANGED', error);
    }
    if (normalizePathForComparison(openedPath) !== normalizePathForComparison(resolved.path)
        || !containedCanonicalPath(openedPath, resolved.canonicalRoots)) {
      throw readContainmentError('Opened file escaped its allowed root.', 'READ_PATH_OUTSIDE_ROOT');
    }
  }
}

/**
 * Open and consume one file under the canonical read-root contract. The
 * callback receives an already-open descriptor and its fstat result; reads
 * must use that descriptor rather than reopening the pathname.
 */
export function withContainedReadFileSync(target, roots, callback, options = {}) {
  const resolved = resolveExistingReadPathByRoots(target, roots);
  options.beforeOpen?.(resolved);
  const noFollow = process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = openSync(resolved.path, fsConstants.O_RDONLY | noFollow);
    const openedStat = fstatSync(fd);
    if (!openedStat.isFile()) {
      throw readContainmentError('Read path is not a file.', 'READ_PATH_NOT_FILE');
    }
    verifyStableReadPath(resolved, openedStat, fd);
    options.afterOpen?.({ ...resolved, fd, stat: openedStat });
    const value = callback({ ...resolved, fd, stat: openedStat });
    verifyStableReadPath(resolved, openedStat, fd);
    return value;
  } catch (error) {
    if (error?.code?.startsWith?.('READ_PATH_')) throw error;
    throw readContainmentError(
      `Read path could not be opened: ${error?.message || 'unknown error'}`,
      error?.code === 'ENOENT' || error?.code === 'ELOOP' ? 'READ_PATH_CHANGED' : 'READ_PATH_UNREADABLE',
      error,
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Inspect an existing path while requiring its canonical target to stay put. */
export function statContainedReadPathSync(target, roots) {
  const resolved = resolveExistingReadPathByRoots(target, roots);
  let stat;
  try {
    stat = statSync(resolved.path);
  } catch (error) {
    throw readContainmentError(
      `Read path could not be inspected: ${error?.message || 'unknown error'}`,
      error?.code === 'ENOENT' ? 'READ_PATH_CHANGED' : 'READ_PATH_UNREADABLE',
      error,
    );
  }
  verifyStableReadPath(resolved, stat);
  return { ...resolved, stat };
}

/** Read one directory through an opened handle and reject canonical drift. */
export function readContainedDirectorySync(target, roots, options = {}) {
  const resolved = resolveExistingReadPathByRoots(target, roots);
  options.beforeOpen?.(resolved);
  let dir;
  try {
    dir = opendirSync(resolved.path);
    verifyStableReadPath(resolved);
    options.afterOpen?.({ ...resolved, dir });
    const entries = [];
    let entry;
    while ((entry = dir.readSync()) !== null) entries.push(entry);
    verifyStableReadPath(resolved);
    return { ...resolved, entries };
  } catch (error) {
    if (error?.code?.startsWith?.('READ_PATH_')) throw error;
    throw readContainmentError(
      `Read directory could not be opened: ${error?.message || 'unknown error'}`,
      error?.code === 'ENOENT'
        ? 'READ_PATH_CHANGED'
        : (error?.code === 'ENOTDIR' ? 'READ_PATH_NOT_DIRECTORY' : 'READ_PATH_UNREADABLE'),
      error,
    );
  } finally {
    try { dir?.closeSync(); } catch { /* already closed after complete iteration */ }
  }
}

/** Resolve a path and find the allowed root containing its real target. */
export function resolvePathByRoots(target, roots) {
  const list = Array.isArray(roots) ? roots : [];
  const resolvedTarget = resolveRealPath(target);
  if (!resolvedTarget) return null;
  const match = list.find((root) => isPathWithinRoot(
    resolvedTarget,
    resolveRealPath(root?.path ?? root),
  ));
  return match ? { path: resolvedTarget, root: match } : null;
}

/** Allow check. With `describe`, returns the matching root entry or null. */
export function isPathAllowedByRoots(target, roots, { describe = false } = {}) {
  const match = resolvePathByRoots(target, roots);
  if (!describe) return Boolean(match);
  return match?.root || null;
}

/** Root paths only, for messages. */
export function allowedRootPaths(roots) {
  return (Array.isArray(roots) ? roots : []).map((root) => (root?.path ?? root)).filter(Boolean);
}

/**
 * The refusal payload. It names the allowed roots so a caller that guessed
 * wrong knows where it may look, and points at the Settings list that adds one.
 */
export function buildAccessDeniedPayload({ tool, path, roots, reason }) {
  const all = allowedRootPaths(roots);
  const named = all.slice(0, MAX_NAMED_ROOTS);
  const more = all.length - named.length;
  const rootText = named.length
    ? named.join(' | ') + (more > 0 ? ` | (+${more} more)` : '')
    : '(no roots are currently allowed)';
  const message = `${tool} can only read inside these allowed roots: ${rootText}. "${path}" is outside all of them${reason ? ` (${reason})` : ''}.`;
  return {
    error: 'Access denied',
    message,
    tool,
    path,
    allowedRoots: all,
    hint: `Add a folder in Settings → MCP Servers → "${EXTRA_FOLDERS_SETTINGS_LABEL}", or register the folder as an Orbit project. Read access is separate from write access.`,
  };
}

function result(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function failure(payload) {
  return result(payload, true);
}

// ── orbit_read_file ──────────────────────────────────────────────────────────

function clampPositive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 1 ? Math.trunc(number) : fallback;
}

async function resizeImageBuffer(buffer, mimeType, maxDimension) {
  const limit = clampPositive(maxDimension, 0);
  if (!limit) return { buffer, mimeType, resized: false };
  let sharp;
  try {
    const imported = await import('sharp');
    sharp = imported?.default || imported;
  } catch (err) {
    return { buffer, mimeType, resized: false, resizeError: `sharp is unavailable: ${err?.message || 'import failed'}` };
  }
  try {
    let pipeline = sharp(buffer, { animated: false }).resize({
      width: limit,
      height: limit,
      fit: 'inside',
      withoutEnlargement: true,
    });
    if (mimeType === 'image/png') pipeline = pipeline.png();
    else if (mimeType === 'image/gif') pipeline = pipeline.gif();
    else if (mimeType === 'image/webp') pipeline = pipeline.webp();
    else pipeline = pipeline.jpeg();
    const out = await pipeline.toBuffer();
    return { buffer: out, mimeType, resized: true };
  } catch (err) {
    return { buffer, mimeType, resized: false, resizeError: `resize failed: ${err?.message || 'unknown error'}` };
  }
}

/**
 * Shared implementation for `orbit_read_file`.
 *
 * @returns {Promise<{ content: Array<object>, isError?: boolean }>}
 */
export async function readWorkspaceFile({
  path: requestedPath,
  encoding = 'text',
  startLine,
  endLine,
  maxDimension,
  roots,
} = {}) {
  if (!requestedPath) return failure({ error: '"path" parameter is required.' });
  const requestedFilePath = resolve(String(requestedPath));
  let snapshot;
  try {
    snapshot = withContainedReadFileSync(requestedFilePath, roots, ({ fd, path, stat }) => {
      const ext = extname(path).toLowerCase();
      const imageMime = MCP_IMAGE_MIME_TYPES[ext];
      if (imageMime && stat.size > MAX_MCP_IMAGE_BYTES) {
        return { path, stat, ext, imageMime, tooLarge: 'image' };
      }
      if (!imageMime && encoding === 'base64' && stat.size > MAX_MCP_BASE64_BYTES) {
        return { path, stat, ext, imageMime, tooLarge: 'base64' };
      }
      return { path, stat, ext, imageMime, buffer: readFileSync(fd) };
    });
  } catch (err) {
    if (err?.code === 'READ_PATH_OUTSIDE_ROOT') {
      return failure(buildAccessDeniedPayload({
        tool: 'orbit_read_file',
        path: requestedFilePath,
        roots,
        reason: 'no allowed canonical root contains it',
      }));
    }
    if (err?.code === 'READ_PATH_NOT_FOUND') return failure({ error: 'File not found', path: requestedFilePath });
    if (err?.code === 'READ_PATH_NOT_FILE') {
      return failure({ error: 'Path is a directory. Use orbit_list_files to browse.', path: requestedFilePath });
    }
    if (err?.code === 'READ_PATH_CHANGED') {
      return failure({ error: 'Read path changed during access.', path: requestedFilePath, code: err.code });
    }
    return failure({ error: `Read failed: ${err?.message || 'unknown error'}`, path: requestedFilePath });
  }

  const { path: filePath, stat: st, ext, imageMime, buffer: fileBuffer } = snapshot;

  // ── Images: an MCP image content block, never base64 inside JSON ──
  if (imageMime) {
    if (snapshot.tooLarge === 'image') {
      return failure({
        error: `Image is too large: ${st.size} bytes (${(st.size / (1024 * 1024)).toFixed(2)} MB). The limit is ${MAX_MCP_IMAGE_BYTES} bytes (5 MB). Resize the file, or pass max_dimension, and try again.`,
        path: filePath,
        size: st.size,
        limitBytes: MAX_MCP_IMAGE_BYTES,
        tool: 'orbit_read_file',
      });
    }
    let buffer = fileBuffer;
    let mimeType = imageMime;
    let resized = false;
    let resizeError = null;
    if (maxDimension) {
      const outcome = await resizeImageBuffer(buffer, imageMime, maxDimension);
      buffer = outcome.buffer;
      mimeType = outcome.mimeType;
      resized = outcome.resized;
      resizeError = outcome.resizeError || null;
    }
    const meta = {
      path: filePath,
      size: st.size,
      returnedSize: buffer.length,
      mimeType,
      encoding: 'image',
      resized,
      ...(maxDimension ? { maxDimension: clampPositive(maxDimension, null) } : {}),
      ...(resizeError ? { resizeWarning: resizeError } : {}),
    };
    return {
      content: [
        { type: 'image', data: buffer.toString('base64'), mimeType },
        { type: 'text', text: JSON.stringify(meta, null, 2) },
      ],
    };
  }

  if (encoding === 'base64') {
    if (snapshot.tooLarge === 'base64') {
      return failure({
        error: `File too large for base64 encoding (${st.size} bytes). Max 500KB.`,
        path: filePath,
        tool: 'orbit_read_file',
      });
    }
    const binaryMime = {
      '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.json': 'application/json',
      '.zip': 'application/zip', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.wav': 'audio/wav',
    }[ext] || 'application/octet-stream';
    return result({
      path: filePath,
      size: st.size,
      encoding: 'base64',
      mimeType: binaryMime,
      content: fileBuffer.toString('base64'),
    });
  }

  // ── Text: three bounded tiers, so a large read never leans on the transport
  // backstop to cut it. The tiers are the ones the tool description has always
  // promised: under 50 KB full content, 50–200 KB head + tail around a gap
  // marker, over 200 KB a preview with a pointer at startLine/endLine.
  const SIZE_SMALL = 50 * 1024;
  const SIZE_MEDIUM = 200 * 1024;
  const fullContent = fileBuffer.toString('utf8');
  const allLines = fullContent.split('\n');
  const sizeKB = Math.round(st.size / 1024);
  const memtraceWarning = st.size > 100 * 1024
    ? `⚠ MEMTRACE RECOMMENDED: This file is ${sizeKB}KB. Reading it raw costs significant context tokens.\n`
      + `Use Memtrace instead:\n`
      + `  - find_symbol("<symbol-name>") — locate a specific function/class by name\n`
      + `  - find_code("<description>") — semantic search across the codebase\n`
      + `  - get_source_window({ path: "<path>", mode: "map" }) — signatures only, 95-99% fewer tokens\n`
      + `  - get_source_window({ path: "<path>", mode: "aggressive" }) — compressed, 70-95% fewer tokens\n\n`
      + `Only continue reading raw if Memtrace tools are unavailable or the file was just created/modified in this session.\n`
      + `─────────────────────────────────────────────────────────────\n`
    : '';

  if (typeof startLine === 'number' || typeof endLine === 'number') {
    const start = Math.max(1, Math.floor(Number(startLine) || 1)) - 1;
    const end = endLine ? Math.min(allLines.length, Math.floor(Number(endLine))) : Math.min(start + 500, allLines.length);
    const slice = allLines.slice(start, end);
    return result({
      path: filePath,
      size: st.size,
      encoding: 'text',
      totalLines: allLines.length,
      lineRange: { start: start + 1, end: Math.min(end, allLines.length) },
      content: memtraceWarning + slice.join('\n'),
    });
  }

  if (st.size <= SIZE_SMALL) {
    return result({
      path: filePath,
      size: st.size,
      encoding: 'text',
      truncated: false,
      totalLines: allLines.length,
      content: memtraceWarning + fullContent,
    });
  }

  if (st.size <= SIZE_MEDIUM) {
    const HEAD_LINES = 2000;
    const TAIL_LINES = 500;
    if (allLines.length <= HEAD_LINES + TAIL_LINES) {
      return result({
        path: filePath,
        size: st.size,
        encoding: 'text',
        truncated: false,
        totalLines: allLines.length,
        content: memtraceWarning + fullContent,
      });
    }
    const head = allLines.slice(0, HEAD_LINES).join('\n');
    const tail = allLines.slice(-TAIL_LINES).join('\n');
    const gapLines = allLines.length - HEAD_LINES - TAIL_LINES;
    return result({
      path: filePath,
      size: st.size,
      encoding: 'text',
      truncated: true,
      totalLines: allLines.length,
      content: memtraceWarning
        + `${head}\n\n/* ──── ${gapLines} lines omitted (lines ${HEAD_LINES + 1}–${allLines.length - TAIL_LINES}) ──── */\n\n${tail}`,
      notice: `File is large (${sizeKB}KB). Showing first ${HEAD_LINES} + last ${TAIL_LINES} lines. Use startLine/endLine for specific content.`,
    });
  }

  const PREVIEW_LINES = 50;
  return result({
    path: filePath,
    size: st.size,
    encoding: 'text',
    truncated: true,
    totalLines: allLines.length,
    notice: `File too large for MCP context (${sizeKB}KB, ~${allLines.length} lines). Use startLine/endLine to read specific ranges.`,
    suggestions: [
      'orbit_read_file with startLine/endLine — e.g. startLine: 1, endLine: 100',
      'Search for specific content with grep or search tools',
    ],
    preview: allLines.slice(0, PREVIEW_LINES).join('\n'),
  });
}

// ── orbit_list_files ─────────────────────────────────────────────────────────

function collectEntries(rootDir, maxDepth, roots, initialOpened = null) {
  const out = [];
  const errors = [];
  let scanTruncated = false;

  const walk = (dir, currentDepth) => {
    if (scanTruncated) return;
    let openedDir;
    try {
      openedDir = currentDepth === 1 && initialOpened
        ? initialOpened
        : readContainedDirectorySync(dir, roots);
    } catch (err) {
      errors.push({ path: dir, error: 'Access denied: directory is outside allowed roots.' });
      return;
    }
    const realDir = openedDir.path;
    const dirents = openedDir.entries;
    dirents.sort((a, b) => {
      const left = a.name.toLowerCase();
      const right = b.name.toLowerCase();
      return left < right ? -1 : left > right ? 1 : 0;
    });
    for (const dirent of dirents) {
      if (out.length >= MAX_MCP_LIST_SCAN_ENTRIES) {
        scanTruncated = true;
        return;
      }
      const full = join(realDir, dirent.name);
      let isLink = dirent.isSymbolicLink();
      if (!isLink) {
        try { isLink = lstatSync(full).isSymbolicLink(); } catch { /* classified below as refused */ }
      }
      let allowedEntry;
      try {
        allowedEntry = statContainedReadPathSync(full, roots);
      } catch {
        out.push({
          name: dirent.name,
          relativePath: relative(rootDir, full).replace(/\\/g, '/'),
          type: isLink ? 'link' : (dirent.isDirectory() ? 'directory' : 'file'),
          size: null,
          modified: null,
          refused: true,
          error: isLink ? 'Symlink target is outside allowed roots.' : 'Access denied: path is outside allowed roots.',
        });
        continue;
      }
      const isDir = allowedEntry.stat.isDirectory();
      let size = null;
      let modified = null;
      try {
        const st = allowedEntry.stat;
        size = isDir ? null : st.size;
        modified = new Date(st.mtimeMs).toISOString();
      } catch { /* an unreadable entry is still listed */ }
      out.push({
        name: dirent.name,
        relativePath: relative(rootDir, full).replace(/\\/g, '/'),
        type: isLink ? 'link' : (isDir ? 'directory' : 'file'),
        size,
        modified,
      });
      if (isDir && !isLink && currentDepth < maxDepth && !isAsarPathSegment(full)) walk(allowedEntry.path, currentDepth + 1);
      if (scanTruncated) return;
    }
  };

  walk(rootDir, 1);
  return { entries: out, errors, scanTruncated };
}

function parseCursor(value) {
  if (value === undefined || value === null || value === '') return 0;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.trunc(number);
}

/**
 * Shared implementation for `orbit_list_files`.
 *
 * The payload bounds itself: the page is trimmed until it serializes under
 * MAX_MCP_LIST_RESPONSE_CHARS and `nextCursor` is rewritten to match, so the
 * 10,000-character transport backstop is never what truncates the response.
 *
 * @returns {{ content: Array<object>, isError?: boolean }}
 */
export function listWorkspaceDirectory({
  path: requestedPath,
  depth = 1,
  cursor,
  limit,
  roots,
} = {}) {
  if (!requestedPath) return failure({ error: '"path" parameter is required.' });
  const requestedDirPath = resolve(String(requestedPath));
  let opened;
  try {
    opened = readContainedDirectorySync(requestedDirPath, roots);
  } catch (err) {
    if (err?.code === 'READ_PATH_OUTSIDE_ROOT') {
      return failure(buildAccessDeniedPayload({
        tool: 'orbit_list_files',
        path: requestedDirPath,
        roots,
        reason: 'no allowed canonical root contains it',
      }));
    }
    if (err?.code === 'READ_PATH_NOT_FOUND') return failure({ error: 'Directory not found', path: requestedDirPath });
    if (err?.code === 'READ_PATH_CHANGED') {
      return failure({ error: 'Directory path changed during access.', path: requestedDirPath, code: err.code });
    }
    if (err?.code === 'READ_PATH_NOT_DIRECTORY') {
      return failure({ error: 'Path is not a directory.', path: requestedDirPath });
    }
    return failure({ error: `List failed: ${err?.message || 'unknown error'}`, path: requestedDirPath });
  }
  const dirPath = opened.path;

  const maxDepth = Math.min(Math.max(Math.floor(Number(depth) || 1), 1), 3);
  const pageSize = Math.min(clampPositive(limit, DEFAULT_MCP_LIST_LIMIT), MAX_MCP_LIST_LIMIT);
  const offset = parseCursor(cursor);
  const { entries, errors, scanTruncated } = collectEntries(dirPath, maxDepth, roots, opened);

  let page = entries.slice(offset, offset + pageSize);

  const build = () => {
    const nextCursor = scanTruncated
      ? null
      : (offset + page.length < entries.length ? String(offset + page.length) : null);
    return {
      path: dirPath,
      depth: maxDepth,
      limit: pageSize,
      cursor: String(offset),
      nextCursor,
      truncated: nextCursor !== null || scanTruncated,
      entriesReturned: page.length,
      totalEntries: entries.length,
      ...(scanTruncated ? { scanTruncated: true, scanLimit: MAX_MCP_LIST_SCAN_ENTRIES } : {}),
      ...(errors.length ? { errors } : {}),
      entries: page,
    };
  };

  let payload = build();
  while (page.length > 1 && JSON.stringify(payload, null, 2).length > MAX_MCP_LIST_RESPONSE_CHARS) {
    page = page.slice(0, page.length - 1);
    payload = build();
  }
  if (page.length > 0 && JSON.stringify(payload, null, 2).length > MAX_MCP_LIST_RESPONSE_CHARS) {
    // A single pathological path still overflows: drop the optional fields
    // rather than let the transport backstop do the truncating.
    page = page.map(({ name, relativePath, type }) => ({ name, relativePath, type }));
    payload = build();
  }
  return result(payload);
}
