import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/modules/modals.js', import.meta.url), 'utf8');
function boot() {
  let current = { nodeId: 'mac', nodeLabel: 'Mac', generation: 0 };
  const nativeMessages = [];
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { textContent: '', innerHTML: '', style: {}, classList: { replace() {} } });
    return nodes.get(id);
  };
  const window = {
    confirm: message => { nativeMessages.push(message); return true; },
    OrbitSelectedWorkspace: { capture: () => ({ ...current }), isCurrent: bound => bound.nodeId === current.nodeId && bound.generation === current.generation },
  };
  const context = vm.createContext({ window, document: { getElementById: node, body: { style: {} }, addEventListener() {} }, state: {}, esc: String, setTimeout() {}, console });
  vm.runInContext(source, context);
  return { context, window, node, nativeMessages, switchNode: () => { current = { nodeId: 'main', nodeLabel: 'Main PC', generation: 1 }; } };
}

test('native confirmations repeat selected target and reject actions while switching', () => {
  const env = boot();
  assert.equal(env.window.confirm('Cancel this run?'), true);
  assert.equal(env.nativeMessages[0], 'Workspace: Mac\n\nCancel this run?');
  env.switchNode();
  assert.equal(env.window.confirm('Cancel this run?'), false);
  assert.equal(env.nativeMessages.length, 1);
});

test('single and double confirmation callbacks remain bound to the displayed machine', () => {
  const env = boot();
  let actions = 0;
  env.context.confirmModal('Cancel', 'Cancel row 7', 'Confirm', () => { actions++; });
  assert.equal(env.node('modal-title').textContent, 'Cancel — Mac');
  env.context.doubleConfirmModal('Delete', 'Delete selected file', () => { actions++; });
  assert.equal(env.node('modal-title').textContent, 'Delete — Mac');
  env.switchNode();
  env.window._confirmAction();
  env.window._dblConfirmAction();
  assert.equal(actions, 0);
});
