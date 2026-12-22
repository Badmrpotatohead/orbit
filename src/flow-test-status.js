// Read-side projection for the configured integration flow test (#8646).
// The integration authority writes its evidence into prompt metadata. This
// module only reads that evidence; it deliberately owns no timer, table, or
// background lifecycle.
import { FLOW_TEST_EVIDENCE_CANDIDATE, FLOW_TEST_EVIDENCE_RANK, FLOW_TEST_EVIDENCE_TABLES } from './flow-test-evidence-storage.js';
import { getRetainedQueueReadSource } from './queue-history.js';

function objectValue(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function configuredVerify(projectConfig) {
  const verify = projectConfig?.settings?.worktree?.verify;
  return verify && typeof verify.command === 'string' && verify.command.trim()
    ? { command: verify.command.trim(), args: Array.isArray(verify.args) ? verify.args.map(String) : [] }
    : null;
}

function commandText(command, args = []) {
  return [command, ...args].filter((part) => part !== undefined && part !== null).map((part) => {
    const value = String(part);
    return /\s|["']/.test(value) ? JSON.stringify(value) : value;
  }).join(' ');
}

function evidenceFromRow(row) {
  const metadata = objectValue(row?.metadata);
  const run = objectValue(metadata?.worktreeIntegrationVerification);
  if (!run || typeof run.command !== 'string' || !run.command.trim()) return null;
  const args = Array.isArray(run.args) ? run.args.map(String) : [];
  const numericStatus = Number(run.status);
  const passed = !run.error && Number.isFinite(numericStatus) && numericStatus === 0;
  return {
    state: passed ? 'pass' : 'fail',
    command: commandText(run.command.trim(), args),
    argv: [run.command.trim(), ...args],
    observedAt: row.completed_at || row.updated_at || null,
    exitStatus: Number.isFinite(numericStatus) ? numericStatus : null,
    error: typeof run.error === 'string' && run.error.trim() ? run.error.trim() : null,
    queueRowId: Number.isFinite(Number(row.id)) ? Number(row.id) : null,
  };
}

function rowTime(row) {
  const parsed = Date.parse(row?.completed_at || row?.updated_at || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function latestEvidence(rows, compareStoredTime) {
  let latest = null;
  let latestRow = null;
  for (const row of rows) {
    const evidence = evidenceFromRow(row);
    if (!evidence) continue;
    // Tied date/ID values used to retain the SQL order across partitions.
    const order = latestRow && (rowTime(row) - rowTime(latestRow)
      || Number(row.id || 0) - Number(latestRow.id || 0)
      || compareStoredTime?.(row, latestRow));
    if (!latest || order > 0) {
      latest = evidence;
      latestRow = row;
    }
  }
  return latest;
}

function statusFromEvidence(configured, rows, compareStoredTime) {
  if (!configured) {
    return { state: 'not_configured', command: null, argv: [], observedAt: null, exitStatus: null, error: null, queueRowId: null };
  }
  return latestEvidence(rows, compareStoredTime) || {
    state: 'unknown',
    command: commandText(configured.command, configured.args),
    argv: [configured.command, ...configured.args],
    observedAt: null,
    exitStatus: null,
    error: null,
    queueRowId: null,
  };
}

export function projectFlowTestStatus(projectConfig, rows = []) {
  return statusFromEvidence(configuredVerify(projectConfig), rows);
}

function* evidenceRows(statements, project) {
  // A time-zone offset is less than a day in either direction. A local clock
  // can run backward at a gap, so use the upper bound before stopping the seek.
  const maxOffsetMs = 24 * 60 * 60 * 1000;
  for (const { standard, local, legacy } of statements) {
    for (const row of standard.iterate(project)) {
      if (!evidenceFromRow(row)) continue;
      yield row;
      break;
    }
    let bestLocalTime = -Infinity;
    for (const row of local.iterate(project)) {
      if (Date.parse(row.evidence_rank.slice(1)) + maxOffsetMs < bestLocalTime) break;
      if (!evidenceFromRow(row)) continue;
      bestLocalTime = Math.max(bestLocalTime, rowTime(row));
      yield row;
    }
    yield* legacy.iterate(project);
  }
}

function compareStoredEvidenceTime(row, latestRow) {
  const left = row.completed_at ?? row.updated_at;
  const right = latestRow.completed_at ?? latestRow.updated_at;
  if (left === right) return 0;
  if (left == null) return -1;
  if (right == null) return 1;
  return left > right ? 1 : -1;
}

function evidenceSources(db) {
  const retained = getRetainedQueueReadSource(db, 'prompts_archive');
  const sources = FLOW_TEST_EVIDENCE_TABLES
    .filter((table) => db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?").get(table))
    .map((table) => ({ table: `main.${table}`, shadow: '' }));
  if (!retained) return sources;
  // The retained view's UNION needs a temporary sort for an expression order.
  // Read the physical partitions separately and retain its primary-key shadow.
  const required = ['id', 'project', 'metadata', 'completed_at', 'updated_at'];
  if (retained.keys.length !== 1 || retained.keys[0] !== 'id' || !required.every(column => retained.columns.includes(column))) {
    return sources.map(source => source.table === 'main.prompts_archive'
      ? { ...source, table: 'prompts_archive' } : source);
  }
  sources.push({
    table: 'queue_history.prompts_archive',
    shadow: ' AND NOT EXISTS (SELECT 1 FROM main.prompts_archive hot WHERE hot.id IS evidence.id)',
  });
  return sources;
}

export function projectFlowTestStatusMap(db, projects = {}) {
  const configured = Object.entries(projects || {}).map(([slug, project]) => [slug, configuredVerify(project)]);
  const statements = configured.some(([, verify]) => verify) ? evidenceSources(db)
    .map(({ table, shadow }) => {
      const source = `SELECT id, metadata, completed_at, updated_at, ${FLOW_TEST_EVIDENCE_RANK} AS evidence_rank FROM ${table} evidence
        WHERE project = ? AND ${FLOW_TEST_EVIDENCE_CANDIDATE} AND ${FLOW_TEST_EVIDENCE_RANK}`;
      return {
        standard: db.prepare(`${source} >= 'U'${shadow} ORDER BY evidence_rank DESC, id DESC`),
        local: db.prepare(`${source} >= 'L' AND ${FLOW_TEST_EVIDENCE_RANK} < 'U'${shadow}
          ORDER BY evidence_rank DESC, id DESC`),
        legacy: db.prepare(`${source} IS NULL${shadow}`),
      };
    }) : [];
  return new Map(configured.map(([slug, verify]) => [
    slug, statusFromEvidence(verify, evidenceRows(statements, slug), compareStoredEvidenceTime),
  ]));
}
