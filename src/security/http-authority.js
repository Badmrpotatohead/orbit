// Read-only scope resolution precedes service construction, scheduling and DTO
// access. Global aggregates/settings require global authority; scoped callers
// must name their selection rather than implicitly selecting every project.
export function assertSecurityHttpAuthority(req, getDb) {
  const scope = (req.tokenEntry || req.cliTokenEntry)?.scope || 'full';
  const deny = () => { throw Object.assign(new Error('Security request is outside the token authority.'),
    { status: 403, code: 'security_scope_denied' }); };
  // Desktop-local or full operator authority only; project and readonly tokens
  // do not gain portable evidence access through an authenticated GET.
  if (req.route?.path === '/api/security/runs/:id/evidence' && scope !== 'full') deny();
  if (scope === 'readonly' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) deny();
  if (!scope.startsWith('project:')) return;
  const project = scope.slice('project:'.length);
  if (!project) deny();
  const selected = value => {
    const list = Array.isArray(value) ? value : [value];
    if (!list.length || list.some(item => typeof item !== 'string' || item !== project)) deny();
  };
  let db;
  const one = (table, id) => {
    if (typeof id !== 'string' || !id) deny();
    try { db ||= getDb(); return db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) || deny(); }
    catch { deny(); }
  };
  const parse = value => { try { return JSON.parse(value); } catch { deny(); } };
  const baseline = id => selected(parse(one('security_baselines', id).scope_json).projectIds);
  const finding = id => selected(one('security_findings', id).project_id);
  const run = id => {
    const row = one('security_runs', id);
    selected(parse(row.scope_json).projectIds);
    if (row.target_finding_id) finding(row.target_finding_id);
    if (row.baseline_id) baseline(row.baseline_id);
  };
  const fix = id => {
    const row = one('security_fixes', id), payload = parse(row.payload_json);
    finding(row.finding_id);
    selected(payload.project);
    if (payload.baselineId) baseline(payload.baselineId);
    // An indirect queue pointer must retain this project's authority too.
    if (payload.queueId) selected(one('prompts', String(payload.queueId)).project);
  };
  const plan = id => {
    const row = one('security_plans', id), payload = parse(row.plan_json);
    run(row.run_id);
    if (row.baseline_id) baseline(row.baseline_id);
    for (const phase of payload.phases || []) for (const step of phase.steps || []) {
      if (step.project) selected(step.project);
      if (step.relatedProjects) selected(step.relatedProjects);
      if (step.batch?.projects) selected(step.batch.projects);
      for (const findingId of [...(step.findings || []), ...(step.relatedFindingIds || [])]) finding(findingId);
      if (step.findingId) finding(step.findingId);
      if (step.fixId) fix(step.fixId);
    }
  };
  const path = req.route?.path || '';
  // These routes either have an explicit project/selection or a persisted
  // subject whose entire lineage must fit the scope. Everything else is global.
  if (path.includes('/projects/:project/')) selected(req.params.project);
  else if (path.startsWith('/api/security/findings/:id')) finding(req.params.id);
  else if (path.startsWith('/api/security/fixes/:id')) fix(req.params.id);
  else if (path.startsWith('/api/security/runs/:id')) run(req.params.id);
  else if (path.startsWith('/api/security/plans/:id')) plan(req.params.id);
  else if (path === '/api/security/runs' || path === '/api/security/schedules' || path === '/api/security/cost-watch/check') selected(req.body?.projects);
  else if (path === '/api/security/plans') run(req.body?.runId);
  else if (path === '/api/security/cost-watch') selected(req.query.project);
  else if (path === '/api/security/checklist' || path === '/api/security/checklist/assessments') {
    selected(req.body?.project || req.query.project);
    baseline(req.body?.baselineId || req.query.baselineId);
  } else if (path === '/api/security/schedules/:id') baseline(one('security_schedules', req.params.id).baseline_id);
  else deny();
  // Bind every supplied project or indirect subject, even if the handler would
  // later ignore it. This also closes alternate body/query selection paths.
  const references = input => {
    for (const [key, value] of Object.entries(input || {})) {
      if (['project', 'projectId', 'projects', 'projectIds'].includes(key)) selected(value);
      else if (key === 'baselineId') baseline(value);
      else if (key === 'runId') run(value);
      else if (key === 'findingId') finding(value);
      else if (key === 'findingIds') { if (!Array.isArray(value)) deny(); value.forEach(finding); }
      else if (key === 'fixId') fix(value);
      else if (key === 'planId') plan(value);
      else if (value && typeof value === 'object') references(value);
    }
  };
  for (const input of [req.body, req.query]) references(input);
}
