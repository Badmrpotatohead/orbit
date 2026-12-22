// Agent Sessions on the WSL node.
//
// Everything here runs without a distro, deliberately: the point of keeping ownership
// resolution, the frame relay and the refusal copy in pure modules is that they can be
// proved on any machine. What CANNOT be proved this way is that a real Claude process
// starts inside a real Ubuntu and answers a message — see the remoteNodeSession axis in
// recorded-outcomes.js, which stays UNPROVED for exactly that reason.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AGENT_SESSIONS_NODE_CAPABILITY,
  OWNER_REFUSALS,
  describeNodePath,
  findOwningProjection,
  isWindowsInteropWslPath,
  nodeUnreachableNotice,
  resolveAgentSessionOwner,
} from '../src/agent-sessions/node-authority.js';
import {
  FORWARDED_LAUNCH_FIELDS,
  NodeLinkError,
  NodeReadinessCache,
  WRITE_BEARING_VIEWER_FRAMES,
  assertViewerOriginated,
  forwardableLaunchBody,
  nodeReadinessMessage,
  relayOwnerFrame,
  relayViewerFrame,
} from '../src/agent-sessions/node-link.js';
import {
  RemoteSessionRegistry,
  bridgeRemoteAgentSession,
} from '../src/agent-sessions/remote-bridge.js';
import { createAgentSessionNodeHost } from '../src/agent-sessions/node-host.js';
import { remoteNodeSessionFor } from '../src/agent-sessions/recorded-outcomes.js';

const WSL_NODE = '11111111-2222-4333-8444-555555555555';
const DESKTOP_NODE = '99999999-8888-4777-8666-555555555555';

function wslProjection(overrides = {}) {
  return {
    projectId: 'project_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    registrationId: 'registration_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    authorityNodeId: WSL_NODE,
    authorityDisplayLabel: 'Ubuntu-24.04',
    environment: 'wsl2',
    pathDisplay: '/home/m/proj',
    availability: 'available',
    routingState: 'active',
    ...overrides,
  };
}

function roster(overrides = {}) {
  return [{
    nodeId: WSL_NODE,
    online: true,
    capabilities: [AGENT_SESSIONS_NODE_CAPABILITY, 'project-snapshot-v1'],
    ...overrides,
  }];
}

// ── 1. Authority → owner resolution ───────────────────────────────────────────

test('a folder no node claims is a desktop Session', () => {
  const owner = resolveAgentSessionOwner({
    workspaceRoot: 'C:\\Sivants Projects\\Orbit',
    localNodeId: DESKTOP_NODE,
    projections: [wslProjection()],
    nodes: roster(),
  });
  assert.equal(owner.ownerKind, 'desktop');
  assert.equal(owner.remote, false);
  assert.equal(owner.ownerNodeId, DESKTOP_NODE);
});

test('a folder a WSL node claims resolves to that node', () => {
  const owner = resolveAgentSessionOwner({
    workspaceRoot: '/home/m/proj',
    localNodeId: DESKTOP_NODE,
    projections: [wslProjection()],
    nodes: roster(),
  });
  assert.equal(owner.ownerKind, 'wsl');
  assert.equal(owner.remote, true);
  assert.equal(owner.ownerNodeId, WSL_NODE);
  assert.equal(owner.nodeLabel, 'Ubuntu-24.04');
  assert.equal(owner.displayPath, 'Ubuntu-24.04 · /home/m/proj');
});

test('a subfolder of a claimed project resolves to the same node', () => {
  const owner = resolveAgentSessionOwner({
    workspaceRoot: '/home/m/proj/packages/api',
    localNodeId: DESKTOP_NODE,
    projections: [wslProjection()],
    nodes: roster(),
  });
  assert.equal(owner.ownerKind, 'wsl');
});

test('the innermost claimed project wins', () => {
  const inner = wslProjection({ pathDisplay: '/home/m/proj/inner', projectId: 'project_inner' });
  const found = findOwningProjection('/home/m/proj/inner/src', [wslProjection(), inner]);
  assert.equal(found.projectId, 'project_inner');
});

test('an unregistered folder is desktop, not a refusal', () => {
  const owner = resolveAgentSessionOwner({
    workspaceRoot: '/some/unknown/place',
    localNodeId: DESKTOP_NODE,
    projections: [],
    nodes: [],
  });
  assert.equal(owner.ownerKind, 'desktop');
});

