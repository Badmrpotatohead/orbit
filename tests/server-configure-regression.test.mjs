import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');
const dashboardSrc = readFileSync(resolve(projectRoot, 'src/dashboard.html'), 'utf8');

function extractFn(src, name) {
  const re = new RegExp(`\\b(?:async\\s+)?function\\s+${name}\\s*\\(`, 'g');
  const match = re.exec(src);
  if (!match) return null;
  const openIdx = src.indexOf('{', match.index);
  if (openIdx < 0) return null;
  let depth = 1;
  let i = openIdx + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  return src.slice(match.index, i);
}

function makeWindow() {
  const dom = new JSDOM('<!doctype html><html><body><div id="srv-add-area-fixture"></div></body></html>', { runScripts: 'outside-only' });
  const errors = [];
  const requests = [];
  const refreshCalls = [];
  const win = dom.window;
  win.HTMLElement.prototype.scrollIntoView = () => {};

  win.console = {
    error: (...args) => { errors.push(args.map(String).join(' ')); },
    warn: () => {},
    log: () => {},
  };
  win.esc = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  win._srvCommandWarning = () => '';
  win._srvDetectCache = {};
  win.refreshPdPanelsForProject = (slug) => { refreshCalls.push(slug); };
  win.userSafeErrorMessage = (err) => String(err?.message || err || '');
  win._runDetectInlineForAdd = () => { throw new Error('unexpected detection fetch'); };
  win.fetch = async (url, options = {}) => {
    requests.push({ url, options });
    return {
      ok: true,
      json: async () => ({ ok: true }),
    };
  };

  return { win, errors, requests, refreshCalls };
}

const fnBundle = [
  extractFn(dashboardSrc, 'showAddServerForm'),
  extractFn(dashboardSrc, '_showAddServerAdvancedForm'),
  extractFn(dashboardSrc, '_srvOpenWithPrefill'),
  extractFn(dashboardSrc, '_selectDetectedServer'),
  extractFn(dashboardSrc, 'submitAddServer'),
].filter(Boolean).join('\n\n');

test('server Configure opens the edit form, saves through /servers/:project/config, and cancel discards changes', async () => {
  const { win, errors, requests, refreshCalls } = makeWindow();
  vm.runInNewContext(`${fnBundle}\n`, win, { filename: 'dashboard-server-configure-regression.js' });

  win._selectDetectedServer('fixture', JSON.stringify({
    name: 'dev',
    command: 'npm run dev',
    port: 3000,
    cwd: 'apps/web',
    source: 'package.json',
  }));

  assert.equal(errors.length, 0);
  assert.equal(win.document.getElementById('srv-add-name-fixture').value, 'dev');
  assert.equal(win.document.getElementById('srv-add-cmd-fixture').value, 'npm run dev');
  assert.equal(win.document.getElementById('srv-add-port-fixture').value, '3000');
  assert.equal(win.document.getElementById('srv-add-cwd-fixture').value, 'apps/web');

  win.document.getElementById('srv-add-cmd-fixture').value = 'npm run dev --watch';
  win.document.getElementById('srv-add-port-fixture').value = '4173';
  win.document.getElementById('srv-add-cwd-fixture').value = '.';

  await win.submitAddServer('fixture');

  assert.equal(errors.length, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/servers/fixture/config');
  assert.equal(requests[0].options.method, 'POST');
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    name: 'dev',
    command: 'npm run dev --watch',
    port: '4173',
    cwd: '.',
  });
  assert.deepEqual(refreshCalls, ['fixture']);

  win._selectDetectedServer('fixture', JSON.stringify({
    name: 'dev',
    command: 'npm run dev',
    port: 3000,
    cwd: 'apps/web',
    source: 'package.json',
  }));
  const cancelButton = Array.from(win.document.querySelectorAll('#srv-add-area-fixture button'))
    .find((btn) => btn.textContent.trim() === 'Cancel');
  assert.ok(cancelButton, 'Cancel button should render in the edit form');
  win.eval(cancelButton.getAttribute('onclick'));
  assert.equal(win.document.getElementById('srv-add-area-fixture').innerHTML.trim(), '');
  assert.equal(errors.length, 0);
});
