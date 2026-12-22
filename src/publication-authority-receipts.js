import { createHash } from 'node:crypto';

const FULL_COMMIT_RE = /^[0-9a-f]{40}$/;
const REPOSITORY_ID_RE = /^git-common-dir:[0-9a-f]{64}$/;
const DELIVERED_STATES = new Set(['DELIVERED', 'PUSHED', 'SETTLED']);
const REFUSAL_STATES = new Set(['CONFLICT', 'CANDIDATE_INVALID', 'POLICY_REFUSED', 'INTEGRITY_CONTRADICTION', 'OPERATOR_PAUSED']);
const RETRYABLE_STATES = new Set(['UPSTREAM_UNAVAILABLE']);
const RECEIPT_TABLES = Object.freeze([
  'publication_authority_receipts',
  'publication_authority_receipt_contradictions',
  'publication_authority_settlements',
]);

export const PUBLICATION_RECEIPT_SCHEMA_VERSION = 1;

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  }
  return value ?? null;
}

const stableJson = value => JSON.stringify(stableValue(value));
const digest = value => createHash('sha256').update(String(value)).digest('hex');
const nowIso = () => new Date().toISOString();

function requiredString(value, field) {
  const normalized = String(value || '').trim();
  if (!normalized) throw new TypeError(`${field} is required`);
  return normalized;
}

function fullCommit(value, field) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!FULL_COMMIT_RE.test(normalized)) throw new TypeError(`${field} must be a full 40-character commit hash`);
  return normalized;
}

function repositoryIdentity(value) {
  const normalized = requiredString(value, 'repositoryIdentity');
  if (!REPOSITORY_ID_RE.test(normalized)) throw new TypeError('repositoryIdentity must be a resolved Git common-directory identity');
  return normalized;
}

function targetRef(value) {
  const normalized = requiredString(value, 'targetRef');
  return normalized.startsWith('refs/') ? normalized : `refs/heads/${normalized}`;
}

function positiveInteger(value, field) {
  const normalized = Number(value);
  if (!Number.isSafeInteger(normalized) || normalized <= 0) throw new TypeError(`${field} must be a positive integer`);
  return normalized;
}

function normalizedPaths(value) {
  return [...new Set((Array.isArray(value) ? value : []).map(item => String(item || '').trim()).filter(Boolean))].sort();
}

function normalizeContainment(value, { remote, ref, publishedTip }) {
  if (!value || value.verified !== true) throw new TypeError('independently verified upstream containment is required');
  const proof = {
    verified: true,
    remote: requiredString(value.remote, 'upstreamContainment.remote'),
    ref: targetRef(value.ref),
    observedTip: fullCommit(value.observedTip, 'upstreamContainment.observedTip'),
    containsCommit: fullCommit(value.containsCommit, 'upstreamContainment.containsCommit'),
    verifier: requiredString(value.verifier, 'upstreamContainment.verifier'),
  };
  if (proof.remote !== remote || proof.ref !== ref || proof.containsCommit !== publishedTip) {
    throw new TypeError('upstream containment proof does not match the publication target and published tip');
  }
  return proof;
}

