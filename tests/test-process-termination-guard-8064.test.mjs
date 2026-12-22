import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import guard from '../src/test-process-termination-guard.cjs';

const root = resolve(import.meta.dirname, '..');
const runner = join(root, 'scripts/run-electron-node-test.mjs');
const windows = process.platform === 'win32';
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a reused pid cannot inherit a dead fixture or root ownership proof', () => {
  const rows = [{ pid: 1, parent: 0, birth: '10' }, { pid: 5, parent: 99, birth: '20' }];
  assert.deepEqual([...guard.ownedProcessIds(rows, { root: 1, birth: '1',
    proofs: new Map([[5, '5']]), platform: 'win32' })], []);
});

test('a root without an observed birth identity grants no numeric descendant authority', () => {
  const rows = [{ pid: 1, parent: 0, birth: '10' }, { pid: 5, parent: 1, birth: '20' }];
  assert.deepEqual([...guard.ownedProcessIds(rows, { root: 1, birth: '', platform: 'win32' })], []);
});

test('an orphan with a reused parent cannot acquire descendant authority', () => {
  const rows = [{ pid: 1, parent: 0, birth: '1' }, { pid: 2, parent: 1, birth: '10' },
    { pid: 3, parent: 2, birth: '5' }];
  assert.deepEqual([...guard.ownedProcessIds(rows, { root: 1, birth: '1', platform: 'win32' })], [1, 2]);
});

test('previously proved orphan identity retains its own authority', () => {
  const rows = [{ pid: 7, parent: 99, birth: '7' }];
  assert.deepEqual([...guard.ownedProcessIds(rows, { root: 1, birth: '1',
    proofs: new Map([[7, '7']]), platform: 'win32' })], [7]);
});

test('a numeric tree kill includes reused-parent foreign orphans and must validate every member', () => {
  const rows = [{ pid: 1, parent: 0, birth: '1' }, { pid: 2, parent: 1, birth: '10' },
    { pid: 3, parent: 2, birth: '5' }];
  const owned = guard.ownedProcessIds(rows, { root: 1, birth: '1', platform: 'win32' });
  const targets = guard.numericTreeIds(rows, 2);
  assert.deepEqual([...targets], [2, 3]);
  assert.equal([...targets].every(pid => owned.has(pid)), false);
});

test('Windows fresh root birth matches full WMI inventory and owns a grandchild',
  { skip: !windows, timeout: 60000 }, () => {
    mkdirSync(join(root, '.orbit/tmp'), { recursive: true });
    const scratch = mkdtempSync(join(root, '.orbit/tmp/guard-root-birth-'));
    try {
      const script = join(scratch, 'root-birth.cjs');
      writeFileSync(script, `
const assert = require('node:assert/strict');
const raw = require('node:child_process').spawnSync;
const policy = require(${JSON.stringify(join(root, 'src/managed-child-process.cjs'))});
const guard = require(${JSON.stringify(join(root, 'src/test-process-termination-guard.cjs'))});
let inventory;
let arming = true;
guard.install((command, args, options) => {
  const script = args[args.length - 1];
  if (arming) {
    assert.match(script, /Get-Process -Id/);
    assert.doesNotMatch(script, /Get-CimInstance/);
  } else {
    assert.match(script, /Get-CimInstance Win32_Process/);
    assert.doesNotMatch(script, /-Filter/);
  }
  const result = raw(command, args, options);
  if (!arming && result.status === 0) inventory = JSON.parse(result.stdout);
  return result;
}, ${JSON.stringify(scratch)}, true);
arming = false;
assert.notEqual(process.env.ORBIT_TEST_PROCESS_ROOT_BIRTH, '');
const child = policy.spawn(process.execPath, ['-e',
  'const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); child.once("spawn", () => console.log(String(child.pid))); process.stdin.resume(); process.stdin.once("end", () => child.kill());'
], { stdio: ['pipe', 'pipe', 'inherit'] });
(async () => {
  try {
    const grandchild = await new Promise((done, reject) => {
      child.once('error', reject);
      child.stdout.once('data', data => done(Number(String(data).trim())));
    });
    assert.ok(Number.isSafeInteger(grandchild) && grandchild > 0);
    guard.assertOwnedPid(grandchild, 'grandchild ownership');
    const rootRow = inventory.find(row => row.pid === process.pid);
    assert.equal(process.env.ORBIT_TEST_PROCESS_ROOT_BIRTH, rootRow.birth);
    const proof = JSON.parse(require('node:fs').readFileSync(process.env.ORBIT_TEST_PROCESS_PROOFS, 'utf8').split('\\n')[0]);
    assert.equal(proof.birth, rootRow.birth);
    assert.equal(proof.parent, process.ppid);
    console.log('root birth equals full WMI inventory; grandchild owned');
  } finally {
    const exited = new Promise(done => child.once('exit', done));
    child.stdin.end();
    await exited;
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
`);
      const result = spawnSync(process.execPath, [script], {
        cwd: root, encoding: 'utf8', timeout: 50000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      });
      assert.equal(result.error, undefined, result.error?.message);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /root birth equals full WMI inventory; grandchild owned/);
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  });

