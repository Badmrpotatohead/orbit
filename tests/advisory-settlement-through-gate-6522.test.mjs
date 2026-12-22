// ============================================================================
// Orbit — the advisory settlement sweep publishes through the verdict gate
// (board #23, the last serious around-the-gate writer)
// ----------------------------------------------------------------------------
// DECISION (Chris, 2026-08-20): move the sweep to a pass that can call
// applyCanonicalVerdict, rather than letting it keep its own SQL.
//
// The sweep upgrades partial/partial rows to shipped once the recorded commit is
// demonstrably an ancestor of the project's canonical ref. Its EVIDENCE was
// always sound; its AUTHORITY was absent. It wrote status and verdict with a raw
// db handle, leaving verdict_source, verdict_rank, verdict_write_seq and
// verdict_written_at null and appending no verdict-history row — so a row could
// read 'shipped' with nothing recording who decided that or how strong the claim
// was. It also had no precedence: a verdict a human had deliberately set to
// partial was upgraded to shipped by a background sweep, which the gate's
// precedence ladder exists precisely to prevent.
//
// Both are pinned here against a REAL queue database, so the assertions are
// about the persisted row rather than about which function was called.
//
// Run with:
//   node scripts/run-electron-node-test.mjs tests/advisory-settlement-through-gate-6522.test.mjs
// ============================================================================

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const electronDist = join(process.cwd(), 'node_modules', 'electron', 'dist');
const electronNode = existsSync(join(electronDist, 'electron.exe'))
  ? join(electronDist, 'electron.exe')
  : join(electronDist, 'Electron.app', 'Contents', 'MacOS', 'Electron');
const queueUrl = new URL('../src/queue.js', import.meta.url).href;
const maintenanceUrl = new URL('../src/queue-db-maintenance.js', import.meta.url).href;

