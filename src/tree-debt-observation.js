// Observation-only shared-worktree hygiene evidence (#5788).
// Git porcelain v2 is deliberately parsed as NUL records: paths may contain
// newlines, tabs, Unicode, and rename pairs.

import { execFile } from './managed-child-process.js';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { runGitJob } from './git-executor.js';
import { runSynchronousFsOrCrypto } from './launch-subprocess-guard.js';
import { ORBIT_SCAFFOLD_WRITTEN_PATHS } from './project-rule-file-contract.js';
import { ORBIT_RUN_OWNER_WRITTEN_PATHS } from './run-owner-file-contract.js';

export const DEFAULT_TREE_DEBT_TIMEOUT_MS = 10_000;
export const DEFAULT_TREE_DEBT_ENTRY_CAP = 20;

const normalizedPath = value => String(value || '').replace(/\\/g, '/').replace(/^\.\//, '');

// This writer owns its runtime directory; the other declarations are exported
// by the modules that create the rule files and run-owner marker. Keeping the
// declarations beside the writers prevents a second, drifting ownership list.
export const ORBIT_TREE_DEBT_WRITTEN_PATHS = Object.freeze([{ path: '.orbit', recursive: true }]);
export const ORBIT_WRITTEN_PATH_DECLARATIONS = Object.freeze([
  ...ORBIT_TREE_DEBT_WRITTEN_PATHS,
  ...ORBIT_RUN_OWNER_WRITTEN_PATHS.map(path => ({ path })),
  ...ORBIT_SCAFFOLD_WRITTEN_PATHS.map(path => ({ path })),
]);

function isPathWithin(root, candidate) {
  const rel = relative(root, candidate);
  return rel && !rel.startsWith('..') && !/^[A-Za-z]:/.test(rel);
}

const YIELD_EVERY_MS = 4;
const HASH_CHUNK_BYTES = 64 * 1024;

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const error = new Error('Orbit written-content capture aborted');
    error.name = 'AbortError';
    error.code = 'ABORT_ERR';
    throw error;
  }
}

function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function isScratchDeclaredPath(relPath) {
  const value = normalizedPath(relPath);
  return /^(?:\.orbit\/(?:runs|tmp)\/|\.worktrees\/|\.verification-|tmp\/|temp\/)/i.test(value)
    || /(?:^|\/)(?:\.DS_Store|Thumbs\.db)$/i.test(value);
}