// ── 2. The failure condition: no Windows path into a distro ───────────────────

test('every spelling of a \\\\wsl$ path is refused by name', () => {
  for (const value of [
    '\\\\wsl$\\Ubuntu-24.04\\home\\m\\proj',
    '//wsl$/Ubuntu-24.04/home/m/proj',
    '\\\\wsl.localhost\\Ubuntu-22.04\\home\\m',
    '//wsl.localhost/Ubuntu-22.04/home/m',
  ]) {
    assert.equal(isWindowsInteropWslPath(value), true, value);
    const owner = resolveAgentSessionOwner({
      workspaceRoot: value, localNodeId: DESKTOP_NODE, projections: [], nodes: [],
    });
    assert.equal(owner.refused, true, value);
    assert.equal(owner.reason, OWNER_REFUSALS.WINDOWS_INTEROP_WSL_PATH);
  }
});

test('an ordinary Windows path is not mistaken for a WSL share', () => {
  assert.equal(isWindowsInteropWslPath('C:\\wsl$\\notreally'), false);
  assert.equal(isWindowsInteropWslPath('\\\\server\\share'), false);
  assert.equal(isWindowsInteropWslPath('/home/m/proj'), false);
});

// ── 3. Named refusals, each before "Agree and start" ──────────────────────────

test('an empty folder is refused before anything else', () => {
  const owner = resolveAgentSessionOwner({ workspaceRoot: '  ' });
  assert.equal(owner.reason, OWNER_REFUSALS.WORKSPACE_ROOT_REQUIRED);
});

test('an offline owner node refuses by name and names the node', () => {
  const owner = resolveAgentSessionOwner({
    workspaceRoot: '/home/m/proj',
    projections: [wslProjection()],
    nodes: [{ nodeId: WSL_NODE, online: false, capabilities: [AGENT_SESSIONS_NODE_CAPABILITY] }],
  });
  assert.equal(owner.reason, OWNER_REFUSALS.OWNER_NODE_OFFLINE);
  assert.match(owner.message, /Ubuntu-24\.04 is offline/);
});

test('a node absent from the roster is offline, not desktop', () => {
  const owner = resolveAgentSessionOwner({
    workspaceRoot: '/home/m/proj', projections: [wslProjection()], nodes: [],
  });
  assert.equal(owner.reason, OWNER_REFUSALS.OWNER_NODE_OFFLINE);
});

test('a node without the Agent Sessions capability refuses by name', () => {
  const owner = resolveAgentSessionOwner({
    workspaceRoot: '/home/m/proj',
    projections: [wslProjection()],
    nodes: roster({ capabilities: ['project-snapshot-v1'] }),
  });
  assert.equal(owner.reason, OWNER_REFUSALS.OWNER_NODE_LACKS_AGENT_SESSIONS);
  assert.match(owner.message, /Ubuntu-24\.04/);
});

test('an unavailable project on a healthy node refuses by name', () => {
  const owner = resolveAgentSessionOwner({
    workspaceRoot: '/home/m/proj',
    projections: [wslProjection({ availability: 'unavailable' })],
    nodes: roster(),
  });
  assert.equal(owner.reason, OWNER_REFUSALS.OWNER_NODE_UNAVAILABLE);
});

test('a project locked for routing recovery refuses by name', () => {
  const owner = resolveAgentSessionOwner({
    workspaceRoot: '/home/m/proj',
    projections: [wslProjection({ routingState: 'recovery_required' })],
    nodes: roster(),
  });
  assert.equal(owner.reason, OWNER_REFUSALS.OWNER_NODE_ROUTING_RECOVERY);
});

test('an authority lease held by another node refuses by name', () => {
  const owner = resolveAgentSessionOwner({
    workspaceRoot: '/home/m/proj',
    projections: [wslProjection({ leaseHolderNodeId: DESKTOP_NODE })],
    nodes: roster(),
  });
  assert.equal(owner.reason, OWNER_REFUSALS.OWNER_NODE_LEASE_HELD);
});

test('an unknown owner node id refuses rather than guessing', () => {
  const owner = resolveAgentSessionOwner({
    workspaceRoot: '/home/m/proj',
    projections: [wslProjection({ authorityNodeId: '' })],
    nodes: roster(),
  });
  assert.equal(owner.reason, OWNER_REFUSALS.OWNER_NODE_UNKNOWN);
});

