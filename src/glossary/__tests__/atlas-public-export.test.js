// ============================================================
// Orbit Atlas - public export tests
// ============================================================
// Run via: node --test src/glossary/__tests__/atlas-public-export.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGlossaryStrict } from '../parser.js';
import { buildGlossaryLookup } from '../public-export.js';
import { buildPublicAtlasExport, parseAtlasPathsMarkdown } from '../atlas-export.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');
const ATLAS_SOURCE_PATH = path.join(PROJECT_ROOT, 'context', 'atlas-paths-draft.md');
const GLOSSARY_SOURCE_PATH = path.join(PROJECT_ROOT, 'context', 'orbit-glossary-v1.md');

function buildAtlas() {
  const atlasMarkdown = fs.readFileSync(ATLAS_SOURCE_PATH, 'utf8');
  const glossaryMarkdown = fs.readFileSync(GLOSSARY_SOURCE_PATH, 'utf8');
  const { entries } = parseGlossaryStrict(glossaryMarkdown);
  const publicLookup = buildGlossaryLookup(entries);
  const allLookup = buildGlossaryLookup(entries, { includeBlocked: true });
  const { paths } = parseAtlasPathsMarkdown(atlasMarkdown);
  return {
    parsedPaths: paths,
    exported: buildPublicAtlasExport(paths, publicLookup, allLookup),
  };
}

test('atlas parser: source is mojibake-clean and preserves editorial order', () => {
  const markdown = fs.readFileSync(ATLAS_SOURCE_PATH, 'utf8');
  for (const token of ['â€”', 'â€“', 'â€˜', 'â€™', 'â€œ', 'â€�', 'â€¦', 'Â']) {
    assert.ok(!markdown.includes(token), `Atlas source still contains ${token}`);
  }

  const { paths } = parseAtlasPathsMarkdown(markdown);
  assert.ok(paths.length >= 20, `expected at least 20 Atlas paths, got ${paths.length}`);
  assert.equal(paths[0].id, 'git-first-sync');
  assert.equal(paths[1].id, 'branch-to-review');
  assert.equal(paths[0].title, 'First local-to-remote Git sync');
});

test('atlas public export: step links resolve where expected', () => {
  const { exported } = buildAtlas();
  const gitPath = exported.paths.find((pathItem) => pathItem.id === 'git-first-sync');
  assert.ok(gitPath, 'git-first-sync should be exported');

  const repository = gitPath.steps.find((step) => step.term === 'Repository');
  assert.ok(repository, 'Repository step missing');
  assert.equal(gitPath.color, '#7C4A8E');
  assert.equal(repository.resolution.status, 'resolved');
  assert.equal(repository.resolvedGlossarySlug, 'repository');

  for (const pathItem of exported.paths) {
    for (const step of pathItem.steps) {
      if (step.resolution.status === 'resolved') {
        assert.ok(step.resolvedGlossarySlug, `${pathItem.id} ${step.term} missing resolved slug`);
      } else {
        assert.ok(step.resolution.reason, `${pathItem.id} ${step.term} missing unresolved reason`);
      }
    }
  }
});

test('atlas public export: internal dashboard/runtime terms are not leaked', () => {
  const { exported } = buildAtlas();
  const json = JSON.stringify(exported).toLowerCase();

  assert.ok(!json.includes('orbitservice'), 'OrbitService leaked into public Atlas export');
  assert.ok(!json.includes('serviceresult'), 'ServiceResult leaked into public Atlas export');
  assert.ok(!json.includes('apollo binding'), 'Apollo binding leaked into public Atlas export');
});

test('docs data layer: does not depend on dashboard Atlas runtime hooks', () => {
  const docsDir = path.join(PROJECT_ROOT, 'landing', 'orbit-docs', 'src');
  const forbidden = [
    'src/modules/glossary-runtime.js',
    'window.renderAtlasMode',
    'window.exitAtlasMode',
    'renderAtlasMode',
    'exitAtlasMode',
    'glossary-ui.js',
  ];

  const files = [];
  const walk = (dir) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, item.name);
      if (item.isDirectory()) {
        walk(fullPath);
      } else if (/\.(astro|css|js|json|md|mjs|ts|tsx)$/.test(item.name)) {
        files.push(fullPath);
      }
    }
  };
  walk(docsDir);

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    for (const token of forbidden) {
      assert.ok(!content.includes(token), `${path.relative(PROJECT_ROOT, file)} contains forbidden runtime token ${token}`);
    }
  }
});
