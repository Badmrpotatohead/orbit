// Prompt #7610 — a committed run that stopped without delivering its report.
//
// The fixture drives the real decision module with fakes for the three existing
// mechanisms it reuses (the live-agent delivery path, row metadata, the operator
// note) and asserts the three behaviours the prompt names:
//   1. committed + idle + no report  -> exactly one automatic finish message;
//   2. still nothing after it        -> exactly one Needs You decision;
//   3. a report delivered in between -> cancels both.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import {
  IDLE_FINISH_ACTOR,
  IDLE_FINISH_DECISION_AFTER_MS,
  IDLE_FINISH_MESSAGE_AFTER_MS,
  RUN_FINISH_ESCALATION_ACTION,
  RUN_FINISH_ESCALATION_STATE,
  applyRunFinishEscalation,
  buildFinishMessageText,
  evaluateRunFinishEscalation,
  idleFinishEscalationFromRow,
} from '../src/run-finish-escalation.js';
import { RUN_PROGRESS_STATES } from '../src/run-progress-classifier.js';

const MINUTE = 60 * 1000;

function makeScenario({ quietMs = IDLE_FINISH_MESSAGE_AFTER_MS } = {}) {
  const runsDir = join(tmpdir(), `orbit-7610-fixtures-${process.pid}`, '.orbit', 'runs', '12265');
  const metadata = {
    reportDelivery: {
      queueRowId: 12265,
      launchAttemptId: 'attempt-1',
      project: 'orbit',
      runToken: 'run-token-7610',
      directory: runsDir,
      path: join(runsDir, 'attempt-1.report.md'),
    },
  };
  const row = {
    id: 12265,
    project: 'orbit',
    status: 'running',
    report_status: null,
    commit_verified_hash: 'f907377bd02d9bd4522d2c66e2864845623bfabf',
    metadata,
  };
  const sent = [];
  const notes = [];
  let now = 1_000_000_000_000;
  let quiet = quietMs;
  const recordedCommits = [{ hash: 'f907377bd02d9bd4522d2c66e2864845623bfabf', runToken: 'run-token-7610' }];
  const classification = { state: RUN_PROGRESS_STATES.INDETERMINATE_IDLE, reason: 'no-progress-observed' };

  const apply = () => {
    now += 1;
    return applyRunFinishEscalation({
      row,
      classification,
      idleMs: quiet,
      recordedCommits,
      now,
      log: () => {},
      mergeMetadata(id, patch) { assert.equal(id, row.id); Object.assign(metadata, patch); },
      setPromptNote(id, text) { notes.push({ id, text }); },
      async enqueueMessage(message) {
        // live-agent-messages dedupes by clientMessageId; mirror that here so a
        // second call with the same id can never be a second message.
        const duplicate = sent.find(entry => entry.clientMessageId === message.clientMessageId);
        if (duplicate) return duplicate.message;
        const stored = { id: `m${sent.length + 1}`, state: 'submitted_to_harness' };
        sent.push({ ...message, message: stored });
        return stored;
      },
    });
  };

  const deliverReport = () => {
    now += 1;
    metadata.deliveredRunReport = { report: { status: 'Shipped' }, text: '<completion_report>', source: 'attempt-file' };
    row.report_status = 'completed';
  };

  const advance = (ms) => { now += ms; quiet += ms; };

  return {
    row, metadata, sent, notes, apply, deliverReport, advance,
    get state() { return idleFinishEscalationFromRow(row); },
    evaluate: (extra = {}) => evaluateRunFinishEscalation({
      row, classification, idleMs: quiet, recordedCommits, now, ...extra,
    }),
  };
}