// ── 4. The mid-session state is not "ended" ───────────────────────────────────

test('a lost link says the agent may still be running, and never "ended"', () => {
  const notice = nodeUnreachableNotice({ nodeLabel: 'Ubuntu-24.04', ownerNodeId: WSL_NODE });
  assert.equal(notice.type, 'node-unreachable');
  assert.equal(notice.reconnecting, true);
  assert.match(notice.message, /may still be running there; reconnecting/);
  assert.doesNotMatch(notice.message, /ended/i);
});

// ── 5. The desktop never writes to a remote agent ─────────────────────────────

test('every write-bearing frame is refused without viewer provenance', () => {
  for (const type of WRITE_BEARING_VIEWER_FRAMES) {
    assert.throws(
      () => assertViewerOriginated({ origin: 'desktop', frame: { type } }),
      (error) => error instanceof NodeLinkError && error.code === 'desktop_originated_write',
      type,
    );
  }
});

test('relayViewerFrame is the only way a write reaches the link', () => {
  const envelope = relayViewerFrame({
    ownerNodeId: WSL_NODE, remoteSessionId: 's1', viewerId: 'v1',
    frame: { type: 'message', text: 'hello' }, raw: '{"type":"message","text":"hello"}',
  });
  assert.equal(envelope.origin, 'viewer');
  assert.equal(envelope.direction, 'to-owner');
  assert.equal(envelope.raw, '{"type":"message","text":"hello"}');
});

test('an owner frame is relayed to the viewer unaltered', () => {
  const raw = '{"type":"permission-ask","requestId":"ask-1","tool":"Bash"}';
  const envelope = relayOwnerFrame({ ownerNodeId: WSL_NODE, remoteSessionId: 's1', viewerId: 'v1', raw });
  assert.equal(envelope.raw, raw);
  assert.equal(envelope.origin, 'owner');
});

test('the forwarded launch body carries no executable authority', () => {
  const forwarded = forwardableLaunchBody({
    agentId: 'claude-code',
    workspaceRoot: '/home/m/proj',
    modelId: 'claude-sonnet-4',
    command: 'C:\\claude.exe',
    args: ['--dangerously'],
    cliVersion: '1.2.3',
    agentLabel: 'Definitely Claude',
  });
  assert.deepEqual(Object.keys(forwarded).sort(), ['agentId', 'modelId', 'workspaceRoot']);
  for (const forbidden of ['command', 'args', 'cliVersion', 'agentLabel']) {
    assert.equal(forbidden in forwarded, false, forbidden);
    assert.equal(FORWARDED_LAUNCH_FIELDS.includes(forbidden), false, forbidden);
  }
});

// ── 6. Frame passthrough, both directions, including asks and the lease ───────

function fakeSocket() {
  const handlers = new Map();
  return {
    sent: [],
    closed: false,
    send(payload) { this.sent.push(String(payload)); },
    close() { this.closed = true; handlers.get('close')?.(); },
    on(event, handler) { handlers.set(event, handler); },
    emit(event, value) { handlers.get(event)?.(value); },
  };
}

function fakeLink() {
  const link = {
    sent: [],
    closed: false,
    viewer: null,
    open(options) { link.viewer = options; return { ok: true }; },
    send(envelope) { link.sent.push(envelope); return true; },
    close() { link.closed = true; },
  };
  return link;
}

function bridged() {
  const socket = fakeSocket();
  const link = fakeLink();
  const bridge = bridgeRemoteAgentSession({
    socket,
    binding: {
      sessionId: 's1', ownerNodeId: WSL_NODE, remoteSessionId: 'r1',
      nodeLabel: 'Ubuntu-24.04', workspaceRoot: '/home/m/proj',
    },
    link,
    viewerId: 'v1',
  });
  return { socket, link, bridge };
}

test('owner frames reach the viewer byte-for-byte', async () => {
  const { socket, link, bridge } = bridged();
  await bridge.opening;
  const frames = [
    '{"type":"attached","sessionId":"r1","hasLease":true,"inputMode":"message"}',
    '{"type":"chrome","workspaceRoot":"/home/m/proj"}',
    '{"type":"input-mode","mode":"message"}',
    '{"type":"lease","holder":"v1"}',
    '{"type":"agent-event","event":{"kind":"text"}}',
    '{"type":"permission-ask","requestId":"ask-1","tool":"Bash"}',
    '{"type":"exit","code":0}',
  ];
  for (const frame of frames) link.viewer.onOwnerFrame(frame);
  assert.deepEqual(socket.sent, frames);
});

