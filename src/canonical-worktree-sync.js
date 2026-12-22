import { existsSync, lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { runGitInWorker } from './git-executor.js';
import { filterOrbitManagedPaths } from './git-exclude.js';
import { isValidLocalBranchName } from './worktree-isolation-contracts.js';
import { parkDirtyBehindCheckout } from './canonical-dirty-behind-park.js';
import { REGENERABLE_PROJECT_PATHS } from './project-rule-files.js';
import { ensureProjectRuleFiles } from './project-rule-file-service.js';

const driftByRoot = new Map();
const lifecycleByRoot = new Map();
const syncTailByRoot = new Map();
// Drift snapshots ride into prompt-row metadata and are re-parsed on every read.
// Cap the retained path sample so one very dirty project cannot inflate rows.
const DRIFT_PATH_SAMPLE_LIMIT = 100;
const HASH_RE = /^[a-f0-9]{7,64}$/i;
const OPERATION_PATHS = Object.freeze([
  'MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
  'rebase-merge', 'rebase-apply', 'sequencer',
]);

const normalizePath = value => String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
const rootKey = projectRoot => resolve(String(projectRoot || '')).replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
const branchName = value => String(value || '').trim().replace(/^refs\/heads\//, '');
const branchRef = value => {
  const name = branchName(value);
  return name ? `refs/heads/${name}` : null;
};

function resultOk(result) {
  return result?.status === 0 || result?.ok === true;
}

function resultError(result) {
  return String(result?.stderr || result?.stdout || result?.error?.message || `git exited ${result?.status ?? 'unknown'}`).trim();
}

async function git(runGit, projectRoot, args, options = {}) {
  const result = await runGit(projectRoot, args, {
    encoding: 'utf8',
    timeout: 30_000,
    ...options,
    env: {
      ...(options.env || process.env),
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
    },
    label: options.label || 'canonical-workspace-reconcile',
  });
  if (options.retainFullOutput && result?.stdoutTruncated) {
    return { ...result, ok: false, status: -1, stderr: result.stderr || 'git data read was truncated' };
  }
  return result;
}

function parsePorcelainV1Z(value) {
  const fields = String(value || '').split('\0');
  const entries = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (!field || field.length < 4) continue;
    const x = field[0];
    const y = field[1];
    const path = normalizePath(field.slice(3));
    // -z puts a rename/copy source in the next field, after the destination.
    const origPath = x === 'R' || x === 'C' ? normalizePath(fields[index + 1]) || null : null;
    if (path) entries.push({ path, origPath, x, y, raw: field });
    if (x === 'R' || x === 'C') index += 1;
  }
  return entries;
}

function dirtFromStatus(value, operationState = [], modeChanged = false, fileModeChanged = false) {
  const entries = parsePorcelainV1Z(value);
  const categories = new Set();
  for (const entry of entries) {
    if (entry.x === '?' && entry.y === '?') categories.add('untracked');
    else {
      if (entry.x !== ' ' && entry.x !== '?') categories.add('staged');
      if (entry.y !== ' ' && entry.y !== '?') categories.add('unstaged');
    }
  }
  if (operationState.length) categories.add('in-progress-operation');
  if (modeChanged) categories.add('mode');
  return {
    entries,
    paths: [...new Set(entries.map(entry => entry.path))].sort(),
    categories: [...categories].sort(),
    operationState: [...operationState].sort(),
    fileModeChanged,
    clean: entries.length === 0 && operationState.length === 0,
  };
}

// Unstaged edits and untracked files only block a canonical fast-forward when
// an incoming commit writes the same path (or a parent/child of it). The
// fast-forward is a two-way checkout, so git leaves a non-overlapping dirty
// path's bytes exactly as they are, and git merge --ff-only itself refuses to
// overwrite a dirty or untracked path. Anything staged (including conflicts and
// renames), mode-changed or mid-operation still blocks, as does an unreadable
// incoming diff.
const ZERO_BLOB = /^0+$/;
let dirtyBehindReporter = null;

// One Needs You identity for a project's registered checkout. The stall
// detector, the sync reporter, and integration all have to use it; two
// spellings of the same path otherwise raise two rows for one blockage.
export function canonicalCheckoutInstanceKey(project, projectRoot) {
  return `${project || 'project'}:${rootKey(projectRoot)}`;
}

export function setCanonicalDirtyBehindReporter(reporter) {
  dirtyBehindReporter = reporter && typeof reporter === 'object' ? reporter : null;
  return () => { if (dirtyBehindReporter === reporter) dirtyBehindReporter = null; };
}

function notifyDirtyBehind(kind, payload) {
  const reporter = dirtyBehindReporter;
  if (!reporter) return;
  try {
    if (kind === 'raise') reporter.raise?.(payload);
    else reporter.clear?.(payload);
  } catch { /* a Needs You write must not fail the checkout sync */ }
}

function clearDirtyBehindAlarm(project, projectRoot) {
  if (!project) return;
  notifyDirtyBehind('clear', {
    conditionId: 'canonical-checkout-behind',
    instanceKey: canonicalCheckoutInstanceKey(project, projectRoot),
  });
}

function unquoteGitPath(value) {
  const text = String(value || '');
  if (text.startsWith('"') && text.endsWith('"')) {
    try { return JSON.parse(text); } catch { return text.slice(1, -1); }
  }
  return text;
}

function collectPostImageBlobs(logText) {
  const byPath = new Map();
  for (const line of String(logText || '').split('\n')) {
    const match = /^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) [A-Z]\d*\t(.+)$/i.exec(line.replace(/\r$/, ''));
    if (!match) continue;
    const blob = match[2].toLowerCase();
    let rest = match[3];
    const tab = rest.lastIndexOf('\t');
    if (tab >= 0) rest = rest.slice(tab + 1);
    const path = normalizePath(unquoteGitPath(rest.trim()));
    if (!path || ZERO_BLOB.test(blob)) continue;
    if (!byPath.has(path)) byPath.set(path, new Set());
    byPath.get(path).add(blob);
  }
  return byPath;
}

