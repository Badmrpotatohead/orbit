import { execFile } from './managed-child-process.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MEMTRACE_CHILD_LANES, memtraceChildGovernor } from './memtrace-child-governor.js';
import { buildMemtraceResourceManagedLaunch } from './memtrace-resource-policy.js';

export const MEMTRACE_FRESHNESS_STATES = Object.freeze({
  CURRENT: 'current',
  CATCHING_UP: 'catching-up',
  STALE: 'stale',
  BLOCKED_OWNER: 'blocked-owner-mismatch',
  BLOCKED_INDEXING: 'blocked-indexing',
  SECONDARY_WARMING: 'secondary-warming',
  EXCLUDED_STORE: 'excluded-out-of-store',
});

export const MEMTRACE_FRESHNESS_PRESENTATION = Object.freeze({
  [MEMTRACE_FRESHNESS_STATES.CURRENT]: {
    label: 'Current',
    explanation: 'Up to date.',
    tone: 'green',
  },
  [MEMTRACE_FRESHNESS_STATES.CATCHING_UP]: {
    label: 'Catching up',
    explanation: 'Catching up with recent changes.',
    tone: 'amber',
  },
  [MEMTRACE_FRESHNESS_STATES.STALE]: {
    label: 'Stale',
    explanation: 'This repository is out of date and needs attention.',
    tone: 'red',
  },
  [MEMTRACE_FRESHNESS_STATES.BLOCKED_OWNER]: {
    label: 'Blocked by owner mismatch',
    explanation: 'Orbit is connected to a different workspace owner.',
    tone: 'red',
  },
  [MEMTRACE_FRESHNESS_STATES.BLOCKED_INDEXING]: {
    label: 'Blocked by indexing/lease failure',
    explanation: 'Indexing is blocked by a storage conflict.',
    tone: 'red',
  },
  [MEMTRACE_FRESHNESS_STATES.SECONDARY_WARMING]: {
    label: 'Secondary indexes warming',
    explanation: 'The graph is current; search and history details are still loading.',
    tone: 'amber',
  },
  [MEMTRACE_FRESHNESS_STATES.EXCLUDED_STORE]: {
    label: 'Outside active workspace',
    explanation: 'Outside active workspace store — has its own database',
    tone: 'blue',
  },
});

const TERMINAL_JOB_STATES = new Set(['complete', 'completed', 'done', 'success', 'succeeded']);
const FAILED_JOB_STATES = new Set(['blocked', 'cancelled', 'canceled', 'error', 'failed', 'failure']);
const STRUCTURAL_COMPLETE_STAGES = new Set([
  'api_detect',
  'api-detect',
  'cross_repo_link',
  'cross-repo-link',
  'cross_repository_linking',
  'embed',
  'embedding',
  'embeddings',
  'history',
  'replay',
  'secondary',
  'done',
  'complete',
  'completed',
]);
const SECONDARY_STAGES = new Set([
  'api_detect',
  'api-detect',
  'cross_repo_link',
  'cross-repo-link',
  'cross_repository_linking',
  'embed',
  'embedding',
  'embeddings',
  'history',
  'replay',
  'secondary',
]);
const STORAGE_CONFLICT_RE = /(?:derived|embed|embedding|history|replay|store|storage).{0,80}(?:busy|conflict|lease|lock)|(?:busy|conflict|lease|lock).{0,80}(?:derived|embed|embedding|history|replay|store|storage)/i;

// Matches Memtrace 1.2.0's store-membership refusal, e.g.:
//   "MCP error -32603: watch_directory: '...' belongs to store '...', not the
//   active store '...'; start Memtrace in that repository or add it to the
//   active workspace."
// This is a permanent, structural refusal (the repo has its own .memdb and
// will never join the active workspace store), not a transient conflict —
// callers must exclude the repo rather than retry it like a busy/lease error.
const STORE_MEMBERSHIP_RE = /belongs to store\b[\s\S]{0,300}?not the active store\b/i;

function cleanSha(value) {
  const sha = String(value || '').trim();
  return /^[0-9a-f]{7,64}$/i.test(sha) ? sha.toLowerCase() : null;
}

function firstSha(source, fields) {
  if (!source || typeof source !== 'object') return null;
  for (const field of fields) {
    const sha = cleanSha(source[field]);
    if (sha) return sha;
  }
  return null;
}

function firstValue(source, fields) {
  if (!source || typeof source !== 'object') return null;
  for (const field of fields) {
    if (source[field] !== null && source[field] !== undefined && source[field] !== '') return source[field];
  }
  return null;
}

function normalizedJobState(job) {
  return String(firstValue(job, ['status', 'state', 'result']) || '').trim().toLowerCase();
}

function normalizedJobStage(job) {
  return String(firstValue(job, ['stage', 'phase', 'current_stage', 'currentStage']) || '').trim().toLowerCase();
}

export function memtraceRepoIdentity(repo) {
  return String(firstValue(repo, ['repo_id', 'repoId', 'id', 'slug', 'name', 'display_name', 'displayName']) || '').trim() || null;
}

export function memtraceRepoPath(repo) {
  return String(firstValue(repo, ['path', 'repo_path', 'repoPath', 'root_path', 'rootPath', 'workspace_path', 'workspacePath', 'absolute_path', 'absolutePath']) || '').trim() || null;
}

export function memtraceRepoBranch(repo) {
  return String(firstValue(repo, ['current_branch', 'currentBranch', 'branch_name', 'branchName', 'branch']) || 'main').trim() || 'main';
}

function evidenceAt(source) {
  return firstValue(source, [
    'graph_head_at', 'graphHeadAt', 'structural_completed_at', 'structuralCompletedAt',
    'completed_at', 'completedAt', 'updated_at', 'updatedAt', 'created_at', 'createdAt',
    'reference_time', 'referenceTime',
  ]) || null;
}

function jobMatchesRepoBranch(job, repoId, branch) {
  const jobRepoId = memtraceRepoIdentity(job) || String(firstValue(job, ['repository_id', 'repositoryId']) || '').trim();
  const jobBranch = String(firstValue(job, ['branch', 'branch_name', 'branchName']) || '').trim();
  if (jobRepoId && repoId && jobRepoId.toLowerCase() !== repoId.toLowerCase()) return false;
  if (jobBranch && branch && jobBranch !== branch) return false;
  return true;
}

