// ============================================================
// Orbit — spawnAgent tests (Sprint 3.1)
// ============================================================
// Run via: node --test src/spawn-helpers.test.js
//
// Uses Node's built-in test runner (`node:test`). No external test
// framework dependency added.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnAgent, validateCwd, buildBaseEnv, buildChildEnv } from './spawn-helpers.js';

// Use the orbit project root (parent of src/) as the projectRoot for tests
// that need a real, existing path inside which to spawn. fileURLToPath
// handles platform-specific decoding (Windows drive letters, %20 spaces).
const PROJECT_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const NODE_BIN = process.execPath;

// Self-terminating Node one-liner that echoes stdin to stdout. The 'end'
// handler is essential — without it the child hangs after stdin closes.
const STDIN_ECHO_SCRIPT =
  "let chunks=[];process.stdin.on('data',c=>chunks.push(c));" +
  "process.stdin.on('end',()=>{process.stdout.write(Buffer.concat(chunks));process.exit(0);})";

const ENV_DUMP_SCRIPT = "process.stdout.write(JSON.stringify(process.env))";

test('1. cwd outside projectRoot throws', async () => {
  const outside = os.tmpdir(); // exists, but not inside the orbit repo
  await assert.rejects(
    spawnAgent({
      cmd: NODE_BIN,
      args: ['-e', '"noop"'],
      cwd: outside,
      projectRoot: PROJECT_ROOT,
      label: 'test1',
    }),
    (err) => /outside projectRoot/.test(err.message)
  );
});

test('2. cwd that does not exist throws from validation, not from spawn', async () => {
  const nonexistent = path.join(PROJECT_ROOT, 'path', 'that', 'will', 'never', 'exist', 'xyz');
  await assert.rejects(
    spawnAgent({
      // Use an obviously invalid binary so that if validation were skipped
      // we'd see a different error (ENOENT for the binary). Validation must
      // run first and produce 'does not exist'.
      cmd: 'no-such-command-xyz-zzz',
      args: [],
      cwd: nonexistent,
      projectRoot: PROJECT_ROOT,
      label: 'test2',
    }),
    (err) => {
      assert.ok(
        /does not exist/.test(err.message),
        `Expected 'does not exist' in message, got: ${err.message}`
      );
      // The error should be from validateCwd, not from spawn — the cmd
      // 'no-such-command-xyz-zzz' would yield an ENOENT/spawn error
      // mentioning the command name if reached.
      assert.ok(
        !/no-such-command-xyz-zzz/.test(err.message),
        `Validation should fire before spawn; got spawn-side error: ${err.message}`
      );
      return true;
    }
  );
});

test('3. stdin delivery — child receives prompt content', async () => {
  const result = await spawnAgent({
    cmd: NODE_BIN,
    args: ['-e', STDIN_ECHO_SCRIPT],
    cwd: PROJECT_ROOT,
    projectRoot: PROJECT_ROOT,
    stdin: 'hello from stdin',
    label: 'test3',
    timeoutMs: 10_000,
  });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, 'hello from stdin');
});

test('4. env allowlist — process.env secrets are not inherited', async () => {
  const SECRET_NAME = 'ORBIT_TEST_SECRET';
  process.env[SECRET_NAME] = 'should-not-appear';
  try {
    const result = await spawnAgent({
      cmd: NODE_BIN,
      args: ['-e', ENV_DUMP_SCRIPT],
      cwd: PROJECT_ROOT,
      projectRoot: PROJECT_ROOT,
      label: 'test4',
      timeoutMs: 10_000,
    });
    assert.equal(result.code, 0);
    const childEnv = JSON.parse(result.stdout);
    assert.ok(
      !(SECRET_NAME in childEnv),
      `Expected '${SECRET_NAME}' to be filtered out of child env, but it was inherited. ` +
      `This means the env allowlist failed and the child sees the parent's secrets.`
    );
  } finally {
    delete process.env[SECRET_NAME];
  }
});

test('5. opts.env with secret-pattern key without allowSecretsInEnv throws', async () => {
  await assert.rejects(
    spawnAgent({
      cmd: NODE_BIN,
      args: ['-e', '"noop"'],
      cwd: PROJECT_ROOT,
      projectRoot: PROJECT_ROOT,
      env: { API_KEY: 'x' },
      label: 'test5',
    }),
    (err) => /secret-pattern keys/.test(err.message)
  );
});