async function blobAt(runGit, projectRoot, rev, path) {
  const result = await git(runGit, projectRoot, ['rev-parse', '--verify', '--quiet', `${rev}:${path}`], { timeout: 15_000 });
  if (!resultOk(result)) return null;
  const value = String(result.stdout || '').trim().toLowerCase();
  return /^[0-9a-f]{7,64}$/.test(value) ? value : null;
}

async function workingBlob(runGit, projectRoot, path) {
  const result = await git(runGit, projectRoot, ['hash-object', '--', path], { timeout: 15_000 });
  if (!resultOk(result)) return null;
  const value = String(result.stdout || '').trim().toLowerCase();
  return /^[0-9a-f]{7,64}$/.test(value) ? value : null;
}

function dirtyEntry(entry) {
  if (typeof entry === 'string') return { path: normalizePath(entry), x: '?', y: '?' };
  return { path: normalizePath(entry?.path), x: entry?.x || ' ', y: entry?.y || 'M' };
}

async function halfAppliedStalePaths(runGit, projectRoot, expected, target, entries) {
  if (!entries.some(({ x }) => x !== ' ' && x !== '?')) return new Set();
  // A full target index is safe to preserve on the stash's index parent.
  // Check the worktree separately so a real unstaged edit still blocks.
  const index = await git(runGit, projectRoot, ['diff', '--cached', '--quiet', '--ignore-submodules=none', target, '--']);
  if (!resultOk(index)) return new Set();
  const working = await git(runGit, projectRoot, [
    'diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', expected, '--',
  ], { retainFullOutput: true });
  if (!resultOk(working)) return new Set();
  const changed = new Set(String(working.stdout || '').split('\0').map(normalizePath));
  const stale = new Set(entries.filter(({ x, path }) => x !== ' ' && x !== '?' && !changed.has(path))
    .map(({ path }) => path));
  // An incoming deletion leaves an index deletion plus an untracked copy.
  // Git's diff against HEAD cannot see that copy once the path leaves the index.
  const untracked = new Set(entries.filter(({ x, y }) => x === '?' && y === '?').map(({ path }) => path));
  for (const { x, path } of entries) {
    if (x !== 'D' || !untracked.has(path)) continue;
    const file = lstatSync(resolve(projectRoot, path), { throwIfNoEntry: false });
    if (!file?.isFile() || (process.platform !== 'win32' && (file.mode & 0o111))) continue;
    const tree = await git(runGit, projectRoot, ['ls-tree', expected, '--', `:(literal)${path}`]);
    const blob = /^100644 blob ([a-f0-9]+)\t/.exec(String(tree.stdout || ''))?.[1];
    if (resultOk(tree) && blob && blob === await workingBlob(runGit, projectRoot, path)) stale.add(path);
  }
  return stale;
}

// already-upstream wins over stale, and anything we cannot prove is unique.
// A truncated or unreadable history is unique on purpose: the operator is told
// that real work is being parked rather than shown a classification we did
// not finish reading.
export async function classifyCanonicalDirtyPaths({
  projectRoot,
  expected,
  target,
  entries = [],
  runGit = runGitInWorker,
  halfApplied = new Set(),
} = {}) {
  const list = (Array.isArray(entries) ? entries : []).map(dirtyEntry).filter(entry => entry.path);
  const asUnique = entry => ({
    path: entry.path,
    classification: 'unique',
    deleted: entry.x === 'D' || entry.y === 'D',
    untracked: entry.x === '?' && entry.y === '?',
  });
  const resolveCommit = async rev => {
    const text = String(rev || '').trim();
    if (HASH_RE.test(text)) return text.toLowerCase();
    const result = await git(runGit, projectRoot, ['rev-parse', '--verify', `${text}^{commit}`], { timeout: 15_000 });
    if (!resultOk(result)) return null;
    const value = String(result.stdout || '').trim().toLowerCase();
    return HASH_RE.test(value) ? value : null;
  };
  const expectedCommit = projectRoot ? await resolveCommit(expected) : null;
  const targetCommit = projectRoot ? await resolveCommit(target) : null;
  if (!projectRoot || !expectedCommit || !targetCommit || !list.length) return list.map(asUnique);
  const needsHistory = list.filter(entry => !REGENERABLE_PROJECT_PATHS.includes(entry.path) && !halfApplied.has(entry.path));
  const incomingLog = needsHistory.length ? await git(runGit, projectRoot, [
    'log', '--first-parent', '--pretty=tformat:%H', '--raw', '--no-abbrev', `${expectedCommit}..${targetCommit}`, '--',
  ], { timeout: 60_000, retainFullOutput: true }) : null;
  const ancestorLog = needsHistory.length ? await git(runGit, projectRoot, [
    'log', '--first-parent', '--pretty=tformat:%H', '--raw', '--no-abbrev', expectedCommit, '--',
    ...needsHistory.map(entry => entry.path),
  ], { timeout: 60_000, retainFullOutput: true }) : null;
  const incomingKnown = resultOk(incomingLog);
  const ancestorKnown = resultOk(ancestorLog);
  const incomingBlobs = incomingKnown ? collectPostImageBlobs(incomingLog.stdout) : new Map();
  const ancestorBlobs = ancestorKnown ? collectPostImageBlobs(ancestorLog.stdout) : new Map();
  const classified = [];
  for (const entry of list) {
    const untracked = entry.x === '?' && entry.y === '?';
    const row = { path: entry.path, classification: 'unique', deleted: false, untracked };
    if (REGENERABLE_PROJECT_PATHS.includes(entry.path) || halfApplied.has(entry.path)) {
      row.classification = REGENERABLE_PROJECT_PATHS.includes(entry.path) ? 'regenerable' : 'stale';
      row.deleted = entry.y === 'D' || (entry.x === 'D' && entry.y === ' ');
      classified.push(row);
      continue;
    }
    // A worktree blob alone says nothing about a different staged version.
    if (!incomingKnown || (!untracked && entry.x !== ' ' && entry.y !== ' ')
      || ![' ', 'M', '?'].includes(entry.x) || ![' ', 'M', 'D', '?'].includes(entry.y)) {
      classified.push(row);
      continue;
    }
    const working = await workingBlob(runGit, projectRoot, entry.path);
    if (!working) {
      row.deleted = entry.y === 'D';
      if (row.deleted) {
        const atTarget = await blobAt(runGit, projectRoot, targetCommit, entry.path);
        if (atTarget == null) row.classification = 'already-upstream';
      }
      classified.push(row);
      continue;
    }
    const incoming = incomingBlobs.get(entry.path) || new Set();
    const atTarget = await blobAt(runGit, projectRoot, targetCommit, entry.path);
    if (incoming.has(working) || atTarget === working) {
      row.classification = 'already-upstream';
    } else if (ancestorKnown) {
      const ancestors = ancestorBlobs.get(entry.path) || new Set();
      const atHead = await blobAt(runGit, projectRoot, expectedCommit, entry.path);
      if (ancestors.has(working) || atHead === working) row.classification = 'stale';
    }
    classified.push(row);
  }
  return classified;
}

