import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import * as completionLog from './completion-log.js';
import * as parser from './parser.js';
import { protectedWrite } from './protected-write.js';
import { orbitDir } from './paths.js';

const tempDirs = new Set();

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-completion-log-'));
  tempDirs.add(dir);
  return dir;
}

function pushedAuthority(queueRowId) {
  return {
    queueRowId,
    canonicalEvidence: {
      terminalState: 'SHIPPED',
      publishState: 'PUSHED',
      commitEvidence: { hash: 'a'.repeat(40), attributed: true, reachable: true },
    },
  };
}

test.afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(process.env.ORBIT_HOME || orbitDir, 'backups', basename(dir)), { recursive: true, force: true });
  }
  tempDirs.clear();
});

test('validateCompletionEntry accepts common status variants without throwing', () => {
  for (const status of ['Shipped', '✅ Shipped', 'Completed', 'Done']) {
    assert.doesNotThrow(() => completionLog.validateCompletionEntry({
      number: '2304aa',
      description: `Status variant ${status}`,
      status,
      commit: 'abc1234',
      date: new Date().toISOString(),
      notes: 'Status variant accepted.',
    }));
  }
});

test('extractEntryMetadata captures notes and the compact notes limit is 500', () => {
  const meta = completionLog.extractEntryMetadata([
    '## PROMPT #24 â€” Notes capture',
    '**Status:** âœ… Shipped',
    '**Date:** 2026-05-04T12:00:00.000Z',
    '**Commit:** abc1234',
    `**Notes:** ${'x'.repeat(620)}`,
    '',
    '---',
    '',
  ].join('\n'));

  assert.equal(completionLog.COMPACT_COMPLETION_NOTES_LIMIT, 500);
  assert.equal(meta.notes.length, 620);
  const compactNotes = completionLog.sanitizeCompletionNotes(meta.notes, { maxLength: completionLog.COMPACT_COMPLETION_NOTES_LIMIT });
  assert.ok(compactNotes.length <= completionLog.COMPACT_COMPLETION_NOTES_LIMIT);
});

test('updateCompletionLogEntry strips leading dash noise in compact rows', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  writeFileSync(logPath, [
    '<!-- Orbit Compact Log â€” one line per entry, newest first -->',
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '<!-- Format: | #N | status | description | commit | date | -->',
    '',
    '| #1345 | âœ… | â€” [HereForIt] PROMPT #1345 â€” Fix | abc1234 | 2026-05-04 |',
    '',
  ].join('\n'));

  const result = completionLog.updateCompletionLogEntry(logPath, '1345', {
    description: 'â€” [HereForIt] PROMPT #1345 â€” Fix',
  });

  assert.equal(result.changed, true);
  const content = readFileSync(logPath, 'utf8');
  assert.ok(content.includes('| #1345 |'));
  assert.ok(content.includes('[HereForIt] PROMPT #1345 â€” Fix | abc1234 | 2026-05-04 |'));

  rmSync(dir, { recursive: true, force: true });
});

test('cleanDescription preserves bracketed descriptions while stripping leading dash noise', () => {
  assert.equal(completionLog.cleanDescription('— [HereForIt] PROMPT #1345 — Fix'), '[HereForIt] PROMPT #1345 — Fix');
  assert.equal(completionLog.cleanDescription('[Project] No dash here'), '[Project] No dash here');
  assert.equal(completionLog.cleanDescription('—— [Project]'), '[Project]');
  assert.equal(completionLog.cleanDescription('— — [Project]'), '[Project]');
  assert.equal(completionLog.cleanDescription('— €" #2346'), '#2346');

  const meta = completionLog.extractEntryMetadata([
    '## PROMPT #1345 —— [HereForIt] PROMPT #1345 — Fix',
    '**Status:** âœ… Shipped',
    '**Date:** 2026-05-04T12:00:00.000Z',
    '**Commit:** abc1234',
    '**Notes:** example notes',
    '',
    '---',
    '',
  ].join('\n'));

  assert.equal(meta.description, '[HereForIt] PROMPT #1345 — Fix');
});

test('strips the mojibake completion prefix exactly to the prompt number', () => {
  const EXPECTED = '#163 - Block editor: mobile preview toggle';
  const MOJIBAKE_VARIANTS = [
    '— €" #163 - Block editor: mobile preview toggle',
    '€" #163 - Block editor: mobile preview toggle',
    '— €” #163 - Block editor: mobile preview toggle',
    '— €" #163 - Block editor: mobile preview toggle',
  ];

  for (const input of MOJIBAKE_VARIANTS) {
    assert.equal(completionLog.cleanDescription(input), EXPECTED, `cleanDescription failed on: ${input}`);
    assert.equal(parser.repairCompletionText(input), EXPECTED, `repairCompletionText failed on: ${input}`);
  }

  assert.equal(completionLog.cleanDescription('£100 budget #2459 - description'), '£100 budget #2459 - description');
  assert.equal(parser.repairCompletionText('£100 budget #2459 - description'), '£100 budget #2459 - description');
  assert.equal(completionLog.cleanDescription('€100 budget #2459 - description'), '€100 budget #2459 - description');
  assert.equal(parser.repairCompletionText('€100 budget #2459 - description'), '€100 budget #2459 - description');
  assert.equal(completionLog.cleanDescription('日本語 #2459 - description'), '日本語 #2459 - description');
  assert.equal(parser.repairCompletionText('日本語 #2459 - description'), '日本語 #2459 - description');
  assert.equal(completionLog.cleanDescription('Ωmega #2459 - description'), 'Ωmega #2459 - description');
  assert.equal(parser.repairCompletionText('Ωmega #2459 - description'), 'Ωmega #2459 - description');
  assert.equal(completionLog.cleanDescription('— €" #2459 - description'), '#2459 - description');
  assert.equal(parser.repairCompletionText('— €" #2459 - description'), '#2459 - description');
  assert.equal(completionLog.cleanDescription('[Status] #123'), '[Status] #123');
  assert.equal(parser.repairCompletionText('[Status] #123'), '[Status] #123');
  assert.equal(completionLog.cleanDescription('[Orbit] prefixed description'), '[Orbit] prefixed description');
  assert.equal(parser.repairCompletionText('[Orbit] prefixed description'), '[Orbit] prefixed description');
});

