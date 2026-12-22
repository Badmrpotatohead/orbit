import { MEMBER_CAPABILITIES, membershipError } from './project-membership.js';

export const PROJECT_MEMBERSHIP_ACTIONS = Object.freeze([
  'register', 'invite', 'list', 'pending', 'accept', 'decline', 'revoke', 'delegate', 'discover',
]);

/**
 * HTTP and MCP share a single dispatch policy. resolvePrincipal must return an
 * opaque principal created by authority.authenticate, based on the request's
 * verified credential. Never use the node owner's account for a remote caller.
 */
export function createProjectMembershipSurface({ authority, resolvePrincipal }) {
  if (!authority || typeof resolvePrincipal !== 'function') throw new TypeError('A membership authority and authenticated principal resolver are required.');
  return async function execute(action, args = {}, context) {
    if (!PROJECT_MEMBERSHIP_ACTIONS.includes(action)) throw membershipError('invalid_action', 'Unknown project membership action.', 400);
    const principal = await resolvePrincipal(context);
    const projectId = args.projectId;
    switch (action) {
      case 'register': return { projectId: await authority.registerProject(principal, args.repository) };
      case 'invite': return authority.invite(principal, projectId, { email: args.email, expiresAt: args.expiresAt, capabilities: args.capabilities ?? MEMBER_CAPABILITIES });
      case 'list': return authority.list(principal, projectId);
      case 'pending': return { invitations: authority.pending(principal) };
      case 'accept':
      case 'decline': return authority.respond(principal, { inviteId: args.inviteId, code: args.code, accept: action === 'accept' });
      case 'revoke': return authority.revoke(principal, projectId, { accountId: args.accountId, inviteId: args.inviteId });
      case 'delegate': return authority.delegate(principal, projectId, args.accountId, args.capabilities);
      case 'discover': return authority.discover(principal, projectId);
      default: throw membershipError('invalid_action', 'Unknown project membership action.', 400);
    }
  };
}

/** Install only behind the hosting service's route-owned account authentication. */
export function mountProjectMembershipRoutes({ app, execute, requireAccount }) {
  if (typeof requireAccount !== 'function') throw new TypeError('Account authentication middleware is required.');
  app.post('/api/project-membership/:action', requireAccount, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await execute(req.params.action, req.body || {}, req)); }
    catch (error) {
      const known = typeof error.code === 'string' && Number.isInteger(error.status);
      res.status(known ? error.status : 503).json({ code: known ? error.code : 'membership_unavailable',
        error: known ? error.message : 'Project membership is unavailable.' });
    }
  });
}

export const PROJECT_MEMBERSHIP_TOOL = Object.freeze({
  name: 'orbit_project_membership',
  description: 'Manage project invitations and membership for your signed-in Orbit account. Invitations are returned as codes; no email or message is sent. Discovery is limited to the requested shared project. Deploy is denied by default. Does not implement cross-account number routing.',
  inputSchema: {
    type: 'object', required: ['action'], additionalProperties: false,
    properties: {
      action: { type: 'string', enum: PROJECT_MEMBERSHIP_ACTIONS },
      projectId: { type: 'string' }, repository: { type: 'string' }, email: { type: 'string' },
      expiresAt: { type: 'integer', description: 'Explicit future invitation expiration in epoch milliseconds.' },
      inviteId: { type: 'string' }, code: { type: 'string' }, accountId: { type: 'string', description: 'Target member for owner revocation or delegation; never the authenticated caller identity.' },
      capabilities: { type: 'object', additionalProperties: false,
        properties: Object.fromEntries(Object.keys(MEMBER_CAPABILITIES).map(key => [key, { type: 'boolean' }])) },
    },
  },
});

export function createProjectMembershipToolCategory({ execute }) {
  return { category: 'project-membership', toolNames: [PROJECT_MEMBERSHIP_TOOL.name],
    async execute(name, args, context) {
      if (name !== PROJECT_MEMBERSHIP_TOOL.name) return undefined;
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await execute(args.action, args, context)) }] };
      } catch (error) {
        const known = typeof error.code === 'string' && Number.isInteger(error.status);
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: known ? error.code : 'membership_unavailable',
          error: known ? error.message : 'Project membership is unavailable.' }) }] };
      }
    },
  };
}