async function classifyOrUnique(options) {
  try {
    return await classifyCanonicalDirtyPaths(options);
  } catch {
    return (options.entries || []).map(dirtyEntry).filter(entry => entry.path).map(entry => ({
      path: entry.path,
      classification: 'unique',
      deleted: entry.x === 'D' || entry.y === 'D',
      untracked: entry.x === '?' && entry.y === '?',
    }));
  }
}

export function formatCanonicalDirtyBehindDiagnosis({ project, blockingPaths, published = false } = {}) {
  const entries = Array.isArray(blockingPaths) ? blockingPaths : [];
  const shown = entries.slice(0, 100);
  const named = shown.map(entry => `${entry.path} (${entry.classification || 'unique'})`);
  const unique = entries.filter(entry => entry.classification === 'unique');
  const name = project || 'The project';
  const lead = published
    ? `${name} was published, but its registered checkout did not advance: it is dirty and behind.`
    : `${name} canonical checkout is dirty and behind its upstream, so it cannot fast-forward.`;
  const extra = entries.length > shown.length ? ` and ${entries.length - shown.length} more` : '';
  const paths = named.length ? ` Blocking paths: ${named.join(', ')}${extra}.` : ' Blocking paths were not recorded.';
  const uniqueShown = unique.slice(0, 100).map(entry => entry.path).join(', ');
  const uniqueNote = unique.length
    ? ` ${unique.length === 1 ? 'This path is' : 'These paths are'} unique unshipped work and will be parked, not discarded: ${uniqueShown}.`
    : '';
  return `${lead}${paths}${uniqueNote}`;
}

export function canonicalDirtyBehindAlarm({
  project,
  projectRoot,
  branch = null,
  upstream = null,
  previousTip = null,
  publishedTip = null,
  blockingPaths = [],
  published = false,
} = {}) {
  const entries = Array.isArray(blockingPaths) ? blockingPaths : [];
  return {
    conditionId: 'canonical-checkout-behind',
    instanceKey: canonicalCheckoutInstanceKey(project, projectRoot),
    project: project || null,
    entity: `${project || 'project'} canonical checkout (${branch || 'default branch'})`,
    diagnosis: formatCanonicalDirtyBehindDiagnosis({ project, blockingPaths: entries, published }),
    clearDiagnosis: `Cleared: ${project || 'project'} registered checkout reached its published tip.`,
    metadata: {
      branch: branch || null,
      upstream: upstream || null,
      previousTip: previousTip || null,
      publishedTip: publishedTip || null,
      preservationReason: 'dirty-behind',
      blockingPaths: entries,
      hasUniqueWork: entries.some(entry => entry.classification === 'unique'),
      dirtyPaths: entries.map(entry => entry.path),
    },
  };
}

function pathsWithoutIncomingOverlap(entries, incomingPaths) {
  if (!Array.isArray(incomingPaths)) return [];
  const incoming = incomingPaths.map(path => path.toLowerCase());
  return entries.filter(({ path, origPath }) => [path, origPath].filter(Boolean).every(candidate => {
    const own = candidate.toLowerCase().replace(/\/$/, '');
    return !incoming.some(other => other === own || other.startsWith(`${own}/`) || own.startsWith(`${other}/`));
  }));
}

function dirtWithoutIncomingOverlap(status, incomingPaths) {
  if (!status || !status.entries.length || status.operationState.length) return false;
  if (status.categories.some(category => category !== 'untracked' && category !== 'unstaged')) return false;
  return pathsWithoutIncomingOverlap(status.entries, incomingPaths).length === status.entries.length;
}

function configuredWorkspaceBranch(project, explicit) {
  return branchName(explicit
    || project?.settings?.worktree?.workspaceBranch
    || project?.worktree?.workspaceBranch);
}

function configuredCanonicalBranch(project, explicitRef) {
  return branchName(explicitRef
    || project?.gitPublish?.branch
    || project?.settings?.worktree?.canonicalBranch
    || project?.canonicalBranch);
}

export function validateWorkspaceLifecycleConfig(project = {}, { canonicalRef = null, workspaceBranch = null } = {}) {
  const canonicalBranch = configuredCanonicalBranch(project, canonicalRef);
  const workspace = configuredWorkspaceBranch(project, workspaceBranch);
  if (!workspace) return { configured: false, canonicalBranch, canonicalRef: branchRef(canonicalBranch), workspaceBranch: null, workspaceRef: null };
  if (!canonicalBranch || !isValidLocalBranchName(canonicalBranch)) {
    throw new Error('settings.worktree.workspaceBranch requires a valid configured gitPublish.branch canonical branch.');
  }
  if (!isValidLocalBranchName(workspace)) {
    throw new Error(`settings.worktree.workspaceBranch '${workspace}' is not a valid local branch.`);
  }
  if (workspace === canonicalBranch) {
    throw new Error('settings.worktree.workspaceBranch must be distinct from gitPublish.branch.');
  }
  return {
    configured: true,
    canonicalBranch,
    canonicalRef: branchRef(canonicalBranch),
    workspaceBranch: workspace,
    workspaceRef: branchRef(workspace),
  };
}

