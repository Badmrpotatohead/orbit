import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import xtermHeadless from '@xterm/headless';

import { createPromptLogWriter } from '../src/prompt-log.js';
import {
  inferPtyGeometryFromCapture,
  readPtyGeometryEvents,
} from '../src/pty-capture-geometry.js';
import { replayFinishedPtyCapture, replayPtyCapture } from '../src/pty-capture-replay.js';

const { Terminal: HeadlessTerminal } = xtermHeadless;
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const agentRoute = readFileSync(new URL('../src/routes/agent.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');

function sourceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return source.slice(start, end);
}

const writeTerminal = (term, data) => new Promise((resolve) => term.write(data, resolve));
function terminalText(term) {
  const lines = [];
  for (let index = 0; index < term.buffer.active.length; index += 1) {
    lines.push(term.buffer.active.getLine(index)?.translateToString(true) || '');
  }
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join('\n');
}

function paint118x31() {
  return [
    '\x1b[?1049h\x1b[2J\x1b[H',
    '\x1b[1;1HPush run branch to origin/main',
    '\x1b[1;110HEDGE',
    '\x1b[31;1Hbottom-left',
    '\x1b[31;118HX',
  ].join('');
}

test('#7514 replaying a 118x31 capture into a 95x40 panel matches the 118x31 reference', async () => {
  const capture = Buffer.from(paint118x31(), 'utf8');
  const sizes = [{ offset: 0, cols: 118, rows: 31 }];
  const replayed = await replayPtyCapture({ bytes: capture, sizes });

  const reference = new HeadlessTerminal({ cols: 118, rows: 31, scrollback: 200, allowProposedApi: true });
  const wrong = new HeadlessTerminal({ cols: 95, rows: 40, scrollback: 200, allowProposedApi: true });
  try {
    await writeTerminal(reference, capture);
    await writeTerminal(wrong, capture);
    const expected = terminalText(reference);
    const wrapped = terminalText(wrong);
    assert.equal(replayed.cols, 118);
    assert.equal(replayed.rows, 31);
    assert.equal(replayed.text, expected);
    assert.notEqual(wrapped, expected, 'panel-fitted 95x40 must not be treated as the reference');
    assert.match(replayed.text, /Push run branch to origin\/main/);
    assert.match(replayed.text.split('\n')[0], /Push run branch to origin\/main/);
    assert.match(replayed.text.split('\n')[0], /EDGE/);
    assert.equal(replayed.text.split('\n').at(-1).trim().endsWith('X'), true);
  } finally {
    reference.dispose();
    wrong.dispose();
  }
});

test('#7514 a capture larger than the old 500 KB cap still shows the alternate-screen final frame', async () => {
  const unique = 'ALT-SCREEN-FINAL-FRAME';
  const prefix = Buffer.from('\x1b[?1049h\x1b[2J\x1b[H', 'utf8');
  const junk = Buffer.alloc(520 * 1024, 0x20);
  for (let index = 0; index < junk.length; index += 9000) junk[index] = 0x0a;
  const suffix = Buffer.from(`\x1b[12;1H${unique}`, 'utf8');
  const capture = Buffer.concat([prefix, junk, suffix]);
  assert.ok(capture.length > 500 * 1024);
  const replayed = await replayPtyCapture({
    bytes: capture,
    sizes: [{ offset: 0, cols: 80, rows: 24 }],
  });
  assert.match(replayed.text, new RegExp(unique));
  assert.equal(replayed.text.includes(unique), true);
});

