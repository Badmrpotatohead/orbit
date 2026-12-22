// A text candidate filter still admits verification objects stored as JSON
// strings and safely ignores malformed metadata. The projection validates it.
export const FLOW_TEST_EVIDENCE_CANDIDATE = "instr(lower(metadata), 'worktreeintegrationverification') > 0";
export const FLOW_TEST_EVIDENCE_TABLES = ['prompts', 'prompts_archive'];

// Round-tripping values can be searched by UTC instant or local wall time.
// Other legacy values keep the historical JS comparison, including invalid dates.
const observed = "COALESCE(NULLIF(completed_at, ''), updated_at)";
const date = '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]';
const time = '[0-9][0-9]:[0-9][0-9]:[0-9][0-9]';
const millis = '.[0-9][0-9][0-9]';
const canonical = `replace(substr(${observed}, 1, 19), ' ', 'T')
  || CASE WHEN substr(${observed}, 20, 1) = '.' THEN substr(${observed}, 20, 4) ELSE '.000' END || 'Z'`;
export const FLOW_TEST_EVIDENCE_RANK = `CASE
  WHEN (${observed} GLOB '${date}T${time}${millis}Z' OR ${observed} GLOB '${date}T${time}Z'
    OR (substr(${observed}, 1, 4) >= '0100'
      AND (${observed} GLOB '${date}[ T]${time}${millis}' OR ${observed} GLOB '${date}[ T]${time}')))
    AND ${canonical} = strftime('%Y-%m-%dT%H:%M:%fZ', julianday(${observed}))
  THEN CASE WHEN substr(${observed}, -1) = 'Z' THEN 'U' ELSE 'L' END || ${canonical}
  END`;

export function ensureFlowTestEvidenceIndexes(db) {
  for (const table of FLOW_TEST_EVIDENCE_TABLES) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_flow_test_evidence
      ON ${table}(project, ${FLOW_TEST_EVIDENCE_RANK} DESC, id DESC)
      WHERE ${FLOW_TEST_EVIDENCE_CANDIDATE}`);
  }
}
