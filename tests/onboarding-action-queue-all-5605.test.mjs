import test from 'node:test';
import assert from 'node:assert/strict';
import { buildQueueAllPayload } from '../src/queue-all-builder.js';
import { resolveQueueFinalizationEvidence } from '../src/queue-finalization.js';

test('#5605 pending onboarding actions appear as readable, approvable queue cards', () => {
  const row = {
    id: 2,
    project: 'qubic',
    prompt_number: null,
    content: JSON.stringify({ project: 'qubic', onboardingAction: 'embed-pieces', onboardingPayload: { x_icon: 'x.png', o_icon: 'o.png' } }),
    status: 'pending_approval',
    created_at: '2026-07-20T00:00:00.000Z',
    updated_at: '2026-07-20T00:00:00.000Z',
    metadata: JSON.stringify({
      onboardingAction: 'embed-pieces',
      title: 'Embed your Qubic game pieces',
      source: 'onboarding-action',
    }),
    expected_outcome: 'none',
  };
  const payload = JSON.parse(buildQueueAllPayload({
    dbReader: { readSnapshot: () => ({ rows: [row], total: 1 }) },
    params: { activeOnly: true },
    config: { projects: { qubic: { display_name: 'Qubic' } } },
    nowMs: Date.parse('2026-07-20T00:00:01.000Z'),
  }).body);

  assert.equal(payload.items.length, 1, 'the header count must correspond to a rendered card');
  const [item] = payload.items;
  assert.equal(item.queueRowId, 2);
  assert.equal(item.status, 'pending_approval');
  assert.equal(item.description, 'Embed your Qubic game pieces');
  assert.equal(item.source, 'onboarding-action');
  assert.equal(item.onboardingAction, 'embed-pieces');
  assert.equal(item.promptNumber, 2);
  assert.equal(item.promptNumberParsed, false);
  assert.doesNotMatch(item.description, /^\{/);
});

test('#5605 successful deterministic onboarding actions do not require a commit', () => {
  const finalization = resolveQueueFinalizationEvidence({
    row: { status: 'completed', expected_outcome: 'none' },
    source: 'onboarding-action',
  });

  assert.equal(finalization.displayStatus, 'completed');
  assert.equal(finalization.finalState, 'SHIPPED');
});
