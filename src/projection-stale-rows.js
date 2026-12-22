// The completions snapshot is assembled from completion_projection_row_cache alone, and
// the assembler drops any entry cached as null. A row projected while it was still in
// flight is legitimately cached as null — it had no completion yet — but nothing
// re-derives it once it finishes, so it stays filtered out of every later snapshot.
// The failure is silent: the projection is fresh, its head matches, and the row is
// simply absent.
//
// Observed on BLC 2026-07-26. A pass at 02:24:20 cached rows 34-38 while #1022 and
// #1023 were still 'waiting' and #1025 was mid-run. #1022 did not finish until 04:27,
// two hours later. All shipped real commits — #1022 alone was 10 files, +24,528/-29 —
// and none appeared in Completions, while #1030, which happened to be derived after it
// completed, rendered normally. Restarting did not help and the count kept growing:
// 7 stale rows became 11 within an hour.
//
// Two shapes are invisible, and both are caught here:
//   1. A cache entry older than its own row's updated_at — derived before the row's
//      last change, so its verdict predates the outcome.
//   2. A terminal row with no cache entry at all (#1027, #1028, #1029 were never
//      derived even once).
//
// Timestamps need normalizing before comparison: prompts.updated_at is SQLite's
// '2026-07-26 04:31:04.886' while derived_at is ISO '2026-07-26T02:24:20.511Z'.
// Comparing the first 19 characters after swapping the space for a T is stable across
// both, and avoids the millisecond/zone suffix mismatch entirely. Both are UTC.

export const PROJECTION_TERMINAL_STATUSES = Object.freeze(['completed', 'partial', 'failed', 'cancelled']);

/**
 * Rows whose cached derivation is older than the row, or missing entirely.
 * Parameters: [algorithmVersion, project]
 */
export const STALE_PROJECTION_ROWS_SQL = `
  SELECT p.id AS row_id
    FROM prompts p
    LEFT JOIN completion_projection_row_cache rc
      ON rc.project = p.project AND rc.row_id = p.id AND rc.algorithm_version = ?
   WHERE p.project = ?
     AND p.status IN ('completed','partial','failed','cancelled')
     AND (
          rc.row_id IS NULL
       OR substr(replace(p.updated_at,' ','T'),1,19) > substr(rc.derived_at,1,19)
     )
   ORDER BY p.id DESC
   LIMIT 500
`;

/**
 * Run the detection. Returns [] on any error — a snapshot must still be written even if
 * this advisory query fails.
 */
export function findStaleProjectionRows(db, project, algorithmVersion) {
  try {
    return db.prepare(STALE_PROJECTION_ROWS_SQL)
      .all(algorithmVersion, project)
      .map(row => Number(row.row_id))
      .filter(Number.isSafeInteger);
  } catch {
    return [];
  }
}