function contentHash(path) {
  try {
    const fileStat = statSync(path);
    if (!fileStat.isFile()) return null;
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}

async function contentHashAsync(path, { signal } = {}) {
  throwIfAborted(signal);
  let handle;
  try {
    const fileStat = await stat(path);
    if (!fileStat.isFile()) return null;
    if (fileStat.size <= HASH_CHUNK_BYTES) {
      const bytes = await readFile(path);
      return createHash('sha256').update(bytes).digest('hex');
    }
    handle = await open(path, 'r');
    const hash = createHash('sha256');
    const buf = Buffer.alloc(HASH_CHUNK_BYTES);
    while (true) {
      throwIfAborted(signal);
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
      await yieldEventLoop();
    }
    return hash.digest('hex');
  } catch (error) {
    if (error?.code === 'ABORT_ERR' || error?.name === 'AbortError') throw error;
    return null;
  } finally {
    try { await handle?.close(); } catch { /* ignore */ }
  }
}

function captureOrbitWrittenContentWalkSync(projectRoot) {
  const root = resolve(projectRoot);
  const contents = {};
  const remember = path => {
    const rel = normalizedPath(relative(root, path));
    if (isScratchDeclaredPath(rel)) return;
    const hash = contentHash(path);
    if (!hash || !isPathWithin(root, path)) return;
    contents[rel] = hash;
  };
  const visit = path => {
    let children = [];
    try { children = readdirSync(path, { withFileTypes: true }); } catch { return; }
    for (const child of children) {
      const childPath = join(path, child.name);
      if (child.isDirectory()) visit(childPath);
      else if (child.isFile()) remember(childPath);
    }
  };
  for (const declaration of ORBIT_WRITTEN_PATH_DECLARATIONS) {
    const absolute = resolve(root, declaration.path);
    if (!isPathWithin(root, absolute)) continue;
    if (declaration.recursive) visit(absolute);
    else remember(absolute);
  }
  return contents;
}

function declaredOrbitPath(path) {
  const normalized = normalizedPath(path);
  return ORBIT_WRITTEN_PATH_DECLARATIONS.find(declaration => (
    declaration.recursive
      ? normalized === declaration.path || normalized.startsWith(`${declaration.path}/`)
      : normalized === declaration.path
  )) || null;
}

/**
 * Synchronous capture. Forbidden while a queued launch guard is active —
 * that path must use the async exporter so the event loop can run.
 */
export function captureOrbitWrittenContentSync(projectRoot) {
  return runSynchronousFsOrCrypto(
    'fs+crypto',
    'captureOrbitWrittenContent',
    () => captureOrbitWrittenContentWalkSync(projectRoot),
  );
}

/**
 * Capture the exact bytes of Orbit's declared outputs after setup and before
 * the agent starts. A declared pathname alone is not ownership evidence.
 *
 * Yields to the event loop between files/chunks so a 15MB+ `.orbit` tree cannot
 * pin the main thread. Scratch paths classified as runtime artifacts are skipped
 * so the walk stays proportional to Orbit's declared outputs, not run history.
 */
export async function captureOrbitWrittenContent(projectRoot, { signal } = {}) {
  const root = resolve(projectRoot);
  const contents = {};
  let lastYieldAt = performance.now();
  const maybeYield = async () => {
    throwIfAborted(signal);
    const now = performance.now();
    if (now - lastYieldAt >= YIELD_EVERY_MS) {
      lastYieldAt = now;
      await yieldEventLoop();
    }
  };
  const remember = async (path) => {
    const rel = normalizedPath(relative(root, path));
    if (isScratchDeclaredPath(rel) || !isPathWithin(root, path)) return;
    const hash = await contentHashAsync(path, { signal });
    if (!hash) return;
    contents[rel] = hash;
    await maybeYield();
  };
  const visit = async (path) => {
    throwIfAborted(signal);
    let children = [];
    try { children = await readdir(path, { withFileTypes: true }); } catch { return; }
    for (const child of children) {
      const childPath = join(path, child.name);
      if (child.isDirectory()) await visit(childPath);
      else if (child.isFile()) await remember(childPath);
    }
  };
  for (const declaration of ORBIT_WRITTEN_PATH_DECLARATIONS) {
    const absolute = resolve(root, declaration.path);
    if (!isPathWithin(root, absolute)) continue;
    if (declaration.recursive) await visit(absolute);
    else await remember(absolute);
  }
  return contents;
}

export function orbitWrittenContentMatches(projectRoot, capturedContent, path) {
  if (!declaredOrbitPath(path)) return false;
  const normalized = normalizedPath(path);
  const expected = capturedContent && capturedContent[normalized];
  if (!expected) return false;
  const root = resolve(projectRoot);
  const absolute = resolve(root, normalized);
  if (!isPathWithin(root, absolute)) return false;
  return contentHash(absolute) === expected;
}

export function parsePorcelainV2Z(output) {
  const fields = Buffer.isBuffer(output) ? output.toString('utf8').split('\0') : String(output || '').split('\0');
  const entries = [];
  for (let i = 0; i < fields.length; i += 1) {
    const record = fields[i];
    if (!record) continue;
    const tag = record[0];
    if (tag === '1') {
      const parts = record.split(' ');
      entries.push({ path: normalizedPath(parts.slice(8).join(' ')), kind: parts[1], recordType: 'ordinary' });
    } else if (tag === '2') {
      const parts = record.split(' ');
      const path = normalizedPath(parts.slice(9).join(' '));
      const oldPath = normalizedPath(fields[++i]);
      entries.push({ path, oldPath, kind: parts[1], recordType: 'rename-or-copy' });
    } else if (tag === 'u') {
      const parts = record.split(' ');
      entries.push({ path: normalizedPath(parts.slice(10).join(' ')), kind: parts[1], recordType: 'unmerged' });
    } else if (tag === '?' || tag === '!') {
      entries.push({ path: normalizedPath(record.slice(2)), kind: tag === '?' ? '??' : '!!', recordType: tag === '?' ? 'untracked' : 'ignored' });
    }
  }
  return entries.filter(entry => entry.path);
}

export function classifyTreePath(path) {
  const value = normalizedPath(path);
  if (/^(?:\.orbit\/runs\/|\.worktrees\/|\.verification-|tmp\/|temp\/)/i.test(value)
      || /(?:^|\/)(?:\.DS_Store|Thumbs\.db)$/i.test(value)) return { classification: 'scratch', rule: 'scratch-runtime-artifact' };
  if (/^(?:COMPLETION_LOG(?:\.archive)?\.md|context\/(?:audits|handoffs)\/|\.orbit\/)/i.test(value)) return { classification: 'bookkeeping', rule: 'bookkeeping-orbit-record' };
  return { classification: 'source', rule: 'source-default-versioned-path' };
}

export async function captureTreeSnapshot(cwd, {
  timeoutMs = DEFAULT_TREE_DEBT_TIMEOUT_MS,
  exec: runner = execFile,
  runGitJob: gitJob = runGitJob,
  allowDuringHeavyOp = null,
} = {}) {
  const bounded = Math.max(1, Number(timeoutMs) || DEFAULT_TREE_DEBT_TIMEOUT_MS);
  if (runner === execFile) {
    try {
      const result = await gitJob({
        label: 'tree-debt-snapshot', cwd, args: ['status', '--porcelain=v2', '-z', '--untracked-files=all'],
        scope: 'maintenance', priority: 5, resourceType: 'git', interactive: false,
        ...(allowDuringHeavyOp ? { allowDuringHeavyOp } : {}),
        encoding: 'buffer', timeout: bounded, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
      });
      if (result.status !== 0) return { treeDebtStatus: result.error?.code === 'ETIMEDOUT' ? 'timed_out' : 'unavailable', entries: [] };
      return { treeDebtStatus: 'captured', entries: parsePorcelainV2Z(result.stdout) };
    } catch (error) {
      return { treeDebtStatus: error?.code === 'ETIMEDOUT' ? 'timed_out' : 'unavailable', entries: [] };
    }
  }
  return new Promise(resolve => {
    runner('git', ['status', '--porcelain=v2', '-z', '--untracked-files=all'], {
      cwd, encoding: 'buffer', timeout: bounded, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout) => {
      if (error) {
        resolve({ treeDebtStatus: error.killed || error.code === 'ETIMEDOUT' ? 'timed_out' : 'unavailable', entries: [] });
        return;
      }
      resolve({ treeDebtStatus: 'captured', entries: parsePorcelainV2Z(stdout) });
    });
  });
}

function key(entry) { return `${entry.path}\0${entry.oldPath || ''}`; }

export function observeTreeDelta({ before = [], after = [], claimedPaths = [], writtenPaths = [], firstObservedAt = null, committedContentMatches = () => false, orbitWrittenContentMatches: matchesOrbitWrittenContent = () => false } = {}) {
  const pre = new Map((before || []).map(entry => [key(entry), entry]));
  const claims = new Set([...(claimedPaths || []), ...(writtenPaths || [])].map(normalizedPath));
  return (after || []).map(afterEntry => {
    const prior = pre.get(key(afterEntry));
    // A commit only clears this observation after comparing the final worktree
    // bytes to that commit's tree entry. Path membership is intentionally not enough.
    if (committedContentMatches(afterEntry.path)) return null;
    const { classification, rule } = classifyTreePath(afterEntry.path);
    const orbitWritten = matchesOrbitWrittenContent(afterEntry.path) === true;
    const runWritten = !orbitWritten && !prior && claims.has(normalizedPath(afterEntry.path));
    return {
      path: afterEntry.path,
      ...(afterEntry.oldPath ? { oldPath: afterEntry.oldPath } : {}),
      kind: afterEntry.kind,
      classification,
      classificationRule: rule,
      attribution: orbitWritten ? 'orbit_written' : runWritten ? 'run_written' : 'shared_tree_ambiguous',
      confidence: orbitWritten || runWritten ? 'high' : prior ? 'pre_existing' : 'low',
      before: prior || null,
      after: afterEntry,
      firstObservedAt: firstObservedAt || null,
    };
  }).filter(Boolean);
}

export function capTreeDebt(entries, cap = DEFAULT_TREE_DEBT_ENTRY_CAP) {
  const bounded = Math.max(1, Number(cap) || DEFAULT_TREE_DEBT_ENTRY_CAP);
  return { entries: entries.slice(0, bounded), truncated: Math.max(0, entries.length - bounded) };
}

export function writeTreeDebtArtifact(queueRowId, observation, projectRoot) {
  const runsDir = join(projectRoot, '.orbit', 'runs');
  mkdirSync(runsDir, { recursive: true });
  const finalPath = join(runsDir, `${queueRowId}.tree-debt.json`);
  const tempPath = `${finalPath}.${process.pid}.tmp`;
  try { writeFileSync(tempPath, JSON.stringify(observation, null, 2), 'utf8'); renameSync(tempPath, finalPath); }
  catch (error) { try { rmSync(tempPath, { force: true }); } catch {} throw error; }
  return finalPath;
}
