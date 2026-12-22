// Sole writer that returns a dependency-pool slot to the available state.
// Callers own their surrounding transaction and supply the ownership fences
// appropriate to the lifecycle transition they are performing.

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

export function releaseDependencyPoolSlotToAvailable(db, options = {}) {
  if (!db?.prepare) throw new TypeError('releaseDependencyPoolSlotToAvailable requires a database');
  const where = [];
  const values = [];
  const addExact = (column, key) => {
    if (!hasOwn(options, key)) return;
    where.push(`${column} IS ?`);
    values.push(options[key] ?? null);
  };

  addExact('slug', 'slug');
  addExact('slot_id', 'slotId');
  addExact('owner_queue_row_id', 'ownerQueueRowId');
  addExact('released_from_queue_row_id', 'releasedFromQueueRowId');
  addExact('owner_run_token', 'ownerRunToken');
  addExact('state', 'state');
  addExact('repair_generation', 'repairGeneration');
  addExact('repair_token', 'repairToken');
  if (Array.isArray(options.states) && options.states.length > 0) {
    where.push(`state IN (${options.states.map(() => '?').join(', ')})`);
    values.push(...options.states);
  }

  const updatedAt = options.now instanceof Date
    ? options.now.toISOString()
    : new Date(options.now ?? Date.now()).toISOString();
  if (where.length === 0) throw new TypeError('pool slot release requires an ownership fence');
  if (!hasOwn(options, 'repairToken')) {
    // A deadline cannot prove that an installer or delete process has exited.
    // Only the owning repair generation can clear its token and publish ready.
    where.push('repair_token IS NULL');
  }
  const changed = db.prepare(`UPDATE worktree_dependency_pool
    SET state = 'available', owner_queue_row_id = NULL, released_from_queue_row_id = NULL,
        owner_run_token = NULL, owner_pid = NULL, owner_process_started_at = NULL,
        last_error = ?, lease_armed_at = NULL, lease_expires_at = NULL,
        lease_state = NULL, repair_token = NULL, repair_owner_pid = NULL,
        repair_started_at = NULL, repair_expires_at = NULL, updated_at = ?
    WHERE ${where.join(' AND ')}`)
    .run(options.lastError ?? null, updatedAt, ...values);
  return Number(changed.changes || 0);
}
