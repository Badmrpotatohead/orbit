import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync, gunzipSync } from 'node:zlib';
import { Worker } from 'node:worker_threads';
import { execFileSync } from '../instrumented-child-process.js';
import { withoutAsar } from '../no-asar-fs.js';
import { resolvePinnedCommitAsync } from './release-self-build.js';

export const BUILD_SNAPSHOT_SCHEMA_VERSION = 1;
export const BUILD_SNAPSHOT_IGNORE_FILES = Object.freeze(['.gitignore', '.npmignore', '.orbitignore']);
export const DEFAULT_BUILD_SNAPSHOT_MAX_BASE64_BYTES = 1024 ** 3;
export const BUILD_SNAPSHOT_EXCLUDED_NAMES = Object.freeze([
  '.git',
  '.worktrees',
  'node_modules',
  'dist',
  'out',
  'coverage',
  '.next',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.orbit',
  '.orbit-tmp',
  '.orbit-pool-owner.json',
]);

const SNAPSHOT_WORKSPACE_PREFIX = 'orbit-build-snapshot-';
const EXCLUDED_NAME_SET = new Set(BUILD_SNAPSHOT_EXCLUDED_NAMES.map(name => name.toLowerCase()));
const FULL_COMMIT_RE = /^[0-9a-f]{40,64}$/i;

function formatBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  const units = [
    ['GB', 1024 ** 3],
    ['MB', 1024 ** 2],
    ['KB', 1024],
  ];
  for (const [unit, divisor] of units) {
    if (value >= divisor) return `${(value / divisor).toFixed(2).replace(/\.00$/, '')} ${unit}`;
  }
  return `${value} B`;
}

function largestTopLevelContributors(topLevelBytes) {
  return [...topLevelBytes.entries()]
    .map(([name, bytes]) => ({ name, bytes }))
    .sort((left, right) => right.bytes - left.bytes || left.name.localeCompare(right.name))
    .slice(0, 5);
}

export class BuildSnapshotTooLargeError extends Error {
  constructor({ rawBytes, projectedBase64Bytes, capBytes, largestDirectories = [] } = {}) {
    const largest = largestDirectories.length
      ? ` Largest: ${largestDirectories.map(entry => `${entry.name} ${formatBytes(entry.bytes)}`).join(', ')}`
      : '';
    super(`Build snapshot too large: ${formatBytes(rawBytes)} raw (${formatBytes(projectedBase64Bytes)} base64, cap ${formatBytes(capBytes)}).${largest}`);
    this.name = 'BuildSnapshotTooLargeError';
    this.code = 'BUILD_SNAPSHOT_TOO_LARGE';
    this.rawBytes = rawBytes;
    this.projectedBase64Bytes = projectedBase64Bytes;
    this.capBytes = capBytes;
    this.largestDirectories = largestDirectories;
  }
}

function normalizedPath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').normalize('NFC');
}

function compareCanonicalPaths(left, right) {
  const a = normalizedPath(typeof left === 'string' ? left : left?.path);
  const b = normalizedPath(typeof right === 'string' ? right : right?.path);
  return a < b ? -1 : (a > b ? 1 : 0);
}

function escapeRegex(value) {
  return value.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
}

function globRegex(pattern) {
  let source = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char !== '*') {
      source += char === '?' ? '[^/]' : escapeRegex(char);
      continue;
    }
    if (pattern[index + 1] === '*') {
      index += 1;
      if (pattern[index + 1] === '/') {
        index += 1;
        source += '(?:.*/)?';
      } else {
        source += '.*';
      }
    } else {
      source += '[^/]*';
    }
  }
  return source;
}

function parseIgnoreFile(contents, basePath) {
  return String(contents || '').split(/\r?\n/).flatMap(rawLine => {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) return [];
    let negated = false;
    if (line.startsWith('!')) {
      negated = true;
      line = line.slice(1);
    }
    if (!line) return [];
    const directoryOnly = line.endsWith('/');
    line = line.replace(/^\/+|\/+$/g, '');
    const anchored = rawLine.trim().replace(/^!/, '').startsWith('/');
    const hasSlash = line.includes('/');
    const base = normalizedPath(basePath).replace(/\/$/, '');
    const prefix = base ? `${escapeRegex(base)}/` : '';
    const body = globRegex(line);
    const lead = anchored || hasSlash ? `^${prefix}` : `^(?:${prefix})?(?:.*/)?`;
    const tail = directoryOnly ? '(?:/.*)?$' : '(?:/.*)?$';
    return [{ negated, regex: new RegExp(`${lead}${body}${tail}`) }];
  });
}

