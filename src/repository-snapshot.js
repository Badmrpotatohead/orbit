import {
  closeSync,
  createReadStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { stat as statAsync } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { execGitInWorker } from './git-executor.js';
import { boundedPatchHunks } from './staged-patch.js';

export const REPOSITORY_SNAPSHOT_SCHEMA_VERSION = 1;
export const CHANGE_CLASSIFICATION = Object.freeze({
  PREEXISTING_UNCHANGED: 'PREEXISTING_UNCHANGED',
  RUN_ADDED: 'RUN_ADDED',
  RUN_MODIFIED: 'RUN_MODIFIED',
  CONCURRENT_CHANGED: 'CONCURRENT_CHANGED',
  RENAMED_OR_DELETED: 'RENAMED_OR_DELETED',
  UNTRACKED_PREEXISTING: 'UNTRACKED_PREEXISTING',
  UNTRACKED_NEW: 'UNTRACKED_NEW',
  SNAPSHOT_UNKNOWN: 'SNAPSHOT_UNKNOWN',
});

export const OVERLAP_OUTCOME = Object.freeze({
  SAFE_UNRELATED_DIRTY: 'SAFE_UNRELATED_DIRTY',
  SNAPSHOT_MISSING: 'SNAPSHOT_MISSING',
  SNAPSHOT_CORRUPT: 'SNAPSHOT_CORRUPT',
  CONCURRENT_CHANGE_UNATTRIBUTED: 'CONCURRENT_CHANGE_UNATTRIBUTED',
});

const repositoryGitQueues = new Map();

// A momentarily unreadable loose object ("fatal: unable to read <sha>",
// "object file is empty", "did not match any file(s) known to git") is a
// TRANSIENT visibility race under concurrent git activity on Windows — NOT
// repository corruption. Treating the first such failure as SNAPSHOT_CORRUPT
// made Orbit fail-closed on healthy repos and refuse to run (HereForIt #1418,
// 2026-07-19; the same glitch also threw during finalize on Orbit/BLC). Retry
// this narrow class a few times with a short backoff before surfacing it.
const _TRANSIENT_GIT_RE = /(unable to read|object file .* is empty|loose object .* is corrupt|short read while indexing|error: cannot read object|packfile .* cannot be accessed|unable to open .* object|resource temporarily unavailable|\btimeout\b|timed out|ETIMEDOUT)/i;
const _OBJECT_READ_GIT_RE = /(unable to read|object file .* is empty|loose object .* is corrupt|error: cannot read object|packfile .* cannot be accessed|unable to open .* object)/i;
const SNAPSHOT_ERROR_TEXT_LIMIT = 4_000;
export const SNAPSHOT_RETRY_BACKOFF_MS = Object.freeze([500, 1_000, 2_000, 4_000]);
const truncateSnapshotText = value => String(value ?? '').slice(0, SNAPSHOT_ERROR_TEXT_LIMIT);
export const isTransientGitError = (error) => _TRANSIENT_GIT_RE.test(`${error?.stderr || ''}\n${error?.message || error || ''}`);
const _isTransientGitError = isTransientGitError;
const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function snapshotFailureEvidence(error, throwSite) {
  const git = error?.snapshotGit || null;
  return {
    throwSite,
    message: truncateSnapshotText(error?.message || error),
    stderr: truncateSnapshotText(git?.stderr || error?.stderr || ''),
    exitCode: git?.exitCode ?? error?.exitCode ?? error?.status ?? null,
    argv: Array.isArray(git?.argv) ? [...git.argv] : null,
    elapsedMs: git?.elapsedMs ?? null,
    timedOut: git?.timedOut === true,
    objectReadFailure: git?.objectReadFailure === true,
  };
}

function snapshotError(code, message, throwSite, cause = null) {
  const evidence = snapshotFailureEvidence(cause || { message }, throwSite);
  evidence.underlyingMessage = evidence.message;
  evidence.message = message;
  return Object.assign(new Error(message), { code, snapshotEvidence: evidence });
}

const git = async (cwd, args, { allowFailure = false, transientRetries = SNAPSHOT_RETRY_BACKOFF_MS.length } = {}) => {
  let lastError = null;
  for (let attempt = 0; attempt <= transientRetries; attempt += 1) {
    const startedAt = Date.now();
    try {
      const { stdout } = await execGitInWorker(cwd, args, {
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        label: 'repository-snapshot',
      });
      return stdout;
    } catch (error) {
      const detail = `${error?.stderr || ''}\n${error?.message || error || ''}`;
      error.snapshotGit = {
        argv: [...args], elapsedMs: Date.now() - startedAt,
        stderr: truncateSnapshotText(error?.stderr || error?.message || ''),
        exitCode: error?.exitCode ?? error?.status ?? null,
        timedOut: /\btimeout\b|timed out|ETIMEDOUT/i.test(detail),
        objectReadFailure: _OBJECT_READ_GIT_RE.test(detail),
      };
      lastError = error;
      if (attempt < transientRetries && _isTransientGitError(error)) {
        const delay = SNAPSHOT_RETRY_BACKOFF_MS[Math.min(attempt, SNAPSHOT_RETRY_BACKOFF_MS.length - 1)];
        console.warn(`[repository-snapshot] git retry attempt=${attempt + 1}/${transientRetries} delay_ms=${delay} argv=${args.join(' ')} error=${truncateSnapshotText(error.snapshotGit.stderr)}`);
        await _sleep(delay);
        continue;
      }
      break;
    }
  }
  if (allowFailure) return '';
  throw lastError;
};

function serializeRepositoryGit(repositoryRoot, operation) {
  const key = resolve(String(repositoryRoot || '.')).toLowerCase();
  const previous = repositoryGitQueues.get(key) || Promise.resolve();
  const result = previous.catch(() => {}).then(operation);
  const tail = result.then(() => {}, () => {});
  repositoryGitQueues.set(key, tail);
  return result.finally(() => {
    if (repositoryGitQueues.get(key) === tail) repositoryGitQueues.delete(key);
  });
}

const sha256 = value => createHash('sha256').update(value).digest('hex');
const normalizePath = value => String(value || '').replace(/\\/g, '/').replace(/^\.\//, '');
const splitZero = value => String(value || '').split('\0').filter(Boolean);
const stableValue = value => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  }
  return value;
};
const stableJson = value => JSON.stringify(stableValue(value));

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function fileIdentity(root, path) {
  const absolute = join(root, ...normalizePath(path).split('/'));
  try {
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) return { kind: 'symlink', hash: sha256(Buffer.from(readlinkSync(absolute), 'utf8')), size: stat.size };
    if (!stat.isFile()) return { kind: stat.isDirectory() ? 'directory' : 'special', hash: null, size: stat.size };
    return { kind: 'file', hash: await hashFile(absolute), size: stat.size };
  } catch {
    return { kind: 'missing', hash: null, size: null };
  }
}

