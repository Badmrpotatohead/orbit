import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
// Prose mentions the call by name; only real calls are being audited here.
const code = dashboard.replace(/^\s*\/\/.*$/gm, '');

function loadGate(onboardingActive) {
  const start = dashboard.indexOf('const _PIPELINE_INTENTIONAL_OPEN_REASONS');
  const end = dashboard.indexOf('function toggleRightPanel(', start);
  assert.ok(start !== -1 && end > start, 'the gate must exist above toggleRightPanel');
  const ctx = { window: { _orbitOnboardingActive: onboardingActive }, console: { warn() {} } };
  vm.createContext(ctx);
  vm.runInContext(`${dashboard.slice(start, end)}\nthis._gate = _pipelineOpenAllowedNow;\nthis._note = _notePipelineOpened;`, ctx);
  return { gate: ctx._gate, note: ctx._note };
}

// Several unrelated callers can open the Pipeline. Each used to carry the
// onboarding rule on its own, and it kept getting missed.
test('an unexplained open is refused while onboarding runs', () => {
  const { gate } = loadGate(true);
  assert.equal(gate('pipeline', undefined), false);
  assert.equal(gate('pipeline', 'basic-ui-mode'), false);
  assert.equal(gate('pipeline', 'restored-preference'), false);
});

test('the player and a guided step may still open it', () => {
  const { gate } = loadGate(true);
  assert.equal(gate('pipeline', 'user'), true, 'a click must always work');
  assert.equal(gate('pipeline', 'onboarding-step'), true, 'the Approve highlight lives inside the panel');
});

test('the gate applies to the Pipeline only, and only during onboarding', () => {
  assert.equal(loadGate(true).gate('cli', undefined), true, 'other panels are not gated');
  assert.equal(loadGate(false).gate('pipeline', undefined), true, 'after onboarding the saved preference wins');
});

// An unreadable flag must not be read as "onboarding is over".
test('a throwing onboarding flag does not open the panel by accident', () => {
  const start = dashboard.indexOf('const _PIPELINE_INTENTIONAL_OPEN_REASONS');
  const gateSrc = dashboard.slice(start, dashboard.indexOf('function toggleRightPanel(', start));
  assert.match(gateSrc, /try \{[^}]*_orbitOnboardingActive === true/, 'the flag read must be guarded');
  assert.match(gateSrc, /let onboardingActive = false/, 'and must default to a safe value');
});

test('every Pipeline open states why it is opening', () => {
  const opens = [...code.matchAll(/toggleRightPanel\(\s*'pipeline'([^)]*)\)/g)];
  assert.ok(opens.length >= 4, `expected the known call sites, found ${opens.length}`);
  for (const call of opens) {
    assert.match(call[1], /reason:\s*'(user|onboarding-step)'/,
      `a Pipeline open with no reason is an automatic one: ${call[0]}`);
  }
});

// tab.click() carries no reason, so the gate could not tell it from an
// automatic open and would have refused the Approve highlight.
test('the highlight opens the panel through the gate, not a synthetic click', () => {
  const at = code.indexOf('async function openPipelinePanel()');
  assert.notEqual(at, -1, 'openPipelinePanel must exist');
  const fn = code.slice(at, code.indexOf('\n}', at));
  assert.match(fn, /toggleRightPanel\('pipeline', \{ reason: 'onboarding-step' \}\)/);
  assert.doesNotMatch(fn, /tab\.click\(\)/);
});

// The gate covers the first open only. Once the player has met the panel it goes
// back to being ordinary: openable and closable however they like, still mid-tour.
test('after the first open the panel behaves normally again', () => {
  const { gate, note } = loadGate(true);
  assert.equal(gate('pipeline', undefined), false, 'the first auto-open is still refused');
  note();
  assert.equal(gate('pipeline', undefined), true, 'and the gate lifts once it has been opened');
  assert.equal(gate('pipeline', 'basic-ui-mode'), true);
});

test('every path that opens the Pipeline records that it happened', () => {
  const opens = [...code.matchAll(/_rightPanels\.(?:push|unshift)\('pipeline'\)/g)];
  assert.ok(opens.length >= 3, `expected the direct mounts, found ${opens.length}`);
  for (const match of opens) {
    const following = code.slice(match.index, match.index + 140);
    assert.match(following, /_notePipelineOpened\(\)/,
      'an open that does not latch would leave the gate armed after the player has seen the panel');
  }
});