async function runQueueFixture(script) {
  const configDir = join(process.cwd(), '.orbit', 'tmp', `advisory-gate-6522-${process.pid}-${Date.now()}`);
  await mkdir(configDir, { recursive: true });
  try {
    const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', `
      process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
      const queue = await import(${JSON.stringify(queueUrl)});
      const maintenance = await import(${JSON.stringify(maintenanceUrl)});
      await queue.initQueue();
      ${script}
    `], { cwd: process.cwd(), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, maxBuffer: 4 * 1024 * 1024 });
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
}

const COLUMNS = 'status, verdict, report_status, verdict_source, verdict_rank, verdict_write_seq, verdict_written_at';

test('advisory settlement publishes shipped with real authority and respects precedence', async () => {
  const result = await runQueueFixture(`
    const db = queue.getDb();
    const HASH = 'd'.repeat(40);

    // (1) An agent-reported partial. The sweep's git evidence outranks an agent
    //     report, so this row is genuinely eligible for the upgrade. started_at is
    //     set because the gate refuses to publish 'shipped' for a row with no
    //     evidence it ever ran (completed_requires_started_run_evidence) — every
    //     real advisory candidate is a run that happened.
    const reported = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, verdict, report_status, verdict_source, commit_verified_hash, terminal_reason, started_at) VALUES ('orbit', 'reported partial', 'partial', '6522-reported', 'partial', 'Partial', 'completion_log', ?, ?, CURRENT_TIMESTAMP)")
      .run(HASH, JSON.stringify({
        state: 'VERIFICATION_UNREPORTED',
        evidence: { verificationState: 'verification_unreported', verificationChecklist: [{ item: 'fixture', status: 'unreported', answered: false }] },
      })).lastInsertRowid;

    // (2) A partial a HUMAN set. A background sweep must never overrule it.
    const manual = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, verdict, report_status, verdict_source, verdict_rank, commit_verified_hash, terminal_reason, started_at) VALUES ('orbit', 'manual partial', 'partial', '6522-manual', 'partial', 'Partial', 'manual', 50, ?, ?, CURRENT_TIMESTAMP)")
      .run(HASH, JSON.stringify({
        state: 'VERIFICATION_UNREPORTED',
        evidence: { verificationState: 'verification_unreported', verificationChecklist: [{ item: 'fixture', status: 'unreported', answered: false }] },
      })).lastInsertRowid;

    const runGit = async (_root, args) => (args[0] === 'merge-base'
      ? { status: 0, stdout: '' }
      : { status: 0, stdout: HASH });

    // The publisher the server wires in. Absent at the pre-fix revision, in which
    // case the sweep falls back to its own SQL — which is exactly what this test
    // is here to refuse.
    const publishSettlement = queue.publishAdvisoryVerificationSettlement ?? null;
    const swept = await maintenance.settleAdvisoryVerificationRowsAsync(db, {
      projects: { orbit: { path: '/fixture' } },
      runGit,
      publishSettlement,
    });

    const afterReported = db.prepare('SELECT ${COLUMNS} FROM prompts WHERE id = ?').get(reported);
    const afterManual = db.prepare('SELECT ${COLUMNS} FROM prompts WHERE id = ?').get(manual);
    process.stdout.write(JSON.stringify({
      swept,
      afterReported, reportedHistory: queue.getVerdictHistoryForRow(reported),
      afterManual, manualHistory: queue.getVerdictHistoryForRow(manual),
    }));
  `);

  // ── (1) the eligible row is shipped, and the row itself records the authority
  assert.equal(result.afterReported.status, 'completed');
  assert.equal(result.afterReported.verdict, 'shipped');
  // 2026-08-29 (Chris): report_status is the AGENT's word and no grader
  // rewrites it. The fixture row reported Partial, so it still reads Partial
  // after this write -- the verdict, status, source and rank above are what
  // this test is actually about, and they still move.
  assert.equal(result.afterReported.report_status, 'Partial');
  assert.ok(
    result.afterReported.verdict_source,
    'a shipped row must record WHO decided it; the raw sweep left verdict_source null',
  );
  assert.ok(
    Number(result.afterReported.verdict_rank) > 0,
    `a shipped row must record how strong the claim is; got rank ${result.afterReported.verdict_rank}`,
  );
  assert.ok(
    Number(result.afterReported.verdict_write_seq) >= 1,
    `verdict_write_seq must be stamped by the gate; got ${result.afterReported.verdict_write_seq}`,
  );
  assert.ok(result.afterReported.verdict_written_at, 'verdict_written_at must be stamped by the gate');
  assert.ok(
    result.reportedHistory.some(entry => entry.newVerdict === 'shipped'),
    `the upgrade must leave a verdict-history transition: ${JSON.stringify(result.reportedHistory)}`,
  );

  // ── (2) a deliberate human verdict outranks the sweep and survives it
  assert.equal(
    result.afterManual.verdict, 'partial',
    'a background sweep must not overrule a verdict a human set; the gate\'s precedence '
    + 'ladder exists for exactly this, and the raw sweep had no precedence at all',
  );
  assert.equal(result.afterManual.status, 'partial');
  assert.equal(result.afterManual.verdict_source, 'manual');

  // ── and the sweep reports what it actually did
  assert.equal(result.swept.candidates, 2);
  assert.equal(
    result.swept.settled, 1,
    `only the eligible row settles: ${JSON.stringify(result.swept)}`,
  );
});

test('the server wires the gate publisher into the deferred advisory sweep', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const maintenance = readFileSync(new URL('../src/queue-db-maintenance.js', import.meta.url), 'utf8');

  // The deferral itself is #6260's contract and must survive: advisory Git stays
  // off the startup path and waits for dashboard readiness.
  assert.match(server, /deferAdvisoryVerificationSettlementUntil:\s*_dashboardReadyPromise/);
  assert.match(
    server, /publishAdvisorySettlement/,
    'the server must hand the sweep a gate publisher; without it the sweep cannot settle at all',
  );

  // The module must hold no terminal SQL of its own any more.
  const sweepStart = maintenance.indexOf('export async function settleAdvisoryVerificationRowsAsync');
  assert.ok(sweepStart > 0);
  assert.doesNotMatch(
    maintenance.slice(maintenance.indexOf('export function settleAdvisoryVerificationRows')),
    /UPDATE prompts[\s\S]{0,400}?verdict\s*=\s*'shipped'/,
    'the advisory sweep must not publish a verdict with its own SQL',
  );
});
