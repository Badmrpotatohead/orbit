import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { scanContentForMergeMarkers } from './merge-marker-guard.js';
import { orbitDir } from './paths.js';
import { assertBuildSourceWriteAllowed } from './build-source-immutability.js';
import { assertCompletionLogStatusNotesCoherent } from './completion-log-coherence.js';
import { recordCompletionLogWriteReceipt } from './completion-log-write-receipts.js';

const CLASSIFICATIONS = new Set([
  'user_edit',
  'context_editor',
  'import_export',
  'handoff_sync',
  'roadmap_maintenance',
  'completion_log',
  'queue_runner',
  'mcp_tool',
  'agent_writeback',
  'raw_fs',
]);

const POLICY = {
  user_edit: {
    roadmap: 'write_backup',
    claude: 'write_backup',
    completionLog: 'denied',
    otherContext: 'write_backup',
  },
  context_editor: {
    roadmap: 'write_backup',
    claude: 'write_backup',
    completionLog: 'denied',
    otherContext: 'write_backup',
  },
  import_export: {
    roadmap: 'write_backup',
    claude: 'denied',
    completionLog: 'denied',
    otherContext: 'write_backup',
  },
  handoff_sync: {
    roadmap: 'denied',
    claude: 'denied',
    completionLog: 'denied',
    otherContext: 'append_only',
  },
  roadmap_maintenance: {
    roadmap: 'append_only',
    claude: 'denied',
    completionLog: 'denied',
    otherContext: 'denied',
  },
  completion_log: {
    roadmap: 'denied',
    claude: 'denied',
    completionLog: 'append_only',
    otherContext: 'denied',
  },
  queue_runner: {
    roadmap: 'denied',
    claude: 'denied',
    completionLog: 'append_only',
    otherContext: 'denied',
  },
  mcp_tool: {
    roadmap: 'write_backup',
    claude: 'write_backup',
    completionLog: 'append_only',
    otherContext: 'write_backup',
  },
  agent_writeback: {
    roadmap: 'denied_loud',
    claude: 'denied_loud',
    completionLog: 'denied_loud',
    otherContext: 'denied_loud',
  },
  raw_fs: {
    roadmap: 'denied_loud',
    claude: 'denied_loud',
    completionLog: 'denied_loud',
    otherContext: 'denied_loud',
  },
};

let backupWriter = copyFileSync;
let atomicRename = renameSync;

// Module-level singleton: every importer shares this per-path critical section.
const mutationLocks = new Map();
const completionLogLockState = new Map();
const EPERM_RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80, 120, 180, 250, 350];
const COMPLETION_LOG_LOCK_TIMEOUT_MS = 30_000;
const COMPLETION_LOG_LOCK_STALE_MS = 120_000;
const PRE_EDIT_BACKUP_LIMIT = 20;
const PRE_EDIT_BACKUP_MAX_AGE_DAYS = 14;
const BACKUP_DEBOUNCE_MS = 5_000;

// The canonical writer (canonical-tracked-publication.js) runs protected writes
// against a throwaway scratch directory named
// `orbit-canonical-write-<tag>-<mkdtemp suffix>`. Taking that basename at face
// value gave every publication its own backups folder holding one .bak, so the
// per-family count and age limits never saw more than a single entry and the
// folders (each with a copy of COMPLETION_LOG*.md) accumulated without bound.
// Collapse the random suffix so every publication for one tag shares one
// backups folder and the normal retention limits apply to it.
const CANONICAL_SCRATCH_BACKUP_PREFIX = 'orbit-canonical-write-';
const CANONICAL_SCRATCH_ROOT_NAME = /^(orbit-canonical-write-[^\\/]+)-[A-Za-z0-9]{6}$/;

function backupSlugFor(projectRoot) {
  const name = basename(resolve(projectRoot));
  const match = CANONICAL_SCRATCH_ROOT_NAME.exec(name);
  return match ? match[1] : name;
}

function orbitHome() {
  return process.env.ORBIT_HOME || orbitDir;
}

function normalizeSlashes(value) {
  return String(value || '').replace(/\\/g, '/');
}

