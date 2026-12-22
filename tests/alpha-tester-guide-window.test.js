import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dashboardSrc = readFileSync(resolve(__dirname, '../src/dashboard.html'), 'utf8');

function extractFunctionSource(src, name) {
  const start = src.indexOf(`function ${name}`);
  assert.notEqual(start, -1, `${name} should exist`);
  const braceStart = src.indexOf('{', start);
  let depth = 0;
  let inString = null;
  let escape = false;
  for (let i = braceStart; i < src.length; i += 1) {
    const ch = src[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inString = ch; continue; }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`${name} source did not terminate`);
}

function buildHarness(fetchImpl) {
  const dom = new JSDOM('<!doctype html><html><body><section id="orbit-guide-card"></section></body></html>');
  const guideStart = dashboardSrc.indexOf('const ORBIT_GUIDE_NAV = [');
  const guideEnd = dashboardSrc.indexOf('function _orbitGuideBackdropClick', guideStart);
  const markdownStart = dashboardSrc.indexOf('function renderMarkdown(raw)');
  const markdownEnd = dashboardSrc.indexOf('// Data Fetching', markdownStart);
  assert.notEqual(guideStart, -1, 'Guide block should exist');
  assert.notEqual(guideEnd, -1, 'Guide block should have a stable end anchor');
  assert.notEqual(markdownStart, -1, 'dashboard markdown renderer should exist');
  assert.notEqual(markdownEnd, -1, 'dashboard markdown renderer should have a stable end anchor');
  const downloads = [];
  const context = {
    document: dom.window.document,
    fetch: fetchImpl,
    esc: (value) => String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;'),
    escJsAttr: (value) => String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'"),
    state: { settings: {} },
    _apolloDownload: (...args) => downloads.push(args),
    setTimeout,
    clearTimeout,
    console,
  };
  vm.createContext(context);
  vm.runInContext(
    dashboardSrc.slice(markdownStart, markdownEnd)
      + '\n' + dashboardSrc.slice(guideStart, guideEnd)
      + '\nObject.assign(globalThis, { ORBIT_GUIDE_NAV, orbitGuideSetActive, orbitGuideDownloadActive, orbitGuideAlphaRetry });',
    context,
    { filename: 'alpha-tester-guide-window.js' },
  );
  return { dom, context, downloads };
}

async function flushPromises() {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
}

test('Alpha Tester Guide is first, cached, rendered, and downloadable', async () => {
  const calls = [];
  const markdown = '# Alpha Tester Guide\n\n## Part 1\n\n<script>unsafe</script>';
  const { dom, context, downloads } = buildHarness(async (url) => {
    calls.push(url);
    return { ok: true, json: async () => ({ content: markdown }) };
  });

  assert.equal(context.ORBIT_GUIDE_NAV.length, 5);
  assert.equal(context.ORBIT_GUIDE_NAV[0].id, 'alpha');
  assert.equal(context.ORBIT_GUIDE_NAV[0].label, 'Alpha Tester Guide');
  const alphaDocSource = extractFunctionSource(dashboardSrc, '_orbitGuideAlphaDocHtml');
  assert.match(alphaDocSource, /renderMarkdown\(_orbitGuideAlphaMarkdown\)/, 'Alpha guide uses the existing markdown renderer');

  context.orbitGuideSetActive('alpha');
  context.orbitGuideSetActive('how');
  context.orbitGuideSetActive('alpha');
  await flushPromises();

  assert.deepEqual(calls, ['/api/context/orbit/file?path=alpha-tester-guide.md']);
  assert.equal(dom.window.document.querySelector('h2')?.textContent, 'Part 1');
  assert.equal(dom.window.document.querySelector('script'), null, 'raw HTML stays escaped through the existing renderer');

  context.orbitGuideDownloadActive();
  assert.deepEqual(downloads, [['alpha-tester-guide.md', markdown, 'text/markdown']]);
});

test('Alpha Tester Guide failure gives an honest retry state', async () => {
  const { dom, context } = buildHarness(async () => ({ ok: false, status: 503 }));

  context.orbitGuideSetActive('alpha');
  await flushPromises();

  assert.match(dom.window.document.body.textContent, /Couldn't load the Alpha Tester Guide\./);
  assert.equal(dom.window.document.querySelector('button.guide-cta')?.textContent.trim(), 'refresh Retry');
});
