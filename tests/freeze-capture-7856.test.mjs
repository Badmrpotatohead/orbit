import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { attachBlockLine, captureFreeze, retainFreezeCaptures } from '../src/freeze-capture.js';
import { connectInspector, listInspectorTargets } from '../src/inspector-cdp.js';

async function fixture(body) {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-freeze-fixture-'));
  const child = spawn(process.execPath, ['--inspect=127.0.0.1:0', '-e', body, directory], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const deadline = Date.now() + 5000;
  let port;
  while (Date.now() < deadline) {
    port = Number(stderr.match(/127\.0\.0\.1:(\d+)/)?.[1]);
    if (port && existsSync(join(directory, 'ready'))) break;
    await delay(25);
  }
  assert.ok(port && existsSync(join(directory, 'ready')), `fixture failed to start: ${stderr}`);
  return {
    port,
    directory,
    child,
    async close() {
      child.kill();
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(2000)]);
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('JavaScript loop captures its running function during block', { timeout: 20000 }, async () => {
  const target = await fixture(`
    const fs = require('node:fs'); const path = require('node:path');
    const dir = process.argv[1];
    function freezeLoopFixture() { const until = Date.now() + 12000; while (Date.now() < until) {} }
    fs.writeFileSync(path.join(dir, 'ready'), '1');
    freezeLoopFixture();
    setInterval(() => {}, 1000);
  `);
  try {
    const capture = await captureFreeze({
      port: target.port, processGeneration: 'fixture-generation', healthMissAt: new Date().toISOString(),
      isHealthFailing: () => true, directory: join(target.directory, 'captures'),
    });
    assert.equal(capture.record.landed, 'during-block');
    assert.ok(capture.record.frames.some(frame => frame.functionName === 'freezeLoopFixture'));
    assert.ok(capture.record.pauseRequestToPausedMs < 5000);
    assert.ok(capture.record.frames.length <= 30);
    assert.ok(attachBlockLine(capture, `Event loop blocked 12.0s. blockEvidence=${JSON.stringify({ id: 'fixture-generation:1', processGeneration: 'fixture-generation', startAtMs: capture.record.pausedAtMs - 1, endAtMs: capture.record.resumeAtMs + 1 })}`, capture.record.resumeAtMs + 100));
    assert.match(JSON.parse(readFileSync(capture.file, 'utf8')).eventLoopBlockedLine, /Event loop blocked/);
    const bytes = Buffer.byteLength(readFileSync(capture.file));
    assert.ok(bytes > 0);
    console.log(`Real freeze capture file: ${bytes} bytes`);
  } finally { await target.close(); }
});

test('native sync block captures caller after block', { timeout: 20000 }, async () => {
  const target = await fixture(`
    const fs = require('node:fs'); const path = require('node:path');
    const { spawnSync } = require('node:child_process'); const dir = process.argv[1];
    function freezeSyncFixture() {
      spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true,
      });
      fs.writeFileSync(path.join(dir, 'sync-finished'), '1');
      const until = Date.now() + 500; while (Date.now() < until) {}
    }
    fs.writeFileSync(path.join(dir, 'ready'), '1');
    freezeSyncFixture();
    setInterval(() => {}, 1000);
  `);
  try {
    await delay(4800);
    const capture = await captureFreeze({
      port: target.port, processGeneration: 'fixture-generation', healthMissAt: new Date().toISOString(),
      isHealthFailing: () => !existsSync(join(target.directory, 'sync-finished')),
      directory: join(target.directory, 'captures'),
    });
    assert.ok(existsSync(join(target.directory, 'sync-finished')));
    assert.equal(capture.record.landed, 'after-block');
    assert.ok(capture.record.frames.some(frame => frame.functionName === 'freezeSyncFixture'));
  } finally { await target.close(); }
});

test('closing inspector socket mid-pause resumes the child', { timeout: 10000 }, async () => {
  const target = await fixture(`
    const fs = require('node:fs'); const path = require('node:path'); const dir = process.argv[1];
    let count = 0;
    setInterval(() => fs.writeFileSync(path.join(dir, 'heartbeat'), String(++count)), 50);
    fs.writeFileSync(path.join(dir, 'ready'), '1');
  `);
  try {
    const heartbeat = join(target.directory, 'heartbeat');
    const readyBy = Date.now() + 1000;
    while (!existsSync(heartbeat) && Date.now() < readyBy) await delay(20);
    assert.ok(existsSync(heartbeat), 'heartbeat began before pausing');
    const [entry] = await listInspectorTargets(target.port);
    const session = await connectInspector(entry.webSocketDebuggerUrl);
    await session.send('Debugger.enable');
    const paused = session.once('Debugger.paused');
    session.send('Debugger.pause').catch(() => {});
    await paused;
    const before = Number(readFileSync(heartbeat, 'utf8'));
    session.close(); // no Debugger.resume: this is the safety proof
    await delay(350);
    const after = Number(readFileSync(heartbeat, 'utf8'));
    assert.ok(after > before, `heartbeat stayed at ${before}`);
  } finally { await target.close(); }
});

test('retention leaves newest 20 of 25 captures', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-freeze-retention-'));
  try {
    for (let index = 0; index < 25; index++) {
      writeFileSync(join(directory, `${String(index).padStart(2, '0')}.json`), '{}');
      retainFreezeCaptures(directory);
    }
    const files = readdirSync(directory);
    assert.equal(files.length, 20);
    assert.ok(!files.includes('00.json'));
    assert.ok(files.includes('24.json'));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});


test('capture correlation requires interval and generation and publishes late sampled evidence', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-freeze-correlation-'));
  try {
    const record = { landed: 'during-block', processGeneration: 'generation-a', pausedAtMs: 150, resumeAtMs: 160, eventLoopBlockedLine: null };
    const capture = { record, file: join(directory, 'capture.json') };
    const line = (startAtMs, endAtMs, processGeneration = 'generation-a', id = 'generation-a:1') =>
      `Event loop blocked 100ms. blockEvidence=${JSON.stringify({ id, processGeneration, startAtMs, endAtMs })}`;
    assert.equal(attachBlockLine(capture, line(100, 200, 'generation-b'), 170), false);
    assert.equal(attachBlockLine(capture, line(0, 150), 170), false);
    assert.equal(attachBlockLine(capture, line(200, 300), 170), false);
    record.landed = 'after-block';
    assert.equal(attachBlockLine(capture, line(100, 200), 170), false);
    record.landed = 'during-block';
    const logs = [];
    assert.equal(attachBlockLine(capture, line(100, 200), 10000, message => logs.push(message)), true);
    assert.equal(record.blockId, 'generation-a:1');
    assert.equal(record.evidenceLevel, 'sampled frame');
    assert.match(logs[0], /sampled frame block=generation-a:1/);
    assert.equal(attachBlockLine(capture, line(100, 200), 10001), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
