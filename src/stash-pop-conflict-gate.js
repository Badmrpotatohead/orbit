import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';
import { isQueueChurnPath } from './paths.js';

function normalizeStatus(result) {
  return {
    status: Number.isFinite(result?.status) ? result.status : (Number.isFinite(result?.code) ? result.code : -1),
    code: Number.isFinite(result?.code) ? result.code : (Number.isFinite(result?.status) ? result.status : -1),
    stdout: String(result?.stdout || ''),
    stderr: String(result?.stderr || ''),
  };
}

export function normalizeStashPopConflictPath(file) {
  return String(file || '').replace(/\\/g, '/').trim().replace(/^\.\//, '');
}

function uniqueNormalized(files = []) {
  const out = [];
  const seen = new Set();
  for (const file of files) {
    const normalized = normalizeStashPopConflictPath(file);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export function parseGitUnmergedNameOnly(stdout = '') {
  return uniqueNormalized(String(stdout || '').split(/\r?\n/));
}

export function parseGitLsFilesZ(stdout = '') {
  return uniqueNormalized(String(stdout || '').split('\0'));
}

export function parseGitPorcelainUnmerged(stdout = '') {
  const files = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line) continue;
    const code = line.slice(0, 2);
    if (!/[AU?D]/.test(code[0] || '') || !/[AU?D]/.test(code[1] || '')) continue;
    if (code === '??') continue;
    const raw = line.length > 3 ? line.slice(3).trim() : '';
    const file = raw.includes(' -> ') ? raw.split(' -> ').pop().trim() : raw;
    files.push(file);
  }
  return uniqueNormalized(files);
}

function isUtf8(buf) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

export function scanRawBytesForRealConflictMarkers(buf) {
  const markers = [];
  const startsWith = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) {
      if (buf[offset + i] !== text.charCodeAt(i)) return false;
    }
    return true;
  };
  let line = 1;
  let atLineStart = true;
  for (let i = 0; i < buf.length; i += 1) {
    if (atLineStart && (startsWith(i, '<<<<<<<') || startsWith(i, '>>>>>>>'))) {
      markers.push(line);
    }
    atLineStart = false;
    if (buf[i] === 0x0a) {
      line += 1;
      atLineStart = true;
    } else if (buf[i] === 0x0d && buf[i + 1] !== 0x0a) {
      line += 1;
      atLineStart = true;
    }
  }
  return { hasMarkers: markers.length > 0, markerLines: markers };
}

async function scanRegularUtf8TextCandidate(projectRoot, relPath) {
  const root = resolve(projectRoot || '');
  const full = resolve(root, relPath);
  if (full !== root && !full.startsWith(root + '\\') && !full.startsWith(root + '/')) {
    return { path: relPath, clean: false, reason: 'unsafe_path' };
  }
  let stat;
  try {
    stat = await fs.lstat(full);
  } catch {
    return { path: relPath, clean: false, reason: 'missing' };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return { path: relPath, clean: false, reason: stat.isSymbolicLink() ? 'symlink' : 'not_regular_file' };
  }
  let buf;
  try {
    buf = await fs.readFile(full);
  } catch {
    return { path: relPath, clean: false, reason: 'unreadable' };
  }
  // Binary files can't carry text conflict markers. The caller
  // (evaluateMarkerFreeStashPopAutoResolve) has already confirmed there are no
  // unmerged index entries for these candidates, so a binary candidate here is
  // resolved. Treating it as not-clean permanently wedges the queue on a binary
  // conflict the user has already resolved (e.g. electron/icon.png) — the
  // Re-scan / auto-resolve path can never succeed for binary files otherwise.
  if (buf.includes(0)) return { path: relPath, clean: true, reason: 'binary_resolved' };
  if (!isUtf8(buf)) return { path: relPath, clean: false, reason: 'non_utf8' };
  const markers = scanRawBytesForRealConflictMarkers(buf);
  if (markers.hasMarkers) return { path: relPath, clean: false, reason: 'markers', markerLines: markers.markerLines };
  return { path: relPath, clean: true };
}

