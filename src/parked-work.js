// #7848 — parked Needs You work must come back, and must never be silently
// stranded.
//
// WHY THIS EXISTS
// 2026-09-23 16:05:40 the Needs You "park overlay" action moved eleven dirty
// paths out of Lanternwake's canonical checkout into
// refs/salvage/needs-you-lanternwake-2026-09-23T20-05-40-977Z (stash 80df9892),
// including an author-approved 745 MB LFS map. Main fast-forwarded a minute
// later, the dirty-checkout alarm cleared, and nothing anywhere said the work
// was gone. Other agents built on the reverted map for a day. Parking had a
// writer and no reader: no record of what was parked, no alarm that outlived
// the dirty-checkout alarm, and no restore path.
//
// This module is that reader. Every park writes a durable record; a pending
// record raises the `parked-work-waiting` Needs You alarm, which stays until
// the work is restored or explicitly discarded; restore is all-or-nothing on
// the safe path and per-file on the conflict path; discard never deletes the
// ref; and no cleanup may delete a parked-overlay ref whose record is pending.
//
// STORAGE
// Records live in the repository's common Git directory:
//   <git-common-dir>/orbit/parked-work/<ref with "/" -> "~">.json
// That location is shared by every worktree of the project, never appears in
// `git status`, cannot be parked by a later park, and is readable with plain
// fs calls from the salvage-ref listing and the retention guard (both run in
// the Git executor worker without a database).

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CODEX_MCP_MANAGED_PATH } from './git-exclude.js';
import { parseRuleContractMarker } from './project-rule-file-contract.js';
import { notifySalvageRefChanged } from './salvage-ref-events.js';

export const PARKED_WORK_CONDITION = 'parked-work-waiting';
export const PARKED_WORK_RECORD_VERSION = 1;
export const PARKED_WORK_STATES = Object.freeze({ PENDING: 'pending', RESTORED: 'restored', DISCARDED: 'discarded' });
export const PARKED_WORK_RESOLUTIONS = Object.freeze(['mine', 'current', 'both']);
export const PARKED_WORK_REVIEW_DIR = '.orbit/parked-work';

// Every Needs You park — the single and bulk "park overlay" actions — names
// its ref refs/salvage/needs-you-<slug>-<stamp>.
export const PARKED_OVERLAY_REF_RE = /^refs\/salvage\/needs-you-[A-Za-z0-9._-]+$/;
const SALVAGE_REF_RE = /^refs\/salvage\/[A-Za-z0-9._/-]+$/;
const HASH_RE = /^[a-f0-9]{40,64}$/i;
const ZERO_OID_RE = /^0+$/;
const LFS_POINTER_RE = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\s*\noid sha256:([a-f0-9]{64})\s*\nsize (\d+)/;
const GENERATED_RULE_FILES = new Set(['ORBIT.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md']);

// Files Orbit rewrites on its own. Parking them only strands a stale copy of
// something Orbit regenerates, and restoring them would overwrite the newer
// generated copy. They are left out of park scope and never restored (#7848
// item 8; see context/core/git-lifecycle-hygiene-reference-delta.md).
export function isOrbitRegeneratedPath(value) {
  const path = normalizeRepoPath(value);
  return path === '.orbit' || path.startsWith('.orbit/') || path === CODEX_MCP_MANAGED_PATH;
}

export function isParkedOverlayRef(ref) {
  return PARKED_OVERLAY_REF_RE.test(String(ref || '').trim());
}

function normalizeRepoPath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

// ── storage ─────────────────────────────────────────────────────────────────

export function resolveGitCommonDir(projectRoot) {
  const root = resolve(String(projectRoot || ''));
  const dotGit = join(root, '.git');
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
    const match = readFileSync(dotGit, 'utf8').match(/^\s*gitdir:\s*(.+?)\s*$/im);
    if (!match) return null;
    const worktreeGitDir = resolve(root, match[1]);
    const commonDirFile = join(worktreeGitDir, 'commondir');
    return existsSync(commonDirFile)
      ? resolve(worktreeGitDir, readFileSync(commonDirFile, 'utf8').trim())
      : worktreeGitDir;
  } catch {
    return null;
  }
}

export function parkRecordDirectory(projectRoot) {
  const commonDir = resolveGitCommonDir(projectRoot);
  return commonDir ? join(commonDir, 'orbit', 'parked-work') : null;
}

function recordFileName(ref) {
  return `${String(ref).replace(/^refs\//, '').replace(/\//g, '~')}.json`;
}

export function parkRecordPath(projectRoot, ref) {
  const directory = parkRecordDirectory(projectRoot);
  return directory && SALVAGE_REF_RE.test(String(ref || '')) ? join(directory, recordFileName(ref)) : null;
}

