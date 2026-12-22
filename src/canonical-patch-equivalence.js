import { runGitInWorker } from './git-executor.js';

const HASH_RE = /^[0-9a-f]{7,64}$/i;
// Integration twins are near the canonical tip by construction (the
// integration path lands them within the run's own lifetime). A bounded
// window keeps the proof O(recent history), never O(all history).
const DEFAULT_SEARCH_DEPTH = 500;

// #7570 — measured 2026-09-16 against the real Image Studio repository at tip
// 2e9cd44 (15,574 tracked files, 6.11 GiB pack), the repository in the incident,
// for a 500-commit window:
//
//   log -p --no-ext-diff -n 500 + patch-id   37,948 ms / 62.7 MB  (over the timeout)
//   log -n 500 --format=%H (window list)        115 ms / 500 commits
//   log <window> --not <oldest>^@ -- <paths>    175 ms / 94 candidates
//   show -p <candidates> + patch-id           2,377 ms / 2.1 MB
//   bounded total                             2,667 ms  (7.5x inside the 20,000 ms probe timeout)
//
// The window still covers the same 500 commits from the canonical tip — the
// reach that decides whether an integration twin exists — but patch text is
// materialized only for commits in it that touch a path a run commit touched.
// `git patch-id` folds the diff's path list into the id, so a true twin touches
// every path its run commit touched and cannot fall outside the filter: the
// filter is a safe superset of the answer, never a narrower window.
//
// The busiest measured filter (COMPLETION_LOG.md, touched by 93 of the 500
// window commits) cost 3,078 ms / 2.0 MB, so 160 candidates still leaves three
// quarters of the probe timeout unused. Past the limit the comparison is
// reported unavailable rather than answered from a partial scan.
const CANDIDATE_LIMIT = 160;

// Windows rejects a command line over 32,767 characters. 200 paths at ~40
// characters plus the :(literal) prefix is ~10 KB; the 441-path commit measured
// in this repository would be ~22 KB and a 10,000-path commit ~500 KB, which
// cannot spawn at all. Every run commit contributes its first path before any
// commit contributes a second, so a twin stays inside the filter at any cap.
const PATHSPEC_MAX_PATHS = 200;

// #7570 — a probe that could not finish must not be re-attempted on the next
// sweep. The 60,000 ms evidence sweep re-ran the whole batch every tick, so the
// 20,000 ms probe timeout recorded in the incident repeated up to 60x/hour —
// 1,200 s of blocked Git worker time per hour per project, which is the
// 62 -> 318 blocked-event-loop reports/hour in that report. Measured: one probe
// against Image Studio costs 37,948 ms against a 20,000 ms timeout, so every
// attempt in that project is a guaranteed timeout. Base 300,000 ms is five
// sweep periods (12 attempts/hour); doubling from there reaches the 3,600,000 ms
// ceiling on the fifth consecutive failure (1 attempt/hour, 20 s of Git work).
const PROBE_BACKOFF_BASE_MS = 5 * 60_000;
const PROBE_BACKOFF_MAX_MS = 60 * 60_000;
// One entry per repository/tip/depth. A project that has been failing for a week
// at one tip per hour cannot exceed this, and old entries are the first to go.
const PROBE_BACKOFF_MAX_ENTRIES = 64;

// #7089 — patch identity is a property of a commit, not of the moment it was
// asked about. The canonical-side window (`log -p -n 500` plus `patch-id`) is
// the single most expensive read in this module and its answer changes only
// when the canonical tip moves, so it is cached on the resolved tip. The
// run-side patch id of an individual commit never changes at all, so it is
// cached unconditionally. Six callers share this module (needs-you evidence,
// failed-ship audit, queue finalization, run truth, the verdict healer and the
// residue reconciler); before this cache each of them paid four Git processes
// per invocation for answers the others had already computed.
const CANONICAL_WINDOW_CACHE_MAX = 8;
const RUN_PATCH_ID_CACHE_MAX = 2_000;
const canonicalWindowCache = new Map();
const canonicalWindowInFlight = new Map();
const runPatchIdCache = new Map();
const probeBackoff = new Map();

function trimMap(map, max) {
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
}

function touch(map, key, value) {
  map.delete(key);
  map.set(key, value);
  return value;
}

/**
 * Drop every cached patch-identity window. Tests reset shared module state
 * through this; production invalidation is implicit in the tip cache key.
 */
export function resetCanonicalPatchEquivalenceCachesForTests() {
  canonicalWindowCache.clear();
  canonicalWindowInFlight.clear();
  runPatchIdCache.clear();
  probeBackoff.clear();
}

