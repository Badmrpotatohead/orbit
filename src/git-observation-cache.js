// #7188 — read-only Git observation coalescing.
//
// Orbit asks the same repository the same question many times a minute. The
// metrics sampler polls every registered project once per minute; settlement
// reconciliation re-derives publication evidence for every unpushed row on
// every wakeup, and one live window attributed 238 of 240 rolling-minute Git
// calls to that second path alone. Both were already off the main thread after
// #7185, so the demand survived the move — the process count did not drop, it
// only changed which thread paid for it.
//
// This module removes the redundancy without inventing authority. It returns
// OBSERVATIONS ONLY. Nothing here decides completion, publication, launch
// settlement or any verdict; #7185 keeps launch/settlement authority and #7187
// keeps evidence interpretation and retry policy. A caller that receives a
// cached observation receives the same shape it would have received from Git,
// plus honest provenance (source, observedAtMs, ageMs).
//
// Three rules keep a cache from becoming a lie:
//
//  1. Equivalence is total or absent. The identity key carries every
//     correctness-affecting input — canonical repository identity, worktree
//     scope, remote, ref, candidate commit, operation and arguments, evidence
//     class and the authentication/environment partition. If any of those
//     cannot be established the request is REFUSED for coalescing and executes
//     on its own.
//  2. Mutations are never coalesced. reset, checkout, merge, push, fetch and
//     every other repository-mutating operation bypass this module entirely;
//     repository mutation serialization stays with the Git executor.
//  3. An observation that expired, failed or could not be taken never
//     masquerades as fresh positive evidence. Only a successful observation is
//     served from cache, only inside its class ceiling, and only when it
//     satisfies the caller's declared freshness requirement.

import { createHash } from 'node:crypto';

/**
 * Evidence classes. The class chooses how long an observation may be reused
 * and how long it may live at all before external change must be re-detected.
 */
export const GIT_EVIDENCE_CLASSES = Object.freeze({
  LOCAL_REF: 'local-ref',
  LOCAL_OBJECT: 'local-object',
  WORKTREE_STATE: 'worktree-state',
  REMOTE_REF: 'remote-ref',
  REPOSITORY_CONFIG: 'repository-config',
  COMMIT_HISTORY: 'commit-history',
  COMMIT_RATE_SAMPLE: 'commit-rate-sample',
});

/**
 * ttlMs is the default reuse window. ceilingMs is the hard reconciliation
 * bound: no caller, however lax its freshness requirement, is served an
 * observation older than this, so an external commit or a moved remote ref is
 * detected within a bounded time even for a completely idle project.
 */
export const GIT_EVIDENCE_CLASS_POLICY = Object.freeze({
  [GIT_EVIDENCE_CLASSES.LOCAL_REF]: Object.freeze({ ttlMs: 5_000, ceilingMs: 60_000 }),
  [GIT_EVIDENCE_CLASSES.LOCAL_OBJECT]: Object.freeze({ ttlMs: 10_000, ceilingMs: 120_000 }),
  [GIT_EVIDENCE_CLASSES.WORKTREE_STATE]: Object.freeze({ ttlMs: 2_000, ceilingMs: 30_000 }),
  [GIT_EVIDENCE_CLASSES.REMOTE_REF]: Object.freeze({ ttlMs: 30_000, ceilingMs: 300_000 }),
  [GIT_EVIDENCE_CLASSES.REPOSITORY_CONFIG]: Object.freeze({ ttlMs: 60_000, ceilingMs: 600_000 }),
  // Completion evidence reads history. An agent commits through its own PTY,
  // not through the executor, so that change is EXTERNAL to Orbit and only the
  // ceiling detects it — which is why this window is short.
  [GIT_EVIDENCE_CLASSES.COMMIT_HISTORY]: Object.freeze({ ttlMs: 15_000, ceilingMs: 300_000 }),
  // The commit-RATE metric is a background sample, displayed with its own age.
  // It may reuse a much older observation because a late rate number is honest
  // where a late completion verdict would not be.
  [GIT_EVIDENCE_CLASSES.COMMIT_RATE_SAMPLE]: Object.freeze({ ttlMs: 60_000, ceilingMs: 900_000 }),
});

