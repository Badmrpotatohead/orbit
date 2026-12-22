// Read-only prompt-number ledger projection for the pre-push gate.
//
// A read-only verification audit (#7961) is forbidden to open the live queue
// database, even read-only for the gate's SQLite backup.  Before this module
// such an audit had no sanctioned way to prove its prompt number: pointing
// ORBIT_CONFIG_DIR at an empty scratch directory made the gate refuse with
// "queue ledger is unavailable".
//
// A projection is a small JSON export of exactly the ledger evidence the push
// gate consults for a set of prompt-number bases: every prompt_number_assignments
// row whose allocation or label sits on one of those bases, and the queue rows
// those assignments point at.  It is produced only by the gate's own read path
// (copyLedgerForReadOnlyGate -> buildPromptNumberLedgerProjectionWithDb), run by
// whoever already may read the queue ledger, and consumed by the same
// validatePromptNumberPush policy.  It never writes or fabricates assignments:
// a number the projection does not cover, a stale or tampered projection, or a
// queue-row reference without its row all refuse the push.
import { createHash } from 'node:crypto';

export const PROMPT_NUMBER_LEDGER_PROJECTION_KIND = 'orbit-prompt-number-ledger-projection';
export const PROMPT_NUMBER_LEDGER_PROJECTION_VERSION = 1;
export const PROMPT_NUMBER_LEDGER_PROJECTION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FUTURE_SKEW_MS = 5 * 60 * 1000;

/** The integer base of a prompt label: '7961' for '7961', '#7961a' and '7961B'. */
export function promptNumberBaseOf(label) {
  return String(label ?? '').trim().toLowerCase().replace(/^#/, '').match(/^(\d+)[a-z]*$/)?.[1] || null;
}

function normalizedBases(numbers) {
  const bases = new Set();
  for (const value of numbers || []) {
    const base = promptNumberBaseOf(value);
    if (base) bases.add(String(Number(base)));
  }
  return [...bases].sort((left, right) => Number(left) - Number(right));
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function jsonSafe(value) {
  if (typeof value === 'bigint') return Number(value);
  if (Buffer.isBuffer(value)) return value.toString('base64');
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonSafe(item)]));
  }
  return value;
}

export function promptNumberLedgerProjectionDigest({ numbers, assignments, promptRows, absentQueueRowIds }) {
  return createHash('sha256')
    .update(stableJson({ numbers, assignments, promptRows, absentQueueRowIds }))
    .digest('hex');
}

function queueRowIdOf(assignment) {
  const value = assignment?.queue_row_id ?? assignment?.queueRowId;
  return value === null || value === undefined || value === '' ? null : Number(value);
}

function selectScopedAssignments(db, base) {
  const params = [Number(base), Number(base)];
  try {
    return db.prepare(`
      SELECT * FROM prompt_number_assignments
       WHERE assigned_number = ? OR canonical_number = ?
          OR ltrim(lower(number_label), '#') = ?
          OR ltrim(lower(number_label), '#') GLOB ?
    `).all(...params, base, `${base}[a-z]*`);
  } catch (error) {
    // Ledgers that predate number_label carry only integer allocations.
    if (!/no such column: number_label/i.test(String(error?.message || ''))) throw error;
    return db.prepare(`
      SELECT * FROM prompt_number_assignments WHERE assigned_number = ? OR canonical_number = ?
    `).all(...params);
  }
}

// Same row shape the gate reads from a full ledger copy (#7926d coordinator
// subtask identity included when the schema has it).
function selectPromptRowsById(db, ids) {
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  try {
    return db.prepare(`
      SELECT p.id, p.prompt_number, p.status, p.metadata, p.coordinator_id, s.id AS subtask_id
        FROM prompts p
        LEFT JOIN subtasks s ON s.queue_entry_id = p.id
       WHERE p.id IN (${placeholders})
    `).all(...ids);
  } catch {
    return db.prepare(`SELECT id, prompt_number, status, metadata FROM prompts WHERE id IN (${placeholders})`).all(...ids);
  }
}

/**
 * Build a projection from an already-opened ledger copy.  Callers must pass the
 * disposable copy made by copyLedgerForReadOnlyGate, never the live database.
 */
