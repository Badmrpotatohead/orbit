// Prompt #7513 — PWA startup stress: none of these cases may remain an empty page.
// Direct navigation, reload, service-worker-controlled reload, a cached old
// shell upgrade, and reopening the installed app must either render Orbit or
// show the recoverable startup interface.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  assertHealthyOrbitMount,
  mobileDist,
  openPwaBrowser,
  repoRoot,
  serveMobileDist,
} from './helpers/pwa-production-bundle.mjs';

function assertRenderedOrRecovered(result, label) {
  const snapshot = result.snapshot || result;
  if (snapshot.recovery) {
    assert.ok(snapshot.childElementCount > 0, `${label}: recovery UI left #root empty`);
    assert.match(snapshot.text, /Orbit could not start|Reset app cache|Reload/i);
    return snapshot;
  }
  const healthy = assertHealthyOrbitMount({
    exceptions: result.exceptions || [],
    consoleErrors: result.consoleErrors || [],
    snapshot,
  }, label);
  assert.match(healthy.snapshot.text, /Orbit/i);
  return healthy.snapshot;
}

function writeBrokenShell(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), `<!doctype html>
<html><head><title>Broken Orbit</title></head>
<body>
  <div id="root"></div>
  <script>require('fs');</script>
</body></html>
`);
  writeFileSync(join(dir, 'sw.js'), `
const CACHE = 'orbit-mobile-v9';
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll([
    '/mobile/',
    '/mobile/index.html',
  ])).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith('/mobile')) return;
  event.respondWith(caches.match(event.request).then((cached) => cached || fetch(event.request)));
});
`);
}

test('#7513 recovery HTML and service-worker upgrade cannot leave a blank page', () => {
  const html = readFileSync(join(repoRoot, 'orbit-mobile/index.html'), 'utf8');
  const distHtml = readFileSync(join(mobileDist, 'index.html'), 'utf8');
  const worker = readFileSync(join(repoRoot, 'orbit-mobile/public/sw.js'), 'utf8');
  for (const source of [html, distHtml]) {
    assert.match(source, /data-orbit-startup-recovery/);
    assert.match(source, /Orbit could not start/);
    assert.match(source, /Reset app cache/);
  }
  assert.match(worker, /orbit-mobile-v10/);
  assert.match(worker, /takeoverOnActivate/);
  assert.match(worker, /skipWaiting/);
  assert.match(worker, /client\.navigate/);
});

test('#7513 navigation, reload, SW, cached-shell upgrade, and installed reopen', { timeout: 120_000 }, async (t) => {
  const oldDir = mkdtempSync(join(tmpdir(), 'orbit-old-shell-'));
  writeBrokenShell(oldDir);
  const hosted = await serveMobileDist(mobileDist);
  let browser;
  try {
    browser = await openPwaBrowser();
  } catch (error) {
    await hosted.close();
    rmSync(oldDir, { recursive: true, force: true });
    if (error?.code === 'ORBIT_BROWSER_RETRY_LIMIT') {
      t.skip('managed headless browser attempt budget already used in this run');
      return;
    }
    throw error;
  }
  try {
    const direct = await browser.navigate(hosted.url, { timeoutMs: 15000 });
    assertRenderedOrRecovered({ snapshot: direct, exceptions: browser.exceptions, consoleErrors: browser.consoleErrors }, 'direct-navigation');

    const reloaded = await browser.reload({ timeoutMs: 15000 });
    assertRenderedOrRecovered({ snapshot: reloaded, exceptions: browser.exceptions, consoleErrors: browser.consoleErrors }, 'ordinary-reload');

    const swReload = await browser.reload({ timeoutMs: 15000, waitForSw: true });
    assertRenderedOrRecovered({ snapshot: swReload, exceptions: browser.exceptions, consoleErrors: browser.consoleErrors }, 'sw-controlled-reload');

    const standalone = await browser.navigate(hosted.url, { timeoutMs: 15000, displayMode: 'standalone' });
    assertRenderedOrRecovered({ snapshot: standalone, exceptions: browser.exceptions, consoleErrors: browser.consoleErrors }, 'installed-pwa-reopen');

    hosted.setDist(oldDir);
    const broken = await browser.navigate(hosted.url, { timeoutMs: 4000 });
    assert.ok(
      browser.exceptions.some((line) => /require is not defined/i.test(line))
        || (broken.childElementCount || 0) === 0
        || broken.recovery,
      `old shell should crash or recover, got ${JSON.stringify(broken)}`,
    );
    hosted.setDist(mobileDist);
    const upgraded = await browser.reload({ timeoutMs: 15000, waitForSw: true });
    assertRenderedOrRecovered({ snapshot: upgraded, exceptions: [], consoleErrors: [] }, 'cached-old-shell-upgrade');
  } finally {
    browser.close();
    await hosted.close();
    rmSync(oldDir, { recursive: true, force: true });
  }
});
