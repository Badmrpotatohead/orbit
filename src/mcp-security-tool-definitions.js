// Security MCP tool schemas. Deliberately import-free so authorization and
// effect inventories can reference these names without loading the Security
// service. Handlers live in ./mcp-security-tools.js and call the same service
// and store as src/routes/security.js; see src/security/mcp-parity.json.

const ID = { type: 'string', minLength: 1, maxLength: 200, pattern: '^[A-Za-z0-9_.:-]+$' };
const PROJECT = { type: 'string', minLength: 1, maxLength: 150, description: 'Registered Orbit project slug.' };
const PREVIEW_HASH = { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'The unchanged previewHash returned by the preview you reviewed.' };
const STEP = { type: 'integer', minimum: 1, maximum: 10000, description: 'Campaign step number.' };
const PROFILE = { type: 'string', enum: ['standard', 'deep', 'history', 'full'], description: 'standard (deterministic working tree), history (deterministic Git history), deep (paid model review), or full (explicitly confirmed budgeted coding-agent audit; requires enforced runner policies).' };

function schema(properties, required = []) {
  return { type: 'object', properties, required, additionalProperties: false };
}

const OPERATOR = 'Operator-only; project agents and read-only sessions cannot call Security tools.';
const MUTATION = `${OPERATOR} Mutation: recorded with this MCP session as the actor.`;