// Operations that can move HEAD, refs, the index, the worktree or the remote.
// This list is intentionally broader than "writes objects": a coalesced read
// taken across one of these is a read of a state that no longer exists.
export const NON_COALESCIBLE_OPERATIONS = Object.freeze(new Set([
  'add', 'am', 'apply', 'bisect', 'checkout', 'cherry-pick', 'clean', 'clone',
  'commit', 'fetch', 'filter-branch', 'gc', 'init', 'merge', 'mv', 'notes',
  'prune', 'pull', 'push', 'rebase', 'reflog', 'remote', 'repack', 'replace',
  'reset', 'restore', 'revert', 'rm', 'stash', 'submodule', 'switch', 'tag',
  'update-ref', 'worktree',
]));

// Read-only operations Orbit actually coalesces. An allow-list, because a
// global-option form (git -c ... <anything>) can hide a mutation behind an
// argument Orbit does not parse.
export const COALESCIBLE_OPERATIONS = Object.freeze(new Set([
  'branch', 'cat-file', 'config', 'diff', 'diff-tree', 'for-each-ref', 'log',
  'ls-files', 'ls-remote', 'ls-tree', 'merge-base', 'name-rev', 'rev-list',
  'rev-parse', 'show', 'show-ref', 'status', 'symbolic-ref', 'var',
]));

// A handful of read-only forms live under a verb that otherwise mutates.
// `git remote get-url` reads configuration; `git remote add` does not. The pair
// is matched exactly so the mutating siblings stay refused.
export const READ_ONLY_SUBCOMMANDS = Object.freeze(new Set([
  'remote get-url',
  'remote show',
  'worktree list',
  'stash list',
  'notes list',
  'submodule status',
]));

export const OBSERVATION_SOURCES = Object.freeze({
  EXECUTED: 'executed',
  CACHED: 'cached',
  COALESCED: 'coalesced',
});

export const REFUSAL_REASONS = Object.freeze({
  MUTATION: 'mutation-never-coalesced',
  UNKNOWN_OPERATION: 'operation-not-in-read-allow-list',
  UNKNOWN_EVIDENCE_CLASS: 'evidence-class-unknown',
  MISSING_REPOSITORY_IDENTITY: 'repository-identity-unresolved',
  MISSING_SUBSYSTEM: 'subsystem-label-missing',
  OPAQUE_CONTEXT_UNRESOLVED: 'context-partition-unresolved',
  DISABLED: 'coalescing-disabled',
});

const MAX_ENTRIES_DEFAULT = 512;
// A raw credential must never reach a diagnostic key, a log line or a cache
// key. Sensitive partitions are folded into a short digest whose only property
// Orbit relies on is inequality: two different auth/environment contexts get
// different identities, and neither identity can be read back.
const OPAQUE_DIGEST_LENGTH = 16;

const SENSITIVE_ENV_PATTERN = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|KEY|CREDENTIAL|AUTH|COOKIE|SESSION|PAT|BEARER)(?:$|_)/i;
// Environment variables that change what a Git read RETURNS. Everything else in
// the environment is irrelevant to equivalence and is deliberately excluded so
// unrelated process state does not fragment the cache.
const GIT_SEMANTIC_ENV_KEYS = Object.freeze([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_NAMESPACE', 'GIT_CEILING_DIRECTORIES',
  'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_ASKPASS', 'GIT_TERMINAL_PROMPT',
  'GIT_ALLOW_PROTOCOL', 'GIT_PROTOCOL', 'GIT_LFS_SKIP_SMUDGE', 'GIT_NO_REPLACE_OBJECTS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
]);

export function opaqueIdentity(value) {
  if (value == null) return 'none';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return 'none';
  return `op:${createHash('sha256').update(text).digest('hex').slice(0, OPAQUE_DIGEST_LENGTH)}`;
}

/**
 * Reduce an environment to the partition that can change a read's answer, then
 * make that partition opaque. Values are never retained: only the digest is,
 * and only key NAMES from the semantic allow-list ever contribute.
 */
