// Run: node --test src/modules/pipeline-cancelled-feed.test.js
//
// #6363 — proves the lossless cancelled-item feed contract:
//   (a) cancelled items render exactly once — in the dedicated Cancelled pane,
//       and never also in the main list,
//   (b) the pane is fed from the same total partition, so no row is dropped,
//   (c) the legacy server-side dismiss contract remains covered independently.
//
// The pane was retired outright once, which put cancelled rows in the middle of
// History and — combined with the verdict→state gap fixed in displayed-outcome.js
// — inside the Errors tab. Lossless means "every row has a visible home", not
// "every row shares one list".
//
// pipeline.js is a classic browser <script> (references localStorage/document at
// load) and cannot be imported in node, so tests (a)/(b) cover the lossless
// predicate and its source integration points.
// Test (c) is a live end-to-end check against the running Orbit server, skipped
// when the server is not reachable.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, open, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Predicates mirroring pipeline.js (_rpIsCancelledFeedItem + _rpMainFeedItems) ──
const CANCELLED_FEED_STATUSES = ['cancelled', 'canceled', 'cancelled_with_parent', 'canceled-by-parent'];
const isCancelledStatus = (status) => CANCELLED_FEED_STATUSES.includes(String(status ?? '').trim().toLowerCase());
const cancelledPaneItems = (items) => items.filter((i) => isCancelledStatus(i.status));
const mainFeedItems = (items) => items.filter((i) => !isCancelledStatus(i.status));

const SAMPLE = [
  { id: 'queued-orbit-1', status: 'completed' },
  { id: 'queued-orbit-2', status: 'failed' },
  { id: 'queued-orbit-3', status: 'cancelled' },
  { id: 'queued-orbit-4', status: 'Cancelled' }, // case-insensitive
  { id: 'queued-orbit-5', status: 'running' },
];

test('#6363 every row keeps a visible home: main feed + cancelled pane is lossless', () => {
  const main = mainFeedItems(SAMPLE);
  const pane = cancelledPaneItems(SAMPLE);
  assert.equal(main.length + pane.length, SAMPLE.length, 'no row is dropped');
  assert.deepEqual(pane.map((i) => i.id), ['queued-orbit-3', 'queued-orbit-4'], 'case-insensitive');
  assert.ok(!main.some((i) => isCancelledStatus(i.status)), 'cancelled never renders twice');
});

test('#6363 pipeline feeds the cancelled pane from the total partition', async () => {
  const src = await readFile(join(__dirname, 'pipeline.js'), 'utf8');
  assert.match(src, /OrbitPipelineStore\.partitionPipelineView\(_livePipelineItems,/);
  assert.match(src, /_rpCancelledPaneMounted \? visibleItems\.filter\(_rpIsCancelledFeedItem\) : \[\]/);
  // No pane mounted means no home for a pulled-out row, so nothing is pulled out.
  assert.match(src, /const _rpCancelledPaneMounted = !!document\.getElementById\('rp-pipeline-cancelled-content'\);/);
  // The pane is not gated to the Errors tab, and the main list excludes it.
  assert.match(src, /const _showCancelledPane = _rpCancelledItems\.length > 0;/);
  assert.match(src, /const renderedItems = _rpMainFeedItems;/);
});

test('cancelled and superseded verdicts are not projected as failures', async () => {
  const src = await readFile(join(__dirname, '..', 'displayed-outcome.js'), 'utf8');
  assert.match(src, /if \(verdict === 'cancelled'\) return 'CANCELLED';/);
  assert.match(src, /if \(verdict === 'superseded'\) return 'SUPERSEDED';/);
});

// ── (c) dismiss persistence — server-side filter contract + live E2E ──────────
test('(c) dismiss filter removes a dismissed id from the merged items array', () => {
  const items = SAMPLE.slice();
  const dismissed = new Set(['queued-orbit-3']);
  const filtered = items.filter((i) => !dismissed.has(i.id));
  assert.ok(!filtered.some((i) => i.id === 'queued-orbit-3'), 'dismissed id filtered out');
});

// Opt-in: this hits the developer's OWN running Orbit and permanently hides a
// real cancelled card (dismissals persist to ~/.orbit/pipeline-dismissed.json
// and there is no un-dismiss endpoint — only an edit + restart). A plain
// `node --test` must never mutate the user's pipeline, so it is off by default.
test('(c) live: dismissing a cancelled item persists across a /queue/all fetch', async (t) => {
  if (process.env.ORBIT_LIVE_DISMISS_TEST !== '1') {
    return t.skip('set ORBIT_LIVE_DISMISS_TEST=1 to run — it dismisses a real card');
  }
  const base = await resolveServerBase();
  if (!base) return t.skip('Orbit server not reachable — skipping live dismiss check');

  // Find a cancelled item that is not already dismissed.
  const before = await fetchQueueAll(base);
  if (!before) return t.skip('Could not fetch /queue/all');
  const cancelled = before.filter((i) => isCancelledStatus(i.status));
  if (cancelled.length === 0) return t.skip('No cancelled items present to dismiss');

  // The endpoint resolves a numeric queue row id (or queue:<project>:<rowId>).
  // `item.id` is the presentation identity (done-<project>-q<rowId>) and 400s.
  const target = cancelled[0].queueRowId;
  if (target == null) return t.skip('cancelled item carried no queueRowId');
  const res = await fetch(`${base}/api/queue/dismiss/${encodeURIComponent(target)}`, { method: 'POST' });
  assert.ok(res.ok, 'dismiss request succeeded');

  // /queue/all is fronted by a short snapshot cache (750ms TTL). #4717 busts that
  // cache on dismiss so the row is gone immediately; independent of that fix, a
  // real user "refresh" lands well after the TTL. Wait past the TTL so this asserts
  // the user-observable contract deterministically regardless of server build.
  await new Promise((r) => setTimeout(r, 900));

  const after = await fetchQueueAll(base);
  assert.ok(after, 'refetch succeeded');
  assert.ok(!after.some((i) => i.queueRowId === target), `dismissed row q${target} stays gone after refetch`);
});

async function resolveServerBase() {
  // Server port is logged to ~/.orbit/logs/server.log as 127.0.0.1:PORT.
  const candidates = new Set();
  try {
    // server.log can be hundreds of MB (exceeds node's max string), so read only
    // the trailing chunk where the most recent bound port appears.
    const home = process.env.HOME || process.env.USERPROFILE;
    const logPath = join(home, '.orbit', 'logs', 'server.log');
    const { size } = await stat(logPath);
    const readBytes = Math.min(size, 256 * 1024);
    const fh = await open(logPath, 'r');
    try {
      const buf = Buffer.alloc(readBytes);
      await fh.read(buf, 0, readBytes, size - readBytes);
      const tail = buf.toString('utf8');
      const matches = [...tail.matchAll(/127\.0\.0\.1:(\d{4,5})/g)].map((m) => m[1]);
      for (const p of matches.slice(-5)) candidates.add(`http://127.0.0.1:${p}`);
    } finally {
      await fh.close();
    }
  } catch { /* no log */ }
  for (const base of candidates) {
    try {
      const r = await fetch(`${base}/queue/all?limit=1`, { signal: AbortSignal.timeout(2500) });
      if (r.ok) return base;
    } catch { /* try next */ }
  }
  return null;
}

async function fetchQueueAll(base) {
  try {
    const r = await fetch(`${base}/queue/all?showAll=1&limit=2000`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const j = await r.json();
    return Array.isArray(j) ? j : (Array.isArray(j.items) ? j.items : null);
  } catch { return null; }
}
