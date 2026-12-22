import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { runGitTaskInWorker } from './git-executor.js';

const FULL_COMMIT_RE = /^[0-9a-f]{40}$/;
const FACT_KINDS = new Set(['observed', 'inferred']);
const TERMINAL_CURRENT_STATUSES = new Set(['completed', 'failed', 'partial', 'cancelled', 'superseded']);

export const PUBLICATION_SHADOW_SCHEMA_VERSION = 1;

export const PUBLICATION_SHADOW_EVENTS = Object.freeze({
  PREPARED_CANDIDATE: 'prepared_candidate',
  PUBLICATION_REQUESTED: 'publication_requested',
  WRITER_ATTEMPTED: 'current_writer_attempted',
  UPSTREAM_MOVED: 'upstream_moved',
  CONFLICT_DETECTED: 'conflict_detected',
  PUSH_ATTEMPTED: 'push_attempted',
  PUSH_CONFIRMED: 'push_confirmed',
  CANDIDATE_CONTAINED_UPSTREAM: 'candidate_contained_upstream',
  TERMINAL_VERDICT_OBSERVED: 'terminal_verdict_observed',
  RECOVERY_OBSERVED: 'recovery_operator_intervention_observed',
  LEGACY_EVIDENCE_OBSERVED: 'legacy_evidence_observed',
  WORKSPACE_ALIAS_INVENTORY: 'publication_workspace_alias_inventory',
  WORKSPACE_ELIGIBILITY: 'publication_workspace_eligibility',
  WORKSPACE_ADMISSION: 'publication_workspace_admission',
  WORKSPACE_PREPARATION: 'publication_workspace_simulated_preparation',
});

export const PUBLICATION_SHADOW_DECISIONS = Object.freeze({
  WAIT_FOR_EVIDENCE: 'wait_for_evidence',
  PREPARE: 'prepare',
  REPREPARE: 'reprepare_after_upstream_movement',
  PUBLISH: 'publish',
  CONFIRM_CONTAINMENT: 'confirm_containment',
  RECOMMEND_TERMINAL_RECEIPT: 'recommend_terminal_receipt',
  STOP_CONFLICT: 'stop_named_conflict',
  STOP_CONTRADICTION: 'stop_identity_contradiction',
});

const SHADOW_TABLES = Object.freeze([
  'publication_shadow_repository_observations',
  'publication_shadow_repository_aliases',
  'publication_shadow_intents',
  'publication_shadow_events',
  'publication_shadow_evaluations',
  'publication_shadow_receipts',
  'publication_shadow_diagnostics',
]);

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  }
  return value ?? null;
}

function stableJson(value) {
  return JSON.stringify(stableValue(value));
}

