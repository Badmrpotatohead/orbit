import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const dashboardSource = readFileSync(path.resolve('src/dashboard.html'), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = dashboardSource.indexOf(startMarker);
  assert.notEqual(start, -1, `${startMarker} must exist`);
  const end = dashboardSource.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `${endMarker} must follow ${startMarker}`);
  return dashboardSource.slice(start, end);
}

const staleAuthoritySource = sourceBetween(
  'var _staleDataSources = new Set();',
  '\nfunction _syncPendingWindowAccents()',
);

class FakeClock {
  constructor(now = 100_000) {
    this.now = now;
    this.nextId = 1;
    this.timers = new Map();
    this.maxActive = 0;
  }

  setTimeout(callback, delay = 0) {
    const id = this.nextId++;
    this.timers.set(id, { callback, dueAt: this.now + Number(delay || 0) });
    this.maxActive = Math.max(this.maxActive, this.timers.size);
    return id;
  }

  clearTimeout(id) {
    this.timers.delete(id);
  }

  advanceTo(target) {
    while (true) {
      const next = [...this.timers.entries()]
        .filter(([, timer]) => timer.dueAt <= target)
        .sort((left, right) => left[1].dueAt - right[1].dueAt || left[0] - right[0])[0];
      if (!next) break;
      const [id, timer] = next;
      this.timers.delete(id);
      this.now = timer.dueAt;
      timer.callback();
    }
    this.now = target;
  }

  nextDueAt() {
    return Math.min(...[...this.timers.values()].map(timer => timer.dueAt));
  }
}

function createHarness({ hidden = false } = {}) {
  const clock = new FakeClock();
  const elements = new Map();
  const observations = {
    appended: 0,
    appearances: [],
    textWrites: [],
    listeners: 0,
  };

  function createElement() {
    let display = '';
    let textContent = '';
    const element = {
      id: '',
      dataset: {},
      setAttribute() {},
    };
    const style = {};
    Object.defineProperty(style, 'display', {
      get() { return display; },
      set(value) {
        if (value === 'block' && display !== 'block') {
          observations.appearances.push({ at: clock.now, kind: element.dataset.staleNoticeKind });
        }
        display = value;
      },
    });
    Object.defineProperty(style, 'cssText', { get() { return ''; }, set() {} });
    Object.defineProperty(element, 'textContent', {
      get() { return textContent; },
      set(value) {
        textContent = String(value);
        observations.textWrites.push(textContent);
      },
    });
    element.style = style;
    return element;
  }

  const document = {
    hidden,
    body: {
      appendChild(element) {
        observations.appended += 1;
        elements.set(element.id, element);
      },
    },
    createElement,
    getElementById(id) { return elements.get(id) || null; },
    addEventListener() { observations.listeners += 1; },
  };
  const FakeDate = class extends Date {
    static now() { return clock.now; }
  };
  const context = vm.createContext({
    Date: FakeDate,
    document,
    setTimeout: clock.setTimeout.bind(clock),
    clearTimeout: clock.clearTimeout.bind(clock),
    window: null,
    _localHealthState: false,
    _hasFreshLocalHealthProbe: () => false,
  });
  context.window = context;
  context.OrbitServerDownState = { isDown: () => false };
  vm.runInContext(staleAuthoritySource, context);
  context._dataSourceFreshAt.set('/status', clock.now - 5_000);
  return { clock, context, document, elements, observations };
}

test('Prompt #6800 five-second polling through two minutes rate-limits one outage notice to 30-second windows', () => {
  const harness = createHarness();
  const startedAt = harness.clock.now;

  for (let elapsed = 0; elapsed <= 120_000; elapsed += 5_000) {
    harness.clock.advanceTo(startedAt + elapsed);
    harness.context._setDataSourceStale('/status', true);
  }

  assert.deepEqual(
    harness.observations.appearances.map(entry => entry.at - startedAt),
    [0, 30_000, 60_000, 90_000, 120_000],
  );
  assert.ok(harness.observations.appearances.every(entry => entry.kind === 'unreachable'));
  assert.equal(harness.observations.appended, 1, 'one dedicated node must be reused for the outage');
});

test('Prompt #6800 failures while visible update cached age in place without replaying the notice', () => {
  const harness = createHarness();
  const startedAt = harness.clock.now;
  harness.context._setDataSourceStale('/status', true);
  const indicator = harness.elements.get('orbit-stale-data-indicator');
  const firstMessage = indicator.textContent;
  assert.equal(harness.clock.nextDueAt(), startedAt + 4_000);

  harness.clock.advanceTo(startedAt + 2_000);
  harness.context._setDataSourceStale('/status', true);

  assert.notEqual(indicator.textContent, firstMessage, 'cached age should refresh while visible');
  assert.equal(harness.observations.appended, 1);
  assert.equal(harness.observations.appearances.length, 1);
  assert.equal(harness.clock.nextDueAt(), startedAt + 4_000, 'an in-place update must not restart visibility timing');
});

