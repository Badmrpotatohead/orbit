import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  invalidateRepositorySerializationIdentity,
  resolveRepositorySerializationIdentityAsync,
} from './publication-shadow.js';

const REPOSITORY_ID_RE = /^git-common-dir:[0-9a-f]{64}$/;
const GATE_TABLES = Object.freeze([
  'publication_writer_lane_modes',
  'publication_writer_permits',
  'publication_writer_permit_consumptions',
  'publication_writer_permit_completions',
  'publication_writer_gate_diagnostics',
]);

export const PUBLICATION_WRITER_GATE_SCHEMA_VERSION = 1;
export const LANE_MODES = Object.freeze({
  LEGACY: 'legacy',
  PROPOSAL_ONLY: 'proposal_only',
  AUTHORITY: 'authority',
  PAUSED: 'paused',
});
export const WRITER_GATE_RESULTS = Object.freeze({
  LEGACY_PERMIT: 'legacy_permit',
  PROPOSAL_ONLY: 'proposal_only',
  AUTHORITY_PERMIT: 'authority_permit',
  PAUSED: 'paused',
  IDENTITY_CONTRADICTION: 'identity_contradiction',
  WORKSPACE_INELIGIBLE: 'workspace_ineligible',
  AUTHORITY_UNAVAILABLE: 'authority_unavailable',
});

