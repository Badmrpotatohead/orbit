// #7576 — a completion report an agent PRINTS is never dropped in silence.
//
// Measured 2026-09-16 on orbit #7568 (q12209, antigravity, PTY): the run contract
// told the agent to write report-draft.md and deliver it with the helper, and the
// agent instead PRINTED a report into its chat and went idle. The PTY scan found
// the block and refused it (LIMITATIONS instead of NOTES), the row stayed
// `running` with report_seen_at NULL for ~45 minutes, and orbit.log recorded no
// reason at all. The operator killed the session.
//
// These tests drive the real PTY scan path (createIncrementalPtyScanner, i.e.
// pty-stream-scan-core -> pty-completion-report-scanner -> completion-log ->
// completion-report-ingestion) and then the two writes the server makes from what
// it emits: the named reason in the row's metadata, and the existing Needs You
// park. The row must not settle on a report Orbit refused, and a repaint of the
// same block must not raise a second reason or a second Needs You entry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { createIncrementalPtyScanner } from '../src/pty-stream-scan-core.js';
import { parseCompletionReport } from '../src/completion-log.js';
import {
  applyPrintedReportRejection,
  describePrintedReportRejection,
  planPrintedReportRejectionApplication,
  PRINTED_REPORT_REJECTION_METADATA_KEY,
} from '../src/completion-report-ingestion.js';
import {
  checkRunReportForDelivery,
  PRINTED_REPORT_REJECTION_PREFIX,
  REPORT_STATUS_REQUIRED_PHRASE,
} from '../src/run-report-file.js';
import { buildNeedsYouEntries } from '../src/needs-you.js';
import { deliverRunReport } from '../src/run-report-delivery.js';

const root = resolve(import.meta.dirname, '..');
const COMMIT = '1bd9a6e0aaec0a09cc3c67fffb61475e14f6788d';

// Verbatim shape of the report q12209 printed: STATUS/SUMMARY/FILES/COMMIT plus
// an invented LIMITATIONS key, no NOTES.
const PRINTED_Q12209 = [
  '<completion_report>',
  'STATUS: Shipped',
  'SUMMARY: Corrected a completion row once the verdict and commit are final.',
  'FILES: src/completion-log.js, src/queue-db-maintenance.js',
  `COMMIT: ${COMMIT}`,
  'LIMITATIONS: None - the projection test is still parked.',
  '</completion_report>',
].join('\n');

const PRINTED_WITH_NOTES = PRINTED_Q12209.replace('LIMITATIONS: None - the projection test is still parked.', 'NOTES: Landed, unobserved.');

function block(lines) {
  return ['<completion_report>', ...lines, '</completion_report>'].join('\n');
}

function scan(text, { scans = 1, chunkSize = 48 } = {}) {
  const scanner = createIncrementalPtyScanner({ sessionId: 'q12209', agentLabel: 'antigravity' });
  const markers = [];
  const step = Math.max(1, chunkSize);
  for (let round = 0; round < scans; round += 1) {
    for (let at = 0; at < text.length; at += step) {
      markers.push(...scanner.push(text.slice(at, at + step), (round * 100000) + at, { replay: false })
        .map(event => event.metadata).filter(Boolean));
    }
  }
  return {
    markers,
    rejections: markers.filter(meta => meta.kind === 'latch_rejected' && meta.printedReportRejection)
      .map(meta => meta.printedReportRejection),
    latched: markers.filter(meta => meta.kind === 'completion_report'),
  };
}

function liveRow(overrides = {}) {
  return {
    id: 12209,
    project: 'orbit',
    status: 'running',
    verdict: null,
    report_seen_at: null,
    report_status: null,
    reported_commit_hash: null,
    prompt_number: '7576',
    content: '[Orbit] Prompt #7576 — fixture',
    created_at: '2026-09-16T08:00:00.000Z',
    metadata: JSON.stringify({ reportDelivery: { launchAttemptId: 'attempt-1' } }),
    ...overrides,
  };
}

