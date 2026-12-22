// #8582 — the agent work queue tools. Orbit records work it used to send to a
// model; the connected agent lists it and hands results back. Neither tool
// calls a model. Sources are provided by server.js:
//   list({ project, kind, needsYouOnly, limit }) -> { items, total }
//   complete({ id, result, completedBy, project }) -> { ok, item?, error?, problems? }
//   getItem(id) -> item | null

export const AGENT_WORK_TOOL_NAMES = Object.freeze(['orbit_agent_work_list', 'orbit_agent_work_complete']);

export const AGENT_WORK_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'orbit_agent_work_list',
    description: 'Lists open agent work items: jobs Orbit no longer runs on its own model (capability-reference curation, Wiki findings after runs, "can this unfinished run be saved?" checks, handoff and daily summaries, and drafts people asked for with a button). Each item has an id, kind, plain instruction, input data, result shape and created time. Do the work, then hand the result back with orbit_agent_work_complete. "Needs you" items come first. Items expire 14 days after they were created. Project-scoped sessions see only their own project.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug. A project-scoped session is always limited to its own project.' },
        kind: { type: 'string', description: 'Optional kind to filter to (reference_delta, apollo_evidence_triage, handoff_summary, daily_summary, deploy_analysis, sweep_fix_prompt, qa_draft_fix).' },
        needs_you_only: { type: 'boolean', description: 'Only items marked "needs you". Default false.' },
        limit: { type: 'number', minimum: 1, maximum: 50, description: 'Maximum items (default 50).' },
      },
      required: [],
    },
  },
  {
    name: 'orbit_agent_work_complete',
    description: 'Hands back the result for one agent work item from orbit_agent_work_list. Orbit validates the result against the item\'s result shape, then stores it where that job\'s output belongs (for example the capability reference review, Wiki findings, a run card or a draft). An invalid result is refused with the list of problems and the item stays open.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: 'Work item id.' },
        result: { type: 'object', description: 'The result, in the item\'s resultShape.' },
        project: { type: 'string', description: 'Optional project slug the item must belong to.' },
      },
      required: ['id', 'result'],
    },
  },
]);

function result(payload, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], ...(isError ? { isError: true } : {}) };
}

function refuse(error, code, extra = {}) {
  return result({ ok: false, error, code, ...extra }, true);
}

function isOperator(context = {}) {
  const authorization = context.options?.authorization || null;
  return !authorization || authorization.authority === 'operator';
}

function scope(args = {}, context = {}) {
  const supplied = String(args.project ?? args.projectSlug ?? args.project_slug ?? '').trim().toLowerCase() || null;
  if (isOperator(context)) return { project: supplied };
  const bound = String(context.sessionProjectSlug || context.effectiveProjectSlug || '').trim().toLowerCase() || null;
  if (!bound) return { error: refuse('This tool needs an operator session or a project-scoped session.', 'project_scope_required') };
  if (supplied && supplied !== bound) {
    return { error: refuse(`Caller-supplied project '${supplied}' does not match the session's project (${bound}).`, 'project_scope_mismatch') };
  }
  return { project: bound };
}

function parseResult(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

export function createAgentWorkToolCategory({ sources = {} } = {}) {
  return {
    category: 'agent-work',
    toolNames: AGENT_WORK_TOOL_NAMES,
    async execute(name, args = {}, context = {}) {
      if (!AGENT_WORK_TOOL_NAMES.includes(name)) return undefined;
      const scoped = scope(args || {}, context);
      if (scoped.error) return scoped.error;
      try {
        if (name === 'orbit_agent_work_list') {
          if (typeof sources.list !== 'function') return refuse('The agent work queue is not available on this Orbit.', 'agent_work_unavailable');
          const listed = await sources.list({
            project: scoped.project,
            kind: args?.kind ? String(args.kind) : null,
            needsYouOnly: args?.needs_you_only === true,
            limit: args?.limit,
          });
          return result({
            ok: true,
            project: scoped.project,
            total: listed.total,
            items: listed.items,
            ...(listed.total > listed.items.length ? { leftOut: { what: `items ${listed.items.length + 1}-${listed.total}`, howToGet: 'complete the listed items, or filter with kind' } } : {}),
            howToFinish: 'Hand each result back with orbit_agent_work_complete { id, result }.',
          });
        }
        if (typeof sources.complete !== 'function') return refuse('The agent work queue is not available on this Orbit.', 'agent_work_unavailable');
        const id = Number(args?.id);
        if (!Number.isSafeInteger(id) || id <= 0) return refuse('id must be a positive work item id.', 'invalid_id');
        if (scoped.project && typeof sources.getItem === 'function') {
          const item = await sources.getItem(id);
          if (item && item.project !== scoped.project) {
            return refuse(`Item ${id} belongs to project '${item.project}', not '${scoped.project}'.`, 'project_scope_mismatch');
          }
        }
        const completed = await sources.complete({
          id,
          result: parseResult(args?.result),
          completedBy: context.sessionId ? `mcp:${String(context.sessionId).slice(0, 40)}` : 'mcp',
        });
        if (!completed?.ok) {
          return refuse(`Result not accepted: ${(completed?.problems || [completed?.error || 'unknown']).join('; ')}`,
            completed?.error || 'invalid_result', { problems: completed?.problems || [] });
        }
        return result({ ok: true, item: completed.item, applied: completed.applied ?? null });
      } catch (error) {
        return result({ ok: false, error: String(error?.message || 'The agent work request failed.') }, true);
      }
    },
  };
}
