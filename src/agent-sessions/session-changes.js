// ============================================================
// Orbit — what an Agent Session has changed in its own tree (#7927b)
// ============================================================
// The Sessions workspace's Changes pane is READ-ONLY and pinned to the commit and
// branch the Session started on. It answers one question: how does this Session's
// working tree differ from where it began? It never stages, reverts, or edits.
//
// Three honest states, and nothing in between:
//
//   changes     — the file list (Modified / Added / Deleted / Untracked) with the
//                 +/- counts git itself reports, and a per-file unified diff.
//   no-changes  — the tree matches the base commit.
//   not-a-repo  — the folder is not a git repository (or no longer exists). The
//                 pane says so with the path and shows nothing rather than a guess.
//
// A Session whose base was never recorded (one launched before this existed, or a
// repository with no commits yet) answers `no-base`: Orbit has nothing to pin to, and
// diffing against today's HEAD instead would quietly hide whatever the Session committed.
//
// Every git call goes through the injected runner, which in production is the
// off-thread `runGitInWorker` executor. Nothing here runs synchronous git on a route.

import { promises as fsp } from 'node:fs';
import path from 'node:path';

export const CHANGE_STATES = Object.freeze({
  CHANGES: 'changes',
  NO_CHANGES: 'no-changes',
  NOT_A_REPO: 'not-a-repo',
  NO_BASE: 'no-base',
});

const STATUS_GROUPS = Object.freeze({ M: 'modified', T: 'modified', A: 'added', D: 'deleted', '?': 'untracked' });
// An untracked file is counted, not read without limit: a 40 MB log the agent wrote
// must not stall the pane. Above either bound the row still appears; its count is null.
const UNTRACKED_READ_LIMIT = 200;
const UNTRACKED_BYTES_LIMIT = 1024 * 1024;
const GIT_TIMEOUT_MS = 10_000;

let defaultRunner = null;
async function productionRunner(cwd, args) {
  if (!defaultRunner) {
    const executor = await import('../git-executor.js');
    defaultRunner = (dir, gitArgs) => executor.runGitInWorker(dir, gitArgs, {
      timeout: GIT_TIMEOUT_MS, label: 'agent-session-changes', lane: 'interactive',
    });
  }
  return defaultRunner(cwd, args);
}

function runnerFor(runGit) {
  return typeof runGit === 'function' ? runGit : productionRunner;
}

async function git(runGit, cwd, args) {
  try {
    const result = await runnerFor(runGit)(cwd, args);
    return {
      ok: Number(result?.status) === 0,
      stdout: String(result?.stdout ?? ''),
      stderr: String(result?.stderr ?? ''),
    };
  } catch (error) {
    return { ok: false, stdout: '', stderr: String(error?.message || error) };
  }
}

async function folderExists(dir) {
  try { return (await fsp.stat(dir)).isDirectory(); } catch { return false; }
}

/**
 * The commit and branch a Session starts on. Called at launch, before the agent can
 * touch anything. `null` fields mean "not a repository" or "no commit yet".
 */
export async function captureSessionBase(workspaceRoot, { runGit } = {}) {
  const root = String(workspaceRoot || '');
  if (!root || !(await folderExists(root))) return { baseCommit: null, baseBranch: null, isRepo: false };
  const inside = await git(runGit, root, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') return { baseCommit: null, baseBranch: null, isRepo: false };
  const [head, branch] = await Promise.all([
    git(runGit, root, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    git(runGit, root, ['rev-parse', '--abbrev-ref', 'HEAD']),
  ]);
  const baseCommit = head.ok && /^[0-9a-f]{7,64}$/i.test(head.stdout.trim()) ? head.stdout.trim() : null;
  const baseBranch = branch.ok && branch.stdout.trim() ? branch.stdout.trim() : null;
  return { baseCommit, baseBranch, isRepo: true };
}

/** Split a `-z` stream into its fields, dropping the trailing terminator. */
function zFields(stdout) {
  const fields = String(stdout || '').split('\0');
  if (fields.length && fields[fields.length - 1] === '') fields.pop();
  return fields;
}

export function parseNameStatusZ(stdout) {
  const fields = zFields(stdout);
  const entries = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const code = String(fields[index] || '').trim().charAt(0).toUpperCase();
    const file = fields[index + 1];
    if (code && file) entries.push({ status: code, path: file.replace(/\\/g, '/') });
  }
  return entries;
}

export function parseNumstatZ(stdout) {
  const counts = new Map();
  for (const field of zFields(stdout)) {
    const match = /^(-|\d+)\t(-|\d+)\t(.+)$/s.exec(field);
    if (!match) continue;
    const binary = match[1] === '-' || match[2] === '-';
    counts.set(match[3].replace(/\\/g, '/'), {
      additions: binary ? null : Number(match[1]),
      deletions: binary ? null : Number(match[2]),
      binary,
    });
  }
  return counts;
}

function isBinaryBuffer(buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8000));
  return sample.includes(0);
}