export function readParkRecord(projectRoot, ref) {
  const path = parkRecordPath(projectRoot, ref);
  if (!path || !existsSync(path)) return null;
  try {
    const record = JSON.parse(readFileSync(path, 'utf8'));
    return record && typeof record === 'object' && record.ref === ref ? record : null;
  } catch {
    return null;
  }
}

export function listParkRecords(projectRoot) {
  const directory = parkRecordDirectory(projectRoot);
  if (!directory || !existsSync(directory)) return [];
  const records = [];
  for (const name of readdirSync(directory)) {
    if (!name.endsWith('.json')) continue;
    try {
      const record = JSON.parse(readFileSync(join(directory, name), 'utf8'));
      if (record && typeof record === 'object' && SALVAGE_REF_RE.test(String(record.ref || ''))) records.push(record);
    } catch { /* an unreadable record is reported by the retention guard, never guessed at */ }
  }
  return records.sort((left, right) => String(left.parkedAt || '').localeCompare(String(right.parkedAt || '')));
}

export function writeParkRecord(projectRoot, record) {
  const path = parkRecordPath(projectRoot, record?.ref);
  if (!path) throw new Error(`No Git directory is available to record parked work for ${projectRoot}.`);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(temporary, path);
  // Salvage listings carry the record state; drop their cached copies.
  notifySalvageRefChanged(projectRoot);
  return path;
}

// ── retention (#7848 item 6) ───────────────────────────────────────────────
// Ancestry-based retirement cannot answer "did the parked work come back":
// a stash commit is never an ancestor of the branch. The record is the only
// authority. A parked-overlay ref may be deleted or retired only when its
// record says restored or discarded; a needs-you ref with no readable record
// is unclassified and therefore protected until the backfill classifies it.
export function parkedWorkRetention(projectRoot, ref) {
  const exactRef = String(ref || '').trim();
  const record = readParkRecord(projectRoot, exactRef);
  if (record) {
    const pending = record.state !== PARKED_WORK_STATES.RESTORED && record.state !== PARKED_WORK_STATES.DISCARDED;
    return {
      protected: pending,
      record,
      reason: pending
        ? `${exactRef} holds parked work that has not been restored or discarded. Restore or Discard it from the "Parked work waiting" item in Needs You first.`
        : null,
    };
  }
  if (isParkedOverlayRef(exactRef)) {
    return {
      protected: true,
      record: null,
      reason: `${exactRef} is a parked overlay with no park record yet. Orbit's parked-work backfill must classify it before it can be removed.`,
    };
  }
  return { protected: false, record: null, reason: null };
}

export function assertParkedWorkRetirable(projectRoot, ref) {
  const retention = parkedWorkRetention(projectRoot, ref);
  if (retention.protected) {
    const error = new Error(retention.reason);
    error.code = 'PARKED_WORK_PENDING';
    throw error;
  }
  return retention;
}

// ── alarm sink ──────────────────────────────────────────────────────────────
// Parking can happen in modules without the database. The server installs a
// sink that writes the Needs You incident; with
// no sink installed the durable record still exists and the startup backfill
// raises the alarm from it.
let alarmSink = null;

export function setParkedWorkAlarmSink(sink) {
  alarmSink = sink && typeof sink === 'object' ? sink : null;
  return () => { if (alarmSink === sink) alarmSink = null; };
}

export function publishParkedWorkRecord(record) {
  if (!alarmSink || !record?.ref) return null;
  try {
    return record.state === PARKED_WORK_STATES.PENDING
      ? alarmSink.raise?.(parkedWorkAlarm(record)) ?? null
      : alarmSink.clear?.(parkedWorkAlarmIdentity(record)) ?? null;
  } catch {
    return null;
  }
}

// ── alarm text ─────────────────────────────────────────────────────────────

export function formatParkedSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return 'size unknown';
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size >= 10 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}

const STATUS_LABEL = Object.freeze({ M: 'modified', A: 'added', D: 'deleted', U: 'new, untracked' });

export function pendingParkedPaths(record) {
  return (Array.isArray(record?.paths) ? record.paths : []).filter(entry => !entry.managed && !entry.resolution);
}

export function parkedWorkAlarmIdentity(record) {
  return { conditionId: PARKED_WORK_CONDITION, instanceKey: `${record.project || 'project'}:${record.ref}` };
}

