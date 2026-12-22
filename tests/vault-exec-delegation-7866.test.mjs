import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVaultExecDelegationStore, executeDelegatedVaultStep, redactDelegatedVaultResult } from '../src/vault-exec-delegation.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-vault-grant-'));
  writeFileSync(join(root, 'ready.mjs'), 'process.stdout.write("ready")\n');
  writeFileSync(join(root, 'lookup.mjs'), 'process.stdout.write("lookup")\n');
  let time = Date.now();
  const storePath = join(root, 'grant.json');
  const auditPath = join(root, 'audit.jsonl');
  const store = () => createVaultExecDelegationStore({ storePath, auditPath, now: () => time });
  const sessionHandle = 'ows_' + 'a'.repeat(43);
  const session = { id: 'session-1', projectSlug: 'marketing', nodeId: 'node-1',
    callerKey: 'token:worker-1', state: 'active', worktreePath: root };
  const queueRow = { id: 44, project: 'marketing', status: 'running', content: 'Approved trial', vaultContentRevision: 3 };
  const authorization = { authority: 'project-agent', credentialKind: 'project-token', requestedProject: 'marketing' };
  const steps = [
    { command: 'node ready.mjs', vaultEnv: { FOREPLAY_API_KEY: 'foreplay' } },
    { command: 'node lookup.mjs', vaultEnv: { FOREPLAY_API_KEY: 'foreplay' } },
  ];
  const create = (overrides = {}) => store().create({
    authorization: { authority: 'operator' }, operatorKey: 'token:operator',
    project: 'marketing', nodeId: 'node-1', queueRow, session, sessionHandle,
    steps, expiresAt: new Date(time + 60_000).toISOString(), ...overrides,
  });
  const consume = (grant, step = 1, overrides = {}) => store().consume({
    grantHandle: grant, step, command: steps[step - 1]?.command,
    vaultEnv: steps[step - 1]?.vaultEnv, authorization, actorKey: session.callerKey,
    project: 'marketing', nodeId: 'node-1', session, sessionHandle, queueRow,
    ...overrides,
  });
  return { root, storePath, auditPath, session, queueRow, authorization, steps, create, consume,
    advance: ms => { time += ms; } };
}

test('operator grant survives transport replacement and consumes ordered steps once', () => {
  const f = fixture();
  const created = f.create();
  assert.equal(created.ok, true);
  assert.equal(created.step_count, 2);
  assert.equal(f.consume(created.grant, 2).error, 'vault_grant_sequence_drift');
  assert.equal(f.consume(created.grant, 1).ok, true);
  assert.equal(f.consume(created.grant, 1).error, 'vault_grant_replay');
  assert.equal(f.consume(created.grant, 2).ok, true);
  createVaultExecDelegationStore({ storePath: f.storePath, auditPath: f.auditPath }).recordOutcome(created.grant, 2, true);
  assert.equal(f.consume(created.grant, 2).error, 'vault_grant_replay');
  const persisted = readFileSync(f.storePath, 'utf8');
  assert.ok(!persisted.includes(created.grant));
  assert.ok(!readFileSync(f.auditPath, 'utf8').includes(created.grant));
  assert.match(readFileSync(f.auditPath, 'utf8'), /"event":"completed"/);
});

test('grant refuses operator, project, actor, session, node and queue drift', () => {
  const f = fixture();
  assert.equal(f.create({ authorization: { authority: 'project-agent' } }).error, 'vault_grant_operator_required');
  const grant = f.create().grant;
  assert.equal(f.consume(grant, 1, { actorKey: 'token:other' }).error, 'vault_grant_actor_mismatch');
  assert.equal(f.consume(grant, 1, { project: 'other' }).error, 'vault_grant_project_mismatch');
  assert.equal(f.consume(grant, 1, { nodeId: 'other' }).error, 'vault_grant_project_mismatch');
  assert.equal(f.consume(grant, 1, { queueRow: { ...f.queueRow, id: 45 } }).error, 'vault_grant_project_mismatch');
  assert.equal(f.consume(grant, 1, { sessionHandle: 'ows_other' }).error, 'vault_grant_session_mismatch');
  assert.equal(f.consume(grant, 1, { session: { ...f.session, id: 'other' } }).error, 'vault_grant_session_mismatch');
  assert.equal(f.consume(grant, 1, { authorization: { ...f.authorization, authority: 'operator' } }).error, 'vault_grant_actor_mismatch');
  assert.equal(f.consume(grant, 1).ok, true);
});

