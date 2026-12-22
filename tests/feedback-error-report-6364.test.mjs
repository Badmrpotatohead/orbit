import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

import {
  prepareFeedbackDraft,
  prepareFeedbackLogSelection,
  redactFeedbackText,
} from '../src/feedback-report.js';

const SIGN_IN_SAVED_MESSAGE = 'Sign in to send reports; this one was saved on your computer.';

function feedbackHarness(fetchImpl) {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const modalStart = dashboard.indexOf('<div id="feedback-modal-overlay"');
  const modalEnd = dashboard.indexOf('<!-- ═══════════════════════════════════════════════════════════\n     CRASH BANNER', modalStart);
  assert.ok(modalStart >= 0 && modalEnd > modalStart, 'feedback modal markup is extractable');
  const dom = new JSDOM(`<!doctype html><body>${dashboard.slice(modalStart, modalEnd)}<div id="crash-banner"><span id="crash-banner-text"></span></div><div id="crash-modal-overlay"><div id="crash-modal-body"></div></div></body>`, {
    runScripts: 'outside-only',
    url: 'http://127.0.0.1/',
  });
  const modals = readFileSync(new URL('../src/modules/modals.js', import.meta.url), 'utf8');
  const scriptStart = modals.indexOf('// ── Feedback Modal');
  const scriptEnd = modals.indexOf('// ── New Prompt Modal', scriptStart);
  dom.window.fetch = fetchImpl;
  dom.window.showToast = () => {};
  dom.window.esc = (value) => String(value ?? '').replace(/[&<>"']/g, '');
  dom.window.console.warn = () => {};
  dom.window.eval(modals.slice(scriptStart, scriptEnd));
  const crashStart = dashboard.indexOf('// ── Crash Banner');
  const crashEnd = dashboard.indexOf('// ── Vault-Key Migration Banner', crashStart);
  dom.window.eval(dashboard.slice(crashStart, crashEnd));
  return dom;
}

test('feedback draft redacts user paths and secrets and preserves the crash-captured log selection', () => {
  const secret = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef';
  const draft = prepareFeedbackDraft({
    title: `Crash in /Users/chris/code-orbit with ${secret}`,
    description: `at /Users/chris/code-orbit/src/server.js\nAuthorization: Bearer abc123def456ghi789jkl012MNO`,
    includeRecentLog: { source: 'crash-report', content: `old-run-only ${secret}\nsecond line` },
  });
  assert.equal(draft.title.includes('/Users/chris'), false);
  assert.match(draft.title, /\[REDACTED:user-home\]/);
  assert.equal(draft.description.includes('abc123def456'), false);
  assert.match(draft.description, /\[REDACTED:user-home\]\/code-orbit\/src\/server\.js/);
  assert.equal(draft.includeRecentLog.source, 'crash-report');
  assert.match(draft.includeRecentLog.content, /old-run-only \[REDACTED:sk-key\]/);
  assert.equal(prepareFeedbackLogSelection(true), true, 'manual feedback retains live-log boolean behavior');
  assert.equal(redactFeedbackText('reading /Users/chris/.orbit/vault-key'), 'reading [REDACTED:orbit-path]');
});

test('prefilled report stays editable, sends only on confirmation, surfaces saved-local sign-in message, and copies the full report', async () => {
  const requests = [];
  const clipboard = [];
  const dom = feedbackHarness(async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ url, body });
    if (body?.draftOnly) {
      return { ok: true, json: async () => ({
        success: true,
        draft: prepareFeedbackDraft(body),
      }) };
    }
    return { ok: true, json: async () => ({ success: false, savedLocally: true, message: SIGN_IN_SAVED_MESSAGE }) };
  });
  Object.defineProperty(dom.window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text) => clipboard.push(text) },
  });

  dom.window.showCrashBanner([{
    timestamp: '2026-08-13T12:00:00.000Z',
    type: 'uncaughtException',
    error: { message: 'ENOSPC: no space left', stack: 'Error: ENOSPC\n at /Users/chris/code-orbit/src/server.js:1' },
    recentLog: 'captured-old-run raw',
  }]);
  dom.window.crashBannerViewDetails();
  assert.match(dom.window.document.getElementById('crash-modal-body').textContent, /Report this/);
  dom.window.reportCrashFromDetails(0);
  await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.draftOnly, true, 'opening prepares only; it does not submit feedback');
  assert.match(requests[0].body.description, /ENOSPC: no space left/);
  assert.match(requests[0].body.description, /src\/server\.js:1/);
  assert.equal(requests[0].body.includeRecentLog.content, 'captured-old-run raw');
  const description = dom.window.document.getElementById('feedback-description');
  assert.match(dom.window.document.getElementById('feedback-title').value, /ENOSPC: no space left/);
  assert.match(description.value, /ENOSPC: no space left/);
  assert.equal(description.value.includes('/Users/chris'), false);
  assert.match(description.value, /\[REDACTED:user-home\]/);
  description.value += '\nWhat I was doing: clicking Build.';
  description.dispatchEvent(new dom.window.Event('input'));
  assert.equal(dom.window.document.getElementById('feedback-include-log').checked, true);

  await dom.window.submitFeedback();
  assert.equal(requests.length, 2, 'submission occurs only after submitFeedback');
  assert.equal(requests[1].body.includeRecentLog.source, 'crash-report');
  assert.equal(requests[1].body.includeRecentLog.content, 'captured-old-run raw\n');
  assert.match(requests[1].body.description, /What I was doing/);
  assert.equal(requests[1].body.description.includes('/Users/chris'), false);
  assert.equal(dom.window.document.getElementById('feedback-error-msg').textContent, SIGN_IN_SAVED_MESSAGE);
  assert.notEqual(dom.window.document.getElementById('feedback-copy-fallback-btn').style.display, 'none');

  await dom.window.copyFeedbackReport();
  assert.equal(clipboard.length, 1);
  assert.match(clipboard[0], /What I was doing: clicking Build/);
  assert.match(clipboard[0], /captured-old-run/);
  dom.window.close();
});

