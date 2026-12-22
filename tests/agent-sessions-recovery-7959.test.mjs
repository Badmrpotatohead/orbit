import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const root = mkdtempSync(join(process.cwd(), '.orbit', 'tmp', 'sessions-7959-'));
const config = join(root, 'config');
mkdirSync(config);
process.env.ORBIT_CONFIG_DIR = config;
process.env.ORBIT_AGENT_SESSIONS = '1';
writeFileSync(join(config, 'config.json'), JSON.stringify({ projects: {}, settings: {} }));
const queue = await import('../src/queue.js');
await queue.initQueue();
const relay = await import('../src/relay-client.js');
const runtime = await import('../src/agent-sessions/session-runtime.js');
const { createAgentSessionNodeHost } = await import('../src/agent-sessions/node-host.js');
const { bridgeRemoteAgentSession } = await import('../src/agent-sessions/remote-bridge.js');
await import('../src/modules/agent-session-conversation.js');
const model = globalThis.OrbitAgentSessionConversation;

test.after(() => {
  runtime._resetRuntimeForTests();
  relay.__setPromptNumberBlockRelayTestHooks(null);
  relay.onAgentSessionEvents({ onStream: null });
  try { queue.getDb().close(); } catch { /* already closed */ }
  rmSync(root, { recursive: true, force: true });
});

test('roster loss notifies idle viewers; recovery reattaches once with no replay or hidden lease', async () => {
  const writes = [];
  const sent = [];
  const record = runtime._injectLiveSessionForTests('remote-session', {
    child: { pid: process.pid, kill() {} },
    broker: { transferLease() {}, mintStreamingFrame: () => 'f',
      submitStreamingFrame: ({ payload }) => { writes.push(payload); return { outcome: 'written' }; },
      revokeInput() {}, setProcessState() {} },
  });
  const host = createAgentSessionNodeHost({ db: () => null, attachViewer: runtime.attachViewer });
  relay.onAgentSessionEvents({ onStream: host.onStream });
  relay.__setRelayNodeNameForTests('Owner', 'owner');
  relay.__setPromptNumberBlockRelayTestHooks({ send(frame) {
    sent.push(frame);
    if (frame.type === 'agent-session:stream:open') {
      host.onStream({ action: 'open', streamKey: frame.streamKey, remoteSessionId: frame.remoteSessionId,
        send: raw => relay.__handleRelayPromptMessageForTests({ type: 'agent-session:stream:frame',
          streamKey: frame.streamKey, sourceNodeId: 'owner', relayAuthenticated: true, raw }) });
    } else if (frame.type === 'agent-session:stream:close') {
      host.onStream({ action: 'close', streamKey: frame.streamKey });
    } else if (frame.type === 'agent-session:stream:frame') {
      host.onStream({ action: 'frame', streamKey: frame.streamKey, raw: frame.raw });
    }
    return true;
  } });
  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.sent = [];
  socket.send = raw => socket.sent.push(JSON.parse(raw));
  socket.close = () => { socket.readyState = 3; socket.emit('close'); };
  const envelope = { ownerNodeId: 'owner', remoteSessionId: 'remote-session', viewerId: 'visible' };
  const link = {
    open: options => relay.openAgentSessionStream({ ...options, requesterNodeId: 'desktop' }),
    send: frame => relay.sendAgentSessionStreamFrame(frame, { requesterNodeId: 'desktop' }),
    close: () => relay.closeAgentSessionStream(envelope, { requesterNodeId: 'desktop' }),
  };
  const bridge = bridgeRemoteAgentSession({ socket, binding: { ...envelope, sessionId: 'local' }, link, viewerId: 'visible' });
  await bridge.opening;
  assert.equal(record.viewers.size, 1);
  assert.equal(socket.sent.find(frame => frame.type === 'attached').hasLease, true);
  socket.emit('message', JSON.stringify({ type: 'input', data: 'before' }));
  assert.deepEqual(writes, ['before']);
  const roster = nodes => relay.__handleRelayPromptMessageForTests({ type: 'node:status', nodes });
  roster([{ nodeId: 'desktop' }]);
  assert.equal(socket.sent.at(-1).type, 'node-unreachable', 'loss must arrive without a user send');
  assert.equal(record.endedAt, null, 'link loss is not process death');
  socket.emit('message', JSON.stringify({ type: 'input', data: 'lost' }));
  assert.equal(socket.sent.at(-1).type, 'input-refused');
  const oldWireKey = sent.find(frame => frame.type === 'agent-session:stream:open').streamKey;
  roster([{ nodeId: 'desktop' }, { nodeId: 'owner' }]);
  roster([{ nodeId: 'desktop' }, { nodeId: 'owner' }]);
  const opens = sent.filter(frame => frame.type === 'agent-session:stream:open');
  assert.equal(opens.length, 2, 'exactly one reattach for a returning owner');
  assert.notEqual(opens[1].streamKey, oldWireKey, 'each owner stream is fresh');
  assert.equal(record.viewers.size, 1, 'the old invisible viewer was detached');
  assert.equal(host.viewers.size, 1);
  assert.deepEqual(writes, ['before'], 'reconnection must not replay input');
  const frameCount = socket.sent.length;
  relay.__handleRelayPromptMessageForTests({ type: 'agent-session:stream:frame', streamKey: oldWireKey,
    sourceNodeId: 'owner', relayAuthenticated: true, raw: '{"type":"lease","hasLease":true}' });
  assert.equal(socket.sent.length, frameCount, 'old stream cannot mint viewer authority');
  socket.emit('message', JSON.stringify({ type: 'input', data: 'after' }));
  assert.deepEqual(writes, ['before', 'after']);

  roster([{ nodeId: 'desktop' }]);
  runtime._resetRuntimeForTests(); // simulate lost owner runtime, without a real restart
  roster([{ nodeId: 'desktop' }, { nodeId: 'owner' }]);
  assert.ok(socket.sent.some(frame => frame.type === 'owner-runtime-gone' && frame.newSessionRequired));
  assert.equal(bridge.state.attached, false);
  socket.emit('message', JSON.stringify({ type: 'message', text: 'never-replay' }));
  assert.equal(socket.sent.at(-1).type, 'message-refused');
  socket.close();
  assert.equal(host.viewers.size, 0);
});

test('both viewers fold delivery uncertainty separately from process state and never replay', () => {
  const conversation = model.createConversation();
  model.appendUserTurn(conversation, 'pending input');
  model.reduceFrame(conversation, { type: 'node-unreachable' });
  model.reduceFrame(conversation, { type: 'node-unreachable' });
  assert.equal(conversation.ended, false);
  assert.equal(conversation.inputBlocked, null);
  assert.equal(conversation.linkState, 'unreachable');
  assert.equal(conversation.items.find(item => item.kind === 'user').delivery, 'uncertain');
  assert.equal(conversation.items.filter(item => item.kind === 'notice').length, 1);
  model.reduceFrame(conversation, { type: 'attached', stale: false });
  assert.equal(conversation.linkState, 'connected');
  assert.equal(conversation.items.filter(item => item.kind === 'user').length, 1);
  model.reduceFrame(conversation, { type: 'owner-runtime-gone' });
  assert.equal(conversation.inputBlocked, 'owner-runtime-gone');
  model.reduceFrame(conversation, { type: 'node-unreachable' });
  assert.equal(conversation.linkState, 'runtime-gone', 'socket close must preserve the new-Session requirement');
  assert.equal(conversation.ended, false, 'runtime absence is not an observed process exit');
});