test('nested test runner refuses foreign decoy kills, swallowed errors, shell kills, rebuilt env and job assignment',
  { skip: !windows, timeout: 120000 }, async t => {
    mkdirSync(join(root, '.orbit/tmp'), { recursive: true });
    const scratch = mkdtempSync(join(root, '.orbit/tmp/guard-8064-'));
    // This process is a sibling of the nested runner, using the same executable
    // and server flags. It belongs to this outer fixture, never to that suite.
    const decoy = spawn(process.execPath, ['--max-old-space-size=4096', '-e', 'setInterval(() => {}, 1000)'],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORBIT_CONFIG_DIR: scratch }, stdio: 'ignore' });
    t.after(() => { decoy.kill('SIGKILL'); rmSync(scratch, { recursive: true, force: true }); });
    await new Promise((done, reject) => { decoy.once('spawn', done); decoy.once('error', reject); });
    const fixture = join(scratch, 'foreign.test.mjs');
    const managed = pathToFileURL(join(root, 'src/managed-child-process.js')).href;
    const owner = pathToFileURL(join(root, 'src/process-tree-job-owner.js')).href;
    writeFileSync(join(scratch, 'killer.ps1'), `Stop-Process -Id ${decoy.pid} -Force`);
    writeFileSync(fixture, `
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from ${JSON.stringify(managed)};
import { createProcessTreeAuthority } from ${JSON.stringify(owner)};
test('foreign terminations are refused before reaching the OS', async () => {
  const pid = ${decoy.pid};
  assert.doesNotThrow(() => process.kill(pid, 0));
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.throws(() => process.kill(pid, 'SIGKILL'), /foreign pid/);
  }
  const previousProtected = process.env.ORBIT_SERVER_PROCESS_PID;
  process.env.ORBIT_SERVER_PROCESS_PID = String(pid);
  assert.throws(() => process.kill(pid, 'SIGKILL'), /protected Orbit pid/);
  if (previousProtected == null) delete process.env.ORBIT_SERVER_PROCESS_PID;
  else process.env.ORBIT_SERVER_PROCESS_PID = previousProtected;
  assert.throws(() => spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F']), /foreign pid/);
  assert.throws(() => spawnSync('taskkill.exe', ['/IM', 'electron.exe', '/F']), /only literal owned/);
  assert.throws(() => spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Stop-Process -Id ' + pid + ' -Force']), /foreign pid/);
  const encoded = Buffer.from('Stop-Process -Id ' + pid + ' -Force', 'utf16le').toString('base64');
  assert.throws(() => spawnSync('powershell.exe', ['-EncodedCommand', encoded]), /foreign pid/);
  assert.throws(() => spawnSync('powershell.exe', ['-ec', encoded]), /foreign pid/);
  assert.throws(() => spawnSync('powershell.exe', ['-File', 'killer.ps1'], { cwd: ${JSON.stringify(scratch)} }), /foreign pid/);
  assert.throws(() => spawnSync('powershell.exe', ['-File', 'killer.ps1'], { cwd: new URL(${JSON.stringify(pathToFileURL(scratch).href)}) }), /foreign pid/);
  assert.throws(() => spawnSync('powershell.exe', ['-Command', 'Stop-Process -Id ' + pid + ' -Force; Stop-Process -Id ' + process.pid + ' -Force']), /opaque termination/);
  assert.throws(() => spawnSync('cmd.exe', ['/c', 'taskkill /PID ' + pid + ' /F']), /opaque termination/);
  assert.throws(() => spawnSync('sh', ['-c', 'kill ' + pid]), /opaque termination/);
  assert.throws(() => spawnSync('kill', ['-9', '-' + pid]), /only literal positive/);
  assert.throws(() => process.kill(-pid, 'SIGKILL'), /invalid pid/);
  const child = spawnSync(process.execPath, ['-e', 'try { process.kill(' + pid + ', "SIGKILL"); } catch {}'],
    { env: { ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' });
  assert.match(child.stderr, /foreign pid/);
  const authority = createProcessTreeAuthority();
  const acquired = await authority.acquire({ runKey: 'foreign-decoy', queueRowId: 1 });
  assert.equal(acquired.ok, true);
  try { await assert.rejects(acquired.job.assign(pid), /foreign pid/); }
  finally { await acquired.job.close(); }
});
test('direct spawned children remain disposable', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  assert.equal(child.kill(0), true);
  await new Promise(done => setTimeout(done, 100));
  assert.doesNotThrow(() => process.kill(child.pid, 0));
  const exit = new Promise(done => child.once('exit', done));
  child.kill('SIGKILL');
  await exit;
});
`);
    const result = spawnSync(process.execPath, [runner, fixture], {
      cwd: root, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORBIT_CONFIG_DIR: scratch },
      encoding: 'utf8', timeout: 110000, maxBuffer: 1024 * 1024,
    });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /TEST PROCESS GUARD FAILED/);
    assert.match(result.stdout, /pass 2/);
    assert.match(result.stdout, /fail 0/);
    assert.ok(alive(decoy.pid), 'the foreign server-shaped decoy must survive every attempted kill');
  });

