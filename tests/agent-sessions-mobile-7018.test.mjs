import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';

process.env.ORBIT_AGENT_SESSIONS = '1';

const { createMobileAgentSessionAuth } = await import('../src/middleware/mobile-agent-session-auth.js');
const { mountMobileAgentSessionRoutes } = await import('../src/routes/mobile-agent-sessions.js');
const {
  _injectLiveSessionForTests,
  _resetRuntimeForTests,
  attachViewer,
  CHANNEL_MODES,
} = await import('../src/agent-sessions/session-runtime.js');
const { RECORDED_IMPLEMENTATION_GATES } = await import('../src/agent-sessions/recorded-outcomes.js');

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function mobileRequest(overrides = {}) {
  return {
    headers: {
      host: '192.168.1.8:4853',
      origin: 'http://192.168.1.8:4853',
      authorization: 'Bearer paired-mobile-token',
    },
    query: {},
    socket: { remoteAddress: '192.168.1.44' },
    ...overrides,
  };
}

test('the mobile guard requires only the paired Mobile token, trusted over the tunnel or the LAN', async () => {
  const validateIncomingToken = async token => token === 'paired-mobile-token'
    ? { ok: true, entry: { label: 'Mobile', scope: 'full' } }
    : { ok: false };
  const guard = createMobileAgentSessionAuth({ validateIncomingToken });

  let nextCalls = 0;
  const missing = response();
  await guard(mobileRequest({ headers: { host: '192.168.1.8:4853', origin: 'http://192.168.1.8:4853' } }), missing, () => { nextCalls += 1; });
  assert.equal(missing.statusCode, 401);

  const invalidToken = response();
  await guard(mobileRequest({ headers: { host: '192.168.1.8:4853', origin: 'http://192.168.1.8:4853', authorization: 'Bearer not-a-real-token' } }), invalidToken, () => { nextCalls += 1; });
  assert.equal(invalidToken.statusCode, 401);

  // A relayed tunnel request with an external origin and forwarded headers is
  // trusted exactly like every other mobile route: the paired token is authoritative,
  // not the network path.
  const tunneled = response();
  const tunneledRequest = mobileRequest({
    headers: {
      host: 'orbit-example.trycloudflare.com',
      origin: 'https://orbit-pwa.example.com',
      authorization: 'Bearer paired-mobile-token',
      'x-orbit-tunneled': '1',
      'x-forwarded-for': '203.0.113.7',
    },
    socket: { remoteAddress: '127.0.0.1' },
  });
  await guard(tunneledRequest, tunneled, () => { nextCalls += 1; });
  assert.equal(nextCalls, 1);
  assert.equal(tunneledRequest.tokenEntry.label, 'Mobile');

  const valid = response();
  const request = mobileRequest();
  await guard(request, valid, () => { nextCalls += 1; });
  assert.equal(nextCalls, 2);
  assert.equal(request.tokenEntry.label, 'Mobile');
});

