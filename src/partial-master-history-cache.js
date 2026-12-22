import { RUN_ID_GIT_FORMAT, indexRunIds, parseRunIds, resolveRunAttribution } from './orbit-run-trailer.js';
import { execGitInWorker } from './git-executor.js';
import { isChoreCommit, parsePromptNumber } from './completion-projection.js';
import { canonicalPatchProbeBackoff, findCanonicalPatchEquivalents } from './canonical-patch-equivalence.js';
import { ByteBudgetLruCache } from './byte-budget-lru.js';

const DEFAULT_TTL_MS = 60_000;
const FIELD_SEPARATOR = '\x1f';
const RECORD_SEPARATOR = '\x1e';
const COMMIT_RE = /^[0-9a-f]{7,64}$/i;
const EVIDENCE_STATUSES = new Set(['partial', 'verification_failed']);
const TERMINAL_PUBLICATION_STATES = new Set(['pushed', 'not-required', 'publication-abandoned-local-only']);
export const NEEDS_YOU_CANONICAL_EVIDENCE_CACHE_MAX_BYTES = 4 * 1024 * 1024;

function promptNumber(row) {
  return String(row?.authoritative_prompt_number || row?.prompt_number || '')
    .replace(/^#/, '').trim().toLowerCase();
}

function runCommit(row) {
  return String(row?.run_commit_hash || row?.commit_verified_hash
    || row?.reported_commit_hash || row?.integrated_commit_hash || '').trim().toLowerCase();
}

function needsCanonicalEvidence(row) {
  const status = String(row?.status || '').trim().toLowerCase();
  if (TERMINAL_PUBLICATION_STATES.has(String(row?.integration_push_state || '').trim().toLowerCase())) return false;
  if (EVIDENCE_STATUSES.has(status)) return true;
  if (String(row?.integration_push_state || '') === 'integrated-awaiting-push' && !row?.push_confirmed_at) return true;
  try {
    const reason = typeof row?.terminal_reason === 'object'
      ? row.terminal_reason : JSON.parse(row?.terminal_reason || '{}');
    return String(reason?.evidence?.verificationState || '').toLowerCase() === 'verification_failed';
  } catch { return false; }
}

function isImplementationSubject(subject) {
  return !isChoreCommit(subject) && !/^\s*(?:WIP on|index on|Revert\b)/i.test(String(subject || ''));
}

function parseMatchingCommits(stdout, wanted, runIndex) {
  const matches = new Map();
  for (const record of String(stdout || '').split(RECORD_SEPARATOR)) {
    const [rawHash, runIdField, ...subjectParts] = record.replace(/^\s+/, '').split(FIELD_SEPARATOR);
    const hash = String(rawHash || '').trim().toLowerCase();
    const subject = subjectParts.join(FIELD_SEPARATOR).trim();
    const attribution = resolveRunAttribution(parseRunIds(runIdField), runIndex, parsePromptNumber(subject));
    const { number } = attribution;
    if (attribution.conflict) continue;
    if (!wanted.has(number) || !COMMIT_RE.test(hash) || !isImplementationSubject(subject)) continue;
    const key = attribution.row ? Number(attribution.row.id) : number;
    if (!matches.has(key)) matches.set(key, { hash, subject });
  }
  return matches;
}

function succeeded(result) {
  if (!result || result?.error) return false;
  if (typeof result.ok === 'boolean') return result.ok;
  if (Number.isInteger(result.status)) return result.status === 0;
  return true;
}
function outputOf(result) { return String(result?.stdout ?? result?.output ?? result ?? ''); }

async function runExpected(runGit, cwd, args, options = {}) {
  try { return await runGit(cwd, args, options); }
  catch (error) {
    return { ok: false, status: Number.isInteger(error?.status) ? error.status : 1, stdout: error?.stdout || '', stderr: error?.stderr || error?.message || '' };
  }
}

async function defaultRunGit(cwd, args, options = {}) {
  return execGitInWorker(cwd, args, {
    encoding: 'utf8', timeout: options.timeout || 15_000,
    maxBuffer: options.maxBuffer || 16 * 1024 * 1024,
    input: options.input, label: options.label || 'needs-you-canonical-evidence',
  });
}

function normalizeBranch(value) {
  return String(value || '').trim()
    .replace(/^refs\/heads\//, '')
    .replace(/^refs\/remotes\/[^/]+\//, '')
    .replace(/^[^/]+\//, '');
}

export async function resolveNeedsYouCanonicalRef(projectRoot, projectConfig, runGit = defaultRunGit) {
  const remote = String(projectConfig?.gitPublish?.remote || '').trim() || 'origin';
  let branch = normalizeBranch(projectConfig?.gitPublish?.branch);
  const branchSource = branch ? 'gitPublish.branch' : 'origin-head';
  if (!branch) {
    const originHead = await runExpected(runGit, projectRoot, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`]);
    if (succeeded(originHead)) branch = normalizeBranch(outputOf(originHead));
    if (!branch) {
      const remoteHead = await runExpected(runGit, projectRoot, ['ls-remote', '--symref', remote, 'HEAD']);
      const match = outputOf(remoteHead).match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/m);
      if (succeeded(remoteHead) && match) branch = normalizeBranch(match[1]);
    }
  }
  if (!branch) {
    return { ok: false, remote, branch: null, canonicalRef: null, branchSource, reason: `${remote}/HEAD could not be resolved.` };
  }
  for (const canonicalRef of [`refs/remotes/${remote}/${branch}`, `refs/heads/${branch}`]) {
    const resolved = await runExpected(runGit, projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`]);
    const canonicalTip = outputOf(resolved).trim().toLowerCase();
    if (succeeded(resolved) && COMMIT_RE.test(canonicalTip)) {
      return { ok: true, remote, branch, canonicalRef, canonicalTip, branchSource };
    }
  }
  return { ok: false, remote, branch, canonicalRef: null, branchSource, reason: `Canonical branch ${branch} is unavailable locally.` };
}

function changedFilesFromNameStatus(output) {
  const added = [];
  const touched = [];
  for (const line of String(output || '').split(/\r?\n/)) {
    const [status, ...parts] = line.trim().split(/\t/);
    const path = parts.at(-1)?.replace(/\\/g, '/');
    if (!status || !path) continue;
    touched.push(path);
    if (status === 'A') added.push(path);
  }
  return { added: [...new Set(added)], touched: [...new Set(touched)] };
}

function distinctiveTokens(patch, prefix) {
  const tokens = new Set();
  for (const rawLine of String(patch || '').split(/\r?\n/)) {
    if (!rawLine.startsWith(prefix) || rawLine.startsWith(`${prefix}${prefix}${prefix}`)) continue;
    const line = rawLine.slice(1);
    for (const match of line.matchAll(/\b[A-Za-z_$][A-Za-z0-9_$]{11,}\b/g)) {
      const token = match[0];
      if (/[A-Z_$]/.test(token.slice(1)) || token.includes('_')) tokens.add(token);
    }
    for (const match of line.matchAll(/(['"`])([^\r\n]{12,}?)\1/g)) {
      const literal = match[2].trim();
      if (literal.length >= 12 && literal.length <= 160) tokens.add(literal);
    }
  }
  return [...tokens].slice(0, 32);
}

async function publicationSubstanceEvidence({ projectRoot, canonicalRef, row, runGit, canonicalFiles }) {
  const commit = runCommit(row);
  if (!COMMIT_RE.test(commit)) return { availability: 'missing-commit' };
  const [nameStatusResult, patchResult] = await Promise.all([
    runExpected(runGit, projectRoot, ['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', commit]),
    runExpected(runGit, projectRoot, ['show', '--format=', '--no-ext-diff', '--unified=0', commit], { maxBuffer: 16 * 1024 * 1024 }),
  ]);
  if (!succeeded(nameStatusResult) || !succeeded(patchResult)) return { availability: 'error', commit };
  const files = changedFilesFromNameStatus(outputOf(nameStatusResult));
  const additions = distinctiveTokens(outputOf(patchResult), '+');
  const removedTargets = distinctiveTokens(outputOf(patchResult), '-');
  // #7089 — this used to run one `git show <ref>:<path>` per touched file, so a
  // single awaiting-push row could spawn up to 64 Git processes every sweep.
  // `cat-file --batch=` streams every canonical blob out of one process; the
  // evidence below only ever asks whether a token appears in that text.
  const wantedPaths = files.touched.slice(0, 64).filter(path => canonicalFiles.has(path));
  let canonicalContent = '';
  if (wantedPaths.length > 0) {
    const batched = await runExpected(runGit, projectRoot, ['cat-file', '--batch='], {
      input: `${wantedPaths.map(path => `${canonicalRef}:${path}`).join('\n')}\n`,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (!succeeded(batched)) return { availability: 'error', commit };
    canonicalContent = outputOf(batched);
  }
  return {
    availability: 'loaded', commit, addedFiles: files.added,
    addedFilesExist: files.added.length > 0 && files.added.every(path => canonicalFiles.has(path)),
    distinctiveAdditions: additions,
    distinctiveAdditionsExist: additions.length > 0 && additions.every(token => canonicalContent.includes(token)),
    distinctiveRemovedTargets: removedTargets,
    distinctiveRemovedTargetsAbsent: removedTargets.length > 0
      && removedTargets.every(token => !canonicalContent.includes(token)),
  };
}

export function createPartialMasterHistoryCache({
  getProject, runGit = defaultRunGit, ttlMs = DEFAULT_TTL_MS,
  now = () => Date.now(), onIntegrated = async () => {}, log = () => {},
} = {}) {
  const entries = new ByteBudgetLruCache({
    maxBytes: NEEDS_YOU_CANONICAL_EVIDENCE_CACHE_MAX_BYTES,
    maxEntries: 10_000,
  });
  const inFlight = new Map();
  const keyFor = row => `${String(row?.project || '').trim()}:${Number(row?.id)}`;
  // #7089 — a project's canonical evidence is a pure function of the canonical
  // tip and the rows being asked about. The 60s sweep used to recompute the
  // whole batch every tick regardless, which is what made this the largest
  // background Git spawner on the node. These two maps let an unchanged
  // project cost exactly one `rev-parse` per sweep instead of ~15 processes.
  const settledByProject = new Map();
  const resolvedBranchByRoot = new Map();
  const ancestryByTip = new Map();

  // The remote/branch pair only changes when project config or the remote HEAD
  // changes, so re-derive it once and then re-verify the cheap part (the tip).
  async function resolveCanonical(projectRoot, projectConfig) {
    const cached = resolvedBranchByRoot.get(projectRoot);
    const configuredBranch = normalizeBranch(projectConfig?.gitPublish?.branch);
    const configuredRemote = String(projectConfig?.gitPublish?.remote || '').trim() || 'origin';
    if (cached && cached.configuredBranch === configuredBranch && cached.remote === configuredRemote) {
      const resolved = await runExpected(runGit, projectRoot, ['rev-parse', '--verify', `${cached.canonicalRef}^{commit}`]);
      const canonicalTip = outputOf(resolved).trim().toLowerCase();
      if (succeeded(resolved) && COMMIT_RE.test(canonicalTip)) {
        return { ok: true, ...cached, canonicalTip };
      }
      resolvedBranchByRoot.delete(projectRoot);
    }
    const canonical = await resolveNeedsYouCanonicalRef(projectRoot, projectConfig, runGit);
    if (canonical.ok) {
      resolvedBranchByRoot.set(projectRoot, {
        remote: canonical.remote,
        branch: canonical.branch,
        canonicalRef: canonical.canonicalRef,
        branchSource: canonical.branchSource,
        configuredBranch,
      });
    }
    return canonical;
  }

  function rowFingerprint(rows) {
    return rows
      .map(row => [
        Number(row?.id), promptNumber(row), runCommit(row), row.launch_attempt_id, row.launch_attempt_ids,
        String(row?.status || ''), String(row?.integration_push_state || ''),
        row?.push_confirmed_at ? '1' : '0',
      ].join('|'))
      .sort()
      .join('\n');
  }

  // #7570 — one pass over the rows that already hold an observed verdict for the
  // current tip. Re-stamping costs no Git, so a probe that cannot run is a
  // reason to leave existing evidence alone, never a reason to spend the sweep
  // recomputing it.
  async function restampRows(project, rows, fallback) {
    const stampedAt = now();
    for (const row of rows) {
      const cached = entries.get(keyFor(row));
      const state = cached ? cached.state : fallback(row);
      entries.set(keyFor(row), { checkedAt: stampedAt, state });
      if (state?.state === 'integrated') {
        try { await onIntegrated(row, state); }
        catch (cause) { log(`[needs-you] canonical label reconcile failed project=${project} q=${row.id}: ${cause?.message || cause}`); }
      }
    }
  }

  async function refreshProject(project, rows) {
    const projectConfig = typeof getProject === 'function' ? getProject(project) : null;
    const projectRoot = String(projectConfig?.path || '').trim();
    const wanted = new Set(rows.map(promptNumber).filter(Boolean));
    if (!projectRoot || wanted.size === 0) return;
    let error = null;
    let unavailableReason = null;
    let canonical = null;
    let matches = new Map();
    let equivalents = new Map();
    let canonicalFiles = new Set();
    const commits = [...new Set(rows.map(runCommit).filter(value => COMMIT_RE.test(value)))];
    const ancestry = new Set();
    const fingerprint = rowFingerprint(rows);
    try {
      canonical = await resolveCanonical(projectRoot, projectConfig);
      if (!canonical.ok) throw new Error(canonical.reason);
      // #7570 — a probe that could not finish is not re-attempted on the next
      // sweep. The canonical patch-identity probe against a repository that
      // cannot answer it costs its full timeout on every attempt (measured:
      // 37,948 ms against the real Image Studio repository versus a 20,000 ms
      // probe timeout), so this 60 s sweep used to pay that cost 60 times an
      // hour per project — the 185 TIMEOUT lines and 62 -> 318
      // blocked-event-loop reports/hour in the incident. While the probe's own
      // backoff is pending, this project costs one `rev-parse` (the tip check
      // above) and no further Git process at all.
      const pending = canonicalPatchProbeBackoff(projectRoot, canonical.canonicalTip);
      if (pending) {
        await restampRows(project, rows, row => ({
          state: 'checking',
          availability: 'unavailable',
          promptNumber: promptNumber(row),
          reason: `Canonical patch-identity evidence is unavailable: ${pending.reason}. `
            + `${pending.attempts} consecutive failed attempt(s); the next attempt is after `
            + `${new Date(pending.retryAt).toISOString()}.`,
        }));
        return;
      }
      // Nothing the answer depends on has moved: re-stamp the existing verdicts
      // and spend no further Git processes. The reconcile hook still runs so a
      // previously observed integration keeps retrying its label write.
      const settled = settledByProject.get(project);
      if (settled
        && settled.canonicalTip === canonical.canonicalTip
        && settled.fingerprint === fingerprint
        && rows.every(row => entries.get(keyFor(row))?.state?.availability === 'loaded')) {
        await restampRows(project, rows, row => ({
          state: 'checking', availability: 'warming', promptNumber: promptNumber(row),
          reason: 'Canonical evidence is being checked.',
        }));
        return;
      }
      // An ancestry answer is fixed once the canonical tip is fixed, so only
      // commits never checked against this tip need a Git process.
      const ancestryCacheKey = `${projectRoot}\0${canonical.canonicalTip}`;
      let ancestryForTip = ancestryByTip.get(ancestryCacheKey);
      if (!ancestryForTip) {
        ancestryForTip = new Map();
        ancestryByTip.clear();
        ancestryByTip.set(ancestryCacheKey, ancestryForTip);
      }
      const uncheckedCommits = commits.filter(commit => !ancestryForTip.has(commit));
      const runIndex = indexRunIds(rows, promptNumber);
      const grepArgs = [
        ...[...wanted].flatMap(number => [`--grep=Prompt #${number}`, `--grep=#${number}`]),
        ...[...runIndex.keys()].map(id => `--grep=Orbit-Run-Id: ${id}`),
      ];
      const [logResult, treeResult, patchMatches, ...ancestorResults] = await Promise.all([
        runGit(projectRoot, ['log', canonical.canonicalRef,
          `--format=${RECORD_SEPARATOR}%H${FIELD_SEPARATOR}${RUN_ID_GIT_FORMAT}${FIELD_SEPARATOR}%s`,
          '--fixed-strings', '--regexp-ignore-case', ...grepArgs]),
        runGit(projectRoot, ['ls-tree', '-r', '--name-only', canonical.canonicalRef]),
        findCanonicalPatchEquivalents(projectRoot, commits, canonical.canonicalRef, {
          runGit, canonicalTip: canonical.canonicalTip,
        }),
        ...uncheckedCommits.map(commit => runExpected(runGit, projectRoot, ['merge-base', '--is-ancestor', commit, canonical.canonicalRef])),
      ]);
      if (!succeeded(logResult) || !succeeded(treeResult) || patchMatches == null) throw new Error('Canonical evidence batch did not complete.');
      matches = parseMatchingCommits(outputOf(logResult), wanted, runIndex);
      canonicalFiles = new Set(outputOf(treeResult).split(/\r?\n/)
        .map(value => value.trim().replace(/\\/g, '/')).filter(Boolean));
      equivalents = patchMatches;
      uncheckedCommits.forEach((commit, index) => ancestryForTip.set(commit, succeeded(ancestorResults[index])));
      for (const commit of commits) if (ancestryForTip.get(commit)) ancestry.add(commit);
    } catch (cause) {
      error = cause;
      // #7570 — carry the probe's own reason instead of a generic message: the
      // rows below are about to report evidence unavailable, and "could not be
      // checked yet" told neither the operator nor the next reader what failed.
      const pending = canonicalPatchProbeBackoff(projectRoot, canonical?.canonicalTip);
      unavailableReason = pending
        ? `Canonical patch-identity evidence is unavailable: ${pending.reason}. `
          + `${pending.attempts} consecutive failed attempt(s); the next attempt is after `
          + `${new Date(pending.retryAt).toISOString()}.`
        : `Canonical Git history could not be checked: ${cause?.message || cause}`;
      log(`[needs-you] canonical evidence unavailable project=${project}: ${unavailableReason}`);
    }
    if (error) settledByProject.delete(project);
    else settledByProject.set(project, { canonicalTip: canonical.canonicalTip, fingerprint });

    const checkedAt = now();
    for (const row of rows) {
      const number = promptNumber(row);
      const commit = runCommit(row);
      const subjectMatch = matches.get(Number(row.id)) || matches.get(number) || null;
      const equivalentCommit = equivalents.get(commit) || null;
      const landed = !error && Boolean(subjectMatch || ancestry.has(commit) || equivalentCommit);
      let publicationEvidence = null;
      if (!error && String(row?.integration_push_state || '') === 'integrated-awaiting-push' && !row?.push_confirmed_at) {
        publicationEvidence = await publicationSubstanceEvidence({
          projectRoot, canonicalRef: canonical.canonicalRef, row, runGit, canonicalFiles,
        });
      }
      // #7570 — an observed verdict for this exact canonical tip outlives a
      // failed refresh: the tip is what the verdict is a function of, so
      // discarding it would report unknown where something was actually seen.
      // Everything else is reported unavailable with the reason — never
      // settled, never inferred from an incomplete probe.
      const observed = entries.get(keyFor(row))?.state;
      const keepObserved = Boolean(error) && observed?.availability === 'loaded'
        && observed.canonicalTip === canonical?.canonicalTip;
      const state = error
        ? (keepObserved
          ? observed
          : {
              state: 'checking', availability: 'unavailable', promptNumber: number,
              reason: unavailableReason,
            })
        : {
            state: landed ? 'integrated' : 'unintegrated', availability: 'loaded', promptNumber: number,
            commit: subjectMatch?.hash || equivalentCommit || (ancestry.has(commit) ? commit : null),
            runCommit: COMMIT_RE.test(commit) ? commit : null,
            patchEquivalentCommit: equivalentCommit,
            promptRelanded: Boolean(subjectMatch && subjectMatch.hash !== commit),
            canonicalTip: canonical.canonicalTip, canonicalRef: canonical.canonicalRef,
            canonicalBranch: canonical.branch, canonicalBranchSource: canonical.branchSource,
            projectRoot, publicationEvidence,
            reason: landed
              ? `Canonical Git history contains landed work for Prompt #${number}.`
              : `Canonical Git history has no landed work for Prompt #${number}.`,
          };
      entries.set(keyFor(row), { checkedAt, state });
      if (state.state === 'integrated') {
        try { await onIntegrated(row, state); }
        catch (cause) { log(`[needs-you] canonical label reconcile failed project=${project} q=${row.id}: ${cause?.message || cause}`); }
      }
    }
  }

  function scheduleProject(project, rows) {
    if (inFlight.has(project)) return inFlight.get(project);
    const promise = refreshProject(project, rows).finally(() => inFlight.delete(project));
    inFlight.set(project, promise);
    return promise;
  }

  function inspectRows(rows, { refresh = false } = {}) {
    const states = new Map();
    const dueByProject = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
      const pushState = String(row?.integration_push_state || '').trim().toLowerCase();
      if (pushState === 'pushed' || pushState === 'not-required') {
        states.set(Number(row.id), {
          state: 'integrated', availability: 'loaded', promptNumber: promptNumber(row),
          runCommit: runCommit(row) || null,
          reason: 'Publication settlement confirms this row left the canonical-evidence working set.',
        });
        continue;
      }
      if (pushState === 'publication-abandoned-local-only') {
        states.set(Number(row.id), {
          state: 'unintegrated', availability: 'loaded', promptNumber: promptNumber(row),
          runCommit: runCommit(row) || null,
          reason: row?.push_error || 'Publication was abandoned and the work remains local only.',
        });
        continue;
      }
      if (!needsCanonicalEvidence(row)) continue;
      const key = keyFor(row);
      const cached = entries.get(key) || null;
      states.set(Number(row.id), cached?.state || {
        state: 'checking', availability: 'warming', promptNumber: promptNumber(row),
        reason: 'Orbit is checking canonical Git history.',
      });
      if (refresh && (!cached || now() - cached.checkedAt >= ttlMs)) {
        if (!dueByProject.has(row.project)) dueByProject.set(row.project, []);
        dueByProject.get(row.project).push(row);
      }
    }
    for (const [project, projectRows] of dueByProject) void scheduleProject(project, projectRows);
    return states;
  }

  async function refreshRows(rows) {
    const byProject = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!needsCanonicalEvidence(row)) continue;
      const cached = entries.get(keyFor(row));
      if (cached && now() - cached.checkedAt < ttlMs) continue;
      if (!byProject.has(row.project)) byProject.set(row.project, []);
      byProject.get(row.project).push(row);
    }
    await Promise.all([...byProject].map(([project, projectRows]) => scheduleProject(project, projectRows)));
    return inspectRows(rows, { refresh: false });
  }

  return Object.freeze({ inspectRows, refreshRows });
}
