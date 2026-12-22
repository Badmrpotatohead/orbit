/**
 * Own-computers-only headless browser test worker (template browser.test@1).
 *
 * Runs strictly for same-account jobs on a computer whose owner enabled the
 * Browser test worker. Launches a fresh headless Chromium/Edge/Chrome instance
 * with a disposable profile inside the per-job work directory, executes the
 * validated declarative run spec via Chrome DevTools Protocol, captures PNGs
 * and structured diagnostics, and freezes result.json + optional captures.zip
 * through Orbit's trusted packaging pipeline.
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import {
  closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, readSync, rmSync, writeFileSync, writeSync,
} from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import CDP from 'chrome-remote-interface';
import extractZip from 'extract-zip';
import { execFile } from '../managed-child-process.js';
import * as browserTest from '../jobs/templates/browser-test.js';
import { packageOutputs } from './packaging.js';
import { crc32, writeStoredZip } from './zip-store.js';

const STATIC_MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
});

const KEY_MAP = Object.freeze({
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Escape: { code: 'Escape', keyCode: 27 },
  Tab: { code: 'Tab', keyCode: 9 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  Shift: { code: 'ShiftLeft', keyCode: 16 },
  Control: { code: 'ControlLeft', keyCode: 17 },
  Alt: { code: 'AltLeft', keyCode: 18 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
});

const MAX_ZIP32 = 0xffffffff - 1024 * 1024;
const MAX_BUNDLE_FILES = 4096;

export function findBrowserExecutable(platform = process.platform, env = process.env) {
  const override = String(env?.ORBIT_BROWSER_TEST_EXE || '').trim();
  if (override && existsSync(override)) return override;
  const candidates = platform === 'win32'
    ? [
        join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        join(env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        join(env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        ...(env.LOCALAPPDATA ? [
          join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        ] : []),
      ]
    : platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : [
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/microsoft-edge',
        ];
  return candidates.find(candidate => existsSync(candidate)) || null;
}

function walkRegularFiles(rootDir, currentDir = rootDir, list = []) {
  for (const name of readdirSync(currentDir).sort()) {
    const full = join(currentDir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      walkRegularFiles(rootDir, full, list);
    } else if (st.isFile()) {
      const rel = relative(rootDir, full).split(sep).join('/');
      if (!rel || rel.startsWith('/') || rel.includes('..')) continue;
      list.push({ path: full, name: rel, size: st.size });
      if (list.length > MAX_BUNDLE_FILES) {
        throw Object.assign(new Error(`Site directory exceeds ${MAX_BUNDLE_FILES} files.`), { code: 'unsupported_input' });
      }
    }
  }
  return list;
}

/**
 * Pack a local static build folder (for example dist/) into a standard stored
 * ZIP archive with forward-slash relative paths so the remote worker can serve
 * it locally. Skips symlinks and enforces maxBytes.
 */
