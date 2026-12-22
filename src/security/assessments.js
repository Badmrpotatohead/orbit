import { ASVS_VERSION, getSecurityChecklistCatalog, getSecurityChecklistControl } from './checklist.js';
import { scrubSecurity, securityActor, securityError } from './safety.js';

const STATUSES = new Set(['unassessed', 'needs-work', 'evidence-recorded', 'not-applicable']);

export function createSecurityAssessmentStore(db, { getBaseline, latestRun, now }) {
  db.exec(`CREATE TABLE IF NOT EXISTS security_checklist_evidence (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    baseline_id TEXT NOT NULL REFERENCES security_baselines(id),
    project_id TEXT NOT NULL, standard_version TEXT NOT NULL, control_id TEXT NOT NULL,
    status TEXT NOT NULL, evidence TEXT NOT NULL, actor TEXT NOT NULL,
    run_id TEXT, version INTEGER NOT NULL, created_at TEXT NOT NULL,
    UNIQUE(baseline_id, project_id, standard_version, control_id, version)
  );
  CREATE INDEX IF NOT EXISTS idx_security_checklist_evidence_scope
    ON security_checklist_evidence(baseline_id, project_id, standard_version, control_id, version DESC);`);

  function scope(baselineId, projectId) {
    if (typeof baselineId !== 'string' || typeof projectId !== 'string' || !baselineId || !projectId) throw securityError('Choose an audit and project for this checklist.');
    const baseline = getBaseline(baselineId);
    if (!baseline || !baseline.scope.projectIds.includes(projectId)) throw securityError('Choose a project from this audit.', 'checklist_scope_mismatch', 409);
    return baseline;
  }
  function dto(row, currentRunId) {
    return row ? {
      status: row.status, evidence: row.evidence, actor: row.actor,
      updatedAt: row.created_at, version: row.version, runId: row.run_id,
      stale: row.run_id !== currentRunId,
    } : { status: 'unassessed', evidence: '', actor: null, updatedAt: null, version: 0, runId: null, stale: false };
  }
  function listChecklistAssessments({ baselineId, projectId }) {
    scope(baselineId, projectId);
    const runId = latestRun(baselineId, projectId)?.id || null;
    return db.prepare(`SELECT e.* FROM security_checklist_evidence e
      WHERE e.baseline_id=? AND e.project_id=? AND e.standard_version=?
      AND e.version=(SELECT MAX(p.version) FROM security_checklist_evidence p
        WHERE p.baseline_id=e.baseline_id AND p.project_id=e.project_id
          AND p.standard_version=e.standard_version AND p.control_id=e.control_id)
      ORDER BY e.control_id`).all(baselineId, projectId, ASVS_VERSION)
      .map(row => ({ controlId: row.control_id, ...dto(row, runId) }));
  }
  function getChecklist({ baselineId, projectId, level = 1 }) {
    scope(baselineId, projectId);
    const assessments = new Map(listChecklistAssessments({ baselineId, projectId }).map(row => [row.controlId, row]));
    const data = getSecurityChecklistCatalog({ level });
    return { ...data, baselineId, project: projectId, runId: latestRun(baselineId, projectId)?.id || null,
      controls: data.controls.map(control => ({ ...control, assessment: assessments.get(control.controlId) || dto(null, null) })) };
  }
  // The request body never names its own reviewer; a caller-supplied `actor`
  // field is ignored. Trusted surfaces attribute the review through options.
  function recordChecklistAssessment({ baselineId, projectId, controlId, status, evidence = '', expectedVersion }, { actor = 'operator' } = {}) {
    const reviewer = securityActor(actor);
    scope(baselineId, projectId);
    if (!getSecurityChecklistControl(controlId) || !STATUSES.has(status)) throw securityError('Choose a supported checklist item and review state.');
    if (!Number.isInteger(expectedVersion) || expectedVersion < 0) throw securityError('Reload the checklist before saving your review.', 'VERSION_CONFLICT', 409);
    if (typeof evidence !== 'string' || evidence.length > 8000 || (status !== 'unassessed' && !evidence.trim())) throw securityError('Add evidence or a reason for this review state (up to 8,000 characters).');
    const runId = latestRun(baselineId, projectId)?.id || null;
    if (!runId) throw securityError('Finish an audit before recording checklist evidence.', 'checklist_run_required', 409);
    return db.transaction(() => {
      const current = db.prepare('SELECT * FROM security_checklist_evidence WHERE baseline_id=? AND project_id=? AND standard_version=? AND control_id=? ORDER BY version DESC LIMIT 1').get(baselineId, projectId, ASVS_VERSION, controlId);
      if ((current?.version || 0) !== expectedVersion) throw securityError('This review changed. Reload it before saving.', 'VERSION_CONFLICT', 409);
      const result = db.prepare('INSERT INTO security_checklist_evidence (baseline_id,project_id,standard_version,control_id,status,evidence,actor,run_id,version,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(baselineId, projectId, ASVS_VERSION, controlId, status, scrubSecurity(evidence.trim()), reviewer, runId, expectedVersion + 1, now());
      return { controlId, ...dto(db.prepare('SELECT * FROM security_checklist_evidence WHERE id=?').get(result.lastInsertRowid), runId) };
    })();
  }
  return { listChecklistAssessments, getChecklist, recordChecklistAssessment };
}
