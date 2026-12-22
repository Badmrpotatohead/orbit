// Prompt #6729 — the blocked-section recorder and the hold-attribution join.
//
// The recorder is the performance authority's own measuring stick, so these
// tests hold it to the same standard the authority holds the product to:
// bounded memory, honest drop accounting, and an attribution that names an
// owner only when a section provably overlapped the hold.
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import {
  beginBlockedSection,
  blockedSectionStats,
  configureBlockedSections,
  endBlockedSection,
  getBlockedSections,
  recordBlockedSection,
  resetBlockedSectionsForTest,
  withBlockedSection,
} from '../src/blocked-section-recorder.js';
import {
  resetEventLoopIntervalsForTest,
  resolveEventLoopAttribution,
} from '../src/event-loop-guardrail.js';
import { resetHeavyOpBreadcrumbsForTest, setHeavyOp, clearHeavyOp } from '../src/heavy-op-breadcrumb.js';

function freshRecorder({ capacity = 8, minDurationMs = 0 } = {}) {
  configureBlockedSections({ capacity, minDurationMs });
  resetBlockedSectionsForTest();
}

test('records a section with owner, start and duration', () => {
  freshRecorder();
  recordBlockedSection('spawnSync:git rev-parse', 1_000, 40, 'sync-subprocess');
  const [section] = getBlockedSections(990, 1_100);
  assert.equal(section.owner, 'spawnSync:git rev-parse');
  assert.equal(section.kind, 'sync-subprocess');
  assert.equal(section.startMono, 1_000);
  assert.equal(section.durationMs, 40);
  assert.equal(section.endMono, 1_040);
});

test('sections shorter than the threshold are not recorded', () => {
  freshRecorder({ minDurationMs: 10 });
  assert.equal(recordBlockedSection('too-fast', 1_000, 9.9), false);
  assert.equal(recordBlockedSection('slow-enough', 1_000, 10), true);
  assert.deepEqual(getBlockedSections(0, 10_000).map((entry) => entry.owner), ['slow-enough']);
});

test('the buffer is bounded and counts every overwrite as a drop', () => {
  freshRecorder({ capacity: 4 });
  for (let index = 0; index < 10; index += 1) {
    recordBlockedSection(`owner-${index}`, 1_000 + index, 1, 'fixture');
  }
  const stats = blockedSectionStats();
  assert.equal(stats.capacity, 4);
  assert.equal(stats.recorded, 10);
  assert.equal(stats.live, 4);
  // Ten writes into four slots overwrite six live records; none are hidden.
  assert.equal(stats.dropped, 6);
  const retained = getBlockedSections(0, 10_000, 16).map((entry) => entry.owner).sort();
  assert.deepEqual(retained, ['owner-6', 'owner-7', 'owner-8', 'owner-9']);
});

test('a fresh ring drops nothing until it wraps', () => {
  freshRecorder({ capacity: 4 });
  for (let index = 0; index < 4; index += 1) recordBlockedSection(`owner-${index}`, 1_000, 1);
  assert.equal(blockedSectionStats().dropped, 0);
  recordBlockedSection('owner-4', 1_000, 1);
  assert.equal(blockedSectionStats().dropped, 1);
});

test('overlap query returns only genuinely overlapping sections, strongest first', () => {
  freshRecorder();
  recordBlockedSection('before-window', 100, 50);      // 100..150
  recordBlockedSection('edge-touch', 190, 20);          // 190..210, 10ms overlap
  recordBlockedSection('dominant', 195, 100);           // 195..295, 95ms overlap
  recordBlockedSection('after-window', 400, 10);        // 400..410
  const sections = getBlockedSections(200, 300);
  assert.deepEqual(sections.map((entry) => entry.owner), ['dominant', 'edge-touch']);
  assert.equal(Math.round(sections[0].overlapMs), 95);
  assert.equal(Math.round(sections[1].overlapMs), 10);
});

test('a section that merely abuts the window does not count as overlapping', () => {
  freshRecorder();
  recordBlockedSection('abuts-start', 150, 50); // ends exactly at 200
  assert.deepEqual(getBlockedSections(200, 300), []);
});

