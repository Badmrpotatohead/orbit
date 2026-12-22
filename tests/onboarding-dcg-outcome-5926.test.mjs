import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const start = dashboard.indexOf("  const floDcgOutcome = document.getElementById('flo-dcg-outcome');");
const end = dashboard.indexOf('  window.orbit?.firstLaunch?.onShow?.(showFirstLaunchOverlay);', start);
assert.notEqual(start, -1, 'DCG onboarding outcome controller should exist');
assert.notEqual(end, -1, 'DCG onboarding outcome controller should have a stable end marker');
const controller = dashboard.slice(start, end);

class FakeElement {
  constructor({ checked = false, hidden = false, textContent = '' } = {}) {
    this.checked = checked;
    this.hidden = hidden;
    this.textContent = textContent;
    this.dataset = {};
    this.disabled = false;
    this.listeners = new Map();
    this.focused = false;
  }

  addEventListener(name, listener) {
    this.listeners.set(name, listener);
  }

  async dispatch(name) {
    return this.listeners.get(name)?.();
  }

  focus() {
    this.focused = true;
  }
}

function createHarness(result, { enabled = true } = {}) {
  const elements = new Map([
    ['flo-dcg-outcome', new FakeElement({ hidden: true })],
    ['flo-dcg-outcome-title', new FakeElement()],
    ['flo-dcg-outcome-detail', new FakeElement()],
    ['flo-dcg-continue-btn', new FakeElement()],
    ['flo-dcg-settings-btn', new FakeElement()],
    ['flo-liftoff-btn', new FakeElement()],
    ['flo-dcg-enabled', new FakeElement({ checked: enabled })],
    ['flo-dcg-status', new FakeElement({ hidden: true })],
  ]);
  let overlayRemovals = 0;
  const window = {
    orbit: { firstLaunch: { installDcg: async () => result } },
    addEventListener() {},
    removeEventListener() {},
  };
  const context = {
    document: { getElementById: (id) => elements.get(id) || null },
    window,
    globalThis: {},
    setTimeout: (callback) => callback(),
    requestAnimationFrame: (callback) => callback(),
    removeFirstLaunchOverlayWithFade: () => { overlayRemovals += 1; },
    _orbitMaybeStartDashboardIntroTour() {},
  };
  vm.runInNewContext(`(() => {\n${controller}\n})();`, context);
  return { elements, get overlayRemovals() { return overlayRemovals; } };
}

// 'not-applicable' joins the clean statuses: no agent CLI exists, so nothing was
// attempted and there is nothing to acknowledge. It previously arrived as
// 'skipped' and put a warning modal on the first-launch screen.
for (const status of ['success', 'already-installed', 'not-applicable']) {
  test(`DCG ${status} proceeds through onboarding without a warning acknowledgement`, async () => {
    const harness = createHarness({ status, reason: 'configured' });
    await harness.elements.get('flo-liftoff-btn').dispatch('click');
    assert.equal(harness.elements.get('flo-dcg-outcome').hidden, true);
    assert.equal(harness.overlayRemovals, 1);
  });
}

for (const [status, reason] of [
  ['skipped', 'Protection was not selected.'],
  ['failed', 'The installer exited with code 1.'],
]) {
  test(`DCG ${status} is prominently acknowledged before onboarding can finish`, async () => {
    const harness = createHarness({ status, reason });
    await harness.elements.get('flo-liftoff-btn').dispatch('click');
    assert.equal(harness.elements.get('flo-dcg-outcome').hidden, false);
    assert.match(harness.elements.get('flo-dcg-outcome-title').textContent, /Protection/);
    assert.ok(harness.elements.get('flo-dcg-outcome-detail').textContent.includes(reason));
    assert.equal(harness.elements.get('flo-dcg-continue-btn').focused, true);
    assert.equal(harness.overlayRemovals, 0);
    await harness.elements.get('flo-dcg-continue-btn').dispatch('click');
    assert.equal(harness.overlayRemovals, 1);
  });
}

test('an intentional opt-out is also acknowledged before onboarding can finish', async () => {
  const harness = createHarness({ status: 'success' }, { enabled: false });
  await harness.elements.get('flo-liftoff-btn').dispatch('click');
  assert.equal(harness.elements.get('flo-dcg-outcome').hidden, false);
  assert.match(harness.elements.get('flo-dcg-outcome-detail').textContent, /Protection was not selected/);
  assert.equal(harness.overlayRemovals, 0);
});

// A machine with no supported agent CLI is the common case for a brand-new
// install, and it used to reach the renderer as 'skipped' -- which put a modal
// warning triangle on the first-launch screen of a user for whom nothing had
// been attempted. The status must stay distinct so the renderer can tell
// "nothing to do" apart from "we tried and could not".
test('an empty agent set reports not-applicable, never skipped or failed', () => {
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const start = main.indexOf('function _runDcgOnboardingInstall(');
  assert.notEqual(start, -1, '_runDcgOnboardingInstall should exist');
  const body = main.slice(start, main.indexOf('\n}\n', start));
  const emptyBranch = body.slice(body.indexOf('if (!allowed.size)'), body.indexOf('const requested'));
  assert.match(emptyBranch, /status: 'not-applicable'/,
    'no installable agent is not a failure and not a user skip');
  assert.doesNotMatch(emptyBranch, /'skipped'|'failed'/,
    'the empty-agent branch must not reuse an outcome that triggers the warning modal');
});
