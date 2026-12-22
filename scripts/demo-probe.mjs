#!/usr/bin/env node
// Orbit demo mode — headless verification probe (zero dependencies).
//
// Drives a headless Chromium over the DevTools protocol (scripts/demo-cdp.mjs).
// Loads a demo page, runs steps, and prints a JSON report: window.__demo.summary(),
// runtime errors, console errors, failed/404 requests and CSP violations.
//
//   node scripts/demo-probe.mjs --url http://localhost:4871/ [--width 1600 --height 900]
//        [--wait 8000] [--step '<js expression>'] ... [--shot out.png] [--eval '<js expression>']
//   node scripts/demo-probe.mjs --bundle dist-demo --shot .orbit/tmp/demo-build/built.png --strict
//   node scripts/demo-probe.mjs --mobile --url http://localhost:4870/mobile/ --shot .orbit/tmp/demo-mobile/a.png
//        --mobile          the PWA demo in a phone (390x844 @3x, touch, Android UA); default URL path /mobile/
//        --scale N         deviceScaleFactor (default 1, or 3 with --mobile)
//
// --bundle DIR   serve a built bundle (scripts/build-demo.mjs) on a free local port and probe it
// --strict       exit code 2 unless the top-level errorCount is 0
// --step runs in order after the initial wait; each may return a Promise and is
// followed by --step-wait ms (default 1500). --eval's result is included in the
// report. Screenshots land where --shot says (use .orbit/tmp/).
//
// Report: `errorCount` = runtime errors + console errors + failed requests + CSP
// violations (summary.errorCount is only the runtime's own count).
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { gzipSync, brotliCompressSync } from 'node:zlib';
import { launchBrowser, sleep, MOBILE_PROFILE } from './demo-cdp.mjs';
import { startStaticServer } from './serve-demo.mjs';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const all = (name) => args.flatMap((a, i) => (a === `--${name}` ? [args[i + 1]] : []));

// --mobile: probe the PWA demo (/mobile/) in a phone: 390x844 CSS px @3x, touch, Android Chrome UA.
// --width / --height / --scale still override the profile. (--app mobile = the /mobile/ path only.)
const mobile = args.includes('--mobile');
const appPath = mobile || opt('app', 'desktop') === 'mobile' ? '/mobile/' : '/';
const width = Number(opt('width', mobile ? MOBILE_PROFILE.width : 1600));
const height = Number(opt('height', mobile ? MOBILE_PROFILE.height : 900));
const deviceScaleFactor = Number(opt('scale', mobile ? MOBILE_PROFILE.deviceScaleFactor : 1));
const initialWait = Number(opt('wait', 8000));
const stepWait = Number(opt('step-wait', 1500));
const steps = all('step');
const shots = all('shot');
const evalExpr = opt('eval', null);
const bundle = opt('bundle', null);
const strict = args.includes('--strict');

// Non-interactive fallback for runs that prohibit live browser verification.
// This is a transfer estimate, never an observed cold boot or ready-time claim.
if (args.includes('--static')) {
  if (!bundle) throw new Error('--static requires --bundle');
  const manifest = JSON.parse(readFileSync(resolve(bundle, 'preload-manifest.json'), 'utf8'));
  const paths = manifest[mobile ? 'mobile' : 'desktop'];
  const rows = paths.map((url) => {
    const buf = readFileSync(resolve(bundle, url === '/' ? 'index.html' : url === '/mobile/' ? 'mobile/index.html' : url.slice(1)));
    const text = url.endsWith('/') || /\.(?:[cm]?js|css|html|json|svg)$/.test(url);
    return { url, raw: buf.length, gzip: text ? gzipSync(buf).length : buf.length, brotli: text ? brotliCompressSync(buf).length : buf.length };
  });
  const sum = (key) => rows.reduce((n, row) => n + row[key], 0);
  console.log(JSON.stringify({ mode: 'static estimate', viewport: { width, height }, files: rows.length,
    transferBytes: { raw: sum('raw'), gzip: sum('gzip'), brotli: sum('brotli') }, readyMs: null,
    bootBudgetEstimatePass: sum('gzip') <= 4_000_000, rows }, null, 2));
  process.exit(0);
}

