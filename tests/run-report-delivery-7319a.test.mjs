import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import { prepareRunReport, attachRunReport, closeRunReports, checkRunReportOnExit, runReportContract } from '../src/run-report-runtime.js';
import { deliverRunReport, watchRunReport } from '../src/run-report-delivery.js';
import { parseCompletionReport } from '../src/completion-log.js';
import { publishRunReport, MAX_RUN_REPORT_BYTES } from '../src/run-report-file.js';
import { evaluateToolActivity, evaluateObservedLiveness, createObservedLivenessState, observeLivenessSignal, evaluateHeartbeatLiveness } from '../src/heartbeat-watchdog.js';
import { filterOrbitManagedPaths } from '../src/git-exclude.js';
import { createIncrementalPtyScanner } from '../src/pty-stream-scan-core.js';
import { registerCompletionRecord } from '../src/completion-registration.js';

const report = '<completion_report>\nSTATUS: Shipped\nSUMMARY: Implemented report delivery.\nFILES: src/example.js\nCOMMIT: abcdef123456789\nNOTES: none\nVERIFICATION: none declared\nTOKENS: unknown\n</completion_report>';
const partialVerificationReport = `<completion_report>
STATUS: Shipped
SUMMARY: Accepted a partial verification report.
FILES: src/run-report-delivery.js
COMMIT: abcdef123456789
VERIFICATION:
- PASS | focused delivery test | passed
- NOT-RUN | live visual verification | project setting skipLiveVisualVerification active
</completion_report>
VISUAL_CHECK: skipped
VISUAL_ARTIFACTS:
- none
VISUAL_NOTES:
- route: static review
- viewport: n/a
- state: project setting skipLiveVisualVerification active
- notes: Static checks only.`;
const server = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
function fixture(t) {
  fs.mkdirSync('.orbit/tmp', { recursive: true });
  const root = fs.mkdtempSync(resolve('.orbit/tmp/report-7319a-'));
  t.after(() => { closeRunReports(); fs.rmSync(root, { recursive: true, force: true }); });
  const identity = prepareRunReport({ root, queueRowId: 42, launchAttemptId: 'attempt-one', project: 'orbit', runToken: 'token-one' });
  const row = { id: 42, status: 'running', project: 'orbit', launch_attempt_id: identity.launchAttemptId, metadata: { reportDelivery: identity } };
  return { root, identity, row, getRow: id => Number(id) === row.id ? row : null };
}

test('previous attempt, other row, project, or token cannot deliver to the current attempt', t => {
  const f = fixture(t);
  let accepted = 0;
  for (const mismatch of [{ launchAttemptId: 'previous' }, { queueRowId: 43 }, { project: 'elsewhere' }, { runToken: 'previous' }]) {
    const result = deliverRunReport({ ...f.identity, source: 'mcp', text: report, ...mismatch }, { getRow: f.getRow, onAccepted: () => accepted++ });
    assert.equal(result.accepted, false);
  }
  assert.equal(accepted, 0);
  assert.equal(f.row.status, 'running');
});

test('watch events for temporary or partial files cannot end a turn before atomic publication', t => {
  const f = fixture(t);
  let wake, accepted = 0, closes = 0;
  const watcher = watchRunReport({ ...f, onAccepted: () => accepted++, watch: (_dir, fn) => { wake = fn; return { close: () => closes++ }; } });
  fs.writeFileSync(`${f.identity.path}.tmp`, report);
  wake('rename', `${f.identity.launchAttemptId}.report.md.tmp`);
  assert.equal(accepted, 0);
  fs.rmSync(`${f.identity.path}.tmp`);
  publishRunReport(f.identity.path, report, f.identity);
  wake('rename', `${f.identity.launchAttemptId}.report.md`);
  assert.equal(accepted, 1);
  watcher.check(); watcher.close(); watcher.close();
  assert.equal(closes, 1);
});

test('restart adoption consumes the exact report already on disk without needing a watch event', t => {
  const f = fixture(t);
  publishRunReport(f.identity.path, report, f.identity);
  let accepted = 0;
  const watcher = watchRunReport({ ...f, onAccepted: () => accepted++ });
  assert.equal(accepted, 1);
  assert.equal(watcher.accepted, true);
});

