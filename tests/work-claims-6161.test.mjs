import assert from 'node:assert/strict';
import test from 'node:test';

import { WorkClaimBoard } from '../src/work-claims.js';
import {
  __handleProjectSnapshotMessageForTests,
  __setWorkClaimRelayTestHooks,
  announceWorkClaim,
  listOpenWorkClaims,
} from '../src/relay-client.js';
import { AGENT_CORE_TOOL_NAMES } from '../src/mcp-agent-tool-profile.js';
import { isSelfReferentialOrbitMcpReadOnlyTool } from '../src/orbit-mcp-access.js';

test.afterEach(() => {
  __setWorkClaimRelayTestHooks(null);
});

test('claims propagate to every other visible relay node without waiting', () => {
  const sent = [];
  __setWorkClaimRelayTestHooks({
    connected: () => true,
    nodeId: () => 'node-a',
    nodeLabel: () => 'Mac',
    nodes: () => [
      { node_id: 'node-a' },
      { node_id: 'node-b' },
      { nodeId: 'node-c' },
    ],
    send: (message) => { sent.push(message); return true; },
  });

  const result = announceWorkClaim('investigating canonical sync', { ttlMs: 60_000 });

  assert.equal(result.announced, true);
  assert.equal(result.deliveredTo, 2);
  assert.deepEqual(sent.map((message) => message.target), ['node-b', 'node-c']);
  assert.ok(sent.every((message) => message.type === 'work-claim:announce'));
});

test('a relay announcement becomes visible on another node', () => {
  __setWorkClaimRelayTestHooks({
    connected: () => true,
    nodeId: () => 'node-b',
    nodeLabel: () => 'PC',
    nodes: () => [],
    send: () => true,
  });
  const now = Date.now();
  __handleProjectSnapshotMessageForTests({
    type: 'work-claim:announce',
    sourceNodeId: 'node-a',
    relayAuthenticated: true,
    claim: {
      claimId: 'claim-a',
      topic: 'investigating canonical sync',
      nodeId: 'node-a',
      nodeLabel: 'Mac',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
      ttlMs: 60_000,
    },
  });

  const listed = listOpenWorkClaims();
  assert.ok(listed.claims.some((claim) => claim.claimId === 'claim-a' && claim.local === false));
});

test('claims expire from the observable view without manual cleanup', () => {
  let now = Date.parse('2026-08-09T12:00:00.000Z');
  const board = new WorkClaimBoard({ now: () => now, randomId: () => 'claim-1' });
  board.announce({ topic: 'hot path audit', nodeId: 'node-a', ttlMs: 30_000 });
  assert.equal(board.list({ localNodeId: 'node-a' }).length, 1);

  now += 30_001;
  assert.deepEqual(board.list({ localNodeId: 'node-a' }), []);
});

test('relay outage keeps claim and list calls non-throwing with warnings', () => {
  __setWorkClaimRelayTestHooks({
    connected: () => false,
    nodeId: () => 'node-offline',
    nodeLabel: () => 'Offline PC',
    nodes: () => [],
    send: () => { throw new Error('must not send while offline'); },
  });

  let announced;
  assert.doesNotThrow(() => { announced = announceWorkClaim('settlement janitor audit'); });
  assert.equal(announced.announced, false);
  assert.match(announced.warning, /relay unreachable/i);

  let listed;
  assert.doesNotThrow(() => { listed = listOpenWorkClaims(); });
  assert.equal(listed.stale, true);
  assert.match(listed.warning, /local view/i);
  assert.ok(listed.claims.some((claim) => claim.topic === 'settlement janitor audit'));
});

test('spoofed or unauthenticated relay claims are ignored', () => {
  __setWorkClaimRelayTestHooks({
    connected: () => true,
    nodeId: () => 'node-b',
    nodeLabel: () => 'PC',
    nodes: () => [],
    send: () => true,
  });
  const now = Date.now();
  __handleProjectSnapshotMessageForTests({
    type: 'work-claim:announce',
    sourceNodeId: 'node-attacker',
    relayAuthenticated: true,
    claim: {
      claimId: 'spoofed-claim',
      topic: 'spoofed',
      nodeId: 'node-victim',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
    },
  });
  assert.equal(listOpenWorkClaims().claims.some((claim) => claim.claimId === 'spoofed-claim'), false);
});

test('coding agents see both claim tools directly while read-only sessions can only list', () => {
  assert.ok(AGENT_CORE_TOOL_NAMES.includes('orbit_claim_work'));
  assert.ok(AGENT_CORE_TOOL_NAMES.includes('orbit_list_work_claims'));
  assert.equal(isSelfReferentialOrbitMcpReadOnlyTool('orbit_claim_work'), false);
  assert.equal(isSelfReferentialOrbitMcpReadOnlyTool('orbit_list_work_claims'), true);
});