async function resolveOperationState(projectRoot, runGit) {
  const found = [];
  for (const name of OPERATION_PATHS) {
    const pathResult = await git(runGit, projectRoot, ['rev-parse', '--git-path', name], { timeout: 10_000 });
    if (!resultOk(pathResult)) return { ok: false, found, error: resultError(pathResult) };
    const path = String(pathResult.stdout || '').trim();
    if (path && existsSync(resolve(projectRoot, path))) found.push(name);
  }
  return { ok: true, found };
}

async function observeWorkspace({ projectRoot, runGit, canonicalRef, workspaceRef, noRenames = false }) {
  const [headResult, workspaceTipResult, canonicalTipResult, statusResult, unstagedSummary, stagedSummary, operationResult] = await Promise.all([
    git(runGit, projectRoot, ['symbolic-ref', '-q', 'HEAD'], { timeout: 10_000 }),
    git(runGit, projectRoot, ['rev-parse', '--verify', `${workspaceRef}^{commit}`], { timeout: 10_000 }),
    git(runGit, projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], { timeout: 10_000 }),
    git(runGit, projectRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none', ...(noRenames ? ['--no-renames'] : [])], { timeout: 30_000, retainFullOutput: true }),
    git(runGit, projectRoot, ['diff', '--summary', '--no-ext-diff'], { timeout: 20_000, retainFullOutput: true }),
    git(runGit, projectRoot, ['diff', '--cached', '--summary', '--no-ext-diff'], { timeout: 20_000, retainFullOutput: true }),
    resolveOperationState(projectRoot, runGit),
  ]);
  const headRef = resultOk(headResult) ? String(headResult.stdout || '').trim() : null;
  const workspaceTip = resultOk(workspaceTipResult) ? String(workspaceTipResult.stdout || '').trim().toLowerCase() : null;
  const canonicalTip = resultOk(canonicalTipResult) ? String(canonicalTipResult.stdout || '').trim().toLowerCase() : null;
  const summariesOk = resultOk(unstagedSummary) && resultOk(stagedSummary);
  const summaries = `${unstagedSummary.stdout || ''}\n${stagedSummary.stdout || ''}`;
  const modeChanged = /mode change|create mode|delete mode/i.test(summaries);
  const status = resultOk(statusResult) && summariesOk && operationResult.ok
    ? dirtFromStatus(statusResult.stdout, operationResult.found, modeChanged, /mode change/i.test(summaries))
    : null;
  const errors = [
    !resultOk(headResult) ? `symbolic HEAD: ${resultError(headResult)}` : null,
    !workspaceTip ? `workspace tip: ${resultError(workspaceTipResult)}` : null,
    !canonicalTip ? `canonical tip: ${resultError(canonicalTipResult)}` : null,
    !resultOk(statusResult) ? `status: ${resultError(statusResult)}` : null,
    !summariesOk ? `mode status: ${resultError(!resultOk(unstagedSummary) ? unstagedSummary : stagedSummary)}` : null,
    !operationResult.ok ? `operation state: ${operationResult.error}` : null,
  ].filter(Boolean);
  return { headRef, workspaceTip, canonicalTip, status, errors };
}

async function refRelationship({ projectRoot, runGit, leftRef, rightRef }) {
  const countsResult = await git(runGit, projectRoot, [
    'rev-list', '--left-right', '--count', `${leftRef}...${rightRef}`,
  ], { timeout: 20_000 });
  if (!resultOk(countsResult)) return { relationship: 'unknown', ahead: null, behind: null, error: resultError(countsResult) };
  const [ahead, behind] = String(countsResult.stdout || '').trim().split(/\s+/).map(Number);
  if (!Number.isInteger(ahead) || !Number.isInteger(behind)) {
    return { relationship: 'unknown', ahead: null, behind: null, error: 'unreadable ancestry counts' };
  }
  const relationship = ahead === 0 && behind === 0 ? 'equal'
    : ahead === 0 ? 'behind'
      : behind === 0 ? 'ahead'
        : 'diverged';
  return { relationship, ahead, behind, error: null };
}

async function relationshipFor({ projectRoot, runGit, workspaceRef, canonicalRef }) {
  return refRelationship({ projectRoot, runGit, leftRef: workspaceRef, rightRef: canonicalRef });
}

// ── Dev-launch stale-tree observation (#7039) ───────────────────────────────
// Reused by the dev-launch guard (src/dev-launch-stale-tree.js) so a second
// git-status parser never gets written. This composes the SAME `git`,
// `parsePorcelainV1Z`/`dirtFromStatus`, and ancestry-counting helpers the
// workspace/canonical reconciler above uses, just pointed at HEAD vs an
// arbitrary remote-tracking ref instead of a configured workspace/canonical
// branch pair.
export async function observeCanonicalCheckoutAgainstRemote({
  projectRoot,
  remoteRef = 'refs/remotes/origin/master',
  runGit = runGitInWorker,
} = {}) {
  if (!projectRoot) throw new Error('observeCanonicalCheckoutAgainstRemote: projectRoot required');
  const [headResult, statusResult, remoteTipResult] = await Promise.all([
    git(runGit, projectRoot, ['symbolic-ref', '-q', 'HEAD'], { timeout: 10_000 }),
    git(runGit, projectRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], { timeout: 30_000, retainFullOutput: true }),
    git(runGit, projectRoot, ['rev-parse', '--verify', `${remoteRef}^{commit}`], { timeout: 10_000 }),
  ]);
  const headRef = resultOk(headResult) ? String(headResult.stdout || '').trim() : null;
  const remoteTip = resultOk(remoteTipResult) ? String(remoteTipResult.stdout || '').trim().toLowerCase() : null;
  const dirty = resultOk(statusResult) ? dirtFromStatus(statusResult.stdout, [], false) : null;
  if (!remoteTip) {
    return {
      relationship: 'unknown', ahead: null, behind: null, headRef, remoteTip: null, dirty,
      error: resultError(remoteTipResult),
    };
  }
  if (!dirty) {
    return {
      relationship: 'unknown', ahead: null, behind: null, headRef, remoteTip, dirty: null,
      error: resultError(statusResult),
    };
  }
  const relation = await refRelationship({ projectRoot, runGit, leftRef: 'HEAD', rightRef: remoteRef });
  return { ...relation, headRef, remoteTip, dirty };
}