test('committed + quiescent + no report sends exactly one automatic finish message', async () => {
  const scenario = makeScenario();
  const before = scenario.sent.length;

  const first = await scenario.apply();
  assert.equal(first.status, 'message-sent');
  assert.equal(scenario.sent.length, before + 1);
  assert.equal(scenario.sent[0].actor, IDLE_FINISH_ACTOR);
  assert.match(scenario.sent[0].text, /FINAL DELIVERY/);
  assert.match(scenario.sent[0].text, /report-draft\.md/);
  assert.equal(scenario.state.state, RUN_FINISH_ESCALATION_STATE.MESSAGE_SENT);
  assert.ok(scenario.state.messageSentAt, 'the sent message is latched durably');

  // Every later observation of the same idle run is a no-op: the latch and the
  // stable clientMessageId both refuse a second automatic message.
  scenario.advance(2 * MINUTE);
  const second = await scenario.apply();
  assert.equal(second.status, 'none');
  scenario.advance(2 * MINUTE);
  const third = await scenario.apply();
  assert.equal(third.status, 'none');
  assert.equal(scenario.sent.length, before + 1, 'no more than one automatic message is ever sent per run');
});

test('an unanswered finish message raises exactly one Needs You decision', async () => {
  const scenario = makeScenario();
  await scenario.apply();
  assert.equal(scenario.sent.length, 1);

  // Still idle, still no report, past the decision threshold.
  scenario.advance(IDLE_FINISH_DECISION_AFTER_MS);
  const raised = await scenario.apply();
  assert.equal(raised.status, 'decision-raised');
  assert.equal(scenario.state.state, RUN_FINISH_ESCALATION_STATE.DECISION_REQUIRED);
  assert.deepEqual(scenario.state.commits.map(commit => commit.hash), ['f907377bd02d9bd4522d2c66e2864845623bfabf']);
  assert.equal(scenario.notes.length, 1, 'the operator sees one row note');
  assert.match(scenario.notes[0].text, /Finish from git|finish from git/);

  // And only one, however long the row stays idle.
  for (let i = 0; i < 4; i += 1) {
    scenario.advance(5 * MINUTE);
    const again = await scenario.apply();
    assert.equal(again.status, 'none');
    assert.equal(again.reason, 'decision-already-raised');
  }
  assert.equal(scenario.notes.length, 1);
  assert.equal(scenario.sent.length, 1);
});

test('a report delivered between the message and the decision cancels both', async () => {
  const scenario = makeScenario();
  await scenario.apply();
  assert.equal(scenario.sent.length, 1);

  scenario.advance(2 * MINUTE);
  scenario.deliverReport();
  const cancelled = await scenario.apply();
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.reason, 'report-delivered');
  assert.equal(scenario.state.state, RUN_FINISH_ESCALATION_STATE.CANCELLED);

  // The cancelled escalation never revives, however idle the row becomes.
  for (let i = 0; i < 6; i += 1) {
    scenario.advance(IDLE_FINISH_DECISION_AFTER_MS);
    const again = await scenario.apply();
    assert.equal(again.status, 'none');
    assert.equal(again.reason, 'escalation-cancelled');
  }
  assert.equal(scenario.sent.length, 1, 'no finish message after the report arrived');
  assert.equal(scenario.notes.length, 0, 'no Needs You decision after the report arrived');
});

test('a report delivered before any escalation does nothing at all', async () => {
  const scenario = makeScenario();
  scenario.deliverReport();
  const result = await scenario.apply();
  assert.equal(result.status, 'none');
  assert.equal(result.reason, 'report-delivered-no-escalation');
  assert.equal(scenario.sent.length, 0);
  assert.equal(scenario.notes.length, 0);
});

