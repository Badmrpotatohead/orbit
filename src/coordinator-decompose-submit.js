// Follow-up half of orbit_decompose. Orbit no longer asks a model to write the
// plan: the calling agent returns it here and it is validated and stored in the
// same place the model-produced plan used to go (coordinator row -> Gate 1).
import { buildPlanWarnings, applyAdvisorRevision, resolvePromptPreconditionDependencies } from './coordinator-advisor.js';

function fail(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * @param {object} a
 * @param {object} a.args           orbit_decompose arguments (job_id, shared_context, subtasks, advisor_revision)
 * @param {object} a.project        resolved project ({ path })
 * @param {number} a.maxSubtasks
 * @param {object} a.deps           { getCoordinator, finalizeDecomposingCoordinator, loadConfig, broadcast, log }
 */
export function submitAgentDecomposition({ args, project, maxSubtasks, deps }) {
  const { getCoordinator, finalizeDecomposingCoordinator, loadConfig, broadcast, log } = deps;
  const jobId = Number(args.job_id);
  if (!Number.isInteger(jobId)) return fail('"job_id" (from the first orbit_decompose call) is required to submit subtasks.');
  if (!Array.isArray(args.subtasks) || args.subtasks.length === 0) return fail('"subtasks" must be a non-empty array.');
  const coordinator = getCoordinator(jobId);
  if (!coordinator || coordinator.project !== args.project) return fail(`Coordinator #${jobId} not found for project '${args.project}'.`);
  if (coordinator.status !== 'decomposing') {
    return fail(`Coordinator #${jobId} is not awaiting a plan (status=${coordinator.status}).`);
  }

  const subtasks = args.subtasks.map(st => ({ ...(st && typeof st === 'object' ? st : {}) }));
  for (const st of subtasks) {
    if (!st.title || typeof st.title !== 'string') st.title = 'Untitled subtask';
    if (!st.prompt || typeof st.prompt !== 'string') st.prompt = st.title;
    if (!st.phase || typeof st.phase !== 'number' || st.phase < 1) st.phase = 1;
    if (!Array.isArray(st.files_touched)) st.files_touched = [];
    if (!Array.isArray(st.depends_on)) st.depends_on = [];
    const cx = typeof st.complexity === 'string' ? st.complexity.trim().toLowerCase() : '';
    st.complexity = ['low', 'medium', 'high'].includes(cx) ? cx : 'high';
    const mdl = typeof st.model === 'string' ? st.model.trim() : '';
    st.model = (mdl && !['auto', 'default', 'none', 'n/a'].includes(mdl.toLowerCase())) ? mdl : null;
  }

  const droppedCount = Math.max(0, subtasks.length - maxSubtasks);
  const finalSubtasks = subtasks.slice(0, maxSubtasks);
  const warnings = [];
  if (droppedCount > 0) {
    warnings.push({ kind: 'subtask-truncation', dropped: droppedCount, limit: maxSubtasks, received: subtasks.length,
      message: `Plan had ${subtasks.length} subtasks but max_subtasks=${maxSubtasks}; ${droppedCount} silently dropped.` });
  }
  warnings.push(...buildPlanWarnings(finalSubtasks));

  const rawPlanSnapshot = {
    shared_context: typeof args.shared_context === 'string' ? args.shared_context : '',
    subtasks: finalSubtasks.map(st => ({
      title: st.title, prompt: st.prompt, phase: st.phase,
      files_touched: st.files_touched, depends_on: st.depends_on || [],
      complexity: st.complexity, model: st.model || null,
    })),
    warnings: warnings.slice(),
  };
  let planSharedContext = rawPlanSnapshot.shared_context;
  let planSubtasks = finalSubtasks;
  let planWarnings = warnings;
  let advisorBlob = null;

  const advisor = applyAdvisorRevision({ revision: args.advisor_revision, rawPlan: rawPlanSnapshot, maxSubtasks, diskConfig: loadConfig() });
  if (!advisor.skipped) {
    if (advisor.applied) {
      const revisedSubs = advisor.revised.subtasks;
      planWarnings = [...warnings.filter(w => w.kind === 'subtask-truncation'), ...buildPlanWarnings(revisedSubs)];
      planSharedContext = advisor.revised.shared_context || planSharedContext;
      planSubtasks = revisedSubs;
      advisorBlob = {
        applied: true, model: advisor.model, costUSD: advisor.costUSD,
        inputTokens: advisor.inputTokens, outputTokens: advisor.outputTokens,
        requestedModel: advisor.requestedModel, billingSource: advisor.billingSource,
        summary: advisor.summary, changes: advisor.changes, raw: rawPlanSnapshot,
      };
    } else {
      advisorBlob = { applied: false, model: advisor.model, requestedModel: advisor.requestedModel, billingSource: advisor.billingSource, error: advisor.error, raw: rawPlanSnapshot };
    }
  }

  // Explicit "after phase N" prose gates must resolve to machine-enforced edges.
  // The agent is still connected, so an unresolved gate is returned to it for
  // correction and the coordinator stays in 'decomposing' to be resubmitted.
  try {
    resolvePromptPreconditionDependencies(planSubtasks);
  } catch (err) {
    log(`[decompose] coordinator=${jobId} submit rejected: ${err?.message}`);
    return fail(`Plan rejected, fix and resubmit with the same job_id: ${err?.message || err}`);
  }

  try {
    finalizeDecomposingCoordinator(jobId, {
      shared_context: planSharedContext,
      warnings: planWarnings,
      subtasks: planSubtasks.map(st => ({
        title: st.title, prompt: st.prompt, phase: st.phase,
        files_touched: st.files_touched, depends_on: st.depends_on || [],
        complexity: st.complexity, model: st.model || null,
      })),
      projectPath: project.path,
      advisor: advisorBlob,
    });
  } catch (err) {
    log(`[decompose] coordinator=${jobId} finalize failed: ${err.message}`);
    return fail(`Failed to store plan: ${err.message}`);
  }
  broadcast?.({ type: 'coordinator-ready', project: args.project, coordinatorId: jobId });
  log(`[decompose] coordinator=${jobId} final=OK subtasks=${planSubtasks.length} -> pending_gate1 source=agent`);
  return { content: [{ type: 'text', text: JSON.stringify({
    job_id: jobId,
    status: 'pending_gate1',
    subtasks: planSubtasks.length,
    warnings: planWarnings,
    advisor_applied: advisorBlob?.applied === true,
    message: `Plan stored for Gate 1 review (coordinator #${jobId}).`,
  }, null, 2) }] };
}