// Exactly what src/server.js hands the applier: the live row, the attempt, and
// the two existing writers (queueMergeMetadata and _parkPtyAwaitingInput, which
// queueMarkAwaitingInput backs by writing status/needs_input_question/error).
// Both need the live queue database, so this fixture performs the same writes.
function applyRejection(row, rejection, launchAttemptId = 'attempt-1') {
  return applyPrintedReportRejection({
    rejection,
    row,
    launchAttemptId,
    setMetadata: (patch) => {
      const metadata = JSON.parse(row.metadata || '{}');
      Object.assign(metadata, patch);
      row.metadata = JSON.stringify(metadata);
    },
    park: (question, _raw, source) => {
      row.status = 'awaiting_input';
      row.needs_input_question = question;
      row.error = question;
      row.parkSource = source;
    },
  });
}

test('#8029 numbered report-draft repaints never park a delivery-owned run', (t) => {
  t.mock.method(console, 'log', () => {});
  // Shape observed in #8025: Codex displays the draft through its numbered
  // patch renderer before the helper publishes the attempt file.
  const draft = block([
    'STATUS: Shipped', 'IMPLEMENTATION: complete', 'MISSING_SCOPE: none',
    'VERIFICATION_STATUS: verified', 'SUMMARY: Repaired primary selection.',
    'FILES: src/server.js', `COMMIT: ${COMMIT}`, 'NOTES: Landed, unobserved.',
  ]);
  const rendered = draft.split('\n').map((line, n) => `\x1b[43;1H    ${n + 1} +${line}\n`).join('');
  for (const chunkSize of [1, 17, 48, rendered.length]) {
    const identity = { queueRowId: 12209, project: 'orbit', launchAttemptId: 'attempt-1', runToken: 'run-1', path: '/fixture/attempt-1.report.md' };
    const row = liveRow({ launch_attempt_id: 'attempt-1', run_token: 'run-1', metadata: JSON.stringify({ reportDelivery: identity }) });
    const { rejections } = scan(rendered, { scans: 100, chunkSize });
    assert.ok(rejections.length, 'exercise the actual rejected diff, not an empty scan');
    for (const rejection of rejections) applyRejection(row, rejection);
    assert.equal(row.status, 'running');
    assert.equal(row.needs_input_question, undefined);
    assert.equal(row.parkSource, undefined);
    assert.ok(JSON.parse(row.metadata).printedReportRejection, 'diagnostic evidence survives');
    let accepted = 0;
    const delivered = deliverRunReport({ ...identity, source: 'attempt-file', text: draft }, {
      getRow: () => row, onAccepted: () => { accepted += 1; },
    });
    assert.equal(delivered.accepted, true);
    assert.equal(accepted, 1, 'the existing delivery owner accepts the intact report');
  }
});

test('#8029 malformed terminal text cannot claim delivery failure or erase a real question', () => {
  const row = liveRow({ status: 'awaiting_input', needs_input_question: 'Choose the required product behavior.', metadata: JSON.stringify({ reportDelivery: { path: '/fixture/attempt.report.md' } }) });
  const { rejections } = scan(PRINTED_Q12209);
  const plan = applyRejection(row, rejections[0]);
  assert.equal(plan.park, null);
  assert.equal(row.needs_input_question, 'Choose the required product behavior.');
  assert.equal(row.report_seen_at, null);
  assert.equal(row.verdict, null);
});

test('#7568 printed report (missing NOTES) records the named reason on the row and parks it once, and the row does not settle', () => {
  const { rejections, latched } = scan(PRINTED_Q12209, { scans: 3 });

  assert.equal(rejections.length, 1, 'one named reason for three scans of the same block');
  assert.equal(latched.length, 0, 'a report Orbit refused must not close the run');
  const rejection = rejections[0];
  assert.equal(rejection.reason, `${PRINTED_REPORT_REJECTION_PREFIX}missing NOTES`);
  assert.deepEqual(rejection.missingKeys, ['NOTES']);
  assert.equal(rejection.code, 'malformed-report');

  const row = liveRow();
  const plan = applyRejection(row, rejection);
  assert.ok(plan, 'the first sighting records and parks');
  assert.equal(row.parkSource, 'printed-report-rejected');
  const stored = JSON.parse(row.metadata)[PRINTED_REPORT_REJECTION_METADATA_KEY];
  assert.equal(stored.reason, 'printed report rejected: missing NOTES');
  assert.deepEqual(stored.missingKeys, ['NOTES']);
  assert.equal(stored.launchAttemptId, 'attempt-1');
  assert.equal(row.status, 'awaiting_input', 'the run is parked for a human decision');
  assert.match(row.needs_input_question, /printed report rejected: missing NOTES/);
  assert.equal(row.verdict, null, 'no verdict was invented from a refused report');

  const entries = buildNeedsYouEntries({ rows: [row] });
  assert.equal(entries.length, 1, 'exactly one Needs You entry');
  assert.equal(entries[0].kind, 'awaiting_input');
  assert.match(entries[0].reason, /printed report rejected: missing NOTES/);
});