test('command, script content, environment and service drift fail before consumption', () => {
  const f = fixture();
  const grant = f.create().grant;
  assert.equal(f.consume(grant, 1, { command: 'node lookup.mjs' }).error, 'vault_grant_disallowed_command');
  assert.equal(f.consume(grant, 1, { vaultEnv: { OTHER: 'foreplay' } }).error, 'vault_grant_disallowed_env_service');
  assert.equal(f.consume(grant, 1, { vaultEnv: { FOREPLAY_API_KEY: 'other' } }).error, 'vault_grant_disallowed_env_service');
  writeFileSync(join(f.root, 'ready.mjs'), 'process.stdout.write("changed")\n');
  assert.equal(f.consume(grant, 1).error, 'vault_grant_stale');
});

test('queue content revision and expiry fail closed', () => {
  const f = fixture();
  const grant = f.create().grant;
  assert.equal(f.consume(grant, 1, { queueRow: { ...f.queueRow, vaultContentRevision: 4 } }).error, 'vault_grant_stale');
  assert.equal(f.consume(grant, 1, { queueRow: { ...f.queueRow, content: 'changed' } }).error, 'vault_grant_stale');
  f.advance(61_000);
  assert.equal(f.consume(grant, 1).error, 'vault_grant_expired');
  assert.match(readFileSync(f.auditPath, 'utf8'), /"event":"expired"/);
});

test('nonallowlisted shell and canary echoes are refused or redacted', () => {
  const f = fixture();
  assert.equal(f.create({ steps: [{ command: 'node -e "console.log(1)"', vaultEnv: { KEY: 'foreplay' } }] }).error,
    'vault_grant_disallowed_command');
  assert.equal(f.create({ steps: [{ command: 'node ready.mjs; echo bad', vaultEnv: { KEY: 'foreplay' } }] }).error,
    'vault_grant_disallowed_command');
  const canary = 'abc123';
  const output = redactDelegatedVaultResult({ stdout: `before ${canary}`, stderr: canary, error: canary,
    nested: [{ echoed: canary }] }, { KEY: canary });
  assert.ok(!JSON.stringify(output).includes(canary));
  assert.match(output.stdout, /\[VAULT:REDACTED\]/);
});

test('delegated execution injects only into the child call and masks a canary response', async () => {
  const f = fixture();
  const grant = f.create().grant;
  const canary = 'vault-canary-7866';
  let launches = 0;
  const run = (step, overrides = {}) => executeDelegatedVaultStep({
    store: createVaultExecDelegationStore({ storePath: f.storePath, auditPath: f.auditPath }),
    request: {
      grantHandle: grant, step, command: f.steps[step - 1].command,
      vaultEnv: f.steps[step - 1].vaultEnv, authorization: f.authorization,
      actorKey: f.session.callerKey, project: 'marketing', nodeId: 'node-1',
      session: f.session, sessionHandle: 'ows_' + 'a'.repeat(43), queueRow: f.queueRow,
      ...overrides,
    },
    getSecret: alias => alias === 'foreplay' ? canary : null,
    execute: async (_command, cwd, options) => {
      launches += 1;
      assert.equal(cwd, f.root);
      assert.equal(options.env.FOREPLAY_API_KEY, canary);
      return { stdout: `usage ${canary}`, stderr: '' };
    },
  });
  const first = await run(1);
  assert.equal(first.ok, true);
  assert.ok(!JSON.stringify(first).includes(canary));
  assert.equal((await run(1)).error, 'vault_grant_replay');
  assert.equal((await run(2, { project: 'other' })).error, 'vault_grant_project_mismatch');
  assert.equal(launches, 1);
  const second = await run(2);
  assert.equal(second.ok, true);
  assert.equal(launches, 2);
  assert.ok(!readFileSync(f.auditPath, 'utf8').includes(canary));
});