test('the overlap query is bounded by the requested limit', () => {
  freshRecorder({ capacity: 16 });
  for (let index = 0; index < 12; index += 1) recordBlockedSection(`owner-${index}`, 200, 50);
  assert.equal(getBlockedSections(200, 300, 3).length, 3);
});

test('begin/end measure a real section and build the owner label lazily', () => {
  freshRecorder({ minDurationMs: 0 });
  let builderCalls = 0;
  const owner = (a, b) => { builderCalls += 1; return `${a}:${b}`; };
  const started = beginBlockedSection();
  assert.equal(typeof started, 'number');
  const durationMs = endBlockedSection(started, 'fixture', owner, 'spawnSync', 'git');
  assert.ok(durationMs >= 0);
  assert.equal(builderCalls, 1);
  assert.equal(getBlockedSections(started - 1, performance.now() + 1)[0].owner, 'spawnSync:git');
});

test('the owner builder is never invoked for a below-threshold section', () => {
  freshRecorder({ minDurationMs: 10_000 });
  let builderCalls = 0;
  endBlockedSection(beginBlockedSection(), 'fixture', () => { builderCalls += 1; return 'x'; });
  assert.equal(builderCalls, 0);
  assert.equal(blockedSectionStats().recorded, 0);
});

test('withBlockedSection records even when the body throws', () => {
  freshRecorder({ minDurationMs: 0 });
  assert.throws(() => withBlockedSection('fixture', 'throwing-owner', () => { throw new Error('boom'); }), /boom/);
  assert.equal(getBlockedSections(0, performance.now() + 1)[0].owner, 'throwing-owner');
});

// ── the hold-attribution join ────────────────────────────────────────────────

test('a hold overlapping a blocked section attributes to that section owner', () => {
  freshRecorder({ minDurationMs: 0 });
  resetEventLoopIntervalsForTest();
  resetHeavyOpBreadcrumbsForTest();
  recordBlockedSection('spawnSync:git status', 1_000, 200, 'sync-subprocess');
  const attribution = resolveEventLoopAttribution({ estimatedStartMono: 1_050, endMono: 1_150 });
  assert.equal(attribution.instrumentationGap, false);
  assert.equal(attribution.attributionSource, 'blocked-section');
  assert.equal(attribution.primaryCandidate.type, 'blocked-section');
  assert.equal(attribution.primaryCandidate.owner, 'spawnSync:git status');
  assert.equal(attribution.primaryCandidate.sectionKind, 'sync-subprocess');
  assert.equal(attribution.culprit, 'spawnSync:git status :: sync-subprocess');
});

test('a hold with no overlapping section keeps its honest instrumentation gap', () => {
  freshRecorder({ minDurationMs: 0 });
  resetEventLoopIntervalsForTest();
  resetHeavyOpBreadcrumbsForTest();
  recordBlockedSection('elsewhere', 1_000, 10, 'sync-subprocess');
  const attribution = resolveEventLoopAttribution({ estimatedStartMono: 5_000, endMono: 5_100 });
  assert.equal(attribution.instrumentationGap, true);
  assert.equal(attribution.primaryCandidate, null);
  assert.equal(attribution.attributionSource, 'unattributed');
});

test('a covering blocked section remains stronger evidence than an open operation', () => {
  freshRecorder({ minDurationMs: 0 });
  resetEventLoopIntervalsForTest();
  resetHeavyOpBreadcrumbsForTest();
  const op = setHeavyOp('queue:serialize');
  const startedMono = performance.now();
  clearHeavyOp(op);
  recordBlockedSection('spawnSync:git status', startedMono - 10, 100, 'sync-subprocess');
  const attribution = resolveEventLoopAttribution({
    estimatedStartMono: startedMono - 5,
    endMono: performance.now(),
  });
  assert.equal(attribution.attributionSource, 'blocked-section');
  assert.equal(attribution.primaryCandidate.type, 'blocked-section');
});