test('the same block reprinted many times keeps one reason and one Needs You entry', () => {
  const { rejections } = scan(PRINTED_Q12209, { scans: 8 });
  assert.equal(rejections.length, 1);

  const row = liveRow();
  const plans = rejections.map(rejection => applyRejection(row, rejection)).filter(Boolean);
  assert.equal(plans.length, 1, 'one record and one park, never one per scan');
  assert.equal(applyRejection(row, rejections[0]), null, 'a repeat of the same report text is silent');
  assert.equal(buildNeedsYouEntries({ rows: [row] }).length, 1);
});

test('the same block with NOTES settles as Shipped with the reported commit, exactly', () => {
  const { rejections, latched } = scan(PRINTED_WITH_NOTES, { scans: 2 });
  assert.equal(rejections.length, 0, 'a complete report is not a rejection');
  assert.equal(latched.length, 1);
  assert.equal(latched[0].status, 'Shipped');
  assert.equal(latched[0].parsedReport.commit, COMMIT);
  assert.equal(latched[0].parsedReport.notes, 'Landed, unobserved.');
});

test('an unknown KEY: line is its own field and never changes the parsed COMMIT', () => {
  const parsed = parseCompletionReport(PRINTED_Q12209);
  assert.equal(parsed.report.COMMIT, COMMIT, 'COMMIT stays a clean hash');
  assert.equal(parsed.report.NOTES, undefined, 'LIMITATIONS is not NOTES');
  assert.deepEqual(parsed.unknownFields, { LIMITATIONS: 'None - the projection test is still parked.' });
  assert.deepEqual(parsed.missingKeys, ['NOTES']);

  // The value never glues onto the previous key even when it runs over lines.
  const multiLine = parseCompletionReport(block([
    'STATUS: Shipped',
    'SUMMARY: A summary.',
    'FILES: src/a.js',
    `COMMIT: ${COMMIT}`,
    'LIMITATIONS:',
    '- one thing is parked',
    'NOTES: real notes',
  ]));
  assert.equal(multiLine.report.COMMIT, COMMIT);
  assert.equal(multiLine.report.NOTES, 'real notes');
  assert.deepEqual(multiLine.unknownFields, { LIMITATIONS: '- one thing is parked' });
  assert.deepEqual(multiLine.missingKeys, []);
});

test('a printed report missing STATUS gets the same named reason as the delivery helper', () => {
  const missingStatus = block([
    'SUMMARY: Corrected a completion row once the verdict and commit are final.',
    'FILES: src/completion-log.js',
    `COMMIT: ${COMMIT}`,
    'NOTES: Landed, unobserved.',
  ]);
  const parsed = parseCompletionReport(missingStatus);
  const rejection = describePrintedReportRejection(parsed, missingStatus);
  assert.deepEqual(rejection.missingKeys, ['STATUS']);
  assert.equal(rejection.reason, `${PRINTED_REPORT_REJECTION_PREFIX}missing STATUS`);

  // Same named reason, by construction: the helper's own refusal for a draft with
  // no STATUS line is `malformed-status`, and the printed-report path reuses it.
  const helper = checkRunReportForDelivery(missingStatus);
  assert.equal(helper.ok, false);
  assert.equal(helper.reason, 'malformed-status');
  assert.equal(rejection.code, helper.reason);
});