test('#7514 a mid-run resize from 100 cols to 118 cols is applied at its offset', async () => {
  const first = Buffer.from('\x1b[?1049h\x1b[2J\x1b[H\x1b[1;100H@', 'utf8');
  const second = Buffer.from('\x1b[1;118H#', 'utf8');
  const capture = Buffer.concat([first, second]);
  const replayed = await replayPtyCapture({
    bytes: capture,
    sizes: [
      { offset: 0, cols: 100, rows: 24 },
      { offset: first.length, cols: 118, rows: 24 },
    ],
  });
  const lines = replayed.text.split('\n');
  assert.equal(replayed.cols, 118);
  assert.match(lines[0], /#/);
  assert.equal(lines[0].indexOf('#'), 117);
});

test('#7514 line-oriented captures render byte-for-byte with the current same-size output', async () => {
  const capture = Buffer.from([
    'Working on task\r\n',
    '- Push run branch to origin/main\r\n',
    'Done.\r\n',
  ].join(''), 'utf8');
  const current = new HeadlessTerminal({ cols: 80, rows: 24, scrollback: 200, allowProposedApi: true });
  try {
    await writeTerminal(current, capture);
    const expected = terminalText(current);
    const replayed = await replayPtyCapture({
      bytes: capture,
      sizes: [{ offset: 0, cols: 80, rows: 24 }],
    });
    assert.equal(replayed.text, expected);
  } finally {
    current.dispose();
  }
});

test('#7514 prompt-log records spawn and resize geometry beside the raw capture', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-7514-geo-'));
  try {
    const writer = createPromptLogWriter({ promptNumber: '7514', queueId: 'orbit--q12130', logsRoot: dir });
    writer.appendPtyGeometry({ cols: 100, rows: 24, offset: 0 });
    writer.appendRawPty(Buffer.from('\x1b[?1049hhello', 'utf8'));
    writer.appendPtyGeometry({ cols: 118, rows: 31 });
    writer.appendRawPty(Buffer.from('\x1b[1;118HX', 'utf8'));
    await writer.close();
    const raw = readFileSync(writer.rawPtyPath);
    const events = readPtyGeometryEvents(writer.rawPtyPath);
    assert.deepEqual(events, [
      { offset: 0, cols: 100, rows: 24 },
      { offset: Buffer.from('\x1b[?1049hhello', 'utf8').length, cols: 118, rows: 31 },
    ]);
    assert.deepEqual(raw, Buffer.concat([
      Buffer.from('\x1b[?1049hhello', 'utf8'),
      Buffer.from('\x1b[1;118HX', 'utf8'),
    ]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#7514 captures without geometry infer the largest CUP in the final alt-screen frame', () => {
  const stray = '\x1b[?2026h\x1b[1;441Hnope\x1b[?2026l';
  const last = '\x1b[?2026h\x1b[31;118Hok\x1b[?2026l';
  const capture = Buffer.from(`\x1b[?1049h\x1b[2J${stray}${last}`, 'utf8');
  const inferred = inferPtyGeometryFromCapture(capture);
  assert.equal(inferred.cols, 118);
  assert.equal(inferred.rows, 31);
});

test('#7514 inferred geometry without sync frames still clamps CUP to 400x120', () => {
  const capture = Buffer.from('\x1b[?1049h\x1b[2J\x1b[1;441Hnope\x1b[31;118Hok', 'utf8');
  const inferred = inferPtyGeometryFromCapture(capture);
  assert.equal(inferred.cols, 400);
  assert.equal(inferred.rows, 31);
});

test('#7514 finished PTY stream uses server-side replay and the client no longer trims on LF', () => {
  assert.match(agentRoute, /replayFinishedPtyCapture/);
  assert.match(agentRoute, /type: 'cli-finished-screen'/);
  assert.match(agentRoute, /mode: 'cli-finished-screen'/);
  assert.match(agentRoute, /finishedPtyReplay/);
  assert.doesNotMatch(dashboard, /_PD_CLI_RAW_REPLAY_CAP/);
  const retain = sourceBetween(dashboard, 'function _pdCliRetainRaw', 'function _pdCliReplayRetainedRaw');
  assert.doesNotMatch(retain, /indexOf\('\\n'/);
  assert.match(dashboard, /function _pdCliApplyFinishedScreen/);
  assert.match(dashboard, /function _pdCliAllowPanelFit/);
  const fit = sourceBetween(dashboard, 'function _pdCliFitAndResizeWhenReady', 'function _pdCliTeardownPtyWs');
  assert.match(fit, /_pdCliAllowPanelFit/);
  const init = sourceBetween(dashboard, 'if (evt.type === \'init\')', 'if (evt.type === \'error\')');
  assert.match(init, /cli-finished-screen/);
  // #7618 — the recorded-screen lock is taken where a screen is APPLIED
  // (_pdCliApplyFinishedScreen), never on the announcement. An init-only lock
  // leaves the pane geometry-locked with entry._finishedScreen still null, and a
  // live PTY attached to that pane then never sends the resize that would reach
  // the agent. Removal of that line is the #7618 fix; keep it removed.
  assert.doesNotMatch(init, /_finishedGeometryLocked = true/);
  const applied = sourceBetween(dashboard, 'function _pdCliApplyFinishedScreen', 'function _pdCliSetPtyRestoreStatus');
  assert.match(applied, /_finishedGeometryLocked = true/);
  assert.match(applied, /_pdCliSyncPinnedGeometryPresentation/);
  assert.match(css, /\.pd-cli-terminal\.is-recorded-geometry/);
  assert.match(dashboard, /size inferred from the recording/);
});

test('#7514 headless replay of the q12112 capture copy keeps Grok step lines on single rows', async (t) => {
  const source = join(homedir(), '.orbit', 'logs', 'prompts', 'prompts', '859-imagestudio--q12112.log.pty.raw');
  let capture;
  try {
    capture = readFileSync(source);
  } catch {
    t.skip('q12112 capture is not present on this machine');
    return;
  }
  const destDir = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(destDir, { recursive: true });
  const dest = join(destDir, '859-imagestudio--q12112.log.pty.raw');
  copyFileSync(source, dest);
  assert.equal(readFileSync(dest).length, capture.length, 'the copy must not rewrite the original capture');
  const replayed = await replayFinishedPtyCapture(dest);
  const reportPath = join(destDir, 'q12112-finished-replay.txt');
  writeFileSync(reportPath, [
    `cols=${replayed.cols} rows=${replayed.rows} inferred=${replayed.inferred} source=${replayed.geometrySource}`,
    replayed.text,
  ].join('\n'), 'utf8');
  assert.equal(replayed.inferred, true);
  assert.ok(replayed.cols >= 80 && replayed.cols <= 400, `inferred cols=${replayed.cols}`);
  assert.ok(replayed.rows >= 20 && replayed.rows <= 120, `inferred rows=${replayed.rows}`);
  const lines = replayed.text.split('\n');
  const shipped = lines.find((line) => line.includes('STATUS: Shipped'));
  const waiting = lines.find((line) => line.includes('Waiting for response'));
  const step = lines.find((line) => line.includes('Push run branch to origin/main'));
  assert.ok(shipped || step, 'final screen must keep a Grok completion or step line on one row');
  if (shipped) {
    assert.match(shipped, /STATUS: Shipped/);
    assert.equal(shipped.includes('\n'), false);
  }
  if (waiting) assert.equal(waiting.includes('\n'), false);
  if (step) assert.match(step, /Push run branch to origin\/main/);
});
