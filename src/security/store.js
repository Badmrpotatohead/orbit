import { createHash, randomUUID } from 'node:crypto';
import { scrubSecurity } from './safety.js';
import { createSecurityAssessmentStore } from './assessments.js';
import { createSecurityNotificationStore } from './notifications.js';
import { createCostWatchPersistence, normalizeCostWatchSettings } from './cost-watch.js';

const RUN_STATES = new Set(['queued', 'running', 'cancel_requested', 'completed', 'partial', 'cancelled', 'failed']);
const TERMINAL_RUN_STATES = new Set(['completed', 'partial', 'cancelled', 'failed']);
const PROJECT_STATES = new Set(['pending', 'running', 'completed', 'partial', 'cancelled', 'failed']);
const FINDING_STATES = new Set(['open', 'regressed', 'verified-resolved', 'marked-resolved']);
const SEVERITIES = new Set(['urgent', 'important', 'smaller']);
const TYPES = new Set(['secret', 'cve', 'code', 'config']);
const SCANNERS = new Set(['secrets', 'vault', 'dependencies', 'sast', 'surfaces', 'config', 'cost']);
// Deep/model review coverage is retained for audit evidence, but it is not a
// substitute for the deterministic scanner that can verify a finding absent.
const ACCEPTED_COVERAGE_SCANNERS = new Set([...SCANNERS, 'deep', 'full']);
// `partial` records a surface where some entries were checked and the rest
// are an explicit gap. It is never treated as full coverage, so surfaceCovered
// below cannot clear an absent finding on a partly analyzable file.
const COVERAGE_STATES = new Set(['scanned', 'gap', 'partial', 'not_applicable']);
const OPEN_STATES = new Set(['open', 'regressed', 'marked-resolved']);
const SCANNER_FOR_TYPE = { secret: 'secrets', cve: 'dependencies', code: 'sast', config: 'config' };

function suppressionEligible(finding = {}) {
  const type = text(finding.type);
  const severity = text(finding.severity);
  const ruleId = text(finding.ruleId || finding.rule_id).toLowerCase();
  return Boolean(type && type !== 'secret' && severity !== 'urgent' && !ruleId.includes('authorization.route'));
}

function iso(now) {
  const value = typeof now === 'function' ? now() : now;
  return value instanceof Date ? value.toISOString() : new Date(value || Date.now()).toISOString();
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
}

function json(value) { return JSON.stringify(stable(value)); }
function parse(value, fallback) { try { return value == null ? fallback : JSON.parse(value); } catch { return fallback; } }
function hash(value) { return createHash('sha256').update(typeof value === 'string' ? value : json(value)).digest('hex'); }
function text(value, fallback = '') { return String(value == null ? fallback : value).trim(); }
function pathKey(value) {
  const normalized = text(value).replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+/g, '/').replace(/^\.\/$/, '').replace(/\/$/, '');
  return normalized === '.' ? '' : normalized;
}
function shortError(error) { return text(error?.message || error, 'Unknown error').slice(0, 500); }

function scopeValue(scope = {}) {
  return {
    projectIds: [...new Set((scope.projectIds || scope.projects || []).map(text).filter(Boolean))].sort(),
    depth: text(scope.depth, 'full'),
    profile: text(scope.profile, 'default'),
    model: text(scope.model, 'default'),
    provider: text(scope.provider, 'default'),
    engineRevision: text(scope.engineRevision, 'security-v9'),
  };
}

function findingIdentity(projectId, finding) {
  const identity = { projectId: text(projectId), type: text(finding.type), ruleId: text(finding.ruleId), container: text(finding.container) };
  if (text(finding.domain, 'security') === 'cost') identity.domain = 'cost';
  return hash(identity);
}

function fleetIdentity(finding) {
  const identity = { type: text(finding.type), ruleId: text(finding.ruleId), container: text(finding.container) };
  if (text(finding.domain, 'security') === 'cost') identity.domain = 'cost';
  return hash(identity);
}

function occurrenceIdentity(findingId, occurrence) {
  // Finding and occurrence identities survive line movement. A scanner-supplied
  // digest preserves distinct same-line tokens without storing their source.
  const evidenceHash = occurrenceEvidenceHash(occurrence);
  return hash({ findingId, path: pathKey(occurrence.path), evidenceHash });
}

function occurrenceEvidenceHash(occurrence = {}) {
  const supplied = text(occurrence.evidenceHash).toLowerCase();
  return /^[a-f0-9]{64}$/.test(supplied) ? supplied : hash(text(occurrence.evidence));
}

function maskedEvidence(type, evidence) {
  if (type === 'secret') return '[redacted]';
  return text(evidence).slice(0, 2000);
}

