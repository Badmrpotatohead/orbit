import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { attachLaunchAttemptHistory, insertClaimedLaunchAttempt, recordLaunchAttemptOutcome } from '../src/launch-attempt-settlement.js';

test('recorded attempts drive the card and View launch error in both themes', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  for (let n = 1; n <= 5; n++) {
    insertClaimedLaunchAttempt(db, { queueRowId: 7, launchAttemptId: `attempt-${n}` });
    recordLaunchAttemptOutcome(db, { queueRowId: 7, launchAttemptId: `attempt-${n}`, outcome: 'launch_released',
      failureReason: 'preload crashed: <script>bad()</script>', failureStage: 'process_spawn' });
  }
  const [row] = attachLaunchAttemptHistory(db, [{ id: 7 }]);
  assert.equal(row.launchAttempts.length, 5);
  for (const theme of ['light', 'dark']) {
    const dom = new JSDOM(`<html data-theme="${theme}"><main id="rp-pipeline-content"></main></html>`, { runScripts: 'outside-only', url: 'http://localhost' });
    t.after(() => dom.window.close());
    const win = dom.window;
    win.setInterval = win.setTimeout = win.requestAnimationFrame = () => 0;
    win.fetch = async () => ({ ok: true, json: async () => ({}) });
    win.state = { statuses: [] }; win._pendingApprovals = new Set(); win._untrackedWarnings = new Map();
    win.esc = value => String(value ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
    win.escJsAttr = win.esc; win._helpIcon = win._persistedMsgHtml = () => '';
    for (const file of ['approval-submission.cjs', 'pipeline-item-contract.js', 'pipeline-action-policy.cjs', 'pipeline-store.js', 'slot-capacity.js', 'pipeline.js']) {
      win.eval(readFileSync(new URL(`../src/modules/${file}`, import.meta.url), 'utf8'));
    }
    win._rpDensityMode = 'advanced'; win._rpPipelineData = [];
    const item = { id: 'queued-fixture-7', queueRowId: 7, project: 'fixture', number: 8277,
      description: 'launch fixture', status: 'failed', section: 'history', metadata: {},
      terminalReason: { state: 'FAILED', headline: 'preload crashed', evidence: {} }, launchAttempts: row.launchAttempts,
      launchFailureCount: 99, directoryCount: 42 };
    const html = win._rpCardHtml(item);
    const container = win.document.createElement('div'); container.innerHTML = html;
    const history = container.querySelector('[data-rp-launch-attempt-history]');
    assert.ok(history, theme);
    assert.match(history.textContent, /Orbit tried 5 times; each launch crashed:/);
    assert.match(history.querySelector('summary').textContent, /View launch error/);
    assert.equal(history.querySelectorAll('li').length, 5);
    assert.equal(history.querySelectorAll('script').length, 0);
    assert.match(history.getAttribute('style'), /var\(--rp-surface\)/);
    const before = win._rpCardFingerprint(item);
    item.launchAttempts = [...item.launchAttempts, { attemptId: 'success', state: 'launch_succeeded' }];
    assert.notEqual(win._rpCardFingerprint(item), before);
    assert.match(win._rpLaunchAttemptHistoryHtml(item), /Orbit tried 6 times; 5 launches failed/);
  }
});

test('legacy rows without an attempt table do not invent launch history', () => {
  const db = new DatabaseSync(':memory:');
  try { assert.deepEqual(attachLaunchAttemptHistory(db, [{ id: 1 }])[0].launchAttempts, []); }
  finally { db.close(); }
});
