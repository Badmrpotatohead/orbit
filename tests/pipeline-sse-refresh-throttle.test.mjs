// SSE-driven refresh storm (2026-07-20).
//
// "the refresh spinner kicks off like every second. this pretty well defeats the
// pipeline is locked in place thing."
//
// Two separate defects behind that, both measured on the live renderer:
//
// 1. The server emits a global `queue-updated` (structural, no rowId) on
//    essentially every queue touch — 25 events in 20s with four agents running —
//    and _rpExecutePipelineSseBatch ran a FULL force refresh for each. The
//    upstream batcher only merges events that arrive while a refresh is already
//    in flight, so a steady ~1Hz event stream produced a steady ~1Hz refresh:
//    17 forced refreshes and 16 renders in 20s. After the trailing-edge throttle:
//    0 refreshes and 0 renders in 20s, while data fetches continued (18), so the
//    view stays current without the spinner.
//
// 2. The LAYOUT freeze — the one that renders "your current view is pinned" — is
//    a different predicate from _rpFreezeIsActive, and this path never consulted
//    it. Measured live: _rpShouldFreezeLayout() true, _rpFreezeIsActive() false,
//    and full force refreshes running underneath the pinned view. That is what
//    "defeats the locked in place thing". SSE now takes the data-only path while
//    the view is pinned, which still patches cards in place and buffers new
//    arrivals behind the reveal affordance rather than dropping them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const dash = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'dashboard.html'),
  'utf8',
);

function sseBatchBody() {
  const start = dash.indexOf('async function _rpExecutePipelineSseBatch(');
  assert.notEqual(start, -1, '_rpExecutePipelineSseBatch not found');
  const end = dash.indexOf('function _rpQueuePipelineSseReconciliation', start);
  assert.ok(end > start, 'could not bound the SSE batch function');
  return dash.slice(start, end);
}

test('the SSE structural path no longer force-refreshes on every event', () => {
  const body = sseBatchBody();
  assert.ok(/await _rpSseThrottledForceRefresh\(\)/.test(body),
    'the structural branch must go through the throttle');
  // The unthrottled call is what produced ~1 refresh per second.
  assert.ok(!/}\s*else if \(typeof rpPipelineForceRefresh === 'function'\) {\s*await rpPipelineForceRefresh\('sse'\);/.test(body),
    'the direct per-event force refresh must be gone');
});

test('the throttle collapses a burst and never drops the tail', () => {
  const start = dash.indexOf('async function _rpSseThrottledForceRefresh(');
  assert.notEqual(start, -1, 'throttle helper not found');
  const body = dash.slice(start, dash.indexOf('\n}', dash.indexOf('_rpSseTrailingRefreshTimer = setTimeout', start)));
  // Leading edge: first event after a quiet window refreshes immediately.
  assert.ok(/if \(since >= _RP_SSE_FORCE_REFRESH_MIN_MS\)/.test(body),
    'an event after the quiet window must refresh immediately');
  // Trailing edge: events inside the window must still produce one refresh, or
  // the last change before things go quiet would never be shown.
  assert.ok(/_rpSseTrailingRefreshTimer = setTimeout/.test(body),
    'events inside the window must schedule a trailing refresh');
  assert.ok(/if \(_rpSseTrailingRefreshTimer\) return;/.test(body),
    'only one trailing refresh may be queued per window');
});