function normalizeForComparison(value, platform = process.platform) {
  const normalized = normalizeSlashes(resolve(value));
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function pathIsInside(child, parent) {
  const relativePath = relative(parent, child);
  return relativePath === '' || (!relativePath.startsWith('..') && !isAbsolute(relativePath));
}

function resolveExistingOrParent(filePath) {
  const absolute = resolve(filePath);
  if (existsSync(absolute)) return realpathSync.native(absolute);
  const parent = dirname(absolute);
  const resolvedParent = existsSync(parent) ? realpathSync.native(parent) : resolve(parent);
  return join(resolvedParent, basename(absolute));
}

function findProjectRoot(resolvedPath) {
  const absolute = resolve(resolvedPath);
  const base = basename(absolute);
  if (base === 'CLAUDE.md' || /^COMPLETION_LOG(?:\.archive)?\.md$/i.test(base)) return dirname(absolute);
  const parts = normalizeSlashes(absolute).split('/');
  const contextIndex = parts.lastIndexOf('context');
  if (contextIndex > 0) return parts.slice(0, contextIndex).join('/');
  return dirname(absolute);
}

function classifyProtectedPath(filePath, platform = process.platform) {
  const resolvedPath = resolveExistingOrParent(filePath);
  const projectRoot = findProjectRoot(resolvedPath);
  const rel = normalizeSlashes(relative(projectRoot, resolvedPath));
  const comparableRel = platform === 'win32' ? rel.toLowerCase() : rel;
  const expected = (value) => platform === 'win32' ? value.toLowerCase() : value;

  if (comparableRel === expected('CLAUDE.md')) {
    return { protected: true, kind: 'claude', resolvedPath, projectRoot, relativePath: rel };
  }
  if (comparableRel === expected('COMPLETION_LOG.md') || comparableRel === expected('COMPLETION_LOG.archive.md')) {
    return { protected: true, kind: 'completionLog', resolvedPath, projectRoot, relativePath: rel };
  }
  if (comparableRel === expected('context/roadmap.md')) {
    return { protected: true, kind: 'roadmap', resolvedPath, projectRoot, relativePath: rel };
  }
  if (comparableRel.startsWith(expected('context/'))) {
    return { protected: true, kind: 'otherContext', resolvedPath, projectRoot, relativePath: rel };
  }
  return { protected: false, kind: null, resolvedPath, projectRoot, relativePath: rel };
}

function callerLocation() {
  const stack = new Error().stack || '';
  const lines = stack.split('\n').slice(2);
  for (const line of lines) {
    if (!line.includes('protected-write.js')) return line.trim();
  }
  return lines[0]?.trim() || 'unknown caller';
}

function deny({ classification, operation, target, loud }) {
  const caller = callerLocation();
  const message = `Protected file write denied: classification=${classification} operation=${operation} path=${target.resolvedPath} caller=${caller}`;
  if (loud) console.error(message);
  const err = new Error(message);
  err.code = 'ERR_PROTECTED_FILE_WRITE_DENIED';
  err.classification = classification;
  err.operation = operation;
  err.path = target.resolvedPath;
  err.caller = caller;
  throw err;
}

function decisionFor({ classification, operation, target }) {
  if (!target.protected) return { allowed: true, backup: false, loud: false };
  const classificationPolicy = POLICY[classification];
  const policy = classificationPolicy?.[target.kind] || 'denied_loud';
  if (policy === 'write_backup') {
    return { allowed: operation === 'write' || operation === 'update-section', backup: true, loud: false, policy };
  }
  if (policy === 'append_only') {
    return { allowed: operation === 'append', backup: false, loud: false, policy };
  }
  if (policy === 'denied_loud') {
    return { allowed: false, backup: false, loud: true, policy };
  }
  return { allowed: false, backup: false, loud: false, policy };
}

function backupPathFor(target, timestamp = new Date()) {
  const slug = backupSlugFor(target.projectRoot);
  const safeRelative = normalizeSlashes(target.relativePath).replace(/\//g, '_');
  const iso = timestamp.toISOString().replace(/:/g, '-');
  return join(orbitHome(), 'backups', slug, `${safeRelative}.${iso}.bak`);
}

function backupFamilyPrefix(target) {
  return `${normalizeSlashes(target.relativePath).replace(/\//g, '_')}.`;
}

function listBackupsForTarget(target) {
  const backupDir = join(orbitHome(), 'backups', backupSlugFor(target.projectRoot));
  if (!existsSync(backupDir)) return [];
  const prefix = backupFamilyPrefix(target);
  return readdirSync(backupDir)
    .filter(name => name.startsWith(prefix) && name.endsWith('.bak'))
    .map(name => {
      const fullPath = join(backupDir, name);
      const stats = statSync(fullPath);
      return { path: fullPath, mtimeMs: stats.mtimeMs, size: stats.size };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));
}

function backupDeletionCandidates(backups, {
  now = Date.now(),
  maxCount = PRE_EDIT_BACKUP_LIMIT,
  maxAgeDays = PRE_EDIT_BACKUP_MAX_AGE_DAYS,
  keepNewest = true,
} = {}) {
  const sorted = [...backups].sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));
  const cutoff = now - maxAgeDays * 24 * 60 * 60 * 1000;
  return sorted.filter((entry, index) => (index > 0 || !keepNewest) && (index >= maxCount || entry.mtimeMs < cutoff));
}

