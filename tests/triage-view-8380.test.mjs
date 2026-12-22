import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createTriageViewController, hasTriageBlockingPanel, isAttachmentUrl, isTriageAttachmentUrl, isTriageAuthorizationUrl, isTriageUrl, TRIAGE_ORIGIN, TRIAGE_PARTITION } from '../electron/triage-view.js';

test('docked tools coexist with Triage while modal overlays still suspend it', () => {
  assert.equal(hasTriageBlockingPanel(new Set(['rp-pipeline', 'rp-review'])), false);
  assert.equal(hasTriageBlockingPanel(new Set(['rp-pipeline', 'settings'])), true);
  assert.equal(hasTriageBlockingPanel(new Set(['global-browser'])), true);
  assert.equal(hasTriageBlockingPanel(), false);
});

const ATTACHMENT_ID = '550e8400-e29b-41d4-a716-446655440000';

class FakeContents extends EventEmitter {
  constructor(sharedSession = null) { super(); this.urls = []; this.session = sharedSession || new EventEmitter(); this.session.setPermissionCheckHandler = (fn) => { this.session.checkPermission = fn; }; this.session.setPermissionRequestHandler = (fn) => { this.session.requestPermission = fn; }; this.closed = false; }
  isDestroyed() { return this.closed; }
  getURL() { return this.urls.at(-1) || ''; }
  canGoBack() { return this.urls.length > 1; }
  canGoForward() { return false; }
  loadURL(url) { this.urls.push(url); return Promise.resolve(); }
  setWindowOpenHandler(handler) { this.open = handler; }
  goBack() { this.urls.pop(); this.emit('did-navigate'); }
  reload() { this.reloads = (this.reloads || 0) + 1; }
  close() { this.closed = true; }
}

function fixture(openExternal) {
  const views = [];
  const popups = [];
  const states = [];
  const children = new Set();
  const sessions = new Map();
  const sessionFor = (partition) => {
    if (!sessions.has(partition)) sessions.set(partition, new EventEmitter());
    return sessions.get(partition);
  };
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    contentView: { addChildView: (view) => children.add(view), removeChildView: (view) => children.delete(view) },
    getContentBounds: () => ({ width: 1000, height: 800 }),
    webContents: { getZoomFactor: () => 1.25 },
  });
  class View {
    constructor(options) { this.options = options; this.webContents = new FakeContents(sessionFor(options.webPreferences.partition)); views.push(this); }
    setBounds(rect) { this.bounds = rect; }
  }
  class Popup {
    constructor(options) { this.options = options; this.webContents = new FakeContents(sessionFor(options.webPreferences.partition)); popups.push(this); }
    on() {}
    loadURL(url) { return this.webContents.loadURL(url); }
    isDestroyed() { return false; }
    close() {}
  }
  const controller = createTriageViewController({ window, WebContentsView: View, BrowserWindow: Popup, openExternal, onState: (s) => states.push(s) });
  return { controller, views, popups, states, children, window };
}

test('URL boundaries admit Triage pages and only exact attachment endpoints', () => {
  assert.equal(isTriageUrl(`${TRIAGE_ORIGIN}/t/SA-2?private=1`), true);
  assert.equal(isTriageUrl('https://triage.studioanchor.app.evil.test/'), false);
  assert.equal(isTriageUrl('http://triage.studioanchor.app/'), false);
  assert.equal(isTriageUrl('https://user:pass@triage.studioanchor.app/'), false);
  const authorization = `${TRIAGE_ORIGIN}/orbit/authorize?request=${ATTACHMENT_ID}`;
  assert.equal(isTriageAuthorizationUrl(authorization), true);
  for (const invalid of [authorization + '&extra=1', authorization + '#fragment', authorization + '&request=' + ATTACHMENT_ID, authorization.replace(ATTACHMENT_ID, 'invalid'), authorization.replace('https:', 'http:'), authorization.replace('/orbit/authorize', '/orbit/authorize/'), authorization.replace('https://', 'https://user@'), authorization.replace('https://', 'https://@'), authorization.replace('request=', '%72equest=')]) {
    assert.equal(isTriageAuthorizationUrl(invalid), false, invalid);
  }
  assert.equal(isAttachmentUrl('https://blc-app-one.vercel.app/api/bug-report?attachment=x&token=y'), true);
  assert.equal(isAttachmentUrl('https://app.blc.dance/api/bug-report?attachment=x&token=y'), true);
  assert.equal(isAttachmentUrl('https://app.blc.dance/api/bug-report'), false);
  assert.equal(isAttachmentUrl('https://blc-app-one.vercel.app/api/bug-report?attachment=x'), false);
  assert.equal(isAttachmentUrl('https://blc-app-one.vercel.app/'), false);
  assert.equal(isTriageAttachmentUrl(`${TRIAGE_ORIGIN}/api/files/attachments/${ATTACHMENT_ID}`), true);
  assert.equal(isTriageAttachmentUrl(`${TRIAGE_ORIGIN}/api/files/attachments/${ATTACHMENT_ID}?download=1`), true);
  assert.equal(isTriageAttachmentUrl(`${TRIAGE_ORIGIN}/api/files/attachments/${ATTACHMENT_ID}?other=1`), false);
  assert.equal(isTriageAttachmentUrl(`${TRIAGE_ORIGIN}/api/files/attachments/not-an-id`), false);
});

