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
const reported = '32586082eb16a32652254022f25f16e00c792449';
const landed = '42586082eb16a32652254022f25f16e00c792449';

async function runQueueFixture(script) {
  const configDir = join(process.cwd(), '.orbit', 'tmp', `one-verdict-writer-${process.pid}-${Date.now()}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await execFileAsync(electronNode, ['--input-type=module', '--eval', `
      process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
      const queue = await import(${JSON.stringify(queueUrl)});
      await queue.initQueue();
      ${script}
    `], { cwd: process.cwd(), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, maxBuffer: 4 * 1024 * 1024 });
    const stdout = typeof result === 'string' ? result : result.stdout;
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
}

test('one verdict function applies every report and publication rule without consulting exit code', async () => {
  const actual = await runQueueFixture(`
    const published = { published: 'yes' };
    const absent = { published: 'no' };
    const row = (reportStatus, commitless = false) => ({
      report_status: reportStatus,
      expected_outcome: commitless ? 'none' : 'commit',
      metadata: commitless ? JSON.stringify({ expectedOutcomeSource: 'explicit' }) : null,
    });
    const grade = (reportStatus, facts, evidence = {}, commitless = false) =>
      queue.completionVerdictFromFacts(row(reportStatus, commitless), facts, evidence);
    process.stdout.write(JSON.stringify({
      shipped: grade('Shipped', published),
      partial: grade('Partial', published),
      failed: grade('Failed', published),
      noReportPublished: grade(null, published),
      noPublication: grade('Shipped', absent),
      commitlessPartial: grade('Partial', absent, {}, true),
      commitlessNoReport: grade(null, absent, {}, true),
      inferredCommitless: queue.completionVerdictFromFacts({
        report_status: 'Shipped', expected_outcome: 'none', metadata: '{}',
      }, absent, {}),
      monitorKill: grade('Shipped', published, { killedByLiveMonitor: true }),
      operatorCancel: queue.completionVerdictFromFacts({
        ...row('Shipped'), cancelled_by_user: 1,
      }, published, {}),
    }));
  `);
  assert.deepEqual(actual, {
    shipped: 'shipped', partial: 'partial', failed: 'failed',
    noReportPublished: 'shipped', noPublication: 'failed',
    commitlessPartial: 'partial', commitlessNoReport: 'shipped',
    inferredCommitless: 'failed', monitorKill: 'failed', operatorCancel: 'failed',
  });
});

test('reported X then landed X+1 stays Partial and nonzero exit after Shipped stays Shipped', async () => {
  const actual = await runQueueFixture(`
    const db = queue.getDb();
    const insert = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, report_status, report_seen_at, reported_commit_hash, commit_verified_hash, started_at) VALUES ('orbit', ?, 'running', ?, ?, CURRENT_TIMESTAMP, ?, ?, CURRENT_TIMESTAMP)");
    const cases = [
      { name: 'later-commit', report: 'Partial', reported: ${JSON.stringify(reported)}, landed: ${JSON.stringify(landed)}, exitCode: 0 },
      { name: 'post-report-exit', report: 'Shipped', reported: ${JSON.stringify(reported)}, landed: ${JSON.stringify(reported)}, exitCode: -1073741510 },
      { name: 'monitor-kill', report: 'Shipped', reported: ${JSON.stringify(reported)}, landed: ${JSON.stringify(reported)}, exitCode: 143, killedByLiveMonitor: true },
    ];
    const result = cases.map(item => {
      const id = insert.run(item.name, item.name, item.report, item.reported, item.reported).lastInsertRowid;
      const settled = queue.beginCompletionFinalization(id, {
        processEnded: true,
        attributedCommit: item.landed,
        observedVerdict: 'shipped',
        runTruth: { integrated: 'yes', provenance: { commit: item.landed, source: 'fixture' } },
        completionEvidence: { publicationConfirmed: true, publishedCommit: item.landed, killedByLiveMonitor: item.killedByLiveMonitor === true },
        postReportExit: { code: item.exitCode, signal: null },
        error: item.exitCode ? 'Process exited with nonzero code' : null,
      });
      const row = db.prepare('SELECT status, verdict, error, terminal_reason FROM prompts WHERE id = ?').get(id);
      return { name: item.name, rejected: settled.rejected, ...row };
    });
    process.stdout.write(JSON.stringify(result));
  `);
  assert.equal(actual[0].rejected, false, JSON.stringify(actual[0]));
  assert.equal(actual[0].status, 'partial');
  assert.equal(actual[0].verdict, 'partial');
  assert.equal(JSON.parse(actual[0].terminal_reason).state, 'PARTIAL');
  assert.equal(actual[1].rejected, false, JSON.stringify(actual[1]));
  assert.equal(actual[1].status, 'completed');
  assert.equal(actual[1].verdict, 'shipped');
  assert.equal(actual[1].error, null);
  assert.equal(JSON.parse(actual[1].terminal_reason).evidence.postReportExit.code, -1073741510);
  assert.equal(actual[2].status, 'failed');
  assert.equal(actual[2].verdict, 'failed');
  assert.equal(JSON.parse(actual[2].terminal_reason).state, 'FAILED');
});

test('a historical failed row is corrected through the canonical completion function', async () => {
  const actual = await runQueueFixture(`
    const db = queue.getDb();
    const id = db.prepare("INSERT INTO prompts (project, content, status, verdict, verdict_source, prompt_number, report_status, report_seen_at, reported_commit_hash, commit_verified_hash, integrated_commit_hash, terminal_reason, started_at) VALUES ('orbit', 'historical failed partial', 'failed', 'failed', 'inferred', '7826-history', 'Partial', CURRENT_TIMESTAMP, ?, ?, ?, ?, CURRENT_TIMESTAMP)")
      .run(${JSON.stringify(reported)}, ${JSON.stringify(landed)}, ${JSON.stringify(landed)}, JSON.stringify({ state: 'FAILED', evidence: { source: 'process-exit-attribution', completionFacts: { processEnded: true, committed: true, integrated: 'yes', published: 'yes', verification: 'unverified' } } })).lastInsertRowid;
    const settled = queue.beginCompletionFinalization(id, {
      processEnded: true,
      attributedCommit: ${JSON.stringify(landed)},
      observedVerdict: 'partial',
      source: 'git_commit',
      correctionReason: 'remote_reverification',
      completionEvidence: { publicationConfirmed: true, publishedCommit: ${JSON.stringify(landed)}, remoteReverification: true },
      runTruth: { integrated: 'yes', provenance: { commit: ${JSON.stringify(landed)}, source: 'fixture' } },
      error: null,
    });
    process.stdout.write(JSON.stringify({ rejected: settled.rejected, reason: settled.reason, status: settled.row?.status, verdict: settled.row?.verdict, terminalReason: JSON.parse(settled.row?.terminal_reason || '{}') }));
  `);
  assert.equal(actual.rejected, false, JSON.stringify(actual));
  assert.equal(actual.status, 'partial', JSON.stringify(actual));
  assert.equal(actual.verdict, 'partial');
  assert.equal(actual.terminalReason.state, 'PARTIAL');
});

test('process exit only forwards facts to the completion authority', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const attribution = readFileSync(new URL('../src/exit-attribution.js', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /gradeFromDurableReport|_durableReportGrade|_declaredCommitlessSuccess|_terminalSuccess/);
  assert.doesNotMatch(attribution, /gradeFromDurableReport|sameAttributableCommit/);
  assert.match(server, /\[completion-settlement\].*single-path verdict=/);
});
