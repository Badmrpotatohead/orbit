// #7486 — every synchronous subprocess through the shared facade is bounded by
// default, so a child whose pipe outlives it cannot hold the server forever.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DEFAULT_SYNC_SUBPROCESS_TIMEOUT_MS,
  execFileSync,
  execSync,
  spawnSync,
} from '../src/instrumented-child-process.js';
import { RUNNER_COMMIT_GIT_TIMEOUT_MS } from '../src/runner-commit.js';

test('the default bound is 60 s (#7486)', () => {
  assert.equal(DEFAULT_SYNC_SUBPROCESS_TIMEOUT_MS, 60_000);
});

test('an explicit timeout overrides the default (#7486)', () => {
  const script = 'setTimeout(() => {}, 30000)';
  const started = Date.now();
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 800 });
  assert.ok(Date.now() - started < 15_000);
  assert.equal(result.error?.code, 'ETIMEDOUT');
  assert.throws(
    () => execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 800 }),
    (error) => error.code === 'ETIMEDOUT',
  );
  assert.throws(
    () => execSync(`"${process.execPath}" -e "${script}"`, { encoding: 'utf8', timeout: 800 }),
    (error) => error.code === 'ETIMEDOUT',
  );
});

test('short commands are unaffected by the default (#7486)', () => {
  const result = spawnSync(process.execPath, ['-e', 'process.stdout.write("ok")'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'ok');
  assert.equal(execFileSync(process.execPath, ['-e', 'process.stdout.write("ok")'], { encoding: 'utf8' }), 'ok');
});

test('the facade applies the default when a caller passes none (#7486)', () => {
  const source = readFileSync(new URL('../src/instrumented-child-process.js', import.meta.url), 'utf8');
  assert.match(source, /timeout:\s*base\.timeout\s*\?\?\s*DEFAULT_SYNC_SUBPROCESS_TIMEOUT_MS/);
  for (const raw of ['_spawnSync', '_execFileSync', '_execSync']) {
    assert.match(source, new RegExp(`${raw}\\(command,[^\\n]*withDefaults\\(options\\)`), `${raw} must go through withDefaults`);
  }
});

test('server.js sync wrappers carry the same default (#7486)', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  for (const raw of ['_rawSpawnSync(command', '_rawExecFileSync(command', '_rawExecSync(command']) {
    const line = source.split('\n').find(text => text.includes(raw));
    assert.ok(line, `${raw} wrapper exists`);
    assert.match(line, /timeout: options\?\.timeout \?\? DEFAULT_SYNC_SUBPROCESS_TIMEOUT_MS/, `${raw} wrapper is bounded`);
  }
});

test('the hook-running commit path keeps a longer bound (#7486)', () => {
  assert.ok(RUNNER_COMMIT_GIT_TIMEOUT_MS > DEFAULT_SYNC_SUBPROCESS_TIMEOUT_MS);
  assert.ok(RUNNER_COMMIT_GIT_TIMEOUT_MS <= 15 * 60_000);
});
