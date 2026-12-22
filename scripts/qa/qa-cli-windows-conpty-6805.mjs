import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { createPtySession } from '../../src/server.js';

const require = createRequire(import.meta.url);
const nodePty = require('node-pty');

if (process.platform !== 'win32') {
  console.error('FAIL: this QA authority requires Windows ConPTY');
  process.exit(1);
}

const TARGET_BYTES = 20 * 1024 * 1024;
const RECONNECT_CYCLES = 50;
const CHUNK_BYTES = 4096;
const CHUNKS = Math.ceil(TARGET_BYTES / CHUNK_BYTES);
const command = `$chunk='x'*${CHUNK_BYTES}; 1..${CHUNKS} | ForEach-Object { [Console]::Out.Write($chunk) }`;
const pty = nodePty.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
  name: 'xterm-color',
  cols: 140,
  rows: 45,
  cwd: process.cwd(),
  env: { ...process.env, TERM: 'xterm-color' },
  useConpty: true,
});

let capturedBytes = 0;
let retained = Buffer.alloc(0);
let peakRetainedBytes = 0;
let lastReconnectByte = 0;
let viewerReconnectCycles = 0;
let maxReconnectLag = 0;
let viewer = null;
let lastDeliveredOffset = 0;
const RETAINED_CAP = 256 * 1024;

class ViewerSocket extends EventEmitter {
  constructor() { super(); this.readyState = 1; this.bufferedAmount = 0; }
  send() {}
  ping() {}
  close(code = 1000, reason = '') {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.emit('close', code, Buffer.from(reason));
  }
}

function reconnectViewer() {
  viewer?.close(1001, 'QA reconnect cycle');
  viewer = new ViewerSocket();
  createPtySession({
    ptyProc: pty,
    ws: viewer,
    sessionId: 'qa-cli-windows-conpty-6805',
    generation: 'qa-generation',
    initialOffset: capturedBytes,
    getScrollback: () => retained.toString(),
    replayLabel: 'session=qa-cli-windows-conpty-6805 runner=qa',
    onDelivery: ({ offsetEnd }) => { lastDeliveredOffset = Math.max(lastDeliveredOffset, Number(offsetEnd) || 0); },
  });
}

reconnectViewer();

const done = new Promise((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error('ConPTY stress timed out')), 120_000);
  const dataDisposable = pty.onData(data => {
    const bytes = Buffer.from(String(data));
    capturedBytes += bytes.length;
    retained = Buffer.concat([retained, bytes]);
    if (retained.length > RETAINED_CAP) retained = retained.subarray(retained.length - RETAINED_CAP);
    peakRetainedBytes = Math.max(peakRetainedBytes, retained.length);
    const nextCycleAt = Math.floor(((viewerReconnectCycles + 1) * TARGET_BYTES) / RECONNECT_CYCLES);
    if (viewerReconnectCycles < RECONNECT_CYCLES && capturedBytes >= nextCycleAt) {
      const reconnectStart = capturedBytes;
      viewerReconnectCycles += 1;
      lastReconnectByte = capturedBytes;
      maxReconnectLag = Math.max(maxReconnectLag, capturedBytes - reconnectStart);
      reconnectViewer();
    }
  });
  pty.onExit(({ exitCode }) => {
    clearTimeout(timeout);
    dataDisposable.dispose();
    if (exitCode !== 0) reject(new Error(`ConPTY producer exited ${exitCode}`));
    else resolve();
  });
});

await done;
viewer?.close();
assert.ok(capturedBytes >= TARGET_BYTES, `captured ${capturedBytes}, expected at least ${TARGET_BYTES}`);
assert.equal(viewerReconnectCycles, RECONNECT_CYCLES);
assert.ok(peakRetainedBytes <= RETAINED_CAP);
assert.ok(lastReconnectByte > 0);
assert.equal(maxReconnectLag, 0);
assert.ok(lastDeliveredOffset <= capturedBytes);

console.log(JSON.stringify({
  ok: true,
  authority: 'windows-conpty',
  capturedBytes,
  viewerReconnectCycles,
  peakRetainedBytes,
  maxReconnectLag,
  lastDeliveredOffset,
}));
process.exit(0);