async function uniqueWorkspaceCommits({ projectRoot, runGit, workspaceRef, canonicalRef }) {
  const result = await git(runGit, projectRoot, [
    'log', '--format=%H%x00%s%x00', `${canonicalRef}..${workspaceRef}`, '--',
  ], { timeout: 20_000, retainFullOutput: true });
  if (!resultOk(result)) return [];
  const fields = String(result.stdout || '').split('\0');
  const commits = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const hash = fields[index].trim().toLowerCase();
    if (HASH_RE.test(hash)) commits.push({ hash, subject: fields[index + 1].replace(/\r?\n$/, '') });
  }
  return commits;
}

function preservationReasonFor({ observation, config, relationship, dirty }) {
  if (observation.errors.length) return 'workspace-unreadable';
  if (observation.headRef !== config.workspaceRef) return observation.headRef ? 'unexpected-workspace-branch' : 'detached-workspace';
  if (relationship === 'ahead') return 'local-commits-unpublished';
  if (relationship === 'diverged') return 'workspace-diverged';
  if (relationship === 'behind' && !dirty.clean) return 'dirty-behind';
  if (relationship === 'unknown') return 'relationship-unreadable';
  return null;
}

function lifecycleSnapshot({ projectRoot, project, config, observation, relation, uniqueCommits, action, preservationReason, retryable = false, error = null }) {
  const dirt = observation.status || { paths: [], categories: [], operationState: [], clean: false };
  return {
    project: typeof project === 'string' ? project : project?.slug || null,
    registeredPath: projectRoot,
    canonicalBranch: config.canonicalBranch,
    canonicalRef: config.canonicalRef,
    canonicalTip: observation.canonicalTip,
    workspaceBranch: config.workspaceBranch,
    workspaceRef: config.workspaceRef,
    workspaceTip: observation.workspaceTip,
    observedHead: observation.headRef,
    relationship: relation.relationship,
    aheadCount: relation.ahead,
    behindCount: relation.behind,
    dirtyPaths: dirt.paths,
    dirtCategories: dirt.categories,
    operationState: dirt.operationState,
    uniqueWorkspaceCommits: uniqueCommits,
    lastReconciliationAction: action,
    lastReconciledAt: new Date().toISOString(),
    preservationReason,
    retryable,
    error,
    copy: {
      heading: 'Project workspace',
      description: "This folder is for local edits. Orbit publishes finished runs to the project's main branch separately.",
      localCommits: "Local edits haven't been published",
      preserved: 'Your local edits were left untouched',
      preservedDescription: "Orbit updated the project's main branch without changing this workspace.",
    },
  };
}

function persistLifecycle(projectRoot, snapshot, log) {
  lifecycleByRoot.set(rootKey(projectRoot), snapshot);
  const relation = snapshot.relationship || 'unknown';
  log(`[workspace-lifecycle] project=${snapshot.project || 'unknown'} workspace=${snapshot.workspaceRef} canonical=${snapshot.canonicalRef} relationship=${relation} action=${snapshot.lastReconciliationAction} preservation=${snapshot.preservationReason || 'none'}`);
  return snapshot;
}

