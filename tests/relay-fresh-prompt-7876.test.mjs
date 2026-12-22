import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const testRoot = join(process.cwd(), '.orbit', 'tmp', `relay-fresh-7876-${randomUUID()}`);
mkdirSync(testRoot, { recursive: true });
writeFileSync(join(testRoot, 'config.json'), JSON.stringify({ projectsRoot: testRoot, settings: {}, projects: { orbit: { path: testRoot } } }));
process.env.ORBIT_CONFIG_DIR = testRoot;
test.after(() => { try { rmSync(testRoot, { recursive: true, force: true }); } catch {} });

const relay = await import('../src/relay-client.js');
const queue = await import('../src/queue.js');
const frames = [];
relay.__setPromptNumberBlockRelayTestHooks({ send: (frame) => { frames.push(frame); return true; } });
test.after(() => relay.__setPromptNumberBlockRelayTestHooks(null));

const nextMicrotasks = () => new Promise(resolve => setImmediate(resolve));

test('fresh relay submission waits for normal queue policy and coalesces duplicate in-flight delivery', async () => {
  let release;
  let calls = 0;
  relay.onRelayEvents({ onIncomingFreshPrompt: async (_project, _content, metadata) => {
    calls++;
    assert.equal(metadata.sourceNodeId, 'origin-node-id');
    assert.equal(metadata.originNodeId, 'origin-node-id');
    assert.equal(metadata.originNodeLabel, 'Main PC');
    assert.equal(metadata.relayPromptId, 'request-1');
    await new Promise(resolve => { release = resolve; });
    return { success: true, id: 42, assignedNumber: '7876', status: 'pending_approval' };
  } });
  const incoming = { type: 'prompt:incoming', id: 'request-1', project: 'orbit', content: '[Orbit] Prompt #NEXT — test', sourceNode: 'Main PC', sourceNodeId: 'origin-node-id', relayAuthenticated: true };
  relay.__handleRelayPromptMessageForTests(incoming);
  relay.__handleRelayPromptMessageForTests(incoming);
  relay.__handleRelayPromptMessageForTests({ ...incoming, content: 'different content' });
  await nextMicrotasks();
  assert.equal(calls, 1);
  assert.deepEqual(frames.filter(frame => frame.type === 'prompt:ack').map(frame => frame.status), ['rejected'], 'a conflicting retry is rejected while the canonical queue is pending');
  release();
  await nextMicrotasks();
  const acks = frames.filter(frame => frame.type === 'prompt:ack');
  assert.equal(acks.length, 3);
  for (const ack of acks.slice(1)) {
    assert.equal(ack.status, 'queued');
    assert.equal(ack.queueRowId, 42);
    assert.equal(ack.promptNumber, '7876');
    assert.equal(ack.queueStatus, 'pending_approval');
    assert.equal(ack.target, 'origin-node-id');
  }
});

test('fresh relay submission rejects missing authenticated identity and provisional result', async () => {
  frames.length = 0;
  let calls = 0;
  relay.onRelayEvents({ onIncomingFreshPrompt: async () => { calls++; return { success: true, id: 55, assignedNumber: '1', numberAllocationProvisional: true }; } });
  relay.__handleRelayPromptMessageForTests({ type: 'prompt:incoming', id: 'unauth', project: 'orbit', content: 'x', sourceNode: 'X', relayAuthenticated: false });
  relay.__handleRelayPromptMessageForTests({ type: 'prompt:incoming', id: 'provisional', project: 'orbit', content: 'x', sourceNode: 'X', sourceNodeId: 'origin-node-id', relayAuthenticated: true });
  await nextMicrotasks();
  assert.equal(calls, 1);
  assert.deepEqual(frames.filter(frame => frame.type === 'prompt:ack').map(frame => frame.status), ['rejected', 'rejected']);
});

test('workspace relay delegation binds the authenticated node, audience and scope', () => {
  const source = '11111111-1111-4111-8111-111111111111';
  const target = '22222222-2222-4222-8222-222222222222';
  const credential = relay.mintWorkspaceRelayDelegation(target, {
    readOwnership: () => ({ nodeId: source, accountId: 'account-1' }),
    readNodeId: () => source,
    readOauthSecret: () => 'shared-secret',
    now: () => 1000,
    newJti: () => 'unique-request',
  });
  assert.ok(credential?.authorization?.startsWith('Bearer '));
  const claims = JSON.parse(Buffer.from(credential.authorization.split('.')[1], 'base64url').toString('utf8'));
  assert.deepEqual([claims.sub, claims.aud, claims.act, claims.scope, claims.cls, claims.jti, claims.exp - claims.iat],
    [source, target, 'account-1', 'workspace', 'operator', 'unique-request', 60]);
  assert.equal(relay.mintWorkspaceRelayDelegation(target, { readOwnership: () => ({ nodeId: source, accountId: 'account-1' }), readNodeId: () => source, readOauthSecret: () => null }), null);
  assert.equal(relay.mintWorkspaceRelayDelegation(target, { readOwnership: () => ({ nodeId: source, accountId: 'account-1' }), readNodeId: () => '33333333-3333-4333-8333-333333333333', readOauthSecret: () => 'shared-secret' }), null);
  assert.equal(relay.mintWorkspaceRelayDelegation('backup-node', { readOwnership: () => ({ nodeId: source, accountId: 'account-1' }), readNodeId: () => source, readOauthSecret: () => 'shared-secret' }), null);
});

