// tests/process-tree-authority-7144.test.mjs
// Prompt #7144 — Orbit must own the lifetime of every process tree it launches.
//
// TEST ORDER IS THE RISK ORDER, and it is deliberate.
//
// Section 1 is written and asserted FIRST: nothing introduced by #7144 may
// terminate active work. Only after that is proven do the reaping tests run.
// A regression that makes section 1 fail is worse than a regression that makes
// every other section fail, because it kills live agent runs.

import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import testProcessGuard from '../src/test-process-termination-guard.cjs';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  commandLineForLog,
  sanitizeCommandLine,
  WITHHELD,
  REDACTED,
} from '../src/process-command-sanitizer.js';
import {
  createProcessTreeAuthority,
  isProcessTreeAuthorityRequired,
  processTreeDeferral,
  PROCESS_TREE_AUTHORITY_GATE,
  PROCESS_TREE_DEFERRAL_REASON_PREFIX,
  PROCESS_TREE_RESULTS,
  ProcessTreeAssignmentError,
} from '../src/process-tree-job-owner.js';
import { getTerminationPathById } from '../src/termination-path-inventory.js';
import * as suspectsModule from '../src/worktree-process-suspects.js';
import {
  planUnavailableSlotRecovery,
  scanWorktreeProcessSuspects,
  selectWorktreeProcessSuspects,
  SUSPECT_EVIDENCE,
} from '../src/worktree-process-suspects.js';

const execFileAsync = promisify(execFile);
const IS_WINDOWS = process.platform === 'win32';
const SCRATCH = join(process.cwd(), '.orbit', 'tmp', 'process-tree-7144');
mkdirSync(SCRATCH, { recursive: true });

// ─── Fixtures, and why they are shaped this way ──────────────────────────────
//
// Two facts were MEASURED while building this suite, and both invalidate the
// obvious fixture. They are asserted rather than assumed, because either one
// silently turns these tests into a measurement of something other than Orbit.
//
// 1. libuv already assigns a NON-detached Windows child to a job object the
//    parent holds. A plain `spawn()` chain therefore dies on its own when its
//    root is killed, and a fixture built that way passes every reaping
//    assertion below without #7144 existing at all. Every generation here is
//    spawned `detached: true`, which skips that assignment. Such a child
//    genuinely outlives a force-killed parent — the 2026-09-03 shape.
//
// 2. A Windows job captures descendants created AFTER assignment. Processes the
//    target already had are NOT retroactively pulled in. A fixture that spawns
//    a whole tree, waits, and only then assigns the root will see a job
//    containing exactly one pid. Production assigns within milliseconds of the
//    PID existing and before prompt delivery, so `DELAYED_TREE_SCRIPT` models
//    that: assign first, and the fixture spawns its children afterwards.
//
// `stdio: 'ignore'` throughout, so no test depends on fixture output.

// gen N spawns gen N-1 immediately, then idles. Single-generation use.
const TREE_SCRIPT = join(SCRATCH, 'tree-generation.mjs');
writeFileSync(TREE_SCRIPT, `
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const self = fileURLToPath(import.meta.url);
const depth = Number(process.argv[2] || 1);
if (depth > 1) {
  const next = spawn(process.execPath, [self, String(depth - 1)], { stdio: 'ignore', detached: true });
  next.unref();
}
setInterval(() => {}, 1 << 30);
`);

// The root waits for assignment confirmation over IPC, like production's
// prompt-delivery barrier. Descendants start immediately. A fixed sleep cannot
// establish ordering when the test ownership inventory is slow.
const DELAYED_TREE_SCRIPT = join(SCRATCH, 'tree-delayed.mjs');
writeFileSync(DELAYED_TREE_SCRIPT, `
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const self = fileURLToPath(import.meta.url);
const depth = Number(process.argv[2] || 1);
function start() {
  if (depth > 1) {
    const next = spawn(process.execPath, [self, String(depth - 1), '0'], { stdio: 'ignore', detached: true });
    next.unref();
  }
}
if (process.argv[3] === 'assigned') process.once('message', start);
else start();
setInterval(() => {}, 1 << 30);
`);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

async function waitUntilGone(pid, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await sleep(150);
  }
  return !isAlive(pid);
}