export function canonicalPatchEquivalenceCacheDiagnostics() {
  return {
    canonicalWindows: canonicalWindowCache.size,
    canonicalWindowsInFlight: canonicalWindowInFlight.size,
    runPatchIds: runPatchIdCache.size,
    probeBackoffs: probeBackoff.size,
  };
}

function gitSucceeded(result) {
  if (!result || result?.error) return false;
  if (typeof result.ok === 'boolean') return result.ok;
  if (Number.isInteger(result.status)) return result.status === 0;
  return true;
}

async function runGit(repoPath, args, { runner = runGitInWorker, input, timeout = 20_000 } = {}) {
  const result = await runner(repoPath, args, {
    label: 'canonical-patch-equivalence',
    encoding: 'utf8',
    input,
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  });
  return gitSucceeded(result) ? String(result.stdout || '') : null;
}

function patchIdsByCommit(output) {
  const mapped = new Map();
  for (const line of String(output || '').split(/\r?\n/)) {
    const [patchId, commit] = line.trim().split(/\s+/);
    if (!patchId || !commit || !HASH_RE.test(commit)) continue;
    mapped.set(String(commit).toLowerCase(), patchId);
  }
  return mapped;
}

/**
 * #7570 — a probe that could not finish is not re-attempted on the next sweep.
 * Failures are keyed by repository, canonical tip and window depth, never by
 * the paths being asked about: the failures that matter here (listing the
 * window, reading candidate patch text, computing patch ids) are properties of
 * the repository and the tip, and the evidence sweep re-asks about the same
 * rows every 60 s. Keeping the tip in the key is what makes a moved canonical
 * tip a fresh attempt, and a completed probe clears the entry outright.
 */
function probeBackoffKey(repoPath, canonicalRef, tip, searchDepth) {
  const anchor = HASH_RE.test(String(tip || ''))
    ? String(tip).toLowerCase()
    : `ref:${String(canonicalRef || '').trim()}`;
  return `${repoPath}\0${anchor}\0${Math.max(1, searchDepth)}`;
}

function noteProbeFailure(key, reason, now) {
  const prior = probeBackoff.get(key);
  const attempts = (prior?.attempts || 0) + 1;
  const delayMs = Math.min(PROBE_BACKOFF_MAX_MS, PROBE_BACKOFF_BASE_MS * 2 ** (attempts - 1));
  const failedAt = now();
  const entry = { attempts, reason, delayMs, failedAt, retryAt: failedAt + delayMs };
  probeBackoff.set(key, entry);
  trimMap(probeBackoff, PROBE_BACKOFF_MAX_ENTRIES);
  return entry;
}

function noteProbeSuccess(key) {
  probeBackoff.delete(key);
}

/**
 * The backoff pending for a project at a canonical tip, or null when the probe
 * may run now. Callers consult this instead of discovering the failure again
 * through a Git timeout: one failed probe costs the full 20,000 ms probe
 * timeout, so re-attempting it on every 60 s sweep is what produced the
 * incident's 185 TIMEOUT lines and 318 blocked-event-loop reports/hour.
 */
export function canonicalPatchProbeBackoff(repoPath, canonicalTip, {
  canonicalRef = 'HEAD',
  searchDepth = DEFAULT_SEARCH_DEPTH,
  now = Date.now,
} = {}) {
  const key = probeBackoffKey(repoPath, canonicalRef, canonicalTip, searchDepth);
  const entry = probeBackoff.get(key);
  if (!entry || entry.retryAt <= now()) return null;
  return { ...entry };
}

/**
 * The canonical tip an answer is scoped to. A caller that already resolved it
 * passes it in; otherwise this spends one cheap `rev-parse` to avoid two very
 * expensive window scans. An unresolvable ref is not a cacheable state: the
 * empty tip falls through uncached so a detached or freshly cloned repository
 * still gets a real answer.
 */
async function resolveCanonicalTip(repoPath, canonicalRef, {
  canonicalTip = null,
  runner = runGitInWorker,
  timeoutMs = 20_000,
} = {}) {
  const given = String(canonicalTip || '').trim().toLowerCase();
  if (HASH_RE.test(given)) return given;
  const resolved = await runGit(repoPath, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], {
    runner, timeout: timeoutMs,
  });
  const tip = String(resolved || '').trim().toLowerCase();
  return HASH_RE.test(tip) ? tip : '';
}

/**
 * The paths each run commit touched. `git patch-id` folds the diff's path list
 * into the id, so an integration twin — same patch, same paths, different hash
 * — necessarily touches every path its run commit touched. That is what makes
 * this list a sound filter for the canonical window: it can only ever exclude
 * commits whose patch is already known to differ.
 */
