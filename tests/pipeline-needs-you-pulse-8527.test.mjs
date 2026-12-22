import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

// #8641 — the pulse class is part of the display authority's cardClass
// (OrbitPipelineStore.derivePresentation), not appended by pipeline.js.
const presentationContext = vm.createContext({});
for (const file of ['pipeline-item-contract.js', 'pipeline-store.js']) {
  vm.runInContext(readFileSync(new URL(`../src/modules/${file}`, import.meta.url), 'utf8'), presentationContext);
}
const derivePresentation = presentationContext.OrbitPipelineStore.derivePresentation;
const pulseClass = 'rp-pipeline-card--needs-you-pulse';
const hasPulse = (row) => derivePresentation(row).cardClass.split(/\s+/).includes(pulseClass);

test('every operator-waiting state gets a pulse class while running, shipped, and failed do not', () => {
  for (const status of ['needs_input', 'awaiting_input', 'pending_approval', 'pending_confirmation']) {
    assert.equal(hasPulse({ status }), true, `${status} needs the pulse`);
  }
  assert.equal(hasPulse({ status: 'running', idleFinishEscalation: { state: 'decision-required' } }), true,
    'the finish-from-git/retry/supersede state needs the pulse');

  for (const status of ['running', 'shipped', 'failed']) {
    assert.equal(hasPulse({ status }), false, `${status} must not have the pulse`);
  }
  assert.match(pipeline, /const cardClass = _presentation\.cardClass;/,
    'every shared Pipeline card layout must take the class from the display authority');
  assert.doesNotMatch(pipeline, /NeedsYouPulseClass/, 'pipeline.js must not derive the pulse class itself');
});

test('the pulse class clears when a row leaves a needs-you state', () => {
  const row = { status: 'needs_input' };
  assert.equal(hasPulse(row), true);

  row.status = 'running';
  assert.equal(hasPulse(row), false);
});

test('reduced motion keeps a static highlight and disables the pulse animation', () => {
  assert.match(dashboard, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.rp-pipeline-card--needs-you-pulse::after\s*\{[^}]*animation:\s*none;/);
  assert.match(dashboard, /\.rp-pipeline-card--needs-you-pulse::after\s*\{[^}]*animation:\s*rp-needs-you-card-pulse\s+2\.8s\s+ease-in-out\s+infinite;/);
  assert.match(dashboard, /opacity:\s*0\.78;/, 'reduced-motion mode should retain a static highlighted border');
  assert.match(dashboard, /html\[data-rp-pipeline-hidden\]\s+\.rp-pipeline-card--needs-you-pulse::after\s*\{[^}]*animation-play-state:\s*paused;/);
});