export function environmentPartitionIdentity(env, { baseEnv = null } = {}) {
  if (!env || env === baseEnv) return 'inherited';
  const parts = [];
  for (const key of GIT_SEMANTIC_ENV_KEYS) {
    const value = env[key];
    if (value === undefined) continue;
    parts.push(`${key}=${SENSITIVE_ENV_PATTERN.test(key) ? opaqueIdentity(String(value)) : String(value)}`);
  }
  // A caller may hand in an environment carrying Git keys Orbit does not model.
  // Those cannot be proven irrelevant, so they contribute their names (never
  // their values) and force a distinct partition rather than a false match.
  const unmodelled = Object.keys(env)
    .filter(key => /^GIT_/i.test(key) && !GIT_SEMANTIC_ENV_KEYS.includes(key))
    .sort();
  if (unmodelled.length) parts.push(`unmodelled=${unmodelled.join(',')}`);
  if (parts.length === 0) return 'inherited';
  return opaqueIdentity(parts.join(' '));
}

function normalizedText(value) {
  return String(value ?? '').trim();
}

function normalizedArgs(args) {
  return Array.from(args || [], value => String(value));
}

export function gitOperationOf(args) {
  for (const arg of normalizedArgs(args)) {
    if (arg.startsWith('-')) continue;
    return arg.toLowerCase();
  }
  return '';
}

/**
 * Decide whether one request may participate in coalescing, and under what
 * identity. Returns { key: null, refusal } whenever equivalence cannot be
 * established — the caller then executes an ordinary, uncoalesced read.
 */
export function describeObservation(descriptor = {}) {
  const subsystem = normalizedText(descriptor.subsystem);
  if (!subsystem) return { key: null, refusal: REFUSAL_REASONS.MISSING_SUBSYSTEM };

  const evidenceClass = normalizedText(descriptor.evidenceClass);
  if (!GIT_EVIDENCE_CLASS_POLICY[evidenceClass]) {
    return { key: null, refusal: REFUSAL_REASONS.UNKNOWN_EVIDENCE_CLASS };
  }

  const repositoryIdentity = normalizedText(descriptor.repositoryIdentity);
  if (!repositoryIdentity) return { key: null, refusal: REFUSAL_REASONS.MISSING_REPOSITORY_IDENTITY };

  const args = normalizedArgs(descriptor.args);
  const operation = normalizedText(descriptor.operation).toLowerCase() || gitOperationOf(args);
  const subcommand = `${operation} ${String(args.find(arg => !arg.startsWith('-') && arg.toLowerCase() !== operation) || '').toLowerCase()}`.trim();
  if (NON_COALESCIBLE_OPERATIONS.has(operation) && !READ_ONLY_SUBCOMMANDS.has(subcommand)) {
    return { key: null, refusal: REFUSAL_REASONS.MUTATION };
  }
  if (!COALESCIBLE_OPERATIONS.has(operation) && !READ_ONLY_SUBCOMMANDS.has(subcommand)) {
    return { key: null, refusal: REFUSAL_REASONS.UNKNOWN_OPERATION };
  }

  const authIdentity = descriptor.authIdentity === undefined || descriptor.authIdentity === null
    ? 'none'
    : normalizedText(descriptor.authIdentity) || opaqueIdentity(descriptor.authIdentity);
  const environmentIdentity = normalizedText(descriptor.environmentIdentity) || 'inherited';
  if (!authIdentity || !environmentIdentity) {
    return { key: null, refusal: REFUSAL_REASONS.OPAQUE_CONTEXT_UNRESOLVED };
  }

  // Everything below changes what Git would answer. Anything that does not —
  // the attempt id, the retry number, the human-facing operation label — is
  // deliberately absent so two attempts asking the same question share a read.
  const identity = [
    repositoryIdentity.toLowerCase(),
    normalizedText(descriptor.worktreeScope).toLowerCase() || 'repository',
    evidenceClass,
    operation,
    args,
    normalizedText(descriptor.remote).toLowerCase() || 'none',
    normalizedText(descriptor.ref) || 'none',
    normalizedText(descriptor.candidateCommit).toLowerCase() || 'none',
    normalizedText(descriptor.input) ? opaqueIdentity(descriptor.input) : 'none',
    authIdentity,
    environmentIdentity,
    normalizedText(descriptor.encoding) || 'utf8',
  ];
  return {
    key: JSON.stringify(identity),
    refusal: null,
    evidenceClass,
    operation,
    repositoryIdentity: repositoryIdentity.toLowerCase(),
    subsystem,
  };
}

