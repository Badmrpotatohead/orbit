// Prompt #7849 — a failed card renders its current terminal reason and the
// agent's report. A launch-preparation reason outranks them only when that
// preparation actually caused the failure (#7666), never when it is a resolved
// dependency-pool fallback or a diagnostic on a run that went on to start.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const fallbackReason = 'dependency pool slot 1 has stale manifests';
const terminalHeadline = 'The run ended without a published commit';

function setup() {
  const dom = new JSDOM('<main id="rp-pipeline-content"></main>', {
    runScripts: 'outside-only', url: 'http://localhost',
  });
  const win = dom.window;
  win.setInterval = win.setTimeout = win.requestAnimationFrame = () => 0;
  win.fetch = async () => ({ ok: true, json: async () => ({}) });
  win.state = { statuses: [] };
  win._pendingApprovals = new Set();
  win._untrackedWarnings = new Map();
  win.esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
  win.escJsAttr = win.esc;
  win._helpIcon = () => '';
  win._persistedMsgHtml = () => '';
  for (const file of ['approval-submission.cjs', 'pipeline-item-contract.js', 'pipeline-action-policy.cjs', 'pipeline-store.js', 'slot-capacity.js', 'pipeline.js']) {
    win.eval(readFileSync(new URL(`../src/modules/${file}`, import.meta.url), 'utf8'));
  }
  win._rpDensityMode = 'advanced';
  win._rpPipelineData = [];
  return dom;
}

function failedRow(metadata, extra = {}) {
  return {
    id: 'cadenze-331', queueRowId: 12441, project: 'cadenze', promptNumber: '331',
    description: 'Prove the authentic recording gate', status: 'failed', section: 'history',
    error: null,
    terminalReason: { state: 'FAILED', headline: terminalHeadline, evidence: {} },
    metadata,
    ...extra,
  };
}

const fallbackStamp = (overrides = {}) => ({
  launchPreparation: {
    stage: 'pool-slot-assignment', reason: fallbackReason, fallback: true, registered: false,
    operatorMessage: { actionRequired: false, severity: 'info' },
    ...overrides,
  },
  fallback_reason: fallbackReason,
  fallback_stage: 'pool-slot-assignment',
});

test('a legacy terminal row with a resolved fallback renders its terminal reason, not the fallback', () => {
  const dom = setup();
  try {
    const html = dom.window._rpCardHtml(failedRow(fallbackStamp()));
    assert.doesNotMatch(html, new RegExp(fallbackReason));
    assert.match(html, new RegExp(terminalHeadline));
  } finally { dom.window.close(); }
});

test('a stale non-fallback diagnostic is ignored once the run registered or started', () => {
  const dom = setup();
  try {
    const stale = { stage: 'queue-claim', reason: fallbackReason, registered: false, fallback: false };
    const started = [
      { metadata: { launchPreparation: stale }, extra: { reportStatus: 'Partial', reportSeenAt: '2026-09-24T10:00:00Z' } },
      { metadata: { launchPreparation: stale, worktreeRunIsolation: { worktreePath: 'C:/run-q12441' } }, extra: {} },
      { metadata: { launchPreparation: stale }, extra: { terminalReason: { state: 'FAILED', headline: terminalHeadline, evidence: { completionFacts: { processEnded: true } } } } },
      { metadata: { launchPreparation: { ...stale, registered: true } }, extra: {} },
    ];
    for (const { metadata, extra } of started) {
      const html = dom.window._rpCardHtml(failedRow(metadata, extra));
      assert.doesNotMatch(html, new RegExp(fallbackReason), JSON.stringify({ metadata, extra }));
      assert.match(html, new RegExp(terminalHeadline));
    }
  } finally { dom.window.close(); }
});

test('a real pre-registration failure stays the failed card headline', () => {
  const dom = setup();
  try {
    const reason = 'Setup Required: OpenCode has no stored authentication for openai.';
    const html = dom.window._rpCardHtml(failedRow(
      { launchPreparation: { stage: 'agent-harness', reason, registered: false, fallback: false, operatorMessage: { actionRequired: true, severity: 'warning' } } },
      { terminalReason: null, error: 'Failed' },
    ));
    assert.match(html, new RegExp(reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(html, /Something went wrong — expand to see the error/);
  } finally { dom.window.close(); }
});

test('a failed card whose Retry is hidden by an attributable commit names that commit visibly', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const source = name => {
    const start = dashboard.indexOf(`function ${name}(`);
    const end = dashboard.indexOf('\n}', start);
    assert.ok(start >= 0 && end > start, `${name} is defined in dashboard.html`);
    return dashboard.slice(start, end + 2);
  };
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  // eslint-disable-next-line no-new-func
  const notice = new Function('esc', `${source('_pdQueueRetryState')}\n${source('_pdQueueRetryHiddenNotice')}\nreturn _pdQueueRetryHiddenNotice;`)(esc);
  const commit = 'e64b7eb6b201bb8982a3140e213015275451edc5';
  const html = notice({ status: 'failed', retryable: false, attributableTaskCommit: commit });
  assert.match(html, /Retry hidden: this run already committed e64b7eb6 — recover it instead/);
  assert.match(html, new RegExp(`data-retry-hidden-commit="${commit}"`));
  assert.match(notice({ status: 'launch_failed', retryable: false, attributableTaskCommit: commit }), /Retry hidden/);
  assert.equal(notice({ status: 'failed', retryable: true, attributableTaskCommit: commit }), '', 'a retryable card shows its Retry button instead');
  assert.equal(notice({ status: 'failed', retryable: false, attributableTaskCommit: null }), '', 'no commit, no claim');
  assert.equal(notice({ status: 'completed', retryable: false, attributableTaskCommit: commit }), '');
});
