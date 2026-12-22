// #8558 (resend of #8552) — Orbit main spawned taskkill ~1/s with no trace in
// kill-audit.log. The scan and Git worker kill paths were the unaudited ones.
// Contract: a probe that exits normally never runs a tree kill, and a kill that
// does run is recorded in kill-audit.log before it fires.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { resetScanExecutorForTests } from '../src/scan-executor.js';
import { defineCliDiscoveryTarget, discoverCli, resetCliDiscoveryForTests } from '../src/cli-discovery.js';

test.after(async () => { await resetScanExecutorForTests(); });

async function withAuditHome(fn) {
  const root = mkdtempSync(join(tmpdir(), 'taskkill-8558-'));
  const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  process.env.USERPROFILE = root;
  process.env.HOME = root;
  await resetScanExecutorForTests(); // the worker reads its environment at start
  try {
    await fn(join(root, '.orbit', 'logs', 'kill-audit.log'));
  } finally {
    await resetScanExecutorForTests();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
    rmSync(root, { recursive: true, force: true });
  }
}
const auditLines = path => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : []);

function target(id, script, extra = {}) {
  return defineCliDiscoveryTarget(id, {
    label: id, providerCli: false, candidates: () => [process.execPath],
    args: ['-e', script], timeoutMs: 400, ...extra,
  });
}

test('#8558 a probe that exits normally never triggers a tree kill', async () => {
  await withAuditHome(async audit => {
    resetCliDiscoveryForTests();
    target('exits-clean-8558', 'process.stdout.write("ok")');
    for (let i = 0; i < 3; i++) {
      const found = await discoverCli('exits-clean-8558', { force: true });
      assert.equal(found.state, 'available');
    }
    assert.equal(auditLines(audit).filter(line => /taskkill/.test(line)).length, 0);
  });
});

test('#8558 a timed-out probe is tree-killed once and the kill is audited', { skip: process.platform !== 'win32' }, async () => {
  await withAuditHome(async audit => {
    resetCliDiscoveryForTests();
    target('hangs-8558', 'setTimeout(() => {}, 30000)');
    const found = await discoverCli('hangs-8558');
    assert.equal(found.state, 'unavailable');
    const kills = auditLines(audit).filter(line => /scan-worker-taskkill/.test(line));
    assert.equal(kills.length, 1, 'exactly one audited tree kill for one timeout');
  });
});

test('#8558 every taskkill call site in src is paired with an auditKill', () => {
  const sites = [
    'git-executor-worker.js', 'scan-executor-worker.js', 'memtrace-child-governor.js',
    'live-worktree-processes.js', 'sweep-process.js', 'verified-process-ownership.js',
    'windows-process-inspector-client.js',
  ];
  for (const file of sites) {
    const text = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    assert.match(text, /auditKill\(/, `${file} must audit its taskkill`);
  }
});
