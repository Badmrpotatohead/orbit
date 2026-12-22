// MCP sessions leaked because there is exactly one sessions.delete() in the server —
// in the HTTP DELETE handler. A client that vanishes without a clean disconnect leaves
// its entry in the Map permanently. No idle TTL, no reaper, unbounded growth.
//
// Observed 2026-07-26, server up 10 hours: 60 tracked sessions, peak 101, while
// getMcpActivitySnapshot reported 4 used in the previous five minutes — ~56 corpses.
// The count went 37 → 60 in four hours.
//
// Eviction is safe because the POST handler re-admits unknown ids:
//   const stale = sessionId && !isKnown && !isInitRequest;   → "(stale→re-admit)"
// but it is not free: a re-admitted session loses clientInfo and the geminiSanitized
// flag until the client re-initializes. Hence a multi-hour TTL and a refusal to evict
// on unknown age.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createMcpSessionEvictionFence,
  createMcpSessionToolCallBarrier,
  isMcpSessionCleanupSafe,
  selectExpiredMcpSessions,
  selectMcpSessionsForReaping,
  MCP_SESSION_IDLE_TTL_MS,
  MCP_SESSION_MAX_TRACKED,
  MCP_SESSION_SWEEP_INTERVAL_MS,
} from '../src/mcp-session-reaper.js';

const NOW = 1_785_000_000_000;
const mins = (n) => n * 60_000;
const hours = (n) => n * 60 * 60_000;

function sessionMap(entries) {
  return new Map(entries.map(([id, ageMs]) => [id, { lastUsed: NOW - ageMs }]));
}

describe('idle session selection', () => {
  test('a session idle beyond the TTL is collected', () => {
    const sessions = sessionMap([['dead', hours(3)]]);
    assert.deepEqual(selectExpiredMcpSessions({ sessions, now: NOW }), ['dead']);
  });

  test('a recently used session is kept', () => {
    const sessions = sessionMap([['live', mins(2)]]);
    assert.deepEqual(selectExpiredMcpSessions({ sessions, now: NOW }), []);
  });

  test('the boundary is exclusive — exactly at the TTL is still kept', () => {
    const sessions = sessionMap([['edge', MCP_SESSION_IDLE_TTL_MS]]);
    assert.deepEqual(selectExpiredMcpSessions({ sessions, now: NOW }), []);
  });

  test('the observed shape: 56 corpses collected, the 4 live ones kept', () => {
    const entries = [];
    for (let i = 0; i < 56; i += 1) entries.push([`dead-${i}`, hours(4) + i]);
    for (let i = 0; i < 4; i += 1) entries.push([`live-${i}`, mins(1)]);
    const expired = selectExpiredMcpSessions({ sessions: sessionMap(entries), now: NOW });
    assert.equal(expired.length, 56);
    assert.ok(expired.every(id => id.startsWith('dead-')), 'no live session may be collected');
  });
});

describe('what must never be evicted', () => {
  test('a session with an in-flight tool call, however idle', () => {
    // Tool calls get a 5-minute request timeout; dropping the session mid-call is the
    // one way reaping could actually hurt.
    const sessions = sessionMap([['busy', hours(9)]]);
    const expired = selectExpiredMcpSessions({
      sessions, now: NOW, busySessionIds: new Set(['busy']),
    });
    assert.deepEqual(expired, []);
  });

  test('a session with no lastUsed — unknown age is not evidence of death', () => {
    const sessions = new Map([['nostamp', { clientInfo: { name: 'claude' } }]]);
    assert.deepEqual(selectExpiredMcpSessions({ sessions, now: NOW }), []);
  });

  test('a session with a malformed lastUsed', () => {
    const sessions = new Map([
      ['nan', { lastUsed: NaN }],
      ['str', { lastUsed: 'yesterday' }],
      ['null', { lastUsed: null }],
    ]);
    assert.deepEqual(selectExpiredMcpSessions({ sessions, now: NOW }), []);
  });

  test('a future timestamp from clock skew is kept, not treated as ancient', () => {
    const sessions = sessionMap([['skewed', -hours(5)]]);
    assert.deepEqual(selectExpiredMcpSessions({ sessions, now: NOW }), []);
  });
});