test('updateCompletionLogEntry edits full-format entries without touching neighbors', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  writeFileSync(logPath, [
    '# Completion Log — Test',
    '',
    '## PROMPT #10 — Old title',
    '**Status:** ❌ Failed',
    '**Date:** 2026-05-01T12:00:00.000Z',
    '**Commit:** abc1234',
    '**Notes:** old notes',
    '',
    '---',
    '',
    '## PROMPT #11 — Keep me',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-02T12:00:00.000Z',
    '**Commit:** def5678',
    '**Notes:** keep notes',
    '',
    '---',
    '',
  ].join('\n'));

  const result = completionLog.updateCompletionLogEntry(logPath, '10', {
    description: 'Updated title',
    status: 'Partial',
    notes: 'new notes line 1\nnew notes line 2',
  });

  assert.equal(result.changed, true);
  const content = readFileSync(logPath, 'utf8');
  assert.match(content, /## PROMPT #10 — Updated title/);
  assert.match(content, /\*\*Status:\*\*\s*⚠️ Partial/);
  assert.match(content, /\*\*Notes:\*\*\s*new notes line 1\nnew notes line 2/);
  assert.match(content, /## PROMPT #11 — Keep me/);

  rmSync(dir, { recursive: true, force: true });
});

test('parseCompletionEntries normalizes human-readable completion dates', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  writeFileSync(logPath, [
    '## PROMPT #2864 — Human-readable date',
    '**Status:** ✅ Shipped',
    '**Date:** 01:18 PM ET - Sun, May 31, 2026',
    '**Commit:** abc1234',
    '**Notes:** example notes',
    '',
    '---',
    '',
  ].join('\n'));

  const entries = parser.parseCompletionEntries(logPath, 1);
  assert.equal(entries.length, 1);
  assert.ok(entries[0].date);
  assert.equal(new Date(entries[0].date).toISOString().slice(0, 10), '2026-05-31');

  rmSync(dir, { recursive: true, force: true });
});

test('isCompactFormat treats hybrid repaired logs as non-compact', () => {
  const content = [
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '<!-- Format: | #N | status | description | commit | date | -->',
    '',
    '| #22 | ✅ | Compact entry | 1234567 | 2026-05-03 |',
    '',
    '## PROMPT #21 — Full notes entry',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-02T12:00:00.000Z',
    '**Commit:** abc1234',
    '**Notes:** full notes stay in the main file',
    '',
    '---',
    '',
  ].join('\n');

  assert.equal(completionLog.isCompactFormat(content), false);
});