test('a rejected trailing refresh is retained and retried without another SSE event', async () => {
  const start = dash.indexOf('const _RP_SSE_FORCE_REFRESH_MIN_MS');
  const end = dash.indexOf('async function _rpExecutePipelineSseBatch(', start);
  const timers = [];
  const calls = [];
  let rejectRefresh = true;
  const context = {
    Date: { now: () => 1_000 },
    setTimeout: (callback, delayMs) => {
      const timer = { callback, delayMs };
      timers.push(timer);
      return timer;
    },
    rpPipelineForceRefresh: options => {
      calls.push(options);
      return rejectRefresh ? Promise.reject(new Error('synthetic refresh failure')) : Promise.resolve();
    },
  };
  vm.runInNewContext(`${dash.slice(start, end)}\n`
    + `globalThis.runThrottle = options => { _rpSseImmediateRefreshOptions = options; return _rpSseThrottledForceRefresh(); };`, context);

  await context.runThrottle({ reason: 'sse', causalIds: ['mutation-1'], mutationId: 'mutation-1' });
  assert.equal(timers.length, 1, 'the leading burst should have one trailing timer');
  timers.shift().callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(timers.length, 1, 'rejection must schedule a bounded retry without a new event');
  assert.equal(timers[0].delayMs, 3_000, 'the first retry uses the normal trailing interval');

  rejectRefresh = false;
  timers.shift().callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].mutationId, 'mutation-1', 'retry retains the causal identity');
  assert.equal(timers.length, 0, 'a successful retry settles the retained tail');
});

test('rejected SSE refreshes back off without losing the retained tail', async () => {
  const start = dash.indexOf('const _RP_SSE_FORCE_REFRESH_MIN_MS');
  const end = dash.indexOf('async function _rpExecutePipelineSseBatch(', start);
  const timers = [];
  const calls = [];
  let failuresRemaining = 4;
  const context = {
    Date: { now: () => 4_000 },
    setTimeout: (callback, delayMs) => {
      const timer = { callback, delayMs };
      timers.push(timer);
      return timer;
    },
    clearTimeout: () => {},
    rpPipelineForceRefresh: options => {
      calls.push(options);
      if (failuresRemaining-- > 0) return Promise.reject(new Error('synthetic outage'));
      return Promise.resolve();
    },
  };
  vm.runInNewContext(`${dash.slice(start, end)}\n`
    + `globalThis.runThrottle = options => { _rpSseImmediateRefreshOptions = options; return _rpSseThrottledForceRefresh(); };`, context);

  await context.runThrottle({ reason: 'sse', mutationId: 'retained-tail' });
  assert.equal(calls.length, 1, 'a quiet-window event attempts an immediate refresh');
  assert.deepEqual(timers.map(timer => timer.delayMs), [3_000]);

  timers.shift().callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(timers.map(timer => timer.delayMs), [6_000]);
  timers.shift().callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(timers.map(timer => timer.delayMs), [12_000]);
  timers.shift().callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(timers.map(timer => timer.delayMs), [24_000]);

  failuresRemaining = 0;
  timers.shift().callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timers.length, 0);
  assert.equal(calls.at(-1).mutationId, 'retained-tail');
});

test('the throttle window is a sane, deliberate value', () => {
  const m = dash.match(/const _RP_SSE_FORCE_REFRESH_MIN_MS = (\d+);/);
  assert.ok(m, 'throttle constant must exist');
  const ms = Number(m[1]);
  assert.ok(ms >= 1000, 'below ~1s the spinner storm returns');
  assert.ok(ms <= 10000, 'above ~10s the feed feels dead when not pinned');
});

test('a pinned view takes the data-only path instead of a force refresh', () => {
  const body = sseBatchBody();
  assert.ok(/_rpShouldFreezeLayout\(\)/.test(body),
    'the SSE path must consult the LAYOUT freeze, not only _rpFreezeIsActive');
  assert.ok(/_rpPinnedLayoutCards[\s\S]{0,40}size > 0/.test(body),
    'a pinned view requires at least one actually-pinned card');
  const pinnedIdx = body.indexOf("_rpFreezeRefreshDataOnly({ reason: 'sse-layout-pinned' })");
  const forceIdx = body.indexOf('await _rpSseThrottledForceRefresh()');
  assert.ok(pinnedIdx !== -1, 'pinned views must refresh data only');
  assert.ok(pinnedIdx < forceIdx,
    'the pinned check must be evaluated BEFORE falling through to a force refresh');
});