describe('robustness', () => {
  test('an empty or absent map yields nothing rather than throwing', () => {
    assert.deepEqual(selectExpiredMcpSessions({ sessions: new Map(), now: NOW }), []);
    assert.deepEqual(selectExpiredMcpSessions({ sessions: null, now: NOW }), []);
    assert.deepEqual(selectExpiredMcpSessions({}), []);
  });

  test('busySessionIds accepts an array as well as a Set', () => {
    const sessions = sessionMap([['busy', hours(9)]]);
    assert.deepEqual(selectExpiredMcpSessions({ sessions, now: NOW, busySessionIds: ['busy'] }), []);
  });

  test('a nonsense TTL falls back to the default instead of collecting everything', () => {
    const sessions = sessionMap([['recent', mins(5)]]);
    for (const bad of [0, -1, NaN, null, 'soon']) {
      assert.deepEqual(
        selectExpiredMcpSessions({ sessions, now: NOW, idleTtlMs: bad }), [],
        `idleTtlMs=${bad} must not evict a 5-minute-old session`,
      );
    }
  });

  test('selection is pure — it does not mutate the map', () => {
    const sessions = sessionMap([['dead', hours(3)], ['live', mins(1)]]);
    selectExpiredMcpSessions({ sessions, now: NOW });
    assert.equal(sessions.size, 2, 'the caller deletes, not the selector');
  });
});