test('viewer frames reach the owner byte-for-byte, with viewer provenance', async () => {
  const { socket, link, bridge } = bridged();
  await bridge.opening;
  link.viewer.onOwnerFrame('{"type":"attached","hasLease":true}');
  const frames = [
    '{"type":"take-lease"}',
    '{"type":"input","data":"ls\\r"}',
    '{"type":"message","text":"hello"}',
    '{"type":"permission-answer","requestId":"ask-1","decision":"allow"}',
    '{"type":"interrupt"}',
    '{"type":"release-lease"}',
  ];
  for (const frame of frames) socket.emit('message', frame);
  assert.deepEqual(link.sent.map((envelope) => envelope.raw), frames);
  for (const envelope of link.sent) assert.equal(envelope.origin, 'viewer');
});

test('the bridge exposes no way to originate a frame', () => {
  const { bridge } = bridged();
  assert.equal(typeof bridge.send, 'undefined');
  assert.equal(typeof bridge.write, 'undefined');
  assert.equal(typeof bridge.input, 'undefined');
});

test('a dropped link tells the viewer, and does not close it', async () => {
  const { socket, link, bridge } = bridged();
  await bridge.opening;
  link.viewer.onLinkLost('node-offline');
  const notice = JSON.parse(socket.sent.at(-1));
  assert.equal(notice.type, 'node-unreachable');
  assert.equal(notice.sessionId, 's1');
  assert.match(notice.message, /Ubuntu-24\.04 unreachable/);
  assert.equal(socket.closed, false);
});

test('a failed send is reported as unreachable rather than swallowed', async () => {
  const socket = fakeSocket();
  const link = { ...fakeLink(), send: () => false };
  link.open = (options) => { link.viewer = options; return { ok: true }; };
  const bridge = bridgeRemoteAgentSession({
    socket,
    binding: { sessionId: 's1', ownerNodeId: WSL_NODE, remoteSessionId: 'r1', nodeLabel: 'Ubuntu-24.04' },
    link,
    viewerId: 'v1',
  });
  await bridge.opening;
  link.viewer.onOwnerFrame('{"type":"attached","hasLease":true}');
  socket.emit('message', '{"type":"input","data":"x"}');
  assert.equal(JSON.parse(socket.sent.at(-1)).type, 'node-unreachable');
});

test('a viewer close tears down the link', async () => {
  const { socket, link, bridge } = bridged();
  await bridge.opening;
  socket.close();
  assert.equal(link.closed, true);
});

// ── 7. The owner node runs the identical runtime path ─────────────────────────

test('a relayed viewer is an ordinary viewer to session-runtime', async () => {
  const attached = [];
  const host = createAgentSessionNodeHost({
    attachViewer: (sessionId, socket, db, options) => {
      attached.push({ sessionId, options });
      socket.on('message', (raw) => attached.push({ received: raw }));
      socket.send('{"type":"attached"}');
      return { ok: true };
    },
    db: () => null,
    launch: async () => ({ statusCode: 200, body: {} }),
    endSession: async () => ({}),
    sessionChrome: () => null,
    readiness: async () => ({}),
  });
  const relayed = [];
  host.onStream({
    action: 'open', streamKey: 'k1', remoteSessionId: 'r1', viewerKind: 'mobile',
    send: (raw) => relayed.push(raw),
  });
  assert.equal(attached[0].sessionId, 'r1');
  assert.equal(attached[0].options.viewerKind, 'mobile');
  assert.deepEqual(relayed, ['{"type":"attached"}']);
  host.onStream({ action: 'frame', streamKey: 'k1', raw: '{"type":"input","data":"x"}' });
  assert.deepEqual(attached.at(-1), { received: '{"type":"input","data":"x"}' });
});

test('the node refuses a launch it does not own the request shape for', async () => {
  const host = createAgentSessionNodeHost({
    attachViewer: () => ({}), db: () => null,
    launch: async () => ({ statusCode: 200, body: {} }),
    endSession: async () => ({}), sessionChrome: () => null, readiness: async () => ({}),
  });
  const result = await host.onRequest({ kind: 'agent-session:teleport', requestId: 'q1' });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'operation_unsupported');
});

