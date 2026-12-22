import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';

import {
  COMPLETION_LOG_MISSING_ENTRY_CLASS,
  ensureIntegrityFlagsSchema,
} from '../src/integrity-flag-schema.js';

const dashboardHtml = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function extractFunctionSource(name) {
  const marker = `function ${name}`;
  const start = dashboardHtml.indexOf(marker);
  assert.notEqual(start, -1, `${name} should exist in dashboard.html`);
  let depth = 0;
  let bodyStarted = false;
  for (let i = start; i < dashboardHtml.length; i++) {
    const ch = dashboardHtml[i];
    if (ch === '{') {
      depth++;
      bodyStarted = true;
    } else if (ch === '}') {
      depth--;
      if (bodyStarted && depth === 0) return dashboardHtml.slice(start, i + 1);
    }
  }
  throw new Error(`Could not extract ${name}`);
}

const context = {
  console,
  esc: value => String(value ?? ''),
  _integrityClassLabel: cls => String(cls || 'Integrity flag'),
  _integrityFlagText: flag => String(flag?.detail || ''),
  _integritySeverityMeta: severity => ({ color: severity === 'high' ? '#dc2626' : '#d97706', label: String(severity || 'low') }),
  _compFlagEvidenceHtml: () => '',
  _compOverrideWhoWhen: () => 'tester',
  _compChecksWorstSeverity: () => null,
  _compChecksInlineSummary: () => 'checks clean',
};
vm.createContext(context);
vm.runInContext(`
  let testFlags = [];
  let testOverrides = [];
  function _openFlagsForRow() { return testFlags; }
  function _compCheckFlags() { return []; }
  function _overridesForRow() { return testOverrides; }
  function _compParseDate(value) { return value ? new Date(value) : null; }
  function __setVerdictInputs(flags, overrides = []) { testFlags = flags; testOverrides = overrides; }
  ${extractFunctionSource('_compIntegrityClassLabel')}
  ${extractFunctionSource('_compVerdict')}
  ${extractFunctionSource('_renderCompVerdictBadge')}
  ${extractFunctionSource('_compFocusIntegrityHtml')}
  ${extractFunctionSource('_compHeroStats')}
`, context);

const shippedRow4713 = {
  number: '4713',
  project: 'luminalshine',
  queueRowId: 4713,
  status: 'completed',
  reportStatus: 'Shipped',
  commit: '1234567890abcdef',
  terminalReason: { state: 'SHIPPED', evidence: { commit: '1234567890abcdef' } },
};
const recordOnlyFlag = {
  class: COMPLETION_LOG_MISSING_ENTRY_CLASS,
  severity: 'high',
  posture: 'record_only',
  detail: 'Prompt #4713 reached a terminal state without an entry in the configured completion log.',
};
const blockingFlag = {
  class: 'WORK_NOT_COMMITTED',
  severity: 'medium',
  posture: 'blocking',
  detail: 'The task commit was not found.',
};

function verdictFor(flags) {
  context.__setVerdictInputs(flags);
  return context._compVerdict(shippedRow4713, 'luminalshine');
}

test('completion verdict honors blocking and record-only posture in all four combinations', () => {
  const cases = [
    ['record-only alone', [recordOnlyFlag], 'VERIFIED', null],
    ['blocking alone', [blockingFlag], 'FLAGGED', 'medium'],
    ['both', [recordOnlyFlag, blockingFlag], 'FLAGGED', 'medium'],
    ['neither', [], 'VERIFIED', null],
  ];

  for (const [name, flags, state, severity] of cases) {
    const verdict = verdictFor(flags);
    console.log(`VERDICT_CASE ${name}: state=${verdict.state} severity=${verdict.severity ?? 'none'} cause=${verdict.flags[0]?.class || 'none'} concerns=${verdict.concerns?.length || 0}`);
    assert.equal(verdict.state, state, name);
    assert.equal(verdict.severity, severity, name);
  }

  const recordOnly = verdictFor([recordOnlyFlag]);
  console.log(`ROW_4713 project=${shippedRow4713.project} status=${shippedRow4713.status} reportStatus=${shippedRow4713.reportStatus} terminal=${shippedRow4713.terminalReason.state} verdict=${recordOnly.state}`);
  assert.equal(recordOnly.concerns[0].class, COMPLETION_LOG_MISSING_ENTRY_CLASS);
  assert.equal(recordOnly.flags.length, 0);

  const mixed = verdictFor([recordOnlyFlag, blockingFlag]);
  assert.deepEqual(Array.from(mixed.flags, flag => flag.class), ['WORK_NOT_COMMITTED']);
  assert.deepEqual(Array.from(mixed.concerns, flag => flag.class), [COMPLETION_LOG_MISSING_ENTRY_CLASS]);
  const badge = context._renderCompVerdictBadge(mixed, 'luminalshine', '4713');
  assert.match(badge, /WORK_NOT_COMMITTED/);
  assert.match(badge, /The task commit was not found\./);
  assert.doesNotMatch(badge, /without an entry in the configured completion log/);
});

