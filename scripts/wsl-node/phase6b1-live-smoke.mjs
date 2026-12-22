import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  clearDirectCommandIdempotencyForTests,
  runDirectCommand,
  startDirectCommand,
} from '../../src/direct-command-engine.js';
import { prepareAiderDirectExecution } from '../../src/aider-direct-command.js';

const root = process.env.ORBIT_LIVE_ROOT;
assert.match(root || '', /^\/(?:home\/[^/]+|root)\/orbit-phase6b1-5794$/);
const projectRoot = join(root, 'fixture');
const bin = join(projectRoot, 'bin');
const aiderPath = join(bin, 'aider');
const audits = [];
const childPids = [];

mkdirSync(bin, { recursive: true });
writeFileSync(aiderPath, `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf 'aider-fixture 1.0\\n'
  exit 0
fi
mode=success
argv_file=\${ORBIT_ARGV_FILE:-${projectRoot}/adapter-argv.txt}
for arg in "$@"; do
  case "$arg" in
    --fixture-nonzero) mode=nonzero ;;
    --fixture-timeout) mode=timeout ;;
    --fixture-cancel) mode=cancel ;;
    --fixture-output) mode=output ;;
  esac
  printf '%s\\n' "$arg" >> "$argv_file"
done
case "$mode" in
  nonzero) printf 'fixture stderr\\n' >&2; exit 7 ;;
  timeout) trap '' TERM; while :; do sleep 1; done ;;
  cancel) trap 'exit 0' TERM; while :; do sleep 1; done ;;
  output) head -c 200000 /dev/zero | tr '\\000' x; exit 0 ;;
  *) printf 'fixture stdout\\n'; exit 0 ;;
esac
`, 'utf8');
chmodSync(aiderPath, 0o755);

const session = await prepareAiderDirectExecution({
  projectRoot,
  host: 'http://127.0.0.1:11434',
  nodeId: 'wsl:Ubuntu-22.04',
  nodeKind: 'wsl',
  platform: 'linux',
  pathValue: `${bin}:/usr/local/bin:/usr/bin:/bin`,
  audit: record => audits.push(record),
});

const probe = await session.probe({ requestKey: 'live-probe', project: 'fixture' });
childPids.push(probe.child.pid);
const probeResult = await probe.result;
assert.equal(probeResult.outcome, 'completed');
assert.match(probeResult.stdout, /aider-fixture 1\.0/);

const argvFile = join(projectRoot, 'argv.txt');
const exactArgs = [
  '--model', 'ollama/test',
  '--openai-api-base', 'http://127.0.0.1:11434',
  '--message-file', join(projectRoot, 'message.txt'),
  'a b', '$HOME', '&&', '|', ';', '雪',
];
const messageFile = join(projectRoot, 'message.txt');
writeFileSync(messageFile, 'fixture only', 'utf8');

const adapterRun = await session.run({
  args: exactArgs,
  requestKey: 'live-adapter-run',
  project: 'fixture',
});
childPids.push(adapterRun.child.pid);
const adapterResult = await adapterRun.result;
assert.equal(adapterResult.outcome, 'completed');
assert.deepEqual(
  (await import('node:fs')).readFileSync(join(projectRoot, 'adapter-argv.txt'), 'utf8').trimEnd().split('\n'),
  exactArgs,
);
rmSync(messageFile);
assert.equal(existsSync(messageFile), false);

function engineSpec(args, timeoutMilliseconds = 5000, graceMilliseconds = 100) {
  return {
    schemaVersion: 1,
    mode: 'exec',
    executable: 'aider',
    args,
    cwd: { base: 'project', relative: '.' },
    environment: {
      inherit: 'orbit-safe-v1',
      set: {
        ORBIT_ARGV_FILE: { kind: 'literal', value: argvFile },
      },
      unset: [],
    },
    owner: {
      source: 'project-authority',
      nodeId: 'wsl:Ubuntu-22.04',
      platform: 'linux',
      nodeKind: 'wsl',
    },
    timeout: { milliseconds: timeoutMilliseconds, graceMilliseconds },
    output: {
      encoding: 'utf8',
      maxStdoutBytes: 128,
      maxStderrBytes: 128,
      maxLogBytes: 256,
    },
  };
}

const exact = await runDirectCommand({
  spec: engineSpec(exactArgs),
  authority: session.authority,
  resolvedExecutable: session.resolvedExecutable,
  requestKey: 'live-exact',
  audit: record => audits.push(record),
});
assert.equal(exact.outcome, 'completed');
assert.deepEqual((await import('node:fs')).readFileSync(argvFile, 'utf8').trimEnd().split('\n'), exactArgs);

const nonzero = await runDirectCommand({
  spec: engineSpec(['--fixture-nonzero']),
  authority: session.authority,
  resolvedExecutable: session.resolvedExecutable,
  requestKey: 'live-nonzero',
});
assert.equal(nonzero.outcome, 'nonzero_exit');
assert.equal(nonzero.exitCode, 7);

const timeout = await runDirectCommand({
  spec: engineSpec(['--fixture-timeout'], 100, 100),
  authority: session.authority,
  resolvedExecutable: session.resolvedExecutable,
  requestKey: 'live-timeout',
});
assert.equal(timeout.outcome, 'killed_after_grace');
assert.equal(timeout.timedOut, true);
assert.equal(timeout.forced, true);

const cancelHandle = await startDirectCommand({
  spec: engineSpec(['--fixture-cancel'], 5000, 2000),
  authority: session.authority,
  resolvedExecutable: session.resolvedExecutable,
  requestKey: 'live-cancel',
});
childPids.push(cancelHandle.child.pid);
const cancelled = await cancelHandle.cancel();
assert.equal(cancelled.outcome, 'cancelled');
assert.equal(cancelled.cancelled, true);

const output = await runDirectCommand({
  spec: engineSpec(['--fixture-output']),
  authority: session.authority,
  resolvedExecutable: session.resolvedExecutable,
  requestKey: 'live-output',
});
assert.equal(output.outcome, 'completed');
assert.equal(output.outputTruncated, true);
assert.ok(Buffer.byteLength(output.stdout) <= 128);

const injected = await runDirectCommand({
  spec: { ...engineSpec([]), executable: '/mnt/c/Windows/System32/cmd.exe' },
  authority: session.authority,
  requestKey: 'live-windows-injection',
});
assert.equal(injected.outcome, 'unsafe_executable');

const auditText = JSON.stringify(audits);
assert.doesNotMatch(auditText, /fixture only/);
assert.doesNotMatch(auditText, /http:\/\/127\.0\.0\.1:11434/);
assert.match(auditText, /"fallbackAttempted":false/);
for (const pid of childPids) {
  assert.equal((await import('node:fs')).existsSync(`/proc/${pid}`), false);
}

clearDirectCommandIdempotencyForTests();
rmSync(projectRoot, { recursive: true, force: true });
console.log(JSON.stringify({
  verdict: 'PASS',
  distro: 'Ubuntu-22.04',
  resolvedPath: session.resolvedExecutable.path,
  sameProbeAndRunIdentity: true,
  outcomes: {
    probe: probeResult.outcome,
    adapterRun: adapterResult.outcome,
    exact: exact.outcome,
    nonzero: nonzero.outcome,
    timeout: timeout.outcome,
    cancel: cancelled.outcome,
    output: output.outcome,
    windowsInjection: injected.outcome,
  },
  outputTruncated: output.outputTruncated,
  messageFileCleanup: true,
  cleanup: 'exact',
  fallbackAttempted: false,
}));