test('view stays isolated, navigation guard blocks foreign redirects, and state never exposes URL data', () => {
  const { controller, views, states, children, window } = fixture();
  controller.show({ x: 40, y: 20, width: 700, height: 600 });
  const view = views[0];
  assert.equal(view.options.webPreferences.partition, TRIAGE_PARTITION);
  assert.equal(view.options.webPreferences.sandbox, true);
  assert.equal(view.options.webPreferences.contextIsolation, true);
  assert.equal(view.options.webPreferences.nodeIntegration, false);
  assert.equal(view.webContents.session.checkPermission(), false);
  let granted = true;
  view.webContents.session.requestPermission(null, 'camera', (allowed) => { granted = allowed; });
  assert.equal(granted, false);
  assert.equal(view.webContents.getURL(), `${TRIAGE_ORIGIN}/orbit`);
  assert.equal(children.has(view), true);
  assert.deepEqual(view.bounds, { x: 50, y: 25, width: 875, height: 750 });
  controller.show({ x: 900, y: 700, width: 600, height: 500 });
  assert.deepEqual(view.bounds, { x: 999, y: 799, width: 1, height: 1 });
  const blocked = { prevented: false, preventDefault() { this.prevented = true; } };
  view.webContents.emit('will-redirect', blocked, 'https://evil.test/?token=secret');
  assert.equal(blocked.prevented, true);
  assert.equal(controller.getState().error, 'navigation_blocked');
  assert.equal(JSON.stringify(states).includes('secret'), false);
  const badFrame = { url: 'https://evil.test/frame', isMainFrame: false, prevented: false, preventDefault() { this.prevented = true; } };
  view.webContents.emit('will-frame-navigate', badFrame);
  assert.equal(badFrame.prevented, true);
  const turnstile = { url: 'https://challenges.cloudflare.com/cdn-cgi/challenge', isMainFrame: false, prevented: false, preventDefault() { this.prevented = true; } };
  view.webContents.emit('will-frame-navigate', turnstile);
  assert.equal(turnstile.prevented, false);
  const redirect = { prevented: false, preventDefault() { this.prevented = true; } };
  view.webContents.emit('will-redirect', redirect, 'https://challenges.cloudflare.com/cdn-cgi/challenge', false, false);
  assert.equal(redirect.prevented, false);
  view.webContents.emit('will-redirect', redirect, 'https://evil.test/frame', false, false);
  assert.equal(redirect.prevented, true);
  controller.setOverlay(true);
  assert.equal(children.has(view), false);
  controller.setOverlay(true); // A closes while B is still open in BrowserTabManager.
  assert.equal(children.has(view), false);
  controller.setOverlay(false);
  assert.equal(children.has(view), true);
  window.emit('hide');
  assert.equal(children.has(view), false);
  window.emit('show');
  assert.equal(children.has(view), true);
  window.emit('minimize');
  assert.equal(children.has(view), false);
  window.emit('restore');
  assert.equal(children.has(view), true);
  controller.hide();
  assert.equal(children.has(view), false);
  controller.destroy();
  assert.equal(view.webContents.closed, true);
});