function hash(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function nowIso() {
  return new Date().toISOString();
}

function normalizeCommit(value, field) {
  const commit = String(value || '').trim().toLowerCase();
  if (!FULL_COMMIT_RE.test(commit)) throw new TypeError(`${field} must be a full 40-character commit hash`);
  return commit;
}

function normalizeTargetRef(value) {
  const targetRef = String(value || '').trim();
  if (!targetRef) throw new TypeError('targetRef is required');
  return targetRef.startsWith('refs/') ? targetRef : `refs/heads/${targetRef}`;
}

function permissionFailure(result) {
  return ['EACCES', 'EPERM'].includes(result?.error?.code)
    || /permission denied|access is denied|operation not permitted/i.test(`${result?.stderr || ''} ${result?.error?.message || ''}`);
}

function comparablePath(path) {
  const normalized = normalize(path).replaceAll(sep, '/').replace(/\/$/, '');
  return process.platform === 'win32' || process.platform === 'darwin'
    ? normalized.toLowerCase()
    : normalized;
}

function identityFailure(status, repositoryPath, detail = {}) {
  return {
    ok: false,
    status,
    repositoryPath: repositoryPath || null,
    repositoryIdentity: null,
    comparisonKey: null,
    gitCommonDir: null,
    ...detail,
  };
}

/**
 * Resolve the observation/serialization domain without adopting the legacy
 * publication queue's path fallback. This function only runs read-only Git
 * commands and fails closed whenever Git cannot name its common directory.
 */
export function resolveRepositorySerializationIdentity({
  repositoryPath,
  runGit,
  resolveRealPath = path => realpathSync.native(path),
} = {}) {
  const raw = String(repositoryPath || '').trim();
  if (!raw) return identityFailure('missing-path', null, { reason: 'repository path was not supplied' });
  const root = resolve(raw);
  if (!existsSync(root)) return identityFailure('missing-path', root, { reason: 'repository path does not exist' });
  if (typeof runGit !== 'function') {
    return identityFailure('identity-resolver-unavailable', root, { reason: 'a Git identity resolver was not supplied' });
  }

  let bare;
  try {
    bare = runGit(root, ['rev-parse', '--is-bare-repository'], { timeout: 5_000, readOnly: true });
  } catch (error) {
    bare = { ok: false, error, stderr: error?.message || String(error) };
  }
  if (!bare?.ok) {
    if (permissionFailure(bare)) return identityFailure('permission-denied', root, { reason: 'Git repository identity was not readable' });
    if (!existsSync(join(root, '.git'))) {
      return identityFailure('missing-dot-git', root, { reason: 'path has no .git marker and is not a readable bare repository' });
    }
    return identityFailure('invalid-repository', root, { reason: String(bare?.stderr || 'git rev-parse failed').trim() });
  }
  if (String(bare.stdout || '').trim().toLowerCase() === 'true') {
    return identityFailure('bare-repository', root, { bare: true, reason: 'bare repositories are observation-only unsupported in Phase 1' });
  }

  let common;
  try {
    common = runGit(root, ['rev-parse', '--git-common-dir'], { timeout: 5_000, readOnly: true });
  } catch (error) {
    common = { ok: false, error, stderr: error?.message || String(error) };
  }
  if (!common?.ok) {
    if (permissionFailure(common)) return identityFailure('permission-denied', root, { reason: 'Git common directory was not readable' });
    return identityFailure('invalid-repository', root, { reason: String(common?.stderr || 'git common directory resolution failed').trim() });
  }
  const namedCommon = String(common.stdout || '').trim();
  if (!namedCommon) return identityFailure('invalid-repository', root, { reason: 'Git returned an empty common directory' });
  const absoluteCommon = isAbsolute(namedCommon) ? resolve(namedCommon) : resolve(root, namedCommon);
  let physicalCommon;
  try {
    physicalCommon = resolveRealPath(absoluteCommon);
  } catch (error) {
    if (permissionFailure({ error })) return identityFailure('permission-denied', root, { reason: 'resolved Git common directory was not readable' });
    return identityFailure('invalid-repository', root, { reason: `resolved Git common directory is unavailable: ${error?.message || error}` });
  }
  const comparisonKey = comparablePath(physicalCommon);
  return {
    ok: true,
    status: 'resolved',
    repositoryPath: root,
    repositoryIdentity: `git-common-dir:${hash(comparisonKey)}`,
    comparisonKey,
    gitCommonDir: physicalCommon,
    bare: false,
  };
}

// Repository identity is hydrated in the bounded Git worker pool. The server
// thread only reads this in-memory cache: cache expiry never performs a stat,
// realpath, or Git subprocess on the observation/writer request path.
const SERIALIZATION_IDENTITY_CACHE_TTL_MS = 10 * 60_000;
const SERIALIZATION_IDENTITY_FAILURE_TTL_MS = 5_000;
// #7089 — a repository that cannot resolve its identity used to re-spawn Git
// every five seconds for the life of the process, because every shadow
// observation re-hydrates as soon as the failure entry expires. The first few
// retries stay fast (a repository being cloned or re-pointed does recover);
// after that the interval doubles so a permanently unresolvable path costs one
// probe a minute instead of twelve.
const SERIALIZATION_IDENTITY_FAILURE_TTL_MAX_MS = 60_000;
const serializationIdentityFailureStreak = new Map();

function serializationIdentityFailureTtl(cacheKey) {
  const streak = (serializationIdentityFailureStreak.get(cacheKey) || 0) + 1;
  serializationIdentityFailureStreak.set(cacheKey, streak);
  return Math.min(
    SERIALIZATION_IDENTITY_FAILURE_TTL_MS * (2 ** (streak - 1)),
    SERIALIZATION_IDENTITY_FAILURE_TTL_MAX_MS,
  );
}
const serializationIdentityCache = new Map();
const serializationIdentityInflight = new Map();
let serializationIdentityCacheGeneration = 0;

function serializationIdentityCacheKey(repositoryPath) {
  const raw = String(repositoryPath || '').trim();
  if (!raw) return null;
  try { return comparablePath(resolve(raw)); } catch { return null; }
}

function normalizeHydratedIdentity(result, repositoryPath) {
  const root = String(result?.repositoryPath || repositoryPath || '').trim();
  if (!result?.ok) {
    return identityFailure(result?.status || 'identity-unavailable', root || null, {
      reason: result?.reason || result?.error?.message || result?.error || 'repository identity hydration failed',
      bare: result?.bare === true,
    });
  }
  const gitCommonDir = String(result.gitCommonDir || '').trim();
  if (!gitCommonDir) return identityFailure('invalid-repository', root || null, { reason: 'Git returned an empty common directory' });
  const comparisonKey = String(result.comparisonKey || comparablePath(gitCommonDir));
  return {
    ok: true,
    status: 'resolved',
    repositoryPath: root ? resolve(root) : null,
    repositoryIdentity: result.repositoryIdentity || `git-common-dir:${hash(comparisonKey)}`,
    comparisonKey,
    gitCommonDir,
    bare: false,
  };
}

async function defaultHydrateRepositorySerializationIdentity({ repositoryPath, lane = 'default' } = {}) {
  const root = resolve(String(repositoryPath || '.'));
  return runGitTaskInWorker(root, 'resolve-repository-serialization-identity', {
    repositoryPath: root,
  }, {
    timeout: 30_000,
    label: 'publication-repository-identity',
    lane: lane === 'recovery' ? 'recovery' : 'default',
  });
}

export function resolveRepositorySerializationIdentityCached({
  repositoryPath,
  now = Date.now(),
} = {}) {
  const cacheKey = serializationIdentityCacheKey(repositoryPath);
  const root = cacheKey ? resolve(String(repositoryPath || '')) : null;
  if (!cacheKey) return identityFailure('missing-path', root, { reason: 'repository path was not supplied' });
  const hit = serializationIdentityCache.get(cacheKey);
  if (hit && Number(now) < hit.expiresAt) return hit.identity;
  if (hit) serializationIdentityCache.delete(cacheKey);
  return identityFailure('identity-unavailable', root, { reason: 'repository identity is not hydrated' });
}

export function resolveRepositorySerializationIdentityAsync({
  repositoryPath,
  identityResolver = defaultHydrateRepositorySerializationIdentity,
  now = Date.now,
  lane = 'default',
} = {}) {
  const cacheKey = serializationIdentityCacheKey(repositoryPath);
  if (!cacheKey) return Promise.resolve(identityFailure('missing-path', null, { reason: 'repository path was not supplied' }));
  const currentNow = typeof now === 'function' ? Number(now()) : Number(now);
  const observedNow = Number.isFinite(currentNow) ? currentNow : Date.now();
  const cached = resolveRepositorySerializationIdentityCached({ repositoryPath, now: observedNow });
  if (cached.status !== 'identity-unavailable') return Promise.resolve(cached);
  const existing = serializationIdentityInflight.get(cacheKey);
  if (existing) return existing;

  const generation = serializationIdentityCacheGeneration;
  const promise = Promise.resolve()
    .then(() => identityResolver({
      repositoryPath: resolve(String(repositoryPath)),
      lane: lane === 'recovery' ? 'recovery' : 'default',
    }))
    .then(result => normalizeHydratedIdentity(result, repositoryPath))
    .catch(error => identityFailure('identity-unavailable', resolve(String(repositoryPath)), {
      reason: error?.message || String(error),
    }))
    .then(identity => {
      if (generation === serializationIdentityCacheGeneration) {
        const completedNow = typeof now === 'function' ? Number(now()) : Number(now);
        const at = Number.isFinite(completedNow) ? completedNow : Date.now();
        if (identity.ok) serializationIdentityFailureStreak.delete(cacheKey);
        serializationIdentityCache.set(cacheKey, {
          identity,
          expiresAt: at + (identity.ok
            ? SERIALIZATION_IDENTITY_CACHE_TTL_MS
            : serializationIdentityFailureTtl(cacheKey)),
        });
      }
      return identity;
    })
    .finally(() => {
      if (serializationIdentityInflight.get(cacheKey) === promise) serializationIdentityInflight.delete(cacheKey);
    });
  serializationIdentityInflight.set(cacheKey, promise);
  return promise;
}

/**
 * Drop one repository's cached serialization identity after a caller has
 * deliberately changed its Git topology (for example, initialized a new
 * repository in an already-registered project directory). Incrementing the
 * generation prevents an older in-flight resolver from repopulating the cache
 * with the pre-change failure after the invalidation.
 */
export function invalidateRepositorySerializationIdentity(repositoryPath) {
  const cacheKey = serializationIdentityCacheKey(repositoryPath);
  if (!cacheKey) return false;
  serializationIdentityCacheGeneration += 1;
  serializationIdentityCache.delete(cacheKey);
  serializationIdentityInflight.delete(cacheKey);
  // A deliberate topology change is new information: retry promptly again.
  serializationIdentityFailureStreak.delete(cacheKey);
  return true;
}

export function _resetSerializationIdentityCacheForTests() {
  serializationIdentityCacheGeneration += 1;
  serializationIdentityCache.clear();
  serializationIdentityInflight.clear();
  serializationIdentityFailureStreak.clear();
}

export function createPublicationIntent(input = {}) {
  const repositoryIdentity = String(input.repositoryIdentity || '').trim();
  const project = String(input.project || '').trim();
  const queueRowId = Number(input.queueRowId);
  const attemptId = String(input.attemptId || '').trim();
  const candidateCommit = normalizeCommit(input.candidateCommit, 'candidateCommit');
  const baselineCommit = normalizeCommit(input.baselineCommit, 'baselineCommit');
  const targetRemote = String(input.targetRemote || '').trim();
  const targetRef = normalizeTargetRef(input.targetRef);
  if (!repositoryIdentity.startsWith('git-common-dir:')) throw new TypeError('repositoryIdentity must come from a resolved Git common directory');
  if (!project) throw new TypeError('project is required');
  if (!Number.isInteger(queueRowId) || queueRowId <= 0) throw new TypeError('queueRowId must be a positive integer');
  if (!attemptId) throw new TypeError('attemptId is required');
  if (!targetRemote) throw new TypeError('targetRemote is required');
  const collisionTuple = [repositoryIdentity, queueRowId, attemptId];
  const identityTuple = [...collisionTuple, candidateCommit, targetRemote, targetRef, baselineCommit];
  return Object.freeze({
    schemaVersion: PUBLICATION_SHADOW_SCHEMA_VERSION,
    repositoryIdentity,
    project,
    queueRowId,
    attemptId,
    candidateCommit,
    targetRemote,
    targetRef,
    baselineCommit,
    collisionKey: hash(stableJson(collisionTuple)),
    intentId: `psi_${hash(stableJson(identityTuple))}`,
  });
}

function parsed(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

const LEGACY_FIELD_RULES = Object.freeze({
  reported_commit_hash: ['ambiguous_legacy_evidence', 'reported by an agent/result surface but not independently verified'],
  commit_verified_hash: ['authoritative_observation', 'durable verification result for the attributed candidate'],
  integrated_commit_hash: ['ambiguous_legacy_evidence', 'requires independent canonical/upstream containment before authority'],
  integration_method: ['ambiguous_legacy_evidence', 'describes a legacy writer method rather than a receipt'],
  integration_push_state: ['ambiguous_legacy_evidence', 'state label is incomplete without confirmation and ref evidence'],
  push_confirmed_at: ['authoritative_observation', 'records that current code confirmed a push at this boundary'],
  push_ref: ['authoritative_observation', 'records the current writer target ref'],
  verdict: ['downstream_projection', 'queue verdict is an existing terminal projection, never shadow authority'],
  terminal_reason: ['downstream_projection', 'existing terminal explanation is observed but never rewritten by shadow mode'],
  report_status: ['downstream_projection', 'agent report status is a display/projection input'],
  lifecycle_ownership: ['authoritative_observation', 'durable lifecycle ownership names the run and baseline when present'],
  run_branch: ['authoritative_observation', 'durable lifecycle/run metadata names the preserved branch when present'],
  publication_evidence: ['ambiguous_legacy_evidence', 'legacy publication evidence must retain its original uncertainty'],
});

export function mapLegacyPublicationEvidence(row = {}, { transaction = null, lifecycle = null } = {}) {
  const metadata = parsed(row.metadata) || {};
  const terminalReason = parsed(row.terminal_reason ?? row.terminalReason);
  const ownership = lifecycle?.ownership || metadata.worktreeOwnership || metadata.runOwnership || null;
  const values = {
    reported_commit_hash: row.reported_commit_hash ?? row.reportedCommitHash ?? null,
    commit_verified_hash: row.commit_verified_hash ?? row.commitVerifiedHash ?? null,
    integrated_commit_hash: row.integrated_commit_hash ?? transaction?.integrated_commit_hash ?? null,
    integration_method: row.integration_method ?? transaction?.integration_method ?? null,
    integration_push_state: row.integration_push_state ?? null,
    push_confirmed_at: row.push_confirmed_at ?? null,
    push_ref: row.push_ref ?? null,
    verdict: row.verdict ?? null,
    terminal_reason: terminalReason,
    report_status: row.report_status ?? null,
    lifecycle_ownership: ownership,
    run_branch: ownership?.runBranch || ownership?.run_branch || row.run_branch || null,
    publication_evidence: parsed(transaction?.publication_evidence) || parsed(row.push_result) || terminalReason?.evidence?.publication || null,
  };
  const byField = {};
  for (const [field, [classification, rationale]] of Object.entries(LEGACY_FIELD_RULES)) {
    const value = values[field];
    byField[field] = {
      field,
      value,
      classification: value == null || value === '' ? 'unavailable' : classification,
      rationale,
    };
  }
  const contradictions = [];
  const reported = String(values.reported_commit_hash || '').toLowerCase();
  const verified = String(values.commit_verified_hash || '').toLowerCase();
  if (reported && verified && reported !== verified) contradictions.push({ kind: 'reported-verified-commit-mismatch', reported, verified });
  if (String(values.integration_push_state || '').toLowerCase() === 'pushed' && !values.push_confirmed_at) {
    contradictions.push({ kind: 'push-state-without-confirmation', integrationPushState: values.integration_push_state });
  }
  if (String(values.verdict || '').toLowerCase() === 'shipped' && !values.integrated_commit_hash && !values.push_confirmed_at) {
    contradictions.push({ kind: 'terminal-without-complete-publication-evidence', verdict: values.verdict });
  }
  return { schemaVersion: PUBLICATION_SHADOW_SCHEMA_VERSION, byField, contradictions };
}

function eventPayload(event) {
  return event?.payload && typeof event.payload === 'object' ? event.payload : {};
}

function latestEvent(events, eventType) {
  let found = null;
  for (let index = 0; index < events.length; index += 1) {
    if (events[index].eventType === eventType) found = { event: events[index], index };
  }
  return found;
}

export function evaluatePublicationShadow({ intent, events = [], collisionCount = 1 } = {}) {
  if (!intent?.intentId) throw new TypeError('intent is required');
  const ordered = [...events];
  const conflict = latestEvent(ordered, PUBLICATION_SHADOW_EVENTS.CONFLICT_DETECTED);
  const contained = latestEvent(ordered, PUBLICATION_SHADOW_EVENTS.CANDIDATE_CONTAINED_UPSTREAM);
  const pushed = latestEvent(ordered, PUBLICATION_SHADOW_EVENTS.PUSH_CONFIRMED);
  const pushAttempt = latestEvent(ordered, PUBLICATION_SHADOW_EVENTS.PUSH_ATTEMPTED);
  const prepared = latestEvent(ordered, PUBLICATION_SHADOW_EVENTS.PREPARED_CANDIDATE);
  const moved = latestEvent(ordered, PUBLICATION_SHADOW_EVENTS.UPSTREAM_MOVED);
  const requested = latestEvent(ordered, PUBLICATION_SHADOW_EVENTS.PUBLICATION_REQUESTED);
  const terminal = latestEvent(ordered, PUBLICATION_SHADOW_EVENTS.TERMINAL_VERDICT_OBSERVED);
  const terminalPayload = eventPayload(terminal?.event);
  const currentTerminal = Boolean(terminalPayload.verdict)
    || TERMINAL_CURRENT_STATUSES.has(String(terminalPayload.status || '').toLowerCase());
  const base = {
    schemaVersion: PUBLICATION_SHADOW_SCHEMA_VERSION,
    intentId: intent.intentId,
    diagnosticOnly: true,
    retry: false,
    terminalRecommendation: null,
    conflictingPaths: [],
    divergence: null,
  };
  if (collisionCount > 1) {
    return { ...base, state: 'contradictory', decision: PUBLICATION_SHADOW_DECISIONS.STOP_CONTRADICTION, reason: 'row/attempt identity names multiple candidates, targets, or baselines' };
  }
  if (conflict) {
    const paths = [...new Set((eventPayload(conflict.event).conflictingPaths || []).map(String))].sort();
    return {
      ...base,
      state: 'conflicting',
      decision: PUBLICATION_SHADOW_DECISIONS.STOP_CONFLICT,
      reason: 'named genuine conflict observed',
      conflictingPaths: paths,
      terminalRecommendation: { terminalState: 'CONFLICT', reason: 'named genuine conflict observed', conflictingPaths: paths },
    };
  }
  if (contained || pushed) {
    const divergence = currentTerminal ? null : 'contained-without-current-terminal-receipt';
    return {
      ...base,
      state: 'complete',
      decision: PUBLICATION_SHADOW_DECISIONS.RECOMMEND_TERMINAL_RECEIPT,
      reason: contained ? 'candidate containment observed' : 'push confirmation observed',
      divergence,
      terminalRecommendation: {
        terminalState: 'DELIVERED',
        reason: contained ? 'candidate containment observed' : 'push confirmation observed',
        evidenceObservationKey: (contained || pushed).event.observationKey,
      },
    };
  }
  if (moved && (!prepared || moved.index > prepared.index)) {
    return { ...base, state: 'waiting', decision: PUBLICATION_SHADOW_DECISIONS.REPREPARE, retry: false, reason: 'upstream moved after the recorded preparation' };
  }
  if (pushAttempt) {
    return { ...base, state: 'waiting', decision: PUBLICATION_SHADOW_DECISIONS.CONFIRM_CONTAINMENT, reason: 'push attempted without confirmation' };
  }
  if (prepared) {
    return { ...base, state: 'waiting', decision: PUBLICATION_SHADOW_DECISIONS.PUBLISH, reason: 'candidate prepared without a publication observation' };
  }
  if (requested) {
    return { ...base, state: 'waiting', decision: PUBLICATION_SHADOW_DECISIONS.PREPARE, reason: 'publication requested without preparation evidence' };
  }
  return { ...base, state: 'waiting', decision: PUBLICATION_SHADOW_DECISIONS.WAIT_FOR_EVIDENCE, reason: 'insufficient durable evidence' };
}

export function ensurePublicationShadowSchema(db) {
  if (!db?.exec || !db?.prepare) throw new TypeError('SQLite database is required');
  db.exec(`
    CREATE TABLE IF NOT EXISTS publication_shadow_repository_observations (
      observation_key TEXT PRIMARY KEY,
      configured_alias TEXT,
      repository_path TEXT,
      outcome TEXT NOT NULL,
      repository_identity TEXT,
      common_dir TEXT,
      detail_json TEXT NOT NULL,
      observed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS publication_shadow_repository_aliases (
      repository_identity TEXT NOT NULL,
      configured_alias TEXT NOT NULL,
      repository_path TEXT NOT NULL,
      common_dir TEXT NOT NULL,
      observation_key TEXT NOT NULL UNIQUE,
      observed_at TEXT NOT NULL,
      PRIMARY KEY (repository_identity, configured_alias, repository_path)
    );
    CREATE TABLE IF NOT EXISTS publication_shadow_intents (
      intent_id TEXT PRIMARY KEY,
      collision_key TEXT NOT NULL,
      repository_identity TEXT NOT NULL,
      project TEXT NOT NULL,
      queue_row_id INTEGER NOT NULL,
      attempt_id TEXT NOT NULL,
      candidate_commit TEXT NOT NULL,
      target_remote TEXT NOT NULL,
      target_ref TEXT NOT NULL,
      baseline_commit TEXT NOT NULL,
      intent_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_publication_shadow_intent_collision
      ON publication_shadow_intents(collision_key, intent_id);
    CREATE TABLE IF NOT EXISTS publication_shadow_events (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      intent_id TEXT NOT NULL REFERENCES publication_shadow_intents(intent_id),
      observation_key TEXT NOT NULL UNIQUE,
      event_type TEXT NOT NULL,
      fact_kind TEXT NOT NULL CHECK (fact_kind IN ('observed','inferred')),
      source_site TEXT NOT NULL,
      provenance_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      observed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_publication_shadow_events_intent
      ON publication_shadow_events(intent_id, event_id);
    CREATE TABLE IF NOT EXISTS publication_shadow_evaluations (
      evaluation_id TEXT PRIMARY KEY,
      intent_id TEXT NOT NULL REFERENCES publication_shadow_intents(intent_id),
      input_digest TEXT NOT NULL,
      decision TEXT NOT NULL,
      evaluation_json TEXT NOT NULL,
      evaluated_at TEXT NOT NULL,
      UNIQUE (intent_id, input_digest)
    );
    CREATE TABLE IF NOT EXISTS publication_shadow_receipts (
      intent_id TEXT PRIMARY KEY REFERENCES publication_shadow_intents(intent_id),
      receipt_id TEXT NOT NULL UNIQUE,
      terminal_state TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      recommended_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS publication_shadow_diagnostics (
      diagnostic_key TEXT PRIMARY KEY,
      intent_id TEXT,
      kind TEXT NOT NULL,
      detail_json TEXT NOT NULL,
      observed_at TEXT NOT NULL
    );
  `);
  for (const table of SHADOW_TABLES) {
    const triggerName = `trg_${table}_append_only`;
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${triggerName}_update
      BEFORE UPDATE ON ${table}
      BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS ${triggerName}_delete
      BEFORE DELETE ON ${table}
      BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
    `);
  }
}

function rowIntent(row) {
  if (!row) return null;
  return parsed(row.intent_json);
}

function storedEvent(row) {
  return {
    eventId: row.event_id,
    intentId: row.intent_id,
    observationKey: row.observation_key,
    eventType: row.event_type,
    factKind: row.fact_kind,
    sourceSite: row.source_site,
    provenance: parsed(row.provenance_json) || {},
    payload: parsed(row.payload_json) || {},
    observedAt: row.observed_at,
  };
}

export class PublicationShadowStore {
  constructor(db, { ensureSchema = true } = {}) {
    if (ensureSchema) ensurePublicationShadowSchema(db);
    this.db = db;
  }

  recordRepositoryObservation({ observationKey, configuredAlias = null, result }) {
    if (!observationKey) throw new TypeError('repository observationKey is required');
    const detail = stableJson(result || {});
    const existing = this.db.prepare('SELECT detail_json FROM publication_shadow_repository_observations WHERE observation_key = ?').get(observationKey);
    if (existing) return { inserted: false, duplicate: existing.detail_json === detail };
    this.db.prepare(`INSERT INTO publication_shadow_repository_observations
      (observation_key, configured_alias, repository_path, outcome, repository_identity, common_dir, detail_json, observed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(observationKey, configuredAlias, result?.repositoryPath || null, result?.status || 'invalid-repository', result?.repositoryIdentity || null, result?.gitCommonDir || null, detail, nowIso());
    if (result?.ok) {
      this.db.prepare(`INSERT OR IGNORE INTO publication_shadow_repository_aliases
        (repository_identity, configured_alias, repository_path, common_dir, observation_key, observed_at)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run(result.repositoryIdentity, configuredAlias || result.repositoryPath, result.repositoryPath, result.gitCommonDir, observationKey, nowIso());
    }
    return { inserted: true, duplicate: false };
  }

  recordIntent(input) {
    const model = input?.intentId ? input : createPublicationIntent(input);
    const existing = this.db.prepare('SELECT intent_json FROM publication_shadow_intents WHERE intent_id = ?').get(model.intentId);
    if (existing) return { ...model, inserted: false, duplicate: existing.intent_json === stableJson(model) };
    this.db.prepare(`INSERT INTO publication_shadow_intents
      (intent_id, collision_key, repository_identity, project, queue_row_id, attempt_id,
       candidate_commit, target_remote, target_ref, baseline_commit, intent_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(model.intentId, model.collisionKey, model.repositoryIdentity, model.project, model.queueRowId, model.attemptId,
        model.candidateCommit, model.targetRemote, model.targetRef, model.baselineCommit, stableJson(model), nowIso());
    const collisions = this.db.prepare('SELECT intent_id FROM publication_shadow_intents WHERE collision_key = ? ORDER BY intent_id').all(model.collisionKey);
    if (collisions.length > 1) {
      for (const collision of collisions) {
        this.appendDiagnostic({
          diagnosticKey: `intent-collision:${model.collisionKey}:${collision.intent_id}`,
          intentId: collision.intent_id,
          kind: 'intent-identity-contradiction',
          detail: { collisionKey: model.collisionKey, intentIds: collisions.map(item => item.intent_id) },
        });
      }
    }
    return { ...model, inserted: true, duplicate: false };
  }

  appendDiagnostic({ diagnosticKey, intentId = null, kind, detail = {} }) {
    this.db.prepare(`INSERT OR IGNORE INTO publication_shadow_diagnostics
      (diagnostic_key, intent_id, kind, detail_json, observed_at) VALUES (?, ?, ?, ?, ?)`)
      .run(diagnosticKey, intentId, kind, stableJson(detail), nowIso());
  }

  appendObservation(intentId, observation = {}) {
    const model = this.db.prepare('SELECT intent_id FROM publication_shadow_intents WHERE intent_id = ?').get(intentId);
    if (!model) throw new Error(`unknown publication shadow intent ${intentId}`);
    const observationKey = String(observation.observationKey || '').trim();
    const eventType = String(observation.eventType || '').trim();
    const factKind = String(observation.factKind || 'observed').trim();
    const sourceSite = String(observation.sourceSite || '').trim();
    if (!observationKey || !eventType || !sourceSite) throw new TypeError('observationKey, eventType, and sourceSite are required');
    if (!FACT_KINDS.has(factKind)) throw new TypeError(`invalid factKind ${factKind}`);
    const comparable = stableJson({ intentId, eventType, factKind, sourceSite, provenance: observation.provenance || {}, payload: observation.payload || {} });
    const existing = this.db.prepare('SELECT * FROM publication_shadow_events WHERE observation_key = ?').get(observationKey);
    if (existing) {
      const existingComparable = stableJson({
        intentId: existing.intent_id,
        eventType: existing.event_type,
        factKind: existing.fact_kind,
        sourceSite: existing.source_site,
        provenance: parsed(existing.provenance_json) || {},
        payload: parsed(existing.payload_json) || {},
      });
      if (existingComparable !== comparable) {
        this.appendDiagnostic({
          diagnosticKey: `observation-key-contradiction:${hash(`${observationKey}\0${comparable}`)}`,
          intentId,
          kind: 'observation-key-contradiction',
          detail: { observationKey, existingIntentId: existing.intent_id },
        });
        return { inserted: false, duplicate: false, contradiction: true };
      }
      return { inserted: false, duplicate: true, contradiction: false };
    }
    this.db.prepare(`INSERT INTO publication_shadow_events
      (intent_id, observation_key, event_type, fact_kind, source_site, provenance_json, payload_json, observed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(intentId, observationKey, eventType, factKind, sourceSite,
        stableJson(observation.provenance || {}), stableJson(observation.payload || {}), observation.observedAt || nowIso());
    const evaluation = this.evaluate(intentId);
    return { inserted: true, duplicate: false, contradiction: false, evaluation };
  }

  eventsFor(intentId) {
    return this.db.prepare('SELECT * FROM publication_shadow_events WHERE intent_id = ? ORDER BY event_id').all(intentId).map(storedEvent);
  }

  recommendReceipt(intentId, recommendation = {}) {
    const terminalState = String(recommendation.terminalState || '').trim();
    if (!terminalState) throw new TypeError('terminalState is required');
    const receipt = stableValue({ schemaVersion: PUBLICATION_SHADOW_SCHEMA_VERSION, intentId, diagnosticOnly: true, ...recommendation });
    const receiptId = `psr_${hash(stableJson(receipt))}`;
    const existing = this.db.prepare('SELECT * FROM publication_shadow_receipts WHERE intent_id = ?').get(intentId);
    if (existing) {
      const same = existing.receipt_json === stableJson(receipt);
      if (!same) {
        this.appendDiagnostic({
          diagnosticKey: `terminal-receipt-contradiction:${intentId}:${receiptId}`,
          intentId,
          kind: 'terminal-receipt-contradiction',
          detail: { existingReceiptId: existing.receipt_id, refusedReceiptId: receiptId },
        });
      }
      return { accepted: same, duplicate: same, contradiction: !same, receiptId: existing.receipt_id };
    }
    this.db.prepare(`INSERT INTO publication_shadow_receipts
      (intent_id, receipt_id, terminal_state, receipt_json, recommended_at) VALUES (?, ?, ?, ?, ?)`)
      .run(intentId, receiptId, terminalState, stableJson(receipt), nowIso());
    return { accepted: true, duplicate: false, contradiction: false, receiptId };
  }

  evaluate(intentId) {
    const row = this.db.prepare('SELECT * FROM publication_shadow_intents WHERE intent_id = ?').get(intentId);
    const model = rowIntent(row);
    if (!model) throw new Error(`unknown publication shadow intent ${intentId}`);
    const events = this.eventsFor(intentId);
    const collisionCount = this.db.prepare('SELECT COUNT(*) AS count FROM publication_shadow_intents WHERE collision_key = ?').get(model.collisionKey).count;
    const evaluation = evaluatePublicationShadow({ intent: model, events, collisionCount });
    const inputDigest = hash(stableJson(events.map(event => ({ observationKey: event.observationKey, eventType: event.eventType, payload: event.payload }))));
    const evaluationId = `pse_${hash(`${intentId}\0${inputDigest}\0${stableJson(evaluation)}`)}`;
    this.db.prepare(`INSERT OR IGNORE INTO publication_shadow_evaluations
      (evaluation_id, intent_id, input_digest, decision, evaluation_json, evaluated_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(evaluationId, intentId, inputDigest, evaluation.decision, stableJson(evaluation), nowIso());
    if (evaluation.terminalRecommendation) this.recommendReceipt(intentId, evaluation.terminalRecommendation);
    return evaluation;
  }

  exportReplay() {
    return {
      schemaVersion: PUBLICATION_SHADOW_SCHEMA_VERSION,
      repositoryObservations: this.db.prepare('SELECT * FROM publication_shadow_repository_observations ORDER BY observation_key').all(),
      intents: this.db.prepare('SELECT intent_json FROM publication_shadow_intents ORDER BY intent_id').all().map(row => parsed(row.intent_json)),
      events: this.db.prepare('SELECT * FROM publication_shadow_events ORDER BY event_id').all().map(storedEvent),
    };
  }

  replay(envelope = {}) {
    for (const observation of envelope.repositoryObservations || []) {
      this.recordRepositoryObservation({
        observationKey: observation.observation_key,
        configuredAlias: observation.configured_alias,
        result: parsed(observation.detail_json) || { status: observation.outcome },
      });
    }
    for (const model of envelope.intents || []) this.recordIntent(model);
    for (const event of envelope.events || []) this.appendObservation(event.intentId, event);
    for (const model of envelope.intents || []) this.evaluate(model.intentId);
    return this.snapshot();
  }

  snapshot() {
    const intents = this.db.prepare('SELECT intent_json FROM publication_shadow_intents ORDER BY intent_id').all().map(row => parsed(row.intent_json));
    const events = this.db.prepare('SELECT * FROM publication_shadow_events ORDER BY intent_id, observation_key').all().map(storedEvent)
      .map(({ eventId: _eventId, observedAt: _observedAt, ...event }) => event);
    const receipts = this.db.prepare('SELECT receipt_json FROM publication_shadow_receipts ORDER BY intent_id').all().map(row => parsed(row.receipt_json));
    const diagnostics = this.db.prepare('SELECT diagnostic_key, intent_id, kind, detail_json FROM publication_shadow_diagnostics ORDER BY diagnostic_key').all()
      .map(row => ({ diagnosticKey: row.diagnostic_key, intentId: row.intent_id, kind: row.kind, detail: parsed(row.detail_json) }));
    const repositories = this.db.prepare(`SELECT repository_identity, configured_alias, repository_path, common_dir
      FROM publication_shadow_repository_aliases ORDER BY repository_identity, configured_alias, repository_path`).all();
    return { schemaVersion: PUBLICATION_SHADOW_SCHEMA_VERSION, repositories, intents, events, receipts, diagnostics };
  }

  diagnostics() {
    const intents = this.db.prepare('SELECT * FROM publication_shadow_intents ORDER BY intent_id').all();
    const receipts = new Map(this.db.prepare('SELECT intent_id, terminal_state FROM publication_shadow_receipts').all().map(row => [row.intent_id, row]));
    const evaluations = [];
    const counts = { complete: 0, waiting: 0, conflicting: 0, contradictory: 0 };
    let multipleWriterIntents = 0;
    let containedWithoutCurrentTerminalReceipt = 0;
    let currentTerminalRowsWithoutCompleteShadowReceipt = 0;
    let matches = 0;
    let divergences = 0;
    for (const row of intents) {
      const model = rowIntent(row);
      const events = this.eventsFor(model.intentId);
      const collisionCount = this.db.prepare('SELECT COUNT(*) AS count FROM publication_shadow_intents WHERE collision_key = ?').get(model.collisionKey).count;
      const evaluation = evaluatePublicationShadow({ intent: model, events, collisionCount });
      evaluations.push(evaluation);
      counts[evaluation.state] = (counts[evaluation.state] || 0) + 1;
      const writers = new Set(events.filter(event => event.eventType === PUBLICATION_SHADOW_EVENTS.WRITER_ATTEMPTED).map(event => event.payload.writer).filter(Boolean));
      if (writers.size > 1) multipleWriterIntents += 1;
      if (evaluation.divergence === 'contained-without-current-terminal-receipt') containedWithoutCurrentTerminalReceipt += 1;
      const terminal = latestEvent(events, PUBLICATION_SHADOW_EVENTS.TERMINAL_VERDICT_OBSERVED);
      const terminalPayload = eventPayload(terminal?.event);
      const currentTerminal = Boolean(terminalPayload.verdict) || TERMINAL_CURRENT_STATUSES.has(String(terminalPayload.status || '').toLowerCase());
      if (currentTerminal && !receipts.has(model.intentId)) currentTerminalRowsWithoutCompleteShadowReceipt += 1;
      if (evaluation.divergence) divergences += 1;
      else if (terminal) matches += 1;
    }
    const aliasRepositories = this.db.prepare(`SELECT COUNT(*) AS count FROM (
      SELECT repository_identity FROM publication_shadow_repository_aliases
      GROUP BY repository_identity HAVING COUNT(DISTINCT configured_alias) > 1
    )`).get().count;
    const unresolvedRepositoryObservations = this.db.prepare(`SELECT COUNT(*) AS count
      FROM publication_shadow_repository_observations WHERE outcome <> 'resolved'`).get().count;
    return {
      schemaVersion: PUBLICATION_SHADOW_SCHEMA_VERSION,
      aliasRepositories,
      unresolvedRepositoryObservations,
      intentCounts: counts,
      currentWriterMatches: matches,
      currentWriterDivergences: divergences,
      containedWithoutCurrentTerminalReceipt,
      currentTerminalRowsWithoutCompleteShadowReceipt,
      multipleWriterIntents,
      shadowOriginatedGitMutationCalls: 0,
      productionRowWrites: 0,
      productionStateChanged: false,
      evaluations,
    };
  }
}

function attemptIdentity(input) {
  return String(input.attemptId || input.row?.owner_session_id || input.row?.sandbox_session_id || input.row?.fallback_attempt || 'attempt-1');
}

export function createPublicationShadowRuntime({
  db,
  enabled = true,
  readIdentity = resolveRepositorySerializationIdentityCached,
  hydrateIdentity = resolveRepositorySerializationIdentityAsync,
  processIdentity = `pid:${process.pid}`,
} = {}) {
  const store = db ? new PublicationShadowStore(db) : null;
  const runtime = {
    enabled: Boolean(enabled),
    observe(input = {}) {
      if (!runtime.enabled) return { observed: false, disabled: true, productionResult: input.productionResult };
      if (!store) return { observed: false, reason: 'shadow-store-unavailable', productionResult: input.productionResult };
      const observationKey = String(input.observationKey || `${input.sourceSite}:${input.queueRowId}:${input.eventType}:${hash(stableJson(input.payload || {}))}`).trim();
      const identity = readIdentity({ repositoryPath: input.repositoryPath });
      store.recordRepositoryObservation({
        observationKey: `repository:${observationKey}`,
        configuredAlias: input.project || null,
        result: identity,
      });
      if (!identity.ok) {
        try {
          Promise.resolve(hydrateIdentity({ repositoryPath: input.repositoryPath })).catch(() => {});
        } catch { /* Shadow hydration cannot change production. */ }
        store.appendDiagnostic({
          diagnosticKey: `repository-unresolved:${observationKey}`,
          kind: 'repository-identity-unresolved',
          detail: { adapter: input.adapter, sourceSite: input.sourceSite, outcome: identity.status, repositoryPath: identity.repositoryPath },
        });
        return { observed: false, reason: identity.status, productionResult: input.productionResult };
      }
      let model;
      try {
        const mapped = mapLegacyPublicationEvidence(input.row || {}, { transaction: input.transaction, lifecycle: input.lifecycle });
        model = createPublicationIntent({
          repositoryIdentity: identity.repositoryIdentity,
          project: input.project,
          queueRowId: input.queueRowId,
          attemptId: attemptIdentity(input),
          candidateCommit: input.candidateCommit || mapped.byField.commit_verified_hash.value || mapped.byField.reported_commit_hash.value,
          targetRemote: input.targetRemote,
          targetRef: input.targetRef,
          baselineCommit: input.baselineCommit,
        });
        store.recordIntent(model);
        if (input.row || input.transaction || input.lifecycle) {
          store.appendObservation(model.intentId, {
            eventType: PUBLICATION_SHADOW_EVENTS.LEGACY_EVIDENCE_OBSERVED,
            observationKey: `${observationKey}:legacy`,
            factKind: 'observed',
            sourceSite: input.sourceSite,
            provenance: { adapter: input.adapter, queueRowId: input.queueRowId, attemptId: model.attemptId, processIdentity },
            payload: mapped,
          });
        }
      } catch (error) {
        store.appendDiagnostic({
          diagnosticKey: `intent-incomplete:${observationKey}`,
          kind: 'intent-identity-incomplete',
          detail: { adapter: input.adapter, sourceSite: input.sourceSite, error: error?.message || String(error) },
        });
        return { observed: false, reason: 'intent-identity-incomplete', productionResult: input.productionResult };
      }
      const appended = store.appendObservation(model.intentId, {
        eventType: input.eventType,
        observationKey,
        factKind: input.factKind || 'observed',
        sourceSite: input.sourceSite,
        provenance: {
          adapter: input.adapter,
          queueRowId: model.queueRowId,
          attemptId: model.attemptId,
          processIdentity,
          runIdentity: input.runIdentity || null,
          candidateCommit: model.candidateCommit,
          targetRemote: model.targetRemote,
          targetRef: model.targetRef,
          baselineCommit: model.baselineCommit,
        },
        payload: input.payload || {},
      });
      const evaluation = store.evaluate(model.intentId);
      return { observed: true, intentId: model.intentId, appended, evaluation, productionResult: input.productionResult };
    },
    snapshot: () => store?.snapshot() || { schemaVersion: PUBLICATION_SHADOW_SCHEMA_VERSION, repositories: [], intents: [], events: [], receipts: [], diagnostics: [] },
    diagnostics: () => store?.diagnostics() || {
      schemaVersion: PUBLICATION_SHADOW_SCHEMA_VERSION,
      aliasRepositories: 0,
      unresolvedRepositoryObservations: 0,
      intentCounts: { complete: 0, waiting: 0, conflicting: 0, contradictory: 0 },
      currentWriterMatches: 0,
      currentWriterDivergences: 0,
      containedWithoutCurrentTerminalReceipt: 0,
      currentTerminalRowsWithoutCompleteShadowReceipt: 0,
      multipleWriterIntents: 0,
      shadowOriginatedGitMutationCalls: 0,
      productionRowWrites: 0,
      productionStateChanged: false,
      evaluations: [],
    },
    exportReplay: () => store?.exportReplay() || { schemaVersion: PUBLICATION_SHADOW_SCHEMA_VERSION, repositoryObservations: [], intents: [], events: [] },
    replay: envelope => store?.replay(envelope),
    store,
  };
  return runtime;
}
