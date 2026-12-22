import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

import {
  MOBILE_LAUNCH_STATES,
  createMobileAgentSessionLaunchCoordinator,
} from '../src/agent-sessions/mobile-launch-coordinator.js';
import {
  MobileAgentLaunchOutcomeError,
  describeMobileAgentLaunchProgress,
  waitForMobileAgentLaunch,
} from '../orbit-mobile/src/services/agentSessionLaunch.js';

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitForState(coordinator, operationId, state, timeoutMs = 20_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const operation = coordinator.read(operationId);
    if (operation?.state === state) return operation;
    await delay(10);
  }
  throw new Error(`operation ${operationId} did not reach ${state}`);
}

test('#7358a — a healthy 1,600ms phone launch is accepted before 1,500ms and later succeeds', async () => {
  const coordinator = createMobileAgentSessionLaunchCoordinator({
    launch: async () => {
      await delay(1_600);
      return { statusCode: 200, body: { ok: true, sessionId: 'slow-healthy-session' } };
    },
  });
  const began = performance.now();
  const accepted = coordinator.start({ requestId: 'slow-1600', body: { workspaceRoot: 'C:\\project' } });
  const acceptanceMs = performance.now() - began;
  assert.equal(accepted.operation.state, MOBILE_LAUNCH_STATES.ACCEPTED);
  assert.ok(accepted.operation.operationId);
  assert.ok(acceptanceMs < 1_500, `acceptance took ${acceptanceMs}ms`);

  const settled = await waitForState(coordinator, accepted.operation.operationId, MOBILE_LAUNCH_STATES.SUCCEEDED);
  assert.equal(settled.sessionId, 'slow-healthy-session');
  assert.ok(settled.elapsedMs >= 1_600, `launch settled in only ${settled.elapsedMs}ms`);
});

test('#7358a — launch continues beyond the general 15,000ms PWA request deadline', async () => {
  const coordinator = createMobileAgentSessionLaunchCoordinator({
    launch: async () => {
      await delay(15_050);
      return { statusCode: 200, body: { ok: true, sessionId: 'beyond-request-deadline' } };
    },
  });
  const began = performance.now();
  const accepted = coordinator.start({ requestId: 'slow-15050', body: { workspaceRoot: 'C:\\project' } });
  assert.ok(performance.now() - began < 1_500);
  const starting = await waitForState(coordinator, accepted.operation.operationId, MOBILE_LAUNCH_STATES.STARTING);
  assert.equal(starting.sessionId, undefined);

  const settled = await waitForState(coordinator, accepted.operation.operationId, MOBILE_LAUNCH_STATES.SUCCEEDED);
  assert.equal(settled.sessionId, 'beyond-request-deadline');
  assert.ok(settled.elapsedMs >= 15_050, `launch settled in only ${settled.elapsedMs}ms`);
});

test('#7358a — a retry while the original launch is starting reuses one operation and one child launch', async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let launches = 0;
  const coordinator = createMobileAgentSessionLaunchCoordinator({
    launch: async () => {
      launches += 1;
      await held;
      return { statusCode: 200, body: { ok: true, sessionId: 'only-session' } };
    },
  });
  const body = { workspaceRoot: 'C:\\same', agentId: 'claude-code' };
  const first = coordinator.start({ requestId: 'same-phone-attempt', body });
  await new Promise(resolve => setImmediate(resolve));
  const retry = coordinator.start({ requestId: 'same-phone-attempt', body: { ...body } });
  assert.equal(retry.created, false);
  assert.equal(retry.operation.operationId, first.operation.operationId);
  assert.equal(launches, 1);
  release();
  const settled = await waitForState(coordinator, first.operation.operationId, MOBILE_LAUNCH_STATES.SUCCEEDED);
  assert.equal(settled.sessionId, 'only-session');
  assert.equal(launches, 1);
});

