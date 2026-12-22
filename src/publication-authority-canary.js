import { createHash } from 'node:crypto';

import { LANE_MODES, WRITER_GATE_RESULTS } from './publication-writer-gate.js';
import {
  PRODUCT_PUBLICATION_AUTHORITY_STATE,
  evaluateProductPublicationAuthorityEvidence,
} from './product-publication-authority.js';

const FULL_COMMIT_RE = /^[0-9a-f]{40}$/;
const REPOSITORY_ID_RE = /^git-common-dir:[0-9a-f]{64}$/;
const INTENT_TABLES = Object.freeze([
  'publication_authority_intents',
  'publication_authority_intent_events',
  'publication_authority_intent_contradictions',
]);

const stableValue = value => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  }
  return value ?? null;
};
const stableJson = value => JSON.stringify(stableValue(value));
const digest = value => createHash('sha256').update(String(value)).digest('hex');
const nowIso = () => new Date().toISOString();

function requiredString(value, field) {
  const result = String(value || '').trim();
  if (!result) throw new TypeError(`${field} is required`);
  return result;
}

function positiveInteger(value, field) {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result <= 0) throw new TypeError(`${field} must be a positive integer`);
  return result;
}

function fullCommit(value, field) {
  const result = String(value || '').trim().toLowerCase();
  if (!FULL_COMMIT_RE.test(result)) throw new TypeError(`${field} must be a full commit`);
  return result;
}

function targetRef(value) {
  const ref = requiredString(value, 'targetRef');
  return ref.startsWith('refs/') ? ref : `refs/heads/${ref}`;
}

function normalizeIntent(input = {}) {
  const repositoryIdentity = requiredString(input.repositoryIdentity, 'repositoryIdentity');
  if (!REPOSITORY_ID_RE.test(repositoryIdentity)) throw new TypeError('repositoryIdentity must be resolved');
  return stableValue({
    schemaVersion: 1,
    intentId: requiredString(input.intentId, 'intentId'),
    repositoryIdentity,
    gitCommonDir: requiredString(input.gitCommonDir, 'gitCommonDir'),
    targetRemote: requiredString(input.targetRemote, 'targetRemote'),
    targetRef: targetRef(input.targetRef),
    queueRowId: positiveInteger(input.queueRowId, 'queueRowId'),
    rootRowId: positiveInteger(input.rootRowId, 'rootRowId'),
    attemptId: requiredString(input.attemptId, 'attemptId'),
    ownershipGeneration: positiveInteger(input.ownershipGeneration, 'ownershipGeneration'),
    candidateCommit: fullCommit(input.candidateCommit, 'candidateCommit'),
    candidateProvenance: input.candidateProvenance === 'verified_run_candidate'
      ? input.candidateProvenance
      : (() => { throw new TypeError('authoritative intent requires a verified run candidate'); })(),
    ownedBaseline: fullCommit(input.ownedBaseline, 'ownedBaseline'),
    authorityGeneration: positiveInteger(input.authorityGeneration, 'authorityGeneration'),
  });
}

