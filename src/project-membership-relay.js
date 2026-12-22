import { withPrimaryBusyResponse } from './prompt-number-busy.js';
import { membershipError } from './project-membership.js';

// Intentionally no generic MCP, shell, vault, settings or account forwarding.
// Number allocation uses the existing live assignment protocol/transaction.
const operations = new Set(['queue', 'run', 'commit', 'push', 'deploy', 'reserveNumbers']);

/**
 * Project-only ingress for a hosting relay. The existing account roster must
 * remain separate. Handlers belong to the executing node and receive a trusted
 * grant separately from untrusted payload. They must propagate signal to work.
 */
export function createProjectMembershipRelay({ authority, targetNodeId, handlers, log = console.warn }) {
  if (!authority || !targetNodeId || !handlers) throw new TypeError('Authority, executing node and operation handlers are required.');
  return Object.freeze({
    async connect({ accountCredential, nodeCredential, projectId, close }) {
      if (typeof close !== 'function') throw new TypeError('A transport close callback is required.');
      const principal = await authority.authenticate(accountCredential);
      const source = await authority.registerNode(principal, projectId, nodeCredential);
      const roster = authority.discover(principal, projectId);
      if (!roster.nodes.some(node => node.nodeId === targetNodeId)) {
        throw membershipError('target_node_denied', 'The target node is not registered for this shared project.');
      }
      const session = authority.openSession(principal, projectId, source.nodeId);
      session.signal.addEventListener('abort', () => { close(4403, 'Project membership ended.'); }, { once: true });
      let disconnected = false;
      return Object.freeze({
        projectId, capabilities: roster.capabilities, signal: session.signal,
        get numbering() {
          const grant = authority.authorizeSession(session.id, projectId, 'reserveNumbers');
          return { projectId, ownerAccountId: grant.ownerAccountId, authorityNodeId: grant.authorityNodeId,
            sourceAccountId: grant.accountId, sourceNodeId: grant.nodeId };
        },
        async request(operation, payload = {}) {
          if (disconnected || !operations.has(operation) || typeof handlers[operation] !== 'function') {
            throw membershipError('operation_denied', 'Operation is unavailable on the project membership transport.');
          }
          const authorize = () => {
            const grant = authority.authorizeSession(session.id, projectId, operation);
            if (operation === 'reserveNumbers' && grant.authorityNodeId !== targetNodeId) {
              log(`[prompt-number-membership] refused project=${projectId} target=${targetNodeId} ownerPrimary=${grant.authorityNodeId} code=PROMPT_NUMBER_NOT_PRIMARY`);
              throw membershipError('PROMPT_NUMBER_NOT_PRIMARY', 'A member primary cannot issue numbers for this project. Use the owner’s configured primary.');
            }
            return grant;
          };
          const grant = authorize();
          const result = await handlers[operation](payload, { ...grant, targetNodeId, signal: session.signal, authorize });
          // Never disclose an in-flight response after a revocation/delegation.
          authority.authorizeSession(session.id, projectId, operation);
          return result;
        },
        disconnect() {
          disconnected = true;
          authority.closeSession(session.id);
        },
      });
    },
  });
}

/** Hosting adapter maps stable membership identity to the owner's local slug.
 * No project, authority, account, provisional batch or source from payload is trusted.
 */
export function createProjectNumberAssignmentHandler({ issue, resolveProject }) {
  if (typeof issue !== 'function' || typeof resolveProject !== 'function') throw new TypeError('Assignment and trusted project mapping are required.');
  return async (payload, context) => {
    const grant = context.authorize();
    const project = resolveProject(grant.projectId);
    if (!project) throw membershipError('project_mapping_missing', 'Owner project mapping is unavailable.', 503);
    if (typeof payload.requestKey !== 'string' || !payload.requestKey.trim()) {
      throw membershipError('request_key_required', 'A stable numbering request key is required.', 400);
    }
    return withPrimaryBusyResponse(() => issue({ project, sourceNodeId: grant.nodeId, authorityNodeId: grant.authorityNodeId,
      requesterFloor: payload.requesterFloor, sourceTakenLabels: payload.sourceTakenLabels,
      requestKey: payload.requestKey }, { authorize: () => {
      const current = context.authorize();
      return { ...current, project: resolveProject(current.projectId) };
    } }));
  };
}