export function parsePatchHunks(patch) {
  const hunks = [];
  for (const line of String(patch || '').split(/\r?\n/)) {
    const match = line.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
    if (!match) continue;
    hunks.push({
      oldStart: Number(match[1]),
      oldLines: match[2] == null ? 1 : Number(match[2]),
      newStart: Number(match[3]),
      newLines: match[4] == null ? 1 : Number(match[4]),
    });
  }
  return hunks;
}

async function patchIdentity(root, args) {
  const separator = args.indexOf('--');
  const pathspec = separator >= 0 ? args.slice(separator + 1) : [];
  const metadataArgs = [
    ...args.slice(0, separator >= 0 ? separator : args.length)
      .filter(arg => arg !== '--binary' && arg !== '--full-index' && !String(arg).startsWith('--unified=')),
    '--numstat', '--no-ext-diff',
    ...(separator >= 0 ? ['--', ...pathspec] : []),
  ];
  const numstat = await git(root, metadataArgs);
  if (/(?:^|\r?\n)-\t-\t/.test(numstat)) {
    // Git has already classified this as binary. Its patch body can be larger
    // than the guard's safety-check buffer, while ownership only needs the
    // compact identity and hunk list (which is empty for binary files).
    const identity = { binary: true, numstat: String(numstat).trim(), pathspec };
    return { hash: sha256(Buffer.from(stableJson(identity), 'utf8')), hunks: [], empty: false, binary: true };
  }
  const patch = await git(root, args);
  return { hash: sha256(Buffer.from(patch, 'utf8')), hunks: boundedPatchHunks(patch), empty: patch.length === 0 };
}

async function indexEntries(root) {
  const listing = await git(root, ['ls-files', '--stage', '-z']);
  const fields = splitZero(listing);
  const entries = new Map();
  for (const field of fields) {
    const match = field.match(/^(\d{6}) ([0-9a-f]{40,64}) (\d)\t([\s\S]+)$/);
    if (!match) continue;
    entries.set(normalizePath(match[4]), { mode: match[1], blob: match[2], stage: Number(match[3]) });
  }
  return { entries, listing };
}