test('an unmappable STATUS is refused in the helper\u2019s own words', () => {
  const badStatus = block([
    'STATUS: complete',
    'SUMMARY: Corrected a completion row once the verdict and commit are final.',
    'FILES: src/completion-log.js',
    `COMMIT: ${COMMIT}`,
    'NOTES: Landed, unobserved.',
  ]);
  const rejection = describePrintedReportRejection(parseCompletionReport(badStatus), badStatus);
  assert.equal(rejection.code, 'malformed-status');
  assert.equal(
    rejection.reason,
    `${PRINTED_REPORT_REJECTION_PREFIX}${REPORT_STATUS_REQUIRED_PHRASE}, but the report says "complete"`,
  );
  const helper = checkRunReportForDelivery(badStatus);
  assert.equal(helper.ok, false);
  assert.match(helper.message, new RegExp(REPORT_STATUS_REQUIRED_PHRASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('the queued prompt\u2019s own report text is never a printed report an agent refused', () => {
  // The STEP 5 template the queued prompt carries is a COMPLETE report block, so
  // prompt echo reaches the same scan path. Parking a working run on its own
  // instructions would be a false alarm on every run.
  const template = block([
    'STATUS: <Shipped, Partial, or Failed>',
    'SUMMARY: <actual 1-3 sentence summary of work completed and skipped>',
    'FILES: <actual comma-separated paths of modified code files>',
    'COMMIT: <actual commit hash, or none only when explicitly allowed above>',
    'NOTES: <actual caveats and follow-ups, or none>',
    'VERIFICATION: <one STEP 1 ledger line per unmarked item, in task order; or "none declared">',
    'TOK' + 'ENS: <actual input/output token counts from API metadata, or unknown>',
  ]);
  // The real queued prompt carries the template plus an inline
  // `<completion_report> block):` mention before it, so a full echo produces two
  // report-shaped spans. Neither is a report about work.
  const promptEcho = [
    'Append this EXACT block to your completion output (in addition to the',
    '<completion_report> block):',
    '',
    'VISUAL_CHECK: skipped',
    'VISUAL_ARTIFACTS:',
    '- none',
    'VISUAL_NOTES:',
    '- route: static review',
    '',
    'STEP 5 — End with exactly this report structure, replacing every placeholder:',
    '',
    template,
  ].join('\n');
  const scannedTemplate = scan(template, { scans: 2 });
  assert.equal(scannedTemplate.rejections.length, 0);
  assert.equal(scan(promptEcho, { scans: 1 }).rejections.length, 0, 'the whole prompt echo is silent too');

  // And the parser's own template leak stays silent as well.
  const example = block([
    'STATUS: Shipped',
    'SUMMARY: Implement feature X and fix bug Y.',
    'FILES: src/components/Button.jsx, src/utils/helpers.js',
    'COMMIT: 8a4b2c1d',
    'NOTES: none',
  ]);
  assert.equal(describePrintedReportRejection(parseCompletionReport(example), example), null);
});

test('a rejection is scoped to one attempt, so a retry can raise its own', () => {
  const rejection = describePrintedReportRejection(parseCompletionReport(PRINTED_Q12209), PRINTED_Q12209);
  const row = liveRow();
  assert.ok(applyRejection(row, rejection, 'attempt-1'));
  assert.equal(applyRejection(row, rejection, 'attempt-1'), null);
  assert.ok(applyRejection(row, rejection, 'attempt-2'), 'a new attempt records its own reason');

  const settledRow = liveRow({ id: 12210, status: 'completed', verdict: 'shipped' });
  assert.equal(planPrintedReportRejectionApplication({ row: settledRow, rejection, launchAttemptId: 'attempt-1' }), null);
});

test('the server applies the plan where the scan marker arrives', () => {
  // server.js cannot be imported by a test (it starts the HTTP server), so this
  // static check guards the last mile: the marker field the scan core emits must
  // reach the applier, bound to the live row's metadata writer and park.
  const server = readFileSync(resolve(root, 'src', 'server.js'), 'utf8');
  assert.match(server, /if \(meta\.printedReportRejection && !_completionReportHandled\) _applyPrintedReportRejection\(meta\.printedReportRejection\)/);
  assert.match(server, /const _applyPrintedReportRejection = \(rejection\) => applyPrintedReportRejection\(\{ rejection,/);
  assert.match(server, /setMetadata: \(patch\) => queueMergeMetadata\(queueRowId, patch\)/);
  assert.match(server, /park: _parkPtyAwaitingInput,/);
});
