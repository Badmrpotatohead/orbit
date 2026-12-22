// ============================================================
// Orbit Glossary — parser tests
// ============================================================
// Run via: node --test src/glossary/__tests__/parser.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGlossaryMarkdown, slugify } from '../parser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');
const REAL_CORPUS_PATH = path.join(PROJECT_ROOT, 'context', 'orbit-glossary-v1.md');

const SAMPLE = `
## Category 1: Git fundamentals

## Branch

### Synonyms

Feature branch, Line of development

### Category

Git fundamentals

### Short definition (~30 words, 2 lines)

A parallel version of a repository.

### What it is (full)

A branch is an independent line of development.

### Common operations / use cases

- Isolating new feature work.
- Creating a hotfix branch.

### When you'd use it

When you start a new task.

### Related terms

Commit, Merge, Rebase, Pull request

### Going deeper

([https://git-scm.com/branch](https://git-scm.com/branch))

## Apollo

### Synonyms

None

### Category

Orbit-internal concepts

### Short definition (~30 words, 2 lines)

Orbit's AI assistant for the dashboard.

### What it is (full)

Apollo is the conversational orchestration layer in Orbit.

### Related terms

MCP, Tool

### Going deeper

(https://orbit.sivants.com/apollo)
`;

test('parser: handles sample with category, term, sections', () => {
  const { entries, errors } = parseGlossaryMarkdown(SAMPLE);
  assert.equal(errors.length, 0, `unexpected errors: ${JSON.stringify(errors)}`);
  assert.equal(entries.length, 2);

  const branch = entries.find((e) => e.term === 'Branch');
  assert.ok(branch, 'Branch entry missing');
  assert.deepEqual(branch.synonyms, ['Feature branch', 'Line of development']);
  assert.equal(branch.category, 'Git fundamentals');
  assert.match(branch.shortDef, /parallel version/);
  assert.match(branch.fullEntry.whatItIs, /independent line/);
  assert.deepEqual(branch.fullEntry.commonOps, [
    'Isolating new feature work.',
    'Creating a hotfix branch.',
  ]);
  assert.match(branch.fullEntry.whenToUse, /new task/);
  assert.deepEqual(branch.fullEntry.relatedTerms, ['Commit', 'Merge', 'Rebase', 'Pull request']);
  assert.equal(branch.autoLink, 'technical_context_only');
  assert.ok(branch.fullEntry.goingDeeper && branch.fullEntry.goingDeeper.length > 0);
  assert.equal(branch.fullEntry.goingDeeper[0].url, 'https://git-scm.com/branch');
});

test('parser: Apollo entry has autoLink "always" (Orbit-specific)', () => {
  const { entries } = parseGlossaryMarkdown(SAMPLE);
  const apollo = entries.find((e) => e.term === 'Apollo');
  assert.ok(apollo);
  assert.equal(apollo.autoLink, 'always');
  assert.deepEqual(apollo.synonyms, []);
  assert.equal(apollo.category, 'Orbit-internal concepts');
  assert.equal(apollo.fullEntry.goingDeeper[0].url, 'https://orbit.sivants.com/apollo');
});

test('parser: handles "None" in Synonyms and Related terms', () => {
  const md = `
## Foo

### Synonyms

None

### Category

Misc

### Short definition (~30 words, 2 lines)

Test entry.

### What it is (full)

Test.

### Related terms

None

### Going deeper

None — primary documentation is the tool's website.
`;
  const { entries } = parseGlossaryMarkdown(md);
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].synonyms, []);
  assert.deepEqual(entries[0].fullEntry.relatedTerms, []);
  assert.ok(!entries[0].fullEntry.goingDeeper, 'goingDeeper should be omitted when "None"');
});

test('parser: handles bare URL going-deeper format', () => {
  const md = `
## Anthropic

### Synonyms

None

### Category

AI providers

### Short definition (~30 words, 2 lines)

Provider.

### What it is (full)

Provider that makes Claude.

### Related terms

Claude

### Going deeper

(https://www.anthropic.com/)
`;
  const { entries } = parseGlossaryMarkdown(md);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].fullEntry.goingDeeper[0].url, 'https://www.anthropic.com/');
});

test('parser: every entry has an autoLink classification', () => {
  const { entries } = parseGlossaryMarkdown(SAMPLE);
  for (const entry of entries) {
    assert.ok(
      ['always', 'technical_context_only', 'manual_only'].includes(entry.autoLink),
      `entry ${entry.term} missing or invalid autoLink: ${entry.autoLink}`
    );
  }
});

test('parser: full real corpus parses with reasonable entry count', () => {
  const md = fs.readFileSync(REAL_CORPUS_PATH, 'utf8');
  const { entries, errors } = parseGlossaryMarkdown(md);

  // Spec quotes "299 terms" in §"Performance and Implementation Constraints".
  assert.ok(entries.length >= 250, `expected >=250 entries, got ${entries.length}`);
  // Keep room for deliberate glossary additions while still catching a parser runaway.
  assert.ok(entries.length <= 400, `expected <=400 entries, got ${entries.length}`);

  // Every entry must have an autoLink classification (FAILURE CONDITION).
  for (const entry of entries) {
    assert.ok(
      ['always', 'technical_context_only', 'manual_only'].includes(entry.autoLink),
      `entry "${entry.term}" missing autoLink: ${entry.autoLink}`
    );
  }

  // We tolerate a small number of parse errors (placeholder cross-refs).
  assert.ok(errors.length < 10, `unexpected parse error count: ${errors.length}`);

  // Spot-check known entries.
  const branch = entries.find((e) => e.term === 'Branch');
  assert.ok(branch, 'Branch entry missing from real corpus');
  assert.equal(branch.autoLink, 'technical_context_only');

  const apollo = entries.find((e) => e.term === 'Apollo');
  if (apollo) {
    assert.equal(apollo.autoLink, 'always');
  }
});

test('parser: every parsed entry has a non-empty term and a slug', () => {
  const md = fs.readFileSync(REAL_CORPUS_PATH, 'utf8');
  const { entries } = parseGlossaryMarkdown(md);
  for (const entry of entries) {
    assert.ok(entry.term && typeof entry.term === 'string' && entry.term.trim().length > 0);
    assert.ok(entry.slug && entry.slug.length > 0, `no slug for ${entry.term}`);
  }
});

test('parser: detects duplicate terms', () => {
  const md = `
## Foo

### Synonyms

None

### Category

A

### Short definition (~30 words, 2 lines)

First.

### What it is (full)

First.

## Foo

### Synonyms

None

### Category

A

### Short definition (~30 words, 2 lines)

Duplicate.

### What it is (full)

Duplicate.
`;
  const { entries, errors } = parseGlossaryMarkdown(md);
  assert.equal(entries.length, 1);
  assert.ok(errors.some((e) => /duplicate/i.test(e.issue)));
});

test('slugify: produces stable lower-kebab slugs', () => {
  assert.equal(slugify('Pull request'), 'pull-request');
  assert.equal(slugify('Claude (model family)'), 'claude-model-family');
  assert.equal(slugify('  Apollo  '), 'apollo');
  assert.equal(slugify('.gitignore'), 'gitignore');
});
