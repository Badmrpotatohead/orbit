// Regression guard for the 2026-07-21 boot stall.
//
// backfillAudits ran `git log -1 --format=%ct -- <file>` once per audit file at
// startup. Each call walks history from HEAD until it finds a commit touching
// that one path, so cost is (files x history depth) plus a child-process spawn
// each time — measured at ~0.5-0.9s per file, serially, on the main thread.
// With 984 audit files across 26 configured projects that is the multi-minute
// window where the dashboard could not get its own JavaScript served. One bulk
// walk per project returns the same data for all 713 of Orbit's audits in ~0.8s.
//
// Verified against the real repo before shipping: identical values for all 713
// files, exactly 1 fallback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGitLogNameOnly } from '../src/audit-auto-queue.js';

test('maps each path to its commit timestamp in ms', () => {
  const map = parseGitLogNameOnly(['1700000000', 'context/audits/a.md', 'context/audits/b.md'].join('\n'));
  assert.equal(map.get('context/audits/a.md'), 1700000000000);
  assert.equal(map.get('context/audits/b.md'), 1700000000000);
});

test('newest commit wins — git log emits newest first', () => {
  const map = parseGitLogNameOnly([
    '1700000200', 'context/audits/a.md',
    '',
    '1700000100', 'context/audits/a.md', 'context/audits/b.md',
  ].join('\n'));
  assert.equal(map.get('context/audits/a.md'), 1700000200000, 'a.md must keep the NEWER commit');
  assert.equal(map.get('context/audits/b.md'), 1700000100000);
});

test('a merge commit contributes a bare timestamp and no paths', () => {
  // This is why the caller keeps a per-file fallback: git prints no file list
  // for a merge, so a file whose newest change arrived via one is simply absent
  // here rather than wrong. Absent is recoverable; wrong is not.
  const map = parseGitLogNameOnly([
    '1700000300',            // merge — no paths follow
    '',
    '1700000100', 'context/audits/a.md',
  ].join('\n'));
  assert.equal(map.get('context/audits/a.md'), 1700000100000);
  assert.equal(map.size, 1, 'the merge must not invent a path');
});

test('a path absent from the walk is reported as absent, not as null-ish zero', () => {
  const map = parseGitLogNameOnly('1700000000\ncontext/audits/a.md');
  assert.equal(map.has('context/audits/missing.md'), false,
    'the caller distinguishes has() from get() to decide whether to run the fallback; ' +
    'returning a falsy value instead of absence would skip the fallback and silently lose the timestamp');
});

test('CRLF output parses identically (git on Windows)', () => {
  const map = parseGitLogNameOnly('1700000000\r\ncontext/audits/a.md\r\n');
  assert.equal(map.get('context/audits/a.md'), 1700000000000);
});

test('empty or failed output yields an empty map, never a throw', () => {
  assert.equal(parseGitLogNameOnly('').size, 0);
  assert.equal(parseGitLogNameOnly(null).size, 0);
  assert.equal(parseGitLogNameOnly(undefined).size, 0);
});

test('a leading path with no preceding timestamp is ignored', () => {
  const map = parseGitLogNameOnly('context/audits/orphan.md\n1700000000\ncontext/audits/a.md');
  assert.equal(map.has('context/audits/orphan.md'), false);
  assert.equal(map.get('context/audits/a.md'), 1700000000000);
});