function pruneBackupFamily(backups, options = {}) {
  let deleted = 0;
  for (const entry of backupDeletionCandidates(backups, options)) {
    try {
      unlinkSync(entry.path);
      deleted++;
    } catch {
      /* ignore individual backup cleanup failures */
    }
  }
  return deleted;
}

function pruneBackups(target, now = Date.now()) {
  return pruneBackupFamily(listBackupsForTarget(target), { now });
}

export function prunePreEditBackupsOlderThan(days = 14, now = Date.now()) {
  const keepDays = Number.isFinite(Number(days)) ? Math.max(1, Number(days)) : 14;
  const root = resolve(orbitHome());
  const backupRoot = resolve(root, 'backups');
  if (!pathIsInside(backupRoot, root)) return { scanned: 0, deleted: 0 };
  if (!existsSync(backupRoot)) return { scanned: 0, deleted: 0 };

  let scanned = 0;
  let deleted = 0;

  try {
    const projectDirs = readdirSync(backupRoot, { withFileTypes: true });
    for (const dirent of projectDirs) {
      if (!dirent.isDirectory()) continue;
      const projectDir = resolve(backupRoot, dirent.name);
      if (!pathIsInside(projectDir, backupRoot)) continue;
      let entries = [];
      try {
        entries = readdirSync(projectDir, { withFileTypes: true });
      } catch {
        continue;
      }
      const families = new Map();
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.bak')) continue;
        const match = /^(.*)\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z\.bak$/.exec(entry.name);
        if (!match) continue;
        const fullPath = resolve(projectDir, entry.name);
        if (!pathIsInside(fullPath, projectDir)) continue;
        scanned++;
        try {
          const stats = statSync(fullPath);
          const family = families.get(match[1]) || [];
          family.push({ path: fullPath, mtimeMs: stats.mtimeMs, size: stats.size });
          families.set(match[1], family);
        } catch {
          /* ignore individual backup inspection failures */
        }
      }
      // Backups taken for the canonical writer's scratch roots are copies of
      // files that are tracked in git, so they are not worth keeping past the
      // age limit even when they are the newest of their family, and their
      // folders are removed once empty. (The legacy per-publication folders
      // each hold a single .bak that the keep-newest rule would never reclaim.)
      const scratchBackupDir = dirent.name.startsWith(CANONICAL_SCRATCH_BACKUP_PREFIX);
      for (const backups of families.values()) {
        deleted += pruneBackupFamily(backups, { now, maxAgeDays: keepDays, keepNewest: !scratchBackupDir });
      }
      if (scratchBackupDir) {
        try {
          if (readdirSync(projectDir).length === 0) rmdirSync(projectDir);
        } catch {
          /* not empty, or removed concurrently: leave it */
        }
      }
    }
  } catch {
    return { scanned, deleted };
  }

  return { scanned, deleted };
}

