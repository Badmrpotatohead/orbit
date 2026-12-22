// Isolated Electron fixture: no Orbit server, visible windows, real mail or tickets.
const { app, BrowserWindow, WebContentsView, session } = require('electron');
const { pathToFileURL } = require('node:url');
const { join } = require('node:path');
const assert = require('node:assert/strict');

const root = process.argv[2];
app.setPath('userData', process.argv[3]);
app.disableHardwareAcceleration();
const origin = 'https://triage.studioanchor.app';
let embedded;
let parent;
let controller;
let posted = [];
let requests = [];
let nativePopups = [];
let onPopup;
const openedBrowser = [];
let approved = false;
class TestView extends WebContentsView {
  constructor(options) { super(options); embedded = this; }
}
class HiddenPopup extends BrowserWindow {
  constructor(options) { super({ ...options, show: false }); nativePopups.push(this); onPopup?.(this); }
}
function loaded(contents, action) {
  return new Promise((resolve, reject) => {
    const failed = (_event, code, description, _url, main) => {
      if (main !== false && code !== -3) { cleanup(); reject(new Error(`Fixture load failed: ${description}`)); }
    };
    const done = () => { cleanup(); resolve(); };
    const cleanup = () => { contents.removeListener('did-stop-loading', done); contents.removeListener('did-fail-load', failed); };
    contents.once('did-stop-loading', done);
    contents.on('did-fail-load', failed);
    action();
  });
}