/**
 * A Git result is "unavailable" whenever the process did not answer the
 * question. Only status 0, and the documented merge-base --is-ancestor status
 * 1, are answers; everything else is a failure that must be re-read.
 */
export function defaultIsFailure(value) {
  if (value == null) return true;
  if (value.skipped === true) return true;
  if (value.error) return true;
  if (Number.isInteger(value.status)) {
    if (value.status === 0) return false;
    const argv = normalizedArgs(value.args);
    return !(argv[0] === 'merge-base' && argv.includes('--is-ancestor') && value.status === 1);
  }
  return false;
}

function emptyCounters() {
  return { queued: 0, executed: 0, cached: 0, coalesced: 0, refused: 0, failed: 0, invalidated: 0, expired: 0 };
}

function bump(map, key, field) {
  const name = String(key || 'unknown');
  let counters = map.get(name);
  if (!counters) {
    counters = emptyCounters();
    map.set(name, counters);
  }
  counters[field] += 1;
}

/**
 * Create an observation cache. Callers inject the clock so tests can prove
 * expiry and reconciliation without sleeping.
 */
export function createGitObservationCache({
  now = () => Date.now(),
  maxEntries = MAX_ENTRIES_DEFAULT,
  enabled = true,
  classPolicy = GIT_EVIDENCE_CLASS_POLICY,
} = {}) {
  const entries = new Map();
  const inFlight = new Map();
  const generations = new Map();
  const totals = emptyCounters();
  const bySubsystem = new Map();
  const byEvidenceClass = new Map();
  const byOperation = new Map();
  const refusalsByReason = new Map();
  let lastInvalidation = null;

  function policyFor(evidenceClass) {
    return classPolicy[evidenceClass] || GIT_EVIDENCE_CLASS_POLICY[GIT_EVIDENCE_CLASSES.LOCAL_REF];
  }

  function generationOf(repositoryIdentity) {
    return generations.get(String(repositoryIdentity || '').toLowerCase()) || 0;
  }

  function record(descriptor, field) {
    totals[field] += 1;
    bump(bySubsystem, descriptor.subsystem, field);
    bump(byEvidenceClass, descriptor.evidenceClass, field);
    bump(byOperation, descriptor.operation, field);
  }

  function evict() {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next();
      if (oldest.done) return;
      entries.delete(oldest.value);
    }
  }

  /**
   * The oldest observation a caller will accept, as an absolute timestamp.
   * freshness 'immediate' demands an observation that STARTS at or after the
   * request, which is what makes a completion-evidence refresh a distinct read
   * even while a background sample of the same question is in flight.
   */
  function acceptanceFloorMs(descriptor, nowMs) {
    const policy = policyFor(descriptor.evidenceClass);
    if (descriptor.freshness === 'immediate') return nowMs;
    // An unstated allowance means "the class default", not "zero milliseconds".
    // Coercing null to 0 here would silently defeat every share, which is
    // exactly the bug this guard exists to prevent.
    const stated = descriptor.maxAgeMs;
    const requested = stated === null || stated === undefined || stated === '' ? Number.NaN : Number(stated);
    const allowed = Number.isFinite(requested) && requested >= 0
      ? Math.min(requested, policy.ceilingMs)
      : policy.ttlMs;
    return nowMs - allowed;
  }

  function serveCached(key, descriptor, nowMs) {
    const entry = entries.get(key);
    if (!entry) return null;
    const policy = policyFor(descriptor.evidenceClass);
    // The reconciliation ceiling is absolute. An idle project whose caller asks
    // for a very lax freshness still re-reads at the ceiling, which is how an
    // external commit is detected without a per-minute sweep.
    if (entry.observedAtMs <= nowMs - policy.ceilingMs) {
      entries.delete(key);
      record(descriptor, 'expired');
      return null;
    }
    if (entry.observedAtMs < acceptanceFloorMs(descriptor, nowMs)) {
      record(descriptor, 'expired');
      return null;
    }
    // Refresh recency for eviction ordering without changing the observation.
    entries.delete(key);
    entries.set(key, entry);
    record(descriptor, 'cached');
    return {
      value: entry.value,
      source: OBSERVATION_SOURCES.CACHED,
      observedAtMs: entry.observedAtMs,
      ageMs: Math.max(0, nowMs - entry.observedAtMs),
      fresh: true,
      coalesced: false,
      refusal: null,
      evidenceClass: descriptor.evidenceClass,
      repositoryIdentity: descriptor.repositoryIdentity,
    };
  }

  /**
   * Run or reuse one read-only observation.
   *
   * execute is the caller's own Git seam; this module never spawns anything and
   * never interprets what comes back beyond isFailure.
   */
  async function observe(rawDescriptor = {}, execute, { isFailure = defaultIsFailure } = {}) {
    if (typeof execute !== 'function') throw new TypeError('observe requires an execute function');
    const described = describeObservation(rawDescriptor);
    const descriptor = {
      subsystem: normalizedText(rawDescriptor.subsystem) || 'unknown',
      attempt: normalizedText(rawDescriptor.attempt) || null,
      operationLabel: normalizedText(rawDescriptor.operationLabel) || null,
      evidenceClass: described.evidenceClass || normalizedText(rawDescriptor.evidenceClass) || 'unclassified',
      operation: described.operation || gitOperationOf(rawDescriptor.args),
      repositoryIdentity: described.repositoryIdentity || null,
      freshness: rawDescriptor.freshness,
      maxAgeMs: rawDescriptor.maxAgeMs,
    };
    const nowMs = now();
    record(descriptor, 'queued');

    if (!enabled || !described.key) {
      const reason = !enabled ? REFUSAL_REASONS.DISABLED : described.refusal;
      record(descriptor, 'refused');
      bump(refusalsByReason, reason, 'refused');
      const value = await execute();
      record(descriptor, 'executed');
      if (isFailure(value)) record(descriptor, 'failed');
      return {
        value,
        source: OBSERVATION_SOURCES.EXECUTED,
        observedAtMs: nowMs,
        ageMs: 0,
        fresh: true,
        coalesced: false,
        retained: false,
        refusal: reason,
        evidenceClass: descriptor.evidenceClass,
        repositoryIdentity: descriptor.repositoryIdentity,
      };
    }

    const key = described.key;
    // A caller that declares it needs an immediate observation is never served
    // a retained answer and never joins a read that was already running. That
    // is the escape hatch completion evidence uses when it must see the state
    // as of NOW rather than as of a moment it did not choose.
    const immediate = descriptor.freshness === 'immediate';
    const cached = immediate ? null : serveCached(key, descriptor, nowMs);
    if (cached) return cached;

    const running = immediate ? null : inFlight.get(key);
    // A concurrent identical request joins the in-flight read only when that
    // read STARTED late enough to satisfy this caller's freshness floor. A
    // stricter caller therefore never inherits an older observation.
    if (running && running.startedAtMs >= acceptanceFloorMs(descriptor, nowMs)) {
      record(descriptor, 'coalesced');
      const value = await running.promise;
      if (isFailure(value)) record(descriptor, 'failed');
      return {
        value,
        source: OBSERVATION_SOURCES.COALESCED,
        observedAtMs: running.startedAtMs,
        ageMs: Math.max(0, now() - running.startedAtMs),
        fresh: true,
        coalesced: true,
        retained: false,
        refusal: null,
        evidenceClass: descriptor.evidenceClass,
        repositoryIdentity: descriptor.repositoryIdentity,
      };
    }

    const startedAtMs = nowMs;
    const generation = generationOf(described.repositoryIdentity);
    const promise = Promise.resolve().then(execute);
    const tracked = { promise, startedAtMs };
    inFlight.set(key, tracked);
    let value;
    try {
      value = await promise;
    } finally {
      if (inFlight.get(key) === tracked) inFlight.delete(key);
    }
    record(descriptor, 'executed');
    const failed = isFailure(value);
    if (failed) record(descriptor, 'failed');
    // Three reasons never to retain: the observation failed or was unavailable
    // (it must not later read as fresh positive evidence), the repository was
    // invalidated WHILE the read was running (it describes a state Orbit
    // already knows is gone), or the caller opted out of retention.
    const invalidatedDuringRead = generation !== generationOf(described.repositoryIdentity);
    const retained = !failed && !invalidatedDuringRead && rawDescriptor.retain !== false;
    if (retained) {
      entries.set(key, {
        value,
        observedAtMs: startedAtMs,
        evidenceClass: descriptor.evidenceClass,
        repositoryIdentity: described.repositoryIdentity,
      });
      evict();
    }
    return {
      value,
      source: OBSERVATION_SOURCES.EXECUTED,
      observedAtMs: startedAtMs,
      ageMs: Math.max(0, now() - startedAtMs),
      fresh: true,
      coalesced: false,
      retained,
      refusal: null,
      evidenceClass: descriptor.evidenceClass,
      repositoryIdentity: described.repositoryIdentity,
    };
  }

  /**
   * Drop every observation of one repository immediately. Called the moment
   * Orbit itself changes the repository (any executor mutation, a completed
   * push, an integration) so a derived answer cannot outlive the state it
   * described.
   */
  function invalidateRepository(repositoryIdentity, reason = 'repository-mutation') {
    const key = String(repositoryIdentity || '').trim().toLowerCase();
    if (!key) return 0;
    generations.set(key, generationOf(key) + 1);
    let dropped = 0;
    for (const [entryKey, entry] of entries) {
      if (entry.repositoryIdentity !== key) continue;
      entries.delete(entryKey);
      dropped += 1;
    }
    totals.invalidated += dropped;
    lastInvalidation = { repositoryIdentity: key, reason: String(reason || 'unspecified'), atMs: now(), dropped };
    return dropped;
  }

  function invalidateAll(reason = 'global') {
    const dropped = entries.size;
    for (const entry of entries.values()) {
      const key = String(entry.repositoryIdentity || '');
      if (key) generations.set(key, generationOf(key) + 1);
    }
    entries.clear();
    totals.invalidated += dropped;
    lastInvalidation = { repositoryIdentity: null, reason: String(reason || 'unspecified'), atMs: now(), dropped };
    return dropped;
  }

  /** Drop everything past its class reconciliation ceiling. */
  function reconcile() {
    const nowMs = now();
    let dropped = 0;
    for (const [key, entry] of entries) {
      const policy = policyFor(entry.evidenceClass);
      if (entry.observedAtMs > nowMs - policy.ceilingMs) continue;
      entries.delete(key);
      dropped += 1;
      totals.expired += 1;
    }
    return dropped;
  }

  function countersObject(map) {
    return Object.fromEntries([...map.entries()].map(([key, value]) => [key, { ...value }]));
  }

  function metrics() {
    return {
      ...totals,
      entries: entries.size,
      inFlight: inFlight.size,
      bySubsystem: countersObject(bySubsystem),
      byEvidenceClass: countersObject(byEvidenceClass),
      byOperation: countersObject(byOperation),
      refusalsByReason: Object.fromEntries([...refusalsByReason.entries()].map(([key, value]) => [key, value.refused])),
      lastInvalidation,
    };
  }

  function reset() {
    entries.clear();
    inFlight.clear();
    generations.clear();
    bySubsystem.clear();
    byEvidenceClass.clear();
    byOperation.clear();
    refusalsByReason.clear();
    for (const key of Object.keys(totals)) totals[key] = 0;
    lastInvalidation = null;
  }

  return { observe, invalidateRepository, invalidateAll, reconcile, metrics, reset };
}

export const gitObservationCache = createGitObservationCache();