test('the paired-token route family works over the tunnel or LAN and delegates launch to the desktop authority', async () => {
  const entries = [];
  const app = {
    get(path, guard, handler) { entries.push({ method: 'GET', path, guard, handler }); },
    post(path, guard, handler) { entries.push({ method: 'POST', path, guard, handler }); },
  };
  const requireMobileToken = function requireMobileToken() {};
  const launches = [];
  mountMobileAgentSessionRoutes({ app, requireMobileToken, launchAgentSession: async body => {
    launches.push(body);
    return { statusCode: 200, body: { ok: true, sessionId: 'desktop-owned-session' } };
  } });
  assert.deepEqual(entries.map(entry => `${entry.method} ${entry.path}`), [
    'GET /api/mobile/agent-sessions',
    'GET /api/mobile/agent-sessions/agents',
    'GET /api/mobile/agent-sessions/setup',
    'GET /api/mobile/agent-sessions/runner-models',
    'POST /api/mobile/agent-sessions',
    'GET /api/mobile/agent-sessions/launches/:operationId',
    'POST /api/mobile/agent-sessions/:sessionId/handoff/dismiss',
    'POST /api/mobile/agent-sessions/:sessionId/handoff',
    'GET /api/mobile/agent-sessions/:sessionId/chrome',
  ]);
  assert.ok(entries.every(entry => entry.guard === requireMobileToken));
  assert.equal(RECORDED_IMPLEMENTATION_GATES.mobileViewer, 'REMOTE_VIEWER_PROVED');
  assert.equal(RECORDED_IMPLEMENTATION_GATES.mobileLaunch, 'REMOTE_LAUNCH_PROVED');

  const launch = entries.find(entry => entry.method === 'POST' && entry.path === '/api/mobile/agent-sessions');
  const res = response();
  await launch.handler({ body: { launchRequestId: 'phone-launch-1', workspaceRoot: 'C:\\work', agentId: 'claude-code', profileKind: 'project_access', channelMode: 'pty' }, headers: {} }, res);
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.phoneInitiated, true);
  assert.equal(res.body.state, 'accepted');
  assert.ok(res.body.operationId);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].profileKind, 'full_access');
  assert.equal(launches[0].channelMode, CHANNEL_MODES.STRUCTURED);
  assert.equal(launches[0].confirmationReceiptId, 'mobile-explicit-full-access-phone-launch-1');
  await new Promise(resolve => setImmediate(resolve));
  const launchStatus = response();
  await entries.find(entry => entry.path === '/api/mobile/agent-sessions/launches/:operationId')
    .handler({ params: { operationId: res.body.operationId } }, launchStatus);
  assert.equal(launchStatus.body.state, 'succeeded');
  assert.equal(launchStatus.body.sessionId, 'desktop-owned-session');

  const refusedEntries = [];
  const refusedApp = {
    get(path, guard, handler) { refusedEntries.push({ method: 'GET', path, guard, handler }); },
    post(path, guard, handler) { refusedEntries.push({ method: 'POST', path, guard, handler }); },
  };
  mountMobileAgentSessionRoutes({ app: refusedApp, requireMobileToken, launchAgentSession: async () => ({
    statusCode: 409,
    body: { refused: true, reason: 'agent-not-installed', message: 'The selected runner is not installed.' },
  }) });
  const refused = response();
  await refusedEntries.find(entry => entry.method === 'POST' && entry.path === '/api/mobile/agent-sessions').handler({ body: { launchRequestId: 'phone-refused-1', workspaceRoot: 'C:\\work' }, headers: {} }, refused);
  assert.equal(refused.statusCode, 202);
  await new Promise(resolve => setImmediate(resolve));
  const refusedStatus = response();
  await refusedEntries.find(entry => entry.path === '/api/mobile/agent-sessions/launches/:operationId')
    .handler({ body: {}, params: { operationId: refused.body.operationId } }, refusedStatus);
  assert.equal(refusedStatus.statusCode, 200);
  assert.equal(refusedStatus.body.state, 'refused');
  assert.equal(refusedStatus.body.reason, 'agent-not-installed');
});