test('attribution carries the bounded-buffer stats so an overflow is visible', () => {
  freshRecorder({ capacity: 2, minDurationMs: 0 });
  resetEventLoopIntervalsForTest();
  resetHeavyOpBreadcrumbsForTest();
  for (let index = 0; index < 5; index += 1) recordBlockedSection(`owner-${index}`, 1_000, 200);
  const attribution = resolveEventLoopAttribution({ estimatedStartMono: 1_050, endMono: 1_150 });
  assert.equal(attribution.blockedSectionStats.capacity, 2);
  assert.equal(attribution.blockedSectionStats.recorded, 5);
  assert.equal(attribution.blockedSectionStats.dropped, 3);
  assert.ok(Array.isArray(attribution.blockedSections));
});

test('recording is allocation-stable: a full ring reuses its slots', () => {
  freshRecorder({ capacity: 4, minDurationMs: 0 });
  for (let index = 0; index < 4; index += 1) recordBlockedSection(`warm-${index}`, 1_000, 5);
  const firstPass = getBlockedSections(0, 10_000, 8);
  for (let index = 0; index < 4; index += 1) recordBlockedSection(`second-${index}`, 1_000, 5);
  const secondPass = getBlockedSections(0, 10_000, 8);
  assert.equal(firstPass.length, 4);
  assert.equal(secondPass.length, 4);
  assert.equal(blockedSectionStats().live, 4);
  assert.deepEqual(secondPass.map((entry) => entry.owner).sort(), ['second-0', 'second-1', 'second-2', 'second-3']);
});

test.after(() => { freshRecorder({ capacity: 256, minDurationMs: 5 }); });

// ── receipt backward compatibility ───────────────────────────────────────────

test('an older receipt with no blocked-section evidence still validates', async () => {
  const { validateProductionAuthorityEvidence6603 } = await import(
    '../scripts/performance-recovery-production-authority-6603.mjs'
  );
  const legacyReceipt = {
    schemaVersion: 3,
    promptNumber: 6603,
    authorityKind: 'production-three-real-agent',
    mode: 'stabilized',
    sandboxIsolated: true,
    agents: ['stream', 'git', 'cpu'].map((role) => ({
      role,
      status: 'completed',
      launchTruth: { runner: 'codex', ownerPid: 4242 },
    })),
    processSamples: [{ phase: 'start' }],
    // No serverHoldAttribution and no per-event blockedSections: exactly the
    // shape every receipt written before #6729 has.
    serverBlockEvents: [],
    actionRows: { approval: 1, retry: 2, cancel: 3, selection: 4 },
  };
  const verdict = validateProductionAuthorityEvidence6603(legacyReceipt);
  assert.deepEqual(verdict.errors, []);
  assert.equal(verdict.valid, true);
});

test('the hold-attribution summary reports the rate and names the owners', async () => {
  const { summarizeServerHoldAttribution } = await import(
    '../scripts/performance-recovery-production-authority-6603.mjs'
  );
  const summary = summarizeServerHoldAttribution([
    { durationMs: 20, attributionSource: 'unattributed', instrumentationGap: true, primaryCandidate: null },
    {
      durationMs: 900,
      attributionSource: 'blocked-section',
      instrumentationGap: false,
      primaryCandidate: { type: 'blocked-section', culpritLabel: 'runGit:git status :: sync-git' },
    },
    {
      durationMs: 300,
      attributionSource: 'blocked-section',
      instrumentationGap: false,
      primaryCandidate: { type: 'blocked-section', culpritLabel: 'runGit:git status :: sync-git' },
    },
    { durationMs: 120, attributionSource: 'unattributed', instrumentationGap: true, primaryCandidate: null },
  ]);
  // The 20ms event is below the 50ms gate threshold and is not scored.
  assert.equal(summary.holdsOverThreshold, 3);
  assert.equal(summary.attributedHolds, 2);
  assert.equal(summary.unattributedHolds, 1);
  assert.equal(summary.maxUnattributedMs, 120);
  assert.ok(Math.abs(summary.attributionRate - 2 / 3) < 1e-9);
  assert.deepEqual(summary.topOwners, [
    { owner: 'runGit:git status :: sync-git', count: 2, totalMs: 1_200, maxMs: 900 },
  ]);
  assert.deepEqual(summary.bySource, { 'blocked-section': 2, unattributed: 1 });
});