test('the data-only path stores new arrivals and defers only DOM reconciliation', () => {
  const pipeline = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'modules', 'pipeline.js'), 'utf8');
  const start = pipeline.indexOf('function _rpApplyFreezeRefreshPayload(');
  const end = pipeline.indexOf('function _rpFreezeMarkTerminalInPlace(', start);
  const body = pipeline.slice(start, end);
  assert.match(body, /type:\s*'POLL_SNAPSHOT'/);
  assert.match(body, /_rpPipelineOutboundItems\(\)/);
  assert.match(body, /const next = _rpPipelineProjection\(\)/);
  assert.match(body, /_rpFreezeAccumulateChanges\(previous, next\)/);
  assert.doesNotMatch(body, /_rpPipelineReconcilePending\s*=\s*true/,
    'bounded-plan admission owns the pending reset; the caller must not resurrect it');
  assert.doesNotMatch(body, /PendingNewBySection|frozenItems|querySelector/);
});

test('force refresh tears down the layout freeze so the badge can reach zero', () => {
  const src = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'modules', 'pipeline.js'),
    'utf8',
  );
  const start = src.indexOf('async function rpPipelineForceRefresh(');
  assert.notEqual(start, -1, 'rpPipelineForceRefresh not found');
  const body = src.slice(start, src.indexOf('\n}\n', start) + 2);
  assert.ok(/_rpPinnedLayoutCards\.clear\(\)/.test(body),
    'refresh must drop the layout pins');
  assert.ok(/_rpSetPendingLayoutChanges\(0\)/.test(body),
    'refresh must zero the pending count the badge reads');
  // The flag must be both set (so the refresh render is not re-deferred) and
  // released (or the freeze is permanently disabled).
  assert.ok(/_rpLayoutFlushInProgress = true/.test(body), 'must guard the refresh render');
  assert.ok(/finally\s*\{[\s\S]*_rpLayoutFlushInProgress = false/.test(body),
    'must release the flush flag in a finally, never leave it set');
  assert.ok(/_rpObservePipelineCards\(/.test(body),
    'must re-arm the card observer so cards can pin again');
});

// --- Approve flicker: SSE refresh must not wipe the optimistic guard (2026-07-20)
//
// "it approves, goes back to visually unapproved, then approves itself over a
// couple seconds." rpPipelineForceRefresh cleared _rpApproveOptimisticPending on
// EVERY call. It is now also the SSE trailing-throttle target, so an automatic
// refresh ~1s after an approve wiped the guard, and the card re-rendered as its
// still-pending-approval SERVER state until the backend caught up. Only a genuine
// user refresh may drop the guard now; the 30s field guard covers the rest.

test('only a user refresh clears the approve-optimistic guard, not SSE', () => {
  const src = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'modules', 'pipeline.js'),
    'utf8',
  );
  const start = src.indexOf('async function rpPipelineForceRefresh(');
  const body = src.slice(start, src.indexOf('\n}\n', start) + 2);
  // The clear must be gated on a user-initiated reason.
  assert.ok(/_userInitiatedRefresh[\s\S]{0,100}_rpApproveOptimisticPendingClear\(\)/.test(body),
    'the guard clear must be gated behind a user-initiated refresh');
  assert.ok(/refreshReason === 'user-refresh'[\s\S]{0,60}refreshReason === 'user-refresh-hold'/.test(body),
    'user-initiated must mean user-refresh or user-refresh-hold');
  // The unconditional clear must be gone.
  assert.ok(!/^\s*if \(typeof _rpApproveOptimisticPending !== 'undefined'\) _rpApproveOptimisticPending\.clear\(\);\s*$/m.test(body),
    'the unconditional guard clear must be gone');
});

