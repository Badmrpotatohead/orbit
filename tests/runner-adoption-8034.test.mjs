import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import { spawn, execFile } from '../src/managed-child-process.js';
import guard from '../src/test-process-termination-guard.cjs';
import { RunnerOutputRing } from '../src/runner-output-ring.js';
import { runnerCredentials, readRunnerGenerations } from '../src/runner-transport.js';

const execFileAsync = promisify(execFile);
function scratch() { mkdirSync('.orbit/tmp', { recursive: true }); return resolve(mkdtempSync('.orbit/tmp/runner-8034-')); }

test('output ring stays bounded and journal replay preserves byte offsets through UTF-8 boundaries', () => {
  const root = scratch();
  const ring = new RunnerOutputRing(`${root}/output.raw`, 7);
  ring.append('abc🙂'); ring.append('def🚀'); ring.append('tail');
  assert.ok(Buffer.concat(ring.chunks).length <= 7);
  for (const offset of [0, 4, ring.startOffset, ring.offset]) {
    const chunks = [];
    ring.replay(offset, frame => chunks.push(Buffer.from(frame.data, 'base64')));
    assert.deepEqual(Buffer.concat(chunks), readFileSync(ring.path).subarray(offset));
  }
  assert.throws(() => ring.replay(ring.offset + 1, () => {}), /offset-invalid/);
});

