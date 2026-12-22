// Security MCP handlers. These call the same Security service and store that
// back src/routes/security.js; they never make a loopback HTTP request and hold
// no business rules of their own beyond MCP argument validation, operator
// authorization, registered-project scope, output bounds, and redaction.

import { scrubSecurity, securityActor, securityError } from './security/safety.js';
import { pendingApprovalPayload } from './destructive-op-gate.js';
import {
  SECURITY_MCP_READ_TOOL_NAMES,
  SECURITY_MCP_TOOL_DEFINITIONS,
  isSecurityMcpTool,
} from './mcp-security-tool-definitions.js';

const DEFINITIONS = new Map(SECURITY_MCP_TOOL_DEFINITIONS.map(tool => [tool.name, tool]));
const DEFAULT_FINDING_LIMIT = 50;
const DEFAULT_CONTROL_LIMIT = 100;
const MAX_EXPORT_CHARS = 60_000;
const MAX_TREND_SERIES = 20;
const MAX_TREND_POINTS = 50;
const STATUS_FOR_CODE = { BASELINE_SCOPE_MISMATCH: 409, VERSION_CONFLICT: 409, LATE_RUN_RESULT: 409 };

// #8057 — provider rotation is a fact only the person can attest: the tools
// describe it as the user-only step, and fix approval already refuses
// automated callers (automated_approval_not_permitted). An operator credential
// proves who is calling, not that anyone rotated a key, so each MCP rotation
// confirmation waits for the person to confirm it on the Orbit dashboard.
async function requireRotationAttestation(confirmHuman, { tool, details, mcpSessionId }) {
  if (typeof confirmHuman !== 'function') {
    throw securityError('Confirm the credential rotation in Orbit desktop Security; an agent cannot attest it.', 'user_confirmation_required', 403);
  }
  const outcome = await confirmHuman({
    operation: 'confirm_credential_rotation',
    description: 'Confirm you revoked or rotated this credential with its provider',
    details,
    source: { mcpSessionId, project: details.project || '(global)', callerName: tool },
  });
  // #8474 — the card is still up. Not a refusal: the person's later approval is
  // kept, and asking again with the same arguments consumes it once.
  if (outcome.pending) throw Object.assign(new Error('Waiting for the person to confirm on the Orbit dashboard.'), { pendingApproval: outcome });
  const { approved, reason } = outcome;
  if (!approved) {
    throw securityError(`The rotation was not confirmed by the person on the Orbit dashboard (${String(reason || 'not_confirmed')}).`, 'user_confirmation_required', 403);
  }
}

// #8521 — approving a security fix or campaign step is human-only: the Security
// service accepts it only when the staged queue row carries a native (desktop)
// approval receipt for this exact preview. The MCP approve tools merely confirm
// that approval and read its result, so an agent calling them first gets this
// explicit refusal instead of a bare 403. No MCP path stages or grants approval.
const HUMAN_ONLY_APPROVAL = Object.freeze({
  orbit_security_fix_approve: {
    subject: 'security fix',
    approveIn: 'Orbit desktop > Security > the finding\'s proposed fix > "Approve this change" > "Approve & run this step"',
    previewTool: 'orbit_security_fix_preview',
    readTool: 'orbit_security_fix',
  },
  orbit_security_plan_step_approve: {
    subject: 'campaign step',
    approveIn: 'Orbit desktop > Security > "Your fix plan" > this step > "Approve this step"',
    previewTool: 'orbit_security_plan_step_preview',
    readTool: 'orbit_security_plan_step',
  },
});

function humanApprovalRefusal(name) {
  const step = HUMAN_ONLY_APPROVAL[name];
  return {
    error: 'automated_approval_not_permitted',
    status: 403,
    message: `A person must approve this ${step.subject} in the Orbit desktop app (${step.approveIn}). An agent or MCP call cannot approve it, and retrying this call will not help until the person has approved this exact preview.`,
    human_action_required: true,
    retryable: false,
    approve_in: step.approveIn,
    next_steps: [
      `Tell the user to approve it in ${step.approveIn}.`,
      `After they approve, call ${name} again with the same arguments, or ${step.readTool} to read its state.`,
      `If the source changed since the preview, call ${step.previewTool} for a fresh preview and ask the user to approve that one.`,
    ],
  };
}

