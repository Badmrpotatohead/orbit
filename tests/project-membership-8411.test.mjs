import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import express from 'express';
import { JSDOM } from 'jsdom';
import { createProjectMembershipAuthority, MEMBER_CAPABILITIES } from '../src/project-membership.js';
import { createProjectMemberCheckouts } from '../src/project-member-checkouts.js';
import { createProjectMembershipSurface, mountProjectMembershipRoutes, createProjectMembershipToolCategory } from '../src/project-membership-surface.js';
import { mountProjectMembershipPanel } from '../src/modules/project-membership-ui.js';
import { createProjectMembershipRelay } from '../src/project-membership-relay.js';
import { WebSocket, WebSocketServer } from 'ws';

// Account-provider fixtures are independently authenticated identities, NOT
// hosted Orbit accounts. Hosted two-account verification remains required.
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-membership-'));
  const dbPath = join(dir, 'members.db');
  const db = new Database(dbPath);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  let clock = 1000;
  const accounts = new Map();
  const credentials = Object.fromEntries(['owner', 'member', 'outsider'].map(accountId => {
    const token = randomBytes(32).toString('base64url');
    accounts.set(token, { accountId, email: `${accountId}@example.test`, emailVerified: true, expiresAt: 9000 });
    return [accountId, token];
  }));
  const options = { db, now: () => clock,
    verifyAccount: async token => accounts.get(token),
    verifyRepository: async (accountId, repository) => ({ id: repository === 'other' ? 2 : 1,
      fullName: repository === 'other' ? 'owner/other' : 'owner/shared', canAdmin: accountId === 'owner' }),
    verifyNode: async (accountId, nodeCredential) => nodeCredential === `${accountId}-key`
      ? { nodeId: `${accountId}-node`, accountId } : null,
  };
  const authority = createProjectMembershipAuthority(options);
  const actors = Object.fromEntries(await Promise.all(Object.entries(credentials).map(async ([id, token]) => [id, await authority.authenticate(token)])));
  const projectId = await authority.registerProject(actors.owner, 'shared');
  const otherId = await authority.registerProject(actors.owner, 'other');
  const invite = (extra = {}) => authority.invite(actors.owner, projectId, { email: 'member@example.test', expiresAt: 5000, ...extra });
  const accept = async () => {
    const invitation = invite();
    authority.respond(actors.member, { code: invitation.code, accept: true });
    await authority.registerNode(actors.member, projectId, 'member-key');
    return authority.openSession(actors.member, projectId, 'member-node');
  };
  return { dir, db, dbPath, authority, actors, credentials, accounts, options, projectId, otherId, invite, accept, advance: value => { clock = value; } };
}
const denied = (fn, code) => assert.throws(fn, error => error.code === code);

test('full invite, verified-email acceptance, persistence and immediate active-session revocation', async t => {
  const f = await fixture(t);
  const invitation = f.invite();
  assert.equal(f.authority.list(f.actors.owner, f.projectId).invitations[0].status, 'pending');
  assert.equal(f.authority.pending(f.actors.member)[0].id, invitation.id);
  assert.deepEqual(f.authority.respond(f.actors.member, { code: invitation.code, accept: true }).capabilities, MEMBER_CAPABILITIES);
  const second = new Database(f.dbPath);
  try { assert.equal(second.prepare('SELECT member_account_id FROM project_memberships').get().member_account_id, 'member'); }
  finally { second.close(); }
  await f.authority.registerNode(f.actors.member, f.projectId, 'member-key');
  const session = f.authority.openSession(f.actors.member, f.projectId, 'member-node');
  assert.equal(f.authority.authorizeSession(session.id, f.projectId, 'run').accountId, 'member');
  let disconnected = false;
  session.signal.addEventListener('abort', () => { disconnected = true; });
  f.authority.revoke(f.actors.owner, f.projectId, { accountId: 'member' });
  assert.equal(disconnected, true);
  denied(() => f.authority.authorizeSession(session.id, f.projectId, 'run'), 'session_access_denied');
  denied(() => f.authority.discover(f.actors.member, f.projectId), 'project_access_denied');
  denied(() => f.authority.respond(f.actors.member, { code: invitation.code, accept: true }), 'invitation_unavailable');
});

