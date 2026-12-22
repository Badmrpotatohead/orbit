import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recoverStructuredReport } from '../src/completion-report-ingestion.js';
import { createPromptLogWriter } from '../src/prompt-log.js';
import { waitForPtyCaptureComplete } from '../src/routes/agent.js';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const agentRoute = readFileSync(new URL('../src/routes/agent.js', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = dashboard.indexOf(startMarker);
  const end = dashboard.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return dashboard.slice(start, end);
}

test('report recovery leaves a completed session transcript byte-for-byte available for replay', async () => {
  const transcript = [
    'Orbit CLI transcript head\n',
    'agent working output\n',
    '<completion_report>\n',
    'STATUS: Shipped\n',
    'SUMMARY: Preserve the complete CLI feed.\n',
    'FILES: src/dashboard.html\n',
    'COMMIT: abc1234\n',
    'NOTES: none\n',
    'TOKENS: unknown\n',
    '</completion_report>\n',
    'Worked for 2m 3s\n',
  ].join('');
  const replayBytes = Buffer.from(transcript, 'utf8');

  const report = await recoverStructuredReport({ logTailText: transcript });

  assert.equal(report?.status, 'Shipped');
  assert.deepEqual(Buffer.from(transcript, 'utf8'), replayBytes,
    'report recovery is an independent read and must not consume transcript bytes');
});

test('completed CLI paths replay the durable log without activating a bounded final-screen snapshot', () => {
  const completedReplay = sourceBetween(
    'function _pdCliTryReplaySessionLog(winId, slug, entry, tabState)',
    'function _pdCliPlaySessionRecording(domId)',
  );
  const playRecording = sourceBetween(
    'function _pdCliPlaySessionRecording(domId)',
    '// Process inventory is advisory.',
  );
  const connect = sourceBetween(
    'function connectPdCliStream(winId, slug, entry)',
    '// ── CLI Session Sub-Tab Bar',
  );

  assert.doesNotMatch(completedReplay, /_pdCliLoadFinalScreen/);
  assert.doesNotMatch(completedReplay, /_pdCliOpenLogStream\(winId, slug, entry, \{/,
    'discovering a completed session must only offer its recording');
  assert.match(completedReplay, /_recordingAvailable/);
  assert.match(playRecording, /_pdCliOpenLogStream\(winId, slug, entry, \{/,
    'only the explicit play control opens the durable recording stream');
  assert.match(playRecording, /settleReplay: true/,
    'a played recording stages the full SSE history before it paints');
  assert.doesNotMatch(connect, /_pdCliLoadFinalScreen/);
  assert.match(connect, /!isRunning && proc\.sessionId[\s\S]*?_pdCliOpenLogStream/);
  assert.doesNotMatch(dashboard, /function _pdCliLoadFinalScreen/,
    'no completed-session route may activate a terminal viewport snapshot over durable replay');
});

test('raw PTY capture is byte-for-byte durable and selected before the annotated log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-5456-'));
  const raw = Buffer.from('\x1b[2J\x1b[Hagent output\r\n<completion_report>\r\nSTATUS: Shipped\r\n', 'utf8');
  try {
    const writer = createPromptLogWriter({ promptNumber: '5456', queueId: 'orbit--q9602', logsRoot: dir });
    writer.append('stdout', raw);
    writer.appendRawPty(raw);
    await writer.close();

    assert.deepEqual(readFileSync(writer.rawPtyPath), raw,
      'completed replay capture must retain the raw PTY bytes, including ANSI');
    assert.match(readFileSync(writer.path, 'utf8'), /\[stdout\]/,
      'the human-readable durable log remains separately annotated');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const stream = agentRoute;
  assert.match(stream, /rawPtyCapturePath/);
  assert.match(stream, /hasRawPtyCapture/);
  assert.match(stream, /statSync\(rawPtyCapturePath\)\.size > 0/);
  assert.match(stream, /type: 'cli-raw'/);
  assert.match(stream, /'pty-passthrough'/);
  assert.match(stream, /isAnnotatedPtyFallback/);
  assert.match(stream, /annotated-pty-fallback/);
  assert.match(stream, /replace\(\/\^\\\[\\d\{2\}:\\d\{2\}:\\d\{2\}/,
    'annotated fallback must strip durable-log timestamps before writing to xterm');
});

test('final PTY scrollback snapshot extends replay through the completion report and worked-for closer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-5458-'));
  const report = [
    '<completion_report>',
    'STATUS: Shipped',
    'SUMMARY: Final frames are durable.',
    'FILES: src/server.js',
    'COMMIT: abc1234',
    'NOTES: none',
    '</completion_report>',
  ].join('\r\n');
  const capturedBeforeExit = Buffer.from(`agent head\r\nWorking (7m 20s * esc to interrupt)\r\n${report}\r\nWorked for 7m 31s\r\n`, 'utf8');
  const alreadyWritten = Buffer.from(`agent head\r\nWorking (7m 20s * esc to interrupt)\r\n${report}\r\n`, 'utf8');
  try {
    const writer = createPromptLogWriter({ promptNumber: '5458', queueId: 'orbit--q9606', logsRoot: dir });
    writer.appendRawPty(alreadyWritten);
    await writer.appendRawPtySnapshot({
      complete: Buffer.concat([Buffer.from(report, 'utf8'), Buffer.from('\r\n'), capturedBeforeExit]),
      raw: Buffer.from(`Working (7m 20s * esc to interrupt)\r\n${report}\r\nWorked for 7m 31s\r\n`, 'utf8'),
    });
    await writer.close();

    const replay = readFileSync(writer.rawPtyPath);
    assert.ok(replay.subarray(0, alreadyWritten.length).equals(alreadyWritten),
      'the final snapshot must preserve the replay head');
    assert.match(replay.toString('utf8'), /<completion_report>[\s\S]*<\/completion_report>/,
      'replay must contain the same completion report recovered from scrollback');
    assert.match(replay.toString('utf8'), /Worked for 7m 31s\r?\n$/,
      'replay must extend through the post-report worked-for closer');

    const missingReportWriter = createPromptLogWriter({ promptNumber: '5458b', queueId: 'orbit--q9606b', logsRoot: dir });
    missingReportWriter.appendRawPty(Buffer.from('agent head\r\nWorking\r\n', 'utf8'));
    await missingReportWriter.appendRawPtySnapshot({
      complete: Buffer.from(`${report}\r\nWorked for 7m 31s\r\n`, 'utf8'),
      raw: Buffer.from(`Working\r\n${report}\r\nWorked for 7m 31s\r\n`, 'utf8'),
    });
    await missingReportWriter.close();
    assert.match(readFileSync(missingReportWriter.rawPtyPath, 'utf8'), /<completion_report>/,
      'served replay must contain the marker whenever report recovery scrollback does');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.match(server, /appendRawPtySnapshot/);
  assert.match(server, /child\._ptyScrollback\(\{ includeCapturedReport: true \}\)/,
    'final replay synchronization must use the complete report-recovery scrollback');
  assert.match(server, /child\._ptyScrollback\(\)/,
    'final replay synchronization must also merge the unprefixed PTY tail');
});

test('completed recordings are staged, painted once, and never alter live-tail admission', () => {
  const openStream = sourceBetween(
    'function _pdCliOpenLogStream(winId, slug, entry, options = {})',
    'function _pdCliReadLastSessionId(cKey)',
  );
  const settledRenderer = sourceBetween(
    'function _pdCliRenderSettledReplay(entry, slug, replayEvents)',
    'function _pdCliOpenLogStream(winId, slug, entry, options = {})',
  );
  const write = sourceBetween(
    'function _pdCliWrite(entry, data, options = {})',
    '/** Pin-aware writeln:',
  );
  const connect = sourceBetween(
    'function connectPdCliStream(winId, slug, entry)',
    '// ── CLI Session Sub-Tab Bar',
  );

  assert.match(openStream, /const settledReplayEvents = \[\]/);
  assert.match(openStream, /settledReplayEvents\.push\(\{ evt, rawData: e\.data \}\)/);
  assert.match(openStream, /_pdCliRenderSettledReplay\(entry, slug, settledReplayEvents\)/);
  assert.match(settledRenderer, /renderPdCliEventNow\(entry, slug, replayEvent\.evt, replayEvent\.rawData\)/,
    'the staged recording bypasses the animated replay queue');
  assert.match(write, /entry\._settledReplayPainting/);
  assert.match(write, /entry\.term\.write\(data/);
  assert.match(connect, /_pdCliTryTailKnownSessionLog\(winId, slug, entry, tabState\)/,
    'the non-terminal durable tail remains automatic');
  assert.ok(connect.indexOf('_pdCliTryReplaySessionLog(winId, slug, entry, tabState)')
    < connect.indexOf('_pdCliOpenLogStream(winId, slug, entry, {'),
  'the completed-session offer happens before any completed log stream can open');
});

test('completed replay waits for a slow final PTY flush marker before reading capture', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-5488-'));
  try {
    const writer = createPromptLogWriter({ promptNumber: '5488', queueId: 'orbit--q9644', logsRoot: dir });
    writer.appendRawPty(Buffer.from('Working (23m 50s)\r\n', 'utf8'));

    const wait = waitForPtyCaptureComplete(writer.rawPtyPath, { timeoutMs: 500, pollMs: 5 });
    setTimeout(async () => {
      await writer.appendRawPtySnapshot({ raw: Buffer.from('<completion_report>\r\nSTATUS: Shipped\r\n</completion_report>\r\nWorked for 24m\r\n', 'utf8') });
      await writer.markRawPtyCaptureComplete();
    }, 30);

    assert.equal(await wait, true, 'replay must hold until the final capture marker is durable');
    const replay = readFileSync(writer.rawPtyPath, 'utf8');
    assert.match(replay, /<completion_report>[\s\S]*Worked for 24m/,
      'the first completed replay read includes slow-flushed final frames');
    await writer.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.match(agentRoute, /waitForPtyCaptureComplete/);
  assert.match(agentRoute, /capture-incomplete/,
    'a bounded wait must visibly disclose a genuinely incomplete capture');
  assert.match(server, /await flushReplay\(e\);/,
    'parked evidence detection must flush the capture before requesting process-exit handoff');
  assert.match(server, /markRawPtyCaptureComplete/);
});