function splitLines(text) {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Resolve a repo-relative path and refuse anything that would leave the tree. */
export function resolveInsideRoot(workspaceRoot, relativePath) {
  const root = path.resolve(String(workspaceRoot || ''));
  const rel = String(relativePath || '');
  if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) return null;
  const full = path.resolve(root, rel);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return full.startsWith(prefix) ? full : null;
}

async function readUntracked(workspaceRoot, relativePath) {
  const full = resolveInsideRoot(workspaceRoot, relativePath);
  if (!full) return { additions: null, binary: false, text: null };
  try {
    const stat = await fsp.stat(full);
    if (!stat.isFile() || stat.size > UNTRACKED_BYTES_LIMIT) return { additions: null, binary: false, text: null };
    const buffer = await fsp.readFile(full);
    if (isBinaryBuffer(buffer)) return { additions: null, binary: true, text: null };
    const text = buffer.toString('utf8');
    return { additions: splitLines(text).length, binary: false, text };
  } catch {
    return { additions: null, binary: false, text: null };
  }
}

function fileRow(file, status, counts) {
  const slash = file.lastIndexOf('/');
  return {
    path: file,
    name: slash >= 0 ? file.slice(slash + 1) : file,
    dir: slash >= 0 ? file.slice(0, slash) : '',
    status,
    group: STATUS_GROUPS[status] || 'modified',
    additions: counts?.additions ?? null,
    deletions: counts?.deletions ?? null,
    binary: counts?.binary === true,
  };
}

/**
 * Where the tree stands against the base. Always resolves; a git failure is reported
 * as the state it implies, never thrown into the route.
 */