test('record-only #4713 concern stays visible in FOCUS as bookkeeping, not verdict cause', () => {
  context.__setVerdictInputs([recordOnlyFlag]);
  const focus = context._compFocusIntegrityHtml(shippedRow4713, 'luminalshine');
  assert.match(focus, /No open flag:/);
  assert.doesNotMatch(focus, /Verified:/);
  assert.match(focus, /Bookkeeping concerns/);
  assert.match(focus, /Record only · does not affect verdict/);
  assert.match(focus, /without an entry in the configured completion log/);
});

test('automatic no-flag state does not claim verification and hero keeps four tiles', () => {
  context.__setVerdictInputs([]);
  const verdict = context._compVerdict(shippedRow4713, 'luminalshine');
  assert.equal(verdict.label, 'No open flag');
  const badge = context._renderCompVerdictBadge(verdict, 'luminalshine', '4713');
  assert.match(badge, /No open flag/);
  assert.doesNotMatch(badge, /Verified/);

  const stats = context._compHeroStats([
    shippedRow4713,
    { ...shippedRow4713, number: '4714', terminalReason: { state: 'COMPLETED_UNVERIFIED' } },
  ], 'luminalshine');
  // #8053 — the integrity tile must read differently from the prompt-check
  // "Verification ..." tiles that sit beside it (#7944 added those tiles).
  assert.deepEqual(Array.from(stats, stat => stat.label).slice(0, 4), ['Fetched', 'Today', 'This Week', 'Integrity unconfirmed']);
  assert.equal(stats.find(stat => stat.label === 'Integrity unconfirmed').value, '1');
  assert.equal(stats.filter(stat => /unverified/i.test(stat.label)).length, 0);
  assert.match(dashboardHtml, /id="pd-vf-unverified-\$\{domId\}"\s*class="bold-completions-__chip">Integrity unconfirmed<\/button>/);
  assert.match(dashboardHtml, /id="pd-vf-verified-\$\{domId\}"[\s\S]*class="bold-completions-__chip">No open flag<\/button>/);
});

test('dismiss and whole-row verify override semantics are unchanged', () => {
  context.__setVerdictInputs([blockingFlag], [{ action: 'dismiss', flagClass: blockingFlag.class }]);
  const dismissed = context._compVerdict(shippedRow4713, 'luminalshine');
  assert.equal(dismissed.state, 'VERIFIED');
  assert.equal(dismissed.flags.length, 0);
  assert.equal(dismissed.allFlags.length, 1);

  context.__setVerdictInputs([recordOnlyFlag, blockingFlag], [{ action: 'verify', flagClass: null, createdBy: 'tester' }]);
  const overridden = context._compVerdict(shippedRow4713, 'luminalshine');
  assert.equal(overridden.state, 'VERIFIED');
  assert.equal(overridden.verifiedBy, 'human');
  assert.equal(overridden.flags.length, 2);
  assert.equal(overridden.overriddenFlags.length, 2);
});

test('verdict path reads posture directly and never parses evidence JSON', () => {
  const source = extractFunctionSource('_compVerdict');
  assert.match(source, /f\.posture === 'record_only'/);
  assert.doesNotMatch(source, /f\??\.evidence|f\[['"]evidence['"]\]/);
  assert.doesNotMatch(source, /JSON\.parse/);
});

test('integrity flag migration is additive and backfills only open completion-log concerns', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE integrity_flags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER NOT NULL,
      prompt_number TEXT,
      class TEXT NOT NULL,
      severity TEXT NOT NULL,
      detail TEXT,
      evidence TEXT,
      detected_at TEXT,
      resolved_at TEXT DEFAULT NULL,
      triage_text TEXT DEFAULT NULL,
      triage_action TEXT DEFAULT NULL,
      UNIQUE(queue_row_id, class)
    );
    INSERT INTO integrity_flags (queue_row_id, class, severity) VALUES
      (1, 'completion_log_missing_entry', 'high'),
      (2, 'WORK_NOT_COMMITTED', 'high');
    INSERT INTO integrity_flags (queue_row_id, class, severity, resolved_at) VALUES
      (3, 'completion_log_missing_entry', 'high', 'resolved');
  `);

  ensureIntegrityFlagsSchema(db);
  const postureColumn = db.prepare(`PRAGMA table_info(integrity_flags)`).all().find(row => row.name === 'posture');
  assert.equal(postureColumn.notnull, 1);
  assert.equal(postureColumn.dflt_value, "'blocking'");
  assert.deepEqual(
    db.prepare(`SELECT queue_row_id, posture FROM integrity_flags ORDER BY queue_row_id`).all().map(row => [row.queue_row_id, row.posture]),
    [[1, 'record_only'], [2, 'blocking'], [3, 'blocking']],
  );
  db.close();
});
