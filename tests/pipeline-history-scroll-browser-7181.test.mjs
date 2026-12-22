import assert from 'node:assert/strict';
import { readFileSync, existsSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { extractFunction } from './helpers/source-function.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const edge = process.env.ORBIT_HEADLESS_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const cssSource = readFileSync(path.join(root, 'src/dashboard.css'), 'utf8');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const virtualCardRule = cssSource.match(/\.rp-pipeline-card\s*\{\s*content-visibility:\s*auto;\s*contain-intrinsic-size:\s*0 72px;\s*\}/)?.[0];
const historyWindowRule = cssSource.match(/\[data-rp-history-window\]\s*>\s*\.rp-pipeline-card\s*\{\s*content-visibility:\s*visible;\s*contain-intrinsic-size:\s*none;\s*\}/)?.[0];

function requestJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: pathname }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
  });
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function waitForDebuggerPort(profile) {
  const activePort = path.join(profile, 'DevToolsActivePort');
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (existsSync(activePort)) return Number(readFileSync(activePort, 'utf8').split(/\r?\n/)[0]);
    await sleep(50);
  }
  throw new Error('Headless Edge did not publish DevToolsActivePort');
}

function cdpClient(url) {
  let nextId = 1;
  const pending = new Map();
  const socket = new WebSocket(url);
  const ready = new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    message.error ? waiter.reject(new Error(message.error.message)) : waiter.resolve(message.result);
  });
  return {
    async call(method, params = {}) {
      await ready;
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    close() { socket.close(); },
  };
}

