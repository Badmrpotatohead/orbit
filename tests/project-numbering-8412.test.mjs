import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import express from 'express';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = join(process.cwd(), '.orbit', 'tmp', `numbering-8412-${randomUUID()}`);
mkdirSync(root, { recursive: true });
const logPath = join(root, 'COMPLETION_LOG.md');
const log = '# Completion Log\n';
writeFileSync(logPath, log);
writeFileSync(join(root, 'config.json'), JSON.stringify({ projectsRoot: root, settings: {}, projects: {
  shared: { path: root, nextPromptNumber: 1 },
  'member-slug': { path: root, nextPromptNumber: 1 },
} }));
process.env.ORBIT_CONFIG_DIR = root;
const { createProjectMembershipAuthority, MEMBER_CAPABILITIES } = await import('../src/project-membership.js');
const { createProjectMembershipRelay, createProjectNumberAssignmentHandler } = await import('../src/project-membership-relay.js');
const { assignPromptNumberWithDb, ensurePromptNumberAssignmentSchema,
  markPromptNumberAssignmentOrphanedWithDb, exportPromptNumberAssignmentLedgerWithDb,
  importPromptNumberAssignmentLedgerWithDb, bindPromptNumberAssignmentWithDb } = await import('../src/prompt-number-block-leases.js');
const queue = await import('../src/queue.js');
const { mutateConfig, loadConfig } = await import('../src/config.js');
const { createProjectPromptNumberTransport } = await import('../src/relay-client.js');
const { inspectPromptNumberDrift } = await import('../src/prompt-number-drift.js');
const { registerPromptNumberReservationRoute } = await import('../src/prompt-number-reservation-route.js');
const { runPromptNumberClaim, requestAuthorityReservation } = await import('../scripts/prompt-number-claim.mjs');
await queue.initQueue();
const db = queue.getDb();
const OWNER = '11111111-1111-4111-8111-111111111111';
const MEMBER = '22222222-2222-4222-8222-222222222222';
const primary = extra => queue.configurePromptNumberAssignments({ localNodeId: OWNER,
  authorityNodeId: OWNER, authorityReady: true, ...extra });
