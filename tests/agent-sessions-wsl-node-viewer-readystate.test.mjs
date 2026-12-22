// The relayed viewer the owner node hands to attachViewer must look OPEN.
//
// session-runtime's broadcast() and lease fan-out send only to sockets whose
// readyState is 1. The first live WSL-node session (2026-09-08) received the
// direct `attached` frame and then nothing: the node recorded Claude's reply in
// its own transcript while every broadcast skipped the relayed socket because it
// had no readyState at all.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createAgentSessionNodeHost } from '../src/agent-sessions/node-host.js';

function hostWithCapturedSocket() {
  let captured = null;
  const host = createAgentSessionNodeHost({
    attachViewer: (sessionId, socket) => { captured = socket; return { attached: true, sessionId }; },
    db: () => ({}),
  });
  return { host, socket: () => captured };
}

test('a relayed viewer socket reports readyState 1 while open and 3 after close', () => {
  const sent = [];
  const { host, socket } = hostWithCapturedSocket();
  host.onStream({ action: 'open', streamKey: 's1', remoteSessionId: 'sess-1', viewerKind: 'desktop', send: (p) => sent.push(p) });
  const relayed = socket();
  assert.ok(relayed, 'attachViewer received a socket');
  assert.equal(relayed.readyState, 1);

  // What broadcast() does, verbatim: only an OPEN socket is written to.
  const frame = JSON.stringify({ type: 'event', kind: 'assistant' });
  if (relayed.readyState === 1) relayed.send(frame);
  assert.deepEqual(sent, [frame]);

  host.onStream({ action: 'close', streamKey: 's1' });
  assert.equal(relayed.readyState, 3);
  if (relayed.readyState === 1) relayed.send('never');
  assert.equal(sent.length, 1, 'a closed relayed viewer receives nothing more');
});
