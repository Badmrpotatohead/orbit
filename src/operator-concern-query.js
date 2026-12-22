export const PROJECT_OPERATOR_CONCERN_WINDOW_LIMIT = 100;

const firstWindowStatements = new WeakMap();
const olderWindowStatements = new WeakMap();

export const PROJECT_OPERATOR_CONCERN_FIRST_WINDOW_SQL = `
  SELECT id,
         CASE
           WHEN project = ?
            AND metadata LIKE '%"operatorMessages":%'
            AND metadata LIKE ? ESCAPE '\\'
           THEN 1 ELSE 0
         END AS eligible
    FROM prompts
   ORDER BY id DESC
   LIMIT ?
`;

export const PROJECT_OPERATOR_CONCERN_OLDER_WINDOW_SQL = `
  SELECT id,
         CASE
           WHEN project = ?
            AND metadata LIKE '%"operatorMessages":%'
            AND metadata LIKE ? ESCAPE '\\'
           THEN 1 ELSE 0
         END AS eligible
    FROM prompts
   WHERE id < ?
   ORDER BY id DESC
   LIMIT ?
`;

function escapeLikePattern(value) {
  return String(value).replace(/[\\%_]/g, character => `\\${character}`);
}

function cachedStatement(db, cache, sql) {
  let statement = cache.get(db);
  if (!statement) {
    statement = db.prepare(sql);
    cache.set(db, statement);
  }
  return statement;
}

export function scanProjectOperatorConcernRowIds(db, {
  project,
  kind,
  beforeId = null,
  limit = PROJECT_OPERATOR_CONCERN_WINDOW_LIMIT,
} = {}) {
  const projectSlug = String(project || '').trim();
  const concernKind = String(kind || '').trim();
  if (!projectSlug || !concernKind) {
    return { rowIds: [], nextBeforeId: null, scanned: 0, exhausted: true };
  }

  const boundedLimit = Math.min(250, Math.max(1, Math.floor(Number(limit) || PROJECT_OPERATOR_CONCERN_WINDOW_LIMIT)));
  const cursor = Number.isSafeInteger(Number(beforeId)) && Number(beforeId) > 0
    ? Math.floor(Number(beforeId))
    : null;
  const keyPattern = `%${escapeLikePattern(JSON.stringify(concernKind))}:%`;
  const rows = cursor == null
    ? cachedStatement(db, firstWindowStatements, PROJECT_OPERATOR_CONCERN_FIRST_WINDOW_SQL)
      .all(projectSlug, keyPattern, boundedLimit)
    : cachedStatement(db, olderWindowStatements, PROJECT_OPERATOR_CONCERN_OLDER_WINDOW_SQL)
      .all(projectSlug, keyPattern, cursor, boundedLimit);
  const exhausted = rows.length < boundedLimit;
  return {
    rowIds: rows.filter(row => row.eligible === 1).map(row => Number(row.id)),
    nextBeforeId: exhausted ? null : Number(rows[rows.length - 1].id),
    scanned: rows.length,
    exhausted,
  };
}