// Rows 1/2/3 with native job holders took 43,749.9ms in the first run and
// exhausted the bare-PTY fixture's 45,000ms ceiling in a subsequent cold run.
// Allow twice that existing test ceiling; production request limits do not change.
test('three real PTYs survive an actual owner Stop-Process and replay once, then accept write/resize and normal exit', { timeout: 90_000 }, async t => {
  const root = scratch();
  const fixture = fileURLToPath(new URL('./helpers/runner-restart-server-8034.mjs', import.meta.url));
  const launch = adopt => spawn(process.execPath, [fixture, ...(adopt ? ['--adopt'] : [])], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORBIT_CONFIG_DIR: root },
    windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const children = [];
  t.after(async () => {
    for (const child of children) { try { child.kill(); } catch {} }
    for (const record of readRunnerGenerations(root)) {
      try { process.kill(record.helperPid); } catch {} // exact scratch-owned broker only
    }
  });
  const watch = child => {
    children.push(child);
    const output = new Map(); const exits = new Map(); const controls = new Map();
    child.on('message', message => {
      if (message.type === 'diagnostic' && /failed|refused/.test(message.message)) t.diagnostic(message.message);
      if (message.type === 'data') output.set(message.queueRowId, `${output.get(message.queueRowId) || ''}${message.data}`);
      if (message.type === 'exit') exits.set(message.queueRowId, message.result);
      if (message.type === 'control') controls.set(message.queueRowId, message.result);
    });
    const ready = new Promise((resolveReady, reject) => {
      child.on('message', message => { if (message.type === 'ready') resolveReady(message); });
      child.once('exit', code => reject(new Error(`fixture exited ${code}`)));
      child.stderr.on('data', data => { if (/Error:/.test(String(data))) reject(new Error(String(data))); });
    });
    const waitFor = predicate => new Promise(resolveWait => {
      if (predicate()) return resolveWait();
      const listener = () => { if (predicate()) { child.off('message', listener); resolveWait(); } };
      child.on('message', listener);
    });
    return { child, output, exits, controls, ready, waitFor };
  };
  const first = watch(launch(false));
  const initial = await first.ready;
  t.diagnostic('three native PTYs and grants ready');
  const { token } = await runnerCredentials(root);
  const record = readRunnerGenerations(root)[0];
  guard.inspectPidOwnership(record.helperPid);
  if (process.platform === 'win32') {
    const pipeName = record.pipePath.replace(/^\\\\\.\\pipe\\/, '');
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$p = New-Object System.IO.Pipes.NamedPipeClientStream('.', '${pipeName}', [System.IO.Pipes.PipeDirection]::InOut); ` +
      `$p.Connect(); try { $acl = $p.GetAccessControl(); $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; ` +
      `$rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])); ` +
      `if (-not $acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid) { throw 'DACL not user-only' }; ` +
      `Write-Output 'USER_ONLY_DACL' } finally { $p.Dispose() }`], { windowsHide: true });
    assert.match(stdout, /USER_ONLY_DACL/);
  }
  // Missing/wrong tokens and malformed frames cannot reach broker handlers.
  for (const frame of [{ type: 'list-sessions' }, { type: 'authenticate', token: `${token.slice(0, -1)}x` }, null, []]) {
    const socket = net.createConnection(record.pipePath);
    await once(socket, 'connect');
    socket.write(`${JSON.stringify(frame)}\n`);
    await once(socket, 'close');
  }
  for (const id of [1, 2, 3]) first.child.send({ type: 'write', queueRowId: id, data: `echo PRE_${id}\r` });
  await first.waitFor(() => [1, 2, 3].every(id => first.output.get(id)?.includes(`PRE_${id}`)));
  t.diagnostic('authenticated pipe checks and pre-crash output complete');
  const exited = once(first.child, 'exit');
  const killStarted = performance.now();
  if (process.platform === 'win32') await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Stop-Process -Id ${first.child.pid} -Force`], { windowsHide: true });
  else first.child.kill('SIGKILL');
  await exited;
  const second = watch(launch(true));
  const adopted = await second.ready;
  t.diagnostic('three native PTYs adopted after server child stop');
  // Holder readiness is concurrent, so broker insertion order is not queue
  // order. Compare each exact row's identity, independent of completion order.
  const identities = sessions => sessions.map(({outputOffset, transcriptPath, ...session}) => session)
    .sort((a, b) => a.queueRowId - b.queueRowId);
  assert.deepEqual(identities(adopted.sessions), identities(initial.sessions));
  assert.equal((await fetch(`http://127.0.0.1:${adopted.port}/api/health`)).status, 200);
  const healthMs = performance.now() - killStarted;
  await second.waitFor(() => adopted.sessions.every(session =>
    Buffer.byteLength(second.output.get(session.queueRowId) || '') >= session.outputOffset));
  for (const session of adopted.sessions) {
    assert.deepEqual(Buffer.from(second.output.get(session.queueRowId)).subarray(0, session.outputOffset),
      readFileSync(session.transcriptPath).subarray(0, session.outputOffset));
  }
  for (const id of [1, 2, 3]) {
    second.child.send({ type: 'resize', queueRowId: id, cols: 110, rows: 30 });
    second.child.send({ type: 'write', queueRowId: id, data: `echo POST_${id}\r` });
  }
  await second.waitFor(() => [1, 2, 3].every(id => second.output.get(id)?.includes(`POST_${id}`)));
  t.diagnostic('post-crash write and resize complete');
  const newOutputMs = performance.now() - killStarted;
  second.child.send({ type: 'deny-kill', queueRowId: 1 });
  await second.waitFor(() => second.controls.has(1));
  assert.equal(second.controls.get(1).accepted, false);
  assert.equal(second.controls.get(1).reason, 'termination-grant-mismatched');
  for (const id of [1, 2, 3]) {
    assert.ok(second.output.get(id).includes(`PRE_${id}`));
    second.child.send({ type: 'write', queueRowId: id, data: 'exit\r' });
  }
  await second.waitFor(() => second.exits.size === 3);
  assert.ok([...second.exits.values()].every(result => result.exitCode === 0));
  t.diagnostic(`Disposable transport fixture only: health=${healthMs.toFixed(1)}ms; all three new outputs=${newOutputMs.toFixed(1)}ms; exits=0,0,0. This does not certify live queued-run verdicts.`);
  second.child.send({ type: 'close' });
});