test('discovery and session authorization expose one shared project only', async t => {
  const f = await fixture(t);
  await f.authority.registerNode(f.actors.owner, f.projectId, 'owner-key');
  await f.authority.registerNode(f.actors.owner, f.otherId, 'owner-key');
  const session = await f.accept();
  assert.deepEqual(f.authority.discover(f.actors.member, f.projectId), { projectId: f.projectId, capabilities: MEMBER_CAPABILITIES,
    nodes: [{ nodeId: 'member-node' }, { nodeId: 'owner-node' }] });
  denied(() => f.authority.discover(f.actors.member, f.otherId), 'project_access_denied');
  denied(() => f.authority.discover(f.actors.outsider, f.projectId), 'project_access_denied');
  denied(() => f.authority.authorizeSession(session.id, f.otherId, 'run'), 'session_access_denied');
  denied(() => f.authority.openSession(f.actors.member, f.projectId, 'owner-node'), 'node_access_denied');
  denied(() => f.authority.authorizeSession(session.id, f.projectId, 'vault'), 'session_access_denied');
  denied(() => f.authority.authorizeSession(session.id, f.projectId, 'settings'), 'session_access_denied');
});

test('deploy requires explicit owner delegation and capability changes close active sessions', async t => {
  const f = await fixture(t);
  const session = await f.accept();
  denied(() => f.authority.authorizeSession(session.id, f.projectId, 'deploy'), 'capability_denied');
  assert.equal(session.signal.aborted, false);
  denied(() => f.authority.delegate(f.actors.member, f.projectId, 'member', { ...MEMBER_CAPABILITIES, deploy: true }), 'owner_required');
  f.authority.delegate(f.actors.owner, f.projectId, 'member', { ...MEMBER_CAPABILITIES, deploy: true });
  assert.equal(session.signal.aborted, true);
  const delegated = f.authority.openSession(f.actors.member, f.projectId, 'member-node');
  assert.equal(f.authority.authorizeSession(delegated.id, f.projectId, 'deploy').capabilities.deploy, true);
});

test('invitation expiry, wrong email, decline, replay and pending revocation are denied', async t => {
  const f = await fixture(t);
  const invitation = f.invite();
  denied(() => f.authority.respond(f.actors.outsider, { code: invitation.code, accept: true }), 'invitation_unavailable');
  denied(() => f.authority.respond(f.actors.member, { code: invitation.code, accept: 'true' }), 'invalid_response');
  f.advance(5000);
  assert.deepEqual(f.authority.pending(f.actors.member), []);
  denied(() => f.authority.respond(f.actors.member, { code: invitation.code, accept: true }), 'invitation_unavailable');
  f.advance(1000);
  const decline = f.invite();
  f.authority.respond(f.actors.member, { inviteId: decline.id, accept: false });
  denied(() => f.authority.respond(f.actors.member, { code: decline.code, accept: true }), 'invitation_unavailable');
  const revoke = f.invite();
  f.authority.revoke(f.actors.owner, f.projectId, { inviteId: revoke.id });
  denied(() => f.authority.respond(f.actors.member, { code: revoke.code, accept: true }), 'invitation_unavailable');
});

test('revoke invalidates older invitations and re-invitation never resurrects old sessions', async t => {
  const f = await fixture(t);
  const oldInvite = f.invite({ capabilities: { ...MEMBER_CAPABILITIES, deploy: true } });
  const session = await f.accept();
  denied(() => f.authority.respond(f.actors.member, { code: oldInvite.code, accept: true }), 'already_member');
  f.authority.revoke(f.actors.owner, f.projectId, { accountId: 'member' });
  denied(() => f.authority.respond(f.actors.member, { code: oldInvite.code, accept: true }), 'invitation_unavailable');
  const fresh = f.invite();
  f.authority.respond(f.actors.member, { code: fresh.code, accept: true });
  denied(() => f.authority.authorizeSession(session.id, f.projectId, 'run'), 'session_access_denied');
  assert.deepEqual(f.authority.discover(f.actors.member, f.projectId).nodes, []);
});

