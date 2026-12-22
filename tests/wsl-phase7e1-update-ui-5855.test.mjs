import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const source = readFileSync(new URL('../src/modules/linux-helper-update-ui.js', import.meta.url), 'utf8');
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function fixture() {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  dom.window.eval(source);
  return dom;
}

function node(overrides = {}) {
  return {
    nodeId: '11111111-1111-4111-8111-111111111111',
    platform: 'linux',
    environment: 'wsl2',
    applicationVersion: '2.163.12',
    compatibilityResult: {
      code: null,
      protocol: { overlap: true, negotiated: 1 },
      capabilities: { unsupported: [] },
      update: { required: false, optional: true },
    },
    updateStatus: {
      availableVersion: '2.164.0',
      optional: true,
      journalState: 'committed',
      preservedServiceState: 'healthy_unchanged',
    },
    ...overrides,
  };
}

test('structured helper states render current, optional, required, activation, rollback, and typed failure status', () => {
  const dom = fixture();
  const ui = dom.window.LinuxHelperUpdateUI;
  for (const [value, expected] of [
    [node(), 'optional'],
    [node({ compatibilityResult: { code: 'update_required', update: { required: true } } }), 'required'],
    [node({ updateStatus: { journalState: 'staged' } }), 'staged'],
    [node({ updateStatus: { journalState: 'activating' } }), 'activating'],
    [node({ updateStatus: { journalState: 'health_check' } }), 'health_check'],
    [node({ updateStatus: { journalState: 'rolling_back' } }), 'rolling_back'],
    [node({ updateStatus: { journalState: 'rolled_back', code: 'update_startup_failed', preservedServiceState: 'healthy_rolled_back' } }), 'rolled_back'],
  ]) {
    assert.equal(ui.normalizeStatus(value).state, expected);
    assert.match(ui.render(value), new RegExp(`data-update-state="${expected}"`));
  }
  dom.window.close();
});

test('missing capability is shown as feature-specific and does not imply global incompatibility', () => {
  const dom = fixture();
  const value = node({
    compatibilityResult: {
      code: 'capability_unsupported',
      protocol: { overlap: true, negotiated: 1 },
      capabilities: {
        unsupported: [{ name: 'release-build', code: 'capability_unsupported' }],
      },
      update: { required: false, optional: false },
    },
    updateStatus: { journalState: 'committed' },
  });
  const html = dom.window.LinuxHelperUpdateUI.render(value);
  assert.match(html, /data-compatibility-code="capability_unsupported"/);
  assert.match(html, /release-build is unavailable/);
  dom.window.close();
});

test('important update action requires an accessible explicit confirmation', () => {
  const dom = fixture();
  const root = dom.window.document.getElementById('root');
  const requests = [];
  root.innerHTML = dom.window.LinuxHelperUpdateUI.render(node());
  dom.window.LinuxHelperUpdateUI.bind(root, {
    node: node(),
    fetchImpl: async (...args) => {
      requests.push(args);
      return { ok: true, json: async () => ({ result: { status: 'completed' } }) };
    },
  });
  root.querySelector('[data-linux-helper-update]').click();
  const dialog = dom.window.document.querySelector('[role="dialog"][aria-modal="true"]');
  assert.ok(dialog);
  assert.equal(requests.length, 0);
  assert.match(dialog.textContent, /Confirm Linux helper update/);
  assert.ok(dialog.querySelector('[data-action="confirm"]'));
  assert.ok(dialog.querySelector('[data-action="cancel"]'));
  dom.window.close();
});

test('UI exposes no package path, signer internals, credentials, or recovery shell construction', () => {
  assert.match(dashboard, /modules\/linux-helper-update-ui\.js/);
  assert.doesNotMatch(source, /\/opt\/|\/var\/lib\/|trusted-release|publicKey|privateKey|credential-master|systemctl|sudo|bash -c|powershell/i);
});