function reply(payload, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(scrubSecurity(payload), null, 2) }], ...(isError ? { isError: true } : {}) };
}

function invalid(message) {
  return securityError(message, 'invalid_arguments', 400);
}

function checkValue(key, value, rule) {
  if (rule.type === 'string') {
    if (typeof value !== 'string') throw invalid(`${key} must be a string.`);
    if (rule.minLength != null && value.length < rule.minLength) throw invalid(`${key} is too short.`);
    if (rule.maxLength != null && value.length > rule.maxLength) throw invalid(`${key} is too long.`);
    if (rule.pattern && !new RegExp(rule.pattern).test(value)) throw invalid(`${key} has an unsupported format.`);
  } else if (rule.type === 'integer') {
    if (!Number.isInteger(value)) throw invalid(`${key} must be an integer.`);
    if (rule.minimum != null && value < rule.minimum) throw invalid(`${key} is below its minimum.`);
    if (rule.maximum != null && value > rule.maximum) throw invalid(`${key} is above its maximum.`);
  } else if (rule.type === 'boolean') {
    if (typeof value !== 'boolean') throw invalid(`${key} must be true or false.`);
  } else if (rule.type === 'array') {
    if (!Array.isArray(value)) throw invalid(`${key} must be an array.`);
    if (rule.minItems != null && value.length < rule.minItems) throw invalid(`${key} needs at least ${rule.minItems} item(s).`);
    if (rule.maxItems != null && value.length > rule.maxItems) throw invalid(`${key} allows at most ${rule.maxItems} item(s).`);
    value.forEach((item, index) => checkValue(`${key}[${index}]`, item, rule.items));
  } else {
    throw invalid(`${key} has an unsupported schema.`);
  }
  if (rule.enum && !rule.enum.includes(value)) throw invalid(`${key} must be one of: ${rule.enum.join(', ')}.`);
}

/** Enforce the published input schema exactly; MCP clients are not trusted to. */
export function validateSecurityToolArguments(name, args) {
  const definition = DEFINITIONS.get(name);
  if (!definition) throw securityError('Unknown Security tool.', 'unknown_tool', 404);
  if (args == null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) throw invalid('Arguments must be an object.');
  const { properties, required } = definition.inputSchema;
  const unknown = Object.keys(args).filter(key => !Object.hasOwn(properties, key));
  if (unknown.length) throw invalid(`Unsupported argument(s): ${unknown.slice(0, 5).map(key => String(key).slice(0, 40)).join(', ')}.`);
  for (const key of required) if (args[key] === undefined) throw invalid(`${key} is required.`);
  const input = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    checkValue(key, value, properties[key]);
    input[key] = value;
  }
  return input;
}

export function securityMcpActor({ authorization, mcpSessionId }) {
  const session = String(mcpSessionId || 'local').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'local';
  return securityActor(`mcp:${authorization?.authority}:${session}`);
}

function compact(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}

function bounded(list, limit) {
  const items = Array.isArray(list) ? list : [];
  return { items: items.slice(0, limit), total: items.length, truncated: items.length > limit };
}