export function parkedWorkAlarm(record, { lfsMissing = null } = {}) {
  const pending = pendingParkedPaths(record);
  const missing = Array.isArray(lfsMissing) ? lfsMissing : (record.lfsMissing || []);
  const files = pending.map(entry => ({
    path: entry.path,
    status: entry.status,
    size: entry.size ?? null,
    lfs: Boolean(entry.lfs),
  }));
  const preview = files.slice(0, 12)
    .map(file => `${file.path} (${STATUS_LABEL[file.status] || file.status}, ${file.status === 'D' ? 'deletion' : formatParkedSize(file.size)}${file.lfs ? ', LFS' : ''})`)
    .join('; ');
  const more = files.length > 12 ? `; and ${files.length - 12} more` : '';
  const partial = (record.paths || []).some(entry => !entry.managed && entry.resolution);
  const lfsWarning = missing.length
    ? ` Warning: the large-file (LFS) content for ${missing.join(', ')} is not in this computer's LFS store, so it cannot be restored from here until it is fetched.`
    : '';
  return {
    ...parkedWorkAlarmIdentity(record),
    project: record.project || null,
    entity: `${record.project || 'Project'}: ${files.length} parked file${files.length === 1 ? '' : 's'} waiting to be put back`,
    diagnosis: `These files were removed from your working folder and are waiting to be put back. `
      + `Orbit parked them at ${record.parkedAt || 'an unknown time'}${record.reason ? ` (${record.reason})` : ''} under ${record.ref}`
      + `${partial ? '; some files were already put back' : ''}: ${preview}${more}. `
      + `Use Restore to put them back, or Discard to set them aside for good.${lfsWarning}`,
    clearDiagnosis: record.state === PARKED_WORK_STATES.DISCARDED
      ? `Cleared: the parked work at ${record.ref} was discarded by ${record.discardedBy || 'the operator'}; the ref is kept.`
      : `Cleared: every parked file from ${record.ref} is back in the working folder.`,
    metadata: {
      ref: record.ref,
      tip: record.tip,
      parkedAt: record.parkedAt || null,
      reason: record.reason || null,
      source: record.source || null,
      files,
      fileCount: files.length,
      totalBytes: files.reduce((sum, file) => sum + (file.status === 'D' ? 0 : Number(file.size) || 0), 0),
      lfsMissing: missing,
      partial,
    },
  };
}

// ── git helpers ─────────────────────────────────────────────────────────────

function gitEnv() {
  return { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' };
}

async function gitRun(runGit, cwd, args, label, { timeout = 60_000, input, allowFailure = false } = {}) {
  const result = await runGit(cwd, args, {
    timeout,
    label: `parked-work:${label}`,
    env: gitEnv(),
    ...(input !== undefined ? { input } : {}),
  });
  if (!allowFailure && result?.status !== 0) {
    const detail = String(result?.stderr || result?.stdout || result?.error?.message || `git exited with status ${result?.status}`).trim();
    const error = new Error(`git ${args.find(arg => !arg.startsWith('-')) || args[0]} failed: ${detail}`);
    error.code = 'GIT_FAILED';
    throw error;
  }
  return result;
}

const out = result => String(result?.stdout || '');
const literal = path => `:(literal)${path}`;

function parseRawDiff(text) {
  const tokens = String(text || '').split('\0');
  const entries = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const meta = tokens[index];
    if (!meta || !meta.startsWith(':')) continue;
    const [oldMode, newMode, oldOid, newOid, letter] = meta.slice(1).split(/\s+/);
    const path = normalizeRepoPath(tokens[index + 1]);
    index += 1;
    if (!path) continue;
    const code = String(letter || '').charAt(0);
    entries.push({
      path,
      status: code === 'A' ? 'A' : code === 'D' ? 'D' : 'M',
      headBlob: ZERO_OID_RE.test(oldOid || '') ? null : String(oldOid).toLowerCase(),
      parkedBlob: ZERO_OID_RE.test(newOid || '') ? null : String(newOid).toLowerCase(),
      parkedMode: ZERO_OID_RE.test(newMode || '') ? null : newMode,
      headMode: ZERO_OID_RE.test(oldMode || '') ? null : oldMode,
    });
  }
  return entries;
}

function parseLsTree(text) {
  const map = new Map();
  for (const line of String(text || '').split('\0')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, oid] = line.slice(0, tab).split(/\s+/);
    if (type !== 'blob') continue;
    map.set(normalizeRepoPath(line.slice(tab + 1)), { mode, oid: String(oid).toLowerCase() });
  }
  return map;
}

async function blobSizes(runGit, cwd, oids) {
  const unique = [...new Set(oids.filter(oid => HASH_RE.test(oid || '')))];
  const sizes = new Map();
  if (!unique.length) return sizes;
  const result = await gitRun(runGit, cwd, ['cat-file', '--batch-check=%(objectname) %(objectsize)'], 'blob-sizes', { input: `${unique.join('\n')}\n` });
  for (const line of out(result).split(/\r?\n/)) {
    const [oid, size] = line.trim().split(/\s+/);
    if (HASH_RE.test(oid || '') && /^\d+$/.test(size || '')) sizes.set(oid.toLowerCase(), Number(size));
  }
  return sizes;
}

