export const OWNERSHIP_GRANT_FIELDS = Object.freeze([
  'queueRowId',
  'project',
  'runToken',
  'intentToken',
  'launchAttemptId',
  'sessionId',
  'runnerType',
  'pid',
  'processStartIdentity',
  'serverInstanceId',
  'leaseDeadline',
  'maxAttemptDeadline',
]);

const DATABASE_FIELDS = Object.freeze({
  queueRowId: 'queue_row_id',
  runToken: 'run_token',
  intentToken: 'intent_token',
  launchAttemptId: 'launch_attempt_id',
  sessionId: 'session_id',
  runnerType: 'runner_type',
  processStartIdentity: 'process_start_identity',
  serverInstanceId: 'server_instance_id',
  leaseDeadline: 'lease_deadline',
  maxAttemptDeadline: 'max_attempt_deadline',
});

function fieldValue(tuple, field) {
  const databaseField = DATABASE_FIELDS[field];
  const raw = Object.prototype.hasOwnProperty.call(tuple, field)
    ? tuple[field]
    : databaseField
      ? tuple[databaseField]
      : tuple[field];
  return field === 'queueRowId' || field === 'pid'
    ? Number(raw)
    : String(raw || '');
}

/**
 * Compare the complete durable ownership grant.
 *
 * A grant frozen when registration succeeds on live-handle proof has no OS
 * start identity. The DB row can acquire that identity later via the lazy
 * stamp, so the field is comparable only when both sides carry a value. Every
 * other field remains an exact fence, and two different non-empty identities
 * remain a mismatch.
 */
export function ownershipTupleMismatches(actual, expected) {
  if (!actual || !expected) return [...OWNERSHIP_GRANT_FIELDS];
  const mismatches = [];
  for (const field of OWNERSHIP_GRANT_FIELDS) {
    const actualValue = fieldValue(actual, field);
    const expectedValue = fieldValue(expected, field);
    if (field === 'processStartIdentity' && (!actualValue || !expectedValue)) continue;
    if (actualValue !== expectedValue) mismatches.push(field);
  }
  return mismatches;
}

export function ownershipTuplesMatch(actual, expected) {
  return Boolean(actual && expected) && ownershipTupleMismatches(actual, expected).length === 0;
}

// Bearer tokens are fences, not diagnostics. A mismatch report names the field
// without ever printing the secret that differed.
const REDACTED_GRANT_FIELDS = new Set(['runToken', 'intentToken']);

/**
 * Build the exact 12-field ownership grant tuple, or null when the tuple is
 * incomplete. This is the ONLY shape the broker, the durable row, and the
 * termination request ever compare, so every producer must mint it here rather
 * than assembling its own object literal.
 */
export function canonicalOwnershipGrant(source) {
  if (!source || typeof source !== 'object') return null;
  const grant = {};
  for (const field of OWNERSHIP_GRANT_FIELDS) grant[field] = fieldValue(source, field);
  const complete = OWNERSHIP_GRANT_FIELDS.every(field => {
    if (field === 'queueRowId' || field === 'pid') {
      return Number.isSafeInteger(grant[field]) && grant[field] > 0;
    }
    // processStartIdentity is legitimately empty until the lazy stamp lands.
    return field === 'processStartIdentity' || grant[field].length > 0;
  });
  return complete ? Object.freeze(grant) : null;
}

/** Read the proof registration accepted, without inventing an OS identity. */
export function registeredOwnershipProcessProof(owner) {
  const grant = canonicalOwnershipGrant(owner);
  if (!grant || !['registered', 'verified', 'released'].includes(owner?.ownership_state)) return null;
  let evidence;
  try { evidence = JSON.parse(owner.registration_evidence_json || 'null'); } catch { return null; }
  if (evidence?.intentToken !== grant.intentToken) return null;
  for (const field of ['project', 'sessionId', 'launchAttemptId']) {
    if (evidence[field] != null && String(evidence[field]) !== grant[field]) return null;
  }
  const handleProof = evidence.processHandleProof === true
    && evidence.processProofEvidence === 'live-child-handle';
  if (!grant.processStartIdentity && !handleProof) return null;
  return Object.freeze({ grant, handleRegistrationToken: handleProof ? grant.runToken : null });
}

/**
 * Turn a tuple disagreement into something an operator can act on: which fields
 * differ, and what each side actually holds.
 */
export function describeOwnershipTupleMismatch(actual, expected) {
  const fields = ownershipTupleMismatches(actual, expected);
  if (!fields.length) return null;
  const detail = fields.map(field => (REDACTED_GRANT_FIELDS.has(field)
    ? `${field}=<redacted-token-mismatch>`
    : `${field}: observed=${JSON.stringify(fieldValue(actual || {}, field))} expected=${JSON.stringify(fieldValue(expected || {}, field))}`))
    .join('; ');
  return { fields, detail };
}
