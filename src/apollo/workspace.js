import { mcpWorkingSessionBindingKey } from '../mcp-working-session.js';

// Apollo shares the MCP working-session registry and provisioner, not another
// worktree map or lifecycle. Conversation identity survives HTTP reconnects.
export function createApolloWorkspaceResolver({ registry, projects, getNode, provision }) {
  return async ({ conversationId, project, create = false }) => {
    if (!conversationId) throw new Error('A conversation id is required for a task checkout. Retry in the current conversation.');
    const canonical = projects()[project];
    if (!canonical?.path) throw new Error(`Unknown project '${project}'. Use orbit_list_projects first.`);
    const node = getNode();
    const callerKey = 'apollo:local-operator';
    const bindingKey = mcpWorkingSessionBindingKey({ callerKey, projectSlug: project, nodeId: node.nodeId, taskKey: `apollo:${conversationId}`, authenticated: true });
    let resolved = registry.resolveBound({ bindingKey, callerKey, projectSlug: project, nodeId: node.nodeId });
    if (!resolved && create) {
      resolved = await registry.ensureBound({
        bindingKey, callerKey, projectSlug: project, projectRoot: canonical.path,
        taskScope: `apollo:${conversationId}`, node,
        provision: ({ workspaceId }) => provision({
          projectRoot: canonical.path, sessionId: workspaceId, kind: 'external-agent',
          configuredBranch: canonical.settings?.worktree?.workspaceBranch
            ? canonical.gitPublish?.branch ?? null
            : canonical.settings?.worktree?.canonicalBranch ?? null,
        }),
      });
    }
    if (resolved && !resolved.ok) throw new Error(resolved.message || resolved.code);
    if (resolved?.record) registry.touch(resolved.record);
    return resolved?.record || null;
  };
}