export async function computeSessionChanges({ workspaceRoot, baseCommit = null, baseBranch = null, runGit } = {}) {
  const root = String(workspaceRoot || '');
  const common = { workspacePath: root || null, baseCommit: baseCommit || null, baseBranch: baseBranch || null };
  const empty = { files: [], fileCount: 0, additions: 0, deletions: 0 };
  if (!root || !(await folderExists(root))) {
    return { ...common, ...empty, state: CHANGE_STATES.NOT_A_REPO, reason: 'folder-missing' };
  }
  const inside = await git(runGit, root, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return { ...common, ...empty, state: CHANGE_STATES.NOT_A_REPO, reason: 'not-a-git-repository' };
  }
  if (!baseCommit) return { ...common, ...empty, state: CHANGE_STATES.NO_BASE, reason: 'base-not-recorded' };
  const baseExists = await git(runGit, root, ['cat-file', '-e', `${baseCommit}^{commit}`]);
  if (!baseExists.ok) return { ...common, ...empty, state: CHANGE_STATES.NO_BASE, reason: 'base-commit-missing' };

  // `--relative` scopes both the list and the paths to the Session's own folder, which
  // matters when that folder is a subdirectory of a larger repository.
  const diffArgs = ['-c', 'core.quotepath=off', 'diff', '--relative', '--no-renames', '--no-ext-diff', '--no-color'];
  const [names, numstat, others] = await Promise.all([
    git(runGit, root, [...diffArgs, '--name-status', '-z', baseCommit, '--']),
    git(runGit, root, [...diffArgs, '--numstat', '-z', baseCommit, '--']),
    git(runGit, root, ['-c', 'core.quotepath=off', 'ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  if (!names.ok || !numstat.ok || !others.ok) {
    // The repository answered the first questions and then failed the diff. That is
    // not "no changes" — reporting it as such would be exactly the guess this pane
    // refuses to make.
    return { ...common, ...empty, state: CHANGE_STATES.NOT_A_REPO, reason: 'git-diff-failed' };
  }

  const counts = parseNumstatZ(numstat.stdout);
  const files = parseNameStatusZ(names.stdout).map(entry => fileRow(entry.path, entry.status, counts.get(entry.path)));
  const untracked = zFields(others.stdout).map(file => file.replace(/\\/g, '/')).filter(Boolean);
  for (let index = 0; index < untracked.length; index += 1) {
    const file = untracked[index];
    const read = index < UNTRACKED_READ_LIMIT ? await readUntracked(root, file) : { additions: null, binary: false };
    files.push(fileRow(file, '?', { additions: read.additions, deletions: read.additions == null ? null : 0, binary: read.binary }));
  }
  files.sort((left, right) => left.path.localeCompare(right.path));
  const additions = files.reduce((total, file) => total + (Number.isFinite(file.additions) ? file.additions : 0), 0);
  const deletions = files.reduce((total, file) => total + (Number.isFinite(file.deletions) ? file.deletions : 0), 0);
  return {
    ...common,
    state: files.length ? CHANGE_STATES.CHANGES : CHANGE_STATES.NO_CHANGES,
    reason: null,
    files,
    fileCount: files.length,
    additions,
    deletions,
  };
}

/**
 * Parse one file's unified diff into hunks with old/new line numbers, plus the
 * "N unmodified lines" gap that precedes each hunk.
 */
export function parseUnifiedDiff(text) {
  const hunks = [];
  let current = null;
  let oldNo = 0;
  let newNo = 0;
  let binary = false;
  let previousOldEnd = 1;
  for (const line of String(text || '').split(/\r?\n/)) {
    if (/^Binary files .* differ$/.test(line) || line === 'GIT binary patch') { binary = true; continue; }
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (header) {
      const oldStart = Number(header[1]);
      const oldLines = header[2] == null ? 1 : Number(header[2]);
      const newStart = Number(header[3]);
      const newLines = header[4] == null ? 1 : Number(header[4]);
      // A hunk that starts at line 0 is a pure addition or deletion of the whole file;
      // nothing above it is unmodified.
      const hiddenBefore = oldStart > 0 ? Math.max(0, oldStart - previousOldEnd) : 0;
      current = { header: line, oldStart, oldLines, newStart, newLines, section: header[5].trim(), hiddenBefore, lines: [] };
      hunks.push(current);
      oldNo = oldStart;
      newNo = newStart;
      previousOldEnd = oldStart + oldLines;
      continue;
    }
    if (!current) continue;
    if (line.startsWith('\\')) continue; // "\ No newline at end of file"
    const marker = line.charAt(0);
    const body = line.slice(1);
    if (marker === '+') current.lines.push({ kind: 'add', oldNo: null, newNo: newNo++, text: body });
    else if (marker === '-') current.lines.push({ kind: 'del', oldNo: oldNo++, newNo: null, text: body });
    else if (marker === ' ') current.lines.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: body });
  }
  return { hunks, binary };
}

function syntheticAddedDiff(text) {
  const lines = splitLines(text);
  return {
    binary: false,
    hunks: lines.length ? [{
      header: `@@ -0,0 +1,${lines.length} @@`, oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length,
      section: '', hiddenBefore: 0,
      lines: lines.map((line, index) => ({ kind: 'add', oldNo: null, newNo: index + 1, text: line })),
    }] : [],
  };
}

/**
 * One file's diff against the base. The path must be one the change list already
 * reported, so this can never be turned into a read of an arbitrary file.
 */
export async function readSessionFileDiff({ workspaceRoot, baseCommit, filePath, runGit } = {}) {
  const changes = await computeSessionChanges({ workspaceRoot, baseCommit, runGit });
  if (changes.state !== CHANGE_STATES.CHANGES) return { ok: false, reason: changes.reason || changes.state, state: changes.state };
  const wanted = String(filePath || '').replace(/\\/g, '/');
  const file = changes.files.find(entry => entry.path === wanted);
  if (!file) return { ok: false, reason: 'file-not-in-change-list', state: changes.state };
  if (file.status === '?') {
    const read = await readUntracked(workspaceRoot, file.path);
    if (read.binary) return { ok: true, file, binary: true, hunks: [] };
    if (read.text == null) return { ok: true, file, binary: false, hunks: [], tooLarge: true };
    return { ok: true, file, ...syntheticAddedDiff(read.text) };
  }
  const diff = await git(runGit, String(workspaceRoot), [
    '-c', 'core.quotepath=off', 'diff', '--relative', '--no-renames', '--no-ext-diff', '--no-color', '-U3',
    baseCommit, '--', file.path,
  ]);
  if (!diff.ok) return { ok: false, reason: 'git-diff-failed', state: changes.state };
  return { ok: true, file, ...parseUnifiedDiff(diff.stdout) };
}

/** The rail's per-card +/- figures: counts only, no file list. */
export function summarizeChanges(changes) {
  return {
    state: changes?.state || CHANGE_STATES.NOT_A_REPO,
    fileCount: Number(changes?.fileCount) || 0,
    additions: Number(changes?.additions) || 0,
    deletions: Number(changes?.deletions) || 0,
  };
}