export function ensurePublicationAuthorityIntentSchema(db) {
  if (!db?.exec || !db?.prepare) throw new TypeError('SQLite database is required');
  db.exec(`
    CREATE TABLE IF NOT EXISTS publication_authority_intents (
      intent_id TEXT PRIMARY KEY,
      repository_identity TEXT NOT NULL,
      queue_row_id INTEGER NOT NULL,
      intent_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS publication_authority_intent_events (
      event_id TEXT PRIMARY KEY,
      intent_id TEXT NOT NULL REFERENCES publication_authority_intents(intent_id),
      state TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      observed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS publication_authority_intent_contradictions (
      contradiction_id TEXT PRIMARY KEY,
      intent_id TEXT NOT NULL,
      detail_json TEXT NOT NULL,
      observed_at TEXT NOT NULL
    );
  `);
  for (const table of INTENT_TABLES) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_${table}_append_only_update
      BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS trg_${table}_append_only_delete
      BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
    `);
  }
}

function storedIntent(row) {
  if (!row) return null;
  return { ...JSON.parse(row.intent_json), createdAt: row.created_at };
}

export class PublicationAuthorityIntentStore {
  constructor(db, { ensureSchema = true } = {}) {
    if (ensureSchema) ensurePublicationAuthorityIntentSchema(db);
    this.db = db;
  }

  intent(intentId) {
    return storedIntent(this.db.prepare('SELECT * FROM publication_authority_intents WHERE intent_id = ?').get(String(intentId || '')));
  }

  createIntent(input = {}) {
    const proposed = normalizeIntent(input);
    const existing = this.intent(proposed.intentId);
    if (existing) {
      const comparable = Object.fromEntries(Object.entries(existing).filter(([key]) => key !== 'createdAt'));
      if (stableJson(comparable) === stableJson(proposed)) return { ok: true, inserted: false, replay: true, intent: existing };
      const detail = stableValue({ existing: comparable, proposed });
      const contradictionId = `paic_${digest(stableJson(detail))}`;
      this.db.prepare(`INSERT OR IGNORE INTO publication_authority_intent_contradictions
        (contradiction_id, intent_id, detail_json, observed_at) VALUES (?, ?, ?, ?)`)
        .run(contradictionId, proposed.intentId, stableJson(detail), nowIso());
      return { ok: false, inserted: false, replay: false, result: 'identity_contradiction', contradictionId, intent: existing };
    }
    const createdAt = nowIso();
    this.db.prepare(`INSERT INTO publication_authority_intents
      (intent_id, repository_identity, queue_row_id, intent_json, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(proposed.intentId, proposed.repositoryIdentity, proposed.queueRowId, stableJson(proposed), createdAt);
    return { ok: true, inserted: true, replay: false, intent: { ...proposed, createdAt } };
  }

  appendState({ intentId, state, evidence = {} } = {}) {
    const intent = this.intent(requiredString(intentId, 'intentId'));
    if (!intent) throw new TypeError('intent does not exist');
    const normalizedState = requiredString(state, 'state').toUpperCase();
    const model = stableValue({ intentId: intent.intentId, state: normalizedState, evidence });
    const eventId = `paie_${digest(stableJson(model))}`;
    const existing = this.db.prepare('SELECT evidence_json FROM publication_authority_intent_events WHERE event_id = ?').get(eventId);
    if (existing) return { inserted: false, replay: existing.evidence_json === stableJson(evidence), eventId };
    this.db.prepare(`INSERT INTO publication_authority_intent_events
      (event_id, intent_id, state, evidence_json, observed_at) VALUES (?, ?, ?, ?, ?)`)
      .run(eventId, intent.intentId, normalizedState, stableJson(evidence), nowIso());
    return { inserted: true, replay: false, eventId };
  }

  nextAction(intentId) {
    const intent = this.intent(intentId);
    if (!intent) return { action: 'stop_identity_contradiction', reason: 'intent-missing' };
    const latest = this.db.prepare(`SELECT state, evidence_json FROM publication_authority_intent_events
      WHERE intent_id = ? ORDER BY rowid DESC LIMIT 1`).get(intentId);
    const state = latest?.state || 'CREATED';
    const actions = {
      CREATED: 'receive',
      RECEIVED: 'prepare',
      PREPARED: 'publish',
      PREPARATION_INVALIDATED: 'reprepare',
      PUSHED: 'verify_containment',
      CONTAINED: 'mint_receipt',
      RECEIPT_RECORDED: 'settle',
      SETTLED: 'complete',
      CONFLICT: 'stop_named_conflict',
      PAUSED: 'paused',
    };
    return { action: actions[state] || 'stop_identity_contradiction', state, evidence: latest ? JSON.parse(latest.evidence_json) : null };
  }

  snapshot() {
    return {
      schemaVersion: 1,
      intents: this.db.prepare('SELECT * FROM publication_authority_intents ORDER BY intent_id').all().map(storedIntent),
      events: this.db.prepare('SELECT * FROM publication_authority_intent_events ORDER BY rowid').all().map(row => ({
        eventId: row.event_id, intentId: row.intent_id, state: row.state, evidence: JSON.parse(row.evidence_json), observedAt: row.observed_at,
      })),
      contradictions: this.db.prepare('SELECT * FROM publication_authority_intent_contradictions ORDER BY contradiction_id').all().map(row => ({
        contradictionId: row.contradiction_id, intentId: row.intent_id, detail: JSON.parse(row.detail_json), observedAt: row.observed_at,
      })),
    };
  }
}

