import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, utimesSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createPromptLogWriter,
  cleanupOldPromptLogs,
  readPromptLogByNumber,
  resolveNewestPromptLogPath,
  resolveNewestPromptReplayArtifact,
  buildPromptLogAvailabilityIndex,
  coalescePromptLogLines,
  PROMPT_LOG_CLEAN_RECORD_HIGH_WATER,
  PROMPT_LOG_CLEAN_BUFFER_HIGH_WATER_BYTES,
} from './prompt-log.js';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'orbit-prompt-log-'));
}

function writeLog(promptDir, name, content, mtimeMs) {
  const filePath = join(promptDir, name);
  writeFileSync(filePath, content, 'utf8');
  const stamp = new Date(mtimeMs);
  utimesSync(filePath, stamp, stamp);
  return filePath;
}

test('createPromptLogWriter writes timestamped stdout/stderr lines', async () => {
  const dir = makeTempDir();
  const writer = createPromptLogWriter({ promptNumber: '1322', queueId: 'orbit--q7', logsRoot: dir });

  writer.append('stdout', 'hello\nworld');
  writer.append('stderr', 'warn\n');
  await writer.close();

  const content = readFileSync(writer.path, 'utf8');
  assert.match(content, /^\[\d{2}:\d{2}:\d{2}\] \[stdout\] hello$/m);
  assert.match(content, /^\[\d{2}:\d{2}:\d{2}\] \[stdout\] world$/m);
  assert.match(content, /^\[\d{2}:\d{2}:\d{2}\] \[stderr\] warn$/m);

  rmSync(dir, { recursive: true, force: true });
});