test('a forwarded paired Mobile token reaches every sheet discovery route', async () => {
  const entries = [];
  const app = {
    get(path, guard, handler) { entries.push({ method: 'GET', path, guard, handler }); },
    post(path, guard, handler) { entries.push({ method: 'POST', path, guard, handler }); },
  };
  const requireMobileToken = createMobileAgentSessionAuth({
    validateIncomingToken: async token => token === 'paired-mobile-token'
      ? { ok: true, entry: { label: 'Mobile', scope: 'full' } }
      : { ok: false },
  });
  mountMobileAgentSessionRoutes({ app, requireMobileToken });

  for (const path of [
    '/api/mobile/agent-sessions/agents',
    '/api/mobile/agent-sessions/setup',
    '/api/mobile/agent-sessions/runner-models',
  ]) {
    const entry = entries.find((candidate) => candidate.path === path);
    assert.ok(entry, `${path} should be mounted`);
    const req = mobileRequest({
      headers: {
        host: 'orbit-example.trycloudflare.com',
        origin: 'https://orbit-pwa.example.com',
        authorization: 'Bearer paired-mobile-token',
        'x-orbit-tunneled': '1',
        'x-forwarded-for': '203.0.113.7',
      },
      query: path.endsWith('/runner-models') ? { agentId: 'claude-code' } : {},
      socket: { remoteAddress: '127.0.0.1' },
    });
    const res = response();
    await entry.guard(req, res, () => entry.handler(req, res));
    assert.equal(res.statusCode, 200, path);
  }

  const denied = response();
  const agents = entries.find((entry) => entry.path === '/api/mobile/agent-sessions/agents');
  await agents.guard(mobileRequest({
    headers: {
      host: 'orbit-example.trycloudflare.com',
      origin: 'https://orbit-pwa.example.com',
      authorization: 'Bearer non-mobile-token',
      'x-forwarded-for': '203.0.113.7',
    },
    socket: { remoteAddress: '127.0.0.1' },
  }), denied, () => agents.handler());
  assert.equal(denied.statusCode, 401);
});

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent = [];
  send(payload) { this.sent.push(JSON.parse(payload)); }
  close() { this.readyState = 3; }
  frame(frame) { this.emit('message', JSON.stringify(frame)); }
}

test('two viewers share one lease; non-holder input is refused and lease handoff reaches both', () => {
  _resetRuntimeForTests();
  const writes = [];
  const transfers = [];
  const permissionWrites = new Set();
  const broker = {
    transferLease: lease => transfers.push(lease),
    mintMessageFrame: () => `message-${writes.length + 1}`,
    sendUserMessage: ({ text }) => { writes.push(['message', text]); return { outcome: 'sent' }; },
    answerPermissionAsk: ({ requestId, decision }) => {
      const key = `${requestId}:${decision}`;
      if (permissionWrites.has(key)) return { outcome: 'duplicate', reason: 'already-settled' };
      permissionWrites.add(key);
      writes.push(['permission', requestId, decision]);
      return { outcome: 'sent' };
    },
    requestInterrupt: () => { writes.push(['interrupt']); return { outcome: 'sent', delivered: true }; },
    stopCapture: () => {},
    revokeInput: () => {},
  };
  _injectLiveSessionForTests('mobile-proof', {
    child: { pid: process.pid },
    channelMode: CHANNEL_MODES.STRUCTURED,
    broker,
  });

  const desktop = new FakeSocket();
  const phone = new FakeSocket();
  attachViewer('mobile-proof', desktop, null, { viewerKind: 'desktop' });
  attachViewer('mobile-proof', phone, null, { viewerKind: 'mobile' });
  assert.equal(desktop.sent.find(frame => frame.type === 'attached').hasLease, true);
  assert.equal(phone.sent.find(frame => frame.type === 'attached').hasLease, false);
  assert.equal(phone.sent.at(-1).readOnly, true);
  assert.equal(phone.sent.at(-1).holder.label, 'Desktop');

  phone.frame({ type: 'message', text: 'not yet' });
  assert.equal(phone.sent.at(-1).type, 'message-refused');
  assert.equal(phone.sent.at(-1).reason, 'input-lease-required');
  assert.equal(writes.length, 0);

  phone.frame({ type: 'message', text: 'forged', frameId: 'phone-made-id' });
  assert.equal(phone.sent.at(-1).type, 'frame-refused');
  assert.match(phone.sent.at(-1).reason, /client-structure-forbidden/);

  phone.frame({ type: 'take-lease' });
  assert.equal(desktop.sent.at(-1).type, 'lease');
  assert.equal(desktop.sent.at(-1).hasLease, false);
  assert.equal(desktop.sent.at(-1).holder.kind, 'mobile');
  assert.equal(phone.sent.at(-1).hasLease, true);

  desktop.frame({ type: 'interrupt' });
  assert.equal(desktop.sent.at(-1).type, 'interrupt-refused');
  assert.equal(writes.length, 0);

  phone.frame({ type: 'message', text: 'one human turn' });
  phone.frame({ type: 'permission-answer', requestId: 'ask-1', decision: 'allow' });
  phone.frame({ type: 'permission-answer', requestId: 'ask-1', decision: 'allow' });
  phone.frame({ type: 'interrupt' });
  assert.deepEqual(writes, [
    ['message', 'one human turn'],
    ['permission', 'ask-1', 'allow'],
    ['interrupt'],
  ]);
  assert.ok(transfers.length >= 2);
  _resetRuntimeForTests();
});

