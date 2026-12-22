import { spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const helpersDir = dirname(fileURLToPath(import.meta.url));
export const repoRoot = dirname(dirname(helpersDir));
export const mobileRoot = join(repoRoot, 'orbit-mobile');
export const mobileDist = join(mobileRoot, 'dist');

const CONTENT_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
});

// Bare require() — not `module.require` — is the unresolved Node loader that
// crashes Chromium with "require is not defined".
export const BARE_REQUIRE_RE = /(?:^|[^.\w$])require\s*\(/;
export const NODE_GLOBAL_RE = /\b(?:__dirname|__filename)\b/;

export function scanJsForNodeOnlyGlobals(source) {
  const hits = [];
  if (BARE_REQUIRE_RE.test(source)) hits.push('require(');
  if (NODE_GLOBAL_RE.test(source)) hits.push('__dirname/__filename');
  return hits;
}

export function readProductionJsAssets(distDir = mobileDist) {
  const html = readFileSync(join(distDir, 'index.html'), 'utf8');
  const assets = [...html.matchAll(/\/mobile\/assets\/([^"']+\.js)/g)].map((match) => match[1]);
  return assets.map((name) => ({
    name,
    source: readFileSync(join(distDir, 'assets', name), 'utf8'),
  }));
}

export function serveMobileDist(distDir, { extra = null } = {}) {
  const state = { distDir };
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (extra) {
      const handled = extra(url, request, response, state);
      if (handled) return;
    }
    if (url.pathname === '/version') {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ version: 'pwa-startup-test' }));
      return;
    }
    let pathname = url.pathname;
    if (pathname === '/mobile') pathname = '/mobile/';
    if (pathname === '/mobile/') pathname = '/mobile/index.html';
    if (!pathname.startsWith('/mobile/')) {
      response.writeHead(404);
      response.end();
      return;
    }
    const rel = pathname.slice('/mobile/'.length);
    const abs = normalize(join(state.distDir, rel));
    const distPrefix = state.distDir.endsWith(sep) ? state.distDir : state.distDir + sep;
    if (abs !== state.distDir && !abs.startsWith(distPrefix)) {
      response.writeHead(403);
      response.end();
      return;
    }
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      response.writeHead(404);
      response.end();
      return;
    }
    const headers = {
      'Content-Type': CONTENT_TYPES[extname(abs)] || 'application/octet-stream',
    };
    if (pathname.endsWith('/sw.js')) {
      headers['Service-Worker-Allowed'] = '/mobile/';
      headers['Cache-Control'] = 'no-store';
    }
    response.writeHead(200, headers);
    createReadStream(abs).pipe(response);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        port,
        origin: `http://127.0.0.1:${port}`,
        url: `http://127.0.0.1:${port}/mobile/`,
        state,
        setDist(nextDir) { state.distDir = nextDir; },
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

export function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function buildOrbitMobile(outDir) {
  const viteJs = join(mobileRoot, 'node_modules', 'vite', 'bin', 'vite.js');
  const relativeOut = relative(mobileRoot, outDir) || outDir;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [viteJs, 'build', '--outDir', relativeOut, '--emptyOutDir'], {
      cwd: mobileRoot,
      env: { ...process.env },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr, outDir });
      else reject(new Error(`orbit-mobile vite build failed (${code}): ${stderr || stdout}`));
    });
  });
}

function findEdge() {
  const candidates = [
    join(process.env.PROGRAMFILES || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(process.env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) || null;
}

function listenPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
    server.on('error', reject);
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} -> ${response.status}`);
  return response.json();
}

async function waitForCdp(port) {
  const deadline = Date.now() + 15000;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const targets = await fetchJson(`http://127.0.0.1:${port}/json/list`);
      const page = (Array.isArray(targets) ? targets : []).find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
      if (page) return page;
    } catch (error) {
      lastError = error;
    }
    await delay(150);
  }
  throw new Error(`Chrome DevTools never became ready: ${lastError?.message || 'no page target'}`);
}

function attachCdp(webSocketDebuggerUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(webSocketDebuggerUrl);
    const pending = new Map();
    let nextId = 0;
    const session = {
      exceptions: [],
      consoleErrors: [],
      send(method, params = {}) {
        const id = ++nextId;
        return new Promise((ok, fail) => {
          pending.set(id, { ok, fail });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      close() {
        try { ws.close(); } catch {}
      },
    };
    ws.on('message', (data) => {
      const message = JSON.parse(String(data));
      if (message.id && pending.has(message.id)) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) waiter.fail(new Error(message.error.message || JSON.stringify(message.error)));
        else waiter.ok(message.result);
      }
      if (message.method === 'Runtime.exceptionThrown') {
        const detail = message.params?.exceptionDetails;
        session.exceptions.push(String(detail?.exception?.description || detail?.text || 'uncaught exception'));
      }
      if (message.method === 'Runtime.consoleAPICalled' && message.params?.type === 'error') {
        const text = (message.params.args || []).map((entry) => entry?.value ?? entry?.description ?? '').join(' ');
        if (text) session.consoleErrors.push(String(text));
      }
    });
    ws.once('open', () => resolve(session));
    ws.once('error', reject);
  });
}