async function nameStatus(root, args) {
  const fields = splitZero(await git(root, [...args, '-z'], { allowFailure: true }));
  const rows = [];
  for (let index = 0; index < fields.length; index += 1) {
    const token = fields[index];
    const tab = token.indexOf('\t');
    const status = tab >= 0 ? token.slice(0, tab) : token;
    const firstPath = normalizePath(tab >= 0 ? token.slice(tab + 1) : fields[++index]);
    if (/^[RC]/.test(status)) {
      rows.push({ status, oldPath: firstPath, path: normalizePath(fields[++index]) });
    } else {
      rows.push({ status, path: firstPath });
    }
  }
  return rows.filter(row => row.path);
}

// Async: this runs inside the agent-spawn heavy-op window and the candidate
// set scales with every path-prefix of every untracked path — a synchronous
// stat loop here contributed to multi-second event-loop holds during launch.
async function nestedRepositoryInventory(root, untrackedPaths) {
  const candidates = new Set();
  for (const path of untrackedPaths) {
    const parts = normalizePath(path).split('/');
    for (let i = 1; i <= parts.length; i += 1) candidates.add(parts.slice(0, i).join('/'));
  }
  const nested = [];
  for (const path of candidates) {
    const absolute = join(root, ...path.split('/'));
    try {
      if (!(await statAsync(absolute)).isDirectory()) continue;
      const gitMarker = await statAsync(join(absolute, '.git')).then(() => true, () => false);
      if (gitMarker) nested.push({ path, representation: 'excluded-nested-repository' });
    } catch { /* raced with a filesystem change */ }
  }
  return nested.sort((a, b) => a.path.localeCompare(b.path));
}

async function captureRepositoryStateUnlocked(repositoryRoot) {
  const [rootRaw, gitCommonDirRaw] = String(await git(repositoryRoot, ['rev-parse', '--show-toplevel', '--git-common-dir'])).trim().split(/\r?\n/, 2);
  const root = realpathSync(rootRaw);
  const gitCommonDir = realpathSync(resolve(root, gitCommonDirRaw));
  const head = (await git(root, ['rev-parse', 'HEAD'], { allowFailure: true })).trim() || null;
  const { entries, listing: indexListing } = await indexEntries(root);
  const stagedRows = await nameStatus(root, ['diff', '--cached', '--name-status', '--find-renames', 'HEAD']);
  const unstagedRows = await nameStatus(root, ['diff', '--name-status', '--find-renames']);
  const trackedPaths = new Set([...stagedRows, ...unstagedRows].flatMap(row => [row.oldPath, row.path]).filter(Boolean));
  const tracked = {};
  for (const path of [...trackedPaths].sort()) {
    const index = entries.get(path) || null;
    const stagedPatch = await patchIdentity(root, ['diff', '--cached', '--binary', '--unified=0', '--no-ext-diff', '--', path]);
    const unstagedPatch = await patchIdentity(root, ['diff', '--binary', '--unified=0', '--no-ext-diff', '--', path]);
    const stagedState = stagedRows.find(row => row.path === path || row.oldPath === path) || null;
    const unstagedState = unstagedRows.find(row => row.path === path || row.oldPath === path) || null;
    tracked[path] = {
      headBlob: head ? (await git(root, ['rev-parse', `${head}:${path}`], { allowFailure: true })).trim() || null : null,
      index,
      worktree: await fileIdentity(root, path),
      stagedStatus: stagedState?.status || null,
      unstagedStatus: unstagedState?.status || null,
      renameFrom: stagedState?.oldPath || unstagedState?.oldPath || null,
      renameTo: stagedState?.path || unstagedState?.path || null,
      stagedPatch,
      unstagedPatch,
    };
  }

  const untrackedPaths = splitZero(await git(root, ['ls-files', '--others', '--exclude-standard', '-z'])).map(normalizePath).sort();
  const nestedRepositories = await nestedRepositoryInventory(root, untrackedPaths);
  const nestedPrefixes = nestedRepositories.map(item => `${item.path.replace(/\/$/, '')}/`);
  const untracked = {};
  for (const path of untrackedPaths) {
    if (nestedRepositories.some(item => path === item.path) || nestedPrefixes.some(prefix => path.startsWith(prefix))) continue;
    untracked[path] = await fileIdentity(root, path);
  }

  const submodules = [...entries.entries()]
    .filter(([, entry]) => entry.mode === '160000')
    .map(([path, entry]) => ({ path, commit: entry.blob, representation: 'gitlink-only-content-excluded' }));
  const statusPorcelainV2 = await git(root, ['status', '--porcelain=v2', '-z', '--untracked-files=all'], { allowFailure: true });
  return {
    repository: {
      rootHash: sha256(Buffer.from(root.toLowerCase(), 'utf8')),
      commonGitDirHash: sha256(Buffer.from(gitCommonDir.toLowerCase(), 'utf8')),
      rootBasename: basename(root),
    },
    head,
    baselineHead: head,
    startedAt: new Date().toISOString(),
    baselineDirtyPaths: [...new Set([...trackedPaths, ...untrackedPaths])].sort(),
    indexIdentity: sha256(Buffer.from(indexListing, 'utf8')),
    statusIdentity: sha256(Buffer.from(statusPorcelainV2, 'utf8')),
    // Raw scan output, returned for in-process reuse only. createRepositorySnapshot
    // strips it before writing the durable artifact so the schema and integrity
    // hash are unchanged.
    statusPorcelainV2,
    tracked,
    stagedPaths: stagedRows,
    unstagedPaths: unstagedRows,
    untracked,
    submodules,
    nestedRepositories,
    exclusions: {
      ignoredFiles: 'excluded-by-git-ignore-rules',
      submoduleContents: 'excluded; gitlink commit recorded',
      nestedRepositoryContents: 'excluded; boundary path recorded',
      fileContents: 'excluded; SHA-256 and Git object identities only',
    },
  };
}