export function zipDirectoryTree(dirPath, destination, maxBytes = browserTest.maxSiteBytes, { include = () => true, reproducible = false } = {}) {
  const root = resolve(String(dirPath || ''));
  let st;
  try { st = lstatSync(root); } catch {
    throw Object.assign(new Error(`Site directory does not exist: ${root}`), { code: 'input_missing' });
  }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw Object.assign(new Error(`Site directory must be a regular folder: ${root}`), { code: 'unsupported_input' });
  }
  const files = walkRegularFiles(root).filter(file => include(file.name));
  if (files.length === 0) {
    throw Object.assign(new Error('Site directory is empty.'), { code: 'unsupported_input' });
  }
  // Identical Unreal inputs must produce the same digest on a retry.
  const now = reproducible ? new Date(1980, 0, 1) : new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
  const day = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const out = openSync(destination, 'wx', 0o600);
  const central = [];
  let offset = 0;
  const write = (buffer) => {
    let written = 0;
    while (written < buffer.length) written += writeSync(out, buffer, written, buffer.length - written);
    offset += buffer.length;
    if (offset > maxBytes || offset > MAX_ZIP32) {
      throw Object.assign(new Error(`Site bundle exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`), { code: 'input_too_large' });
    }
  };
  try {
    for (const file of files) {
      const fd = openSync(file.path, 'r');
      let data;
      try {
        const size = fstatSync(fd).size;
        if (offset + size > maxBytes) {
          throw Object.assign(new Error(`Site bundle exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`), { code: 'input_too_large' });
        }
        data = Buffer.allocUnsafe(size);
        let read = 0;
        while (read < size) {
          const n = readSync(fd, data, read, size - read, read);
          if (n === 0) throw new Error('file shrank while zipping');
          read += n;
        }
      } finally {
        closeSync(fd);
      }
      const nameBytes = Buffer.from(file.name, 'utf8');
      const crc = crc32(data);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x0800, 6);
      local.writeUInt16LE(0, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(day, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBytes.length, 26);
      local.writeUInt16LE(0, 28);
      const headerOffset = offset;
      write(local);
      write(nameBytes);
      write(data);
      central.push({ nameBytes, crc, size: data.length, headerOffset });
    }
    const start = offset;
    for (const entry of central) {
      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE(20, 4);
      header.writeUInt16LE(20, 6);
      header.writeUInt16LE(0x0800, 8);
      header.writeUInt16LE(0, 10);
      header.writeUInt16LE(time, 12);
      header.writeUInt16LE(day, 14);
      header.writeUInt32LE(entry.crc, 16);
      header.writeUInt32LE(entry.size, 20);
      header.writeUInt32LE(entry.size, 24);
      header.writeUInt16LE(entry.nameBytes.length, 28);
      header.writeUInt32LE(0, 38);
      header.writeUInt32LE(entry.headerOffset, 42);
      write(header);
      write(entry.nameBytes);
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(central.length, 8);
    end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(offset - start, 12);
    end.writeUInt32LE(start, 16);
    write(end);
  } finally {
    closeSync(out);
  }
  return { path: destination, bytes: offset, files: central.length };
}

export async function startStaticBundleServer(rootDir) {
  const root = resolve(rootDir);
  const server = createServer((req, res) => {
    try {
      const urlPath = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      const decoded = decodeURIComponent(urlPath);
      const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
      let target = resolve(root, rel);
      if (target !== root && !target.startsWith(`${root}${sep}`)) {
        res.writeHead(403); res.end('Forbidden'); return;
      }
      if (existsSync(target) && lstatSync(target).isDirectory()) {
        target = join(target, 'index.html');
      }
      if (!existsSync(target) || lstatSync(target).isSymbolicLink() || !lstatSync(target).isFile()) {
        res.writeHead(404); res.end('Not found'); return;
      }
      const data = readFileSync(target);
      const mime = STATIC_MIME[extname(target).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime, 'Content-Length': data.length, 'Cache-Control': 'no-store' });
      res.end(data);
    } catch {
      res.writeHead(400); res.end('Bad request');
    }
  });
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ok);
  });
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise(ok => server.close(() => ok())),
  };
}

function killProcessTree(child) {
  if (!child || !child.pid) return Promise.resolve();
  if (process.platform === 'win32') {
    return new Promise(ok => {
      execFile('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true, timeout: 10_000 }, () => ok());
    });
  }
  try { child.kill('SIGKILL'); } catch { /* already dead */ }
  return Promise.resolve();
}

function launchHeadlessBrowser(browserExe, profileDir, timeoutMs = 20_000) {
  return new Promise((ok, fail) => {
    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-component-update',
      '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
      '--enable-unsafe-swiftshader',
      '--window-size=1280,720',
      'about:blank',
    ];
    const child = spawn(browserExe, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void killProcessTree(child);
      fail(new Error(`Headless browser did not open DevTools port within ${timeoutMs}ms: ${stderr.slice(-400)}`));
    }, timeoutMs);
    timer.unref?.();

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) fail(err); else ok(val);
    };
    child.stderr.on('data', chunk => {
      stderr += chunk.toString('utf8');
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr);
      if (match) finish(null, { child, port: Number(match[1]) });
    });
    child.once('error', error => finish(error));
    child.once('exit', code => finish(new Error(`Headless browser exited early (${code}): ${stderr.slice(-400)}`)));
  });
}

