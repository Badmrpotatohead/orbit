const { spawn: spawnProcess } = require('node:child_process');

exports.spawn = function spawn(command, args, options = {}) {
  const child = spawnProcess(command, Array.isArray(args) ? args : [], {
    cwd: options.cwd,
    env: options.env,
    stdio: 'ignore',
    windowsHide: true,
  });
  const dataListeners = new Set();
  const exitListeners = new Set();
  child.once('exit', (exitCode, signal) => {
    for (const listener of exitListeners) listener({ exitCode, signal });
  });
  return {
    pid: child.pid,
    onData(listener) {
      dataListeners.add(listener);
      return { dispose: () => dataListeners.delete(listener) };
    },
    onExit(listener) {
      exitListeners.add(listener);
      return { dispose: () => exitListeners.delete(listener) };
    },
    write() {},
    resize() {},
    kill(signal) {
      child.kill(typeof signal === 'string' ? signal : 'SIGTERM');
    },
  };
};