export function captureRepositoryState(repositoryRoot) {
  return serializeRepositoryGit(repositoryRoot, () => captureRepositoryStateUnlocked(repositoryRoot))
    .catch(error => {
      error.snapshotEvidence ||= snapshotFailureEvidence(error, 'capture-repository-state');
      throw error;
    });
}

function snapshotPath(snapshotId, snapshotsDir) {
  const id = String(snapshotId || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw snapshotError(OVERLAP_OUTCOME.SNAPSHOT_CORRUPT, 'Snapshot artifact has an invalid identifier', 'snapshot-id-invalid');
  const base = resolve(snapshotsDir);
  const target = resolve(base, `${id}.json`);
  if (!target.startsWith(`${base}${sep}`)) throw snapshotError(OVERLAP_OUTCOME.SNAPSHOT_CORRUPT, 'Snapshot artifact path escaped its storage directory', 'snapshot-path-escape');
  return target;
}

export function writeSnapshotAtomic(snapshot, snapshotsDir) {
  mkdirSync(snapshotsDir, { recursive: true });
  const target = snapshotPath(snapshot.snapshotId, snapshotsDir);
  const partial = `${target}.${process.pid}.${randomUUID()}.partial`;
  const payload = { ...snapshot };
  delete payload.integrity;
  payload.integrity = { algorithm: 'sha256', hash: sha256(Buffer.from(stableJson(payload), 'utf8')) };
  let fd = null;
  try {
    fd = openSync(partial, 'wx', 0o600);
    writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(partial, target);
  } catch (error) {
    if (fd != null) { try { closeSync(fd); } catch {} }
    try { rmSync(partial, { force: true }); } catch {}
    throw error;
  }
  return payload;
}

// #6540-launch-latency — capturing a snapshot already runs, and already keeps,
// the exact `git status --porcelain=v2 -z --untracked-files=all` output that
// the tree-debt observation immediately re-ran against the same root. The raw
// bytes are NOT part of the durable artifact (they would change its schema and
// integrity hash), so they ride a WeakMap keyed by the snapshot object: any
// caller holding the snapshot this launch attempt just produced can reuse the
// scan, and the entry is collected with the attempt's snapshot object. No
// timer, no cache eviction policy, no cross-attempt lifetime.
const CAPTURED_STATUS_PORCELAIN_V2 = new WeakMap();

/**
 * The raw porcelain-v2 status output captured while producing `snapshot`, or
 * null when this process did not capture it (e.g. the snapshot was read back
 * from disk, or was a head-only synthetic snapshot). A null return always means
 * "no reusable scan" — never "the tree is clean".
 */
export function capturedStatusPorcelainV2(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  return CAPTURED_STATUS_PORCELAIN_V2.get(snapshot) ?? null;
}

export function createRepositorySnapshot({ repositoryRoot, snapshotsDir, rootQueueRowId, authoritativePromptNumber, snapshotId = randomUUID(), capturedAt = new Date().toISOString() }) {
  return serializeRepositoryGit(repositoryRoot, async () => {
    const state = await captureRepositoryStateUnlocked(repositoryRoot);
    const { statusPorcelainV2, ...persisted } = state;
    const payload = writeSnapshotAtomic({
      schemaVersion: REPOSITORY_SNAPSHOT_SCHEMA_VERSION,
      snapshotId,
      rootQueueRowId: Number(rootQueueRowId),
      authoritativePromptNumber: authoritativePromptNumber == null ? null : String(authoritativePromptNumber),
      capturedAt,
      ...persisted,
    }, snapshotsDir);
    if (typeof statusPorcelainV2 === 'string') {
      CAPTURED_STATUS_PORCELAIN_V2.set(payload, statusPorcelainV2);
    }
    return payload;
  });
}

export function readRepositorySnapshot(snapshotId, snapshotsDir) {
  let target;
  try { target = snapshotPath(snapshotId, snapshotsDir); }
  catch (error) { throw error; }
  if (!existsSync(target)) throw snapshotError(OVERLAP_OUTCOME.SNAPSHOT_MISSING, `Snapshot artifact ${snapshotId} is missing`, 'snapshot-file-missing');
  let snapshot;
  try { snapshot = JSON.parse(readFileSync(target, 'utf8')); }
  catch (error) { throw snapshotError(OVERLAP_OUTCOME.SNAPSHOT_CORRUPT, `Snapshot artifact ${snapshotId} contains unreadable JSON`, 'snapshot-json-unreadable', error); }
  if (snapshot.schemaVersion !== REPOSITORY_SNAPSHOT_SCHEMA_VERSION || snapshot.snapshotId !== snapshotId) {
    throw snapshotError(OVERLAP_OUTCOME.SNAPSHOT_CORRUPT, `Snapshot artifact ${snapshotId} has an unsupported schema or identity`, 'snapshot-schema-or-identity');
  }
  const integrity = snapshot.integrity;
  const payload = { ...snapshot };
  delete payload.integrity;
  if (integrity?.algorithm !== 'sha256' || integrity.hash !== sha256(Buffer.from(stableJson(payload), 'utf8'))) {
    throw snapshotError(OVERLAP_OUTCOME.SNAPSHOT_CORRUPT, `Snapshot artifact ${snapshotId} failed integrity validation`, 'snapshot-integrity-hash');
  }
  return snapshot;
}

export async function ensureInitialSnapshot({ row, repositoryRoot, snapshotsDir }) {
  const existingId = row?.initial_snapshot_id ?? row?.initialSnapshotId ?? null;
  if (existingId) return { created: false, snapshot: readRepositorySnapshot(existingId, snapshotsDir) };
  const fallbackAttempt = Number(row?.fallback_attempt ?? row?.fallbackAttempt ?? 0);
  const parentQueueRowId = row?.parent_queue_row_id ?? row?.parentQueueRowId ?? null;
  const isFallback = fallbackAttempt > 0 || !!(row?.is_fallback ?? row?.isFallback);
  // #5951 — this column is set only when held work is deliberately re-dispatched
  // after its baseline moved. It must never override true fallback protection.
  const freshBaselineRedispatch = Number(row?.fresh_baseline_redispatch ?? row?.freshBaselineRedispatch ?? 0) === 1;
  if (isFallback || (parentQueueRowId != null && !freshBaselineRedispatch)) {
    throw Object.assign(new Error(
      isFallback
        ? 'Fallback lineage has no root starting-state snapshot; a fallback cannot capture a fresh shared-worktree baseline.'
        : 'Parented launch is missing its root starting-state snapshot and is not marked as an intentional fresh-baseline redispatch.',
    ), { code: OVERLAP_OUTCOME.SNAPSHOT_MISSING });
  }
  const rootQueueRowId = Number(row?.root_queue_row_id ?? row?.rootQueueRowId ?? row?.id);
  const authoritativePromptNumber = row?.authoritative_prompt_number ?? row?.authoritativePromptNumber ?? row?.prompt_number ?? row?.promptNumber ?? null;
  return {
    created: true,
    snapshot: await createRepositorySnapshot({ repositoryRoot, snapshotsDir, rootQueueRowId, authoritativePromptNumber }),
  };
}

function runEvidenceMap(runEvidence = {}) {
  const map = new Map();
  const source = runEvidence instanceof Map ? [...runEvidence.entries()] : Object.entries(runEvidence || {});
  for (const [path, evidence] of source) map.set(normalizePath(path), evidence || {});
  return map;
}

function sameIdentity(a, b) {
  return a?.kind === b?.kind && a?.hash === b?.hash && a?.size === b?.size;
}

async function compareRepositorySnapshotUnlocked({ snapshot, repositoryRoot, runEvidence = {} }) {
  if (!snapshot?.snapshotId) {
    return { outcome: OVERLAP_OUTCOME.SNAPSHOT_MISSING, blocked: true, classifications: [{ path: null, classification: CHANGE_CLASSIFICATION.SNAPSHOT_UNKNOWN }] };
  }
  const current = await captureRepositoryStateUnlocked(repositoryRoot);
  if (current.repository.rootHash !== snapshot.repository?.rootHash || current.repository.commonGitDirHash !== snapshot.repository?.commonGitDirHash) {
    return { outcome: OVERLAP_OUTCOME.SNAPSHOT_CORRUPT, blocked: true, classifications: [{ path: null, classification: CHANGE_CLASSIFICATION.SNAPSHOT_UNKNOWN }] };
  }
  const evidence = runEvidenceMap(runEvidence);
  const headChangedRows = snapshot.head && current.head && snapshot.head !== current.head
    ? await nameStatus(repositoryRoot, ['diff', '--name-status', '--find-renames', snapshot.head, current.head])
    : [];
  const headChanged = new Map();
  for (const row of headChangedRows) {
    headChanged.set(row.path, row);
    if (row.oldPath) headChanged.set(row.oldPath, row);
  }
  const paths = new Set([
    ...Object.keys(snapshot.tracked || {}),
    ...Object.keys(snapshot.untracked || {}),
    ...Object.keys(snapshot.generatedBaseline || {}),
    ...Object.keys(current.tracked || {}),
    ...Object.keys(current.untracked || {}),
    ...evidence.keys(),
    ...headChanged.keys(),
  ]);
  const classifications = [];
  for (const path of [...paths].sort()) {
    const beforeTracked = snapshot.tracked?.[path];
    const beforeUntracked = snapshot.untracked?.[path];
    const nowTracked = current.tracked?.[path];
    const nowUntracked = current.untracked?.[path];
    const proof = evidence.get(path);
    const headChange = headChanged.get(path);
    const generatedBaseline = snapshot.generatedBaseline?.[path];
    if (generatedBaseline) {
      const currentGeneratedIdentity = await fileIdentity(repositoryRoot, path);
      if (sameIdentity(generatedBaseline, currentGeneratedIdentity)) {
        classifications.push({ path, classification: CHANGE_CLASSIFICATION.PREEXISTING_UNCHANGED, owned: false });
      } else {
        classifications.push(proof
          ? { path, classification: CHANGE_CLASSIFICATION.RUN_MODIFIED, owned: true }
          : { path, classification: CHANGE_CLASSIFICATION.CONCURRENT_CHANGED, owned: false, reason: 'Orbit-generated launch file changed' });
      }
      continue;
    }
    const baselineDirty = !!beforeTracked;
    if (beforeUntracked) {
      if (sameIdentity(beforeUntracked, nowUntracked)) classifications.push({ path, classification: CHANGE_CLASSIFICATION.UNTRACKED_PREEXISTING, owned: false });
      else classifications.push({ path, classification: CHANGE_CLASSIFICATION.CONCURRENT_CHANGED, owned: false, reason: 'pre-existing untracked identity changed' });
      continue;
    }
    if (!beforeTracked && nowUntracked) {
      classifications.push({ path, classification: CHANGE_CLASSIFICATION.UNTRACKED_NEW, owned: !!proof, attributable: !!proof });
      continue;
    }
    const renameOrDelete = /[RD]/.test(`${beforeTracked?.stagedStatus || ''}${beforeTracked?.unstagedStatus || ''}${nowTracked?.stagedStatus || ''}${nowTracked?.unstagedStatus || ''}${headChange?.status || ''}`);
    if (renameOrDelete) {
      classifications.push({ path, classification: CHANGE_CLASSIFICATION.RENAMED_OR_DELETED, owned: !!proof, attributable: !!proof });
      continue;
    }
    if (baselineDirty && nowTracked && stableJson(beforeTracked) === stableJson(nowTracked)) {
      classifications.push({ path, classification: CHANGE_CLASSIFICATION.PREEXISTING_UNCHANGED, owned: false });
      continue;
    }
    if (baselineDirty && (nowTracked || proof)) {
      classifications.push(proof
        ? { path, classification: CHANGE_CLASSIFICATION.RUN_MODIFIED, owned: true }
        : { path, classification: CHANGE_CLASSIFICATION.CONCURRENT_CHANGED, owned: false });
      continue;
    }
    if (proof) {
      const addedByRun = String(headChange?.status || proof?.status || '').startsWith('A');
      const wasAtHead = !!nowTracked?.headBlob || !!beforeTracked?.headBlob || (!!headChange && !addedByRun);
      classifications.push({ path, classification: wasAtHead ? CHANGE_CLASSIFICATION.RUN_MODIFIED : CHANGE_CLASSIFICATION.RUN_ADDED, owned: true });
    } else if (nowTracked || headChange) {
      classifications.push({ path, classification: CHANGE_CLASSIFICATION.CONCURRENT_CHANGED, owned: false });
    } else if (baselineDirty) {
      classifications.push({ path, classification: CHANGE_CLASSIFICATION.CONCURRENT_CHANGED, owned: false, reason: 'launch-time tracked change disappeared' });
    }
  }

  const concurrent = classifications.filter(item => item.classification === CHANGE_CLASSIFICATION.CONCURRENT_CHANGED
    || (item.classification === CHANGE_CLASSIFICATION.UNTRACKED_NEW && !item.owned));
  const preexisting = classifications.filter(item => [CHANGE_CLASSIFICATION.PREEXISTING_UNCHANGED, CHANGE_CLASSIFICATION.UNTRACKED_PREEXISTING].includes(item.classification));
  const ownedPaths = classifications.filter(item => item.owned).map(item => item.path);
  const unownedPaths = classifications.filter(item => !item.owned).map(item => item.path).filter(Boolean);
  let outcome = null;
  if (ownedPaths.length === 0 && concurrent.length) outcome = OVERLAP_OUTCOME.CONCURRENT_CHANGE_UNATTRIBUTED;
  else if (preexisting.length) outcome = OVERLAP_OUTCOME.SAFE_UNRELATED_DIRTY;
  return {
    outcome,
    blocked: false,
    classifications,
    ownedPaths,
    unownedPaths,
  };
}

export function compareRepositorySnapshot(options) {
  return serializeRepositoryGit(options.repositoryRoot, () => compareRepositorySnapshotUnlocked(options))
    .catch(error => {
      error.snapshotEvidence ||= snapshotFailureEvidence(error, 'compare-repository-snapshot');
      throw error;
    });
}

export function buildRunEvidenceFromCommits(repositoryRoot, commits = []) {
  return serializeRepositoryGit(repositoryRoot, async () => {
    const evidence = {};
    for (const commit of commits) {
      const hash = typeof commit === 'string' ? commit : commit?.hash;
      if (!hash) continue;
      const parent = (await git(repositoryRoot, ['rev-parse', `${hash}^`], { allowFailure: true })).trim();
      if (!parent) continue;
      const paths = await nameStatus(repositoryRoot, ['diff', '--name-status', '--find-renames', parent, hash]);
      for (const row of paths) {
        const path = row.path;
        const patch = await git(repositoryRoot, ['diff', '--no-ext-diff', '--unified=0', parent, hash, '--', path], { allowFailure: true });
        evidence[path] = {
          source: 'attributed-commit',
          commit: hash,
          status: row.status,
          oldPath: row.oldPath || null,
          hunks: parsePatchHunks(patch),
        };
        if (row.oldPath) evidence[row.oldPath] = { ...evidence[path], renamedTo: path };
      }
    }
    return evidence;
  });
}

/**
 * Build run evidence from the commits an isolated run made on its OWN run branch
 * (baseline..runBranch). An isolated run commits on `run/q<rowId>`, which is what
 * the slot working tree is checked out on at finalize time; those commits are the
 * run's own work, not a foreign concurrent change. Feeding them as run evidence
 * lets `compareRepositorySnapshot` attribute the run's committed paths as owned so
 * they can never be misread as CONCURRENT_CHANGE_UNATTRIBUTED — which is exactly
 * what happened when a non-'commit' expected_outcome stripped the row-attributed
 * commit (Prompt #5960). It never fabricates ownership for anything the run branch
 * does not actually contain, so genuine shared-tree collisions are untouched.
 *
 * Returns {} when the run branch is absent (already integrated + deleted), points
 * at the baseline, or cannot be read — evidence is additive and best-effort.
 */
export function buildRunEvidenceFromRunBranch({ repositoryRoot, baselineCommit, runBranch }) {
  const branch = String(runBranch || '').trim();
  const baseline = String(baselineCommit || '').trim().toLowerCase();
  if (!branch || !/^[0-9a-f]{7,64}$/.test(baseline)) return Promise.resolve({});
  return serializeRepositoryGit(repositoryRoot, async () => {
    const ref = `refs/heads/${branch}`;
    const exists = (await git(repositoryRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFailure: true })).trim();
    if (!/^[0-9a-f]{40,64}$/.test(exists) || exists.toLowerCase() === baseline) return {};
    const listed = (await git(repositoryRoot, ['rev-list', '--reverse', `${baseline}..${ref}`], { allowFailure: true })).trim();
    const commits = listed ? listed.split(/\r?\n/).map(hash => hash.trim().toLowerCase()).filter(Boolean) : [];
    if (!commits.length) return {};
    const evidence = {};
    for (const hash of commits) {
      const paths = await nameStatus(repositoryRoot, ['diff', '--name-status', '--find-renames', `${hash}^`, hash]);
      for (const row of paths) {
        const path = row.path;
        const patch = await git(repositoryRoot, ['diff', '--no-ext-diff', '--unified=0', `${hash}^`, hash, '--', path], { allowFailure: true });
        evidence[path] = { source: 'run-branch-commit', commit: hash, status: row.status, oldPath: row.oldPath || null, hunks: parsePatchHunks(patch) };
        if (row.oldPath) evidence[row.oldPath] = { ...evidence[path], renamedTo: path };
      }
    }
    return evidence;
  }).catch(() => ({}));
}