function laneBlockers(lane = {}) {
  const blockers = [...(Array.isArray(lane.blockers) ? lane.blockers : [])].map(item => typeof item === 'string' ? item : item?.code).filter(Boolean);
  const requirements = lane.requirements && typeof lane.requirements === 'object' ? lane.requirements : {};
  for (const [name, passed] of Object.entries(requirements)) if (passed !== true) blockers.push(`requirement-${name}-unproven`);
  if (lane.orbitExcluded === true || (lane.aliases || []).some(alias => String(alias).trim().toLowerCase() === 'orbit')) blockers.push('orbit-excluded');
  if (Number(lane.unfinishedPermits || 0) > 0) blockers.push('unfinished-permits');
  if (Number(lane.contradictoryReceipts || 0) > 0) blockers.push('contradictory-receipts');
  if (Number(lane.activePublicationAttempts || 0) > 0) blockers.push('active-publication-attempts');
  if (Number(lane.activePublicationIntents || 0) > 0) blockers.push('active-publication-intents');
  const productAuthority = evaluateProductPublicationAuthorityEvidence({
    ...(lane.productPublicationAuthorityEvidence || {}),
    repositoryIdentity: lane.repositoryIdentity,
  });
  blockers.push(...productAuthority.blockers);
  const authorityLease = lane.productPublicationAuthorityEvidence?.lease || {};
  if (authorityLease.targetRemote !== lane.targetRemote || authorityLease.targetRef !== lane.targetRef) {
    blockers.push('product-publication-target-identity-mismatch');
  }
  const admission = lane.workspaceAdmission || {};
  if (admission.admitted !== true || Number(admission.generation) !== Number(lane.workspaceGeneration)) {
    blockers.push('exclusive-workspace-admission-unavailable');
  }
  const migration = lane.canonicalMigrationProof || {};
  if (migration.ok !== true || migration.preservationVerified !== true || migration.canonicalRefCheckedOut !== false) {
    blockers.push('canonical-migration-proof-unavailable');
  }
  if (!lane.targetRemote || !String(lane.targetRef || '').startsWith('refs/heads/')) blockers.push('target-ref-identity-incomplete');
  return [...new Set(blockers)].sort();
}

export function buildPhase3BCanaryReadiness({ lanes = [] } = {}) {
  const input = Array.isArray(lanes) ? lanes : [];
  const identities = new Map();
  for (const lane of input) identities.set(lane?.repositoryIdentity, (identities.get(lane?.repositoryIdentity) || 0) + 1);
  const evaluated = input.map(lane => {
    const blockers = laneBlockers(lane);
    if ((identities.get(lane?.repositoryIdentity) || 0) > 1) blockers.push('repository-identity-duplicated');
    blockers.sort();
    return stableValue({ ...lane, blockers, eligible: lane.eligible === true && blockers.length === 0, publicationAuthorityGranted: false });
  }).sort((left, right) => left.blockers.length - right.blockers.length
    || (left.aliases?.length || 0) - (right.aliases?.length || 0)
    || String(left.repositoryIdentity || '').localeCompare(String(right.repositoryIdentity || '')));
  const eligible = evaluated.filter(lane => lane.eligible);
  return stableValue({
    schemaVersion: 2,
    state: eligible.length > 0 ? 'QUALIFIED_NOT_CUT_OVER' : 'BLOCKED',
    selectedLane: eligible[0] || null,
    eligibleLaneCount: eligible.length,
    lanes: evaluated,
    publicationAuthorityGranted: false,
    naturalCandidateExercised: false,
    receiptIdentity: null,
    productPublicationAuthorityState: eligible.length > 0
      ? PRODUCT_PUBLICATION_AUTHORITY_STATE
      : 'PRODUCT_PUBLICATION_AUTHORITY_BLOCKED',
    windowsBrokerCertification: 'DEFERRED_DEFENSE_IN_DEPTH',
    blockers: [...new Set(evaluated.flatMap(lane => lane.blockers))].sort(),
  });
}

