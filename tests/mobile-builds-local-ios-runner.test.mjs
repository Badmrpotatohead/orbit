import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

// iOS builds route to a Mac peer over the remote-build relay, which resolves its
// strategy from orbit-release.json. No project has ever declared an iOS release
// target, so the relay reports "The iOS release targets are not configured." and
// every iOS button stays disabled — while BuildRunner's own ios-* strategies keep
// working and last shipped HereForIt to TestFlight on 2026-07-17. When Orbit runs
// on the Mac itself there is no peer to route to, so the local runner is used.

const root = resolve(import.meta.dirname, '..');
const read = path => readFileSync(resolve(root, path), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `missing ${name}`);
  const start = match.index;
  const open = source.indexOf('{', source.indexOf(')', start));
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function runWithLocalIosRunner({ platform, strategies }) {
  const context = vm.createContext({
    process: { platform },
    BUILD_STRATEGIES: strategies,
  });
  vm.runInContext(extractFunction(read('src/server.js'), '_withLocalIosRunner'), context);
  return context._withLocalIosRunner;
}

const SUPPORTED = { 'ios-debug': { supported: true }, 'ios-release': { supported: true } };
const capacitorIos = () => ({
  android: { available: true, supported: true, framework: 'capacitor' },
  ios: { available: true, supported: true, framework: 'capacitor', requiresMac: true },
});

test('a Mac host marks the local iOS runner without touching the release config', () => {
  const withRunner = runWithLocalIosRunner({ platform: 'darwin', strategies: SUPPORTED });
  const result = withRunner(capacitorIos());

  assert.equal(result.ios.localRunner, true);
  // Array.from re-homes the vm realm's array so deepStrictEqual can compare it.
  assert.deepEqual(Array.from(result.ios.localRunnerTargets), ['ios-debug', 'ios-release']);
  // The android half and the original iOS fields must survive untouched.
  assert.equal(result.ios.framework, 'capacitor');
  assert.equal(result.android.supported, true);
});

test('the input object is not mutated', () => {
  const withRunner = runWithLocalIosRunner({ platform: 'darwin', strategies: SUPPORTED });
  const input = capacitorIos();
  withRunner(input);
  assert.equal(input.ios.localRunner, undefined);
});

test('a non-Mac host is left on the relay path', () => {
  for (const platform of ['win32', 'linux']) {
    const result = runWithLocalIosRunner({ platform, strategies: SUPPORTED })(capacitorIos());
    assert.equal(result.ios.localRunner, undefined, platform);
  }
});

test('an unsupported or absent iOS strategy does not claim a local runner', () => {
  const cases = [
    { 'ios-debug': { supported: true }, 'ios-release': { supported: false } },
    { 'ios-debug': { supported: true } },
    {},
  ];
  for (const strategies of cases) {
    const result = runWithLocalIosRunner({ platform: 'darwin', strategies })(capacitorIos());
    assert.equal(result.ios.localRunner, undefined, JSON.stringify(strategies));
  }
});

test('projects without a supported iOS capability are untouched', () => {
  const withRunner = runWithLocalIosRunner({ platform: 'darwin', strategies: SUPPORTED });

  assert.equal(withRunner(null), null);
  assert.equal(withRunner({ android: { available: true } }).ios, undefined);

  const unsupported = { ios: { available: true, supported: false, unsupportedReason: 'no ios project' } };
  assert.equal(withRunner(unsupported).ios.localRunner, undefined);
});

test('the local runner drives BuildRunner directly and is not gated by the relay probe', () => {
  const dashboard = read('src/dashboard.html');

  assert.match(dashboard, /const iosLocalRunner = mb\.ios\?\.localRunner === true;/);
  // iOS falls through to the same local endpoint Android already uses.
  assert.match(dashboard, /const onclick = \(isIos && !iosLocalRunner\)/);
  // The relay's readiness fields describe a peer that is not involved here.
  assert.match(dashboard, /const iosDisabled = isIos && !iosLocalRunner &&/);
  assert.match(dashboard, /if \(iosLocalRunner\) unavailable = '';/);
});