const nowIso = () => new Date().toISOString();
function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  return value ?? null;
}
const stableJson = value => JSON.stringify(stableValue(value));
const digest = value => createHash('sha256').update(String(value)).digest('hex');
const repositoryPathKey = value => {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const normalized = resolve(raw);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

function requiredString(value, field) {
  const normalized = String(value || '').trim();
  if (!normalized) throw new TypeError(`${field} is required`);
  return normalized;
}

function normalizeRepositoryIdentity(value) {
  const normalized = requiredString(value, 'repositoryIdentity');
  if (!REPOSITORY_ID_RE.test(normalized)) throw new TypeError('repositoryIdentity must be a resolved Git common-directory identity');
  return normalized;
}

function positiveInteger(value, field, { optional = false } = {}) {
  if (optional && value == null) return null;
  const normalized = Number(value);
  if (!Number.isSafeInteger(normalized) || normalized <= 0) throw new TypeError(`${field} must be a positive integer`);
  return normalized;
}

/**
 * #7577 — the one refusal reason that is a DEFERRAL, not a verdict.
 *
 * `authorizePublicationMutation` resolves a repository path's Git identity
 * asynchronously; a path it has never been told about is answered fail-closed
 * with this exact reason while the hydration it just started is still running.
 * A caller that treats that answer as final records "the writer gate refused"
 * for a repository the gate simply had not finished reading yet. Named here so
 * the deferral can be recognized by identity instead of by prose.
 */
export const IDENTITY_HYDRATION_PENDING_REASON = 'repository identity hydration pending';

function normalizeMode(value) {
  const mode = String(value || '').trim().toLowerCase();
  if (!Object.values(LANE_MODES).includes(mode)) throw new TypeError(`unsupported lane mode ${mode || '(missing)'}`);
  return mode;
}

export function ensurePublicationWriterGateSchema(db) {
  if (!db?.exec || !db?.prepare) throw new TypeError('SQLite database is required');
  db.exec(`
    CREATE TABLE IF NOT EXISTS publication_writer_lane_modes (
      repository_identity TEXT NOT NULL,
      generation INTEGER NOT NULL,
      git_common_dir TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('legacy', 'proposal_only', 'authority', 'paused')),
      authority_generation INTEGER,
      workspace_generation INTEGER,
      previous_generation INTEGER,
      created_by TEXT NOT NULL,
      reason TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (repository_identity, generation)
    );
    CREATE TABLE IF NOT EXISTS publication_writer_permits (
      permit_id TEXT PRIMARY KEY,
      repository_identity TEXT NOT NULL,
      lane_generation INTEGER NOT NULL,
      result TEXT NOT NULL CHECK (result IN ('legacy_permit', 'authority_permit')),
      writer_site TEXT NOT NULL,
      mutation_identity TEXT NOT NULL,
      authority_generation INTEGER,
      workspace_generation INTEGER,
      permit_json TEXT NOT NULL,
      issued_at TEXT NOT NULL,
      UNIQUE (repository_identity, lane_generation, writer_site, mutation_identity)
    );
    CREATE TABLE IF NOT EXISTS publication_writer_permit_consumptions (
      permit_id TEXT PRIMARY KEY REFERENCES publication_writer_permits(permit_id),
      consumption_json TEXT NOT NULL,
      consumed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS publication_writer_permit_completions (
      permit_id TEXT PRIMARY KEY REFERENCES publication_writer_permits(permit_id),
      completion_json TEXT NOT NULL,
      completed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS publication_writer_gate_diagnostics (
      diagnostic_id TEXT PRIMARY KEY,
      repository_identity TEXT,
      result TEXT NOT NULL,
      detail_json TEXT NOT NULL,
      observed_at TEXT NOT NULL
    );
  `);
  for (const table of GATE_TABLES) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_${table}_append_only_update
      BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS trg_${table}_append_only_delete
      BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
    `);
  }
}

function storedLane(row) {
  if (!row) return null;
  return {
    repositoryIdentity: row.repository_identity,
    generation: Number(row.generation),
    gitCommonDir: row.git_common_dir,
    mode: row.mode,
    authorityGeneration: row.authority_generation == null ? null : Number(row.authority_generation),
    workspaceGeneration: row.workspace_generation == null ? null : Number(row.workspace_generation),
    previousGeneration: row.previous_generation == null ? null : Number(row.previous_generation),
    createdBy: row.created_by,
    reason: row.reason,
    createdAt: row.created_at,
  };
}

function storedPermit(row) {
  if (!row) return null;
  return { ...JSON.parse(row.permit_json), permitId: row.permit_id, issuedAt: row.issued_at };
}

export class PublicationWriterGateStore {
  constructor(db, { ensureSchema = true, authorityAvailable = true } = {}) {
    if (ensureSchema) ensurePublicationWriterGateSchema(db);
    this.db = db;
    this.authorityAvailable = authorityAvailable === true;
  }

  latestLane(repositoryIdentity) {
    return storedLane(this.db.prepare(`SELECT * FROM publication_writer_lane_modes
      WHERE repository_identity = ? ORDER BY generation DESC LIMIT 1`).get(String(repositoryIdentity || '')));
  }

  initializeLane({ repositoryIdentity, gitCommonDir, mode = LANE_MODES.LEGACY, authorityGeneration = null, workspaceGeneration = null, createdBy, reason = 'phase3a-explicit-initial-mode' } = {}) {
    const identity = normalizeRepositoryIdentity(repositoryIdentity);
    const commonDir = requiredString(gitCommonDir, 'gitCommonDir');
    const nextMode = normalizeMode(mode);
    const existing = this.latestLane(identity);
    if (existing) {
      if (existing.gitCommonDir !== commonDir || existing.mode !== nextMode) return { ok: false, result: WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, existing };
      return { ok: true, inserted: false, replay: true, ...existing };
    }
    const authority = positiveInteger(authorityGeneration, 'authorityGeneration', { optional: nextMode !== LANE_MODES.AUTHORITY });
    const workspace = positiveInteger(workspaceGeneration, 'workspaceGeneration', { optional: nextMode !== LANE_MODES.AUTHORITY });
    this.db.prepare(`INSERT INTO publication_writer_lane_modes
      (repository_identity, generation, git_common_dir, mode, authority_generation, workspace_generation,
       previous_generation, created_by, reason, created_at) VALUES (?, 1, ?, ?, ?, ?, NULL, ?, ?, ?)`)
      .run(identity, commonDir, nextMode, authority, workspace, requiredString(createdBy, 'createdBy'), reason, nowIso());
    return { ok: true, inserted: true, replay: false, ...this.latestLane(identity) };
  }

  transitionLaneMode({ repositoryIdentity, gitCommonDir, expectedGeneration, nextMode, authorityGeneration = null, workspaceGeneration = null, createdBy, reason = 'reviewed-mode-transition' } = {}) {
    const identity = normalizeRepositoryIdentity(repositoryIdentity);
    const commonDir = requiredString(gitCommonDir, 'gitCommonDir');
    const current = this.latestLane(identity);
    const expected = positiveInteger(expectedGeneration, 'expectedGeneration');
    if (!current || current.generation !== expected || current.gitCommonDir !== commonDir) {
      return { ok: false, result: WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, existing: current };
    }
    const mode = normalizeMode(nextMode);
    const authority = positiveInteger(authorityGeneration, 'authorityGeneration', { optional: mode !== LANE_MODES.AUTHORITY });
    const workspace = positiveInteger(workspaceGeneration, 'workspaceGeneration', { optional: mode !== LANE_MODES.AUTHORITY });
    const generation = current.generation + 1;
    const unfinished = this.db.prepare(`SELECT COUNT(*) AS count
      FROM publication_writer_permits p
      LEFT JOIN publication_writer_permit_completions c ON c.permit_id = p.permit_id
      WHERE p.repository_identity = ? AND p.lane_generation = ? AND c.permit_id IS NULL`)
      .get(identity, current.generation);
    if (Number(unfinished?.count || 0) > 0) {
      return { ok: false, result: WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE, reason: 'lane-has-unfinished-mutation-permits', existing: current };
    }
    try {
      this.db.prepare(`INSERT INTO publication_writer_lane_modes
        (repository_identity, generation, git_common_dir, mode, authority_generation, workspace_generation,
         previous_generation, created_by, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(identity, generation, commonDir, mode, authority, workspace, current.generation,
          requiredString(createdBy, 'createdBy'), reason, nowIso());
    } catch (error) {
      return { ok: false, result: WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, error: error?.message || String(error), existing: this.latestLane(identity) };
    }
    return { ok: true, inserted: true, replay: false, ...this.latestLane(identity) };
  }

  pauseLaneImmediately({ repositoryIdentity, gitCommonDir, expectedGeneration, createdBy, reason = 'kill-switch-paused-mutation' } = {}) {
    const identity = normalizeRepositoryIdentity(repositoryIdentity);
    const commonDir = requiredString(gitCommonDir, 'gitCommonDir');
    const current = this.latestLane(identity);
    const expected = positiveInteger(expectedGeneration, 'expectedGeneration');
    if (!current || current.generation !== expected || current.gitCommonDir !== commonDir) {
      return { ok: false, result: WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, existing: current };
    }
    if (current.mode === LANE_MODES.PAUSED) return { ok: true, inserted: false, replay: true, ...current };
    const generation = current.generation + 1;
    try {
      this.db.prepare(`INSERT INTO publication_writer_lane_modes
        (repository_identity, generation, git_common_dir, mode, authority_generation, workspace_generation,
         previous_generation, created_by, reason, created_at) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`)
        .run(identity, generation, commonDir, LANE_MODES.PAUSED, current.generation,
          requiredString(createdBy, 'createdBy'), reason, nowIso());
    } catch (error) {
      return { ok: false, result: WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, error: error?.message || String(error), existing: this.latestLane(identity) };
    }
    return { ok: true, inserted: true, replay: false, invalidatedOutstandingPermits: true, ...this.latestLane(identity) };
  }

  diagnose(result, detail = {}) {
    const model = stableValue({ result, detail });
    const diagnosticId = `pwd_${digest(stableJson(model))}`;
    this.db.prepare(`INSERT OR IGNORE INTO publication_writer_gate_diagnostics
      (diagnostic_id, repository_identity, result, detail_json, observed_at) VALUES (?, ?, ?, ?, ?)`)
      .run(diagnosticId, detail.repositoryIdentity || null, result, stableJson(detail), nowIso());
    return { result, diagnosticId, ...detail };
  }

  issuePermit({ repositoryIdentity, gitCommonDir, writerSite, mutationIdentity, requestedWriter = 'legacy', authorityGeneration = null, workspaceGeneration = null, workspaceEligible = false } = {}) {
    let identity;
    try { identity = normalizeRepositoryIdentity(repositoryIdentity); } catch (error) {
      return this.diagnose(WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, { repositoryIdentity: repositoryIdentity || null, reason: error?.message || String(error) });
    }
    const commonDir = String(gitCommonDir || '').trim();
    const lane = this.latestLane(identity);
    if (!lane) return this.diagnose(WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE, { repositoryIdentity: identity, reason: 'durable-lane-mode-missing' });
    if (!commonDir || lane.gitCommonDir !== commonDir) {
      return this.diagnose(WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, { repositoryIdentity: identity, reason: 'Git common-directory mismatch', expected: lane.gitCommonDir, actual: commonDir || null });
    }
    if (lane.mode === LANE_MODES.PAUSED) return this.diagnose(WRITER_GATE_RESULTS.PAUSED, { repositoryIdentity: identity, generation: lane.generation, reason: 'lane mode is paused' });
    if (lane.mode === LANE_MODES.PROPOSAL_ONLY) return this.diagnose(WRITER_GATE_RESULTS.PROPOSAL_ONLY, { repositoryIdentity: identity, generation: lane.generation, reason: 'lane mode is proposal_only' });
    const authorityRequested = requestedWriter === 'authority';
    if (lane.mode === LANE_MODES.AUTHORITY) {
      if (!authorityRequested) return this.diagnose(WRITER_GATE_RESULTS.PROPOSAL_ONLY, { repositoryIdentity: identity, generation: lane.generation, reason: 'legacy writer disabled for authority lane' });
      if (!this.authorityAvailable) return this.diagnose(WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE, { repositoryIdentity: identity, generation: lane.generation, reason: 'authority writer unavailable for this runtime' });
      if (Number(authorityGeneration) !== lane.authorityGeneration || Number(workspaceGeneration) !== lane.workspaceGeneration) {
        return this.diagnose(WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, { repositoryIdentity: identity, generation: lane.generation, reason: 'authority or workspace generation mismatch' });
      }
      if (workspaceEligible !== true) return this.diagnose(WRITER_GATE_RESULTS.WORKSPACE_INELIGIBLE, { repositoryIdentity: identity, generation: lane.generation, reason: 'publication workspace not proven eligible' });
    } else if (authorityRequested) {
      return this.diagnose(WRITER_GATE_RESULTS.PROPOSAL_ONLY, { repositoryIdentity: identity, generation: lane.generation, reason: 'authority writer disabled for legacy lane' });
    }

    const result = lane.mode === LANE_MODES.LEGACY ? WRITER_GATE_RESULTS.LEGACY_PERMIT : WRITER_GATE_RESULTS.AUTHORITY_PERMIT;
    const permitModel = stableValue({
      schemaVersion: PUBLICATION_WRITER_GATE_SCHEMA_VERSION,
      repositoryIdentity: identity,
      gitCommonDir: commonDir,
      laneGeneration: lane.generation,
      laneMode: lane.mode,
      result,
      writerSite: requiredString(writerSite, 'writerSite'),
      mutationIdentity: requiredString(mutationIdentity, 'mutationIdentity'),
      authorityGeneration: lane.authorityGeneration,
      workspaceGeneration: lane.workspaceGeneration,
    });
    const permitId = `pwp_${digest(stableJson(permitModel))}`;
    const existing = this.db.prepare('SELECT * FROM publication_writer_permits WHERE permit_id = ?').get(permitId);
    if (existing) {
      const consumed = this.db.prepare('SELECT 1 FROM publication_writer_permit_consumptions WHERE permit_id = ?').get(permitId);
      if (consumed) return this.diagnose(WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, { repositoryIdentity: identity, generation: lane.generation, reason: 'permit already consumed', permitId });
      return { result, permit: storedPermit(existing), replay: true };
    }
    this.db.prepare(`INSERT INTO publication_writer_permits
      (permit_id, repository_identity, lane_generation, result, writer_site, mutation_identity,
       authority_generation, workspace_generation, permit_json, issued_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(permitId, identity, lane.generation, result, permitModel.writerSite, permitModel.mutationIdentity,
        lane.authorityGeneration, lane.workspaceGeneration, stableJson(permitModel), nowIso());
    return { result, permit: storedPermit(this.db.prepare('SELECT * FROM publication_writer_permits WHERE permit_id = ?').get(permitId)), replay: false };
  }

  consumePermit({ permitId, repositoryIdentity, gitCommonDir, laneGeneration, result, writerSite, mutationIdentity, authorityGeneration = null, workspaceGeneration = null } = {}) {
    const stored = storedPermit(this.db.prepare('SELECT * FROM publication_writer_permits WHERE permit_id = ?').get(String(permitId || '')));
    if (!stored) return this.diagnose(WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, { repositoryIdentity: repositoryIdentity || null, reason: 'permit missing' });
    const proposed = stableValue({ repositoryIdentity, gitCommonDir, laneGeneration, result, writerSite, mutationIdentity, authorityGeneration, workspaceGeneration });
    const expected = stableValue({
      repositoryIdentity: stored.repositoryIdentity,
      gitCommonDir: stored.gitCommonDir,
      laneGeneration: stored.laneGeneration,
      result: stored.result,
      writerSite: stored.writerSite,
      mutationIdentity: stored.mutationIdentity,
      authorityGeneration: stored.authorityGeneration,
      workspaceGeneration: stored.workspaceGeneration,
    });
    const lane = this.latestLane(stored.repositoryIdentity);
    if (stableJson(proposed) !== stableJson(expected) || !lane || lane.generation !== stored.laneGeneration || lane.mode !== stored.laneMode) {
      return this.diagnose(WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, { repositoryIdentity: stored.repositoryIdentity, reason: 'permit is stale or mismatched', permitId: stored.permitId });
    }
    const consumption = stableJson({ permitId: stored.permitId, ...expected });
    if (this.db.prepare('SELECT 1 FROM publication_writer_permit_consumptions WHERE permit_id = ?').get(stored.permitId)) {
      return this.diagnose(WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, { repositoryIdentity: stored.repositoryIdentity, reason: 'permit already consumed', permitId: stored.permitId });
    }
    try {
      this.db.prepare(`INSERT INTO publication_writer_permit_consumptions
        (permit_id, consumption_json, consumed_at) VALUES (?, ?, ?)`)
        .run(stored.permitId, consumption, nowIso());
    } catch {
      return this.diagnose(WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, { repositoryIdentity: stored.repositoryIdentity, reason: 'permit already consumed', permitId: stored.permitId });
    }
    return { ok: true, result: stored.result, permitId: stored.permitId };
  }

  completePermit({ permitId, outcome = 'completed' } = {}) {
    const id = requiredString(permitId, 'permitId');
    const consumed = this.db.prepare('SELECT 1 FROM publication_writer_permit_consumptions WHERE permit_id = ?').get(id);
    if (!consumed) return { ok: false, result: WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, reason: 'permit was not consumed' };
    const detail = stableJson({ permitId: id, outcome: String(outcome || 'completed') });
    const existing = this.db.prepare('SELECT completion_json FROM publication_writer_permit_completions WHERE permit_id = ?').get(id);
    if (existing) return { ok: existing.completion_json === detail, replay: true, result: existing.completion_json === detail ? 'completed' : WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION };
    this.db.prepare(`INSERT INTO publication_writer_permit_completions
      (permit_id, completion_json, completed_at) VALUES (?, ?, ?)`)
      .run(id, detail, nowIso());
    return { ok: true, replay: false, result: 'completed' };
  }

  snapshot() {
    const rows = this.db.prepare('SELECT * FROM publication_writer_lane_modes ORDER BY repository_identity, generation').all().map(storedLane);
    const latest = new Map();
    for (const row of rows) latest.set(row.repositoryIdentity, row.generation);
    return {
      schemaVersion: PUBLICATION_WRITER_GATE_SCHEMA_VERSION,
      lanes: rows.map(row => ({ ...row, current: latest.get(row.repositoryIdentity) === row.generation })),
      permits: this.db.prepare('SELECT * FROM publication_writer_permits ORDER BY permit_id').all().map(storedPermit),
      consumptions: this.db.prepare('SELECT * FROM publication_writer_permit_consumptions ORDER BY permit_id').all().map(row => ({ permitId: row.permit_id, detail: JSON.parse(row.consumption_json), consumedAt: row.consumed_at })),
      completions: this.db.prepare('SELECT * FROM publication_writer_permit_completions ORDER BY permit_id').all().map(row => ({ permitId: row.permit_id, detail: JSON.parse(row.completion_json), completedAt: row.completed_at })),
      diagnostics: this.db.prepare('SELECT * FROM publication_writer_gate_diagnostics ORDER BY diagnostic_id').all().map(row => ({ diagnosticId: row.diagnostic_id, repositoryIdentity: row.repository_identity, result: row.result, detail: JSON.parse(row.detail_json), observedAt: row.observed_at })),
    };
  }
}

let configuredRuntime = null;
const WRITER_IDENTITY_TTL_MS = 10 * 60_000;

function rememberConfiguredProject(runtime, project, repositoryPath) {
  const path = String(repositoryPath || '').trim();
  const key = repositoryPathKey(path);
  if (!key) return null;
  const configured = { project: String(project || '').trim() || null, repositoryPath: path };
  runtime.configuredProjects.set(key, configured);
  return configured;
}

function rememberIdentityFailure(runtime, repositoryPath, failure) {
  const key = repositoryPathKey(repositoryPath);
  if (key) {
    runtime.identityFailures.set(key, failure);
    runtime.configuredRepositories.delete(key);
    runtime.identityExpiresAt.delete(key);
  }
  return failure;
}

function rememberResolvedIdentity(runtime, repositoryPath, identity, { configured = false } = {}) {
  const key = repositoryPathKey(repositoryPath);
  runtime.aliases.set(identity.comparisonKey, identity);
  if (key) {
    runtime.configuredRepositories.set(key, identity);
    runtime.identityExpiresAt.set(key, Date.now() + WRITER_IDENTITY_TTL_MS);
    runtime.identityFailures.delete(key);
  }
  if (configured) runtime.configuredRepositoryIdentities.add(identity.repositoryIdentity);
  return identity;
}

function initializeConfiguredLane(runtime, configured, identity, {
  createdBy,
  reason,
  preserveExistingMode = false,
} = {}) {
  let initialized;
  try {
    const existing = runtime.store.latestLane(identity.repositoryIdentity);
    if (preserveExistingMode && existing) {
      if (existing.gitCommonDir !== identity.gitCommonDir) {
        return {
          ok: false,
          identity,
          result: WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION,
          reason: 'Git common-directory mismatch during configured-project identity refresh',
          existing,
        };
      }
      return { ok: true, identity, lane: { ok: true, inserted: false, replay: true, ...existing } };
    }
    initialized = runtime.store.initializeLane({
      repositoryIdentity: identity.repositoryIdentity,
      gitCommonDir: identity.gitCommonDir,
      mode: LANE_MODES.LEGACY,
      createdBy,
      reason,
    });
  } catch (error) {
    return { ok: false, identity, result: WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE, reason: error?.message || String(error) };
  }
  return { ok: initialized.ok === true, identity, lane: initialized };
}

function provisionConfiguredProjectLaneSynchronously(runtime, configured, options = {}) {
  let identity;
  try {
    identity = runtime.synchronousIdentityResolver({
      repositoryPath: configured.repositoryPath,
      ...(runtime.runGit ? { runGit: runtime.runGit } : {}),
    });
  } catch (error) {
    return rememberIdentityFailure(runtime, configured.repositoryPath, {
      ok: false,
      result: WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION,
      reason: error?.message || String(error),
    });
  }
  if (!identity?.ok) {
    return rememberIdentityFailure(runtime, configured.repositoryPath, {
      ok: false,
      result: WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION,
      reason: identity?.status || 'repository identity unresolved',
    });
  }
  rememberResolvedIdentity(runtime, configured.repositoryPath, identity, { configured: true });
  return initializeConfiguredLane(runtime, configured, identity, options);
}

function hydrateRepositoryIdentity(runtime, configured, {
  createdBy = 'asynchronous-identity-hydration',
  reason = 'asynchronous repository identity hydration',
  lane = 'default',
  preserveExistingMode = false,
} = {}) {
  const repositoryPath = String(configured?.repositoryPath || '').trim();
  const key = repositoryPathKey(repositoryPath);
  if (!key) return Promise.resolve({ ok: false, result: WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, reason: 'configured-project-path-missing' });
  const existing = runtime.identityHydrations.get(key);
  if (existing) return existing;
  const cachedIdentity = runtime.configuredRepositories.get(key);
  if (cachedIdentity?.ok && Number(runtime.identityExpiresAt.get(key) || 0) > Date.now()) {
    return Promise.resolve(configured?.project
      ? initializeConfiguredLane(runtime, configured, cachedIdentity, { createdBy, reason, preserveExistingMode })
      : { ok: true, identity: cachedIdentity });
  }

  const hydration = Promise.resolve()
    .then(() => runtime.identityResolver({
      repositoryPath,
      lane: lane === 'recovery' ? 'recovery' : 'default',
      ...(runtime.runGit ? { runGit: runtime.runGit } : {}),
    }))
    .then(identity => {
      if (!identity?.ok) {
        // 'identity-unavailable' is the resolver saying it could not ANSWER
        // (git worker timeout / unavailable worker), not that the repository
        // contradicts its lane. Measured 2026-10-06 (#7961 HX): the startup
        // hydration timed out after 30000ms under machine load, and the first
        // shipped verdict for that repository ~60s later was refused as
        // `identity_contradiction` while the same identity resolved fine moments
        // later. Record it as transient so authorization answers with the
        // deferred `authority_unavailable` shape a caller can await and re-ask.
        const transient = identity?.status === 'identity-unavailable';
        return rememberIdentityFailure(runtime, repositoryPath, {
          ok: false,
          result: transient ? WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE : WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION,
          reason: identity?.status || 'repository identity unresolved',
          transient,
          identity,
        });
      }
      rememberResolvedIdentity(runtime, repositoryPath, identity, { configured: Boolean(configured?.project) });
      return configured?.project
        ? initializeConfiguredLane(runtime, configured, identity, { createdBy, reason, preserveExistingMode })
        : { ok: true, identity };
    })
    .catch(error => rememberIdentityFailure(runtime, repositoryPath, {
      ok: false,
      result: WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE,
      reason: error?.message || String(error),
    }))
    .finally(() => {
      if (runtime.identityHydrations.get(key) === hydration) runtime.identityHydrations.delete(key);
    });
  runtime.identityHydrations.set(key, hydration);
  return hydration;
}

export function configurePublicationWriterGateRuntime({
  db,
  projects = {},
  authorityAvailable = true,
  identityResolver = null,
  runGit,
} = {}) {
  const store = new PublicationWriterGateStore(db, { authorityAvailable });
  const aliases = new Map();
  const configuredRepositories = new Map();
  const configuredRepositoryIdentities = new Set();
  const configuredProjects = new Map();
  const identityExpiresAt = new Map();
  const identityFailures = new Map();
  const identityHydrations = new Map();
  const unresolved = [];
  configuredRuntime = {
    enabled: false,
    store,
    aliases,
    configuredRepositories,
    configuredRepositoryIdentities,
    configuredProjects,
    identityExpiresAt,
    identityFailures,
    identityHydrations,
    unresolved,
    identityResolver: identityResolver || resolveRepositorySerializationIdentityAsync,
    synchronousIdentityResolver: typeof identityResolver === 'function'
      && identityResolver.constructor?.name !== 'AsyncFunction'
      ? identityResolver
      : null,
    runGit,
    ready: Promise.resolve([]),
  };
  const startupHydrations = [];
  for (const [project, config] of Object.entries(projects || {}).sort(([left], [right]) => left.localeCompare(right))) {
    const repositoryPath = String(config?.path || '').trim();
    const configured = rememberConfiguredProject(configuredRuntime, project, repositoryPath);
    if (!configured) {
      unresolved.push({ project, repositoryPath: repositoryPath || null, result: WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION });
      continue;
    }
    const options = {
      createdBy: 'phase3a-existing-lane-migration',
      reason: `explicit legacy mode for configured project ${project}`,
    };
    if (configuredRuntime.synchronousIdentityResolver) {
      const provisioned = provisionConfiguredProjectLaneSynchronously(configuredRuntime, configured, options);
      if (!provisioned?.ok) {
        unresolved.push({
          project,
          repositoryPath: repositoryPath || null,
          result: provisioned?.result || provisioned?.lane?.result || WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION,
        });
      }
    } else {
      startupHydrations.push({ configured, options, project, repositoryPath });
    }
  }
  // Hydrate configured repositories one at a time so startup discovery cannot
  // occupy the entire two-worker Git pool. A foreground authorization for a
  // repository that has not reached the head of this list can start a recovery-
  // lane hydration and jump ahead after the currently running identity task.
  configuredRuntime.ready = (async () => {
    const results = [];
    for (const item of startupHydrations) {
      const provisioned = await hydrateRepositoryIdentity(
        configuredRuntime,
        item.configured,
        { ...item.options, lane: 'default' },
      );
      if (!provisioned?.ok) {
        unresolved.push({
          project: item.project,
          repositoryPath: item.repositoryPath || null,
          result: provisioned?.result || provisioned?.lane?.result || WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION,
        });
      }
      results.push(provisioned);
    }
    return results;
  })();
  configuredRuntime.enabled = configuredProjects.size > 0 || unresolved.length > 0;
  return configuredRuntime;
}

export async function waitForPublicationWriterGateHydration() {
  const runtime = configuredRuntime;
  if (!runtime) return { ok: false, skipped: true, reason: 'runtime-not-configured' };
  await runtime.ready;
  while (runtime.identityHydrations.size > 0) {
    await Promise.allSettled([...runtime.identityHydrations.values()]);
  }
  return {
    ok: runtime.identityFailures.size === 0,
    unresolved: [...runtime.identityFailures.entries()].map(([repositoryPath, failure]) => ({ repositoryPath, ...failure })),
  };
}

/**
 * Register a configured project and start its off-thread identity hydration.
 * Authorization remains fail-closed until the durable lane is ready.
 */
export function seedPublicationWriterLaneForConfiguredProject({ project, repositoryPath } = {}) {
  const runtime = configuredRuntime;
  if (!runtime) return { ok: false, skipped: true, reason: 'runtime-not-configured' };
  const configured = rememberConfiguredProject(runtime, project, repositoryPath);
  if (!configured) return { ok: false, reason: 'configured-project-path-missing' };
  runtime.enabled = true;
  const options = {
    createdBy: 'project-registration',
    reason: `default legacy mode for registered project ${configured.project || '(unknown)'}`,
  };
  if (runtime.synchronousIdentityResolver) {
    return provisionConfiguredProjectLaneSynchronously(runtime, configured, options);
  }
  hydrateRepositoryIdentity(runtime, configured, { ...options, lane: 'recovery' });
  return { ok: false, pending: true, result: WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE, reason: 'repository identity hydration pending' };
}

/**
 * Re-resolve a configured project's publication identity after its Git
 * topology changed. This is an explicit async preparation step for mutation
 * paths that create a repository after Orbit startup; the synchronous writer
 * gate remains fail-closed and is not weakened.
 */
export async function refreshPublicationWriterLaneForConfiguredProject({ project, repositoryPath } = {}) {
  const runtime = configuredRuntime;
  if (!runtime) return { ok: false, skipped: true, reason: 'runtime-not-configured' };
  const configured = rememberConfiguredProject(runtime, project, repositoryPath);
  if (!configured) return { ok: false, reason: 'configured-project-path-missing' };
  runtime.enabled = true;
  const key = repositoryPathKey(configured.repositoryPath);
  const existingHydration = runtime.identityHydrations.get(key);
  if (existingHydration) await existingHydration.catch(() => {});

  invalidateRepositorySerializationIdentity(configured.repositoryPath);
  runtime.configuredRepositories.delete(key);
  runtime.identityExpiresAt.delete(key);
  runtime.identityFailures.delete(key);

  return hydrateRepositoryIdentity(runtime, configured, {
    createdBy: 'configured-project-identity-refresh',
    reason: `refresh publication identity after Git topology change for ${configured.project || '(unknown)'}`,
    lane: 'recovery',
    preserveExistingMode: true,
  });
}

export function publicationWriterGateRuntime() {
  return configuredRuntime;
}

export function resetPublicationWriterGateRuntimeForTests() {
  configuredRuntime = null;
}

/**
 * Resolve, issue, and consume one permit before a production mutation. Direct
 * unit-level callers remain unenforced until queue initialization installs the
 * durable runtime; the running Orbit process always configures it in initQueue.
 */
export function authorizePublicationMutation({
  repositoryPath,
  writerSite,
  mutationIdentity = randomUUID(),
  requestedWriter = 'legacy',
  authorityGeneration = null,
  workspaceGeneration = null,
  workspaceEligible = false,
} = {}) {
  const runtime = configuredRuntime;
  if (!runtime?.enabled) return { enforced: false, result: 'runtime_not_configured' };
  const key = repositoryPathKey(repositoryPath);
  if (!key) return { enforced: true, result: WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, reason: 'repository path was not supplied' };
  const configuredProject = runtime.configuredProjects?.get(key);
  let identity = runtime.configuredRepositories?.get(key);
  if (identity?.ok && Number(runtime.identityExpiresAt.get(key) || 0) <= Date.now()) {
    // A previously verified identity remains usable for this one mutation while
    // it is revalidated off-thread. If revalidation fails, the failure path
    // evicts it so every later mutation fails closed. This avoids a guaranteed
    // user-visible rejection at each cache boundary without accepting a cold or
    // contradictory repository identity.
    hydrateRepositoryIdentity(runtime, configuredProject || { repositoryPath }, {
      createdBy: configuredProject ? 'configured-project-gate-refresh' : 'repository-alias-gate-refresh',
      reason: configuredProject
        ? `refresh configured project ${configuredProject.project || '(unknown)'}`
        : 'refresh repository alias before its next writer authorization',
      lane: 'recovery',
    });
  }
  if (!identity?.ok) {
    hydrateRepositoryIdentity(runtime, configuredProject || { repositoryPath }, {
      createdBy: configuredProject ? 'configured-project-gate-hydration' : 'repository-alias-gate-hydration',
      reason: configuredProject
        ? `hydrate configured project ${configuredProject.project || '(unknown)'}`
        : 'hydrate repository alias before writer authorization',
      lane: 'recovery',
    });
    const recorded = runtime.identityFailures.get(key);
    // A transient failure (the resolver could not answer) is not a verdict on
    // the repository: the hydration started just above is re-asking, so this
    // answer is the same deferral as a cold identity. Only a definitive
    // resolver answer is reported as a contradiction.
    const failure = recorded?.transient === true ? null : recorded;
    // #7577 — say which path was asked about, and whether this answer is the
    // deferred one (hydration running, `deferred: true`) or a recorded
    // identity failure. Without both, the caller can only log the result
    // label and an operator cannot name the condition from the trace.
    return {
      enforced: true,
      result: failure ? WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION : WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE,
      reason: failure?.reason || IDENTITY_HYDRATION_PENDING_REASON,
      repositoryPath: repositoryPath,
      deferred: !failure,
      ...(recorded?.transient === true ? { previousHydrationFailure: recorded.identity?.reason || recorded.reason } : {}),
    };
  }
  const mapsToConfiguredProject = !!configuredProject
    || runtime.configuredRepositoryIdentities?.has(identity.repositoryIdentity);
  if (!runtime.store.latestLane(identity.repositoryIdentity) && mapsToConfiguredProject) {
    let initialized;
    try {
      initialized = runtime.store.initializeLane({
        repositoryIdentity: identity.repositoryIdentity,
        gitCommonDir: identity.gitCommonDir,
        mode: LANE_MODES.LEGACY,
        createdBy: 'configured-project-gate-fallback',
        reason: `fallback default legacy mode for configured project ${configuredProject?.project || '(repository alias)'}`,
      });
    } catch (error) {
      return { enforced: true, result: WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE, reason: error?.message || String(error) };
    }
    if (initialized.ok) {
      runtime.aliases.set(identity.comparisonKey, identity);
      runtime.configuredRepositories.set(repositoryPathKey(repositoryPath), identity);
      runtime.configuredRepositoryIdentities.add(identity.repositoryIdentity);
    }
  }
  let issued;
  try {
    issued = runtime.store.issuePermit({
      repositoryIdentity: identity.repositoryIdentity,
      gitCommonDir: identity.gitCommonDir,
      writerSite,
      mutationIdentity,
      requestedWriter,
      authorityGeneration,
      workspaceGeneration,
      workspaceEligible,
    });
  } catch (error) {
    return { enforced: true, result: WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE, reason: error?.message || String(error) };
  }
  if (!issued.permit) return { enforced: true, ...issued };
  try {
    const consumed = runtime.store.consumePermit(issued.permit);
    return consumed.ok
      ? { enforced: true, result: issued.result, permitId: issued.permit.permitId, repositoryIdentity: identity.repositoryIdentity }
      : { enforced: true, ...consumed };
  } catch (error) {
    return { enforced: true, result: WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE, reason: error?.message || String(error) };
  }
}

/**
 * #7577 — wait for the identity hydration a deferred refusal started, then let
 * the caller ask the SAME gate again.
 *
 * This is not an exemption. It only turns "not yet" into an answer: the caller
 * re-asks `authorizePublicationMutation` and every guard (lane mode, lane
 * generation, authority availability, workspace eligibility, durable lane
 * existence) still decides the outcome. Nothing here creates a lane, and an
 * unconfigured repository still ends at `durable-lane-mode-missing`.
 */
export async function awaitDeferredPublicationWriterIdentity({ repositoryPath } = {}) {
  const runtime = configuredRuntime;
  if (!runtime?.enabled) return { enforced: false, awaited: false, result: 'runtime_not_configured' };
  const key = repositoryPathKey(repositoryPath);
  if (!key) return { enforced: false, awaited: false, repositoryPath: null };
  const pending = runtime.identityHydrations.get(key);
  if (!pending) {
    const failure = runtime.identityFailures.get(key);
    return {
      enforced: true,
      awaited: false,
      ok: !failure,
      ...(failure ? { result: failure.result, reason: failure.reason } : {}),
    };
  }
  await pending.catch(() => {});
  const failure = runtime.identityFailures.get(key);
  return {
    enforced: true,
    awaited: true,
    ok: !failure,
    ...(failure ? { result: failure.result, reason: failure.reason } : {}),
  };
}

export function writerGatePermitsMutation(result) {
  return result?.enforced !== true
    || result?.result === WRITER_GATE_RESULTS.LEGACY_PERMIT
    || result?.result === WRITER_GATE_RESULTS.AUTHORITY_PERMIT;
}

export function completePublicationMutation(authorization, outcome = 'completed') {
  if (authorization?.enforced !== true || !authorization?.permitId || !configuredRuntime?.store) return { ok: true, skipped: true };
  try {
    return configuredRuntime.store.completePermit({ permitId: authorization.permitId, outcome });
  } catch (error) {
    return { ok: false, result: WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE, reason: error?.message || String(error) };
  }
}
