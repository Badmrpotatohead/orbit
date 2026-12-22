import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const functionStart = dashboard.indexOf('function _sidebarAgentStatusHtml(s) {');
const functionEnd = dashboard.indexOf('\nfunction _sidebarDeployStatusHtml', functionStart);

assert.notEqual(functionStart, -1, '_sidebarAgentStatusHtml should exist');
assert.notEqual(functionEnd, -1, '_sidebarAgentStatusHtml boundary should exist');

const sidebarAgentStatus = vm.runInNewContext(
  `(${dashboard.slice(functionStart, functionEnd).trim()})`,
);

function assertStatus(input, expected) {
  const actual = sidebarAgentStatus(input);
  assert.equal(actual.state, expected.state);
  assert.equal(actual.label, expected.label);
}

test('sidebar agent dot is idle for the no-completion-log waiting fallback', () => {
  assertStatus(
    { current_prompt: null, code_status: 'waiting' },
    { state: 'idle', label: 'Agent: idle' },
  );
});

test('sidebar agent dot runs only for a prompt or working status', () => {
  assertStatus(
    { current_prompt: null, code_status: 'working' },
    { state: 'run', label: 'Agent: running on this project' },
  );
  assertStatus(
    { current_prompt: { number: 42 }, code_status: 'idle' },
    { state: 'run', label: 'Agent: running on this project' },
  );
});