test('stale-process sweep refuses a run-worktree replacement launch', () => {
  const result = spawnSync(process.execPath, [join(root, 'scripts/kill-stale-orbit.mjs')], {
    cwd: root, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /tests and run worktrees cannot sweep foreign processes/);
  assert.doesNotMatch(result.stdout, /killing \d+/);
});

test('a fresh guard can arm and native child handles work when inventory is denied from initialization',
  { skip: windows, timeout: 30000 }, () => {
    mkdirSync(join(root, '.orbit/tmp'), { recursive: true });
    const scratch = mkdtempSync(join(root, '.orbit/tmp/guard-inventory-'));
    try {
      const script = join(scratch, 'detached.cjs');
      writeFileSync(script, `
const assert = require('node:assert/strict');
const raw = require('node:child_process').spawnSync;
const policy = require(${JSON.stringify(join(root, 'src/managed-child-process.cjs'))});
policy.armTestProcessGuard(${JSON.stringify(scratch)}, { newRoot: true });
const guard = require(${JSON.stringify(join(root, 'src/test-process-termination-guard.cjs'))});
guard.install(() => ({ status: null, error: { code: 'EPERM' } }), ${JSON.stringify(scratch)}, true);
assert.equal(process.env.ORBIT_TEST_PROCESS_GUARD, '1');
assert.equal(process.env.ORBIT_TEST_PROCESS_ROOT_BIRTH, '');
assert.equal(require('node:fs').readFileSync(process.env.ORBIT_TEST_PROCESS_PROOFS, 'utf8'), '');
const child = policy.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
child.on('error', error => { throw error; });
child.once('spawn', () => {
  assert.throws(() => process.kill(-child.pid), /inventory unavailable/);
  assert.throws(() => guard.assertOwnedPid(process.pid + 1000000, 'numeric termination'), /inventory unavailable/);
  assert.equal(child.kill('SIGTERM'), true);
});
child.once('exit', () => { guard.install(raw); console.log('native child handle retained; unproved numeric termination refused'); });
`);
      const result = spawnSync(process.execPath, [script], {
        cwd: root, encoding: 'utf8', timeout: 20000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /native child handle retained/);
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  });