async function reconcileConfiguredWorkspaceImpl({
  projectRoot,
  project = null,
  projectConfig = null,
  canonicalRef = null,
  workspaceBranch = null,
  runGit = runGitInWorker,
  log = () => {},
  onBeforeMutation = null,
} = {}) {
  if (!projectRoot) throw new Error('reconcileCanonicalWorkspace: projectRoot required');
  const configProject = projectConfig || (project && typeof project === 'object' ? project : {});
  let config;
  try {
    config = validateWorkspaceLifecycleConfig(configProject, { canonicalRef, workspaceBranch });
  } catch (error) {
    const unresolved = {
      configured: true,
      canonicalBranch: configuredCanonicalBranch(configProject, canonicalRef) || null,
      canonicalRef: branchRef(configuredCanonicalBranch(configProject, canonicalRef)),
      workspaceBranch: configuredWorkspaceBranch(configProject, workspaceBranch) || null,
      workspaceRef: branchRef(configuredWorkspaceBranch(configProject, workspaceBranch)),
    };
    return persistLifecycle(projectRoot, lifecycleSnapshot({
      projectRoot, project, config: unresolved,
      observation: { headRef: null, workspaceTip: null, canonicalTip: null, status: null, errors: [error.message] },
      relation: { relationship: 'unknown', ahead: null, behind: null }, uniqueCommits: [],
      action: 'configuration-refused', preservationReason: 'invalid-workspace-configuration', error: error.message,
    }), log);
  }
  if (!config.configured) return null;

  const observation = await observeWorkspace({ projectRoot, runGit, ...config });
  const relation = observation.errors.length
    ? { relationship: 'unknown', ahead: null, behind: null }
    : await relationshipFor({ projectRoot, runGit, ...config });
  const uniqueCommits = ['ahead', 'diverged'].includes(relation.relationship)
    ? await uniqueWorkspaceCommits({ projectRoot, runGit, ...config })
    : [];
  const preservationReason = preservationReasonFor({ observation, config, relationship: relation.relationship, dirty: observation.status || { clean: false } });
  if (preservationReason || relation.relationship !== 'behind') {
    const retryable = preservationReason === 'dirty-behind' || relation.relationship === 'unknown';
    const action = relation.relationship === 'equal' ? 'none'
      : preservationReason === 'local-commits-unpublished' ? 'preserved-local-commits'
        : preservationReason === 'workspace-diverged' ? 'preserved-divergence'
          : preservationReason ? 'preserved-workspace' : 'none';
    return persistLifecycle(projectRoot, lifecycleSnapshot({
      projectRoot, project, config, observation, relation, uniqueCommits, action, preservationReason,
      retryable, error: observation.errors[0] || relation.error || null,
    }), log);
  }

  if (typeof onBeforeMutation === 'function') await onBeforeMutation({ ...observation, ...config });
  const recheck = await observeWorkspace({ projectRoot, runGit, ...config });
  const fenceFailed = recheck.errors.length
    || recheck.headRef !== config.workspaceRef
    || recheck.workspaceTip !== observation.workspaceTip
    || recheck.canonicalTip !== observation.canonicalTip
    || !recheck.status?.clean;
  if (fenceFailed) {
    const reason = recheck.headRef !== observation.headRef ? 'head-changed-before-fast-forward'
      : recheck.workspaceTip !== observation.workspaceTip ? 'workspace-tip-changed-before-fast-forward'
        : recheck.canonicalTip !== observation.canonicalTip ? 'canonical-tip-changed-before-fast-forward'
          : !recheck.status?.clean ? 'workspace-became-dirty-before-fast-forward'
            : 'workspace-recheck-unreadable';
    return persistLifecycle(projectRoot, lifecycleSnapshot({
      projectRoot, project, config, observation: recheck,
      relation, uniqueCommits, action: 'retry-without-mutation', preservationReason: reason,
      retryable: true, error: recheck.errors[0] || null,
    }), log);
  }

  const merge = await git(runGit, projectRoot, [
    '-c', 'core.hooksPath=/dev/null', 'merge', '--ff-only', '--no-edit', observation.canonicalTip,
  ], { timeout: 60_000 });
  if (!resultOk(merge)) {
    const afterFailure = await observeWorkspace({ projectRoot, runGit, ...config });
    return persistLifecycle(projectRoot, lifecycleSnapshot({
      projectRoot, project, config, observation: afterFailure,
      relation, uniqueCommits, action: 'fast-forward-refused', preservationReason: 'fast-forward-failed',
      retryable: true, error: resultError(merge),
    }), log);
  }

  const after = await observeWorkspace({ projectRoot, runGit, ...config });
  const afterRelation = await relationshipFor({ projectRoot, runGit, ...config });
  const verified = after.headRef === config.workspaceRef
    && after.workspaceTip === observation.canonicalTip
    && after.canonicalTip === observation.canonicalTip
    && after.status?.clean
    && afterRelation.relationship === 'equal';
  return persistLifecycle(projectRoot, lifecycleSnapshot({
    projectRoot, project, config, observation: after, relation: afterRelation, uniqueCommits: [],
    action: verified ? 'fast-forwarded' : 'fast-forward-verification-failed',
    preservationReason: verified ? null : 'post-fast-forward-verification-failed',
    retryable: !verified,
  }), log);
}