async function runBrowserCase(mode) {
  const tempRoot = path.join(root, '.orbit', 'tmp');
  await mkdir(tempRoot, { recursive: true });
  const profile = await mkdtemp(path.join(tempRoot, 'pipeline-history-scroll-'));
  const resolvedTempRoot = path.resolve(tempRoot);
  const resolvedProfile = path.resolve(profile);
  if (!resolvedProfile.startsWith(`${resolvedTempRoot}${path.sep}`)) {
    throw new Error('Refusing to remove an Edge profile outside .orbit/tmp');
  }
  const child = spawn(edge, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { windowsHide: true, stdio: 'ignore' });
  let client;
  try {
    const port = await waitForDebuggerPort(profile);
    const targets = await requestJson(port, '/json/list');
    const page = targets.find(target => target.type === 'page');
    assert.ok(page?.webSocketDebuggerUrl, 'headless Edge must expose a page CDP target');
    client = cdpClient(page.webSocketDebuggerUrl);
    await client.call('Page.enable');
    await client.call('Runtime.enable');
    await client.call('Page.navigate', { url: 'data:text/html,<meta charset=utf-8><title>history scroll regression</title>' });
    await sleep(80);
    const source = extractFunction(pipelineSource, '_rpPipelineEnsureHistoryResizeObserver');
    const browserHarness = async function installAndStress(config) {
      document.head.append(Object.assign(document.createElement('style'), { textContent: config.css }));
      document.body.innerHTML = '<div id="rp-pipeline-list"><div style="height:5200px"></div><section id="rp-history-reducer-root"><div data-rp-history-window></div></section><div style="height:5200px"></div></div>';
      const list = document.getElementById('rp-pipeline-list');
      list.style.cssText = 'height:360px;overflow-y:scroll;overflow-anchor:none;width:680px';
      const windowRoot = document.querySelector('[data-rp-history-window]');
      const heights = Array.from({ length: 36 }, (_, index) => 116 + ((index * 47) % 211));
      for (const [index, height] of heights.entries()) {
        const card = document.createElement('article');
        card.className = 'rp-pipeline-card';
        card.dataset.renderKey = `history:${index}`;
        card.innerHTML = `<div class="body" style="height:${height}px">history ${index}</div>`;
        windowRoot.append(card);
      }
      const measured = new Map();
      const deliveries = [];
      const schedules = [];
      let _rpHistoryResizeObserver = null;
      let _rpHistoryResizeObserverLifecycleToken = null;
      let _rpIsScrolling = false;
      const _rpFindPipelineScrollContainer = () => list;
      const _rpReadPipelineHistoryViewportGeometry = () => ({ sectionTop: document.getElementById('rp-history-reducer-root').offsetTop, viewportHeight: list.clientHeight });
      const _rpHistoryVirtualizer = {
        captureAnchor: () => ({ key: 'history:0' }),
        measure(key, height) {
          const previous = measured.get(key);
          measured.set(key, height);
          deliveries.push({ key, height, previous });
          return { changed: previous !== height, scrollCorrection: previous === undefined ? 0 : height - previous };
        },
      };
      const _rpPipelineTask = (_name, _detail, callback) => callback();
      const _rpPipelineScheduleHistoryWindow = reason => schedules.push(reason);
      const _rpMarkProgrammaticPipelineScroll = () => {};
      const window = globalThis;
      eval(config.source);
      _rpPipelineEnsureHistoryResizeObserver();
      for (const card of windowRoot.children) _rpHistoryResizeObserver.observe(card);
      const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const sectionTop = document.getElementById('rp-history-reducer-root').offsetTop;
      for (let pass = 0; pass < 9; pass += 1) {
        for (const offset of [0, 480, 1060, 1740, 2380, 3100, 2380, 1060, 0]) {
          _rpIsScrolling = true;
          list.scrollTop = sectionTop + offset;
          await frame();
        }
        _rpIsScrolling = false;
        await frame();
      }
      const beforeExpand = measured.get('history:0');
      list.scrollTop = sectionTop;
      await frame();
      windowRoot.firstElementChild.querySelector('.body').style.height = `${heights[0] + 173}px`;
      await frame();
      await frame();
      const afterExpand = measured.get('history:0');
      const deliveryCountAfterExpand = deliveries.length;
      await frame();
      await frame();
      list.scrollTop = list.scrollHeight;
      await frame();
      return {
        mode: config.mode,
        observerReady: Boolean(_rpHistoryResizeObserver),
        measured: [...measured.entries()],
        deliveries,
        schedules: schedules.length,
        beforeExpand,
        afterExpand,
        settled: deliveries.length === deliveryCountAfterExpand,
        bottomReachable: Math.abs(list.scrollTop - (list.scrollHeight - list.clientHeight)) <= 1,
        scrollHeight: list.scrollHeight,
      };
    };
    const expression = `(${browserHarness.toString()})(${JSON.stringify({
      mode,
      source,
      // These are the exact production declarations; the fixture stays offline.
      css: mode === 'baseline' ? virtualCardRule : `${virtualCardRule}\n${historyWindowRule}`,
    })})`;
    const result = await client.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'browser harness threw');
    return result.result.value;
  } finally {
    client?.close();
    child.kill();
    await Promise.race([
      new Promise(resolve => child.once('exit', resolve)),
      sleep(3_000),
    ]);
    rmSync(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}

test('history virtualizer cards retain real browser measurements during repeated scroll windows', {
  timeout: 30_000,
  skip: !existsSync(edge),
}, async () => {
  assert.ok(virtualCardRule, 'dashboard.css must retain the global virtual-card rule');
  assert.ok(historyWindowRule, 'dashboard.css must retain the history-window measurement override');
  const baseline = await runBrowserCase('baseline');
  const fixed = await runBrowserCase('fixed');
  const placeholder = 72;
  assert.ok(baseline.deliveries.some(entry => entry.height === placeholder),
    'without the history override, offscreen content-visibility delivers its 72px intrinsic placeholder');
  assert.equal(fixed.deliveries.some(entry => entry.height === placeholder), false,
    'history-window cards must never feed the intrinsic placeholder into the height cache');
  assert.equal(fixed.bottomReachable, true, 'repeated variable-height windows still reach the logical bottom');
  assert.equal(fixed.afterExpand - fixed.beforeExpand, 173,
    'an expanded history card still produces a real ResizeObserver measurement');
  assert.equal(fixed.settled, true, 'measurements settle after the expanded-content ResizeObserver delivery');
  assert.ok(fixed.schedules > 0, 'real measurements schedule reconciliation');
  assert.equal(fixed.deliveries.filter(entry => entry.previous !== undefined && entry.previous !== entry.height).length, 1,
    'after nine down-and-back scroll passes, only the deliberate expanded-content change remeasures a settled row');
  const finalByKey = new Map(fixed.measured);
  assert.ok([...finalByKey.values()].every(height => height > 100), 'settled cached heights are real card sizes');
});