async function runCommitPaths(repoPath, commits, {
  runner = runGitInWorker,
  timeoutMs = 20_000,
} = {}) {
  const output = await runGit(repoPath, [
    'log', '--no-walk=sorted', '-z', '--root', '--format=%H', '--name-only', ...commits,
  ], { runner, timeout: timeoutMs });
  if (output === null) return null;
  const wanted = new Set(commits);
  const pathsByCommit = new Map(commits.map(commit => [commit, []]));
  let current = null;
  for (const token of output.split('\0')) {
    const value = token.trim();
    if (!value) continue;
    // Only a commit this call asked about starts a new block, so a path that
    // happens to look like a hash stays a path.
    if (wanted.has(value.toLowerCase())) {
      current = value.toLowerCase();
      continue;
    }
    if (current) pathsByCommit.get(current).push(value);
  }
  return pathsByCommit;
}

/**
 * One path per run commit first, then as many remaining paths as the cap
 * allows, so the filter can still match every run commit's twin. Null means the
 * batch carries more commits than the cap can give a path to: that comparison
 * is refused rather than answered from a partial path set.
 */
function buildPathFilter(pathsByCommit, maxPaths) {
  const first = [];
  const rest = [];
  for (const list of pathsByCommit.values()) {
    const unique = [...new Set(list)].sort();
    if (unique.length === 0) continue;
    first.push(unique[0]);
    for (let index = 1; index < unique.length; index += 1) rest.push(unique[index]);
  }
  const filter = [...new Set(first)];
  if (filter.length > maxPaths) return null;
  for (const path of rest) {
    if (filter.length >= maxPaths) break;
    if (!filter.includes(path)) filter.push(path);
  }
  return filter;
}

/**
 * Resolve the canonical window's patch-id → commit map, reusing the cached
 * window when the canonical tip and the question being asked are unchanged.
 * The path filter is part of the window cache key because the answer it
 * produces is scoped to the run commits that asked for it.
 */
async function canonicalWindowByPatchId(repoPath, canonicalRef, {
  tip = '',
  paths = [],
  searchDepth = DEFAULT_SEARCH_DEPTH,
  runner = runGitInWorker,
  timeoutMs = 20_000,
  now = Date.now,
} = {}) {
  const depth = Math.max(1, searchDepth);
  const resolvedTip = HASH_RE.test(String(tip || '')) ? String(tip).toLowerCase() : '';
  const backoffKey = probeBackoffKey(repoPath, canonicalRef, resolvedTip, depth);
  const cacheKey = resolvedTip
    ? `${repoPath}\0${resolvedTip}\0${depth}\0${paths.join('\n')}`
    : null;
  if (cacheKey) {
    const cached = canonicalWindowCache.get(cacheKey);
    if (cached) return touch(canonicalWindowCache, cacheKey, cached);
    const inFlight = canonicalWindowInFlight.get(cacheKey);
    if (inFlight) return inFlight;
  }

  const refuse = (reason) => {
    noteProbeFailure(backoffKey, reason, now);
    return null;
  };

  const load = (async () => {
    const ref = resolvedTip || canonicalRef;
    // 1. The window's own commits, metadata only (measured 115 ms / 500 commits).
    const windowList = await runGit(repoPath, ['log', '-n', String(depth), '--format=%H', ref], {
      runner, timeout: timeoutMs,
    });
    if (windowList === null) return refuse('the canonical window could not be listed');
    const windowHashes = windowList.split(/\r?\n/).map(value => value.trim().toLowerCase())
      .filter(value => HASH_RE.test(value));
    const oldest = windowHashes[windowHashes.length - 1];
    if (!oldest) return refuse('the canonical window is empty');
    // 2. Only the commits inside that window that touch a path a run commit
    // touched (measured 175 ms / 94 candidates). `--not <oldest>^@` keeps the
    // range's lower edge identical to the old `-n <depth>` window; a merge can
    // only add commits to the candidate set, which the limit below still bounds.
    let candidates = windowHashes;
    if (paths.length > 0) {
      const filtered = await runGit(repoPath, [
        'log', '--format=%H', ref, '--not', `${oldest}^@`, '--',
        ...paths.map(path => `:(literal)${path}`),
      ], { runner, timeout: timeoutMs });
      if (filtered === null) return refuse('the canonical window could not be filtered by path');
      candidates = filtered.split(/\r?\n/).map(value => value.trim().toLowerCase())
        .filter(value => HASH_RE.test(value));
    }
    if (candidates.length > CANDIDATE_LIMIT) {
      return refuse(`${candidates.length} candidate commits exceed the ${CANDIDATE_LIMIT}-commit bound`);
    }
    // No commit in the window shares a path with the run commits, so no twin
    // exists: a proven negative that costs no further Git process.
    if (candidates.length === 0) return new Map();
    // 3. Patch text and patch ids for the candidates alone (measured 2,377 ms).
    const canonicalStream = await runGit(repoPath, [
      'show', '--no-ext-diff', '--pretty=format:commit %H', ...candidates,
    ], { runner, timeout: timeoutMs });
    if (canonicalStream === null) return refuse('candidate patch text could not be read');
    const canonicalPatchOutput = await runGit(repoPath, ['patch-id', '--stable'], {
      runner, input: canonicalStream, timeout: timeoutMs,
    });
    if (canonicalPatchOutput === null) return refuse('candidate patch ids could not be computed');
    const byPatch = new Map();
    for (const [commit, patchId] of patchIdsByCommit(canonicalPatchOutput)) {
      if (!byPatch.has(patchId)) byPatch.set(patchId, commit);
    }
    noteProbeSuccess(backoffKey);
    return byPatch;
  })();

  if (!cacheKey) return load;
  canonicalWindowInFlight.set(cacheKey, load);
  try {
    const byPatch = await load;
    if (byPatch) {
      touch(canonicalWindowCache, cacheKey, byPatch);
      trimMap(canonicalWindowCache, CANONICAL_WINDOW_CACHE_MAX);
    }
    return byPatch;
  } finally {
    if (canonicalWindowInFlight.get(cacheKey) === load) canonicalWindowInFlight.delete(cacheKey);
  }
}

