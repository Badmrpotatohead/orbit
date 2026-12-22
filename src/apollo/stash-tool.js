// ============================================================
// Orbit — Apollo orbit_stash_resolve (#7648)
// ============================================================
// This tool no longer owns a confirmation gate. Before #7648 it built an
// approval record, pushed it through the Electron IPC approval registry, and
// executed `resolveStash` inside a detached `.then()` — a second gate beside the
// staged-action gate every other Apollo write used, with its own settle
// endpoints (`/apollo/stash/confirm/:requestId`) and its own renderer fork.
//
// Now: `action: 'show'` is a read and runs; `pop`/`drop` are staged on the one
// shared gate through the injected `stageAction`, and are executed by
// POST /apollo/confirm/:approvalId after the operator approves. The stale-state
// check survived the move — the fingerprint is captured here at staging time and
// re-checked at execution time.

import { buildApolloActionGateCard, classifyApolloAction } from './action-gate.js';
import { resolveStash } from '../tools/stash-resolver.js';

export const APOLLO_STASH_ACTIONS = Object.freeze(['show', 'pop', 'drop']);

export async function executeApolloStashResolve({
  toolArgs = {},
  conversationId,
  turnId,
  signal,
  config,
  resolveProject,
  stageAction,
  gitStashFingerprint,
} = {}) {
  const action = typeof toolArgs.action === 'string' ? toolArgs.action.trim() : '';
  const projectSlug = typeof toolArgs.project === 'string' ? toolArgs.project.trim() : '';
  const stashId = toolArgs.stash_id ?? toolArgs.stash_index;
  if (!APOLLO_STASH_ACTIONS.includes(action)) {
    return { error: true, message: 'action must be explicitly set to show, pop, or drop.', status: 400 };
  }
  if (!projectSlug) {
    return { error: true, message: '"project" parameter is required.', status: 400 };
  }
  const { project, error } = resolveProject(projectSlug);
  if (error) return { error: true, message: error, status: 400 };

  if (action === 'show') {
    const stashResult = await resolveStash({
      action: 'show',
      project: projectSlug,
      stashId,
      signal,
      config,
    });
    if (!stashResult.success) {
      return { error: true, message: stashResult.error || 'git stash show failed', status: 400 };
    }
    return { result: stashResult };
  }

  if (typeof stageAction !== 'function') {
    return { error: true, message: 'orbit_stash_resolve cannot stage an approval in this context.', status: 500 };
  }

  const approvedStashId = stashId == null || String(stashId).trim() === '' ? 'stash@{0}' : String(stashId).trim();
  const command = `git stash ${action} ${approvedStashId}`;
  const gateArgs = { project: projectSlug, action, stash_id: approvedStashId };
  const classification = classifyApolloAction('orbit_stash_resolve', gateArgs);

  // Captured at staging time. `/apollo/confirm/:approvalId` re-reads it before
  // running and refuses if the stash list moved underneath the approval.
  let gitFingerprint = null;
  if (typeof gitStashFingerprint === 'function') {
    try {
      gitFingerprint = await gitStashFingerprint(project.path);
    } catch {
      gitFingerprint = null;
    }
  }

  const card = {
    ...buildApolloActionGateCard({
      name: 'orbit_stash_resolve',
      args: gateArgs,
      projectSlug,
      classification,
    }),
    title: action === 'drop' ? 'Drop Stash' : 'Apply Stash',
    command,
    warning: action === 'drop' ? 'This cannot be undone.' : null,
  };

  const approvalId = stageAction({
    binding: 'stashResolve',
    projectSlug,
    params: {
      name: 'orbit_stash_resolve',
      params: gateArgs,
      cwd: project.path,
      command,
      gitFingerprint,
    },
    confirmationCard: card,
    meta: {
      tool: 'orbit_stash_resolve',
      tier: classification.tier,
      category: classification.category,
      conversationId,
      turnId,
    },
  });

  return {
    result: {
      confirmation_required: true,
      approvalId,
      confirmationCard: card,
      summary: card.description,
    },
  };
}