async function scanTrackedFileForConflictMarkers(projectRoot, relPath) {
  const root = resolve(projectRoot || '');
  const full = resolve(root, relPath);
  if (full !== root && !full.startsWith(root + '\\') && !full.startsWith(root + '/')) {
    return { path: relPath, hasMarkers: false, reason: 'unsafe_path' };
  }
  let stat;
  try {
    stat = await fs.lstat(full);
  } catch {
    return { path: relPath, hasMarkers: false, reason: 'missing' };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return { path: relPath, hasMarkers: false, reason: stat.isSymbolicLink() ? 'symlink' : 'not_regular_file' };
  }
  let buf;
  try {
    buf = await fs.readFile(full);
  } catch {
    return { path: relPath, hasMarkers: false, reason: 'unreadable' };
  }
  if (buf.includes(0) || !isUtf8(buf)) {
    return { path: relPath, hasMarkers: false, reason: buf.includes(0) ? 'binary' : 'non_utf8' };
  }
  const markers = scanRawBytesForRealConflictMarkers(buf);
  return { path: relPath, hasMarkers: markers.hasMarkers, markerLines: markers.markerLines };
}

export async function evaluateTrackedWorkingTreeConflictState({
  projectRoot,
  runGit,
} = {}) {
  const diff = normalizeStatus(await runGit(['diff', '--name-only', '--diff-filter=U'], 10_000));
  if (diff.status !== 0) {
    return { ok: false, hasConflict: false, reason: 'git_unmerged_check_failed', diff };
  }

  const allUnmergedFiles = parseGitUnmergedNameOnly(diff.stdout);
  const unmergedFiles = allUnmergedFiles.filter(file => !isQueueChurnPath(file));
  if (unmergedFiles.length > 0) {
    return { ok: true, hasConflict: true, reason: 'unmerged_entries', unmergedFiles, markerFiles: [] };
  }
  // A merge whose only unmerged entries are queue-owned churn files is exempt.
  // Do not let MERGE_HEAD below turn that explicitly exempt collision back into
  // a queue-wide pause.
  if (allUnmergedFiles.length > 0) {
    return { ok: true, hasConflict: false, reason: 'churn_only', unmergedFiles: [], markerFiles: [] };
  }

  // Candidate discovery via `git grep -I` (binary-skipping, index-accelerated)
  // instead of reading every tracked file: the previous full-tree read was
  // O(total tracked bytes) per verdict and could NEVER finish inside the scan
  // timeout on media-heavy repos (image-studio: 4.4GB / 8.5k files), so the
  // fail-closed fallback silently vetoed dispatch for the project forever.
  // Exit 1 = no matches. The precise byte-scanner still decides per candidate.
  const grep = normalizeStatus(await runGit(['grep', '-I', '-l', '-e', '<<<<<<<', '-e', '>>>>>>>', '--', '.'], 30_000));
  if (grep.status !== 0 && grep.status !== 1) {
    return { ok: false, hasConflict: false, reason: 'git_marker_grep_failed', unmergedFiles, grep };
  }

  const markerFiles = [];
  for (const file of parseGitUnmergedNameOnly(grep.stdout).filter(file => !isQueueChurnPath(file))) {
    const scan = await scanTrackedFileForConflictMarkers(projectRoot, file);
    if (scan.hasMarkers) markerFiles.push(scan);
  }

  if (markerFiles.length > 0) {
    return { ok: true, hasConflict: true, reason: 'conflict_markers', unmergedFiles, markerFiles };
  }

  const gitDirResult = normalizeStatus(await runGit(['rev-parse', '--git-dir'], 10_000));
  if (gitDirResult.status === 0 && gitDirResult.stdout.trim()) {
    const gitDir = resolve(projectRoot, gitDirResult.stdout.trim());
    const exists = path => fs.access(path).then(() => true).catch(() => false);
    const [mergeHeadExists, rebaseMergeExists, rebaseApplyExists] = await Promise.all([
      exists(resolve(gitDir, 'MERGE_HEAD')),
      exists(resolve(gitDir, 'rebase-merge')),
      exists(resolve(gitDir, 'rebase-apply')),
    ]);
    if (mergeHeadExists) {
      return { ok: true, hasConflict: true, reason: 'active_merge_state', unmergedFiles, markerFiles: [], operation: 'merge' };
    }
    if (rebaseMergeExists || rebaseApplyExists) {
      const symbolicHead = normalizeStatus(await runGit(['symbolic-ref', '-q', 'HEAD'], 10_000));
      if (symbolicHead.status !== 0) {
        return { ok: true, hasConflict: true, reason: 'active_rebase_state', unmergedFiles, markerFiles: [], operation: 'rebase' };
      }
      return { ok: true, hasConflict: false, reason: 'stale_rebase_state', unmergedFiles, markerFiles: [], staleRebaseState: true };
    }
  }
  return { ok: true, hasConflict: false, reason: 'clean', unmergedFiles, markerFiles: [] };
}

