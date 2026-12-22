// Reconcile preserved run/salvage branches against a project's canonical branch.
// Reporting is read-only. Landing is deliberately branch-scoped, refuses any
// overlap/conflict, creates a --no-ff merge in a detached worktree, and advances
// only the canonical ref with an expected-old-value CAS. Evidence branches are
// never deleted or rewritten.

import { runTrailerArgs } from './orbit-run-trailer.js';
import { execFileSync, spawnSync } from './instrumented-child-process.js';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { COMPACT_INDEX_HEADER, isCompactFormat, readCompletionLog } from './completion-log.js';
import { protectedWrite } from './protected-write.js';
import { publishCanonicalCommit } from './canonical-ref-publisher.js';
import { notifySalvageRefChanged } from './salvage-ref-events.js';
import { assertParkedWorkRetirable, parkedWorkRetention } from './parked-work.js';
import { removeOwnedWorktree } from './worktree-removal-authority.js';
import { readStoredRunIntegrationRows } from './run-truth.js';
import { PUBLICATION_SHADOW_EVENTS } from './publication-shadow.js';
import { observeDeadOwnerRecovery } from './publication-shadow-adapters.js';

const HASH_RE = /^[a-f0-9]{40,64}$/i;
const TERMINAL_VERDICTS = new Set(['shipped', 'integrated_not_published', 'partial', 'failed', 'unchanged', 'cancelled', 'superseded']);
let gitSpawnCounter = null;
let gitOperationObserver = null;
let gitOperationSequence = 0;

export function withRunBranchGitOperationObserver(observer, operation) {
  const previous = gitOperationObserver;
  gitOperationObserver = typeof observer === 'function' ? observer : null;
  try {
    return operation();
  } finally {
    gitOperationObserver = previous;
  }
}

function observeGitOperation(event) {
  try { gitOperationObserver?.(event); } catch { /* diagnostics must never change Git behavior */ }
}

function git(root, args, { allowFailure = false, cwd = root } = {}) {
  if (gitSpawnCounter) gitSpawnCounter.count += 1;
  const sequence = ++gitOperationSequence;
  const startedAtMs = Date.now();
  observeGitOperation({ event: 'git-start', sequence, atMs: startedAtMs, cwd, args });
  try {
    const output = String(execFileSync('git', args, {
      cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }) || '').trim();
    observeGitOperation({ event: 'git-end', sequence, atMs: Date.now(), durationMs: Date.now() - startedAtMs, status: 0 });
    return output;
  } catch (error) {
    observeGitOperation({
      event: 'git-end', sequence, atMs: Date.now(), durationMs: Date.now() - startedAtMs,
      status: Number.isInteger(error?.status) ? error.status : -1,
    });
    if (allowFailure) return null;
    const detail = String(error?.stderr || error?.stdout || error?.message || '').trim();
    throw new Error(`git ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`);
  }
}

function runGitResult(cwd, args, options = {}) {
  if (gitSpawnCounter) gitSpawnCounter.count += 1;
  const sequence = ++gitOperationSequence;
  const startedAtMs = Date.now();
  observeGitOperation({ event: 'git-start', sequence, atMs: startedAtMs, cwd, args });
  const result = spawnSync('git', args, {
    cwd,
    input: options.input,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeout,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...(options.env || {}), GIT_TERMINAL_PROMPT: '0' },
  });
  observeGitOperation({
    event: 'git-end', sequence, atMs: Date.now(), durationMs: Date.now() - startedAtMs,
    status: Number.isInteger(result.status) ? result.status : -1,
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || result.error?.message || ''),
  };
}

function lines(value) {
  return String(value || '').split(/\r?\n/).map(item => item.trim()).filter(Boolean);
}

function patchEquivalentToCanonical(projectRoot, canonicalRef, candidateRef) {
  const cherry = git(projectRoot, ['cherry', canonicalRef, candidateRef], { allowFailure: true });
  return cherry !== null && lines(cherry).every(line => line.startsWith('- '));
}

function stablePatchIdentity(projectRoot, commit) {
  const patch = git(projectRoot, ['show', '--pretty=format:', '--binary', commit], { allowFailure: true });
  if (patch == null) return null;
  const result = runGitResult(projectRoot, ['patch-id', '--stable'], { input: patch });
  const identity = String(result.stdout || '').trim().split(/\s+/)[0] || null;
  return result.ok && HASH_RE.test(identity || '') ? identity.toLowerCase() : null;
}

