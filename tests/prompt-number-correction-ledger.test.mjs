// Stress suite for the repository-local prompt-number correction ledger (#6478).
//
// Covers: ~/.orbit wipe + clean restart, stale/reconnecting authority nodes,
// foreign-project commits, wrong high assignments, duplicate canonical
// completions, cancelled/partial records, suffixed labels, projection rebuilds
// and direct lookups, simultaneous project restoration, and ledger validation
// failures / conflicting corrections.
//
// Isolation: every fixture lives in a fresh tmpdir; no real queue.db and no
// real project completion log is ever touched. DB-dependent mirror tests use a
// minimal in-memory stub so the suite also runs under plain `node --test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import {
  PROMPT_NUMBER_CORRECTION_LEDGER_SCHEMA_VERSION,
  canonicalizePromptNumberLabel,
  emptyPromptNumberCorrectionLedger,
  inventoryPromptNumberCorrectionRepair,
  mergePromptNumberCorrectionLedgers,
  normalizePromptNumberCorrectionEntry,
  projectPromptNumberCorrectionState,
  readPromptNumberCorrectionMirror,
  rebuildPromptNumberCorrectionMirror,
  resetPromptNumberCorrectionLedgerCacheForTests,
  validatePromptNumberCorrectionLedger,
  writePromptNumberCorrectionLedger,
} from '../src/prompt-number-correction-ledger.js';
import {
  computeRepoSharedPromptNumberFloor,
  inspectRepoSharedPromptNumberSources,
  readRepoSharedPromptNumberSources,
  seedProjectNextPromptNumber,
} from '../src/prompt-number-repo-floor.js';
import { buildProjection } from '../src/completion-projection.js';
import { computePromptNumberFloor } from '../src/prompt-number-core.js';

const testRoot = join(tmpdir(), `orbit-correction-ledger-${randomUUID()}`);
mkdirSync(testRoot, { recursive: true });
process.on('exit', () => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
});

// ── Fixture helpers ──────────────────────────────────────────────────────────

function hash(seed, length = 40) {
  return String(seed).padEnd(length, '0').slice(0, length);
}