async function readSmallBlob(runGit, cwd, oid) {
  const result = await gitRun(runGit, cwd, ['cat-file', 'blob', oid], 'read-small-blob', { allowFailure: true, timeout: 15_000 });
  return result?.status === 0 ? out(result) : null;
}

function parseLfsPointer(content) {
  const match = LFS_POINTER_RE.exec(String(content || '').replace(/\r\n/g, '\n'));
  return match ? { oid: match[1].toLowerCase(), size: Number(match[2]) } : null;
}

export function lfsObjectPresent(projectRoot, oid) {
  const commonDir = resolveGitCommonDir(projectRoot);
  if (!commonDir || !/^[a-f0-9]{64}$/.test(String(oid || ''))) return false;
  return existsSync(join(commonDir, 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid));
}

// `git lfs prune` does not consider refs/salvage/*, so a parked LFS path can
// lose its only local copy while the record still says pending.
export function missingLfsObjects(projectRoot, record) {
  return pendingParkedPaths(record)
    .filter(entry => entry.lfs?.oid && entry.status !== 'D' && !lfsObjectPresent(projectRoot, entry.lfs.oid))
    .map(entry => entry.path);
}

function porcelainStatus(text) {
  const map = new Map();
  const tokens = String(text || '').split('\0');
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || token.length < 4) continue;
    const xy = token.slice(0, 2);
    map.set(normalizeRepoPath(token.slice(3)), xy);
    if (xy[0] === 'R' || xy[0] === 'C') index += 1;
  }
  return map;
}

// ── record construction ────────────────────────────────────────────────────

/**
 * Describe a parked stash commit: every path it removed from the working
 * folder, its status, the HEAD blob it was parked against, the parked blob, its
 * size (the real size for LFS pointers), and whether Orbit regenerates it.
 */
export async function describeParkedStash({ runGit, cwd, tip }) {
  const parents = out(await gitRun(runGit, cwd, ['rev-list', '--parents', '-n', '1', tip], 'stash-parents'))
    .trim().split(/\s+/).slice(1).map(value => value.toLowerCase());
  if (parents.length < 2) {
    const error = new Error(`${tip} is not a stash commit; it has ${parents.length} parent(s).`);
    error.code = 'NOT_A_PARK';
    throw error;
  }
  const baseCommit = parents[0];
  const untrackedCommit = parents[2] || null;
  const tracked = parseRawDiff(out(await gitRun(runGit, cwd, ['diff', '--raw', '-z', '--no-renames', '--no-abbrev', baseCommit, tip], 'stash-diff')));
  const untracked = untrackedCommit
    ? [...parseLsTree(out(await gitRun(runGit, cwd, ['ls-tree', '-r', '-z', '--full-tree', untrackedCommit], 'stash-untracked')))]
      .map(([path, entry]) => ({ path, status: 'U', headBlob: null, parkedBlob: entry.oid, parkedMode: entry.mode, headMode: null }))
    : [];
  const entries = [...tracked, ...untracked.filter(entry => !tracked.some(item => item.path === entry.path))]
    .sort((left, right) => left.path.localeCompare(right.path));
  const sizes = await blobSizes(runGit, cwd, entries.flatMap(entry => [entry.parkedBlob, entry.headBlob]));
  const paths = [];
  for (const entry of entries) {
    const sizeOid = entry.parkedBlob || entry.headBlob;
    let size = sizes.get(sizeOid) ?? null;
    let lfs = null;
    if (size != null && size >= 100 && size <= 400) {
      lfs = parseLfsPointer(await readSmallBlob(runGit, cwd, sizeOid));
      if (lfs) size = lfs.size;
    }
    let managed = isOrbitRegeneratedPath(entry.path);
    if (!managed && GENERATED_RULE_FILES.has(entry.path) && entry.parkedBlob) {
      managed = Boolean(parseRuleContractMarker(await readSmallBlob(runGit, cwd, entry.parkedBlob)));
    }
    paths.push({
      path: entry.path,
      status: entry.status,
      size,
      headBlob: entry.headBlob,
      parkedBlob: entry.parkedBlob,
      parkedMode: entry.parkedMode,
      lfs,
      managed,
      resolution: managed ? 'managed-excluded' : null,
      resolvedAt: null,
    });
  }
  return { baseCommit, untrackedCommit, paths };
}