test('createPromptLogWriter strips orphaned CSI and status-bar noise from clean log only', async () => {
  const dir = makeTempDir();
  const writer = createPromptLogWriter({ promptNumber: '4146', queueId: 'orbit--q7453', logsRoot: dir });

  writer.append('stdout', '\x1b[?25h[?25l• Ran Select-String -Path src/server.js\n');
  writer.append('stdout', 'gpt-5.5 medium · C:\\Sivants Projects\\BLC\n');
  writer.append('stdout', '[0 q• Running node --check src/server.js\n');
  await writer.close();

  const raw = readFileSync(writer.path, 'utf8');
  assert.match(raw, /\[\?25l/);
  assert.match(raw, /gpt-5\.5 medium · C:\\Sivants Projects\\BLC/);
  assert.match(raw, /• Ran Select-String -Path src\/server\.js/);

  const clean = readFileSync(writer.cleanPath, 'utf8');
  assert.doesNotMatch(clean, /\[\?25[hl]/);
  assert.doesNotMatch(clean, /\[0 q/);
  assert.doesNotMatch(clean, /gpt-5\.5 medium · C:\\Sivants Projects\\BLC/);
  assert.match(clean, /• Ran Select-String -Path src\/server\.js/);
  assert.match(clean, /• Running node --check src\/server\.js/);

  rmSync(dir, { recursive: true, force: true });
});

test('createPromptLogWriter clean log preserves ordinary bracketed text', async () => {
  const dir = makeTempDir();
  const writer = createPromptLogWriter({ promptNumber: '4146b', queueId: 'orbit--q7453', logsRoot: dir });

  writer.append('stdout', '[Orbit] Prompt #4146 — readable line\n');
  await writer.close();

  const clean = readFileSync(writer.cleanPath, 'utf8');
  assert.match(clean, /\[Orbit\] Prompt #4146/);

  rmSync(dir, { recursive: true, force: true });
});

test('createPromptLogWriter clean log preserves raw stream labels if replayed', async () => {
  const dir = makeTempDir();
  const writer = createPromptLogWriter({ promptNumber: '4146c', queueId: 'orbit--q7453', logsRoot: dir });

  writer.append('stdout', '[12:00:00] [stdout] • Ran Select-String\n');
  await writer.close();

  const clean = readFileSync(writer.cleanPath, 'utf8');
  assert.match(clean, /\[stdout\] • Ran Select-String/);

  rmSync(dir, { recursive: true, force: true });
});

test('coalesces PTY repaint fixtures while preserving completion reports, errors, and the raw tail', () => {
  const records = [];
  for (let i = 0; i < 6_000; i += 1) {
    records.push({ line: `Working (${i}s)`, repaint: true, at: 1_000 + i });
  }
  records.push({ line: '<completion_report>', at: 8_000 });
  records.push({ line: 'STATUS: Shipped', at: 8_001 });
  records.push({ line: '</completion_report>', at: 8_002 });
  records.push({ line: 'ERROR: retained exactly', at: 8_003 });
  const inputBytes = Buffer.byteLength(records.map(record => record.line).join('\n'));
  const output = coalescePromptLogLines(records).join('\n');

  assert.match(output, /<completion_report>\nSTATUS: Shipped\n<\/completion_report>/);
  assert.match(output, /ERROR: retained exactly/);
  assert.match(output, /repeated x/);
  assert.ok(Buffer.byteLength(output) < inputBytes * 0.05, 'spinner-heavy output should be below 5% of input');
});

test('prompt log writer keeps 100,000 PTY repaint cycles within a hard memory ceiling', async () => {
  const dir = makeTempDir();
  const writer = createPromptLogWriter({ promptNumber: '6296', queueId: 'orbit--q-memory', logsRoot: dir });
  const payload = 'x'.repeat(96);

  for (let i = 0; i < 100_000; i += 1) {
    writer.append('stdout', `Working repaint ${i} ${payload}\rsettled repaint ${i} ${payload}\n`);
  }

  const liveStats = writer.cleanBufferStats;
  assert.ok(liveStats.records <= PROMPT_LOG_CLEAN_RECORD_HIGH_WATER);
  assert.ok(liveStats.bytes <= PROMPT_LOG_CLEAN_BUFFER_HIGH_WATER_BYTES);
  assert.ok(liveStats.omitted > 100_000, 'the bounded buffer should discard intermediate repaint frames');

  await writer.close();

  assert.equal(writer.cleanBufferStats.records, 0, 'closed writers must release retained records');
  assert.equal(writer.cleanBufferStats.bytes, 0, 'closed writers must release retained line bytes');
  const clean = readFileSync(writer.cleanPath, 'utf8');
  assert.match(clean, /Working repaint 0/);
  assert.match(clean, /settled repaint 99999/);
  assert.match(clean, /intermediate clean-log records omitted from memory/);
  assert.ok(Buffer.byteLength(clean) < PROMPT_LOG_CLEAN_BUFFER_HIGH_WATER_BYTES);

  rmSync(dir, { recursive: true, force: true });
});

test('prompt log writer enforces the byte ceiling for large full-screen frames', async () => {
  const dir = makeTempDir();
  const writer = createPromptLogWriter({ promptNumber: '6296b', queueId: 'orbit--q-memory-bytes', logsRoot: dir });
  const fullScreenFrame = 'screen'.repeat(3_500);

  for (let i = 0; i < 260; i += 1) {
    writer.append('stdout', `frame ${i} ${fullScreenFrame}\n`);
  }

  const liveStats = writer.cleanBufferStats;
  assert.ok(liveStats.bytes <= PROMPT_LOG_CLEAN_BUFFER_HIGH_WATER_BYTES);
  assert.ok(liveStats.omitted > 0, 'large frames should trigger byte-based compaction before the record limit');

  await writer.close();
  assert.equal(writer.cleanBufferStats.bytes, 0);
  const clean = readFileSync(writer.cleanPath, 'utf8');
  assert.match(clean, /frame 0/);
  assert.match(clean, /frame 259/);
  assert.match(clean, /intermediate clean-log records omitted from memory/);

  rmSync(dir, { recursive: true, force: true });
});

test('cleanupOldPromptLogs keeps the newest files only', async () => {
  const dir = makeTempDir();
  const promptDir = join(dir, 'prompts');
  mkdirSync(promptDir, { recursive: true });
  const files = [
    ['1-a.log', 'oldest'],
    ['2-b.log', 'older'],
    ['3-c.log', 'newer'],
    ['4-d.log', 'newest'],
  ];
  const base = Date.now() - 10_000;
  for (const [index, [name, content]] of files.entries()) {
    const filePath = join(promptDir, name);
    writeFileSync(filePath, content, 'utf8');
    const stamp = new Date(base + index * 1000);
    utimesSync(filePath, stamp, stamp);
  }

  const result = await cleanupOldPromptLogs(2, { logsRoot: dir });
  assert.equal(result.kept, 2);
  assert.equal(result.deleted, 2);

  const remaining = readdirSync(promptDir).filter((name) => name.endsWith('.log')).sort();
  assert.deepEqual(remaining, ['3-c.log', '4-d.log']);

  rmSync(dir, { recursive: true, force: true });
});

test('cleanupOldPromptLogs preserves the 5 MiB boundary by compacting, not deleting, an oversized log', async () => {
  const dir = makeTempDir();
  const promptDir = join(dir, 'prompts');
  mkdirSync(promptDir, { recursive: true });
  const maxFileBytes = 5 * 1024 * 1024;
  const underPath = join(promptDir, '7010-orbit--q7010.log');
  const overPath = join(promptDir, '7011-orbit--q7011.log');
  writeFileSync(underPath, Buffer.alloc(maxFileBytes - 1, 0x61));
  writeFileSync(overPath, Buffer.concat([
    Buffer.from('BEGIN-OVERSIZED\n'),
    Buffer.alloc(maxFileBytes, 0x6d),
    Buffer.from('\nEND-OVERSIZED'),
  ]));

  const result = await cleanupOldPromptLogs(10, {
    logsRoot: dir,
    maxFileBytes,
    maxBytesPerProject: maxFileBytes * 3,
    maxTotalBytes: maxFileBytes * 3,
  });

  assert.equal(result.deleted, 0);
  assert.equal(result.truncated, 1);
  assert.equal(readFileSync(underPath).byteLength, maxFileBytes - 1);
  const oversized = readFileSync(overPath);
  assert.ok(oversized.byteLength <= maxFileBytes, 'the retained artifact stays within the file cap');
  assert.match(oversized.toString('utf8'), /bytes omitted from the middle/);
  assert.match(oversized.toString('utf8'), /BEGIN-OVERSIZED/);
  assert.match(oversized.toString('utf8'), /END-OVERSIZED/);

  rmSync(dir, { recursive: true, force: true });
});

test('cleanupOldPromptLogs applies count and byte retention per project', async () => {
  const dir = makeTempDir();
  const promptDir = join(dir, 'prompts');
  mkdirSync(promptDir, { recursive: true });
  const base = Date.now() - 1_000_000;

  for (let i = 1; i <= 200; i++) {
    writeLog(promptDir, `${i}-orbit--q${i}.log`, 'o'.repeat(1000), base + 100_000 + i * 1000);
  }
  for (let i = 1; i <= 5; i++) {
    writeLog(promptDir, `${300 + i}-imagestudio--q${300 + i}.log`, 'i'.repeat(100), base + i * 1000);
  }

  const result = await cleanupOldPromptLogs(40, {
    logsRoot: dir,
    maxBytesPerProject: 45_000,
    maxTotalBytes: 1_000_000,
  });

  const remaining = readdirSync(promptDir).filter((name) => name.endsWith('.log')).sort();
  const orbitLogs = remaining.filter((name) => name.includes('-orbit--q'));
  const imageStudioLogs = remaining.filter((name) => name.includes('-imagestudio--q'));

  assert.equal(imageStudioLogs.length, 5);
  assert.deepEqual(imageStudioLogs, [
    '301-imagestudio--q301.log',
    '302-imagestudio--q302.log',
    '303-imagestudio--q303.log',
    '304-imagestudio--q304.log',
    '305-imagestudio--q305.log',
  ]);
  assert.ok(orbitLogs.length <= 40);
  assert.ok(orbitLogs.length * 1000 <= 45_000);
  assert.equal(result.total, 205);

  rmSync(dir, { recursive: true, force: true });
});

test('cleanupOldPromptLogs trims an over-budget project without touching another project', async () => {
  const dir = makeTempDir();
  const promptDir = join(dir, 'prompts');
  mkdirSync(promptDir, { recursive: true });
  const base = Date.now() - 100_000;

  for (let i = 1; i <= 5; i++) {
    writeLog(promptDir, `${i}-orbit--q${i}.log`, 'o'.repeat(120), base + i * 1000);
  }
  for (let i = 1; i <= 3; i++) {
    writeLog(promptDir, `${100 + i}-imagestudio--q${100 + i}.log`, 'i'.repeat(10), base - 10_000 + i * 1000);
  }

  await cleanupOldPromptLogs(10, {
    logsRoot: dir,
    maxBytesPerProject: 360,
    maxTotalBytes: 1_000_000,
  });

  const remaining = readdirSync(promptDir).filter((name) => name.endsWith('.log')).sort();
  assert.equal(remaining.filter((name) => name.includes('-orbit--q')).length, 3);
  assert.equal(remaining.filter((name) => name.includes('-imagestudio--q')).length, 3);

  rmSync(dir, { recursive: true, force: true });
});

test('cleanupOldPromptLogs buckets unparseable filenames under unknown without throwing', async () => {
  const dir = makeTempDir();
  const promptDir = join(dir, 'prompts');
  mkdirSync(promptDir, { recursive: true });
  const base = Date.now() - 50_000;

  writeLog(promptDir, 'bad.log', 'old', base);
  writeLog(promptDir, 'also-bad.log', 'new', base + 1000);

  const result = await cleanupOldPromptLogs(1, {
    logsRoot: dir,
    maxBytesPerProject: 1_000_000,
    maxTotalBytes: 1_000_000,
  });

  assert.equal(result.deleted, 1);
  assert.deepEqual(readdirSync(promptDir).filter((name) => name.endsWith('.log')).sort(), ['also-bad.log']);

  rmSync(dir, { recursive: true, force: true });
});

test('cleanupOldPromptLogs global ceiling respects per-project floors', async () => {
  const dir = makeTempDir();
  const promptDir = join(dir, 'prompts');
  mkdirSync(promptDir, { recursive: true });
  const base = Date.now() - 200_000;

  for (let i = 1; i <= 5; i++) {
    writeLog(promptDir, `${i}-orbit--q${i}.log`, 'o'.repeat(100), base + i * 1000);
    writeLog(promptDir, `${100 + i}-imagestudio--q${100 + i}.log`, 'i'.repeat(100), base + 10_000 + i * 1000);
  }

  const result = await cleanupOldPromptLogs(10, {
    logsRoot: dir,
    maxBytesPerProject: 1_000_000,
    maxTotalBytes: 100,
    perProjectFloor: 4,
  });

  const remaining = readdirSync(promptDir).filter((name) => name.endsWith('.log'));
  assert.equal(remaining.filter((name) => name.includes('-orbit--q')).length, 4);
  assert.equal(remaining.filter((name) => name.includes('-imagestudio--q')).length, 4);
  assert.equal(result.remainingBytes, 800);

  rmSync(dir, { recursive: true, force: true });
});

test('readPromptLogByNumber truncates large logs for MCP use', async () => {
  const dir = makeTempDir();
  const promptDir = join(dir, 'prompts');
  mkdirSync(promptDir, { recursive: true });
  const filePath = join(promptDir, '900-orbit--q9.log');
  const content = [
    'START'.repeat(30_000),
    'MIDDLE',
    'END'.repeat(30_000),
  ].join('\n');
  writeFileSync(filePath, content, 'utf8');

  const result = await readPromptLogByNumber('900', { logsRoot: dir, maxBytes: 100 * 1024 });
  assert.equal(result.found, true);
  assert.equal(result.truncated, true);
  assert.match(result.content, /Prompt log truncated/i);
  assert.match(result.content, /BEGIN LOG/);
  assert.match(result.content, /END LOG/);
  assert.ok(!result.content.includes('MIDDLE'));

  rmSync(dir, { recursive: true, force: true });
});

test('readPromptLogByNumber prefers a non-empty clean log over the raw log', async () => {
  const dir = makeTempDir();
  const promptDir = join(dir, 'prompts');
  mkdirSync(promptDir, { recursive: true });
  const rawPath = writeLog(promptDir, '901-orbit--q10.log', '\x1b[2Kraw output', Date.now());
  const cleanPath = writeLog(promptDir, '901-orbit--q10.clean.log', 'clean output', Date.now() + 1000);

  const newestRawPath = await resolveNewestPromptLogPath('901', 'orbit', { logsRoot: dir });
  assert.equal(newestRawPath, rawPath);
  const result = await readPromptLogByNumber('901', { projectSlug: 'orbit', logsRoot: dir, maxBytes: 1024 });
  assert.equal(result.found, true);
  assert.equal(result.path, cleanPath);
  assert.equal(result.content, 'clean output');
  assert.notEqual(result.path, rawPath);

  rmSync(dir, { recursive: true, force: true });
});

test('readPromptLogByNumber falls back to the raw log when the clean log is empty', async () => {
  const dir = makeTempDir();
  const promptDir = join(dir, 'prompts');
  mkdirSync(promptDir, { recursive: true });
  const rawPath = writeLog(promptDir, '902-orbit--q11.log', 'raw output', Date.now());
  writeLog(promptDir, '902-orbit--q11.clean.log', '', Date.now() + 1000);

  const result = await readPromptLogByNumber('902', { projectSlug: 'orbit', logsRoot: dir, maxBytes: 1024 });
  assert.equal(result.found, true);
  assert.equal(result.path, rawPath);
  assert.equal(result.content, 'raw output');

  rmSync(dir, { recursive: true, force: true });
});

test('resolveNewestPromptLogPath finds logs by prompt number and project without queue row id', async () => {
  const dir = makeTempDir();
  const promptDir = join(dir, 'prompts');
  mkdirSync(promptDir, { recursive: true });

  const filePath = writeLog(promptDir, '236-imagestudio--q5754.log', 'saved log', Date.now());
  const result = await resolveNewestPromptLogPath('236', 'imagestudio', { logsRoot: dir });

  assert.equal(result, filePath);

  rmSync(dir, { recursive: true, force: true });
});

test('resolveNewestPromptLogPath returns null when only a queue row id exists without a file', async () => {
  const dir = makeTempDir();
  const promptDir = join(dir, 'prompts');
  mkdirSync(promptDir, { recursive: true });

  const result = await resolveNewestPromptLogPath('234', 'imagestudio', { logsRoot: dir });

  assert.equal(result, null);

  rmSync(dir, { recursive: true, force: true });
});

test('resolveNewestPromptReplayArtifact returns the PTY recording when the base log is gone', async () => {
  const dir = makeTempDir();
  const promptDir = join(dir, 'prompts');
  mkdirSync(promptDir, { recursive: true });
  const rawPath = writeLog(promptDir, '6981-orbit--q11412.log.pty.raw', '\x1b[2Jrecording', Date.now());
  writeLog(promptDir, '6981-orbit--q11412.clean.log', 'clean fallback', Date.now() + 1000);

  const artifact = await resolveNewestPromptReplayArtifact('6981', 'orbit', { logsRoot: dir });
  assert.deepEqual({ path: artifact.path, source: artifact.source }, { path: rawPath, source: 'pty.raw' });

  rmSync(dir, { recursive: true, force: true });
});

test('buildPromptLogAvailabilityIndex maps prompt-project keys from a single prompt log directory scan', async () => {
  const dir = makeTempDir();
  const promptDir = join(dir, 'prompts');
  mkdirSync(promptDir, { recursive: true });

  const filePath = writeLog(promptDir, '237-imagestudio--q5755.log', 'saved log', Date.now());
  const result = await buildPromptLogAvailabilityIndex({ logsRoot: dir });

  assert.equal(result.byPromptProject.has('237-imagestudio'), true);
  assert.equal(result.absolutePaths.has(filePath), true);

  rmSync(dir, { recursive: true, force: true });
});
