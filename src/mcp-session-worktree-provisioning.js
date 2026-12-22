// Validate an opt-in working-session handle. Ordinary MCP calls use the
// registered project checkout; this gate never provisions or infers a session.

import { isAbsolute, resolve } from 'node:path';
import {
  REPO_EFFECT_PROJECT_REPO_WRITE,
  classifyMcpRepositoryEffect,
} from './mcp-repo-effect-classifier.js';
import {
  WORKING_SESSION_REFUSALS,
  isPathInsideWorkspace,
  workspacePathFor,
} from './mcp-working-session.js';
import { physicalRelativePath } from './physical-path-identity.js';

export {
  REPO_EFFECT_CONTROL_PLANE_WRITE,
  REPO_EFFECT_PROJECT_REPO_WRITE,
  REPO_EFFECT_READ_ONLY,
  classifyMcpRepositoryEffect,
} from './mcp-repo-effect-classifier.js';

// Argument names that carry a filesystem target. A call arriving with a valid
// handle but a canonical-checkout path is refused rather than silently
// redirected: the caller must address its own workspace explicitly.
const PATH_ARGUMENT_NAMES = Object.freeze(['path', 'cwd', 'project_path']);

// The lifecycle tools own handle semantics themselves and must stay reachable
// with a handle the gate would reject. Ending a session whose workspace is gone
// is exactly how a caller clears a stale registration, so refusing it here
// would strand the registration with no way to close it.
const HANDLE_OWNING_TOOLS = new Set([
  'orbit_start_worktree_session',
  'orbit_resume_worktree_session',
  'orbit_end_worktree_session',
  'orbit_finish_worktree_session',
  'orbit_vault_delegate_exec',
]);

export function mcpToolNeedsProjectWorktree(toolName, args = {}, platform = process.platform) {
  return classifyMcpRepositoryEffect(toolName, args, { platform }).effect === REPO_EFFECT_PROJECT_REPO_WRITE;
}

export function projectSlugForMcpWrite({ args = {}, effectiveProjectSlug = null, projects = {} } = {}) {
  if (effectiveProjectSlug && projects[effectiveProjectSlug]) return effectiveProjectSlug;
  if (args.project && projects[args.project]) return args.project;
  const candidates = [args.path, args.cwd, args.project_path].filter(Boolean);
  for (const candidate of candidates) {
    for (const [slug, project] of Object.entries(projects)) {
      if (!project?.path) continue;
      if (physicalRelativePath(project.path, candidate) !== null) return slug;
    }
  }
  return null;
}

/**
 * Read the working-session handle a caller attached to this call. Clients carry
 * it as the `working_session` tool argument; the `x-orbit-working-session`
 * request header is accepted as an equivalent for transports that prefer to
 * carry it out of band.
 */
export function extractWorkingSessionHandle(args = {}, options = {}) {
  const fromArgs = args?.working_session ?? args?.workingSession ?? null;
  if (fromArgs) return String(fromArgs).trim();
  const fromOptions = options?.workingSessionHandle ?? null;
  if (fromOptions) return String(fromOptions).trim();
  const header = options?.headers?.['x-orbit-working-session'];
  return header ? String(header).trim() : '';
}

function pathContainmentRefusal({ toolName, argumentName, suppliedPath, record }) {
  const suggestion = workspacePathFor(suppliedPath, record.worktreePath, record.projectRoot);
  return {
    code: WORKING_SESSION_REFUSALS.PATH_OUTSIDE_WORKSPACE,
    tool: toolName,
    argument: argumentName,
    project: record.projectSlug,
    working_directory: record.worktreePath,
    suggested_path: suggestion,
    message: `"${toolName}" targets the integration-owned canonical checkout, not this working session's workspace. This session works in ${record.worktreePath}.${suggestion ? ` Use ${suggestion} instead.` : ''}`,
  };
}

/**
 * Resolve the working session for one MCP call.
 *
 * Returns `{ effect, projectSlug, session, workspaceRoot, refusal }`.
 * `refusal` is non-null only when the call must be answered with an actionable
 * error instead of executing. A null `refusal` with a null `session` means the
 * call executes exactly as it always has.
 */
export async function resolveMcpWorkingSessionForCall({
  toolName,
  args = {},
  options = {},
  effectiveProjectSlug = null,
  projects = {},
  callerKey,
  registry,
  nodeId = null,
  publicContractValid = true,
  platform = process.platform,
} = {}) {
  const classification = classifyMcpRepositoryEffect(toolName, args, { platform });
  const effect = classification.effect;
  const needsRepoWorktree = effect === REPO_EFFECT_PROJECT_REPO_WRITE;
  const projectSlug = projectSlugForMcpWrite({ args, effectiveProjectSlug, projects });
  const base = {
    effect,
    classification,
    projectSlug,
    session: null,
    workspaceRoot: null,
    refusal: null,
    args,
  };

  if (HANDLE_OWNING_TOOLS.has(String(toolName || '').trim())) return base;

  const handle = extractWorkingSessionHandle(args, options);
  if (!handle) return base;

  if (needsRepoWorktree && !publicContractValid) {
    return {
      ...base,
      refusal: {
        code: WORKING_SESSION_REFUSALS.PUBLIC_CONTRACT_INVALID,
        effect,
        tool: toolName,
        project: projectSlug,
        message: `"${toolName}" can require a working session but its published MCP input schema does not accept working_session. The server contract is invalid; update Orbit before retrying.`,
      },
    };
  }

  if (handle) {
    // A handle is validated on every call that presents one, whatever the
    // effect. An expired or foreign handle must never be quietly ignored.
    const attached = registry.attach({
      handle,
      callerKey,
      projectSlug,
      nodeId,
    });
    if (!attached.ok) {
      // Only the code and the actionable message travel back. The registration
      // itself carries caller identity and handle digests and never leaves.
      return {
        ...base,
        refusal: { code: attached.code, message: attached.message, tool: toolName, effect },
      };
    }
    const record = attached.record;
    registry.touch(record);
    if (needsRepoWorktree || ['orbit_read_file', 'orbit_list_files', 'orbit_exec_shell'].includes(toolName)) {
      for (const argumentName of PATH_ARGUMENT_NAMES) {
        const supplied = args?.[argumentName];
        if (!supplied) continue;
        const candidate = !isAbsolute(String(supplied))
          ? resolve(record.worktreePath, String(supplied))
          : supplied;
        if (isPathInsideWorkspace(candidate, record.worktreePath)) continue;
        return { ...base, session: record, workspaceRoot: record.worktreePath, refusal: pathContainmentRefusal({ toolName, argumentName, suppliedPath: supplied, record }) };
      }
    }
    return { ...base, session: record, workspaceRoot: record.worktreePath };
  }

  return base;
}
