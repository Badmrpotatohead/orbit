import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dashboard = readFileSync(resolve(__dirname, '../src/dashboard.html'), 'utf8');
const dashboardCss = readFileSync(resolve(__dirname, '../src/dashboard.css'), 'utf8');

// #5568 gave partial/failed rows a second card layout — a raw
// SUMMARY / NOTES / "Why this verdict" dump — and suppressed the standard notes
// paragraph, the outcome line, and the expanded evidence block to make room for
// it. Nothing bounds report_summary on the way in (the 2000-char clamp lives in
// one writer while every other path stores whatever the agent emitted), so that
// dump rendered in full: BLC #1130 stored 18,428 characters — its report
// captured three times over from a redrawn PTY scrollback — and every line
// landed in the collapsed pipeline card. One layout for every card, always
// truncated, is what makes the stored length stop mattering.
test('the alternate terminal-report card layout is gone', () => {
  assert.doesNotMatch(dashboard, /usesTerminalReportLayout/);
  assert.doesNotMatch(dashboard, /_terminalAgentReportHtml/);
});

test('the notes paragraph is no longer suppressed for partial or failed rows', () => {
  assert.match(
    dashboard,
    /\$\{notesText \? `<p class="bold-completions-__row-notes/,
    'the standard notes paragraph must render for every card',
  );
});

test('the expanded evidence block is no longer suppressed either', () => {
  assert.match(dashboard, /const terminalEvidenceHtml = isExpanded\b/);
  assert.doesNotMatch(dashboard, /const terminalEvidenceHtml = isExpanded && !/);
});

// Both paragraphs draw from the same unbounded report_summary. Clamping one and
// not the other just moves the dump from one <p> to the next.
test('notes and the outcome line are both clamped', () => {
  assert.match(dashboard, /const displayNotes = clampNote\(notesText\)/);
  assert.match(dashboard, /const displayOutcomePrimary = clampNote\(String\(outcomeCopy\.primary \|\| ''\)\)/);
  assert.match(dashboard, /\$\{esc\(displayOutcomePrimary\)\}/);
  assert.doesNotMatch(dashboard, /\$\{esc\(outcomeCopy\.primary\)\}/);
});

test('clampNote truncates when collapsed and restores the full text when expanded', () => {
  const source = dashboard.match(/const truncLen = (\d+);[\s\S]*?const clampNote = ([^;]+);/);
  assert.ok(source, 'clampNote not found');
  const truncLen = Number(source[1]);
  const build = isExpanded => new Function('isExpanded', 'truncLen', `return ${source[2]};`)(isExpanded, truncLen);

  const huge = 'x'.repeat(18428);
  const collapsed = build(false)(huge);
  const expanded = build(true)(huge);
  const short = 'Fixed the thing. Tests pass.';

  assert.equal(collapsed.length, truncLen + 1, 'collapsed text is truncLen characters plus the ellipsis');
  assert.match(collapsed, /…$/);
  assert.equal(expanded, huge, 'expanding restores the whole report');
  assert.equal(build(false)(short), short, 'a short note is untouched');
  assert.doesNotMatch(build(false)(short), /…/);
});

// The clamp is the only thing keeping a collapsed card short — if a line-clamp
// or max-height is ever added, this test is the place to reconsider truncLen.
test('the notes style relies on truncation, not a CSS clamp', () => {
  const rule = dashboardCss.match(/\.bold-completions-__row-notes \{[^}]*\}/);
  assert.ok(rule, 'row-notes rule not found');
  assert.doesNotMatch(rule[0], /line-clamp|max-height/);
});