app.whenReady().then(async () => {
  const { createTriageViewController, TRIAGE_PARTITION } = await import(pathToFileURL(join(root, 'electron/triage-view.js')).href);
  const isolated = session.fromPartition(TRIAGE_PARTITION);
  await isolated.protocol.handle('https', async request => {
    const url = new URL(request.url);
    requests.push({ path: url.pathname, method: request.method, cookie: Boolean(request.headers.get('cookie')) });
    if (url.origin !== origin) return new Response('Blocked fixture host', { status: 403 });
    if (url.pathname === '/orbit' && approved) {
      await isolated.cookies.set({ url: origin, name: 'fixture-session', value: 'synthetic', httpOnly: true, secure: true, sameSite: 'lax' });
      return new Response(null, { status: 302, headers: { Location: `${origin}/t/SA-TEST` } });
    }
    if (url.pathname === '/orbit') return new Response(`<!doctype html><a id="connect" target="_blank" href="/orbit/authorize?request=11111111-2222-4333-8444-555555555555">Connect Triage</a>`, { headers: { 'Content-Type': 'text/html' } });
    if (request.method === 'POST') {
      posted.push({ path: url.pathname, body: await request.text() });
      return Response.json({ ok: true });
    }
    return new Response(`<!doctype html><html><head><title>Synthetic Triage fixture</title></head><body>
      <a id="ticket" href="/t/SA-TEST">Report fixture</a><textarea id="reply">A synthetic draft</textarea>
      <button id="request" onclick="fetch('/fixture/fix',{method:'POST',body:'approved-by-test'})">Request fix</button>
      <button id="send" onclick="fetch('/fixture/reply',{method:'POST',body:document.getElementById('reply').value})">Send reply</button>
    </body></html>`, { headers: { 'Content-Type': 'text/html', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; frame-ancestors 'none'" } });
  });
  parent = new BrowserWindow({ show: false, width: 1200, height: 800, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  await parent.loadURL('data:text/html,<title>Hidden test host</title>');
  controller = createTriageViewController({ window: parent, WebContentsView: TestView, BrowserWindow: HiddenPopup, openExternal: async url => { openedBrowser.push(url); approved = true; }, onState: () => {} });
  controller.show({ x: 80, y: 100, width: 1000, height: 600 });
  if (embedded.webContents.isLoading()) await loaded(embedded.webContents, () => {});
  const remoteCapabilities = await embedded.webContents.executeJavaScript('({orbit:typeof window.orbit,require:typeof require,process:typeof process,topLevel:window.top===window})');
  assert.deepEqual(remoteCapabilities, { orbit: 'undefined', require: 'undefined', process: 'undefined', topLevel: true });
  assert.notEqual(embedded.webContents.session, session.defaultSession);
  assert.equal(embedded.webContents.getLastWebPreferences().sandbox, true);
  assert.equal(embedded.webContents.getLastWebPreferences().contextIsolation, true);
  assert.equal(new URL(embedded.webContents.getURL()).pathname, '/orbit');
  await embedded.webContents.executeJavaScript("document.getElementById('connect').click(); void 0");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(openedBrowser, [`${origin}/orbit/authorize?request=11111111-2222-4333-8444-555555555555`]);
  await loaded(embedded.webContents, () => controller.navigate({ action: 'connect' }));
  assert.equal(new URL(embedded.webContents.getURL()).pathname, '/t/SA-TEST');
  assert.equal((await session.defaultSession.cookies.get({ name: 'fixture-session' })).length, 0);
  assert.equal((await isolated.cookies.get({ name: 'fixture-session' }))[0].httpOnly, true);
  await embedded.webContents.executeJavaScript("document.getElementById('reply').value='Retained synthetic draft'");
  controller.hide();
  controller.show({ x: 80, y: 100, width: 1000, height: 600 });
  assert.equal(await embedded.webContents.executeJavaScript("document.getElementById('reply').value"), 'Retained synthetic draft');
  const attachmentCreated = new Promise(resolve => { onPopup = resolve; });
  await embedded.webContents.executeJavaScript("window.open('/api/files/attachments/11111111-2222-4333-8444-555555555555', '_blank'); void 0");
  const attachment = await attachmentCreated;
  if (attachment.webContents.isLoading()) await loaded(attachment.webContents, () => {});
  assert.equal(attachment.webContents.session, isolated, 'private image needs the Triage authentication session');
  assert.equal(await embedded.webContents.executeJavaScript("document.getElementById('reply').value"), 'Retained synthetic draft', 'attachment must not navigate away from the unsent reply');
  assert.equal(new URL(embedded.webContents.getURL()).pathname, '/t/SA-TEST');
  assert.equal(posted.length, 0, 'mode entry and switching must not send or request fixes');
  await embedded.webContents.executeJavaScript("fetch('/fixture/fix',{method:'POST',body:'approved-by-test'}).then(r=>r.json())");
  await embedded.webContents.executeJavaScript("fetch('/fixture/reply',{method:'POST',body:document.getElementById('reply').value}).then(r=>r.json())");
  assert.deepEqual(posted.map(r => r.path), ['/fixture/fix', '/fixture/reply']);
  await embedded.webContents.executeJavaScript("window.open('https://example.com/orbit/authorize?request=11111111-2222-4333-8444-555555555555', '_blank'); void 0");
  assert.equal(openedBrowser.length, 1);
  assert.equal(new URL(embedded.webContents.getURL()).origin, origin);
  assert.equal(JSON.stringify(controller.getState()).includes('synthetic-only'), false);
  assert.equal(parent.isVisible(), false);
  assert.equal(nativePopups.some(w => w.isVisible()), false);
  console.log(JSON.stringify({ ok: true, checks: ['real Chromium sandbox', 'top-level framing policy', 'isolated authenticated session', 'browser authorization and session redemption', 'retained draft across mode switch', 'private attachment preserves draft', 'no automatic business actions', 'same-origin requests', 'foreign sign-in rejected', 'no credential state', 'no visible windows'] }));
}).catch(error => {
  console.error(error.stack);
  process.exitCode = 1;
}).finally(() => {
  controller?.destroy();
  for (const popup of nativePopups) if (!popup.isDestroyed()) popup.destroy();
  if (parent && !parent.isDestroyed()) parent.destroy();
  app.exit(process.exitCode || 0);
});