function projectDir(name) {
  const dir = join(testRoot, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writeLedger(dir, corrections, extra = {}) {
  const contextDir = join(dir, 'context');
  mkdirSync(contextDir, { recursive: true });
  writeFileSync(join(contextDir, 'prompt-number-corrections.json'), JSON.stringify({
    schemaVersion: PROMPT_NUMBER_CORRECTION_LEDGER_SCHEMA_VERSION,
    project: extra.project || null,
    updatedAt: '2026-08-17T00:00:00.000Z',
    corrections,
  }, null, 2), 'utf8');
}

function writeLog(dir, numbers) {
  const lines = ['# Completion Log — fixture'];
  for (const [number, summary] of numbers) {
    lines.push('', `## PROMPT #${number} — ${summary || 'fixture'}`);
    lines.push('**Status:** ✅ Shipped');
    lines.push(`**Commit:** ${hash(number)}`);
  }
  writeFileSync(join(dir, 'COMPLETION_LOG.md'), lines.join('\n'), 'utf8');
}

function commitFixture(number, subject = null, seed = null) {
  return {
    hash: hash(seed ?? number),
    message: subject || `[Fixture] Prompt #${number} — fixture ship`,
    committedAt: `2026-07-${String((Number(number) % 27) + 1).padStart(2, '0')}T00:00:00Z`,
    author: 'fixture',
  };
}

function gitLines(lines) {
  return lines.map(([h, subject]) => `${h}\x1f${subject}`).join('\n');
}

/** Minimal in-memory SQLite stub covering the mirror module's usage. */
function memoryDb() {
  const rows = [];
  const db = {
    exec: () => {},
    prepare: (sql) => {
      const insert = /^\s*INSERT\s+INTO\s+prompt_number_corrections/i.test(sql);
      const del = /^\s*DELETE\s+FROM\s+prompt_number_corrections\s+WHERE\s+project\s*=\s*\?/i.test(sql);
      const select = /^\s*SELECT\s+\*\s+FROM\s+prompt_number_corrections\s+WHERE\s+project\s*=\s*\?\s+ORDER\s+BY\s+correction_id\s+ASC/i.test(sql);
      return {
        run: (...args) => {
          if (del) {
            for (let i = rows.length - 1; i >= 0; i -= 1) {
              if (rows[i].project === args[0]) rows.splice(i, 1);
            }
            return { changes: 1 };
          }
          if (insert) {
            rows.push({
              correction_id: args[0], project: args[1], disposition: args[2],
              from_label: args[3], to_label: args[4], range_start: args[5],
              range_end: args[6], identity_json: args[7], reason: args[8],
              recorded_at: args[9], source: args[10], legacy: args[11],
            });
            return { changes: 1 };
          }
          return { changes: 0 };
        },
        all: (...args) => (select ? rows.filter(row => row.project === args[0]) : []),
        get: (...args) => (select ? rows.find(row => row.project === args[0]) : undefined),
      };
    },
  };
  return { db, rows };
}

function wipedClone(projectConfig, { nextPromptNumber = null } = {}) {
  // Simulates a node whose ~/.orbit was deleted: same repo path, no legacy
  // renumberMap / suppressedNumberRanges / counter.
  const clone = {
    ...projectConfig,
    renumberMap: undefined,
    suppressedNumberRanges: undefined,
  };
  if (nextPromptNumber !== null) clone.nextPromptNumber = nextPromptNumber;
  else delete clone.nextPromptNumber;
  return clone;
}

// ── Validation, merge, and import semantics ─────────────────────────────────

test('ledger validation rejects unknown dispositions, bad versions, duplicate ids, and empty identities', () => {
  const badDisposition = validatePromptNumberCorrectionLedger({
    schemaVersion: 1,
    corrections: [{ id: 'x', type: 'nonsense', from: '1', identity: { labels: ['1'] } }],
  });
  assert.equal(badDisposition.valid, false);
  assert.match(badDisposition.errors.join(' '), /unknown disposition/);

  const badVersion = validatePromptNumberCorrectionLedger({ schemaVersion: 99, corrections: [] });
  assert.equal(badVersion.valid, false);
  assert.match(badVersion.errors.join(' '), /newer than this build supports/);

  const duplicateIds = validatePromptNumberCorrectionLedger({
    schemaVersion: 1,
    corrections: [
      { id: 'dup', type: 'void', from: '5', identity: { labels: ['5'] } },
      { id: 'dup', type: 'void', from: '6', identity: { labels: ['6'] } },
    ],
  });
  assert.equal(duplicateIds.valid, false);
  assert.match(duplicateIds.errors.join(' '), /duplicate correction id/);

  const emptyIdentity = validatePromptNumberCorrectionLedger({
    schemaVersion: 1,
    corrections: [{ id: 'no-evidence', type: 'void', from: '5' }],
  });
  assert.equal(emptyIdentity.valid, false);
  assert.match(emptyIdentity.errors.join(' '), /identifies no evidence/);

  assert.equal(validatePromptNumberCorrectionLedger({
    schemaVersion: 1,
    corrections: [{ id: 'ok', type: 'renumber', from: '10', to: '2', identity: { labels: ['10'] } }],
  }).valid, true);
});

test('conflicting corrections for the same identity are surfaced, deterministic, and never guessed', () => {
  const merged = mergePromptNumberCorrectionLedgers([
    {
      schemaVersion: 1,
      corrections: [{ id: 'a', type: 'renumber', from: '100', to: '50', identity: { labels: ['100'] } }],
    },
    {
      schemaVersion: 1,
      corrections: [{ id: 'b', type: 'renumber', from: '100', to: '60', identity: { labels: ['100'] } }],
    },
  ]);
  assert.equal(merged.conflicts.length, 1);
  assert.equal(merged.conflicts[0].kept.to, '50', 'earlier document wins deterministically');
  assert.equal(merged.conflicts[0].dropped.to, '60');
  const state = { ledger: merged.ledger };
  assert.equal(canonicalizePromptNumberLabel('100', merged.ledger).number, '50');

  // A label with no correction passes through unchanged — never guessed.
  assert.equal(canonicalizePromptNumberLabel('77777', merged.ledger).number, '77777');
});

test('legacy config renumberMap / suppressedNumberRanges import as backward-compatible corrections', () => {
  resetPromptNumberCorrectionLedgerCacheForTests();
  const dir = projectDir('legacy-import');
  const config = {
    slug: 'studioanchor-store',
    path: dir,
    renumberMap: { '2567': '0', '2568a': '16b', '2573a': '40a' },
    suppressedNumberRanges: [[3800, 3802]],
  };
  const state = projectPromptNumberCorrectionState(config);
  assert.deepEqual(state.renumberMap, { '2568a': '16b', '2573a': '40a' }, 'retire-to-zero is not a display renumber');
  assert.deepEqual(state.suppressedRanges, [[2567, 2567], [3800, 3802]]);
  assert.equal(state.legacyImported, 4, 'three renumber map entries + one suppressed range');
  assert.equal(canonicalizePromptNumberLabel('2567', state.ledger).voided, true);
  assert.equal(canonicalizePromptNumberLabel('2568a', state.ledger).number, '16b');
  assert.equal(canonicalizePromptNumberLabel('1234', state.ledger).number, '1234');
});

// ── The required portfolio fixtures ─────────────────────────────────────────

test('HereForIt #1594 canonicalizes to #1231 and #3800-#3802 stay void/suppressed — including after a ~/.orbit wipe', () => {
  resetPromptNumberCorrectionLedgerCacheForTests();
  const dir = projectDir('hereforit');
  writeLedger(dir, [
    { id: 'hereforit-1594', type: 'renumber', from: '1594', to: '1231', identity: { labels: ['1594'] }, reason: 'audit: leaked foreign-sequence number', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
    { id: 'hereforit-3800-3802', type: 'suppress-only', from: '3800', to: null, range: [3800, 3802], identity: { labels: [] }, reason: 'audit: phantom assignments', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
  ]);
  writeLog(dir, [
    ['1230', 'last good ship'],
    ['1594', 'wrong high number'],
    ['3800', 'phantom'],
    ['3801', 'phantom'],
    ['3802', 'phantom'],
  ]);
  const config = { slug: 'hereforit', path: dir, completion_log: 'COMPLETION_LOG.md' };

  const first = projectPromptNumberCorrectionState(config);
  assert.equal(canonicalizePromptNumberLabel('1594', first.ledger).number, '1231');
  assert.equal(canonicalizePromptNumberLabel('3801', first.ledger).number, '3801');
  const floor = computeRepoSharedPromptNumberFloor(config, { readGitSubjects: () => '' });
  assert.equal(floor, 1232, 'floor = canonical head + 1; wrong #1594 and phantom #3800-#3802 cannot inflate it');
  assert.equal(seedProjectNextPromptNumber({ ...config }, { readGitSubjects: () => '' }), 1232);

  // A wiped node (fresh config, no legacy keys) rebuilds the identical state.
  const wiped = wipedClone(config);
  const rebuilt = projectPromptNumberCorrectionState(wiped);
  assert.equal(canonicalizePromptNumberLabel('1594', rebuilt.ledger).number, '1231');
  assert.equal(computeRepoSharedPromptNumberFloor(wiped, { readGitSubjects: () => '' }), 1232);
  assert.equal(seedProjectNextPromptNumber(wiped, { readGitSubjects: () => '' }), 1232);

  // Projection feed: #1231 visible; #1594 / #3800-#3802 absent.
  const entries = buildProjection({
    commits: [commitFixture(1594, '[HereForIt] Prompt #1594 — wrong stamp')],
    promptRows: [],
    slug: 'hereforit',
    suppressedRanges: rebuilt.suppressedRanges,
    renumberMap: rebuilt.renumberMap,
  });
  assert.equal(entries.some(e => e.number === '1231'), true);
  assert.equal(entries.some(e => e.number === '1594'), false);
  const phantom = buildProjection({
    commits: [commitFixture(3800, '[HereForIt] Prompt #3800 — phantom')],
    promptRows: [],
    slug: 'hereforit',
    suppressedRanges: rebuilt.suppressedRanges,
    renumberMap: rebuilt.renumberMap,
  });
  assert.equal(phantom.some(e => e.number === '3800'), false);
});

test('Image Studio #898 canonicalizes to #250 and survives config wipe', () => {
  resetPromptNumberCorrectionLedgerCacheForTests();
  const dir = projectDir('imagestudio');
  writeLedger(dir, [
    { id: 'imagestudio-898', type: 'renumber', from: '898', to: '250', identity: { labels: ['898'] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
  ]);
  writeLog(dir, [['249', 'ship'], ['898', 'leaked number']]);
  const config = { slug: 'imagestudio', path: dir, completion_log: 'COMPLETION_LOG.md' };
  assert.equal(computeRepoSharedPromptNumberFloor(config, { readGitSubjects: () => '' }), 251);
  assert.equal(computeRepoSharedPromptNumberFloor(wipedClone(config), { readGitSubjects: () => '' }), 251);
});

test('Store #2567 canonicalizes to #0 (retired) — legacy config map and repository ledger agree', () => {
  resetPromptNumberCorrectionLedgerCacheForTests();
  const dir = projectDir('studioanchor-store');
  writeLog(dir, [
    ['42', 'real ship'],
    ['2567', 'retired wrong stamp'],
  ]);
  // Node A: legacy config only.
  const legacyConfig = { slug: 'studioanchor-store', path: dir, completion_log: 'COMPLETION_LOG.md', renumberMap: { '2567': '0' } };
  const legacyState = projectPromptNumberCorrectionState(legacyConfig);
  assert.equal(canonicalizePromptNumberLabel('2567', legacyState.ledger).voided, true);
  assert.equal(computeRepoSharedPromptNumberFloor(legacyConfig, { readGitSubjects: () => '' }), 43);
  // Node B: repository ledger only (config wiped).
  writeLedger(dir, [
    { id: 'store-2567', type: 'renumber', from: '2567', to: '0', identity: { labels: ['2567'] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
  ]);
  const repoState = projectPromptNumberCorrectionState(wipedClone(legacyConfig));
  assert.equal(canonicalizePromptNumberLabel('2567', repoState.ledger).voided, true);
  assert.equal(computeRepoSharedPromptNumberFloor(wipedClone(legacyConfig), { readGitSubjects: () => '' }), 43);
  const entries = buildProjection({
    commits: [commitFixture(2567, '[Store] Prompt #2567 — retired')],
    promptRows: [],
    slug: 'studioanchor-store',
    suppressedRanges: repoState.suppressedRanges,
    renumberMap: repoState.renumberMap,
  });
  assert.equal(entries.some(e => e.number === '0'), false, 'a retire-to-zero label must never render as #0');
  assert.equal(entries.length, 0);
});

test('Reach #1044 canonicalizes to #359', () => {
  resetPromptNumberCorrectionLedgerCacheForTests();
  const dir = projectDir('studioanchor-reach');
  writeLedger(dir, [
    { id: 'reach-1044', type: 'renumber', from: '1044', to: '359', identity: { labels: ['1044'] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
  ]);
  writeLog(dir, [['358', 'ship'], ['1044', 'leaked number']]);
  const config = { slug: 'studioanchor-reach', display_name: 'Reach', path: dir, completion_log: 'COMPLETION_LOG.md' };
  const state = projectPromptNumberCorrectionState(config);
  assert.equal(canonicalizePromptNumberLabel('1044', state.ledger).number, '359');
  assert.equal(computeRepoSharedPromptNumberFloor(config, { readGitSubjects: () => '' }), 360);
  const entries = buildProjection({
    commits: [commitFixture(1044, '[Reach] Prompt #1044 — leaked stamp')],
    promptRows: [],
    slug: 'studioanchor-reach',
    displayName: 'Reach',
    suppressedRanges: state.suppressedRanges,
    renumberMap: state.renumberMap,
  });
  assert.equal(entries.some(e => e.number === '359'), true);
  assert.equal(entries.some(e => e.number === '1044'), false);
});

test('Worldgen #800-#899 cannot affect or appear above #52', () => {
  resetPromptNumberCorrectionLedgerCacheForTests();
  const dir = projectDir('worldgen');
  writeLedger(dir, [
    { id: 'worldgen-800-899', type: 'suppress-only', from: '800', to: null, range: [800, 899], identity: { labels: [] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
  ]);
  writeLog(dir, [['52', 'real head']]);
  const config = { slug: 'worldgen', path: dir, completion_log: 'COMPLETION_LOG.md' };
  const state = projectPromptNumberCorrectionState(config);
  const floor = computeRepoSharedPromptNumberFloor(config, {
    readGitSubjects: () => gitLines([
      [hash(52), '[Worldgen] Prompt #52 — real'],
      [hash(830), '[Worldgen] Prompt #830 — phantom'],
      [hash(899), '[Worldgen] Prompt #899 — phantom'],
    ]),
  });
  assert.equal(floor, 53, 'phantom band 800-899 cannot raise the allocation floor');
  const entries = buildProjection({
    commits: [commitFixture(52, '[Worldgen] Prompt #52 — real', 52), commitFixture(830, '[Worldgen] Prompt #830 — phantom'), commitFixture(899, '[Worldgen] Prompt #899 — phantom')],
    promptRows: [],
    slug: 'worldgen',
    suppressedRanges: state.suppressedRanges,
    renumberMap: state.renumberMap,
  });
  assert.equal(entries.every(e => Number.parseInt(e.number, 10) <= 52), true, 'nothing suppressed-band may appear above #52');
});

test('Sivants API remains at #227 despite foreign Git labels through #6315', () => {
  resetPromptNumberCorrectionLedgerCacheForTests();
  const dir = projectDir('sivants-api');
  const foreign333 = hash('a333');
  const foreign545 = hash('a545');
  const foreign6315 = hash('a6315');
  const local227 = hash('b227');
  writeLedger(dir, [
    { id: 'sivants-foreign-333', type: 'foreign-project', from: '333', to: null, identity: { commitHashes: [foreign333], labels: ['333'] }, reason: 'Orbit-project commit replicated into this repo', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
    { id: 'sivants-foreign-545', type: 'foreign-project', from: '545', to: null, identity: { commitHashes: [foreign545], labels: ['545'] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
    { id: 'sivants-foreign-6315', type: 'foreign-project', from: '6315', to: null, identity: { commitHashes: [foreign6315], labels: ['6315'] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
  ]);
  writeLog(dir, [['227', 'real head']]);
  const config = { slug: 'sivants-api', path: dir, completion_log: 'COMPLETION_LOG.md' };
  const state = projectPromptNumberCorrectionState(config);
  const gitHistory = () => gitLines([
    [local227, '[Sivants API] Prompt #227 — real ship'],
    [foreign333, '[ORBIT PROMPT #333] — foreign bracket tag'],
    [foreign545, '[Orbit] Prompt #545 — foreign label, ledger hash'],
    [foreign6315, '[Orbit] Prompt #6315 — foreign label, ledger hash'],
  ]);
  const repo = readRepoSharedPromptNumberSources(config, { readGitSubjects: gitHistory });
  assert.deepEqual(repo.gitNums, ['227'], 'only the local label survives canonicalization');
  const floor = computeRepoSharedPromptNumberFloor(config, { readGitSubjects: gitHistory });
  assert.equal(floor, 228, 'foreign labels through #6315 cannot raise the floor past #228');
  assert.equal(seedProjectNextPromptNumber({ ...config }, { readGitSubjects: gitHistory }), 228);

  const entries = buildProjection({
    commits: [
      commitFixture(227, '[Sivants API] Prompt #227 — real ship', 'b227'),
      { hash: foreign333, message: '[ORBIT PROMPT #333] — foreign bracket tag', committedAt: '2026-06-01T00:00:00Z' },
      { hash: foreign545, message: '[Orbit] Prompt #545 — foreign', committedAt: '2026-06-02T00:00:00Z' },
      { hash: foreign6315, message: '[Orbit] Prompt #6315 — foreign', committedAt: '2026-06-03T00:00:00Z' },
    ],
    promptRows: [],
    slug: 'sivants-api',
    suppressedRanges: state.suppressedRanges,
    renumberMap: state.renumberMap,
    foreignCommitHashes: state.foreignCommitHashes,
  });
  const numbers = entries.map(e => e.number);
  assert.deepEqual(numbers.sort(), ['227'], 'projection shows only the local ship');
});

test('wrong high assignments and cancelled/partial records are voided from floor and feed', () => {
  resetPromptNumberCorrectionLedgerCacheForTests();
  const dir = projectDir('void-records');
  writeLedger(dir, [
    { id: 'v-3800', type: 'void', from: '3800', to: null, identity: { labels: ['3800'] }, reason: 'test assignment', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
    { id: 'v-3801', type: 'void', from: '3801', to: null, identity: { labels: ['3801'] }, reason: 'mistaken assignment', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
    { id: 'v-3802', type: 'void', from: '3802', to: null, identity: { labels: ['3802'] }, reason: 'cancelled', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
  ]);
  const config = { slug: 'void-project', path: dir, completion_log: 'COMPLETION_LOG.md' };
  const state = projectPromptNumberCorrectionState(config);
  const floor = computePromptNumberFloor({
    queueNums: ['3800', '3801', '3802', '50'],
    activeNums: ['3801'],
    isSuppressed: n => state.suppressedRanges.some(([a, b]) => n >= a && n <= b),
  });
  assert.equal(floor, 51, 'voided wrong-high rows cannot raise the floor');
  const entries = buildProjection({
    commits: [],
    promptRows: [
      { prompt_number: '3801', status: 'cancelled', project: 'void-project' },
      { prompt_number: '50', status: 'completed', project: 'void-project' },
    ],
    slug: 'void-project',
    suppressedRanges: state.suppressedRanges,
    renumberMap: state.renumberMap,
  });
  assert.equal(entries.some(e => e.number === '3801'), false, 'a cancelled voided row must never appear as a completion');
});

test('duplicate canonical completions merge into one canonical entry', () => {
  resetPromptNumberCorrectionLedgerCacheForTests();
  const dir = projectDir('merge-records');
  writeLedger(dir, [
    { id: 'merge-1594', type: 'merge', from: '1594', to: '1231', identity: { labels: ['1594'] }, reason: 'duplicate evidence for the canonical #1231 completion', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
  ]);
  const config = { slug: 'hereforit', path: dir, completion_log: 'COMPLETION_LOG.md' };
  const state = projectPromptNumberCorrectionState(config);
  assert.equal(canonicalizePromptNumberLabel('1594', state.ledger).number, '1231');
  const entries = buildProjection({
    commits: [
      commitFixture(1231, '[HereForIt] Prompt #1231 — canonical ship', 'canonical'),
      commitFixture(1594, '[HereForIt] Prompt #1594 — duplicate evidence', 'duplicate'),
    ],
    promptRows: [],
    slug: 'hereforit',
    suppressedRanges: state.suppressedRanges,
    renumberMap: state.renumberMap,
  });
  assert.equal(entries.some(e => e.number === '1231'), true);
  assert.equal(entries.some(e => e.number === '1594'), false, 'the wrong record is duplicate evidence, not a separate completion');
});

test('suffixed labels renumber deterministically (2568a → 16b, 2573a → 40a)', () => {
  resetPromptNumberCorrectionLedgerCacheForTests();
  const dir = projectDir('suffixed');
  writeLedger(dir, [
    { id: 's-2568a', type: 'renumber', from: '2568a', to: '16b', identity: { labels: ['2568a'] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
    { id: 's-2573a', type: 'renumber', from: '2573a', to: '40a', identity: { labels: ['2573a'] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
  ]);
  const config = { slug: 'studioanchor-store', path: dir, completion_log: 'COMPLETION_LOG.md' };
  const state = projectPromptNumberCorrectionState(config);
  assert.equal(canonicalizePromptNumberLabel('2568a', state.ledger).number, '16b');
  assert.equal(canonicalizePromptNumberLabel('2573a', state.ledger).number, '40a');
  assert.equal(canonicalizePromptNumberLabel('2573b', state.ledger).number, '2573b', 'unmapped suffixes pass through — never guessed');
  const entries = buildProjection({
    commits: [commitFixture(2568, '[Store] Prompt #2568a — suffixed leak')],
    promptRows: [],
    slug: 'studioanchor-store',
    suppressedRanges: state.suppressedRanges,
    renumberMap: state.renumberMap,
  });
  assert.equal(entries.some(e => e.number === '16b'), true);
  assert.equal(entries.some(e => e.number === '2568a'), false);
});

// ── Projection rebuilds, direct lookups, restoration ────────────────────────

test('projection rebuilds and direct lookups produce the same canonical feed', () => {
  resetPromptNumberCorrectionLedgerCacheForTests();
  const dir = projectDir('rebuild');
  writeLedger(dir, [
    { id: 'r-1044', type: 'renumber', from: '1044', to: '359', identity: { labels: ['1044'] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
    { id: 'r-band', type: 'suppress-only', from: '800', to: null, range: [800, 899], identity: { labels: [] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
  ]);
  const config = { slug: 'studioanchor-reach', display_name: 'Reach', path: dir, completion_log: 'COMPLETION_LOG.md' };
  const state = projectPromptNumberCorrectionState(config);
  const build = () => buildProjection({
    commits: [
      commitFixture(1044, '[Reach] Prompt #1044 — leaked'),
      commitFixture(830, '[Reach] Prompt #830 — phantom'),
    ],
    promptRows: [],
    slug: 'studioanchor-reach',
    displayName: 'Reach',
    suppressedRanges: state.suppressedRanges,
    renumberMap: state.renumberMap,
  });
  const firstBuild = build();
  const secondBuild = build();
  assert.deepEqual(firstBuild.map(e => e.number).sort(), secondBuild.map(e => e.number).sort());
  assert.deepEqual(firstBuild.map(e => e.number).sort(), ['359'], 'rebuilds converge on the canonical feed');
  // Direct lookup agrees with the projection feed.
  assert.equal(canonicalizePromptNumberLabel('1044', state.ledger).number, '359');
  assert.equal(canonicalizePromptNumberLabel('830', state.ledger).number, '830');
  assert.equal(state.suppressedRanges.some(([a, b]) => 830 >= a && 830 <= b), true, 'direct lookup must observe the same suppression');
});

test('simultaneous project restoration rebuilds independent correct floors', () => {
  resetPromptNumberCorrectionLedgerCacheForTests();
  const imagestudioDir = projectDir('restore-imagestudio');
  const reachDir = projectDir('restore-reach');
  writeLedger(imagestudioDir, [
    { id: 'i-898', type: 'renumber', from: '898', to: '250', identity: { labels: ['898'] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
  ]);
  writeLedger(reachDir, [
    { id: 'r-1044', type: 'renumber', from: '1044', to: '359', identity: { labels: ['1044'] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
  ]);
  writeLog(imagestudioDir, [['249', 'ship'], ['898', 'leak']]);
  writeLog(reachDir, [['358', 'ship'], ['1044', 'leak']]);
  const wiped = { projects: {} };
  const imagestudio = { slug: 'imagestudio', path: imagestudioDir, completion_log: 'COMPLETION_LOG.md' };
  const reach = { slug: 'studioanchor-reach', path: reachDir, completion_log: 'COMPLETION_LOG.md' };
  const restored = [
    seedProjectNextPromptNumber(wipedClone(imagestudio), { readGitSubjects: () => '' }),
    seedProjectNextPromptNumber(wipedClone(reach), { readGitSubjects: () => '' }),
  ];
  assert.deepEqual(restored, [251, 360], 'two projects restored side-by-side each get their own canonical floor');
  void wiped;
});

// ── Stale / reconnecting authority nodes ────────────────────────────────────

test('stale and reconnecting authority nodes converge on the repository ledger', () => {
  resetPromptNumberCorrectionLedgerCacheForTests();
  const dir = projectDir('authority-nodes');
  writeLedger(dir, [
    { id: 'n-1594', type: 'renumber', from: '1594', to: '1231', identity: { labels: ['1594'] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
  ]);
  const nodeA = { slug: 'hereforit', path: dir, completion_log: 'COMPLETION_LOG.md', renumberMap: { '1594': '1231' } };
  const nodeB = wipedClone(nodeA); // reconnecting node with no local config state
  const inspectionA = inspectRepoSharedPromptNumberSources(nodeA, { readGitSubjects: () => '', readCompletionSnapshot: () => ({ signature: 's', content: '## PROMPT #1594 — leak\n## PROMPT #1230 — real\n', files: [] }) });
  const inspectionB = inspectRepoSharedPromptNumberSources(nodeB, { readGitSubjects: () => '', readCompletionSnapshot: () => ({ signature: 's', content: '## PROMPT #1594 — leak\n## PROMPT #1230 — real\n', files: [] }) });
  assert.deepEqual([...inspectionA.logNums].sort(), ['1230', '1231']);
  assert.deepEqual([...inspectionB.logNums].sort(), [...inspectionA.logNums].sort(), 'authority inspection converges across nodes');
  assert.equal(computePromptNumberFloor({ logNums: inspectionB.logNums }), 1232);
});

// ── Database mirror ─────────────────────────────────────────────────────────

test('local database mirror rebuilds from repository state and round-trips', () => {
  resetPromptNumberCorrectionLedgerCacheForTests();
  const dir = projectDir('mirror');
  writeLedger(dir, [
    { id: 'm-1044', type: 'renumber', from: '1044', to: '359', identity: { labels: ['1044'] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
    { id: 'm-band', type: 'suppress-only', from: '800', to: null, range: [800, 899], identity: { labels: [] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
  ]);
  const config = { slug: 'studioanchor-reach', path: dir, completion_log: 'COMPLETION_LOG.md' };
  const state = projectPromptNumberCorrectionState(config);
  const { db, rows } = memoryDb();
  const rebuilt = rebuildPromptNumberCorrectionMirror(db, 'studioanchor-reach', state.ledger);
  assert.equal(rebuilt.rebuilt, 2);
  const mirrored = readPromptNumberCorrectionMirror(db, 'studioanchor-reach');
  assert.equal(mirrored.corrections.length, 2);
  assert.equal(mirrored.corrections.find(c => c.type === 'renumber').to, '359');
  assert.deepEqual(mirrored.corrections.find(c => c.type === 'suppress-only').range, [800, 899]);
  // Rebuild is idempotent: identical repository state → identical mirror rows.
  rebuildPromptNumberCorrectionMirror(db, 'studioanchor-reach', state.ledger);
  assert.equal(rows.length, 2);
  // A mirror built from the wiped-node state (no legacy config) is identical.
  rebuildPromptNumberCorrectionMirror(db, 'studioanchor-reach', projectPromptNumberCorrectionState(wipedClone(config)).ledger);
  assert.equal(rows.length, 2, 'wiped-node mirror contains exactly the repository corrections');
});

// ── Atomic write ────────────────────────────────────────────────────────────

test('ledger writes are atomic and refuse invalid documents', () => {
  resetPromptNumberCorrectionLedgerCacheForTests();
  const dir = projectDir('writer');
  const config = { slug: 'write-test', path: dir };
  const doc = emptyPromptNumberCorrectionLedger('write-test');
  doc.corrections.push({ id: 'w-1', type: 'renumber', from: '10', to: '2', identity: { labels: ['10'] } });
  const written = writePromptNumberCorrectionLedger(config, doc, { mkdir: mkdirSync });
  assert.equal(written.error, null);
  assert.equal(existsSync(written.path), true);
  assert.equal(written.path, join(dir, 'context', 'prompt-number-corrections.json'));
  assert.equal(existsSync(join(dir, 'context', 'prompt-number-corrections.json.tmp-')), false);
  const invalid = writePromptNumberCorrectionLedger(config, { schemaVersion: 1, corrections: [{ id: 'bad', type: 'nope', from: '1', identity: { labels: ['1'] } }] }, { mkdir: mkdirSync });
  assert.match(String(invalid.error), /failed validation/);
});

// ── Dry-run repair inventory ────────────────────────────────────────────────

test('dry-run repair inventories every surface and mutates nothing', () => {
  resetPromptNumberCorrectionLedgerCacheForTests();
  const dir = projectDir('repair');
  const ledgerPath = join(dir, 'context', 'prompt-number-corrections.json');
  writeLedger(dir, [
    { id: 'p-1594', type: 'renumber', from: '1594', to: '1231', identity: { labels: ['1594'] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
    { id: 'p-3800', type: 'void', from: '3800', to: null, identity: { labels: ['3800'] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
    { id: 'p-foreign', type: 'foreign-project', from: '6315', to: null, identity: { commitHashes: [hash('a6315')], labels: ['6315'] }, reason: 'audit', recordedAt: '2026-08-01T00:00:00Z', source: 'audit' },
  ]);
  const config = { slug: 'hereforit', path: dir, completion_log: 'COMPLETION_LOG.md' };
  const ledgerBefore = readFileContents(ledgerPath);

  const report = inventoryPromptNumberCorrectionRepair(config, {
    readCompletionLogContent: () => '## PROMPT #1594 — leak\n## PROMPT #3800 — phantom\n## PROMPT #1230 — real\n',
    readGitHistory: () => gitLines([
      [hash('a6315'), '[Orbit] Prompt #6315 — foreign'],
      [hash('a1594'), '[HereForIt] Prompt #1594 — leaked stamp'],
    ]),
    queueRows: [{ prompt_number: '1594' }, { prompt_number: '3800' }],
    assignmentRows: [{ assignment_id: 'uuid-1', canonical_number: '1594' }],
  });

  assert.equal(report.mutated, false);
  assert.equal(report.ledgerPath, ledgerPath);
  assert.equal(report.ledgerSource, 'repository');
  assert.equal(report.stats.canonicalized, 4, 'log + git + queue row + assignment all propose the #1594 → #1231 renumber');
  assert.equal(report.stats.voided, 2, 'log + queue row propose retiring #3800');
  assert.equal(report.stats.foreign, 1, 'the foreign commit proposes exclusion');
  const renumberRepairs = report.repairs.filter(r => r.disposition === 'renumber');
  assert.deepEqual(renumberRepairs.map(r => r.surface).sort(), ['assignment', 'completion-log', 'git', 'queue-row']);
  assert.ok(report.repairs.some(r => r.disposition === 'foreign-project' && r.surface === 'git'));
  assert.equal(readFileContents(ledgerPath), ledgerBefore, 'the ledger file is byte-identical after a dry run');
});

function readFileContents(path) {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}

// ── Normalization details ───────────────────────────────────────────────────

test('correction entries normalize identities, ids, and retire-to-zero', () => {
  const { entry, error } = normalizePromptNumberCorrectionEntry({
    type: 'renumber', from: '1594', to: '0', id: 'x', reason: 'r',
    identity: { commitHashes: [hash('abc', 7)], labels: ['1594', '1594'], assignmentUuids: ['u1'], completionRegistrationIds: ['reg-1'] },
  });
  assert.equal(error, undefined);
  assert.equal(entry.to, '0');
  assert.equal(entry.identity.labels.length, 1, 'label facets dedupe');
  assert.equal(entry.identity.commitHashes[0], hash('abc', 7).toLowerCase());
  const missing = normalizePromptNumberCorrectionEntry({ type: 'void', from: '5' });
  assert.match(String(missing.error), /identifies no evidence/);
});