async function reconcileCanonicalCheckoutImpl({
  projectRoot,
  project = null,
  projectConfig = null,
  canonicalRef = null,
  previousTip = null,
  newTip = null,
  runGit = runGitInWorker,
  log = () => {},
  onBeforeMutation = null,
  now = new Date(),
} = {}) {
  if (!projectRoot) throw new Error('reconcileCanonicalWorkspace: projectRoot required');
  const configProject = projectConfig || (project && typeof project === 'object' ? project : {});
  const canonicalBranch = configuredCanonicalBranch(configProject, canonicalRef);
  const ref = branchRef(canonicalBranch);
  const expected = String(previousTip || '').trim().toLowerCase();
  const target = String(newTip || '').trim().toLowerCase();
  const base = {
    project: typeof project === 'string' ? project : project?.slug || null,
    registeredPath: projectRoot,
    canonicalBranch,
    canonicalRef: ref,
    previousTip: expected || null,
    newTip: target || null,
    syncedPaths: [],
    skippedPaths: [],
  };
  const finish = result => {
    const salvage = result.tag ? ` salvage=${result.tag}` : '';
    log(`[canonical-checkout-sync] project=${base.project || 'unknown'} ref=${ref || 'unknown'} action=${result.lastReconciliationAction} reason=${result.preservationReason || 'none'}${salvage}`);
    return result;
  };
  if (!ref || !HASH_RE.test(expected) || !HASH_RE.test(target)) {
    return finish({ ...base, lastReconciliationAction: 'configuration-refused', preservationReason: 'invalid-sync-identity', retryable: false, error: 'Canonical checkout sync requires a valid branch, previous tip, and new tip.' });
  }

  // Keep staged renames as add/delete pairs so recovery can prove each path
  // against both the old tip and the new index.
  const observe = () => observeWorkspace({ projectRoot, runGit, canonicalRef: ref, workspaceRef: ref, noRenames: true });
  const before = await observe();
  if (before.errors.length) {
    return finish({ ...base, lastReconciliationAction: 'inspection-refused', preservationReason: 'canonical-checkout-unreadable', retryable: true, error: before.errors.join('; ') });
  }
  if (before.headRef !== ref) {
    return finish({ ...base, observedHead: before.headRef, lastReconciliationAction: 'preserved-workspace', preservationReason: before.headRef ? 'unexpected-canonical-branch' : 'detached-canonical-checkout', retryable: false, error: `Registered checkout is on ${before.headRef || 'detached HEAD'}, not ${ref}.` });
  }
  if (before.workspaceTip === target) {
    clearDirtyBehindAlarm(base.project, projectRoot);
    return finish({ ...base, observedHead: before.headRef, lastReconciliationAction: 'already-current', preservationReason: null, retryable: false, dirtyPaths: before.status.paths });
  }
  if (before.workspaceTip !== expected) {
    return finish({ ...base, observedHead: before.headRef, lastReconciliationAction: 'retry-without-mutation', preservationReason: 'canonical-tip-changed-before-fast-forward', retryable: true, error: `Canonical checkout moved from expected ${expected} to ${before.workspaceTip || 'unreadable'}.` });
  }
  const changed = await git(runGit, projectRoot, ['diff', '--name-only', '-z', expected, target, '--'], { timeout: 20_000, retainFullOutput: true });
  const incomingPaths = resultOk(changed)
    ? String(changed.stdout || '').split('\0').map(normalizePath).filter(Boolean)
    : null;
  const syncedPaths = incomingPaths || [];
  const blockedByDirt = status => !status?.clean && !dirtWithoutIncomingOverlap(status, incomingPaths);
  const inspectBlockers = async status => {
    const preserveUntracked = pathsWithoutIncomingOverlap(
      status.entries.filter(({ x, y }) => x === '?' && y === '?'), incomingPaths,
    ).map(({ path }) => path);
    const preserved = new Set(preserveUntracked);
    const entries = status.entries.filter(({ x, y, path }) => !(x === '?' && y === '?' && preserved.has(path)));
    const halfApplied = await halfAppliedStalePaths(runGit, projectRoot, expected, target, entries);
    const blockingPaths = await classifyOrUnique({
      projectRoot, expected, target, entries, runGit, halfApplied,
    });
    const canPark = incomingPaths && blockingPaths.length && !status.operationState.length
      && !blockingPaths.some(({ classification }) => classification === 'unique')
      && (!status.fileModeChanged
        || blockingPaths.every(({ path, classification }) => halfApplied.has(path) || classification === 'regenerable'));
    return { blockingPaths, canPark, preserveUntracked, halfApplied };
  };
  const refuseDirty = (blockingPaths, parkError = null) => {
    if (base.project) {
      notifyDirtyBehind('raise', canonicalDirtyBehindAlarm({
        project: base.project,
        projectRoot,
        branch: canonicalBranch,
        previousTip: expected,
        publishedTip: target,
        blockingPaths,
      }));
    }
    return finish({
      ...base,
      observedHead: before.headRef,
      lastReconciliationAction: 'blocked-dirty',
      preservationReason: 'dirty-behind',
      retryable: true,
      skippedPaths: before.status.paths,
      dirtyPaths: before.status.paths,
      blockingPaths,
      hasUniqueWork: blockingPaths.some(entry => entry.classification === 'unique'),
      tag: parkError?.tag || null,
      error: parkError?.message || `Canonical checkout is dirty and cannot fast-forward safely (${before.status.paths.join(', ')}).`,
    });
  };
  const blockers = blockedByDirt(before.status) ? await inspectBlockers(before.status) : null;
  if (blockers && !blockers.canPark) {
    // Keep the operator action's existing view of everything it would park.
    const untracked = blockers.preserveUntracked.map(path => ({
      path, classification: 'unique', deleted: false, untracked: true,
    }));
    return refuseDirty([...blockers.blockingPaths, ...untracked]);
  }

  const ancestor = await git(runGit, projectRoot, ['merge-base', '--is-ancestor', expected, target], { timeout: 15_000 });
  if (!resultOk(ancestor)) {
    return finish({ ...base, lastReconciliationAction: 'fast-forward-refused', preservationReason: 'non-fast-forward', retryable: false, error: `${target} is not a fast-forward of ${expected}.` });
  }
  if (typeof onBeforeMutation === 'function') await onBeforeMutation({ ...before, canonicalRef: ref, previousTip: expected, newTip: target });
  let parked = null;
  if (blockers) {
    try {
      parked = await parkDirtyBehindCheckout({
        projectSlug: base.project,
        cwd: projectRoot,
        runGit,
        now,
        preserveUntracked: blockers.preserveUntracked,
        beforeClear: async (entries, tag) => {
          const live = await observe();
          const current = live.status && await inspectBlockers(live.status);
          const index = await git(runGit, projectRoot, ['diff', '--cached', '--quiet', '--ignore-submodules=none', `${tag}^2`, '--']);
          if (live.errors.length || live.headRef !== ref || live.workspaceTip !== expected
            || !current?.canPark || !resultOk(index)
            || JSON.stringify(current.preserveUntracked) !== JSON.stringify(blockers.preserveUntracked)
            || JSON.stringify(current.blockingPaths.map(({ path }) => path)) !== JSON.stringify(entries.map(({ path }) => path))) {
            const error = new Error('Canonical checkout changed before its dirt could be parked safely.');
            error.tag = tag;
            error.blockingPaths = current?.blockingPaths;
            throw error;
          }
          return current.halfApplied;
        },
      });
    } catch (error) {
      return refuseDirty(error.blockingPaths || blockers.blockingPaths, error);
    }
  }
  const parkedDetails = parked ? { tag: parked.tag, parkedPaths: parked.paths } : {};
  const recheck = await observe();
  if (recheck.errors.length || recheck.headRef !== ref || recheck.workspaceTip !== expected || blockedByDirt(recheck.status)) {
    return finish({
      ...base,
      ...parkedDetails,
      observedHead: recheck.headRef,
      lastReconciliationAction: 'retry-without-mutation',
      preservationReason: blockedByDirt(recheck.status) ? 'canonical-checkout-became-dirty-before-fast-forward' : 'canonical-checkout-changed-before-fast-forward',
      retryable: true,
      skippedPaths: recheck.status?.paths || [],
      error: recheck.errors[0] || 'Canonical checkout changed before fast-forward.',
    });
  }
  const merge = await git(runGit, projectRoot, ['-c', 'core.hooksPath=/dev/null', 'merge', '--ff-only', '--no-edit', target], { timeout: 60_000 });
  if (!resultOk(merge)) {
    return finish({ ...base, ...parkedDetails, lastReconciliationAction: 'fast-forward-refused', preservationReason: 'fast-forward-failed', retryable: true, error: resultError(merge), skippedPaths: syncedPaths });
  }
  const after = await observe();
  const verified = !after.errors.length && after.headRef === ref && after.workspaceTip === target;
  if (verified && parked?.tag) {
    try {
      const rules = ensureProjectRuleFiles(null, projectRoot, base.project);
      if (!rules.ok) log(`[canonical-checkout-sync] project=${base.project || 'unknown'} rule-file regeneration refused`);
    } catch (error) {
      log(`[canonical-checkout-sync] project=${base.project || 'unknown'} rule-file regeneration failed: ${error.message}`);
    }
  }
  if (verified) clearDirtyBehindAlarm(base.project, projectRoot);
  // Dirty paths the fast-forward left alone, so the UI can still name them.
  const leftAlone = recheck.status?.paths || [];
  return finish({
    ...base,
    ...parkedDetails,
    observedHead: after.headRef,
    lastReconciliationAction: verified ? 'fast-forwarded' : 'fast-forward-verification-failed',
    preservationReason: verified ? null : 'post-fast-forward-verification-failed',
    retryable: !verified,
    syncedPaths: verified ? syncedPaths : [],
    skippedPaths: verified ? leftAlone : syncedPaths,
    dirtyPaths: leftAlone,
    error: verified ? null : after.errors[0] || 'Canonical checkout did not reach the published tip.',
  });
}

