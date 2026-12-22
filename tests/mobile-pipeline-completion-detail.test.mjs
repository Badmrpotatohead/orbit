// tests/mobile-pipeline-completion-detail.test.mjs
// Prompt #4739 — Tapping a prompt in the mobile pipeline must show the full
// desktop-Completions data (ship status, verification checks, QA, commit,
// changed files, notes) pulled from /completions/:project —
// the SAME source the desktop tab uses — and must NOT show a "+ Follow up" box.

import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const src = readFileSync(path.join(projectRoot, 'src/modules/mobile-pipeline.js'), 'utf-8');

// Balanced-brace extractor (same approach as pipeline-project-click.test.js).
function extractFn(source, name) {
  const re = new RegExp(`\\bfunction\\s+${name}\\s*\\(`, 'g');
  const m = re.exec(source);
  if (!m) return null;
  const openIdx = source.indexOf('{', m.index);
  if (openIdx < 0) return null;
  let depth = 1;
  let i = openIdx + 1;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  return source.slice(m.index, i);
}

function setupWindow() {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { runScripts: 'outside-only' });
  const win = dom.window;
  // _esc delegates to g.esc when present, else its own escaper.
  win.g = win;
  win.esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
  const fns = [
    '_esc', '_compLoadingHtml', '_compShipStatusHtml', '_compCheckRow',
    '_compChecksHtml', '_compQaHtml', '_compCommitHtml', '_compChangedFilesHtml',
    '_compNotesHtml', '_completionInnerHtml',
  ];
  for (const fn of fns) {
    const body = extractFn(src, fn);
    assert.ok(body, `${fn} must be extractable from mobile-pipeline.js`);
    win.eval(body);
  }
  return win;
}

test('no "+ Follow up" input box anywhere in the mobile pipeline detail', () => {
  assert.doesNotMatch(src, /<input/i, 'mobile-pipeline.js must not render an input element');
  assert.doesNotMatch(src, /<textarea/i, 'mobile-pipeline.js must not render a textarea');
  assert.doesNotMatch(src, /follow[- ]?up/i, 'mobile-pipeline.js must not reference a follow-up affordance');
});

test('completion detail is fetched from the desktop Completions data source', () => {
  // Must hit /completions/:project (the desktop Completions endpoint), not a
  // second parallel data path.
  assert.match(src, /\/completions\/'\s*\+\s*encodeURIComponent\(slug\)/,
    'completion detail must fetch from /completions/:project');
});

test('loading and empty states render safely', () => {
  const win = setupWindow();
  assert.match(win._completionInnerHtml({}, undefined), /Loading completion details/);
  assert.match(win._completionInnerHtml({}, null), /not available/i);
});

test('a shipped entry renders the full desktop Completions data set', () => {
  const win = setupWindow();
  const entry = {
    status: '✅ Shipped',
    terminalReason: { state: 'SHIPPED', headline: 'Verified: commit matched, claims matched.' },
    commit: '8a4b2c1d',
    notes: 'Removed the follow-up box and wired the completion detail.',
    changedFiles: ['src/modules/mobile-pipeline.js', 'src/dashboard.html'],
    qa_enabled_date: '2026-01-01',
    qa_result: { state: 'pass', failCount: 0 },
    checks: {
      semantic_diff: { source: 'semantic_diff', status: 'clean', findingCount: 0, severity: null, summary: '' },
      presence_check: { source: 'presence_check', status: 'findings', findingCount: 2, severity: 'high', summary: 'Symbol X missing' },
    },
  };
  const html = win._completionInnerHtml({}, entry);

  // Ship status
  assert.match(html, /Result/);
  assert.match(html, /Shipped/);
  assert.match(html, /claims matched/);
  // Verification checks (both semantic_diff and presence_check)
  assert.match(html, /Verification/);
  assert.match(html, /semantic_diff/);
  assert.match(html, /presence_check/);
  assert.match(html, /2 findings/);
  assert.match(html, /Symbol X missing/);
  // QA
  assert.match(html, />QA</);
  assert.match(html, /Passed/);
  // Commit
  assert.match(html, /Commit/);
  assert.match(html, /8a4b2c1d/);
  // Changed files
  assert.match(html, /Changed files \(2\)/);
  assert.match(html, /mobile-pipeline\.js/);
  assert.match(html, /dashboard\.html/);
  // The retired Apollo autopsy section never renders (#8579).
  assert.doesNotMatch(html, /Apollo autopsy/);
  // Notes
  assert.match(html, /Notes/);
  assert.match(html, /wired the completion detail/);
});

test('QA section is hidden when QA was never enabled for the project', () => {
  const win = setupWindow();
  const entry = { status: '✅ Shipped', commit: 'abcdef1', changedFiles: [] };
  const html = win._completionInnerHtml({}, entry);
  assert.doesNotMatch(html, />QA</, 'QA section must not render without qa_enabled_date');
});

test('a failed entry with high-severity checks surfaces the findings', () => {
  const win = setupWindow();
  const entry = {
    status: '❌ Failed',
    terminalReason: { state: 'FAILED', headline: 'Work not committed' },
    changedFiles: [],
    checks: {
      semantic_diff: { source: 'semantic_diff', status: 'findings', findingCount: 1, severity: 'high', summary: 'Regression risk' },
      presence_check: { source: 'presence_check', status: 'clean', findingCount: 0, severity: null, summary: '' },
    },
  };
  const html = win._completionInnerHtml({}, entry);
  assert.match(html, /Failed/);
  assert.match(html, /Work not committed/);
  assert.match(html, /1 finding/);
  assert.match(html, /Regression risk/);
});