test.after(async () => {
  queue.configureProjectPromptNumberMembership();
  await (await import('../src/git-executor.js')).resetGitExecutorForTests();
  db.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

// Two independently authenticated account-provider fixtures, never real BLC or
// hosted account credentials. Hosted account observation remains a separate gate.
async function fixture(t, { issue = queue.issuePromptNumberAssignment } = {}) {
  const membershipDb = new Database(':memory:');
  t.after(() => { queue.configureProjectPromptNumberMembership(); membershipDb.close(); });
  const accounts = new Map();
  const credentials = Object.fromEntries(['owner-account', 'member-account', 'outsider-account'].map(accountId => {
    const token = randomBytes(32).toString('base64url');
    accounts.set(token, { accountId, email: `${accountId}@example.test`, emailVerified: true, expiresAt: 9999 });
    return [accountId, token];
  }));
  const nodeCredentials = new Map([
    ['owner-key', { nodeId: OWNER, accountId: 'owner-account', isPrimary: true }],
    ['member-key', { nodeId: MEMBER, accountId: 'member-account', isPrimary: true }],
    ['new-owner-key', { nodeId: '33333333-3333-4333-8333-333333333333', accountId: 'owner-account', isPrimary: true }],
  ]);
  const authority = createProjectMembershipAuthority({ db: membershipDb, now: () => 1000,
    verifyAccount: async token => accounts.get(token),
    verifyRepository: async accountId => ({ id: '999', fullName: 'fixture/shared', canAdmin: accountId === 'owner-account' }),
    verifyNode: async (accountId, credential) => nodeCredentials.get(credential)?.accountId === accountId ? nodeCredentials.get(credential) : null,
  });
  const owner = await authority.authenticate(credentials['owner-account']);
  const member = await authority.authenticate(credentials['member-account']);
  const projectId = await authority.registerProject(owner, 'fixture/shared');
  const invitation = authority.invite(owner, projectId, { email: 'member-account@example.test', expiresAt: 5000 });
  authority.respond(member, { code: invitation.code, accept: true });
  await authority.registerNode(owner, projectId, 'owner-key');
  await authority.registerNode(member, projectId, 'member-key');
  await authority.configureNumberAuthority(owner, projectId, 'owner-key');
  mutateConfig(config => { for (const project of Object.values(config.projects)) project.membershipProjectId = projectId; });
  const logs = [];
  let online = true;
  const gateway = createProjectMembershipRelay({ authority, targetNodeId: OWNER, log: line => logs.push(line),
    handlers: { reserveNumbers: createProjectNumberAssignmentHandler({
      resolveProject: id => id === projectId ? 'shared' : null,
      issue: (...args) => {
        if (!online) throw Object.assign(new Error('Owner primary is offline; no fallback.'), { code: 'node_offline' });
        return issue(...args);
      },
    }) } });
  const connect = async account => gateway.connect({ projectId, accountCredential: credentials[`${account}-account`],
    nodeCredential: `${account}-key`, close: () => {} });
  const ownerConnection = await connect('owner');
  const memberConnection = await connect('member');
  t.after(() => { ownerConnection.disconnect(); memberConnection.disconnect(); });
  const transport = connection => createProjectPromptNumberTransport({ resolveConnection: () => connection });
  const use = connection => queue.configureProjectPromptNumberMembership({ resolveProject: transport(connection) });
  use(ownerConnection); primary();
  return { authority, owner, member, projectId, ownerConnection, memberConnection, credentials,
    logs, use, transport, offline: () => { online = false; }, membershipDb };
}

test('only owner verified primary can set the persistent project numbering authority; no automatic transfer', async t => {
  const f = await fixture(t);
  await assert.rejects(f.authority.configureNumberAuthority(f.member, f.projectId, 'member-key'), { code: 'owner_required' });
  await assert.rejects(f.authority.configureNumberAuthority(f.owner, f.projectId, 'member-key'), { code: 'owner_primary_required' });
  await assert.rejects(f.authority.configureNumberAuthority(f.owner, f.projectId, 'new-owner-key'), { code: 'authority_transfer_required' });
  assert.equal(f.authority.numberAuthority(f.member, f.projectId).authorityNodeId, OWNER);
  assert.equal(f.membershipDb.prepare('SELECT number_authority_node_id FROM project_membership_projects').get().number_authority_node_id, OWNER);
});

test('two distinct accounts concurrently reserve 64 each, repeated three times, with zero duplicates over authenticated HTTP', async t => {
  const f = await fixture(t);
  const app = express(); app.use(express.json());
  app.post('/reserve', async (req, res) => {
    let connection;
    try {
      connection = await createProjectMembershipRelay({ authority: f.authority, targetNodeId: OWNER,
        handlers: { reserveNumbers: createProjectNumberAssignmentHandler({ issue: queue.issuePromptNumberAssignment,
          resolveProject: id => id === f.projectId ? 'shared' : null }) } }).connect({
        accountCredential: req.headers.authorization?.slice(7), nodeCredential: req.headers['x-node-credential'],
        projectId: f.projectId, close: () => {},
      });
      res.json(await connection.request('reserveNumbers', req.body));
    } catch (error) { res.status(403).json({ code: error.code, error: error.message }); }
    finally { connection?.disconnect(); }
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const seen = new Set();
  for (let round = 0; round < 3; round++) {
    const reservations = await Promise.all(['owner', 'member'].flatMap(account => Array.from({ length: 64 }, async (_, index) => {
      const requestKey = `stress-${round}-${account}-${index}`;
      const response = await fetch(`http://127.0.0.1:${server.address().port}/reserve`, { method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${f.credentials[`${account}-account`]}`,
          'x-node-credential': `${account}-key` },
        body: JSON.stringify({ requestKey, requesterFloor: 1, authorityNodeId: MEMBER, project: 'unrelated',
          sourceNodeId: OWNER, sourceAccountId: 'forged-owner', provisionalAssignments: [{ project: 'unrelated' }] }),
      });
      const assignment = await response.json(); assert.equal(response.status, 200, JSON.stringify(assignment));
      assert.equal(assignment.sourceAccountId, `${account}-account`);
      assert.equal(assignment.ownerAccountId, 'owner-account');
      assert.equal(assignment.project, 'shared'); assert.equal(assignment.requestKey, requestKey);
      assert.equal(assignment.authorityNodeId, OWNER);
      return assignment;
    })));
    for (const assignment of reservations) { assert.ok(!seen.has(assignment.number)); seen.add(assignment.number); }
  }
  assert.equal(seen.size, 384);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM prompt_number_assignments WHERE project='unrelated'").get().n, 0);
});

test('lost response retries preserve account identity and number after orphaning/reopen; export/import retains provenance', async t => {
  const f = await fixture(t);
  const request = { requesterFloor: 1, requestKey: 'lost-member-response' };
  const first = await f.memberConnection.request('reserveNumbers', request);
  markPromptNumberAssignmentOrphanedWithDb(db, { assignmentId: first.assignmentId });
  const before = db.prepare('SELECT next_number FROM prompt_number_assignment_counters WHERE project=?').get('shared').next_number;
  const retry = await f.memberConnection.request('reserveNumbers', request);
  assert.equal(retry.assignmentId, first.assignmentId); assert.equal(retry.number, first.number);
  assert.equal(db.prepare('SELECT next_number FROM prompt_number_assignment_counters WHERE project=?').get('shared').next_number, before);
  await assert.rejects(f.ownerConnection.request('reserveNumbers', request), /different account/);
  const reopened = new Database(join(root, 'queue.db'));
  const copy = new Database(':memory:');
  try {
    const persisted = assignPromptNumberWithDb(reopened, { project: 'shared', sourceNodeId: MEMBER, authorityNodeId: OWNER,
      sourceAccountId: 'member-account', ownerAccountId: 'owner-account', requestKey: request.requestKey });
    assert.equal(persisted.number, first.number);
    importPromptNumberAssignmentLedgerWithDb(copy, exportPromptNumberAssignmentLedgerWithDb(reopened, { authorityNodeId: OWNER }), { expectedAuthorityNodeId: OWNER });
    const row = copy.prepare('SELECT source_account_id, owner_account_id FROM prompt_number_assignments WHERE assignment_id=?').get(first.assignmentId);
    assert.deepEqual(row, { source_account_id: 'member-account', owner_account_id: 'owner-account' });
    const attached = bindPromptNumberAssignmentWithDb(copy, first.assignmentId, 123);
    assert.equal(attached.state, 'assigned'); assert.equal(attached.queueRowId, 123);
    assert.equal(attached.number, first.number);
  } finally { reopened.close(); copy.close(); }
});

test('member primary is refused and logged; offline owner and missing membership transport never fall back', async t => {
  const f = await fixture(t);
  const before = db.prepare('SELECT COUNT(*) AS n FROM prompt_number_assignments').get().n;
  const rogue = createProjectMembershipRelay({ authority: f.authority, targetNodeId: MEMBER, log: line => f.logs.push(line),
    handlers: { reserveNumbers: async () => assert.fail('member allocator must not run') } });
  const connection = await rogue.connect({ projectId: f.projectId, accountCredential: f.credentials['member-account'],
    nodeCredential: 'member-key', close: () => {} });
  t.after(() => connection.disconnect());
  await assert.rejects(connection.request('reserveNumbers', { requesterFloor: 1, requestKey: 'rogue' }), { code: 'PROMPT_NUMBER_NOT_PRIMARY' });
  assert.match(f.logs.join('\n'), /PROMPT_NUMBER_NOT_PRIMARY/);
  f.offline(); f.use(f.memberConnection);
  primary({ localNodeId: MEMBER, authorityNodeId: MEMBER });
  await assert.rejects(queue.waitForPromptNumberBlockForAllocation('shared', { requestKey: 'offline' }), error => {
    assert.equal(error.code, 'PROMPT_NUMBER_AUTHORITY_UNREACHABLE');
    assert.match(error.message, /No number was allocated/);
    assert.doesNotMatch(error.message, /enable.*provisional/);
    return true;
  });
  await assert.rejects(queue.issuePromptNumberAssignment({ project: 'shared', sourceNodeId: MEMBER, requesterFloor: 1, authorityNodeId: MEMBER }), { code: 'PROMPT_NUMBER_NOT_PRIMARY' });
  queue.configureProjectPromptNumberMembership();
  await assert.rejects(queue.waitForPromptNumberBlockForAllocation('shared'), /membership numbering is unavailable/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompt_number_assignments').get().n, before);
});

test('revocation and capability removal fence fresh requests, retries and an in-flight request before spending', async t => {
  let entered, release;
  const waiting = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { issue: async (input, context) => {
    if (input.requestKey === 'revoke-race') { entered(); await held; }
    return queue.issuePromptNumberAssignment(input, context);
  } });
  const first = await f.memberConnection.request('reserveNumbers', { requesterFloor: 1, requestKey: 'before-revoke' });
  const before = db.prepare('SELECT COUNT(*) AS n FROM prompt_number_assignments').get().n;

  const pending = f.memberConnection.request('reserveNumbers', { requesterFloor: 1, requestKey: 'revoke-race' });
  await waiting;
  f.authority.revoke(f.owner, f.projectId, { accountId: 'member-account' }); release();
  await assert.rejects(pending, { code: 'session_access_denied' });
  await assert.rejects(f.memberConnection.request('reserveNumbers', { requesterFloor: 1, requestKey: 'before-revoke' }), { code: 'session_access_denied' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompt_number_assignments').get().n, before);
  assert.equal(db.prepare('SELECT canonical_number FROM prompt_number_assignments WHERE assignment_id=?').get(first.assignmentId).canonical_number, first.number);
});

test('reserveNumbers capability is enforced on reconnected sessions without disclosing other projects or account credentials', async t => {
  const f = await fixture(t);
  const before = db.prepare('SELECT COUNT(*) AS n FROM prompt_number_assignments').get().n;
  f.authority.delegate(f.owner, f.projectId, 'member-account', { ...MEMBER_CAPABILITIES, reserveNumbers: false });
  await assert.rejects(f.memberConnection.request('reserveNumbers', { requesterFloor: 1, requestKey: 'disabled-old-session' }), { code: 'session_access_denied' });
  const gateway = createProjectMembershipRelay({ authority: f.authority, targetNodeId: OWNER,
    handlers: { reserveNumbers: async () => assert.fail('disabled capability must not reach allocator') } });
  const fresh = await gateway.connect({ projectId: f.projectId, accountCredential: f.credentials['member-account'],
    nodeCredential: 'member-key', close: () => {} });
  t.after(() => fresh.disconnect());
  await assert.rejects(fresh.request('reserveNumbers', { requesterFloor: 1, requestKey: 'disabled-fresh-session' }), { code: 'capability_denied' });
  await assert.rejects(gateway.connect({ projectId: f.projectId, accountCredential: f.credentials['outsider-account'],
    nodeCredential: 'member-key', close: () => {} }), { code: 'project_access_denied' });
  for (const operation of ['vault', 'settings', 'mcp']) await assert.rejects(fresh.request(operation), { code: 'operation_denied' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompt_number_assignments').get().n, before);
});

test('project transport refuses spoofed account, authority and request-key replies', async t => {
  const f = await fixture(t);
  const identity = f.memberConnection.numbering;
  for (const patch of [{ sourceAccountId: 'owner-account' }, { authorityNodeId: MEMBER }, { requestKey: 'wrong' }]) {
    const transport = createProjectPromptNumberTransport({ resolveConnection: () => ({ numbering: identity,
      signal: new AbortController().signal, request: async () => ({ ...identity,
        assignmentId: randomUUID(), number: 1, canonicalNumber: 1, requestKey: 'expected', ...patch }) }) });
    await assert.rejects(transport('shared').requestAssignment({ requesterFloor: 1, requestKey: 'expected' }), { code: 'authentication_failed' });
  }
});

test('queue and CLI on member account primary use owner ledger despite different local slug; no account relay forwarding', async t => {
  const ownerDb = new Database(':memory:'); ensurePromptNumberAssignmentSchema(ownerDb);
  t.after(() => ownerDb.close());
  const f = await fixture(t, { issue: async (input, context) => {
    const grant = context.authorize();
    return assignPromptNumberWithDb(ownerDb, { ...input, sourceAccountId: grant.accountId, ownerAccountId: grant.ownerAccountId });
  } });
  f.use(f.memberConnection);
  primary({ localNodeId: MEMBER, authorityNodeId: MEMBER,
    requestAssignment: async () => assert.fail('account roster must not route shared numbers'),
    attachAssignment: () => assert.fail('account roster must not receive member attachments') });
  const assignment = await queue.waitForPromptNumberBlockForAllocation('member-slug', { requestKey: 'member-queue' });
  assert.equal(assignment.authorityNodeId, OWNER); assert.equal(assignment.project, 'member-slug');
  const result = queue.assignAndEnqueue('member-slug', '[Fixture] Prompt #NEXT — membership reservation', null, 'pending', null,
    { promptNumberAssignment: assignment });
  assert.equal(String(result.promptNumber), String(assignment.number));
  assert.equal(ownerDb.prepare('SELECT source_account_id FROM prompt_number_assignments WHERE request_key=?').get('member-queue').source_account_id, 'member-account');
  const app = express();
  registerPromptNumberReservationRoute(app, { authorize: (_req, _res, next) => next(), json: express.json(),
    projectExists: project => project === 'member-slug', reserve: queue.waitForPromptNumberBlockForAllocation });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const requestReservation = input => requestAuthorityReservation({ ...input,
    readConfig: () => JSON.stringify({ projects: loadConfig().projects }), resolvePort: () => server.address().port });
  const cli = await runPromptNumberClaim({ argv: ['--project', 'member-slug', '--request-key', 'member-cli'], requestReservation, writeOutput: () => {} });
  const retry = await runPromptNumberClaim({ argv: ['--project', 'member-slug', '--request-key', 'member-cli'], requestReservation, writeOutput: () => {} });
  assert.equal(cli.assignmentId, retry.assignmentId); assert.equal(cli.sourceAccountId, 'member-account');
  assert.equal(ownerDb.prepare('SELECT COUNT(*) AS n FROM prompt_number_assignments').get().n, 2);
});

test('read-only drift report separates member accounts/nodes and owner reservations without changing fixture bytes', () => {
  const beforeLog = readFileSync(logPath); const configPath = join(root, 'config.json');
  const beforeConfig = readFileSync(configPath); const dbPath = join(root, 'queue.db'); const beforeDb = readFileSync(dbPath);
  const readonly = new Database(dbPath, { readonly: true });
  try {
    const report = inspectPromptNumberDrift(loadConfig(), readonly).find(row => row.project === 'shared');
    assert.equal(report.reservations.find(row => row.origin === 'owner').sourceAccountId, 'owner-account');
    assert.equal(report.reservations.find(row => row.origin === 'member').sourceAccountId, 'member-account');
    assert.ok(report.reservations.some(row => row.sourceNodeId === MEMBER && row.authorityNodeId === OWNER));
  } finally { readonly.close(); }
  const command = spawnSync(process.execPath, ['scripts/prompt-number-drift.mjs'], {
    cwd: process.cwd(), env: { ...process.env, ORBIT_CONFIG_DIR: root }, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(command.status, 0, command.stderr);
  const cliReport = JSON.parse(command.stdout).projects.find(row => row.project === 'shared');
  assert.ok(cliReport.reservations.some(row => row.origin === 'member' && row.sourceAccountId === 'member-account'));
  assert.deepEqual(readFileSync(dbPath), beforeDb); assert.deepEqual(readFileSync(configPath), beforeConfig);
  assert.deepEqual(readFileSync(logPath), beforeLog); assert.equal(beforeLog.toString(), log);
});
