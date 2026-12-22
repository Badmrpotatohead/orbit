import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const source = readFileSync(new URL('../src/modules/linux-helper-update-ui.js', import.meta.url), 'utf8');

function load() {
  const dom = new JSDOM('<!doctype html><body><main id="root"></main></body>', {
    runScripts: 'dangerously',
  });
  dom.window.eval(source);
  return dom;
}

function node(updateStatus = {}, compatibilityResult = {}) {
  return {
    nodeId: '11111111-1111-4111-8111-111111111111',
    platform: 'linux',
    environment: 'wsl2',
    applicationVersion: '2.200.0',
    updateStatus: {
      availableVersion: '2.201.0',
      ...updateStatus,
    },
    compatibilityResult,
  };
}

test('offline source leaves retry available and reports the healthy current helper', () => {
  const dom = load();
  const value = node({
    journalState: 'rolled_back',
    code: 'update_source_unavailable',
    preservedServiceState: 'healthy_unchanged',
    optional: true,
  });
  const status = dom.window.LinuxHelperUpdateUI.normalizeStatus(value);
  assert.equal(status.code, 'update_source_unavailable');
  assert.equal(status.actionAllowed, true);
  assert.match(dom.window.LinuxHelperUpdateUI.render(value), /release service is unavailable/i);
});

test('disconnect and reconnect recovery are structured accessible states', () => {
  const dom = load();
  const disconnected = node({
    journalState: 'activating',
    controllerConnected: false,
  });
  assert.equal(dom.window.LinuxHelperUpdateUI.normalizeStatus(disconnected).state, 'continuing_disconnected');
  assert.match(dom.window.LinuxHelperUpdateUI.render(disconnected), /Linux still owns/i);
  const reconnecting = node({
    journalState: 'health_check',
    controllerConnected: true,
    reconcileRequired: true,
  });
  assert.equal(dom.window.LinuxHelperUpdateUI.normalizeStatus(reconnecting).state, 'recovering');
  assert.match(dom.window.LinuxHelperUpdateUI.render(reconnecting), /reconciling/i);
});

test('automatic rollback is distinct from recovery required', () => {
  const dom = load();
  const rolledBack = node({
    journalState: 'rolled_back',
    code: 'update_startup_failed',
    preservedServiceState: 'healthy_rolled_back',
  });
  assert.equal(dom.window.LinuxHelperUpdateUI.normalizeStatus(rolledBack).state, 'rolled_back');
  assert.match(dom.window.LinuxHelperUpdateUI.render(rolledBack), /previous service is healthy/i);
  const required = node({
    journalState: 'recovery_required',
    code: 'update_recovery_required',
    mutationsDisabled: true,
    recoveryCommand: '/usr/bin/orbit-node-recover recover',
  });
  const html = dom.window.LinuxHelperUpdateUI.render(required);
  assert.match(html, /data-mutations-disabled="true"/);
  assert.match(html, /data-linux-recovery-command/);
  assert.match(html, /\/usr\/bin\/orbit-node-recover recover/);
  assert.doesNotMatch(html, /button[^>]+recovery|powershell|wsl\.exe|sh -c/i);
});

test('only the package-supplied fixed recovery command is rendered', () => {
  const dom = load();
  const malicious = node({
    journalState: 'recovery_required',
    code: 'update_recovery_required',
    mutationsDisabled: true,
    recoveryCommand: 'rm -rf /',
  });
  const status = dom.window.LinuxHelperUpdateUI.normalizeStatus(malicious);
  assert.equal(status.recoveryCommand, null);
  assert.doesNotMatch(dom.window.LinuxHelperUpdateUI.render(malicious), /rm -rf/);
});

test('compatible, optional, required, and incompatible states remain structured', () => {
  const dom = load();
  const current = dom.window.LinuxHelperUpdateUI.normalizeStatus(node({ availableVersion: null }));
  assert.equal(current.state, 'current');
  const optional = dom.window.LinuxHelperUpdateUI.normalizeStatus(node({ optional: true }));
  assert.equal(optional.state, 'optional');
  const required = dom.window.LinuxHelperUpdateUI.normalizeStatus(node(
    { required: true },
    { code: 'update_required', update: { required: true } },
  ));
  assert.equal(required.state, 'required');
  const incompatible = dom.window.LinuxHelperUpdateUI.normalizeStatus(node(
    { availableVersion: null },
    { code: 'protocol_incompatible' },
  ));
  assert.equal(incompatible.compatibilityCode, 'protocol_incompatible');
  assert.match(incompatible.failureMessage, /cannot work/i);
});