function ensureSchema(db) {
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS security_baselines (
      id TEXT PRIMARY KEY,
      scope_json TEXT NOT NULL,
      scope_hash TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS security_baseline_seams (
      id TEXT PRIMARY KEY,
      from_baseline_id TEXT,
      to_baseline_id TEXT NOT NULL,
      from_scope_hash TEXT,
      to_scope_hash TEXT NOT NULL,
      policy TEXT NOT NULL,
      reason TEXT,
      run_id TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (from_baseline_id) REFERENCES security_baselines(id),
      FOREIGN KEY (to_baseline_id) REFERENCES security_baselines(id)
    );
    CREATE TABLE IF NOT EXISTS security_runs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('full','targeted','ambient')),
      status TEXT NOT NULL,
      baseline_id TEXT NOT NULL,
      target_finding_id TEXT,
      scope_json TEXT NOT NULL,
      scope_hash TEXT NOT NULL,
      trigger TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      cancel_requested_at TEXT,
      error TEXT,
      FOREIGN KEY (baseline_id) REFERENCES security_baselines(id)
    );
    CREATE TABLE IF NOT EXISTS security_run_projects (
      run_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      revision INTEGER NOT NULL DEFAULT 0,
      digest TEXT,
      result_json TEXT,
      coverage_json TEXT NOT NULL DEFAULT '[]',
      surfaces_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (run_id, project_id),
      FOREIGN KEY (run_id) REFERENCES security_runs(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS security_full_audits (
      run_id TEXT PRIMARY KEY REFERENCES security_runs(id) ON DELETE CASCADE,
      binding_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS security_findings (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      fleet_id TEXT NOT NULL,
      type TEXT NOT NULL,
      rule_id TEXT NOT NULL,
      container TEXT NOT NULL,
      scanner TEXT,
      domain TEXT NOT NULL DEFAULT 'security',
      path TEXT,
      title TEXT,
      impact TEXT,
      severity TEXT NOT NULL,
      remediation_json TEXT,
      details_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(project_id, type, rule_id, container)
    );
    CREATE TABLE IF NOT EXISTS security_finding_series (
      finding_id TEXT NOT NULL,
      baseline_id TEXT NOT NULL,
      state TEXT NOT NULL,
      first_seen_run_id TEXT,
      last_seen_run_id TEXT,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      open_since TEXT,
      dwell_ms INTEGER NOT NULL DEFAULT 0,
      rotation_required INTEGER NOT NULL DEFAULT 0,
      rotation_confirmed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (finding_id, baseline_id),
      FOREIGN KEY (finding_id) REFERENCES security_findings(id) ON DELETE CASCADE,
      FOREIGN KEY (baseline_id) REFERENCES security_baselines(id)
    );
    CREATE TABLE IF NOT EXISTS security_finding_occurrences (
      id TEXT PRIMARY KEY,
      finding_id TEXT NOT NULL,
      path TEXT NOT NULL,
      line_hint TEXT,
      evidence_hash TEXT NOT NULL,
      masked_evidence TEXT,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      UNIQUE(finding_id, path, line_hint, evidence_hash),
      FOREIGN KEY (finding_id) REFERENCES security_findings(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS security_lifecycle_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      finding_id TEXT NOT NULL,
      baseline_id TEXT NOT NULL,
      run_id TEXT,
      from_state TEXT,
      to_state TEXT NOT NULL,
      reason TEXT,
      actor TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS security_triage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      finding_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      reason TEXT NOT NULL,
      notes TEXT,
      actor TEXT NOT NULL,
      return_at TEXT,
      suppress_pattern INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS security_pattern_suppressions (
      id TEXT PRIMARY KEY,
      source_finding_id TEXT NOT NULL,
      source_decision_id INTEGER NOT NULL,
      project_id TEXT NOT NULL,
      path TEXT NOT NULL,
      scanner TEXT,
      type TEXT NOT NULL,
      rule_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      actor TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      disabled_at TEXT,
      disabled_by TEXT,
      FOREIGN KEY (source_finding_id) REFERENCES security_findings(id) ON DELETE CASCADE,
      FOREIGN KEY (source_decision_id) REFERENCES security_triage(id)
    );
    CREATE INDEX IF NOT EXISTS idx_security_pattern_suppressions_scope
      ON security_pattern_suppressions(project_id, path, scanner, type, rule_id);
    CREATE TABLE IF NOT EXISTS security_pattern_suppression_exclusions (
      finding_id TEXT NOT NULL,
      suppression_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (finding_id, suppression_id),
      FOREIGN KEY (finding_id) REFERENCES security_findings(id) ON DELETE CASCADE,
      FOREIGN KEY (suppression_id) REFERENCES security_pattern_suppressions(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS security_fix_marks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      finding_id TEXT NOT NULL,
      baseline_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      evidence TEXT,
      notes TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (finding_id) REFERENCES security_findings(id) ON DELETE CASCADE,
      FOREIGN KEY (baseline_id) REFERENCES security_baselines(id)
    );
    CREATE TABLE IF NOT EXISTS security_rotations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      finding_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      credential_ref TEXT,
      notes TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS security_trend_points (
      baseline_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      comparable INTEGER NOT NULL DEFAULT 1,
      open_count INTEGER NOT NULL DEFAULT 0,
      urgent_count INTEGER NOT NULL DEFAULT 0,
      important_count INTEGER NOT NULL DEFAULT 0,
      smaller_count INTEGER NOT NULL DEFAULT 0,
      coverage_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      PRIMARY KEY (baseline_id, run_id, project_id)
    );
    CREATE TABLE IF NOT EXISTS security_plans (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      baseline_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      version INTEGER NOT NULL DEFAULT 0,
      plan_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES security_runs(id),
      FOREIGN KEY (baseline_id) REFERENCES security_baselines(id)
    );
    CREATE TABLE IF NOT EXISTS security_schedules (
      id TEXT PRIMARY KEY,
      baseline_id TEXT NOT NULL,
      cadence TEXT NOT NULL,
      next_run_at TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      version INTEGER NOT NULL DEFAULT 0,
      lease_id TEXT,
      lease_until TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (baseline_id) REFERENCES security_baselines(id)
    );
    CREATE TABLE IF NOT EXISTS security_approval_receipts (
      id TEXT PRIMARY KEY,
      finding_id TEXT NOT NULL,
      preview_id TEXT NOT NULL,
      preview_hash TEXT NOT NULL,
      scope_hash TEXT NOT NULL,
      actor TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'issued',
      expires_at TEXT NOT NULL,
      execution_id TEXT,
      created_at TEXT NOT NULL,
      consumed_at TEXT,
      FOREIGN KEY (finding_id) REFERENCES security_findings(id)
    );
    CREATE TABLE IF NOT EXISTS security_fix_outcomes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id TEXT NOT NULL,
      outcome TEXT NOT NULL,
      commit_hash TEXT,
      tests_json TEXT,
      files_json TEXT,
      detail TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS security_fixes (
      id TEXT PRIMARY KEY,
      finding_id TEXT NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      version INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS security_ambient_revisions (
      project_id TEXT NOT NULL,
      commit_hash TEXT NOT NULL,
      run_id TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, commit_hash)
    );
    CREATE TABLE IF NOT EXISTS security_preferences (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      payload_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS security_project_settings (
      project_id TEXT PRIMARY KEY,
      automation_policy TEXT NOT NULL DEFAULT 'automatic' CHECK (automation_policy IN ('automatic','manual-only')),
      cost_thresholds_json TEXT NOT NULL DEFAULT '{}',
      cost_watch_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_security_runs_baseline ON security_runs(baseline_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_security_findings_project ON security_findings(project_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_security_series_baseline ON security_finding_series(baseline_id, state);
    CREATE INDEX IF NOT EXISTS idx_security_triage_finding ON security_triage(finding_id, id DESC);
  `);
  // Databases created by an earlier development build may predate the
  // scanner column. Keep startup migration-free and idempotent.
  const columns = db.prepare('PRAGMA table_info(security_findings)').all();
  if (!columns.some((column) => column.name === 'scanner')) db.exec('ALTER TABLE security_findings ADD COLUMN scanner TEXT');
  if (!columns.some((column) => column.name === 'domain')) db.exec("ALTER TABLE security_findings ADD COLUMN domain TEXT NOT NULL DEFAULT 'security'");
  if (!columns.some((column) => column.name === 'details_json')) db.exec('ALTER TABLE security_findings ADD COLUMN details_json TEXT');
  // #7652 — legacy advisory disposition columns. Nothing writes them any more
  // (#8579); the columns stay so old rows remain readable. The human triage
  // decision still lives only in security_triage, written only by triageFinding().
  if (!columns.some((column) => column.name === 'suggested_triage')) db.exec('ALTER TABLE security_findings ADD COLUMN suggested_triage TEXT');
  if (!columns.some((column) => column.name === 'suggested_triage_confidence')) db.exec('ALTER TABLE security_findings ADD COLUMN suggested_triage_confidence REAL');
  db.exec("UPDATE security_findings SET domain = 'security' WHERE domain IS NULL OR domain = ''");
  const occurrenceColumns = db.prepare('PRAGMA table_info(security_finding_occurrences)').all();
  if (!occurrenceColumns.some((column) => column.name === 'evidence_hash')) db.exec("ALTER TABLE security_finding_occurrences ADD COLUMN evidence_hash TEXT NOT NULL DEFAULT ''");
  const triageColumns = db.prepare('PRAGMA table_info(security_triage)').all();
  if (!triageColumns.some((column) => column.name === 'notes')) db.exec('ALTER TABLE security_triage ADD COLUMN notes TEXT');
  const projectSettingColumns = db.prepare('PRAGMA table_info(security_project_settings)').all();
  if (!projectSettingColumns.some((column) => column.name === 'cost_watch_json')) db.exec("ALTER TABLE security_project_settings ADD COLUMN cost_watch_json TEXT NOT NULL DEFAULT '{}'");
  if (!triageColumns.some((column) => column.name === 'pattern_suppression_id')) db.exec('ALTER TABLE security_triage ADD COLUMN pattern_suppression_id TEXT');
  if (!triageColumns.some((column) => column.name === 'inherited_from')) db.exec('ALTER TABLE security_triage ADD COLUMN inherited_from INTEGER');
  // Policy rows are an audit trail: a later explicit opt-in gets a new row
  // rather than rewriting the original decision metadata.
  db.exec('DROP INDEX IF EXISTS idx_security_pattern_suppressions_scope; CREATE INDEX IF NOT EXISTS idx_security_pattern_suppressions_scope ON security_pattern_suppressions(project_id, path, scanner, type, rule_id)');
}

function rowRun(row) {
  if (!row) return null;
  return {
    ...row,
    baselineId: row.baseline_id,
    targetFindingId: row.target_finding_id,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    scope: parse(row.scope_json, {}),
    version: Number(row.version || 0),
  };
}

function rowFinding(db, row) {
  if (!row) return null;
  const series = db.prepare('SELECT * FROM security_finding_series WHERE finding_id = ? ORDER BY last_seen_at DESC').all(row.id);
  const occurrences = db.prepare('SELECT * FROM security_finding_occurrences WHERE finding_id = ? ORDER BY id').all(row.id);
  const triage = db.prepare('SELECT * FROM security_triage WHERE finding_id = ? ORDER BY id DESC LIMIT 1').get(row.id);
  const fixMark = db.prepare('SELECT * FROM security_fix_marks WHERE finding_id = ? ORDER BY id DESC LIMIT 1').get(row.id);
  const currentSeries = (row.baseline_id ? series.find((item) => item.baseline_id === row.baseline_id) : series[0]) || null;
  const history = db.prepare('SELECT * FROM security_lifecycle_events WHERE finding_id = ? AND baseline_id = ? ORDER BY id ASC').all(row.id, currentSeries?.baseline_id || '');
  const activeTriage = triage?.kind === 'restored' ? null : triage;
  const suppressionId = activeTriage?.pattern_suppression_id || null;
  const sourceSuppression = db.prepare('SELECT * FROM security_pattern_suppressions WHERE source_finding_id = ? ORDER BY created_at DESC LIMIT 1').get(row.id);
  const suppression = suppressionId ? db.prepare('SELECT * FROM security_pattern_suppressions WHERE id = ?').get(suppressionId) : sourceSuppression;
  const patternSuppression = suppressionPolicyDto(suppression);
  return {
    ...row, project: row.project_id,
    ruleId: row.rule_id,
    fleetId: row.fleet_id,
    scanner: row.scanner || null,
    domain: row.domain || 'security',
    // Legacy advisory guess (no longer written, #8579). Never a substitute for
    // `triage`, the human decision below.
    suggestedTriage: row.suggested_triage || null,
    suggestedTriageConfidence: row.suggested_triage_confidence == null ? null : Number(row.suggested_triage_confidence),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    baselineId: currentSeries?.baseline_id || null,
    firstSeenAt: currentSeries?.first_seen_at || row.created_at,
    lastSeenAt: currentSeries?.last_seen_at || row.updated_at,
    state: currentSeries?.state || row.state || 'open',
    rotationRequired: !!currentSeries?.rotation_required,
    rotationConfirmed: !!currentSeries?.rotation_confirmed,
    recurrenceCount: new Set(history.filter(item => item.from_state === null || item.to_state === 'regressed').map(item => item.run_id || `event:${item.id}`)).size,
    remediation: parse(row.remediation_json, null),
    details: parse(row.details_json, null),
    occurrences: occurrences.map((item) => ({ path: item.path, line: item.line_hint, evidence: item.masked_evidence })),
    series: series.map((item) => ({ ...item, rotationRequired: !!item.rotation_required, rotationConfirmed: !!item.rotation_confirmed, fullyResolved: item.state === 'verified-resolved' && (!item.rotation_required || !!item.rotation_confirmed) })),
    suppressionEligible: suppressionEligible(row),
    patternSuppression,
    triage: activeTriage ? { kind: activeTriage.kind, reason: activeTriage.reason, notes: activeTriage.notes || null, actor: activeTriage.actor, returnAt: activeTriage.return_at, suppressPattern: !!(activeTriage.suppress_pattern && patternSuppression?.enabled), patternSuppression, inheritedFrom: activeTriage.inherited_from == null ? null : Number(activeTriage.inherited_from), createdAt: activeTriage.created_at } : null,
    markFixed: fixMark ? { actor: fixMark.actor, evidence: fixMark.evidence, notes: fixMark.notes, createdAt: fixMark.created_at } : null,
    history: history.map((item) => ({ runId: item.run_id, from: item.from_state, to: item.to_state, reason: item.reason, actor: item.actor, createdAt: item.created_at })),
  };
}

function latestTriage(db, findingId) {
  return db.prepare('SELECT * FROM security_triage WHERE finding_id = ? ORDER BY id DESC LIMIT 1').get(findingId) || null;
}

function suppressionPolicyDto(row) {
  if (!row) return null;
  return {
    id: row.id, enabled: !!row.enabled, project: row.project_id, path: row.path,
    ruleId: row.rule_id, scanner: row.scanner || null, type: row.type,
    sourceDecisionId: Number(row.source_decision_id), actor: row.actor, reason: row.reason,
    createdAt: row.created_at, ...(row.disabled_at ? { disabledAt: row.disabled_at, disabledBy: row.disabled_by } : {}),
  };
}

function matchingSuppression(db, finding, projectId) {
  const project = text(projectId);
  const path = pathKey(finding.path);
  const scanner = text(finding.scanner || SCANNER_FOR_TYPE[finding.type]);
  return db.prepare(`SELECT * FROM security_pattern_suppressions
    WHERE enabled = 1 AND project_id = ? AND path = ? AND type = ? AND rule_id = ?
      AND (scanner = ? OR scanner IS NULL OR scanner = '')
    ORDER BY CASE WHEN scanner = ? THEN 0 ELSE 1 END, created_at DESC LIMIT 1`)
    .get(project, path, text(finding.type), text(finding.ruleId || finding.rule_id, 'unknown'), scanner, scanner) || null;
}

function coverageFor(result) {
  return (Array.isArray(result.coverage) ? result.coverage : []).map((entry) => ({
    scanner: text(entry.scanner), path: pathKey(entry.path), status: text(entry.status), ...(entry.reason ? { reason: text(entry.reason) } : {}),
    ...(entry.metadata && typeof entry.metadata === 'object' && !Array.isArray(entry.metadata) ? { metadata: scrubSecurity(entry.metadata) } : {}),
  })).filter((entry) => ACCEPTED_COVERAGE_SCANNERS.has(entry.scanner) && COVERAGE_STATES.has(entry.status));
}

function persistedResult(result = {}) {
  const findings = (Array.isArray(result.findings) ? result.findings : [])
    .filter((finding) => TYPES.has(finding?.type) && SEVERITIES.has(finding?.severity))
    .map((finding) => ({
      type: finding.type,
      domain: text(finding.domain, 'security') === 'cost' ? 'cost' : 'security',
      ...(finding.scanner ? { scanner: text(finding.scanner) } : {}),
      ruleId: scrubSecurity(text(finding.ruleId, 'unknown')),
      title: scrubSecurity(text(finding.title)),
      impact: scrubSecurity(text(finding.impact)),
      severity: finding.severity,
      path: pathKey(finding.path),
      container: scrubSecurity(text(finding.container, 'unknown')),
      occurrences: (Array.isArray(finding.occurrences) && finding.occurrences.length ? finding.occurrences : [{ path: finding.path, line: null, evidence: '' }]).map((occurrence) => ({
        path: pathKey(occurrence.path || finding.path),
        line: occurrence.line == null ? null : text(occurrence.line),
        ...(typeof occurrence.evidenceHash === 'string' && /^[a-f0-9]{64}$/i.test(occurrence.evidenceHash) ? { evidenceHash: occurrence.evidenceHash.toLowerCase() } : {}),
        evidence: maskedEvidence(finding.type, occurrence.evidence),
      })),
      remediation: scrubSecurity(finding.remediation || null),
      details: scrubSecurity(finding.details || null),
    }));
  return {
    findings,
    coverage: coverageFor(result).map((entry) => scrubSecurity(entry)),
    surfaces: (Array.isArray(result.surfaces) ? result.surfaces : []).map((surface) => ({
      path: pathKey(surface?.path),
      ...(surface?.status ? { status: scrubSecurity(text(surface.status)) } : {}),
      ...(surface?.reason ? { reason: scrubSecurity(text(surface.reason)) } : {}),
    })),
    status: ['completed', 'partial', 'cancelled'].includes(result.status) ? result.status : 'partial',
    ...(result.fullAudit ? { fullAudit: scrubSecurity(result.fullAudit) } : {}),
    ...(result.introductionsOnly ? { introductionsOnly: true } : {}),
    ...(result.revision != null && typeof result.revision === 'object'
      ? { sourceRevision: scrubSecurity(result.revision) }
      : Number.isFinite(Number(result.revision)) && Number(result.revision) > 0
        ? { revision: Number(result.revision) }
        : {}),
  };
}

function surfaceCovered(coverage, scanner, targetPath) {
  const wanted = pathKey(targetPath);
  const relevant = (entry) => entry.scanner === scanner && (!entry.path || wanted === entry.path || wanted.startsWith(`${entry.path}/`) || entry.path.startsWith(`${wanted}/`));
  // A broad successful surface cannot overrule a more precise gap. This is
  // what prevents an optional scanner timeout from clearing a finding merely
  // because its parent directory was scanned.
  if (coverage.some((entry) => relevant(entry) && entry.status !== 'scanned')) return false;
  return coverage.some((entry) => relevant(entry) && entry.status === 'scanned');
}

export function createSecurityStore(db, { now = () => new Date().toISOString(), idFactory = randomUUID } = {}) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') throw new TypeError('createSecurityStore requires a better-sqlite3 database');
  ensureSchema(db);

  const timestamp = () => iso(now);
  const newId = () => idFactory();
  const notifications = createSecurityNotificationStore(db, { now: timestamp });
  const costWatch = createCostWatchPersistence(db, { now: timestamp, recordNotification: notifications.recordSecurityNotification });

  function getBaseline(id) {
    const row = db.prepare('SELECT * FROM security_baselines WHERE id = ?').get(id);
    return row ? { ...row, scope: parse(row.scope_json, {}) } : null;
  }

  const assessments = createSecurityAssessmentStore(db, {
    getBaseline, now: timestamp,
    latestRun: (baselineId, projectId) => db.prepare(`SELECT r.id FROM security_runs r
      JOIN security_run_projects p ON p.run_id=r.id
      WHERE r.baseline_id=? AND p.project_id=? AND r.kind='full'
        AND r.status IN ('completed','partial') AND p.status IN ('completed','partial')
      ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1`).get(baselineId, projectId),
  });

  function ensureBaseline(scope, { policy = 'join', reason = null, runId = null } = {}) {
    const normalized = scopeValue(scope);
    const scopeHash = hash(normalized);
    const existing = db.prepare('SELECT * FROM security_baselines WHERE scope_hash = ? AND status = \'active\'').get(scopeHash);
    if (existing) return { baseline: getBaseline(existing.id), seam: null, joined: true };
    const previous = db.prepare('SELECT * FROM security_baselines WHERE status = \'active\' ORDER BY updated_at DESC LIMIT 1').get();
    if (previous && !['seam', 'fork'].includes(policy)) {
      const error = new Error('baseline scope differs; choose seam or fork');
      error.code = 'BASELINE_SCOPE_MISMATCH';
      throw error;
    }
    const id = newId();
    const at = timestamp();
    db.prepare('INSERT INTO security_baselines (id, scope_json, scope_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, json(normalized), scopeHash, at, at);
    let seam = null;
    if (previous) {
      const seamId = newId();
      db.prepare('INSERT INTO security_baseline_seams (id, from_baseline_id, to_baseline_id, from_scope_hash, to_scope_hash, policy, reason, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(seamId, previous.id, id, previous.scope_hash, scopeHash, policy, reason, runId, at);
      seam = { id: seamId, fromBaselineId: previous.id, toBaselineId: id, policy, reason, createdAt: at };
    }
    return { baseline: getBaseline(id), seam, joined: false };
  }

  function createRun(input = {}) {
    const projectIds = [...new Set((input.projectIds || input.projects || input.scope?.projectIds || []).map(text).filter(Boolean))];
    if (!projectIds.length) throw new Error('at least one project is required');
    const kind = input.kind === 'targeted' ? 'targeted' : input.kind === 'ambient' ? 'ambient' : 'full';
    const targetFindingId = input.targetFindingId || input.findingId || null;
    const comparisonScope = scopeValue({ ...input.scope, projectIds, profile: input.profile ?? input.scope?.profile, depth: input.depth ?? input.scope?.depth, model: input.model ?? input.scope?.model, provider: input.provider ?? input.scope?.provider });
    const targetScope = input.targetScope || input.scope?.targetScope || {};
    // Paths/rules narrow a targeted execution and must never fork or mutate
    // the baseline identity. They remain visible on the run for auditability.
    const scope = kind === 'targeted'
      ? { ...comparisonScope, ...(targetScope.paths ? { paths: targetScope.paths } : input.scope?.paths ? { paths: input.scope.paths } : {}), ...(targetScope.rules ? { rules: targetScope.rules } : input.scope?.rules ? { rules: input.scope.rules } : {}) }
      : comparisonScope;
    let baseline;
    let seam = null;
    const at = timestamp();
    const tx = db.transaction(() => {
      let targetSeries = null;
      if (kind === 'targeted') {
        if (!targetFindingId) throw new Error('targeted run requires findingId');
        targetSeries = db.prepare('SELECT f.project_id, s.baseline_id FROM security_findings f JOIN security_finding_series s ON s.finding_id = f.id WHERE f.id = ? ORDER BY s.last_seen_at DESC LIMIT 1').get(targetFindingId);
        if (!targetSeries) throw new Error('target finding not found');
        if (!projectIds.includes(targetSeries.project_id)) throw new Error('target finding project is outside run scope');
        const baselineId = input.baselineId || targetSeries.baseline_id;
        baseline = getBaseline(baselineId);
        if (!baseline) throw new Error('baseline not found');
        if (!db.prepare('SELECT 1 FROM security_finding_series WHERE finding_id = ? AND baseline_id = ?').get(targetFindingId, baseline.id)) throw new Error('target finding is outside baseline scope');
      } else if (input.baselineId) {
        baseline = getBaseline(input.baselineId);
        if (!baseline) throw new Error('baseline not found');
        if (hash(baseline.scope) !== hash(comparisonScope)) {
          const ensured = ensureBaseline(comparisonScope, { policy: input.baselinePolicy || (kind === 'ambient' ? 'fork' : 'join'), reason: input.baselineReason, runId: null });
          baseline = ensured.baseline; seam = ensured.seam;
        }
      } else {
        const ensured = ensureBaseline(comparisonScope, { policy: input.baselinePolicy || (kind === 'ambient' ? 'fork' : 'join'), reason: input.baselineReason });
        baseline = ensured.baseline; seam = ensured.seam;
      }
      const id = input.id || newId();
      db.prepare('INSERT INTO security_runs (id, kind, status, baseline_id, target_finding_id, scope_json, scope_hash, trigger, created_at) VALUES (?, ?, \'queued\', ?, ?, ?, ?, ?, ?)').run(id, kind, baseline.id, targetFindingId, json(scope), hash(scope), text(input.trigger, 'manual'), at);
      const insert = db.prepare('INSERT INTO security_run_projects (run_id, project_id, updated_at) VALUES (?, ?, ?)');
      for (const projectId of projectIds) insert.run(id, projectId, at);
      return id;
    });
    const id = tx();
    const run = rowRun(db.prepare('SELECT * FROM security_runs WHERE id = ?').get(id));
    return { ...run, run, baseline, seam };
  }

  function updateRun(id, patch = {}, { expectedVersion = null } = {}) {
    const current = db.prepare('SELECT * FROM security_runs WHERE id = ?').get(id);
    if (!current) throw new Error('run not found');
    if (expectedVersion != null && Number(expectedVersion) !== Number(current.version)) { const e = new Error('run version conflict'); e.code = 'VERSION_CONFLICT'; throw e; }
    if (patch.status && !RUN_STATES.has(patch.status)) throw new Error('invalid run status');
    if (patch.status && TERMINAL_RUN_STATES.has(current.status) && patch.status !== current.status) { const e = new Error('terminal run cannot change'); e.code = 'LATE_RUN_RESULT'; throw e; }
    const at = timestamp();
    const status = patch.status || current.status;
    db.prepare('UPDATE security_runs SET status = ?, version = version + 1, started_at = COALESCE(started_at, ?), finished_at = CASE WHEN ? IN (\'completed\',\'partial\',\'cancelled\',\'failed\') THEN COALESCE(finished_at, ?) ELSE finished_at END, cancel_requested_at = CASE WHEN ? = \'cancel_requested\' THEN COALESCE(cancel_requested_at, ?) ELSE cancel_requested_at END, error = COALESCE(?, error) WHERE id = ?').run(status, at, status, at, status, at, patch.error || null, id);
    if (status === 'failed') notifications.recordSecurityNotification({key:`run:${id}`,type:'error',message:'Security audit could not finish. Saved findings were kept; open Security to review its coverage gaps.',runId:id});
    return rowRun(db.prepare('SELECT * FROM security_runs WHERE id = ?').get(id));
  }

  function transitionSeries(findingId, baselineId, nextState, { runId = null, reason = null, actor = 'scanner', rotationRequired = false } = {}) {
    const at = timestamp();
    let series = db.prepare('SELECT * FROM security_finding_series WHERE finding_id = ? AND baseline_id = ?').get(findingId, baselineId);
    if (!series) {
      const openSince = OPEN_STATES.has(nextState) ? at : null;
      db.prepare('INSERT INTO security_finding_series (finding_id, baseline_id, state, first_seen_run_id, last_seen_run_id, first_seen_at, last_seen_at, open_since, rotation_required) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(findingId, baselineId, nextState, runId, runId, at, at, openSince, rotationRequired ? 1 : 0);
      db.prepare('INSERT INTO security_lifecycle_events (finding_id, baseline_id, run_id, from_state, to_state, reason, actor, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?)').run(findingId, baselineId, runId, nextState, reason, actor, at);
      return;
    }
    const oldState = series.state;
    let dwell = Number(series.dwell_ms || 0);
    let openSince = series.open_since;
    const unresolvedRotation = state => state === 'verified-resolved' && Boolean(series.rotation_required) && !Boolean(series.rotation_confirmed);
    if (oldState !== nextState) {
      if ((OPEN_STATES.has(oldState) || unresolvedRotation(oldState)) && !OPEN_STATES.has(nextState) && !unresolvedRotation(nextState) && openSince) {
        dwell += Math.max(0, Date.parse(at) - Date.parse(openSince)); openSince = null;
      } else if (!(OPEN_STATES.has(oldState) || unresolvedRotation(oldState)) && (OPEN_STATES.has(nextState) || (nextState === 'verified-resolved' && rotationRequired && !series.rotation_confirmed))) openSince = at;
      db.prepare('INSERT INTO security_lifecycle_events (finding_id, baseline_id, run_id, from_state, to_state, reason, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(findingId, baselineId, runId, oldState, nextState, reason, actor, at);
    }
    db.prepare('UPDATE security_finding_series SET state = ?, last_seen_run_id = COALESCE(?, last_seen_run_id), last_seen_at = ?, open_since = ?, dwell_ms = ?, rotation_required = CASE WHEN ? THEN 1 ELSE rotation_required END WHERE finding_id = ? AND baseline_id = ?').run(nextState, runId, at, openSince, dwell, rotationRequired ? 1 : 0, findingId, baselineId);
  }

  function resolveEligible({ runId, projectId, baselineId, coverage, targetFindingId = null, seenIds = new Set() }) {
    const candidates = db.prepare(`SELECT f.*, s.state, s.rotation_required, s.rotation_confirmed
      FROM security_findings f JOIN security_finding_series s ON s.finding_id = f.id
      WHERE f.project_id = ? AND s.baseline_id = ? AND s.state IN ('open','regressed','marked-resolved')`).all(projectId, baselineId);
    for (const finding of candidates) {
      if (targetFindingId && finding.id !== targetFindingId) continue;
      if (seenIds.has(finding.id)) continue;
      const scanner = text(finding.scanner) || SCANNER_FOR_TYPE[finding.type];
      // Model/deep review is useful context, but cannot clear a deterministic
      // SAST finding. Only an explicitly supported scanner can verify absence.
      if (!SCANNERS.has(scanner)) continue;
      if (!scanner || !surfaceCovered(coverage, scanner, finding.path)) continue;
      transitionSeries(finding.id, baselineId, 'verified-resolved', { runId, reason: 'target surface scanned and finding absent', actor: 'scanner', rotationRequired: finding.type === 'secret' });
    }
  }

  function retireOutOfScopeSecretFindings({ runId, projectId, baselineId, coverage, seenIds = new Set() }) {
    const candidates = db.prepare(`SELECT f.*, s.state
      FROM security_findings f JOIN security_finding_series s ON s.finding_id = f.id
      WHERE f.project_id = ? AND s.baseline_id = ? AND f.type = 'secret'`).all(projectId, baselineId);
    for (const finding of candidates) {
      if (seenIds.has(finding.id)) continue;
      const ignored = coverage.some((entry) => entry.scanner === 'secrets'
        && pathKey(entry.path) === pathKey(finding.path)
        && entry.status === 'not_applicable'
        && entry.reason === 'Git-ignored path is outside repository scan scope');
      const retiredRule = finding.rule_id === 'orbit-path'
        && coverage.some((entry) => entry.scanner === 'secrets'
          && pathKey(entry.path) === pathKey(finding.path)
          && entry.status === 'scanned');
      if (!ignored && !retiredRule) continue;
      transitionSeries(finding.id, baselineId, 'verified-resolved', {
        runId,
        reason: ignored ? 'path is Git-ignored and outside repository scan scope' : 'redaction-only rule retired from security findings',
        actor: 'scanner',
      });
      // These records were never evidence of a repository credential, so a
      // provider rotation must not keep them in the unresolved summary.
      db.prepare('UPDATE security_finding_series SET rotation_required = 0, rotation_confirmed = 0 WHERE finding_id = ? AND baseline_id = ?').run(finding.id, baselineId);
    }
  }

  function updateTrend(runId, projectId, baselineId, coverage, comparable) {
    if (!comparable) return;
    const rows = db.prepare(`SELECT f.severity, s.state FROM security_findings f JOIN security_finding_series s ON s.finding_id = f.id WHERE f.project_id = ? AND s.baseline_id = ? AND f.domain = 'security'`).all(projectId, baselineId);
    const open = rows.filter((row) => OPEN_STATES.has(row.state));
    const count = severity => open.filter((row) => row.severity === severity).length;
    db.prepare('INSERT OR REPLACE INTO security_trend_points (baseline_id, run_id, project_id, comparable, open_count, urgent_count, important_count, smaller_count, coverage_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(baselineId, runId, projectId, comparable ? 1 : 0, open.length, count('urgent'), count('important'), count('smaller'), json(coverage), timestamp());
  }

  function hasNewerAppliedRun(run, projectId) {
    const position = db.prepare('SELECT rowid FROM security_runs WHERE id = ?').get(run.id)?.rowid;
    if (position == null) return false;
    return !!db.prepare(`SELECT 1
      FROM security_run_projects p JOIN security_runs newer ON newer.id = p.run_id
      WHERE p.project_id = ? AND p.status IN ('completed','partial')
        AND (newer.kind = 'full' OR (newer.kind = 'targeted' AND ? = 'targeted' AND newer.target_finding_id = ?))
        AND (newer.created_at > ? OR (newer.created_at = ? AND newer.rowid > ?))
      LIMIT 1`).get(projectId, run.kind, run.target_finding_id, run.created_at, run.created_at, position);
  }

  function reconcileProjectResult(runId, projectId, result = {}) {
    const run = db.prepare('SELECT * FROM security_runs WHERE id = ?').get(runId);
    if (!run) throw new Error('run not found');
    const project = db.prepare('SELECT * FROM security_run_projects WHERE run_id = ? AND project_id = ?').get(runId, projectId);
    if (!project) throw new Error('project is outside run scope');
    const digest = text(result.digest) || hash(result);
    if (TERMINAL_RUN_STATES.has(run.status) || new Set(['completed', 'partial', 'cancelled', 'failed']).has(project.status)) {
      if (project.digest === digest) return { idempotent: true, ignored: false, run: rowRun(run) };
      return { idempotent: false, ignored: true, reason: 'late-result-suppressed', run: rowRun(run) };
    }
    if (hasNewerAppliedRun(run, projectId)) return { idempotent: false, ignored: true, reason: 'older-run-result-suppressed', run: rowRun(run) };
    if (project.digest === digest) return { idempotent: true, ignored: false, run: rowRun(run) };
    const explicitRevision = Number.isFinite(Number(result.revision)) && Number(result.revision) > 0 ? Number(result.revision) : null;
    const revision = Math.max(1, explicitRevision ?? Number(project.revision || 0) + 1);
    if (revision <= Number(project.revision || 0)) { const e = new Error('result revision is not monotonic'); e.code = 'RESULT_REVISION_CONFLICT'; throw e; }
    if (!['completed', 'partial', 'cancelled'].includes(result.status)) throw new Error('invalid scanner result status');
    // File-fallback identities from earlier scans remain file-wide during
    // targeted verification. A later parser recognizing a function must not
    // make a still-present finding look absent merely because its ID improved.
    const target = run.kind === 'targeted' && run.target_finding_id
      ? db.prepare('SELECT * FROM security_findings WHERE id=?').get(run.target_finding_id) : null;
    const fileFallback = target && [target.path, `file:${target.path}`, `${target.path}::file:${target.path}`].includes(target.container);
    let executionResult = result;
    if (fileFallback) {
      const matches = (result.findings || []).filter(input => input.type === target.type && input.ruleId === target.rule_id && pathKey(input.path) === target.path);
      if (matches.length) executionResult = { ...result, findings: [
        ...(result.findings || []).filter(input => !matches.includes(input)),
        { ...matches[0], container: target.container, occurrences: matches.flatMap(input => input.occurrences || []) },
      ] };
    }
    const safeResult = persistedResult(executionResult);
    const coverage = safeResult.coverage;
    const surfaces = safeResult.surfaces;
    const introductionsOnly = run.kind === 'ambient' || result.introductionsOnly === true;
    const tx = db.transaction(() => {
      db.prepare('UPDATE security_runs SET status = CASE WHEN status = \'queued\' THEN \'running\' ELSE status END, started_at = COALESCE(started_at, ?) WHERE id = ?').run(timestamp(), runId);
      db.prepare('UPDATE security_run_projects SET status = ?, revision = ?, digest = ?, result_json = ?, coverage_json = ?, surfaces_json = ?, updated_at = ? WHERE run_id = ? AND project_id = ?').run(result.status, revision, digest, json(safeResult), json(coverage), json(surfaces), timestamp(), runId, projectId);
      const baselineId = run.baseline_id;
      const findings = safeResult.findings;
      const rawFindings = Array.isArray(executionResult.findings) ? executionResult.findings : [];
      const seen = new Set();
      for (const input of findings) {
        if (!TYPES.has(input?.type) || !SEVERITIES.has(input?.severity)) continue;
        const id = findingIdentity(projectId, input);
        if (run.kind === 'targeted' && run.target_finding_id && id !== run.target_finding_id) continue;
        const rawInput = rawFindings.find((candidate) => findingIdentity(projectId, candidate) === id) || input;
        const knownFinding = db.prepare('SELECT id FROM security_findings WHERE id = ?').get(id);
        seen.add(id);
        const at = timestamp();
        const findingDomain = text(input.domain, 'security') === 'cost' ? 'cost' : 'security';
        db.prepare(`INSERT INTO security_findings (id, project_id, fleet_id, type, rule_id, container, scanner, domain, path, title, impact, severity, remediation_json, details_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(project_id, type, rule_id, container) DO UPDATE SET scanner=excluded.scanner,domain=excluded.domain,path=excluded.path,title=excluded.title,impact=excluded.impact,severity=excluded.severity,remediation_json=excluded.remediation_json,details_json=excluded.details_json,updated_at=excluded.updated_at`).run(id, projectId, fleetIdentity(input), input.type, text(input.ruleId, 'unknown'), text(input.container, 'unknown'), text(input.scanner, SCANNER_FOR_TYPE[input.type] || ''), findingDomain, pathKey(input.path), text(input.title), text(input.impact), input.severity, json(input.remediation || null), json(input.details || null), at, at);
        const existing = db.prepare('SELECT * FROM security_finding_series WHERE finding_id = ? AND baseline_id = ?').get(id, baselineId);
        // Positive introduction evidence can reopen a resolved finding. The
        // ambient restriction applies to absence, never to an observed return.
        const next = existing && ['verified-resolved', 'marked-resolved', 'regressed'].includes(existing.state) ? 'regressed' : 'open';
        transitionSeries(id, baselineId, next, { runId, reason: existing ? 'finding observed in scan' : 'finding introduced by scan', actor: 'scanner', rotationRequired: input.type === 'secret' });
        if (existing && existing.state !== 'regressed' && next === 'regressed' && input.type === 'secret') db.prepare('UPDATE security_finding_series SET rotation_confirmed = 0 WHERE finding_id = ? AND baseline_id = ?').run(id, baselineId);
        const rawOccurrences = Array.isArray(rawInput.occurrences) && rawInput.occurrences.length ? rawInput.occurrences : [{ path: rawInput.path, line: null, evidence: '' }];
        if (input.type === 'secret') {
          const knownOccurrence = db.prepare('SELECT 1 FROM security_finding_occurrences WHERE finding_id = ? AND evidence_hash = ? LIMIT 1');
          const newSecretEvidence = rawOccurrences.some((occurrence) => !knownOccurrence.get(id, occurrenceEvidenceHash(occurrence)));
          // Rotation confirms a credential, not the finding identity forever. A
          // new evidence digest may represent a replacement credential while the
          // same rule/container remains open, so clear every series' confirmation.
          if (newSecretEvidence) db.prepare('UPDATE security_finding_series SET rotation_confirmed = 0 WHERE finding_id = ?').run(id);
        }
        for (const [occurrenceIndex, occurrence] of input.occurrences.entries()) {
          const rawOccurrence = rawOccurrences[occurrenceIndex] || occurrence;
          const occurrenceId = occurrenceIdentity(id, rawOccurrence);
          const occurrencePath = pathKey(occurrence.path || input.path);
          const lineHint = occurrence.line == null ? null : text(occurrence.line);
          const evidenceHash = occurrenceEvidenceHash({ ...occurrence, ...rawOccurrence });
          db.prepare(`INSERT INTO security_finding_occurrences (id, finding_id, path, line_hint, evidence_hash, masked_evidence, first_seen_at, last_seen_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT DO UPDATE SET line_hint=excluded.line_hint,last_seen_at=excluded.last_seen_at`).run(occurrenceId, id, occurrencePath, lineHint, evidenceHash, maskedEvidence(input.type, occurrence.evidence), at, at);
        }
        const latest = latestTriage(db, id);
        const inheritedPolicy = latest?.inherited_from != null && latest.pattern_suppression_id
          ? db.prepare('SELECT * FROM security_pattern_suppressions WHERE id = ?').get(latest.pattern_suppression_id)
          : null;
        const scanner = text(input.scanner || SCANNER_FOR_TYPE[input.type]);
        const inheritedScopeChanged = latest?.inherited_from != null
          && (!inheritedPolicy || (inheritedPolicy.enabled && (
            inheritedPolicy.project_id !== text(projectId)
            || inheritedPolicy.path !== pathKey(input.path)
            || inheritedPolicy.type !== text(input.type)
            || inheritedPolicy.rule_id !== text(input.ruleId, 'unknown')
            || text(inheritedPolicy.scanner) !== scanner
          )));
        // A policy is only inherited by a genuinely new identity. Existing
        // findings stay reviewable when an operator enables a policy later.
        if (latest?.inherited_from != null && (!suppressionEligible(input) || inheritedScopeChanged)) {
          // An inherited decision must not hide a later severity/type/rule
          // escalation. Preserve the old decision in history, then return the
          // finding to normal review.
          db.prepare(`INSERT INTO security_triage (finding_id, kind, reason, notes, actor, pattern_suppression_id, inherited_from, created_at)
            VALUES (?, 'restored', ?, ?, 'system:suppression', ?, ?, ?)`).run(
            id, inheritedScopeChanged ? 'Inherited scope changed; finding returned to review.' : 'Suppression eligibility changed; finding returned to review.',
            `Inherited decision ${latest.inherited_from} no longer applies to this observation.`, latest.pattern_suppression_id || null,
            latest.inherited_from, at);
        } else if (!knownFinding && !latest && suppressionEligible(input)) {
          const policy = matchingSuppression(db, input, projectId);
          const excluded = policy && db.prepare('SELECT 1 FROM security_pattern_suppression_exclusions WHERE finding_id = ? AND suppression_id = ?').get(id, policy.id);
          if (policy && !excluded) {
            db.prepare(`INSERT INTO security_triage (finding_id, kind, reason, notes, actor, suppress_pattern, pattern_suppression_id, inherited_from, created_at)
              VALUES (?, 'not_problem', ?, ?, ?, 1, ?, ?, ?)`).run(
              id, `Inherited from suppression decision ${policy.source_decision_id}.`,
              `Future match within ${policy.project_id}/${policy.path || '.'} for rule ${policy.rule_id}.`, policy.actor,
              policy.id, policy.source_decision_id, at);
          }
        }
      }
      // A result with gaps is evidence of incomplete coverage, never evidence
      // that absent findings were fixed. `completed` still requires the exact
      // scanner/path coverage for each candidate.
      // Partial results may still prove a particular deterministic surface
      // was scanned. Resolve only findings whose own scanner/path is covered;
      // cancellation never supplies absence evidence.
      if (!introductionsOnly && (result.status === 'completed' || result.status === 'partial')) {
        retireOutOfScopeSecretFindings({ runId, projectId, baselineId, coverage, seenIds: seen });
        resolveEligible({ runId, projectId, baselineId, coverage, targetFindingId: run.target_finding_id, seenIds: seen });
      }
      // Manual audits compare against the saved baseline without joining its
      // recurring trend series. Only the scheduler's observations become
      // comparable time-series points; targeted and ambient runs stay out too.
      updateTrend(runId, projectId, baselineId, coverage.filter(item => item.scanner !== 'cost'), result.status === 'completed' && run.kind === 'full' && run.trigger === 'recurring');
      const pending = db.prepare('SELECT COUNT(*) AS n FROM security_run_projects WHERE run_id = ? AND status IN (\'pending\',\'running\')').get(runId).n;
      if (!pending) {
        const rows = db.prepare('SELECT status FROM security_run_projects WHERE run_id = ?').all(runId);
        const final = rows.every((row) => row.status === 'completed') ? 'completed' : rows.some((row) => row.status === 'cancelled') ? 'cancelled' : 'partial';
        db.prepare('UPDATE security_runs SET status = ?, finished_at = ?, version = version + 1 WHERE id = ? AND status NOT IN (\'completed\',\'partial\',\'cancelled\',\'failed\')').run(final, timestamp(), runId);
        const introduced = db.prepare("SELECT COUNT(DISTINCT e.finding_id) AS n FROM security_lifecycle_events e JOIN security_findings f ON f.id=e.finding_id WHERE e.run_id=? AND f.domain='security' AND (e.from_state IS NULL OR e.to_state='regressed')").get(runId).n;
        if (run.kind !== 'ambient' || introduced > 0) {
          const message = run.kind === 'ambient'
            ? `Quick checks found ${introduced} new or recurring security ${introduced === 1 ? 'finding' : 'findings'}. Open Security to review.`
            : run.kind === 'targeted'
              ? `Targeted Security verification ${final === 'completed' ? 'finished' : 'finished with coverage gaps'}. Review the finding before treating it as resolved.`
              : `Security audit ${final === 'completed' ? 'finished' : final === 'cancelled' ? 'stopped; partial results were kept' : 'finished with coverage gaps'}. Open Security to review the results.`;
          notifications.recordSecurityNotification({ key: `run:${runId}`, type: final === 'completed' && !introduced ? 'info' : 'warning', message, runId, findingId: run.target_finding_id, project: run.kind === 'ambient' ? projectId : null });
        }
      }
      return seen.size;
    });
    tx();
    return { idempotent: false, ignored: false, run: rowRun(db.prepare('SELECT * FROM security_runs WHERE id = ?').get(runId)), project: db.prepare('SELECT * FROM security_run_projects WHERE run_id = ? AND project_id = ?').get(runId, projectId) };
  }

  function listFindings({ projectId = null, project = null, baselineId = null, runId = null, state = null, severity = null, domain = null, includeSetAside = false, limit = 100 } = {}) {
    projectId = projectId || project;
    const where = []; const args = [];
    if (projectId) { where.push('f.project_id = ?'); args.push(projectId); }
    if (baselineId) { where.push('s.baseline_id = ?'); args.push(baselineId); }
    if (state) { where.push('s.state = ?'); args.push(state); }
    if (severity) { where.push('f.severity = ?'); args.push(severity); }
    if (domain) { where.push('f.domain = ?'); args.push(domain); }
    if (runId) {
      // A series' last_seen_run_id also advances when a later scan verifies a
      // finding absent. Scope result pages to the positive observations saved
      // by this exact run so resolved or coverage-preserved history is not
      // presented as something the run found.
      const observedIds = new Set();
      for (const row of db.prepare('SELECT project_id, result_json FROM security_run_projects WHERE run_id = ?').all(runId)) {
        const result = parse(row.result_json, {});
        for (const finding of Array.isArray(result.findings) ? result.findings : []) observedIds.add(findingIdentity(row.project_id, finding));
      }
      if (!observedIds.size) return [];
      const ids = [...observedIds].slice(0, Math.max(1, Math.min(500, Number(limit) || 100)));
      where.push(`f.id IN (${ids.map(() => '?').join(',')})`);
      args.push(...ids);
    }
    const rows = db.prepare(`SELECT f.*, s.baseline_id, s.state, s.first_seen_run_id, s.last_seen_run_id, s.first_seen_at, s.last_seen_at, s.open_since, s.dwell_ms, s.rotation_required, s.rotation_confirmed FROM security_findings f JOIN security_finding_series s ON s.finding_id = f.id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY CASE f.severity WHEN 'urgent' THEN 0 WHEN 'important' THEN 1 ELSE 2 END, f.updated_at DESC LIMIT ?`).all(...args, Math.max(1, Math.min(500, Number(limit) || 100)));
    return rows.filter((row) => includeSetAside || !latestTriage(db, row.id) || latestTriage(db, row.id).kind === 'restored').map((row) => rowFinding(db, row));
  }

  function getFinding(id, { baselineId = null } = {}) {
    const row = baselineId
      ? db.prepare('SELECT f.*, s.baseline_id FROM security_findings f JOIN security_finding_series s ON s.finding_id=f.id WHERE f.id=? AND s.baseline_id=?').get(id, baselineId)
      : db.prepare('SELECT * FROM security_findings WHERE id = ?').get(id);
    return rowFinding(db, row);
  }

  function triageFinding(id, decision = {}) {
    const finding = db.prepare('SELECT * FROM security_findings WHERE id = ?').get(id);
    if (!finding) { const error = new Error('finding not found'); error.code = 'FINDING_NOT_FOUND'; error.status = 404; throw error; }
    if (!['not_problem', 'risk_accepted', 'deferred'].includes(decision.kind)) throw new Error('invalid triage kind');
    if (!text(decision.reason) || !text(decision.actor)) throw new Error('triage reason and actor are required');
    if (decision.suppressPattern === true && decision.kind !== 'not_problem') {
      const error = new Error('Future pattern suppression is available only for findings marked not a problem.'); error.code = 'SUPPRESSION_NOT_ELIGIBLE'; error.status = 400; throw error;
    }
    if (decision.suppressPattern === true && !suppressionEligible(finding)) {
      const error = new Error('This finding cannot suppress future matches.'); error.code = 'SUPPRESSION_NOT_ELIGIBLE'; error.status = 400; throw error;
    }
    const at = timestamp();
    const safeReason = scrubSecurity(text(decision.reason));
    const safeNotes = decision.notes ? scrubSecurity(text(decision.notes)) : null;
    const safeActor = scrubSecurity(text(decision.actor));
    db.transaction(() => {
      const inserted = db.prepare(`INSERT INTO security_triage
        (finding_id, kind, reason, notes, actor, return_at, suppress_pattern, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, decision.kind, safeReason, safeNotes, safeActor, decision.returnAt || null, decision.suppressPattern === true ? 1 : 0, at);
      if (decision.suppressPattern !== true) return;
      const scanner = text(finding.scanner || SCANNER_FOR_TYPE[finding.type]);
      const previous = db.prepare(`SELECT * FROM security_pattern_suppressions
        WHERE enabled = 1 AND project_id = ? AND path = ? AND type = ? AND rule_id = ? AND (scanner = ? OR scanner IS NULL OR scanner = '')
        ORDER BY created_at DESC LIMIT 1`).get(finding.project_id, pathKey(finding.path), finding.type, finding.rule_id, scanner);
      if (previous) db.prepare('UPDATE security_pattern_suppressions SET enabled = 0, disabled_at = COALESCE(disabled_at, ?), disabled_by = COALESCE(disabled_by, ?) WHERE id = ?').run(at, safeActor, previous.id);
      const policyId = newId();
      db.prepare(`INSERT INTO security_pattern_suppressions
        (id, source_finding_id, source_decision_id, project_id, path, scanner, type, rule_id, enabled, actor, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`).run(policyId, id, inserted.lastInsertRowid, finding.project_id, pathKey(finding.path), scanner, finding.type, finding.rule_id, safeActor, safeReason, at);
      db.prepare('UPDATE security_triage SET pattern_suppression_id = ? WHERE id = ?').run(policyId, inserted.lastInsertRowid);
    })();
    return getFinding(id);
  }

  function restoreFinding(id, { actor = 'user' } = {}) {
    if (!getFinding(id)) { const error = new Error('finding not found'); error.code = 'FINDING_NOT_FOUND'; error.status = 404; throw error; }
    const previous = latestTriage(db, id); const at = timestamp();
    db.transaction(() => {
      if (previous?.inherited_from != null && previous.pattern_suppression_id) {
        db.prepare('INSERT OR IGNORE INTO security_pattern_suppression_exclusions (finding_id, suppression_id, created_at) VALUES (?, ?, ?)').run(id, previous.pattern_suppression_id, at);
      }
      // Restoring the source decision turns the future-match policy off too;
      // inherited records keep their original audit history and remain set
      // aside until independently restored.
      db.prepare('UPDATE security_pattern_suppressions SET enabled = 0, disabled_at = COALESCE(disabled_at, ?), disabled_by = COALESCE(disabled_by, ?) WHERE source_finding_id = ? AND enabled = 1').run(at, scrubSecurity(text(actor)), id);
      db.prepare('INSERT INTO security_triage (finding_id, kind, reason, actor, created_at) VALUES (?, \'restored\', \'put back\', ?, ?)').run(id, scrubSecurity(text(actor)), at);
    })();
    return getFinding(id);
  }

  function disablePatternSuppression(findingId, { actor = 'user' } = {}) {
    if (!getFinding(findingId)) { const error = new Error('finding not found'); error.code = 'FINDING_NOT_FOUND'; error.status = 404; throw error; }
    const latest = latestTriage(db, findingId);
    const policy = (latest?.pattern_suppression_id
      ? db.prepare('SELECT * FROM security_pattern_suppressions WHERE id = ?').get(latest.pattern_suppression_id)
      : db.prepare('SELECT * FROM security_pattern_suppressions WHERE source_finding_id = ? ORDER BY created_at DESC LIMIT 1').get(findingId));
    if (!policy) { const error = new Error('pattern suppression not found'); error.code = 'SUPPRESSION_NOT_FOUND'; error.status = 409; throw error; }
    const safeActor = scrubSecurity(text(actor)); if (!safeActor) throw new Error('suppression actor is required');
    const at = timestamp();
    db.prepare('UPDATE security_pattern_suppressions SET enabled = 0, disabled_at = COALESCE(disabled_at, ?), disabled_by = COALESCE(disabled_by, ?) WHERE id = ?').run(at, safeActor, policy.id);
    return getFinding(findingId);
  }

  function markFixed(id, { actor = 'user', evidence = null, notes = null } = {}) {
    const finding = db.prepare('SELECT * FROM security_findings WHERE id = ?').get(id); if (!finding) throw new Error('finding not found');
    const baseline = db.prepare('SELECT baseline_id FROM security_finding_series WHERE finding_id = ? ORDER BY last_seen_at DESC LIMIT 1').get(id); if (!baseline) throw new Error('finding series not found');
    const safeActor = scrubSecurity(text(actor));
    const safeEvidence = evidence ? scrubSecurity(text(evidence).slice(0, 1000)) : null;
    const safeNotes = notes ? scrubSecurity(text(notes).slice(0, 1000)) : null;
    transitionSeries(id, baseline.baseline_id, 'marked-resolved', { reason: 'user marked fixed; awaiting re-scan', actor: safeActor, rotationRequired: finding.type === 'secret' });
    db.prepare('INSERT INTO security_fix_marks (finding_id, baseline_id, actor, evidence, notes, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, baseline.baseline_id, safeActor, safeEvidence, safeNotes, timestamp());
    return { ...getFinding(id), markEvidence: evidence ? text(evidence).slice(0, 1000) : null, notes: notes ? text(notes).slice(0, 1000) : null };
  }

  function recordRotation(id, { actor = 'user', credentialRef = null, notes = null } = {}) {
    const finding = db.prepare('SELECT * FROM security_findings WHERE id = ?').get(id); if (!finding) throw new Error('finding not found');
    if (finding.type !== 'secret') throw new Error('rotation applies only to secret findings');
    const at = timestamp();
    db.transaction(() => {
      db.prepare('INSERT INTO security_rotations (finding_id, actor, credential_ref, notes, created_at) VALUES (?, ?, ?, ?, ?)').run(id, scrubSecurity(text(actor)), credentialRef ? scrubSecurity(text(credentialRef).slice(0, 200)) : null, notes ? scrubSecurity(text(notes).slice(0, 1000)) : null, at);
      for (const series of db.prepare('SELECT * FROM security_finding_series WHERE finding_id = ?').all(id)) {
        let dwell = Number(series.dwell_ms || 0);
        let openSince = series.open_since;
        // Rotation alone does not remove the source finding. Close each
        // baseline's own interval only once its code was independently checked.
        if (series.state === 'verified-resolved' && openSince) {
          dwell += Math.max(0, Date.parse(at) - Date.parse(openSince));
          openSince = null;
        }
        db.prepare('UPDATE security_finding_series SET rotation_confirmed = 1, open_since = ?, dwell_ms = ? WHERE finding_id = ? AND baseline_id = ?').run(openSince, dwell, id, series.baseline_id);
      }
    })();
    return getFinding(id);
  }

  function fixRecord(row) {
    if (!row) return null;
    const payload = parse(row.payload_json, {});
    const { payload_json: _payloadJson, ...columns } = row;
    return {
      ...payload,
      ...columns,
      findingId: row.finding_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      version: Number(row.version || 0),
    };
  }

  function createFix(input = {}) {
    if (!input.findingId) throw new Error('fix requires findingId');
    if (!getFinding(input.findingId)) throw new Error('finding not found');
    const id = input.id || newId(); const at = timestamp();
    const safeInput = scrubSecurity(input);
    db.prepare('INSERT INTO security_fixes (id, finding_id, type, status, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, input.findingId, text(input.type, 'code'), text(input.status, 'draft'), json(safeInput), at, at);
    return getFix(id);
  }
  function getFix(id) { return fixRecord(db.prepare('SELECT * FROM security_fixes WHERE id = ?').get(id)); }
  function listFixes({ findingId = null, status = null, limit = 100 } = {}) {
    const where = []; const args = []; if (findingId) { where.push('finding_id = ?'); args.push(findingId); } if (status) { where.push('status = ?'); args.push(status); }
    return db.prepare(`SELECT * FROM security_fixes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC LIMIT ?`).all(...args, Number(limit) || 100).map(fixRecord);
  }
  function updateFix(id, patch = {}, { expectedVersion = null } = {}) {
    const row = db.prepare('SELECT * FROM security_fixes WHERE id = ?').get(id); if (!row) throw new Error('fix not found');
    if (expectedVersion != null && Number(expectedVersion) !== Number(row.version)) { const e = new Error('fix version conflict'); e.code = 'VERSION_CONFLICT'; throw e; }
    const safePatch = scrubSecurity(patch);
    const payload = { ...parse(row.payload_json, {}), ...safePatch }; const at = timestamp();
    db.prepare('UPDATE security_fixes SET type = ?, status = ?, payload_json = ?, version = version + 1, updated_at = ? WHERE id = ?').run(text(safePatch.type, row.type), text(safePatch.status, row.status), json(payload), at, id);
    return getFix(id);
  }

  function getTrends({ baselineId, projectId = null, limit = 200 } = {}) {
    const rows = db.prepare(`SELECT * FROM security_trend_points WHERE baseline_id = ? ${projectId ? 'AND project_id = ?' : ''} ORDER BY created_at ASC LIMIT ?`).all(...(projectId ? [baselineId, projectId] : [baselineId]), Number(limit) || 200);
    const seams = db.prepare('SELECT * FROM security_baseline_seams WHERE to_baseline_id = ? OR from_baseline_id = ? ORDER BY created_at').all(baselineId, baselineId);
    return { baselineId, points: rows.map((row) => ({ ...row, coverage: parse(row.coverage_json, []) })), seams };
  }

  function listBaselines({ status = 'active', limit = 100 } = {}) {
    const rows = status == null
      ? db.prepare('SELECT * FROM security_baselines ORDER BY updated_at DESC LIMIT ?').all(Number(limit) || 100)
      : db.prepare('SELECT * FROM security_baselines WHERE status = ? ORDER BY updated_at DESC LIMIT ?').all(status, Number(limit) || 100);
    return rows.map((row) => ({ ...row, scope: parse(row.scope_json, {}) }));
  }

  function getFleetRepeats({ baselineId = null, projectId = null } = {}) {
    const where = ['s.state IN (\'open\',\'regressed\',\'marked-resolved\')']; const args = [];
    if (baselineId) { where.push('s.baseline_id = ?'); args.push(baselineId); }
    if (projectId) { where.push('f.project_id = ?'); args.push(projectId); }
    where.push("f.domain = 'security'");
    return db.prepare(`SELECT f.fleet_id AS fleetId, f.type, f.rule_id AS ruleId, COUNT(DISTINCT f.project_id) AS projectCount, GROUP_CONCAT(DISTINCT f.project_id) AS projects FROM security_findings f JOIN security_finding_series s ON s.finding_id = f.id WHERE ${where.join(' AND ')} GROUP BY f.fleet_id, f.type, f.rule_id HAVING COUNT(DISTINCT f.project_id) > 1 ORDER BY projectCount DESC`).all(...args).map((row) => ({ ...row, projects: row.projects ? row.projects.split(',') : [] }));
  }

  function createPlan({ runId, baselineId, phases = [], summary = '' } = {}) {
    if (!runId || !baselineId) throw new Error('plan requires runId and baselineId');
    const run = db.prepare('SELECT baseline_id FROM security_runs WHERE id = ?').get(runId);
    if (!run) throw new Error('run not found');
    if (run.baseline_id !== baselineId || !getBaseline(baselineId)) throw new Error('plan baseline does not match run');
    const id = newId(); const at = timestamp(); const plan = { summary: text(summary), phases: Array.isArray(phases) ? phases : [] };
    db.prepare('INSERT INTO security_plans (id, run_id, baseline_id, plan_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, runId, baselineId, json(plan), at, at);
    return { id, runId, baselineId, status: 'draft', version: 0, ...plan, createdAt: at, updatedAt: at };
  }

  function getPlan(id) { const row = db.prepare('SELECT * FROM security_plans WHERE id = ?').get(id); if (!row) return null; const plan = parse(row.plan_json, {}); return { ...row, runId: row.run_id, baselineId: row.baseline_id, plan, ...plan, version: Number(row.version) }; }

  function listPlans({ runId = null, baselineId = null, status = null, limit = 100 } = {}) {
    const where = []; const args = [];
    if (runId) { where.push('run_id = ?'); args.push(runId); }
    if (baselineId) { where.push('baseline_id = ?'); args.push(baselineId); }
    if (status) { where.push('status = ?'); args.push(status); }
    const rows = db.prepare(`SELECT id FROM security_plans ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC LIMIT ?`).all(...args, Math.max(1, Math.min(500, Number(limit) || 100)));
    return rows.map((row) => getPlan(row.id));
  }

  function updatePlan(planId, patch = {}, { expectedVersion = null } = {}) {
    const row = db.prepare('SELECT * FROM security_plans WHERE id = ?').get(planId); if (!row) throw new Error('plan not found');
    if (expectedVersion != null && Number(expectedVersion) !== Number(row.version)) { const e = new Error('plan version conflict'); e.code = 'VERSION_CONFLICT'; throw e; }
    const plan = { ...parse(row.plan_json, {}), ...patch }; const at = timestamp();
    db.prepare('UPDATE security_plans SET plan_json = ?, version = version + 1, updated_at = ? WHERE id = ?').run(json(plan), at, planId);
    return getPlan(planId);
  }

  function updatePlanStep(planId, stepNumber, patch = {}, { expectedVersion = null } = {}) {
    const row = db.prepare('SELECT * FROM security_plans WHERE id = ?').get(planId); if (!row) throw new Error('plan not found');
    if (row.status !== 'draft' && row.status !== 'campaign') throw new Error('plan is closed');
    if (expectedVersion != null && Number(expectedVersion) !== Number(row.version)) { const e = new Error('plan version conflict'); e.code = 'VERSION_CONFLICT'; throw e; }
    const plan = parse(row.plan_json, {}); let found = false;
    for (const phase of (plan.phases || [])) for (const step of (phase.steps || [])) if (Number(step.n) === Number(stepNumber)) { Object.assign(step, patch); found = true; }
    if (!found) throw new Error('plan step not found');
    db.prepare('UPDATE security_plans SET plan_json = ?, version = version + 1, updated_at = ? WHERE id = ?').run(json(plan), timestamp(), planId);
    return getPlan(planId);
  }

  function startCampaign(planId, { actor = 'user' } = {}) {
    const row = db.prepare('SELECT * FROM security_plans WHERE id = ?').get(planId); if (!row) throw new Error('plan not found');
    db.prepare('UPDATE security_plans SET status = \'campaign\', version = version + 1, updated_at = ? WHERE id = ? AND status = \'draft\'').run(timestamp(), planId);
    return { ...getPlan(planId), startedBy: text(actor) };
  }

  function setCampaignStatus(planId, status) {
    if (!['campaign', 'paused'].includes(status)) throw new Error('invalid campaign status');
    const row = db.prepare('SELECT * FROM security_plans WHERE id = ?').get(planId); if (!row) throw new Error('plan not found');
    if (status === 'paused' && !['campaign', 'paused'].includes(row.status)) throw new Error('plan is not an active campaign');
    if (status === 'campaign' && !['draft', 'campaign', 'paused'].includes(row.status)) throw new Error('plan is not an active campaign');
    db.prepare('UPDATE security_plans SET status = ?, version = version + 1, updated_at = ? WHERE id = ?').run(status, timestamp(), planId);
    return getPlan(planId);
  }

  function buildPlanMarkdown(planId) {
    const plan = getPlan(planId); if (!plan) throw new Error('plan not found');
    const lines = ['# Orbit Security Fix Plan', '', plan.plan.summary || 'A reviewed, sequenced plan for the findings in this audit.', ''];
    for (const phase of plan.plan.phases || []) {
      lines.push(`## ${text(phase.label, 'Phase')}`, '', text(phase.why), '');
      for (const step of phase.steps || []) {
        lines.push(`${step.n}. ${text(step.title, 'Security fix')}${step.who ? ` — ${step.who}` : ''}`);
        if (step.note) lines.push(`   ${text(step.note)}`);
        if (step.failure) lines.push(`   If it goes wrong: ${text(step.failure)}`);
        if (Array.isArray(step.findings) && step.findings.length) lines.push(`   Findings: ${step.findings.join(', ')}`);
        lines.push('');
      }
    }
    lines.push('_No score or grade is implied. Absence of a finding is not a guarantee._');
    return lines.join('\n');
  }

  function createSchedule({ baselineId, cadence = 'weekly', nextRunAt, enabled = true } = {}) {
    if (!baselineId || !nextRunAt) throw new Error('schedule requires baselineId and nextRunAt');
    if (!getBaseline(baselineId)) throw new Error('baseline not found');
    const id = newId(); const at = timestamp();
    db.prepare('INSERT INTO security_schedules (id, baseline_id, cadence, next_run_at, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, baselineId, text(cadence), new Date(nextRunAt).toISOString(), enabled ? 1 : 0, at, at);
    return getSchedule(id);
  }
  function getSchedule(id) { const row = db.prepare('SELECT * FROM security_schedules WHERE id = ?').get(id); return row ? { ...row, enabled: !!row.enabled, version: Number(row.version) } : null; }
  function listSchedules({ enabled = null } = {}) { const rows = db.prepare(`SELECT * FROM security_schedules ${enabled == null ? '' : 'WHERE enabled = ?'} ORDER BY next_run_at`).all(...(enabled == null ? [] : [enabled ? 1 : 0])); return rows.map((row) => ({ ...row, enabled: !!row.enabled, version: Number(row.version) })); }
  function updateSchedule(id, patch = {}, { expectedVersion = null } = {}) {
    const row = db.prepare('SELECT * FROM security_schedules WHERE id = ?').get(id); if (!row) throw new Error('schedule not found');
    if (expectedVersion != null && Number(expectedVersion) !== Number(row.version)) { const e = new Error('schedule version conflict'); e.code = 'VERSION_CONFLICT'; throw e; }
    db.prepare('UPDATE security_schedules SET cadence = ?, next_run_at = ?, enabled = ?, version = version + 1, updated_at = ? WHERE id = ?').run(text(patch.cadence, row.cadence), patch.nextRunAt ? new Date(patch.nextRunAt).toISOString() : row.next_run_at, patch.enabled == null ? row.enabled : (patch.enabled ? 1 : 0), timestamp(), id);
    return getSchedule(id);
  }
  function disableSchedule(id, { actor = 'user' } = {}) { const result = updateSchedule(id, { enabled: false }); return { ...result, disabledBy: text(actor) }; }
  function claimDueSchedules({ at = timestamp(), limit = 10, leaseMs = 60_000 } = {}) {
    const nowDate = new Date(at); const until = new Date(nowDate.getTime() + leaseMs).toISOString(); const claimed = [];
    const tx = db.transaction(() => {
      const rows = db.prepare('SELECT * FROM security_schedules WHERE enabled = 1 AND next_run_at <= ? AND (lease_until IS NULL OR lease_until <= ?) ORDER BY next_run_at LIMIT ?').all(nowDate.toISOString(), nowDate.toISOString(), Number(limit) || 10);
      for (const row of rows) { const leaseId = newId(); const changed = db.prepare('UPDATE security_schedules SET lease_id = ?, lease_until = ?, updated_at = ? WHERE id = ? AND enabled = 1 AND (lease_until IS NULL OR lease_until <= ?)').run(leaseId, until, timestamp(), row.id, nowDate.toISOString()); if (changed.changes) claimed.push({ ...getSchedule(row.id), leaseId }); }
    });
    tx(); return claimed;
  }

  function issueApprovalReceipt({ findingId, previewId, previewHash, scopeHash, actor, expiresAt } = {}) {
    if (!findingId || !previewId || !previewHash || !scopeHash || !actor || !expiresAt) throw new Error('approval receipt fields are required');
    const id = newId(); const at = timestamp(); db.prepare('INSERT INTO security_approval_receipts (id, finding_id, preview_id, preview_hash, scope_hash, actor, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, findingId, previewId, previewHash, scopeHash, text(actor), new Date(expiresAt).toISOString(), at); return getApprovalReceipt(id);
  }
  function getApprovalReceipt(id) { const row = db.prepare('SELECT * FROM security_approval_receipts WHERE id = ?').get(id); return row || null; }
  function consumeApprovalReceipt(id, { executionId, previewHash, scopeHash, at = timestamp() } = {}) {
    const row = getApprovalReceipt(id); if (!row) throw new Error('approval receipt not found');
    if (row.status !== 'issued' || new Date(row.expires_at) <= new Date(at)) { const e = new Error('approval receipt expired or already used'); e.code = 'APPROVAL_INVALID'; throw e; }
    if (row.preview_hash !== previewHash || row.scope_hash !== scopeHash) { const e = new Error('approval receipt scope changed'); e.code = 'APPROVAL_SCOPE_CHANGED'; throw e; }
    const changed = db.prepare('UPDATE security_approval_receipts SET status = \'consumed\', execution_id = ?, consumed_at = ? WHERE id = ? AND status = \'issued\'').run(text(executionId), at, id); if (!changed.changes) { const e = new Error('approval receipt already consumed'); e.code = 'APPROVAL_INVALID'; throw e; }
    return getApprovalReceipt(id);
  }
  function invalidateApprovalReceipt(id, { actor = 'system' } = {}) { db.prepare('UPDATE security_approval_receipts SET status = \'invalidated\' WHERE id = ? AND status = \'issued\'').run(id); return { ...getApprovalReceipt(id), invalidatedBy: text(actor) }; }
  function recordFixOutcome(receiptId, outcome = {}) { if (!getApprovalReceipt(receiptId)) throw new Error('approval receipt not found'); const at = timestamp(); db.prepare('INSERT INTO security_fix_outcomes (receipt_id, outcome, commit_hash, tests_json, files_json, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(receiptId, text(outcome.outcome), outcome.commitHash || null, json(outcome.tests || null), json(outcome.files || null), outcome.detail ? text(outcome.detail).slice(0, 1000) : null, at); return { receiptId, ...outcome, createdAt: at }; }

  function claimAmbientRevision(project, commit) {
    const projectId = text(project); const revision = text(commit);
    if (!projectId || !revision) throw new Error('ambient revision requires project and commit');
    const runId = newId(); const at = timestamp();
    const inserted = db.prepare('INSERT OR IGNORE INTO security_ambient_revisions (project_id, commit_hash, run_id, created_at) VALUES (?, ?, ?, ?)').run(projectId, revision, runId, at);
    const row = db.prepare('SELECT project_id, commit_hash, run_id, created_at FROM security_ambient_revisions WHERE project_id = ? AND commit_hash = ?').get(projectId, revision);
    return { claimed: !!inserted.changes, runId: row?.run_id || null, project: projectId, commit: revision, createdAt: row?.created_at || at };
  }

  function finishAmbientRevision(project, commit, runId) {
    const row = db.prepare('SELECT project_id, commit_hash, run_id, created_at FROM security_ambient_revisions WHERE project_id = ? AND commit_hash = ?').get(text(project), text(commit));
    if (!row || (runId && row.run_id !== runId)) return { finished: false, runId: row?.run_id || null };
    return { finished: true, runId: row.run_id, project: row.project_id, commit: row.commit_hash, createdAt: row.created_at };
  }

  function getPreferences() {
    const row = db.prepare('SELECT payload_json FROM security_preferences WHERE id = 1').get();
    const saved = parse(row?.payload_json, {});
    return { haltOnSecretIntroduction: saved.haltOnSecretIntroduction === true, haltOnCostAutomationIntroduction: saved.haltOnCostAutomationIntroduction === true };
  }

  function updatePreferences(patch = {}) {
    if (patch.haltOnSecretIntroduction !== undefined && typeof patch.haltOnSecretIntroduction !== 'boolean') throw new Error('haltOnSecretIntroduction must be boolean');
    if (patch.haltOnCostAutomationIntroduction !== undefined && typeof patch.haltOnCostAutomationIntroduction !== 'boolean') throw new Error('haltOnCostAutomationIntroduction must be boolean');
    const next = { ...getPreferences(), ...(patch.haltOnSecretIntroduction === undefined ? {} : { haltOnSecretIntroduction: patch.haltOnSecretIntroduction }), ...(patch.haltOnCostAutomationIntroduction === undefined ? {} : { haltOnCostAutomationIntroduction: patch.haltOnCostAutomationIntroduction }) };
    db.prepare('INSERT INTO security_preferences (id, payload_json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at').run(json(next), timestamp());
    return next;
  }

  function getCostPolicy(projectId) {
    const row=db.prepare('SELECT * FROM security_project_settings WHERE project_id = ?').get(text(projectId));
    return {automationPolicy:row?.automation_policy || 'automatic',thresholds:parse(row?.cost_thresholds_json,{})};
  }

  function getCostWatchSettings(projectId) {
    const row=db.prepare('SELECT cost_watch_json FROM security_project_settings WHERE project_id = ?').get(text(projectId));
    return normalizeCostWatchSettings(parse(row?.cost_watch_json, {}));
  }

  function updateCostWatchSettings(projectId, input = {}) {
    const settings=normalizeCostWatchSettings(input);
    db.prepare(`INSERT INTO security_project_settings (project_id, automation_policy, cost_thresholds_json, cost_watch_json, updated_at) VALUES (?, 'automatic', '{}', ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET cost_watch_json=excluded.cost_watch_json,updated_at=excluded.updated_at`).run(text(projectId),json(settings),timestamp());
    return settings;
  }

  function updateCostPolicy(projectId, input = {}) {
    const policy=text(input.automationPolicy);
    if(!['automatic','manual-only'].includes(policy)) throw new Error('invalid automation policy');
    const allowed=new Set(['scheduleImportant','scheduleUrgent','matrixFanout','databasePollMs']);
    const thresholds=input.thresholds == null ? getCostPolicy(projectId).thresholds : input.thresholds;
    if(!thresholds || Array.isArray(thresholds) || typeof thresholds!=='object' || Object.keys(thresholds).some(key=>!allowed.has(key)) || Object.values(thresholds).some(value=>!Number.isInteger(Number(value))||Number(value)<=0) || (thresholds.scheduleImportant && thresholds.scheduleUrgent && Number(thresholds.scheduleUrgent)<=Number(thresholds.scheduleImportant))) throw new Error('invalid cost thresholds');
    db.prepare(`INSERT INTO security_project_settings (project_id, automation_policy, cost_thresholds_json, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET automation_policy=excluded.automation_policy,cost_thresholds_json=excluded.cost_thresholds_json,updated_at=excluded.updated_at`).run(text(projectId),policy,json(thresholds),timestamp());
    return getCostPolicy(projectId);
  }

  // A short SQLite read transaction fixes one cutoff; no transaction survives delivery.
  function evidenceSnapshot(id, authorize) {
    return db.transaction(() => {
      const run = db.prepare('SELECT * FROM security_runs WHERE id=?').get(id);
      if (!run) throw Object.assign(new Error('Audit not found.'), {status:404,code:'not_found'});
      const scope = JSON.parse(run.scope_json);
      const baseline = db.prepare('SELECT * FROM security_baselines WHERE id=?').get(run.baseline_id);
      const projects = db.prepare('SELECT * FROM security_run_projects WHERE run_id=? ORDER BY project_id').all(id);
      const target = run.target_finding_id ? db.prepare('SELECT project_id FROM security_findings WHERE id=?').get(run.target_finding_id) : null;
      authorize([...new Set([...scope.projectIds, ...JSON.parse(baseline.scope_json).projectIds, ...projects.map(p=>p.project_id), ...(target?[target.project_id]:[])])]);
      if(JSON.stringify([...scope.projectIds].sort())!==JSON.stringify(projects.map(p=>p.project_id).sort()))throw Object.assign(new Error('Incomplete persisted evidence scope.'),{status:409,code:'evidence_incomplete'});
      if (!TERMINAL_RUN_STATES.has(run.status)) throw Object.assign(new Error('Export requires a terminal audit.'), {status:409,code:'active_run'});
      const associated = table => db.prepare(`SELECT t.* FROM ${table} t JOIN security_finding_series s ON s.finding_id=t.finding_id
        WHERE s.baseline_id=? AND EXISTS (SELECT 1 FROM security_run_projects p WHERE p.run_id=? AND p.project_id=(SELECT project_id FROM security_findings WHERE id=t.finding_id)) ORDER BY t.id`).all(run.baseline_id,id);
      const receipts = associated('security_approval_receipts');
      const outcomes = db.prepare(`SELECT o.* FROM security_fix_outcomes o JOIN security_approval_receipts r ON r.id=o.receipt_id
        JOIN security_finding_series s ON s.finding_id=r.finding_id WHERE s.baseline_id=? ORDER BY o.id`).all(run.baseline_id);
      return {run,baseline,projects,cutoff:timestamp(),events:associated('security_lifecycle_events'),triage:associated('security_triage'),
        marks:associated('security_fix_marks'),rotations:associated('security_rotations'),fixes:associated('security_fixes'),receipts,outcomes};
    }).deferred();
  }

  return {
    evidenceSnapshot,
    ...assessments,
    ...notifications,
    ...costWatch,
    saveFullAudit: (runId, binding) => {
      db.prepare('INSERT INTO security_full_audits (run_id,binding_json) VALUES (?,?) ON CONFLICT(run_id) DO UPDATE SET binding_json=excluded.binding_json').run(runId,json(binding));
      return binding;
    },
    getFullAudit: runId => parse(db.prepare('SELECT binding_json FROM security_full_audits WHERE run_id=?').get(runId)?.binding_json,null),
    listFullAudits: ({after='',limit=100}={}) => db.prepare('SELECT binding_json FROM security_full_audits WHERE run_id > ? ORDER BY run_id LIMIT ?').all(after,Math.max(1,Math.min(500,Number(limit)||100))).map(row=>parse(row.binding_json,null)).filter(Boolean),
    createRun, getRun: (id) => {
      const run = rowRun(db.prepare('SELECT * FROM security_runs WHERE id = ?').get(id)); if (!run) return null;
      const projects = db.prepare('SELECT * FROM security_run_projects WHERE run_id = ? ORDER BY project_id').all(id).map((row) => ({ ...row, coverage: parse(row.coverage_json, []), surfaces: parse(row.surfaces_json, []), result: parse(row.result_json, null) }));
      return { ...run, projects, results: projects, coverage: projects.flatMap((row) => row.coverage.map((entry) => ({ ...entry, project: row.project_id }))) };
    }, listRuns: ({ status = null, baselineId = null, projectId = null, limit = 100 } = {}) => {
      const where = []; const args = []; if (status) { where.push('r.status = ?'); args.push(status); } if (baselineId) { where.push('r.baseline_id = ?'); args.push(baselineId); } if (projectId) { where.push('EXISTS (SELECT 1 FROM security_run_projects p WHERE p.run_id = r.id AND p.project_id = ?)'); args.push(projectId); }
      return db.prepare(`SELECT r.* FROM security_runs r ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.created_at DESC LIMIT ?`).all(...args, Number(limit) || 100).map(rowRun);
    }, listCoverage: (runId) => db.prepare('SELECT project_id AS project, coverage_json, surfaces_json, status FROM security_run_projects WHERE run_id = ? ORDER BY project_id').all(runId).map((row) => ({ ...row, coverage: parse(row.coverage_json, []), surfaces: parse(row.surfaces_json, []) })), updateRun, ensureBaseline, getBaseline, listBaselines, reconcileProjectResult, getRunProject: (runId, projectId) => db.prepare('SELECT * FROM security_run_projects WHERE run_id = ? AND project_id = ?').get(runId, projectId), listFindings, getFinding, triageFinding, restoreFinding, disablePatternSuppression, markFixed, recordRotation, getTrends, getFleetRepeats, createFix, getFix, updateFix, listFixes, createPlan, getPlan, listPlans, updatePlan, updatePlanStep, startCampaign, setCampaignStatus, buildPlanMarkdown, createSchedule, getSchedule, listSchedules, updateSchedule, disableSchedule, claimDueSchedules, issueApprovalReceipt, getApprovalReceipt, consumeApprovalReceipt, invalidateApprovalReceipt, recordFixOutcome, claimAmbientRevision, finishAmbientRevision, getPreferences, updatePreferences, getCostPolicy, updateCostPolicy, getCostWatchSettings, updateCostWatchSettings,
  };
}

export const securityStoreInternals = Object.freeze({ findingIdentity, fleetIdentity, occurrenceIdentity, scopeValue, suppressionEligible });