function createBackup(target) {
  if (!existsSync(target.resolvedPath)) return null;
  const now = Date.now();
  const existing = listBackupsForTarget(target);
  const newest = existing[0];
  if (newest && now - newest.mtimeMs <= BACKUP_DEBOUNCE_MS) {
    pruneBackupFamily(existing, { now });
    return newest.path;
  }

  const sourceStats = statSync(target.resolvedPath);
  const sameSize = existing.filter(entry => entry.size === sourceStats.size);
  if (sameSize.length > 0) {
    const sourceHash = createHash('sha256').update(readFileSync(target.resolvedPath)).digest('hex');
    const identical = sameSize.find(entry => (
      createHash('sha256').update(readFileSync(entry.path)).digest('hex') === sourceHash
    ));
    if (identical) {
      pruneBackupFamily(existing, { now });
      return identical.path;
    }
  }

  const backupPath = backupPathFor(target, new Date(now));
  mkdirSync(dirname(backupPath), { recursive: true });
  backupWriter(target.resolvedPath, backupPath);
  pruneBackups(target, now);
  return backupPath;
}

function assertClassification(classification) {
  if (!CLASSIFICATIONS.has(classification)) {
    throw new Error(`Unknown protected write classification: ${classification}`);
  }
}

function assertNoMergeMarkers(content, filePath) {
  const scan = scanContentForMergeMarkers(content);
  if (!scan.hasMarkers) return;
  const err = new Error(`Refusing to write merge markers to ${resolve(filePath)} at lines ${scan.markerLines.join(', ')}`);
  err.code = 'ERR_MERGE_MARKERS_IN_CONTENT';
  err.markerLines = scan.markerLines;
  throw err;
}