function episodeMatchesRepoBranch(episode, repoId, branch) {
  const episodeRepoId = memtraceRepoIdentity(episode) || String(firstValue(episode, ['repository_id', 'repositoryId']) || '').trim();
  const episodeBranch = String(firstValue(episode, ['branch', 'branch_name', 'branchName']) || '').trim();
  if (episodeRepoId && repoId && episodeRepoId.toLowerCase() !== repoId.toLowerCase()) return false;
  if (episodeBranch && branch && episodeBranch !== branch) return false;
  return true;
}

export function jobHasStructuralGraph(job) {
  if (!job || typeof job !== 'object') return false;
  if (job.structural_complete === true || job.structuralComplete === true || job.graph_persisted === true || job.graphPersisted === true) return true;
  const state = normalizedJobState(job);
  if (TERMINAL_JOB_STATES.has(state)) return true;
  return STRUCTURAL_COMPLETE_STAGES.has(normalizedJobStage(job));
}

export function jobHasSecondaryWork(job) {
  if (!job || typeof job !== 'object') return false;
  const state = normalizedJobState(job);
  if (TERMINAL_JOB_STATES.has(state) || FAILED_JOB_STATES.has(state)) return false;
  if (job.secondary_complete === false || job.secondaryComplete === false) return true;
  return SECONDARY_STAGES.has(normalizedJobStage(job));
}

export function extractProvenGraphHead({ repo = null, jobs = [], episodes = [], branch = null } = {}) {
  const repoId = memtraceRepoIdentity(repo);
  const repoBranch = branch || memtraceRepoBranch(repo);
  const direct = firstSha(repo, ['graph_head_sha', 'graphHeadSha']);
  if (direct) {
    const secondaryJob = (Array.isArray(jobs) ? jobs : [])
      .find(job => jobMatchesRepoBranch(job, repoId, repoBranch) && jobHasSecondaryWork(job));
    return {
      sha: direct,
      at: evidenceAt(repo),
      source: 'graph-head',
      secondaryWarming: !!secondaryJob || repo?.needs_replay === true || repo?.needsReplay === true || repo?.secondary_indexes_warming === true || repo?.secondaryIndexesWarming === true,
    };
  }

  const matchingJobs = (Array.isArray(jobs) ? jobs : [])
    .filter(job => jobMatchesRepoBranch(job, repoId, repoBranch))
    .filter(jobHasStructuralGraph)
    .sort((a, b) => Date.parse(evidenceAt(b) || 0) - Date.parse(evidenceAt(a) || 0));
  for (const job of matchingJobs) {
    const sha = firstSha(job, ['graph_head_sha', 'graphHeadSha', 'target_head_sha', 'targetHeadSha', 'git_head_sha', 'gitHeadSha', 'head_sha', 'headSha', 'commit_sha', 'commitSha']);
    if (sha) return { sha, at: evidenceAt(job), source: 'job', secondaryWarming: jobHasSecondaryWork(job) };
  }

  const matchingEpisodes = (Array.isArray(episodes) ? episodes : [])
    .filter(episode => episodeMatchesRepoBranch(episode, repoId, repoBranch))
    .sort((a, b) => Date.parse(evidenceAt(b) || 0) - Date.parse(evidenceAt(a) || 0));
  for (const episode of matchingEpisodes) {
    const sourceType = String(firstValue(episode, ['source_type', 'sourceType', 'kind', 'type']) || '').toLowerCase();
    const sha = sourceType === 'working_tree'
      ? firstSha(episode, ['base_commit_sha', 'baseCommitSha', 'git_head_sha', 'gitHeadSha', 'head_sha', 'headSha'])
      : firstSha(episode, ['commit_sha', 'commitSha', 'source_id', 'sourceId', 'git_head_sha', 'gitHeadSha', 'head_sha', 'headSha']);
    if (sha) return { sha, at: evidenceAt(episode), source: 'episode', secondaryWarming: false, workingTree: sourceType === 'working_tree' };
  }
  return { sha: null, at: null, source: 'none', secondaryWarming: false };
}

function baseStatus(state, repo, overrides = {}) {
  const presentation = MEMTRACE_FRESHNESS_PRESENTATION[state];
  return {
    state,
    label: presentation.label,
    explanation: presentation.explanation,
    tone: presentation.tone,
    repoId: memtraceRepoIdentity(repo),
    repository: firstValue(repo, ['display_name', 'displayName', 'name', 'repo_id', 'repoId']) || memtraceRepoIdentity(repo),
    path: memtraceRepoPath(repo),
    branch: memtraceRepoBranch(repo),
    ...overrides,
  };
}

export async function evaluateMemtraceFreshness({
  repo,
  gitHead,
  jobs = [],
  episodes = [],
  isAncestor = defaultIsGitAncestor,
} = {}) {
  const head = cleanSha(gitHead);
  const evidence = extractProvenGraphHead({ repo, jobs, episodes });
  if (!head) {
    return baseStatus(MEMTRACE_FRESHNESS_STATES.STALE, repo, {
      graphHeadSha: evidence.sha,
      graphHeadAt: evidence.at,
      explanation: 'Orbit could not read this repository’s Git HEAD, so graph freshness cannot be proven.',
    });
  }
  if (!evidence.sha) {
    return baseStatus(MEMTRACE_FRESHNESS_STATES.STALE, repo, {
      gitHeadSha: head,
      graphHeadSha: null,
      graphHeadAt: null,
      evidenceSource: evidence.source,
      explanation: 'Memtrace has no graph-head SHA or completed job/episode evidence for this repository.',
    });
  }
  if (evidence.sha === head) {
    const state = evidence.secondaryWarming
      ? MEMTRACE_FRESHNESS_STATES.SECONDARY_WARMING
      : MEMTRACE_FRESHNESS_STATES.CURRENT;
    return baseStatus(state, repo, {
      gitHeadSha: head,
      graphHeadSha: evidence.sha,
      graphHeadAt: evidence.at,
      evidenceSource: evidence.source,
      watcherMaintained: evidence.workingTree === true,
    });
  }

  const repoPath = memtraceRepoPath(repo);
  let graphBehind = true;
  try {
    graphBehind = await isAncestor(repoPath, evidence.sha, head);
  } catch {
    graphBehind = true;
  }
  return baseStatus(MEMTRACE_FRESHNESS_STATES.STALE, repo, {
    gitHeadSha: head,
    graphHeadSha: evidence.sha,
    graphHeadAt: evidence.at,
    evidenceSource: evidence.source,
    graphBehind,
    explanation: graphBehind
      ? MEMTRACE_FRESHNESS_PRESENTATION[MEMTRACE_FRESHNESS_STATES.STALE].explanation
      : 'Git HEAD and the proven Memtrace graph head have diverged; targeted catch-up is required.',
  });
}