test('6. opts.env with secret-pattern key WITH allowSecretsInEnv succeeds and forwards', async () => {
  const result = await spawnAgent({
    cmd: NODE_BIN,
    args: ['-e', ENV_DUMP_SCRIPT],
    cwd: PROJECT_ROOT,
    projectRoot: PROJECT_ROOT,
    env: { API_KEY: 'x' },
    allowSecretsInEnv: true,
    label: 'test6',
    timeoutMs: 10_000,
  });
  assert.equal(result.code, 0);
  const childEnv = JSON.parse(result.stdout);
  assert.equal(childEnv.API_KEY, 'x');
});

test('7. timeout rejects with timeout error', async () => {
  // Long-sleep child; we never let it finish naturally.
  await assert.rejects(
    spawnAgent({
      cmd: NODE_BIN,
      args: ['-e', 'setTimeout(()=>{},60000)'],
      cwd: PROJECT_ROOT,
      projectRoot: PROJECT_ROOT,
      timeoutMs: 200,
      label: 'test7',
    }),
    (err) => /timed out after 200ms/.test(err.message)
  );
});

test('8. non-zero exit resolves (does not reject)', async () => {
  const result = await spawnAgent({
    cmd: NODE_BIN,
    args: ['-e', 'process.exit(1)'],
    cwd: PROJECT_ROOT,
    projectRoot: PROJECT_ROOT,
    label: 'test8',
    timeoutMs: 10_000,
  });
  assert.equal(result.code, 1);
  assert.equal(result.signal, null);
});

// ============================================================
// Sprint 3.2.5 — onSpawn / onStdout / onStderr / named exports
// ============================================================

test('9. onSpawn fires exactly once and receives ChildProcess', async () => {
  let callCount = 0;
  let spawnedChild = null;
  await spawnAgent({
    cmd: NODE_BIN,
    args: ['-e', 'setTimeout(()=>{},500)'],
    cwd: PROJECT_ROOT,
    projectRoot: PROJECT_ROOT,
    onSpawn: (child) => { callCount++; spawnedChild = child; },
    timeoutMs: 5_000,
    label: 'test9',
  });
  assert.equal(callCount, 1, `expected 1 call, got ${callCount}`);
  assert.ok(spawnedChild?.pid > 0, 'child pid not present');
});

test('10. onSpawn throwing kills child and rejects with the thrown error', async () => {
  let spawnedChild = null;
  await assert.rejects(
    spawnAgent({
      cmd: NODE_BIN,
      args: ['-e', 'setTimeout(()=>{},5000)'],
      cwd: PROJECT_ROOT,
      projectRoot: PROJECT_ROOT,
      onSpawn: (child) => { spawnedChild = child; throw new Error('test throw'); },
      timeoutMs: 3_000,
      label: 'test10',
    }),
    (err) => {
      // Must be the onSpawn error, NOT a child-killed or timeout error.
      assert.strictEqual(err.message, 'test throw');
      return true;
    }
  );
  // Wait for the SIGKILL'd child to die, then verify via exitCode/signalCode
  // (cross-platform — Windows does not surface ESRCH the same way).
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(
    spawnedChild.exitCode !== null || spawnedChild.signalCode !== null,
    'child still running after onSpawn throw'
  );
});

test('11. onStdout receives chunks; result.stdout is also fully populated', async () => {
  const chunks = [];
  const result = await spawnAgent({
    cmd: NODE_BIN,
    args: ['-e', "process.stdout.write('hello'); process.stdout.write(' world');"],
    cwd: PROJECT_ROOT,
    projectRoot: PROJECT_ROOT,
    onStdout: (chunk) => chunks.push(chunk),
    timeoutMs: 10_000,
    label: 'test11',
  });
  assert.ok(chunks.length >= 1, 'no chunks received');
  for (const c of chunks) {
    assert.ok(Buffer.isBuffer(c), 'onStdout chunk is not a Buffer');
  }
  assert.strictEqual(Buffer.concat(chunks).toString(), 'hello world');
  assert.strictEqual(result.stdout, 'hello world'); // buffer still populated
});