test('canonical remote requests ignore the target machine automatic offline setting', () => {
  const config = { settings: { [queue.PROMPT_NUMBER_OFFLINE_QUEUE_SETTING]: true } };
  const normal = queue.promptNumberProvisionalPolicy({}, config);
  const remote = queue.promptNumberProvisionalPolicy({ requireCanonical: true, provisionalOverride: true }, config);
  assert.equal(remote.allowWhenPrimaryUnreachable, false);
  assert.equal(remote.explicitOverride, false);
  assert.equal(remote.automaticOffline, false);
  assert.equal(normal.allowWhenPrimaryUnreachable, true);
});

test('sender reuses a stable request ID without another relay frame and refuses conflicting reuse', () => {
  frames.length = 0;
  const options = { id: `stable-${randomUUID()}`, targetNodeId: 'backup-node' };
  assert.equal(relay.sendPromptToNode('backup-node', 'orbit', 'same prompt', options), options.id);
  assert.equal(relay.sendPromptToNode('backup-node', 'orbit', 'same prompt', options), options.id);
  assert.equal(frames.filter(frame => frame.type === 'prompt:send').length, 1);
  assert.throws(() => relay.sendPromptToNode('backup-node', 'orbit', 'different prompt', options), error => error?.code === 'RELAY_REQUEST_ID_CONFLICT');
});

test('concurrent fresh relay deliveries receive unique canonical numbers and one row per request ID', async () => {
  await queue.initQueue();
  const primary = '11111111-1111-4111-8111-111111111111';
  queue.configurePromptNumberAssignments({
    localNodeId: primary, authorityNodeId: primary, authorityReady: true,
    inspectAuthorityEvidence: async () => ({
      ok: true,
      refresh: { ok: true, refreshed: false, reason: 'relay-fixture', projectRoot: testRoot },
      repo: { logNums: [], gitNums: [] },
    }),
  });
  frames.length = 0;
  const submissions = [];
  relay.onRelayEvents({ onIncomingFreshPrompt: async (project, content, metadata) => {
    const accepted = (async () => {
      const assignment = await queue.waitForPromptNumberBlockForAllocation(project, { requireCanonical: true });
      const row = queue.assignAndEnqueue(project, content, metadata, 'pending_approval', null, { promptNumberAssignment: assignment });
      return { success: true, id: row.id, assignedNumber: row.promptNumber, status: 'pending_approval' };
    })();
    submissions.push(accepted);
    return accepted;
  } });
  const ids = Array.from({ length: 8 }, (_, index) => `concurrent-${index}-${randomUUID()}`);
  for (const [index, id] of ids.entries()) {
    const frame = { type: 'prompt:incoming', id, project: 'orbit', content: `[Orbit] Prompt #NEXT — concurrent ${index}\ncomplexity: low\n\nWork.`, sourceNode: 'Main PC', sourceNodeId: 'origin-node-id', relayAuthenticated: true };
    relay.__handleRelayPromptMessageForTests(frame);
    relay.__handleRelayPromptMessageForTests(frame);
  }
  await nextMicrotasks();
  assert.equal(submissions.length, ids.length);
  await Promise.all(submissions);
  await nextMicrotasks();
  const acks = frames.filter(frame => frame.type === 'prompt:ack' && ids.includes(frame.messageId));
  assert.equal(acks.length, ids.length * 2);
  assert.equal(new Set(acks.map(ack => ack.promptNumber)).size, ids.length);
  assert.equal(new Set(acks.map(ack => ack.queueRowId)).size, ids.length);
  assert.ok(acks.every(ack => ack.status === 'queued' && ack.queueStatus === 'pending_approval'));
  assert.equal(queue.getDb().prepare("SELECT COUNT(*) AS count FROM prompts WHERE project = 'orbit'").get().count, ids.length);
  queue.getDb().close();
});
