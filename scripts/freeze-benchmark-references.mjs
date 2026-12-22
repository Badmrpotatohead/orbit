// Freeze the Benchmark Mode design prototype into static per-surface reference
// HTML for Sweep's visual lane (Living UI Contract — reference-input contract).
//
// Drives the design handoff's own canvas export (dcExport: computed styles
// baked in, fonts/images inlined as data URIs → self-contained standalone
// document) for each artboard that corresponds to a mapped surface, and saves
// the download as context/reference-screens/benchmark/<surface-id>.html —
// exactly the mockupFile paths .sweep/surfaces.cjs reserves.
//
// Run: node scripts/freeze-benchmark-references.mjs
// Requires the Sweep repo as a sibling (for playwright) and network access
// (dcExport inlines the Google-hosted fonts at export time).

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ORBIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DESIGN_DIR = path.join(ORBIT, 'context', 'design-references', 'design_handoff_benchmark_mode', 'design-files');
const OUT_DIR = path.join(ORBIT, 'context', 'reference-screens', 'benchmark');
const { chromium } = await import(
  new URL('file:///C:/Sivants%20Projects/Sweep/node_modules/playwright/index.mjs').href
).catch(async () => {
  const { createRequire } = await import('node:module');
  return createRequire(import.meta.url)('C:/Sivants Projects/Sweep/node_modules/playwright');
});

// surface id (mockupFile name) → design-canvas artboard id (data-dc-slot)
const MAP = {
  'benchmark.home': 'bench-home',
  'benchmark.new.guided': 's-goal',
  'benchmark.new.advanced': 'b-api',
  'benchmark.run.partial': 'r-partial',
  'benchmark.run.agentic': 'r-agentic',
  'benchmark.run.errored': 'r-errored',
  'benchmark.verdict.complete': 'v2-complete',
  'benchmark.verdict.liar': 'v2-liar',
  'benchmark.verdict.memoff': 'v2-memoff',
  'benchmark.history': 'hist',
  'benchmark.corpus': 'corpus-ab',
  'benchmark.data': 'data-settings',
  'benchmark.compare': 'compare',
  'benchmark.coldwarm': 'coldwarm',
};

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.jsx': 'text/babel',
  '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json',
};

function serve(dir) {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
    const file = path.join(dir, rel);
    if (!file.startsWith(dir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(fs.readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const server = await serve(DESIGN_DIR);
const port = server.address().port;
fs.mkdirSync(OUT_DIR, { recursive: true });

const browser = await chromium.launch();
const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1600, height: 1000 } });
const page = await context.newPage();
page.on('pageerror', (e) => console.log('[freeze] pageerror:', e.message));

console.log(`[freeze] loading prototype on :${port} (in-browser Babel — this takes a while)…`);
await page.goto(`http://127.0.0.1:${port}/Benchmark%20Mode.html`, { waitUntil: 'load', timeout: 60000 });
await page.waitForSelector('[data-dc-slot="bench-home"]', { timeout: 120000 });
await page.evaluate(() => document.fonts && document.fonts.ready).catch(() => {});
await page.waitForTimeout(1500);

let ok = 0, fail = 0;
for (const [surfaceId, artboardId] of Object.entries(MAP)) {
  const slot = `[data-dc-slot="${artboardId}"]`;
  try {
    const el = page.locator(slot);
    await el.scrollIntoViewIfNeeded({ timeout: 10000 });
    await page.click(`${slot} .dc-kebab`, { timeout: 10000 });
    const item = page.locator(`${slot} >> text=/html/i`).first();
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 60000 }),
      item.click({ timeout: 10000 }),
    ]);
    const target = path.join(OUT_DIR, `${surfaceId}.html`);
    await download.saveAs(target);
    const size = fs.statSync(target).size;
    console.log(`[freeze] ${surfaceId} <- ${artboardId} (${(size / 1024).toFixed(0)} KB)`);
    ok += 1;
    await page.keyboard.press('Escape').catch(() => {});
  } catch (err) {
    console.log(`[freeze] FAILED ${surfaceId} <- ${artboardId}: ${err.message.split('\n')[0]}`);
    fail += 1;
  }
}

await browser.close();
server.close();
console.log(`[freeze] done: ${ok} frozen, ${fail} failed -> ${OUT_DIR}`);
process.exit(fail ? 1 : 0);
