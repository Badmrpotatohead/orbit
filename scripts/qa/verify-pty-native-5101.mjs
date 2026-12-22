import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pty = require('node-pty');
const manager = require('../../electron/pty-manager.cjs');

for (const method of ['spawn']) assert.equal(typeof pty[method], 'function', `node-pty.${method} must exist`);
assert.equal(manager._getPtyModuleForTests(), pty, 'pty-manager must load the canonical node-pty module');
assert.equal(manager._getPtyLoadErrorForTests(), null, 'pty-manager loader must have no native load error');

const proc = pty.spawn(process.platform === 'win32' ? 'cmd.exe' : (process.env.SHELL || '/bin/bash'), [], {
  name: 'xterm', cols: 80, rows: 30, cwd: process.cwd(), env: process.env,
});
assert.ok(Number(proc.pid) > 0, 'node-pty spawn must return a PID');
for (const method of ['onData', 'onExit', 'write', 'resize', 'kill']) {
  assert.equal(typeof proc[method], 'function', `IPty.${method} must exist`);
}
const exited = new Promise((resolve) => proc.onExit(resolve));
proc.resize(81, 31);
proc.write(process.platform === 'win32' ? 'exit\r' : 'exit\n');
await Promise.race([
  exited,
  new Promise((_, reject) => setTimeout(() => reject(new Error('node-pty termination timed out')), 10_000)),
]);

const handlers = new Map();
const listeners = new Map();
manager.init({
  handle(name, fn) { handlers.set(name, fn); },
  on(name, fn) { listeners.set(name, fn); },
});
assert.ok(handlers.has('pty:create'), 'pty-manager must register pty:create');
assert.ok(listeners.has('pty:kill'), 'pty-manager must register pty:kill');
const sent = [];
const sender = { isDestroyed: () => false, send: (...args) => sent.push(args) };
const tabId = 'prompt-5101-native-check';
const created = await handlers.get('pty:create')({ sender }, {
  tabId, cwd: process.cwd(), cols: 80, rows: 30,
  command: process.platform === 'win32' ? 'cmd.exe' : (process.env.SHELL || '/bin/bash'), args: [],
});
assert.equal(created.success, true, `pty-manager create failed: ${created.error || 'unknown'}`);
listeners.get('pty:resize')({}, { tabId, cols: 82, rows: 32 });
listeners.get('pty:write')({}, { tabId, data: process.platform === 'win32' ? 'exit\r' : 'exit\n' });
await new Promise((resolve) => setTimeout(resolve, 500));
listeners.get('pty:kill')({}, { tabId });
manager.destroyAll();

console.log(`PTY_NATIVE_VERIFIED pid=${proc.pid} manager_session=${created.success} methods=spawn,onData,onExit,write,resize,kill,pid`);
// node-pty's Windows console-list helper may briefly outlive the PTY it inspected.
// The assertions above have completed, so do not let that detached helper keep QA open.
process.exit(0);