test('12. onStderr receives chunks; result.stderr is also fully populated', async () => {
  const chunks = [];
  const result = await spawnAgent({
    cmd: NODE_BIN,
    args: ['-e', "process.stderr.write('err chunk');"],
    cwd: PROJECT_ROOT,
    projectRoot: PROJECT_ROOT,
    onStderr: (chunk) => chunks.push(chunk),
    timeoutMs: 10_000,
    label: 'test12',
  });
  for (const c of chunks) {
    assert.ok(Buffer.isBuffer(c), 'onStderr chunk is not a Buffer');
  }
  assert.strictEqual(Buffer.concat(chunks).toString(), 'err chunk');
  assert.strictEqual(result.stderr, 'err chunk');
});

test('13. onStdout callback error is non-fatal; Promise resolves and buffer populated', async () => {
  const result = await spawnAgent({
    cmd: NODE_BIN,
    args: ['-e', "process.stdout.write('data');"],
    cwd: PROJECT_ROOT,
    projectRoot: PROJECT_ROOT,
    onStdout: () => { throw new Error('callback error'); },
    timeoutMs: 10_000,
    label: 'test13',
  });
  assert.strictEqual(result.code, 0, 'Promise rejected instead of resolving');
  // Use includes() rather than strictEqual — defensive against rare chunk-split timing.
  assert.ok(
    result.stdout.includes('data'),
    `result.stdout missing 'data', got: ${result.stdout}`
  );
});

test('14. validateCwd and buildChildEnv callable as named exports', () => {
  // validateCwd: inside projectRoot → no throw
  validateCwd(PROJECT_ROOT, PROJECT_ROOT);

  // validateCwd: outside projectRoot → throws
  assert.throws(
    () => validateCwd(os.tmpdir(), PROJECT_ROOT),
    /outside projectRoot/
  );

  // buildChildEnv: empty caller env → returns object with PATH
  const env = buildChildEnv({}, false);
  assert.ok('PATH' in env, 'buildChildEnv missing PATH');

  // buildChildEnv: secret-pattern key without allowSecretsInEnv → throws
  assert.throws(
    () => buildChildEnv({ SECRET_KEY: 'x' }, false),
    /secret-pattern|allowSecretsInEnv/i
  );

  // buildChildEnv: secret-pattern key WITH allowSecretsInEnv → succeeds
  const envWithSecret = buildChildEnv({ API_KEY: 'x' }, true);
  assert.strictEqual(envWithSecret.API_KEY, 'x');
});

test('15. onSpawn fires before any onStdout chunks', async () => {
  const events = [];
  await spawnAgent({
    cmd: NODE_BIN,
    // 200ms delay (not 50ms) for CI margin against load-induced timing flakes.
    args: ['-e', "setTimeout(() => process.stdout.write('data'), 200);"],
    cwd: PROJECT_ROOT,
    projectRoot: PROJECT_ROOT,
    onSpawn: () => events.push('spawn'),
    onStdout: () => events.push('stdout'),
    timeoutMs: 5_000,
    label: 'test15',
  });
  assert.strictEqual(
    events[0],
    'spawn',
    `expected spawn first, got: ${JSON.stringify(events)}`
  );
  assert.ok(events.includes('stdout'), 'no stdout event recorded');
});

test('16. locale env allowlist preserves configured values and applies macOS defaults only', () => {
  const localeKeys = ['LANG', 'LC_ALL', 'LC_CTYPE'];
  const previous = Object.fromEntries(localeKeys.map((key) => [key, process.env[key]]));
  try {
    process.env.LANG = 'en_GB.ISO8859-1';
    process.env.LC_ALL = 'C';
    process.env.LC_CTYPE = 'en_GB.ISO8859-1';

    const configured = buildBaseEnv('darwin');
    assert.equal(configured.LANG, 'en_GB.ISO8859-1');
    assert.equal(configured.LC_ALL, 'C');
    assert.equal(configured.LC_CTYPE, 'en_GB.ISO8859-1');

    for (const key of localeKeys) delete process.env[key];

    const darwinFallback = buildBaseEnv('darwin');
    assert.equal(darwinFallback.LANG, 'en_US.UTF-8');
    assert.equal(darwinFallback.LC_ALL, 'en_US.UTF-8');
    assert.equal(darwinFallback.LC_CTYPE, undefined);

    const windows = buildBaseEnv('win32');
    for (const key of localeKeys) assert.equal(windows[key], undefined);
  } finally {
    for (const key of localeKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});
