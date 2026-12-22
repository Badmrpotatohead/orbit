// Orbit demo mode — minimal headless-Chromium driver over the DevTools protocol
// (zero dependencies: Node's built-in WebSocket + fetch). Shared by
// scripts/demo-probe.mjs and scripts/demo-capture.mjs.
//
//   const b = await launchBrowser({ width: 1920, height: 1080 });
//   const m = await launchBrowser({ ...MOBILE_PROFILE, mobile: true });   // 390x844 @3x, touch, Android UA
//   await b.navigate('http://localhost:4873/?clean=1');
//   const png = await b.screenshot();           // Buffer
//   b.collected.failedRequests                  // HTTP >= 400 and network failures
//   await b.close();
//
// The browser uses a throwaway profile under <repo>/.orbit/tmp/ and is always
// killed by close().
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readdirSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function findChrome() {
  if (process.env.DEMO_CHROME && existsSync(process.env.DEMO_CHROME)) return process.env.DEMO_CHROME;
  const base = join(process.env.LOCALAPPDATA || '', 'ms-playwright');
  if (existsSync(base)) {
    const dirs = readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse();
    for (const d of dirs) {
      for (const rel of ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe', 'chrome-linux/chrome', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
        const p = join(base, d, rel);
        if (existsSync(p)) return p;
      }
    }
  }
  throw new Error('No Chromium found. Set DEMO_CHROME to a chrome executable.');
}

// Phone emulation used by `--mobile` in demo-probe.mjs / demo-capture.mjs: a 390x844 CSS-pixel
// viewport at 3x, touch input and an Android Chrome user agent (so the PWA sees a touch phone).
export const MOBILE_PROFILE = Object.freeze({ width: 390, height: 844, deviceScaleFactor: 3, platform: 'Linux armv8l' });
export const mobileUserAgent = (chromeVersion = '131.0.0.0') =>
  `Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Mobile Safari/537.36`;

// `mobile: true` additionally emulates a phone (mobile viewport, touch, Android UA). Off by default.
export async function launchBrowser({ width = 1600, height = 900, deviceScaleFactor = 1, mobile = false, userAgent = null, tmpRoot = join(ROOT, '.orbit', 'tmp') } = {}) {
  mkdirSync(tmpRoot, { recursive: true });
  const profile = mkdtempSync(join(tmpRoot, 'demo-browser-'));
  // Port 0: Chromium picks a free port and reports it in <profile>/DevToolsActivePort. A random port from a
  // small range could land on another run's browser (several probes run at once) and drive its page.
  const chrome = spawn(findChrome(), [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--hide-scrollbars', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });

  let ws;
  const close = async () => {
    try { ws && ws.close(); } catch { /* already closed */ }
    chrome.kill();
    await sleep(300);
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* profile still locked; lives under .orbit/tmp */ }
  };

  try {
    let target;
    let debugPort = null;
    for (let i = 0; i < 75 && !target; i++) {
      await sleep(200);
      try {
        if (!debugPort) {
          const port = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]);
          if (port > 0) debugPort = port;
        }
        if (!debugPort) continue;
        const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        target = list.find((t) => t.type === 'page');
      } catch { /* not up yet */ }
    }
    if (!target) throw new Error('Chromium did not expose a page target');

    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });

    let id = 0;
    const pending = new Map();
    const listeners = new Map();
    const requestUrls = new Map();
    const collected = { consoleErrors: [], failedRequests: [], logErrors: [], requests: [] };
    const on = (method, fn) => { (listeners.get(method) || listeners.set(method, []).get(method)).push(fn); };

    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
      const p = msg.params || {};
      switch (msg.method) {
        case 'Runtime.exceptionThrown':
          collected.consoleErrors.push(p.exceptionDetails?.exception?.description?.split('\n')[0] || p.exceptionDetails?.text);
          break;
        case 'Runtime.consoleAPICalled':
          if (p.type === 'error') collected.consoleErrors.push(p.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 300));
          break;
        case 'Network.requestWillBeSent':
          requestUrls.set(p.requestId, p.request.url);
          collected.requests.push(p.request.url); // every request URL, in order (build-demo.mjs measures the boot set from this)
          break;
        case 'Network.responseReceived':
          if (p.response.status >= 400) collected.failedRequests.push({ status: p.response.status, url: p.response.url, type: p.type });
          break;
        case 'Network.loadingFailed':
          // Aborted requests are normal (navigation, cancelled prefetch); everything else is a real failure.
          if (p.errorText !== 'net::ERR_ABORTED') collected.failedRequests.push({ failed: p.errorText, blocked: p.blockedReason, url: requestUrls.get(p.requestId) || p.requestId, type: p.type });
          break;
        case 'Log.entryAdded':
          // Covers CSP violations and "Failed to load resource" lines that never reach the JS console.
          if (p.entry.level === 'error') collected.logErrors.push({ source: p.entry.source, text: String(p.entry.text).slice(0, 300), url: p.entry.url });
          break;
        default:
      }
      for (const fn of listeners.get(msg.method) || []) fn(p);
    };

    const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.result?.exceptionDetails) return { __error: r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text };
      return r.result?.result?.value;
    };

    const setViewport = (w, h, dsf = 1) => send('Emulation.setDeviceMetricsOverride', mobile
      ? { width: w, height: h, deviceScaleFactor: dsf, mobile: true, screenWidth: w, screenHeight: h }
      : { width: w, height: h, deviceScaleFactor: dsf, mobile: false });
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Network.enable');
    await send('Log.enable');
    if (mobile) {
      const version = ((await send('Browser.getVersion')).result?.product || '').split('/')[1];
      await send('Network.setUserAgentOverride', { userAgent: userAgent || mobileUserAgent(version || undefined), platform: MOBILE_PROFILE.platform });
      await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    }
    await setViewport(width, height, deviceScaleFactor);

    // Resolves on the load event (or after `timeout`); callers add their own settle time.
    const navigate = async (url, { timeout = 60000 } = {}) => {
      let done;
      const loaded = new Promise((r) => { done = r; });
      on('Page.loadEventFired', () => done());
      await send('Page.navigate', { url });
      await Promise.race([loaded, sleep(timeout)]);
    };

    // clip: { x, y, width, height, scale } — scale > 1 renders more pixels than CSS pixels.
    const screenshot = async ({ format = 'png', quality = 90, clip } = {}) => {
      const params = { format };
      if (format === 'jpeg') params.quality = quality;
      if (clip) params.clip = { x: 0, y: 0, scale: 1, ...clip };
      const r = await send('Page.captureScreenshot', params);
      if (!r.result?.data) throw new Error(`screenshot failed: ${JSON.stringify(r.error || r)}`);
      return Buffer.from(r.result.data, 'base64');
    };

    return { send, evaluate, navigate, screenshot, setViewport, collected, close };
  } catch (e) {
    await close();
    throw e;
  }
}
