import { win32 } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let ptyProcess = null;
let exiting = false;

function send(message) {
  if (!process.connected) return;
  try { process.send(message); } catch { /* parent is gone */ }
}

function exitWorker(code = 0) {
  if (exiting) return;
  exiting = true;
  setImmediate(() => process.exit(code));
}

function killPty(signal) {
  if (!ptyProcess) return;
  try {
    if (process.platform === 'win32') ptyProcess.kill();
    else ptyProcess.kill(typeof signal === 'string' ? signal : 'SIGTERM');
  } catch { /* best effort */ }
}

async function spawnPty(options = {}) {
  const startedAt = process.hrtime.bigint();
  try {
    const nodePty = require(options.nodePtyEntry || 'node-pty');
    let command = options.command;
    // Discovery may have run a version probe by bare name. Unlike libuv,
    // Windows node-pty searches that literal name without appending .exe.
    if (process.platform === 'win32' && options.agentLabel?.startsWith('benchmark-') && win32.basename(command) === command) {
      if (/^cmd(?:\.exe)?$/i.test(command)) {
        command = win32.join(process.env.SystemRoot, 'System32', 'cmd.exe');
      } else {
        const { findExecutableOnPath } = await import('./native-harness-runners.js');
        command = findExecutableOnPath(command, { env: options.env });
        if (!command) throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
      }
    }
    ptyProcess = nodePty.spawn(command, Array.isArray(options.args) ? options.args : [], {
      name: 'xterm-256color',
      cols: options.cols ?? 220,
      rows: options.rows ?? 50,
      cwd: options.cwd,
      env: options.env,
      useConpty: options.useConpty,
    });
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    ptyProcess.onData((data) => send({ type: 'data', data }));
    ptyProcess.onExit(({ exitCode, signal }) => {
      send({ type: 'exit', exitCode, signal });
      exitWorker(0);
    });
    send({
      type: 'spawned',
      pid: ptyProcess.pid,
      metrics: {
        elapsedMs,
        uptimeSec: process.uptime(),
        envEntries: Object.keys(options.env || {}).length,
      },
    });
  } catch (error) {
    send({
      type: 'spawn-error',
      code: error?.code || error?.name || 'PROBE_PTY_SPAWN_FAILED',
      error: error?.stack || error?.message || String(error),
    });
    exitWorker(1);
  }
}

process.on('message', (message) => {
  if (message?.type === 'spawn' && !ptyProcess) {
    spawnPty(message.options);
    return;
  }
  if (message?.type === 'write') {
    try { ptyProcess?.write(String(message.data ?? '')); } catch { /* probe owns failure handling */ }
    return;
  }
  if (message?.type === 'resize') {
    try { ptyProcess?.resize(Number(message.cols), Number(message.rows)); } catch { /* best effort */ }
    return;
  }
  if (message?.type === 'kill') {
    killPty(message.signal);
  }
});

process.on('disconnect', () => {
  killPty();
  exitWorker(0);
});

process.on('uncaughtException', (error) => {
  send({ type: 'spawn-error', code: error?.code || 'PROBE_PTY_WORKER_EXCEPTION', error: error?.stack || String(error) });
  killPty();
  exitWorker(1);
});