function keyMeta(key) {
  if (KEY_MAP[key]) return { key: KEY_MAP[key].key || key, code: KEY_MAP[key].code, keyCode: KEY_MAP[key].keyCode, text: KEY_MAP[key].text };
  if (key.length === 1) {
    const upper = key.toUpperCase();
    const isLetter = /^[A-Z]$/.test(upper);
    const isDigit = /^[0-9]$/.test(key);
    return {
      key,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${key}` : '',
      keyCode: upper.charCodeAt(0),
      text: key,
    };
  }
  return { key, code: key, keyCode: 0 };
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((ok, fail) => {
    if (signal?.aborted) { fail(Object.assign(new Error('Browser test cancelled.'), { code: 'cancelled' })); return; }
    let timer = null;
    const onAbort = () => { clearTimeout(timer); fail(Object.assign(new Error('Browser test cancelled.'), { code: 'cancelled' })); };
    timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); ok(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function evalInPage(Runtime, expression) {
  const res = await Runtime.evaluate({ expression, awaitPromise: true, returnByValue: true });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Page evaluation failed');
  }
  return res.result?.value;
}

const DOM_AUDIT_EXPRESSION = `(() => {
  const vw = window.innerWidth, vh = window.innerHeight;
  const overflowX = Math.max(0, Math.round(document.documentElement.scrollWidth - vw));
  const overflowY = Math.max(0, Math.round(document.documentElement.scrollHeight - vh));
  const offscreen = [];
  const clipped = [];
  const smallTouch = [];
  const nodes = Array.from(document.querySelectorAll('button, a, input, select, [role="button"]'));
  for (const el of nodes) {
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const label = (el.textContent || el.getAttribute('aria-label') || el.id || el.tagName).trim().slice(0, 48);
    if (r.right > vw + 2 || r.left < -2 || r.bottom > vh + 2 || r.top < -2) {
      offscreen.push({ label, left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) });
    }
    if (el.scrollHeight > el.clientHeight + 3 || el.scrollWidth > el.clientWidth + 3) {
      clipped.push({ label, clientW: el.clientWidth, scrollW: el.scrollWidth, clientH: el.clientHeight, scrollH: el.scrollHeight });
    }
    if (vw <= 500 && (r.width < 40 || r.height < 40)) {
      smallTouch.push({ label, width: Math.round(r.width), height: Math.round(r.height) });
    }
  }
  return { viewport: { vw, vh }, overflowX, overflowY, interactiveCount: nodes.length, offscreen: offscreen.slice(0, 20), clipped: clipped.slice(0, 20), smallTouch: smallTouch.slice(0, 20) };
})()`;

const WEBGL_INFO_EXPRESSION = `(() => {
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    if (!gl) return { supported: false };
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return {
      supported: true,
      vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
      renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
    };
  } catch (e) {
    return { supported: false, error: String(e?.message || e) };
  }
})()`;

function resolveRunUrl(target, serverBaseUrl, specBaseUrl) {
  if (target.url) return target.url;
  const base = serverBaseUrl || specBaseUrl;
  if (!base) throw new Error('No baseUrl or site bundle available to resolve relative path.');
  return new URL(target.path || '/', base).href;
}

async function navigateAndWait(client, url, waitUntil, timeoutMs, signal) {
  const { Page, Network } = client;
  let inflight = 0;
  let loadFired = false;
  let dclFired = false;
  let idleTimer = null;
  let settled = false;

  return new Promise((ok, fail) => {
    const cleanups = [];
    let timeout = null;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (idleTimer) clearTimeout(idleTimer);
      for (const off of cleanups) { try { off(); } catch {} }
      if (err) fail(err); else ok();
    };
    const checkIdle = () => {
      if (waitUntil !== 'networkidle' || !loadFired) return;
      if (idleTimer) clearTimeout(idleTimer);
      if (inflight <= 0) idleTimer = setTimeout(() => finish(), 500);
    };
    const onLoad = () => {
      loadFired = true;
      if (waitUntil === 'load') finish();
      else checkIdle();
    };
    const onDcl = () => {
      dclFired = true;
      if (waitUntil === 'domcontentloaded') finish();
    };
    const onReq = () => { inflight += 1; if (idleTimer) clearTimeout(idleTimer); };
    const onDone = () => { inflight = Math.max(0, inflight - 1); checkIdle(); };
    const onAbort = () => finish(Object.assign(new Error('Browser test cancelled.'), { code: 'cancelled' }));

    Page.loadEventFired(onLoad);
    Page.domContentEventFired(onDcl);
    Network.requestWillBeSent(onReq);
    Network.loadingFinished(onDone);
    Network.loadingFailed(onDone);
    signal?.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => signal?.removeEventListener('abort', onAbort));

    timeout = setTimeout(() => {
      if (loadFired || dclFired) finish();
      else finish(new Error(`Navigation to ${url} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    Page.navigate({ url }).catch(finish);
  });
}

