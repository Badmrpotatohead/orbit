import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const serverPath = new URL('../src/server.js', import.meta.url);
const finalizationPath = new URL('../src/queue-finalization.js', import.meta.url);
const execFileAsync = promisify(execFile);

test('event-loop-critical PowerShell and git probes are asynchronous', async () => {
  const source = await readFile(serverPath, 'utf8');

  assert.doesNotMatch(source, /spawnSync\(\s*['"]powershell\.exe['"]/);
  assert.doesNotMatch(source, /spawnSync\(\s*['"]git['"]/);
  assert.doesNotMatch(source, /exec(?:File)?Sync\(\s*['"]git['"]/);

  assert.match(source, /async function _memtracePortOwnerPid\(/);
  assert.match(source, /async function _memtraceProcessInfoByPid\(/);
  assert.match(source, /async function _memtraceKnownProcessList\(/);
  assert.match(source, /MEMTRACE_PROCESS_PROBE_TTL_MS\s*=\s*20_000/);
  assert.match(source, /_memtracePortOwnerCache\.inflight/);
  assert.match(source, /_memtraceProcessInfoCache/);
  assert.match(source, /await _memtracePortOwnerPid/);
  assert.match(source, /await _memtraceProcessInfoByPid/);
  assert.match(source, /await _memtraceKnownProcessList/);
});

test('spawn and completion git use awaited cached helpers', async () => {
  const [source, finalization] = await Promise.all([
    readFile(serverPath, 'utf8'),
    readFile(finalizationPath, 'utf8'),
  ]);

  assert.match(source, /async function getLatestGitCommit\(/);
  assert.match(source, /const _gitHeadCache = new Map\(\)/);
  assert.match(source, /if \(!force && cached\?\.inflight\) return cached\.inflight/);
  assert.match(source, /async function _runResultCommitsFromRange\(/);
  assert.match(source, /async function _appendCompletionEntry\(/);
  assert.match(source, /await _recentCommitsAsync\(project\.path, 200\)/);
  assert.match(source, /await _commitReachableFromHeadAsync/);
  assert.match(finalization, /const appended = await ctx\.appendCompletionEntry\(/);
});

test('concurrent git and PowerShell load leaves the event loop responsive', { timeout: 30_000 }, async (t) => {
  const samples = [];
  let expected = performance.now() + 10;
  const timer = setInterval(() => {
    const now = performance.now();
    samples.push(Math.max(0, now - expected));
    expected = now + 10;
  }, 10);

  const gitLoads = [
    ['status', '--porcelain'],
    ['log', '-1', '--format=%H'],
    ['show', '-s', '--format=%cI%n%B', 'HEAD'],
    ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'],
  ].map(args => execFileAsync('git', args, { cwd: process.cwd(), encoding: 'utf8', timeout: 15_000 }));
  const processLoads = process.platform === 'win32'
    ? [
        execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$PID'], { encoding: 'utf8', timeout: 15_000 }),
        execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-Process -Id $PID | Select-Object -ExpandProperty Id'], { encoding: 'utf8', timeout: 15_000 }),
      ]
    : [execFileAsync('ps', ['-p', String(process.pid), '-o', 'pid='], { encoding: 'utf8', timeout: 15_000 })];

  await Promise.all([...gitLoads, ...processLoads]);
  await new Promise(resolve => setTimeout(resolve, 30));
  clearInterval(timer);
  t.after(() => clearInterval(timer));

  const maxLagMs = Math.max(0, ...samples);
  t.diagnostic(`[event-loop] active-load maxLagMs=${maxLagMs.toFixed(1)} culprit=none`);
  assert.ok(samples.length >= 2, 'event-loop monitor should sample during active process load');
  assert.ok(maxLagMs < 500, `active async process load blocked the event loop for ${maxLagMs.toFixed(1)}ms`);
});