function createScope(securityMode) {
  const registered = () => new Set(Object.keys(securityMode.getProjects?.() || {}));
  const assertProjects = (projects) => {
    const known = registered();
    const list = Array.isArray(projects) ? projects : [];
    if (!list.length || list.some(project => !known.has(project))) throw securityError('Only registered projects can be used with Security.', 'unknown_project', 404);
  };
  return {
    assertProjects,
    finding(service, id) { const finding = service.finding(id); assertProjects([finding.project]); return finding; },
    run(service, id) { const run = service.run(id); assertProjects(run.projects); return run; },
    fix(store, id) {
      const fix = store.getFix(id);
      if (!fix) throw securityError('Fix preview not found.', 'not_found', 404);
      assertProjects([fix.project]);
      return fix;
    },
    plan(service, id) {
      const plan = service.getPlan(id);
      assertProjects(service.run(plan.runId).projects);
      return plan;
    },
    schedule(store, id) {
      const schedule = store.listSchedules().find(item => item.id === id);
      if (!schedule) throw securityError('Schedule not found.', 'not_found', 404);
      assertProjects(store.getBaseline(schedule.baseline_id)?.scope?.projectIds);
      return schedule;
    },
  };
}

const HANDLERS = {
  async orbit_security_evidence_export({input,service,scope}) {
    scope.run(service,input.run_id);
    const bytes=await service.exportEvidence(input.run_id);
    return {filename:'orbit-security-evidence.json',bytes:bytes.length,downloadPath:`/api/security/runs/${encodeURIComponent(input.run_id)}/evidence`,
      retrieval:'Full operator HTTP authority required. Retrieval creates a fresh consistent cutoff; no temporary file is retained.',
      message:'Package integrity checked; scan coverage is separate. This package is not independently signed.'};
  },
  async orbit_security_readiness({ input, securityMode }) {
    return { deterministic: true, tools: await securityMode.toolReadiness?.() || [], deep: await securityMode.readiness(compact({ provider: input.provider, model: input.model })) };
  },
  async orbit_security_dashboard({ input, service }) {
    const dashboard = await service.dashboard();
    const findings = bounded(dashboard.findings, input.finding_limit ?? DEFAULT_FINDING_LIMIT);
    return { ...dashboard, findings: findings.items, findingCount: findings.total, findingsTruncated: findings.truncated };
  },
  async orbit_security_cost_watch({ input, service, scope, securityMode }) {
    const projects = input.projects || Object.keys(securityMode.getProjects?.() || {});
    scope.assertProjects(projects);
    return service.costWatch({ projects });
  },
  orbit_security_notifications({ input, store }) {
    return { notifications: store.listSecurityNotifications({ after: input.after ?? 0, limit: input.limit ?? 50 }) };
  },
  orbit_security_checklist({ input, store, scope }) {
    scope.assertProjects([input.project]);
    const checklist = store.getChecklist({ baselineId: input.baseline_id, projectId: input.project, level: input.level ?? 1 });
    const offset = input.offset ?? 0;
    const limit = input.limit ?? DEFAULT_CONTROL_LIMIT;
    const controls = checklist.controls || [];
    return { ...checklist, controls: controls.slice(offset, offset + limit), controlCount: controls.length, offset, truncated: offset + limit < controls.length };
  },
  orbit_security_audit_results({ input, service, scope }) {
    scope.run(service, input.run_id);
    const results = service.runResults(input.run_id);
    const findings = bounded(results.findings, input.finding_limit ?? DEFAULT_FINDING_LIMIT);
    return { ...results, findings: findings.items, findingCount: findings.total, findingsTruncated: findings.truncated };
  },
  orbit_security_finding({ input, service, scope }) {
    return { finding: scope.finding(service, input.finding_id) };
  },
  orbit_security_plan({ input, service, scope }) {
    return { plan: scope.plan(service, input.plan_id) };
  },
  orbit_security_trends({ service }) {
    const trends = service.trends();
    const series = trends.series || [];
    return {
      series: series.slice(0, MAX_TREND_SERIES).map(item => ({ ...item, points: (item.points || []).slice(-MAX_TREND_POINTS) })),
      seriesCount: series.length,
      repeats: (trends.repeats || []).slice(0, 50),
      truncated: series.length > MAX_TREND_SERIES || series.some(item => (item.points || []).length > MAX_TREND_POINTS) || (trends.repeats || []).length > 50,
    };
  },
  orbit_security_schedules({ store }) {
    return { schedules: store.listSchedules().map(({ lease_id: _lease, ...item }) => ({ ...item, scope: store.getBaseline(item.baseline_id)?.scope || null })) };
  },
  async orbit_security_fix({ input, service, store, scope }) {
    scope.fix(store, input.fix_id);
    return { fix: await service.fixes.get(input.fix_id) };
  },
  async orbit_security_plan_step({ input, service, scope }) {
    scope.plan(service, input.plan_id);
    return service.campaignStep(input.plan_id, input.step);
  },
  async orbit_security_audit_start({ input, service }) {
    // service.start validates registered projects, profile, baseline policy, and Deep readiness.
    return { run: await service.start(compact({
      projects: input.projects, profile: input.profile, provider: input.provider, model: input.model,
      baselineId: input.baseline_id, baselinePolicy: input.baseline_policy, baselineReason: input.baseline_reason,
      breadth:input.breadth,budget:input.budget,confirmed:input.confirmed,
    })) };
  },
  async orbit_security_audit_cancel({ input, service, scope }) {
    scope.run(service, input.run_id);
    return { run: await service.cancel(input.run_id) };
  },
  orbit_security_checklist_record({ input, store, scope, actor }) {
    scope.assertProjects([input.project]);
    return { assessment: store.recordChecklistAssessment({
      baselineId: input.baseline_id, projectId: input.project, controlId: input.control_id, status: input.status,
      evidence: input.evidence ?? '', expectedVersion: input.expected_version,
    }, { actor }) };
  },
  orbit_security_finding_triage({ input, service, scope, actor }) {
    scope.finding(service, input.finding_id);
    return { finding: service.triage(input.finding_id, compact({
      kind: input.kind, reason: input.reason, notes: input.notes, returnAt: input.return_at, suppressPattern: input.suppress_pattern,
    }), { actor }) };
  },
  orbit_security_finding_restore({ input, service, scope, actor }) {
    scope.finding(service, input.finding_id);
    return { finding: service.restore(input.finding_id, { actor }) };
  },
  orbit_security_suppression_disable({ input, service, scope, actor }) {
    scope.finding(service, input.finding_id);
    return { finding: service.disablePatternSuppression(input.finding_id, { actor }) };
  },
  orbit_security_finding_mark_fixed({ input, service, scope, actor }) {
    scope.finding(service, input.finding_id);
    return { finding: service.markFixed(input.finding_id, { actor }) };
  },
  async orbit_security_finding_confirm_rotation({ input, service, scope, actor, confirmHuman, mcpSessionId }) {
    const finding = scope.finding(service, input.finding_id);
    await requireRotationAttestation(confirmHuman, { tool: 'orbit_security_finding_confirm_rotation', mcpSessionId,
      details: { findingId: input.finding_id, project: finding.project } });
    return { finding: service.rotation(input.finding_id, { actor }) };
  },
  async orbit_security_finding_verify({ input, service, scope }) {
    scope.finding(service, input.finding_id);
    return { run: await service.verify(input.finding_id) };
  },
  async orbit_security_fix_preview({ input, service, scope }) {
    scope.finding(service, input.finding_id);
    return { fix: await service.fixes.preview(input.finding_id) };
  },
  async orbit_security_fix_approve({ input, service, store, scope, actor }) {
    scope.fix(store, input.fix_id);
    return { fix: await service.fixes.approve(input.fix_id, { previewHash: input.preview_hash, actor }) };
  },
  orbit_security_plan_create({ input, service, scope }) {
    scope.run(service, input.run_id);
    return { plan: service.createPlan({ runId: input.run_id }) };
  },
  orbit_security_plan_start({ input, service, scope, actor }) {
    scope.plan(service, input.plan_id);
    return { plan: service.startCampaign(input.plan_id, { actor }) };
  },
  orbit_security_plan_pause({ input, service, scope }) {
    scope.plan(service, input.plan_id);
    return { plan: service.pauseCampaign(input.plan_id) };
  },
  async orbit_security_plan_step_preview({ input, service, scope }) {
    scope.plan(service, input.plan_id);
    return service.previewCampaignStep(input.plan_id, input.step);
  },
  async orbit_security_plan_step_approve({ input, service, scope, actor }) {
    scope.plan(service, input.plan_id);
    return service.approveCampaignStep(input.plan_id, input.step, { previewHash: input.preview_hash, actor });
  },
  async orbit_security_plan_step_verify({ input, service, scope }) {
    scope.plan(service, input.plan_id);
    return service.verifyCampaignStep(input.plan_id, input.step);
  },
  async orbit_security_plan_step_confirm_rotation({ input, service, scope, actor, confirmHuman, mcpSessionId }) {
    scope.plan(service, input.plan_id);
    return service.confirmCampaignRotation(input.plan_id, input.step, { actor,
      attest: ({ findingId, project }) => requireRotationAttestation(confirmHuman, { tool: 'orbit_security_plan_step_confirm_rotation', mcpSessionId,
        details: { planId: input.plan_id, step: input.step, findingId, project } }) });
  },
  async orbit_security_plan_export({ input, service, scope }) {
    scope.plan(service, input.plan_id);
    const markdown = String(await service.exportPlan(input.plan_id));
    return { filename: 'orbit-security-fix-plan.md', markdown: markdown.slice(0, MAX_EXPORT_CHARS), characters: markdown.length, truncated: markdown.length > MAX_EXPORT_CHARS };
  },
  async orbit_security_schedule_create({ input, service }) {
    return { schedule: await service.schedule(compact({ projects: input.projects, profile: input.profile, baselineId: input.baseline_id, enabled: input.enabled })) };
  },
  orbit_security_schedule_set_enabled({ input, service, store, scope }) {
    scope.schedule(store, input.schedule_id);
    return { schedule: service.updateSchedule(input.schedule_id, { enabled: input.enabled }) };
  },
};