function quiescent(activeState = {}) {
  return ['attempts', 'intents', 'unfinishedPermits', 'contradictoryReceipts', 'preservedCandidates']
    .every(field => Number(activeState[field] || 0) === 0);
}

export function cutOverQualifiedLane({
  gateStore,
  lane,
  killSwitchVerified = false,
  activeState = {},
  createdBy = 'phase3b-reviewed-cutover',
} = {}) {
  if (!gateStore?.latestLane || !gateStore?.transitionLaneMode) throw new TypeError('PublicationWriterGateStore is required');
  const blockers = laneBlockers(lane);
  if (lane?.eligible !== true || blockers.length > 0) return { ok: false, state: 'BLOCKED', reason: 'lane-not-qualified', blockers };
  if (killSwitchVerified !== true) return { ok: false, state: 'BLOCKED', reason: 'kill-switch-unverified' };
  if (!quiescent(activeState)) return { ok: false, state: 'BLOCKED', reason: 'lane-not-quiescent', activeState: stableValue(activeState) };
  let current = gateStore.latestLane(lane.repositoryIdentity);
  if (!current || current.gitCommonDir !== lane.gitCommonDir) return { ok: false, state: 'BLOCKED', reason: 'lane-identity-contradiction' };
  if (current.mode === LANE_MODES.LEGACY) {
    const pause = gateStore.transitionLaneMode({
      repositoryIdentity: lane.repositoryIdentity,
      gitCommonDir: lane.gitCommonDir,
      expectedGeneration: current.generation,
      nextMode: LANE_MODES.PAUSED,
      createdBy,
      reason: 'phase3b-cutover-quiescence-pause',
    });
    if (!pause.ok) return { ok: false, state: 'BLOCKED', reason: pause.reason || pause.result, pause };
    current = gateStore.latestLane(lane.repositoryIdentity);
  }
  if (current.mode !== LANE_MODES.PAUSED) return { ok: false, state: 'BLOCKED', reason: 'lane-must-be-paused-before-authority', mode: current.mode };
  const authority = gateStore.transitionLaneMode({
    repositoryIdentity: lane.repositoryIdentity,
    gitCommonDir: lane.gitCommonDir,
    expectedGeneration: current.generation,
    nextMode: LANE_MODES.AUTHORITY,
    authorityGeneration: positiveInteger(lane.authorityGeneration, 'authorityGeneration'),
    workspaceGeneration: positiveInteger(lane.workspaceGeneration, 'workspaceGeneration'),
    createdBy,
    reason: 'phase3b-single-canary-authority',
  });
  if (!authority.ok) return { ok: false, state: 'BLOCKED', reason: authority.reason || authority.result, authority };
  return {
    ok: true,
    state: 'ARMED_NOT_EXERCISED',
    repositoryIdentity: lane.repositoryIdentity,
    aliases: [...(lane.aliases || [])].sort(),
    authorityGeneration: lane.authorityGeneration,
    workspaceGeneration: lane.workspaceGeneration,
    laneGeneration: authority.generation,
    legacyFallback: false,
    naturalCandidateExercised: false,
  };
}

export function activateCanaryKillSwitch({ gateStore, repositoryIdentity, gitCommonDir, createdBy = 'phase3b-kill-switch' } = {}) {
  const current = gateStore?.latestLane?.(repositoryIdentity);
  if (!current || current.gitCommonDir !== gitCommonDir) return { ok: false, result: WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION };
  if (current.mode === LANE_MODES.PAUSED) return { ok: true, replay: true, ...current, legacyFallback: false };
  const paused = gateStore.pauseLaneImmediately({
    repositoryIdentity,
    gitCommonDir,
    expectedGeneration: current.generation,
    createdBy,
    reason: 'phase3b-kill-switch-paused-mutation',
  });
  return { ...paused, legacyFallback: false };
}
