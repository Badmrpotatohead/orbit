// #7617 — Git spawn attribution: the flag, the caller, the duplicate key, and
// the path guard. The load-bearing assertion is the first one: with
// ORBIT_GIT_SPAWN_TRACE unset (or set to anything but '1'), the instrumentation
// must be invisible — no stack capture, no file, no record. Every other
// property is only safe to have if that one holds, because this ships inside
// the server's Git path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { spawnSync as tracedSpawnSync } from '../src/instrumented-child-process.js';
import {
  beginGitSpawn,
  captureGitCaller,
  describeGitRequest,
  DUPLICATE_WINDOW_MS,
  endGitSpawn,
  flushGitSpawnTrace,
  gitProgramOf,
  gitSpawnTraceEnabled,
  gitSpawnTracePath,
  gitSpawnTraceStats,
  resetGitSpawnTraceForTests,
} from '../src/git-spawn-attribution.js';

// A scratch root whose `trace.jsonl` is under a `.orbit/tmp/` directory: the
// path guard accepts that shape, and nothing here can reach a real project.
function scratch(prefix = 'orbit-7617-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const traceDir = join(root, '.orbit', 'tmp');
  mkdirSync(traceDir, { recursive: true });
  return { root, traceDir, tracePath: join(traceDir, 'trace.jsonl') };
}