test('the phone UI sends content only, offers Allow and No, and contains no raw-output control', () => {
  const source = readFileSync(new URL('../orbit-mobile/src/components/AgentSessions.tsx', import.meta.url), 'utf8');
  const apiSource = readFileSync(new URL('../orbit-mobile/src/services/api.ts', import.meta.url), 'utf8');
  assert.match(source, /type: 'message', text/);
  assert.match(source, /type: 'permission-answer', requestId, decision/);
  assert.match(source, />Allow</);
  assert.match(source, />No</);
  assert.match(source, /Take control/);
  assert.match(source, /conversation\.context\?\.pct/);
  assert.match(source, /Not now/);
  assert.match(source, /Hand off/);
  assert.match(source, /handoffMobileAgentSession/);
  assert.match(source, /dismissMobileAgentSessionHandoff/);
  assert.match(source, /Sent by Orbit from the previous session/);
  assert.match(source, /Continued from/);
  assert.match(source, /No sessions running\./);
  assert.match(source, /New session/);
  assert.doesNotMatch(source, /No live conversation Sessions/);
  assert.match(apiSource, /handoffMobileAgentSession/);
  assert.match(apiSource, /\/api\/mobile\/agent-sessions\/\$\{encodeURIComponent\(sessionId\)\}\/handoff/);
  assert.match(source, /\[UNVERIFIED\]/);
  assert.doesNotMatch(source, /type: 'input'/);
  assert.doesNotMatch(source, /raw output/i);

  const desktop = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(desktop, /Your phone has control/);
  assert.match(desktop, /_apolloAgentSessionTakeLease/);
  const chat = readFileSync(new URL('../orbit-mobile/src/components/Chat.tsx', import.meta.url), 'utf8');
  assert.match(chat, /No sessions running\./);
});

test('the PWA keeps Agent Sessions inside Apollo with an Apollo/Sessions drawer', () => {
  const app = readFileSync(new URL('../orbit-mobile/src/App.tsx', import.meta.url), 'utf8');
  const tabs = readFileSync(new URL('../orbit-mobile/src/components/mobile/TabBar.tsx', import.meta.url), 'utf8');
  const chat = readFileSync(new URL('../orbit-mobile/src/components/Chat.tsx', import.meta.url), 'utf8');
  const sheet = readFileSync(new URL('../orbit-mobile/src/components/MobileAgentSessionSheet.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(tabs, /label: 'Sessions'/);
  assert.doesNotMatch(app, /activeTab === 'sessions'/);
  assert.match(chat, /surfaceTab/);
  assert.match(chat, /Sessions/);
  assert.match(chat, /onOpenSession/);
  assert.match(sheet, /What kind of chat/);
  assert.match(sheet, /Chat with Apollo/);
  assert.match(sheet, /Agree and start/);
  assert.match(sheet, /Full Access/);
  assert.match(sheet, /Isolated Session configuration/);
  assert.match(sheet, /from your paired phone/);
  assert.match(sheet, /describeAgentSessionError/);
  assert.match(chat, /api\.getProjects\(\)/);
  assert.match(chat, /MobileAgentSessionSheet projects=\{projects\}/);
});
