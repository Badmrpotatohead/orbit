import { spawn } from './managed-child-process.js';
import { Worker } from 'node:worker_threads';

// Windows CreateProcess can block even with async spawn. Keep these probes on
// one reusable worker, rather than making the health sampler stall its server.
export function createMachinePressureProbe({ WorkerImpl = Worker, timeoutMs = 15_000 } = {}) {
  let worker = null;
  let pending = null;
  let closed = false;
  let nextId = 0;
  const settle = (error, value) => {
    if (!pending) return;
    const job = pending;
    pending = null;
    clearTimeout(job.timer);
    error ? job.reject(error) : job.resolve(value);
  };
  const retire = () => {
    const previous = worker;
    worker = null;
    if (!previous) return;
    // Let the worker abort and reap its probe children before exiting.
    try { previous.postMessage({ type: 'stop' }); } catch { /* worker already exited */ }
  };
  return {
    sample({ platform = process.platform, readWindowsMetrics = false } = {}) {
      if (closed) return Promise.reject(new Error('machine pressure probe stopped'));
      if (pending) return pending.promise;
      if (!worker) {
        try {
          worker = new WorkerImpl(new URL('./machine-pressure-probe-worker.js', import.meta.url));
          const current = worker;
          current.on('message', message => {
            if (worker !== current || message.id !== pending?.id) return;
            settle(message.error ? new Error(message.error) : null, message.result);
          });
          current.on('error', error => { if (worker === current) { worker = null; settle(error); } });
          current.on('exit', code => { if (worker === current) { worker = null; settle(new Error(`machine pressure worker exited ${code}`)); } });
          current.unref?.();
        } catch (error) { worker = null; return Promise.reject(error); }
      }
      let resolve;
      let reject;
      const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
      const id = ++nextId;
      pending = { id, promise, resolve, reject, timer: setTimeout(() => {
        // Do not start replacement workers indefinitely on a stuck OS spawn.
        closed = true;
        settle(new Error('machine pressure probe timed out'));
        retire();
      }, timeoutMs) };
      try { worker.postMessage({ type: 'sample', id, platform, readWindowsMetrics }); }
      catch (error) { settle(error); retire(); }
      return promise;
    },
    stop() { closed = true; settle(new Error('machine pressure probe stopped')); retire(); },
  };
}

function runChild(spawnFn, command, args, signal) {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now();
    let child;
    let timer;
    let bytes = 0;
    const output = [];
    const finish = (error, value) => { clearTimeout(timer); error ? reject(error) : resolve(value); };
    try { child = spawnFn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], signal }); }
    catch (error) { reject(error); return; }
    timer = setTimeout(() => { child.kill(); finish(new Error('machine pressure child timed out')); }, 10_000);
    child.stdout?.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 64 * 1024) { child.kill(); finish(new Error('machine pressure output limit exceeded')); }
      else output.push(chunk);
    });
    child.once('error', error => finish(error));
    child.once('close', code => finish(code === 0 ? null : new Error(`probe process exited with code ${code}`), {
      durationMs: performance.now() - startedAt, output: Buffer.concat(output).toString('utf8'),
    }));
  });
}

export async function collectMachinePressureProbe({ platform, readWindowsMetrics = false, spawnFn = spawn, signal } = {}) {
  const command = platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : process.execPath;
  const args = platform === 'win32' ? ['/d', '/s', '/c', 'exit', '0'] : ['-e', ''];
  const result = {};
  const tasks = [runChild(spawnFn, command, args, signal).then(value => { result.spawnLatencyMs = value.durationMs; })];
  if (platform === 'win32' && readWindowsMetrics) {
    const script = '$m=Get-CimInstance -ClassName Win32_PerfFormattedData_PerfOS_Memory -ErrorAction Stop;[Console]::Out.Write((@{commitChargePct=[double]$m.PercentCommittedBytesInUse;pagedPoolBytes=[double]$m.PoolPagedBytes}|ConvertTo-Json -Compress))';
    tasks.push(runChild(spawnFn, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], signal).then(({ output }) => {
      const value = JSON.parse(output);
      if (Number.isFinite(value.commitChargePct) && Number.isFinite(value.pagedPoolBytes)) {
        result.windowsMetrics = { commitChargePct: Math.max(0, Math.min(100, value.commitChargePct)), pagedPoolBytes: Math.max(0, value.pagedPoolBytes) };
      }
    }));
  }
  const outcomes = await Promise.allSettled(tasks);
  result.errors = outcomes.filter(value => value.status === 'rejected').map(value => String(value.reason?.message || value.reason));
  return result;
}
