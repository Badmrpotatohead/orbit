const { EventEmitter } = require('node:events');

let nextPid = 67600;

exports.spawn = function spawn(command) {
  const delay = /^delay-(\d+)$/.exec(String(command || ''));
  if (delay) {
    const until = Date.now() + Number(delay[1]);
    while (Date.now() < until) { /* deterministic synchronous broker contention */ }
  }
  const emitter = new EventEmitter();
  const pty = {
    pid: nextPid += 1,
    onData(listener) {
      emitter.on('data', listener);
      return { dispose: () => emitter.off('data', listener) };
    },
    onExit(listener) {
      emitter.on('exit', listener);
      return { dispose: () => emitter.off('exit', listener) };
    },
    write(data) { emitter.emit('data', String(data)); },
    resize() {},
    kill() {
      if (pty.exited) return;
      pty.exited = true;
      queueMicrotask(() => emitter.emit('exit', { exitCode: 0, signal: 'SIGTERM' }));
    },
    exited: false,
  };
  return pty;
};