export function buildPromptNumberLedgerProjectionWithDb(db, { numbers = [], now = new Date(), source = 'prompt-number-pre-push-gate' } = {}) {
  const scope = normalizedBases(numbers);
  if (!scope.length) throw new Error('A ledger projection needs at least one prompt number (--numbers 7961,7962).');
  const has = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='prompt_number_assignments'").get();
  if (!has) throw new Error('prompt-number ledger schema is unavailable.');
  const byId = new Map();
  for (const base of scope) {
    for (const row of selectScopedAssignments(db, base)) byId.set(String(row.assignment_id), jsonSafe(row));
  }
  const assignments = [...byId.values()].sort((left, right) => String(left.assignment_id).localeCompare(String(right.assignment_id)));
  const referenced = [...new Set(assignments.map(queueRowIdOf).filter(id => id !== null))].sort((a, b) => a - b);
  const promptRows = selectPromptRowsById(db, referenced).map(jsonSafe).sort((left, right) => Number(left.id) - Number(right.id));
  const present = new Set(promptRows.map(row => Number(row.id)));
  const absentQueueRowIds = referenced.filter(id => !present.has(id));
  const body = { numbers: scope, assignments, promptRows, absentQueueRowIds };
  return {
    kind: PROMPT_NUMBER_LEDGER_PROJECTION_KIND,
    version: PROMPT_NUMBER_LEDGER_PROJECTION_VERSION,
    source,
    exportedAt: new Date(now).toISOString(),
    ...body,
    digest: promptNumberLedgerProjectionDigest(body),
  };
}

/**
 * Validate a projection against the bases a push needs.  Returns the ledger
 * evidence only when the projection is complete for every required base.
 */
export function validatePromptNumberLedgerProjection(projection, {
  requiredNumbers = [],
  now = new Date(),
  maxAgeMs = PROMPT_NUMBER_LEDGER_PROJECTION_MAX_AGE_MS,
} = {}) {
  const errors = [];
  if (!projection || typeof projection !== 'object' || Array.isArray(projection)) {
    return { valid: false, errors: ['ledger projection is not a JSON object.'] };
  }
  if (projection.kind !== PROMPT_NUMBER_LEDGER_PROJECTION_KIND) errors.push(`ledger projection kind must be '${PROMPT_NUMBER_LEDGER_PROJECTION_KIND}'.`);
  if (projection.version !== PROMPT_NUMBER_LEDGER_PROJECTION_VERSION) errors.push(`ledger projection version must be ${PROMPT_NUMBER_LEDGER_PROJECTION_VERSION}.`);
  for (const key of ['numbers', 'assignments', 'promptRows', 'absentQueueRowIds']) {
    if (!Array.isArray(projection[key])) errors.push(`ledger projection ${key} must be an array.`);
  }
  if (errors.length) return { valid: false, errors };

  const exportedAt = Date.parse(projection.exportedAt);
  const nowMs = new Date(now).getTime();
  if (!Number.isFinite(exportedAt)) errors.push('ledger projection exportedAt is not a timestamp.');
  else if (exportedAt - nowMs > FUTURE_SKEW_MS) errors.push(`ledger projection exportedAt ${projection.exportedAt} is in the future.`);
  else if (nowMs - exportedAt > maxAgeMs) errors.push(`ledger projection exported at ${projection.exportedAt} is older than ${Math.round(maxAgeMs / 3600000)}h; export a fresh one.`);

  const { numbers, assignments, promptRows, absentQueueRowIds } = projection;
  if (projection.digest !== promptNumberLedgerProjectionDigest({ numbers, assignments, promptRows, absentQueueRowIds })) {
    errors.push('ledger projection digest does not match its contents.');
  }
  const covered = new Set(normalizedBases(numbers));
  const missing = normalizedBases(requiredNumbers).filter(base => !covered.has(base));
  if (missing.length) errors.push(`ledger projection does not cover prompt #${missing.join(', #')}; export one that includes ${missing.length === 1 ? 'it' : 'them'}.`);

  const rowIds = new Set(promptRows.map(row => Number(row?.id)));
  const absent = new Set(absentQueueRowIds.map(Number));
  const unaccounted = [...new Set(assignments.map(queueRowIdOf).filter(id => id !== null && !rowIds.has(id) && !absent.has(id)))];
  if (unaccounted.length) errors.push(`ledger projection omits queue row(s) ${unaccounted.map(id => `q${id}`).join(', ')} referenced by its assignments.`);

  return errors.length ? { valid: false, errors } : { valid: true, errors: [], assignments, promptRows };
}
