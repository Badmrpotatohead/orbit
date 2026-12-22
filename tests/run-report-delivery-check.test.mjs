// A report the server will refuse must fail in the agent's own terminal.
//
// 2026-09-12: Codex runs #855 (q12055) and #7415 (q12050) wrote `STATUS: complete`.
// scripts/deliver-report.mjs published the file and exited 0, so each agent
// believed it had delivered. The server intake then rejected the report as
// `malformed-status` in Orbit's log, which the agent never sees. Accepted reports
// end the agent's turn; a rejected one ends nothing, so both runs sat at an idle
// prompt, pinned `running` by the liveness check, for ~1h50m.
//
// The helper now applies the server's own status rule before publishing and exits
// 1 with one line the agent can act on. It must never be stricter than the server:
// anything the server accepts, the helper publishes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { prepareRunReport, closeRunReports, runReportContract } from '../src/run-report-runtime.js';
import { buildFinishMessageText } from '../src/run-finish-escalation.js';
import { deliverRunReport } from '../src/run-report-delivery.js';
import { checkRunReportForDelivery, CANONICAL_REPORT_STATUS_RE, MAX_RUN_REPORT_BYTES } from '../src/run-report-file.js';

const root = resolve(import.meta.dirname, '..');
const helperPath = resolve(root, 'scripts/deliver-report.mjs');

function report(status, { label = 'STATUS' } = {}) {
  return [
    '<completion_report>',
    `${label}: ${status}`,
    'SUMMARY: Corrected the fal.ai Veo 3.1 standard route.',
    'FILES:',
    '- shared/model-registry.js',
    'COMMIT: 54fa86dd0f19f6029f9ac90b74e8006657813ead',
    'NOTES:',
    '- none',
    'VERIFICATION:',
    '- PASS | focused tests | passed',
    '</completion_report>',
    'VISUAL_CHECK: skipped',
    'VISUAL_ARTIFACTS:',
    '- none',
  ].join('\n');
}

function fixture(t) {
  fs.mkdirSync(resolve(root, '.orbit/tmp'), { recursive: true });
  const dir = fs.mkdtempSync(resolve(root, '.orbit/tmp/report-check-'));
  t.after(() => { closeRunReports(); fs.rmSync(dir, { recursive: true, force: true }); });
  const identity = prepareRunReport({ root: dir, queueRowId: 12055, launchAttemptId: 'attempt-855', project: 'imagestudio', runToken: 'token-855' });
  const row = { id: 12055, status: 'running', project: 'imagestudio', launch_attempt_id: identity.launchAttemptId, metadata: { reportDelivery: identity } };
  return { identity, row, getRow: (id) => (Number(id) === row.id ? row : null) };
}

function runHelper(identity, text, { args = null, writeDraft = true } = {}) {
  const draft = join(identity.directory, 'report-draft.md');
  if (writeDraft) fs.writeFileSync(draft, text);
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete env.FORCE_COLOR;
  delete env.NO_COLOR;
  try {
    const output = execFileSync(process.execPath, [helperPath, ...(args || [identity.path, '--from', draft])], { encoding: 'utf8', windowsHide: true, env });
    return { status: 0, stdout: output, stderr: '', published: fs.existsSync(identity.path) };
  } catch (error) {
    return { status: error.status, stdout: String(error.stdout || ''), stderr: String(error.stderr || ''), published: fs.existsSync(identity.path) };
  }
}

test('the helper prints its delivery confirmation exactly once after publishing', (t) => {
  const f = fixture(t);
  const result = runHelper(f.identity, report('Shipped'));
  assert.equal(result.status, 0);
  assert.equal(result.published, true);
  assert.equal(result.stdout.trim(), `ORBIT REPORT DELIVERED q${f.identity.queueRowId} attempt ${f.identity.launchAttemptId}`);
});

test('empty, oversized, check-failed, and bad-usage refusals never print delivery confirmation', (t) => {
  const empty = fixture(t);
  const emptyResult = runHelper(empty.identity, '');
  assert.equal(emptyResult.status, 1);
  assert.equal(emptyResult.stdout, '');
  assert.equal(emptyResult.published, false);

  const oversized = fixture(t);
  const oversizedResult = runHelper(oversized.identity, 'x'.repeat(MAX_RUN_REPORT_BYTES + 1));
  assert.equal(oversizedResult.status, 1);
  assert.equal(oversizedResult.stdout, '');
  assert.equal(oversizedResult.published, false);

  const checkFailure = fixture(t);
  const checkFailureResult = runHelper(checkFailure.identity, 'not a completion report');
  assert.equal(checkFailureResult.status, 1);
  assert.equal(checkFailureResult.stdout, '');
  assert.equal(checkFailureResult.published, false);

  const badUsage = fixture(t);
  const badUsageResult = runHelper(badUsage.identity, '', { args: [] });
  assert.equal(badUsageResult.status, 1);
  assert.equal(badUsageResult.stdout, '');
  assert.match(badUsageResult.stderr, /Usage:/);
  assert.equal(badUsageResult.published, false);
});

test('the #855 report (STATUS: complete) fails in the agent terminal and is not published', (t) => {
  const f = fixture(t);
  const result = runHelper(f.identity, report('complete'));
  assert.equal(result.status, 1, 'the delivery command must fail so the agent sees it');
  assert.equal(result.published, false, 'a report the server would reject must not be published');
  const lines = result.stderr.trim().split(/\r?\n/);
  assert.equal(lines.length, 1, 'one actionable line');
  assert.match(lines[0], /STATUS must be Shipped, Partial or Failed/);
  assert.match(lines[0], /complete/, 'the message names what the agent actually wrote');
  assert.match(lines[0], /run (this|the) command again/i, 'the message says how to recover');
});

