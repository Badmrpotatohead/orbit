import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dashboardPath = resolve(__dirname, '../src/dashboard.html');
const cssPath = resolve(__dirname, '../src/dashboard.css');
const statePath = resolve(__dirname, '../src/modules/state.js');
const dashboard = readFileSync(dashboardPath, 'utf8');
const css = readFileSync(cssPath, 'utf8');
const stateSource = readFileSync(statePath, 'utf8');

function notificationScriptSlice() {
  const start = dashboard.indexOf('function _getNotificationState()');
  const end = dashboard.indexOf('window.orbitNotifications =', start);
  assert.notEqual(start, -1, 'notification state helper should exist');
  assert.notEqual(end, -1, 'notification API boundary should exist');
  return dashboard.slice(start, end);
}

function toastScriptSlice() {
  const start = dashboard.indexOf('function showToast(msg, type, projectSlug, action)');
  const end = dashboard.indexOf('// ── Header notification area', start);
  assert.notEqual(start, -1, 'canonical toast helper should exist');
  assert.notEqual(end, -1, 'toast helper should end before header notifications');
  return dashboard.slice(start, end);
}

function createToastDom() {
  const dom = new JSDOM('<!doctype html><body><div id="titlebar-notification"></div></body>', { runScripts: 'dangerously' });
  const recorded = [];
  dom.window.orbitNotifications = {
    pushToast(message, type, options) {
      recorded.push({ message, type, options });
    },
  };
  dom.window.eval(toastScriptSlice());
  return { dom, recorded };
}

function createNotificationDom() {
  const dom = new JSDOM(`
    <!doctype html>
    <html>
      <body>
        <button class="notification-bell-btn" id="notification-bell-btn" type="button" aria-label="Notifications">
          <span class="material-symbols-outlined">notifications</span>
          <span id="notification-unread-badge" class="notification-unread-badge" hidden>0</span>
        </button>
      </body>
    </html>
  `, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
  });

  const { window } = dom;
  window.requestAnimationFrame = (fn) => {
    fn();
    return 1;
  };
  window.cancelAnimationFrame = () => {};
  window.orbitNotificationStore = {
    notifications: {
      items: [],
      panelOpen: false,
      showAgentCompletions: true,
    },
    _subs: new Map(),
    subscribe(key, fn) {
      if (!this._subs.has(key)) this._subs.set(key, new Set());
      this._subs.get(key).add(fn);
    },
    _notify(key) {
      for (const fn of this._subs.get(key) || []) fn(this);
    },
    setNotificationsPanelOpen(open) {
      const next = Boolean(open);
      if (this.notifications.panelOpen === next) return;
      this.notifications.panelOpen = next;
      this._notify('notifications');
    },
    markNotificationsRead() {
      let changed = false;
      this.notifications.items = this.notifications.items.map(item => {
        if (item.isRead) return item;
        changed = true;
        return { ...item, isRead: true };
      });
      if (changed) this._notify('notifications');
    },
    clearNotifications() {
      this.notifications.items = [];
      this._notify('notifications');
    },
    setNotificationAgentFilter(show) {
      this.notifications.showAgentCompletions = Boolean(show);
      this._notify('notifications');
    },
    isAgentCompletionNotification() {
      return false;
    },
  };

  window.eval(notificationScriptSlice());
  window.orbitNotificationStore.subscribe('notifications', () => {
    window.renderNotificationBell();
    window.renderNotificationPanel();
  });
  window._bindNotificationBellControls();
  window.renderNotificationBell();
  window.renderNotificationPanel();
  return dom;
}

test('notification state helper uses the store exported by state.js', () => {
  assert.match(dashboard, /window\.orbitNotificationStore/);
  assert.doesNotMatch(dashboard, /return window\._dashState && window\._dashState\.notifications \? window\._dashState : null;/);
});