test('#7358a — changed settings cannot reuse an idempotency identity, and a legacy retry still coalesces while active', async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let launches = 0;
  const coordinator = createMobileAgentSessionLaunchCoordinator({
    launch: async () => {
      launches += 1;
      await held;
      return { statusCode: 200, body: { ok: true, sessionId: 'legacy-session' } };
    },
  });
  const body = { workspaceRoot: 'C:\\same', confirmationReceiptId: 'mobile-explicit-full-access-legacy-active-launch' };
  const first = coordinator.start({ body });
  await new Promise(resolve => setImmediate(resolve));
  const retry = coordinator.start({ body: { ...body } });
  assert.equal(retry.operation.operationId, first.operation.operationId);
  assert.equal(launches, 1);

  const identified = coordinator.start({ requestId: 'fixed-id', body: { workspaceRoot: 'C:\\one' } });
  const conflict = coordinator.start({ requestId: 'fixed-id', body: { workspaceRoot: 'C:\\two' } });
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.operation.reason, 'launch-request-changed');
  assert.equal(conflict.operation.operationId, identified.operation.operationId);
  release();
  await Promise.all([
    waitForState(coordinator, first.operation.operationId, MOBILE_LAUNCH_STATES.SUCCEEDED),
    waitForState(coordinator, identified.operation.operationId, MOBILE_LAUNCH_STATES.SUCCEEDED),
  ]);
  assert.equal(launches, 2);
});

test('#7358a — executable, admission, worktree, and PTY outcomes keep their real reason', async (t) => {
  const cases = [
    { name: 'executable not found', statusCode: 409, body: { refused: true, reason: 'agent-not-installed', message: 'Claude could not be found.' }, state: 'refused' },
    { name: 'admission refusal', statusCode: 409, body: { refused: true, reason: 'concurrent-session-capacity', message: 'All Agent Session slots are occupied.' }, state: 'refused' },
    { name: 'worktree preparation failure', statusCode: 500, body: { ok: false, reason: 'worktree-preparation-failed', error: 'The selected workspace could not be prepared.' }, state: 'failed' },
    { name: 'PTY failure', statusCode: 500, body: { ok: false, reason: 'pty-start-failed', error: 'The terminal backend could not start.' }, state: 'failed' },
  ];
  for (const fixture of cases) {
    await t.test(fixture.name, async () => {
      const coordinator = createMobileAgentSessionLaunchCoordinator({ launch: async () => fixture });
      const accepted = coordinator.start({ requestId: fixture.name, body: { workspaceRoot: 'C:\\project' } });
      const settled = await waitForState(coordinator, accepted.operation.operationId, fixture.state);
      assert.equal(settled.reason, fixture.body.reason);
      assert.match(settled.message, new RegExp(fixture.body.message || fixture.body.error, 'i'));
      assert.equal(settled.sessionId, undefined);
    });
  }
});

test('#7358a — the phone lifecycle exposes distinct starting, success, refusal, and failure copy', async () => {
  assert.match(describeMobileAgentLaunchProgress({ state: 'starting', elapsedMs: 42 }), /Starting the Agent Session/);
  assert.match(describeMobileAgentLaunchProgress({ state: 'succeeded' }), /Session started/);
  assert.match(describeMobileAgentLaunchProgress({ state: 'refused', message: 'No slot.' }), /Launch refused: No slot/);
  assert.match(describeMobileAgentLaunchProgress({ state: 'failed', message: 'PTY died.' }), /Launch failed: PTY died/);

  await assert.rejects(
    waitForMobileAgentLaunch(
      { state: 'refused', operationId: 'refused-op', message: 'No agent.' },
      async () => { throw new Error('must not poll a terminal refusal'); },
      { pollIntervalMs: 1 },
    ),
    error => error instanceof MobileAgentLaunchOutcomeError && error.state === 'refused' && /No agent/.test(error.message),
  );
});

test('#7358a — the mobile Apollo sheet follows the operation into the existing terminal handoff', () => {
  const sheet = readFileSync(new URL('../orbit-mobile/src/components/MobileAgentSessionSheet.tsx', import.meta.url), 'utf8');
  const chat = readFileSync(new URL('../orbit-mobile/src/components/Chat.tsx', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../orbit-mobile/src/App.tsx', import.meta.url), 'utf8');
  assert.match(sheet, /waitForMobileAgentLaunch/);
  assert.match(sheet, /api\.getMobileAgentSessionLaunch/);
  assert.match(sheet, /onStarted\(settled\.sessionId!\)/);
  assert.match(sheet, /role="status"/);
  assert.match(sheet, /role="alert"/);
  assert.match(chat, /onOpenSession\?\.\(sessionId\)/);
  assert.match(app, /<AgentSessions/);
  assert.doesNotMatch(sheet, /WebSocket|\/attach\?/);
});
