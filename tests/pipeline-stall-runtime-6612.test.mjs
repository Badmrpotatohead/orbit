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
    if (char === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  assert.fail(`Could not find the end of ${name}`);
}

const now = Date.parse('2026-08-24T18:00:00.000Z');
const context = {
  result: null,
  Date: class extends Date {
    static now() { return now; }
  },
  _rpPipelineData: [],
  _rpCurrentProjectSlug: () => 'orbit',
  _rpProjectLabel: item => item?.projectName || item?.project || 'Project',
  _rpBuildRetryFailurePatterns: () => [],
  _rpIsTerminalPatternItem: () => false,
  _RP_PATTERN_RECENCY_DAYS: 7,
  _rpOrbitDeltaEntryCount: 0,
  _rpVerdictIntegrityCount: 0,
  _rpPatternDismissed: () => false,
  _rpPatternsUpdatedAt: now,
  _rpPatternsUpdatedLabel: () => 'just now',
  _rpPatternDomId: id => String(id),
  _rpPatterns: [],
  _rpPatternsVisible: true,
  _rpDensityMode: 'advanced',
  _rpFeedFilter: 'all',
  esc: value => String(value),
  escJsAttr: value => String(value),
  document: { getElementById: () => null },
};

vm.createContext(context);
vm.runInContext([
  extractFunction('_rpItemTimestampMs'),
  extractFunction('_rpPatternTimeMs'),
  extractFunction('_rpAuthoritativeRunStartMs'),
  extractFunction('_rpBuildRulePatterns'),
  extractFunction('_rpPatternsLaneHtml'),
  extractFunction('_rpRefreshPatternsLane'),
  'result = _rpBuildRulePatterns;',
].join('\n'), context);

function isoMinutesAgo(minutes) {
  return new Date(now - (minutes * 60 * 1000)).toISOString();
}

function patternsFor(item) {
  context._rpPipelineData = [{
    queueRowId: 6612,
    promptNumber: 6612,
    project: 'orbit',
    projectName: 'Orbit',
    status: 'running',
    ...item,
  }];
  return context.result();
}

function stalledPattern(item) {
  return patternsFor(item).find(pattern => pattern.id === 'stale-running:6612');
}

test('a prompt queued for eight hours and running for five minutes produces no warning', () => {
  assert.equal(stalledPattern({
    createdAt: isoMinutesAgo(8 * 60),
    queuedAt: isoMinutesAgo(8 * 60),
    time: isoMinutesAgo(8 * 60),
    startedAt: isoMinutesAgo(5),
  }), undefined);
});

test('the same prompt warns only after its execution runtime exceeds the threshold', () => {
  const queuedAt = isoMinutesAgo(8 * 60);
  assert.equal(stalledPattern({ createdAt: queuedAt, time: queuedAt, startedAt: isoMinutesAgo(45) }), undefined);
  assert.ok(stalledPattern({ createdAt: queuedAt, time: queuedAt, startedAt: isoMinutesAgo(46) }));
});

test('a running item without an authoritative start timestamp produces no warning', () => {
  assert.equal(stalledPattern({
    createdAt: isoMinutesAgo(8 * 60),
    created_at: isoMinutesAgo(8 * 60),
    queuedAt: isoMinutesAgo(8 * 60),
    queued_at: isoMinutesAgo(8 * 60),
    submittedAt: isoMinutesAgo(8 * 60),
    approvedAt: isoMinutesAgo(8 * 60),
    time: isoMinutesAgo(8 * 60),
  }), undefined);
});

test('a stale warning disappears when refreshed data supplies a recent start timestamp', () => {
  assert.ok(stalledPattern({ startedAt: isoMinutesAgo(90) }));
  const lane = {
    removed: false,
    outerHTML: context._rpPatternsLaneHtml(),
    remove() { this.removed = true; },
  };
  context.document.getElementById = id => id === 'rp-patterns-lane' ? lane : null;

  patternsFor({ startedAt: isoMinutesAgo(5), time: isoMinutesAgo(8 * 60) });
  context._rpRefreshPatternsLane();

  assert.equal(lane.removed, true);
});

test('a genuinely stalled prompt preserves the warning and actual runtime minute count', () => {
  const warning = stalledPattern({
    createdAt: isoMinutesAgo(8 * 60),
    time: isoMinutesAgo(8 * 60),
    startedAt: isoMinutesAgo(73),
  });
  assert.ok(warning);
  assert.equal(warning.count, 73);
  assert.equal(warning.text, 'Prompt #6612 on Orbit has been running 45+ min — possibly stalled.');
});

test('camelCase and snake_case execution start fields normalize consistently', () => {
  const fields = ['startedAt', 'started_at', 'runningAt', 'running_at'];
  for (const field of fields) {
    const warning = stalledPattern({ [field]: isoMinutesAgo(61) });
    assert.ok(warning, `${field} should be accepted as an authoritative execution start`);
    assert.equal(warning.count, 61);
  }
});