// --- Idle churn: automatic refresh must not force a redraw (2026-07-20) --------
//
// "I'm just sitting here and that 3 second refresh thing is going off, redrawing
// the screen constantly. Nothing should be changing if I'm not doing anything."
// The user noticed it happens below 4 active cards — exactly where the layout
// freeze is off (threshold 3) and SSE takes the force-refresh path instead of the
// quiet data-only one.
//
// rpPipelineRefresh already has a dirty-hash gate that renders nothing when the
// fetch is unchanged (it even strips the elapsed timer). rpPipelineForceRefresh
// defeated it for EVERY caller by deleting the hash and passing force:true. Now
// only a user refresh forces; the automatic 'sse'/'sse-trailing' path keeps the
// hash and runs un-forced, so an unchanged fetch is a no-op. Verified live: 3
// automatic SSE refreshes on unchanged data -> 0 renders; a user refresh -> 1.

test('force refresh only wipes the dirty hash and forces for a user click', () => {
  const src = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'modules', 'pipeline.js'),
    'utf8',
  );
  const start = src.indexOf('async function rpPipelineForceRefresh(');
  const body = src.slice(start, src.indexOf('\n}\n', start) + 2);
  // Hash delete gated behind the user-initiated flag.
  assert.ok(/if \(_userInitiatedRefresh\) \{[\s\S]{0,120}_dirtyHashes\.delete\('pipeline-rows'\)/.test(body),
    'the dirty-hash delete must be gated on a user refresh');
  // The delete must NOT appear before the gate (an ungated top-level delete).
  const gateIdx = body.indexOf('if (_userInitiatedRefresh) {');
  const firstDelIdx = body.indexOf("_dirtyHashes.delete('pipeline-rows')");
  assert.ok(gateIdx !== -1 && firstDelIdx > gateIdx,
    'the dirty-hash delete must come after the user-initiated gate, never before it');
  // The actual call forces only for a user click (a legacy #5496 invariant
  // comment still contains the literal "force: true", so assert the real call
  // shape positively rather than asserting the string is absent).
  assert.ok(/await rpPipelineRefresh\(\{ force: _userInitiatedRefresh,/.test(body),
    'the awaited refresh must be forced only for a user click');
  // Icon spin gated too.
  assert.ok(/if \(_userInitiatedRefresh && btn\)/.test(body),
    'the refresh-icon spin must be gated on a user click');
});

// --- Frozen refresh must not insert off-window cards (2026-07-20) -------------
//
// "restarted orbit, pipeline is still really janky and laggy" — CPU pinned at
// 100%, DevTools showed 39k DOM nodes and constant layout. A CPU profile put 59%
// of main-thread time in getBoundingClientRect. Root: the frozen data-only path
// (_rpApplyFreezeRefreshPayload step 1) called _rpUpdateSingleCard for EVERY data
// row (~128), and that function INSERTS a card when it can't find one in the DOM.
// The list only renders a ~25 window, so ~100 off-window cards were inserted on
// every frozen refresh — each with a getBoundingClientRect-heavy enter animation
// — and the DOM-bound trim removed them again: an insert->trim thrash that
// starved the frame rate to ~5fps. Fixed live: 101 inserts/refresh -> 0, rAF
// 5/sec -> 72/sec, getBoundingClientRect self-time 59% -> 0.
test('frozen updates do not maintain or patch a competing card model', () => {
  const pipeline = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'modules', 'pipeline.js'), 'utf8');
  const start = pipeline.indexOf('function _rpApplyFreezeRefreshPayload(');
  const end = pipeline.indexOf('function _rpFreezeMarkTerminalInPlace(', start);
  const body = pipeline.slice(start, end);
  assert.match(body, /_rpPipelineDispatch/);
  assert.doesNotMatch(body, /_rpUpdateSingleCard|querySelectorAll|replaceWith|innerHTML/);
  assert.doesNotMatch(pipeline, /_rpFreezePendingNewBySection|_rpFreezeCountedChanges|_rpFreezeDirtyCount/);
});