test('authentication cannot be forged by fields or another authority; expiry fails closed', async t => {
  const f = await fixture(t);
  await assert.rejects(f.authority.authenticate({ accountId: 'owner', emailVerified: true }), { code: 'authentication_required' });
  denied(() => f.authority.list({ accountId: 'owner' }, f.projectId), 'authentication_required');
  const foreign = createProjectMembershipAuthority(f.options);
  denied(() => foreign.list(f.actors.owner, f.projectId), 'authentication_required');
  f.accounts.set('unverified', { accountId: 'owner', email: 'owner@example.test', emailVerified: false, expiresAt: 9000 });
  await assert.rejects(f.authority.authenticate('unverified'), { code: 'authentication_required' });
  const session = await f.accept();
  f.advance(9000);
  denied(() => f.authority.authorizeSession(session.id, f.projectId, 'run'), 'authentication_required');
  assert.equal(session.signal.aborted, true);
});

test('repository identity is provider verified and unaffected by checkout names and paths', async t => {
  const f = await fixture(t);
  assert.equal(await f.authority.registerProject(f.actors.owner, '/a/different/path'), f.projectId);
  await assert.rejects(f.authority.registerProject(f.actors.member, 'shared'), { code: 'repository_verification_required' });
  const hostile = createProjectMembershipAuthority({ ...f.options, verifyRepository: async () => ({ id: '/local/path', fullName: 'owner/shared', canAdmin: true }) });
  const actor = await hostile.authenticate(f.credentials.owner);
  await assert.rejects(hostile.registerProject(actor, 'shared'), { code: 'repository_verification_required' });
});

test('owner-only management, invalid flags, explicit expiry and hashed invitation storage', async t => {
  const f = await fixture(t);
  for (const action of [() => f.authority.list(f.actors.member, f.projectId),
    () => f.authority.invite(f.actors.member, f.projectId, {}),
    () => f.authority.revoke(f.actors.member, f.projectId, { accountId: 'owner' })]) denied(action, 'owner_required');
  denied(() => f.invite({ capabilities: { deploy: 'yes' } }), 'invalid_capabilities');
  denied(() => f.invite({ capabilities: { vault: true } }), 'invalid_capabilities');
  denied(() => f.invite({ expiresAt: 0 }), 'invalid_expiry');
  const invitation = f.invite();
  assert.equal(f.db.prepare('SELECT token_hash FROM project_membership_invites').get().token_hash.includes(invitation.code), false);
  assert.equal(JSON.stringify(f.authority.list(f.actors.owner, f.projectId)).includes(invitation.code), false);
  assert.equal(readFileSync(f.dbPath).includes(Buffer.from(invitation.code)), false);
});

test('node registration rechecks revocation after registry verification and rejects spoofed node credentials', async t => {
  const f = await fixture(t);
  await f.accept();
  await assert.rejects(f.authority.registerNode(f.actors.member, f.projectId, 'owner-key'), { code: 'node_verification_required' });
  let release;
  const racing = createProjectMembershipAuthority({ ...f.options, verifyNode: () => new Promise(resolve => { release = resolve; }) });
  const member = await racing.authenticate(f.credentials.member);
  const registration = racing.registerNode(member, f.projectId, 'member-key');
  f.authority.revoke(f.actors.owner, f.projectId, { accountId: 'member' });
  release({ nodeId: 'member-node', accountId: 'member' });
  await assert.rejects(registration, { code: 'project_access_denied' });
});

