const { spawn: spawnProcess } = require('node:child_process');
const { EventEmitter } = require('node:events');

exports.spawn = function spawn(_command, _args, options) {
  const child = spawnProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  const emitter = new EventEmitter();
  child.once('exit', (exitCode, signal) => {
    emitter.emit('exit', { exitCode, signal });
  });
  return {
    pid: child.pid,
    onData(listener) {
      emitter.on('data', listener);
      return { dispose: () => emitter.off('data', listener) };
    },
    onExit(listener) {
      emitter.on('exit', listener);
      return { dispose: () => emitter.off('exit', listener) };
    },
    write(data) {
      if (String(data).includes('emit-report')) {
        emitter.emit('data', options.env.ORBIT_FIXTURE_REPORT);
      }
    },
    resize() {},
    // Model the production regression: the interactive session accepts a
    // graceful PTY close but remains parked. Only the broker's verified hard
    // process-tree path may end this child.
    kill(signal) {
      if (signal === 'SIGKILL') child.kill('SIGKILL');
    },
  };
};
