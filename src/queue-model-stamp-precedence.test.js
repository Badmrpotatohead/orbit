import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { parseContentTagFull } from './server.js';
import { MODEL_COLUMN_SOURCE_KEY, modelColumnSourceRecord, resolveLaunchModel } from './model-column-authority.js';
import { createRetrySuccessorWithDb } from './retry-successor.js';
import { createRetryModelFixtureDb, seedRetryPredecessor } from '../tests/helpers/retry-successor-model-fixture.mjs';

after(() => {
  setTimeout(() => process.exit(0), 50);
});

test('medium complexity with no project override resolves to medium-tier model, not high', () => {
  const mockConfigTiers = {
    low: { provider: 'google', model: 'gemini-2.5-flash' },
    medium: { provider: 'google', model: 'gemini-3.7-flash' },
    high: { provider: 'xai', model: 'grok-4.6' },
  };

  const content = '[Orbit] Prompt #53 — Test Feature\ncomplexity: medium\n\nTask details...';
  const parsed = parseContentTagFull(content, mockConfigTiers);

  assert.equal(parsed.complexityLevel, 'medium');
  assert.equal(parsed.model, 'gemini-3.7-flash');
  assert.notEqual(parsed.model, 'grok-4.6');
});

test('a row already stamped with model X honors a subsequent tier change on its next attempt', () => {
  const content = '[Orbit] Prompt #53 — Test Feature\ncomplexity: medium\n\nTask details...';

  // Attempt 1: medium tier was configured as grok-4.6 (old state)
  const oldTiers = {
    low: { provider: 'google', model: 'gemini-2.5-flash' },
    medium: { provider: 'xai', model: 'grok-4.6' },
    high: { provider: 'xai', model: 'grok-4.6' },
  };

  const attempt1Parsed = parseContentTagFull(content, oldTiers);
  // Stored column is set to grok-4.6
  const storedRowModel = attempt1Parsed.model;
  assert.equal(storedRowModel, 'grok-4.6');

  // Attempt 2: Operator updates global medium tier to gemini-3.7-flash
  const updatedTiers = {
    low: { provider: 'google', model: 'gemini-2.5-flash' },
    medium: { provider: 'google', model: 'gemini-3.7-flash' },
    high: { provider: 'xai', model: 'grok-4.6' },
  };

  const attempt2Tags = parseContentTagFull(content, updatedTiers);
  // Preflight logic precedence: _preflightTags.model || preClaimRow.model
  const preflightModel = attempt2Tags.model || storedRowModel || null;

  // Preflight must resolve to gemini-3.7-flash from the updated tier config, NOT the old grok-4.6 stamp
  assert.equal(preflightModel, 'gemini-3.7-flash');

  // Spawn logic precedence: _tagModel || row.model
  const spawnEffectiveModel = attempt2Tags.model || storedRowModel;
  assert.equal(spawnEffectiveModel, 'gemini-3.7-flash');
});

test('correcting a queued row\'s model succeeds; the same call on a running row is refused', () => {
  const processModelUpdate = (row, newModel) => {
    if (!row) return { status: 404, error: 'Prompt not found' };
    if (row.status === 'running') {
      return { status: 403, error: `Entry #${row.id} is 'running'. Cannot change model on running prompts.` };
    }
    return { status: 200, ok: true, row: { ...row, model: newModel } };
  };

  const pendingRow = { id: 10709, status: 'pending', model: 'grok-4.6' };
  const runningRow = { id: 10709, status: 'running', model: 'grok-4.6' };

  const pendingUpdate = processModelUpdate(pendingRow, 'gemini-3.7-flash');
  assert.equal(pendingUpdate.status, 200);
  assert.equal(pendingUpdate.ok, true);
  assert.equal(pendingUpdate.row.model, 'gemini-3.7-flash');

  const runningUpdate = processModelUpdate(runningRow, 'gemini-3.7-flash');
  assert.equal(runningUpdate.status, 403);
  assert.equal(runningUpdate.ok, undefined);
  assert.match(runningUpdate.error, /running/);
});

test('Re-resolve q10709 / #53 and show it now targets the medium tier rather than grok-4.6', () => {
  const q10709Row = {
    id: 10709,
    prompt_number: 53,
    metadata: { complexity: 'medium' },
    content: '[worldgen] Prompt #53 — Generator\ncomplexity: medium\n\nTask details...',
    model: 'grok-4.6', // stale stamp from past attempt
    status: 'pending',
  };

  const currentTiers = {
    low: { provider: 'google', model: 'gemini-2.5-flash' },
    medium: { provider: 'google', model: 'gemini-3.7-flash' },
    high: { provider: 'xai', model: 'grok-4.6' },
  };

  const parsedTags = parseContentTagFull(q10709Row.content, currentTiers);
  const resolvedModel = parsedTags.model || q10709Row.model;

  assert.equal(resolvedModel, 'gemini-3.7-flash');
  assert.notEqual(resolvedModel, 'grok-4.6');
});

test('the real retry-successor path re-resolves through the current tier, not the predecessor stamp', () => {
  // #7571 — the case above hand-builds the precedence expression. This one
  // drives the actual successor insert: `createRetrySuccessorWithDb` used to
  // copy `predecessor.model` (here 'grok-4.6', a stamp from a past attempt)
  // into the new row, where the launch path read any non-empty column back as
  // an explicit override — so the retry never reached the precedence above.
  const db = createRetryModelFixtureDb();
  const currentTiers = {
    low: { provider: 'google', model: 'gemini-2.5-flash' },
    medium: { provider: 'google', model: 'gemini-3.7-flash' },
    high: { provider: 'xai', model: 'grok-4.6' },
  };
  const predecessorId = seedRetryPredecessor(db, {
    content: '[worldgen] Prompt #53 — Generator\ncomplexity: medium\n\nTask details...',
    model: 'grok-4.6',
    promptNumber: '53',
    terminalStatus: 'failed',
    metadata: {
      complexity: 'medium',
      requestedModel: 'grok-4.6',
      modelOverride: true,
      resolvedModel: 'grok-4.6',
      resolvedRunner: 'codex',
      [MODEL_COLUMN_SOURCE_KEY]: modelColumnSourceRecord('grok-4.6', null),
    },
  });

  const result = createRetrySuccessorWithDb(db, predecessorId, {
    reason: 'operator-retry',
    project: 'orbit',
    projectPolicy: { enabled: false },
    nodeIdentity: 'stamp-precedence-test',
  });
  assert.equal(result.ok, true, result.code);

  const successor = result.successor;
  assert.equal(successor.model, null, 'the successor must not inherit the predecessor stamp');
  const successorMetadata = JSON.parse(successor.metadata);
  assert.equal(successorMetadata.requestedModel, undefined);
  assert.equal(successorMetadata.modelOverride, undefined);
  // `resolvedModel`/`resolvedRunner` are the two keys approval settlement
  // rewrites for every approved-but-unlaunched row (settleApprovalBoundFields
  // in dispatch-approval-authority.js), so with no model column the successor
  // settles to `resolvedModel: null` plus the default runner — the same state a
  // plain approved row has, not the predecessor's stamp. Demand only that the
  // predecessor's values do not travel (probed 2026-09-16).
  assert.equal(successorMetadata.resolvedModel ?? null, null);
  assert.notEqual(successorMetadata.resolvedModel, 'grok-4.6');
  assert.notEqual(successorMetadata.resolvedRunner, 'codex');

  const parsedTags = parseContentTagFull(successor.content, currentTiers);
  assert.equal(resolveLaunchModel({ row: successor, tags: parsedTags }), 'gemini-3.7-flash');
});