export async function evaluateMarkerFreeStashPopAutoResolve({
  projectRoot,
  candidateFiles,
  runGit,
} = {}) {
  const candidates = uniqueNormalized(candidateFiles);
  if (candidates.length === 0) {
    return { ok: false, candidates, unmergedFiles: [], reason: 'no_candidates' };
  }

  const [diffResult, statusResult] = await Promise.all([
    runGit(['diff', '--name-only', '--diff-filter=U'], 10_000),
    runGit(['status', '--porcelain=v1'], 10_000),
  ]);
  const diff = normalizeStatus(diffResult);
  const status = normalizeStatus(statusResult);
  if (diff.status !== 0 || status.status !== 0) {
    return { ok: false, candidates, unmergedFiles: [], reason: 'git_unmerged_check_failed', diff, status };
  }

  const unmergedFiles = uniqueNormalized([
    ...parseGitUnmergedNameOnly(diff.stdout),
    ...parseGitPorcelainUnmerged(status.stdout),
  ]);
  const candidateSet = new Set(candidates);
  const missingUnmergedFiles = unmergedFiles.filter(file => !candidateSet.has(file));
  if (missingUnmergedFiles.length > 0) {
    return { ok: false, candidates, unmergedFiles, missingUnmergedFiles, reason: 'unmerged_not_scanned' };
  }

  const scans = [];
  for (const file of candidates) {
    scans.push(await scanRegularUtf8TextCandidate(projectRoot, file));
  }
  const unsafeFiles = scans.filter(scan => !scan.clean);
  if (unsafeFiles.length > 0) {
    return { ok: false, candidates, unmergedFiles, scans, unsafeFiles, reason: 'candidate_not_confirmed_clean' };
  }
  if (unmergedFiles.length > 0) {
    return { ok: false, candidates, unmergedFiles, scans, reason: 'unmerged_entries_remain' };
  }

  return { ok: true, candidates, unmergedFiles, scans };
}

export async function resolveMarkerFreeStashPopFailure({
  restore,
  stashRef,
  stashSnapshotSha = null,
  candidateFiles,
  evaluateGate,
  dropStashKeepingWorkingTree,
} = {}) {
  const stashSha = restore?.stashSha || stashSnapshotSha || null;
  if (!stashSha) return { ok: false, reason: 'missing_stash_sha' };
  const gate = await evaluateGate(candidateFiles);
  if (!gate.ok) return { ok: false, reason: 'gate_blocked', gate };
  const resolved = await dropStashKeepingWorkingTree({
    stashRef: restore?.stashRef || stashRef || 'stash@{0}',
    stashSha,
  });
  if (!resolved?.ok) return { ok: false, reason: 'drop_failed', gate, drop: resolved };
  return {
    ...resolved,
    markerFreeFiles: gate.candidates,
    gate,
  };
}
