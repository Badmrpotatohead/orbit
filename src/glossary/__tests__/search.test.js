// ============================================================
// Orbit Glossary — search ranker tests
// ============================================================
// Run via: node --test src/glossary/__tests__/search.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { searchEntries, scoreEntry, groupByCategory } from '../ui/search.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');
const GLOSSARY_DATA_PATH = path.join(PROJECT_ROOT, 'src', 'glossary', 'data', 'glossary.json');

const ENTRIES = [
  {
    term: 'Branch',
    synonyms: ['Feature branch', 'Fork'],
    category: 'Git fundamentals',
    shortDef: 'A parallel version of a repository.',
    fullEntry: { whatItIs: 'A line of development.', relatedTerms: [] },
  },
  {
    term: 'Pull request',
    synonyms: ['Merge request', 'PR'],
    category: 'Git fundamentals',
    shortDef: 'A code review proposal.',
    fullEntry: { whatItIs: 'Open a proposal to merge.', relatedTerms: [] },
  },
  {
    term: 'Apollo',
    synonyms: [],
    category: 'Orbit-internal concepts',
    shortDef: 'Orbit AI assistant.',
    fullEntry: { whatItIs: 'Apollo orchestrates Orbit.', relatedTerms: [] },
  },
  {
    term: 'Revert',
    synonyms: [],
    category: 'Git fundamentals',
    shortDef: 'Safe way to undo a commit.',
    fullEntry: {
      whatItIs: 'Creates an inverse commit.',
      whenToUse: 'How to undo a deployed change.',
      relatedTerms: [],
    },
  },
];

test('scoreEntry: exact term match scores highest', () => {
  assert.equal(scoreEntry(ENTRIES[0], 'Branch') >= 1000, true);
});

test('scoreEntry: synonym match finds entry by alias', () => {
  // "Fork" is a synonym of Branch
  const score = scoreEntry(ENTRIES[0], 'Fork');
  assert.ok(score >= 450, `expected synonym match >=450, got ${score}`);
});

test('scoreEntry: no match returns 0', () => {
  assert.equal(scoreEntry(ENTRIES[0], 'rocketship'), 0);
});

test('scoreEntry: AND-token requirement — all tokens must be present', () => {
  // "branch fork" — both terms appear (term + synonym), should match.
  assert.ok(scoreEntry(ENTRIES[0], 'branch fork') > 0);
  // "branch rocketship" — second token doesn't appear, should be 0.
  assert.equal(scoreEntry(ENTRIES[0], 'branch rocketship'), 0);
});

test('searchEntries: exact title beats synonym beats content', () => {
  const results = searchEntries(ENTRIES, 'Branch').map((r) => r.entry.term);
  assert.equal(results[0], 'Branch');
});

test('searchEntries: empty query returns nothing', () => {
  assert.deepEqual(searchEntries(ENTRIES, ''), []);
  assert.deepEqual(searchEntries(ENTRIES, '   '), []);
});

test('searchEntries: synonym retrieval — "PR" finds Pull request', () => {
  const results = searchEntries(ENTRIES, 'PR');
  const top = results[0]?.entry?.term;
  assert.equal(top, 'Pull request');
});

test('searchEntries: content retrieval — "undo" finds Revert (whatItIs/whenToUse)', () => {
  const results = searchEntries(ENTRIES, 'undo');
  const terms = results.map((r) => r.entry.term);
  assert.ok(terms.includes('Revert'), `expected "Revert" in ${JSON.stringify(terms)}`);
});

test('searchEntries: respects limit', () => {
  const dupes = Array.from({ length: 100 }, (_, i) => ({
    term: `Term${i}`,
    synonyms: [],
    shortDef: 'foo',
    fullEntry: { whatItIs: 'foo', relatedTerms: [] },
  }));
  const results = searchEntries(dupes, 'foo', { limit: 5 });
  assert.equal(results.length, 5);
});

test('searchEntries: full real corpus — common queries return the right entry first', () => {
  if (!fs.existsSync(GLOSSARY_DATA_PATH)) return;
  const data = JSON.parse(fs.readFileSync(GLOSSARY_DATA_PATH, 'utf8'));
  const entries = data.entries;

  const cases = [
    { q: 'branch', expected: 'Branch' },
    { q: 'apollo', expected: 'Apollo' },
    { q: 'pull request', expected: 'Pull request' },
  ];
  for (const { q, expected } of cases) {
    const top = searchEntries(entries, q)[0]?.entry?.term;
    assert.equal(top, expected, `query "${q}" expected "${expected}", got "${top}"`);
  }
});

test('groupByCategory: groups and sorts alphabetically', () => {
  const groups = groupByCategory(ENTRIES);
  assert.ok(groups.length >= 2);
  // Categories in alphabetical order
  for (let i = 1; i < groups.length; i++) {
    assert.ok(groups[i - 1].category.localeCompare(groups[i].category) <= 0);
  }
  // Within a category, terms are alphabetical
  const git = groups.find((g) => g.category === 'Git fundamentals');
  assert.ok(git);
  for (let i = 1; i < git.entries.length; i++) {
    assert.ok(git.entries[i - 1].term.localeCompare(git.entries[i].term) <= 0);
  }
});

test('groupByCategory: full real corpus produces expected category set', () => {
  if (!fs.existsSync(GLOSSARY_DATA_PATH)) return;
  const data = JSON.parse(fs.readFileSync(GLOSSARY_DATA_PATH, 'utf8'));
  const groups = groupByCategory(data.entries);
  const categories = groups.map((g) => g.category);
  // We expect at least the major categories.
  for (const cat of [
    'Git fundamentals',
    'AI providers and models',
    'Orbit-internal concepts',
  ]) {
    assert.ok(categories.includes(cat), `expected category "${cat}" in ${JSON.stringify(categories)}`);
  }
});