test('node-local checkout maps canonical cwd and shell, rejects missing/remote/stale mappings', async t => {
  const f = await fixture(t);
  const checkout = join(f.dir, 'checkout'); mkdirSync(checkout);
  let repositoryId = '1';
  const store = createProjectMemberCheckouts({ db: f.db, localNodeId: 'member-node', verifyLocalRepository: async () => repositoryId,
    resolveProjectRepositoryId: async id => id === f.projectId ? '1' : null });
  const args = { projectId: f.projectId, nodeId: 'member-node', githubRepositoryId: '1' };
  await assert.rejects(store.executionContext(args), { code: 'checkout_mapping_missing' });
  const shell = process.platform === 'win32' ? 'pwsh' : 'zsh';
  await assert.rejects(store.register({ ...args, nodeId: 'owner-node', canonicalPath: '/remote/owner', shell }), { code: 'remote_checkout_denied' });
  await assert.rejects(store.register({ ...args, canonicalPath: checkout, shell: 'pwsh; deploy' }), { code: 'invalid_shell' });
  await store.register({ ...args, canonicalPath: checkout, shell });
  const execution = await store.executionContext(args);
  assert.equal(execution.cwd, checkout);
  assert.equal(execution.shell, shell);
  assert.ok(execution.preamble.includes(JSON.stringify(checkout)));
  await assert.rejects(store.executionContext({ ...args, nodeId: 'owner-node' }), { code: 'remote_checkout_denied' });
  repositoryId = '2';
  await assert.rejects(store.executionContext(args), { code: 'checkout_mapping_stale' });
});