test('browser connection replaces manual links; attachments and downloads remain private', () => {
  const { controller, views, popups } = fixture();
  controller.show({ x: 0, y: 0, width: 800, height: 600 });
  const content = views[0].webContents;
  controller.navigate({ action: 'sign-in-link', url: `${TRIAGE_ORIGIN}/api/auth/magic-link/verify?token=secret` });
  assert.equal(content.urls.length, 1, 'legacy credential IPC action is ignored');
  controller.navigate({ action: 'connect' });
  assert.equal(content.getURL(), `${TRIAGE_ORIGIN}/orbit`);
  const signIn = { prevented: false, preventDefault() { this.prevented = true; } };
  content.emit('will-redirect', signIn, `${TRIAGE_ORIGIN}/sign-in?next=/t/private`);
  assert.equal(signIn.prevented, true);
  assert.equal(content.getURL(), `${TRIAGE_ORIGIN}/orbit`);
  assert.deepEqual(content.open({ url: 'https://evil.test' }), { action: 'deny' });
  assert.deepEqual(content.open({ url: 'https://app.blc.dance/api/bug-report?attachment=1&token=secret' }), { action: 'deny' });
  assert.equal(popups.length, 1);
  const click = { prevented: false, preventDefault() { this.prevented = true; } };
  content.emit('will-navigate', click, 'https://blc-app-one.vercel.app/api/bug-report?attachment=1&token=secret');
  assert.equal(click.prevented, true);
  assert.equal(popups.length, 2);
  assert.equal(popups[0].options.webPreferences.nodeIntegration, false);
  assert.equal(popups[0].options.webPreferences.partition, 'persist:orbit-triage-attachments');
  assert.equal(popups[0].webContents.session.checkPermission(), false);
  const mainBeforeImage = content.getURL();
  const imageUrl = `${TRIAGE_ORIGIN}/api/files/attachments/${ATTACHMENT_ID}`;
  assert.deepEqual(content.open({ url: imageUrl }), { action: 'deny' });
  const privatePopup = popups[2];
  assert.equal(content.getURL(), mainBeforeImage, 'opening a thumbnail preserves the unsent ticket page');
  assert.equal(privatePopup.webContents.getURL(), imageUrl);
  assert.equal(privatePopup.options.webPreferences.partition, TRIAGE_PARTITION);
  assert.equal(privatePopup.webContents.session, content.session, 'private popup shares the signed-in session');
  const badRedirect = { prevented: false, preventDefault() { this.prevented = true; } };
  privatePopup.webContents.emit('will-redirect', badRedirect, 'https://evil.test/');
  assert.equal(badRedirect.prevented, true);
  let options = null;
  const item = { getURL: () => imageUrl, getFilename: () => 'evidence.png', setSaveDialogOptions: (value) => { options = value; } };
  content.session.emit('will-download', { preventDefault() { throw Error('unexpected cancellation'); } }, item, content);
  assert.deepEqual(options, { defaultPath: 'evidence.png' });
  options = null;
  content.session.emit('will-download', { preventDefault() { throw Error('unexpected cancellation'); } }, item, privatePopup.webContents);
  assert.deepEqual(options, { defaultPath: 'evidence.png' }, 'private popup uses the native Save dialog');
  controller.destroy();
});

test('only exact authorization popups from the connect page open the system browser', async () => {
  const opened = [];
  let finish;
  const { controller, views } = fixture(url => { opened.push(url); return new Promise(resolve => { finish = resolve; }); });
  controller.show({ x: 0, y: 0, width: 800, height: 600 });
  const content = views[0].webContents;
  const url = `${TRIAGE_ORIGIN}/orbit/authorize?request=${ATTACHMENT_ID}`;
  const popup = { url, disposition: 'foreground-tab', referrer: { url: `${TRIAGE_ORIGIN}/orbit` } };
  for (const invalid of [{ ...popup, url: url + '&extra=1' }, { ...popup, referrer: { url: 'https://evil.test/' } }, { ...popup, disposition: 'other' }]) content.open(invalid);
  assert.equal(opened.length, 0);
  assert.deepEqual(content.open(popup), { action: 'deny' });
  content.open(popup);
  await Promise.resolve();
  assert.deepEqual(opened, [url]);
  finish(); await new Promise(resolve => setImmediate(resolve));
  await content.loadURL(`${TRIAGE_ORIGIN}/t/SA-1`);
  content.open(popup);
  assert.equal(opened.length, 1);
  controller.destroy();
});

test('browser failures expose a generic retry message without leaking the request', async () => {
  const { controller, views, states } = fixture(() => Promise.reject(new Error('private url')));
  controller.show({ x: 0, y: 0, width: 800, height: 600 });
  views[0].webContents.open({ url: `${TRIAGE_ORIGIN}/orbit/authorize?request=${ATTACHMENT_ID}`, disposition: 'foreground-tab', referrer: { url: `${TRIAGE_ORIGIN}/orbit` } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(controller.getState().error, 'browser_open_failed');
  assert.equal(JSON.stringify(states).includes(ATTACHMENT_ID), false);
  controller.destroy();
});