test('report-file helper publishes before verified runner termination observes completion', async t => {
  const f = fixture(t);
  const child = new EventEmitter();
  let exitSequence = 0;
  const entry = { exitCode: null, queueRowId: f.row.id, _child: child };
  child.stdin = { end() { assert.fail('delivered reports close through verified ownership'); } };
  const terminate = async () => {
    assert.equal(fs.existsSync(f.identity.path), true);
    assert.equal(fs.existsSync(`${f.identity.path}.tmp`), false);
    assert.match(fs.readFileSync(f.identity.path, 'utf8'), /Implemented report delivery/);
    exitSequence++;
    return { ok: true };
  };
  attachRunReport({ ...f, entry, child, mergeMetadata: (_id, meta) => Object.assign(f.row.metadata, meta), terminate });
  assert.equal(exitSequence, 0);
  const draft = join(f.identity.directory, 'report-draft.md');
  fs.writeFileSync(draft, report);
  execFileSync(process.execPath, [resolve('scripts/deliver-report.mjs'), f.identity.path, '--from', draft], { windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  child._checkDeliveredRunReport();
  await Promise.resolve();
  assert.equal(exitSequence, 1);
  assert.equal(f.row.status, 'running', 'Git verdict is deferred until real process exit');
  child.emit('exit', 0);
  assert.equal(f.row.metadata.deliveredRunReport.report.commit, 'abcdef123456789');
});

test('empty or missing report files fail without publishing an envelope', t => {
  const f = fixture(t);
  const helperEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete helperEnv.FORCE_COLOR;
  delete helperEnv.NO_COLOR;
  for (const reportPath of [join(f.identity.directory, 'empty.md'), join(f.identity.directory, 'missing.md')]) {
    if (reportPath.endsWith('empty.md')) fs.writeFileSync(reportPath, '');
    assert.throws(() => execFileSync(process.execPath, [resolve('scripts/deliver-report.mjs'), f.identity.path, '--from', reportPath], {
      encoding: 'utf8', windowsHide: true, env: helperEnv,
    }), error => {
      assert.equal(error.status, 1);
      assert.equal(error.stderr.trim().split(/\r?\n/).length, 1);
      return true;
    });
    assert.equal(fs.existsSync(f.identity.path), false);
  }
});

test('report delivery contract uses a draft file and the helper has no stdin intake', t => {
  const f = fixture(t);
  const contract = runReportContract(f.identity);
  assert.match(contract, /report-draft\.md/);
  assert.match(contract, /--from/);
  assert.doesNotMatch(contract, /stdin/);
  const helper = fs.readFileSync(new URL('../scripts/deliver-report.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(helper, /process\.stdin/);
});

test('malformed report existence and oversized delivery have no completion authority', t => {
  const f = fixture(t);
  for (const text of ['hello', report.replace('STATUS: Shipped', 'STATUS: <status>'), 'x'.repeat(MAX_RUN_REPORT_BYTES + 1)]) {
    assert.equal(deliverRunReport({ ...f.identity, source: 'mcp', text }, { getRow: f.getRow }).accepted, false);
  }
  publishRunReport(f.identity.path, 'partial report', f.identity);
  let accepted = 0;
  const watcher = watchRunReport({ ...f, onAccepted: () => accepted++ });
  assert.equal(watcher.check(), false);
  assert.equal(accepted, 0);
  watcher.close();
});

test('MCP and file intake use the same publication and parser without changing the row verdict', t => {
  const f = fixture(t);
  const result = deliverRunReport({ ...f.identity, source: 'orbit_register_completion', text: report }, { getRow: f.getRow, publish: true });
  assert.equal(result.accepted, true);
  assert.equal(f.row.status, 'running');
  let accepted = 0;
  watchRunReport({ ...f, onAccepted: () => accepted++ });
  assert.equal(accepted, 1);
});

test('partial verification reports with a skipped visual check are accepted at delivery', t => {
  const f = fixture(t);
  const parsed = parseCompletionReport(partialVerificationReport);
  assert.equal(parsed.found, true);
  assert.equal(parsed.trusted, true);
  assert.equal(parsed.partial, true);
  assert.equal(parsed.report.STATUS, 'Shipped');
  let delivered;
  const result = deliverRunReport({ ...f.identity, source: 'mcp', text: partialVerificationReport }, {
    getRow: f.getRow,
    onAccepted: value => { delivered = value; },
  });
  assert.equal(result.accepted, true);
  assert.equal(delivered.report.status, 'Shipped');
});

test('live MCP registration delivers without historical-registration Git bookkeeping', async t => {
  const f = fixture(t);
  const db = { prepare(sql) { assert.match(sql, /SELECT \* FROM prompts WHERE id/); return { get: f.getRow }; } };
  const result = await registerCompletionRecord({ db, project: 'orbit', queueRowId: f.row.id,
    launchAttemptId: f.identity.launchAttemptId, runToken: f.identity.runToken, reportText: report,
    runGit: () => assert.fail('only process-exit finalization may adjudicate Git') });
  assert.equal(result.accepted, true);
  assert.equal(f.row.status, 'running');
});

test('a valid different live row envelope at this pathname is rejected', t => {
  const f = fixture(t);
  const other = { ...f.identity, queueRowId: 43 };
  const otherRow = { ...f.row, id: 43, metadata: { reportDelivery: other } };
  publishRunReport(f.identity.path, report, other);
  let accepted = 0;
  const watcher = watchRunReport({ identity: f.identity, getRow: id => Number(id) === 43 ? otherRow : f.row, onAccepted: () => accepted++ });
  assert.equal(watcher.check(), false);
  assert.equal(accepted, 0);
  watcher.close();
});

test('retry, cancellation, and cleanup close a watcher once', t => {
  for (const change of ['retry', 'cancel', 'cleanup']) {
    const f = fixture(t);
    let closes = 0;
    const watcher = watchRunReport({ ...f, onAccepted: () => assert.fail('no delivered report'), watch: () => ({ close: () => closes++ }) });
    if (change === 'retry') f.row.metadata.reportDelivery = { ...f.identity, launchAttemptId: 'attempt-two' };
    if (change === 'cancel') f.row.status = 'cancelled';
    if (change === 'cleanup') fs.rmSync(f.identity.directory, { recursive: true });
    watcher.check(); watcher.close(); watcher.close();
    assert.equal(closes, 1);
  }
});

test('fast process exit reads the report even when registration never attached a watcher', t => {
  const f = fixture(t);
  publishRunReport(f.identity.path, report, f.identity);
  const delivered = checkRunReportOnExit({ ...f, mergeMetadata: (_id, patch) => Object.assign(f.row.metadata, patch) });
  assert.equal(delivered.report.commit, 'abcdef123456789');
  assert.equal(f.row.status, 'running');
});

test('QA stress: fifty retries reject echoed tags and temporary publications before accepting once', t => {
  const f = fixture(t);
  for (let index = 0; index < 50; index++) {
    const identity = prepareRunReport({ root: f.root, queueRowId: 42, launchAttemptId: `stress-${index}`, project: 'orbit', runToken: `token-${index}` });
    f.row.launch_attempt_id = identity.launchAttemptId;
    f.row.metadata.reportDelivery = identity;
    let accepted = 0, wake;
    const watcher = watchRunReport({ identity, getRow: f.getRow, onAccepted: () => accepted++, watch: (_dir, fn) => { wake = fn; return { close() {} }; } });
    fs.writeFileSync(`${identity.path}.tmp`, report);
    for (let tick = 0; tick < 10; tick++) wake('change', 'report.md.tmp');
    assert.equal(accepted, 0);
    fs.rmSync(`${identity.path}.tmp`);
    publishRunReport(identity.path, report, identity);
    for (let tick = 0; tick < 10; tick++) wake('rename', 'report.md');
    assert.equal(accepted, 1);
    watcher.close();
  }
});

test('live monitor silence and missing launch transcript are advisory at the server boundary', async () => {
  const start = server.indexOf('  async function _requestLiveMonitorTermination(');
  const stop = server.indexOf('    if (entry._providerFailure)', start);
  const events = [];
  const context = vm.createContext({ broadcastDeployEvent: event => events.push(event) });
  vm.runInContext(`${server.slice(start, stop)} } this.monitor = _requestLiveMonitorTermination;`, context);
  for (const kind of ['inactivity', 'heartbeat-lost', 'liveness-watchdog', 'no-output', 'wait-loop-stall']) {
    assert.equal(await context.monitor({ entry: { queueRowId: 42, slug: 'orbit', pid: 123 }, sessionId: 'owned-live-process', kind }), false);
  }
  assert.equal(events.length, 5);
  const spawn = fs.readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const abandoned = spawn.slice(spawn.indexOf('const _abandonCodexPtyLaunchAcceptance ='), spawn.indexOf('const _tryAcceptCodexPtyLaunch ='));
  assert.doesNotMatch(abandoned, /terminateVerifiedRunnerEntry|killProcessTree|queueMarkLaunchNotAccepted/);
});

test('silence beyond every complexity window produces repeated notices, never termination', () => {
  for (const complexity of ['low', 'medium', 'high', 'ludicrous']) {
    const state = createObservedLivenessState({ sessionStartMs: 1 });
    observeLivenessSignal(state, 'child-process-spawn', 1);
    assert.equal(evaluateObservedLiveness({ state, nowMs: 24 * 60 * 60_000, complexity }).action, 'escalate');
    for (let minute = 15; minute <= 600; minute++) {
      const result = evaluateToolActivity({ sessionStartMs: 1, nowMs: 1 + minute * 60_000, complexity });
      assert.notEqual(result.action, 'terminate');
      assert.notEqual(result.action, 'none');
    }
  }
  assert.equal(evaluateHeartbeatLiveness({ latestMtimeMs: 1, sessionStartMs: 1, nowMs: 600 * 60_000 }).action, 'escalate');
});

test('echoed report tag followed by ten simulated reasoning minutes spanning 180 seconds never arms a kill', () => {
  const start = server.indexOf('    const _fireCompletionSignal =');
  const end = server.indexOf('    // Output-stream completion fallback', start);
  let kills = 0;
  const context = vm.createContext({ _ptyClosed: false, _completionSignalFired: false, startReportTeardown: () => kills++ });
  vm.runInContext(`${server.slice(start, end)}; this.signal = _fireCompletionSignal;`, context);
  const scanner = createIncrementalPtyScanner({ agentLabel: 'claude' });
  for (let second = 0; second <= 600; second++) {
    if (second === 0) scanner.push(Buffer.from('The echoed prompt mentions <completion_report> and </completion_report>'), second);
    context.signal('pty-completion-report');
    context.signal('pty-git-evidence');
  }
  assert.equal(kills, 0);
  assert.doesNotMatch(server, /_sessionIdleTimer|_sessionHasCompletionMarker|_TURN_IDLE_MS|_observePtyOutputMeaning/);
});

test('report and heartbeat artifacts are excluded from Git evidence and dirty-tree inventory', t => {
  const f = fixture(t);
  const git = args => execFileSync('git', args, { cwd: f.root, windowsHide: true, encoding: 'utf8' });
  git(['init', '-q']);
  fs.writeFileSync(join(f.root, '.git', 'info', 'exclude'), '.orbit/\n');
  publishRunReport(f.identity.path, report, f.identity);
  fs.writeFileSync(f.identity.heartbeat, '');
  assert.equal(git(['status', '--porcelain']), '');
  assert.deepEqual(filterOrbitManagedPaths(['.orbit/runs/42/attempt-one.report.md', '.orbit/runs/42/attempt-one.heartbeat', 'src/app.js']), ['src/app.js']);
});

test('server shrinks and startup/exit/teardown use the delivery boundary', () => {
  const baseline = execFileSync('git', ['show', 'HEAD:src/server.js'], { encoding: 'utf8', maxBuffer: 15_000_000, windowsHide: true });
  // #7319a's guard is "the run-report boundary is USED, never re-inlined". Two
  // additions since then are not re-inlining: #7610 added the "Finish from git"
  // operator route and the idle-finish sweep hook, and both must live in this
  // closure because the route needs the route table and the hook needs the
  // live-session map. Budgeted, measured, and bounded so the guard still bites
  // on any other growth: 2026-09-17, HEAD 79,949 lines, this tree 80,090.
  const addedLines = server.split('\n').length - baseline.split('\n').length;
  assert.ok(addedLines <= 150, `server.js grew by ${addedLines} lines, past the 150-line budget this guard allows`);
  assert.match(server, /if \(row\) attachRunReport/);
  assert.match(server, /_checkDeliveredRunReport/);
  assert.match(server, /closeRunReports\(\)/);
});
