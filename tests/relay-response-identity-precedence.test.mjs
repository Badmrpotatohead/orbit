// Cross-node RESPONSES were authenticated against the wrong field.
//
// The relay stamps authoritative identity as two separate fields:
//   sourceNodeId: <stable node UUID>
//   sourceNode:   <human node NAME>
//
// Every request handler read `msg.sourceNodeId || msg.sourceNode` (ID first,
// correct). Every response handler read them in the opposite order, so it
// compared a node NAME against the authority's UUID and rejected with
// "The prompt-number assignment came from the wrong primary." That made every
// cross-node response unauthenticatable — block leases, live assignments and
// ledger transfers alike. It could not fire until the relay actually began
// forwarding these frames (sivants-api #224), which is why it surfaced as a
// sudden 454ms refusal replacing a 10s timeout.

import test from 'node:test';
import assert from 'node:assert/strict';

const AUTHORITY_ID = 'ea040ef5-b8d1-4335-855e-8a89a10ee67a';
const AUTHORITY_NAME = 'Orbit-DESKTOP-HDP3E97';
const LOCAL_ID = '337968c1-0a1b-4c2d-8e3f-4a5b6c7d8e9f';

const relay = await import('../src/relay-client.js');

function withHooks() {
  const sent = [];
  relay.__setPromptNumberBlockRelayTestHooks({
    currentNodeId: LOCAL_ID,
    nodes: [{
      node_id: AUTHORITY_ID,
      online: true,
      capabilities: ['prompt-number-block-leases-v1', 'prompt-number-live-assignment-v1'],
    }],
    send: (message) => { sent.push(message); return true; },
  });
  return sent;
}

test('a relay-stamped response authenticates by node id, not node name', async () => {
  const sent = withHooks();
  const pending = relay.requestPromptNumberAssignment({
    project: 'blc',
    nodeId: LOCAL_ID,
    authorityNodeId: AUTHORITY_ID,
    requesterFloor: 1,
  });
  const outbound = sent.find((m) => m.type === 'prompt-number:assignment:request');
  assert.ok(outbound, 'no assignment request was sent');

  // Exactly how the relay delivers it: name in sourceNode, id in sourceNodeId.
  relay.__handlePromptNumberBlockMessageForTests({
    type: 'prompt-number:assignment:response',
    requestId: outbound.requestId,
    sourceNode: AUTHORITY_NAME,
    sourceNodeId: AUTHORITY_ID,
    assignment: { project: 'blc', promptNumber: '1234' },
  });

  const assignment = await pending;
  assert.equal(assignment.promptNumber, '1234');
});

test('a response from a different node is still refused', async () => {
  const sent = withHooks();
  const pending = relay.requestPromptNumberAssignment({
    project: 'blc',
    nodeId: LOCAL_ID,
    authorityNodeId: AUTHORITY_ID,
    requesterFloor: 1,
  });
  const outbound = sent.find((m) => m.type === 'prompt-number:assignment:request');

  // An impostor supplying the right NAME must not be accepted on that basis.
  relay.__handlePromptNumberBlockMessageForTests({
    type: 'prompt-number:assignment:response',
    requestId: outbound.requestId,
    sourceNode: AUTHORITY_NAME,
    sourceNodeId: '99999999-9999-4999-8999-999999999999',
    assignment: { project: 'blc', promptNumber: '4321' },
  });

  await assert.rejects(pending, (error) => error.code === 'authentication_failed');
});

test('an unauthenticated relay frame is refused regardless of identity fields', async () => {
  const sent = withHooks();
  const pending = relay.requestPromptNumberAssignment({
    project: 'blc',
    nodeId: LOCAL_ID,
    authorityNodeId: AUTHORITY_ID,
    requesterFloor: 1,
  });
  const outbound = sent.find((m) => m.type === 'prompt-number:assignment:request');

  relay.__handlePromptNumberBlockMessageForTests({
    type: 'prompt-number:assignment:response',
    requestId: outbound.requestId,
    sourceNode: AUTHORITY_NAME,
    sourceNodeId: AUTHORITY_ID,
    relayAuthenticated: false,
    assignment: { project: 'blc', promptNumber: '5555' },
  });

  await assert.rejects(pending, (error) => error.code === 'authentication_failed');
});
