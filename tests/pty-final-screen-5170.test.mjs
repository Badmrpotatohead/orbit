import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPtyScreenMirror } from '../src/pty-screen-mirror.js';
import {
  PTY_FINAL_SCREEN_MAX_BYTES,
  captureAndDisposePtyFinalScreen,
  persistPtyFinalScreen,
  readPtyFinalScreen,
} from '../src/pty-final-screen.js';
import { createPtyCompletionReportStreamLatch } from '../src/pty-completion-report-scanner.js';
import { mountAgentRoutes } from '../src/routes/agent.js';

function completionReport() {
  return [
    '<completion_report>',
    'STATUS: Partial',
    'SUMMARY: Final screen captured.',
    'FILES: src/server.js',
    'COMMIT: abcdef1',
    'NOTES: live acceptance pending',
    'TOKENS: unknown',
    '</completion_report>',
  ].join('\n');
}

test('exit capture serializes a cursor-addressed final screen before disposal and preserves the report latch', async () => {
  const mirror = createPtyScreenMirror({ cols: 24, rows: 6, scrollback: 12, debounceMs: 1 });
  mirror.feed('\x1b[2J\x1b[Hfirst screen\x1b[4;7Hstale\x1b[1;1H\x1b[32mFINAL\x1b[0m');
  await mirror.flush();
  const expected = await mirror.snapshot();

  const latch = createPtyCompletionReportStreamLatch();
  const latched = latch.push(completionReport()).latched;
  assert.ok(latched);

  const order = [];
  let persistedSnapshot = null;
  const result = await captureAndDisposePtyFinalScreen({
    screenMirror: mirror,
    sessionId: 'orbit--q5170',
    persistSnapshot: async (_sessionId, serialized) => {
      assert.equal(mirror.disposed, false, 'mirror must remain alive through persistence');
      persistedSnapshot = serialized;
      order.push('persist');
      return { persisted: true, bytes: Buffer.byteLength(serialized) };
    },
    disposeMirror: () => {
      assert.equal(persistedSnapshot, expected, 'snapshot must persist before disposal');
      order.push('dispose');
      mirror.dispose();
    },
  });

  assert.equal(result.captured, true);
  assert.equal(persistedSnapshot, expected);
  assert.deepEqual(order, ['persist', 'dispose']);
  assert.equal(mirror.disposed, true);
  assert.strictEqual(latch.getLatched(), latched);
  assert.match(latch.getLatched().rawReport, /Final screen captured/);
});

test('persisted final screens round-trip from the logs root and oversized snapshots fall back', async () => {
  const logsRoot = await mkdtemp(join(tmpdir(), 'orbit-final-screen-'));
  try {
    const serialized = '\x1b[2J\x1b[H\x1b[35mfinished\x1b[0m';
    const saved = await persistPtyFinalScreen('orbit--q5170', serialized, { logsRoot });
    assert.equal(saved.persisted, true);
    assert.equal((await readPtyFinalScreen('orbit--q5170', { logsRoot })).toString('utf8'), serialized);

    const oversized = await persistPtyFinalScreen('orbit--q5170-too-large', 'x'.repeat(PTY_FINAL_SCREEN_MAX_BYTES + 1), { logsRoot });
    assert.deepEqual(oversized, {
      persisted: false,
      reason: 'oversize',
      bytes: PTY_FINAL_SCREEN_MAX_BYTES + 1,
      maxBytes: PTY_FINAL_SCREEN_MAX_BYTES,
    });
    assert.equal(await readPtyFinalScreen('orbit--q5170-too-large', { logsRoot }), null);
  } finally {
    await rm(logsRoot, { recursive: true, force: true });
  }
});

function mountFinalScreenRoute(readFinalPtyScreen) {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers.at(-1)); },
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers.at(-1)); },
  };
  mountAgentRoutes({
    app,
    config: { projects: { orbit: { path: 'C:\\Sivants Projects\\Orbit' } } },
    activeCodeProcesses: new Map(),
    _pipelineDismissedIds: new Set(),
    readFinalPtyScreen,
  });
  return routes.get('GET /agent/sessions/:slug/:sessionId/final-screen');
}

function fakeResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) { this.statusCode = code; return this; },
    set(headers) { Object.assign(this.headers, headers); return this; },
    json(body) { this.body = body; return this; },
    send(body) { this.body = body; return this; },
  };
}

test('final-screen route serves a stored snapshot and returns 404 when none exists', async () => {
  const snapshot = Buffer.from('\x1b[Hdone');
  let available = true;
  const handler = mountFinalScreenRoute(async () => available ? snapshot : null);

  const served = fakeResponse();
  await handler({ params: { slug: 'orbit', sessionId: 'orbit--q5170' } }, served);
  assert.equal(served.statusCode, 200);
  assert.strictEqual(served.body, snapshot);
  assert.equal(served.headers['Content-Type'], 'application/octet-stream');
  assert.equal(served.headers['Cache-Control'], 'no-store');

  available = false;
  const missing = fakeResponse();
  await handler({ params: { slug: 'orbit', sessionId: 'orbit--q5170' } }, missing);
  assert.equal(missing.statusCode, 404);
});

// DELETED (enforcement-test refresh, 2026-08-19): 'completed view paints a stored
// final screen and leaves missing snapshots to log replay'.
//
// #5455 (55dcd77ff, "restore completed CLI transcript replay") deleted
// _pdCliLoadFinalScreen outright: a final-screen snapshot is only the bounded
// terminal viewport, and prepainting it set _finalScreenReplayActive, which then
// dropped every SSE history chunk and truncated the completed transcript. Both
// completed-session call sites now open the durable log stream directly.
//
// The case therefore pinned a function that must not exist. The surviving
// invariant — no completed-session route may prepaint a viewport snapshot over
// durable replay — is pinned by tests/completed-cli-transcript-replay-5455.test.mjs
// ('completed CLI paths replay the durable log without activating a bounded
// final-screen snapshot'), including a doesNotMatch on the function itself.
// Nothing is left unpinned by removing it here.

