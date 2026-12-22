import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { getProjectionForReadAsync } from '../src/completion-projection-cache.js';
import { computeNextPromptNumber } from '../src/completion-projection.js';
import { parseCompletionEntriesAsync } from '../src/parser.js';

const ROOT = resolve(import.meta.dirname, '..');

function compactRows(from, to) {
  const rows = [];
  for (let number = from; number >= to; number -= 1) {
    rows.push(`| #${number} | ✅ | TellSafe fixture prompt #${number} | ${number.toString(16).padStart(7, 'a')} | 2026-07-01T12:00:00-04:00 |`);
  }
  return rows.join('\n');
}

test('TellSafe compact preamble and archive split parse fully while Orbit remains readable', async (t) => {
  const fixtureRoot = await mkdtemp(join(ROOT, '.prompt-5164-log-'));
  t.after(() => rm(fixtureRoot, { recursive: true, force: true }));

  const mainPath = join(fixtureRoot, 'COMPLETION_LOG.md');
  await writeFile(mainPath, [
    '<!-- project: tellsafe -->',
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '<!-- Format: | #N | status | description | commit | date | -->',
    '',
    compactRows(197, 58),
    '',
  ].join('\n'));
  await writeFile(join(fixtureRoot, 'COMPLETION_LOG.archive.md'), [
    '<!-- Orbit Compact Log -->',
    compactRows(57, 1),
    '',
  ].join('\n'));

  const tellSafeEntries = await parseCompletionEntriesAsync(mainPath, 0);
  assert.equal(tellSafeEntries.length, 197);
  assert.equal(tellSafeEntries[0].number, '197');
  assert.equal(tellSafeEntries.at(-1).number, '1');
  assert.equal(computeNextPromptNumber([
    ...tellSafeEntries,
    { number: '198', source: 'orbit-prompt', status: 'completed' },
    { number: '199', source: 'orbit-prompt', status: 'completed' },
  ]), 200);

  const orbitEntries = await parseCompletionEntriesAsync(join(ROOT, 'COMPLETION_LOG.md'), 0);
  assert.ok(orbitEntries.length > 1_000, `expected the full Orbit log, got ${orbitEntries.length} entries`);
  assert.ok(orbitEntries.some((entry) => Number.parseInt(entry.number, 10) >= 5_000));

  // On the operator machine, exercise the actual TellSafe file too. CI and
  // standalone clones use the faithful fixture above.
  const actualTellSafePath = 'C:/Sivants Projects/tellsafe/COMPLETION_LOG.md';
  if (existsSync(actualTellSafePath)) {
    const actualEntries = await parseCompletionEntriesAsync(actualTellSafePath, 0);
    assert.ok(actualEntries.length >= 197, `expected TellSafe history, got ${actualEntries.length} entries`);
    assert.ok(actualEntries.some((entry) => entry.number === '197'));
  }
});

test('a paused project bootstraps a missing projection once and then reuses it', async (t) => {
  const fixtureRoot = await mkdtemp(join(ROOT, '.prompt-5164-projection-'));
  t.after(async () => {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    await rm(fixtureRoot, { recursive: true, force: true });
  });
  const baseDir = join(fixtureRoot, 'orbit-home');
  await mkdir(baseDir, { recursive: true });

  const options = {
    pauseRebuild: true,
    projectPath: ROOT,
    baseDir,
    completionLogPath: join(ROOT, 'COMPLETION_LOG.md'),
    getPromptRows: () => [],
  };
  const first = await getProjectionForReadAsync('paused-fixture', options);
  assert.ok(first.entries.length > 0);
  assert.ok(first.entries.some((entry) => Number.parseInt(entry.number, 10) >= 5_000));

  const second = await getProjectionForReadAsync('paused-fixture', options);
  assert.strictEqual(second, first);
  assert.equal(second.builtAt, first.builtAt);
});

test('server uses the shared paused-bootstrap reader and warms paused registered projects', async () => {
  const source = await readFile(join(ROOT, 'src', 'server.js'), 'utf8');
  assert.match(source, /getProjectionForReadAsync\(slug, \{\s*pauseRebuild: _isProjectionRebuildPaused\(slug\)/);
  assert.match(source, /if \(_isProjectionRebuildPaused\(slug\)\) \{[\s\S]{0,300}await _projectionViewEntries\(slug\);/);
});
