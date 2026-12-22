const { EventEmitter } = require('node:events');
exports.spawn = () => {
  const events = new EventEmitter();
  return { pid: 80930, onData(fn) { events.on('data', fn); }, onExit(fn) { events.on('exit', fn); },
    write(data) {
      events.emit('data', data);
      if (String(data).startsWith('EXIT:')) events.emit('exit', { exitCode: Number(String(data).slice(5)), signal: null });
    }, resize() {}, kill() { events.emit('exit', { exitCode: 1, signal: 'SIGTERM' }); } };
};
