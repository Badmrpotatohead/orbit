// Run: node --test --test-force-exit tests/commitless-contract-settles-completed-queue.test.mjs
//
// The companion to tests/commitless-contract-grades-completed.test.mjs. That
// suite pins the GRADE; this one drives a real queue row through the real
// applyCanonicalVerdict and pins that the grade actually survives to the DB.
//
// It has to, because a satisfied commitless contract used to be refused THREE
// separate times after the grade was decided, and each refusal produced a
// different wrong answer:
//
//   1. run-truth `integrated: 'no'` (recorded as reason 'no-work-product',
//      which is precisely what a commitless contract produces) rewrote shipped
//      to FAILED with state WORK_NOT_INTEGRATED;
//   2. running + automatic writer + shipped + no attributable commit rewrote
//      shipped to FAILED with state ATTRIBUTION_NONE;
//   3. canWriteCompletedStatus refused the write outright with
//      'completed_requires_started_run_evidence'.
//
// So fixing only the grade would have moved these rows from amber to RED. The
// controls below are the point of the file: a commit contract must still hit
// every one of those gates, and an agent that reported Partial must keep it.
//
// Live shapes are copied from ~/.orbit/queue.db rows q10964/q10965 (2026-08-25).

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function runQueueScript(configDir, source) {
  const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    ${source}
  `;
  const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
    cwd: process.cwd(),
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

// q10964's exact derived run truth. `integrated: 'no'` is not a problem here --
// there is no work product to integrate, and run-truth says so in the reason.
const NO_WORK_PRODUCT_TRUTH = {
  queueRowId: null,
  project: 'orbit',
  integrated: 'no',
  provenance: {
    source: 'derived_git_observation',
    commit: null,
    ref: null,
    check: 'git-candidate-discovery',
    reason: 'no-work-product',
    attribution: 'git-verified-absence',
    baselineCommit: null,
    novelty: null,
    candidateRefs: [],
  },
};

// One script settles four rows so the whole matrix shares a single electron
// spawn: the live shape plus the three controls that must NOT change.
const SETTLE_MATRIX = `
  const db = queue.getDb();
  const truth = ${JSON.stringify(NO_WORK_PRODUCT_TRUTH)};
  const explicitNone = JSON.stringify({ expectedOutcomeSource: 'explicit' });
  const inferredNone = JSON.stringify({ expectedOutcomeSource: 'inferred' });

  const insert = (expectedOutcome, metadata) => Number(db.prepare(
    "INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome, metadata)"
    + " VALUES ('orbit', 'commitless contract fixture', 'running', ?, CURRENT_TIMESTAMP, ?, ?)"
  ).run(String(Math.floor(Math.random() * 1e6)), expectedOutcome, metadata).lastInsertRowid);

  const settle = (id, observedVerdict) => {
    const written = queue.beginCompletionFinalization(id, {
      processEnded: true,
      observedVerdict,
      runTruth: { ...truth, queueRowId: id },
    });
    const row = db.prepare('SELECT status, verdict, report_status, terminal_reason FROM prompts WHERE id = ?').get(id);
    return { reason: written?.reason || null, rejected: written?.rejected === true, row };
  };

  const out = {
    declaredNone: settle(insert('none', explicitNone), 'shipped'),
    agentSaidPartial: settle(insert('none', explicitNone), 'partial'),
    inferredNone: settle(insert('none', inferredNone), 'shipped'),
    commitExpected: settle(insert('commit', explicitNone), 'shipped'),
  };
  process.stdout.write(JSON.stringify(out));
`;

function terminalState(row) {
  try { return JSON.parse(row.terminal_reason)?.state || null; } catch { return null; }
}

test('a satisfied commitless contract settles completed/shipped through every gate', async (t) => {
  const configDir = join(process.cwd(), '.tmp', `commitless-settle-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  let result;
  try {
    result = await runQueueScript(configDir, SETTLE_MATRIX);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }

  await t.test('the live q10964 shape lands green, not amber and not red', () => {
    const { row } = result.declaredNone;
    assert.equal(row.verdict, 'shipped');
    assert.equal(row.status, 'completed');
    assert.equal(row.report_status, 'Shipped');
    assert.notEqual(terminalState(row), 'WORK_NOT_INTEGRATED', 'gate 1 must not fire on no-work-product');
    assert.notEqual(terminalState(row), 'ATTRIBUTION_NONE', 'gate 2 must not fire on a commitless contract');
    assert.notEqual(
      result.declaredNone.reason, 'completed_requires_started_run_evidence',
      'gate 3 must accept a commitless settlement',
    );
    assert.equal(result.declaredNone.rejected, false);
  });

  await t.test('the headline and the verdict finally agree', () => {
    // The defect was legible in one row: state PARTIAL under a headline reading
    // "No commit was required by this prompt's contract".
    const reason = JSON.parse(result.declaredNone.row.terminal_reason);
    assert.equal(reason.state, 'SHIPPED');
    assert.match(reason.headline, /No commit was required/);
    assert.equal(reason.evidence.noCommitRequired, true);
    assert.equal(reason.evidence.commit, null);
  });

  await t.test("an agent that reported Partial about its own work keeps Partial", () => {
    const { row } = result.agentSaidPartial;
    assert.equal(row.verdict, 'partial');
    assert.notEqual(row.status, 'completed');
  });

  await t.test('an INFERRED commitless label earns no exemption', () => {
    // Only a human-written declaration excuses a missing commit; an inferred
    // one would let any un-annotated prompt grade itself green.
    const { row } = result.inferredNone;
    assert.notEqual(row.verdict, 'shipped');
    assert.notEqual(row.status, 'completed');
  });

  await t.test('a commit contract with no commit still fails, exactly as before', () => {
    const { row } = result.commitExpected;
    assert.equal(row.verdict, 'failed');
    assert.notEqual(row.status, 'completed');
  });
});
