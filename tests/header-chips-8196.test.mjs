import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

function functionSource(source, name, next) {
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf(next, start);
  assert.ok(start >= 0 && end > start, `${name} source found`);
  return source.slice(start, end);
}

function renderWorkspace({ menuOpen = false } = {}) {
  const host = { innerHTML: '' };
  const local = { nodeId: 'pc-1', nodeLabel: 'This machine', isLocal: true, availability: 'online', generation: 0, activeRunCount: 1 };
  const mac = { nodeId: 'mac-1', nodeLabel: 'Mac-mini', isLocal: false, online: true, activeRunCount: 0 };
  const helper = { nodeId: 'wsl-1', nodeLabel: 'Ubuntu helper', isLocal: false, online: false };
  const context = vm.createContext({
    window: {
      _workspaceNodeMenuOpen: menuOpen,
      OrbitSelectedWorkspace: { snapshot: () => local, nodes: () => [local, mac, helper] },
    },
    document: {
      getElementById: id => id === 'workspace-node-selector' ? host : null,
      body: { classList: { toggle() {} } },
    },
    esc: value => String(value).replaceAll('<', '&lt;'),
    escJsAttr: value => String(value).replaceAll("'", "\\'"),
    _workspaceReadFailure: null,
  });
  vm.runInContext(functionSource(dashboard, '_renderWorkspaceNodeSelector', '\nfunction _workspaceNodeMenuToggle('), context);
  context._renderWorkspaceNodeSelector();
  return host.innerHTML;
}

test('workspace node renders as a header chip, not a form field (#8196)', () => {
  const html = renderWorkspace();
  assert.match(html, /id="workspace-node-chip"/);
  assert.match(html, /This machine/);
  assert.doesNotMatch(html, /<select|<label|WORKSPACE NODE|runs unavailable/, 'no native select, field label, or crammed status text');
  assert.doesNotMatch(html, /role="listbox"/, 'menu is closed by default');
});

test('opening the chip lists every node with presence and run state (#8196)', () => {
  const html = renderWorkspace({ menuOpen: true });
  assert.match(html, /role="listbox"/);
  assert.equal((html.match(/role="option"/g) || []).length, 3);
  assert.match(html, /aria-selected="true"[^>]*>[\s\S]*?This machine[\s\S]*?1 running/);
  assert.match(html, /Mac-mini[\s\S]*?idle/);
  assert.match(html, /Ubuntu helper[\s\S]*?offline/);
  assert.match(html, /_workspaceNodeSelect\('mac-1'\)/);
});

test('the workspace host sits in the sidebar header, above the nav (#8196)', () => {
  const host = dashboard.indexOf('id="workspace-node-selector"');
  const nav = dashboard.indexOf('<!-- Nav -->');
  const logo = dashboard.indexOf('id="sidebar-logo-text"');
  assert.ok(logo > 0 && host > logo && host < nav, 'host follows the logo and precedes the nav');
});

test('Effort and Run in are matching 28px icon chips with no inline text label (#8196)', () => {
  const effort = functionSource(dashboard, 'promptEffortControlsHtml', '\nwindow._activePromptEffortPopoverId');
  const chip = effort.slice(effort.indexOf('aria-haspopup="dialog"'), effort.indexOf('</button>', effort.indexOf('aria-haspopup="dialog"')));
  assert.match(chip, /height:28px/);
  assert.doesNotMatch(chip, /font-family:var\(--mono/, 'no monospace');
  assert.doesNotMatch(chip, />Effort:</, 'no visible "Effort:" label');
  assert.match(chip, /aria-label="Effort: /, 'the label moves to the accessible name');

  const runIn = pipeline.slice(pipeline.indexOf('class="rp-sandbox-run-target"'), pipeline.indexOf('</select>', pipeline.indexOf('class="rp-sandbox-run-target"')));
  assert.match(runIn, /height:28px/);
  assert.doesNotMatch(runIn, />Run in:</, 'no visible "Run in:" label');
  assert.match(runIn, /aria-label="Run in"/);
  assert.match(runIn, /onfocus="_rpLoadMoveTargets\(/, 'the #8194 select wiring is unchanged');
});