const SNAPSHOT_JS = `(() => {
  const node = document.getElementById('root');
  const text = String(node?.innerText || node?.textContent || '').replace(/\\s+/g, ' ').trim();
  return {
    title: document.title,
    rootExists: Boolean(node),
    childElementCount: node?.childElementCount || 0,
    recovery: node?.getAttribute('data-orbit-startup-recovery') || null,
    text: text.slice(0, 500),
    displayModeStandalone: window.matchMedia('(display-mode: standalone)').matches,
    hasController: Boolean(navigator.serviceWorker?.controller),
  };
})()`;

export async function openPwaBrowser({ userDataDir, viewport } = {}) {
  const executable = findEdge();
  if (!executable) throw new Error('No Edge/Chrome executable found for the PWA startup probe');
  const port = await listenPort();
  const child = spawn(executable, [
    `--remote-debugging-port=${port}`,
    ...(userDataDir ? [`--user-data-dir=${userDataDir}`] : []),
    '--headless=new',
    '--disable-gpu',
    'about:blank',
  ], {
    windowsHide: true,
    stdio: 'pipe',
  });
  let stderr = '';
  child.stderr?.on('data', (chunk) => { stderr += chunk; });
  let session;
  try {
    const target = await waitForCdp(port);
    session = await attachCdp(target.webSocketDebuggerUrl);
    await session.send('Runtime.enable');
    await session.send('Page.enable');
    if (viewport) await session.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: true,
    });
  } catch (error) {
    try { child.kill(); } catch {}
    throw new Error(`${error.message}${stderr ? `\n${stderr}` : ''}`);
  }

  async function evaluate(expression, awaitPromise = false) {
    const result = await session.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    });
    if (result?.exceptionDetails) {
      throw new Error(result.exceptionDetails.text || result.exceptionDetails.exception?.description || 'evaluate failed');
    }
    return result?.result?.value;
  }

  async function waitForSnapshot(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let snapshot = await evaluate(SNAPSHOT_JS);
    while (Date.now() < deadline) {
      if (snapshot?.childElementCount > 0 || snapshot?.recovery) return snapshot;
      await delay(150);
      snapshot = await evaluate(SNAPSHOT_JS);
    }
    return snapshot;
  }

  return {
    exceptions: session.exceptions,
    consoleErrors: session.consoleErrors,
    evaluate,
    async navigate(url, { timeoutMs = 15000, displayMode = 'browser' } = {}) {
      session.exceptions.length = 0;
      session.consoleErrors.length = 0;
      if (displayMode === 'standalone') {
        await session.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'display-mode', value: 'standalone' }],
        });
      }
      await session.send('Page.navigate', { url });
      await delay(400);
      return waitForSnapshot(timeoutMs);
    },
    async reload({ timeoutMs = 15000, waitForSw = false } = {}) {
      if (waitForSw) {
        await evaluate(`(async () => {
          if (!navigator.serviceWorker) return false;
          const deadline = Date.now() + 8000;
          while (Date.now() < deadline) {
            const registration = await navigator.serviceWorker.getRegistration('/mobile/');
            if (registration?.active || navigator.serviceWorker.controller) return true;
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          return false;
        })()`, true);
      }
      await session.send('Page.reload', { ignoreCache: false });
      await delay(300);
      return waitForSnapshot(timeoutMs);
    },
    snapshot: (timeoutMs = 15000) => waitForSnapshot(timeoutMs),
    close() {
      try { session.close(); } catch {}
      try { child.kill(); } catch {}
    },
  };
}

export async function probeProductionPwa({
  url,
  timeoutMs = 20000,
  reloadCount = 0,
  waitForSw = false,
  displayMode = 'browser',
} = {}) {
  const browser = await openPwaBrowser();
  try {
    const first = await browser.navigate(url, { timeoutMs, displayMode });
    let snapshot = first;
    for (let i = 0; i < reloadCount; i += 1) {
      snapshot = await browser.reload({ timeoutMs, waitForSw });
    }
    return {
      ok: true,
      exceptions: [...browser.exceptions],
      consoleErrors: [...browser.consoleErrors],
      snapshot,
    };
  } finally {
    browser.close();
  }
}

export function assertHealthyOrbitMount(result, label) {
  const exceptions = result.exceptions || [];
  const consoleErrors = (result.consoleErrors || []).filter((line) => (
    !/Download the React DevTools/i.test(line)
  ));
  const snapshot = result.snapshot || {};
  const nodeErrors = [...exceptions, ...consoleErrors].filter((line) => (
    /require is not defined|module is not defined|process is not defined|__dirname is not defined/i.test(line)
  ));
  if (nodeErrors.length) {
    throw new Error(`${label}: executed a Node-only global: ${nodeErrors.join(' | ')}`);
  }
  if (exceptions.length) {
    throw new Error(`${label}: uncaught startup exception: ${exceptions.join(' | ')}`);
  }
  if (!snapshot.rootExists) {
    throw new Error(`${label}: #root is missing`);
  }
  if (!snapshot.childElementCount) {
    throw new Error(`${label}: #root remained empty`);
  }
  return { snapshot, consoleErrors };
}
