import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');

async function loadReclaim() {
  const start = main.indexOf('const ORBIT_PORT_HOLDER_SIGNATURE');
  const end = main.indexOf('// ── Single instance lock');
  assert.ok(start !== -1 && end > start, 'the reclaim helper must exist above the lock');
  const mod = main.slice(start, end).replace('const log = deps.log || orbitStartupLog;', 'const log = deps.log || (() => {});');
  const url = `data:text/javascript,${encodeURIComponent(`${mod}\nexport { reclaimOrbitPort };`)}`;
  return (await import(url)).reclaimOrbitPort;
}

const execFor = (pids, commands) => (cmd) => {
  if (cmd.includes('lsof') || cmd.includes('netstat')) return pids.join('\n');
  const m = cmd.match(/-p (\d+)/);
  return m ? (commands[m[1]] ?? '') : '';
};

// "Auto-kill anything holding the Orbit port before trying to start" was the
// stated intent of #752, but it was written only for Windows. On macOS a stale
// sandbox instance kept port 4853, the dev launch attached to it, and the user
// saw one project and an empty account while their real config sat untouched.
test('a stale Orbit instance holding the port is stopped', async () => {
  const reclaim = await loadReclaim();
  const signals = [];
  const res = await reclaim(4853, {
    execSync: execFor(['66087'], { 66087: '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron . --dev --user-data-dir=/Users/x/.orbit-sandbox/electron-userdata' }),
    kill: (pid, sig) => signals.push(`${pid}:${sig}`),
  });
  assert.deepEqual(res.killed, [66087]);
  assert.ok(signals[0].endsWith(':SIGTERM'), 'ask first');
  assert.ok(signals.some((s) => s.endsWith(':SIGKILL')), 'then insist, or the port stays bound');
});

// The Windows branch killed whatever held the port. Port 4853 is not ours by
// right, and killing a stranger's process is a worse bug than failing to start.
test('a process that is not Orbit is reported, not killed', async () => {
  const reclaim = await loadReclaim();
  const signals = [];
  const res = await reclaim(4853, {
    execSync: execFor(['900'], { 900: '/usr/local/bin/postgres -D /data' }),
    kill: (pid, sig) => signals.push(`${pid}:${sig}`),
  });
  assert.deepEqual(res.killed, []);
  assert.deepEqual(res.skipped.map((s) => s.pid), [900]);
  assert.deepEqual(signals, []);
});

test('an idle port and our own process are both no-ops', async () => {
  const reclaim = await loadReclaim();
  const signals = [];
  const idle = await reclaim(4853, { execSync: execFor([], {}), kill: (p, s) => signals.push(`${p}:${s}`) });
  assert.deepEqual(idle.killed, []);

  const self = await reclaim(4853, {
    execSync: execFor([String(process.pid)], { [process.pid]: 'node electron' }),
    kill: (p, s) => signals.push(`${p}:${s}`),
  });
  assert.deepEqual(self.killed, [], 'never kill the process doing the reclaiming');
  assert.deepEqual(signals, []);
});

// Both launch paths ran their own copy of the Windows-only block.
test('both startup paths go through the one reclaim', () => {
  const calls = [...main.matchAll(/await reclaimOrbitPort\(_targetPort\)/g)];
  assert.equal(calls.length, 2, 'both startup paths must reclaim the port');
  assert.doesNotMatch(main, /taskkill \/F \/PID \$\{_pid\}/,
    'the duplicated Windows-only blocks should be gone');
});

// The lock cannot see across user-data-dirs, which is exactly how the sandbox
// and dev builds coexist, so it can never be the thing that catches this.
test('the reclaim does not rely on the single-instance lock', () => {
  const lockAt = main.indexOf('app.requestSingleInstanceLock()');
  const blockAt = main.indexOf('// ── Port reclaim (#752)');
  assert.ok(blockAt !== -1 && lockAt !== -1 && blockAt < lockAt);
  assert.match(main.slice(blockAt, main.indexOf('// ── Single instance lock')), /user-data-dir/,
    'the reason the lock does not cover this should be written down');
});
