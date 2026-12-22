// #8573 — an agent bound to one project must not change another project's
// files without the operator. Two kinds of binding:
//
//  - A project-agent credential (project token or loopback project header) is
//    scoped to one project. A write or delete in any other project is refused.
//  - A working session (orbit_start_worktree_session) binds the caller to one
//    project. A write into a different registered project is staged for
//    approval in the Queue tab instead of landing directly.
//
// Writes to the global context directory and operator-chosen destinations
// outside every repository are not project writes and are not affected here.

import { projectAgentScopeMismatch } from './mcp-project-auth.js';

function slug(value) {
  return String(value ?? '').trim();
}

/**
 * @returns {null | { action: 'refuse', body: object } | { action: 'stage', boundProject: string }}
 */
export function crossProjectWriteDecision({ authorization = null, workingSessionProject = null, targetProject = null } = {}) {
  const target = slug(targetProject);
  if (!target) return null;
  const mismatch = projectAgentScopeMismatch(authorization, target);
  if (mismatch) return { action: 'refuse', body: mismatch };
  const bound = slug(workingSessionProject);
  if (bound && bound !== target) return { action: 'stage', boundProject: bound };
  return null;
}