/**
 * Attribute the dirty content of an isolated worktree against the exact commit
 * persisted in its launch identity. This deliberately ignores an older shared-
 * checkout snapshot: files changed after the actual isolated baseline belong
 * to this run even when the agent exited before it could create a commit.
 */
export function buildRunEvidenceFromWorktree({ repositoryRoot, baselineCommit, snapshotBaseline = null }) {
  const baseline = String(baselineCommit || '').trim().toLowerCase();
  if (!repositoryRoot || !/^[0-9a-f]{7,64}$/.test(baseline)) return Promise.resolve({});
  return serializeRepositoryGit(repositoryRoot, async () => {
    const evidence = {};
    const historicalBaseline = String(snapshotBaseline || '').trim().toLowerCase();
    if (/^[0-9a-f]{7,64}$/.test(historicalBaseline) && historicalBaseline !== baseline) {
      const baselineRows = await nameStatus(repositoryRoot, [
        'diff', '--name-status', '--find-renames', historicalBaseline, baseline,
      ]);
      for (const row of baselineRows) {
        evidence[row.path] = {
          source: 'isolated-launch-baseline-advance',
          snapshotBaseline: historicalBaseline,
          baselineCommit: baseline,
          status: row.status,
          oldPath: row.oldPath || null,
        };
        if (row.oldPath) evidence[row.oldPath] = { ...evidence[row.path], renamedTo: row.path };
      }
    }
    const rows = await nameStatus(repositoryRoot, [
      'diff', '--name-status', '--find-renames', baseline,
    ]);
    for (const row of rows) {
      evidence[row.path] = {
        source: 'isolated-launch-baseline',
        baselineCommit: baseline,
        status: row.status,
        oldPath: row.oldPath || null,
      };
      if (row.oldPath) evidence[row.oldPath] = { ...evidence[row.path], renamedTo: row.path };
    }
    const untracked = splitZero(await git(repositoryRoot, [
      'ls-files', '--others', '--exclude-standard', '-z',
    ], { allowFailure: true })).map(normalizePath);
    for (const path of untracked) {
      evidence[path] = {
        source: 'isolated-launch-baseline',
        baselineCommit: baseline,
        status: 'A',
        untracked: true,
      };
    }
    return evidence;
  }).catch(() => ({}));
}

export function snapshotFailureOutcome(error) {
  return error?.code === OVERLAP_OUTCOME.SNAPSHOT_MISSING
    ? OVERLAP_OUTCOME.SNAPSHOT_MISSING
    : OVERLAP_OUTCOME.SNAPSHOT_CORRUPT;
}