export function canonicalPatchPairKey(leftCommit, rightCommit) {
  return `${String(leftCommit || '').trim().toLowerCase()}::${String(rightCommit || '').trim().toLowerCase()}`;
}

/**
 * Compare explicit commit pairs by stable patch identity in one bounded Git
 * batch. This is for authorities such as the prompt-number gate that bind work
 * to a specific commit rather than to a canonical branch window.
 */
export async function findPatchEquivalentCommitPairs(
  repoPath,
  pairs,
  { runGit: runner = runGitInWorker, timeoutMs = 20_000 } = {},
) {
  const normalized = (Array.isArray(pairs) ? pairs : []).map((pair) => ({
    leftCommit: String(pair?.leftCommit || '').trim().toLowerCase(),
    rightCommit: String(pair?.rightCommit || '').trim().toLowerCase(),
  })).filter(pair => HASH_RE.test(pair.leftCommit) && HASH_RE.test(pair.rightCommit));
  if (normalized.length === 0) return new Set();
  if (!repoPath || typeof runner !== 'function') return null;

  const commits = [...new Set(normalized.flatMap(pair => [pair.leftCommit, pair.rightCommit]))];
  const stream = await runGit(repoPath, [
    'show', '--no-ext-diff', '--pretty=format:commit %H', ...commits,
  ], { runner, timeout: timeoutMs });
  if (stream === null) return null;
  const patchOutput = await runGit(repoPath, ['patch-id', '--stable'], {
    runner,
    input: stream,
    timeout: timeoutMs,
  });
  if (patchOutput === null) return null;
  const patchIds = patchIdsByCommit(patchOutput);
  const equivalent = new Set();
  for (const pair of normalized) {
    const leftPatch = patchIds.get(pair.leftCommit);
    if (leftPatch && leftPatch === patchIds.get(pair.rightCommit)) {
      equivalent.add(canonicalPatchPairKey(pair.leftCommit, pair.rightCommit));
    }
  }
  return equivalent;
}

/**
 * Returns the canonical commit carrying the same patch as `runCommit`, or null.
 * This deliberately compares patch identity, never commit ancestry: a cherry-pick
 * and a rebased integration necessarily receive a different commit hash.
 *
 * Async and bounded by design: the original implementation ran two SYNCHRONOUS
 * git subprocesses per canonical commit over unlimited history — the
 * performance hot-path gate blocked it pre-push (2026-08-13). This version
 * delegates to the batch implementation below, so a caller with several run
 * commits still pays one fixed set of Git calls for the project.
 */
export async function findCanonicalPatchEquivalent(repoPath, runCommit, canonicalRef = 'HEAD', options = {}) {
  const equivalents = await findCanonicalPatchEquivalents(
    repoPath,
    [runCommit],
    canonicalRef,
    { searchDepth: DEFAULT_SEARCH_DEPTH, ...options },
  );
  return equivalents?.get(String(runCommit || '').toLowerCase()) || null;
}

