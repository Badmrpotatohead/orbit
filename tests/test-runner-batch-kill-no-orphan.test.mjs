// A timed-out batch used to leave its electron test process running forever on
// POSIX: the glob runner SIGKILLed run-electron-node-test.mjs, whose detached
// electron child (its own process group) was only ever killed by the wrapper's
// SIGTERM handler. Observed: three orphans at ~90% CPU, one 7.7 hours old.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const globsSrc = readFileSync(join(repoRoot, 'scripts', 'run-electron-node-test-globs.mjs'), 'utf8');

function batchKillSignal() {
  const start = globsSrc.indexOf('function runTestFiles(');
  const body = globsSrc.slice(start, globsSrc.indexOf('\n}\n', start));
  return body.match(/killSignal:\s*'([A-Z]+)'/)?.[1];
}

function processesMentioning(marker) {
  const pids = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    try {
      if (readFileSync(`/proc/${entry}/cmdline`, 'utf8').includes(marker)) pids.push(Number(entry));
    } catch { /* exited */ }
  }
  return pids;
}

test('the batch kill signal is one the wrapper can forward to its process group', () => {
  assert.equal(batchKillSignal(), 'SIGTERM');
});

test('a timed-out batch leaves no orphaned electron behind', { skip: process.platform !== 'linux' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-batch-kill-'));
  const marker = `hang-${process.pid}-${Date.now()}.test.mjs`;
  const hangFile = join(dir, marker);
  writeFileSync(hangFile, "import test from 'node:test';\ntest('hangs', () => { for (;;) {} });\n");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  try {
    const result = spawnSync(process.execPath, ['scripts/run-electron-node-test.mjs', hangFile], {
      cwd: repoRoot, env, stdio: 'ignore', timeout: 8000, killSignal: batchKillSignal(),
    });
    assert.equal(result.error?.code, 'ETIMEDOUT', 'the hanging batch should hit the outer timeout');
    const deadline = Date.now() + 5000;
    let survivors = processesMentioning(marker);
    while (survivors.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      survivors = processesMentioning(marker);
    }
    for (const pid of survivors) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    assert.deepEqual(survivors, [], 'electron test process outlived its killed batch');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
