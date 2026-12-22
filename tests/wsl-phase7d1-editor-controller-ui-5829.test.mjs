import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { escapeHtml as sharedEscapeHtml } from '../src/utils/html.js';

const uiSource = readFileSync(new URL('../src/modules/editor-controller-ui.js', import.meta.url), 'utf8')
  .replace(/^import \{ escapeHtml \} from '\.\.\/utils\/html\.js';\s*/, '');
const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const PROJECT = 'project_44444444-4444-4444-8444-444444444444';
const AUTHORITY = '11111111-1111-4111-8111-111111111111';

function response(body, ok = true) {
  return {
    ok,
    json: async () => structuredClone(body),
  };
}

function domFixture(fetchImpl) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><main id="root"></main></body></html>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  dom.window.fetch = fetchImpl;
  dom.window.escapeHtml = sharedEscapeHtml;
  dom.window.eval(uiSource);
  return {
    dom,
    root: dom.window.document.getElementById('root'),
    ui: dom.window.EditorControllerUI,
  };
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function readyStatus() {
  return {
    status: 'completed',
    code: null,
    authorityNodeId: AUTHORITY,
    data: {
      available: true,
      editorId: 'vscode',
      editorName: 'Visual Studio Code',
      editorCapability: 'vscode-wsl-open-v1',
      controllerCapability: 'editor-controller-v1',
      authorityNodeId: AUTHORITY,
      authorityLabel: 'Ubuntu project node',
    },
  };
}

test('Files action shows the selected editor and owning Linux node only after compatibility succeeds', async () => {
  const calls = [];
  const fixture = domFixture(async (url) => {
    calls.push(url);
    return response(readyStatus());
  });
  fixture.root.innerHTML = fixture.ui.actionHtml({
    projectId: PROJECT,
    relativePath: 'src/app.js',
    line: 8,
    column: 3,
    surface: 'files',
  });
  const button = fixture.root.querySelector('button');
  assert.equal(button.disabled, true);
  await fixture.ui.hydrate(fixture.root);
  assert.equal(button.disabled, false);
  assert.equal(button.querySelector('[data-editor-label]').textContent, 'Open in Visual Studio Code');
  assert.match(fixture.root.querySelector('[data-editor-owner]').textContent, /Visual Studio Code · Ubuntu project node/);
  assert.equal(calls[0], `/api/editor-controller/v1/status?projectId=${encodeURIComponent(PROJECT)}`);
  assert.doesNotMatch(fixture.root.textContent, /authorization|token|argv|UNC|\\\\wsl|Code\.exe/i);
  fixture.dom.window.close();
});

test('every required typed failure is presented without a generic fallback', () => {
  const fixture = domFixture(async () => response({}));
  const required = [
    'editor_unavailable',
    'controller_unavailable',
    'node_offline',
    'capability_unsupported',
    'routing_conflict',
    'authorization_invalid',
    'authorization_expired',
    'authorization_consumed',
    'path_invalid',
    'path_outside_project',
    'file_unavailable',
  ];
  for (const code of required) {
    const copy = fixture.ui.typedMessage({ status: 'failed', code, error: { code } });
    assert.ok(copy.length > 10, code);
    assert.doesNotMatch(copy, /something went wrong|unknown error|generic/i, code);
  }
  assert.deepEqual(Object.keys(fixture.ui.ERROR_COPY).sort(), required.sort());
  fixture.dom.window.close();
});

test('duplicate activation is suppressed while authorization and launch are active', async () => {
  let openCalls = 0;
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  const fixture = domFixture(async (url) => {
    if (url.startsWith('/api/editor-controller/v1/status')) return response(readyStatus());
    openCalls += 1;
    await wait;
    return response({
      status: 'completed',
      data: { accepted: true, editorName: 'Visual Studio Code' },
    });
  });
  fixture.root.innerHTML = fixture.ui.actionHtml({
    projectId: PROJECT,
    relativePath: 'README.md',
    surface: 'git',
  });
  await fixture.ui.hydrate(fixture.root);
  const button = fixture.root.querySelector('button');
  button.focus();
  const first = fixture.ui.openFromElement(button);
  const second = fixture.ui.openFromElement(button);
  assert.equal(button.disabled, true);
  assert.equal(button.getAttribute('aria-busy'), 'true');
  assert.equal(await second, null);
  assert.equal(openCalls, 1);
  release();
  const result = await first;
  assert.equal(result.status, 'completed');
  assert.equal(button.disabled, false);
  assert.equal(button.getAttribute('aria-busy'), null);
  assert.equal(fixture.dom.window.document.activeElement, button);
  fixture.dom.window.close();
});

