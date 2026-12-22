// Preserve the failed Reach allocator attempts as DB evidence while removing
// their false run/completion presentation. Safe to replay at every startup.
const LEGACY_REACH_COLLISION_IDS = [1180, 1181, 1182, 1183, 1184, 1185, 1186, 1187];

export const ALLOCATION_COLLISION_DIAGNOSTIC = 'Prompt number collision skipped; no agent ran.';

export function repairLegacyReachAllocationCollisions(db) {
  const tables = ['prompts', ...(db.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'prompts_archive'`).get()
    ? ['prompts_archive'] : [])];
  let repaired = 0;
  const tx = db.transaction(() => {
    for (const id of LEGACY_REACH_COLLISION_IDS) {
      const table = tables.find(name => db.prepare(`SELECT 1 FROM ${name} WHERE id = ?`).get(id));
      if (!table) continue;
      const row = db.prepare(`SELECT id, project, status, metadata, started_at, run_commit_hash
        FROM ${table} WHERE id = ?`).get(id);
      if (!row || row.project !== 'studioanchor-reach' || row.status !== 'superseded'
        || row.started_at || row.run_commit_hash) continue;
      let metadata;
      try { metadata = JSON.parse(row.metadata || '{}'); } catch { continue; }
      if (metadata?.collisionDisposition !== 'skipped_after_post_allocation_check') continue;
      if (metadata.allocationCollisionArtifact === true) continue;
      db.prepare(`UPDATE ${table} SET metadata = ?, error = ? WHERE id = ?`).run(JSON.stringify({ ...metadata, allocationCollisionArtifact: true }),
        ALLOCATION_COLLISION_DIAGNOSTIC, id);
      repaired += 1;
    }
  });
  tx.immediate();
  return { repaired, retained: LEGACY_REACH_COLLISION_IDS.length };
}

// The identity-specific collision ledger reseats q1188 to #597 first. Align
// the assignment and registration mirrors without changing the shipped commit
// or the original assigned_number=595 audit fact.
export function alignReachDuplicateAssignment(db) {
  const table = ['prompts', 'prompts_archive'].find(name =>
    db.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?`).get(name)
    && db.prepare(`SELECT 1 FROM ${name} WHERE id = 1188`).get());
  if (!table) return { aligned: false };
  const row = db.prepare(`SELECT id, project, prompt_number, metadata, commit_verified_hash,
    reported_commit_hash, integrated_commit_hash, run_commit_hash FROM ${table} WHERE id = 1188`).get();
  if (!row || row.project !== 'studioanchor-reach' || row.prompt_number !== '597') return { aligned: false };
  const hashes = [row.commit_verified_hash, row.reported_commit_hash,
    row.integrated_commit_hash, row.run_commit_hash].filter(Boolean).map(String);
  let metadata;
  try { metadata = JSON.parse(row.metadata || '{}'); } catch { metadata = {}; }
  const identityRecorded = metadata?.promptNumberCollision?.ledgerKey === '595:reach-q1188';
  if (!identityRecorded && !hashes.some(hash => '361d0b45f11bed5b11eddc3f9637c1f7ef8058aa'.startsWith(hash.toLowerCase()))) {
    return { aligned: false };
  }
  const hasTable = name => !!db.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?`).get(name);
  const tx = db.transaction(() => {
    if (hasTable('prompt_number_assignments')) {
      const assignment = db.prepare(`SELECT assignment_id, canonical_number FROM prompt_number_assignments
        WHERE project = 'studioanchor-reach' AND queue_row_id = 1188 LIMIT 1`).get();
      if (assignment && Number(assignment.canonical_number) === 595) {
        const occupied = db.prepare(`SELECT 1 FROM prompt_number_assignments
          WHERE project = 'studioanchor-reach' AND canonical_number = 597 AND assignment_id != ? LIMIT 1`).get(assignment.assignment_id);
        if (occupied) throw new Error('Reach #597 is held by another assignment; q1188 correction requires review');
        db.prepare(`UPDATE prompt_number_assignments SET canonical_number = 597, number_label = '597',
          state = 'reconciled' WHERE assignment_id = ?`).run(assignment.assignment_id);
      }
    }
    if (hasTable('completion_registrations')) {
      db.prepare(`UPDATE completion_registrations SET prompt_label = '597',
        requested_prompt_label = COALESCE(requested_prompt_label, '595')
        WHERE project = 'studioanchor-reach' AND queue_row_id = 1188 AND prompt_label = '595'`).run();
    }
    if (hasTable('prompt_number_assignment_counters')) {
      db.prepare(`INSERT INTO prompt_number_assignment_counters (project, next_number, updated_at, reseat_active)
        VALUES ('studioanchor-reach', 598, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 0)
        ON CONFLICT(project) DO UPDATE SET next_number = max(next_number, 598),
          updated_at = excluded.updated_at`).run();
    }
  });
  tx.immediate();
  return { aligned: true, originalNumber: '595', canonicalNumber: '597' };
}