export async function buildParkRecord({
  runGit, projectSlug, projectRoot, ref, tip, reason = null, source = 'needs-you-park', incidentId = null, now = new Date(),
}) {
  const described = await describeParkedStash({ runGit, cwd: projectRoot, tip });
  const at = new Date(now).toISOString();
  return {
    version: PARKED_WORK_RECORD_VERSION,
    project: projectSlug || null,
    projectRoot: resolve(String(projectRoot)),
    ref,
    tip: String(tip).toLowerCase(),
    baseCommit: described.baseCommit,
    untrackedCommit: described.untrackedCommit,
    parkedAt: at,
    reason: reason || null,
    source,
    incidentId: incidentId ?? null,
    state: pendingOrDone(described.paths),
    paths: described.paths,
    lfsMissing: [],
    history: [{ at, action: 'parked', actor: source, detail: reason || null }],
  };
}

function pendingOrDone(paths) {
  return paths.some(entry => !entry.managed && !entry.resolution) ? PARKED_WORK_STATES.PENDING : PARKED_WORK_STATES.RESTORED;
}

/** Build, persist, and publish the record for a freshly parked stash. */
export async function recordParkedWork(options) {
  const record = await buildParkRecord(options);
  record.lfsMissing = missingLfsObjects(options.projectRoot, record);
  writeParkRecord(options.projectRoot, record);
  publishParkedWorkRecord(record);
  return record;
}

// ── inspection ─────────────────────────────────────────────────────────────

async function hashWorktreePath(runGit, cwd, path) {
  // Filter-aware: --path selects clean filters and line-ending rules for this
  // path, so an LFS file hashes to its pointer blob and a CRLF checkout hashes
  // to the normalized blob — the same form the stash stored.
  const result = await gitRun(runGit, cwd, ['hash-object', `--path=${path}`, '--', path], 'hash-worktree', { allowFailure: true, timeout: 600_000 });
  return result?.status === 0 ? out(result).trim().toLowerCase() : null;
}

/**
 * Compare every pending parked path with the checkout now. A path is
 * `clean` when HEAD still has the blob it was parked against and the working
 * copy matches HEAD; `already-restored` when the working copy already equals
 * the parked content; otherwise a `conflict` naming why.
 */
