import net from 'node:net';
import { EventEmitter } from 'node:events';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { execFile, spawn } from './managed-child-process.js';
import { orbitDir } from './paths.js';

const execFileAsync = promisify(execFile);
const pipeHost = fileURLToPath(new URL('../scripts/runner-pipe-host.ps1', import.meta.url)).replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export { runnerRegistryDirectory, readRunnerGenerations, recordRunnerGeneration, releaseRunnerGeneration } from './pty-helper-registry.js';

export async function runnerCredentials(root = orbitDir) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = join(root, 'runner-token');
  try { writeFileSync(path, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  let userSid;
  if (process.platform === 'win32') {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value'], { windowsHide: true });
    userSid = stdout.trim();
    if (!/^S-1-[\d-]+$/.test(userSid)) throw new Error('runner-user-sid-unavailable');
    await execFileAsync('icacls.exe', [path, '/inheritance:r', '/grant:r', `*${userSid}:(F)`], { windowsHide: true });
  } else {
    chmodSync(path, 0o600);
    userSid = String(process.getuid());
  }
  const token = readFileSync(path, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('runner-token-invalid');
  return { token, userSid };
}
export function runnerPipePath(userSid, generation, root = orbitDir) {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\orbit-runner-${userSid}-g${generation}`
    : join(root, `runner-${generation}.sock`);
}
export function bindRunnerFrames(socket, onMessage) {
  let pending = Buffer.alloc(0);
  socket.on('data', chunk => {
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      const end = pending.indexOf(10);
      if (end < 0) break;
      if (end > MAX_FRAME_BYTES) { socket.destroy(); return; }
      const line = pending.subarray(0, end);
      pending = pending.subarray(end + 1);
      let message;
      try { message = JSON.parse(line.toString('utf8')); } catch { socket.destroy(); return; }
      if (!message || typeof message !== 'object' || Array.isArray(message)) { socket.destroy(); return; }
      onMessage(message);
    }
    if (pending.length > MAX_FRAME_BYTES) socket.destroy();
  });
}
export function writeRunnerFrame(socket, message) { socket.write(`${JSON.stringify(message)}\n`); }
export function validRunnerToken(supplied, expected) {
  const first = Buffer.from(String(supplied || ''));
  const second = Buffer.from(expected);
  return first.length === second.length && timingSafeEqual(first, second);
}
export async function listenRunnerPipe({ path, token, onMessage, onDisconnect = () => {} }) {
  const clients = new Set();
  if (process.platform === 'win32') {
    // The host is transport only; the detached broker owns its lifetime and all
    // PTYs. Each instance has its DACL at creation, before any client can open it.
    const host = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', pipeHost, '-PipeName', path.replace(/^\\\\\.\\pipe\\/, '')],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let diagnostics = '';
    host.stderr.on('data', data => { diagnostics = `${diagnostics}${data}`.slice(-4096); });
    const sockets = new Map();
    await new Promise((resolve, reject) => {
      host.on('error', reject);
      host.on('exit', code => {
        reject(new Error(`runner-pipe-host-exited:${code}:${diagnostics}`));
        for (const socket of sockets.values()) socket.destroy();
      });
      bindRunnerFrames(host.stdout, frame => {
        if (frame.type === 'ready') { resolve(); return; }
        if (frame.type === 'connected') {
          const socket = { id: frame.id, destroyed: false, authenticated: false,
            write(data) { writeRunnerFrame(host.stdin, { id: frame.id, data: data.trimEnd() }); },
            destroy() {
              if (this.destroyed) return;
              this.destroyed = true;
              clients.delete(this); sockets.delete(this.id); onDisconnect(this);
              if (!host.stdin.destroyed) writeRunnerFrame(host.stdin, { id: this.id, close: true });
            } };
          sockets.set(frame.id, socket);
        } else if (frame.type === 'closed') sockets.get(frame.id)?.destroy();
        else if (frame.type === 'data') {
          const socket = sockets.get(frame.id);
          if (!socket || socket.destroyed) return;
          let message;
          try { message = JSON.parse(frame.data); } catch { socket.destroy(); return; }
          if (!message || typeof message !== 'object' || Array.isArray(message)) { socket.destroy(); return; }
          if (!socket.authenticated) {
            if (message.type !== 'authenticate' || !validRunnerToken(message.token, token)) { socket.destroy(); return; }
            socket.authenticated = true; clients.add(socket);
            writeRunnerFrame(socket, { type: 'authenticated' });
          } else onMessage(message, socket);
        }
      });
    });
    return { clients, server: { close(callback = () => {}) {
      if (host.exitCode != null) { callback(); return; }
      host.once('exit', callback);
      host.stdin.end();
    } } };
  }
  let secured = false;
  const server = net.createServer(socket => {
    let authenticated = false;
    socket.on('error', () => {});
    bindRunnerFrames(socket, message => {
      if (!authenticated) {
        if (!secured || message.type !== 'authenticate' || !validRunnerToken(message.token, token)) { socket.destroy(); return; }
        authenticated = true;
        clients.add(socket);
        writeRunnerFrame(socket, { type: 'authenticated' });
        return;
      }
      onMessage(message, socket);
    });
    socket.on('close', () => { clients.delete(socket); onDisconnect(socket); });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
  try {
    chmodSync(path, 0o600);
    secured = true;
  } catch (error) { server.close(); throw error; }
  return { server, clients };
}

// ChildProcess-compatible transport lets the existing proxy/control ledger keep
// its interface. IPC carries only the newly spawned broker's readiness record.
export class RunnerConnection extends EventEmitter {
  constructor(record, token, child = null) {
    super();
    this.record = record;
    this.pid = record.helperPid;
    this.token = token;
    this.child = child;
    this.stderr = child?.stderr;
    this.connected = false;
    this.outbox = [];
    this.socket = null;
    this.intentional = false;
    child?.on('exit', (code, signal) => this.emit('exit', code, signal));
  }
  connect() {
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      const socket = net.createConnection(this.record.pipePath);
      this.socket = socket;
      socket.on('connect', () => writeRunnerFrame(socket, { type: 'authenticate', token: this.token }));
      socket.on('error', reject);
      bindRunnerFrames(socket, message => {
        if (message.type === 'authenticated') {
          this.connected = true;
          for (const [frame, callback] of this.outbox.splice(0)) this.send(frame, callback);
          resolve(this);
          this.emit('ready');
        } else this.emit('message', message);
      });
      socket.on('close', () => {
        const wasConnected = this.connected;
        this.connected = false;
        this.connecting = null;
        if (!wasConnected) reject(new Error('runner-authentication-or-connection-refused'));
        if (!this.intentional && wasConnected) this.emit('disconnect');
      });
    });
    return this.connecting;
  }
  send(message, callback) {
    if (!this.connected) { this.outbox.push([message, callback]); return; }
    try { writeRunnerFrame(this.socket, message); callback?.(null); } catch (error) { callback?.(error); }
  }
  disconnect() { this.intentional = true; this.socket?.destroy(); }
  kill() { this.child?.kill(); }
}
