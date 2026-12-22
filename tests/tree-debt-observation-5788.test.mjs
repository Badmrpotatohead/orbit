import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureOrbitWrittenContent, captureTreeSnapshot, observeTreeDelta, orbitWrittenContentMatches, parsePorcelainV2Z } from '../src/tree-debt-observation.js';
import { buildTerminalCardCopy } from '../src/completion-summary-resolver.js';

test('#5788 parses NUL-safe spaces, tabs, Unicode, and rename pairs', () => {
  const rows = parsePorcelainV2Z('1 .M N... 100644 100644 100644 abc abc file with space\0? tab\tname\0? ünicode.js\0' +
    '2 R. N... 100644 100644 100644 abc abc R100 new name\0old\tname\0');
  assert.deepEqual(rows.map(row => [row.path, row.oldPath || null]), [['file with space', null], ['tab\tname', null], ['ünicode.js', null], ['new name', 'old\tname']]);
});

test('#5788 reports only provably written new paths as run-written and retains pre-existing dirt', () => {
  const before = [{ path: 'C.js', kind: '.M', recordType: 'ordinary' }];
  const after = [...before, { path: 'A.js', kind: '??', recordType: 'untracked' }, { path: 'B.js', kind: '.M', recordType: 'ordinary' }];
  const delta = observeTreeDelta({ before, after, writtenPaths: ['A.js'], firstObservedAt: 'claim' });
  assert.deepEqual(delta.map(row => [row.path, row.attribution, row.confidence]), [
    ['C.js', 'shared_tree_ambiguous', 'pre_existing'], ['A.js', 'run_written', 'high'], ['B.js', 'shared_tree_ambiguous', 'low'],
  ]);
});

test('#6841 attributes byte-identical Orbit outputs separately from run debt', () => {
  const after = [
    { path: 'AGENTS.md', kind: '.M', recordType: 'ordinary' },
    { path: 'ORBIT.md', kind: '??', recordType: 'untracked' },
    { path: '.orbit-run-owner.json', kind: '??', recordType: 'untracked' },
  ];
  const delta = observeTreeDelta({
    after,
    orbitWrittenContentMatches: path => ['AGENTS.md', 'ORBIT.md', '.orbit-run-owner.json'].includes(path),
  });
  assert.deepEqual(delta.map(row => [row.path, row.attribution, row.confidence]), [
    ['AGENTS.md', 'orbit_written', 'high'],
    ['ORBIT.md', 'orbit_written', 'high'],
    ['.orbit-run-owner.json', 'orbit_written', 'high'],
  ]);
  assert.equal(delta.filter(row => row.attribution !== 'orbit_written').length, 0);
});

test('#6841 never exempts a hand-edited Orbit-owned path', () => {
  const delta = observeTreeDelta({
    after: [{ path: 'AGENTS.md', kind: '.M', recordType: 'ordinary' }],
    orbitWrittenContentMatches: () => false,
  });
  assert.deepEqual(delta.map(row => [row.path, row.attribution, row.confidence]), [
    ['AGENTS.md', 'shared_tree_ambiguous', 'low'],
  ]);
});

test('#6841 requires the final bytes to match Orbit’s captured output', async () => {
  const scratchParent = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchParent, { recursive: true });
  const root = mkdtempSync(join(scratchParent, 'tree-debt-'));
  try {
    writeFileSync(join(root, 'AGENTS.md'), 'Orbit generated rules\n', 'utf8');
    const captured = await captureOrbitWrittenContent(root);
    assert.equal(orbitWrittenContentMatches(root, captured, 'AGENTS.md'), true);
    writeFileSync(join(root, 'AGENTS.md'), 'User hand edit\n', 'utf8');
    assert.equal(orbitWrittenContentMatches(root, captured, 'AGENTS.md'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#5788 retains a commit-then-remodify path unless final bytes match its committed tree', () => {
  const after = [{ path: 'src/a.js', kind: '.M', recordType: 'ordinary' }];
  assert.equal(observeTreeDelta({ after, committedContentMatches: () => false }).length, 1);
  assert.equal(observeTreeDelta({ after, committedContentMatches: () => true }).length, 0);
});

test('#5788 reports a snapshot timeout without throwing or changing the observation shape', async () => {
  const snapshot = await captureTreeSnapshot('.', {
    timeoutMs: 1,
    exec: (_file, _args, _options, done) => done(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT', killed: true })),
  });
  assert.deepEqual(snapshot, { treeDebtStatus: 'timed_out', entries: [] });
});

test('#5788 makes end-of-run tree debt the completion card action', () => {
  const copy = buildTerminalCardCopy({
    canonicalVerdict: { terminalState: 'SHIPPED', publishState: 'PUSHED' },
    treeDebt: { detected: 2 },
  });
  assert.match(copy.primary, /^2 uncommitted files were detected/);
  assert.equal(copy.action, 'inspect worktree changes');
});

test('#6841 does not let Orbit-owned files replace the shipped card outcome', () => {
  const copy = buildTerminalCardCopy({
    canonicalVerdict: { terminalState: 'SHIPPED', publishState: 'PUSHED' },
    treeDebt: { detected: 0, orbitWrittenDetected: 3 },
  });
  assert.equal(copy.primary, 'Shipped');
});

test('#5788 dashboard renders observed paths and confidence without executable markup', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /Observed uncommitted files/);
  assert.match(dashboard, /item\.attribution/);
  assert.match(dashboard, /item\.confidence/);
  assert.match(dashboard, /Orbit's own files, not yours/);
  assert.match(dashboard, /esc\(debtRows \|\| 'Details are in the run artifact\.'\)/);
  assert.match(dashboard, /esc\(orbitRows \|\| 'Details are in the run artifact\.'\)/);
});
