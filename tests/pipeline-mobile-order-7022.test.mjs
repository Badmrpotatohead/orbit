import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PIPELINE_SECTION_ORDER,
  pipelineSectionFor,
  sortPipelineEntries,
} from '../orbit-mobile/src/components/mobile/pipelineOrdering.js';

const desktopStore = globalThis.OrbitPipelineStore;

function row(id, status, extra = {}) {
  return {
    id: String(id),
    queueRowId: id,
    project: 'orbit',
    prompt: `Prompt ${id}`,
    status,
    ...extra,
  };
}

test('launchpad prompts precede queued rows and queued rows honor queue positions', () => {
  const entries = [
    row(7022, 'pending', {
      section: 'launchpad',
      queueDisplay: { state: 'waiting', position: 2 },
      updated: '2099-01-03T00:00:00Z',
    }),
    row(7020, 'pending_approval', { section: 'approval', updated: '2026-01-01T00:00:00Z' }),
    row(7023, 'pending', {
      section: 'launchpad',
      queueDisplay: { state: 'waiting', position: 1 },
      updated: '2026-01-01T00:00:00Z',
    }),
    row(7021, 'pending_review', { section: 'approval', updated: '2099-01-04T00:00:00Z' }),
  ];

  const sorted = sortPipelineEntries(entries);
  const launchpadIndexes = sorted
    .map((entry, index) => entry.status === 'pending_approval' || entry.status === 'pending_review' ? index : -1)
    .filter(index => index >= 0);
  const queuedIndexes = sorted
    .map((entry, index) => entry.status === 'pending' ? index : -1)
    .filter(index => index >= 0);

  assert.ok(launchpadIndexes.every(index => index < Math.min(...queuedIndexes)));
  assert.deepEqual(sorted.slice(Math.min(...queuedIndexes)).map(entry => entry.queueDisplay.position), [1, 2]);
});

test('mobile ordering uses the desktop section sequence for a mixed fixture', () => {
  const entries = [
    row(10, 'completed', { section: 'history' }),
    row(11, 'paused', { section: 'needs-attention', needsYouAdmission: { admitted: true } }),
    row(12, 'finalizing', { section: 'verifying' }),
    row(13, 'running', { section: 'running' }),
    row(14, 'waiting', { section: 'waiting', dependsOn: '#7022' }),
    row(15, 'pending', { section: 'launchpad', queueDisplay: { state: 'waiting', position: 1 } }),
    row(16, 'pending_approval', { section: 'approval' }),
  ];
  const sorted = sortPipelineEntries(entries);
  const mobileSections = [...new Set(sorted.map(pipelineSectionFor))];
  const desktopSections = PIPELINE_SECTION_ORDER.filter(section => entries
    .some(entry => desktopStore.derivePresentation(entry).section === section));

  assert.deepEqual(mobileSections, desktopSections);
});