function salvageMetadata(projectRoot, canonical, ref, tip) {
  const baseCommit = git(projectRoot, ['rev-parse', '--verify', `${ref}^1^{commit}`], { allowFailure: true })
    || git(projectRoot, ['merge-base', canonical.tip, tip], { allowFailure: true });
  const thirdParent = git(projectRoot, ['rev-parse', '--verify', `${ref}^3^{commit}`], { allowFailure: true });
  const stashLike = Boolean(thirdParent);
  const createdAt = git(projectRoot, ['show', '-s', '--format=%cI', tip], { allowFailure: true }) || null;
  const createdMs = Date.parse(createdAt || '');
  const reachable = patchEquivalentToCanonical(projectRoot, canonical.tip, ref);
  const commitCount = Number.parseInt(git(projectRoot, ['rev-list', '--count', `${canonical.tip}..${tip}`], { allowFailure: true }) || '0', 10) || 0;
  const paths = stashLike
    ? lines(git(projectRoot, ['stash', 'show', '--name-only', '--include-untracked', ref], { allowFailure: true }))
    : baseCommit
      ? lines(git(projectRoot, ['diff', '--name-only', baseCommit, tip, '--'], { allowFailure: true }))
    : [];
  return {
    ref,
    name: ref.replace(/^refs\/salvage\//, ''),
    tip,
    baseCommit: baseCommit || null,
    canonicalTip: canonical.tip,
    staleBase: Boolean(baseCommit && baseCommit !== canonical.tip),
    reachable,
    createdAt,
    ageMs: Number.isFinite(createdMs) ? Math.max(0, Date.now() - createdMs) : null,
    paths,
    fileCount: paths.length,
    stashLike,
    commitCount,
  };
}

function configuredBranch(project) {
  return String(project?.settings?.worktree?.canonicalBranch
    || project?.worktree?.canonicalBranch
    || project?.canonicalBranch
    || project?.canonical_branch
    || project?.defaultBranch
    || project?.default_branch
    || '').trim().replace(/^refs\/heads\//, '');
}

export function resolveCanonicalBranch(projectRoot, project = {}) {
  const workspaceBranch = String(project?.settings?.worktree?.workspaceBranch || '').trim().replace(/^refs\/heads\//, '');
  const candidates = [configuredBranch(project)];
  const remoteHead = git(projectRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { allowFailure: true });
  if (remoteHead) candidates.push(remoteHead.replace(/^origin\//, ''));
  const current = git(projectRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFailure: true });
  if (current && current !== workspaceBranch && !/^(?:run|salvage)\//.test(current)) candidates.push(current);
  candidates.push('main', 'master');
  for (const branch of [...new Set(candidates.filter(value => value && value !== workspaceBranch))]) {
    const tip = git(projectRoot, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], { allowFailure: true });
    if (HASH_RE.test(tip || '')) return { branch, ref: `refs/heads/${branch}`, tip: tip.toLowerCase() };
  }
  throw new Error('No local canonical/default branch could be resolved. Configure canonicalBranch explicitly.');
}

function tableExists(db, name) {
  if (!db?.prepare) return false;
  try { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name); }
  catch { return false; }
}

function loadIdentities(db, projectSlug) {
  if (!db?.prepare || !tableExists(db, 'prompts')) return { rows: [], transactions: [] };
  let rows = [];
  let transactions = [];
  try { rows = db.prepare('SELECT * FROM prompts WHERE project = ? ORDER BY id DESC').all(projectSlug); } catch { rows = []; }
  // Attribution-only: branch ownership hints identify a queue row; stored transaction state never gates reconciliation.
  try { transactions = readStoredRunIntegrationRows(db, 'project-identities', { project: projectSlug }); } catch { transactions = []; }
  return { rows, transactions };
}

/**
 * #7185 - identity resolution is the only reason these functions need a live
 * SQLite handle. Accepting already-read rows lets the whole repository scan run
 * inside the Git executor worker while database authority stays on the thread
 * that owns the connection.
 */
function resolveIdentities(db, projectSlug, identities) {
  if (identities && Array.isArray(identities.rows)) {
    return {
      rows: identities.rows,
      transactions: Array.isArray(identities.transactions) ? identities.transactions : [],
    };
  }
  return loadIdentities(db, projectSlug);
}

function normalizedVerdict(row) {
  const explicit = String(row?.verdict || '').trim().toLowerCase();
  if (explicit) return explicit;
  try {
    const state = String(JSON.parse(row?.terminal_reason || '{}')?.state || '').trim().toLowerCase();
    if (state) return state;
  } catch { /* malformed legacy evidence */ }
  const status = String(row?.status || '').trim().toLowerCase();
  return status === 'completed' ? 'shipped' : status;
}

function rowForBranch({ branch, tip, rows, transactions }) {
  const tx = transactions.find(item => item.run_branch === branch);
  if (tx) return rows.find(row => Number(row.id) === Number(tx.queue_row_id)) || null;
  const exactHash = rows.find(row => [row.run_commit_hash, row.commit_verified_hash, row.reported_commit_hash]
    .some(hash => String(hash || '').toLowerCase() === tip));
  if (exactHash) return exactHash;
  const queueId = branch.match(/(?:^|\/)q(\d+)(?:$|[-/])/i)?.[1];
  if (queueId) return rows.find(row => Number(row.id) === Number(queueId)) || null;
  const prompt = branch.match(/(?:prompt[-_/]?|#)(\d+[a-z]*(?:~\d+)?)/i)?.[1];
  return prompt ? rows.find(row => String(row.authoritative_prompt_number || row.prompt_number || '').toLowerCase() === prompt.toLowerCase()) || null : null;
}

function promptLabelFor(branch, row) {
  const recorded = String(row?.authoritative_prompt_number || row?.prompt_number || '').trim().replace(/^#/, '');
  if (/^\d+[a-z]*(?:~\d+)?$/i.test(recorded)) return recorded.toLowerCase();
  return branch.match(/(?:^|\/)q(\d+)(?:$|[-/])/i)?.[1]
    || branch.match(/(?:prompt[-_/]?|#)(\d+[a-z]*(?:~\d+)?)/i)?.[1]
    || branch.match(/(?:^|[-_/])(\d{3,}[a-z]*(?:~\d+)?)(?:$|[-_/])/i)?.[1]
    || null;
}

export function completionPaths(project) {
  const main = String(project?.completion_log || 'COMPLETION_LOG.md').replace(/\\/g, '/');
  const dir = main.includes('/') ? main.slice(0, main.lastIndexOf('/') + 1) : '';
  return { main, archive: `${dir}COMPLETION_LOG.archive.md` };
}

export function completionEntryPresent(projectRoot, project, identity) {
  if (!identity.promptLabel && !identity.queueRowId) return false;
  const { main } = completionPaths(project);
  const content = readCompletionLog(resolve(projectRoot, main)).content;
  if (identity.queueRowId && new RegExp(`^\\*\\*Queue Row ID:\\*\\*\\s*q?${identity.queueRowId}\\s*$`, 'mi').test(content)) return true;
  return Boolean(identity.promptLabel
    && new RegExp(`(?:^##\\s+PROMPT\\s+|^\\|\\s*)#${identity.promptLabel}(?=\\s|\\|\\s)`, 'mi').test(content));
}

function mergeTreeHasConflict(projectRoot, canonicalTip, branchTip) {
  // The three-tree form is intentionally used instead of --write-tree: the
  // latter writes synthesized tree objects even for a report-only invocation.
  const base = git(projectRoot, ['merge-base', canonicalTip, branchTip]);
  const preview = git(projectRoot, ['merge-tree', base, canonicalTip, branchTip]);
  return /^(?:<{7}|>{7})/m.test(preview) || /^[+ -]*(?:<{7}|>{7})/m.test(preview);
}

// Salvage-only projection of reconcileRunBranches(), for callers that use just
// `salvageRefs`. The full reconcile spends ~8 git subprocesses *per ref* on the
// branch loop (merge-base, two name-only diffs, rev-list, and a full merge-tree)
// and /api/needs-you discarded every bit of it — 13.6-18.0s event-loop blocks on
// every dashboard poll (2026-08-08). The original for-each-ref also scanned
// refs/heads/run/ and refs/heads/salvage/, but only refs/salvage/ entries could
// ever reach salvageRefs, so narrowing the scan here is output-identical.
// Metadata costs ~5 more git calls per salvage ref, which is what remained of
// the block once the branch loop was gone (939ms for the 13 refs on `orbit`).
// The cheap for-each-ref above is itself the cache key: if no salvage ref was
// added, removed, or moved, the metadata cannot have changed either. The TTL is
// the backstop for the one input not in that key — the canonical tip, which
// feeds staleBase/reachable — so a stale entry can only ever mis-render a hint
// for a bounded window, and landing re-checks under an expected-old-value CAS.
const SALVAGE_CACHE_TTL_MS = 60_000;
const salvageRefCache = new Map();

// A linked worktree stores a `gitdir: ...` pointer in .git rather than the
// repository metadata itself. Return null when the metadata location cannot be
// determined so the normal git path retains its existing error semantics.
function gitMetadataDirectory(projectRoot) {
  const dotGit = join(projectRoot, '.git');
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
    const match = readFileSync(dotGit, 'utf8').match(/^\s*gitdir:\s*(.+?)\s*$/mi);
    if (!match) return null;
    return resolve(dirname(dotGit), match[1]);
  } catch {
    return null;
  }
}

// Return false only when the on-disk ref stores conclusively show there can be
// no salvage ref. Any unreadable or unfamiliar git layout falls through to git
// so genuine inspection failures remain visible to callers.
function mayHaveRefPrefix(projectRoot, prefix) {
  const gitDir = gitMetadataDirectory(projectRoot);
  if (!gitDir) return true;
  try {
    if (existsSync(join(gitDir, 'refs', ...prefix.split('/')))) return true;
    const packedRefs = join(gitDir, 'packed-refs');
    return existsSync(packedRefs) && readFileSync(packedRefs, 'utf8').includes(`refs/${prefix}/`);
  } catch {
    return true;
  }
}

function mayHaveSalvageRefs(projectRoot) {
  return mayHaveRefPrefix(projectRoot, 'salvage');
}

// This is deliberately filesystem-only: schedulers and every other caller can
// reject repos without preserved run work before creating a git process.
export function mayHaveRunOrSalvageRefs(projectRoot) {
  const root = resolve(String(projectRoot || ''));
  return mayHaveRefPrefix(root, 'salvage')
    || mayHaveRefPrefix(root, 'heads/run')
    || mayHaveRefPrefix(root, 'heads/salvage');
}

export function countRunBranchGitSpawns(callback) {
  const previous = gitSpawnCounter;
  const counter = { count: 0 };
  gitSpawnCounter = counter;
  try {
    return { value: callback(), gitSpawns: counter.count };
  } catch (error) {
    if (error && typeof error === 'object') error.gitSpawns = counter.count;
    throw error;
  } finally {
    gitSpawnCounter = previous;
  }
}

export function invalidateSalvageRefCache(projectRoot = null) {
  if (projectRoot) salvageRefCache.delete(resolve(String(projectRoot)));
  else salvageRefCache.clear();
}

// #7848 — the park record, when one exists, travels with every salvage-ref
// listing so Needs You never offers a delete for parked work still waiting.
function parkedWorkSummary(projectRoot, ref) {
  const retention = parkedWorkRetention(projectRoot, ref);
  if (!retention.record && !retention.protected) return null;
  return {
    state: retention.record?.state || 'unclassified',
    retirable: !retention.protected,
    reason: retention.reason,
    pendingCount: retention.record
      ? retention.record.paths.filter(entry => !entry.managed && !entry.resolution).length
      : null,
  };
}

function parkedWorkField(projectRoot, ref) {
  const parkedWork = parkedWorkSummary(projectRoot, ref);
  return parkedWork ? { parkedWork } : {};
}

export function listSalvageRefs({ projectSlug, project } = {}) {
  const projectRoot = resolve(String(project?.path || ''));
  if (!project?.path || !existsSync(projectRoot)) throw new Error(`Project '${projectSlug || '?'}' has no readable path.`);
  const cached = salvageRefCache.get(projectRoot);
  if (cached?.empty && (Date.now() - cached.at) < SALVAGE_CACHE_TTL_MS) return [];
  if (!mayHaveSalvageRefs(projectRoot)) {
    salvageRefCache.set(projectRoot, { empty: true, at: Date.now() });
    return [];
  }
  const refLines = lines(git(projectRoot, ['for-each-ref', '--format=%(refname)%09%(objectname)', 'refs/salvage/']));
  // Resolving the canonical branch costs git calls of its own, and with no
  // salvage refs the result is [] regardless of what it would have returned.
  if (!refLines.length) {
    salvageRefCache.set(projectRoot, { empty: true, at: Date.now() });
    return [];
  }

  const cacheKey = refLines.join('\n');
  if (cached && cached.key === cacheKey && (Date.now() - cached.at) < SALVAGE_CACHE_TTL_MS) return cached.value;

  const canonical = resolveCanonicalBranch(projectRoot, project);
  const salvageRefs = [];
  for (const line of refLines) {
    const [ref, rawTip] = line.split('\t');
    const tip = String(rawTip || '').toLowerCase();
    if (!ref || !HASH_RE.test(tip)) continue;
    const parkedWork = parkedWorkSummary(projectRoot, ref);
    salvageRefs.push({ ...salvageMetadata(projectRoot, canonical, ref, tip), ...(parkedWork ? { parkedWork } : {}) });
  }
  salvageRefCache.set(projectRoot, { key: cacheKey, at: Date.now(), value: salvageRefs });
  return salvageRefs;
}

// Needs You only needs enough data to identify a preserved ref and decide
// whether landing must be disabled for a stale base. Deep salvageMetadata()
// performs six or more Git calls per ref; repositories with hundreds of old
// refs turned a badge refresh into thousands of subprocesses. This projection
// is deliberately one bounded for-each-ref call. Full metadata remains on the
// explicit operator action path.
export function listSalvageRefsSummary({ projectSlug, project } = {}) {
  const projectRoot = resolve(String(project?.path || ''));
  if (!project?.path || !existsSync(projectRoot)) throw new Error(`Project '${projectSlug || '?'}' has no readable path.`);
  if (!mayHaveSalvageRefs(projectRoot)) return [];

  const configured = configuredBranch(project);
  const branchCandidates = [...new Set([configured, 'main', 'master'].filter(Boolean))];
  const patterns = ['refs/salvage/', ...branchCandidates.map(branch => `refs/heads/${branch}`)];
  const rows = lines(git(projectRoot, [
    'for-each-ref',
    '--format=%(refname)%09%(objectname)%09%(creatordate:iso-strict)%09%(parent)',
    ...patterns,
  ]));
  const parsed = rows.map(row => {
    const [ref, rawTip, createdAt = '', rawParents = ''] = row.split('\t');
    return {
      ref,
      tip: String(rawTip || '').toLowerCase(),
      createdAt: createdAt || null,
      parents: String(rawParents || '').split(/\s+/).filter(value => HASH_RE.test(value)),
    };
  });
  const canonical = branchCandidates
    .map(branch => ({ branch, entry: parsed.find(item => item.ref === `refs/heads/${branch}`) }))
    .find(candidate => HASH_RE.test(candidate.entry?.tip || '')) || null;
  const canonicalTip = canonical?.entry?.tip || null;
  return parsed
    .filter(item => item.ref?.startsWith('refs/salvage/') && HASH_RE.test(item.tip))
    .map(item => {
      const baseCommit = item.parents[0] || null;
      const createdMs = Date.parse(item.createdAt || '');
      return {
        ref: item.ref,
        name: item.ref.replace(/^refs\/salvage\//, ''),
        tip: item.tip,
        baseCommit,
        canonicalTip,
        staleBase: !canonicalTip || !baseCommit || baseCommit !== canonicalTip,
        reachable: false,
        createdAt: item.createdAt,
        ageMs: Number.isFinite(createdMs) ? Math.max(0, Date.now() - createdMs) : null,
        paths: [],
        fileCount: null,
        stashLike: item.parents.length >= 3,
        commitCount: null,
        metadataDeferred: true,
        ...parkedWorkField(projectRoot, item.ref),
      };
    });
}

export function reconcileRunBranches({ projectSlug, project, db = null, includeReachable = false, identities: injectedIdentities = null } = {}) {
  const projectRoot = resolve(String(project?.path || ''));
  if (!project?.path || !existsSync(projectRoot)) throw new Error(`Project '${projectSlug || '?'}' has no readable path.`);
  if (!includeReachable && !mayHaveRunOrSalvageRefs(projectRoot)) {
    return {
      project: projectSlug, projectRoot, canonicalBranch: null, canonicalTip: null,
      generatedAt: new Date().toISOString(), readOnly: true, branches: [], salvageRefs: [], silentLossCount: 0,
    };
  }
  const canonical = resolveCanonicalBranch(projectRoot, project);
  const refs = lines(git(projectRoot, ['for-each-ref', '--format=%(refname)%09%(objectname)',
    'refs/heads/run/', 'refs/heads/run-q', 'refs/heads/salvage/', 'refs/salvage/']));
  const identities = resolveIdentities(db, projectSlug, injectedIdentities);
  const projectionPaths = new Set(Object.values(completionPaths(project)));
  const branches = [];
  const salvageRefs = [];

  for (const line of refs) {
    const [ref, rawTip] = line.split('\t');
    const tip = String(rawTip || '').toLowerCase();
    if (!ref || !HASH_RE.test(tip)) continue;
    const salvage = ref.startsWith('refs/salvage/') ? salvageMetadata(projectRoot, canonical, ref, tip) : null;
    if (salvage) salvageRefs.push(salvage);
    const reachable = patchEquivalentToCanonical(projectRoot, canonical.tip, ref);
    if (reachable && !includeReachable) continue;
    // #6303 widened `reachable` from ancestry to patch equivalence so the pool
    // stops re-listing work whose CONTENT already sits on canonical. That is the
    // right rule for LISTING. It is not the right rule for SETTLEMENT: #6205
    // decided that content landed under a different hash is diagnosis, never
    // authority to declare the recorded commit integrated (see the comment above
    // the equivalent-content rejection in inspectVerifiedDeadOwnerRunBranch).
    // Keep both facts so each decision can use the one it means.
    const ancestorOfCanonical = git(projectRoot, ['merge-base', '--is-ancestor', tip, canonical.tip], { allowFailure: true }) !== null;
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref.slice('refs/'.length);
    const mergeBase = git(projectRoot, ['merge-base', canonical.tip, tip]);
    const baseCommit = git(projectRoot, ['rev-parse', '--verify', `${ref}^1^{commit}`], { allowFailure: true }) || mergeBase;
    const branchFiles = salvage?.stashLike
      ? salvage.paths
      : lines(git(projectRoot, ['diff', '--name-only', `${mergeBase}..${tip}`]));
    const canonicalFiles = new Set(lines(git(projectRoot, ['diff', '--name-only', `${mergeBase}..${canonical.tip}`])));
    const overlapFiles = branchFiles.filter(path => canonicalFiles.has(path) && !projectionPaths.has(path));
    const ignoredProjectionOverlap = branchFiles.filter(path => canonicalFiles.has(path) && projectionPaths.has(path));
    const row = rowForBranch({ branch, tip, ...identities });
    const verdict = normalizedVerdict(row);
    const terminalVerdict = TERMINAL_VERDICTS.has(verdict);
    const claimsShipped = verdict === 'shipped';
    const identity = {
      queueRowId: row?.id ? Number(row.id) : null,
      promptLabel: promptLabelFor(branch, row),
    };
    const conflict = reachable ? false : mergeTreeHasConflict(projectRoot, canonical.tip, tip);
    const missingCompletionLog = !completionEntryPresent(projectRoot, project, identity);
    branches.push({
      project: projectSlug, branch, ref, tip, canonicalBranch: canonical.branch, canonicalTip: canonical.tip,
      baseCommit,
      reachable,
      ancestorOfCanonical,
      stashLike: Boolean(salvage?.stashLike),
      commitCount: Number(git(projectRoot, ['rev-list', '--count', `${canonical.tip}..${tip}`])) || 0,
      fileCount: branchFiles.length, files: branchFiles, overlapFiles, ignoredProjectionOverlap,
      conflict, queueRowId: identity.queueRowId, promptNumber: identity.promptLabel,
      queueStatus: row?.status || null, verdict: verdict || null, terminalVerdict, claimsShipped,
      missingCompletionLog,
      silentLossSignature: claimsShipped,
      landable: !reachable && !conflict && overlapFiles.length === 0 && (!missingCompletionLog || !!identity.promptLabel),
    });
  }
  return {
    project: projectSlug, projectRoot, canonicalBranch: canonical.branch, canonicalTip: canonical.tip,
    generatedAt: new Date().toISOString(), readOnly: true, branches, salvageRefs,
    silentLossCount: branches.filter(branch => branch.silentLossSignature).length,
  };
}

function descriptionFor(row, branch) {
  const first = String(row?.content || '').split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
  return first.replace(/^\[[^\]]+\]\s*Prompt\s*#\S+\s*[—-]\s*/i, '').slice(0, 180)
    || `Reconciled unreachable work from ${branch}`;
}

function addCompletionEntry(worktree, project, item, row) {
  if (!item.missingCompletionLog) return false;
  const label = item.promptNumber || String(item.queueRowId || '').trim();
  if (!/^\d+[a-z]*(?:~\d+)?$/i.test(label)) {
    if (item.ref?.startsWith('refs/salvage/')) return false;
    throw new Error(`Cannot derive a completion-log identity from branch '${item.branch}'.`);
  }
  const { main, archive } = completionPaths(project);
  const mainPath = resolve(worktree, main);
  const archivePath = resolve(worktree, archive);
  mkdirSync(resolve(mainPath, '..'), { recursive: true });
  mkdirSync(resolve(archivePath, '..'), { recursive: true });
  const description = descriptionFor(row, item.branch);
  const date = new Date().toISOString().slice(0, 10);
  const status = item.claimsShipped ? '✅ Shipped' : '⚠️ Recovered';
  const full = `## PROMPT #${label} — ${description}\n**Status:** ${status}\n**Queue Row ID:** ${item.queueRowId ? `q${item.queueRowId}` : 'unknown'}\n**Commit:** ${item.tip}\n**Date:** ${date}\n**Notes:** Reconciled from preserved branch \`${item.branch}\`; identity derived from ${row ? 'the recorded run row' : 'the branch name'}.\n\n`;
  // Explicit single-family mutation: reconciliation rewrites the checked-out projection files.
  const projection = readCompletionLog(mainPath, { scope: 'family', includeRotated: false });
  const currentMain = projection.sources[0]?.active.content || '';
  if (!currentMain || isCompactFormat(currentMain)) {
    const header = currentMain || COMPACT_INDEX_HEADER;
    const compactRow = `| #${label} | ${status} | ${description.replace(/\|/g, '\\|')} | ${item.tip} | ${date} |\n`;
    const firstRow = header.search(/^\|\s*#/m);
    protectedWrite({
      path: mainPath,
      content: firstRow >= 0 ? `${header.slice(0, firstRow)}${compactRow}${header.slice(firstRow)}` : `${header.replace(/\s*$/, '\n\n')}${compactRow}`,
      classification: 'completion_log',
      override: { reason: `reconcile completion index #${label}` },
    });
  } else {
    protectedWrite({
      path: mainPath,
      content: `${full}${currentMain}`,
      classification: 'completion_log',
      override: { reason: `reconcile completion entry #${label}` },
    });
  }
  const currentArchive = projection.sources[0]?.archive.content || '';
  protectedWrite({
    path: archivePath,
    content: `${full}${currentArchive}`,
    classification: 'completion_log',
    override: { reason: `reconcile completion archive #${label}` },
  });
  return true;
}

export function landRunBranch({
  projectSlug,
  project,
  db = null,
  branch,
  expectedTip = null,
  writeCompletionLog = true,
  inspection = null,
  identities: injectedIdentities = null,
} = {}) {
  const preverified = inspection?.ok === true
    && inspection?.alreadyLanded !== true
    && inspection?.report
    && inspection?.item
    && (inspection.branch === branch || inspection.item.ref === branch);
  const report = preverified ? inspection.report : reconcileRunBranches({ projectSlug, project, db, identities: injectedIdentities });
  const item = preverified
    ? inspection.item
    : report.branches.find(candidate => candidate.branch === branch || candidate.ref === branch);
  if (!item) throw new Error(`Branch '${branch}' is not an unreachable run/salvage branch.`);
  const normalizedExpectedTip = String(expectedTip || '').trim().toLowerCase();
  // A preverified recovery avoids a second whole-repository scan, but it does
  // not trust the old ref value. Re-read that one exact ref; canonical movement
  // remains guarded by publishCanonicalCommit's expected-old-value CAS below.
  const currentItemTip = preverified
    ? git(report.projectRoot, ['rev-parse', '--verify', `${item.ref}^{commit}`], { allowFailure: true })
    : item.tip;
  if ((normalizedExpectedTip && currentItemTip !== normalizedExpectedTip) || currentItemTip !== item.tip) {
    const error = new Error(`Refusing to land '${item.branch}': branch tip changed from expected ${(normalizedExpectedTip || item.tip).slice(0, 12)} to ${String(currentItemTip || 'missing').slice(0, 12)}.`);
    error.code = 'RUN_BRANCH_TIP_CHANGED';
    throw error;
  }
  if (item.ref.startsWith('refs/salvage/') && item.baseCommit !== report.canonicalTip) {
    const error = new Error(`Refusing to land '${item.ref}': stale base ${String(item.baseCommit).slice(0, 12)} does not match current ${report.canonicalBranch} ${report.canonicalTip.slice(0, 12)}. Inspect and re-park it against the current base first.`);
    error.code = 'STALE_BASE';
    throw error;
  }
  if (item.overlapFiles.length && !(preverified && !item.stashLike && !item.conflict
      && inspection.implementationCommit === currentItemTip && /^refs\/heads\/run\//.test(item.ref))) {
    throw new Error(`Refusing to land '${item.branch}': file overlap (${item.overlapFiles.join(', ')}).`);
  }
  if (item.conflict) throw new Error(`Refusing to land '${item.branch}': merge conflict detected.`);
  const root = report.projectRoot;
  const tempRoot = join(root, '.orbit', 'tmp');
  mkdirSync(tempRoot, { recursive: true });
  const temp = join(tempRoot, `reconcile-${process.pid}-${Date.now()}-${basename(item.branch).replace(/[^a-z0-9.-]/gi, '-')}`);
  let added = false;
  try {
    git(root, ['worktree', 'add', '--detach', temp, report.canonicalTip]);
    added = true;
    if (item.stashLike) {
      git(root, ['-c', 'core.hooksPath=/dev/null', 'stash', 'apply', '--index', item.ref], { cwd: temp });
      git(root, ['add', '-A', '--'], { cwd: temp });
    } else {
      git(root, ['-c', 'core.hooksPath=/dev/null', 'merge', '--no-ff', '--no-commit', item.tip], { cwd: temp });
    }
    const identities = resolveIdentities(db, projectSlug, injectedIdentities);
    const row = rowForBranch({ branch: item.branch, tip: item.tip, ...identities });
    const logWritten = writeCompletionLog ? addCompletionEntry(temp, project, item, row) : false;
    if (logWritten) git(root, ['add', '--', completionPaths(project).main, completionPaths(project).archive], { cwd: temp });
    const label = item.promptNumber ? `#${item.promptNumber}` : item.branch;
    git(root, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', `[Orbit] Reconcile ${label} from ${item.branch}`,
      ...runTrailerArgs(row?.launch_attempt_id)], { cwd: temp });
    const mergeCommit = git(root, ['rev-parse', 'HEAD'], { cwd: temp }).toLowerCase();
    const canonicalRef = report.canonicalBranch.startsWith('refs/') ? report.canonicalBranch : `refs/heads/${report.canonicalBranch}`;
    const publication = publishCanonicalCommit({
      projectRoot: root,
      canonicalRef,
      newCommit: mergeCommit,
      expectedOldCommit: report.canonicalTip,
      caller: `run-branch-reconciler:${item.branch}`,
      runGit: runGitResult,
    });
    if (!publication.ok) throw new Error(publication.stderr || `guarded publication failed for ${canonicalRef}`);
    // Landing advances the canonical tip without touching refs/salvage/, so the
    // ref-list cache key would not notice; drop the entry so staleBase/reachable
    // are recomputed on the next read instead of waiting out the TTL.
    invalidateSalvageRefCache(root);
    notifySalvageRefChanged(root);
    return { ...item, landed: true, mergeCommit, completionLogWritten: logWritten };
  } finally {
    if (added) {
      removeOwnedWorktree({
        projectRoot: root,
        worktreePath: temp,
        force: true, // locally-created reconciliation scratch tree
        ownership: { rowActive: false, ownerPid: null, ownerProcessStartedAt: null },
        // Must return the FULL git result shape. removeOwnedWorktree decides
        // whether the tree is registered by parsing `git worktree list
        // --porcelain` STDOUT; an adapter that returns only { ok, status }
        // hands it an empty listing, so registrationFromList reports
        // registered:false and the removal is refused with
        // 'worktree-registry-entry-missing'. The scratch tree then survives
        // every land, leaving a `.orbit/tmp/reconcile-*` directory behind.
        runGit: (cwd, argv, options = {}) => runGitResult(cwd, argv, options),
      });
    }
  }
}

export function inspectVerifiedDeadOwnerRunBranch({
  projectSlug,
  project,
  db = null,
  row,
  ownerProcessGone = false,
} = {}) {
  const queueRowId = Number(row?.id);
  const reportedCommit = String(row?.reported_commit_hash || '').trim().toLowerCase();
  const verifiedCommit = String(row?.commit_verified_hash || '').trim().toLowerCase();
  const observeInspection = result => observeDeadOwnerRecovery({
    sourceSite: 'run-branch-reconciler:dead-owner-inspection',
    repositoryPath: project?.path || null,
    project: projectSlug,
    queueRowId,
    attemptId: row?.owner_session_id || row?.sandbox_session_id || `attempt-${Number(row?.fallback_attempt || 0) + 1}`,
    candidateCommit: verifiedCommit || reportedCommit || null,
    targetRemote: 'origin',
    targetRef: `refs/heads/${configuredBranch(project)}`,
    baselineCommit: row?.integration_base_hash || row?.initial_head || null,
    row,
    eventType: PUBLICATION_SHADOW_EVENTS.RECOVERY_OBSERVED,
    observationKey: `dead-owner-inspection:${queueRowId}:${result?.reason || (result?.alreadyLanded ? 'already-landed' : 'landable')}`,
    payload: {
      writer: 'run-branch-reconciler',
      ownerProcessGone,
      ok: result?.ok === true,
      reason: result?.reason || null,
      branch: result?.branch || null,
      alreadyLanded: result?.alreadyLanded === true,
      equivalentContent: result?.equivalentContent === true,
      implementationCommit: result?.implementationCommit || null,
      integrationCommit: result?.integrationCommit || null,
      conflictingPaths: result?.conflictingPaths || result?.item?.overlapFiles || [],
    },
    productionResult: result,
  });
  const reject = (reason, detail = {}) => observeInspection({ ok: false, reason, queueRowId, reportedCommit: reportedCommit || null, verifiedCommit: verifiedCommit || null, ...detail });
  if (!ownerProcessGone) return reject('owner-process-death-unproven');
  if (!Number.isInteger(queueRowId) || queueRowId <= 0) return reject('queue-row-missing');
  if (!HASH_RE.test(verifiedCommit)) return reject('verified-commit-missing');
  if (!HASH_RE.test(reportedCommit)) return reject('reported-commit-missing');

  const branch = `run/q${queueRowId}`;
  const report = reconcileRunBranches({ projectSlug, project, db, includeReachable: true });
  const item = report.branches.find(candidate => candidate.branch === branch && Number(candidate.queueRowId) === queueRowId);
  const promptNumber = String(row?.authoritative_prompt_number || row?.prompt_number || '').trim().replace(/^#/, '');
  const ownsPrompt = commit => {
    if (!/^\d+[a-z]*(?:~\d+)?$/i.test(promptNumber)) return false;
    const subject = git(report.projectRoot, ['show', '-s', '--format=%s', commit], { allowFailure: true });
    return new RegExp(`#${promptNumber}(?=[^a-zA-Z0-9]|$)`, 'i').test(String(subject || ''));
  };
  const verifiedOnCanonical = git(
    report.projectRoot,
    ['merge-base', '--is-ancestor', verifiedCommit, report.canonicalTip],
    { allowFailure: true },
  ) !== null;
  let metadata = {};
  try { metadata = row?.metadata ? JSON.parse(row.metadata) || {} : {}; } catch { metadata = {}; }
  const association = metadata?.canonicalCommitAssociation || null;
  const verifiedAssociation = association?.persisted === true
    && Number(association.queueRowId) === queueRowId
    && String(association.commitHash || '').trim().toLowerCase() === verifiedCommit;
  let transaction = null;
  try {
    transaction = readStoredRunIntegrationRows(db, 'by-queue-rows', { queueRowIds: [queueRowId] })[0] || null;
  } catch { transaction = null; }
  const transactionOwnsRun = Number(transaction?.queue_row_id) === queueRowId
    && String(transaction?.run_branch || '') === branch
    && [transaction?.run_commit_hash, transaction?.integrated_commit_hash]
      .some(hash => String(hash || '').trim().toLowerCase() === reportedCommit);
  const branchOwnsReported = item?.tip === reportedCommit && Number(item?.queueRowId) === queueRowId;
  const rowOwnsReported = String(row?.run_commit_hash || '').trim().toLowerCase() === reportedCommit;
  const rowAssociatesCommitPair = String(row?.reported_commit_hash || '').trim().toLowerCase() === reportedCommit
    && String(row?.commit_verified_hash || '').trim().toLowerCase() === verifiedCommit;
  const ownershipBasis = branchOwnsReported
    ? 'retained-run-branch'
    : transactionOwnsRun
      ? 'integration-transaction'
      : rowOwnsReported
        ? 'row-run-commit'
        : verifiedAssociation
          ? 'verifier-association'
          : rowAssociatesCommitPair
            ? 'row-attributed-commit-pair'
            : null;
  let attributionProof = null;
  if (reportedCommit !== verifiedCommit) {
    const reportedPatch = stablePatchIdentity(report.projectRoot, reportedCommit);
    const verifiedPatch = stablePatchIdentity(report.projectRoot, verifiedCommit);
    const stablePatchLineage = Boolean(reportedPatch && reportedPatch === verifiedPatch);
    if (ownershipBasis && ownsPrompt(reportedCommit) && ownsPrompt(verifiedCommit)
        && stablePatchLineage && verifiedOnCanonical) {
      attributionProof = {
        kind: 'verified-rewrite',
        queueRowId,
        promptNumber,
        reportedCommit,
        verifiedCommit,
        ownershipBasis,
        promptIdentity: true,
        stablePatchLineage: true,
        canonicalAncestry: true,
      };
    } else {
      return reject('reported-verified-hash-mismatch', {
        branch,
        branchTip: item?.tip || null,
        attributionChecks: {
          ownershipBasis,
          reportedPromptTag: ownsPrompt(reportedCommit),
          verifiedPromptTag: ownsPrompt(verifiedCommit),
          stablePatchLineage,
          verifiedOnCanonical,
        },
      });
    }
  }
  if (verifiedOnCanonical && ownsPrompt(verifiedCommit)
      && (reportedCommit === verifiedCommit ? ownershipBasis : attributionProof)) {
    return observeInspection({
      ok: true,
      alreadyLanded: true,
      queueRowId,
      branch,
      implementationCommit: reportedCommit,
      integrationCommit: verifiedCommit,
      canonicalTipBeforeIntegration: report.canonicalTip,
      attributionProof: attributionProof || {
        kind: 'verified-canonical-identity',
        queueRowId,
        promptNumber,
        reportedCommit,
        verifiedCommit,
        ownershipBasis,
        promptIdentity: true,
        canonicalAncestry: true,
      },
      report,
      item: item || null,
    });
  }
  if (!item) return reject('verified-run-branch-missing', { branch });
  if (reportedCommit !== verifiedCommit) {
    return reject('rewritten-verified-commit-not-canonical', { branch, branchTip: item.tip, attributionProof });
  }
  if (item.tip !== verifiedCommit) return reject('verified-run-branch-tip-mismatch', { branch, branchTip: item.tip });
  // Ancestry, not patch equivalence: only a recorded commit that is genuinely an
  // ancestor of canonical is "already landed". The equivalent-content case falls
  // through to the explicit rejection below (#6205).
  if (item.ancestorOfCanonical) {
    return observeInspection({
      ok: true,
      alreadyLanded: true,
      queueRowId,
      branch,
      implementationCommit: verifiedCommit,
      integrationCommit: report.canonicalTip,
      canonicalTipBeforeIntegration: report.canonicalTip,
      report,
      item,
    });
  }
  // Exact ancestry is commit identity, while `git cherry` compares stable
  // patch identity. A recovery/cherry-pick can therefore put byte-equivalent
  // work on canonical under another hash. That is useful diagnosis but never
  // authority to rewrite the row's recorded provenance.
  const canonicalRef = report.canonicalBranch.startsWith('refs/')
    ? report.canonicalBranch
    : `refs/heads/${report.canonicalBranch}`;
  const patchComparison = git(report.projectRoot, ['cherry', canonicalRef, item.ref], { allowFailure: true });
  const equivalentContent = lines(patchComparison)
    .some(line => line.toLowerCase() === `- ${verifiedCommit}`);
  if (equivalentContent) {
    return reject('recorded-commit-unreachable-equivalent-content', {
      branch,
      equivalentContent: true,
      detail: 'recorded commit unreachable; equivalent content may have landed under a different hash',
      item,
      report,
    });
  }
  if (item.conflict) return reject('run-branch-conflict', { branch, conflictingPaths: item.overlapFiles, item, report });
  // Verified dead-owner runs use the normal transactional integrator next.
  // Shared filenames are not conflicts: the read-only three-way preview above
  // must report a real conflict before recovery refuses a merge. Operator
  // salvage/landing rules remain separate and unchanged.
  if (!item.landable && !(item.overlapFiles.length && item.promptNumber)) return reject('run-branch-not-landable', { branch, item, report });
  return observeInspection({
    ok: true,
    alreadyLanded: false,
    queueRowId,
    branch,
    implementationCommit: verifiedCommit,
    canonicalTipBeforeIntegration: report.canonicalTip,
    report,
    item,
  });
}

export function landVerifiedDeadOwnerRunBranch(options = {}) {
  // A caller that already inspected may hand the inspection back instead of
  // paying for a second full reconcileRunBranches sweep (hundreds of Git
  // processes on a repository with many run branches). Absent that, inspect.
  const inspection = options.inspection || inspectVerifiedDeadOwnerRunBranch(options);
  if (!inspection.ok || inspection.alreadyLanded) return inspection;
  try {
    const landed = landRunBranch({
      projectSlug: options.projectSlug,
      project: options.project,
      db: options.db || null,
      branch: inspection.branch,
      expectedTip: inspection.implementationCommit,
      inspection,
      // Completion logs are projected after canonical settlement. The recovery
      // executor must not create a competing projection inside its merge.
      writeCompletionLog: false,
    });
    return {
      ...inspection,
      landed: true,
      integrationCommit: landed.mergeCommit,
      landedResult: landed,
    };
  } catch (error) {
    return {
      ...inspection,
      ok: false,
      reason: error?.code === 'RUN_BRANCH_TIP_CHANGED' ? 'verified-run-branch-tip-changed' : 'run-branch-landing-refused',
      error: error?.message || String(error),
    };
  }
}

export function discardSalvageRef({ projectSlug, project, ref } = {}) {
  const report = reconcileRunBranches({ projectSlug, project });
  const exactRef = String(ref || '').trim();
  if (!/^refs\/salvage\/[A-Za-z0-9._/-]+$/.test(exactRef)) throw new Error('An exact refs/salvage/* ref is required.');
  const item = report.salvageRefs.find(candidate => candidate.ref === exactRef);
  if (!item) throw new Error(`Salvage ref '${exactRef}' was not found.`);
  // #7848 — a stash commit is never an ancestor of the branch, so nothing here
  // can prove parked work came back. Only its park record can: a parked
  // overlay is removable once that record says restored or discarded.
  assertParkedWorkRetirable(report.projectRoot, item.ref);
  git(report.projectRoot, ['update-ref', '-d', item.ref, item.tip]);
  invalidateSalvageRefCache(report.projectRoot);
  notifySalvageRefChanged(report.projectRoot);
  return { ok: true, project: projectSlug, ref: item.ref, discardedTip: item.tip, paths: item.paths };
}

export function formatRunBranchReport(report) {
  const out = [`Run branch reconciliation — ${report.project} (${report.canonicalBranch})`, `Unreachable branches: ${report.branches.length}`];
  for (const item of report.branches) {
    const flags = [item.silentLossSignature ? 'SILENT-LOSS: ROW CLAIMS SHIPPED' : null,
      item.conflict ? 'CONFLICT' : null, item.overlapFiles.length ? `OVERLAP: ${item.overlapFiles.join(', ')}` : null,
      item.missingCompletionLog ? 'MISSING COMPLETION LOG' : null].filter(Boolean).join(' · ') || 'clean';
    out.push(`- ${item.branch} ${item.tip.slice(0, 12)} — ${item.commitCount} commit(s), ${item.fileCount} file(s), verdict=${item.verdict || 'none'} — ${flags}`);
  }
  return out.join('\n');
}
