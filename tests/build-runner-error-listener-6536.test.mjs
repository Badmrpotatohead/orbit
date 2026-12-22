// #6536 — a failed build must not take down the server.
//
// BuildRunner extends EventEmitter and emits 'error' from three places
// (build-runner.js:317, :349, :593) — a versionCode bump that throws, a build
// step that throws, and a Fastlane/xcodebuild spawn that throws. Node's
// EventEmitter treats 'error' specially: emitting it with NO registered listener
// rethrows synchronously.
//
// No caller registers one. Both construction sites (server.js:66614, :66927) and
// The existing build-listener wiring registers stdout, stderr, build-warning,
// build-error, upload-* and exit — 'build-error' IS handled, 'error' is not, and
// the two are one word apart.
//
// src/index.js catches uncaughtException and does
// `setTimeout(() => process.exit(1), 500)`. So a single failed App Store /
// Play Store / mobile build — missing Fastlane, a bad Gradle step, a spawn EACCES
// — took down the ENTIRE Orbit server: every project, every in-flight prompt,
// every connected dashboard. Not just the build.
//
// The guard belongs on the class, not on the two call sites we happen to know
// about: any future caller that forgets is otherwise a whole-server outage. A
// caller that DOES attach its own 'error' listener still receives the event —
// EventEmitter invokes every registered listener — so this only removes the
// crash, never the handling.

import test from 'node:test';
import assert from 'node:assert/strict';

import { BuildRunner } from '../src/build-runner.js';

function makeRunner() {
  return new BuildRunner('test-project', 'C:/nonexistent', 'android-debug', {});
}

test('emitting error on a runner with no caller listener does not throw', () => {
  const runner = makeRunner();
  assert.doesNotThrow(
    () => runner.emit('error', new Error('fastlane exploded')),
    'an unhandled BuildRunner error must not be able to crash the process',
  );
});

test('a caller that attaches its own error listener still receives the error', () => {
  const runner = makeRunner();
  const seen = [];
  runner.on('error', err => seen.push(err));
  const boom = new Error('gradle step failed');
  runner.emit('error', boom);
  assert.equal(seen.length, 1, 'the caller listener must still fire');
  assert.equal(seen[0], boom, 'and must receive the original error');
});

test('the guard does not swallow any other event', () => {
  const runner = makeRunner();
  const lines = [];
  runner.on('stdout', line => lines.push(line));
  runner.emit('stdout', 'Gradle build 12% complete');
  assert.deepEqual(lines, ['Gradle build 12% complete']);
});