test('Prompt #6800 recovery emits once, resets cooldown, and a second outage warns immediately', () => {
  const harness = createHarness();
  const startedAt = harness.clock.now;
  harness.context._setDataSourceStale('/status', true);
  harness.clock.advanceTo(startedAt + 1_000);
  harness.context._setDataSourceStale('/status', false);
  harness.context._setDataSourceStale('/status', false);

  assert.equal(
    harness.observations.textWrites.filter(message => message === 'Server connection restored').length,
    1,
  );

  harness.clock.advanceTo(startedAt + 6_000);
  harness.context._setDataSourceStale('/status', true);
  assert.equal(harness.observations.appearances.at(-1).at, startedAt + 6_000);
  assert.equal(harness.observations.appearances.at(-1).kind, 'unreachable');
});

test('Prompt #6800 stale notices do not share or suppress the actionable notification authority', () => {
  assert.doesNotMatch(staleAuthoritySource, /showToast|showNotificationToast|showTitlebarNotification/);
  assert.doesNotMatch(staleAuthoritySource, /_titlebarNotifTimer|_titlebarNotifFadeTimer/);
});

test('Prompt #6800 full server-down detector thresholds and takeover authority remain independent', () => {
  const downStateSource = readFileSync(path.resolve('src/modules/server-down-state.js'), 'utf8');
  assert.match(downStateSource, /const PROBE_FAILURES_BEFORE_DOWN = 2/);
  assert.match(downStateSource, /const PROBE_INTERVAL_MS = 5_000/);
  assert.doesNotMatch(downStateSource, /STALE_NOTICE_COOLDOWN|STALE_BANNER_GRACE/);
  const healthProbeSource = sourceBetween(
    'async function _probeLocalHealth()',
    '\nfunction _updateConnectivityDots()',
  );
  assert.match(healthProbeSource, /OrbitServerDownState\?\.recordProbe\(\{ ok: probeOk, status: probeStatus \}\)/);
  assert.match(healthProbeSource, /renderServerStateIndicators\(\)/);
  assert.match(healthProbeSource, /renderServerStatusBar\(\)/);
});

test('Prompt #6800 polling callers report stale state without owning cooldown timers', () => {
  const pipelineSource = readFileSync(path.resolve('src/modules/pipeline.js'), 'utf8');
  const routinePollSource = sourceBetween(
    'function _refreshRoutineStatus()',
    '\nvar _refreshRoutineTimer = null;',
  );
  assert.match(routinePollSource, /_setDataSourceStale\('\/status', !statuses\)/);
  assert.match(pipelineSource, /_setDataSourceStale\(url, true\)/);
  assert.match(pipelineSource, /_setDataSourceStale\(url, false\)/);
  assert.doesNotMatch(routinePollSource, /STALE_NOTICE_COOLDOWN|staleNoticeHideTimer/);
  assert.doesNotMatch(pipelineSource, /STALE_NOTICE_COOLDOWN|staleNoticeHideTimer/);
});

test('Prompt #6800 hidden windows and repeated outage cycles retain at most one transient timer and no listeners', () => {
  const hiddenHarness = createHarness({ hidden: true });
  const hiddenStart = hiddenHarness.clock.now;
  for (let elapsed = 0; elapsed <= 120_000; elapsed += 5_000) {
    hiddenHarness.clock.advanceTo(hiddenStart + elapsed);
    hiddenHarness.context._setDataSourceStale('/status', true);
  }
  assert.equal(hiddenHarness.observations.appearances.length, 0);
  assert.equal(hiddenHarness.clock.timers.size, 0);
  hiddenHarness.document.hidden = false;
  hiddenHarness.context._setDataSourceStale('/status', true);
  assert.equal(hiddenHarness.observations.appearances.length, 1);

  const cyclingHarness = createHarness();
  for (let cycle = 0; cycle < 20; cycle += 1) {
    cyclingHarness.context._setDataSourceStale('/status', true);
    cyclingHarness.clock.advanceTo(cyclingHarness.clock.now + 1_000);
    cyclingHarness.context._setDataSourceStale('/status', false);
    cyclingHarness.context._setDataSourceStale('/status', false);
    assert.ok(cyclingHarness.clock.timers.size <= 1);
    cyclingHarness.clock.advanceTo(cyclingHarness.clock.now + 5_000);
    assert.equal(cyclingHarness.clock.timers.size, 0);
  }
  assert.equal(cyclingHarness.observations.listeners, 0);
  assert.equal(cyclingHarness.clock.maxActive, 1);
});