function errorReply(error) {
  const status = Number(error?.status) || STATUS_FOR_CODE[error?.code] || 500;
  const safeStatus = status >= 400 && status < 600 ? status : 500;
  return reply({
    error: typeof error?.code === 'string' ? error.code : 'security_action_failed',
    status: safeStatus,
    // Internal exceptions are never echoed; client errors are masked and bounded.
    message: safeStatus >= 500 ? 'Security could not complete this action. Your saved findings were kept.' : String(error?.message || '').slice(0, 500),
  }, true);
}

export async function executeSecurityMcpTool(name, args = {}, { securityMode = null, authorization = null, mcpSessionId = 'local', confirmHuman = null } = {}) {
  if (!isSecurityMcpTool(name)) return undefined;
  if (authorization?.authority !== 'operator') {
    return reply({
      error: 'security_operator_required',
      authority: authorization?.authority || 'unauthenticated',
      message: 'Security tools require an operator credential bound to this node.',
    }, true);
  }
  if (typeof securityMode?.getService !== 'function') {
    return reply({ error: 'security_unavailable', message: 'Security is unavailable on this node.' }, true);
  }
  try {
    const input = validateSecurityToolArguments(name, args);
    const service = securityMode.getService();
    const read = SECURITY_MCP_READ_TOOL_NAMES.has(name);
    const actor = read ? null : securityMcpActor({ authorization, mcpSessionId });
    const store = securityMode.getStore?.() || null;
    const result = await HANDLERS[name]({ input, service, store, securityMode, scope: createScope(securityMode), actor, confirmHuman, mcpSessionId });
    return reply({ tool: name, effect: read ? 'read' : 'write', ...(actor ? { actor } : {}), result });
  } catch (error) {
    if (error?.pendingApproval) return reply(pendingApprovalPayload(error.pendingApproval));
    if (error?.code === 'automated_approval_not_permitted' && Object.hasOwn(HUMAN_ONLY_APPROVAL, name)) return reply(humanApprovalRefusal(name), true);
    return errorReply(error);
  }
}