function normalizeReceipt(input = {}) {
  const repository = repositoryIdentity(input.repositoryIdentity);
  const commonDir = requiredString(input.gitCommonDir, 'gitCommonDir');
  const remote = requiredString(input.targetRemote, 'targetRemote');
  const ref = targetRef(input.targetRef);
  const queueRowId = positiveInteger(input.queueRowId, 'queueRowId');
  const rootRowId = positiveInteger(input.rootRowId, 'rootRowId');
  const attemptId = requiredString(input.attemptId, 'attemptId');
  const ownershipGeneration = positiveInteger(input.ownershipGeneration, 'ownershipGeneration');
  const candidateCommit = fullCommit(input.candidateCommit, 'candidateCommit');
  if (input.candidateProvenance !== 'verified_run_candidate') {
    throw new TypeError('receipt candidate must be a verified candidate and cannot be manufactured from legacy publication fields');
  }
  const ownedBaseline = fullCommit(input.ownedBaseline, 'ownedBaseline');
  const observedUpstreamTip = fullCommit(input.observedUpstreamTip, 'observedUpstreamTip');
  const preparedCommit = fullCommit(input.preparedCommit, 'preparedCommit');
  const intentId = requiredString(input.intentId, 'intentId');
  const authorityGeneration = positiveInteger(input.authorityGeneration, 'authorityGeneration');
  const settlementIdentity = requiredString(input.settlementIdentity, 'settlementIdentity');
  const createdBy = requiredString(input.createdBy, 'createdBy');
  const terminalState = requiredString(input.terminalState, 'terminalState').toUpperCase();
  if (!DELIVERED_STATES.has(terminalState) && !REFUSAL_STATES.has(terminalState) && !RETRYABLE_STATES.has(terminalState)) {
    throw new TypeError(`unsupported terminalState ${terminalState}`);
  }

  let publishedTip = input.publishedTip == null ? null : fullCommit(input.publishedTip, 'publishedTip');
  let upstreamContainment = null;
  let conflictingPaths = normalizedPaths(input.conflictingPaths);
  let preservationRef = input.preservationRef == null ? null : requiredString(input.preservationRef, 'preservationRef');
  let retryablePushEvidence = input.retryablePushEvidence == null ? null : stableValue(input.retryablePushEvidence);
  let retryable = false;
  if (DELIVERED_STATES.has(terminalState)) {
    if (!publishedTip) throw new TypeError('publishedTip is required for a delivered receipt');
    upstreamContainment = normalizeContainment(input.upstreamContainment, { remote, ref, publishedTip });
    conflictingPaths = [];
    preservationRef = null;
    retryablePushEvidence = null;
  } else if (terminalState === 'CONFLICT') {
    if (publishedTip || input.upstreamContainment) throw new TypeError('a conflict receipt cannot claim publication or containment');
    if (conflictingPaths.length === 0 || !preservationRef) throw new TypeError('a conflict receipt requires exact paths and a preservation ref');
    retryablePushEvidence = null;
  } else if (RETRYABLE_STATES.has(terminalState)) {
    if (!retryablePushEvidence) throw new TypeError('retryable push evidence is required');
    if (publishedTip || input.upstreamContainment) throw new TypeError('retryable push evidence cannot claim publication success');
    retryable = true;
  } else if (publishedTip || input.upstreamContainment) {
    throw new TypeError('a refusal receipt cannot claim publication success');
  }

  const receipt = stableValue({
    schemaVersion: PUBLICATION_RECEIPT_SCHEMA_VERSION,
    repositoryIdentity: repository,
    gitCommonDir: commonDir,
    targetRemote: remote,
    targetRef: ref,
    queueRowId,
    rootRowId,
    attemptId,
    ownershipGeneration,
    candidateCommit,
    candidateProvenance: 'verified_run_candidate',
    ownedBaseline,
    observedUpstreamTip,
    preparedCommit,
    publishedTip,
    upstreamContainment,
    intentId,
    authorityGeneration,
    terminalState,
    conflictingPaths,
    preservationRef,
    retryablePushEvidence,
    retryable,
    settlementIdentity,
    createdBy,
  });
  return Object.freeze({ ...receipt, receiptId: `par_${digest(stableJson(receipt))}` });
}

export function publicationReceiptEligibilityForRow(row = {}) {
  const expectedOutcome = String(row.expected_outcome ?? row.expectedOutcome ?? '').trim().toLowerCase();
  const reportStatus = String(row.report_status ?? row.reportStatus ?? '').trim().toLowerCase();
  if (expectedOutcome === 'none' || expectedOutcome === 'no-change' || expectedOutcome === 'no_change') {
    return { eligible: false, reason: 'explicit-no-change-outcome' };
  }
  if (reportStatus === 'partial' || reportStatus === 'failed') {
    return { eligible: false, reason: `authoritative-${reportStatus}-report` };
  }
  return { eligible: true, reason: 'verified-publication-candidate-required' };
}

export function validatePreparationAgainstUpstream({ preparationBase, observedUpstreamTip } = {}) {
  const base = fullCommit(preparationBase, 'preparationBase');
  const upstream = fullCommit(observedUpstreamTip, 'observedUpstreamTip');
  return {
    valid: base === upstream,
    result: base === upstream ? 'preparation_current' : 'preparation_invalidated',
    preparationBase: base,
    observedUpstreamTip: upstream,
  };
}