/** Every pid in a depth-N sleeper tree, discovered from the OS, not guessed. */
async function descendantPids(rootPid) {
  if (!IS_WINDOWS) return [];
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress',
  ], { maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  const rows = JSON.parse(stdout);
  const byParent = new Map();
  for (const row of rows) {
    const parent = Number(row.ParentProcessId);
    if (!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push(Number(row.ProcessId));
  }
  const found = [];
  const queue = [Number(rootPid)];
  while (queue.length) {
    const current = queue.shift();
    for (const child of byParent.get(current) || []) {
      if (found.includes(child)) continue;
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

const spawnedForCleanup = new Set();

// This suite runs under the Electron test runner, where `process.execPath` is
// the Electron binary rather than node. Without ELECTRON_RUN_AS_NODE every
// fixture spawn would try to start a GUI app instead of a script. The variable
// is inherited, so the depth fixtures' own children get it too.
const NODE_ENV_FOR_FIXTURES = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };

function trackedSpawn(command, args, options = {}) {
  const child = spawn(command, args, {
    ...options,
    env: options.env || (command === process.execPath ? NODE_ENV_FOR_FIXTURES : process.env),
  });
  if (child.pid) spawnedForCleanup.add(child.pid);
  return child;
}
/**
 * Spawn a run root the way production does — detached, so it is not wrapped in
 * a libuv job — and assign it to `job` IMMEDIATELY, before it spawns anything.
 * Returns once the assignment is confirmed.
 */
async function startAssignedRoot(job, { depth = 1 } = {}) {
  const root = trackedSpawn(process.execPath, [DELAYED_TREE_SCRIPT, String(depth), 'assigned'], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    detached: true,
  });
  root.unref();
  const assignment = await job.assign(root.pid);
  assert.equal(assignment.ok, true, `assignment of root ${root.pid} must succeed`);
  root.send('assigned');
  return root.pid;
}

/** Wait until the kernel reports `expected` pids in the job, or time out. */
async function waitForJobMembers(job, expected, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let members = [];
  while (Date.now() < deadline) {
    members = await job.memberPids();
    if (members.length >= expected) break;
    await sleep(250);
  }
  for (const pid of members) spawnedForCleanup.add(pid);
  return members;
}

function hardKill(pid) {
  if (!pid || !isAlive(pid)) return;
  // The cleanup set outlives many fixtures. PID liveness alone can select an
  // unrelated process after Windows reuses a dead fixture's numeric PID.
  const ownership = testProcessGuard.inspectPidOwnership(pid);
  if (!ownership.owned) {
    console.error(`fixture cleanup refused pid=${pid} reason=${ownership.reason}`);
    return;
  }
  try {
    if (IS_WINDOWS) execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' });
    else process.kill(pid, 'SIGKILL');
  } catch { /* already gone */ }
}

// Every authority made here is closed at the end, so no holder outlives the
// suite. `createProcessTreeAuthority` is still called directly in the tests that
// are specifically about acquisition failure, where there is nothing to close.
const authorities = new Set();
function newAuthority(options) {
  const authority = createProcessTreeAuthority(options);
  authorities.add(authority);
  return authority;
}

test.after(async () => {
  for (const authority of authorities) {
    try { await authority.closeAll('suite-teardown'); } catch { /* teardown is best effort */ }
  }
  await sleep(500);
  for (const pid of spawnedForCleanup) hardKill(pid);
  try { rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* scratch only */ }
});

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 1 — LIVE-RUN SURVIVAL. Written first. This is the acceptance test.
//
// Nothing #7144 introduces may terminate active work. Every assertion below is
// about a process that must STILL BE RUNNING afterwards.
// ═════════════════════════════════════════════════════════════════════════════

test('§1 live run: no #7144 module exports any termination primitive', () => {
  // The detection module is the one with a standing temptation to grow a kill.
  // Assert the absence structurally so adding one breaks a test, not a slot.
  const forbidden = ['kill', 'terminate', 'taskkill', 'signal', 'reap', 'stop', 'destroy'];
  for (const exported of Object.keys(suspectsModule)) {
    const lowered = exported.toLowerCase();
    for (const word of forbidden) {
      assert.ok(
        !lowered.includes(word),
        `worktree-process-suspects must never export a termination primitive; found "${exported}"`,
      );
    }
  }
  const detection = getTerminationPathById('worktree-process-suspect-detection');
  assert.equal(detection.classification, 'detection-only');
});

test('§1 live run: a detection pass reports a live process and leaves it running', async (t) => {
  if (!IS_WINDOWS) return t.skip('process enumeration is implemented for Windows only');
  const liveWorktree = join(SCRATCH, 'live-run-worktree');
  mkdirSync(liveWorktree, { recursive: true });
  const script = join(liveWorktree, 'live-agent-child.mjs');
  writeFileSync(script, 'setInterval(() => {}, 1 << 30);\n');

  const liveChild = trackedSpawn(process.execPath, [script], { stdio: 'ignore' });
  await sleep(900);
  assert.ok(isAlive(liveChild.pid), 'fixture child must be running before the scan');

  const report = await scanWorktreeProcessSuspects({
    slots: [{ slug: 'live', slotId: 1, worktreePath: liveWorktree, state: 'unavailable' }],
    execFileImpl: execFileAsync,
  });

  assert.equal(report.suspects.length, 1, 'the scan must see the process');
  assert.equal(report.terminated, 0);
  assert.equal(report.terminationPolicy, 'detection-only');

  // The whole point of section 1.
  await sleep(600);
  assert.ok(isAlive(liveChild.pid), 'a detection pass must NEVER terminate the process it reports');
  hardKill(liveChild.pid);
});

test('§1 live run: acquiring and assigning a job does not disturb the running child', async (t) => {
  if (!IS_WINDOWS) return t.skip('job objects are Windows-only');
  const authority = newAuthority();
  const acquisition = await authority.acquire({ runKey: 'live-assign', queueRowId: 1 });
  assert.equal(acquisition.ok, true, 'acquisition must succeed on Windows');

  const liveChild = trackedSpawn(process.execPath, [TREE_SCRIPT, '1'], { stdio: 'ignore' });
  await sleep(700);
  const assignment = await acquisition.job.assign(liveChild.pid);
  assert.equal(assignment.ok, true);

  await sleep(900);
  assert.ok(isAlive(liveChild.pid), 'assignment must not terminate the assigned process');

  await acquisition.job.close('test-cleanup');
  await waitUntilGone(liveChild.pid);
});

test('§1 live run: closing one run\'s job never touches another run\'s tree', async (t) => {
  if (!IS_WINDOWS) return t.skip('job objects are Windows-only');
  const authority = newAuthority();
  const runA = await authority.acquire({ runKey: 'run-a', queueRowId: 10 });
  const runB = await authority.acquire({ runKey: 'run-b', queueRowId: 11 });
  assert.ok(runA.ok && runB.ok);

  const childA = trackedSpawn(process.execPath, [TREE_SCRIPT, '1'], { stdio: 'ignore' });
  const childB = trackedSpawn(process.execPath, [TREE_SCRIPT, '1'], { stdio: 'ignore' });
  await sleep(700);
  assert.equal((await runA.job.assign(childA.pid)).ok, true);
  assert.equal((await runB.job.assign(childB.pid)).ok, true);

  await authority.close('run-a', 'normal-run-end');
  assert.ok(await waitUntilGone(childA.pid), 'run A tree must be reaped');

  // The live run.
  assert.ok(isAlive(childB.pid), 'run B must be untouched by run A ending');
  assert.equal(authority.openJobCount(), 1, 'only run B remains open');

  await authority.closeAll('test-cleanup');
  await waitUntilGone(childB.pid);
});

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 2 — REAPING. Only now that survival is proven.
// ═════════════════════════════════════════════════════════════════════════════

test('§2 normal run end reaps a long-lived child started from the run', async (t) => {
  if (!IS_WINDOWS) return t.skip('job objects are Windows-only');
  const authority = newAuthority();
  const run = await authority.acquire({ runKey: 'normal-end', queueRowId: 20 });
  const child = trackedSpawn(process.execPath, [TREE_SCRIPT, '1'], { stdio: 'ignore' });
  await sleep(700);
  assert.equal((await run.job.assign(child.pid)).ok, true);

  await run.job.close('run-end');
  assert.ok(await waitUntilGone(child.pid), 'the child must be gone after normal run end');
});

test('§2 three generations deep all JOIN the job and are all reaped', async (t) => {
  if (!IS_WINDOWS) return t.skip('job objects are Windows-only');
  const authority = newAuthority();
  const run = await authority.acquire({ runKey: 'depth-3', queueRowId: 21 });
  assert.equal(run.ok, true);

  // Production ordering: assign first, children appear afterwards.
  const rootPid = await startAssignedRoot(run.job, { depth: 3 });

  // Kernel evidence, not inference from survival. `assignedPids()` only knows
  // what Orbit handed over; `memberPids()` is what Windows actually contains,
  // and it is the only thing that proves descendants were captured.
  const members = await waitForJobMembers(run.job, 3);
  assert.equal(
    members.length, 3,
    `the job must contain all three generations, saw ${JSON.stringify(members)}`,
  );
  assert.ok(members.includes(rootPid), 'the assigned root must be a member');
  assert.deepEqual(run.job.assignedPids(), [rootPid], 'only the root was assigned by hand');

  await run.job.close('run-end');
  for (const pid of members) {
    assert.ok(await waitUntilGone(pid), `job member ${pid} must be reaped on close`);
  }
});

test('§2 a child created BEFORE assignment is not captured — the documented limit', async (t) => {
  if (!IS_WINDOWS) return t.skip('job objects are Windows-only');
  const authority = newAuthority();
  const run = await authority.acquire({ runKey: 'pre-assign-window', queueRowId: 23 });

  // Deliberately the WRONG ordering: let the tree exist first, then assign.
  const root = trackedSpawn(process.execPath, [TREE_SCRIPT, '2'], { stdio: 'ignore', detached: true });
  root.unref();
  await sleep(2500);
  assert.equal((await run.job.assign(root.pid)).ok, true);

  const members = await run.job.memberPids();
  // This asserts the LIMIT, so it stays a known, visible property rather than a
  // comment someone later assumes is stale. It is exactly why the launch path
  // assigns before prompt delivery instead of at registration time.
  assert.deepEqual(
    members, [root.pid],
    'Windows does not retroactively capture existing children; only the assigned '
    + 'process joins. If this ever changes, the ordering constraint in the launch '
    + 'path can be relaxed — until then it is load-bearing.',
  );

  const straggler = (await descendantPids(root.pid)).filter(isAlive);
  await run.job.close('run-end');
  assert.ok(await waitUntilGone(root.pid), 'the assigned root is still reaped');
  // The pre-existing child is NOT reaped. This test cleans up after itself.
  for (const pid of straggler) hardKill(pid);
});

test('§2 the agent being killed rather than exiting cleanly still reaps the tree', async (t) => {
  if (!IS_WINDOWS) return t.skip('job objects are Windows-only');
  const authority = newAuthority();
  const run = await authority.acquire({ runKey: 'agent-crash', queueRowId: 22 });
  const rootPid = await startAssignedRoot(run.job, { depth: 3 });
  const members = await waitForJobMembers(run.job, 3);
  assert.equal(members.length, 3);

  // Kill ONLY the agent root, without /T. Its detached children are orphaned
  // and, absent a job, survive — that is the 2026-09-03 incident exactly.
  execFileSync('taskkill', ['/F', '/PID', String(rootPid)], { stdio: 'ignore' });
  await sleep(1500);
  const orphans = members.filter(pid => pid !== rootPid);
  assert.ok(
    orphans.some(isAlive),
    'fixture sanity: a detached orphan must outlive its killed parent, or this test '
    + 'is measuring libuv rather than the job object under test',
  );

  await run.job.close('run-end-after-agent-crash');
  for (const pid of orphans) {
    assert.ok(await waitUntilGone(pid), `orphaned descendant ${pid} must still be reaped`);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 3 — HANDLE LIFETIME AND ORBIT FORCE-KILL (§2 of the prompt)
// ═════════════════════════════════════════════════════════════════════════════

test('§3 broker holder owner being force-killed still reaps the agent tree', async (t) => {
  if (!IS_WINDOWS) return t.skip('job objects are Windows-only');

  // A stand-in for Orbit: it acquires a job, assigns a tree, and reports the
  // pids. Force-killing it (no /T) mimics `before-quit-hard-timeout`, which hit
  // 6 of Orbit's 12 shutdowns on 2026-09-04.
  const fakeOrbit = join(SCRATCH, 'fake-orbit.mjs');
  writeFileSync(fakeOrbit, `
import { spawn } from 'node:child_process';
import { createProcessTreeAuthority } from ${JSON.stringify(new URL('../src/process-tree-job-owner.js', import.meta.url).href)};
const authority = createProcessTreeAuthority();
const run = await authority.acquire({ runKey: 'force-kill', queueRowId: 30 });
if (!run.ok) { console.log(JSON.stringify({ error: run.code })); process.exit(1); }
const tree = spawn(process.execPath, [${JSON.stringify(DELAYED_TREE_SCRIPT)}, '3', 'assigned'], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: true });
tree.unref();
const assignment = await run.job.assign(tree.pid);
if (assignment.ok) tree.send('assigned');
let members = [];
for (let i = 0; i < 40 && members.length < 3; i++) {
  await new Promise(r => setTimeout(r, 300));
  members = await run.job.memberPids();
}
console.log(JSON.stringify({ treePid: tree.pid, assigned: assignment.ok, holderPid: run.job.holderPid, members }));
setInterval(() => {}, 1 << 30);
`);

  const orbit = trackedSpawn(process.execPath, [fakeOrbit], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  orbit.stdout.on('data', chunk => { stdout += chunk; });
  const deadline = Date.now() + 40_000;
  while (!/\{.*\}/.test(stdout) && Date.now() < deadline) await sleep(200);
  const info = JSON.parse(/\{.*\}/.exec(stdout)[0]);
  assert.equal(info.assigned, true, 'the stand-in must have assigned its tree');
  spawnedForCleanup.add(info.treePid);
  spawnedForCleanup.add(info.holderPid);

  assert.equal(info.members.length, 3, 'the stand-in must have captured all three generations');
  const descendants = info.members.filter(pid => pid !== info.treePid);
  for (const pid of info.members) spawnedForCleanup.add(pid);

  // Force-kill the stand-in ONLY. No /T: nothing is asked to clean up.
  execFileSync('taskkill', ['/F', '/PID', String(orbit.pid)], { stdio: 'ignore' });

  const treeGone = await waitUntilGone(info.treePid, 15_000);
  const holderGone = await waitUntilGone(info.holderPid, 15_000);

  // Reported, not assumed. If this ever fails, the §2 handle-lifetime design is
  // wrong and the assertion message says so rather than the test passing quietly.
  assert.ok(
    holderGone,
    'HANDLE LIFETIME DEFECT: the holder outlived a force-killed Orbit, so its stdin '
    + 'write handle is held somewhere else. kill-on-close cannot fire. Fix the design, not this test.',
  );
  assert.ok(
    treeGone,
    'HANDLE LIFETIME DEFECT: the agent tree survived a force-killed Orbit. A duplicate '
    + 'job handle is keeping the job alive. Fix the design, not this test.',
  );
  for (const pid of descendants) {
    assert.ok(await waitUntilGone(pid, 15_000), `descendant ${pid} must be reaped when Orbit is force-killed`);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 4 — BREAKAWAY (§3 of the prompt). Documented, not hidden.
// ═════════════════════════════════════════════════════════════════════════════

test('§4 a child attempting CREATE_BREAKAWAY_FROM_JOB is refused and cannot escape', async (t) => {
  if (!IS_WINDOWS) return t.skip('job objects are Windows-only');

  // The job does NOT set JOB_OBJECT_LIMIT_BREAKAWAY_OK, so CreateProcess with
  // CREATE_BREAKAWAY_FROM_JOB must fail with ERROR_ACCESS_DENIED (5). A detached
  // child with a new process group is a different flag set and DOES get created —
  // it simply stays in the job. Both are asserted, because "detached" is what
  // real tools actually use and it must not be mistaken for an escape.
  const escapeScript = join(SCRATCH, 'breakaway-attempt.ps1');
  writeFileSync(escapeScript, `
$ErrorActionPreference='Continue'
Add-Type -Language CSharp -TypeDefinition @"
using System;using System.Runtime.InteropServices;
public static class BA {
 public const uint CREATE_BREAKAWAY_FROM_JOB=0x01000000;
 public const uint CREATE_NEW_PROCESS_GROUP=0x00000200;
 public const uint DETACHED_PROCESS=0x00000008;
 [StructLayout(LayoutKind.Sequential)] public struct STARTUPINFO{public int cb;public string a,b,c;public int dx,dy,dxs,dys,dxc,dyc,fa,flags;public short sw,cbr;public IntPtr lpr,hi,ho,he;}
 [StructLayout(LayoutKind.Sequential)] public struct PI{public IntPtr hProcess,hThread;public int dwProcessId,dwThreadId;}
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
 public static extern bool CreateProcessW(string app,string cmd,IntPtr pa,IntPtr ta,bool inh,uint flags,IntPtr env,string cwd,ref STARTUPINFO si,out PI pi);
 public static int Try(string cmd,uint flags,out int err){STARTUPINFO si=new STARTUPINFO();si.cb=Marshal.SizeOf(si);PI pi;
  if(!CreateProcessW(null,cmd,IntPtr.Zero,IntPtr.Zero,false,flags,IntPtr.Zero,null,ref si,out pi)){err=Marshal.GetLastWin32Error();return 0;}
  err=0;return pi.dwProcessId;}
}
"@
$node = $args[0]; $script = $args[1]
if ([Console]::In.ReadLine() -ne 'assigned') { exit 1 }
$e1 = 0; $p1 = [BA]::Try("\`"$node\`" \`"$script\`" 1", [BA]::CREATE_BREAKAWAY_FROM_JOB, [ref]$e1)
Write-Output "breakaway pid=$p1 err=$e1"
$e2 = 0; $p2 = [BA]::Try("\`"$node\`" \`"$script\`" 1", ([BA]::DETACHED_PROCESS -bor [BA]::CREATE_NEW_PROCESS_GROUP), [ref]$e2)
Write-Output "detached pid=$p2 err=$e2"
Start-Sleep -Seconds 600
`);

  const authority = newAuthority();
  const run = await authority.acquire({ runKey: 'breakaway', queueRowId: 40 });
  assert.equal(run.ok, true);

  const attempt = trackedSpawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', escapeScript,
    process.execPath, TREE_SCRIPT,
  ], { stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  attempt.stdout.on('data', chunk => { out += chunk; });

  assert.equal((await run.job.assign(attempt.pid)).ok, true);
  attempt.stdin.write('assigned\n');

  const deadline = Date.now() + 40_000;
  while (!/detached pid=/.test(out) && Date.now() < deadline) await sleep(250);

  const breakaway = /breakaway pid=(\d+) err=(\d+)/.exec(out);
  const detached = /detached pid=(\d+) err=(\d+)/.exec(out);
  assert.ok(breakaway && detached, `expected both attempts to report, saw: ${out}`);

  // DOCUMENTED RESULT: breakaway is refused outright.
  assert.equal(Number(breakaway[1]), 0, 'CREATE_BREAKAWAY_FROM_JOB must not produce a process');
  assert.equal(Number(breakaway[2]), 5, 'the refusal must be ERROR_ACCESS_DENIED (5)');

  // DOCUMENTED RESULT: a detached, new-process-group child IS created, and is
  // still contained.
  const detachedPid = Number(detached[1]);
  assert.ok(detachedPid > 0, 'a detached child is expected to be created');
  spawnedForCleanup.add(detachedPid);
  assert.ok(isAlive(detachedPid));

  await run.job.close('run-end');
  assert.ok(await waitUntilGone(detachedPid), 'a detached, new-process-group child must still be reaped');
});

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 5 — ASSIGNMENT FAILURE (§1 of the prompt)
// ═════════════════════════════════════════════════════════════════════════════

test('§5 acquisition failure defers with its own reason and does not consume a launch attempt', async () => {
  const logs = [];
  const authority = createProcessTreeAuthority({
    platform: 'win32',
    log: line => logs.push(line),
    spawnHolder: () => { throw new Error('powershell unavailable'); },
  });
  const acquisition = await authority.acquire({ runKey: 'no-holder', queueRowId: 50 });

  assert.equal(acquisition.ok, false, 'the run must NOT proceed');
  assert.equal(acquisition.code, PROCESS_TREE_RESULTS.HOLDER_SPAWN_FAILED);
  assert.equal(acquisition.deferral.gate, PROCESS_TREE_AUTHORITY_GATE);
  assert.equal(acquisition.deferral.consumesLaunchAttempt, false);
  assert.equal(acquisition.deferral.isProvisioningTimeout, false);
  assert.ok(acquisition.deferral.retryAfterMs > 0);
  assert.ok(
    acquisition.deferral.reason.startsWith(PROCESS_TREE_DEFERRAL_REASON_PREFIX),
    'the deferral reason must be distinguishable from a provisioning timeout',
  );
  assert.ok(!/timeout/i.test(acquisition.deferral.reason.replace(PROCESS_TREE_DEFERRAL_REASON_PREFIX, '')));
  assert.equal(authority.openJobCount(), 0, 'a failed acquisition must leave no job behind');
});

test('§5 a holder that never reports ready times out into a deferral, not a launch', async () => {
  const authority = createProcessTreeAuthority({
    platform: 'win32',
    readyTimeoutMs: 150,
    spawnHolder: () => ({
      pid: 4242,
      stdin: { write() {}, end() {} },
      stdout: { setEncoding() {}, on() {} },
      stderr: { setEncoding() {}, on() {} },
      on() {},
      kill() {},
    }),
  });
  const acquisition = await authority.acquire({ runKey: 'silent-holder', queueRowId: 51 });
  assert.equal(acquisition.ok, false);
  assert.equal(acquisition.code, PROCESS_TREE_RESULTS.HOLDER_READY_TIMEOUT);
  assert.equal(acquisition.deferral.consumesLaunchAttempt, false);
});

test('§5 assignment refusal is typed so the launch path can defer instead of failing', async (t) => {
  if (!IS_WINDOWS) return t.skip('job objects are Windows-only');
  const authority = newAuthority();
  const run = await authority.acquire({ runKey: 'assign-fail', queueRowId: 52 });
  assert.equal(run.ok, true);

  // A pid that has already exited cannot be opened, so the holder reports a
  // Win32 failure — the real shape of an assignment refusal.
  const doomed = trackedSpawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  await sleep(1200);
  const assignment = await run.job.assign(doomed.pid);
  assert.equal(assignment.ok, false, 'assigning a dead pid must fail');
  assert.equal(assignment.code, PROCESS_TREE_RESULTS.ASSIGN_REFUSED);

  const error = new ProcessTreeAssignmentError(assignment.code, assignment.detail);
  assert.equal(error.processTreeAuthorityFailure, true);
  assert.equal(error.consumesLaunchAttempt, false);

  await run.job.close('test-cleanup');
});

test('§5 an invalid pid is refused before it reaches the holder', async () => {
  const authority = createProcessTreeAuthority({
    platform: 'win32',
    spawnHolder: () => {
      const handlers = {};
      const holder = {
        pid: 99,
        stdin: { write() { throw new Error('nothing should be written'); }, end() {} },
        stdout: { setEncoding() {}, on(event, fn) { handlers[event] = fn; } },
        stderr: { setEncoding() {}, on() {} },
        on() {},
        kill() {},
      };
      queueMicrotask(() => handlers.data?.('{"type":"ready","job":"ff","holder":99}\n'));
      return holder;
    },
  });
  const run = await authority.acquire({ runKey: 'bad-pid', queueRowId: 53 });
  assert.equal(run.ok, true);
  for (const bad of [0, -1, null, undefined, 'abc', 1.5]) {
    const result = await run.job.assign(bad);
    assert.equal(result.ok, false, `pid ${bad} must be refused`);
    assert.equal(result.code, PROCESS_TREE_RESULTS.ASSIGN_INVALID_PID);
  }
});

test('§5 the deferral record is shaped for the launch preflight gate', () => {
  const deferral = processTreeDeferral({ code: 'holder-fatal', detail: 'win32=8', queueRowId: 77 });
  assert.equal(deferral.gate, PROCESS_TREE_AUTHORITY_GATE);
  assert.equal(deferral.queueRowId, 77);
  assert.equal(deferral.consumesLaunchAttempt, false);
  assert.equal(deferral.isProvisioningTimeout, false);
});

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 6 — LIFECYCLE BOUNDARY (§4 of the prompt)
// ═════════════════════════════════════════════════════════════════════════════

test('§6 Orbit finalization work survives the agent exiting and its job closing', async (t) => {
  if (!IS_WINDOWS) return t.skip('job objects are Windows-only');
  const authority = newAuthority();
  const run = await authority.acquire({ runKey: 'boundary', queueRowId: 60 });

  // The agent tree: assigned to the job, so inside the boundary.
  const agentPid = await startAssignedRoot(run.job, { depth: 2 });
  const agentMembers = await waitForJobMembers(run.job, 2);
  assert.equal(agentMembers.length, 2);

  // Finalization: a child spawned by ORBIT (this test process), never assigned.
  // This is the real shape — commit guard, verification and git all run from the
  // server, not from the agent — so it must be outside the boundary.
  const finalizer = trackedSpawn(process.execPath, [TREE_SCRIPT, '1'], { stdio: 'ignore' });
  await sleep(700);
  assert.ok(isAlive(finalizer.pid));

  await run.job.close('run-end');
  for (const pid of agentMembers) {
    assert.ok(await waitUntilGone(pid), `agent tree member ${pid} is inside the boundary and must be reaped`);
  }
  assert.ok(!isAlive(agentPid), 'the agent root must be gone');

  assert.ok(
    isAlive(finalizer.pid),
    'BOUNDARY DEFECT: closing the agent job killed Orbit-spawned finalization work',
  );
  hardKill(finalizer.pid);
});

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 7 — DETECTION, AND ITS REFUSAL TO KILL (§5 of the prompt)
// ═════════════════════════════════════════════════════════════════════════════

test('§7 selection is by path only — never by image name and never by port', () => {
  const processes = [
    { pid: 1, image: 'vite.exe', executablePath: 'C:/tools/vite.exe', commandLine: 'vite --port 5199' },
    { pid: 2, image: 'esbuild.exe', executablePath: 'C:/tools/esbuild.exe', commandLine: 'esbuild --serve=5199' },
    { pid: 3, image: 'node.exe', executablePath: 'C:/nodejs/node.exe', commandLine: 'node C:/proj/.worktrees/dependency-pool/slot-1/vite.js --port 5199' },
  ];
  const slots = [{ slug: 'p', slotId: 1, worktreePath: 'C:/proj/.worktrees/dependency-pool/slot-1', state: 'unavailable' }];
  const suspects = selectWorktreeProcessSuspects({ processes, slots });

  assert.equal(suspects.length, 1, 'only the path-matching process is a suspect');
  assert.equal(suspects[0].pid, 3);
  assert.equal(suspects[0].evidence, SUSPECT_EVIDENCE.COMMAND_LINE_PATH);
  // Named as failure conditions in the prompt.
  assert.ok(!suspects.some(s => s.pid === 1), 'image name must never select');
  assert.ok(!suspects.some(s => s.pid === 2), 'port must never select');
});

test('§7 slot-1 never matches slot-10, and an active slot is never scanned', () => {
  const processes = [
    { pid: 11, image: 'node.exe', executablePath: 'C:/p/.worktrees/dependency-pool/slot-10/node.exe', commandLine: 'node x' },
    { pid: 12, image: 'node.exe', executablePath: 'C:/p/.worktrees/dependency-pool/slot-2/node.exe', commandLine: 'node y' },
  ];
  const suspects = selectWorktreeProcessSuspects({
    processes,
    slots: [
      { slug: 'p', slotId: 1, worktreePath: 'C:/p/.worktrees/dependency-pool/slot-1', state: 'unavailable' },
      { slug: 'p', slotId: 2, worktreePath: 'C:/p/.worktrees/dependency-pool/slot-2', state: 'owned', owner_queue_row_id: 5 },
    ],
  });
  assert.equal(suspects.length, 0, 'no prefix match, and an owned slot is out of scope');
});

test('§7 a suspect record carries evidence and a sanitized command line, never a raw one', () => {
  const suspects = selectWorktreeProcessSuspects({
    processes: [{
      pid: 900,
      parentPid: 12,
      image: 'node.exe',
      executablePath: 'C:/wt/slot-1/node.exe',
      commandLine: 'node serve.js --api-key sk-ant-api03-SECRETSECRETSECRETSECRET --port 5199',
      startTime: '2026-09-03T12:30:00.000Z',
    }],
    slots: [{ slug: 'hereforit', slotId: 1, worktreePath: 'C:/wt/slot-1', state: 'unavailable' }],
  });
  const [suspect] = suspects;
  assert.equal(suspect.pid, 900);
  assert.equal(suspect.slug, 'hereforit');
  assert.equal(suspect.slotId, 1);
  assert.equal(suspect.startTime, '2026-09-03T12:30:00.000Z');
  assert.equal(suspect.evidence, SUSPECT_EVIDENCE.EXECUTABLE_PATH);
  assert.ok(suspect.sanitizedCommandLine.includes(REDACTED));
  assert.ok(!suspect.sanitizedCommandLine.includes('sk-ant-api03-SECRETSECRETSECRETSECRET'));
  assert.match(suspect.terminationAuthority, /detection only/);
});

test('§7 an unavailable slot returns to service once its suspect is gone', () => {
  const slots = [{ slug: 'hereforit', slotId: 1, worktreePath: 'C:/wt/slot-1', state: 'unavailable' }];
  const blocked = planUnavailableSlotRecovery({
    slots,
    suspects: [{ slug: 'hereforit', slotId: 1 }],
  });
  assert.equal(blocked.eligible.length, 0);
  assert.equal(blocked.blocked[0].reason, 'live-suspect-under-worktree');

  const cleared = planUnavailableSlotRecovery({ slots, suspects: [] });
  assert.equal(cleared.eligible.length, 1, 'a dead slot must not stay dead after its cause is cleared');
  assert.equal(cleared.eligible[0].reason, 'unavailable-slot-cause-cleared');
});

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 8 — CREDENTIAL SAFETY (§6 of the prompt)
// ═════════════════════════════════════════════════════════════════════════════

test('§8 secret-bearing arguments are redacted by name and by value shape', () => {
  const cases = [
    ['claude --api-key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA', 'sk-ant-api03'],
    ['svc --token=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345', 'ghp_'],
    ['app PASSWORD=hunter2 --port 3000', 'hunter2'],
    ['psql postgres://user:hunter2@db:5432/x', 'hunter2'],
    ['curl "https://x/f?sig=abc123DEF456ghi789JKL"', 'abc123DEF456ghi789JKL'],
    ['aws --access-key AKIAIOSFODNN7EXAMPLE', 'AKIAIOSFODNN7EXAMPLE'],
  ];
  for (const [raw, secret] of cases) {
    const out = commandLineForLog(raw);
    assert.ok(!out.includes(secret), `"${secret}" must not survive sanitization of: ${raw}`);
  }
});

test('§8 a line that cannot be proven clean is WITHHELD, never emitted raw', () => {
  const opaque = 'svc --blob QQQQQQQQQQQQQQQQQQQQQQ.WWWWWWWWWWWWWWWWWWWWWW.EEEEEEEEEEEEEEEEEEEEEE';
  const result = sanitizeCommandLine(opaque);
  assert.equal(result.ok, false);
  assert.equal(result.withheld, true);
  assert.equal(result.sanitized, WITHHELD);
  const logged = commandLineForLog(opaque);
  assert.ok(logged.startsWith(WITHHELD));
  assert.ok(logged.includes('reason='), 'a withheld line must say why');
  assert.ok(!logged.includes('QQQQQQQQQQQQQQQQQQQQQQ'), 'a withheld line must never fall back to raw');
});

test('§8 non-secret command lines survive intact and stay useful', () => {
  const raw = 'node C:/wt/slot-1/node_modules/vite/bin/vite.js --port 5199';
  const result = sanitizeCommandLine(raw);
  assert.equal(result.ok, true);
  assert.equal(result.redactions, 0);
  assert.equal(result.sanitized, raw);
});

test('§8 the sanitizer never throws and never returns the raw line on error', () => {
  const hostile = { toString() { throw new Error('boom'); } };
  const result = sanitizeCommandLine(hostile);
  assert.equal(result.ok, false);
  assert.equal(result.sanitized, WITHHELD);
  assert.match(result.reason, /^sanitizer-error/);
});

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 9 — PLATFORM SCOPE. No implied cross-platform guarantee.
// ═════════════════════════════════════════════════════════════════════════════

test('§9 non-Windows reports no ownership and preserves existing behaviour', async () => {
  for (const platform of ['darwin', 'linux']) {
    assert.equal(isProcessTreeAuthorityRequired(platform), false);
    const authority = createProcessTreeAuthority({ platform });
    assert.equal(authority.required, false);
    const acquisition = await authority.acquire({ runKey: `posix-${platform}`, queueRowId: 70 });

    // The run proceeds — existing behaviour is unchanged on POSIX.
    assert.equal(acquisition.ok, true);
    // But it must never claim containment it does not have.
    assert.equal(acquisition.job.owned, false);
    assert.equal(acquisition.job.mode, PROCESS_TREE_RESULTS.PLATFORM_UNMANAGED);
    assert.equal(acquisition.job.jobId, null);
    const assignment = await acquisition.job.assign(1234);
    assert.equal(assignment.owned, false, 'a POSIX assign must not report ownership');
    assert.deepEqual(acquisition.job.assignedPids(), []);
  }
});

test('§9 Windows is the only platform that requires the authority', () => {
  assert.equal(isProcessTreeAuthorityRequired('win32'), true);
});

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 10 — INVENTORY REGISTRATION
// ═════════════════════════════════════════════════════════════════════════════

test('§10 both new paths are registered in the termination path inventory', () => {
  const jobClose = getTerminationPathById('process-tree-job-close');
  assert.ok(jobClose, 'the job-close path must be inventoried');
  assert.equal(jobClose.classification, 'os-process-tree-authority');
  assert.match(jobClose.justification, /BEFORE the agent runs/);

  const detection = getTerminationPathById('worktree-process-suspect-detection');
  assert.ok(detection);
  assert.match(detection.justification, /Terminates nothing/);
});

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 11 — LAUNCH-PATH WIRING
//
// `_exitPreRegistration` and the run-end closers live inside a closure that no
// test can reach, so these are source assertions. They are deliberately anchored
// on semantics rather than formatting: each looks for a specific call, not a
// block of text, so ordinary edits nearby cannot break them.
// ═════════════════════════════════════════════════════════════════════════════

test('§11 the pre-registration unwind closes the job on EVERY path', () => {
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const helperStart = source.indexOf('const _exitPreRegistration = (stage, reason');
  assert.ok(helperStart > 0, 'the pre-registration exit helper must exist');
  const helper = source.slice(helperStart, helperStart + 1600);

  assert.match(
    helper, /void _closeProcessTreeJob\(`pre-registration-exit:\$\{stage\}`\)/,
    'the unwind must close this run\'s job',
  );
  // The regression this pins: gating the close on `options.registered` leaked a
  // holder process on the pty-grant-authority unwind, where the flag means the
  // spawn lock moved, NOT that the run continues.
  assert.doesNotMatch(
    helper, /if \(!options\.registered\) void _closeProcessTreeJob/,
    'the close must NOT be conditional on options.registered',
  );
});

test('§11 acquisition precedes the spawn and assignment precedes prompt delivery', () => {
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const acquire = source.indexOf('_processTreeAuthority.acquire({');
  const assign = source.indexOf('await _processTreeJob.assign(child.pid)');
  const validatePid = source.indexOf('const _spawnPidValidation = validateAgentSpawnPid');
  const registration = source.indexOf('await registerSpawnedProcess({');
  const promptWrite = source.indexOf('child.stdin.write(_agentEffectiveContent');

  assert.ok(acquire > 0 && assign > 0 && validatePid > 0 && registration > 0 && promptWrite > 0);
  assert.ok(acquire < validatePid, 'the job is acquired before the agent PID exists');
  assert.ok(validatePid < assign, 'the PID is proven to be a real agent before assignment');
  assert.ok(assign < registration, 'assignment precedes process registration');
  // The ordering constraint that matters most: a job only captures descendants
  // created after assignment, so the agent must not be given work first.
  assert.ok(assign < promptWrite, 'assignment precedes prompt delivery');
});

test('§11 the run-end close is chained after the exit handler, never fired alongside it', () => {
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  // Closing is a kernel-level kill of everything still in the tree, so it must
  // wait for the handler that harvests the completion report.
  assert.match(source, /settleObservedProcessExit\(\{ child, settle: \(\) => handleProcessExit\(_processExitContext, code, signal\)/);
  const fallback = source.slice(source.indexOf("'close' did not fire 2s after 'exit'"), source.indexOf('function _handleObservedChildError'));
  assert.match(fallback, /_handleObservedChildClose\(code, signal\)/);
  assert.doesNotMatch(fallback, /_closeProcessTreeJob\('run-end-exit-without-close'\)/);
  assert.match(source, /_closeProcessTreeJob\('run-end-child-error'\)/);
});

test('§11 explicit shutdown closes jobs in the broker, never the server', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const broker = readFileSync(new URL('../src/agent-pty-broker-child.js', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /getProcessTreeAuthority\([^\n]*\)\.closeAll/);
  assert.match(broker, /treeAuthority\.closeAll\('explicit-app-quit'\)/);
  assert.match(main, /label: 'electron-shutdown'/, 'the existing Electron quit transaction supplies this label');
  assert.match(server, /if \(label === 'shutdown' \|\| label === 'electron-shutdown'\) shutdownAgentPtyBrokers\(\)/,
    'both inline stop and the authenticated Electron quit transaction reach broker shutdown');
});
