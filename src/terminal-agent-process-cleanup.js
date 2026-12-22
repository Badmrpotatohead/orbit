import { isQueueTerminalStatus } from './queue-terminal-status.js';
import { ownershipTuplesMatch } from './ownership-grant-comparator.js';

const ownerFields = ['id', 'project', 'status', 'launch_attempt_id', 'owner_pid', 'owner_session_id', 'state_entered_at'];
const processFields = ['id', 'queue_row_id', 'session_id', 'project', 'runner', 'pid', 'started_at_ms', 'os_start_identity', 'exited_at', 'reaped_at'];
const sameFields = (a, b, fields) => a && b
  ? fields.every(field => (a[field] ?? null) === (b[field] ?? null)) : a === b;
const cleanupOwner = row => !row || (row.status !== 'needs_input' && isQueueTerminalStatus(row.status));

// Read-only discovery in the existing scan worker. No termination or queue
// mutation authority belongs here. Null rowIds is startup/bulk-deletion replay.
export function readTerminalAgentProcessCandidates(db, rowIds = null) {
  const ids = rowIds == null ? null : [...new Set(rowIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
  if (ids?.length === 0) return [];
  const mappings = db.prepare(`SELECT * FROM agent_cli_processes
    WHERE reaped_at IS NULL AND exited_at IS NULL
    ${ids ? `AND queue_row_id IN (${ids.map(() => '?').join(',')})` : ''}`).all(...(ids || []));
  const readOwner = db.prepare(`SELECT ${ownerFields.join(',')} FROM prompts WHERE id = ?`);
  const readOwnership = db.prepare('SELECT * FROM runner_process_ownership WHERE queue_row_id = ?');
  return mappings.flatMap(processRow => {
    const owner = readOwner.get(processRow.queue_row_id) || null;
    return cleanupOwner(owner) ? [{ processRow, owner,
      ownership: readOwnership.get(processRow.queue_row_id) || null }] : [];
  });
}

// Point reads only on the server, immediately before existing authority acts.
// Adoption, answer/resume, PID replacement and ownership release invalidate a
// scan. The same predicate fences signals after asynchronous OS verification.
export function revalidateTerminalAgentProcessCandidate(db, candidate, hasLiveOwner = () => false, { afterTermination = false } = {}) {
  const { processRow, owner, ownership } = candidate;
  const currentProcess = db.prepare('SELECT * FROM agent_cli_processes WHERE id = ?').get(processRow.id) || null;
  if (!sameFields(currentProcess, processRow, processFields) || currentProcess?.reaped_at || currentProcess?.exited_at) return false;
  const currentOwner = db.prepare(`SELECT ${ownerFields.join(',')} FROM prompts WHERE id = ?`).get(processRow.queue_row_id) || null;
  if (!cleanupOwner(currentOwner) || !sameFields(currentOwner, owner, ownerFields) || hasLiveOwner(processRow.pid)) return false;
  const currentOwnership = db.prepare('SELECT * FROM runner_process_ownership WHERE queue_row_id = ?').get(processRow.queue_row_id) || null;
  return ownership && currentOwnership
    ? ownershipTuplesMatch(currentOwnership, ownership) && (afterTermination
      || currentOwnership.ownership_state === ownership.ownership_state
      || ['registered', 'verified'].includes(ownership.ownership_state) && ['registered', 'verified'].includes(currentOwnership.ownership_state))
    : currentOwnership === ownership;
}

export async function consumeTerminalAgentProcessCandidates(db, candidates, { terminate, hasLiveOwner } = {}) {
  for (const candidate of candidates) {
    const revalidate = options => revalidateTerminalAgentProcessCandidate(db, candidate, hasLiveOwner, options);
    if (!revalidate()) continue;
    await terminate(candidate.processRow, {
      reason: candidate.owner ? `terminal-owner-${candidate.owner.status}` : 'missing-owner',
      revalidate,
    });
  }
}