test('typed launch errors preserve button focus and expose their exact code to diagnostics', async () => {
  const fixture = domFixture(async (url) => {
    if (url.startsWith('/api/editor-controller/v1/status')) return response(readyStatus());
    return response({
      status: 'failed',
      code: 'authorization_expired',
      error: { code: 'authorization_expired', message: 'expired' },
    }, false);
  });
  fixture.root.innerHTML = fixture.ui.actionHtml({
    projectId: PROJECT,
    relativePath: 'src/failure.js',
    surface: 'diagnostics',
  });
  await fixture.ui.hydrate(fixture.root);
  const button = fixture.root.querySelector('button');
  let eventDetail = null;
  fixture.dom.window.document.addEventListener('orbit:editor-open-failed', (event) => {
    eventDetail = event.detail;
  });
  button.focus();
  const result = await fixture.ui.openFromElement(button);
  assert.equal(result.code, 'authorization_expired');
  assert.equal(fixture.root.querySelector('[data-editor-state]').dataset.errorCode, 'authorization_expired');
  assert.match(fixture.root.textContent, /authorization expired/i);
  assert.equal(fixture.dom.window.document.activeElement, button);
  assert.equal(eventDetail.surface, 'diagnostics');
  assert.equal(eventDetail.code, 'authorization_expired');
  fixture.dom.window.close();
});

test('unavailable editor/controller state remains disabled and narrow layout keeps accessible controls', async () => {
  const fixture = domFixture(async () => response({
    status: 'failed',
    code: 'editor_unavailable',
    error: { code: 'editor_unavailable' },
  }, false));
  fixture.root.innerHTML = fixture.ui.actionHtml({
    projectId: PROJECT,
    relativePath: 'README.md',
    surface: 'files',
  });
  await fixture.ui.hydrate(fixture.root);
  const button = fixture.root.querySelector('button');
  assert.equal(button.disabled, true);
  assert.match(fixture.root.textContent, /isn’t available/);
  assert.equal(button.type, 'button');
  assert.ok(button.getAttribute('aria-describedby'));
  const style = fixture.dom.window.document.getElementById('editor-controller-ui-styles').textContent;
  assert.match(style, /@media \(max-width:600px\)/);
  assert.match(style, /focus-visible/);
  fixture.dom.window.close();
});

test('desktop Files, diagnostics, and Git surfaces bind only opaque project IDs plus relative paths', () => {
  assert.match(dashboardSource, /surface: 'files'/);
  assert.match(uiSource, /surface: 'diagnostics'/);
  assert.match(dashboardSource, /surface: 'git'/);
  assert.match(dashboardSource, /modules\/editor-controller-ui\.js/);
  assert.match(dashboardSource, /projectStatus\?\.platform === 'linux'/);
  assert.match(dashboardSource, /projectStatus\?\.environment === 'wsl2'/);
  assert.match(dashboardSource, /else if \(!wslOwned\)/);
  const moduleBinding = dashboardSource.slice(
    dashboardSource.indexOf("surface: 'files'") - 180,
    dashboardSource.indexOf("surface: 'files'") + 120,
  );
  assert.doesNotMatch(moduleBinding, /pathDisplay|canonicalPath|authorityLabel|nodeLabel|\\\\wsl|\/mnt/i);
});

test('Windows and Mac projects keep their existing local behavior because the action is WSL-only', () => {
  const source = dashboardSource.slice(
    dashboardSource.indexOf('const projectStatus = mode'),
    dashboardSource.indexOf('// Resolve absolute path for Reveal'),
  );
  assert.match(source, /platform === 'linux'/);
  assert.match(source, /environment === 'wsl2'/);
  assert.match(source, /wslOwned/);
  assert.doesNotMatch(source, /platform === 'win32'.*EditorControllerUI|platform === 'darwin'.*EditorControllerUI/s);
});