// A dev server (serve-demo.mjs) reports requests the runtime failed to answer at /__demo/misses.
async function fetchMisses(origin) {
  try { return await (await fetch(`${origin}/__demo/misses`)).json(); } catch { return undefined; }
}

let exitCode = 0;
let staticServer = null;
let browser = null;
try {
  let url = opt('url', `http://localhost:4870${appPath}`);
  if (bundle) {
    staticServer = await startStaticServer({ dir: bundle, port: Number(opt('port', 0)) });
    url = `http://localhost:${staticServer.port}${appPath}`;
  }

  browser = await launchBrowser({ width, height, deviceScaleFactor, mobile });
  await browser.send('Network.setCacheDisabled', { cacheDisabled: true });
  await browser.navigate(url);
  await sleep(initialWait);

  const stepResults = [];
  for (const s of steps) {
    stepResults.push({ step: s.slice(0, 120), result: await browser.evaluate(s) });
    await sleep(stepWait);
  }

  const summary = await browser.evaluate('window.__demo ? window.__demo.summary() : null');
  const runtimeErrors = await browser.evaluate('window.__demo ? window.__demo.log.errors.slice(0, 40) : null');
  const { consoleErrors, failedRequests: allFailed, logErrors } = browser.collected;
  const cspViolations = logErrors.filter((e) => e.source === 'security' || /content security policy/i.test(e.text));
  // Same-origin failures are bundle/runtime bugs. Third-party failures (a CDN the dashboard
  // lazy-loads from) are reported but kept out of errorCount: they say nothing about the bundle.
  const origin = new URL(url).origin;
  const sameOrigin = (r) => { try { return new URL(r.url).origin === origin; } catch { return true; } };
  const failedRequests = allFailed.filter(sameOrigin);
  const thirdPartyFailures = allFailed.filter((r) => !sameOrigin(r));
  const report = {
    url,
    errorCount: (summary?.errorCount || 0) + consoleErrors.length + failedRequests.length + cspViolations.length,
    summary,
    boot: await browser.evaluate(`(() => {
      const resources = performance.getEntriesByType('resource');
      const nav = performance.getEntriesByType('navigation')[0];
      const readyMs = window.__demo?.state.readyMs ?? null;
      const boot = resources.filter((r) => readyMs !== null && r.responseEnd <= readyMs);
      const transferBytes = (nav?.transferSize || 0) + boot.reduce((n, r) => n + r.transferSize, 0);
      const pipeline = document.getElementById('right-panel-overlay')?.getBoundingClientRect();
      const windows = [...document.querySelectorAll('.orbit-window')].map((w) => w.getBoundingClientRect());
      return { readyMs, transferBytes, resources: boot.length, viewport: { width: innerWidth, height: innerHeight },
        pipelineWidth: pipeline?.width ?? null, projectOverlapsPipeline: !!pipeline && windows.some((w) => w.right > pipeline.left && w.left < pipeline.right && w.bottom > pipeline.top && w.top < pipeline.bottom),
        compactTitlebar: document.body.classList.contains('compact-titlebar'),
        budgetPass: readyMs !== null && readyMs <= 3000 && transferBytes <= 4000000 };
    })()`),
    runtimeErrors,
    consoleErrors: consoleErrors.slice(0, 40),
    failedRequests: failedRequests.slice(0, 40),
    thirdPartyFailures: thirdPartyFailures.slice(0, 20),
    cspViolations: cspViolations.slice(0, 20),
    serverMisses: staticServer ? Object.fromEntries(staticServer.misses) : await fetchMisses(origin),
    steps: stepResults,
    eval: evalExpr ? await browser.evaluate(evalExpr) : undefined,
  };
  for (const shot of shots) {
    mkdirSync(dirname(shot), { recursive: true });
    writeFileSync(shot, await browser.screenshot());
    report.screenshot = shot;
  }
  console.log(JSON.stringify(report, null, 2));
  if (strict && report.errorCount !== 0) exitCode = 2;
} catch (e) {
  console.error('[demo-probe]', e.message);
  exitCode = 1;
} finally {
  if (browser) await browser.close();
  if (staticServer) staticServer.server.close();
}
process.exit(exitCode);