describe('tuning', () => {
  test('the TTL is hours, so a quiet-but-live client is not churned', () => {
    assert.ok(MCP_SESSION_IDLE_TTL_MS >= hours(1), 'a short TTL would drop clientInfo/geminiSanitized on live sessions');
  });

  test('the sweep runs far more often than the TTL, so growth is bounded promptly', () => {
    assert.ok(MCP_SESSION_SWEEP_INTERVAL_MS < MCP_SESSION_IDLE_TTL_MS);
  });

  test('fresh-session churn is hard-bounded without evicting busy sessions', () => {
    const sessions = new Map();
    for (let index = 0; index < 530; index += 1) {
      sessions.set(`session-${index}`, { lastUsed: NOW - (530 - index) });
    }
    const busy = new Set(['session-0', 'session-1']);
    const selected = selectMcpSessionsForReaping({
      sessions,
      busySessionIds: busy,
      now: NOW,
      maxTracked: MCP_SESSION_MAX_TRACKED,
    });
    assert.equal(selected.length, 530 - MCP_SESSION_MAX_TRACKED);
    assert.equal(selected.includes('session-0'), false);
    assert.equal(selected.includes('session-1'), false);
    assert.equal(530 - selected.length, MCP_SESSION_MAX_TRACKED);
  });

  test('TTL expiry and overflow selection are deduplicated', () => {
    const sessions = new Map([
      ['expired', { lastUsed: NOW - hours(4) }],
      ['old', { lastUsed: NOW - mins(30) }],
      ['new', { lastUsed: NOW - mins(1) }],
    ]);
    assert.deepEqual(selectMcpSessionsForReaping({
      sessions,
      now: NOW,
      maxTracked: 1,
    }), ['expired', 'old']);
  });

  test('hard-cap eviction preserves live SSE sessions', () => {
    const sessions = new Map([
      ['connected-oldest', { lastUsed: NOW - mins(90) }],
      ['idle-middle', { lastUsed: NOW - mins(60) }],
      ['idle-newest', { lastUsed: NOW - mins(30) }],
    ]);
    assert.deepEqual(selectMcpSessionsForReaping({
      sessions,
      connectedSessionIds: new Set(['connected-oldest']),
      now: NOW,
      maxTracked: 2,
    }), ['idle-middle']);
  });

  test('delayed cleanup refuses a re-admitted, busy, or SSE-connected session id', () => {
    const empty = new Map();
    assert.equal(isMcpSessionCleanupSafe({ sessionId: 'gone', sessions: empty }), true);
    assert.equal(isMcpSessionCleanupSafe({
      sessionId: 'returned',
      sessions: new Map([['returned', { lastUsed: NOW }]]),
    }), false);
    assert.equal(isMcpSessionCleanupSafe({
      sessionId: 'busy',
      sessions: empty,
      busySessionIds: new Set(['busy']),
    }), false);
    assert.equal(isMcpSessionCleanupSafe({
      sessionId: 'streaming',
      sessions: empty,
      connectedSessionIds: new Set(['streaming']),
    }), false);
  });

  test('re-admission invalidates pre-destructive cleanup and waits for committed removal', async () => {
    const cancellable = createMcpSessionEvictionFence();
    cancellable.markLive('reused');
    const cancellableLease = cancellable.beginCleanup(cancellable.captureEviction('reused'));
    const cancelledAdmission = cancellable.markLive('reused');
    let cancelledWaitSettled = false;
    cancelledAdmission.waitForCleanup.then(() => { cancelledWaitSettled = true; });
    await Promise.resolve();
    assert.equal(cancellableLease.isCurrent(), false);
    assert.equal(cancellableLease.enterDestructive(), false);
    assert.equal(cancelledWaitSettled, false);
    cancellableLease.finish();
    await cancelledAdmission.waitForCleanup;
    assert.equal(cancelledWaitSettled, true);

    const committed = createMcpSessionEvictionFence();
    committed.markLive('removing');
    const committedLease = committed.beginCleanup(committed.captureEviction('removing'));
    assert.equal(committedLease.enterDestructive(), true);
    const waitingAdmission = committed.markLive('removing');
    let committedWaitSettled = false;
    waitingAdmission.waitForCleanup.then(() => { committedWaitSettled = true; });
    await Promise.resolve();
    assert.equal(committedLease.isCurrent(), true, 'a started removal keeps its critical-section lease');
    assert.equal(committedWaitSettled, false, 'new work cannot start while removal is committed');
    committedLease.finish();
    await waitingAdmission.waitForCleanup;
    assert.equal(committedWaitSettled, true);
  });

  test('explicit DELETE waits for an already-running call and a new call cancels removal', async () => {
    const sessionId = 'delete-busy-race';
    const calls = createMcpSessionToolCallBarrier();
    const releaseRunningCall = calls.begin(sessionId);
    const fence = createMcpSessionEvictionFence();
    fence.markLive(sessionId);
    const lease = fence.beginCleanup(fence.captureEviction(sessionId));
    let cleanupReached = false;

    const deleteCleanup = (async () => {
      await calls.waitForDrain(sessionId);
      cleanupReached = true;
      return lease.enterDestructive();
    })();
    await Promise.resolve();
    assert.equal(cleanupReached, false, 'DELETE cannot remove a worktree while the old call is active');

    // Model a stale-id POST arriving after DELETE owns the lease. Its admission
    // invalidates pre-destructive cleanup and waits until DELETE releases it.
    const newCallAdmission = fence.markLive(sessionId);
    let newCallAdmitted = false;
    newCallAdmission.waitForCleanup.then(() => { newCallAdmitted = true; });
    releaseRunningCall();
    assert.equal(await deleteCleanup, false, 'new admission cancels removal after the old call drains');
    await Promise.resolve();
    assert.equal(newCallAdmitted, false, 'new call still waits for DELETE to settle');
    lease.finish();
    await newCallAdmission.waitForCleanup;
    assert.equal(newCallAdmitted, true);
  });

  test('tool execution remains busy after HTTP close until the handler promise settles', async () => {
    const calls = createMcpSessionToolCallBarrier();
    const releaseExecution = calls.begin('disconnecting-tool');
    let drainSettled = false;
    const drain = calls.waitForDrain('disconnecting-tool').then(() => { drainSettled = true; });

    // HTTP close is deliberately only an observation here. The execution
    // barrier belongs to the handler promise and must not be released by it.
    const httpClosed = true;
    assert.equal(httpClosed, true);
    await Promise.resolve();
    assert.equal(drainSettled, false);
    assert.equal(calls.activeCount(), 1);

    releaseExecution();
    await drain;
    assert.equal(drainSettled, true);
    assert.equal(calls.activeCount(), 0);
  });

  test('SSE-only admission churn releases generations without erasing newer ownership', () => {
    const fence = createMcpSessionEvictionFence();
    for (let index = 0; index < MCP_SESSION_MAX_TRACKED * 4; index += 1) {
      const admission = fence.markLive(`sse-only-${index}`);
      assert.equal(typeof admission.release, 'function');
      admission.release();
      assert.ok(
        fence.trackedGenerationCount() <= MCP_SESSION_MAX_TRACKED,
        'closed SSE-only ids must not bypass the tracked-session cap',
      );
    }
    assert.equal(fence.trackedGenerationCount(), 0);

    const older = fence.markLive('reused-sse-id');
    const newer = fence.markLive('reused-sse-id');
    older.release();
    assert.equal(fence.trackedGenerationCount(), 1, 'a stale close cannot erase a newer admission');
    assert.equal(fence.captureEviction('reused-sse-id').generation, newer.generation);
    newer.release();
    assert.equal(fence.trackedGenerationCount(), 0);

    const leased = fence.markLive('cleanup-owned');
    const cleanup = fence.beginCleanup(fence.captureEviction('cleanup-owned'));
    leased.release();
    assert.equal(fence.trackedGenerationCount(), 1, 'release cannot forget a generation owned by cleanup');
    cleanup.finish();
    assert.equal(fence.trackedGenerationCount(), 0);
  });

  test('live MCP POST wiring scopes the barrier to execution and guards disconnect during admission', () => {
    const source = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
    const start = source.indexOf('async function handleMcpPost');
    const end = source.indexOf('// ── MCP v2 remote auth gate', start);
    const postHandler = source.slice(start, end);
    const admissionAwait = postHandler.indexOf('await admission.waitForCleanup');
    const beginCall = postHandler.indexOf('beginMcpToolCall(sessionId)', admissionAwait);
    const serverSetup = postHandler.indexOf('createMcpServer(', beginCall);
    const guardedTry = postHandler.lastIndexOf('try {', serverSetup);
    const releaseFinally = postHandler.indexOf('finally {', serverSetup);
    const disconnectGuard = postHandler.slice(admissionAwait, beginCall).search(
      /req\.(?:aborted|destroyed)|res\.(?:destroyed|writableEnded)|request(?:Closed|Aborted)|connection(?:Closed|Aborted)/,
    );

    assert.ok(start >= 0 && end > start);
    assert.ok(admissionAwait >= 0);
    assert.ok(disconnectGuard >= 0, 'a request closed during cleanup admission must return before tool execution begins');
    assert.ok(beginCall > admissionAwait);
    assert.ok(guardedTry > beginCall && guardedTry < serverSetup, 'setup must be inside the execution-scoped try/finally');
    assert.ok(releaseFinally > serverSetup);
    assert.match(postHandler.slice(releaseFinally), /releaseMcpToolCall\(\)/);
    assert.doesNotMatch(postHandler, /res\.once\(['"](?:finish|close)['"],\s*releaseMcpToolCall\)/);
  });

  test('explicit DELETE removes any registry resurrection after draining old calls', () => {
    const source = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
    const start = source.indexOf('const handleMcpDelete = async');
    const end = source.indexOf("app.get('/mcp'", start);
    const deleteHandler = source.slice(start, end);
    const drain = deleteHandler.indexOf('await mcpSessionToolCalls.waitForDrain(sessionId)');
    const registryRecheck = deleteHandler.indexOf('sessions.delete(sessionId)', drain);
    const worktreeCleanup = deleteHandler.indexOf('endAllSessionWorktrees({', drain);

    assert.ok(drain >= 0);
    assert.ok(
      registryRecheck > drain && registryRecheck < worktreeCleanup,
      'DELETE must remove the session again after old POST tracking has drained and before worktree cleanup',
    );
  });

  test('SSE close wiring releases the exact eviction-fence admission', () => {
    const source = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
    const start = source.indexOf('function retainMcpSseSession');
    const end = source.indexOf('function currentMcpToolCallSessionIds', start);
    const retainHelper = source.slice(start, end);
    assert.match(retainHelper, /const\s+\w+\s*=\s*mcpSessionEvictionFence\.markLive\(id\)/);
    assert.match(retainHelper, /\.release\(\)/);
    assert.ok(
      retainHelper.indexOf('.release()') > retainHelper.indexOf('activeMcpSseSessionCounts.delete(id)'),
      'the generation is released only when the final SSE owner closes',
    );
  });

  test('the live MCP server enforces the cap on admission and yields between cleanup owners', () => {
    const source = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
    assert.match(source, /sessions\.size > MCP_SESSION_MAX_TRACKED/);
    assert.match(source, /reapIdleMcpSessions\(Date\.now\(\), \[trackId\]\)/);
    assert.match(source, /pendingMcpSessionWorktreeCleanupTokens\.set\(id, token\)/);
    assert.match(source, /mcpSessionEvictionFence\.markLive\(sessionId\)/);
    assert.match(source, /await admission\.waitForCleanup/);
    assert.match(source, /isMcpSessionCleanupSafe\(\{/);
    assert.match(source, /connectedSessionIds: currentMcpSseSessionIds\(\)/);
    assert.match(source, /await new Promise\(resolveImmediate => setImmediate\(resolveImmediate\)\)/);
  });

  test('explicit DELETE uses the same generation fence as delayed cleanup', () => {
    const source = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
    const deleteHandler = source.slice(source.indexOf('const handleMcpDelete = async'));
    assert.match(deleteHandler, /captureEviction\(sessionId\)/);
    assert.match(deleteHandler, /beginCleanup\(cleanupToken\)/);
    assert.match(deleteHandler, /await mcpSessionToolCalls\.waitForDrain\(sessionId\)/);
    assert.match(deleteHandler, /shouldContinue: cleanupStillCurrent/);
    assert.match(deleteHandler, /enterDestructive: \(\) => cleanupStillCurrent\(\) && cleanupLease\.enterDestructive\(\)/);
    assert.match(deleteHandler, /cleanupLease\?\.finish\?\.\(\)/);
  });
});