function summarizeNetwork(records, topN = 15) {
  const list = Array.from(records.values());
  let totalTransferBytes = 0;
  let totalDecodedBytes = 0;
  for (const item of list) {
    totalTransferBytes += item.transferBytes || 0;
    totalDecodedBytes += item.decodedBytes || 0;
  }
  const topAssets = [...list]
    .sort((a, b) => (b.decodedBytes || b.transferBytes || 0) - (a.decodedBytes || a.transferBytes || 0))
    .slice(0, topN)
    .map(item => ({
      url: item.url,
      type: item.type || 'Other',
      status: item.status || 0,
      transferBytes: item.transferBytes || 0,
      decodedBytes: item.decodedBytes || 0,
    }));
  return { requestCount: list.length, totalTransferBytes, totalDecodedBytes, topAssets };
}

async function runSingleScenario({ port, run, serverBaseUrl, specBaseUrl, capturesDir, signal }) {
  const startedAt = Date.now();
  const target = await CDP.New({ port, url: 'about:blank' });
  const client = await CDP({ port, target: target.id });
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  const requests = new Map();
  const stepResults = [];
  const screenshots = [];

  try {
    const { Page, Runtime, Network, Log, Emulation, Input } = client;
    await Promise.all([Page.enable(), Runtime.enable(), Network.enable(), Log.enable()]);
    await Network.setCacheDisabled({ cacheDisabled: true });

    const vp = run.viewport;
    await Emulation.setDeviceMetricsOverride({
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: vp.deviceScaleFactor,
      mobile: vp.isMobile,
    });
    if (vp.hasTouch) await Emulation.setTouchEmulationEnabled({ enabled: true });

    Runtime.consoleAPICalled(({ type, args }) => {
      if (type === 'error' || type === 'assert') {
        const text = (args || []).map(a => a.value ?? a.description ?? '').join(' ').slice(0, 500);
        if (consoleErrors.length < 50) consoleErrors.push(text);
      }
    });
    Log.entryAdded(({ entry }) => {
      if (entry?.level === 'error' && consoleErrors.length < 50) {
        consoleErrors.push(String(entry.text || '').slice(0, 500));
      }
    });
    Runtime.exceptionThrown(({ exceptionDetails }) => {
      if (pageErrors.length < 50) {
        pageErrors.push(String(exceptionDetails?.exception?.description || exceptionDetails?.text || 'Exception').slice(0, 500));
      }
    });
    Network.requestWillBeSent(({ requestId, request, type }) => {
      requests.set(requestId, { url: request.url, type: type || 'Other', status: 0, transferBytes: 0, decodedBytes: 0 });
    });
    Network.responseReceived(({ requestId, response, type }) => {
      const rec = requests.get(requestId) || { url: response.url, type: type || 'Other', transferBytes: 0, decodedBytes: 0 };
      rec.status = response.status;
      rec.type = type || rec.type;
      const cl = Number(response.headers?.['content-length'] || response.headers?.['Content-Length'] || 0);
      if (cl > 0) rec.decodedBytes = cl;
      requests.set(requestId, rec);
      if (response.status >= 400 && failedRequests.length < 50) {
        failedRequests.push({ url: response.url, status: response.status });
      }
    });
    Network.loadingFinished(({ requestId, encodedDataLength }) => {
      const rec = requests.get(requestId);
      if (rec) {
        rec.transferBytes = Math.max(rec.transferBytes, Number(encodedDataLength) || 0);
        if (!rec.decodedBytes) rec.decodedBytes = rec.transferBytes;
      }
    });
    Network.loadingFailed(({ requestId, errorText, canceled }) => {
      if (canceled) return;
      const rec = requests.get(requestId);
      if (failedRequests.length < 50) {
        failedRequests.push({ url: rec?.url || requestId, error: errorText || 'failed' });
      }
    });

    const initialUrl = resolveRunUrl(run, serverBaseUrl, specBaseUrl);
    await navigateAndWait(client, initialUrl, run.waitUntil, run.timeoutMs, signal);
    const loadMs = Date.now() - startedAt;
    const webgl = await evalInPage(Runtime, WEBGL_INFO_EXPRESSION).catch(() => null);

    for (const [index, step] of run.steps.entries()) {
      if (signal?.aborted) throw Object.assign(new Error('Browser test cancelled.'), { code: 'cancelled' });
      switch (step.action) {
        case 'goto': {
          const nextUrl = resolveRunUrl(step, serverBaseUrl, specBaseUrl);
          await navigateAndWait(client, nextUrl, step.waitUntil, step.timeoutMs, signal);
          stepResults.push({ index, action: 'goto', url: nextUrl });
          break;
        }
        case 'wait': {
          await sleep(step.ms, signal);
          break;
        }
        case 'waitForSelector': {
          const deadline = Date.now() + step.timeoutMs;
          let found = false;
          while (Date.now() < deadline) {
            found = await evalInPage(Runtime, `(() => {
              const el = document.querySelector(${JSON.stringify(step.selector)});
              if (!el) return false;
              if (!${step.visible}) return true;
              const s = getComputedStyle(el);
              const r = el.getBoundingClientRect();
              return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
            })()`);
            if (found) break;
            await sleep(150, signal);
          }
          if (!found) throw new Error(`waitForSelector timed out: ${step.selector}`);
          stepResults.push({ index, action: 'waitForSelector', selector: step.selector, ok: true });
          break;
        }
        case 'click': {
          let x = step.x;
          let y = step.y;
          if (step.selector) {
            const box = await evalInPage(Runtime, `(() => {
              const el = document.querySelector(${JSON.stringify(step.selector)});
              if (!el) return null;
              el.scrollIntoView({ block: 'center', inline: 'center' });
              const r = el.getBoundingClientRect();
              return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
            })()`);
            if (!box) throw new Error(`click selector not found: ${step.selector}`);
            x = box.x; y = box.y;
          }
          await Input.dispatchMouseEvent({ type: 'mouseMoved', x, y });
          await Input.dispatchMouseEvent({ type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
          await Input.dispatchMouseEvent({ type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
          stepResults.push({ index, action: 'click', ...(step.selector ? { selector: step.selector } : { x, y }) });
          break;
        }
        case 'type': {
          if (step.selector) {
            await evalInPage(Runtime, `(() => { const el = document.querySelector(${JSON.stringify(step.selector)}); if (el) el.focus(); })()`);
          }
          await Input.insertText({ text: step.text });
          stepResults.push({ index, action: 'type', length: step.text.length });
          break;
        }
        case 'keyDown':
        case 'keyUp':
        case 'keyPress': {
          const meta = keyMeta(step.key);
          const payload = { key: meta.key, code: step.code || meta.code, windowsVirtualKeyCode: step.keyCode ?? meta.keyCode };
          if (step.action === 'keyDown' || step.action === 'keyPress') {
            await Input.dispatchKeyEvent({ type: 'keyDown', ...payload, ...(meta.text ? { text: meta.text } : {}) });
          }
          if (step.action === 'keyUp' || step.action === 'keyPress') {
            await Input.dispatchKeyEvent({ type: 'keyUp', ...payload });
          }
          break;
        }
        case 'holdKeys': {
          const metas = step.keys.map(keyMeta);
          for (const m of metas) {
            await Input.dispatchKeyEvent({ type: 'keyDown', key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode });
          }
          try {
            await sleep(step.ms, signal);
          } finally {
            for (const m of metas) {
              await Input.dispatchKeyEvent({ type: 'keyUp', key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode }).catch(() => {});
            }
          }
          break;
        }
        case 'scroll': {
          await evalInPage(Runtime, `window.scrollTo(${Number(step.x) || 0}, ${Number(step.y) || 0})`);
          break;
        }
        case 'evaluate': {
          const value = await evalInPage(Runtime, step.expression);
          stepResults.push({ index, action: 'evaluate', ...(step.name ? { name: step.name } : {}), value });
          break;
        }
        case 'domAudit': {
          const value = await evalInPage(Runtime, DOM_AUDIT_EXPRESSION);
          stepResults.push({ index, action: 'domAudit', ...(step.name ? { name: step.name } : {}), value });
          break;
        }
        case 'networkSummary': {
          stepResults.push({ index, action: 'networkSummary', ...(step.name ? { name: step.name } : {}), value: summarizeNetwork(requests, step.topN) });
          break;
        }
        case 'screenshot': {
          const { data } = await Page.captureScreenshot({ format: 'png', captureBeyondViewport: step.fullPage === true });
          const buffer = Buffer.from(data, 'base64');
          const outPath = join(capturesDir, step.name);
          writeFileSync(outPath, buffer);
          screenshots.push({ name: step.name, bytes: buffer.length, path: outPath });
          stepResults.push({ index, action: 'screenshot', name: step.name, bytes: buffer.length });
          break;
        }
      }
    }

    return {
      name: run.name,
      url: initialUrl,
      viewport: vp,
      loadMs,
      durationMs: Date.now() - startedAt,
      webgl,
      consoleErrors,
      pageErrors,
      failedRequests,
      network: summarizeNetwork(requests, 15),
      steps: stepResults,
      screenshots: screenshots.map(({ name, bytes }) => ({ name, bytes })),
      _screenshotFiles: screenshots,
    };
  } finally {
    try { await client.close(); } catch { /* closing */ }
    try { await CDP.Close({ port, id: target.id }); } catch { /* closed */ }
  }
}

export async function runBrowserTestJob({
  jobId,
  jobDir,
  artifactsDir,
  params,
  signal = null,
  maxRuntimeSec = browserTest.maxRuntimeSec,
  browserExe = findBrowserExecutable(),
  log = () => {},
}) {
  if (!browserExe || !existsSync(browserExe)) {
    throw Object.assign(new Error('No supported Chrome, Edge, or Chromium browser was found on this computer.'), { code: 'browser_unavailable' });
  }
  const validParams = browserTest.validateParams(params);
  const inDir = join(jobDir, 'in');
  const workDir = join(jobDir, 'work');
  const outDir = join(jobDir, 'out');
  const profileDir = join(workDir, 'profile');
  const capturesDir = join(workDir, 'captures');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(capturesDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  const specRaw = JSON.parse(readFileSync(join(inDir, browserTest.specInputName), 'utf8'));
  const spec = browserTest.validateSpec(specRaw, { hasSiteBundle: validParams.hasSiteBundle });

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const deadlineTimer = setTimeout(() => controller.abort(), Math.max(10, maxRuntimeSec) * 1000);
  deadlineTimer.unref?.();

  let staticServer = null;
  let browser = null;
  const startedAt = Date.now();
  try {
    if (validParams.hasSiteBundle) {
      const siteDir = join(workDir, 'site');
      mkdirSync(siteDir, { recursive: true });
      await extractZip(join(inDir, browserTest.siteInputName), { dir: resolve(siteDir) });
      staticServer = await startStaticBundleServer(siteDir);
    }

    log(`[compute:browser] starting headless browser for job ${jobId} (${spec.runs.length} run(s))`);
    browser = await launchHeadlessBrowser(browserExe, profileDir);
    const onAbortKill = () => { void killProcessTree(browser.child); };
    controller.signal.addEventListener('abort', onAbortKill, { once: true });

    const runReports = [];
    const allScreenshots = [];
    for (const run of spec.runs) {
      if (controller.signal.aborted) throw Object.assign(new Error('Browser test cancelled or timed out.'), { code: 'cancelled' });
      const report = await runSingleScenario({
        port: browser.port,
        run,
        serverBaseUrl: staticServer?.baseUrl || null,
        specBaseUrl: spec.baseUrl || null,
        capturesDir,
        signal: controller.signal,
      });
      allScreenshots.push(...report._screenshotFiles);
      delete report._screenshotFiles;
      runReports.push(report);
    }

    const summary = {
      ok: true,
      template: browserTest.templateKey,
      label: validParams.label,
      durationMs: Date.now() - startedAt,
      screenshotCount: allScreenshots.length,
      runs: runReports,
    };
    writeFileSync(join(outDir, 'result.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    if (allScreenshots.length > 0) {
      writeStoredZip(join(outDir, 'captures.zip'), allScreenshots.map(s => ({ path: s.path, name: s.name })));
    }
    const packaged = await packageOutputs({
      outDir,
      artifactsDir,
      expected: browserTest.expectedOutputs(),
      launcherListing: null,
    });
    return { jobId, result: { ok: true }, ...packaged };
  } finally {
    clearTimeout(deadlineTimer);
    signal?.removeEventListener('abort', onParentAbort);
    if (browser?.child) await killProcessTree(browser.child);
    if (staticServer) await staticServer.close();
    try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
}
