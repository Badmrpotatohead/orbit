import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { inferStatus } from '../src/parser.js';

const dashboardPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'dashboard.html');

function statusAtAge(days) {
  const filePath = join(tmpdir(), `orbit-code-status-${process.pid}-${days}-${Date.now()}.log`);
  const mtimeMs = Date.now() - days * 24 * 60 * 60 * 1000;
  writeFileSync(filePath, 'test');
  try {
    utimesSync(filePath, new Date(mtimeMs), new Date(mtimeMs));
    return inferStatus(filePath);
  } finally {
    unlinkSync(filePath);
  }
}

function loadCodeStatusLabel() {
  const source = readFileSync(dashboardPath, 'utf8');
  const start = source.indexOf('function codeStatusLabel(');
  const end = source.indexOf('\n}\n\nfunction codeStatusTooltip', start) + 2;
  assert.ok(start >= 0 && end > start, 'codeStatusLabel must remain a top-level dashboard helper');
  return vm.runInNewContext(`${source.slice(start, end)}\ncodeStatusLabel;`);
}

test('code status stays idle until the seven-day stale threshold', () => {
  assert.equal(statusAtAge(6).status, 'idle');
  assert.equal(statusAtAge(8).status, 'stale');
  assert.equal(statusAtAge(1 / (24 * 60)).status, 'idle');
});

test('stale code status renders as Quiet', () => {
  const source = readFileSync(dashboardPath, 'utf8');
  const codeStatusLabel = loadCodeStatusLabel();

  assert.equal(codeStatusLabel('stale'), 'Code: Quiet');
  assert.match(source, /Idle \/ Quiet/);
  assert.match(source, /Idle & quiet/);
  assert.doesNotMatch(
    source.slice(source.indexOf('function codeStatusLabel('), source.indexOf('function codeStatusTooltip')),
    /Stale/,
  );
});