test('the unfilled template placeholder and a draft with no report block are refused the same way', (t) => {
  const placeholder = runHelper(fixture(t).identity, report('<Shipped, Partial, or Failed>'));
  assert.equal(placeholder.status, 1);
  assert.equal(placeholder.published, false);
  assert.match(placeholder.stderr, /STATUS must be Shipped, Partial or Failed/);

  const noBlock = runHelper(fixture(t).identity, 'All done. Commit 54fa86dd is pushed.');
  assert.equal(noBlock.status, 1);
  assert.equal(noBlock.published, false);
  assert.match(noBlock.stderr, /no <completion_report> block/i);
});

test('a completion report with no STATUS line fails in the agent terminal and is not published', (t) => {
  const f = fixture(t);
  const result = runHelper(f.identity, report('Shipped').replace('STATUS: Shipped\n', ''));
  assert.equal(result.status, 1, 'the delivery command must fail so the agent sees it');
  assert.equal(result.published, false, 'a report without status must not be published');
  assert.match(result.stderr, /the report has no STATUS line/i);
  assert.match(result.stderr, /STATUS: Shipped.*STATUS: Partial.*STATUS: Failed/s);
  assert.match(result.stderr, /run (this|the) command again/i);
});

test('the helper is never stricter than the server: every report the server accepts is published', (t) => {
  const variants = [
    report('Shipped'),
    report('shipped'),
    report('Partial'),
    report('Failed'),
    report('✅ Shipped'),
    report('Shipped (commit landed on origin/main)'),
    report('**Shipped**'),
    report('Shipped', { label: 'Status' }),
    report('Shipped', { label: 'State' }),
    report('Partial', { label: 'STATU' }),
    report('Shipped[92C'),
    report('   Shipped   '),
    report('\nShipped'),
  ];
  for (const text of variants) {
    const f = fixture(t);
    const server = deliverRunReport({ ...f.identity, source: 'mcp', text }, { getRow: f.getRow });
    const helper = checkRunReportForDelivery(text);
    if (server.accepted) {
      assert.equal(helper.ok, true, `server accepts but helper refuses: ${text.split('\n')[1]}`);
      const delivered = runHelper(fixture(t).identity, text);
      assert.equal(delivered.status, 0, `helper exit for ${text.split('\n')[1]}`);
      assert.equal(delivered.published, true);
    }
  }
});

test('the helper validates the final report block rather than accepting an earlier valid status', (t) => {
  const text = `${report('Shipped')}\n${report('complete')}`;
  const f = fixture(t);
  const helper = checkRunReportForDelivery(text);
  assert.equal(helper.ok, false);
  assert.match(helper.message, /STATUS must be Shipped, Partial or Failed/);
  const server = deliverRunReport({ ...f.identity, source: 'mcp', text }, { getRow: f.getRow });
  assert.equal(server.accepted, false);
});

test('every report the helper refuses is one the server also refuses', (t) => {
  const refused = [
    report('complete'),
    report('completed'),
    report('done'),
    report('<Shipped, Partial, or Failed>'),
    report('Success'),
    'No report block here at all.',
  ];
  for (const text of refused) {
    const f = fixture(t);
    assert.equal(checkRunReportForDelivery(text).ok, false, `helper must refuse: ${text.split('\n')[1] || text}`);
    const server = deliverRunReport({ ...f.identity, source: 'mcp', text }, { getRow: f.getRow });
    assert.equal(server.accepted, false, `server must also refuse: ${text.split('\n')[1] || text}`);
  }
});

test('there is one status rule, and the helper only imports files that ship unpacked', () => {
  const ingestion = fs.readFileSync(resolve(root, 'src/completion-report-ingestion.js'), 'utf8');
  assert.doesNotMatch(ingestion, /const CANONICAL_REPORT_STATUS_RE\s*=/, 'ingestion must not keep a second copy of the status rule');
  assert.match(ingestion, /from '\.\/run-report-file\.js'/, 'ingestion reads the status rule from run-report-file.js');
  assert.equal(CANONICAL_REPORT_STATUS_RE.test('Shipped'), true);
  assert.equal(CANONICAL_REPORT_STATUS_RE.test('complete'), false);

  const helper = fs.readFileSync(helperPath, 'utf8');
  const imports = [...helper.matchAll(/from '(\.[^']+)'/g)].map((m) => m[1]);
  const unpacked = JSON.parse(fs.readFileSync(resolve(root, 'package.json'), 'utf8')).build.asarUnpack;
  for (const specifier of imports) {
    const relative = resolve(root, 'scripts', specifier).slice(root.length + 1).split('\\').join('/');
    assert.ok(unpacked.includes(relative), `${relative} is imported by the helper but not in build.asarUnpack`);
  }
  const reportFile = fs.readFileSync(resolve(root, 'src/run-report-file.js'), 'utf8');
  const reportFileImports = [...reportFile.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(reportFileImports.filter((s) => !s.startsWith('node:')), [], 'run-report-file.js stays dependency-free');
});

test('the delivery contract tells the agent to fix and re-run a refused delivery', (t) => {
  const contract = runReportContract(fixture(t).identity);
  assert.match(contract, /not delivered/i);
  assert.match(contract, /run it again|run the command again/i);
  const confirmation = 'The command prints `ORBIT REPORT DELIVERED`; if that line is not in the output, the report was not delivered, so run the deliver command again on its own.';
  assert.equal(contract.split(confirmation).length - 1, 1);
  assert.doesNotMatch(contract, /—/);
  assert.ok(buildFinishMessageText(fixture(t).identity).includes(confirmation));
});