export function reconcileCanonicalWorkspace(options = {}) {
  const key = rootKey(options.projectRoot);
  const previous = syncTailByRoot.get(key) || Promise.resolve();
  const projectConfig = options.projectConfig || (options.project && typeof options.project === 'object' ? options.project : {});
  const workspace = configuredWorkspaceBranch(projectConfig, options.workspaceBranch);
  const current = previous.catch(() => {}).then(() => workspace
    ? reconcileConfiguredWorkspaceImpl({ ...options, projectConfig, workspaceBranch: workspace })
    : options.previousTip && options.newTip
      ? reconcileCanonicalCheckoutImpl({ ...options, projectConfig })
      : detectCanonicalWorktreeDrift(options));
  syncTailByRoot.set(key, current);
  return current.finally(() => {
    if (syncTailByRoot.get(key) === current) syncTailByRoot.delete(key);
  });
}

// #7848 — restoring parked work writes into the same checkout a sync
// fast-forwards. It must not start while a sync is in flight, and a sync that
// starts during a restore must wait behind it on the same per-root tail.
export function isCanonicalWorkspaceSyncActive(projectRoot) {
  return syncTailByRoot.has(rootKey(projectRoot));
}

export function runSerializedWithCanonicalWorkspace(projectRoot, operation) {
  const key = rootKey(projectRoot);
  const previous = syncTailByRoot.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(() => operation());
  syncTailByRoot.set(key, current);
  return current.finally(() => {
    if (syncTailByRoot.get(key) === current) syncTailByRoot.delete(key);
  });
}

export function getWorkspaceLifecycleSnapshots() {
  return [...lifecycleByRoot.values()].map(snapshot => structuredClone(snapshot));
}

export function clearWorkspaceLifecycleSnapshotsForTests() {
  lifecycleByRoot.clear();
}

export function getCanonicalWorktreeDrifts() {
  const legacy = [...driftByRoot.values()]
    .filter(snapshot => snapshot.files > 0)
    .map(snapshot => ({ ...snapshot, paths: [...snapshot.paths] }));
  return legacy.sort((left, right) => String(left.project || left.projectRoot).localeCompare(String(right.project || right.projectRoot)));
}

export function clearCanonicalWorktreeDriftsForTests() {
  driftByRoot.clear();
  lifecycleByRoot.clear();
}

export async function detectCanonicalWorktreeDrift({ projectRoot, project = null, log = () => {}, runGit = runGitInWorker } = {}) {
  if (!projectRoot) throw new Error('detectCanonicalWorktreeDrift: projectRoot required');
  const [headResult, statusResult] = await Promise.all([
    git(runGit, projectRoot, ['rev-parse', '--verify', 'HEAD^{commit}'], { timeout: 10_000 }),
    git(runGit, projectRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], { timeout: 30_000, retainFullOutput: true }),
  ]);
  const head = resultOk(headResult) ? String(headResult.stdout || '').trim().toLowerCase() : 'unknown';
  const paths = resultOk(statusResult)
    ? filterOrbitManagedPaths(parsePorcelainV1Z(statusResult.stdout).map(entry => entry.path))
    : [];
  // `files` is the signal; the full list is noise once a project is badly dirty.
  // This snapshot is persisted into prompt-row metadata and re-parsed on every
  // queue/projection read, so an unbounded array here becomes megabytes of heap
  // per read. Keep a bounded sample and the true count.
  const sample = paths.slice(0, DRIFT_PATH_SAMPLE_LIMIT);
  const snapshot = {
    project: typeof project === 'string' ? project : project?.slug || null,
    projectRoot,
    files: paths.length,
    paths: sample,
    pathsTruncated: paths.length > sample.length ? paths.length - sample.length : 0,
    head,
    inspectionError: resultOk(statusResult) ? null : resultError(statusResult),
  };
  driftByRoot.set(rootKey(projectRoot), snapshot);
  log(`[integration] canonical-worktree-drift files=${snapshot.files} head=${snapshot.head}`);
  if (snapshot.paths.length) {
    const suffix = snapshot.pathsTruncated ? ` …(+${snapshot.pathsTruncated} more)` : '';
    log(`[integration] canonical-worktree-drift paths=${snapshot.paths.join(',')}${suffix}`);
  }
  if (snapshot.inspectionError) log(`[integration] canonical-worktree-drift inspection-error=${snapshot.inspectionError}`);
  return snapshot;
}
