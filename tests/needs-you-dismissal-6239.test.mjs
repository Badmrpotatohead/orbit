import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { buildNeedsYouInventory } from '../src/needs-you.js';

function quarantine(detail, consecutiveFailures = 3) {
  return {
    project: 'fixture', detail, consecutiveFailures,
    firstOccurrenceAt: '2026-08-11T10:00:00.000Z',
    lastOccurrenceAt: '2026-08-11T10:05:00.000Z',
  };
}

test('#6530 an actionless provisioning quarantine stays in diagnostics regardless of legacy dismissal state', () => {
  const source = quarantine('_isoAssertPoolWorkerRuntimeCompatibility is not a function');
  const active = buildNeedsYouInventory({ provisioningQuarantines: [source] });
  assert.deepEqual(active.needsYou, []);
  const [item] = active.reference;
  assert.equal(item.admission.classification, 'informational');
  const dismissed = buildNeedsYouInventory({
    provisioningQuarantines: [source],
    dismissals: [{ dismissal_key: item.dismissalKey, dismissed_at: '2026-08-11T11:00:00.000Z', dismissed_by: 'operator' }],
  });
  assert.deepEqual(dismissed.needsYou, []);
  assert.equal(dismissed.reference.length, 1);
  assert.equal(source.detail, '_isoAssertPoolWorkerRuntimeCompatibility is not a function');
  assert.equal(source.consecutiveFailures, 3, 'projection never changes the quarantined project state used by dispatch');
});

test('#6530 diagnostics identity is stable across a re-scan and fresh inventory process', () => {
  const first = buildNeedsYouInventory({ provisioningQuarantines: [quarantine('same TypeError')] }).reference[0];
  const restarted = buildNeedsYouInventory({ provisioningQuarantines: [quarantine('same TypeError')] });
  assert.equal(restarted.reference[0].dismissalKey, first.dismissalKey);
  const afterRestart = buildNeedsYouInventory({
    provisioningQuarantines: [quarantine('same TypeError')],
    dismissals: [{ dismissal_key: first.dismissalKey, dismissed_at: '2026-08-11T11:00:00.000Z', dismissed_by: 'operator' }],
  });
  assert.equal(afterRestart.needsYou.length, 0);
  assert.equal(afterRestart.reference.length, 1);
});

test('#6530 a changed observation keeps one diagnostic identity without raising the badge', () => {
  const initial = buildNeedsYouInventory({ provisioningQuarantines: [quarantine('first TypeError')] }).reference[0];
  const reRaised = buildNeedsYouInventory({
    provisioningQuarantines: [quarantine('second TypeError')],
    dismissals: [{ dismissal_key: initial.dismissalKey, dismissed_at: '2026-08-11T11:00:00.000Z', dismissed_by: 'operator' }],
  });
  assert.equal(reRaised.needsYou.length, 0);
  assert.equal(reRaised.reference[0].key, initial.key);
  assert.equal(reRaised.reference[0].reason, 'second TypeError');
});

test('#6530 diagnostics history remains separate and unresolved decisions have no panel-wide dismissal contract', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(dashboard, /System activity \/ Diagnostics/);
  assert.match(dashboard, /Dismissed by/);
  assert.match(server, /needs_you_dismissals/);
  assert.match(server, /\/api\/needs-you\/dismiss/);
});