export async function inspectParkedWork({ runGit, projectRoot, record }) {
  const cwd = projectRoot;
  const head = parseLsTree(out(await gitRun(runGit, cwd, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD'], 'head-tree', { timeout: 120_000 })));
  const status = porcelainStatus(out(await gitRun(runGit, cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'], 'status', { timeout: 120_000 })));
  const paths = [];
  for (const entry of Array.isArray(record?.paths) ? record.paths : []) {
    if (entry.managed || entry.resolution) {
      paths.push({ ...entry, state: entry.managed ? 'managed' : 'resolved', conflict: null });
      continue;
    }
    const absolute = join(cwd, entry.path);
    const exists = existsSync(absolute);
    const currentHeadBlob = head.get(entry.path)?.oid || null;
    const headChanged = currentHeadBlob !== (entry.headBlob || null);
    const worktreeDirty = status.has(entry.path) || (!currentHeadBlob && exists);
    const worktreeBlob = exists ? await hashWorktreePath(runGit, cwd, entry.path) : null;
    const alreadyRestored = entry.status === 'D' ? !exists : Boolean(worktreeBlob && worktreeBlob === entry.parkedBlob);
    let state = 'clean';
    const reasons = [];
    if (alreadyRestored) state = 'already-restored';
    else {
      if (headChanged) reasons.push(currentHeadBlob ? (entry.headBlob ? 'changed upstream since the park' : 'added upstream since the park') : 'deleted upstream since the park');
      if (worktreeDirty) reasons.push(exists ? 'has uncommitted changes in the checkout' : 'is missing from the checkout');
      if (reasons.length) state = 'conflict';
    }
    paths.push({
      ...entry,
      state,
      currentHeadBlob,
      headChanged,
      worktreeDirty,
      worktreeBlob,
      conflict: reasons.length && !alreadyRestored ? reasons.join(' and ') : null,
    });
  }
  const pending = paths.filter(entry => entry.state === 'clean' || entry.state === 'conflict' || entry.state === 'already-restored');
  return {
    paths,
    conflicts: paths.filter(entry => entry.state === 'conflict'),
    safe: pending.every(entry => entry.state !== 'conflict'),
  };
}

// ── restore ─────────────────────────────────────────────────────────────────

function reviewDirectory(projectRoot, record) {
  return join(projectRoot, PARKED_WORK_REVIEW_DIR, safeSegment(record.ref.replace(/^refs\/salvage\//, '')));
}

function safeSegment(value) {
  return String(value || 'park').replace(/[^A-Za-z0-9._-]+/g, '-');
}

async function writeParkedVersion(runGit, projectRoot, record, entry, workTree = null) {
  if (entry.status === 'D') {
    if (workTree) return null;
    const absolute = join(projectRoot, entry.path);
    if (existsSync(absolute)) unlinkSync(absolute);
    return null;
  }
  const source = entry.status === 'U' ? record.untrackedCommit : record.tip;
  if (!HASH_RE.test(source || '')) throw new Error(`The parked source for ${entry.path} is missing from the record.`);
  // `git restore --worktree` writes through the smudge filter (LFS, EOL), so
  // the working file is the same content the operator parked, not its pointer.
  const args = [...(workTree ? ['--work-tree', workTree] : []), 'restore', `--source=${source}`, '--worktree', '--', literal(entry.path)];
  await gitRun(runGit, projectRoot, args, 'restore-path', { timeout: 600_000 });
  return workTree ? join(workTree, entry.path) : join(projectRoot, entry.path);
}

async function verifyRestoredPath(runGit, projectRoot, entry) {
  const absolute = join(projectRoot, entry.path);
  if (entry.status === 'D') return !existsSync(absolute);
  if (!existsSync(absolute)) return false;
  return (await hashWorktreePath(runGit, projectRoot, entry.path)) === entry.parkedBlob;
}

function backupCurrentFile(projectRoot, record, entry) {
  const absolute = join(projectRoot, entry.path);
  if (!existsSync(absolute)) return null;
  const target = join(reviewDirectory(projectRoot, record), 'current-before-restore', entry.path);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(absolute, target);
  return target;
}

function markResolved(entry, resolution, at, extra = {}) {
  entry.resolution = resolution;
  entry.resolvedAt = at;
  Object.assign(entry, extra);
}

/**
 * Restore parked work.
 *
 * Without `resolutions` this is the one-click safe restore: it applies only
 * when every pending path is clean now and unchanged upstream since the park;
 * otherwise it changes nothing and returns a per-file conflict report.
 *
 * With `resolutions` ({ path: 'mine' | 'current' | 'both' }) every conflicting
 * path must carry an explicit choice. Nothing — including non-conflicting
 * paths — is applied until that complete choice is supplied. `mine`
 * overwrites the current file (after copying it aside) and requires
 * `confirmOverwrite`; `current` keeps the checkout's file; `both` keeps the
 * checkout's file and writes the parked version under .orbit/parked-work/.
 */
export async function restoreParkedWork({
  runGit, projectSlug = null, projectRoot, ref, resolutions = null, confirmOverwrite = false, actor = 'operator', now = new Date(),
}) {
  const at = new Date(now).toISOString();
  const record = readParkRecord(projectRoot, ref);
  if (!record) {
    const error = new Error(`No park record exists for ${ref}. Run the parked-work backfill first.`);
    error.code = 'PARKED_WORK_NOT_FOUND';
    throw error;
  }
  if (record.state !== PARKED_WORK_STATES.PENDING) {
    const error = new Error(`${ref} is already ${record.state}.`);
    error.code = 'PARKED_WORK_NOT_PENDING';
    throw error;
  }
  const tipNow = out(await gitRun(runGit, projectRoot, ['rev-parse', '--verify', `${ref}^{commit}`], 'verify-ref', { allowFailure: true })).trim().toLowerCase();
  if (tipNow !== record.tip) {
    const error = new Error(`${ref} no longer points at the parked commit ${record.tip.slice(0, 12)}; nothing was restored.`);
    error.code = 'PARKED_WORK_REF_CHANGED';
    throw error;
  }
  const inspection = await inspectParkedWork({ runGit, projectRoot, record });
  const choices = resolutions && typeof resolutions === 'object' ? resolutions : null;
  if (!inspection.safe && !choices) {
    return {
      ok: false,
      code: 'PARKED_WORK_CONFLICT',
      project: projectSlug || record.project,
      ref,
      restored: [],
      conflicts: inspection.conflicts.map(entry => ({ path: entry.path, status: entry.status, size: entry.size, reason: entry.conflict })),
      restorable: inspection.paths.filter(entry => entry.state === 'clean').map(entry => entry.path),
      message: `Nothing was restored: ${inspection.conflicts.length} parked file${inspection.conflicts.length === 1 ? '' : 's'} changed since the park. Choose, for each one, whether to restore your parked version, keep the current file, or keep both.`,
    };
  }
  if (choices) {
    const missing = inspection.conflicts.filter(entry => !PARKED_WORK_RESOLUTIONS.includes(choices[entry.path]));
    if (missing.length) {
      const error = new Error(`Choose restore mine, keep current, or keep both for every conflicting file before anything is applied: ${missing.map(entry => entry.path).join(', ')}.`);
      error.code = 'PARKED_WORK_RESOLUTION_REQUIRED';
      error.conflicts = missing.map(entry => ({ path: entry.path, reason: entry.conflict }));
      throw error;
    }
    const overwrites = inspection.conflicts.filter(entry => choices[entry.path] === 'mine');
    if (overwrites.length && confirmOverwrite !== true) {
      const error = new Error(`Restoring your parked version overwrites the current ${overwrites.map(entry => entry.path).join(', ')}. Confirm the overwrite explicitly.`);
      error.code = 'PARKED_WORK_OVERWRITE_UNCONFIRMED';
      throw error;
    }
  }

  const byPath = new Map(record.paths.map(entry => [entry.path, entry]));
  const restored = [];
  const kept = [];
  const failures = [];
  const backups = [];
  try {
    for (const inspected of inspection.paths) {
      const entry = byPath.get(inspected.path);
      if (!entry || entry.managed || entry.resolution) continue;
      if (inspected.state === 'already-restored') {
        markResolved(entry, 'already-restored', at);
        restored.push(entry.path);
        continue;
      }
      const choice = inspected.state === 'conflict' ? choices[inspected.path] : 'mine';
      if (choice === 'current') {
        markResolved(entry, 'kept-current', at);
        kept.push({ path: entry.path, resolution: 'kept-current' });
        continue;
      }
      if (choice === 'both') {
        const target = join(reviewDirectory(projectRoot, record), 'parked');
        mkdirSync(target, { recursive: true });
        const written = await writeParkedVersion(runGit, projectRoot, record, entry, target);
        markResolved(entry, 'kept-both', at, { parkedCopyPath: written });
        kept.push({ path: entry.path, resolution: 'kept-both', parkedCopyPath: written });
        continue;
      }
      if (inspected.state === 'conflict') {
        const backup = backupCurrentFile(projectRoot, record, entry);
        if (backup) backups.push({ path: entry.path, backupPath: backup });
        entry.overwrittenBackupPath = backup;
      }
      await writeParkedVersion(runGit, projectRoot, record, entry);
      if (await verifyRestoredPath(runGit, projectRoot, entry)) {
        markResolved(entry, 'restored', at);
        restored.push(entry.path);
      } else {
        failures.push({ path: entry.path, error: 'The restored file did not hash to the parked blob.' });
      }
    }
  } catch (error) {
    failures.push({ path: null, error: error?.message || String(error) });
  } finally {
    record.state = pendingOrDone(record.paths);
    if (record.state === PARKED_WORK_STATES.RESTORED) record.restoredAt = at;
    record.lfsMissing = missingLfsObjects(projectRoot, record);
    record.history = [...(record.history || []), {
      at, action: choices ? 'resolve' : 'restore', actor,
      detail: { restored, kept, failures, backups },
    }];
    writeParkRecord(projectRoot, record);
    publishParkedWorkRecord(record);
  }
  return {
    ok: failures.length === 0,
    code: failures.length ? 'PARKED_WORK_RESTORE_INCOMPLETE' : null,
    project: projectSlug || record.project,
    ref,
    state: record.state,
    restored,
    kept,
    backups,
    failures,
    reviewDirectory: kept.some(item => item.parkedCopyPath) || backups.length ? reviewDirectory(projectRoot, record) : null,
    message: failures.length
      ? `Restore stopped: ${failures.map(item => `${item.path || 'restore'}: ${item.error}`).join('; ')}. The parked copy at ${ref} is untouched.`
      : `Put back ${restored.length} file${restored.length === 1 ? '' : 's'}${kept.length ? `; kept the current version of ${kept.length}` : ''}.`,
  };
}

// ── discard ─────────────────────────────────────────────────────────────────

export function parkedWorkDiscardPhrase(record) {
  const count = pendingParkedPaths(record).length;
  return `DISCARD ${count} PARKED FILE${count === 1 ? '' : 'S'} FROM ${record.project || 'PROJECT'}`;
}

/** Mark parked work discarded. The ref is never deleted or moved. */
export function discardParkedWork({ projectRoot, ref, actor = 'operator', now = new Date() }) {
  const record = readParkRecord(projectRoot, ref);
  if (!record) {
    const error = new Error(`No park record exists for ${ref}.`);
    error.code = 'PARKED_WORK_NOT_FOUND';
    throw error;
  }
  if (record.state !== PARKED_WORK_STATES.PENDING) {
    const error = new Error(`${ref} is already ${record.state}.`);
    error.code = 'PARKED_WORK_NOT_PENDING';
    throw error;
  }
  const at = new Date(now).toISOString();
  const discarded = pendingParkedPaths(record).map(entry => entry.path);
  record.state = PARKED_WORK_STATES.DISCARDED;
  record.discardedAt = at;
  record.discardedBy = String(actor || 'operator').slice(0, 256);
  record.history = [...(record.history || []), { at, action: 'discard', actor: record.discardedBy, detail: { discarded } }];
  writeParkRecord(projectRoot, record);
  publishParkedWorkRecord(record);
  return { ok: true, ref, state: record.state, discarded, refKept: true };
}

// ── backfill / reconciliation (#7848 item 7) ──────────────────────────────

async function tipContainedInHead(runGit, projectRoot, tip) {
  const result = await gitRun(runGit, projectRoot, ['merge-base', '--is-ancestor', tip, 'HEAD'], 'bookmark-check', { allowFailure: true, timeout: 30_000 });
  return result?.status === 0;
}

/**
 * Classify one project's parked-overlay refs and bring their records current.
 *
 * - A needs-you ref with no record is described from its stash commit and
 *   classified against the checkout: restored (every parked path already
 *   matches), partial, or unrestored.
 * - A pending record whose paths were put back by hand is marked restored.
 * - A salvage ref whose tip is already contained in HEAD is a bookmark, not
 *   parked work, and is never alarmed.
 * Records are written; refs are never created, moved, or deleted.
 */
export async function reconcileParkedWork({ runGit, projectSlug, projectRoot, now = new Date() }) {
  const at = new Date(now).toISOString();
  const refs = out(await gitRun(runGit, projectRoot, ['for-each-ref', '--format=%(refname)%09%(objectname)', 'refs/salvage/'], 'list-salvage'))
    .split(/\r?\n/).map(line => line.split('\t')).filter(([ref, tip]) => SALVAGE_REF_RE.test(ref || '') && HASH_RE.test(tip || ''));
  const results = [];
  for (const [ref, rawTip] of refs) {
    const tip = rawTip.toLowerCase();
    let record = readParkRecord(projectRoot, ref);
    if (!record && !isParkedOverlayRef(ref)) continue;
    try {
      if (!record) {
        if (await tipContainedInHead(runGit, projectRoot, tip)) {
          results.push({ ref, classification: 'bookmark', alarmed: false });
          continue;
        }
        record = await buildParkRecord({ runGit, projectSlug, projectRoot, ref, tip, reason: 'found by the parked-work backfill', source: 'backfill', now });
        record.parkedAt = (await createdAt(runGit, projectRoot, tip)) || at;
        record.history = [{ at, action: 'backfilled', actor: 'parked-work-backfill', detail: null }];
      }
      if (record.state !== PARKED_WORK_STATES.PENDING) {
        results.push({ ref, classification: record.state, alarmed: false });
        continue;
      }
      if (record.tip !== tip) {
        results.push({ ref, classification: 'ref-moved', alarmed: false, error: `${ref} no longer points at ${record.tip}` });
        continue;
      }
      const inspection = await inspectParkedWork({ runGit, projectRoot, record });
      const byPath = new Map(record.paths.map(entry => [entry.path, entry]));
      const before = pendingParkedPaths(record).length;
      for (const inspected of inspection.paths) {
        if (inspected.state === 'already-restored') markResolved(byPath.get(inspected.path), 'already-restored', at);
      }
      const remaining = pendingParkedPaths(record).length;
      const total = record.paths.filter(entry => !entry.managed).length;
      record.state = pendingOrDone(record.paths);
      if (record.state === PARKED_WORK_STATES.RESTORED) record.restoredAt = at;
      record.lfsMissing = missingLfsObjects(projectRoot, record);
      if (remaining !== before) {
        record.history = [...(record.history || []), { at, action: 'classified', actor: 'parked-work-backfill', detail: { alreadyRestored: before - remaining } }];
      }
      const classification = remaining === 0 ? 'restored' : remaining === total ? 'unrestored' : 'partial';
      record.classification = classification;
      writeParkRecord(projectRoot, record);
      publishParkedWorkRecord(record);
      results.push({ ref, classification, alarmed: record.state === PARKED_WORK_STATES.PENDING, pending: remaining, lfsMissing: record.lfsMissing });
    } catch (error) {
      results.push({ ref, classification: error?.code === 'NOT_A_PARK' ? 'not-a-park' : 'error', alarmed: false, error: error?.message || String(error) });
    }
  }
  return { project: projectSlug || null, projectRoot, results };
}

async function createdAt(runGit, projectRoot, tip) {
  const result = await gitRun(runGit, projectRoot, ['show', '-s', '--format=%cI', tip], 'park-created-at', { allowFailure: true, timeout: 15_000 });
  const value = out(result).trim();
  return result?.status === 0 && value ? new Date(value).toISOString() : null;
}