// Env changes must survive the whole async body, so this helper awaits it
// before restoring: a synchronous `body()` would restore the environment while
// the test was still suspended at its first await.
async function withEnv(values, body) {
  const saved = new Map();
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await body();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function readRecords(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

test('#7617 instrumentation is off by default and writes nothing', async () => {
  const { root, tracePath } = scratch();
  try {
    await withEnv({
      ORBIT_GIT_SPAWN_TRACE: undefined,
      ORBIT_GIT_SPAWN_TRACE_PATH: tracePath,
    }, async () => {
      await resetGitSpawnTraceForTests();
      assert.equal(gitSpawnTraceEnabled(), false, 'flag must default to off');
      assert.equal(gitSpawnTracePath(), tracePath, 'path resolution is independent of the flag');

      const handle = beginGitSpawn({ argv: ['rev-parse', 'HEAD'], cwd: root, phase: 'test' });
      assert.equal(handle, null, 'a disabled tracer returns no handle to record');
      endGitSpawn(handle, { status: 0 });

      // The real facade path, not a simulation of it: an actual `git --version`
      // through the module every bypass site already imports. `--version` does
      // not need a repository, so this asserts nothing about the temp dir.
      const result = tracedSpawnSync('git', ['--version'], { cwd: root, encoding: 'utf8' });
      assert.equal(result.status, 0);

      await flushGitSpawnTrace();
      assert.equal(existsSync(tracePath), false, 'no trace file may exist while the flag is off');
      assert.equal(gitSpawnTraceStats().recordsWritten, 0);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7617 only the literal value 1 arms the tracer', async () => {
  for (const value of ['', '0', 'false', 'true', 'yes', 'ON', '  ']) {
    await withEnv({ ORBIT_GIT_SPAWN_TRACE: value }, () => {
      assert.equal(gitSpawnTraceEnabled(), false, `"${value}" must not arm it`);
    });
  }
  await withEnv({ ORBIT_GIT_SPAWN_TRACE: '1' }, () => {
    assert.equal(gitSpawnTraceEnabled(), true);
  });
});

test('#7617 records the stack caller, subcommand, ref and duration', async () => {
  const { root, tracePath } = scratch();
  try {
    await withEnv({
      ORBIT_GIT_SPAWN_TRACE: '1',
      ORBIT_GIT_SPAWN_TRACE_PATH: tracePath,
    }, async () => {
      await resetGitSpawnTraceForTests();
      const result = tracedSpawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: process.cwd(), encoding: 'utf8' });
      assert.equal(result.status, 0);
      await flushGitSpawnTrace();

      const records = readRecords(tracePath);
      assert.equal(records.length, 1, 'exactly one record for one spawn');
      const [record] = records;
      assert.equal(record.schema, 'orbit.git-spawn-trace/1');
      assert.equal(record.phase, 'sync');
      assert.equal(record.subcommand, 'rev-parse');
      assert.equal(record.rawArgv1, 'rev-parse');
      assert.equal(record.ref, null, 'an option is not a referenced ref');
      assert.ok(record.durationMs >= 0);
      assert.equal(record.status, 0);
      assert.match(record.duplicateKey, /^op:[0-9a-f]{16}$/);
      assert.equal(record.duplicate, false);
      assert.equal(record.duplicateWindowMs, DUPLICATE_WINDOW_MS);
      // The caller must be this test file read from the stack, not a label the
      // test handed in: that is the property the audit depends on.
      assert.ok(
        String(record.caller || '').includes('git-spawn-attribution-7617.test.mjs:'),
        `caller should be the calling test file, got ${record.caller}`,
      );
      assert.ok(record.callerChain.length >= 1);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7617 flags the second identical request inside the duplicate window', async () => {
  const { root, tracePath } = scratch();
  try {
    await withEnv({
      ORBIT_GIT_SPAWN_TRACE: '1',
      ORBIT_GIT_SPAWN_TRACE_PATH: tracePath,
    }, async () => {
      await resetGitSpawnTraceForTests();
      const descriptor = { argv: ['status', '--porcelain=v1'], cwd: root, phase: 'test' };
      endGitSpawn(beginGitSpawn(descriptor), { status: 0 });
      endGitSpawn(beginGitSpawn(descriptor), { status: 0 });
      // A different ref is a different question and must not be counted twice.
      endGitSpawn(beginGitSpawn({ ...descriptor, argv: ['status', '--porcelain=v1', 'HEAD'] }), { status: 0 });
      await flushGitSpawnTrace();

      const records = readRecords(tracePath);
      assert.equal(records.length, 3);
      assert.equal(records[0].duplicate, false);
      assert.equal(records[1].duplicate, true, 'same key inside 5 s is a duplicate');
      assert.equal(records[1].duplicateKey, records[0].duplicateKey);
      assert.equal(records[1].duplicateOfTs, records[0].ts);
      assert.equal(records[2].duplicate, false, 'a different ref is a different request');
      assert.notEqual(records[2].duplicateKey, records[0].duplicateKey);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7617 refuses a trace path outside .orbit/tmp', async () => {
  const { root, tracePath } = scratch();
  const outside = join(root, 'outside.jsonl');
  try {
    await withEnv({
      ORBIT_GIT_SPAWN_TRACE: '1',
      ORBIT_GIT_SPAWN_TRACE_PATH: outside,
    }, async () => {
      await resetGitSpawnTraceForTests();
      const resolved = gitSpawnTracePath({ cwd: root });
      assert.notEqual(resolved, outside, 'an outside path must never be used');
      assert.ok(resolved.includes(`${join('.orbit', 'tmp')}`), `fallback must stay under .orbit/tmp, got ${resolved}`);

      endGitSpawn(beginGitSpawn({ argv: ['rev-parse', 'HEAD'], cwd: root, phase: 'test' }), { status: 0 });
      await flushGitSpawnTrace();
      assert.equal(existsSync(outside), false, 'nothing may be written outside .orbit/tmp');
      assert.equal(gitSpawnTraceStats().refusedPaths, 1);
      const fallback = join(root, '.orbit', 'tmp', `git-spawn-trace-${process.pid}.jsonl`);
      assert.equal(resolved, fallback);
      assert.equal(readRecords(fallback).length, 1, 'the fallback file is the one that received the record');
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7617 canonicalizes the request identity', () => {
  const windowsish = describeGitRequest(['-C', 'C:/Repo/A', 'status'], { cwd: 'C:/Repo/A' });
  assert.equal(windowsish.subcommand, 'status', '-C consumes its value, so the subcommand is status');
  assert.equal(windowsish.rawArgv1, '-C', 'raw argv[1] is preserved even when it is an option');
  const same = describeGitRequest(['-C', 'c:\\repo\\a\\', 'status'], { cwd: 'c:/repo/a/' });
  assert.equal(same.duplicateKey, windowsish.duplicateKey, 'case and separators must not fork the key');
  const different = describeGitRequest(['-C', 'C:/Repo/B', 'status'], { cwd: 'C:/Repo/B' });
  assert.notEqual(different.duplicateKey, windowsish.duplicateKey);
});

test('#7617 treats two different stdin payloads as two different questions', () => {
  const argv = ['apply', '--cached', '--check', '--reverse', '--binary', '--whitespace=nowarn', '-'];
  const withoutPayload = describeGitRequest(argv, { cwd: 'C:/Repo/A' });
  assert.equal(withoutPayload.identityComplete, false, 'argv cannot tell two patches apart');
  const first = describeGitRequest(argv, { cwd: 'C:/Repo/A', input: 'diff --git a/x b/x\n+1\n' });
  const second = describeGitRequest(argv, { cwd: 'C:/Repo/A', input: 'diff --git a/x b/x\n+2\n' });
  assert.equal(first.identityComplete, true, 'a supplied payload completes the identity');
  assert.notEqual(first.duplicateKey, second.duplicateKey);
  assert.equal(first.duplicateKey, describeGitRequest(argv, { cwd: 'C:/Repo/A', input: 'diff --git a/x b/x\n+1\n' }).duplicateKey);
  assert.notEqual(first.payloadDigest, second.payloadDigest);
});

test('#7617 classifies the Git program and skips other commands', () => {
  assert.equal(gitProgramOf('git'), 'git');
  assert.equal(gitProgramOf('git.exe'), 'git.exe');
  assert.equal(gitProgramOf('C:\\Program Files\\Git\\cmd\\git.exe'), 'git.exe');
  assert.equal(gitProgramOf('node'), null);
  assert.equal(gitProgramOf(''), null);
  // The caller capture must never report the tracer itself.
  const { caller, chain } = captureGitCaller();
  assert.ok(caller === null || !caller.startsWith('src/git-spawn-attribution.js'));
  assert.ok(chain.every(frame => !frame.startsWith('src/git-spawn-attribution.js')));
});