test('manual feedback fields, screenshot, and live recent-log behavior remain unchanged', async () => {
  const requests = [];
  const dom = feedbackHarness(async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ url, body });
    if (url === '/api/feedback/recent-log-preview') {
      return { ok: true, json: async () => ({ ok: true, found: true, lineCount: 4 }) };
    }
    return { ok: true, json: async () => ({ success: true, issueUrl: '' }) };
  });
  await dom.window.openFeedbackModal();
  assert.equal(requests.length, 0);
  dom.window.document.getElementById('feedback-title').value = 'Manual bug';
  dom.window.document.getElementById('feedback-description').value = 'Manual description';
  dom.window._feedbackSetScreenshot('data:image/png;base64,YWJj');
  const checkbox = dom.window.document.getElementById('feedback-include-log');
  checkbox.checked = true;
  await dom.window.feedbackToggleRecentLog();
  await dom.window.submitFeedback();
  const submission = requests.find((request) => request.url === '/api/feedback');
  assert.deepEqual(submission.body, {
    type: 'bug',
    title: 'Manual bug',
    description: 'Manual description',
    screenshotBase64: 'YWJj',
    includeRecentLog: true,
  });
  dom.window.closeFeedbackModal();
  dom.window.close();
});

test('all required desktop error surfaces expose Report this actions', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /reportCrashFromDetails\(\$\{i\}\)[\s\S]{0,500}Report this/);
  assert.match(dashboard, /reportNeedsYouItem\(\$\{itemIndex\}\)[\s\S]{0,500}Report this/);
  assert.match(dashboard, /reportFailedRun\('\$\{esc\(slug\)\}', \$\{r\.id\}\)[\s\S]{0,500}Report this/);
});
