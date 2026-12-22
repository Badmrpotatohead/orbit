// `report_status` records what the AGENT said. Chris's decision, 2026-08-29,
// taken on the round-7 evidence below.
//
// q11210 (canary-c, round 7) wrote `STATUS: Shipped` into its log twice. Its
// queue row reads `report_status = 'Partial'`. The agent's own word was
// overwritten by the grader's verdict, in the same atomic UPDATE that wrote the
// verdict, deliberately — `applyCanonicalVerdict` derived report_status from
// CANONICAL_VERDICT_FIELDS[verdict] and REJECTED any value that disagreed. The
// field carried zero independent information: it was the verdict spelled
// differently.
//
// The cost is that when the grader is wrong, the evidence that would prove it
// wrong is destroyed by the same write. That is exactly why the round-7 handoff
// could not read its own round: it looked at `report_status` for the agent's
// claim and found the grader's conclusion staring back.
//
// Constitution §1.4 — "the agent that did the work decides whether it worked" —
// and 1.3(4) both require the agent's report to survive contact with a verdict
// that contradicts it. So:
//
//   report_status is written ONCE, from the agent's report, and no grader ever
//   rewrites it. Rows that never produced a report keep the derived value, so
//   nothing that reads the field for display changes for them.
//
// A verdict disagreeing with the report is now MEANINGFUL, not corruption. That
// inverts one existing contract on purpose: verdict-heal treated
// status-vs-report_status disagreement as a split to be healed, which under
// these semantics would re-decide every honestly demoted row from git. See the
// matching change in tests/verdict-heal-6137.test.mjs.
//
// RED at HEAD, GREEN after.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getDatabase } from '../src/db-driver.js';

import { collectVerdictHealCandidates } from '../src/verdict-heal.js';

const execFileAsync = promisify(execFile);
const SCRATCH_ROOT = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(SCRATCH_ROOT, { recursive: true });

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
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

function configDirFixture(name) {
  const dir = mkdtempSync(join(SCRATCH_ROOT, `${name}-`));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ projects: {} }));
  return dir;
}

/**
 * Drives one row all the way through the real queue module: insert, ingest the
 * agent's report, then have a grader settle a verdict over the top.
 */
const SETTLE_SCRIPT = (reportStatus, verdict) => `
  const db = queue.getDb();
  db.prepare("INSERT INTO prompts (id, project, content, status) VALUES (770, 'canary-c', '[Canary C] Prompt #71', 'running')").run();
  ${reportStatus ? `
  queue.setPtyReportSignal(770, {
    status: ${JSON.stringify(reportStatus)},
    summary: 'Added the isUpperCase validator and its required positive and negative tests.',
    commitHash: '967e4e1d51ccb126e693305b0ca4824be77a2a2f',
    broadcast: false,
  });` : ''}
  // A live automatic settlement refuses to write until the row carries a
  // readable push result, exactly as the round-7 sweep rows did.
  db.prepare("UPDATE prompts SET push_result = ? WHERE id = 770").run(JSON.stringify({ ok: true, pushed: true }));
  const written = queue.setVerdict(770, ${JSON.stringify(verdict)}, {
    source: 'integration_evidence',
    evidence: { writer: 'stalled-sweep-integration-settler' },
    terminalReason: { state: 'NEEDS_RECOVERY', headline: 'Needs recovery - run/q11210 failed no-self-reversion against refs/heads/master' },
  });
  const row = db.prepare('SELECT status, verdict, report_status, report_summary FROM prompts WHERE id = 770').get();
  const integrity = queue.checkVerdictHistoryIntegrity(770, { logDivergence: false });
  console.log(JSON.stringify({ row, integrityOk: integrity.ok, written: { rejected: written?.rejected ?? null, dropped: written?.dropped ?? null, reason: written?.reason ?? null } }));
`;

test('a grader demoting a row does not overwrite what the agent reported', async () => {
  const dir = configDirFixture('report-status-agents-word');
  try {
    const out = await runQueueScript(dir, SETTLE_SCRIPT('Shipped', 'partial'));
    assert.equal(
      out.row.report_status,
      'Shipped',
      'the agent wrote STATUS: Shipped; a grader must never rewrite its report',
    );
    assert.equal(out.row.verdict, 'partial', `the verdict itself is unchanged by this — the grader still grades ${JSON.stringify(out.written)}`);
    assert.equal(out.row.status, 'partial');
    assert.match(out.row.report_summary || '', /isUpperCase/, "the agent's summary survives alongside its status");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a row that never reported still receives the derived report status', async () => {
  const dir = configDirFixture('report-status-no-report');
  try {
    const out = await runQueueScript(dir, SETTLE_SCRIPT(null, 'partial'));
    assert.equal(
      out.row.report_status,
      'Partial',
      'with no agent word to preserve, the derived value still fills the field',
    );
    assert.equal(out.row.verdict, 'partial');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('verdict history integrity does not read a preserved agent report as divergence', async () => {
  const dir = configDirFixture('report-status-integrity');
  try {
    const out = await runQueueScript(dir, SETTLE_SCRIPT('Shipped', 'partial'));
    assert.equal(
      out.integrityOk,
      true,
      'a row whose agent disagreed with its verdict is honest, not corrupt',
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an agent report that disagrees with its verdict is not a heal candidate', () => {
  const db = getDatabase(':memory:');
  try {
    db.exec(`
      CREATE TABLE prompts (
        id INTEGER PRIMARY KEY, project TEXT NOT NULL, prompt_number TEXT,
        status TEXT, report_status TEXT, terminal_reason TEXT,
        commit_verified_hash TEXT, reported_commit_hash TEXT, push_confirmed_at TEXT,
        error TEXT, stderr TEXT, verdict TEXT
      )
    `);
    // The exact round-7 q11210 shape: the agent reported Shipped, the
    // post-publish gates demoted it to partial. Nothing here is corrupt.
    db.prepare(`INSERT INTO prompts (id, project, prompt_number, status, report_status, verdict)
      VALUES (1, 'canary-c', '11210', 'partial', 'Shipped', 'partial')`).run();

    assert.deepEqual(
      collectVerdictHealCandidates(db).map(row => row.id),
      [],
      'healing this would re-decide every honestly demoted row from git',
    );
  } finally { db.close(); }
});

test('a report_status that is not a recognizable status is STILL a heal candidate', () => {
  const db = getDatabase(':memory:');
  try {
    db.exec(`
      CREATE TABLE prompts (
        id INTEGER PRIMARY KEY, project TEXT NOT NULL, prompt_number TEXT,
        status TEXT, report_status TEXT, terminal_reason TEXT,
        commit_verified_hash TEXT, reported_commit_hash TEXT, push_confirmed_at TEXT,
        error TEXT, stderr TEXT, verdict TEXT
      )
    `);
    db.prepare(`INSERT INTO prompts (id, project, prompt_number, status, report_status, verdict)
      VALUES (2, 'orbit', '6124', 'partial', '<<garbled blob>>', 'partial')`).run();

    const candidates = collectVerdictHealCandidates(db);
    assert.equal(candidates.length, 1, 'unparseable stored data is still genuine corruption');
    assert.equal(candidates[0].id, 2);
    assert.equal(candidates[0].blob, true);
  } finally { db.close(); }
});
