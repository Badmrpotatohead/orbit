// #8586 — orbit_agent_activity: read-only view of how agents are doing on the
// caller's own project — the scorecard plus the sessions, tool health and gaps
// views from the Benchmark tab's Everyday view. Local records only; no model
// call. A project-scoped session is always limited to its own project; an
// operator session reads its session project or the project it names.

import { ACTIVITY_RANGES, ACTIVITY_VIEWS, buildAgentActivity, getActivitySession } from '../agent-scorecard/activity.js';
import { resolveToolIntentField } from '../agent-scorecard/record.js';

export const AGENT_ACTIVITY_TOOL_NAMES = Object.freeze(['orbit_agent_activity']);

export const AGENT_ACTIVITY_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'orbit_agent_activity',
    description: 'Read-only. How agents are doing on this project, from Orbit\'s local tool-call and run records: a scorecard per provider and model (runs, shipped / partial / failed % with counts — failures count only when the agent was at fault; Orbit and provider failures are a separate "not the agent\'s fault" count and unknown faults are excluded with their share shown), stuck sessions, time to ship, tool errors per run and cost where reported; plus recent sessions ("probably stuck" flags), tool health (error rate, p50/p95, regressions against the previous equal period) and gaps (intents that did not get done, grouped). Pass session_id to open one session\'s call timeline. Scoped to the caller\'s own project.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug. A project-scoped session is always limited to its own project.' },
        view: { type: 'string', enum: ['all', ...ACTIVITY_VIEWS], description: 'Which part to return (default all).' },
        category: { type: 'string', description: 'Optional task category filter (feature, bug-fix, refactor, test, doc, other).' },
        complexity: { type: 'string', description: 'Optional complexity filter (low, medium, high, ludicrous, local).' },
        range: { type: 'string', enum: Object.keys(ACTIVITY_RANGES), description: 'Time range (default 30d).' },
        since: { type: 'string', description: 'Optional ISO start time; overrides range.' },
        until: { type: 'string', description: 'Optional ISO end time; overrides range.' },
        session_id: { type: 'string', description: 'Open one session: its calls in order with stuck stretches marked.' },
        sessions_limit: { type: 'number', minimum: 1, maximum: 200, description: 'Sessions to return (default 50).' },
        sessions_offset: { type: 'number', minimum: 0, description: 'Sessions to skip, for paging.' },
      },
      required: [],
    },
  },
]);

function result(payload, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], ...(isError ? { isError: true } : {}) };
}

function refuse(error, code) {
  return result({ ok: false, error, code }, true);
}

function isOperator(context = {}) {
  const authorization = context.options?.authorization || context.authorization || null;
  return !authorization || authorization.authority === 'operator';
}

/** The one project this call may read, or a refusal. */
export function agentActivityScope(args = {}, context = {}) {
  const supplied = String(args.project ?? args.projectSlug ?? args.project_slug ?? '').trim().toLowerCase() || null;
  const bound = String(context.sessionProjectSlug || context.effectiveProjectSlug || '').trim().toLowerCase() || null;
  if (!isOperator(context)) {
    if (!bound) return { error: refuse('This tool needs a project-scoped session.', 'project_scope_required') };
    if (supplied && supplied !== bound) {
      return { error: refuse(`Caller-supplied project '${supplied}' does not match the session's project (${bound}).`, 'project_scope_mismatch') };
    }
    return { project: bound };
  }
  const project = supplied || bound;
  if (!project) return { error: refuse('Name the project to read (project).', 'project_required') };
  return { project };
}

export function createAgentActivityToolCategory({ getDb, projectSettings = () => null, now = () => Date.now() } = {}) {
  return {
    category: 'agent-activity',
    toolNames: AGENT_ACTIVITY_TOOL_NAMES,
    async execute(name, args = {}, context = {}) {
      if (!AGENT_ACTIVITY_TOOL_NAMES.includes(name)) return undefined;
      const scoped = agentActivityScope(args || {}, context);
      if (scoped.error) return scoped.error;
      const db = typeof getDb === 'function' ? getDb() : null;
      if (!db) return refuse('The tool-call record is not available on this Orbit.', 'agent_activity_unavailable');
      try {
        const at = now();
        if (args?.session_id) {
          const session = getActivitySession(db, String(args.session_id), { project: scoped.project, now: at });
          if (!session) return refuse(`No calls were recorded for session '${args.session_id}' in project '${scoped.project}'.`, 'session_not_found');
          return result({ ok: true, project: scoped.project, session });
        }
        const view = ACTIVITY_VIEWS.includes(args?.view) ? args.view : 'all';
        let settings = null;
        try { settings = projectSettings(scoped.project); } catch { settings = null; }
        const activity = buildAgentActivity(db, {
          project: scoped.project,
          category: args?.category,
          complexity: args?.complexity,
          range: args?.range,
          since: args?.since,
          until: args?.until,
        }, {
          now: at,
          views: view === 'all' ? ACTIVITY_VIEWS : [view],
          intentFieldOn: resolveToolIntentField(settings),
          sessionLimit: args?.sessions_limit,
          sessionOffset: args?.sessions_offset,
        });
        return result({ ok: true, project: scoped.project, ...activity });
      } catch (error) {
        return result({ ok: false, error: String(error?.message || 'The agent activity read failed.') }, true);
      }
    },
  };
}
