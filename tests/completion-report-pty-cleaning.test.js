import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { buildCompletionNotes, parseCompletionReport } from '../src/completion-log.js';

const SERVER_PATH = new URL('../src/server.js', import.meta.url);
const SPAWN_PATH = new URL('../src/spawn/spawn-claude-code.js', import.meta.url);

function serverPtyAnsiRegex() {
  const source = readFileSync(SERVER_PATH, 'utf8');
  const match = source.match(/const _PTY_ANSI_RE = (\/[^\n]+\/g);/);
  assert.ok(match, 'server.js should define _PTY_ANSI_RE as a regex literal');
  return Function(`return ${match[1]}`)();
}

test('server PTY ANSI regex strips CSI with intermediate bytes and OSC titles', () => {
  const re = serverPtyAnsiRegex();
  const input = [
    '\x1b[0 q',
    '\x1b[2 q',
    '\x1b[?25l',
    '\x1b[1;31m',
    '\x1b]0;Orbit title\x07',
    'done',
  ].join('');

  assert.equal(input.replace(re, ''), 'done');
});

test('server #3009/#5914 PTY report parse resolves cursor-positioning escapes before parsing', () => {
  const source = readFileSync(SERVER_PATH, 'utf8');
  // #5914: a naive ANSI-strip-then-parse deletes the spacing a CHA/CUF escape encoded
  // instead of resolving it, and corrupts the summary when an escape splits across PTY
  // chunks. recoverStructuredReport renders the raw (reassembled) scrollback through the
  // xterm-headless emulator when cursor-positioning escapes are present.
  assert.match(source, /const _p = await recoverStructuredReport\(\{ logTailText: _ptySb \}\);/);
});

test('completion report SUMMARY ignores post-report Codex TUI chrome', () => {
  const scrollback = [
    '<completion_report>',
    'STATUS: Shipped',
    'SUMMARY: Audit done.',
    'FILES: none',
    'COMMIT: abc1234',
    'NOTES: none',
    '</completion_report>',
    '\x1b[0 q\x1b[0 q\x1b[0 q\x1b[0 q\x1b[0 q',
    '\u203a Write tests for @filename',
    'gpt-5.5 high \u00b7',
  ].join('\n');

  const parsed = parseCompletionReport(scrollback);

  assert.equal(parsed.report.SUMMARY, 'Audit done.');
  assert.equal(parsed.report.SUMMARY.includes('[0 q'), false);
  assert.equal(parsed.report.SUMMARY.includes('\u203a '), false);
  assert.equal(parsed.report.SUMMARY.includes('gpt-5.5 high'), false);
});

test('completion report SUMMARY trims chrome from partial PTY report without changing normal multiline summaries', () => {
  const partial = [
    '<completion_report>',
    'STATUS: Shipped',
    'SUMMARY: First line.',
    'Second useful line.',
    '\x1b[0 q',
    '\u203a Write tests for @filename',
    'gpt-5.5 high \u00b7',
  ].join('\n');

  const parsed = parseCompletionReport(partial);

  assert.equal(parsed.report.SUMMARY, 'First line.\nSecond useful line.');

  const normal = [
    '<completion_report>',
    'STATUS: Shipped',
    'SUMMARY: First line.',
    'Second useful line.',
    'FILES: src/example.js',
    'COMMIT: abc1234',
    'NOTES: none',
    '</completion_report>',
  ].join('\n');

  assert.equal(parseCompletionReport(normal).report.SUMMARY, 'First line.\nSecond useful line.');
});

test('completion notes prefer completion_report SUMMARY over NOTES', () => {
  const notes = buildCompletionNotes({
    sessionResult: [
      '<completion_report>',
      'STATUS: Shipped',
      'SUMMARY: Implemented the write-side summary persistence.',
      'FILES: src/server.js',
      'COMMIT: abc1234',
      'NOTES: Tests passed; unrelated worktree changes remain.',
      '</completion_report>',
    ].join('\n'),
    status: '✅ Shipped',
    filesChanged: 'src/server.js',
    commitHash: 'abc1234',
  });

  assert.equal(notes, 'Implemented the write-side summary persistence.');
});

test('completion notes keep metadata fallback when no report exists', () => {
  const notes = buildCompletionNotes({
    sessionResult: '',
    status: '✅ Shipped',
    filesChanged: 'src/server.js',
    commitHash: 'abc1234',
  });

  assert.match(notes, /^Status: ✅ Shipped\./);
  assert.match(notes, /Files changed: src\/server\.js\./);
  assert.match(notes, /Commit: abc1234\./);
});

