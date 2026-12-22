// scripts/test-run-result.mjs — unit test for Pipeline finalization Phase 1a (#2975)
//
// Verifies:
//   1. buildResult() returns a schema-valid, normalized object.
//   2. writeResultFileAtomic() produces a complete file, preserves an existing
//      file, leaves NO temp file behind, and never yields a partial file.
//
// Run: node scripts/test-run-result.mjs

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildResult, writeResultFileAtomic } from '../src/run-result.js';

let failures = 0;
function assert(cond, msg) {
  if (cond) {
    console.log(`  ok  — ${msg}`);
  } else {
    failures++;
    console.error(`  FAIL — ${msg}`);
  }
}

// ── 1. buildResult schema ────────────────────────────────────────────────────
console.log('buildResult():');
{
  const r = buildResult({
    queueRowId: 42,
    promptNumber: '2975',
    exitCode: 0,
    signal: null,
    headBefore: 'aaaaaaa',
    headAfter: 'bbbbbbb',
    commits: [{ hash: 'bbbbbbb', message: 'do thing', committedAt: '2026-06-03T12:00:00Z' }],
    expectsCommit: true,
    needsInput: { pending: true, question: 'which one?' },
    agentSummary: { STATUS: 'Shipped' },
    timestamp: '2026-06-03T00:00:00.000Z',
  });
  assert(r.schemaVersion === 1, 'schemaVersion is 1');
  assert(r.queueRowId === 42, 'queueRowId passthrough');
  assert(r.promptNumber === '2975', 'promptNumber passthrough');
  assert(r.exitCode === 0, 'exitCode 0 preserved (not coerced to null)');
  assert(r.signal === null, 'signal null preserved');
  assert(r.headBefore === 'aaaaaaa' && r.headAfter === 'bbbbbbb', 'head before/after preserved');
  assert(Array.isArray(r.commits) && r.commits.length === 1, 'commits is an array of 1');
  assert(r.commits[0].hash === 'bbbbbbb' && r.commits[0].message === 'do thing' && r.commits[0].committedAt === '2026-06-03T12:00:00Z', 'commit fields normalized');
  assert(r.expectsCommit === true, 'expectsCommit true');
  assert(r.needsInput.pending === true && r.needsInput.question === 'which one?', 'needsInput shape');
  assert(r.agentSummary && r.agentSummary.STATUS === 'Shipped', 'agentSummary passthrough');
  assert(typeof r.timestamp === 'string' && r.timestamp.length > 0, 'timestamp present');

  // defaults / empties
  const d = buildResult({});
  assert(d.schemaVersion === 1, 'empty: schemaVersion 1');
  assert(d.queueRowId === null && d.exitCode === null && d.signal === null, 'empty: null scalars');
  assert(Array.isArray(d.commits) && d.commits.length === 0, 'empty: commits []');
  assert(d.expectsCommit === false, 'empty: expectsCommit false');
  assert(d.needsInput.pending === false && d.needsInput.question === null, 'empty: needsInput default');
  assert(d.agentSummary === null, 'empty: agentSummary null');
  assert(typeof d.timestamp === 'string' && d.timestamp.length > 0, 'empty: timestamp auto-generated');

  // JSON-serializable, round-trips cleanly
  let roundTrips = false;
  try { JSON.parse(JSON.stringify(r)); roundTrips = true; } catch { /* noop */ }
  assert(roundTrips, 'result object is JSON-serializable');
}

// ── 2. writeResultFileAtomic ─────────────────────────────────────────────────
console.log('writeResultFileAtomic():');
{
  const base = mkdtempSync(join(tmpdir(), 'orbit-runresult-'));
  try {
    const obj = buildResult({ queueRowId: 99, exitCode: 0, headBefore: 'x', headAfter: 'y' });
    const finalPath = writeResultFileAtomic(99, obj, base);

    const runsDir = join(base, '.orbit', 'runs');
    const entries = readdirSync(runsDir);
    assert(entries.includes('99.result.json'), 'final result file exists');
    assert(!entries.some((e) => e.endsWith('.tmp')), 'no temp file left behind');
    assert(entries.length === 1, 'only the final file present in runs dir');

    const parsed = JSON.parse(readFileSync(finalPath, 'utf8'));
    assert(parsed.schemaVersion === 1 && parsed.queueRowId === 99, 'written file is complete + parseable');

    // duplicate same row id -> preserve first file, still no temp, still single file
    writeResultFileAtomic(99, buildResult({ queueRowId: 99, exitCode: 1 }), base);
    const entries2 = readdirSync(runsDir);
    const parsed2 = JSON.parse(readFileSync(finalPath, 'utf8'));
    assert(!entries2.some((e) => e.endsWith('.tmp')), 'duplicate write leaves no temp file');
    assert(entries2.filter((e) => e === '99.result.json').length === 1, 'duplicate write keeps a single final file');
    assert(parsed2.exitCode === 0, 'duplicate write preserves existing authoritative file');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

if (failures > 0) {
  console.error(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log('\nAll run-result checks passed.');
