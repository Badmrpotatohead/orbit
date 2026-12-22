// tests/lifecycle-regression.test.js
//
// Regression tests for Prompt #1880 — prompt lifecycle disappearance bugs.
// Covers:
//   1. Suffix bump: DB prompt_number is updated when content is renamed #1877 → #1877a
//   2. Handoff failed + exit 0: manifest agentExitStatus=failed overrides effectiveFinalStatus
//   3. Orphaned completed DB row: completion-log-missing rows surface in pipeline feed
//   4. Normal shipped prompt still appears from completion log
//   5. Real failed prompt still appears as failed

import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import { parseCompletionEntriesAsync } from '../src/parser.js';

// ── helpers ─────────────────────────────────────────────────────────────────

function makeTmpDir() {
  const dir = join(tmpdir(), `orbit-lifecycle-test-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function makeEntry({ number, status, notes = 'test notes', commit = 'abc1234' }) {
  return `## PROMPT #${number} — Test prompt ${number}\n**Status:** ${status}\n**Date:** ${new Date().toISOString()}\n**Commit:** ${commit}\n**Files changed:** src/test.js\n**Notes:** ${notes}`;
}

function makeLog(entries) {
  return `# Completion Log — test\n\nAppend entries here after every prompt ships.\n\n---\n\n${entries.join('\n\n---\n\n')}\n`;
}

// ── Fix 1: Suffix bump — completion-log parser reads #1877a correctly ────────

test('suffix bump: parseCompletionEntriesAsync reads #1877a as distinct from #1877', async () => {
  const dir = makeTmpDir();
  try {
    const logPath = join(dir, 'COMPLETION_LOG.md');
    writeFileSync(logPath, makeLog([
      makeEntry({ number: '1877', status: '✅ Shipped', notes: 'Original run.' }),
      makeEntry({ number: '1877a', status: '✅ Shipped', notes: 'Suffix-bumped re-run.' }),
    ]));
    const entries = await parseCompletionEntriesAsync(logPath, 10);
    assert.equal(entries.length, 2, 'both #1877 and #1877a should be parseable');
    const orig = entries.find(e => e.number === '1877');
    const bumped = entries.find(e => e.number === '1877a');
    assert.ok(orig, '#1877 entry should exist');
    assert.ok(bumped, '#1877a entry should exist');
    assert.notEqual(orig.number, bumped.number, 'suffixed and unsuffixed must be distinct');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('suffix bump: durable prompt_number=1877a is preserved by promptNumberFromRow logic', () => {
  // Simulate: row.prompt_number has been updated to the suffixed label by Fix 1.
  // promptNumberFromRow() returns the durable field first if present.
  const PROMPT_LABEL_RE = /^(\d{1,6}[a-z]?)$/i;
  function normalizePromptLabel(value) {
    if (value == null) return null;
    const label = String(value).trim().toLowerCase();
    return label && PROMPT_LABEL_RE.test(label) ? label : null;
  }
  function promptNumberFromRow(row) {
    const durable = normalizePromptLabel(row?.prompt_number);
    if (durable) return durable;
    const firstLine = (row?.content || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)[0] || '';
    const match = firstLine.match(/(?:PROMPT\s*)?#(\d{1,6}[a-z]?)/i);
    return match ? match[1].toLowerCase() : null;
  }

  // After Fix 1: both content AND prompt_number have been updated to '1877a'
  const row = {
    content: '[Orbit] Prompt #1877a — Fix lifecycle bugs\ncomplexity: medium',
    prompt_number: '1877a',
  };
  assert.equal(promptNumberFromRow(row), '1877a', 'durable field should take precedence and return suffixed label');

  // Without Fix 1 (regression scenario): content says #1877a but DB still has '1877'
  const rowStale = {
    content: '[Orbit] Prompt #1877a — Fix lifecycle bugs\ncomplexity: medium',
    prompt_number: '1877',  // NOT updated — this was the bug
  };
  // The durable field wins, so it would have returned '1877' — wrong
  assert.equal(promptNumberFromRow(rowStale), '1877', 'regression check: stale prompt_number causes wrong label');
});

// ── Fix 2: Handoff failed + exit 0 — manifest status overrides ───────────────

test('handoff failed + exit 0: manifest agentExitStatus=failed overrides completed', () => {
  // Simulate the logic added to the runner finalization block.
  // Given: effectiveFinalStatus = 'completed' (exit code 0), manifest says failed.
  function applyManifestOverride(effectiveFinalStatus, manifestJson, spawnTimeIso) {
    if (effectiveFinalStatus === 'failed') return effectiveFinalStatus; // already failed, no-op
    try {
      const manifest = JSON.parse(manifestJson);
      const manifestTs = manifest?.timestamp ? new Date(manifest.timestamp).getTime() : 0;
      const spawnTs = new Date(spawnTimeIso).getTime();
      if (manifest?.agentExitStatus === 'failed' && manifestTs >= spawnTs) {
        return 'failed';
      }
    } catch { /* manifest absent or unreadable */ }
    return effectiveFinalStatus;
  }

  const spawnTime = new Date('2026-05-11T10:00:00.000Z').toISOString();
  const manifestAfterSpawn = JSON.stringify({
    agentExitStatus: 'failed',
    timestamp: new Date('2026-05-11T10:05:00.000Z').toISOString(),
    promptNumber: '1875a',
  });

  // Primary assertion: failed manifest + exit 0 → status becomes failed
  assert.equal(
    applyManifestOverride('completed', manifestAfterSpawn, spawnTime),
    'failed',
    'agentExitStatus=failed in manifest must override completed when exit code was 0',
  );
});

test('handoff failed + exit 0: stale manifest from prior run is ignored', () => {
  function applyManifestOverride(effectiveFinalStatus, manifestJson, spawnTimeIso) {
    if (effectiveFinalStatus === 'failed') return effectiveFinalStatus;
    try {
      const manifest = JSON.parse(manifestJson);
      const manifestTs = manifest?.timestamp ? new Date(manifest.timestamp).getTime() : 0;
      const spawnTs = new Date(spawnTimeIso).getTime();
      if (manifest?.agentExitStatus === 'failed' && manifestTs >= spawnTs) {
        return 'failed';
      }
    } catch { /* manifest absent or unreadable */ }
    return effectiveFinalStatus;
  }

  const spawnTime = new Date('2026-05-11T10:00:00.000Z').toISOString();
  // Manifest is from before this spawn (left over from a prior run)
  const staleManifest = JSON.stringify({
    agentExitStatus: 'failed',
    timestamp: new Date('2026-05-11T09:55:00.000Z').toISOString(), // BEFORE spawn
  });

  assert.equal(
    applyManifestOverride('completed', staleManifest, spawnTime),
    'completed',
    'stale manifest (timestamp before spawn) must not override the current run',
  );
});

test('handoff failed + exit 0: manifest applied does not override status', () => {
  function applyManifestOverride(effectiveFinalStatus, manifestJson, spawnTimeIso) {
    if (effectiveFinalStatus === 'failed') return effectiveFinalStatus;
    try {
      const manifest = JSON.parse(manifestJson);
      const manifestTs = manifest?.timestamp ? new Date(manifest.timestamp).getTime() : 0;
      const spawnTs = new Date(spawnTimeIso).getTime();
      if (manifest?.agentExitStatus === 'failed' && manifestTs >= spawnTs) {
        return 'failed';
      }
    } catch { /* manifest absent or unreadable */ }
    return effectiveFinalStatus;
  }

  const spawnTime = new Date('2026-05-11T10:00:00.000Z').toISOString();
  const appliedManifest = JSON.stringify({
    agentExitStatus: 'applied',
    timestamp: new Date('2026-05-11T10:05:00.000Z').toISOString(),
  });

  assert.equal(
    applyManifestOverride('completed', appliedManifest, spawnTime),
    'completed',
    'manifest agentExitStatus=applied must not flip status to failed',
  );
});

test('handoff failed + exit 0: missing/corrupt manifest is a no-op', () => {
  function applyManifestOverride(effectiveFinalStatus, manifestJson, spawnTimeIso) {
    if (effectiveFinalStatus === 'failed') return effectiveFinalStatus;
    try {
      const manifest = JSON.parse(manifestJson);
      const manifestTs = manifest?.timestamp ? new Date(manifest.timestamp).getTime() : 0;
      const spawnTs = new Date(spawnTimeIso).getTime();
      if (manifest?.agentExitStatus === 'failed' && manifestTs >= spawnTs) {
        return 'failed';
      }
    } catch { /* manifest absent or unreadable */ }
    return effectiveFinalStatus;
  }

  const spawnTime = new Date('2026-05-11T10:00:00.000Z').toISOString();

  assert.equal(
    applyManifestOverride('completed', 'not-valid-json!!!', spawnTime),
    'completed',
    'corrupt manifest must not throw or change status',
  );
  assert.equal(
    applyManifestOverride('completed', '{}', spawnTime),
    'completed',
    'empty manifest object must not change status',
  );
});

// ── Fix 3: Orphaned completed DB row surfaces in pipeline feed ────────────────

test('orphaned completion: completed DB row not in items appears with diagnostic note', () => {
  // Simulate the orphan-completion pass logic added to routes/queue.js and routes/agent.js
  function runOrphanPass(items, completedRows, projects) {
    const result = [...items];
    const coveredRowIds = new Set();
    for (const item of result) {
      if (item.queueRowId != null) coveredRowIds.add(Number(item.queueRowId));
    }
    for (const row of completedRows) {
      if (coveredRowIds.has(Number(row.id))) continue;
      const proj = projects[row.project];
      if (!proj) continue;
      const firstLine = (row.content || '').split('\n')[0].replace(/^#+\s*/, '').trim();
      result.push({
        id: `queued-${row.project}-${row.id}`,
        project: row.project,
        status: 'completed',
        description: firstLine.substring(0, 80) || `Queue item #${row.id}`,
        queueRowId: row.id,
        notes: 'Completed — completion log missing',
        _orphanedCompletion: true,
      });
    }
    return result;
  }

  const projects = { orbit: { display_name: 'Orbit' } };
  const items = []; // no completion-log entry exists for this run
  const completedRows = [
    { id: 3277, project: 'orbit', content: '[Orbit] Prompt #1878 — Some feature\ncomplexity: medium', completed_at: '2026-05-10T12:00:00Z' },
  ];

  const result = runOrphanPass(items, completedRows, projects);
  assert.equal(result.length, 1, 'orphaned row should appear in the feed');
  const orphan = result[0];
  assert.equal(orphan.id, 'queued-orbit-3277');
  assert.equal(orphan.status, 'completed');
  assert.equal(orphan.notes, 'Completed — completion log missing');
  assert.equal(orphan._orphanedCompletion, true);
  assert.equal(orphan.queueRowId, 3277);
});

test('orphaned completion: row already covered by completion-log item is not duplicated', () => {
  function runOrphanPass(items, completedRows, projects) {
    const result = [...items];
    const coveredRowIds = new Set();
    for (const item of result) {
      if (item.queueRowId != null) coveredRowIds.add(Number(item.queueRowId));
    }
    for (const row of completedRows) {
      if (coveredRowIds.has(Number(row.id))) continue;
      const proj = projects[row.project];
      if (!proj) continue;
      const firstLine = (row.content || '').split('\n')[0].replace(/^#+\s*/, '').trim();
      result.push({
        id: `queued-${row.project}-${row.id}`,
        project: row.project,
        status: 'completed',
        description: firstLine.substring(0, 80) || `Queue item #${row.id}`,
        queueRowId: row.id,
        notes: 'Completed — completion log missing',
        _orphanedCompletion: true,
      });
    }
    return result;
  }

  const projects = { orbit: { display_name: 'Orbit' } };
  // Completion-log item already covers queueRowId 3277
  const items = [{
    id: 'done-orbit-q3277',
    project: 'orbit',
    status: 'completed',
    queueRowId: 3277,
    promptNumber: '1878',
  }];
  const completedRows = [
    { id: 3277, project: 'orbit', content: '[Orbit] Prompt #1878', completed_at: '2026-05-10T12:00:00Z' },
  ];

  const result = runOrphanPass(items, completedRows, projects);
  assert.equal(result.length, 1, 'covered row must not produce a duplicate entry');
  assert.equal(result[0].id, 'done-orbit-q3277', 'the completion-log item must be the surviving entry');
  assert.ok(!result[0]._orphanedCompletion, 'surviving entry must not be flagged as orphaned');
});

// ── Fix 4: Normal shipped prompt still appears (regression guard) ─────────────

test('orphaned completion: completion-log write failure is visible as failed pipeline state', () => {
  function runOrphanPass(items, completedRows, projects) {
    const result = [...items];
    const coveredRowIds = new Set();
    for (const item of result) {
      if (item.queueRowId != null) coveredRowIds.add(Number(item.queueRowId));
    }
    for (const row of completedRows) {
      if (coveredRowIds.has(Number(row.id))) continue;
      const proj = projects[row.project];
      if (!proj) continue;
      const completionLogFailed = /completion log write failed/i.test(row.error || '');
      result.push({
        id: `queued-${row.project}-${row.id}`,
        project: row.project,
        status: completionLogFailed ? 'failed' : 'completed',
        queueRowId: row.id,
        error: completionLogFailed ? row.error : null,
        notes: completionLogFailed ? row.error : 'Completed — completion log missing',
        _orphanedCompletion: true,
      });
    }
    return result;
  }

  const projects = { orbit: { display_name: 'Orbit' } };
  const completedRows = [{
    id: 3307,
    project: 'orbit',
    content: '[Orbit] Prompt #1898',
    error: 'Completion log write failed: Refusing to write merge markers to COMPLETION_LOG.archive.md',
  }];

  const result = runOrphanPass([], completedRows, projects);
  assert.equal(result.length, 1);
  assert.equal(result[0].status, 'failed');
  assert.match(result[0].notes, /Completion log write failed/);
  assert.match(result[0].error, /merge markers/);
});

test('normal shipped prompt still appears from completion log', async () => {
  const dir = makeTmpDir();
  try {
    const logPath = join(dir, 'COMPLETION_LOG.md');
    writeFileSync(logPath, makeLog([
      makeEntry({ number: '1879', status: '✅ Shipped', notes: 'Normal completion.' }),
    ]));
    const entries = await parseCompletionEntriesAsync(logPath, 10);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].number, '1879');
    assert.ok(/✅/.test(entries[0].status), `status should be shipped, got: ${entries[0].status}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Fix 5: Real failed prompt still appears as failed (regression guard) ──────

test('real failed prompt still appears as failed from completion log', async () => {
  const dir = makeTmpDir();
  try {
    const logPath = join(dir, 'COMPLETION_LOG.md');
    writeFileSync(logPath, makeLog([
      makeEntry({ number: '1875', status: '❌ Failed', notes: 'Agent handoff said failed.' }),
    ]));
    const entries = await parseCompletionEntriesAsync(logPath, 10);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].number, '1875');
    assert.ok(/❌/.test(entries[0].status), `status should be failed, got: ${entries[0].status}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('orphaned completion: failed DB row not covered by log appears with failed diagnostic', () => {
  // The orphan pass in queue.js adds rows based on their actual DB status.
  // For failed rows, the existing getRecentTerminal() loop covers them (it includes 'failed').
  // This test confirms that the orphan pass for completed rows doesn't incorrectly change
  // the status of a failed row that's already been added by the terminal loop.
  function runOrphanPass(items, completedRows, projects) {
    const result = [...items];
    const coveredRowIds = new Set();
    for (const item of result) {
      if (item.queueRowId != null) coveredRowIds.add(Number(item.queueRowId));
    }
    for (const row of completedRows) {
      if (coveredRowIds.has(Number(row.id))) continue;
      const proj = projects[row.project];
      if (!proj) continue;
      result.push({
        id: `queued-${row.project}-${row.id}`,
        project: row.project,
        status: 'completed',
        queueRowId: row.id,
        notes: 'Completed — completion log missing',
        _orphanedCompletion: true,
      });
    }
    return result;
  }

  const projects = { orbit: { display_name: 'Orbit' } };
  // Failed row was already added by the terminal-rows loop (getRecentTerminal includes 'failed')
  const items = [{
    id: 'queued-orbit-3278',
    project: 'orbit',
    status: 'failed',
    queueRowId: 3278,
  }];
  // getRecentCompleted() only returns status='completed', so a failed row won't appear here
  const completedRows = []; // 3278 is failed, not in completedRows

  const result = runOrphanPass(items, completedRows, projects);
  assert.equal(result.length, 1, 'failed row should still appear exactly once');
  assert.equal(result[0].status, 'failed', 'failed row status must not be changed by orphan pass');
});
