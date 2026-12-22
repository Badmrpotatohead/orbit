// ============================================================
// Orbit Glossary - public export tests
// ============================================================
// Run via: node --test src/glossary/__tests__/public-export.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPublicGlossaryExport } from '../public-export.js';
import { getInternalOnlyTerms, normalizeVisibilityKey } from '../public-visibility.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');
const GLOSSARY_DATA_PATH = path.join(PROJECT_ROOT, 'src', 'glossary', 'data', 'glossary.json');

function buildExport() {
  const { entries } = JSON.parse(fs.readFileSync(GLOSSARY_DATA_PATH, 'utf8'));
  return buildPublicGlossaryExport(entries);
}

test('public glossary export: uses built glossary data and emits website-safe fields', () => {
  const exported = buildExport();
  assert.ok(exported.entryCount >= 250, `expected a substantial public export, got ${exported.entryCount}`);
  assert.equal(exported.sourcePath, 'src/glossary/data/glossary.json');
  assert.ok(Array.isArray(exported.entries));

  const branch = exported.entries.find((entry) => entry.term === 'Branch');
  assert.ok(branch, 'Branch should be exported');
  assert.ok(branch.fullEntry.whatItIs);
  assert.match(branch.fullEntry.orbitRelation, /\/docs\/reference\/git-tab\//);
  assert.ok(!('sourceLine' in branch), 'sourceLine must stay out of public export');
  assert.ok(!('metadata' in branch), 'parser/build metadata must stay out of public export');
  assert.ok(!('autoLink' in branch), 'dashboard autolink annotation must stay out of public export');
});

test('public glossary export: internal-only terms are excluded', () => {
  const exported = buildExport();
  const exportedTerms = new Set(exported.entries.map((entry) => normalizeVisibilityKey(entry.term)));

  for (const internalTerm of getInternalOnlyTerms()) {
    assert.ok(!exportedTerms.has(internalTerm), `${internalTerm} leaked into public glossary export`);
  }

  const json = JSON.stringify(exported).toLowerCase();
  assert.ok(!json.includes('orbitservice'), 'OrbitService leaked into public JSON');
  assert.ok(!json.includes('serviceresult'), 'ServiceResult leaked into public JSON');
  assert.ok(!json.includes('affectsproduction'), 'affectsProduction leaked into public JSON');
});

test('public glossary export: related terms resolve or are explicitly marked', () => {
  const exported = buildExport();
  const branch = exported.entries.find((entry) => entry.term === 'Branch');
  assert.ok(branch, 'Branch should be exported');

  const pullRequest = branch.relatedTerms.find((related) => related.term === 'Pull request');
  assert.ok(pullRequest, 'Pull request relation should be present');
  assert.equal(pullRequest.status, 'resolved');
  assert.equal(pullRequest.slug, 'pull-request');

  for (const entry of exported.entries) {
    for (const related of entry.relatedTerms) {
      assert.ok(
        ['resolved', 'external-candidate'].includes(related.status),
        `${entry.term} has an unhandled related-term status: ${JSON.stringify(related)}`
      );
      if (related.status !== 'resolved') {
        assert.ok(related.reason, `${entry.term} unresolved relation missing reason`);
      }
    }
  }
});

test('public glossary export: placeholder goingDeeper content is reported for review', () => {
  const exported = buildExport();
  assert.ok(Array.isArray(exported.contentWarnings));
  assert.ok(
    exported.contentWarnings.some((warning) => warning.type.includes('going-deeper')),
    'Expected at least one goingDeeper cleanup warning'
  );
});
