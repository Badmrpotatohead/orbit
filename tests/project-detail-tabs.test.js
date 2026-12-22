import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const helperPath = path.resolve('src/modules/project-detail-tabs.js');
const helperSource = fs.readFileSync(helperPath, 'utf8');

function loadHelper() {
  const sandbox = { globalThis: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(helperSource, sandbox, { filename: helperPath });
  return sandbox.orbitProjectDetailTabs;
}

test('project-detail tab config rewrites stale Preview/Browser keys on first read', () => {
  const tabs = loadHelper();
  const stored = {
    order: ['status_1', 'preview_1', 'browser_1', 'servers_1', 'preview_1'],
    closed: ['preview_1', 'browser_1', 'servers_1', 'browser_1'],
  };

  const firstPass = tabs.normalizeProjectDetailTabConfig(stored);
  assert.deepEqual(Array.from(firstPass.order), ['status_1', 'servers_1']);
  assert.deepEqual(Array.from(firstPass.closed), ['servers_1']);
  assert.equal(firstPass.changed, true);

  const secondPass = tabs.normalizeProjectDetailTabConfig({
    order: firstPass.order,
    closed: firstPass.closed,
  });
  assert.deepEqual(Array.from(secondPass.order), ['status_1', 'servers_1']);
  assert.deepEqual(Array.from(secondPass.closed), ['servers_1']);
  assert.equal(secondPass.changed, false);
});