test('HTTP and MCP use the caller principal, refuse spoofed owner fields and redact provider failures', async t => {
  const f = await fixture(t);
  const execute = createProjectMembershipSurface({ authority: f.authority,
    resolvePrincipal: context => f.authority.authenticate(context.credential) });
  const app = express(); app.use(express.json());
  mountProjectMembershipRoutes({ app, execute,
    requireAccount: (req, res, next) => { req.credential = req.headers.authorization?.replace(/^Bearer /, ''); next(); } });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/project-membership/`;
  const request = async (action, body, token) => fetch(base + action, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const response = await request('invite', { projectId: f.projectId, email: 'member@example.test', expiresAt: 5000 }, f.credentials.owner);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const invitation = await response.json();
  const accept = await request('accept', { code: invitation.code }, f.credentials.member);
  assert.equal(accept.status, 200);
  const attack = await request('list', { projectId: f.projectId, accountId: 'owner' }, f.credentials.member);
  assert.equal(attack.status, 403);
  const category = createProjectMembershipToolCategory({ execute });
  const discovery = await category.execute('orbit_project_membership', { action: 'discover', projectId: f.otherId }, { credential: f.credentials.member });
  assert.equal(discovery.isError, true);
  assert.equal(JSON.parse(discovery.content[0].text).code, 'project_access_denied');
  const failing = createProjectMembershipToolCategory({ execute: () => { throw new Error('SECRET provider response'); } });
  assert.equal(JSON.stringify(await failing.execute('orbit_project_membership', {}, {})).includes('SECRET'), false);
});

test('project relay denies broad operations, supplies trusted scope and cuts off in-flight output on revoke', async t => {
  const f = await fixture(t);
  await f.accept();
  await f.authority.registerNode(f.actors.owner, f.projectId, 'owner-key');
  let release;
  let trusted;
  let closed;
  const gateway = createProjectMembershipRelay({ authority: f.authority, targetNodeId: 'owner-node', handlers: {
    queue: async (payload, grant) => { trusted = grant; return payload.content; },
    run: async () => new Promise(resolve => { release = resolve; }), deploy: async () => 'must not reach',
  } });
  const args = { accountCredential: f.credentials.member, nodeCredential: 'member-key', projectId: f.projectId,
    close: (...value) => { closed = value; } };
  const connection = await gateway.connect(args);
  assert.equal(await connection.request('queue', { projectId: f.otherId, accountId: 'owner', content: 'task' }), 'task');
  assert.equal(trusted.projectId, f.projectId);
  assert.equal(trusted.accountId, 'member');
  await assert.rejects(connection.request('vault'), { code: 'operation_denied' });
  await assert.rejects(connection.request('mcp:call'), { code: 'operation_denied' });
  await assert.rejects(connection.request('deploy'), { code: 'capability_denied' });
  await assert.rejects(gateway.connect({ ...args, projectId: f.otherId }), { code: 'project_access_denied' });
  await assert.rejects(gateway.connect({ ...args, accountCredential: f.credentials.outsider, nodeCredential: 'outsider-key' }), { code: 'project_access_denied' });
  const pending = connection.request('run');
  f.authority.revoke(f.actors.owner, f.projectId, { accountId: 'member' });
  assert.deepEqual(closed, [4403, 'Project membership ended.']);
  assert.equal(trusted.signal.aborted, true);
  release('private output');
  await assert.rejects(pending, { code: 'session_access_denied' });
});

test('revocation closes a real isolated WebSocket carrying an authenticated member project session', async t => {
  const f = await fixture(t);
  await f.accept();
  await f.authority.registerNode(f.actors.owner, f.projectId, 'owner-key');
  const gateway = createProjectMembershipRelay({ authority: f.authority, targetNodeId: 'owner-node', handlers: { queue: async () => 'queued' } });
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let serverConnection;
  server.on('connection', (socket, req) => {
    void (async () => {
      serverConnection = await gateway.connect({ accountCredential: req.headers.authorization?.slice(7),
        nodeCredential: req.headers['x-test-node-credential'], projectId: f.projectId,
        close: (code, reason) => socket.close(code, reason) });
      socket.on('close', () => serverConnection.disconnect());
      socket.send('ready');
    })().catch(() => socket.close(4403, 'Denied'));
  });
  t.after(() => { for (const socket of server.clients) socket.terminate(); server.close(); });
  await new Promise(resolve => server.once('listening', resolve));
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`, { headers: {
    Authorization: `Bearer ${f.credentials.member}`, 'x-test-node-credential': 'member-key',
  } });
  t.after(() => client.terminate());
  await new Promise((resolve, reject) => { client.once('message', resolve); client.once('error', reject); });
  assert.equal(await serverConnection.request('queue'), 'queued');
  const closed = new Promise(resolve => client.once('close', (code, reason) => resolve([code, reason.toString()])));
  f.authority.revoke(f.actors.owner, f.projectId, { accountId: 'member' });
  assert.deepEqual(await closed, [4403, 'Project membership ended.']);
});

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
test('static owner/member UI in light and dark themes renders safe text, capabilities and actions', async () => {
  for (const theme of ['light', 'dark']) {
    const dom = new JSDOM(`<main data-theme="${theme}" class="pw-settings-surface"><div id="panel"></div></main>`);
    const root = dom.window.document.getElementById('panel');
    const calls = [];
    const panel = mountProjectMembershipPanel({ root, projectId: 'shared', owner: true,
      request: async (action, args) => {
        calls.push([action, args]);
        return action === 'invite' ? { code: 'PRIVATE-INVITE-CODE' } : {
          members: [{ accountId: '<img src=x onerror=attack()>', capabilities: MEMBER_CAPABILITIES, revoked: false }],
          invitations: [{ id: 'invitation', email: 'member@example.test', status: 'pending', capabilities: MEMBER_CAPABILITIES }],
        };
      } });
    await settle();
    assert.match(root.textContent, /Deploy: denied/);
    assert.match(root.textContent, /Reserve numbers: allowed/);
    assert.equal(root.querySelector('img'), null);
    root.querySelector('[type=email]').value = 'member@example.test';
    [...root.querySelectorAll('button')].find(el => el.textContent === 'Create invitation').click();
    await settle();
    assert.equal(calls.filter(([action]) => action === 'invite').length, 1);
    assert.equal(root.querySelector('[aria-label="Invitation code"]').value, 'PRIVATE-INVITE-CODE');
    assert.equal(root.innerHTML.includes('PRIVATE-INVITE-CODE'), false);
    panel.dispose(); assert.equal(root.childNodes.length, 0);
    const member = mountProjectMembershipPanel({ root, projectId: 'shared', owner: false,
      request: async () => ({ invitations: [{ id: 'pending', email: 'member@example.test', status: 'pending', capabilities: MEMBER_CAPABILITIES }] }) });
    await settle();
    assert.deepEqual([...root.querySelectorAll('button')].map(el => el.textContent), ['Accept', 'Decline']);
    member.dispose(); dom.window.close();
  }
});