function ignoredByRules(path, rules) {
  let ignored = false;
  for (const rule of rules) {
    if (rule.regex.test(path)) ignored = !rule.negated;
  }
  return ignored;
}

function explicitlyExcluded(path) {
  return normalizedPath(path).split('/').some(part => EXCLUDED_NAME_SET.has(part.toLowerCase()));
}

function validateSnapshotSymlinkTarget(entryPath, targetValue) {
  const target = normalizedPath(targetValue);
  if (!target || target.startsWith('/') || /^[A-Za-z]:\//.test(target) || target.startsWith('//')) {
    throw new Error(`The build snapshot link ${entryPath} points outside the project.`);
  }
  const stack = normalizedPath(dirname(entryPath)).split('/').filter(segment => segment && segment !== '.');
  for (const segment of target.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (!stack.length) throw new Error(`The build snapshot link ${entryPath} points outside the project.`);
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  return target;
}

function readDirectoryIgnoreRules(absoluteDirectory, relativeDirectory, inheritedRules, repositoryRoot) {
  const rules = [...inheritedRules];
  if (!relativeDirectory && repositoryRoot) rules.push(...readRepositoryExcludeRules(repositoryRoot));
  for (const filename of BUILD_SNAPSHOT_IGNORE_FILES) {
    try {
      rules.push(...parseIgnoreFile(readFileSync(join(absoluteDirectory, filename), 'utf8'), relativeDirectory));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return rules;
}

function resolveRepositoryGitDirectory(root) {
  const dotGit = join(root, '.git');
  const stat = lstatSync(dotGit);
  if (stat.isDirectory()) return dotGit;
  if (!stat.isFile()) return null;
  const match = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)\s*$/im);
  if (!match) return null;
  return resolve(dirname(dotGit), match[1]);
}

function readRepositoryExcludeRules(root) {
  try {
    let gitDirectory = resolveRepositoryGitDirectory(root);
    if (!gitDirectory) return [];
    try {
      const commonDirectory = readFileSync(join(gitDirectory, 'commondir'), 'utf8').trim();
      if (commonDirectory) gitDirectory = resolve(gitDirectory, commonDirectory);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return parseIgnoreFile(readFileSync(join(gitDirectory, 'info', 'exclude'), 'utf8'), '');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

function resolveSnapshotSizeCap(value) {
  const configured = value ?? process.env.ORBIT_BUILD_SNAPSHOT_MAX_BASE64_BYTES;
  if (configured === undefined || configured === null || configured === '') return DEFAULT_BUILD_SNAPSHOT_MAX_BASE64_BYTES;
  const cap = Number(configured);
  if (!Number.isSafeInteger(cap) || cap <= 0) throw new Error('Build snapshot size cap must be a positive integer number of bytes.');
  return cap;
}

function frame(hash, value) {
  const data = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  hash.update(Buffer.from(`${data.length}:`, 'ascii'));
  hash.update(data);
}

export function computeBuildSnapshotDigest(entries) {
  const hash = createHash('sha256');
  frame(hash, `orbit-build-snapshot-v${BUILD_SNAPSHOT_SCHEMA_VERSION}`);
  for (const entry of [...entries].sort(compareCanonicalPaths)) {
    frame(hash, normalizedPath(entry.path));
    frame(hash, entry.type);
    if (entry.type === 'file') frame(hash, Buffer.from(entry.content || '', 'base64'));
    else if (entry.type === 'symlink') frame(hash, normalizedPath(entry.target));
    else frame(hash, '');
  }
  return hash.digest('hex');
}

function captureBuildSourceSnapshot(projectRoot, { maxBase64Bytes } = {}) {
  const root = resolve(String(projectRoot || ''));
  if (!root || !isAbsolute(root)) throw new Error('A valid absolute project path is required for a build snapshot.');
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory()) throw new Error('The build snapshot source must be a directory.');

  const capBytes = resolveSnapshotSizeCap(maxBase64Bytes);
  const entries = [];
  let rawBytes = 0;
  let projectedBase64Bytes = 0;
  const topLevelBytes = new Map();
  const visit = (absoluteDirectory, relativeDirectory, inheritedRules) => {
    const rules = readDirectoryIgnoreRules(absoluteDirectory, relativeDirectory, inheritedRules, root);
    const children = readdirSync(absoluteDirectory, { withFileTypes: true })
      .sort((a, b) => compareCanonicalPaths(a.name, b.name));
    for (const child of children) {
      const childPath = normalizedPath(relativeDirectory ? `${relativeDirectory}/${child.name}` : child.name);
      if (explicitlyExcluded(childPath) || ignoredByRules(childPath, rules)) continue;
      const absolutePath = join(absoluteDirectory, child.name);
      const statBefore = lstatSync(absolutePath);
      if (statBefore.isSymbolicLink()) {
        entries.push({ path: childPath, type: 'symlink', target: validateSnapshotSymlinkTarget(childPath, readlinkSync(absolutePath)) });
        continue;
      }
      if (statBefore.isDirectory()) {
        entries.push({ path: childPath, type: 'directory' });
        visit(absolutePath, childPath, rules);
        continue;
      }
      if (!statBefore.isFile()) continue;
      const nextRawBytes = rawBytes + statBefore.size;
      const nextProjectedBase64Bytes = projectedBase64Bytes + (4 * Math.ceil(statBefore.size / 3));
      const topLevel = childPath.split('/')[0] || '(root)';
      const nextTopLevelBytes = new Map(topLevelBytes);
      nextTopLevelBytes.set(topLevel, (nextTopLevelBytes.get(topLevel) || 0) + statBefore.size);
      if (nextProjectedBase64Bytes > capBytes) {
        throw new BuildSnapshotTooLargeError({
          rawBytes: nextRawBytes,
          projectedBase64Bytes: nextProjectedBase64Bytes,
          capBytes,
          largestDirectories: largestTopLevelContributors(nextTopLevelBytes),
        });
      }
      const contents = readFileSync(absolutePath);
      const statAfter = lstatSync(absolutePath);
      if (statAfter.size !== statBefore.size || statAfter.mtimeMs !== statBefore.mtimeMs) {
        throw new Error(`Project contents changed while the build snapshot was being prepared: ${childPath}`);
      }
      rawBytes = nextRawBytes;
      projectedBase64Bytes = nextProjectedBase64Bytes;
      topLevelBytes.set(topLevel, (topLevelBytes.get(topLevel) || 0) + statBefore.size);
      entries.push({ path: childPath, type: 'file', size: contents.length, content: contents.toString('base64') });
    }
  };
  visit(root, '', []);
  entries.sort(compareCanonicalPaths);
  return {
    schemaVersion: BUILD_SNAPSHOT_SCHEMA_VERSION,
    digestAlgorithm: 'sha256',
    digest: computeBuildSnapshotDigest(entries),
    entries,
  };
}

function runningUnderNodeTest() {
  return Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.some(argument => argument === '--test' || argument.startsWith('--test-'));
}

export function captureBuildSourceSnapshotForTests(projectRoot, options = {}) {
  if (!runningUnderNodeTest()) throw new Error('Live-directory build snapshot capture is available only under the Node test runner.');
  return captureBuildSourceSnapshot(projectRoot, options);
}

export function captureBuildSourceSnapshotFromPinnedWorktree(projectRoot, { pinnedCommit, maxBase64Bytes } = {}) {
  const root = resolve(String(projectRoot || ''));
  const commit = String(pinnedCommit || '').trim().toLowerCase();
  if (!FULL_COMMIT_RE.test(commit)) throw new Error('Pinned-worktree snapshot capture requires an exact commit.');
  let gitDirectory;
  try {
    const dotGit = join(root, '.git');
    if (!lstatSync(dotGit).isFile()) throw new Error('not a linked worktree');
    const match = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)\s*$/im);
    if (!match) throw new Error('missing gitdir pointer');
    gitDirectory = resolve(dirname(dotGit), match[1]);
    const worktreeHead = readFileSync(join(gitDirectory, 'HEAD'), 'utf8').trim().toLowerCase();
    if (worktreeHead !== commit) throw new Error(`worktree HEAD ${worktreeHead || '(missing)'} does not match ${commit}`);
  } catch (error) {
    throw new Error(`Build snapshot source is not the detached worktree for pinned commit ${commit}: ${error?.message || error}`);
  }
  return captureBuildSourceSnapshot(root, { maxBase64Bytes });
}

// Run only in the snapshot worker. Read the pinned Git tree before reading blob
// contents: ignored outputs must never be checked out just to discard them.
export function captureBuildSourceSnapshotFromGit(projectRoot, { pinnedCommit, maxBase64Bytes } = {}) {
  if (!FULL_COMMIT_RE.test(String(pinnedCommit || ''))) throw new Error('An exact source commit is required.');
  const cap = resolveSnapshotSizeCap(maxBase64Bytes);
  const git = (args, options = {}) => execFileSync('git', args, {
    cwd: projectRoot, windowsHide: true, maxBuffer: cap, ...options,
  });
  const records = git(['ls-tree', '-r', '-t', '-l', '-z', pinnedCommit], { maxBuffer: DEFAULT_BUILD_SNAPSHOT_MAX_BASE64_BYTES }).toString('utf8').split('\0').filter(Boolean).map(line => {
    const match = line.match(/^(\d+) (blob|tree|commit) ([a-f0-9]+)\s+(\d+|-)\t([\s\S]+)$/);
    if (!match) throw new Error('Invalid pinned source tree entry.');
    return { mode: match[1], type: match[2], oid: match[3], size: Number(match[4]) || 0, path: match[5] };
  });
  const byPath = new Map(records.map(entry => [entry.path, entry]));
  const rulesByDirectory = new Map();
  const rulesFor = directory => {
    if (rulesByDirectory.has(directory)) return rulesByDirectory.get(directory);
    const parent = directory.includes('/') ? directory.slice(0, directory.lastIndexOf('/')) : '';
    const rules = directory ? [...rulesFor(parent)] : [];
    for (const name of BUILD_SNAPSHOT_IGNORE_FILES) {
      const entry = byPath.get(directory ? `${directory}/${name}` : name);
      if (!entry || entry.type !== 'blob') continue;
      if (entry.size > cap) throw new Error('Build ignore file exceeds snapshot size cap.');
      rules.push(...parseIgnoreFile(git(['cat-file', 'blob', entry.oid]).toString('utf8'), directory));
    }
    rulesByDirectory.set(directory, rules);
    return rules;
  };
  const excludedDirectories = new Set();
  const selected = [];
  const entries = [];
  const topLevelBytes = new Map();
  let rawBytes = 0;
  let projectedBase64Bytes = 0;
  for (const entry of records) {
    const parent = entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/')) : '';
    if (excludedDirectories.has(parent) || explicitlyExcluded(entry.path) || ignoredByRules(entry.path, rulesFor(parent))) {
      if (entry.type === 'tree') excludedDirectories.add(entry.path);
      continue;
    }
    if (entry.type === 'tree') { entries.push({ path: entry.path, type: 'directory' }); continue; }
    if (entry.type !== 'blob') throw new Error(`Build source submodule requires explicit materialization: ${entry.path}`);
    rawBytes += entry.size;
    projectedBase64Bytes += 4 * Math.ceil(entry.size / 3);
    const topLevel = entry.path.split('/')[0];
    topLevelBytes.set(topLevel, (topLevelBytes.get(topLevel) || 0) + entry.size);
    if (projectedBase64Bytes > cap) throw new BuildSnapshotTooLargeError({ rawBytes, projectedBase64Bytes, capBytes: cap,
      largestDirectories: largestTopLevelContributors(topLevelBytes) });
    selected.push(entry);
  }
  if (selected.length) {
    const contents = git(['cat-file', '--batch'], {
      input: selected.map(entry => entry.oid).join('\n') + '\n',
      maxBuffer: rawBytes + selected.reduce((size, entry) => size + Buffer.byteLength(`${entry.oid} blob ${entry.size}\n\n`), 0),
    });
    let offset = 0;
    for (const entry of selected) {
      const end = contents.indexOf(10, offset);
      if (end < 0 || contents.subarray(offset, end).toString() !== `${entry.oid} blob ${entry.size}`) throw new Error('Pinned source blob mismatch.');
      const data = contents.subarray(end + 1, end + 1 + entry.size);
      if (data.length !== entry.size) throw new Error('Truncated pinned source blob.');
      offset = end + entry.size + 2;
      entries.push(entry.mode === '120000'
        ? { path: entry.path, type: 'symlink', target: validateSnapshotSymlinkTarget(entry.path, data.toString('utf8')) }
        : { path: entry.path, type: 'file', size: data.length, content: data.toString('base64') });
    }
  }
  entries.sort(compareCanonicalPaths);
  return validateBuildSourceSnapshot({ schemaVersion: BUILD_SNAPSHOT_SCHEMA_VERSION,
    digestAlgorithm: 'sha256', digest: computeBuildSnapshotDigest(entries), entries, sourceCommit: pinnedCommit });
}

export function validateBuildSourceSnapshot(snapshot) {
  if (!snapshot || snapshot.schemaVersion !== BUILD_SNAPSHOT_SCHEMA_VERSION || !Array.isArray(snapshot.entries)) {
    throw new Error('The build snapshot payload is invalid or unsupported.');
  }
  let previous = null;
  for (const entry of snapshot.entries) {
    const path = normalizedPath(entry?.path);
    if (!path || path.startsWith('/') || path === '..' || path.startsWith('../') || path.includes('/../')) {
      throw new Error('The build snapshot contains an unsafe path.');
    }
    if (path !== entry.path) throw new Error('The build snapshot manifest contains a non-canonical path.');
    if (!['directory', 'file', 'symlink'].includes(entry?.type)) throw new Error(`Unsupported snapshot entry type for ${path}.`);
    if (entry.type === 'file' && typeof entry.content !== 'string') throw new Error(`Snapshot file content is missing for ${path}.`);
    if (entry.type === 'symlink') {
      if (typeof entry.target !== 'string') throw new Error(`Snapshot link target is missing for ${path}.`);
      if (validateSnapshotSymlinkTarget(path, entry.target) !== entry.target) throw new Error(`Snapshot link target is not canonical for ${path}.`);
    }
    if (previous !== null && compareCanonicalPaths(previous, path) >= 0) throw new Error('The build snapshot manifest is not in canonical order.');
    previous = path;
  }
  const digest = computeBuildSnapshotDigest(snapshot.entries);
  if (digest !== snapshot.digest) throw new Error('The build snapshot digest does not match its canonical manifest.');
  return snapshot;
}

export function packBuildSourceSnapshot(snapshot) {
  const validated = validateBuildSourceSnapshot(snapshot);
  return gzipSync(Buffer.from(JSON.stringify(validated), 'utf8'), { level: 9 }).toString('base64');
}

export function unpackBuildSourceSnapshot(payload) {
  if (typeof payload !== 'string' || !payload.trim()) throw new Error('The build snapshot payload is missing.');
  if (Buffer.byteLength(payload) > DEFAULT_BUILD_SNAPSHOT_MAX_BASE64_BYTES) throw new Error('Build snapshot payload exceeds the size cap.');
  const snapshot = JSON.parse(gunzipSync(Buffer.from(payload, 'base64'), { maxOutputLength: DEFAULT_BUILD_SNAPSHOT_MAX_BASE64_BYTES }).toString('utf8'));
  return validateBuildSourceSnapshot(snapshot);
}

export function materializeBuildSourceSnapshot(snapshot, workspacePath) {
  const validated = validateBuildSourceSnapshot(snapshot);
  const root = resolve(workspacePath);
  mkdirSync(root, { recursive: true });
  for (const entry of validated.entries) {
    const destination = resolve(root, ...entry.path.split('/'));
    const rel = relative(root, destination);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('The build snapshot attempted to escape its workspace.');
    if (entry.type === 'directory') {
      mkdirSync(destination, { recursive: true });
      continue;
    }
    mkdirSync(dirname(destination), { recursive: true });
    if (entry.type === 'file') writeFileSync(destination, Buffer.from(entry.content || '', 'base64'));
    else symlinkSync(entry.target, destination);
  }
  return { workspacePath: root, digest: validated.digest, entries: validated.entries };
}

export function createBuildSnapshotWorkspace(snapshot, { temporaryRoot = tmpdir() } = {}) {
  const parent = resolve(temporaryRoot);
  mkdirSync(parent, { recursive: true });
  const buildRoot = mkdtempSync(join(parent, SNAPSHOT_WORKSPACE_PREFIX));
  const workspacePath = join(buildRoot, 'project');
  try {
    materializeBuildSourceSnapshot(snapshot, workspacePath);
    return { buildRoot, workspacePath, digest: snapshot.digest };
  } catch (error) {
    withoutAsar(() => rmSync(buildRoot, { recursive: true, force: true }));
    throw error;
  }
}

// --- Off-main-thread variants (request-path / build-start) ----------------
//
// Pinned-worktree capture and materializeBuildSourceSnapshot above stay
// synchronous filesystem operations. These wrappers run those operations
// inside a worker thread (same
// pattern as src/worktree-linked-dependencies-worker.js) so the recursive
// synchronous walk can never hold the server event loop on the hot path.
// There is deliberately NO in-process sync fallback: a worker-infrastructure
// failure rejects, and callers on the request/build-start path must treat
// that as a failure rather than falling back to the banned sync path.
function runInSnapshotWorker(taskWorkerData, { timeoutMs = 600_000, WorkerImpl = null } = {}) {
  return new Promise((resolveWorker, rejectWorker) => {
    let worker;
    try {
      const Ctor = WorkerImpl || Worker;
      worker = new Ctor(new URL('../build-source-snapshot-worker.js', import.meta.url), {
        workerData: taskWorkerData,
      });
    } catch (error) {
      rejectWorker(error);
      return;
    }
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    timer = setTimeout(() => {
      void worker.terminate();
      finish(rejectWorker, new Error(`build source snapshot worker timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    worker.once('message', (message) => {
      void worker.terminate();
      if (message?.ok) finish(resolveWorker, message.result);
      else {
        const detail = message?.error;
        if (detail?.code === 'BUILD_SNAPSHOT_TOO_LARGE') {
          finish(rejectWorker, new BuildSnapshotTooLargeError(detail));
          return;
        }
        const error = new Error(detail?.message || detail || 'build source snapshot worker failed');
        if (detail?.name) error.name = detail.name;
        if (detail?.code) error.code = detail.code;
        finish(rejectWorker, error);
      }
    });
    worker.once('error', (error) => finish(rejectWorker, error));
    worker.once('exit', (code) => {
      if (code !== 0) finish(rejectWorker, new Error(`build source snapshot worker exited with code ${code}`));
    });
  });
}

export async function capturePinnedBuildSourceSnapshot({
  projectRoot, pinnedCommit = null, sourceRef = 'HEAD', maxBase64Bytes,
  resolveCommit = resolvePinnedCommitAsync,
} = {}) {
  const commit = String(pinnedCommit || await resolveCommit(projectRoot, sourceRef)).trim().toLowerCase();
  if (!FULL_COMMIT_RE.test(commit)) throw new Error('Build snapshot capture requires an exact pinned commit.');
  return runInSnapshotWorker({ task: 'capture-git', projectRoot, pinnedCommit: commit, maxBase64Bytes });
}

/** Off-main-thread variant of materializeBuildSourceSnapshot. See the banner above. */
export function materializeBuildSourceSnapshotInWorker(snapshot, workspacePath, options = {}) {
  return runInSnapshotWorker({ task: 'materialize', snapshot, workspacePath }, options);
}

/** Off-main-thread variant of createBuildSnapshotWorkspace. See the banner above. */
export function createBuildSnapshotWorkspaceInWorker(snapshot, { temporaryRoot = tmpdir(), ...options } = {}) {
  const parent = resolve(temporaryRoot);
  mkdirSync(parent, { recursive: true });
  const buildRoot = mkdtempSync(join(parent, SNAPSHOT_WORKSPACE_PREFIX));
  const workspacePath = join(buildRoot, 'project');
  return materializeBuildSourceSnapshotInWorker(snapshot, workspacePath, options)
    .then(() => ({ buildRoot, workspacePath, digest: snapshot.digest }))
    .catch((error) => {
      withoutAsar(() => rmSync(buildRoot, { recursive: true, force: true }));
      throw error;
    });
}

export function cleanupBuildSnapshotWorkspace(workspace = {}) {
  const buildRoot = resolve(String(workspace.buildRoot || ''));
  const parent = dirname(buildRoot);
  if (!buildRoot || !basename(buildRoot).startsWith(SNAPSHOT_WORKSPACE_PREFIX)) {
    return { ok: false, error: 'Refused to clean a build workspace not owned by snapshot delivery.' };
  }
  if (workspace.workspacePath) {
    const expectedWorkspace = resolve(buildRoot, 'project');
    if (resolve(workspace.workspacePath) !== expectedWorkspace) return { ok: false, error: 'Snapshot workspace ownership could not be verified.' };
  }
  try {
    withoutAsar(() => rmSync(buildRoot, { recursive: true, force: true }));
    return { ok: true, buildRoot, parent };
  } catch (error) {
    return { ok: false, error: error?.message || String(error), buildRoot };
  }
}
