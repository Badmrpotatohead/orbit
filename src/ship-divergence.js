// Read-time shipping evidence comparison. This deliberately observes existing
// sources; it must never repair a row or choose a verdict.
import { parseCompletionEntriesAsync } from './parser.js';
import { runGitInWorker } from './git-executor.js';
import { gitCommitReader } from './git-commit-reader.js';
import { join } from 'node:path';

const SHIPPED = new Set(['completed', 'shipped', 'success', 'succeeded']);
const TERMINAL = new Set(['completed', 'partial', 'failed', 'cancelled', 'evidence_incomplete', 'evidence_conflict']);

function norm(value) { return String(value || '').trim().toLowerCase(); }
function claimedShip(status, verdict) {
  const normalized = norm(status);
  return SHIPPED.has(normalized) || /(?:✅|\bshipped\b)/i.test(String(status || '')) || norm(verdict) === 'shipped';
}
function gitOk(result) {
  return result?.ok === true || result?.status === 0;
}

function logClaim(entries, row) {
  const number = String(row.prompt_number || '').trim();
  const id = Number(row.id);
  const entry = entries.find((item) => Number(item.queueRowId) === id)
    || entries.find((item) => String(item.number || '').trim() === number);
  if (!entry) return { available: true, present: false, ships: null, status: null, commit: null, queueRowId: null };
  return {
    available: true, present: true,
    ships: claimedShip(entry.status, null), status: entry.status || null,
    commit: entry.commit || null, queueRowId: entry.queueRowId || null,
  };
}

async function resolveClaimCommit(projectPath, hash) {
  if (/^[a-f0-9]{4,64}$/i.test(hash)) {
    try { return await gitCommitReader.resolveCommit(projectPath, hash); }
    catch { /* Older Git or a lost pipe: retain the worker-backed probe. */ }
  }
  const probe = await runGitInWorker(projectPath, ['rev-parse', '--verify', `${hash}^{commit}`]);
  return gitOk(probe) ? String(probe.stdout).trim() : null;
}

async function reachability(projectPath, ref, commits) {
  // Traverse once per ref. If a large or damaged graph exceeds the worker's
  // output budget, preserve the original pairwise ancestry check.
  if (commits.size > 1) {
    const history = hashSet(await runGitInWorker(projectPath, ['rev-list', ref]));
    if (history) return new Set([...commits].filter(commit => history.has(commit)));
  }
  const reachable = new Set();
  for (const commit of commits) {
    const result = await runGitInWorker(projectPath, ['merge-base', '--is-ancestor', commit, ref]);
    if (gitOk(result)) reachable.add(commit);
  }
  return reachable;
}