test('the module refuses to act on anything but measured quiescence plus commits', async () => {
  const noCommit = makeScenario();
  noCommit.row.commit_verified_hash = null;
  const noCommitDecision = noCommit.evaluate({ recordedCommits: [] });
  assert.equal(noCommitDecision.action, RUN_FINISH_ESCALATION_ACTION.NONE);
  assert.equal(noCommitDecision.reason, 'no-commit-evidence');

  const progressing = makeScenario();
  const progressingDecision = progressing.evaluate({
    classification: { state: RUN_PROGRESS_STATES.PROGRESSING, reason: 'owned-tree-counters-advanced' },
  });
  assert.equal(progressingDecision.action, RUN_FINISH_ESCALATION_ACTION.NONE);
  assert.match(progressingDecision.reason, /^not-quiescent-idle:/);

  const uncertain = makeScenario();
  const uncertainDecision = uncertain.evaluate({
    classification: { state: RUN_PROGRESS_STATES.INDETERMINATE_IDLE, reason: 'owned-tree-authority-unavailable' },
    idleMs: IDLE_FINISH_MESSAGE_AFTER_MS - 1,
  });
  assert.equal(uncertainDecision.action, RUN_FINISH_ESCALATION_ACTION.NONE);
  assert.equal(uncertainDecision.reason, 'below-quiet-threshold');

  const noContract = makeScenario();
  noContract.metadata.reportDelivery = null;
  const noContractDecision = noContract.evaluate();
  assert.equal(noContractDecision.action, RUN_FINISH_ESCALATION_ACTION.NONE);
  assert.equal(noContractDecision.reason, 'no-report-contract');

  // Rule 4: an agent-reported Partial is never overwritten by Git evidence.
  const partial = makeScenario();
  partial.row.report_status = 'partial';
  const partialDecision = partial.evaluate();
  assert.equal(partialDecision.action, RUN_FINISH_ESCALATION_ACTION.NONE);
  assert.equal(partialDecision.reason, 'partial-report-preserved');
});

test('a refused delivery does not spend the one automatic message', async () => {
  const scenario = makeScenario();
  const refusing = await applyRunFinishEscalation({
    row: scenario.row,
    classification: { state: RUN_PROGRESS_STATES.INDETERMINATE_IDLE },
    idleMs: IDLE_FINISH_MESSAGE_AFTER_MS,
    recordedCommits: [{ hash: 'f907377bd02d9bd4522d2c66e2864845623bfabf' }],
    log: () => {},
    mergeMetadata(id, patch) { Object.assign(scenario.metadata, patch); },
    async enqueueMessage() { throw Object.assign(new Error('q12265 is not running.'), { statusCode: 409 }); },
  });
  assert.equal(refusing.status, 'refused');
  assert.equal(scenario.state.messageSentAt, undefined, 'a refused send must not latch the message');

  // The next observation retries the single message instead of losing it.
  const retried = await scenario.apply();
  assert.equal(retried.status, 'message-sent');
  assert.equal(scenario.sent.length, 1);
});

test('an undelivered finish message raises the decision without waiting out the quiet window', async () => {
  const scenario = makeScenario();
  const raised = await applyRunFinishEscalation({
    row: scenario.row,
    classification: { state: RUN_PROGRESS_STATES.INDETERMINATE_IDLE },
    idleMs: IDLE_FINISH_MESSAGE_AFTER_MS,
    recordedCommits: [{ hash: 'f907377bd02d9bd4522d2c66e2864845623bfabf' }],
    now: 1_000_000_000_000,
    log: () => {},
    mergeMetadata(id, patch) { assert.equal(id, scenario.row.id); Object.assign(scenario.metadata, patch); },
    setPromptNote(id, text) { scenario.notes.push({ id, text }); },
    async enqueueMessage() { return { id: 'm-undelivered', state: 'undelivered' }; },
  });
  assert.equal(raised.status, 'decision-raised');
  assert.equal(raised.reason, 'finish-message-undelivered');
  assert.equal(scenario.state.state, RUN_FINISH_ESCALATION_STATE.DECISION_REQUIRED);
  assert.equal(scenario.state.messageState, 'undelivered');
  assert.equal(scenario.state.decisionReason, 'finish-message-undelivered');
  assert.equal(scenario.notes.length, 1);

  const again = scenario.evaluate();
  assert.equal(again.action, RUN_FINISH_ESCALATION_ACTION.NONE);
  assert.equal(again.reason, 'decision-already-raised');
});

test('the finish steps are the run prompt own delivery contract', () => {
  const runsDir = join(tmpdir(), `orbit-7610-fixtures-${process.pid}`, '.orbit', 'runs', '12265');
  const text = buildFinishMessageText({
    queueRowId: 12265,
    launchAttemptId: 'attempt-1',
    project: 'orbit',
    runToken: 'run-token-7610',
    directory: runsDir,
    path: join(runsDir, 'attempt-1.report.md'),
  });
  assert.match(text, /^FINAL DELIVERY/);
  assert.match(text, /report-draft\.md/);
  assert.match(text, /deliver-report\.mjs/);
  assert.equal(buildFinishMessageText(null), null);
});