test('the node relays its own launch refusal rather than inventing one', async () => {
  const host = createAgentSessionNodeHost({
    attachViewer: () => ({}), db: () => null,
    launch: async () => ({
      statusCode: 409,
      body: { refused: true, reason: 'runner-not-launchable', message: 'Codex CLI is not available yet.' },
    }),
    endSession: async () => ({}), sessionChrome: () => null, readiness: async () => ({}),
  });
  const result = await host.onRequest({ kind: 'agent-session:launch', requestId: 'q1', payload: {} });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'runner-not-launchable');
  assert.equal(result.error.message, 'Codex CLI is not available yet.');
});

// ── 8. Readiness is per node, and says which node ─────────────────────────────

test('the not-installed sentence names the node', () => {
  assert.equal(
    nodeReadinessMessage({ label: 'Codex CLI', executablePresent: false }, 'Ubuntu-24.04'),
    'Codex CLI is not installed on Ubuntu-24.04.',
  );
});

test('an unchecked agent is unknown, never reported as absent', () => {
  const message = nodeReadinessMessage({ label: 'Codex CLI', executablePresent: null }, 'Ubuntu-24.04');
  assert.match(message, /could not check/);
  assert.doesNotMatch(message, /is not installed/);
});

test('readiness is cached per node and expires', () => {
  let now = 1_000;
  const cache = new NodeReadinessCache({ ttlMs: 5_000, now: () => now });
  cache.set(WSL_NODE, { agents: [] });
  assert.deepEqual(cache.get(WSL_NODE), { agents: [] });
  assert.equal(cache.get(DESKTOP_NODE), null, 'one node’s answer is not another’s');
  now += 6_000;
  assert.equal(cache.get(WSL_NODE), null, 'a stale answer is a miss, not a stale fact');
});

// ── 9. Identity and bookkeeping ───────────────────────────────────────────────

test('a chrome row names the node beside the Linux path', () => {
  assert.equal(describeNodePath('Ubuntu-24.04', '/home/m/proj'), 'Ubuntu-24.04 · /home/m/proj');
  assert.equal(describeNodePath('', '/home/m/proj'), '/home/m/proj');
});

test('the registry records ownerNodeId and remoteSessionId, and forgets on end', () => {
  const registry = new RemoteSessionRegistry();
  registry.register('s1', { ownerNodeId: WSL_NODE.toUpperCase(), remoteSessionId: 'r1', nodeLabel: 'Ubuntu-24.04' });
  const binding = registry.get('s1');
  assert.equal(binding.ownerNodeId, WSL_NODE, 'node ids are compared lowercased');
  assert.equal(binding.remoteSessionId, 'r1');
  assert.equal(registry.isRemote('s1'), true);
  assert.equal(registry.isRemote('local-session'), false);
  assert.deepEqual(registry.forNode(WSL_NODE).map((entry) => entry.sessionId), ['s1']);
  registry.forget('s1');
  assert.equal(registry.get('s1'), null);
});

// ── 10. The recorded axis is honest ───────────────────────────────────────────

test('remoteNodeSession is PROVED only for the runners a real node actually ran', () => {
  // audit-040 §8: Claude (structured) and Codex (PTY) ran on the Ubuntu-24.04 helper on
  // 2026-09-08 and were driven from the desktop. Nothing else has, so nothing else is.
  for (const runnerId of ['claude', 'codex']) {
    const recorded = remoteNodeSessionFor(runnerId);
    assert.equal(recorded.value, 'REMOTE_NODE_SESSION_PROVED', runnerId);
    assert.equal(recorded.proved, true, runnerId);
  }
  for (const runnerId of ['antigravity', 'grok', 'opencode']) {
    const recorded = remoteNodeSessionFor(runnerId);
    assert.equal(recorded.value, 'UNPROVED', runnerId);
    assert.equal(recorded.proved, false, runnerId);
  }
  assert.equal(remoteNodeSessionFor('not-a-runner').value, 'UNPROVED');
});

// ── 11. The owner node ANSWERS: registration and the rest of the request kinds ─
//
// Section 7 proves node-host.js behaves. This section proves it is REACHED. Those are
// different claims, and until this work only the first was true: `onAgentSessionEvents`
// was never called, so a node whose roster entry advertised `agent-sessions-node-v1`
// answered every forwarded launch with "this node is not offering Agent Sessions" —
// relay-client.js's honest fallback for a node with no registered handler. An invitation
// the node could not honour is worse than no invitation.

