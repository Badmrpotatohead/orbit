import { createHash, randomBytes, randomUUID } from 'node:crypto';

export const MEMBER_CAPABILITIES = Object.freeze({
  reserveNumbers: true, queue: true, run: true, commit: true, push: true, deploy: false,
});
const capabilityNames = Object.keys(MEMBER_CAPABILITIES);
const digest = value => createHash('sha256').update(value).digest('hex');
const text = value => typeof value === 'string' ? value.trim() : '';

export function membershipError(code, message, status = 403) {
  return Object.assign(new Error(message), { code, status });
}

function capabilities(input = MEMBER_CAPABILITIES) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !capabilityNames.includes(key))
      || Object.values(input).some(value => typeof value !== 'boolean')) {
    throw membershipError('invalid_capabilities', 'Capabilities must be explicit boolean flags.', 400);
  }
  return Object.fromEntries(capabilityNames.map(key => [key, input[key] === true]));
}

function email(value) {
  const normalized = text(value).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw membershipError('invalid_email', 'A valid invitation email is required.', 400);
  }
  return normalized;
}

/** Additive schema, separate from queue/numbering/account and credential stores. */
export function initializeProjectMembership(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_membership_projects (
      project_id TEXT PRIMARY KEY, github_repository_id TEXT NOT NULL UNIQUE,
      repository_name TEXT NOT NULL, owner_account_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS project_membership_invites (
      invite_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL, email TEXT NOT NULL, capabilities TEXT NOT NULL,
      expires_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      accepted_account_id TEXT
    );
    CREATE INDEX IF NOT EXISTS project_membership_invites_email
      ON project_membership_invites(email, status);
    CREATE TABLE IF NOT EXISTS project_memberships (
      project_id TEXT NOT NULL, member_account_id TEXT NOT NULL,
      capabilities TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      revoked INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(project_id, member_account_id)
    );
    CREATE TABLE IF NOT EXISTS project_member_nodes (
      project_id TEXT NOT NULL, node_id TEXT NOT NULL, account_id TEXT NOT NULL,
      PRIMARY KEY(project_id, node_id)
    );
  `);
  const columns = db.prepare('PRAGMA table_info(project_membership_projects)').all();
  if (!columns.some(column => column.name === 'number_authority_node_id')) {
    db.exec('ALTER TABLE project_membership_projects ADD COLUMN number_authority_node_id TEXT');
  }
}

/**
 * Hosting adapter must verify credentials with the account service, GitHub, and
 * relay node registry. Never implement these callbacks by decoding unverified
 * JWTs or accepting request fields as identities. Principals are opaque and
 * private to this authority instance; there is no bearer-token exchange.
 *
 * Deliberately not installed on Orbit's account-wide relay: that relay's server
 * must adopt the project authorization gate before cross-account routing opens.
 */
export function createProjectMembershipAuthority({ db, verifyAccount, verifyRepository, verifyNode, now = Date.now }) {
  if (![verifyAccount, verifyRepository, verifyNode].every(fn => typeof fn === 'function')) {
    throw new TypeError('Membership requires verified account, repository and node adapters.');
  }
  initializeProjectMembership(db);
  const principals = new WeakMap();
  const sessions = new Map();

  function actor(principal) {
    const identity = principal && principals.get(principal);
    if (!identity || identity.expiresAt <= now()) {
      throw membershipError('authentication_required', 'Sign in to your own Orbit account.', 401);
    }
    return identity;
  }
  function project(projectId) {
    const row = db.prepare('SELECT * FROM project_membership_projects WHERE project_id = ?').get(projectId);
    if (!row) throw membershipError('project_access_denied', 'Project access denied.');
    return row;
  }
  function owner(principal, projectId) {
    const identity = actor(principal);
    const row = project(projectId);
    if (row.owner_account_id !== identity.accountId) {
      throw membershipError('owner_required', 'Only the project owner can manage membership.');
    }
    return row;
  }
  function access(principal, projectId, capability = null) {
    const identity = actor(principal);
    const row = project(projectId);
    if (row.owner_account_id === identity.accountId) return { owner: true, revision: 0, capabilities: Object.fromEntries(capabilityNames.map(key => [key, true])) };
    const member = db.prepare('SELECT * FROM project_memberships WHERE project_id = ? AND member_account_id = ?')
      .get(projectId, identity.accountId);
    if (!member || member.revoked) throw membershipError('project_access_denied', 'Project membership is absent or revoked.');
    const flags = JSON.parse(member.capabilities);
    if (capability && (!capabilityNames.includes(capability) || flags[capability] !== true)) {
      throw membershipError('capability_denied', `Project membership does not allow ${capability}.`);
    }
    return { owner: false, revision: member.revision, capabilities: flags };
  }
  function cancelSessions(projectId, accountId, reason) {
    for (const [id, session] of sessions) {
      if (session.projectId !== projectId || session.accountId !== accountId) continue;
      sessions.delete(id);
      session.controller.abort(membershipError('membership_revoked', reason));
    }
  }
  function numberAuthority(principal, projectId) {
    access(principal, projectId, 'reserveNumbers');
    const row = project(projectId);
    if (!row.number_authority_node_id) throw membershipError('number_authority_unavailable', 'The project owner has not configured a numbering primary.', 503);
    return { projectId, ownerAccountId: row.owner_account_id, authorityNodeId: row.number_authority_node_id };
  }
  function inviteView(row) {
    return { id: row.invite_id, projectId: row.project_id, email: row.email,
      capabilities: JSON.parse(row.capabilities), expiresAt: row.expires_at,
      status: row.status === 'pending' && row.expires_at <= now() ? 'expired' : row.status };
  }

  return Object.freeze({
    async authenticate(credential) {
      const verified = await verifyAccount(credential);
      if (!text(verified?.accountId) || verified?.emailVerified !== true
          || !Number.isFinite(verified?.expiresAt) || verified.expiresAt <= now()) {
        throw membershipError('authentication_required', 'A verified account and email are required.', 401);
      }
      const principal = Object.freeze({});
      principals.set(principal, { accountId: verified.accountId, email: email(verified.email), expiresAt: verified.expiresAt });
      return principal;
    },
    async registerProject(principal, repository) {
      const identity = actor(principal);
      const verified = await verifyRepository(identity.accountId, repository);
      // A remote URL or a filesystem path is never a verified repository ID.
      if (!/^[1-9]\d*$/.test(String(verified?.id || '')) || !text(verified?.fullName) || verified?.canAdmin !== true) {
        throw membershipError('repository_verification_required', 'Verify GitHub repository identity and administration permission.');
      }
      return db.transaction(() => {
        actor(principal);
        const existing = db.prepare('SELECT * FROM project_membership_projects WHERE github_repository_id = ?').get(String(verified.id));
        if (existing) { owner(principal, existing.project_id); return existing.project_id; }
        const id = `project_${randomUUID()}`;
        db.prepare('INSERT INTO project_membership_projects (project_id, github_repository_id, repository_name, owner_account_id) VALUES (?, ?, ?, ?)')
          .run(id, String(verified.id), verified.fullName, identity.accountId);
        return id;
      }).immediate();
    },
    invite(principal, projectId, { email: address, capabilities: flags = MEMBER_CAPABILITIES, expiresAt } = {}) {
      owner(principal, projectId);
      const target = email(address);
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= now()) {
        throw membershipError('invalid_expiry', 'Choose a future invitation expiry.', 400);
      }
      const token = randomBytes(32).toString('base64url');
      const id = randomUUID();
      db.prepare('INSERT INTO project_membership_invites (invite_id, token_hash, project_id, email, capabilities, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, digest(token), projectId, target, JSON.stringify(capabilities(flags)), expiresAt);
      // The code is returned once to the owner. Nothing sends mail or messages.
      return { ...inviteView(db.prepare('SELECT * FROM project_membership_invites WHERE invite_id = ?').get(id)), code: token };
    },
    pending(principal) {
      const identity = actor(principal);
      return db.prepare("SELECT * FROM project_membership_invites WHERE email = ? AND status = 'pending' AND expires_at > ?")
        .all(identity.email, now()).map(inviteView);
    },
    respond(principal, { inviteId, code, accept }) {
      const identity = actor(principal);
      if (typeof accept !== 'boolean') throw membershipError('invalid_response', 'Choose accept or decline.', 400);
      return db.transaction(() => {
        const row = text(code)
          ? db.prepare('SELECT * FROM project_membership_invites WHERE token_hash = ?').get(digest(text(code)))
          : db.prepare('SELECT * FROM project_membership_invites WHERE invite_id = ?').get(text(inviteId));
        if (!row || row.email !== identity.email || row.status !== 'pending' || row.expires_at <= now()) {
          throw membershipError('invitation_unavailable', 'Invitation is unavailable, expired, or addressed to another verified email.');
        }
        const owningProject = project(row.project_id);
        if (owningProject.owner_account_id === identity.accountId) throw membershipError('owner_already_member', 'The owner already has project access.');
        if (accept) {
          // Existing active grants cannot be elevated by accepting an older invitation.
          const existing = db.prepare('SELECT * FROM project_memberships WHERE project_id = ? AND member_account_id = ?').get(row.project_id, identity.accountId);
          if (existing && !existing.revoked) throw membershipError('already_member', 'Project membership is already active.');
          db.prepare(`INSERT INTO project_memberships (project_id, member_account_id, capabilities) VALUES (?, ?, ?)
            ON CONFLICT(project_id, member_account_id) DO UPDATE SET capabilities = excluded.capabilities, revision = revision + 1, revoked = 0`)
            .run(row.project_id, identity.accountId, row.capabilities);
        }
        db.prepare('UPDATE project_membership_invites SET status = ?, accepted_account_id = ? WHERE invite_id = ?')
          .run(accept ? 'accepted' : 'declined', accept ? identity.accountId : null, row.invite_id);
        return { projectId: row.project_id, status: accept ? 'accepted' : 'declined', capabilities: JSON.parse(row.capabilities) };
      }).immediate();
    },
    list(principal, projectId) {
      owner(principal, projectId);
      return {
        members: db.prepare('SELECT member_account_id, capabilities, revoked FROM project_memberships WHERE project_id = ?').all(projectId)
          .map(row => ({ accountId: row.member_account_id, capabilities: JSON.parse(row.capabilities), revoked: Boolean(row.revoked) })),
        invitations: db.prepare('SELECT * FROM project_membership_invites WHERE project_id = ?').all(projectId).map(inviteView),
      };
    },
    revoke(principal, projectId, { accountId, inviteId } = {}) {
      owner(principal, projectId);
      if (!text(accountId) && !text(inviteId)) throw membershipError('revocation_target_required', 'Choose a member or invitation.', 400);
      db.transaction(() => {
        if (text(accountId)) {
          db.prepare('UPDATE project_memberships SET revoked = 1, revision = revision + 1 WHERE project_id = ? AND member_account_id = ?').run(projectId, accountId);
          // Revoke every outstanding invitation for that accepted address too.
          db.prepare(`UPDATE project_membership_invites SET status = 'revoked' WHERE project_id = ? AND email IN
            (SELECT email FROM project_membership_invites WHERE project_id = ? AND accepted_account_id = ?)`)
            .run(projectId, projectId, accountId);
          db.prepare('DELETE FROM project_member_nodes WHERE project_id = ? AND account_id = ?').run(projectId, accountId);
        }
        if (text(inviteId)) db.prepare("UPDATE project_membership_invites SET status = 'revoked' WHERE project_id = ? AND invite_id = ? AND status = 'pending'").run(projectId, inviteId);
      }).immediate();
      if (text(accountId)) cancelSessions(projectId, accountId, 'The project owner revoked membership.');
      return { revoked: true };
    },
    delegate(principal, projectId, accountId, flags) {
      owner(principal, projectId);
      const result = db.prepare('UPDATE project_memberships SET capabilities = ?, revision = revision + 1 WHERE project_id = ? AND member_account_id = ? AND revoked = 0')
        .run(JSON.stringify(capabilities(flags)), projectId, accountId);
      if (!result.changes) throw membershipError('member_not_found', 'Active project member was not found.', 404);
      cancelSessions(projectId, accountId, 'The project owner changed capabilities. Reauthenticate.');
      return { capabilities: capabilities(flags) };
    },
    async registerNode(principal, projectId, nodeCredential) {
      const identity = actor(principal);
      access(principal, projectId);
      const verified = await verifyNode(identity.accountId, nodeCredential);
      // Recheck after asynchronous registry access: revocation may have raced it.
      access(principal, projectId);
      const nodeId = text(verified?.nodeId);
      if (!nodeId || verified?.accountId !== identity.accountId) throw membershipError('node_verification_required', 'Node must belong to the signed-in account.');
      const existing = db.prepare('SELECT account_id FROM project_member_nodes WHERE project_id = ? AND node_id = ?').get(projectId, nodeId);
      if (existing && existing.account_id !== identity.accountId) throw membershipError('node_identity_conflict', 'Node identity is already registered.');
      db.prepare('INSERT OR IGNORE INTO project_member_nodes VALUES (?, ?, ?)').run(projectId, nodeId, identity.accountId);
      return { projectId, nodeId };
    },
    async configureNumberAuthority(principal, projectId, nodeCredential) {
      const row = owner(principal, projectId);
      const verified = await verifyNode(row.owner_account_id, nodeCredential);
      owner(principal, projectId);
      const nodeId = text(verified?.nodeId).toLowerCase();
      if (!nodeId || verified?.accountId !== row.owner_account_id || verified?.isPrimary !== true) {
        throw membershipError('owner_primary_required', 'Numbering requires the owner account’s verified configured primary.');
      }
      return db.transaction(() => {
        const current = owner(principal, projectId);
        if (current.number_authority_node_id && current.number_authority_node_id !== nodeId) {
          throw membershipError('authority_transfer_required', 'Fence and transfer the existing numbering ledger before changing authority.', 409);
        }
        db.prepare('UPDATE project_membership_projects SET number_authority_node_id = ? WHERE project_id = ?').run(nodeId, projectId);
        return { projectId, ownerAccountId: current.owner_account_id, authorityNodeId: nodeId };
      }).immediate();
    },
    numberAuthority,
    discover(principal, projectId) {
      const grant = access(principal, projectId);
      // No account-wide roster, local paths, URLs, tokens, keys or vault data.
      return { projectId, capabilities: grant.capabilities,
        nodes: db.prepare('SELECT node_id FROM project_member_nodes WHERE project_id = ?').all(projectId).map(row => ({ nodeId: row.node_id })) };
    },
    openSession(principal, projectId, nodeId) {
      const identity = actor(principal);
      const grant = access(principal, projectId);
      const node = db.prepare('SELECT * FROM project_member_nodes WHERE project_id = ? AND node_id = ?').get(projectId, nodeId);
      if (!node || node.account_id !== identity.accountId) throw membershipError('node_access_denied', 'Authenticate your own registered node.');
      const id = randomUUID();
      const controller = new AbortController();
      sessions.set(id, { principal, projectId, nodeId, accountId: identity.accountId, revision: grant.revision, controller });
      return { id, projectId, signal: controller.signal };
    },
    authorizeSession(sessionId, projectId, capability) {
      const session = sessions.get(sessionId);
      if (!session || session.projectId !== projectId || !capabilityNames.includes(capability)) {
        throw membershipError('session_access_denied', 'Session does not authorize this project operation.');
      }
      try {
        const grant = access(session.principal, projectId, capability);
        if (grant.revision !== session.revision) throw membershipError('membership_changed', 'Membership changed. Reauthenticate.');
        const numbering = capability === 'reserveNumbers' ? numberAuthority(session.principal, projectId) : {};
        return { projectId, nodeId: session.nodeId, accountId: session.accountId, capabilities: grant.capabilities, ...numbering };
      } catch (error) {
        // A denied capability does not close an otherwise valid project session.
        if (error.code !== 'capability_denied') {
          sessions.delete(sessionId);
          session.controller.abort(error);
        }
        throw error;
      }
    },
    closeSession(sessionId) {
      const session = sessions.get(sessionId);
      sessions.delete(sessionId);
      session?.controller.abort();
    },
  });
}
