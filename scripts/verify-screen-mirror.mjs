import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

import xtermHeadless from '@xterm/headless';
import xtermSerialize from '@xterm/addon-serialize';
import nodePtyModule from 'node-pty';

import { createPtyScreenMirror } from '../src/pty-screen-mirror.js';
import { createPtyCompletionReportStreamLatch } from '../src/pty-completion-report-scanner.js';

const { Terminal: HeadlessTerminal } = xtermHeadless;
const { SerializeAddon } = xtermSerialize;
const nodePty = nodePtyModule.default || nodePtyModule;

function writeTerminal(terminal, data) {
  return new Promise((resolve, reject) => {
    try { terminal.write(data, resolve); }
    catch (error) { reject(error); }
  });
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function cellAt(terminal, row, col) {
  return terminal.buffer.active.getLine(terminal.buffer.active.baseY + row)?.getCell(col) || null;
}

async function deterministicCorpus() {
  let serializeCalls = 0;
  const mirror = createPtyScreenMirror({
    cols: 20,
    rows: 6,
    scrollback: 12,
    debounceMs: 25,
    maxPendingBytes: 128,
    testHooks: {
      createSerializeAddon() {
        const addon = new SerializeAddon();
        return {
          activate(terminal) { addon.activate(terminal); },
          dispose() { addon.dispose?.(); },
          serialize(options) {
            serializeCalls += 1;
            return addon.serialize(options);
          },
        };
      },
    },
  });

  const transcript = [];
  const feed = (chunk) => {
    transcript.push(Buffer.from(chunk));
    assert.equal(mirror.feed(chunk), true);
  };

  for (let i = 0; i < 80; i += 1) feed(`line-${String(i).padStart(3, '0')}\r\n`);
  await delay(60);
  assert.equal(serializeCalls, 0, 'capture timer must never serialize');

  await mirror.resize(24, 8);
  const persistentState = '\x1b[2J\x1b[H\x1b[31;44mR\x1b[0m\x1b[3;5HSTATE';
  feed(persistentState.slice(0, 7));
  feed(persistentState.slice(7, 19));
  feed(persistentState.slice(19));
  for (let i = 0; i < 220; i += 1) {
    feed(`\x1b[8;20H${String.fromCharCode(65 + (i % 26))}`);
  }
  feed('\x1b[7;12H');

  const snapshot = await mirror.snapshot();
  assert.equal(serializeCalls, 1, 'serialize must run exactly once for the snapshot');
  const stats = mirror.getStats();
  assert.equal(stats.bytesParsed, stats.bytesReceived);
  assert.equal(stats.droppedBytes, 0);
  assert.equal(stats.maxInFlightWrites, 1);
  assert.ok(stats.earlyFlushes > 0, 'pending-byte limit must trigger an early flush');
  assert.ok(stats.writeCalls < stats.inputChunks / 2, 'debounce must materially reduce parser writes');

  const replay = new HeadlessTerminal({ cols: 24, rows: 8, scrollback: 20, allowProposedApi: true });
  await writeTerminal(replay, snapshot);
  const colored = cellAt(replay, 0, 0);
  assert.equal(colored?.getChars(), 'R');
  assert.equal(colored?.isFgPalette(), true);
  assert.equal(colored?.getFgColor(), 1);
  assert.equal(colored?.isBgPalette(), true);
  assert.equal(colored?.getBgColor(), 4);
  assert.equal(replay.buffer.active.getLine(replay.buffer.active.baseY + 2)?.translateToString(false, 4, 9), 'STATE');
  assert.equal(replay.buffer.active.cursorX, 11);
  assert.equal(replay.buffer.active.cursorY, 6);
  assert.ok(replay.buffer.active.length <= 8 + 12, 'serialized scrollback must remain bounded');

  const rawTranscript = Buffer.concat(transcript);
  const rawTail = rawTranscript.subarray(Math.max(0, rawTranscript.length - 256));
  const rawReplay = new HeadlessTerminal({ cols: 24, rows: 8, allowProposedApi: true });
  await writeTerminal(rawReplay, rawTail);
  assert.notEqual(cellAt(rawReplay, 0, 0)?.getChars(), 'R', 'controlled raw tail must start mid-state and fail reconstruction');

  replay.dispose();
  rawReplay.dispose();
  mirror.dispose();
  return stats;
}

async function failureAndDisposalContracts() {
  const diagnostics = [];
  const broken = createPtyScreenMirror({
    cols: 10,
    rows: 4,
    onDiagnostic: message => diagnostics.push(message),
    testHooks: {
      createTerminal: () => ({
        loadAddon(addon) { addon.activate?.(this); },
        write() { throw new Error('synthetic parser failure'); },
        resize() {},
        dispose() {},
      }),
      createSerializeAddon: () => ({ activate() {}, serialize: () => '', dispose() {} }),
    },
  });
  broken.feed('first');
  await assert.rejects(broken.snapshot(), /synthetic parser failure/);
  assert.equal(broken.feed('second'), false);
  assert.equal(broken.disabled, true);
  assert.equal(diagnostics.length, 1, 'one mirror failure must emit one bounded diagnostic');
  assert.ok(diagnostics[0].length <= 500);
  broken.dispose();
  broken.dispose();

  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const pending = createPtyScreenMirror({
    cols: 10,
    rows: 4,
    testHooks: { beforeSerialize: () => gate },
  });
  const waiter = pending.snapshot();
  pending.dispose();
  release();
  await assert.rejects(waiter, /disposed/);
  assert.equal(pending.getStats().pendingBytes, 0);
  pending.dispose();
}

function powershellFloodScript() {
  return [
    "$e=[char]27",
    "$payload=('x' * 1500)",
    "for($i=0;$i -lt 2300;$i++){[Console]::Out.Write(\"$e[HFRAME-$i $payload\");if(($i%10)-eq 0){[Console]::Out.Flush();Start-Sleep -Milliseconds 2}}",
    "[Console]::Out.Write(\"$e[2J$e[HBEFORE-CUTOFF\")",
    '[Console]::Out.Flush()',
    'Start-Sleep -Milliseconds 250',
    "[Console]::Out.Write(\"$e[2;1HPOST-A\")",
    '[Console]::Out.Flush()',
    'Start-Sleep -Milliseconds 40',
    "[Console]::Out.Write(\"$e[3;1HPOST-B\")",
    '[Console]::Out.Flush()',
    'Start-Sleep -Milliseconds 40',
    "[Console]::Out.Write(\"$e[4;1HPOST-END\")",
    '[Console]::Out.Flush()',
  ].join(';');
}

async function realPtyIntegration() {
  let releaseSerialize;
  const serializeGate = new Promise(resolve => { releaseSerialize = resolve; });
  const mirror = createPtyScreenMirror({
    cols: 80,
    rows: 24,
    scrollback: 20,
    debounceMs: 75,
    maxPendingBytes: 32 * 1024,
    testHooks: {
      beforeSerialize: () => serializeGate,
    },
  });

  const memoryBeforeWarmup = process.memoryUsage().heapUsed;
  const cpuBefore = process.cpuUsage();
  const wallStart = performance.now();
  const eventLoopDelay = monitorEventLoopDelay({ resolution: 10 });
  eventLoopDelay.enable();

  const shell = process.platform === 'win32' ? 'powershell.exe' : (process.env.SHELL || '/bin/bash');
  const args = process.platform === 'win32'
    ? ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', powershellFloodScript()]
    : ['-lc', "python3 - <<'PY'\nimport sys,time\ne='\\x1b'\np='x'*180\nfor i in range(2300): sys.stdout.write(f'{e}[HFRAME-{i} {p}')\nsys.stdout.write(f'{e}[2J{e}[HBEFORE-CUTOFF'); sys.stdout.flush(); time.sleep(.25)\nfor row,text in [(2,'POST-A'),(3,'POST-B'),(4,'POST-END')]: sys.stdout.write(f'{e}[{row};1H{text}'); sys.stdout.flush(); time.sleep(.04)\nPY"];
  const pty = nodePty.spawn(shell, args, {
    name: 'xterm-256color',
    cols: 80,
    rows: 24,
    cwd: process.cwd(),
    env: { ...process.env, TERM: 'xterm-256color' },
    useConpty: process.platform === 'win32',
  });

  let snapshotHandle = null;
  let capturePostCutoff = false;
  const postCutoffFrames = [];
  let markerTail = '';
  let totalPtyBytes = 0;
  const dataDisposable = pty.onData((data) => {
    const bytes = Buffer.from(data);
    totalPtyBytes += bytes.length;
    mirror.feed(bytes);
    markerTail = (markerTail + data).slice(-4096);
    if (!snapshotHandle && markerTail.includes('BEFORE-CUTOFF')) {
      snapshotHandle = mirror.beginSnapshot();
      capturePostCutoff = true;
      return;
    }
    if (capturePostCutoff) postCutoffFrames.push(data);
    if (markerTail.includes('POST-END')) releaseSerialize();
  });
  const exitPromise = new Promise(resolve => pty.onExit(resolve));
  await withTimeout(exitPromise, 20_000, 'real node-pty flood');
  releaseSerialize();
  assert.ok(snapshotHandle, 'real PTY must establish a mirror cutoff');
  const snapshot = await withTimeout(snapshotHandle.promise, 10_000, 'real PTY snapshot barrier');
  await mirror.flush();

  assert.ok(totalPtyBytes > 256 * 1024, `real PTY flood must exceed raw ring (${totalPtyBytes} bytes; tail=${JSON.stringify(markerTail)})`);
  const captured = postCutoffFrames.join('');
  const markerOrder = ['POST-A', 'POST-B', 'POST-END'].map(marker => captured.indexOf(marker));
  assert.ok(markerOrder.every(index => index >= 0));
  assert.ok(markerOrder[0] < markerOrder[1] && markerOrder[1] < markerOrder[2]);
  for (const marker of ['POST-A', 'POST-B', 'POST-END']) {
    assert.equal(captured.split(marker).length - 1, 1, `${marker} must be delivered exactly once`);
  }

  const snapshotReplay = new HeadlessTerminal({ cols: 80, rows: 24, scrollback: 20, allowProposedApi: true });
  await writeTerminal(snapshotReplay, snapshot);
  const snapshotText = Array.from({ length: snapshotReplay.rows }, (_, row) => (
    snapshotReplay.buffer.active.getLine(row)?.translateToString(true) || ''
  )).join('\n');
  assert.match(snapshotText, /BEFORE-CUTOFF/);
  assert.doesNotMatch(snapshotText, /POST-(?:A|B|END)/, 'post-cutoff output must not leak into the snapshot');
  for (const frame of postCutoffFrames) await writeTerminal(snapshotReplay, frame);

  const equalFlood = Buffer.from('\x1b[H' + 'plateau'.padEnd(96, '.'));
  for (let i = 0; i < 4000; i += 1) mirror.feed(equalFlood);
  await mirror.flush();
  const memoryAfterWarmup = process.memoryUsage().heapUsed;
  const repeatedMemory = [];
  for (let round = 0; round < 3; round += 1) {
    for (let i = 0; i < 4000; i += 1) mirror.feed(equalFlood);
    await mirror.flush();
    repeatedMemory.push(process.memoryUsage().heapUsed);
  }

  const stats = mirror.getStats();
  const cpu = process.cpuUsage(cpuBefore);
  const wallMs = performance.now() - wallStart;
  eventLoopDelay.disable();
  const eventLoopDelayMaxMs = Number(eventLoopDelay.max) / 1e6;
  assert.equal(stats.bytesParsed, stats.bytesReceived);
  assert.equal(stats.droppedBytes, 0);
  assert.equal(stats.maxInFlightWrites, 1);
  assert.ok(stats.earlyFlushes > 0);
  assert.ok(stats.writeCalls < stats.inputChunks / 4, `expected parser coalescing (${stats.writeCalls}/${stats.inputChunks})`);
  assert.ok(Math.max(...repeatedMemory) - memoryAfterWarmup < 32 * 1024 * 1024, 'repeated equal floods must reach a retained-memory plateau');

  dataDisposable.dispose();
  snapshotReplay.dispose();
  mirror.dispose();
  assert.equal(mirror.feed('after-dispose'), false);
  assert.equal(mirror.getStats().pendingBytes, 0);
  assert.equal(mirror.getStats().disposed, true);

  return {
    parserWriteCalls: stats.writeCalls,
    inputChunks: stats.inputChunks,
    totalBytesParsed: stats.bytesParsed,
    totalPtyBytes,
    cpuUserMicros: cpu.user,
    cpuSystemMicros: cpu.system,
    wallMs: Number(wallMs.toFixed(2)),
    eventLoopDelayMaxMs: Number(eventLoopDelayMaxMs.toFixed(2)),
    peakPendingBytes: stats.peakPendingBytes,
    maxPendingBytes: stats.maxPendingBytes,
    earlyFlushes: stats.earlyFlushes,
    maxParserWritesInFlight: stats.maxInFlightWrites,
    droppedBytes: stats.droppedBytes,
    memoryBeforeWarmup,
    memoryAfterWarmup,
    memoryAfterRepeatedEqualFloods: repeatedMemory,
  };
}

function integrationContracts() {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const agentRoutes = readFileSync(new URL('../src/routes/agent.js', import.meta.url), 'utf8');
  const wrapperStart = server.indexOf('function wrapPtyAsChild(ptyChild, opts = {})');
  const wrapperEnd = server.indexOf('let _agentPtyImpl = _getPtyModule();', wrapperStart);
  const wrapper = server.slice(wrapperStart, wrapperEnd);
  assert.match(wrapper, /appendScrollback\(buf\);\s+try \{ ptyScreenMirror\.feed\(buf\); \}/);
  assert.match(wrapper, /_ptyCaptureScrollbackDelta: captureScrollbackDelta/);
  assert.match(wrapper, /opts\.includeCapturedReport && _capturedCompletionReport/);
  assert.match(server, /'mirror-sent'/);
  assert.match(server, /'mirror-empty'/);
  assert.match(server, /mirror-failed-raw-fallback/);
  assert.match(server, /rawFallback\('raw-fallback'\)/);
  assert.match(agentRoutes, /await entry\._child\._ptyResize\(cols, rows\)/);
  assert.match(wrapper, /ptyChild\.onExit\(\(\{ exitCode, signal \}\) => \{\s+void captureAndDisposePtyFinalScreen\(\{[\s\S]*?disposeMirror: disposePtyScreenMirror/);
  const exitStart = wrapper.indexOf('ptyChild.onExit(({ exitCode, signal }) => {');
  const captureStart = wrapper.indexOf('captureAndDisposePtyFinalScreen({', exitStart);
  assert.equal(wrapper.slice(exitStart, captureStart).includes('disposePtyScreenMirror();'), false, 'final mirror capture must begin before disposal');
  const serverDeleteSites = [...server.matchAll(/activeCodeProcesses\.delete\([^)]*\)/g)];
  assert.equal(serverDeleteSites.length, 5);
  for (const site of serverDeleteSites) {
    assert.match(server.slice(Math.max(0, site.index - 180), site.index), /disposeAgentPtyScreenMirror\(/);
  }
  const routeDeleteSites = [...agentRoutes.matchAll(/activeCodeProcesses\.delete\([^)]*\)/g)];
  assert.equal(routeDeleteSites.length, 2);
  for (const site of routeDeleteSites) {
    assert.match(agentRoutes.slice(Math.max(0, site.index - 180), site.index), /disposeAgentPtyScreenMirror\(/);
  }
  for (const runner of ['codex', 'claude', 'antigravity']) {
    assert.match(server, new RegExp(`spawnAgentPtyAsChild\\(\\{[\\s\\S]{0,1800}?agentLabel: '${runner}'`));
  }
}

function reportLatchContract() {
  const latch = createPtyCompletionReportStreamLatch();
  const report = '<completion_report>\nSTATUS: Partial\nSUMMARY: mirror verified\nFILES: src/server.js\nCOMMIT: abcdef1\nNOTES: none\nTOKENS: unknown\n</completion_report>';
  let rawRing = Buffer.alloc(0);
  const append = (data) => {
    const bytes = Buffer.from(data);
    rawRing = Buffer.concat([rawRing, bytes]);
    if (rawRing.length > 256 * 1024) rawRing = rawRing.subarray(rawRing.length - 256 * 1024);
    latch.push(data);
  };
  append(report);
  const redrawFlood = Array.from({ length: 4000 }, (_, i) => `\x1b[Hredraw-${i}-${'x'.repeat(80)}`).join('');
  append(redrawFlood);
  const captured = latch.getLatched()?.rawReport || '';
  const getScrollback = ({ includeCapturedReport = false } = {}) => (
    includeCapturedReport && captured ? `${captured}\n\n${rawRing.toString()}` : rawRing.toString()
  );
  assert.doesNotMatch(rawRing.toString(), /mirror verified/);
  assert.match(getScrollback({ includeCapturedReport: true }), /mirror verified/);
}

const deterministic = await deterministicCorpus();
await failureAndDisposalContracts();
const realPty = await realPtyIntegration();
integrationContracts();
reportLatchContract();

console.log(`SCREEN_MIRROR_METRICS ${JSON.stringify({ deterministic, realPty })}`);
console.log('SCREEN_MIRROR_VERIFY PASS');
// Electron's node-pty binding may retain a native libuv handle briefly after
// onExit even though its process and JS listeners are gone. All mirror-owned
// timers/listeners were asserted disposed above; end this verification runner
// deterministically instead of waiting on Electron's native handle finalizer.
process.exit(0);
