import { createHash, randomUUID } from 'node:crypto';
import {
  computePromptNumberFloor,
  isPromptNumberSuppressed,
  normalizePromptNumberSuppressedRanges,
} from './prompt-number-core.js';

export const PROMPT_NUMBER_BLOCK_LEASE_CAPABILITY = 'prompt-number-block-leases-v1';
export const PROMPT_NUMBER_AUTHORITY_LEDGER_CAPABILITY = 'prompt-number-authority-ledger-v1';
export const PROMPT_NUMBER_LIVE_ASSIGNMENT_CAPABILITY = 'prompt-number-live-assignment-v1';
export const PROMPT_NUMBER_BLOCK_SIZE = 512;
export const PROMPT_NUMBER_BLOCK_REFRESH_THRESHOLD = 128;
export const LOCAL_ONLY_PROMPT_NUMBER_NODE_ID = 'local-only';
const FULL_COMMIT_HASH_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
// Normal authority issuance is permanently bounded below this namespace. A
// stable node identity deterministically selects one range here without asking
// the authority or advancing its shared counter. UUID/hash collisions and
// cloned identities remain possible in principle, so every observed duplicate
// is an alarm rather than something Orbit attempts to merge or renumber.
export const PROMPT_NUMBER_EMERGENCY_BASE = 8_000_000_000_000_000;
export const PROMPT_NUMBER_EMERGENCY_RANGE_SIZE = 4096;
export const PROMPT_NUMBER_EMERGENCY_END = Number.MAX_SAFE_INTEGER;

export class PromptNumberBlockExhaustedError extends Error {
  constructor(project, nodeId) {
    super(
      `Prompt-number block exhausted for '${project}' on node '${nodeId}'. `
      + 'Reconnect to the designated numbering authority to obtain another block; no number was allocated.',
    );
    this.name = 'PromptNumberBlockExhaustedError';
    this.code = 'PROMPT_NUMBER_BLOCK_EXHAUSTED';
    this.project = project;
    this.nodeId = nodeId;
  }
}

export class PromptNumberAuthorityUnavailableError extends Error {
  constructor(message = 'Open Settings → Account and choose which computer assigns task numbers.') {
    super(message);
    this.name = 'PromptNumberAuthorityUnavailableError';
    this.code = 'PROMPT_NUMBER_AUTHORITY_UNAVAILABLE';
  }
}

export class PromptNumberAuthorityUnreachableError extends Error {
  constructor(authorityNodeId, cause = null) {
    super(`The computer that assigns task numbers (${authorityNodeId}) is unreachable. No number was allocated. Open Orbit on that computer and try again.`);
    this.name = 'PromptNumberAuthorityUnreachableError';
    this.code = 'PROMPT_NUMBER_AUTHORITY_UNREACHABLE';
    this.authorityNodeId = authorityNodeId;
    if (cause) this.cause = cause;
  }
}

export class PromptNumberAuthorityRefusedError extends Error {
  constructor(project, authorityNodeId, cause = null) {
    super(`The computer that assigns task numbers could not number this task for '${project}'. Check the account settings on that computer and try again.`);
    this.name = 'PromptNumberAuthorityRefusedError';
    this.code = 'PROMPT_NUMBER_AUTHORITY_REFUSED';
    this.project = project;
    this.authorityNodeId = authorityNodeId;
    if (cause) this.cause = cause;
  }
}

export class PromptNumberLocalOperationError extends Error {
  constructor(operation, project, cause = null) {
    const detail = String(cause?.message || cause || '').trim();
    super(
      `Local prompt-number operation '${operation}' failed for '${project}'.`
      + (detail ? ` Local detail: ${detail}` : ''),
    );
    this.name = 'PromptNumberLocalOperationError';
    this.code = 'PROMPT_NUMBER_LOCAL_OPERATION_FAILED';
    this.operation = operation;
    this.project = project;
    if (cause) this.cause = cause;
  }
}

export class PromptNumberBlockRefreshInFlightError extends Error {
  constructor(project, nodeId, authorityNodeId) {
    super(
      `Prompt-number block for '${project}' on node '${nodeId}' is exhausted while a refresh request `
      + `to numbering authority '${authorityNodeId}' is still in flight. Retry after that bounded request completes; `
      + 'no number was allocated.',
    );
    this.name = 'PromptNumberBlockRefreshInFlightError';
    this.code = 'PROMPT_NUMBER_BLOCK_REFRESH_IN_FLIGHT';
    this.project = project;
    this.nodeId = nodeId;
    this.authorityNodeId = authorityNodeId;
  }
}

export class PromptNumberReservedSpaceError extends Error {
  constructor(startNumber, endNumber) {
    super(
      `Normal prompt-number block ${startNumber}-${endNumber} overlaps the reserved emergency namespace `
      + `${PROMPT_NUMBER_EMERGENCY_BASE}-${PROMPT_NUMBER_EMERGENCY_END}; issuance was refused.`,
    );
    this.name = 'PromptNumberReservedSpaceError';
    this.code = 'PROMPT_NUMBER_RESERVED_SPACE_OVERLAP';
    this.startNumber = startNumber;
    this.endNumber = endNumber;
  }
}

export class PromptNumberDuplicateAlarmError extends Error {
  constructor(project, number, nodeId, detail = '') {
    super(
      `ALARM: duplicate emergency prompt number #${number} observed for '${project}' on node '${nodeId}'. `
      + 'The number was not merged, reused, or reconciled.'
      + (detail ? ` ${detail}` : ''),
    );
    this.name = 'PromptNumberDuplicateAlarmError';
    this.code = 'PROMPT_NUMBER_DUPLICATE_ALARM';
    this.project = project;
    this.number = number;
    this.nodeId = nodeId;
  }
}

export class PromptNumberLiveAssignmentCollisionError extends Error {
  constructor({ project, number, existingOwner, requestingOwner, operation = 'issue prompt number' }) {
    const existing = existingOwner || {};
    const requesting = requestingOwner || {};
    const ownerText = owner => `node=${owner.sourceNodeId || 'unknown'} queue_row_id=${owner.queueRowId ?? 'unbound'} assignment=${owner.assignmentId || 'unknown'}`;
    super(
      `Cannot ${operation}: prompt #${number} for '${project}' is already live in prompt_number_assignments; `
      + `existing owner ${ownerText(existing)}; requesting owner ${ownerText(requesting)}.`,
    );
    this.name = 'PromptNumberLiveAssignmentCollisionError';
    this.code = 'PROMPT_NUMBER_LIVE_ASSIGNMENT_COLLISION';
    this.source = 'prompt_number_assignments';
    this.project = project;
    this.number = Number(number);
    this.existingOwner = existing;
    this.requestingOwner = requesting;
  }
}

function positiveInteger(value, fallback = null) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function nonNegativeInteger(value, fallback = null) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : fallback;
}

function requiredText(value, field) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) throw new Error(`${field} is required`);
  return normalized;
}

function leaseRow(row) {
  if (!row) return null;
  return {
    leaseId: row.lease_id,
    project: row.project,
    nodeId: row.node_id,
    startNumber: Number(row.start_number),
    endNumber: Number(row.end_number),
    nextNumber: Number(row.next_number),
    authorityNodeId: row.authority_node_id,
    requestKey: row.request_key || null,
    issuedAt: row.issued_at,
    acceptedAt: row.accepted_at || null,
    exhaustedAt: row.exhausted_at || null,
  };
}

export function ensurePromptNumberBlockLeaseSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_number_block_authority (
      project TEXT PRIMARY KEY,
      next_block_start INTEGER NOT NULL CHECK (next_block_start > 0),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE TABLE IF NOT EXISTS prompt_number_block_leases (
      lease_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      node_id TEXT NOT NULL,
      start_number INTEGER NOT NULL CHECK (start_number > 0),
      end_number INTEGER NOT NULL CHECK (end_number >= start_number),
      next_number INTEGER NOT NULL CHECK (next_number >= start_number),
      authority_node_id TEXT NOT NULL,
      request_key TEXT,
      issued_at TEXT NOT NULL,
      accepted_at TEXT,
      exhausted_at TEXT,
      UNIQUE(project, start_number),
      UNIQUE(authority_node_id, request_key)
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_number_block_local_allocation
      ON prompt_number_block_leases(project, node_id, start_number);
    CREATE INDEX IF NOT EXISTS idx_prompt_number_block_issued_ranges
      ON prompt_number_block_leases(project, end_number);
    CREATE TABLE IF NOT EXISTS prompt_number_emergency_reserves (
      project TEXT NOT NULL,
      node_id TEXT NOT NULL,
      start_number INTEGER NOT NULL CHECK (start_number >= ${PROMPT_NUMBER_EMERGENCY_BASE}),
      end_number INTEGER NOT NULL CHECK (end_number >= start_number),
      next_number INTEGER NOT NULL CHECK (next_number >= start_number),
      created_at TEXT NOT NULL,
      exhausted_at TEXT,
      PRIMARY KEY(project, node_id),
      UNIQUE(project, start_number)
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_number_emergency_local_allocation
      ON prompt_number_emergency_reserves(project, node_id, start_number);
  `);
}

export function isEmergencyPromptNumber(value) {
  const number = Number(value);
  return Number.isSafeInteger(number)
    && number >= PROMPT_NUMBER_EMERGENCY_BASE
    && number <= PROMPT_NUMBER_EMERGENCY_END;
}

export function derivePromptNumberEmergencyReserve(nodeId) {
  const nodeKey = requiredText(nodeId, 'nodeId');
  if (nodeKey === LOCAL_ONLY_PROMPT_NUMBER_NODE_ID) {
    throw new Error('A stable Sivants node identity is required for an emergency prompt-number reserve.');
  }
  const digest = createHash('sha256').update(`orbit:prompt-number-emergency:v1:${nodeKey}`).digest();
  const bucketCount = Math.floor(
    (PROMPT_NUMBER_EMERGENCY_END - PROMPT_NUMBER_EMERGENCY_BASE + 1)
      / PROMPT_NUMBER_EMERGENCY_RANGE_SIZE,
  );
  const hashPrefix = digest.readUIntBE(0, 6);
  const bucket = hashPrefix % bucketCount;
  const startNumber = PROMPT_NUMBER_EMERGENCY_BASE + (bucket * PROMPT_NUMBER_EMERGENCY_RANGE_SIZE);
  return {
    nodeId: nodeKey,
    startNumber,
    endNumber: startNumber + PROMPT_NUMBER_EMERGENCY_RANGE_SIZE - 1,
    size: PROMPT_NUMBER_EMERGENCY_RANGE_SIZE,
  };
}

export function getPromptNumberEmergencyReserveStatusWithDb(db, project, nodeId) {
  ensurePromptNumberBlockLeaseSchema(db);
  const projectKey = requiredText(project, 'project');
  const nodeKey = requiredText(nodeId, 'nodeId');
  const row = db.prepare(`
    SELECT * FROM prompt_number_emergency_reserves WHERE project = ? AND node_id = ?
  `).get(projectKey, nodeKey);
  if (!row) return { project: projectKey, nodeId: nodeKey, remaining: 0, reserve: null };
  const reserve = {
    project: row.project,
    nodeId: row.node_id,
    startNumber: Number(row.start_number),
    endNumber: Number(row.end_number),
    nextNumber: Number(row.next_number),
    createdAt: row.created_at,
    exhaustedAt: row.exhausted_at || null,
  };
  return {
    project: projectKey,
    nodeId: nodeKey,
    remaining: Math.max(0, reserve.endNumber - reserve.nextNumber + 1),
    reserve,
  };
}

export function ensurePromptNumberEmergencyReserveWithDb(db, {
  project,
  nodeId,
  now = new Date().toISOString(),
} = {}) {
  ensurePromptNumberBlockLeaseSchema(db);
  const projectKey = requiredText(project, 'project');
  const derived = derivePromptNumberEmergencyReserve(nodeId);
  const prior = db.prepare(`
    SELECT * FROM prompt_number_emergency_reserves WHERE project = ? AND node_id = ?
  `).get(projectKey, derived.nodeId);
  if (prior) {
    if (Number(prior.start_number) !== derived.startNumber || Number(prior.end_number) !== derived.endNumber) {
      throw new PromptNumberDuplicateAlarmError(
        projectKey,
        derived.startNumber,
        derived.nodeId,
        'The persisted reserve does not match the range derived from this node identity.',
      );
    }
    return getPromptNumberEmergencyReserveStatusWithDb(db, projectKey, derived.nodeId);
  }
  const overlap = db.prepare(`
    SELECT node_id FROM prompt_number_emergency_reserves
     WHERE project = ? AND NOT (end_number < ? OR start_number > ?)
     LIMIT 1
  `).get(projectKey, derived.startNumber, derived.endNumber);
  if (overlap) {
    throw new PromptNumberDuplicateAlarmError(
      projectKey,
      derived.startNumber,
      derived.nodeId,
      `Its derived reserve overlaps the reserve already recorded for node '${overlap.node_id}'.`,
    );
  }
  db.prepare(`
    INSERT INTO prompt_number_emergency_reserves
      (project, node_id, start_number, end_number, next_number, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(projectKey, derived.nodeId, derived.startNumber, derived.endNumber, derived.startNumber, now);
  return getPromptNumberEmergencyReserveStatusWithDb(db, projectKey, derived.nodeId);
}

export function reservePromptNumberFromEmergencyReserveWithDb(db, {
  project,
  nodeId,
  isUnavailable = () => false,
  now = new Date().toISOString(),
} = {}) {
  const status = ensurePromptNumberEmergencyReserveWithDb(db, { project, nodeId, now });
  const reserve = status.reserve;
  const candidate = reserve.nextNumber;
  if (candidate > reserve.endNumber) throw new PromptNumberBlockExhaustedError(status.project, status.nodeId);
  if (isUnavailable(candidate)) {
    throw new PromptNumberDuplicateAlarmError(status.project, candidate, status.nodeId);
  }
  const nextNumber = candidate + 1;
  db.prepare(`
    UPDATE prompt_number_emergency_reserves
       SET next_number = ?, exhausted_at = CASE WHEN ? > end_number THEN COALESCE(exhausted_at, ?) ELSE exhausted_at END
     WHERE project = ? AND node_id = ? AND next_number = ?
  `).run(nextNumber, nextNumber, now, status.project, status.nodeId, candidate);
  const updated = getPromptNumberEmergencyReserveStatusWithDb(db, status.project, status.nodeId);
  return {
    number: candidate,
    emergency: true,
    reserveStart: reserve.startNumber,
    reserveEnd: reserve.endNumber,
    remaining: updated.remaining,
    refreshNeeded: false,
  };
}

function transactionImmediate(db, fn) {
  return db.transaction(fn).immediate();
}

export function issuePromptNumberBlockLeaseWithDb(db, {
  project,
  nodeId,
  authorityNodeId,
  minStart = 1,
  blockSize = PROMPT_NUMBER_BLOCK_SIZE,
  requestKey = randomUUID(),
  leaseId = randomUUID(),
  now = new Date().toISOString(),
} = {}) {
  ensurePromptNumberBlockLeaseSchema(db);
  const projectKey = requiredText(project, 'project');
  const nodeKey = requiredText(nodeId, 'nodeId');
  const authorityKey = requiredText(authorityNodeId, 'authorityNodeId');
  const requestedStart = positiveInteger(minStart, 1);
  const size = positiveInteger(blockSize, PROMPT_NUMBER_BLOCK_SIZE);
  if (size > 10_000) throw new Error('prompt-number blockSize cannot exceed 10000');
  const stableRequestKey = requiredText(requestKey, 'requestKey');

  return transactionImmediate(db, () => {
    const prior = db.prepare(`
      SELECT * FROM prompt_number_block_leases
       WHERE authority_node_id = ? AND request_key = ?
    `).get(authorityKey, stableRequestKey);
    if (prior) return leaseRow(prior);

    const state = db.prepare(`
      SELECT next_block_start FROM prompt_number_block_authority WHERE project = ?
    `).get(projectKey);
    const issued = db.prepare(`
      SELECT MAX(end_number) AS greatest_end
        FROM prompt_number_block_leases
       WHERE project = ?
    `).get(projectKey);
    const startNumber = Math.max(
      requestedStart,
      positiveInteger(state?.next_block_start, 1),
      positiveInteger(Number(issued?.greatest_end) + 1, 1),
    );
    const endNumber = startNumber + size - 1;
    if (!Number.isSafeInteger(endNumber)) throw new Error('prompt-number block exceeds the safe integer range');
    if (startNumber >= PROMPT_NUMBER_EMERGENCY_BASE || endNumber >= PROMPT_NUMBER_EMERGENCY_BASE) {
      throw new PromptNumberReservedSpaceError(startNumber, endNumber);
    }

    db.prepare(`
      INSERT INTO prompt_number_block_leases
        (lease_id, project, node_id, start_number, end_number, next_number,
         authority_node_id, request_key, issued_at, accepted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      String(leaseId), projectKey, nodeKey, startNumber, endNumber, startNumber,
      authorityKey, stableRequestKey, now, nodeKey === authorityKey ? now : null,
    );
    db.prepare(`
      INSERT INTO prompt_number_block_authority (project, next_block_start, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(project) DO UPDATE SET
        next_block_start = MAX(prompt_number_block_authority.next_block_start, excluded.next_block_start),
        updated_at = excluded.updated_at
    `).run(projectKey, endNumber + 1, now);
    return leaseRow(db.prepare('SELECT * FROM prompt_number_block_leases WHERE lease_id = ?').get(String(leaseId)));
  });
}

export function exportPromptNumberBlockLedgerWithDb(db, { authorityNodeId } = {}) {
  ensurePromptNumberBlockLeaseSchema(db);
  const authorityKey = requiredText(authorityNodeId, 'authorityNodeId');
  return {
    version: 1,
    authorityNodeId: authorityKey,
    exportedAt: new Date().toISOString(),
    authority: db.prepare(`
      SELECT project, next_block_start, updated_at
        FROM prompt_number_block_authority
       ORDER BY project
    `).all(),
    leases: db.prepare(`
      SELECT lease_id, project, node_id, start_number, end_number, next_number,
             authority_node_id, request_key, issued_at, accepted_at, exhausted_at
        FROM prompt_number_block_leases
       ORDER BY project, start_number
    `).all(),
  };
}

export function importPromptNumberBlockLedgerWithDb(db, ledger, {
  expectedAuthorityNodeId,
  now = new Date().toISOString(),
} = {}) {
  ensurePromptNumberBlockLeaseSchema(db);
  if (Number(ledger?.version) !== 1) throw new Error('Unsupported prompt-number ledger version.');
  const sourceAuthority = requiredText(ledger?.authorityNodeId, 'ledger.authorityNodeId');
  if (expectedAuthorityNodeId && sourceAuthority !== requiredText(expectedAuthorityNodeId, 'expectedAuthorityNodeId')) {
    throw new Error('Prompt-number ledger came from the wrong authority.');
  }
  const authorityRows = Array.isArray(ledger?.authority) ? ledger.authority : [];
  const leaseRows = Array.isArray(ledger?.leases) ? ledger.leases : [];

  return transactionImmediate(db, () => {
    let importedLeases = 0;
    for (const raw of leaseRows) {
      const leaseId = requiredText(raw?.lease_id ?? raw?.leaseId, 'lease.leaseId');
      const project = requiredText(raw?.project, 'lease.project');
      const nodeId = requiredText(raw?.node_id ?? raw?.nodeId, 'lease.nodeId');
      const leaseAuthority = requiredText(
        raw?.authority_node_id ?? raw?.authorityNodeId,
        'lease.authorityNodeId',
      );
      const startNumber = positiveInteger(raw?.start_number ?? raw?.startNumber);
      const endNumber = positiveInteger(raw?.end_number ?? raw?.endNumber);
      const nextNumber = positiveInteger(raw?.next_number ?? raw?.nextNumber, startNumber);
      if (!startNumber || !endNumber || endNumber < startNumber || nextNumber > endNumber + 1) {
        throw new Error(`Invalid prompt-number ledger range for lease ${leaseId}.`);
      }
      if (startNumber >= PROMPT_NUMBER_EMERGENCY_BASE || endNumber >= PROMPT_NUMBER_EMERGENCY_BASE) {
        throw new PromptNumberReservedSpaceError(startNumber, endNumber);
      }
      const prior = db.prepare('SELECT * FROM prompt_number_block_leases WHERE lease_id = ?').get(leaseId);
      if (prior) {
        if (prior.project !== project || prior.node_id !== nodeId
          || Number(prior.start_number) !== startNumber || Number(prior.end_number) !== endNumber
          || prior.authority_node_id !== leaseAuthority) {
          throw new Error(`Prompt-number ledger lease ${leaseId} conflicts with local state.`);
        }
        db.prepare(`
          UPDATE prompt_number_block_leases
             SET next_number = MAX(next_number, ?),
                 accepted_at = COALESCE(accepted_at, ?),
                 exhausted_at = COALESCE(exhausted_at, ?)
           WHERE lease_id = ?
        `).run(nextNumber, raw?.accepted_at ?? raw?.acceptedAt ?? null, raw?.exhausted_at ?? raw?.exhaustedAt ?? null, leaseId);
        continue;
      }
      const overlap = db.prepare(`
        SELECT lease_id FROM prompt_number_block_leases
         WHERE project = ? AND NOT (end_number < ? OR start_number > ?)
         LIMIT 1
      `).get(project, startNumber, endNumber);
      if (overlap) throw new Error(`Prompt-number ledger range overlaps local lease ${overlap.lease_id}.`);
      db.prepare(`
        INSERT INTO prompt_number_block_leases
          (lease_id, project, node_id, start_number, end_number, next_number,
           authority_node_id, request_key, issued_at, accepted_at, exhausted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        leaseId, project, nodeId, startNumber, endNumber, nextNumber, leaseAuthority,
        raw?.request_key ?? raw?.requestKey ?? null,
        raw?.issued_at ?? raw?.issuedAt ?? now,
        raw?.accepted_at ?? raw?.acceptedAt ?? null,
        raw?.exhausted_at ?? raw?.exhaustedAt ?? null,
      );
      importedLeases += 1;
    }

    const projects = new Set([
      ...authorityRows.map(row => String(row?.project || '').trim().toLowerCase()).filter(Boolean),
      ...leaseRows.map(row => String(row?.project || '').trim().toLowerCase()).filter(Boolean),
    ]);
    for (const project of projects) {
      const sourceState = authorityRows.find(row => String(row?.project || '').trim().toLowerCase() === project);
      const greatest = db.prepare(`
        SELECT MAX(end_number) AS greatest_end FROM prompt_number_block_leases WHERE project = ?
      `).get(project);
      const nextBlockStart = Math.max(
        positiveInteger(sourceState?.next_block_start ?? sourceState?.nextBlockStart, 1),
        positiveInteger(Number(greatest?.greatest_end) + 1, 1),
      );
      db.prepare(`
        INSERT INTO prompt_number_block_authority (project, next_block_start, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(project) DO UPDATE SET
          next_block_start = MAX(prompt_number_block_authority.next_block_start, excluded.next_block_start),
          updated_at = excluded.updated_at
      `).run(project, nextBlockStart, now);
    }
    return { sourceAuthorityNodeId: sourceAuthority, importedLeases, projects: [...projects] };
  });
}

export function acceptPromptNumberBlockLeaseWithDb(db, lease, {
  expectedNodeId,
  expectedAuthorityNodeId,
  knownHistoryFloor,
  now = new Date().toISOString(),
} = {}) {
  ensurePromptNumberBlockLeaseSchema(db);
  const leaseId = requiredText(lease?.leaseId ?? lease?.lease_id, 'leaseId');
  const project = requiredText(lease?.project, 'project');
  const nodeId = requiredText(lease?.nodeId ?? lease?.node_id, 'nodeId');
  const authorityNodeId = requiredText(
    lease?.authorityNodeId ?? lease?.authority_node_id,
    'authorityNodeId',
  );
  const startNumber = positiveInteger(lease?.startNumber ?? lease?.start_number);
  const endNumber = positiveInteger(lease?.endNumber ?? lease?.end_number);
  const localHistoryFloor = nonNegativeInteger(knownHistoryFloor);
  if (!startNumber || !endNumber || endNumber < startNumber) throw new Error('invalid prompt-number block range');
  if (startNumber >= PROMPT_NUMBER_EMERGENCY_BASE || endNumber >= PROMPT_NUMBER_EMERGENCY_BASE) {
    throw new PromptNumberReservedSpaceError(startNumber, endNumber);
  }
  if (localHistoryFloor === null) {
    throw new Error('knownHistoryFloor is required when accepting a prompt-number block');
  }
  if (expectedNodeId && nodeId !== requiredText(expectedNodeId, 'expectedNodeId')) {
    throw new Error('prompt-number block was issued to a different node');
  }
  if (expectedAuthorityNodeId && authorityNodeId !== requiredText(expectedAuthorityNodeId, 'expectedAuthorityNodeId')) {
    throw new Error('prompt-number block came from a different authority');
  }

  return transactionImmediate(db, () => {
    const prior = db.prepare('SELECT * FROM prompt_number_block_leases WHERE lease_id = ?').get(leaseId);
    if (prior) {
      const normalized = leaseRow(prior);
      if (normalized.project !== project || normalized.nodeId !== nodeId
        || normalized.startNumber !== startNumber || normalized.endNumber !== endNumber
        || normalized.authorityNodeId !== authorityNodeId) {
        throw new Error('prompt-number lease ID was replayed with different contents');
      }
      db.prepare(`UPDATE prompt_number_block_leases SET accepted_at = COALESCE(accepted_at, ?) WHERE lease_id = ?`)
        .run(now, leaseId);
      return leaseRow(db.prepare('SELECT * FROM prompt_number_block_leases WHERE lease_id = ?').get(leaseId));
    }
    if (startNumber <= localHistoryFloor) {
      throw Object.assign(new Error(
        `Prompt-number block ${startNumber}-${endNumber} for '${project}' starts at or below local history floor ${localHistoryFloor}.`,
      ), {
        code: 'PROMPT_NUMBER_BLOCK_BELOW_HISTORY_FLOOR',
        project,
        startNumber,
        endNumber,
        knownHistoryFloor: localHistoryFloor,
      });
    }
    const overlap = db.prepare(`
      SELECT lease_id FROM prompt_number_block_leases
       WHERE project = ? AND NOT (end_number < ? OR start_number > ?)
       LIMIT 1
    `).get(project, startNumber, endNumber);
    if (overlap) throw new Error(`prompt-number block overlaps existing lease ${overlap.lease_id}`);
    db.prepare(`
      INSERT INTO prompt_number_block_leases
        (lease_id, project, node_id, start_number, end_number, next_number,
         authority_node_id, request_key, issued_at, accepted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      leaseId, project, nodeId, startNumber, endNumber, startNumber, authorityNodeId,
      lease?.requestKey ?? lease?.request_key ?? null,
      lease?.issuedAt ?? lease?.issued_at ?? now,
      now,
    );
    return leaseRow(db.prepare('SELECT * FROM prompt_number_block_leases WHERE lease_id = ?').get(leaseId));
  });
}

export function getPromptNumberBlockLeaseStatusWithDb(db, project, nodeId) {
  ensurePromptNumberBlockLeaseSchema(db);
  const projectKey = requiredText(project, 'project');
  const nodeKey = requiredText(nodeId, 'nodeId');
  const rows = db.prepare(`
    SELECT * FROM prompt_number_block_leases
     WHERE project = ? AND node_id = ? AND next_number <= end_number
     ORDER BY start_number ASC
  `).all(projectKey, nodeKey);
  const leases = rows.map(leaseRow);
  const remaining = leases.reduce((sum, row) => sum + row.endNumber - row.nextNumber + 1, 0);
  return { project: projectKey, nodeId: nodeKey, remaining, leases };
}

export function reservePromptNumberFromBlockWithDb(db, {
  project,
  nodeId,
  isUnavailable = () => false,
  now = new Date().toISOString(),
} = {}) {
  ensurePromptNumberBlockLeaseSchema(db);
  const projectKey = requiredText(project, 'project');
  const nodeKey = requiredText(nodeId, 'nodeId');
  const leases = db.prepare(`
    SELECT * FROM prompt_number_block_leases
     WHERE project = ? AND node_id = ? AND next_number <= end_number
     ORDER BY start_number ASC
  `).all(projectKey, nodeKey);

  for (const rawLease of leases) {
    let candidate = Number(rawLease.next_number);
    const endNumber = Number(rawLease.end_number);
    while (candidate <= endNumber && isUnavailable(candidate)) candidate += 1;
    if (candidate > endNumber) {
      db.prepare(`
        UPDATE prompt_number_block_leases
           SET next_number = ?, exhausted_at = COALESCE(exhausted_at, ?)
         WHERE lease_id = ?
      `).run(endNumber + 1, now, rawLease.lease_id);
      continue;
    }
    const nextNumber = candidate + 1;
    db.prepare(`
      UPDATE prompt_number_block_leases
         SET next_number = ?, exhausted_at = CASE WHEN ? > end_number THEN COALESCE(exhausted_at, ?) ELSE exhausted_at END
       WHERE lease_id = ?
    `).run(nextNumber, nextNumber, now, rawLease.lease_id);
    const status = getPromptNumberBlockLeaseStatusWithDb(db, projectKey, nodeKey);
    return {
      number: candidate,
      leaseId: rawLease.lease_id,
      blockStart: Number(rawLease.start_number),
      blockEnd: endNumber,
      remaining: status.remaining,
      refreshNeeded: status.remaining <= PROMPT_NUMBER_BLOCK_REFRESH_THRESHOLD,
    };
  }
  throw new PromptNumberBlockExhaustedError(projectKey, nodeKey);
}

// Prompt #6196 retires block consumption for new allocations. The block and
// emergency tables above remain intentionally available as an append-only
// historical record and for rolling-upgrade inspection, but the live queue path
// uses the assignment schema below exclusively.
export function ensurePromptNumberAssignmentSchema(db) {
  ensurePromptNumberBlockLeaseSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_number_assignment_counters (
      project TEXT PRIMARY KEY,
      next_number INTEGER NOT NULL CHECK (next_number > 0),
      updated_at TEXT NOT NULL,
      reseat_active INTEGER NOT NULL DEFAULT 0 CHECK (reseat_active IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS prompt_number_assignments (
      assignment_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      assigned_number INTEGER NOT NULL CHECK (assigned_number > 0),
      canonical_number INTEGER CHECK (canonical_number IS NULL OR canonical_number > 0),
      authority_node_id TEXT NOT NULL,
      source_node_id TEXT NOT NULL,
      request_key TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('assigned', 'provisional', 'reconciled', 'orphaned')),
      queue_row_id INTEGER,
      created_at TEXT NOT NULL,
      -- 2026-08-21: Full cross-node reconciliation remains board item #35;
      -- this lane only adds an explicit operator commit binding.
      reconciled_at TEXT,
      orphaned_at TEXT,
      orphan_reason TEXT,
      replaces_assignment_id TEXT,
      bound_commit_hash TEXT,
      bound_commit_provenance TEXT,
      UNIQUE(authority_node_id, request_key)
    );
    CREATE TABLE IF NOT EXISTS prompt_number_reseats (
      reseat_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      actor TEXT NOT NULL,
      reason TEXT NOT NULL,
      previous_config_number INTEGER,
      previous_ledger_number INTEGER,
      previous_ledger_high_water INTEGER,
      new_number INTEGER NOT NULL CHECK (new_number > 0),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS prompt_number_reseat_evidence (
      project TEXT NOT NULL,
      prompt_number INTEGER NOT NULL CHECK (prompt_number > 0),
      source TEXT NOT NULL CHECK (source IN ('completion_log', 'git')),
      reseat_id TEXT NOT NULL,
      PRIMARY KEY (project, prompt_number, source)
    );
  `);
  const counterColumns = new Set(db.prepare('PRAGMA table_info(prompt_number_assignment_counters)').all().map(row => row.name));
  if (!counterColumns.has('reseat_active')) {
    db.exec('ALTER TABLE prompt_number_assignment_counters ADD COLUMN reseat_active INTEGER NOT NULL DEFAULT 0 CHECK (reseat_active IN (0, 1))');
  }
  const definition = String(db.prepare(`
    SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'prompt_number_assignments'
  `).get()?.sql || '');
  const columns = new Set(db.prepare('PRAGMA table_info(prompt_number_assignments)').all().map(row => row.name));
  if (!definition.includes("'orphaned'") || !columns.has('orphaned_at') || !columns.has('orphan_reason')) {
    const rebuild = db.transaction(() => {
      db.exec(`
        DROP INDEX IF EXISTS idx_prompt_number_authority_canonical_assignment;
        DROP INDEX IF EXISTS idx_prompt_number_provisional_reconcile;
        ALTER TABLE prompt_number_assignments RENAME TO prompt_number_assignments_pre_6221;
        CREATE TABLE prompt_number_assignments (
          assignment_id TEXT PRIMARY KEY,
          project TEXT NOT NULL,
          assigned_number INTEGER NOT NULL CHECK (assigned_number > 0),
          canonical_number INTEGER CHECK (canonical_number IS NULL OR canonical_number > 0),
          authority_node_id TEXT NOT NULL,
          source_node_id TEXT NOT NULL,
          request_key TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('assigned', 'provisional', 'reconciled', 'orphaned')),
          queue_row_id INTEGER,
          created_at TEXT NOT NULL,
          reconciled_at TEXT,
          orphaned_at TEXT,
          orphan_reason TEXT,
          replaces_assignment_id TEXT,
          UNIQUE(authority_node_id, request_key)
        );
        INSERT INTO prompt_number_assignments
          (assignment_id, project, assigned_number, canonical_number, authority_node_id,
           source_node_id, request_key, state, queue_row_id, created_at, reconciled_at,
           orphaned_at, orphan_reason, replaces_assignment_id)
        SELECT assignment_id, project, assigned_number, canonical_number, authority_node_id,
               source_node_id, request_key, state, queue_row_id, created_at, reconciled_at,
               ${columns.has('orphaned_at') ? 'orphaned_at' : 'NULL'},
               ${columns.has('orphan_reason') ? 'orphan_reason' : 'NULL'},
               NULL
          FROM prompt_number_assignments_pre_6221;
        DROP TABLE prompt_number_assignments_pre_6221;
      `);
    });
    rebuild.immediate();
    columns.add('replaces_assignment_id');
  }
  if (!columns.has('replaces_assignment_id')) {
    db.exec('ALTER TABLE prompt_number_assignments ADD COLUMN replaces_assignment_id TEXT');
  }
  if (!columns.has('bound_commit_hash')) {
    db.exec('ALTER TABLE prompt_number_assignments ADD COLUMN bound_commit_hash TEXT');
  }
  if (!columns.has('bound_commit_provenance')) {
    db.exec('ALTER TABLE prompt_number_assignments ADD COLUMN bound_commit_provenance TEXT');
  }
  for (const column of ['source_account_id', 'owner_account_id']) {
    if (!columns.has(column)) db.exec(`ALTER TABLE prompt_number_assignments ADD COLUMN ${column} TEXT`);
  }
  // 2026-08-30 — the number stays an integer; the LABEL is what a commit tag
  // carries. Suffixed labels (#33a, #113b, #6803a) have always existed in the
  // history and had nowhere to live in the ledger, so the push gate could only
  // recognise one through a queue row that happened to be named for it. When
  // that row was renamed, every push carrying those commits failed with no way
  // to mint the allocation they needed. NULL for every ordinary allocation.
  if (!columns.has('number_label')) {
    db.exec('ALTER TABLE prompt_number_assignments ADD COLUMN number_label TEXT');
    // The collision triggers are recreated below against the new column; an
    // existing database still carries the label-blind bodies.
    db.exec(`
      DROP TRIGGER IF EXISTS trg_prompt_number_live_assignment_insert;
      DROP TRIGGER IF EXISTS trg_prompt_number_live_assignment_update;
    `);
  }
  const canonicalIndexDefinition = String(db.prepare(`
    SELECT sql FROM sqlite_schema
     WHERE type = 'index' AND name = 'idx_prompt_number_authority_canonical_assignment'
  `).get()?.sql || '');
  if (!canonicalIndexDefinition.includes("'orphaned'")
      || !canonicalIndexDefinition.includes('number_label')) {
    db.exec('DROP INDEX IF EXISTS idx_prompt_number_authority_canonical_assignment');
  }
  db.exec(`
    -- COALESCE, not the bare column: SQLite treats NULLs as distinct in a
    -- unique index, so indexing number_label directly would stop two ORDINARY
    -- allocations of the same number from colliding -- the exact guard this
    -- index exists for. '' keeps them colliding while letting a labelled
    -- allocation (#6803a) sit beside its plain number.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_prompt_number_authority_canonical_assignment
      ON prompt_number_assignments(project, canonical_number, authority_node_id, COALESCE(number_label, ''))
      WHERE canonical_number IS NOT NULL AND state IN ('assigned', 'orphaned');
    CREATE INDEX IF NOT EXISTS idx_prompt_number_provisional_reconcile
      ON prompt_number_assignments(state, authority_node_id, source_node_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_prompt_number_assignment_replacement
      ON prompt_number_assignments(authority_node_id, replaces_assignment_id);
    CREATE TRIGGER IF NOT EXISTS trg_prompt_number_live_assignment_insert
      BEFORE INSERT ON prompt_number_assignments
      WHEN NEW.state != 'orphaned' AND EXISTS (
        SELECT 1 FROM prompt_number_assignments AS existing
         WHERE existing.project = NEW.project
           AND existing.state != 'orphaned'
           AND existing.assignment_id != NEW.assignment_id
           AND (
             existing.assigned_number = NEW.assigned_number
             OR existing.assigned_number = NEW.canonical_number
             OR existing.canonical_number = NEW.assigned_number
             OR (NEW.canonical_number IS NOT NULL AND existing.canonical_number = NEW.canonical_number)
           )
           -- One live assignment per LABEL, which is what this guard always
           -- meant. #6803 and #6803a share a number and are different work;
           -- two #6803a still collide, and so do two plain #6803 (NULL IS NULL).
           AND existing.number_label IS NEW.number_label
      )
      BEGIN
        SELECT RAISE(ABORT, 'live prompt-number assignment collision');
      END;
    CREATE TRIGGER IF NOT EXISTS trg_prompt_number_live_assignment_update
      BEFORE UPDATE ON prompt_number_assignments
      WHEN NEW.state != 'orphaned'
        AND (OLD.state = 'orphaned' OR OLD.project != NEW.project OR OLD.assigned_number != NEW.assigned_number)
        AND EXISTS (
          SELECT 1 FROM prompt_number_assignments AS existing
           WHERE existing.project = NEW.project
             AND existing.state != 'orphaned'
             AND existing.assignment_id != NEW.assignment_id
             AND (
               existing.assigned_number = NEW.assigned_number
               OR existing.assigned_number = NEW.canonical_number
               OR existing.canonical_number = NEW.assigned_number
               OR (NEW.canonical_number IS NOT NULL AND existing.canonical_number = NEW.canonical_number)
             )
             AND existing.number_label IS NEW.number_label
        )
      BEGIN
        SELECT RAISE(ABORT, 'live prompt-number assignment collision');
      END;
  `);
}

function assignmentRow(row) {
  if (!row) return null;
  return {
    assignmentId: row.assignment_id,
    project: row.project,
    number: Number(row.assigned_number),
    canonicalNumber: row.canonical_number == null ? null : Number(row.canonical_number),
    authorityNodeId: row.authority_node_id,
    sourceNodeId: row.source_node_id,
    ...(row.source_account_id ? { sourceAccountId: row.source_account_id, ownerAccountId: row.owner_account_id } : {}),
    requestKey: row.request_key,
    state: row.state,
    queueRowId: row.queue_row_id == null ? null : Number(row.queue_row_id),
    createdAt: row.created_at,
    reconciledAt: row.reconciled_at || null,
    orphanedAt: row.orphaned_at || null,
    orphanReason: row.orphan_reason || null,
    boundCommitHash: row.bound_commit_hash || null,
    boundCommitProvenance: row.bound_commit_provenance || null,
    numberLabel: row.number_label || null,
    provisional: row.state === 'provisional',
  };
}

function livePromptNumberAssignmentCollision(db, project, number, excludeAssignmentId = null) {
  const projectKey = requiredText(project, 'project');
  const target = positiveInteger(number);
  if (!target) throw new Error('number must be a positive integer');
  const excluded = String(excludeAssignmentId || '').trim().toLowerCase() || null;
  return db.prepare(`
    SELECT assignment_id, source_node_id, authority_node_id, queue_row_id, state,
           assigned_number, canonical_number
      FROM prompt_number_assignments
     WHERE project = ? AND state != 'orphaned'
       AND (assigned_number = ? OR canonical_number = ?)
       AND (? IS NULL OR assignment_id != ?)
     ORDER BY created_at ASC, assignment_id ASC
     LIMIT 1
  `).get(projectKey, target, target, excluded, excluded) || null;
}

function assignmentOwner(row) {
  return row ? {
    assignmentId: row.assignment_id,
    sourceNodeId: row.source_node_id,
    authorityNodeId: row.authority_node_id,
    queueRowId: row.queue_row_id == null ? null : Number(row.queue_row_id),
    state: row.state,
  } : null;
}

export function assertLivePromptNumberAssignmentAvailableWithDb(db, {
  project,
  number,
  excludeAssignmentId = null,
  requestingOwner = null,
  operation = 'issue prompt number',
} = {}) {
  ensurePromptNumberAssignmentSchema(db);
  const collision = livePromptNumberAssignmentCollision(db, project, number, excludeAssignmentId);
  if (collision) {
    throw new PromptNumberLiveAssignmentCollisionError({
      project: requiredText(project, 'project'),
      number: positiveInteger(number),
      existingOwner: assignmentOwner(collision),
      requestingOwner,
      operation,
    });
  }
  return true;
}

/**
 * The lowest safe candidate after the retired lease model. next_number is the
 * first unspent value in each lease, so MAX(next_number) accounts for every
 * value actually consumed without discarding the unused tail of an old block.
 */
export function promptNumberSpentLeaseFloorWithDb(db, project) {
  ensurePromptNumberAssignmentSchema(db);
  const projectKey = requiredText(project, 'project');
  const row = db.prepare(`
    SELECT MAX(next_number) AS floor
      FROM prompt_number_block_leases
     WHERE project = ? AND next_number > start_number
  `).get(projectKey);
  return positiveInteger(row?.floor, 1);
}

/**
 * The authority ledger's durable clustered high-water mark for one project.
 * Assignment evidence uses the same head definition as repository evidence;
 * an isolated foreign run cannot become durable numbering authority.
 */
export function promptNumberAssignmentHighWaterWithDb(db, project, suppressedNumberRanges = []) {
  ensurePromptNumberAssignmentSchema(db);
  const projectKey = requiredText(project, 'project');
  const ranges = normalizePromptNumberSuppressedRanges(suppressedNumberRanges);
  const rows = db.prepare(`
    SELECT canonical_number AS number
      FROM prompt_number_assignments
     WHERE project = ?
       AND canonical_number IS NOT NULL
       AND state IN ('assigned', 'reconciled', 'orphaned')
  `).all(projectKey);
  const floor = computePromptNumberFloor({
    queueNums: rows.map(row => row.number),
    isSuppressed: number => isPromptNumberSuppressed(number, ranges),
  });
  return floor > 1 ? floor - 1 : null;
}

/** Current durable counter/override state on the assignment authority. */
export function promptNumberAssignmentCounterStateWithDb(db, project, suppressedNumberRanges = []) {
  ensurePromptNumberAssignmentSchema(db);
  const projectKey = requiredText(project, 'project');
  const row = db.prepare(`
    SELECT next_number, reseat_active, updated_at
      FROM prompt_number_assignment_counters
     WHERE project = ?
  `).get(projectKey);
  return {
    nextNumber: row ? Number(row.next_number) : null,
    reseatActive: row?.reseat_active === 1,
    updatedAt: row?.updated_at || null,
    highWater: promptNumberAssignmentHighWaterWithDb(db, projectKey, suppressedNumberRanges),
  };
}

/**
 * Deliberately lower or raise the authority counter and append an immutable audit
 * record. Collision checks belong to the caller because prompts/repo evidence is
 * outside this ledger module; this function only accepts an already-vetted target.
 */
export function reseatPromptNumberAuthorityWithDb(db, {
  project,
  newNumber,
  actor,
  reason,
  previousConfigNumber = null,
  reservedEvidence = [],
  now = new Date().toISOString(),
} = {}) {
  ensurePromptNumberAssignmentSchema(db);
  const projectKey = requiredText(project, 'project');
  const actorKey = String(actor || '').trim();
  const reasonText = String(reason || '').trim();
  if (!actorKey) throw new Error('actor is required');
  if (!reasonText) throw new Error('reason is required');
  const target = positiveInteger(newNumber);
  if (!target) throw new Error('newNumber must be a positive integer');
  const transaction = db.transaction(() => {
    const previous = promptNumberAssignmentCounterStateWithDb(db, projectKey);
    const collision = db.prepare(`
      SELECT assignment_id, state, source_node_id, authority_node_id, queue_row_id
        FROM prompt_number_assignments
       WHERE project = ? AND NOT (state = 'orphaned' AND canonical_number IS NULL)
         AND (assigned_number = ? OR canonical_number = ?)
       ORDER BY created_at ASC
       LIMIT 1
    `).get(projectKey, target, target);
    if (collision) {
      throw Object.assign(new Error(
        `Prompt number #${target} is held by prompt_number_assignments assignment ${collision.assignment_id} (${collision.state}); owner node=${collision.source_node_id} queue_row_id=${collision.queue_row_id ?? 'unbound'}.`,
      ), {
        code: 'PROMPT_NUMBER_RESEAT_COLLISION',
        source: 'prompt_number_assignments',
        assignmentId: collision.assignment_id,
        state: collision.state,
        sourceNodeId: collision.source_node_id,
        authorityNodeId: collision.authority_node_id,
        queueRowId: collision.queue_row_id == null ? null : Number(collision.queue_row_id),
      });
    }
    // A lost response or missing queue attachment does not release a number.
    // Historical rows already released by earlier correction tools stay history;
    // reseating must never release a reservation from the live authority.
    db.prepare(`
      INSERT INTO prompt_number_assignment_counters (project, next_number, updated_at, reseat_active)
      VALUES (?, ?, ?, 1)
      ON CONFLICT(project) DO UPDATE SET
        next_number = excluded.next_number,
        updated_at = excluded.updated_at,
        reseat_active = 1
    `).run(projectKey, target, now);
    const reseatId = randomUUID();
    db.prepare(`
      INSERT INTO prompt_number_reseats
        (reseat_id, project, actor, reason, previous_config_number,
         previous_ledger_number, previous_ledger_high_water, new_number, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      reseatId,
      projectKey,
      actorKey,
      reasonText,
      positiveInteger(previousConfigNumber),
      previous.nextNumber,
      previous.highWater,
      target,
      now,
    );
    const insertEvidence = db.prepare(`
      INSERT OR IGNORE INTO prompt_number_reseat_evidence
        (project, prompt_number, source, reseat_id)
      VALUES (?, ?, ?, ?)
    `);
    for (const evidence of Array.isArray(reservedEvidence) ? reservedEvidence : []) {
      const number = positiveInteger(evidence?.number);
      const source = evidence?.source === 'completion_log' || evidence?.source === 'git'
        ? evidence.source
        : null;
      if (number && source) insertEvidence.run(projectKey, number, source, reseatId);
    }
    return {
      reseatId,
      project: projectKey,
      actor: actorKey,
      reason: reasonText,
      previousConfigNumber: positiveInteger(previousConfigNumber),
      previousLedgerNumber: previous.nextNumber,
      previousLedgerHighWater: previous.highWater,
      newNumber: target,
      reseatActive: true,
      createdAt: now,
    };
  });
  return transaction.immediate();
}

function effectiveCounterNext(db, project, rawNextNumber, ledgerHighWater, suppressedNumberRanges) {
  const nextNumber = positiveInteger(rawNextNumber, 1);
  const highWater = positiveInteger(ledgerHighWater);
  const counterHighWater = nextNumber - 1;
  const counterTracksDiscardedLedgerOutlier = highWater != null
    && highWater + 1 < nextNumber
    && !!db.prepare(`
      SELECT 1
        FROM prompt_number_assignments
       WHERE project = ? AND canonical_number = ?
         AND state IN ('assigned', 'reconciled', 'orphaned')
       LIMIT 1
    `).get(project, counterHighWater);
  if (nextNumber > 1
    && highWater != null
    && highWater + 1 < nextNumber
    && (isPromptNumberSuppressed(counterHighWater, suppressedNumberRanges)
      || counterTracksDiscardedLedgerOutlier)) return 1;
  return nextNumber;
}

function nextLiveCandidate(db, project, minimumNumber, authorityMinimumNumber, suppressedNumberRanges, isUnavailable) {
  const stored = db.prepare(`
    SELECT next_number, reseat_active FROM prompt_number_assignment_counters WHERE project = ?
  `).get(project);
  const ranges = normalizePromptNumberSuppressedRanges(suppressedNumberRanges);
  const ledgerHighWater = promptNumberAssignmentHighWaterWithDb(db, project, ranges);
  // minimumNumber is the one-time bootstrap input. authorityMinimumNumber is a
  // primary-owned repository snapshot gathered before this transaction; it may
  // heal a live ledger, while a requester's config/repo view can never do so.
  const bootstrapMinimum = ledgerHighWater == null ? positiveInteger(minimumNumber, 1) : 1;
  const reseatActive = stored?.reseat_active === 1;
  const storedNextNumber = reseatActive
    ? positiveInteger(stored?.next_number, 1)
    : effectiveCounterNext(db, project, stored?.next_number, ledgerHighWater, ranges);
  let candidate = reseatActive
    ? Math.max(storedNextNumber, positiveInteger(authorityMinimumNumber, 1))
    : Math.max(
      bootstrapMinimum,
      positiveInteger(authorityMinimumNumber, 1),
      storedNextNumber,
      positiveInteger(Number(ledgerHighWater) + 1, 1),
      promptNumberSpentLeaseFloorWithDb(db, project),
    );
  // This ledger check is deliberately local to the allocator. Callers may add
  // queue/repository exclusions from their stable snapshot through isUnavailable,
  // but cannot accidentally omit the authority's live-assignment invariant.
  while (isPromptNumberSuppressed(candidate, ranges)
    || livePromptNumberAssignmentCollision(db, project, candidate)
    || promptNumberHoldersWithDb(db, project, candidate).some(holder => holder.state === 'orphaned'
      && Number(holder.canonical_number) === candidate)
    || isUnavailable(candidate, project)) candidate += 1;
  return candidate;
}

/**
 * Keep a retired block cursor as a truthful projection of the contiguous live
 * assignments recorded inside that block. A gap is never skipped: doing so
 * would claim that an unissued number had been consumed.
 */
export function reconcilePromptNumberBlockLeaseCursorsWithDb(db, {
  project = null,
  authorityNodeId,
  now = new Date().toISOString(),
} = {}) {
  ensurePromptNumberAssignmentSchema(db);
  const authorityKey = requiredText(authorityNodeId, 'authorityNodeId');
  const clauses = ['authority_node_id = ?'];
  const params = [authorityKey];
  if (project) {
    clauses.push('project = ?');
    params.push(requiredText(project, 'project'));
  }
  const leases = db.prepare(`
    SELECT lease_id, project, authority_node_id, start_number, end_number, next_number
      FROM prompt_number_block_leases
     WHERE ${clauses.join(' AND ')}
     ORDER BY project, start_number
  `).all(...params);
  let advancedLeases = 0;
  let advancedNumbers = 0;
  for (const lease of leases) {
    const issued = new Set(db.prepare(`
      SELECT canonical_number
        FROM prompt_number_assignments
       WHERE project = ? AND authority_node_id = ?
         AND canonical_number BETWEEN ? AND ?
         AND state IN ('assigned', 'orphaned')
    `).all(
      lease.project,
      lease.authority_node_id,
      Number(lease.next_number),
      Number(lease.end_number),
    ).map(row => Number(row.canonical_number)));
    let nextNumber = Number(lease.next_number);
    while (nextNumber <= Number(lease.end_number) && issued.has(nextNumber)) nextNumber += 1;
    if (nextNumber === Number(lease.next_number)) continue;
    db.prepare(`
      UPDATE prompt_number_block_leases
         SET next_number = ?,
             exhausted_at = CASE WHEN ? > end_number THEN COALESCE(exhausted_at, ?) ELSE exhausted_at END
       WHERE lease_id = ? AND next_number = ?
    `).run(nextNumber, nextNumber, now, lease.lease_id, lease.next_number);
    advancedLeases += 1;
    advancedNumbers += nextNumber - Number(lease.next_number);
  }
  return { advancedLeases, advancedNumbers };
}

function insertCanonicalAssignment(db, {
  project,
  sourceNodeId,
  authorityNodeId,
  requestKey,
  minimumNumber,
  authorityMinimumNumber,
  suppressedNumberRanges,
  isUnavailable,
  now,
}) {
  // A timed-out/unattached reservation still owns its request key and number.
  // Follow legacy replacement links first, but never mint another replacement.
  const prior = db.prepare(`
    SELECT * FROM prompt_number_assignments
     WHERE authority_node_id = ? AND (request_key = ? OR replaces_assignment_id = (
       SELECT assignment_id FROM prompt_number_assignments WHERE authority_node_id = ? AND request_key = ?
     )) ORDER BY CASE WHEN replaces_assignment_id IS NOT NULL THEN 0 ELSE 1 END, created_at DESC LIMIT 1
  `).get(authorityNodeId, requestKey, authorityNodeId, requestKey);
  if (prior) {
    if (prior.project !== project || prior.source_node_id !== sourceNodeId) {
      throw new Error('Prompt-number request key belongs to a different project or requester.');
    }
    if (prior.canonical_number == null) {
      throw Object.assign(new Error('This reservation was explicitly cleared; use a new request key.'), { code: 'reservation_cleared' });
    }
    if (prior.state === 'orphaned') {
      assertLivePromptNumberAssignmentAvailableWithDb(db, {
        project, number: Number(prior.canonical_number),
        requestingOwner: { assignmentId: prior.assignment_id, sourceNodeId, authorityNodeId, queueRowId: prior.queue_row_id },
        operation: 'retry prompt-number reservation',
      });
      db.prepare("UPDATE prompt_number_assignments SET state = 'assigned', orphaned_at = NULL, orphan_reason = NULL WHERE assignment_id = ?").run(prior.assignment_id);
      prior.state = 'assigned';
      prior.orphaned_at = null;
      prior.orphan_reason = null;
    }
    return { ...assignmentRow(prior), requestKey };
  }

  const candidate = nextLiveCandidate(
    db,
    project,
    minimumNumber,
    authorityMinimumNumber,
    suppressedNumberRanges,
    isUnavailable,
  );
  const assignmentId = randomUUID();
  assertLivePromptNumberAssignmentAvailableWithDb(db, {
    project,
    number: candidate,
    requestingOwner: {
      assignmentId,
      sourceNodeId,
      authorityNodeId,
      queueRowId: null,
    },
    operation: 'issue prompt number',
  });
  db.prepare(`
    INSERT INTO prompt_number_assignments
      (assignment_id, project, assigned_number, canonical_number, authority_node_id,
       source_node_id, request_key, state, created_at, replaces_assignment_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'assigned', ?, ?)
  `).run(
    assignmentId,
    project,
    candidate,
    candidate,
    authorityNodeId,
    sourceNodeId,
    requestKey,
    now,
    null,
  );
  const ranges = normalizePromptNumberSuppressedRanges(suppressedNumberRanges);
  const ledgerHighWater = promptNumberAssignmentHighWaterWithDb(db, project, ranges);
  const existingCounter = db.prepare(`
    SELECT next_number, reseat_active
      FROM prompt_number_assignment_counters
     WHERE project = ?
  `).get(project);
  const persistedNextNumber = existingCounter?.reseat_active === 1
    ? candidate + 1
    : Math.max(
      effectiveCounterNext(db, project, existingCounter?.next_number, ledgerHighWater, ranges),
      candidate + 1,
    );
  db.prepare(`
    INSERT INTO prompt_number_assignment_counters (project, next_number, updated_at, reseat_active)
    VALUES (?, ?, ?, 0)
    ON CONFLICT(project) DO UPDATE SET
      next_number = excluded.next_number,
      updated_at = excluded.updated_at
  `).run(project, persistedNextNumber, now);
  reconcilePromptNumberBlockLeaseCursorsWithDb(db, { project, authorityNodeId, now });
  return assignmentRow(db.prepare(`
    SELECT * FROM prompt_number_assignments WHERE assignment_id = ?
  `).get(assignmentId));
}

/**
 * Primary-side atomic check-in. Remote and primary-local callers both invoke
 * this exact transaction. A stable request key makes relay retries idempotent.
 */
export function assignPromptNumberWithDb(db, {
  project,
  sourceNodeId,
  authorityNodeId,
  sourceAccountId = null,
  ownerAccountId = null,
  requestKey = randomUUID(),
  minimumNumber = 1,
  minimumNumbersByProject = {},
  authorityMinimumNumber = 1,
  authorityMinimumNumbersByProject = {},
  suppressedNumberRanges = [],
  suppressedNumberRangesByProject = {},
  provisionalAssignments = [],
  isUnavailable = () => false,
  now = new Date().toISOString(),
} = {}) {
  ensurePromptNumberAssignmentSchema(db);
  const projectKey = requiredText(project, 'project');
  const sourceKey = requiredText(sourceNodeId, 'sourceNodeId');
  const authorityKey = requiredText(authorityNodeId, 'authorityNodeId');
  const stableRequestKey = requiredText(requestKey, 'requestKey');
  const account = sourceAccountId == null ? null : requiredText(sourceAccountId, 'sourceAccountId');
  const ownerAccount = ownerAccountId == null ? null : requiredText(ownerAccountId, 'ownerAccountId');
  if (Boolean(account) !== Boolean(ownerAccount)) throw new Error('Both numbering account identities are required.');
  const transaction = db.transaction(() => {
    const prior = db.prepare('SELECT * FROM prompt_number_assignments WHERE authority_node_id = ? AND request_key = ?')
      .get(authorityKey, stableRequestKey);
    if (prior && ((prior.source_account_id || null) !== account || (prior.owner_account_id || null) !== ownerAccount)) {
      throw new Error('Prompt-number request key belongs to a different account.');
    }
    const reconciliations = [];
    for (const raw of Array.isArray(provisionalAssignments) ? provisionalAssignments : []) {
      const provisionalProject = requiredText(raw?.project, 'provisional.project');
      const provisionalSource = requiredText(raw?.sourceNodeId ?? raw?.source_node_id, 'provisional.sourceNodeId');
      const provisionalId = requiredText(raw?.assignmentId ?? raw?.assignment_id, 'provisional.assignmentId');
      const provisionalNumber = positiveInteger(raw?.number ?? raw?.assigned_number);
      if (!provisionalNumber || provisionalSource !== sourceKey) continue;
      const canonical = insertCanonicalAssignment(db, {
        project: provisionalProject,
        sourceNodeId: provisionalSource,
        authorityNodeId: authorityKey,
        requestKey: `reconcile:${provisionalSource}:${provisionalId}`,
        minimumNumber: positiveInteger(
          minimumNumbersByProject?.[provisionalProject],
          provisionalProject === projectKey ? minimumNumber : 1,
        ),
        authorityMinimumNumber: positiveInteger(
          authorityMinimumNumbersByProject?.[provisionalProject],
          provisionalProject === projectKey ? authorityMinimumNumber : 1,
        ),
        suppressedNumberRanges: suppressedNumberRangesByProject?.[provisionalProject]
          ?? (provisionalProject === projectKey ? suppressedNumberRanges : []),
        isUnavailable,
        now,
      });
      reconciliations.push({
        assignmentId: provisionalId,
        project: provisionalProject,
        provisionalNumber,
        canonicalNumber: canonical.number,
        canonicalAssignmentId: canonical.assignmentId,
      });
    }
    const assignment = insertCanonicalAssignment(db, {
      project: projectKey,
      sourceNodeId: sourceKey,
      authorityNodeId: authorityKey,
      requestKey: stableRequestKey,
      minimumNumber,
      authorityMinimumNumber,
      suppressedNumberRanges,
      isUnavailable,
      now,
    });
    if (account) {
      db.prepare('UPDATE prompt_number_assignments SET source_account_id = ?, owner_account_id = ? WHERE assignment_id = ?')
        .run(account, ownerAccount, assignment.assignmentId);
    }
    return { ...assignment, ...(account ? { sourceAccountId: account, ownerAccountId: ownerAccount } : {}), reconciliations };
  });
  return transaction.immediate();
}

/** Record one deliberate, per-action offline override on the source node. */
export function assignProvisionalPromptNumberWithDb(db, {
  project,
  sourceNodeId,
  authorityNodeId,
  requestKey = randomUUID(),
  minimumNumber = 1,
  suppressedNumberRanges = [],
  isUnavailable = () => false,
  now = new Date().toISOString(),
} = {}) {
  ensurePromptNumberAssignmentSchema(db);
  const projectKey = requiredText(project, 'project');
  const sourceKey = requiredText(sourceNodeId, 'sourceNodeId');
  const authorityKey = requiredText(authorityNodeId, 'authorityNodeId');
  const stableRequestKey = requiredText(requestKey, 'requestKey');
  const transaction = db.transaction(() => {
    const prior = db.prepare(`
      SELECT * FROM prompt_number_assignments
       WHERE authority_node_id = ? AND request_key = ?
    `).get(authorityKey, stableRequestKey);
    if (prior) return assignmentRow(prior);
    const candidate = nextLiveCandidate(
      db,
      projectKey,
      minimumNumber,
      1,
      suppressedNumberRanges,
      isUnavailable,
    );
    const assignmentId = randomUUID();
    assertLivePromptNumberAssignmentAvailableWithDb(db, {
      project: projectKey,
      number: candidate,
      requestingOwner: {
        assignmentId,
        sourceNodeId: sourceKey,
        authorityNodeId: authorityKey,
        queueRowId: null,
      },
      operation: 'issue provisional prompt number',
    });
    db.prepare(`
      INSERT INTO prompt_number_assignments
        (assignment_id, project, assigned_number, canonical_number, authority_node_id,
         source_node_id, request_key, state, created_at)
      VALUES (?, ?, ?, NULL, ?, ?, ?, 'provisional', ?)
    `).run(assignmentId, projectKey, candidate, authorityKey, sourceKey, stableRequestKey, now);
    return assignmentRow(db.prepare(`
      SELECT * FROM prompt_number_assignments WHERE assignment_id = ?
    `).get(assignmentId));
  });
  return transaction.immediate();
}

export function recordPromptNumberAssignmentWithDb(db, assignment) {
  ensurePromptNumberAssignmentSchema(db);
  const assignmentId = requiredText(assignment?.assignmentId ?? assignment?.assignment_id, 'assignmentId');
  const project = requiredText(assignment?.project, 'project');
  const authorityNodeId = requiredText(assignment?.authorityNodeId ?? assignment?.authority_node_id, 'authorityNodeId');
  const sourceNodeId = requiredText(assignment?.sourceNodeId ?? assignment?.source_node_id, 'sourceNodeId');
  const requestKey = requiredText(assignment?.requestKey ?? assignment?.request_key, 'requestKey');
  const number = positiveInteger(assignment?.number ?? assignment?.assigned_number);
  if (!number) throw new Error('assignment.number must be a positive integer');
  const canonicalNumber = positiveInteger(assignment?.canonicalNumber ?? assignment?.canonical_number ?? number);
  if (!canonicalNumber) throw new Error('assignment.canonicalNumber must be a positive integer');
  assertLivePromptNumberAssignmentAvailableWithDb(db, {
    project,
    number,
    excludeAssignmentId: assignmentId,
    requestingOwner: {
      assignmentId,
      sourceNodeId,
      authorityNodeId,
      queueRowId: positiveInteger(assignment?.queueRowId ?? assignment?.queue_row_id),
    },
    operation: 'record accepted prompt-number assignment',
  });
  if (canonicalNumber !== number) {
    assertLivePromptNumberAssignmentAvailableWithDb(db, {
      project,
      number: canonicalNumber,
      excludeAssignmentId: assignmentId,
      requestingOwner: {
        assignmentId,
        sourceNodeId,
        authorityNodeId,
        queueRowId: positiveInteger(assignment?.queueRowId ?? assignment?.queue_row_id),
      },
      operation: 'record accepted canonical prompt-number assignment',
    });
  }
  db.prepare(`
    INSERT OR IGNORE INTO prompt_number_assignments
      (assignment_id, project, assigned_number, canonical_number, authority_node_id,
       source_node_id, request_key, state, created_at, source_account_id, owner_account_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'assigned', ?, ?, ?)
  `).run(
    assignmentId, project, number, canonicalNumber, authorityNodeId, sourceNodeId, requestKey,
    assignment?.createdAt ?? assignment?.created_at ?? new Date().toISOString(),
    assignment.sourceAccountId ?? null, assignment.ownerAccountId ?? null,
  );
  const stored = assignmentRow(db.prepare(`
    SELECT * FROM prompt_number_assignments WHERE assignment_id = ?
  `).get(assignmentId));
  if (!stored || stored.project !== project || stored.number !== number
    || stored.canonicalNumber !== canonicalNumber
    || stored.authorityNodeId !== authorityNodeId || stored.sourceNodeId !== sourceNodeId || stored.requestKey !== requestKey
    || (stored.sourceAccountId || null) !== (assignment.sourceAccountId || null)
    || (stored.ownerAccountId || null) !== (assignment.ownerAccountId || null)) {
    throw new Error('Prompt-number assignment replayed with different contents.');
  }
  return stored;
}

export function listProvisionalPromptNumberAssignmentsWithDb(db, {
  authorityNodeId,
  sourceNodeId,
} = {}) {
  ensurePromptNumberAssignmentSchema(db);
  const authorityKey = requiredText(authorityNodeId, 'authorityNodeId');
  const sourceKey = requiredText(sourceNodeId, 'sourceNodeId');
  return db.prepare(`
    SELECT * FROM prompt_number_assignments
     WHERE state = 'provisional' AND authority_node_id = ? AND source_node_id = ?
     ORDER BY created_at ASC, assignment_id ASC
  `).all(authorityKey, sourceKey).map(assignmentRow);
}

export function bindPromptNumberAssignmentWithDb(db, assignmentId, queueRowId) {
  ensurePromptNumberAssignmentSchema(db);
  const id = requiredText(assignmentId, 'assignmentId');
  const rowId = positiveInteger(queueRowId);
  if (!rowId) throw new Error('queueRowId must be a positive integer');
  db.prepare(`
    UPDATE prompt_number_assignments
       SET queue_row_id = COALESCE(queue_row_id, ?),
           state = CASE WHEN state = 'orphaned' AND source_account_id IS NOT NULL THEN 'assigned' ELSE state END
     WHERE assignment_id = ? AND (state IN ('assigned', 'provisional')
       OR (state = 'orphaned' AND source_account_id IS NOT NULL))
  `).run(rowId, id);
  const bound = assignmentRow(db.prepare(`SELECT * FROM prompt_number_assignments WHERE assignment_id = ?`).get(id));
  if (!bound) throw new Error(`Prompt-number assignment '${id}' does not exist.`);
  if (bound.queueRowId !== rowId) {
    throw new Error(`Prompt-number assignment '${id}' is already bound to a different queue row or is no longer attachable.`);
  }
  return bound;
}

/**
 * Every ledger row that still holds a number. An orphan whose canonical_number
 * was cleared (a reseat, or the #8434 compaction) released its reservation:
 * the allocator may reissue that number, so the orphan is history, not a holder.
 */
export function promptNumberHoldersWithDb(db, project, number) {
  return db.prepare(`
    SELECT * FROM prompt_number_assignments
     WHERE project = ? AND (assigned_number = ? OR canonical_number = ?)
       AND NOT (state = 'orphaned' AND canonical_number IS NULL)
     ORDER BY created_at, assignment_id
  `).all(project, number, number);
}

export function bindPromptNumberCommitWithDb(db, {
  project,
  number,
  commitHash,
  provenance = 'operator:git:claim --bind-commit',
  // The caller proved this earlier binding is an unpublished ancestor of
  // commitHash, so the binding moves forward to the series tip (#8542).
  supersedesBoundCommit = null,
  now = new Date().toISOString(),
} = {}) {
  ensurePromptNumberAssignmentSchema(db);
  const projectKey = requiredText(project, 'project');
  const target = positiveInteger(number);
  if (!target) throw new Error('number must be a positive integer');
  const hash = String(commitHash || '').trim().toLowerCase();
  const supersedes = String(supersedesBoundCommit || '').trim().toLowerCase();
  if (!FULL_COMMIT_HASH_RE.test(hash)) throw new Error('commitHash must be a full Git commit hash');
  const provenanceLabel = requiredText(provenance, 'provenance');

  const bind = db.transaction(() => {
    const allocated = promptNumberHoldersWithDb(db, projectKey, target);
    const eligible = allocated.filter(row => row.queue_row_id == null
      && ['assigned', 'orphaned'].includes(String(row.state || '').toLowerCase()));
    if (eligible.length > 1) {
      throw new Error(`Prompt #${target} has multiple unbound ledger allocations; refusing an ambiguous commit binding.`);
    }

    let raw = eligible[0] || null;
    if (!raw && allocated.length) {
      throw new Error(`Prompt #${target} is already allocated to queue work or is not operator-bindable.`);
    }
    if (!raw) {
      const assignmentId = randomUUID();
      db.prepare(`
        INSERT INTO prompt_number_assignments
          (assignment_id, project, assigned_number, canonical_number, authority_node_id,
           source_node_id, request_key, state, created_at, bound_commit_hash,
           bound_commit_provenance)
        VALUES (?, ?, ?, ?, 'operator-bind-commit', 'operator-bind-commit', ?, 'assigned', ?, ?, ?)
      `).run(
        assignmentId,
        projectKey,
        target,
        target,
        `operator-bind-commit:${projectKey}:${target}:${hash}`,
        now,
        hash,
        provenanceLabel,
      );
      raw = db.prepare('SELECT * FROM prompt_number_assignments WHERE assignment_id = ?').get(assignmentId);
      return assignmentRow(raw);
    }

    const existingHash = String(raw.bound_commit_hash || '').trim().toLowerCase();
    const movedForward = !!existingHash && existingHash !== hash && supersedes === existingHash;
    if (existingHash && existingHash !== hash && !movedForward) {
      throw new Error(`Prompt #${target} is already bound to commit ${existingHash}; refusing to rebind it.`);
    }
    const clearedReason = String(raw.orphan_reason || '').trim();
    const recordedProvenance = [
      provenanceLabel,
      movedForward ? `moved forward from ${existingHash}` : '',
      clearedReason ? `cleared orphan: ${clearedReason}` : '',
    ].filter(Boolean).join('; ');
    db.prepare(`
      UPDATE prompt_number_assignments
         SET state = 'assigned',
             canonical_number = COALESCE(canonical_number, assigned_number),
             orphaned_at = NULL,
             orphan_reason = NULL,
             bound_commit_hash = ?,
             bound_commit_provenance = ?
       WHERE assignment_id = ? AND queue_row_id IS NULL
         AND state IN ('assigned', 'orphaned')
    `).run(hash, recordedProvenance, raw.assignment_id);
    return assignmentRow(db.prepare(
      'SELECT * FROM prompt_number_assignments WHERE assignment_id = ?',
    ).get(raw.assignment_id));
  });
  return bind.immediate();
}

/**
 * The one writer for a suffixed label (#6803a) on its integer base: the
 * operator's `git:claim --number 6803a` (authority 'out-of-band', unbound) and
 * an Orbit-made relabel (authority ORBIT_RELABEL_PROMPT_NUMBER_NODE_ID, bound
 * to the relabelled queue row). The base number was already spent by its own
 * allocation, so a label consumes no number space and needs no primary round
 * trip. Its authority is a writer name, never a node id, for the same reason as
 * 'out-of-band' and 'operator-bind-commit': the primary's ledger export filters
 * by its node id, and the label-blind import would read a labelled row as a
 * second owner of the base number. A label already held by other work is
 * refused; recording the same label for the same queue row is a no-op.
 */
export const ORBIT_RELABEL_PROMPT_NUMBER_NODE_ID = 'orbit-relabel';

/** Every label the ledger holds for a project, so a suffix allocator skips them. */
export function promptNumberLabelsHeldWithDb(db, project) {
  const hasLedger = db.prepare(`
    SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'prompt_number_assignments'
  `).get();
  if (!hasLedger) return [];
  return db.prepare(`
    SELECT lower(number_label) AS label FROM prompt_number_assignments
     WHERE project = ? AND number_label IS NOT NULL
  `).all(String(project || '')).map(row => row.label);
}

export function recordPromptNumberLabelWithDb(db, {
  project,
  label,
  authorityNodeId,
  sourceNodeId = authorityNodeId,
  requestKey,
  queueRowId = null,
  assignmentId = randomUUID(),
  now = new Date().toISOString(),
} = {}) {
  ensurePromptNumberAssignmentSchema(db);
  const projectKey = requiredText(project, 'project');
  const labelKey = String(label || '').trim().toLowerCase().replace(/^#/, '');
  const base = positiveInteger(labelKey.match(/^(\d+)[a-z]+$/)?.[1]);
  if (!base) throw new Error(`Prompt-number label '${label}' must be a positive integer with a lowercase suffix (e.g. 6803a).`);
  const rowId = queueRowId == null ? null : positiveInteger(queueRowId);
  const held = db.prepare(`
    SELECT * FROM prompt_number_assignments
     WHERE project = ? AND lower(number_label) = ?
     ORDER BY created_at, assignment_id LIMIT 1
  `).get(projectKey, labelKey);
  if (held) {
    if (rowId && Number(held.queue_row_id) === rowId && held.state !== 'orphaned') return assignmentRow(held);
    throw new Error(`Prompt #${labelKey} is already allocated (ledger assignment ${held.assignment_id}, `
      + `source ${held.source_node_id}, queue row ${held.queue_row_id ?? 'unbound'}); choose a free label.`);
  }
  const id = requiredText(assignmentId, 'assignmentId');
  db.prepare(`
    INSERT INTO prompt_number_assignments
      (assignment_id, project, assigned_number, canonical_number, number_label, authority_node_id,
       source_node_id, request_key, state, queue_row_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'assigned', ?, ?)
  `).run(
    id, projectKey, base, base, labelKey,
    requiredText(authorityNodeId, 'authorityNodeId'),
    requiredText(sourceNodeId, 'sourceNodeId'),
    requiredText(requestKey, 'requestKey'),
    rowId, now,
  );
  return assignmentRow(db.prepare('SELECT * FROM prompt_number_assignments WHERE assignment_id = ?').get(id));
}

export function markPromptNumberAssignmentOrphanedWithDb(db, {
  assignmentId,
  reason = 'issued assignment was not attached to a queue row',
  now = new Date().toISOString(),
} = {}) {
  ensurePromptNumberAssignmentSchema(db);
  const id = requiredText(assignmentId, 'assignmentId');
  db.prepare(`
    UPDATE prompt_number_assignments
       SET state = 'orphaned', orphaned_at = ?, orphan_reason = ?
     WHERE assignment_id = ? AND queue_row_id IS NULL
       AND state IN ('assigned', 'provisional')
  `).run(now, String(reason || 'issued assignment was not attached to a queue row').trim(), id);
  return assignmentRow(db.prepare(`SELECT * FROM prompt_number_assignments WHERE assignment_id = ?`).get(id));
}

/**
 * Startup repair for source-local assignments and assignments issued by this
 * authority. Rows carrying the assignment id are reattached; all other local
 * records are explicitly marked as leaked and remain reserved forever by the
 * assignment ledger.
 */
export function reconcileUnattachedPromptNumberAssignmentsWithDb(db, {
  sourceNodeId,
  authorityNodeId = null,
  now = new Date().toISOString(),
} = {}) {
  ensurePromptNumberAssignmentSchema(db);
  const sourceKey = requiredText(sourceNodeId, 'sourceNodeId');
  const authorityKey = authorityNodeId == null
    ? null
    : requiredText(authorityNodeId, 'authorityNodeId');
  const tableExists = !!db.prepare(`
    SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'prompts'
  `).get();
  const pending = db.prepare(`
    SELECT * FROM prompt_number_assignments
     WHERE (source_node_id = ?${authorityKey ? ' OR authority_node_id = ?' : ''})
       AND queue_row_id IS NULL
       AND state IN ('assigned', 'provisional')
       AND (bound_commit_hash IS NULL OR trim(bound_commit_hash) = '')
     ORDER BY created_at, assignment_id
  `).all(...(authorityKey ? [sourceKey, authorityKey] : [sourceKey]));
  let attached = 0;
  let orphaned = 0;
  const orphanedAssignments = [];
  for (const raw of pending) {
    let matchingRow = null;
    if (tableExists) {
      const candidates = db.prepare(`
        SELECT id, metadata FROM prompts
         WHERE project = ? AND lower(prompt_number) = lower(?)
      `).all(raw.project, String(raw.canonical_number ?? raw.assigned_number));
      matchingRow = candidates.find(row => {
        try {
          return JSON.parse(row.metadata || '{}')?.promptNumberAssignmentId === raw.assignment_id;
        } catch {
          return false;
        }
      }) || null;
    }
    if (matchingRow) {
      bindPromptNumberAssignmentWithDb(db, raw.assignment_id, matchingRow.id);
      attached += 1;
      continue;
    }
    const marked = markPromptNumberAssignmentOrphanedWithDb(db, {
      assignmentId: raw.assignment_id,
      reason: 'startup recovery found no queue row carrying this assignment id',
      now,
    });
    if (marked?.state === 'orphaned') {
      orphaned += 1;
      orphanedAssignments.push({
        assignmentId: marked.assignmentId,
        project: marked.project,
        number: marked.canonicalNumber ?? marked.number,
      });
    }
  }
  return { attached, orphaned, orphanedAssignments };
}

export function markPromptNumberAssignmentReconciledWithDb(db, {
  assignmentId,
  canonicalNumber,
  now = new Date().toISOString(),
} = {}) {
  ensurePromptNumberAssignmentSchema(db);
  const id = requiredText(assignmentId, 'assignmentId');
  const canonical = positiveInteger(canonicalNumber);
  if (!canonical) throw new Error('canonicalNumber must be a positive integer');
  // Reconciliation records the authority's already-issued canonical result; it
  // is not a fresh issuance. Contiguous shifts and swaps can temporarily make a
  // provisional assigned_number equal another row's canonical_number, so the
  // issuance invariant is enforced before authority issue/record/import, not
  // while replaying that already-authorized mapping on the source node.
  db.prepare(`
    UPDATE prompt_number_assignments
       SET state = 'reconciled', canonical_number = ?, reconciled_at = ?
     WHERE assignment_id = ? AND state IN ('provisional', 'reconciled')
  `).run(canonical, now, id);
  return assignmentRow(db.prepare(`SELECT * FROM prompt_number_assignments WHERE assignment_id = ?`).get(id));
}

export function exportPromptNumberAssignmentLedgerWithDb(db, { authorityNodeId } = {}) {
  ensurePromptNumberAssignmentSchema(db);
  const authorityKey = requiredText(authorityNodeId, 'authorityNodeId');
  return {
    version: 1,
    authorityNodeId: authorityKey,
    counters: db.prepare(`
      SELECT project, next_number, updated_at
        FROM prompt_number_assignment_counters ORDER BY project
    `).all(),
    assignments: db.prepare(`
      SELECT assignment_id, project, assigned_number, canonical_number,
             authority_node_id, source_node_id, request_key, state,
             queue_row_id, created_at, reconciled_at, orphaned_at, orphan_reason,
             source_account_id, owner_account_id
        FROM prompt_number_assignments
       WHERE authority_node_id = ? AND state IN ('assigned', 'orphaned')
       ORDER BY project, canonical_number, assignment_id
    `).all(authorityKey),
  };
}

export function importPromptNumberAssignmentLedgerWithDb(db, ledger, {
  expectedAuthorityNodeId = null,
  suppressedNumberRangesByProject = {},
  now = new Date().toISOString(),
} = {}) {
  ensurePromptNumberAssignmentSchema(db);
  const sourceAuthority = requiredText(ledger?.authorityNodeId, 'ledger.authorityNodeId');
  if (expectedAuthorityNodeId
    && sourceAuthority !== requiredText(expectedAuthorityNodeId, 'expectedAuthorityNodeId')) {
    throw new Error('Prompt-number assignment ledger came from the wrong primary.');
  }
  const assignments = Array.isArray(ledger?.assignments) ? ledger.assignments : [];
  const counters = Array.isArray(ledger?.counters) ? ledger.counters : [];
  const transaction = db.transaction(() => {
    let importedAssignments = 0;
    for (const raw of assignments) {
      const assignmentId = requiredText(raw?.assignment_id ?? raw?.assignmentId, 'assignment.assignmentId');
      const project = requiredText(raw?.project, 'assignment.project');
      const authorityNodeId = requiredText(raw?.authority_node_id ?? raw?.authorityNodeId, 'assignment.authorityNodeId');
      if (authorityNodeId !== sourceAuthority) throw new Error('Assignment ledger contains another primary.');
      const sourceNodeId = requiredText(raw?.source_node_id ?? raw?.sourceNodeId, 'assignment.sourceNodeId');
      const requestKey = requiredText(raw?.request_key ?? raw?.requestKey, 'assignment.requestKey');
      const number = positiveInteger(raw?.canonical_number ?? raw?.canonicalNumber ?? raw?.assigned_number ?? raw?.number);
      if (!number) throw new Error(`Assignment ${assignmentId} has no canonical number.`);
      const state = String(raw?.state || '').trim().toLowerCase() === 'orphaned' ? 'orphaned' : 'assigned';
      if (state !== 'orphaned') {
        assertLivePromptNumberAssignmentAvailableWithDb(db, {
          project,
          number,
          excludeAssignmentId: assignmentId,
          requestingOwner: {
            assignmentId,
            sourceNodeId,
            authorityNodeId,
            queueRowId: positiveInteger(raw?.queue_row_id ?? raw?.queueRowId),
          },
          operation: 'import prompt-number assignment ledger row',
        });
      }
      const result = db.prepare(`
        INSERT OR IGNORE INTO prompt_number_assignments
          (assignment_id, project, assigned_number, canonical_number, authority_node_id,
           source_node_id, request_key, state, queue_row_id, created_at, reconciled_at,
           orphaned_at, orphan_reason, source_account_id, owner_account_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        assignmentId, project, number, number, authorityNodeId, sourceNodeId, requestKey,
        state,
        raw?.queue_row_id ?? raw?.queueRowId ?? null,
        raw?.created_at ?? raw?.createdAt ?? now,
        raw?.reconciled_at ?? raw?.reconciledAt ?? null,
        raw?.orphaned_at ?? raw?.orphanedAt ?? null,
        raw?.orphan_reason ?? raw?.orphanReason ?? null,
        raw?.source_account_id ?? raw?.sourceAccountId ?? null,
        raw?.owner_account_id ?? raw?.ownerAccountId ?? null,
      );
      importedAssignments += result.changes;
    }
    for (const raw of counters) {
      const project = requiredText(raw?.project, 'counter.project');
      const nextNumber = positiveInteger(raw?.next_number ?? raw?.nextNumber);
      if (!nextNumber) throw new Error(`Counter for '${project}' is invalid.`);
      const ranges = normalizePromptNumberSuppressedRanges(suppressedNumberRangesByProject?.[project]);
      const highWater = promptNumberAssignmentHighWaterWithDb(db, project, ranges);
      const current = db.prepare(`
        SELECT next_number FROM prompt_number_assignment_counters WHERE project = ?
      `).get(project);
      const persistedNextNumber = Math.max(
        effectiveCounterNext(db, project, current?.next_number, highWater, ranges),
        effectiveCounterNext(db, project, nextNumber, highWater, ranges),
        positiveInteger(Number(highWater) + 1, 1),
      );
      db.prepare(`
        INSERT INTO prompt_number_assignment_counters (project, next_number, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(project) DO UPDATE SET
          next_number = excluded.next_number,
          updated_at = excluded.updated_at
      `).run(project, persistedNextNumber, raw?.updated_at ?? raw?.updatedAt ?? now);
    }
    return importedAssignments;
  });
  return { importedAssignments: transaction.immediate(), sourceAuthorityNodeId: sourceAuthority };
}