function sleepSync(ms) {
  if (!ms) return;
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

function completionLogLockPath(target) {
  if (target?.kind !== 'completionLog') return null;
  return join(target.projectRoot, '.orbit-completion-log.lock');
}

function completionLogLockOwner(lockPath) {
  try { return JSON.parse(readFileSync(lockPath, 'utf8')); } catch { return null; }
}

function completionLogLockOwnerIsAlive(owner) {
  const pid = Number(owner?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function acquireCompletionLogLock(lockPath) {
  const startedAt = Date.now();
  const token = createHash('sha256')
    .update(`${process.pid}\0${startedAt}\0${Math.random()}`)
    .digest('hex');
  while (true) {
    try {
      const fd = openSync(lockPath, 'wx');
      writeFileSync(fd, JSON.stringify({ token, pid: process.pid, createdAt: new Date().toISOString() }), 'utf8');
      return { fd, token };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const age = Date.now() - statSync(lockPath).mtimeMs;
        const owner = completionLogLockOwner(lockPath);
        if (age > COMPLETION_LOG_LOCK_STALE_MS && !completionLogLockOwnerIsAlive(owner)) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() - startedAt >= COMPLETION_LOG_LOCK_TIMEOUT_MS) {
        const timeout = new Error(`Timed out waiting for completion-log writer lock ${lockPath}`);
        timeout.code = 'ERR_COMPLETION_LOG_LOCK_TIMEOUT';
        throw timeout;
      }
      sleepSync(10);
    }
  }
}

function releaseCompletionLogLock(lockPath, lock) {
  try { closeSync(lock.fd); } catch { /* best effort */ }
  try {
    if (completionLogLockOwner(lockPath)?.token === lock.token) unlinkSync(lockPath);
  } catch { /* best effort */ }
}

function withCompletionLogLock(target, fn) {
  const lockPath = completionLogLockPath(target);
  if (!lockPath) return fn();

  const lockKey = normalizeForComparison(lockPath);
  const held = completionLogLockState.get(lockKey);
  if (held) {
    held.depth += 1;
    try { return fn(); } finally { held.depth -= 1; }
  }

  mkdirSync(dirname(lockPath), { recursive: true });
  const lock = acquireCompletionLogLock(lockPath);
  completionLogLockState.set(lockKey, { depth: 1, ...lock });
  try {
    return fn();
  } finally {
    completionLogLockState.delete(lockKey);
    releaseCompletionLogLock(lockPath, lock);
  }
}

const COMPLETION_ENTRY_KEY_RE = /^#{1,4}\s*(?:PROMPT\s*)?#(\d+(?:[a-z]+)?(?:~\d+)?)\b[^\r\n]*$/gim;
const COMPLETION_INDEX_ROW_KEY_RE = /^\|\s*#(\d+(?:[a-z]+)?(?:~\d+)?)\s*\|/gim;

function completionEntryKeys(content) {
  const source = String(content ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const keys = new Set();
  for (const match of source.matchAll(COMPLETION_ENTRY_KEY_RE)) keys.add(match[1].toLowerCase());
  for (const match of source.matchAll(COMPLETION_INDEX_ROW_KEY_RE)) keys.add(`row:${match[1].toLowerCase()}`);
  return keys;
}

function completionBlocks(content) {
  const source = String(content ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const matches = Array.from(source.matchAll(COMPLETION_ENTRY_KEY_RE));
  return matches.map((match, index) => ({
    key: match[1].toLowerCase(),
    block: source.slice(match.index, matches[index + 1]?.index ?? source.length).replace(/^\n+|\n+$/g, ''),
  }));
}

function mergeMissingCompletionContent(current, candidate, missingKeys) {
  let merged = String(candidate ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const currentBlocks = completionBlocks(current);
  const missingBlocks = currentBlocks.filter(({ key }) => missingKeys.has(key));
  if (missingBlocks.length) {
    const blocks = missingBlocks.map(({ block }) => block).join('\n\n');
    const firstHeading = merged.search(COMPLETION_ENTRY_KEY_RE);
    if (firstHeading >= 0) {
      merged = `${merged.slice(0, firstHeading)}${blocks}\n\n${merged.slice(firstHeading)}`;
    } else {
      const delimiter = merged.indexOf('<!-- ORBIT_EXTERNAL_CHANGES_START -->');
      if (delimiter >= 0) merged = `${merged.slice(0, delimiter)}${blocks}\n\n${merged.slice(delimiter)}`;
      else merged = `${merged.replace(/\n*$/, '')}\n\n${blocks}\n`;
    }
  }

  const currentRows = String(current ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    .split('\n').filter(line => /^\|\s*#\d+(?:[a-z]+)?(?:~\d+)?\s*\|/i.test(line));
  const candidateRows = new Set(merged.split('\n').filter(line => /^\|\s*#\d+(?:[a-z]+)?(?:~\d+)?\s*\|/i.test(line))
    .map(line => line.match(/^\|\s*#(\d+(?:[a-z]+)?(?:~\d+)?)\s*\|/i)[1].toLowerCase()));
  const missingRows = currentRows.filter(line => {
    const key = line.match(/^\|\s*#(\d+(?:[a-z]+)?(?:~\d+)?)\s*\|/i)?.[1]?.toLowerCase();
    return key && !candidateRows.has(key);
  });
  if (missingRows.length) {
    const firstRow = merged.search(/^\|\s*#\d+(?:[a-z]+)?(?:~\d+)?\s*\|/im);
    if (firstRow >= 0) merged = `${merged.slice(0, firstRow)}${missingRows.join('\n')}\n${merged.slice(firstRow)}`;
    else merged = `${merged.replace(/\n*$/, '')}\n${missingRows.join('\n')}\n`;
  }
  return merged;
}

function preserveCompletionLogEntries(target, current, next, { preserveEntryHeaders = true, allowedDroppedEntryKeys = [] } = {}) {
  if (target.kind !== 'completionLog' || !preserveEntryHeaders) return next;
  const before = completionEntryKeys(current);
  const after = completionEntryKeys(next);
  const allowed = new Set(allowedDroppedEntryKeys.map(key => String(key).replace(/^row:/, '').toLowerCase()));
  const missing = new Set([...before].filter(key => !after.has(key) && !allowed.has(key.replace(/^row:/, ''))));
  if (!missing.size) return next;

  const headers = [...missing].map(key => key.replace(/^row:/, '#')).join(', ');
  console.warn(`ORBIT_COMPLETION_LOG_DROP_PREVENTED path=${target.resolvedPath} headers=${headers} retry=fresh-read-merge`);
  return mergeMissingCompletionContent(current, next, missing);
}

function fsyncDirectoryBestEffort(dirPath) {
  let fd = null;
  try {
    fd = openSync(dirPath, 'r');
    fsyncSync(fd);
  } catch {
    /* Windows often rejects directory fsync; the file fsync + rename still stands. */
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function renameWithEpermRetry(tmpPath, finalPath) {
  for (let attempt = 0; attempt <= EPERM_RENAME_RETRY_DELAYS_MS.length; attempt++) {
    try {
      atomicRename(tmpPath, finalPath);
      return;
    } catch (err) {
      const retryable = err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EBUSY';
      if (!retryable || attempt >= EPERM_RENAME_RETRY_DELAYS_MS.length) throw err;
      sleepSync(EPERM_RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
}

function writeUtf8Atomically(filePath, content) {
  const resolvedPath = resolve(filePath);
  mkdirSync(dirname(resolvedPath), { recursive: true });
  const dir = dirname(resolvedPath);
  const tmpPath = join(
    dir,
    `.${basename(resolvedPath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  let fd = null;
  try {
    fd = openSync(tmpPath, 'w');
    writeFileSync(fd, String(content ?? ''), 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameWithEpermRetry(tmpPath, resolvedPath);
    fsyncDirectoryBestEffort(dir);
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

function authorizeProtectedMutation({ target, classification, operation, override }) {
  assertBuildSourceWriteAllowed(target.resolvedPath, {
    writer: `protected-write:${classification}:${operation}`,
    explicitUserSourceOperation: override?.explicitUserSourceOperation === true,
  });
  if (target.protected && override?.reason) {
    console.warn(`[protected-write] Override used for ${target.resolvedPath}: ${override.reason}`);
    createBackup(target);
    return;
  }
  const decision = decisionFor({ classification, operation, target });
  if (!decision.allowed) deny({ classification, operation, target, loud: decision.loud });
  if (decision.backup) createBackup(target);
}

function mutateResolvedTarget(target, fn, options = {}) {
  const lockKey = normalizeForComparison(target.resolvedPath);
  if (mutationLocks.has(lockKey)) {
    const err = new Error(`Protected file mutation already active for ${target.resolvedPath}`);
    err.code = 'ERR_PROTECTED_FILE_MUTATION_LOCKED';
    err.path = target.resolvedPath;
    throw err;
  }
  mutationLocks.set(lockKey, true);
  try {
    return withCompletionLogLock(target, () => {
      const current = existsSync(target.resolvedPath) ? readFileSync(target.resolvedPath, 'utf8') : '';
      const result = fn(current, target);
      let nextContent = typeof result === 'object' && result !== null && Object.prototype.hasOwnProperty.call(result, 'content')
        ? result.content
        : result;
      nextContent = preserveCompletionLogEntries(target, current, nextContent, options);
      if (target.kind === 'completionLog') {
        assertCompletionLogStatusNotesCoherent(nextContent, { previousContent: current });
      }
      assertNoMergeMarkers(nextContent, target.resolvedPath);
      if (String(nextContent ?? '') === current) {
        return {
          path: target.resolvedPath,
          protected: target.protected,
          kind: target.kind,
          unchanged: true,
          result: typeof result === 'object' && result !== null && Object.prototype.hasOwnProperty.call(result, 'result')
            ? result.result
            : undefined,
        };
      }
      writeUtf8Atomically(target.resolvedPath, nextContent);
      const receipt = target.kind === 'completionLog'
        ? recordCompletionLogWriteReceipt({
            projectRoot: target.projectRoot,
            filePath: target.resolvedPath,
            beforeContent: current,
            afterContent: nextContent,
            classification: options.classification,
            operation: options.operation,
            reason: options.override?.reason || null,
            actor: options.receiptActor || null,
          })
        : null;
      return {
        path: target.resolvedPath,
        protected: target.protected,
        kind: target.kind,
        receipt,
        result: typeof result === 'object' && result !== null && Object.prototype.hasOwnProperty.call(result, 'result')
          ? result.result
          : undefined,
      };
    });
  } finally {
    mutationLocks.delete(lockKey);
  }
}

export function mutate(absPath, fn, { classification = 'raw_fs', override, operation = 'write', preserveEntryHeaders = true, allowedDroppedEntryKeys = [], receiptActor = null } = {}) {
  if (typeof fn !== 'function') throw new Error('protectedWrite.mutate requires a mutation function');
  assertClassification(classification);
  const target = classifyProtectedPath(absPath);
  authorizeProtectedMutation({ target, classification, operation, override });
  return mutateResolvedTarget(target, fn, { classification, override, operation, preserveEntryHeaders, allowedDroppedEntryKeys, receiptActor });
}

function performWrite({ path: filePath, content, classification = 'raw_fs', override, operation, anchor, preserveEntryHeaders = true, allowedDroppedEntryKeys = [], receiptActor = null }) {
  assertClassification(classification);
  const target = classifyProtectedPath(filePath);
  let finalContent = content;
  if (operation === 'update-section') {
    finalContent = buildSectionUpdate(filePath, anchor, content);
  }
  assertNoMergeMarkers(finalContent, filePath);

  authorizeProtectedMutation({ target, classification, operation, override });

  if (operation === 'append') {
    return mutateResolvedTarget(target, (current) => `${current}${finalContent}`, { classification, override, operation, preserveEntryHeaders, allowedDroppedEntryKeys, receiptActor });
  }
  return mutateResolvedTarget(target, () => finalContent, { classification, override, operation, preserveEntryHeaders, allowedDroppedEntryKeys, receiptActor });
}

function buildSectionUpdate(filePath, anchor, content) {
  if (!anchor) throw new Error('protectedUpdateSection requires anchor');
  const existing = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
  const lines = existing.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === anchor.trim());
  if (start === -1) throw new Error(`Anchor not found: ${anchor}`);
  const anchorLevel = headingLevel(lines[start]);
  let end = lines.length;
  if (anchorLevel > 0) {
    for (let i = start + 1; i < lines.length; i++) {
      const level = headingLevel(lines[i]);
      if (level > 0 && level <= anchorLevel) {
        end = i;
        break;
      }
    }
  }
  const replacement = String(content ?? '').replace(/\r\n/g, '\n').split('\n');
  return [
    ...lines.slice(0, start + 1),
    ...replacement,
    ...lines.slice(end),
  ].join('\n');
}

function headingLevel(line) {
  const match = /^(#{1,6})\s+/.exec(line);
  return match ? match[1].length : 0;
}

export function protectedWrite({ path, content, classification = 'raw_fs', override, preserveEntryHeaders = true, allowedDroppedEntryKeys = [] } = {}) {
  return performWrite({ path, content, classification, override, operation: 'write', preserveEntryHeaders, allowedDroppedEntryKeys });
}

export function protectedAppend({ path, content, classification = 'raw_fs', override, preserveEntryHeaders = true, allowedDroppedEntryKeys = [] } = {}) {
  return performWrite({ path, content, classification, override, operation: 'append', preserveEntryHeaders, allowedDroppedEntryKeys });
}

export function protectedUpdateSection({ path, anchor, content, classification = 'raw_fs', override } = {}) {
  return performWrite({ path, anchor, content, classification, override, operation: 'update-section' });
}

export const __protectedWriteInternals = {
  CLASSIFICATIONS,
  POLICY,
  backupPathFor,
  backupSlugFor,
  classifyProtectedPath,
  decisionFor,
  normalizeForComparison,
  completionEntryKeys,
  mergeMissingCompletionContent,
  withCompletionLogLock(filePath, fn) {
    const target = classifyProtectedPath(filePath);
    return withCompletionLogLock(target, fn);
  },
  pruneBackups,
  prunePreEditBackupsOlderThan,
  backupDeletionCandidates,
  setAtomicRenameForTest(renameImpl) {
    atomicRename = renameImpl || renameSync;
  },
  setBackupWriterForTest(writer) {
    backupWriter = writer || copyFileSync;
  },
  writeUtf8Atomically,
};