test('compact project header before sentinel is valid and appends without self-healing', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  writeFileSync(logPath, [
    '<!-- project: orbit -->',
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '<!-- Format: | #N | status | description | commit | date | -->',
    '',
    '| #5028 | ✅ | Existing entry | 1234567 | 2026-07-11 |',
    '',
  ].join('\n'));

  assert.equal(completionLog.isCompactFormat(readFileSync(logPath, 'utf8')), true);
  assert.equal(completionLog.hasCompactSentinelAtTop(readFileSync(logPath, 'utf8')), true);

  completionLog.appendMainEntry(logPath, [
    '## PROMPT #5029 — Header-compatible compact append',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-07-11T12:00:00.000Z',
    '**Commit:** abc1234',
    '**Queue Row ID:** q5029',
    '**Notes:** Compact project headers are valid.',
    '',
    '---',
    '',
  ].join('\n'), pushedAuthority(5029));

  const compact = readFileSync(logPath, 'utf8');
  assert.match(compact, /^<!-- project: orbit -->\n<!-- Orbit Compact Log/m);
  assert.match(compact, /\| #5029 \| ✅ \| Header-compatible compact append \| abc1234 \|/);
  assert.match(readFileSync(join(dir, 'COMPLETION_LOG.archive.md'), 'utf8'), /## PROMPT #5029/);
  rmSync(dir, { recursive: true, force: true });
});

test('isCompactFormat rejects logs with no compact sentinel', () => {
  assert.equal(completionLog.isCompactFormat('<!-- project: orbit -->\n| #5029 | ✅ | Missing sentinel | abc1234 | 2026-07-11 |\n'), false);
  assert.equal(completionLog.hasCompactSentinelAtTop('<!-- project: orbit -->\n| #5029 | ✅ | Missing sentinel | abc1234 | 2026-07-11 |\n'), false);
});

test('appendMainEntry self-heals leaked full blocks into the archive and keeps the index compact', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const archivePath = join(dir, 'COMPLETION_LOG.archive.md');
  writeFileSync(logPath, [
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '<!-- Format: | #N | status | description | commit | date | -->',
    '',
    '| #22 | ✅ | Compact entry | 1234567 | 2026-05-03 |',
    '',
    '## PROMPT #21 — Full notes entry',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-02T12:00:00.000Z',
    '**Commit:** abc1234',
    '**Notes:** full notes that leaked into the index',
    '',
    '---',
    '',
  ].join('\n'));

  completionLog.appendMainEntry(logPath, [
    '## PROMPT #23 — New full notes entry',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-04T12:00:00.000Z',
    '**Commit:** fedcba9',
    '**Notes:** lands as a compact row; full notes go to the archive',
    '',
    '---',
    '',
  ].join('\n'));

  const content = readFileSync(logPath, 'utf8');
  // Sentinel preserved on line 1; the index is pure compact again.
  assert.equal(content.split(/\r?\n/)[0], '<!-- Orbit Compact Log — one line per entry, newest first -->');
  assert.ok(!/^## PROMPT #/m.test(content), 'no full PROMPT blocks remain in the index');
  assert.ok(!/^\*\*Notes:\*\*/m.test(content), 'no full notes remain in the index');
  // Compact rows present for the pre-existing, healed, and newly-appended entries.
  assert.ok(/^\|\s*#23\b/m.test(content));
  assert.ok(/^\|\s*#22\b/m.test(content));
  assert.ok(/^\|\s*#21\b/m.test(content));
  // Leaked + new full notes preserved in the archive, not dropped.
  const archive = readFileSync(archivePath, 'utf8');
  assert.ok(archive.includes('## PROMPT #21 — Full notes entry'));
  assert.ok(archive.includes('full notes that leaked into the index'));
  assert.ok(archive.includes('## PROMPT #23 — New full notes entry'));

  rmSync(dir, { recursive: true, force: true });
});

test('appendMainEntry recovers a degraded index — full blocks PREPENDED above a buried sentinel', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const archivePath = join(dir, 'COMPLETION_LOG.archive.md');
  // The live-failure shape: a full ## block prepended ABOVE the compact sentinel,
  // with the sentinel + a surviving compact row buried below it.
  writeFileSync(logPath, [
    '## #50 — Leaked full entry prepended above the sentinel',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-31T12:00:00.000Z',
    '**Commit:** abc1234',
    '**Notes:** this block must move to the archive, not be lost',
    '',
    '---',
    '',
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '<!-- Format: | #N | status | description | commit | date | -->',
    '',
    '| #48 | ✅ | Older compact entry | 1234567 | 2026-05-30 |',
    '',
  ].join('\n'));

  completionLog.appendMainEntry(logPath, [
    '## #51 — New entry appended after recovery',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-31T13:00:00.000Z',
    '**Commit:** fedcba9',
    '**Notes:** lands as a compact row',
    '',
    '---',
    '',
  ].join('\n'));

  const content = readFileSync(logPath, 'utf8');
  assert.equal(content.split(/\r?\n/)[0], '<!-- Orbit Compact Log — one line per entry, newest first -->');
  assert.ok(!/^## /m.test(content), 'no full blocks remain in the index');
  assert.ok(!/^\*\*Notes:\*\*/m.test(content), 'no full notes remain in the index');
  assert.ok(/^\|\s*#51\b/m.test(content), '#51 (new) present as a row');
  assert.ok(/^\|\s*#50\b/m.test(content), '#50 (leaked block, recovered) present as a row');
  assert.ok(/^\|\s*#48\b/m.test(content), '#48 (buried row, not swallowed) present as a row');
  const archive = readFileSync(archivePath, 'utf8');
  assert.ok(archive.includes('## #50 — Leaked full entry prepended above the sentinel'));
  assert.ok(archive.includes('this block must move to the archive, not be lost'));

  rmSync(dir, { recursive: true, force: true });
});

test('#5842 self-heal adopts live out-of-band blocks once and reaches a fixpoint', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const archivePath = join(dir, 'COMPLETION_LOG.archive.md');
  const liveHeaders = ['5780', '5777', '5781', '5792', '5793', '5794', '5800', '5801'];
  const blocks = liveHeaders.map((number, index) => [
    `## PROMPT #${number} — Out-of-band completion ${number}`,
    '**Status:** ✅ Shipped',
    '**Date:** 2026-07-20',
    `**Commit:** ${String(index + 1).repeat(7)}`,
    '**Notes:** manually committed completion block',
    '',
    '---',
    '',
  ].join('\n'));
  writeFileSync(logPath, [
    ...blocks,
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '<!-- Format: | #N | status | description | commit | date | -->',
    '',
    '| #5776 | ✅ | Existing compact entry | abc5776 | 2026-07-19 |',
    '',
  ].join('\n'));

  const passes = [];
  completionLog.healHybridCompactIndex(logPath, readFileSync(logPath, 'utf8'), {
    onTelemetry: telemetry => passes.push(telemetry),
  });
  const firstIndex = readFileSync(logPath, 'utf8');
  const firstArchive = readFileSync(archivePath, 'utf8');
  completionLog.healHybridCompactIndex(logPath, firstIndex, {
    onTelemetry: telemetry => passes.push(telemetry),
  });

  assert.equal(readFileSync(logPath, 'utf8'), firstIndex, 'second pass leaves the compact index byte-identical');
  assert.equal(readFileSync(archivePath, 'utf8'), firstArchive, 'second pass leaves the archive byte-identical');
  assert.equal(passes[0].newEntries, liveHeaders.length);
  assert.equal(passes[0].afterLeakedBlocks, 0);
  assert.equal(passes[1].changeCount, 0);
  for (const number of liveHeaders) {
    assert.match(firstIndex, new RegExp(`^\\|\\s*#${number}\\b`, 'm'));
    assert.equal((firstArchive.match(new RegExp(`^## PROMPT #${number}\\b`, 'gm')) || []).length, 1);
  }

  rmSync(dir, { recursive: true, force: true });
});

test('#5842 self-heal convergence guard alarms on repeated reconciled-block oscillation', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const archivePath = join(dir, 'COMPLETION_LOG.archive.md');
  const block = [
    '## PROMPT #5842 — Oscillation fixture',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-07-20',
    '**Commit:** abc5842',
    '**Notes:** this already-adopted block is artificially reintroduced',
    '',
    '---',
    '',
  ].join('\n');
  writeFileSync(logPath, [
    block,
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '<!-- Format: | #N | status | description | commit | date | -->',
    '',
  ].join('\n'));

  const messages = [];
  completionLog.healHybridCompactIndex(logPath, readFileSync(logPath, 'utf8'), {
    logger: message => messages.push(message),
  });
  let lastTelemetry = null;
  for (let pass = 0; pass < completionLog.SELF_HEAL_CONVERGENCE_ALARM_THRESHOLD; pass++) {
    const reintroduced = `${block}${readFileSync(logPath, 'utf8')}`;
    writeFileSync(logPath, reintroduced);
    completionLog.healHybridCompactIndex(logPath, reintroduced, {
      logger: message => messages.push(message),
      onTelemetry: telemetry => { lastTelemetry = telemetry; },
    });
  }

  assert.equal(lastTelemetry.alarm, true);
  assert.equal(
    lastTelemetry.consecutiveChangesWithoutNewEntries,
    completionLog.SELF_HEAL_CONVERGENCE_ALARM_THRESHOLD,
  );
  assert.ok(messages.some(message => message.startsWith('ORBIT_COMPLETION_LOG_SELF_HEAL_NON_CONVERGENT')));
  const archive = readFileSync(archivePath, 'utf8');
  assert.equal((archive.match(/^## PROMPT #5842\b/gm) || []).length, 1, 'oscillation never duplicates archived source truth');

  rmSync(dir, { recursive: true, force: true });
});

test('appendMainEntry preserves full archive notes when writing compact rows', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const archivePath = join(dir, 'COMPLETION_LOG.archive.md');
  const longNotes = 'Archive notes stay intact. ' + 'A'.repeat(620);
  writeFileSync(logPath, [
    '<!-- Orbit Compact Log â€” one line per entry, newest first -->',
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '<!-- Format: | #N | status | description | commit | date | -->',
    '',
  ].join('\n'));

  completionLog.appendMainEntry(logPath, [
    '## PROMPT #24 â€” Compact archive test',
    '**Status:** âœ… Shipped',
    '**Date:** 2026-05-05T12:00:00.000Z',
    '**Commit:** fedcba9',
    '**Queue Row ID:** q24',
    `**Notes:** ${longNotes}`,
    '',
    '---',
    '',
  ].join('\n'), pushedAuthority(24));

  const archive = readFileSync(archivePath, 'utf8');
  assert.match(archive, new RegExp(`\\*\\*Notes:\\*\\*\\s*${longNotes.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.ok(archive.includes('A'.repeat(620)));

  rmSync(dir, { recursive: true, force: true });
});

test('appendMainEntry never duplicates a compact index row for the same prompt number', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  writeFileSync(logPath, [
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '<!-- Format: | #N | status | description | commit | date | -->',
    '',
  ].join('\n'));

  // First finalize (e.g. parked safety-net before a commit is attributed).
  completionLog.appendMainEntry(logPath, [
    '## PROMPT #2890 — UI mode toggle',
    '**Status:** ⚠️ Partial',
    '**Date:** 2026-06-01T12:00:00.000Z',
    '**Commit:** none',
    '**Notes:** first pass',
    '',
    '---',
    '',
  ].join('\n'));

  // Re-finalize the SAME prompt (e.g. process-exit finalizer with the real commit).
  completionLog.appendMainEntry(logPath, [
    '## PROMPT #2890 — UI mode toggle',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-06-01T12:05:00.000Z',
    '**Commit:** a711ae9d',
    '**Notes:** shipped',
    '',
    '---',
    '',
  ].join('\n'));

  const index = readFileSync(logPath, 'utf8');
  const rows = index.split('\n').filter(l => /^\|\s*#2890\s*\|/.test(l));
  assert.equal(rows.length, 1, `expected exactly one #2890 index row, got ${rows.length}`);
  assert.match(rows[0], /a711ae9d/);     // newest write wins
  assert.doesNotMatch(rows[0], /\bnone\b/); // stale no-commit row is gone

  // A prefix-overlapping number (#289) must NOT be clobbered by #2890's dedup.
  completionLog.appendMainEntry(logPath, [
    '## PROMPT #289 — earlier unrelated prompt',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-06-01T11:00:00.000Z',
    '**Commit:** beef123',
    '**Notes:** unrelated',
    '',
    '---',
    '',
  ].join('\n'));
  const index2 = readFileSync(logPath, 'utf8');
  assert.equal(index2.split('\n').filter(l => /^\|\s*#2890\s*\|/.test(l)).length, 1);
  assert.equal(index2.split('\n').filter(l => /^\|\s*#289\s*\|/.test(l)).length, 1);

  rmSync(dir, { recursive: true, force: true });
});

test('appendMainEntry preserves concurrent compact completions without clobbering rows', async () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const archivePath = join(dir, 'COMPLETION_LOG.archive.md');
  writeFileSync(logPath, [
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '<!-- Format: | #N | status | description | commit | date | -->',
    '',
  ].join('\n'));

  const entryA = [
    '## PROMPT #3219 — Atomic writer A',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-06-07T01:00:00.000Z',
    '**Commit:** aaa3219',
    '**Notes:** first concurrent completion',
    '',
    '---',
    '',
  ].join('\n');
  const entryB = [
    '## PROMPT #3220 — Atomic writer B',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-06-07T01:01:00.000Z',
    '**Commit:** bbb3220',
    '**Notes:** second concurrent completion',
    '',
    '---',
    '',
  ].join('\n');

  await Promise.all([
    Promise.resolve().then(() => completionLog.appendMainEntry(logPath, entryA)),
    Promise.resolve().then(() => completionLog.appendMainEntry(logPath, entryB)),
  ]);

  const index = readFileSync(logPath, 'utf8');
  const archive = readFileSync(archivePath, 'utf8');
  assert.match(index, /^\|\s*#3219\b/m);
  assert.match(index, /^\|\s*#3220\b/m);
  assert.match(archive, /## PROMPT #3219 — Atomic writer A/);
  assert.match(archive, /## PROMPT #3220 — Atomic writer B/);
  const parsed = parser.parseCompletionEntries(logPath, 10);
  assert.ok(parsed.some(entry => entry.number === '3219'));
  assert.ok(parsed.some(entry => entry.number === '3220'));

  rmSync(dir, { recursive: true, force: true });
});

test('completion-log project lock preserves entries across concurrent writer processes', async () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  writeFileSync(logPath, [
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '<!-- Format: | #N | status | description | commit | date | -->',
    '',
  ].join('\n'));

  const moduleUrl = pathToFileURL(join(process.cwd(), 'src', 'completion-log.js')).href;
  const runWriter = (number) => new Promise((resolve, reject) => {
    const entry = [
      `## PROMPT #${number} — child writer`,
      '**Status:** ✅ Shipped',
      '**Date:** 2026-07-17T12:00:00.000Z',
      `**Commit:** child-${number}`,
      '**Notes:** concurrent process entry',
      '---',
    ].join('\n');
    const child = spawn(process.execPath, ['--input-type=module', '-e', [
      `import { appendMainEntry } from ${JSON.stringify(moduleUrl)};`,
      "try { appendMainEntry(process.env.ORBIT_TEST_LOG, process.env.ORBIT_TEST_ENTRY); process.exit(0); } catch (error) { console.error(error); process.exit(1); }",
    ].join('\n')], {
      cwd: process.cwd(),
      env: { ...process.env, ORBIT_TEST_LOG: logPath, ORBIT_TEST_ENTRY: entry },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(stderr || `writer exited ${code}`)));
  });

  await Promise.all([runWriter(53870), runWriter(53871)]);
  const index = readFileSync(logPath, 'utf8');
  const archive = readFileSync(join(dir, 'COMPLETION_LOG.archive.md'), 'utf8');
  assert.match(index, /^\| #53870 \|/m);
  assert.match(index, /^\| #53871 \|/m);
  assert.match(archive, /## PROMPT #53870 — child writer/);
  assert.match(archive, /## PROMPT #53871 — child writer/);
  assert.equal(existsSync(join(dir, '.orbit-completion-log.lock')), false, 'writer lock is released');

  rmSync(dir, { recursive: true, force: true });
});

test('stale full-log writes are rejected and merged with freshly read sibling entries', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const entry = (number, title) => [
    `## PROMPT #${number} — ${title}`,
    '**Status:** ✅ Shipped',
    '**Date:** 2026-07-17T12:00:00.000Z',
    `**Commit:** commit-${number}`,
    '**Notes:** preserved',
    '',
    '---',
    '',
  ].join('\n');
  writeFileSync(logPath, `# Completion Log — Test\n\n${entry(53872, 'baseline')}`);
  const staleSnapshot = readFileSync(logPath, 'utf8');
  completionLog.appendMainEntry(logPath, entry(53873, 'fresh sibling'));

  protectedWrite({
    path: logPath,
    content: `${staleSnapshot}${entry(53874, 'stale writer')}`,
    classification: 'completion_log',
    override: { reason: 'test stale snapshot retry' },
  });

  const merged = readFileSync(logPath, 'utf8');
  assert.match(merged, /## PROMPT #53872 — baseline/);
  assert.match(merged, /## PROMPT #53873 — fresh sibling/);
  assert.match(merged, /## PROMPT #53874 — stale writer/);
  rmSync(dir, { recursive: true, force: true });
});

test('completion-log rotation moves entries without dropping a sibling write', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const entry = (number) => [
    `## PROMPT #${number} — rotation entry`,
    '**Status:** ✅ Shipped',
    '**Date:** 2026-07-17T12:00:00.000Z',
    `**Commit:** commit-${number}`,
    '**Notes:** rotation test',
    '',
    '---',
    '',
  ].join('\n');
  writeFileSync(logPath, `# Completion Log — Test\n\n${entry(53875)}${entry(53876)}${entry(53877)}`);

  completionLog.archiveCompletionLogIfNeeded(dir, 3, 1);
  const active = readFileSync(logPath, 'utf8');
  const rotated = readFileSync(join(dir, 'COMPLETION_LOG.001.md'), 'utf8');
  assert.doesNotMatch(active, /## PROMPT #53875/);
  assert.match(active, /## PROMPT #53876/);
  assert.match(active, /## PROMPT #53877/);
  assert.match(rotated, /## PROMPT #53875/);

  rmSync(dir, { recursive: true, force: true });
});

test('appendMainEntry writes the finalized row as clean UTF-8', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  writeFileSync(logPath, '# Completion Log — Test\n\n---\n', 'utf8');

  completionLog.appendMainEntry(logPath, [
    '## PROMPT #3221 â€” Mojibake row',
    '**Status:** âœ… Shipped',
    '**Date:** 2026-06-07T01:02:00.000Z',
    '**Commit:** ccc3221',
    '**Queue Row ID:** q3221',
    '**Notes:** fixed â€” clean',
    '',
    '---',
    '',
  ].join('\n'), pushedAuthority(3221));

  const content = readFileSync(logPath, 'utf8');
  assert.match(content, /## PROMPT #3221 — Mojibake row/);
  assert.match(content, /\*\*Status:\*\* ✅ Shipped/);
  assert.match(content, /\*\*Notes:\*\* fixed — clean/);
  assert.doesNotMatch(content, /âœ…|â€”/);

  rmSync(dir, { recursive: true, force: true });
});

test('appendMainEntry preserves pre-window and b-suffix history unchanged', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const preWindow = [
    '## PROMPT #12 — Pre-window historical row',
    '**Status:** ✅ Shipped',
    '**Date:** 2024-01-01T12:00:00.000Z',
    '**Commit:** old0012',
    '**Notes:** keep this old row verbatim',
    '',
    '---',
    '',
  ].join('\n');
  const bSuffix = [
    '## PROMPT #12b — External suffix row',
    '**Status:** ⚠️ Partial',
    '**Date:** 2024-01-02T12:00:00.000Z',
    '**Commit:** old012b',
    '**Notes:** keep this b-suffix row verbatim',
    '',
    '---',
    '',
  ].join('\n');
  writeFileSync(logPath, `# Completion Log — Test\n\n${preWindow}${bSuffix}`, 'utf8');

  completionLog.appendMainEntry(logPath, [
    '## PROMPT #3222 — New row',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-06-07T01:03:00.000Z',
    '**Commit:** ddd3222',
    '**Notes:** new row only',
    '',
    '---',
    '',
  ].join('\n'));

  const content = readFileSync(logPath, 'utf8');
  assert.ok(content.includes(preWindow));
  assert.ok(content.includes(bSuffix));
  assert.match(content, /## PROMPT #3222 — New row/);

  rmSync(dir, { recursive: true, force: true });
});

test('patchIndexRowCommit fills a missing commit but never overwrites a real one', () => {
  const row = (commit) => `| #2894 | ✅ | Quota drawer: full design pass | ${commit} | 2026-06-01 |`;
  const idx = (commit) => [
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '| #2895 | ✅ | Later prompt | abc1234 | 2026-06-01 |',
    row(commit),
    '| #289 | ✅ | Older unrelated | beef999 | 2026-05-30 |',
  ].join('\n');

  // none → patched
  const patched = completionLog.patchIndexRowCommit(idx('none'), '2894', '469d2311');
  assert.ok(patched.includes(row('469d2311')), 'none should be replaced with the real hash');
  assert.ok(patched.includes('| #2895 | ✅ | Later prompt | abc1234 |'), 'other rows untouched');
  assert.ok(patched.includes('| #289 | ✅ | Older unrelated | beef999 |'), '#289 not clobbered by #2894 patch');

  // pending → patched
  assert.ok(completionLog.patchIndexRowCommit(idx('pending'), '2894', '469d2311').includes('469d2311'));

  // already real → no-op (returns null)
  assert.equal(completionLog.patchIndexRowCommit(idx('aaaa111'), '2894', '469d2311'), null);
  // missing row → null
  assert.equal(completionLog.patchIndexRowCommit(idx('none'), '9999', '469d2311'), null);

  // A no-commit ⚠️ Partial row upgrades to Shipped when its real commit is filled.
  const partialEmoji = '| #2894 | ⚠️ | Quota drawer | none | 2026-06-01 |';
  const fixedEmoji = completionLog.patchIndexRowCommit(partialEmoji, '2894', '469d2311');
  assert.ok(fixedEmoji.includes('| #2894 | ✅ | Quota drawer | 469d2311 | 2026-06-01 |'), `got: ${fixedEmoji}`);
  const partialWord = '| #2894 | Partial | Quota drawer | pending | 2026-06-01 |';
  const fixedWord = completionLog.patchIndexRowCommit(partialWord, '2894', '469d2311');
  assert.ok(fixedWord.includes('| #2894 | Shipped | Quota drawer | 469d2311 | 2026-06-01 |'), `got: ${fixedWord}`);
});

test('patchArchiveBlockCommit fills a missing **Commit:** but never overwrites a real one', () => {
  const block = (commit) => [
    '## PROMPT #2894 — Quota drawer',
    '**Status:** ✅ Shipped',
    `**Commit:** ${commit}`,
    '**Notes:** design pass',
    '',
  ].join('\n');
  assert.ok(completionLog.patchArchiveBlockCommit(block('none'), '2894', '469d2311').includes('**Commit:** 469d2311'));
  assert.equal(completionLog.patchArchiveBlockCommit(block('cafe123'), '2894', '469d2311'), null);
});

test('deleteCompletionLogEntry removes compact index rows and archive entries together', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const archivePath = join(dir, 'COMPLETION_LOG.archive.md');
  writeFileSync(logPath, [
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '<!-- Format: | #N | status | description | commit | date | -->',
    '',
    '| #21 | ✅ | Keep this entry | 1234567 | 2026-05-03 |',
    '| #20 | ⚠️ | Delete this entry | 7654321 | 2026-05-02 |',
    '',
    '<!-- ORBIT_EXTERNAL_CHANGES_START -->',
    '## External Changes',
    '<!-- Commits that touched this project but were not queued via Orbit -->',
    '',
    '| Commit | Description | Date | Source |',
    '|--------|-------------|------|--------|',
    '| abc1234 | External | 2026-05-01 | orbit |',
    '',
  ].join('\n'));
  writeFileSync(archivePath, [
    '# Completion Log — Test',
    '',
    '## PROMPT #21 — Keep this entry',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-03T12:00:00.000Z',
    '**Commit:** 1234567',
    '**Notes:** keep notes',
    '',
    '---',
    '',
    '## PROMPT #20 — Delete this entry',
    '**Status:** ⚠️ Partial',
    '**Date:** 2026-05-02T12:00:00.000Z',
    '**Commit:** 7654321',
    '**Notes:** delete notes',
    '',
    '---',
    '',
  ].join('\n'));

  const result = completionLog.deleteCompletionLogEntry(logPath, '20');
  assert.equal(result.changed, true);
  const main = readFileSync(logPath, 'utf8');
  const archive = readFileSync(archivePath, 'utf8');
  assert.match(main, /\| #21 \| ✅ \| Keep this entry \| 1234567 \| 2026-05-03 \|/);
  assert.doesNotMatch(main, /\| #20 \|/);
  assert.match(archive, /## PROMPT #21 — Keep this entry/);
  assert.doesNotMatch(archive, /## PROMPT #20 — Delete this entry/);
  assert.match(main, /<!-- ORBIT_EXTERNAL_CHANGES_START -->/);

  rmSync(dir, { recursive: true, force: true });
});

test('updateCompletionLogEntry edits compact index rows and archive entries together', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const archivePath = join(dir, 'COMPLETION_LOG.archive.md');
  writeFileSync(logPath, [
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '<!-- Format: | #N | status | description | commit | date | -->',
    '',
    '| #31 | ❌ | Old compact entry | 9876543 | 2026-05-04 |',
    '',
  ].join('\n'));
  writeFileSync(archivePath, [
    '# Completion Log — Test',
    '',
    '## PROMPT #31 — Old compact entry',
    '**Status:** ❌ Failed',
    '**Date:** 2026-05-04T12:00:00.000Z',
    '**Commit:** 9876543',
    '**Notes:** old compact notes',
    '',
    '---',
    '',
  ].join('\n'));

  const result = completionLog.updateCompletionLogEntry(logPath, '31', {
    description: 'New compact title',
    status: 'Shipped',
    commit: '112233445566',
  });

  assert.equal(result.changed, true);
  const main = readFileSync(logPath, 'utf8');
  const archive = readFileSync(archivePath, 'utf8');
  assert.match(main, /\| #31 \| ✅ \| New compact title \| 112233445566 \| 2026-05-04 \|/);
  assert.match(archive, /## PROMPT #31 — New compact title/);
  assert.match(archive, /\*\*Status:\*\*\s*✅ Shipped/);
  assert.match(archive, /\*\*Commit:\*\*\s*112233445566/);

  rmSync(dir, { recursive: true, force: true });
});

test('updateCompletionLogEntry matches compact rows by exact prompt number field', () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  writeFileSync(logPath, [
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '<!-- Format: | #N | status | description | commit | date | -->',
    '',
    '| #1985 | ✅ | Target entry | abc1985 | 2026-05-14 |',
    '| #19850 | ✅ | Must stay put | abc9850 | 2026-05-14 |',
    '',
  ].join('\n'));

  const result = completionLog.updateCompletionLogEntry(logPath, '1985', {
    description: 'Updated target',
    status: 'Partial',
    commit: 'def1985',
  });

  assert.equal(result.changed, true);
  const main = readFileSync(logPath, 'utf8');
  assert.match(main, /\| #1985 \| ⚠️ \| Updated target \| def1985 \| 2026-05-14 \|/);
  assert.match(main, /\| #19850 \| ✅ \| Must stay put \| abc9850 \| 2026-05-14 \|/);

  rmSync(dir, { recursive: true, force: true });
});

test('buildCompletionNotes extracts structured completion report (SUMMARY preferred over NOTES) and ignores raw stdout', () => {
  const stdout = [
    '{"type":"debug","aggregated_output":"raw SQL SELECT * FROM secrets"}',
    'Traceback (most recent call last):',
    '<completion_report>',
    'STATUS: Shipped',
    'SUMMARY: Fixed the completion writer.',
    'FILES: src/completion-log.js',
    'COMMIT: abc1234',
    'NOTES: Clean notes only.',
    '</completion_report>',
    'more raw output that must be ignored',
  ].join('\n');

  // #4748: the report SUMMARY is the user-facing note; NOTES only backfills when SUMMARY is absent.
  assert.equal(completionLog.buildCompletionNotes({ sessionResult: stdout }), 'Fixed the completion writer.');
});

test('buildCompletionNotes extracts structured completion report buried in a JSON turn object', () => {
  const stdout = JSON.stringify({
    type: 'item.completed',
    item: {
      id: 'turn-441',
      type: 'agent_message',
      text: [
        'prefix noise',
        '<completion_report>',
        'STATUS: Shipped',
        'SUMMARY: Fixed the completion writer.',
        'FILES: src/completion-log.js',
        'COMMIT: abc1234',
        'NOTES: Clean notes only.',
        '</completion_report>',
        'suffix noise',
      ].join('\n'),
    },
  });

  // #4748: SUMMARY wins over NOTES here too.
  assert.equal(completionLog.buildCompletionNotes({ sessionResult: stdout }), 'Fixed the completion writer.');
});

test('parseCompletionReport accepts minor key typos and truncates long notes', () => {
  const longNotes = 'x'.repeat(2100);
  const parsed = completionLog.parseCompletionReport([
    '<completion_report>',
    'STATU: Shipped',
    'SUMARY: Done.',
    'FILES: src/completion-log.js',
    'COMIT: abc1234',
    `NOTES: ${longNotes}`,
    '</completion_report>',
  ].join('\n'));

  assert.equal(parsed.found, true);
  assert.equal(parsed.partial, true);
  assert.equal(parsed.report.STATUS, 'Shipped');
  assert.equal(parsed.report.COMMIT, 'abc1234');
  assert.equal(parsed.notes.length, 2000);
  assert.match(parsed.notes, /\.\.\.$/);
});

test('parseCompletionReport strips timestamped prompt-log prefixes before parsing', () => {
  const parsed = completionLog.parseCompletionReport([
    '[13:34:48] [stdout] <completion_report>',
    '[13:34:48] [stdout] STATUS: Shipped',
    '[13:34:48] [stdout] SUMMARY: Capture and restore the scrollTop of the .bench-scroll container.',
    '[13:34:48] [stdout] FILES: src/modules/benchmark-mode.js, src/modules/benchmark-mode.smoke.test.js',
    '[13:34:48] [stdout] COMMIT: 0ee200b1b48dfe7febbe40079b1f863d33b6ca6a',
    '[13:34:48] [stdout] NOTES: none',
    '[13:34:48] [stdout] TOKENS: unknown',
    '[13:34:48] [stdout] </completion_report>',
  ].join('\n'));

  assert.equal(parsed.found, true);
  assert.equal(parsed.partial, false);
  assert.equal(parsed.report.STATUS, 'Shipped');
  assert.equal(parsed.report.SUMMARY, 'Capture and restore the scrollTop of the .bench-scroll container.');
  assert.equal(parsed.report.FILES, 'src/modules/benchmark-mode.js, src/modules/benchmark-mode.smoke.test.js');
  assert.equal(parsed.report.COMMIT, '0ee200b1b48dfe7febbe40079b1f863d33b6ca6a');
  assert.equal(parsed.report.NOTES, 'none');
  assert.equal(parsed.tokens.outputTokens, null);
});

test('parseCompletionReport rejects literal completion-report template leakage', () => {
  const parsed = completionLog.parseCompletionReport([
    '<completion_report>',
    'STATUS: Shipped (Write exactly one of: Shipped, Partial, or Failed; no brackets)',
    'SUMMARY: Implement feature X and fix bug Y',
    'FILES: src/components/Button.jsx, src/utils/helpers.js',
    'COMMIT: 8a4b2c1d',
    'NOTES: (Replace this with the actual notes)',
    '</completion_report>',
  ].join('\n'));

  assert.equal(parsed.found, true);
  assert.equal(parsed.partial, true);
  assert.equal(parsed.trusted, false);
  assert.equal(parsed.templateLeak, true);
  assert.deepEqual(parsed.report, {});
  assert.equal(parsed.rawReport.STATUS, 'Shipped (Write exactly one of: Shipped, Partial, or Failed; no brackets)');
  assert.doesNotMatch(parsed.notes, /Implement feature X|Button\.jsx|8a4b2c1d|Replace this/i);
});

test('parseCompletionReport rate-limits repeated partial parse logs and emits a rollup after the window', () => {
  const messages = [];
  let now = 1_000;
  completionLog.__resetCompletionReportParseLogThrottleForTests();
  completionLog.__setCompletionReportParseLogSinkForTests(message => messages.push(message));
  completionLog.__setCompletionReportParseNowForTests(() => now);

  const partialReport = [
    '<completion_report>',
    'STATU: Shipped',
    'SUMARY: Done.',
    'FILES: src/completion-log.js',
    'COMIT: abc1234',
    'NOTES: burst test',
    '</completion_report>',
  ].join('\n');

  try {
    for (let i = 0; i < 100; i++) {
      now += 250;
      const parsed = completionLog.parseCompletionReport(partialReport);
      assert.equal(parsed.partial, true);
    }

    assert.equal(messages.length, 1, 'only the first partial parse should log inside the window');
    assert.match(messages[0], /partial completion_report parse/);

    now += 60_001;
    const parsedAfterWindow = completionLog.parseCompletionReport(partialReport);
    assert.equal(parsedAfterWindow.partial, true);

    assert.equal(messages.length, 3, 'window rollover should emit a rollup and the next detail line');
    assert.match(messages[1], /suppressed 99 similar partial-parse logs/);
    assert.match(messages[2], /partial completion_report parse/);
  } finally {
    completionLog.__resetCompletionReportParseLogThrottleForTests();
  }
});

test('buildCompletionNotes falls back to the fixed missing-report message when report is missing', () => {
  const stdout = ['one', 'two', 'three', 'four', 'five', 'six'].join('\n');
  const notes = completionLog.buildCompletionNotes({ sessionResult: stdout });

  assert.equal(notes, '[Agent did not produce a structured completion report]');
});

test('extractCodexSummary ignores interleaved noise, partial JSON, and extracts message plus verified patch files', () => {
  const dir = makeTempDir();
  writeFileSync(join(dir, 'src-completion-log.js'), 'export const ok = true;\n');
  const stdout = [
    'PowerShell preamble that is not JSON',
    JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'function_call',
        name: 'apply_patch',
        call_id: 'patch-1',
        arguments: [
          '*** Begin Patch',
          '*** Update File: src-completion-log.js',
          '@@',
          '-old',
          '+new',
          '*** End Patch',
        ].join('\n'),
      },
    }),
    '{"type":"item.completed","item":{"type":"function_call","name":"apply_patch"',
    JSON.stringify({ type: 'function_call_output', call_id: 'patch-1', output: 'Success. Updated the following files.' }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'agent_message',
        text: 'Updated completion-log extraction and verified the changed file path.',
      },
    }),
  ].join('\n');

  const notes = completionLog.extractCodexSummary(stdout, { cwd: dir });
  assert.equal(notes, 'Updated completion-log extraction and verified the changed file path.\nFiles changed: src-completion-log.js.');
  rmSync(dir, { recursive: true, force: true });
});

test('extractCodexSummary skips execution narration and keeps an earlier substantive summary', () => {
  const stdout = [
    JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'agent_message',
        text: 'Updated the completion note fallback and verified the targeted regression test.',
      },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'agent_message',
        text: "PowerShell rejected the chained command syntax so I'm re-running the check in a different way.",
      },
    }),
  ].join('\n');

  assert.equal(
    completionLog.extractCodexSummary(stdout, { maxLength: 500 }),
    'Updated the completion note fallback and verified the targeted regression test.',
  );
});

test('buildCompletionNotes extracts useful Codex reasoning but leaves non-Codex fallback unchanged', () => {
  const stdout = [
    'stderr noise',
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Updated the completion writer and verified the targeted parser tests.' } }),
  ].join('\n');

  assert.equal(
    completionLog.buildCompletionNotes({ sessionResult: stdout, runner: 'codex' }),
    'Updated the completion writer and verified the targeted parser tests.',
  );
  assert.equal(completionLog.buildCompletionNotes({ sessionResult: stdout }), '[Agent did not produce a structured completion report]');
});

test('buildCompletionNotes rejects Codex boilerplate and extracts explicit summary sections', () => {
  const stdout = [
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Run completed. See orbit.log for full output.' } }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'agent_message',
        text: [
          'Summary: Replaced the notes fallback with structured Codex extraction.',
          'Verified parser and completion-log stress tests.',
          'FILES: src/completion-log.js',
        ].join('\n'),
      },
    }),
  ].join('\n');

  assert.equal(
    completionLog.buildCompletionNotes({ sessionResult: stdout, runner: 'codex' }),
    'Replaced the notes fallback with structured Codex extraction.\nVerified parser and completion-log stress tests.',
  );
});

test('buildCompletionNotes extracts explicit Codex commit lines', () => {
  const stdout = [
    JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'agent_message',
        text: 'fix: preserve useful completion notes for Codex queue runs',
      },
    }),
  ].join('\n');

  assert.equal(
    completionLog.buildCompletionNotes({ sessionResult: stdout, runner: 'codex' }),
    'fix: preserve useful completion notes for Codex queue runs',
  );
});

test('parseCompletionEntriesAsync flags boilerplate notes without rejecting entries', async () => {
  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  writeFileSync(logPath, [
    '# Completion Log — Test',
    '',
    '## PROMPT #42 — Boilerplate notes',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-20T12:00:00.000Z',
    '**Commit:** abc1234',
    '**Notes:** Done',
    '',
    '---',
    '',
    '## PROMPT #43 — Useful notes',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-20T12:30:00.000Z',
    '**Commit:** def5678',
    '**Notes:** Replaced the notes placeholder with a parser-side quality flag.',
    '',
    '---',
    '',
  ].join('\n'));

  const entries = await parser.parseCompletionEntriesAsync(logPath, 0);
  const boilerplate = entries.find(entry => entry.number === '42');
  const useful = entries.find(entry => entry.number === '43');

  assert.equal(boilerplate.lowQualityNotes, true);
  assert.equal(useful.lowQualityNotes, undefined);

  rmSync(dir, { recursive: true, force: true });
});

test('patchCompletionLogAuthoritativeModel overwrites divergent agent report and preserves it once', () => {
  const content = [
    '## PROMPT #2868 — Model divergence',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-31T12:00:00.000Z',
    '**Commit:** abc1234',
    '**Model:** Gemini 2.5 Flash',
    '**Notes:** example notes',
    '',
    '---',
    '',
  ].join('\n');

  const first = completionLog.patchCompletionLogAuthoritativeModel(content, '2868', 'gemini-3.5-flash');
  assert.equal(first.changed, true);
  assert.equal(first.oldModel, 'Gemini 2.5 Flash');
  assert.equal(first.reportedModel, 'Gemini 2.5 Flash');
  assert.equal(first.reportedModelAdded, true);
  assert.match(first.content, /\*\*Model:\*\* gemini-3\.5-flash/);
  assert.match(first.content, /\*\*Reported model:\*\* Gemini 2\.5 Flash/);

  const second = completionLog.patchCompletionLogAuthoritativeModel(first.content, '2868', 'gemini-3.5-flash');
  assert.equal(second.changed, false);
  assert.equal(second.reportedModelAdded, false);
  assert.equal((first.content.match(/\*\*Model:\*\*/g) || []).length, 1);
  assert.equal((first.content.match(/\*\*Reported model:\*\*/g) || []).length, 1);

  const dir = makeTempDir();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  writeFileSync(logPath, first.content);
  const parsed = parser.parseCompletionEntries(logPath, 1)[0];
  assert.equal(parsed.model, 'gemini-3.5-flash');
  assert.equal(parsed.reportedModel, 'Gemini 2.5 Flash');
  rmSync(dir, { recursive: true, force: true });
});

test('patchCompletionLogAuthoritativeModel ignores friendly formatting differences', () => {
  const content = [
    '## PROMPT #1 — Same model',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-31T12:00:00.000Z',
    '**Commit:** abc1234',
    '**Model:** Gemini 3.5 Flash',
    '**Notes:** example notes',
    '',
    '---',
  ].join('\n');

  const result = completionLog.patchCompletionLogAuthoritativeModel(content, '1', 'gemini-3.5-flash');
  assert.equal(result.changed, true);
  assert.equal(result.reportedModelAdded, false);
  assert.match(result.content, /\*\*Model:\*\* gemini-3\.5-flash/);
  assert.doesNotMatch(result.content, /\*\*Reported model:\*\*/);
});

test('patchCompletionLogAuthoritativeModel preserves mini as a real model variant', () => {
  const content = [
    '## PROMPT #2 — Mini differs',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-31T12:00:00.000Z',
    '**Commit:** abc1234',
    '**Model:** GPT-5',
    '**Notes:** example notes',
    '',
    '---',
  ].join('\n');

  const result = completionLog.patchCompletionLogAuthoritativeModel(content, '2', 'gpt-5.4-mini');
  assert.equal(result.reportedModelAdded, true);
  assert.match(result.content, /\*\*Reported model:\*\* GPT-5/);
});

test('patchCompletionLogAuthoritativeModel inserts missing model without divergence', () => {
  const content = [
    '## PROMPT #3 — Missing model',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-31T12:00:00.000Z',
    '**Commit:** abc1234',
    '**Notes:** example notes',
    '',
    '---',
  ].join('\n');

  const result = completionLog.patchCompletionLogAuthoritativeModel(content, '3', 'gpt-5');
  assert.equal(result.changed, true);
  assert.equal(result.reportedModelAdded, false);
  assert.match(result.content, /\*\*Commit:\*\* abc1234\n\*\*Model:\*\* gpt-5\n\*\*Notes:\*\*/);
});

test('patchCompletionLogAuthoritativeModel treats vendor and qualifier noise as equal', () => {
  for (const reported of ['google/gemini-3.5-flash', 'gemini-3.5-flash (Medium)', 'gemini-3.5-flash preview']) {
    const content = [
      '## PROMPT #4 — Messy equal',
      '**Status:** ✅ Shipped',
      '**Date:** 2026-05-31T12:00:00.000Z',
      '**Commit:** abc1234',
      `**Model:** ${reported}`,
      '**Notes:** example notes',
      '',
      '---',
    ].join('\n');

    const result = completionLog.patchCompletionLogAuthoritativeModel(content, '4', 'gemini-3.5-flash');
    assert.equal(result.reportedModelAdded, false, reported);
    assert.doesNotMatch(result.content, /\*\*Reported model:\*\*/);
  }
});

test('patchCompletionLogAuthoritativeModel scopes labels exactly', () => {
  const content = [
    '## PROMPT #2868 — Target',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-31T12:00:00.000Z',
    '**Commit:** abc1234',
    '**Model:** Gemini 2.5 Flash',
    '**Notes:** target notes',
    '',
    '---',
    '',
    '## PROMPT #2868a — Neighbor',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-31T12:00:00.000Z',
    '**Commit:** def5678',
    '**Model:** Gemini 2.5 Flash',
    '**Notes:** neighbor notes',
    '',
    '---',
  ].join('\n');

  const result = completionLog.patchCompletionLogAuthoritativeModel(content, '2868', 'gemini-3.5-flash');
  assert.match(result.content, /## PROMPT #2868 — Target[\s\S]*?\*\*Model:\*\* gemini-3\.5-flash/);
  assert.match(result.content, /## PROMPT #2868a — Neighbor[\s\S]*?\*\*Model:\*\* Gemini 2\.5 Flash/);
});

test('extractCodexSummary does not report files for failed patches', () => {
  const dir = makeTempDir();
  writeFileSync(join(dir, 'src-completion-log.js'), 'export const ok = true;\n');
  const stdout = [
    JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'function_call',
        name: 'apply_patch',
        call_id: 'patch-2',
        arguments: [
          '*** Begin Patch',
          '*** Update File: src-completion-log.js',
          '@@',
          '-old',
          '+new',
          '*** End Patch',
        ].join('\n'),
      },
    }),
    JSON.stringify({ type: 'function_call_output', call_id: 'patch-2', output: 'error: invalid patch' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Patch failed cleanly and no changed files were reported.' } }),
  ].join('\n');

  assert.equal(completionLog.extractCodexSummary(stdout, { cwd: dir }), 'Patch failed cleanly and no changed files were reported.');
  rmSync(dir, { recursive: true, force: true });
});