export function ensurePublicationReceiptAuthoritySchema(db) {
  if (!db?.exec || !db?.prepare) throw new TypeError('SQLite database is required');
  db.exec(`
    CREATE TABLE IF NOT EXISTS publication_authority_receipts (
      receipt_id TEXT PRIMARY KEY,
      intent_id TEXT NOT NULL UNIQUE,
      repository_identity TEXT NOT NULL,
      queue_row_id INTEGER NOT NULL,
      terminal_state TEXT NOT NULL,
      settlement_identity TEXT NOT NULL UNIQUE,
      receipt_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS publication_authority_receipt_contradictions (
      contradiction_id TEXT PRIMARY KEY,
      intent_id TEXT NOT NULL,
      existing_receipt_id TEXT NOT NULL,
      proposed_identity_json TEXT NOT NULL,
      observed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS publication_authority_settlements (
      settlement_identity TEXT PRIMARY KEY,
      receipt_id TEXT NOT NULL REFERENCES publication_authority_receipts(receipt_id),
      queue_row_id INTEGER NOT NULL,
      settlement_json TEXT NOT NULL,
      settled_at TEXT NOT NULL
    );
  `);
  for (const table of RECEIPT_TABLES) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_${table}_append_only_update
      BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS trg_${table}_append_only_delete
      BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
    `);
  }
}

function storedReceipt(row) {
  if (!row) return null;
  return { ...JSON.parse(row.receipt_json), receiptId: row.receipt_id, createdAt: row.created_at };
}

export class PublicationReceiptAuthorityStore {
  constructor(db, { ensureSchema = true } = {}) {
    if (ensureSchema) ensurePublicationReceiptAuthoritySchema(db);
    this.db = db;
  }

  receiptForIntent(intentId) {
    return storedReceipt(this.db.prepare('SELECT * FROM publication_authority_receipts WHERE intent_id = ?').get(String(intentId || '')));
  }

  recordTerminalReceipt(input = {}) {
    const intentId = requiredString(input.intentId, 'intentId');
    const existing = this.receiptForIntent(intentId);
    let proposed;
    try {
      proposed = normalizeReceipt(input);
    } catch (error) {
      if (!existing) throw error;
      proposed = { invalid: true, intentId, proposed: stableValue(input), error: error?.message || String(error) };
    }
    if (existing) {
      const comparableExisting = stableJson(Object.fromEntries(Object.entries(existing).filter(([key]) => !['receiptId', 'createdAt'].includes(key))));
      const comparableProposed = proposed?.invalid ? null : stableJson(Object.fromEntries(Object.entries(proposed).filter(([key]) => key !== 'receiptId')));
      if (comparableProposed && comparableExisting === comparableProposed) {
        return { ok: true, inserted: false, replay: true, receipt: existing };
      }
      const contradictionModel = stableValue({ intentId, existingReceiptId: existing.receiptId, proposed });
      const contradictionId = `pac_${digest(stableJson(contradictionModel))}`;
      this.db.prepare(`INSERT OR IGNORE INTO publication_authority_receipt_contradictions
        (contradiction_id, intent_id, existing_receipt_id, proposed_identity_json, observed_at)
        VALUES (?, ?, ?, ?, ?)`)
        .run(contradictionId, intentId, existing.receiptId, stableJson(proposed), nowIso());
      return { ok: false, inserted: false, replay: false, result: 'identity_contradiction', existingReceipt: existing, contradictionId };
    }
    const settlementOwner = storedReceipt(this.db.prepare(
      'SELECT * FROM publication_authority_receipts WHERE settlement_identity = ?',
    ).get(proposed.settlementIdentity));
    if (settlementOwner) {
      const contradictionModel = stableValue({
        intentId,
        existingReceiptId: settlementOwner.receiptId,
        proposed,
        reason: 'settlement-identity-already-bound',
      });
      const contradictionId = `pac_${digest(stableJson(contradictionModel))}`;
      this.db.prepare(`INSERT OR IGNORE INTO publication_authority_receipt_contradictions
        (contradiction_id, intent_id, existing_receipt_id, proposed_identity_json, observed_at)
        VALUES (?, ?, ?, ?, ?)`)
        .run(contradictionId, intentId, settlementOwner.receiptId, stableJson(contradictionModel), nowIso());
      return {
        ok: false,
        inserted: false,
        replay: false,
        result: 'identity_contradiction',
        existingReceipt: settlementOwner,
        contradictionId,
      };
    }
    const createdAt = nowIso();
    this.db.prepare(`INSERT INTO publication_authority_receipts
      (receipt_id, intent_id, repository_identity, queue_row_id, terminal_state, settlement_identity, receipt_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(proposed.receiptId, proposed.intentId, proposed.repositoryIdentity, proposed.queueRowId,
        proposed.terminalState, proposed.settlementIdentity,
        stableJson(Object.fromEntries(Object.entries(proposed).filter(([key]) => key !== 'receiptId'))), createdAt);
    return { ok: true, inserted: true, replay: false, receipt: { ...proposed, createdAt } };
  }

  recordSettlement({ receiptId, queueRowId, settlementIdentity, evidence = {} } = {}) {
    const receipt = storedReceipt(this.db.prepare('SELECT * FROM publication_authority_receipts WHERE receipt_id = ?').get(requiredString(receiptId, 'receiptId')));
    if (!receipt) throw new TypeError('receipt does not exist');
    const rowId = positiveInteger(queueRowId, 'queueRowId');
    const identity = requiredString(settlementIdentity, 'settlementIdentity');
    if (receipt.queueRowId !== rowId || receipt.settlementIdentity !== identity) throw new TypeError('settlement identity does not match receipt');
    const model = stableValue({ receiptId, queueRowId: rowId, settlementIdentity: identity, evidence });
    const existing = this.db.prepare('SELECT settlement_json FROM publication_authority_settlements WHERE settlement_identity = ?').get(identity);
    if (existing) return { inserted: false, replay: existing.settlement_json === stableJson(model) };
    this.db.prepare(`INSERT INTO publication_authority_settlements
      (settlement_identity, receipt_id, queue_row_id, settlement_json, settled_at) VALUES (?, ?, ?, ?, ?)`)
      .run(identity, receiptId, rowId, stableJson(model), nowIso());
    return { inserted: true, replay: false };
  }

  settleDeliveredReceipt({ intentId, applySettlement } = {}) {
    const receipt = this.receiptForIntent(requiredString(intentId, 'intentId'));
    if (!receipt) throw new TypeError('authoritative receipt does not exist');
    if (!DELIVERED_STATES.has(receipt.terminalState)) throw new TypeError('authoritative receipt is not delivered');
    if (receipt.upstreamContainment?.verified !== true
        || receipt.upstreamContainment.remote !== receipt.targetRemote
        || receipt.upstreamContainment.ref !== receipt.targetRef
        || receipt.upstreamContainment.containsCommit !== receipt.publishedTip) {
      throw new TypeError('authoritative receipt containment is not verified');
    }
    if (typeof applySettlement !== 'function') throw new TypeError('applySettlement must be a synchronous function');

    const settle = this.db.transaction(() => {
      const existing = this.db.prepare(
        'SELECT receipt_id, queue_row_id, settlement_json FROM publication_authority_settlements WHERE settlement_identity = ?',
      ).get(receipt.settlementIdentity);
      if (existing) {
        if (existing.receipt_id !== receipt.receiptId || Number(existing.queue_row_id) !== receipt.queueRowId) {
          throw new TypeError('settlement identity contradicts authoritative receipt');
        }
        return { inserted: false, replay: true, receipt, settlement: JSON.parse(existing.settlement_json) };
      }

      const projection = applySettlement(receipt);
      if (projection && typeof projection.then === 'function') {
        throw new TypeError('applySettlement must complete synchronously inside the receipt transaction');
      }
      const model = stableValue({
        receiptId: receipt.receiptId,
        queueRowId: receipt.queueRowId,
        settlementIdentity: receipt.settlementIdentity,
        intentId: receipt.intentId,
        projection: projection ?? null,
      });
      this.db.prepare(`INSERT INTO publication_authority_settlements
        (settlement_identity, receipt_id, queue_row_id, settlement_json, settled_at) VALUES (?, ?, ?, ?, ?)`)
        .run(receipt.settlementIdentity, receipt.receiptId, receipt.queueRowId, stableJson(model), nowIso());
      return { inserted: true, replay: false, receipt, settlement: model };
    });
    return settle();
  }

  snapshot() {
    return {
      schemaVersion: PUBLICATION_RECEIPT_SCHEMA_VERSION,
      receipts: this.db.prepare('SELECT * FROM publication_authority_receipts ORDER BY intent_id').all().map(storedReceipt),
      contradictions: this.db.prepare('SELECT * FROM publication_authority_receipt_contradictions ORDER BY contradiction_id').all().map(row => ({
        contradictionId: row.contradiction_id,
        intentId: row.intent_id,
        existingReceiptId: row.existing_receipt_id,
        proposed: JSON.parse(row.proposed_identity_json),
        observedAt: row.observed_at,
      })),
      settlements: this.db.prepare('SELECT * FROM publication_authority_settlements ORDER BY settlement_identity').all().map(row => ({
        settlementIdentity: row.settlement_identity,
        receiptId: row.receipt_id,
        queueRowId: Number(row.queue_row_id),
        evidence: JSON.parse(row.settlement_json),
        settledAt: row.settled_at,
      })),
    };
  }
}