function hostWith(extra = {}) {
  return createAgentSessionNodeHost({
    attachViewer: () => ({}), db: () => null,
    launch: async () => ({ statusCode: 200, body: { sessionId: 'r1' } }),
    endSession: async () => ({}), sessionChrome: () => null, readiness: async () => ({}),
    ...extra,
  });
}

test('the route mount registers this process as an owner node on the link', async () => {
  const routes = await import('../src/routes/agent-sessions.js');
  const calls = [];
  const { host, registered } = routes.registerAgentSessionNodeHost({
    relay: { onAgentSessionEvents: (handlers) => calls.push(handlers) },
  });
  assert.equal(await registered, true, 'registration reports that it bound');
  assert.equal(calls.length, 1, 'exactly one registration');
  assert.equal(typeof calls[0].onRequest, 'function');
  assert.equal(typeof calls[0].onStream, 'function');
  assert.equal(calls[0].onRequest, host.onRequest, 'the relay gets the host, not a wrapper');
  assert.equal(calls[0].onStream, host.onStream);
});

test('the mount performs the registration, so the ship switch governs both halves', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../src/routes/agent-sessions.js', import.meta.url), 'utf8');
  const mountAt = source.indexOf('export function mountAgentSessionRoutes');
  const registerAt = source.indexOf('registerAgentSessionNodeHost()', mountAt);
  const bindAt = source.indexOf('_agentSessionLaunchHandler = agentSessionLaunchHandler', mountAt);
  assert.ok(mountAt > 0, 'the mount exists');
  assert.ok(registerAt > mountAt, 'the mount registers the node host');
  assert.ok(bindAt > 0 && bindAt < registerAt,
    'registration happens after the launch handler is bound, so a forwarded launch finds it');
  const withheldAt = source.indexOf('return { mounted: false', mountAt);
  assert.ok(withheldAt > mountAt && withheldAt < registerAt,
    'a withheld build returns before registering, so it never answers over the link either');
});

test('ownership is resolved before this computer describes what it has installed', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../src/routes/agent-sessions.js', import.meta.url), 'utf8');
  const handlerAt = source.indexOf('const agentSessionLaunchHandler');
  const ownerAt = source.indexOf('await resolveOwnerForWorkspace(workspaceRoot)', handlerAt);
  const readinessAt = source.indexOf('runnerReadiness().find(', handlerAt);
  const resolveAt = source.indexOf('await resolveHarnessExecutable(definition)', handlerAt);
  assert.ok(handlerAt > 0 && ownerAt > handlerAt);
  assert.ok(ownerAt < readinessAt,
    'a Linux project must not be refused because the DESKTOP lacks that agent');
  assert.ok(ownerAt < resolveAt,
    'no Windows executable is resolved for a Session that is leaving for another node');
});

test('every implemented request kind answers from its own handler', async () => {
  const seen = [];
  const host = hostWith({
    handoff: (payload) => { seen.push(['handoff', payload]); return { statusCode: 200, body: { ok: true, newSessionId: 'n1' } }; },
    handoffDismiss: (payload) => { seen.push(['dismiss', payload]); return { statusCode: 200, body: { rearmed: true } }; },
    candidates: (payload) => { seen.push(['candidates', payload]); return { statusCode: 200, body: { ok: true, candidates: [] } }; },
    history: (payload) => { seen.push(['history', payload]); return { statusCode: 200, body: { sessions: [] } }; },
    historyDetail: (payload) => { seen.push(['detail', payload]); return { statusCode: 200, body: { session: { id: 'r1' } } }; },
    transcriptDelete: (payload) => { seen.push(['delete', payload]); return { statusCode: 200, body: { ok: true } }; },
    recordingToggle: (payload) => { seen.push(['recording', payload]); return { statusCode: 200, body: { ok: true } }; },
  });
  const kinds = [
    ['agent-session:handoff', { sessionId: 'r1', reason: 'context' }],
    ['agent-session:handoff-dismiss', { sessionId: 'r1' }],
    ['agent-session:candidates', { sessionId: 'r1' }],
    ['agent-session:history', { projectId: 'p1', limit: 5 }],
    ['agent-session:history-detail', { sessionId: 'r1' }],
    ['agent-session:transcript-delete', { sessionId: 'r1' }],
    ['agent-session:recording-toggle', { scope: 'global', default: 'off' }],
  ];
  for (const [kind, payload] of kinds) {
    const result = await host.onRequest({ kind, requestId: 'q', payload });
    assert.equal(result.status, 'completed', kind);
    assert.equal(result.code, null, kind);
    assert.ok(result.data && typeof result.data === 'object', kind);
  }
  assert.deepEqual(seen.map(([name]) => name),
    ['handoff', 'dismiss', 'candidates', 'history', 'detail', 'delete', 'recording']);
  assert.equal(seen[0][1].sessionId, 'r1', 'the sessionId the desktop addressed is the one used');
  assert.equal(seen[0][1].reason, 'context', 'the rest of the handoff body survives the crossing');
  assert.equal(seen[3][1].projectId, 'p1');
});

