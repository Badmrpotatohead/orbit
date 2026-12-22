// Prompt #7624a: an agent's test run cannot hang forever. Three hangs on
// 2026-09-17 shared one shape -- a test process that finished its work and
// then waited forever on an open handle -- and none of them went through
// scripts/run-electron-node-test.mjs. These tests exercise the runner's own
// defenses directly: --test-force-exit/--test-timeout applied by default, an
// explicit caller value still winning, and a genuinely wedged file being
// killed and named rather than waited on forever.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const runner = join(repoRoot, 'scripts', 'run-electron-node-test.mjs');

function fixtureRelative(name) {
  return relative(repoRoot, join(repoRoot, 'tests', 'fixtures', name)).replace(/\\/g, '/');
}

const openListenerFixture = fixtureRelative('hang-bound-7624a-open-listener.mjs');
const blockedLoopFixture = fixtureRelative('hang-bound-7624a-blocked-loop.mjs');
const neverSettlesFixture = fixtureRelative('hang-bound-7624a-never-settles.mjs');

// This very file runs as a node:test worker, which means NODE_TEST_CONTEXT is
// already set in its own env. Left in place, a nested `node --test` inherits
// it, believes it is itself a worker, and exits 0 having run nothing (the same
// trap run-electron-node-test.mjs deletes this for). Strip it before any probe
// below so a "bare" spawn is actually bare.
function bareEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

test('a bare `node --test` run does not exit on its own when a test leaves a listener open', () => {
  const result = spawnSync(process.execPath, ['--test', openListenerFixture], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 3000,
    killSignal: 'SIGKILL',
    env: bareEnv(),
  });
  // A bounded probe, not a real forever-hang: the one test in this fixture
  // passes instantly, so a healthy process would already have exited within
  // 3s. Still being alive at the bound is the q12258/#7615 failure shape.
  assert.equal(
    result.error?.code,
    'ETIMEDOUT',
    `expected the bare run to still be alive at the probe bound; got ${JSON.stringify({ status: result.status, error: result.error?.message })}`,
  );
});

test('the runner exits cleanly on the same fixture because it applies --test-force-exit by default', () => {
  const result = spawnSync(process.execPath, [runner, openListenerFixture], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    killSignal: 'SIGKILL',
  });
  assert.equal(result.error, undefined, `runner did not exit inside its own bound: ${JSON.stringify(result.error)}`);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.doesNotMatch(result.stderr, /CHILD TIMEOUT/);
});

test('the runner kills a genuinely wedged file, names it, and exits non-zero within its bound', () => {
  const result = spawnSync(process.execPath, [runner, blockedLoopFixture], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    killSignal: 'SIGKILL',
    env: {
      ...process.env,
      ORBIT_TEST_CHILD_TIMEOUT_MS: '1000',
      ORBIT_TEST_CHILD_GRACE_MS: '1000',
    },
  });
  assert.equal(result.error, undefined, `expected the runner's own bound to fire before the probe's 30s ceiling: ${JSON.stringify(result.error)}`);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CHILD TIMEOUT: electron was still running after 2000ms \(1000ms timeout \+ 1000ms grace\) and was killed/);
  assert.match(result.stderr, /file\(s\) that had not reported a result:/);
  assert.match(result.stderr, new RegExp(blockedLoopFixture.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('an explicit --test-timeout passed by the caller is respected, not overridden by the runner default', () => {
  const startedAt = Date.now();
  const result = spawnSync(process.execPath, [runner, '--test-timeout=500', neverSettlesFixture], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    killSignal: 'SIGKILL',
  });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(result.error, undefined, `runner did not exit inside its own bound: ${JSON.stringify(result.error)}`);
  // The runner's own default is 120000ms; if the explicit 500ms were not
  // honored (e.g. overridden or duplicated), this would run out closer to
  // that default instead of ending shortly after 500ms.
  assert.ok(elapsedMs < 30000, `expected the explicit 500ms --test-timeout to end this well under the 120000ms default; took ${elapsedMs}ms`);
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
});