export const SECURITY_MCP_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'orbit_security_evidence_export',
    description: `Validate a passive, complete redacted snapshot of a terminal Security run and return its protected HTTP download path. Retrieve using full operator authority; each retrieval takes its own cutoff. No previews or remediation refresh. Integrity does not authenticate the producer or prove scan coverage. ${OPERATOR} Read-only.`,
    inputSchema: schema({run_id:ID},['run_id']),
  },
  {
    name: 'orbit_security_readiness',
    description: `Read deterministic scanner readiness with each tool's status and version, plus model-backed Deep review readiness. Managed tool install, update, and removal remain explicit UI-only actions. ${OPERATOR} Read-only.`,
    inputSchema: schema({
      provider: { type: 'string', enum: ['openai', 'anthropic', 'google', 'deepseek', 'xai'] },
      model: { type: 'string', minLength: 1, maxLength: 120 },
    }),
  },
  {
    name: 'orbit_security_dashboard',
    description: `Read the Security dashboard: registered projects, severity summary, recent audits, plans, schedules, and a bounded finding list with masked evidence. ${OPERATOR} Read-only.`,
    inputSchema: schema({ finding_limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Findings returned (default 50).' } }),
  },
  {
    name: 'orbit_security_cost_watch',
    description: `Read the latest live Vercel, Neon, and GitHub Actions cost-activity checks. Results always include provider, project, status, checkedAt, stale, and finding summaries. Provider enablement and Check now remain UI-only. ${OPERATOR} Read-only.`,
    inputSchema: schema({ projects: { type: 'array', minItems: 1, maxItems: 30, items: PROJECT } }),
  },
  {
    name: 'orbit_security_notifications',
    description: `Read durable Security notifications after a sequence number. ${OPERATOR} Read-only.`,
    inputSchema: schema({
      after: { type: 'integer', minimum: 0, description: 'Return notifications after this sequence (default 0).' },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    }),
  },
  {
    name: 'orbit_security_checklist',
    description: `Read OWASP ASVS 5.0.0 checklist controls and their scoped assessments for one audited project. ${OPERATOR} Read-only.`,
    inputSchema: schema({
      baseline_id: ID,
      project: PROJECT,
      level: { type: 'integer', enum: [1, 2, 3], description: 'Cumulative ASVS level (default 1).' },
      offset: { type: 'integer', minimum: 0, maximum: 1000, description: 'Controls to skip (default 0).' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Controls returned (default 100).' },
    }, ['baseline_id', 'project']),
  },
  {
    name: 'orbit_security_audit_results',
    description: `Read one audit: status, per-project results, coverage gaps, and a bounded finding list. ${OPERATOR} Read-only.`,
    inputSchema: schema({ run_id: ID, finding_limit: { type: 'integer', minimum: 1, maximum: 200 } }, ['run_id']),
  },
  {
    name: 'orbit_security_finding',
    description: `Read one finding with masked occurrences, lifecycle history, triage, and ASVS references. ${OPERATOR} Read-only.`,
    inputSchema: schema({ finding_id: ID }, ['finding_id']),
  },
  {
    name: 'orbit_security_plan',
    description: `Read one fix plan or campaign with projected step states. ${OPERATOR} Read-only.`,
    inputSchema: schema({ plan_id: ID }, ['plan_id']),
  },
  {
    name: 'orbit_security_trends',
    description: `Read Security trend series, unresolved counts, median dwell, regressions, and fleet repeats. ${OPERATOR} Read-only.`,
    inputSchema: schema({}),
  },
  {
    name: 'orbit_security_schedules',
    description: `Read weekly deterministic audit schedules and their comparison scopes. ${OPERATOR} Read-only.`,
    inputSchema: schema({}),
  },
  {
    name: 'orbit_security_fix',
    description: `Read one fix preview and its queue state. ${OPERATOR} Refreshes the stored fix status from the queue authority, so it is classified as a write.`,
    inputSchema: schema({ fix_id: ID }, ['fix_id']),
  },
  {
    name: 'orbit_security_plan_step',
    description: `Read one campaign step with its bound fix or rotation finding. ${OPERATOR} Refreshes the bound fix status from the queue authority, so it is classified as a write.`,
    inputSchema: schema({ plan_id: ID, step: STEP }, ['plan_id', 'step']),
  },
  {
    name: 'orbit_security_audit_start',
    description: `Start one Security audit for registered projects. Only one audit runs at a time. Deep spends model credits. Full uses many sub-agents on the connected account; the provider sees project source, it may take a long time and Orbit has no cost estimate. Full requires confirmed=true and a strict agent-invocation budget after this disclosure. ${MUTATION}`,
    inputSchema: schema({
      projects: { type: 'array', minItems: 1, maxItems: 30, items: PROJECT, description: 'Registered project slugs.' },
      profile: PROFILE,
      provider: { type: 'string', enum: ['openai', 'anthropic', 'google', 'deepseek', 'xai'] },
      model: { type: 'string', minLength: 1, maxLength: 120 },
      baseline_id: ID,
      baseline_policy: { type: 'string', enum: ['join', 'fork', 'seam'] },
      baseline_reason: { type: 'string', minLength: 1, maxLength: 500 },
      breadth: {type:'string',enum:['quick','standard','deep']},
      budget: {type:'integer',minimum:1,description:'Full audit maximum agent invocations across all phases; minimum reserve is six for quick or seven for standard/deep.'},
      confirmed: {type:'boolean',description:'Explicit confirmation of Full audit source disclosure and the selected invocation budget.'},
    }, ['projects']),
  },
  {
    name: 'orbit_security_audit_cancel',
    description: `Cancel a running audit. Cancellation is recorded as cancelled or partial, never as a clean result. ${MUTATION}`,
    inputSchema: schema({ run_id: ID }, ['run_id']),
  },
  {
    name: 'orbit_security_checklist_record',
    description: `Record one ASVS checklist assessment with its current expected_version (optimistic concurrency). ${MUTATION}`,
    inputSchema: schema({
      baseline_id: ID,
      project: PROJECT,
      control_id: { type: 'string', minLength: 1, maxLength: 40 },
      status: { type: 'string', enum: ['unassessed', 'needs-work', 'evidence-recorded', 'not-applicable'] },
      evidence: { type: 'string', maxLength: 8000 },
      expected_version: { type: 'integer', minimum: 0 },
    }, ['baseline_id', 'project', 'control_id', 'status', 'expected_version']),
  },
  {
    name: 'orbit_security_finding_triage',
    description: `Set one finding aside (not a problem, accepted risk, or deferred). Reversible with orbit_security_finding_restore. Future-match suppression requires an explicit suppress_pattern=true and applies only to eligible not-a-problem findings. ${MUTATION}`,
    inputSchema: schema({
      finding_id: ID,
      kind: { type: 'string', enum: ['not_problem', 'risk_accepted', 'deferred'] },
      reason: { type: 'string', minLength: 1, maxLength: 2000 },
      notes: { type: 'string', maxLength: 2000 },
      return_at: { type: 'string', maxLength: 40, description: 'ISO date to revisit; required and in the future for deferred.' },
      suppress_pattern: { type: 'boolean' },
    }, ['finding_id', 'kind', 'reason']),
  },
  {
    name: 'orbit_security_finding_restore',
    description: `Put one set-aside finding back and turn off the future-match policy it created. ${MUTATION}`,
    inputSchema: schema({ finding_id: ID }, ['finding_id']),
  },
  {
    name: 'orbit_security_suppression_disable',
    description: `Disable the exact future-match suppression policy of one finding. ${MUTATION}`,
    inputSchema: schema({ finding_id: ID }, ['finding_id']),
  },
  {
    name: 'orbit_security_finding_mark_fixed',
    description: `Mark one finding's source work fixed, pending an independent re-scan. ${MUTATION}`,
    inputSchema: schema({ finding_id: ID }, ['finding_id']),
  },
  {
    name: 'orbit_security_finding_confirm_rotation',
    description: `Ask the person, on the Orbit dashboard, to confirm that the credential behind one secret finding was revoked or rotated with its provider; it is recorded only after they confirm. An agent cannot attest it. ${MUTATION}`,
    inputSchema: schema({ finding_id: ID }, ['finding_id']),
  },
  {
    name: 'orbit_security_finding_verify',
    description: `Start a targeted verification audit for one finding in its original comparison record. ${MUTATION}`,
    inputSchema: schema({ finding_id: ID }, ['finding_id']),
  },
  {
    name: 'orbit_security_fix_preview',
    description: `Create a source-bound fix preview for one finding. Returns previewHash; nothing is queued. ${MUTATION}`,
    inputSchema: schema({ finding_id: ID }, ['finding_id']),
  },
  {
    name: 'orbit_security_fix_approve',
    description: `Confirm one security fix that a person has already approved in the Orbit desktop app, and return its queued state; an agent cannot approve a security fix. Get fix_id and previewHash from orbit_security_fix_preview, ask the user to approve it in Orbit desktop (Security > the finding's proposed fix > "Approve this change" > "Approve & run this step"), then call this with the unchanged preview_hash. Until the person approves, it refuses with automated_approval_not_permitted (retryable: false); retrying will not help. Also fails on a stale preview or source drift. There is no bulk approval. ${MUTATION}`,
    inputSchema: schema({ fix_id: ID, preview_hash: PREVIEW_HASH }, ['fix_id', 'preview_hash']),
  },
  {
    name: 'orbit_security_plan_create',
    description: `Build a sequenced fix plan from one finished audit. ${MUTATION}`,
    inputSchema: schema({ run_id: ID }, ['run_id']),
  },
  {
    name: 'orbit_security_plan_start',
    description: `Start (or resume) one plan as a campaign. Each code step is still previewed individually and must be approved by a person in Orbit desktop (Security > "Your fix plan" > "Approve this step"); starting a campaign approves nothing, and an agent cannot approve steps. ${MUTATION}`,
    inputSchema: schema({ plan_id: ID }, ['plan_id']),
  },
  {
    name: 'orbit_security_plan_pause',
    description: `Pause one active campaign. ${MUTATION}`,
    inputSchema: schema({ plan_id: ID }, ['plan_id']),
  },
  {
    name: 'orbit_security_plan_step_preview',
    description: `Create the source-bound preview for one campaign code step. ${MUTATION}`,
    inputSchema: schema({ plan_id: ID, step: STEP }, ['plan_id', 'step']),
  },
  {
    name: 'orbit_security_plan_step_approve',
    description: `Confirm one campaign code step that a person has already approved in the Orbit desktop app, record it on the plan, and return the step; an agent cannot approve a campaign step. Get previewHash from orbit_security_plan_step_preview, ask the user to approve it in Orbit desktop (Security > "Your fix plan" > this step > "Approve this step"), then call this with the unchanged preview_hash. Until the person approves, it refuses with automated_approval_not_permitted (retryable: false); retrying will not help. The preceding step must be confirmed first. There is no approve-all. ${MUTATION}`,
    inputSchema: schema({ plan_id: ID, step: STEP, preview_hash: PREVIEW_HASH }, ['plan_id', 'step', 'preview_hash']),
  },
  {
    name: 'orbit_security_plan_step_verify',
    description: `Start targeted verification for one campaign step whose approved fix has shipped. ${MUTATION}`,
    inputSchema: schema({ plan_id: ID, step: STEP }, ['plan_id', 'step']),
  },
  {
    name: 'orbit_security_plan_step_confirm_rotation',
    description: `Ask the person, on the Orbit dashboard, to confirm the user-only credential rotation step of a campaign after its code step is verified; it is recorded only after they confirm. An agent cannot attest it. ${MUTATION}`,
    inputSchema: schema({ plan_id: ID, step: STEP }, ['plan_id', 'step']),
  },
  {
    name: 'orbit_security_plan_export',
    description: `Export one plan as portable Markdown (bounded). May materialize review-only previews for unbound steps; never approves or queues. ${MUTATION}`,
    inputSchema: schema({ plan_id: ID }, ['plan_id']),
  },
  {
    name: 'orbit_security_schedule_create',
    description: `Create a weekly deterministic audit schedule for registered projects. Recurring deep reviews are refused. ${MUTATION}`,
    inputSchema: schema({
      projects: { type: 'array', minItems: 1, maxItems: 30, items: PROJECT },
      profile: PROFILE,
      baseline_id: ID,
      enabled: { type: 'boolean' },
    }, ['projects']),
  },
  {
    name: 'orbit_security_schedule_set_enabled',
    description: `Enable or disable one weekly schedule. ${MUTATION}`,
    inputSchema: schema({ schedule_id: ID, enabled: { type: 'boolean' } }, ['schedule_id', 'enabled']),
  },
]);

export const SECURITY_MCP_READ_TOOL_NAMES = new Set([
  'orbit_security_evidence_export',
  'orbit_security_readiness',
  'orbit_security_dashboard',
  'orbit_security_cost_watch',
  'orbit_security_notifications',
  'orbit_security_checklist',
  'orbit_security_audit_results',
  'orbit_security_finding',
  'orbit_security_plan',
  'orbit_security_trends',
  'orbit_security_schedules',
]);

export const SECURITY_MCP_WRITE_TOOL_NAMES = new Set(
  SECURITY_MCP_TOOL_DEFINITIONS.map(tool => tool.name).filter(name => !SECURITY_MCP_READ_TOOL_NAMES.has(name)),
);

// Writes whose names read like reads; the effect inventory keeps the reason.
export const SECURITY_MCP_AMBIGUOUS_WRITE_REASONS = Object.freeze({
  orbit_security_fix: 'reading a fix refreshes its stored status from the queue authority',
  orbit_security_plan_step: 'reading a campaign step refreshes its bound fix status from the queue authority',
  orbit_security_plan_export: 'export may materialize review-only fix previews for unbound steps',
});

export function isSecurityMcpTool(name) {
  return SECURITY_MCP_READ_TOOL_NAMES.has(name) || SECURITY_MCP_WRITE_TOOL_NAMES.has(name);
}
