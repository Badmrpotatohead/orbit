// #8509 — orbit_setup_status: the MCP door onto the same read-only check as
// `orbit doctor` (src/setup-status.js). Nothing here writes or signs in.
import { getConfigPath } from '../config.js';
import { resolveProjectOrbitMcpEndpoint } from '../orbit-session-bootstrap.js';
import { resolveOrbitPort } from '../orbit-port.js';
import { collectSetupStatus } from '../setup-status.js';
import { FIT_BUDGET_CHARS, popUntilFits, shrinkToFit, sizeOf } from './app-read-workspace.js';

export const SETUP_STATUS_TOOL_NAMES = Object.freeze(['orbit_setup_status']);

const PROBLEM_PROJECTS_SHOWN = 25;
const PROJECT_PAGE_DEFAULT = 40;
const PROJECT_PAGE_MAX = 100;

function result(payload, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], ...(isError ? { isError: true } : {}) };
}

function projectNeedsAttention(item) {
  return !item?.path || item.exists !== true || item.git !== true;
}

function pageNumber(value, fallback, max = Infinity) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), max) : fallback;
}

// #8536 — the doctor result carries every registered project's folder state
// on the project-paths check, which pushed a real fleet past the transport
// limit and cut the list. The MCP reply keeps every check but replaces that
// list with counts plus the projects that need attention; include_projects
// pages through all of them. The reply is kept under RESPONSE_BUDGET_CHARS
// (measured as the transport measures it) and states anything it left out.
export function shapeSetupStatusForMcp(status, args = {}) {
  if (!status || !Array.isArray(status.checks)) return status;
  const index = status.checks.findIndex((item) => item?.id === 'project-paths' && Array.isArray(item.projects));
  const leftOut = [];
  const payload = { ...status, checks: [...status.checks] };
  if (index !== -1) {
    const { projects: all, ...rest } = status.checks[index];
    const problems = all.filter(projectNeedsAttention);
    const shaped = { ...rest, projectCounts: { total: all.length, ok: all.length - problems.length, needAttention: problems.length } };
    payload.checks[index] = shaped;
    if (args.include_projects === true) {
      const offset = pageNumber(args.offset, 0);
      const limit = pageNumber(args.limit, PROJECT_PAGE_DEFAULT, PROJECT_PAGE_MAX) || PROJECT_PAGE_DEFAULT;
      shaped.projects = all.slice(offset, offset + limit);
      // Long folder paths: the page shrinks to fit (never below one project).
      popUntilFits(payload, shaped.projects, FIT_BUDGET_CHARS, 1);
      shaped.projectPage = { offset, limit, returned: shaped.projects.length, total: all.length };
      if (offset + shaped.projects.length < all.length) {
        const next = offset + shaped.projects.length;
        leftOut.push({ path: 'checks.project-paths.projects', what: `projects ${next + 1}-${all.length} of ${all.length}`, howToGet: `orbit_setup_status with include_projects: true, offset: ${next}` });
      }
    } else {
      shaped.problemProjects = problems.slice(0, PROBLEM_PROJECTS_SHOWN);
      popUntilFits(payload, shaped.problemProjects, FIT_BUDGET_CHARS, 1);
      if (problems.length > shaped.problemProjects.length) {
        leftOut.push({ path: 'checks.project-paths.problemProjects', what: `${problems.length - shaped.problemProjects.length} more project(s) that need attention`, howToGet: 'orbit_setup_status with include_projects: true (pages through every project; limit and offset)' });
      }
      if (all.length > problems.length) {
        leftOut.push({ path: 'checks.project-paths', what: `the ${all.length - problems.length} project(s) whose folder is fine are counted, not listed`, howToGet: 'orbit_setup_status with include_projects: true' });
      }
    }
  }
  // Backstop: trim whichever list or text is still largest, never a whole check.
  if (sizeOf(payload) > FIT_BUDGET_CHARS) {
    payload.checks = payload.checks.map((item) => (item && typeof item === 'object' ? { ...item } : item));
    for (let i = 0; i < payload.checks.length && sizeOf(payload) > FIT_BUDGET_CHARS; i += 1) {
      const order = payload.checks
        .map((item, position) => ({ position, size: sizeOf(item) }))
        .sort((a, b) => b.size - a.size);
      const target = order[0].position;
      const cuts = shrinkToFit(payload, payload.checks, target);
      for (const cut of cuts) {
        leftOut.push({ path: `checks.${payload.checks[target]?.id || target}.${cut.path}`, what: cut.kind === 'items' ? `${cut.droppedItems} item(s) left out` : 'clipped to fit the reply', howToGet: 'orbit_setup_status with include_projects: true and a smaller limit, or run `orbit doctor` in a terminal' });
      }
    }
  }
  if (leftOut.length) payload.leftOut = leftOut;
  return payload;
}

export function createSetupStatusToolCategory({
  config,
  collect = collectSetupStatus,
  configPath = () => getConfigPath(),
  port = () => resolveOrbitPort({ configuredPort: config?.port }),
} = {}) {
  return {
    category: 'setup-status',
    toolNames: SETUP_STATUS_TOOL_NAMES,
    async execute(name, args = {}) {
      if (name !== 'orbit_setup_status') return undefined;
      try {
        const serverPort = typeof port === 'function' ? port() : port;
        // Same endpoint `orbit connect` writes; null when it cannot be parsed.
        const expectedEndpoint = resolveProjectOrbitMcpEndpoint({ ...(config || {}), _port: serverPort });
        const status = await collect({
          loadConfig: () => config,
          configPath: typeof configPath === 'function' ? configPath() : configPath,
          port: serverPort,
          expectedEndpoint,
        });
        return result(shapeSetupStatusForMcp(status, args || {}));
      } catch (error) {
        return result({ ok: false, error: String(error?.message || 'Setup status could not be read.') }, true);
      }
    },
  };
}