test('server result-file assembly stores SUMMARY before NOTES without a parked writer', () => {
  const source = readFileSync(SERVER_PATH, 'utf8');
  assert.doesNotMatch(source, /_rp\.notes\s*\|\|\s*_rp\.summary/);
  assert.match(source, /_rrAgentSummary = _rp\?\.summary \|\| _rp\?\.notes \|\| null;/);
  assert.doesNotMatch(source, /_parkedAgentSummary\s*=/);
});

test('completion report parser tolerates Codex PTY chrome interleaved between report fields', () => {
  const interleaved = [
    '\x1b[0 q',
    '<completion_report>',
    'STATUS: Shipped   ',
    '• Running 2 PreToolUse hooks',
    'SUMMARY: Hardened PTY completion report capture.',
    '› <composer echo>',
    'FILES: src/completion-log.js, tests/completion-report-pty-cleaning.test.js   ',
    'gpt-5.5 medium · C:\\Sivants Projects\\Orbit',
    'COMMIT: abc1234',
    'Starting MCP servers',
    'NOTES: none',
    'Worked for 12s',
    '</completion_report>',
    'esc to interrupt',
  ].join('\n');

  const parsed = parseCompletionReport(interleaved);

  assert.equal(parsed.found, true);
  assert.equal(parsed.trusted, true);
  assert.equal(parsed.report.STATUS, 'Shipped');
  assert.equal(parsed.report.SUMMARY, 'Hardened PTY completion report capture.');
  assert.equal(parsed.report.FILES, 'src/completion-log.js, tests/completion-report-pty-cleaning.test.js');
  assert.equal(parsed.report.COMMIT, 'abc1234');
  assert.equal(parsed.report.NOTES, 'none');
});

test('completion report parser does not invent a report from Codex PTY chrome', () => {
  const noReport = [
    '\x1b[0 q',
    '• Running 2 PreToolUse hooks',
    'Starting MCP servers',
    '› <composer echo>',
    'gpt-5.5 medium · C:\\Sivants Projects\\Orbit',
    'Worked for 12s',
    'esc to interrupt',
  ].join('\n');

  const parsed = parseCompletionReport(noReport);

  assert.equal(parsed.found, false);
  assert.deepEqual(parsed.report, {});
});

test('#5440 completion report parser prefers the final real report over an echoed prompt template', () => {
  const scrollback = [
    '<completion_report>',
    'STATUS: Shipped',
    'SUMMARY: Implement feature X and fix bug Y.',
    'FILES: src/components/Button.jsx, src/utils/helpers.js',
    'COMMIT: 8a4b2c1d',
    'NOTES: none',
    '</completion_report>',
    '\x1b[48;1H<completion_report>',
    '\x1b[48;1HSTATUS: Shipped',
    '\x1b[48;1HSUMMARY: Hardened Apollo socket suggestions against request races.',
    '\x1b[48;1HFILES: renderer/index.html, shared/accessory-rig-suggestions.js',
    '\x1b[48;1HCOMMIT: 10b3cc9906cdc84cb338e1bb2c06bbba5153d1ae',
    '\x1b[48;1HNOTES: Focused tests pass.',
    '\x1b[48;1H</completion_report>',
  ].join('\n');

  const parsed = parseCompletionReport(scrollback);

  assert.equal(parsed.found, true);
  assert.equal(parsed.trusted, true);
  assert.equal(parsed.partial, false);
  assert.equal(parsed.report.SUMMARY, 'Hardened Apollo socket suggestions against request races.');
  assert.equal(parsed.report.COMMIT, '10b3cc9906cdc84cb338e1bb2c06bbba5153d1ae');
});

test('#5440 completion report parser searches newest JSONL assistant content before echoed input', () => {
  const output = [
    JSON.stringify({ type: 'input', text: '<completion_report>\nSTATUS: Shipped\nSUMMARY: Implement feature X and fix bug Y.\nFILES: src/components/Button.jsx\nCOMMIT: 8a4b2c1d\nNOTES: none\n</completion_report>' }),
    JSON.stringify({ type: 'agent_message', text: '<completion_report>\nSTATUS: Shipped\nSUMMARY: Real final result.\nFILES: src/real.js\nCOMMIT: abc1234\nNOTES: none\n</completion_report>' }),
  ].join('\n');

  const parsed = parseCompletionReport(output);

  assert.equal(parsed.trusted, true);
  assert.equal(parsed.partial, false);
  assert.equal(parsed.report.SUMMARY, 'Real final result.');
  assert.equal(parsed.report.COMMIT, 'abc1234');
});