async function readGitClaims(projectPath, hashes) {
  const claims = new Map();
  const resolved = new Map();
  for (const hash of new Set(hashes)) {
    const claim = { available: !!projectPath, commit: hash || null, exists: false, reachable: false, upstream: false, ships: null };
    claims.set(hash, claim);
    if (!hash || !projectPath) continue;
    try {
      const commit = await resolveClaimCommit(projectPath, hash);
      if (commit) resolved.set(hash, commit);
      else claim.ships = false;
    } catch {
      Object.assign(claim, { available: false, exists: null, reachable: null, upstream: null });
    }
  }
  if (!resolved.size) return claims;
  try {
    const commits = new Set(resolved.values());
    const head = await reachability(projectPath, 'HEAD', commits);
    const tracking = await runGitInWorker(projectPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    const upstream = gitOk(tracking) ? await reachability(projectPath, String(tracking.stdout || '').trim(), commits) : null;
    for (const [hash, commit] of resolved) {
      const reachable = head.has(commit);
      const tracked = upstream?.has(commit) ?? null;
      Object.assign(claims.get(hash), { exists: true, reachable, upstream: tracked, ships: reachable && tracked !== false });
    }
  } catch {
    for (const hash of resolved.keys()) {
      Object.assign(claims.get(hash), { available: false, exists: null, reachable: null, upstream: null });
    }
  }
  return claims;
}

export async function collectShippingDivergence({ rows = [], project, projectionEntries = [] } = {}) {
  const logPath = project?.path ? `${project.path}\\${project.completion_log || 'COMPLETION_LOG.md'}` : null;
  let logs = [];
  if (logPath) {
    try {
      logs = await parseCompletionEntriesAsync(logPath, 0);
    } catch { logs = []; }
  }
  const projectionByNumber = new Map((projectionEntries || []).map((entry) => [String(entry.number || entry.promptNumber || '').trim(), entry]));
  const hashes = rows.map(row => {
    const projection = projectionByNumber.get(String(row.prompt_number || '').trim());
    return String(row.commit_verified_hash || row.reported_commit_hash || projection?.commit || '').trim();
  });
  const claims = await readGitClaims(project?.path, hashes);
  const results = [];
  for (const [index, row] of rows.entries()) {
    const projection = projectionByNumber.get(String(row.prompt_number || '').trim()) || null;
    const git = claims.get(hashes[index]);
    const completionLog = logClaim(logs, row);
    const prompt = { status: row.status || null, verdict: row.verdict || null, reportStatus: row.report_status || null, ships: claimedShip(row.status, row.verdict) };
    const cache = projection
      ? { available: true, status: projection.status || null, finalState: projection.finalState || null, commit: projection.commit || null, ships: claimedShip(projection.status, projection.finalState) }
      : { available: true, status: null, finalState: null, commit: null, ships: null };
    const answers = [prompt.ships, completionLog.ships, cache.ships, git.ships].filter((value) => value !== null);
    const diverging = new Set(answers).size > 1;
    results.push({ queueRowId: Number(row.id), promptNumber: row.prompt_number || null, diverging, sources: { git, prompt, completionLog, projectionCache: cache } });
  }
  return results;
}

function hashSet(result) {
  if (!gitOk(result)) return null;
  return new Set(String(result.stdout || '').split(/\s+/).map((hash) => hash.trim().toLowerCase()).filter(Boolean));
}

async function loadGitTruthSets(projectPath, canonicalRef, originRef, runGit) {
  const [all, canonical, origin] = await Promise.all([
    runGit(projectPath, ['rev-list', '--all']),
    runGit(projectPath, ['rev-list', canonicalRef]),
    runGit(projectPath, ['rev-list', originRef]),
  ]);
  return { all: hashSet(all) || new Set(), canonical: hashSet(canonical), origin: hashSet(origin) };
}

async function gitTruthFromSets(projectPath, commit, sets, runGit) {
  const hash = String(commit || '').trim().toLowerCase();
  if (!hash || /^(?:none|pending|no commit detected)$/i.test(hash)) {
    return { commit: hash || null, resolvedCommit: null, exists: false, onCanonicalRef: false, onOrigin: false, reasons: ['COMMIT_ABSENT'] };
  }
  const matches = [...sets.all].filter((candidate) => candidate.startsWith(hash));
  let resolvedCommit = matches.length === 1 ? matches[0] : null;
  if (!resolvedCommit) {
    const probe = await runGit(projectPath, ['rev-parse', '--verify', `${hash}^{commit}`]);
    if (gitOk(probe)) resolvedCommit = String(probe.stdout || '').trim().toLowerCase();
  }
  if (!resolvedCommit) {
    return { commit: hash, resolvedCommit: null, exists: false, onCanonicalRef: false, onOrigin: false, reasons: ['COMMIT_ABSENT'] };
  }
  const reasons = [];
  const onCanonicalRef = sets.canonical?.has(resolvedCommit) === true;
  const onOrigin = sets.origin?.has(resolvedCommit) === true;
  if (sets.canonical === null) reasons.push('CANONICAL_REF_UNAVAILABLE');
  else if (!onCanonicalRef) reasons.push('COMMIT_MISSING_FROM_CANONICAL_REF');
  if (sets.origin === null) reasons.push('ORIGIN_REF_UNAVAILABLE');
  else if (!onOrigin) reasons.push('COMMIT_MISSING_FROM_ORIGIN');
  return { commit: hash, resolvedCommit, exists: true, onCanonicalRef, onOrigin, reasons };
}

/**
 * Report-only reconciliation for completion-log Shipped claims. It performs no
 * fetch, ref update, queue write, or completion-log mutation.
 */
export async function reconcileShippedCompletionEntries({
  projectPath,
  completionLogPath = null,
  canonicalRef = 'HEAD',
  originRef = 'refs/remotes/origin/master',
  runGit = runGitInWorker,
} = {}) {
  if (!projectPath) throw new Error('projectPath is required');
  const logPath = completionLogPath || join(projectPath, 'COMPLETION_LOG.md');
  let entries = [];
  try { entries = await parseCompletionEntriesAsync(logPath, 0); } catch { entries = []; }
  const shippedEntries = entries.filter((entry) => claimedShip(entry?.status, null));
  const truthSets = await loadGitTruthSets(projectPath, canonicalRef, originRef, runGit);
  const truthByCommit = new Map();
  const findings = [];
  for (const entry of shippedEntries) {
    const key = String(entry.commit || '').trim().toLowerCase();
    let truth = truthByCommit.get(key);
    if (!truth) {
      truth = await gitTruthFromSets(projectPath, entry.commit, truthSets, runGit);
      truthByCommit.set(key, truth);
    }
    if (truth.reasons.length === 0) continue;
    findings.push({
      promptNumber: entry.number || null,
      queueRowId: entry.queueRowId || null,
      loggedStatus: entry.status || null,
      loggedCommit: entry.commit || null,
      canonicalRef,
      originRef,
      ...truth,
    });
  }
  return {
    reportOnly: true,
    projectPath,
    completionLogPath: logPath,
    canonicalRef,
    originRef,
    shippedEntriesChecked: shippedEntries.length,
    divergentEntries: findings.length,
    findings,
  };
}

export function derivePipelineHealth({
  rows = [],
  recantMetrics,
  divergences = [],
  slotAccounting = null,
} = {}) {
  const terminal = rows.filter((row) => TERMINAL.has(norm(row.status)));
  const notClean = terminal.filter((row) => !claimedShip(row.status, row.verdict)).length;
  return {
    terminalRows: terminal.length,
    notCleanRows: notClean,
    notCleanRate: terminal.length ? notClean / terminal.length : 0,
    recantRate: Number(recantMetrics?.recantRate || 0),
    divergingRows: divergences.filter((row) => row.diverging).length,
    slotAccounting: {
      active: slotAccounting?.active === true,
      liveCount: Math.max(0, Number(slotAccounting?.liveCount) || 0),
      statusCount: Math.max(0, Number(slotAccounting?.statusCount) || 0),
      consecutivePolls: Math.max(0, Number(slotAccounting?.consecutivePolls) || 0),
    },
  };
}