/**
 * Batch form of #6312's canonical patch-equivalence check. A successful Map
 * contains only commits for which an equivalent canonical commit was found;
 * an empty Map is a proven negative inside the bounded canonical window. Null
 * means Git could not complete the comparison and callers must answer unknown.
 *
 * The four Git calls are per invocation/project, never per run commit: one
 * run-patch stream, one patch-id pass over it, one canonical-patch stream, and
 * one patch-id pass over that stream.
 */
export async function findCanonicalPatchEquivalents(
  repoPath,
  runCommits,
  canonicalRef = 'HEAD',
  {
    searchDepth = DEFAULT_SEARCH_DEPTH,
    runGit: runner = runGitInWorker,
    timeoutMs = 20_000,
    canonicalTip = null,
    now = Date.now,
  } = {},
) {
  const commits = [...new Set((Array.isArray(runCommits) ? runCommits : [])
    .map(value => String(value || '').trim().toLowerCase())
    .filter(value => HASH_RE.test(value)))];
  if (commits.length === 0) return new Map();
  if (!repoPath || typeof runner !== 'function') return null;

  // #7570 — the tip and the run commits' paths are resolved once per batch,
  // before any expensive scan. The tip keys the failure backoff and the paths
  // are what bound the canonical window to the question actually being asked.
  // Every failure path below records a backoff under that key, so a caller that
  // cannot get an answer is not sent back to the same Git timeout next sweep.
  const tip = await resolveCanonicalTip(repoPath, canonicalRef, { canonicalTip, runner, timeoutMs });
  const backoffKey = probeBackoffKey(repoPath, canonicalRef, tip, searchDepth);
  // The backoff is enforced here, not only at the 60 s evidence sweep: a probe
  // that could not finish is a property of this repository at this tip, so any
  // caller that asks again inside the window gets the same honest
  // "could not complete" answer without paying the probe timeout to rediscover
  // it. Callers that already resolved the tip (the sweep does) pay no Git at
  // all; the rest pay one `rev-parse`. A moved tip or a completed probe leaves
  // no entry, so both are unaffected.
  const pendingBackoff = probeBackoff.get(backoffKey);
  if (pendingBackoff && pendingBackoff.retryAt > now()) return null;
  const refuse = (reason) => {
    noteProbeFailure(backoffKey, reason, now);
    return null;
  };

  const runPatchIds = new Map();
  const uncachedCommits = [];
  for (const commit of commits) {
    const cachedPatchId = runPatchIdCache.get(`${repoPath}\0${commit}`);
    if (cachedPatchId) runPatchIds.set(commit, cachedPatchId);
    else uncachedCommits.push(commit);
  }
  if (uncachedCommits.length > 0) {
    const runStream = await runGit(repoPath, [
      'show', '--no-ext-diff', '--pretty=format:commit %H', ...uncachedCommits,
    ], { runner, timeout: timeoutMs });
    if (runStream === null) return refuse('run commit patch text could not be read');
    const runPatchOutput = await runGit(repoPath, ['patch-id', '--stable'], {
      runner,
      input: runStream,
      timeout: timeoutMs,
    });
    if (runPatchOutput === null) return refuse('run commit patch ids could not be computed');
    for (const [commit, patchId] of patchIdsByCommit(runPatchOutput)) {
      runPatchIds.set(commit, patchId);
      touch(runPatchIdCache, `${repoPath}\0${commit}`, patchId);
    }
    trimMap(runPatchIdCache, RUN_PATCH_ID_CACHE_MAX);
  }

  const pathsByCommit = await runCommitPaths(repoPath, commits, { runner, timeoutMs });
  if (pathsByCommit === null) return refuse('the run commits\' paths could not be read');
  const pathFilter = buildPathFilter(pathsByCommit, PATHSPEC_MAX_PATHS);
  if (pathFilter === null) {
    return refuse(`the run commits touch more paths than the ${PATHSPEC_MAX_PATHS}-path filter can carry`);
  }
  // Every run commit in the batch is patch-less (a merge or an empty commit),
  // so there is no patch identity to match: the empty Map is a proven negative.
  if (pathFilter.length === 0) return new Map();

  const canonicalByPatch = await canonicalWindowByPatchId(repoPath, canonicalRef, {
    tip, paths: pathFilter, searchDepth, runner, timeoutMs, now,
  });
  if (canonicalByPatch === null) return null;

  const equivalents = new Map();
  for (const commit of commits) {
    const patchId = runPatchIds.get(commit);
    const equivalent = patchId ? canonicalByPatch.get(patchId) : null;
    if (equivalent && equivalent !== commit) equivalents.set(commit, equivalent);
  }
  return equivalents;
}