test('notification bell is a non-drag titlebar click target', () => {
  assert.match(css, /\.notification-bell-btn\s*\{[\s\S]*-webkit-app-region:\s*no-drag;/);
});

test('notification bell click toggles the portal open and closed', () => {
  const dom = createNotificationDom();
  const { document, MouseEvent } = dom.window;
  const button = document.getElementById('notification-bell-btn');

  let clicks = 0;
  button.addEventListener('click', () => {
    clicks += 1;
  });

  button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.equal(clicks, 1);
  assert.equal(dom.window.orbitNotificationStore.notifications.panelOpen, true);
  assert.equal(document.getElementById('notification-portal-root')?.classList.contains('open'), true);
  assert.equal(document.getElementById('notification-portal-root')?.getAttribute('aria-hidden'), 'false');
  assert.equal(document.getElementById('notification-panel')?.classList.contains('open'), true);

  button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.equal(clicks, 2);
  assert.equal(dom.window.orbitNotificationStore.notifications.panelOpen, false);
  assert.equal(document.getElementById('notification-portal-root')?.classList.contains('open'), false);
  assert.equal(document.getElementById('notification-portal-root')?.getAttribute('aria-hidden'), 'true');
});

test('notification portal and panel z-index stay above dashboard content without global modal changes', () => {
  assert.match(css, /#notification-portal-root\s*\{[\s\S]*z-index:\s*10032;/);
  assert.match(css, /\.notification-panel\s*\{[\s\S]*z-index:\s*10033;/);
  assert.match(css, /#right-icon-strip\s*\{\s*z-index:\s*var\(--z-icon-strip\);\s*\}/);
  assert.match(css, /#right-panel-overlay\.open\s*\{[^}]*pointer-events:\s*auto;/);
});

test('deployment failure text strips ansi codes and keeps the final fatal line', () => {
  const dom = createNotificationDom();
  const { window } = dom;
  const log = [
    '\u001b[31mError:\u001b[0m initial build failed',
    'This is a noisy middle line',
    'Failed to deploy',
    'ReferenceError: prismaClient is not defined',
    '    at build (/app/build.js:1:1)',
  ].join('\n');

  assert.equal(window._deploymentRawErrorText(log), log);
  assert.equal(
    window._deploymentDisplayErrorText(log),
    'Failed to deploy — ReferenceError: prismaClient is not defined — at build (/app/build.js:1:1)'
  );
  assert.doesNotMatch(window._deploymentDisplayErrorText(log), /\u001b\[/);
  assert.doesNotMatch(window._deploymentDisplayErrorText(log), /initial build failed/);
});

test('deployment failure text surfaces the Prisma P1002 summary from the end of the log', () => {
  const dom = createNotificationDom();
  const { window } = dom;
  const log = [
    'Error: first attempt failed',
    'Retrying deployment',
    'Error: Prisma P1002: Timed out fetching a new connection from the database',
    '    at connect (/app/src/db.ts:42:11)',
  ].join('\n');

  const summary = window._deploymentDisplayErrorText(log);
  assert.match(summary, /P1002/);
  assert.match(summary, /Timed out fetching a new connection/);
  assert.doesNotMatch(summary, /first attempt failed/);
});

test('notification panel shows the complete stored message and repeat count', () => {
  const dom = createNotificationDom();
  const { window } = dom;
  const { document } = window;
  const state = window.orbitNotificationStore;
  const longMessage = `${'build log '.repeat(60)}${'x'.repeat(600)}`;

  state.notifications.items = [{
    type: 'error',
    message: longMessage,
    timestamp: new Date('2026-05-21T13:00:00Z'),
    isRead: false,
  }];
  window.renderNotificationBell();
  assert.equal(document.getElementById('notification-unread-badge').textContent, '1');
  assert.equal(document.getElementById('notification-unread-badge').hidden, false);
  window.renderNotificationPanel();

  const entry = document.querySelector('.notification-entry-message');
  assert.ok(entry, 'notification entry should render');
  assert.equal(entry.textContent, longMessage, 'rendered message should remain verbatim');

  state.notifications.items[0].repeatCount = 3;
  window.renderNotificationPanel();
  assert.match(document.querySelector('.notification-entry-time').textContent, /Repeated 3 times/);
  assert.equal(document.querySelector('.notification-copy-btn')?.textContent.trim(), 'content_copyCopy error');
});

test('card failures become self-contained redacted diagnostics while Needs You rows keep one home', () => {
  const dom = createNotificationDom();
  const { window } = dom;
  const failed = window._cardOperatorError({
    status: 'failed',
    project: 'orbit',
    projectName: 'Orbit',
    queueRowId: 6208,
    promptNumber: 6208,
    time: '2026-08-11T12:00:00.000Z',
    error: 'GitHub OAuth missing; password=hunter2; vault://github/oauth/client-secret',
  });
  assert.equal(failed.queueRowId, 6208);
  assert.equal(failed.promptNumber, 6208);
  assert.match(failed.cause, /password=\[redacted\]/);
  assert.match(failed.cause, /\[vault reference\]/);
  assert.equal(window._cardOperatorError({ status: 'pending_approval', reviewVerdict: 'NEEDS_FIX', error: 'fix me' }), null);
  assert.equal(window._cardOperatorError({ status: 'partial', terminalReason: { state: 'FINALIZING_BLOCKED', headline: 'conflict' } }), null);
  const pipelineOwned = window._cardOperatorError({
    status: 'completed',
    needsYouOwned: false,
    needsYouAdmission: { admitted: false, surface: 'pipeline' },
    needsAttentionKind: 'push_pending',
    needsAttentionConditionId: 'push-pending',
    needsAttentionReason: 'Push is still pending',
    needsAttentionActions: [{ type: 'retry-integration', queueRowId: 6209 }],
  });
  assert.match(pipelineOwned.cause, /Push is still pending/);
  assert.equal(pipelineOwned.conditionId, 'push-pending');
  assert.deepEqual(pipelineOwned.actions, [{ type: 'retry-integration', queueRowId: 6209 }]);
  const reportedPartial = window._cardOperatorError({
    status: 'completed',
    needsYouOwned: false,
    needsYouAdmission: { admitted: false, surface: 'pipeline' },
    needsAttentionKind: 'reported_partial',
    needsAttentionConditionId: 'reported-partial',
    needsAttentionReason: 'Partial result requires review',
    needsAttentionActions: [{ type: 'retry', queueRowId: 6210 }, { type: 'supersede', queueRowId: 6210 }],
  });
  assert.match(reportedPartial.cause, /Partial result requires review/);
  assert.equal(reportedPartial.conditionId, 'reported-partial');
  assert.equal(reportedPartial.actions.length, 2);

  const payload = window._operatorErrorCopyPayload({
    type: 'error',
    message: failed.message,
    timestamp: failed.timestamp,
    repeatCount: 2,
    meta: failed,
  });
  for (const label of ['Orbit error:', 'Cause:', 'Project:', 'Queue row: q6208', 'Prompt number: #6208', 'Timestamp:', 'Reference ID:', 'Occurrences: 2']) {
    assert.match(payload, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.doesNotMatch(payload, /hunter2|client-secret/);
});

test('notification state accepts authoritative occurrence counts without poll inflation', () => {
  const dom = new JSDOM('<!doctype html>', { runScripts: 'dangerously', url: 'http://localhost/' });
  dom.window.eval(stateSource);
  const state = dom.window.orbitNotificationStore;
  const input = { type: 'error', message: 'failed', dedupeKey: 'operator-error|q1|same', dedupeActive: true, occurrenceCount: 4 };
  state.addNotification(input);
  state.addNotification(input);
  assert.equal(state.notifications.items.length, 1);
  assert.equal(state.notifications.items[0].repeatCount, 4);
  state.notifications.items[0].isRead = true;
  state.addNotification({ ...input, occurrenceCount: 5, markUnreadOnRepeat: true });
  assert.equal(state.notifications.items[0].repeatCount, 5);
  assert.equal(state.notifications.items[0].isRead, false);
});

test('showToast records every severity once with its complete text and optional project metadata', () => {
  const { dom, recorded } = createToastDom();
  const longMessage = `Failure details:\n${'x'.repeat(800)}`;

  for (const type of ['error', 'warning', 'success', 'info']) {
    dom.window.showToast(longMessage, type, type === 'error' ? 'orbit' : undefined);
  }

  assert.equal(recorded.length, 4, 'each toast should have one canonical notification entry');
  assert.deepEqual(recorded.map(item => item.type), ['error', 'warning', 'success', 'info']);
  assert.ok(recorded.every(item => item.message === longMessage), 'toast text should not be shortened or rewritten');
  assert.equal(recorded[0].options.meta.projectSlug, 'orbit');
  assert.equal(Object.hasOwn(recorded[1].options, 'meta'), false, 'missing project metadata must not block storage');
});

test('error toasts use a readable, non-interactive portal above an active modal', () => {
  const { dom, recorded } = createToastDom();
  const { document } = dom.window;
  const modal = document.createElement('div');
  modal.id = 'save-to-docs-modal';
  modal.className = 'flex';
  document.body.appendChild(modal);

  const message = 'Remote Orbit node failed to save. Open Orbit there and try syncing again.';
  dom.window.showToast(message, 'error');

  const portal = document.getElementById('modal-error-notification-portal');
  assert.ok(portal, 'an error portal should be created outside the modal backdrop');
  assert.equal(portal.classList.contains('show'), true);
  assert.equal(portal.getAttribute('role'), 'alert');
  assert.equal(portal.getAttribute('aria-live'), 'assertive');
  assert.equal(portal.textContent, message, 'the complete actionable error should remain readable');
  assert.equal(portal.querySelector('button, [tabindex]'), null, 'the modal error surface must not add keyboard-interactive controls');
  assert.equal(document.getElementById('titlebar-notification').classList.contains('show'), false, 'the blurred titlebar layer must not duplicate the error');
  assert.equal(recorded.length, 1, 'routing an error into the modal portal still records it only once');
  assert.match(css, /#modal-error-notification-portal\s*\{[\s\S]*z-index:\s*2147483001;/);
  assert.match(css, /#modal-error-notification-portal\s*\{[\s\S]*pointer-events:\s*none;/);
});

test('notification state preserves full toast text and info severity after reload', () => {
  const message = `  Original toast text\n${'x'.repeat(500)}  `;
  const first = new JSDOM('<!doctype html>', { runScripts: 'dangerously', url: 'http://localhost/' });
  first.window.eval(stateSource);
  first.window.orbitNotificationStore.addNotification({ type: 'info', message, category: 'toast', source: 'toast' });
  first.window.orbitNotificationStore.addNotification({ type: 'info', message, category: 'toast', source: 'toast' });
  assert.equal(first.window.orbitNotificationStore.notifications.items.length, 1, 'identical toast events should collapse into one entry');
  assert.equal(first.window.orbitNotificationStore.notifications.items[0].repeatCount, 2);
  const persisted = first.window.localStorage.getItem('orbit.notifications.v1');

  const reloaded = new JSDOM('<!doctype html>', { runScripts: 'dangerously', url: 'http://localhost/' });
  reloaded.window.localStorage.setItem('orbit.notifications.v1', persisted);
  reloaded.window.eval(stateSource);
  const [notification] = reloaded.window.orbitNotificationStore.notifications.items;

  assert.equal(notification.type, 'info');
  assert.equal(notification.message, message);
  assert.equal(notification.repeatCount, 2);
});

test('prompt failures show title and terminal reason, and adjacent same-project failures collapse', () => {
  const dom = createNotificationDom();
  const { window } = dom;
  const now = Date.now();
  window.orbitNotificationStore.notifications.items = [
    { id: 'q3', type: 'error', category: 'prompt-failure', timestamp: new Date(now), isRead: false, meta: { projectName: 'Orbit', project: 'orbit', queueRowId: 3, promptNumber: '103', promptTitle: 'Add billing', reason: 'Tests failed' } },
    { id: 'q2', type: 'error', category: 'prompt-failure', timestamp: new Date(now - 1000), isRead: false, meta: { projectName: 'Orbit', project: 'orbit', queueRowId: 2, promptNumber: '102', promptTitle: 'Add auth', reason: 'Lint failed' } },
    { id: 'q-other', type: 'error', category: 'prompt-failure', timestamp: new Date(now - 2000), isRead: false, meta: { projectName: 'Canary', project: 'canary', queueRowId: 1, promptNumber: '9', promptTitle: 'Other work', reason: 'Runner stopped' } },
  ];
  window.renderNotificationPanel();
  assert.equal(window._notificationGroupRows(window.orbitNotificationStore.notifications.items).filter(row => row.kind === 'prompt-failure-group').length, 1);
  assert.equal(window.document.querySelectorAll('.notification-group').length, 1);
  assert.match(window.document.querySelector('.notification-group-summary').textContent, /2 failures/);
  window.document.querySelector('.notification-group').setAttribute('open', '');
  window.renderNotificationPanel();
  assert.match(window.document.querySelector('.notification-entry-message').textContent, /Add billing/);
  assert.match(window.document.querySelector('.notification-entry-message').textContent, /Tests failed/);
});

test('old notifications leave the live feed but remain in persisted history mode', () => {
  const dom = new JSDOM('<!doctype html>', { runScripts: 'dangerously', url: 'http://localhost/' });
  dom.window.eval(stateSource);
  const state = dom.window.orbitNotificationStore;
  state.addNotification({ type: 'error', category: 'prompt-failure', message: 'current failure', timestamp: new Date(), meta: { promptNumber: '2' } });
  state.addNotification({ type: 'error', category: 'prompt-failure', message: 'old failure', timestamp: new Date(Date.now() - (8 * 24 * 60 * 60 * 1000)), meta: { promptNumber: '1' } });
  assert.equal(state.getVisibleNotifications().length, 1);
  state.setNotificationsPanelOpen(true);
  assert.equal(state.notifications.items.find(item => item.message === 'current failure').isRead, true);
  state.setNotificationShowAllEvents(true);
  assert.equal(state.getVisibleNotifications().length, 2);
  assert.equal(JSON.parse(dom.window.localStorage.getItem('orbit.notifications.v1')).showAllEvents, true);
});