function execGit(args, cwd, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'utf8', timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve(String(stdout || '').trim());
    });
  });
}

export async function defaultReadGitHead(repoPath) {
  if (!repoPath) return null;
  return cleanSha(await execGit(['rev-parse', 'HEAD'], repoPath));
}

export async function defaultIsGitAncestor(repoPath, olderSha, newerSha) {
  if (!repoPath || !cleanSha(olderSha) || !cleanSha(newerSha)) return false;
  try {
    await execGit(['merge-base', '--is-ancestor', olderSha, newerSha], repoPath);
    return true;
  } catch (error) {
    if (Number(error?.code) === 1) return false;
    throw error;
  }
}

export function isMemtraceStorageConflict(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value || {});
  return STORAGE_CONFLICT_RE.test(text);
}

export function isMemtraceStoreMembershipError(value) {
  const text = typeof value === 'string' ? value : (value?.message || JSON.stringify(value || {}));
  return STORE_MEMBERSHIP_RE.test(text);
}

function sleep(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function parseToolPayload(result) {
  if (result?.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  const blocks = Array.isArray(result?.content) ? result.content : [];
  for (const block of blocks) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    try { return JSON.parse(block.text); } catch { /* keep looking */ }
  }
  return result && typeof result === 'object' ? result : {};
}

function jobIdsFromPayload(payload) {
  const values = [payload?.job_id, payload?.jobId]
    .concat(Array.isArray(payload?.job_ids) ? payload.job_ids : [])
    .concat(Array.isArray(payload?.jobIds) ? payload.jobIds : [])
    .concat(Array.isArray(payload?.jobs) ? payload.jobs.map(job => job?.job_id || job?.jobId || job?.id) : []);
  return [...new Set(values.filter(Boolean).map(String))];
}

function ownerMismatchError(message) {
  const error = new Error(message);
  error.code = 'MEMTRACE_OWNER_MISMATCH';
  return error;
}

function ownerVerificationFailure(log, stage, observation, fallbackPrecondition = 'identity') {
  const precondition = String(observation?.failedPrecondition || observation?.kind || fallbackPrecondition);
  const details = {
    stage,
    precondition,
    state: observation?.state || 'unavailable',
    ownerPid: Number(observation?.ownerPid) || null,
    identityEvidence: observation?.identityEvidence || null,
  };
  try { log(`[memtrace] owner verification failed: ${JSON.stringify(details)}`); } catch { /* logging is diagnostic only */ }
  return details;
}

async function observeVerifiedOwner(verifyOwner, { log, stage }) {
  let observation;
  try {
    observation = await verifyOwner();
  } catch (error) {
    const details = ownerVerificationFailure(log, stage, { state: 'unavailable', kind: 'probe' }, 'probe');
    const mismatch = ownerMismatchError(`Memtrace owner verification failed during ${stage}: ${error?.message || 'live probe failed'}.`);
    mismatch.ownerVerification = details;
    throw mismatch;
  }
  if (observation?.state !== 'correct') {
    const details = ownerVerificationFailure(log, stage, observation);
    const mismatch = ownerMismatchError(observation?.message || 'Orbit could not verify the live Memtrace workspace owner.');
    mismatch.ownerVerification = details;
    throw mismatch;
  }
  return observation;
}

function indexingBlockedError(message, evidence = null) {
  const error = new Error(message);
  error.code = 'MEMTRACE_INDEXING_BLOCKED';
  error.evidence = evidence;
  return error;
}

function storeExcludedError(message, evidence = null) {
  const error = new Error(message);
  error.code = 'MEMTRACE_STORE_EXCLUDED';
  error.evidence = evidence;
  return error;
}

/**
 * Health signals that mean the Memtrace backend is still doing its own warmup
 * work (cache rebuild, embedding, startup indexing). Catch-up deliberately
 * waits for these to clear so a reconcile cycle does not collide with the
 * daemon's startup burst. Unknown or unreadable health is NOT treated as busy:
 * catch-up must never be silently disabled by a probe failure.
 */
export function isMemtraceBackendBusy(health) {
  if (!health || typeof health !== 'object') return false;
  for (const flag of ['indexing', 'busy', 'warming', 'warming_up', 'warmingUp', 'rebuilding', 'embedding', 'startup_indexing', 'startupIndexing']) {
    if (health[flag] === true) return true;
  }
  const state = String(firstValue(health, ['status', 'state', 'phase']) || '').trim().toLowerCase();
  if (['warming', 'warming_up', 'warming-up', 'starting', 'startup', 'indexing', 'busy', 'rebuilding'].includes(state)) return true;
  for (const counter of ['active_jobs', 'activeJobs', 'running_jobs', 'runningJobs', 'queue_depth', 'queueDepth', 'pending_jobs', 'pendingJobs']) {
    const value = Number(health[counter]);
    if (Number.isFinite(value) && value > 0) return true;
  }
  return false;
}

function mapMemtraceOperationError(error) {
  if (error?.code) return error;
  if (isMemtraceStoreMembershipError(error?.message || error)) {
    return storeExcludedError(error?.message || 'This repository belongs to a different Memtrace store than the active workspace.', error);
  }
  if (isMemtraceStorageConflict(error?.message || error)) {
    return indexingBlockedError(error?.message || 'Memtrace indexing is blocked by a storage conflict.', error);
  }
  return error;
}

/**
 * Open ONE owner-routed `memtrace mcp` client and hand back a session that can
 * service every repository in a reconcile cycle sequentially.
 *
 * The single-client contract is the point: the previous per-repository spawn
 * attached ~23 clients in 17 seconds once the upstream MCP handshake was fixed.
 * Admission goes through the shared child governor, so the process cap is
 * enforced centrally rather than by each caller, and the spawned child is
 * tracked for a guaranteed force-kill on every exit path.
 */
export async function openOwnerRoutedMemtraceSession({
  command,
  commandArgs = [],
  installationSource = null,
  cwd,
  env = process.env,
  workspaceMode = 'named',
  workspaceName,
  workspacePath = null,
  repositories = [],
  // Repo ids (any case) already known to belong to a different Memtrace
  // store from a prior cycle. Never re-attempted: Memtrace's refusal cannot
  // change without an operator action outside Orbit, so re-probing every
  // cycle would just be log spam and wasted round trips.
  excludedRepoIds = [],
  verifyOwner,
  clientFactory = null,
  connectTimeoutMs = 15_000,
  toolTimeoutMs = 60_000,
  jobPollIntervalMs = 2_000,
  jobPollLimit = 150,
  derivedLeaseRetryLimit = 3,
  sleepFn = sleep,
  log = () => {},
  governor = memtraceChildGovernor,
  governorLane = MEMTRACE_CHILD_LANES.CATCH_UP,
  leaseTimeoutMs = null,
  leaseWaitMs = null,
} = {}) {
  if (!command || !['packaged', 'orbit-local'].includes(installationSource)) {
    throw indexingBlockedError('Orbit’s packaged Memtrace installation is unavailable; global Memtrace is not an allowed catch-up path.');
  }
  const normalizedWorkspaceMode = workspaceMode === 'parent' ? 'parent' : 'named';
  if (normalizedWorkspaceMode === 'named' && !workspaceName) {
    const details = ownerVerificationFailure(log, 'before-attach', { state: 'inconclusive', kind: 'workspaceName' }, 'workspaceName');
    const mismatch = ownerMismatchError('A named Memtrace workspace is required for owner-routed catch-up.');
    mismatch.ownerVerification = details;
    throw mismatch;
  }
  const operationCwd = normalizedWorkspaceMode === 'parent' ? workspacePath : cwd;
  if (normalizedWorkspaceMode === 'parent' && !operationCwd) {
    const details = ownerVerificationFailure(log, 'before-attach', { state: 'inconclusive', kind: 'workspacePath' }, 'workspacePath');
    const mismatch = ownerMismatchError('The parent Memtrace workspace root is required for owner-routed catch-up.');
    mismatch.ownerVerification = details;
    throw mismatch;
  }
  if (typeof verifyOwner !== 'function') {
    const details = ownerVerificationFailure(log, 'before-attach', { state: 'unavailable', kind: 'verifyOwner' }, 'verifyOwner');
    const mismatch = ownerMismatchError('Live Memtrace owner verification is unavailable.');
    mismatch.ownerVerification = details;
    throw mismatch;
  }

  // The live workspace identity is the authority. Port-owner PID resolution is
  // useful diagnostics, but a slow CIM/netstat scan must not turn an otherwise
  // proven live identity into a false foreign-owner block.
  const before = await observeVerifiedOwner(verifyOwner, { log, stage: 'before-attach' });

  const childEnv = { ...env };
  delete childEnv.MEMTRACE_ALLOW_FOREIGN_INSTALL_WRITES;
  delete childEnv.MEMTRACE_NO_REPLAY;
  delete childEnv.MEMTRACE_SKIP_EMBED;
  delete childEnv.MEMTRACE_NO_EMBED;
  childEnv.MEMTRACE_OWNER_ATTACH = '1';
  const clientArgs = normalizedWorkspaceMode === 'named'
    ? [...commandArgs, 'mcp', '--workspace', workspaceName]
    : [...commandArgs, 'mcp'];
  const managedLaunch = buildMemtraceResourceManagedLaunch(command, clientArgs, { env: childEnv });

  const lease = await governor.acquire(governorLane, {
    label: 'memtrace owner-routed mcp client',
    timeoutMs: leaseTimeoutMs,
    waitMs: leaseWaitMs,
  });

  let client;
  let transport;
  let closed = false;
  const teardown = async (reason) => {
    if (closed) return;
    closed = true;
    try { await client?.close?.(); } catch { /* best effort */ }
    try { await transport?.close?.(); } catch { /* best effort */ }
    // The governor force-kills the tracked pid if the graceful close left it
    // alive, so no exit path can leak a `memtrace mcp` child.
    await governor.release(lease, reason);
  };

  try {
    if (clientFactory) {
      ({ client, transport } = await clientFactory({
        command: managedLaunch.command,
        args: managedLaunch.args,
        cwd: operationCwd,
        env: childEnv,
      }));
      lease.track(transport);
    } else {
      client = new Client({ name: 'orbit-freshness-reconciler', version: '1.0.0' }, { capabilities: {} });
      transport = new StdioClientTransport({
        command: managedLaunch.command,
        args: managedLaunch.args,
        cwd: operationCwd,
        env: childEnv,
        stderr: 'pipe',
      });
      // Track before connect: a handshake that hangs must still leave the
      // spawned pid reachable for the timeout kill.
      lease.track(transport);
      await client.connect(transport, { timeout: connectTimeoutMs });
    }

    const after = await observeVerifiedOwner(verifyOwner, { log, stage: 'after-attach' });
    const beforePid = Number(before?.ownerPid) || null;
    const afterPid = Number(after?.ownerPid) || null;
    if (beforePid && afterPid && afterPid !== beforePid) {
      const details = ownerVerificationFailure(log, 'after-attach', {
        ...after,
        failedPrecondition: 'ownerPidChanged',
      }, 'ownerPidChanged');
      const mismatch = ownerMismatchError('The live Memtrace workspace owner changed while Orbit was attaching the catch-up client.');
      mismatch.ownerVerification = details;
      throw mismatch;
    }

    const listed = await client.listTools({}, { timeout: connectTimeoutMs });
    const toolNames = new Set((Array.isArray(listed?.tools) ? listed.tools : []).map(tool => tool?.name));
    for (const required of ['list_watched_paths', 'watch_directory']) {
      if (!toolNames.has(required)) throw indexingBlockedError(`The live Memtrace owner does not expose ${required}.`);
    }

    const watchedPayload = parseToolPayload(await client.callTool(
      { name: 'list_watched_paths', arguments: {} },
      undefined,
      { timeout: toolTimeoutMs },
    ));
    const watched = Array.isArray(watchedPayload) ? watchedPayload
      : (Array.isArray(watchedPayload?.paths) ? watchedPayload.paths : (Array.isArray(watchedPayload?.watched_paths) ? watchedPayload.watched_paths : []));
    const watchedKeys = new Set(watched.map(item => `${String(item?.repo_id || item?.repoId || '').toLowerCase()}\0${String(item?.branch || 'main')}`));
    // A single repository's watch failure must never abort the whole session:
    // that would block catch-up for every OTHER repository sharing this one
    // owner-routed client for the cycle. Isolate per repo and keep going; a
    // store-membership refusal (a repo with its own .memdb, permanently
    // outside this workspace) is classified separately from any other error
    // so callers can exclude it instead of treating it as a transient failure.
    const knownExcludedIds = new Set(
      (Array.isArray(excludedRepoIds) ? excludedRepoIds : Array.from(excludedRepoIds || []))
        .map(id => String(id || '').toLowerCase())
        .filter(Boolean),
    );
    const excludedRepos = [];
    const watchFailures = [];
    for (const repo of repositories) {
      const repoId = memtraceRepoIdentity(repo);
      const repoPath = memtraceRepoPath(repo);
      const branch = memtraceRepoBranch(repo);
      if (!repoId || !repoPath) continue;
      if (knownExcludedIds.has(repoId.toLowerCase())) continue;
      if (watchedKeys.has(`${repoId.toLowerCase()}\0${branch}`)) continue;
      try {
        await client.callTool(
          { name: 'watch_directory', arguments: { path: repoPath, repo_id: repoId, branch } },
          undefined,
          { timeout: toolTimeoutMs },
        );
      } catch (error) {
        if (isMemtraceStoreMembershipError(error)) {
          excludedRepos.push({ repoId, path: repoPath, branch, message: error?.message || String(error) });
        } else {
          watchFailures.push({ repoId, path: repoPath, branch, error });
        }
      }
    }

    const runIndex = async (indexRequest) => {
      for (const required of ['index_directory', 'check_job_status']) {
        if (!toolNames.has(required)) throw indexingBlockedError(`The live Memtrace owner does not expose ${required}.`);
      }
      const indexResult = await client.callTool({
        name: 'index_directory',
        arguments: {
          path: indexRequest.path,
          repo_id: indexRequest.repoId,
          branch: indexRequest.branch,
          incremental: true,
          clear_existing: false,
          skip_embed: false,
          defer_replay: false,
        },
      }, undefined, { timeout: toolTimeoutMs });
      const indexPayload = parseToolPayload(indexResult);
      if (indexResult?.isError || indexPayload?.ok === false) {
        const message = indexPayload?.error || indexPayload?.message || 'Memtrace rejected incremental catch-up.';
        throw indexingBlockedError(message, indexPayload);
      }
      const jobIds = jobIdsFromPayload(indexPayload);
      if (!jobIds.length) {
        return { ok: true, ownerPid: beforePid, structuralComplete: true, secondaryWarming: false, jobs: [] };
      }

      const jobs = [];
      for (const jobId of jobIds) {
        let latest = null;
        let derivedLeaseConflicts = 0;
        for (let poll = 0; poll < jobPollLimit; poll += 1) {
          const statusResult = await client.callTool(
            { name: 'check_job_status', arguments: { job_id: jobId } },
            undefined,
            { timeout: toolTimeoutMs },
          );
          latest = parseToolPayload(statusResult);
          const state = normalizedJobState(latest);
          if (statusResult?.isError || FAILED_JOB_STATES.has(state) || latest?.ok === false) {
            const message = latest?.error || latest?.message || `Memtrace indexing job ${jobId} failed.`;
            throw indexingBlockedError(message, latest);
          }
          // Lease conflicts can surface before or after structural persistence
          // (persist, embed, replay, or cross-repo linking). Bound all of them;
          // do not let an early persist conflict fall through to the much longer
          // generic job poll window.
          if (isMemtraceStorageConflict(latest)) {
            derivedLeaseConflicts += 1;
            if (derivedLeaseConflicts >= Math.max(1, Number(derivedLeaseRetryLimit) || 3)) {
              throw indexingBlockedError(`Memtrace indexing job ${jobId} is blocked by a derived-store lease conflict.`, latest);
            }
            await sleepFn(jobPollIntervalMs);
            continue;
          }
          if (jobHasStructuralGraph(latest)) break;
          await sleepFn(jobPollIntervalMs);
        }
        if (!jobHasStructuralGraph(latest)) {
          const detail = latest ? JSON.stringify(latest) : 'no job evidence';
          throw indexingBlockedError(`Memtrace indexing job ${jobId} did not finish structural persistence within the retry window: ${detail}`, latest);
        }
        jobs.push({ ...latest, job_id: latest?.job_id || latest?.jobId || jobId });
      }
      return {
        ok: true,
        ownerPid: beforePid,
        structuralComplete: true,
        secondaryWarming: jobs.some(jobHasSecondaryWork),
        jobs,
      };
    };

    return {
      ok: true,
      ownerPid: beforePid,
      watchersRestored: true,
      toolNames,
      lease,
      excludedRepos,
      watchFailures,
      get closed() { return closed; },
      async requestIncrementalIndex(indexRequest) {
        if (closed) throw indexingBlockedError('The owner-routed Memtrace catch-up session is already closed.');
        try {
          // A lease timeout kills the child underneath us; surface that instead
          // of hanging on a dead transport.
          return await Promise.race([runIndex(indexRequest), lease.expired]);
        } catch (error) {
          throw mapMemtraceOperationError(error);
        }
      },
      close: (reason = 'session-close') => teardown(reason),
    };
  } catch (error) {
    await teardown('session-open-failed');
    throw mapMemtraceOperationError(error);
  }
}

/**
 * One-shot owner-routed operation: open a session, optionally run a single
 * incremental index, then shut the client down. Prefer
 * `openOwnerRoutedMemtraceSession` when more than one repository is involved.
 */
export async function runOwnerRoutedMemtraceOperation(options = {}) {
  const { indexRequest = null } = options;
  const session = await openOwnerRoutedMemtraceSession(options);
  try {
    if (!indexRequest) return { ok: true, ownerPid: session.ownerPid, watchersRestored: true };
    return await session.requestIncrementalIndex(indexRequest);
  } finally {
    await session.close('one-shot-complete');
  }
}

export class MemtraceFreshnessReconciler {
  constructor({
    readGitHead = defaultReadGitHead,
    isAncestor = defaultIsGitAncestor,
    readFallbackEvidence = async () => ({ jobs: [], episodes: [] }),
    refreshRepository,
    requestIncrementalIndex,
    openIndexSession = null,
    waitForBackendIdle = null,
    onStatus = () => {},
    retryLimit = 3,
    maxPasses = 2,
    baseBackoffMs = 1_000,
    maxBackoffMs = 15_000,
    failureCooldownMs = 300_000,
    maxFailureCooldownMs = 1_800_000,
    now = () => Date.now(),
    sleepFn = sleep,
    log = () => {},
  } = {}) {
    this.readGitHead = readGitHead;
    this.isAncestor = isAncestor;
    this.readFallbackEvidence = readFallbackEvidence;
    this.refreshRepository = refreshRepository;
    this.requestIncrementalIndex = requestIncrementalIndex;
    this.openIndexSession = openIndexSession;
    this.waitForBackendIdle = waitForBackendIdle;
    this.onStatus = onStatus;
    this.retryLimit = Math.max(1, Number(retryLimit) || 3);
    this.maxPasses = Math.max(1, Number(maxPasses) || 2);
    this.baseBackoffMs = Math.max(1, Number(baseBackoffMs) || 1_000);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, Number(maxBackoffMs) || 15_000);
    this.failureCooldownMs = Math.max(0, Number(failureCooldownMs) || 0);
    this.maxFailureCooldownMs = Math.max(this.failureCooldownMs, Number(maxFailureCooldownMs) || 0);
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.sleepFn = sleepFn;
    this.log = typeof log === 'function' ? log : () => {};
    this._statuses = new Map();
    this._inFlight = new Map();
    this._catchUpFailures = new Map();
    this._cycleActive = false;
    // Repositories that Memtrace has told us belong to a different store (a
    // structural, permanent refusal, not a transient failure). Excluded once,
    // for the lifetime of this reconciler instance: never retried, never
    // counted toward the degraded/backoff failure path.
    this._excludedRepos = new Map();
    this._excludedRepoIds = new Set();
  }

  snapshot() {
    return { repositories: Array.from(this._statuses.values()) };
  }

  _setStatus(key, status) {
    this._statuses.set(key, status);
    this.onStatus(this.snapshot(), status);
    return status;
  }

  async _evidenceFor(repo) {
    try {
      return await this.readFallbackEvidence(repo) || { jobs: [], episodes: [] };
    } catch (error) {
      return { jobs: [], episodes: [], error: error?.message || String(error) };
    }
  }

  async inspect(repo) {
    const path = memtraceRepoPath(repo);
    const gitHead = await this.readGitHead(path, memtraceRepoBranch(repo));
    const evidence = await this._evidenceFor(repo);
    return evaluateMemtraceFreshness({
      repo,
      gitHead,
      jobs: evidence.jobs,
      episodes: evidence.episodes,
      isAncestor: this.isAncestor,
    });
  }

  async reconcile(repos, { workspaceIdentity = { state: 'correct' }, source = 'periodic' } = {}) {
    const list = Array.isArray(repos) ? repos : [];
    if (workspaceIdentity?.state !== 'correct') {
      for (const repo of list) {
        const key = `${memtraceRepoIdentity(repo) || memtraceRepoPath(repo)}:${memtraceRepoBranch(repo)}`;
        this._setStatus(key, baseStatus(MEMTRACE_FRESHNESS_STATES.BLOCKED_OWNER, repo, {
          source,
          explanation: workspaceIdentity?.message || MEMTRACE_FRESHNESS_PRESENTATION[MEMTRACE_FRESHNESS_STATES.BLOCKED_OWNER].explanation,
        }));
      }
      return this.snapshot();
    }

    // Inspection is cheap (one HTTP read plus `git rev-parse`) so it stays
    // parallel. Catch-up is not: it attaches a `memtrace mcp` child, so the
    // whole cycle runs through ONE client, one repository at a time.
    const inspections = await Promise.all(list.map(async repo => ({
      repo,
      key: `${memtraceRepoIdentity(repo) || memtraceRepoPath(repo)}:${memtraceRepoBranch(repo)}`,
      inspected: await this.inspect(repo),
    })));

    const stale = [];
    for (const entry of inspections) {
      // A repository already catching up keeps its live status: a fresh
      // inspection during indexing reads as stale and would flicker the panel
      // backwards. Record the newer trigger for the bounded follow-up pass.
      const inFlight = this._inFlight.get(entry.key);
      if (inFlight) {
        inFlight.followUpRequested = true;
        continue;
      }
      // A repository already known to belong to a different store never goes
      // through freshness evaluation again: it is neither current nor stale,
      // it is simply not a member of this workspace's index.
      const excluded = this._excludedRepos.get(entry.key);
      if (excluded) {
        this._setStatus(entry.key, this._excludedStatusFor(entry.repo, excluded, source));
        continue;
      }
      this._setStatus(entry.key, { ...entry.inspected, source });
      if (entry.inspected.state === MEMTRACE_FRESHNESS_STATES.STALE) stale.push(entry);
    }

    const canCatchUp = typeof this.requestIncrementalIndex === 'function' || typeof this.openIndexSession === 'function';
    if (!stale.length || !canCatchUp) return this.snapshot();

    const eligible = stale.filter(entry => this._catchUpEligible(entry, source));
    if (!eligible.length) return this.snapshot();

    // Cycles never overlap. Without this a second trigger would queue behind the
    // first on the child governor and the backlog, not the process count, would
    // become the failure mode.
    if (this._cycleActive) {
      this.log(`[memtrace] a catch-up cycle is already running; ${source} trigger deferred to the next cycle`);
      return this.snapshot();
    }
    this._cycleActive = true;

    // Stagger the cycle behind the daemon's own warmup so catch-up does not
    // collide with a cache rebuild or embedding pass. A known-busy backend
    // defers the cycle; the next periodic trigger will inspect it again.
    if (typeof this.waitForBackendIdle === 'function') {
      try {
        const idle = await this.waitForBackendIdle({ source, repositories: eligible.map(entry => entry.repo) });
        if (idle === false) {
          this.log(`[memtrace] freshness catch-up deferred because the backend is still busy (${source})`);
          this._cycleActive = false;
          return this.snapshot();
        }
      } catch (error) {
        this.log(`[memtrace] backend readiness probe failed before catch-up: ${error?.message || error}`);
      }
    }

    let session = null;
    try {
      if (typeof this.openIndexSession === 'function') {
        try {
          session = await this.openIndexSession({
            source,
            repositories: list,
            stale: eligible.map(entry => entry.repo),
            excludedRepoIds: this.excludedRepoIds(),
          });
        } catch (error) {
          if (error?.code === 'MEMTRACE_STORE_EXCLUDED' || isMemtraceStoreMembershipError(error?.message || error)) {
            // Should not normally happen — the session isolates per-repo watch
            // failures internally — but a caller-supplied openIndexSession may
            // still surface this shape directly. Treat it the same way.
            for (const entry of eligible) this._markExcluded(entry.key, entry.repo, error.message, source);
          } else {
            for (const entry of eligible) this._recordCatchUpOutcome(entry.key, this._blockedStatusFor(entry, error, source));
          }
          return this.snapshot();
        }
      }
      this._applySessionExclusions(session, inspections, source);
      const runnable = eligible.filter(entry => !this._excludedRepos.has(entry.key));
      for (const entry of runnable) {
        await this._scheduleCatchUp(entry.key, entry.repo, entry.inspected, source, session);
      }
    } finally {
      this._cycleActive = false;
      try { await session?.close?.('reconcile-cycle-complete'); } catch { /* best effort */ }
    }
    return this.snapshot();
  }

  _excludedStatusFor(repo, record, source) {
    return baseStatus(MEMTRACE_FRESHNESS_STATES.EXCLUDED_STORE, repo, {
      explanation: MEMTRACE_FRESHNESS_PRESENTATION[MEMTRACE_FRESHNESS_STATES.EXCLUDED_STORE].explanation,
      excludedReason: record?.reason || 'store-membership',
      excludedAt: record?.excludedAt || null,
      source,
    });
  }

  _markExcluded(key, repo, message, source) {
    const record = this._excludedRepos.get(key) || {
      reason: 'store-membership',
      message,
      excludedAt: new Date(this.now()).toISOString(),
    };
    this._excludedRepos.set(key, record);
    const repoId = memtraceRepoIdentity(repo);
    if (repoId) this._excludedRepoIds.add(repoId.toLowerCase());
    // An excluded repo is not a failing one: it must never accrue a widening
    // cooldown or count toward the degraded/backoff path.
    this._catchUpFailures.delete(key);
    return this._setStatus(key, this._excludedStatusFor(repo, record, source));
  }

  /**
   * Fold the store-membership refusals the session's watcher-restore loop
   * already discovered (isolated per repo — see `openOwnerRoutedMemtraceSession`)
   * into this reconciler's permanent exclusion list, so the catch-up loop below
   * never attempts `index_directory` for them.
   */
  _applySessionExclusions(session, inspections, source) {
    const excludedFromSession = Array.isArray(session?.excludedRepos) ? session.excludedRepos : [];
    for (const item of excludedFromSession) {
      const wantedId = String(item?.repoId || '').toLowerCase();
      const entry = inspections.find(candidate => (
        String(memtraceRepoIdentity(candidate.repo) || '').toLowerCase() === wantedId
        && memtraceRepoBranch(candidate.repo) === item.branch
      ));
      if (!entry) continue;
      this._markExcluded(entry.key, entry.repo, item.message, source);
    }
  }

  /** Repo ids Memtrace has told us belong to a different store, lowercase. */
  excludedRepoIds() {
    return Array.from(this._excludedRepoIds);
  }

  isRepoIdExcluded(repoId) {
    return this._excludedRepoIds.has(String(repoId || '').toLowerCase());
  }

  /**
   * A repository whose catch-up failed is not retried again in the same cycle,
   * and stays in a widening cooldown across cycles. The cooldown is visible in
   * the status text: catch-up is deferred, never silently disabled.
   */
  _catchUpEligible(entry, source) {
    const record = this._catchUpFailures.get(entry.key);
    if (!record || !record.nextEligibleAt) return true;
    const now = this.now();
    if (now >= record.nextEligibleAt) return true;
    const seconds = Math.ceil((record.nextEligibleAt - now) / 1000);
    this._setStatus(entry.key, baseStatus(MEMTRACE_FRESHNESS_STATES.BLOCKED_INDEXING, entry.repo, {
      gitHeadSha: entry.inspected.gitHeadSha,
      graphHeadSha: entry.inspected.graphHeadSha,
      graphHeadAt: entry.inspected.graphHeadAt,
      explanation: `Catch-up failed ${record.failures} time(s); the next attempt is held off for ${seconds}s. Last error: ${record.lastError}`,
      catchUpCooldownUntil: new Date(record.nextEligibleAt).toISOString(),
      source,
    }));
    return false;
  }

  _blockedStatusFor(entry, error, source) {
    const state = error?.code === 'MEMTRACE_OWNER_MISMATCH'
      ? MEMTRACE_FRESHNESS_STATES.BLOCKED_OWNER
      : MEMTRACE_FRESHNESS_STATES.BLOCKED_INDEXING;
    return this._setStatus(entry.key, baseStatus(state, entry.repo, {
      gitHeadSha: entry.inspected.gitHeadSha,
      graphHeadSha: entry.inspected.graphHeadSha,
      graphHeadAt: entry.inspected.graphHeadAt,
      explanation: error?.message || 'Orbit could not open an owner-routed Memtrace catch-up client.',
      source,
    }));
  }

  _recordCatchUpOutcome(key, status) {
    const blocked = status?.state === MEMTRACE_FRESHNESS_STATES.BLOCKED_INDEXING
      || status?.state === MEMTRACE_FRESHNESS_STATES.BLOCKED_OWNER;
    if (!blocked) {
      this._catchUpFailures.delete(key);
      return status;
    }
    if (this.failureCooldownMs <= 0) return status;
    const failures = (this._catchUpFailures.get(key)?.failures || 0) + 1;
    const cooldown = Math.min(this.failureCooldownMs * (2 ** (failures - 1)), this.maxFailureCooldownMs);
    this._catchUpFailures.set(key, {
      failures,
      lastError: status?.explanation || 'catch-up failed',
      nextEligibleAt: this.now() + cooldown,
    });
    return status;
  }

  async _requestIndex(session, request) {
    if (session && typeof session.requestIncrementalIndex === 'function') {
      return session.requestIncrementalIndex(request);
    }
    return this.requestIncrementalIndex(request);
  }

  async _scheduleCatchUp(key, repo, inspected, source, session = null) {
    const existing = this._inFlight.get(key);
    if (existing) {
      existing.followUpRequested = true;
      this._setStatus(key, baseStatus(MEMTRACE_FRESHNESS_STATES.CATCHING_UP, repo, {
        ...inspected,
        state: MEMTRACE_FRESHNESS_STATES.CATCHING_UP,
        label: MEMTRACE_FRESHNESS_PRESENTATION[MEMTRACE_FRESHNESS_STATES.CATCHING_UP].label,
        explanation: MEMTRACE_FRESHNESS_PRESENTATION[MEMTRACE_FRESHNESS_STATES.CATCHING_UP].explanation,
        tone: 'amber',
        source,
      }));
      return existing.promise;
    }

    const flight = { followUpRequested: false, promise: null };
    flight.promise = this._runCatchUp(key, repo, inspected, source, flight, session)
      .then(status => this._recordCatchUpOutcome(key, status))
      .finally(() => this._inFlight.delete(key));
    this._inFlight.set(key, flight);
    return flight.promise;
  }

  async _runCatchUp(key, originalRepo, initial, source, flight, session = null) {
    let repo = originalRepo;
    let status = initial;
    for (let pass = 1; pass <= this.maxPasses; pass += 1) {
      this._setStatus(key, baseStatus(MEMTRACE_FRESHNESS_STATES.CATCHING_UP, repo, {
        gitHeadSha: status.gitHeadSha,
        graphHeadSha: status.graphHeadSha,
        graphHeadAt: status.graphHeadAt,
        source,
        pass,
      }));

      let result = null;
      let lastError = null;
      for (let attempt = 1; attempt <= this.retryLimit; attempt += 1) {
        try {
          result = await this._requestIndex(session, {
            path: memtraceRepoPath(repo),
            repoId: memtraceRepoIdentity(repo),
            branch: memtraceRepoBranch(repo),
            targetHead: status.gitHeadSha,
            incremental: true,
            clearExisting: false,
          });
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          if (error?.code === 'MEMTRACE_OWNER_MISMATCH') {
            return this._setStatus(key, baseStatus(MEMTRACE_FRESHNESS_STATES.BLOCKED_OWNER, repo, {
              explanation: error.message,
              source,
            }));
          }
          // A structural store-membership refusal never clears on retry —
          // exclude immediately instead of burning the retry budget and
          // re-discovering the same permanent refusal every cycle.
          if (error?.code === 'MEMTRACE_STORE_EXCLUDED' || isMemtraceStoreMembershipError(error?.message || error)) {
            return this._markExcluded(key, repo, error?.message || String(error), source);
          }
          if (attempt < this.retryLimit) {
            const delay = Math.min(this.baseBackoffMs * (2 ** (attempt - 1)), this.maxBackoffMs);
            await this.sleepFn(delay);
          }
        }
      }
      if (lastError) {
        return this._setStatus(key, baseStatus(MEMTRACE_FRESHNESS_STATES.BLOCKED_INDEXING, repo, {
          explanation: isMemtraceStorageConflict(lastError?.message || lastError)
            ? MEMTRACE_FRESHNESS_PRESENTATION[MEMTRACE_FRESHNESS_STATES.BLOCKED_INDEXING].explanation
            : `Incremental catch-up stopped after ${this.retryLimit} attempts: ${lastError?.message || lastError}`,
          evidence: lastError?.evidence || null,
          source,
        }));
      }

      const refreshed = typeof this.refreshRepository === 'function'
        ? await this.refreshRepository(memtraceRepoIdentity(repo), repo)
        : { repo, jobs: result?.jobs || [], episodes: [] };
      repo = refreshed?.repo || repo;
      const currentHead = await this.readGitHead(memtraceRepoPath(repo), memtraceRepoBranch(repo));
      status = await evaluateMemtraceFreshness({
        repo,
        gitHead: currentHead,
        jobs: (refreshed?.jobs || []).concat(result?.jobs || []),
        episodes: refreshed?.episodes || [],
        isAncestor: this.isAncestor,
      });
      // A concurrent trigger may have observed a newer HEAD while this pass was
      // running. Take one more fresh snapshot before declaring convergence; if
      // it is behind, the normal bounded second pass handles it.
      if (status.state !== MEMTRACE_FRESHNESS_STATES.STALE && flight.followUpRequested && pass < this.maxPasses) {
        const latest = await this.inspect(repo);
        flight.followUpRequested = false;
        if (latest.state === MEMTRACE_FRESHNESS_STATES.STALE) status = latest;
      }
      if (status.state !== MEMTRACE_FRESHNESS_STATES.STALE) {
        if (result?.secondaryWarming && status.state === MEMTRACE_FRESHNESS_STATES.CURRENT) {
          status = baseStatus(MEMTRACE_FRESHNESS_STATES.SECONDARY_WARMING, repo, {
            ...status,
            state: MEMTRACE_FRESHNESS_STATES.SECONDARY_WARMING,
            label: MEMTRACE_FRESHNESS_PRESENTATION[MEMTRACE_FRESHNESS_STATES.SECONDARY_WARMING].label,
            explanation: MEMTRACE_FRESHNESS_PRESENTATION[MEMTRACE_FRESHNESS_STATES.SECONDARY_WARMING].explanation,
            tone: MEMTRACE_FRESHNESS_PRESENTATION[MEMTRACE_FRESHNESS_STATES.SECONDARY_WARMING].tone,
          });
        }
        return this._setStatus(key, { ...status, source, passes: pass });
      }
      if (pass >= this.maxPasses) break;
      flight.followUpRequested = false;
    }

    return this._setStatus(key, baseStatus(MEMTRACE_FRESHNESS_STATES.BLOCKED_INDEXING, repo, {
      gitHeadSha: status.gitHeadSha,
      graphHeadSha: status.graphHeadSha,
      graphHeadAt: status.graphHeadAt,
      explanation: 'Incremental catch-up completed its bounded follow-up pass, but the structural graph is still behind Git HEAD.',
      source,
    }));
  }
}

export function summarizeMemtraceFreshness(snapshot) {
  const repos = Array.isArray(snapshot?.repositories) ? snapshot.repositories : [];
  if (!repos.length) return null;
  const priority = [
    MEMTRACE_FRESHNESS_STATES.BLOCKED_OWNER,
    MEMTRACE_FRESHNESS_STATES.BLOCKED_INDEXING,
    MEMTRACE_FRESHNESS_STATES.STALE,
    MEMTRACE_FRESHNESS_STATES.CATCHING_UP,
    MEMTRACE_FRESHNESS_STATES.SECONDARY_WARMING,
    MEMTRACE_FRESHNESS_STATES.CURRENT,
  ];
  for (const state of priority) {
    const repo = repos.find(item => item.state === state);
    if (repo) return { ...MEMTRACE_FRESHNESS_PRESENTATION[state], state, repository: repo.repository, repoId: repo.repoId, detail: repo.explanation };
  }
  return null;
}