test('a refusal from the node keeps the node\u2019s own reason and sentence', async () => {
  const host = hostWith({
    transcriptDelete: () => ({
      statusCode: 409,
      body: { refused: true, reason: 'session-still-running', message: 'End this Session before deleting its transcript.' },
    }),
  });
  const result = await host.onRequest({
    kind: 'agent-session:transcript-delete', requestId: 'q', payload: { sessionId: 'r1' },
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'session-still-running');
  assert.equal(result.error.message, 'End this Session before deleting its transcript.');
});

test('an unimplemented kind says so by name rather than answering emptily', async () => {
  // candidate-action is genuinely absent: approve and transfer commit into a pipeline
  // queue, and which node owns that queue is an unanswered design question. An empty
  // list would read as "there is nothing to approve", which is a different claim.
  const result = await hostWith().onRequest({
    kind: 'agent-session:candidate-action', requestId: 'q',
    payload: { sessionId: 'r1', candidateId: 'c1', action: 'approve' },
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'operation_unsupported');
  assert.match(result.error.message, /candidate-action/);
});

test('a node with Agent Sessions withheld refuses the new kinds too', async () => {
  const previous = process.env.ORBIT_AGENT_SESSIONS;
  const previousPackaged = process.env.ORBIT_IS_PACKAGED;
  process.env.ORBIT_AGENT_SESSIONS = '0';
  process.env.ORBIT_IS_PACKAGED = '1';
  try {
    const host = hostWith({ history: () => ({ statusCode: 200, body: { sessions: ['leaked'] } }) });
    for (const kind of ['agent-session:history', 'agent-session:handoff', 'agent-session:transcript-delete']) {
      const result = await host.onRequest({ kind, requestId: 'q', payload: { sessionId: 'r1' } });
      assert.equal(result.code, 'agent_sessions_unavailable', kind);
      assert.equal(result.data, undefined, kind);
    }
  } finally {
    if (previous === undefined) delete process.env.ORBIT_AGENT_SESSIONS;
    else process.env.ORBIT_AGENT_SESSIONS = previous;
    if (previousPackaged === undefined) delete process.env.ORBIT_IS_PACKAGED;
    else process.env.ORBIT_IS_PACKAGED = previousPackaged;
  }
});

test('a handler that throws is reported as a failure, not as a hung request', async () => {
  const host = hostWith({
    history: () => { const error = new Error('the store is locked'); error.code = 'store_locked'; throw error; },
  });
  const result = await host.onRequest({ kind: 'agent-session:history', requestId: 'q', payload: {} });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'store_locked');
  assert.equal(result.error.message, 'the store is locked');
});

test('the desktop forwards every implemented kind instead of answering locally', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../src/routes/agent-sessions.js', import.meta.url), 'utf8');
  for (const kind of ['HANDOFF', 'HANDOFF_DISMISS', 'CANDIDATES', 'TRANSCRIPT_DELETE', 'HISTORY_DETAIL', 'END', 'CHROME']) {
    assert.ok(source.includes(`NODE_LINK_REQUESTS.${kind}`), `${kind} is forwarded from the desktop`);
  }
  // The forward happens BEFORE the local content key is read: reading it first would
  // make a remote request fail on a desktop condition that has nothing to do with it.
  const deleteAt = source.indexOf("app.delete('/api/agent-sessions/history/:sessionId/transcript'");
  const forwardAt = source.indexOf('NODE_LINK_REQUESTS.TRANSCRIPT_DELETE', deleteAt);
  const keyAt = source.indexOf('await contentKey()', deleteAt);
  assert.ok(deleteAt > 0 && forwardAt > deleteAt && forwardAt < keyAt);
});
