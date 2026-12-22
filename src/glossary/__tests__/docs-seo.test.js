import test from 'node:test';
import assert from 'node:assert/strict';
import { clampDescription, docsLinkSegments, docsLinkText, shortTitleHead } from '../../../landing/orbit-docs/src/lib/seo.js';
import { noindex, relations, terms } from '../../../landing/orbit-docs/src/data/glossary-seo.js';
import { readFileSync } from 'node:fs';

const glossary = JSON.parse(readFileSync(new URL('../../../landing/orbit-docs/src/data/public-glossary.json', import.meta.url)));
const slugs = new Set(glossary.entries.map((entry) => entry.slug));
const titles = new Map([
  ['/docs/reference/project-window/', 'Project Window'],
  ['/docs/concepts/sandbox/', 'Sandbox'],
]);

test('a bare docs path becomes a link titled after its page; unknown paths stay text', () => {
  const segments = docsLinkSegments('See /docs/reference/project-window/ for details, or /docs/missing/page/.', titles);
  assert.deepEqual(segments, [
    { text: 'See ' },
    { href: '/docs/reference/project-window/', text: 'Project Window' },
    { text: ' for details, or /docs/missing/page/.' },
  ]);
  assert.equal(docsLinkText('Runs in /docs/concepts/sandbox/.', titles), 'Runs in Sandbox.');
});

test('meta descriptions keep whole sentences and never exceed 160 characters', () => {
  const short = 'One sentence.';
  assert.equal(clampDescription(short), short);
  const two = `${'A'.repeat(100)} first. ${'B'.repeat(100)} second.`;
  assert.equal(clampDescription(two), `${'A'.repeat(100)} first.`);
  const long = 'word '.repeat(80);
  const clamped = clampDescription(long);
  assert.ok(clamped.length <= 160 && clamped.endsWith('…'));
});

test('only titles over 60 characters with the docs suffix get a shorter <title>', () => {
  assert.deepEqual(shortTitleHead('Vercel'), []);
  const long = 'The right way to write a prompt: talk, loop, or spell it out';
  assert.deepEqual(shortTitleHead(long, 'Writing prompts: talk, loop, or spell it out'), [
    { tag: 'title', content: 'Writing prompts: talk, loop, or spell it out | Orbit Docs' },
  ]);
});

test('website glossary additions only name published terms and never override a source relation', () => {
  for (const slug of [...Object.keys(noindex), ...Object.keys(relations), ...Object.keys(terms)]) {
    assert.ok(slugs.has(slug), `${slug} is not a published glossary term`);
  }
  const sourceRelations = new Set(glossary.entries.filter((entry) => entry.fullEntry.orbitRelation).map((entry) => entry.slug));
  for (const slug of Object.keys(relations)) assert.ok(!sourceRelations.has(slug), `${slug} already has a source relation`);
});

test('FAQ terms carry a direct answer and two or three questions', () => {
  assert.equal(Object.keys(terms).length, 60);
  for (const [slug, { answer, faq }] of Object.entries(terms)) {
    assert.ok(answer && answer.length > 40, `${slug} answer`);
    assert.ok(faq.length >= 2 && faq.length <= 3, `${slug} has ${faq.length} questions`);
    for (const { q, a } of faq) assert.ok(q.endsWith('?') && a.length > 20, `${slug}: ${q}`);
  }
});
