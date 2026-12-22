import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { computeAtlasLayout, buildAtlasSvg, atlasPathHeaderHtml, atlasStepPanelHtml } from '../atlas-renderer.js';
import { escapeHtml } from '../../utils/html.js';

const glossary = JSON.parse(readFileSync(new URL('../../../landing/orbit-docs/src/data/public-glossary.json', import.meta.url)));
const atlas = JSON.parse(readFileSync(new URL('../../../landing/orbit-docs/src/data/public-atlas-paths.json', import.meta.url)));
const bySlug = new Map(glossary.entries.map((entry) => [entry.slug, entry]));
const byTerm = new Map(glossary.entries.map((entry) => [entry.term, entry]));
const categories = [...new Set(glossary.entries.map((entry) => entry.category))];
const layout = computeAtlasLayout(glossary.entries, {
  groupByCategory: (entries) => categories.map((category) => ({
    category, entries: entries.filter((entry) => entry.category === category),
  })).filter((group) => group.entries.length),
  catMeta: (category) => ({ label: category, color: '#7c4a8e', soft: '#7c4a8e1c' }),
  entryId: (entry) => entry.slug,
  entryRelated: (entry) => (entry.relatedTerms || []).filter((related) => related.status === 'resolved')
    .map((related) => related.resolvedTerm),
  getEntryByTerm: (term) => byTerm.get(term),
});

test('shared Atlas layout and SVG contain exactly the published glossary', () => {
  assert.equal(layout.nodes.length, glossary.entryCount);
  assert.equal(layout.clusters.length, categories.length);
  assert.ok(layout.edges.length > 0);
  assert.ok(layout.edges.every(([a, b]) => bySlug.has(a.slug) && bySlug.has(b.slug)));
  const svg = buildAtlasSvg(layout);
  assert.equal((svg.match(/class="gx-atlas-node"/g) || []).length, glossary.entryCount);
  assert.match(svg, /class="gx-atlas-cluster" data-index="0"/);
  assert.ok(!svg.includes('OrbitService'));
});

test('shared path stepper and panel render published steps, reason, and definition', () => {
  for (const path of atlas.paths.filter((item) => item.steps.length).slice(0, 3)) {
    const steps = path.steps.map((step) => ({
      ...step, slug: step.resolvedGlossarySlug, entry: bySlug.get(step.resolvedGlossarySlug),
    }));
    assert.ok(steps.every((step) => step.entry));
    const adapted = { ...path, total: steps.length, icon: 'route', steps };
    const header = atlasPathHeaderHtml(adapted, 0);
    assert.match(header, /gx-atlas-stepper/);
    assert.equal((header.match(/data-step=/g) || []).length, steps.length);
    const panel = atlasStepPanelHtml(adapted, 0, {
      entryFE: (entry) => ({ ...entry.fullEntry, whenToUse: entry.whenToUse }),
      catMeta: () => ({ color: '#7c4a8e', soft: '#7c4a8e1c' }),
      getDifficulty: () => 'intermediate',
      DIFFICULTY: { intermediate: { label: 'Intermediate', color: '#ab9351' } },
      isPinned: () => false,
      atlasDiffBars: () => '',
      entryName: (entry) => entry.term,
    });
    assert.ok(panel.includes(escapeHtml(steps[0].why)));
    assert.ok(panel.includes(escapeHtml(steps[0].entry.fullEntry.whatItIs)));
    assert.match(panel, /When you’d use it/);
  }
});
