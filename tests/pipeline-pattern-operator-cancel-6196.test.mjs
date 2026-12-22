import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

function extractFunction(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist in pipeline.js`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  let quote = null;
  let escaped = false;

  for (let index = bodyStart; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  assert.fail(`Could not find the end of ${name}`);
}

const context = {
  result: null,
  _rpProjectLabel(item) {
    return item?.projectName || item?.project || 'Project';
  },
  _rpPatternDesc(item) {
    return String(item?.description || item?.prompt || item?.title || 'prompt').split('\n')[0].trim();
  },
};

vm.createContext(context);
vm.runInContext([
  extractFunction('_rpReasonObject'),
  extractFunction('_rpOperatorCancellationReasonCandidates'),
  extractFunction('_rpIsOperatorCancelledAttempt'),
  extractFunction('_rpBuildRetryFailurePatterns'),
  'result = _rpBuildRetryFailurePatterns;',
].join('\n'), context);

const buildPatterns = context.result;
const description = '- Memtrace idle-gate bypass clock survives server state flaps';
const expectedText = `Orbit: 3 entries share the title '${description}'.`;

const ruleNow = 1_800_000_000_000;
const ruleContext = {
  result: null,
  Date: { now: () => ruleNow },
  _rpPipelineData: [],
  _rpCurrentProjectSlug: () => 'orbit',
  _rpPatternTimeMs: (item) => Number(item?.time) || 0,
  _rpItemTimestampMs: (item) => Number(item?.startedAt) || 0,
  _rpProjectLabel: context._rpProjectLabel,
  _rpBuildRetryFailurePatterns: () => [],
  _rpIsTerminalPatternItem: () => false,
  _RP_PATTERN_RECENCY_DAYS: 7,
  _rpOrbitDeltaEntryCount: 0,
  _rpVerdictIntegrityCount: 0,
  _rpPatternDismissed: () => false,
  _rpPatternsUpdatedAt: ruleNow,
};

vm.createContext(ruleContext);
vm.runInContext([
  extractFunction('_rpAuthoritativeRunStartMs'),
  extractFunction('_rpBuildRulePatterns'),
  'result = _rpBuildRulePatterns;',
].join('\n'), ruleContext);

function runningFor(ageMinutes) {
  ruleContext._rpPipelineData = [{
    queueRowId: `q-running-${ageMinutes}`,
    promptNumber: 6604,
    project: 'orbit',
    projectName: 'Orbit',
    status: 'running',
    startedAt: ruleNow - (ageMinutes * 60 * 1000),
  }];
  return ruleContext.result();
}

function operatorCancelled(queueRowId) {
  return {
    queueRowId,
    project: 'orbit',
    projectName: 'Orbit',
    status: 'cancelled',
    retries: 0,
    description,
    terminalReason: {
      state: 'FAILED',
      evidence: {
        source: 'manual',
        sessionDiagnostics: {
          state: 'CANCELLED',
          evidence: { source: 'operator-cancel', queueRowId },
        },
      },
      sessionDiagnostics: {
        state: 'CANCELLED',
        evidence: { source: 'operator-cancel', queueRowId },
      },
    },
    terminalReasonNormalized: {
      originalTerminalReason: {
        state: 'CANCELLED',
        evidence: { source: 'operator-cancel', queueRowId },
      },
    },
  };
}

function failed(queueRowId) {
  return {
    queueRowId,
    project: 'orbit',
    projectName: 'Orbit',
    status: 'failed',
    retries: 0,
    description,
    terminalReason: {
      state: 'FAILED',
      evidence: { source: 'runner', queueRowId },
    },
  };
}

test('running sessions through 45 minutes do not produce a stale-running pattern', () => {
  for (const ageMinutes of [0, 25, 44, 45]) {
    assert.equal(runningFor(ageMinutes).some((pattern) => pattern.id.startsWith('stale-running:')), false);
  }
});

test('running sessions over 45 minutes produce the updated stale-running pattern', () => {
  const patterns = runningFor(46);
  const staleRunning = patterns.find((pattern) => pattern.id.startsWith('stale-running:'));

  assert.ok(staleRunning);
  assert.equal(staleRunning.text, 'Prompt #6604 on Orbit has been running 45+ min — possibly stalled.');
});

test('three live-shape operator cancellations q10392-q10394 produce no failure pattern', () => {
  const patterns = buildPatterns([
    operatorCancelled('q10392'),
    operatorCancelled('q10393'),
    operatorCancelled('q10394'),
  ]);
  assert.equal(patterns.length, 0);
});

test('an operator-cancelled row cannot fire through its raw retry counter', () => {
  const item = operatorCancelled('q8');
  item.retries = 3;
  item.terminalReason = {
    state: 'CANCELLED',
    evidence: { source: 'operator-cancel', queueRowId: 'q8' },
  };
  delete item.terminalReasonNormalized;
  assert.equal(buildPatterns([item]).length, 0);
});

test('three genuine failures retain their exact title-group members', () => {
  const patterns = buildPatterns([failed('q1'), failed('q2'), failed('q3')]);
  assert.equal(patterns.length, 1);
  assert.equal(patterns[0].count, 3);
  assert.equal(patterns[0].text, expectedText);
});

test('mixed history counts three failures rather than five attempts', () => {
  const patterns = buildPatterns([
    operatorCancelled('q10392'),
    failed('q1'),
    operatorCancelled('q10393'),
    failed('q2'),
    failed('q3'),
  ]);
  assert.equal(patterns.length, 1);
  assert.equal(patterns[0].count, 3);
  assert.equal(patterns[0].text, expectedText);
});

test('the raw retry counter reports recorded retries without inferring failure', () => {
  const patterns = buildPatterns([{
    queueRowId: 'q4',
    project: 'orbit',
    projectName: 'Orbit',
    status: 'pending',
    retries: 3,
    description,
    terminalReason: { state: 'FAILED', evidence: { source: 'runner' } },
  }]);
  assert.equal(patterns.length, 1);
  assert.equal(patterns[0].count, 3);
  assert.equal(patterns[0].text, `Orbit: 3 retries recorded for '${description}'.`);
});

test('system cancellations are not mistaken for operator cancellations', () => {
  const systemCancelled = (queueRowId) => ({
    queueRowId,
    project: 'orbit',
    projectName: 'Orbit',
    status: 'cancelled',
    retries: 0,
    description,
    terminalReason: {
      state: 'CANCELLED',
      evidence: { source: 'system-cancel', queueRowId },
    },
  });
  const patterns = buildPatterns([
    systemCancelled('q5'),
    systemCancelled('q6'),
    systemCancelled('q7'),
  ]);
  assert.equal(patterns.length, 1);
  assert.equal(patterns[0].count, 3);
});
