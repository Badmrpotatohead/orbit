/**
 * #7571 — a retry routes through the current model picker, not the failed
 * attempt's model.
 *
 * Measured 2026-09-16, Image Studio: #870/#871/#872/#874 failed on
 * gemini-3.8-flash and every retry (870a, 871a, 871b, 872a, 872b, 874a)
 * relaunched on the same failing runner, because `createRetrySuccessorWithDb`
 * copied `predecessor.model` into the successor's column and the launch path
 * read any non-empty column as an explicit override.
 *
 * These cases drive the real successor insert, the real content-tag parser and
 * the real launch-model rule, so a regression in any hop fails here. The rule
 * they encode: `prompts.model` is an override only when the operator chose it
 * for that row; a value Orbit stamped from tier resolution describes a finished
 * attempt and must not be re-read as an instruction.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { assertSourceContains, assertSourceLacks } from './helpers/assert-source-contains.mjs';
import {
  createRetryModelFixtureDb,
  seedRetryPredecessor,
} from './helpers/retry-successor-model-fixture.mjs';
import {
  MODEL_COLUMN_SOURCE_KEY,
  modelColumnSourceRecord,
  operatorModelColumn,
  resolveLaunchModel,
} from '../src/model-column-authority.js';
import { createRetrySuccessorWithDb } from '../src/retry-successor.js';
import { parseContentTagFull } from '../src/server.js';

// The operator's live global picker on 2026-09-16: medium is xai/grok-4.6, and
// gemini-3.8-flash is in no tier at all — it is the dead stamp the retries
// inherited.
const CURRENT_TIERS = {
  low: { provider: 'google', model: 'gemini-2.5-flash' },
  medium: { provider: 'xai', model: 'grok-4.6' },
  high: { provider: 'xai', model: 'grok-4.6' },
};

const RETRY_STALE_KEYS = [
  'requestedModel',
  'modelOverride',
  'resolvedModel',
  'resolvedProvider',
  'resolvedRunner',
  'routingRequest',
  'routingTruth',
  MODEL_COLUMN_SOURCE_KEY,
];

/**
 * The launch model exactly as src/spawn/spawn-claude-code.js composes it:
 * parseContentTagFull(row.content, tiers) then
 * resolveLaunchModel({ row: { model, metadata }, tags }).
 */
function launchModelFor(row, tiers = CURRENT_TIERS) {
  return resolveLaunchModel({ row, tags: parseContentTagFull(row.content, tiers) });
}

function createSuccessor(db, predecessorId, { model = null } = {}) {
  const result = createRetrySuccessorWithDb(db, predecessorId, {
    reason: 'operator-retry',
    project: 'orbit',
    projectPolicy: { enabled: true },
    nodeIdentity: 'retry-model-test',
    model,
  });
  assert.equal(result.ok, true, result.code);
  return result.successor;
}

test('a tier-stamped predecessor retries onto the CURRENT tier model, not the stamp', () => {
  const db = createRetryModelFixtureDb();
  const content = '[Orbit] Prompt #7702 — Renderer rollback\ncomplexity: medium\n\nRebuild the renderer pass.';
  const predecessorId = seedRetryPredecessor(db, {
    content,
    model: 'gemini-3.8-flash',
    promptNumber: '7702',
    terminalStatus: 'failed',
    metadata: {
      complexity: 'medium',
      requestedModel: 'gemini-3.8-flash',
      modelOverride: true,
      resolvedModel: 'gemini-3.8-flash',
      resolvedProvider: 'google',
      resolvedRunner: 'antigravity',
      routingRequest: { modelSource: 'tier', requestedComplexity: 'medium' },
      [MODEL_COLUMN_SOURCE_KEY]: modelColumnSourceRecord('gemini-3.8-flash', null),
      attachments: [{ path: 'context/rollback.png' }],
    },
  });

  const successor = createSuccessor(db, predecessorId);

  // The successor owns no model at all, so nothing can be re-read as an
  // instruction the author never wrote.
  assert.equal(successor.model, null, 'the successor must not inherit the stamped model column');
  const successorMetadata = JSON.parse(successor.metadata);
  // The predecessor's routing record must not travel. `resolvedModel` and
  // `resolvedRunner` are the two keys approval settlement rewrites afterwards
  // (settleApprovalBoundFields in dispatch-approval-authority.js runs for every
  // approved row that has not launched): with no model column and no recorded
  // provider the successor settles to `resolvedModel: null` and the machinery's
  // default runner, i.e. exactly what a plain approved row carries — probed
  // 2026-09-16, not the predecessor's values. They are asserted as "not the
  // predecessor's" below instead of being demanded absent.
  const REWRITTEN_BY_APPROVAL_SETTLEMENT = new Set(['resolvedModel', 'resolvedRunner']);
  for (const key of RETRY_STALE_KEYS) {
    if (REWRITTEN_BY_APPROVAL_SETTLEMENT.has(key)) continue;
    assert.equal(successorMetadata[key], undefined, `${key} must not be copied into the successor`);
  }
  assert.equal(successorMetadata.resolvedModel ?? null, null, 'an unlaunched successor has no resolved model');
  assert.notEqual(successorMetadata.resolvedModel, 'gemini-3.8-flash', "the predecessor's stamped model must not survive");
  assert.notEqual(successorMetadata.resolvedRunner, 'antigravity', "the predecessor's runner must not survive");
  // Metadata that is not a routing decision still travels with the successor.
  assert.deepEqual(successorMetadata.attachments, [{ path: 'context/rollback.png' }]);
  assert.equal(successorMetadata.retryLineage.predecessorQueueRowId, predecessorId);

  // At launch the successor resolves through the live picker: medium -> grok-4.6.
  const tags = parseContentTagFull(successor.content, CURRENT_TIERS);
  assert.equal(tags.complexityLevel, 'medium');
  assert.equal(tags.model, 'grok-4.6');
  assert.equal(tags.modelOverride, false);
  assert.equal(launchModelFor(successor), 'grok-4.6');

  // Failing-first contrast: the pre-#7571 rule read any non-empty column as an
  // override, which is exactly what relaunched every successor on the dead
  // model. This is the assertion the fix removes.
  const predecessor = db.prepare('SELECT * FROM prompts WHERE id = ?').get(predecessorId);
  assert.equal(predecessor.model, 'gemini-3.8-flash');
  const legacyRule = row => (row.model ? row.model : null) || parseContentTagFull(row.content, CURRENT_TIERS).model;
  assert.equal(legacyRule({ model: predecessor.model, content: successor.content }), 'gemini-3.8-flash');
});

test('an explicit `model:` line in the prompt content still applies on retry', () => {
  const db = createRetryModelFixtureDb();
  const content = '[Orbit] Prompt #7703 — Pinned renderer\ncomplexity: medium\nmodel: gemini-3.8-flash\n\nKeep the pinned model.';
  const predecessorId = seedRetryPredecessor(db, {
    content,
    model: 'gemini-3.8-flash',
    promptNumber: '7703',
    terminalStatus: 'failed',
    metadata: { complexity: 'medium' },
  });

  const successor = createSuccessor(db, predecessorId);
  assert.equal(successor.model, null);

  const tags = parseContentTagFull(successor.content, CURRENT_TIERS);
  assert.equal(tags.modelOverride, true, 'the model: line is explicit author intent');
  assert.equal(tags.model, 'gemini-3.8-flash');
  assert.equal(launchModelFor(successor), 'gemini-3.8-flash', 'an explicit model: line survives the retry');
  assert.notEqual(launchModelFor(successor), CURRENT_TIERS.medium.model, 'the tier must not override the author');
});

test('an operator model chosen for one row is honored there, and its retry follows the current tier', () => {
  // The state PATCH /api/queue/:id/model leaves behind in routes/queue.js:
  // setPromptModel(id, newModel) plus a provenance record naming the operator.
  const operatorPick = 'gemini-3.8-flash';
  const patchedRow = {
    id: 7704,
    model: operatorPick,
    metadata: JSON.stringify({
      complexity: 'medium',
      [MODEL_COLUMN_SOURCE_KEY]: modelColumnSourceRecord(operatorPick, operatorPick),
    }),
  };
  assert.equal(operatorModelColumn(patchedRow), operatorPick, 'an operator choice is still an override');
  const patchedTags = parseContentTagFull('[Orbit] Prompt #7704 — Operator pick\ncomplexity: medium', CURRENT_TIERS);
  assert.equal(resolveLaunchModel({ row: patchedRow, tags: patchedTags }), operatorPick);

  // A retry is a NEW row: it inherits neither the column nor the per-row choice.
  const db = createRetryModelFixtureDb();
  const predecessorId = seedRetryPredecessor(db, {
    content: '[Orbit] Prompt #7704 — Operator pick\ncomplexity: medium',
    model: operatorPick,
    promptNumber: '7704',
    terminalStatus: 'failed',
    metadata: {
      complexity: 'medium',
      [MODEL_COLUMN_SOURCE_KEY]: modelColumnSourceRecord(operatorPick, operatorPick),
    },
  });

  const successor = createSuccessor(db, predecessorId);
  assert.equal(successor.model, null);
  assert.equal(launchModelFor(successor), 'grok-4.6', 'the retry follows the current tier, not the per-row pick');

  // Creating the successor must not erase the operator's choice on the
  // predecessor row itself.
  const predecessor = db.prepare('SELECT * FROM prompts WHERE id = ?').get(predecessorId);
  assert.equal(operatorModelColumn(predecessor), operatorPick);
});

test('a Retry on… model owns exactly one successor launch even when its tier differs', () => {
  const db = createRetryModelFixtureDb();
  const selectedModel = 'gemini-3.8-flash';
  const predecessorId = seedRetryPredecessor(db, {
    content: '[Orbit] Prompt #7665 — Retry on selected model\ncomplexity: medium',
    model: 'grok-4.6',
    promptNumber: '7665',
    terminalStatus: 'launch_failed',
    metadata: { complexity: 'medium', resolvedProvider: 'xai' },
  });

  const successor = createSuccessor(db, predecessorId, { model: selectedModel });
  assert.equal(successor.model, selectedModel);
  assert.equal(operatorModelColumn(successor), selectedModel, 'the selected model is recorded as an operator choice');
  assert.equal(launchModelFor(successor), selectedModel, 'the selected model beats the different medium tier');
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM prompts WHERE retry_of_queue_id = ?').get(predecessorId).count,
    1,
    'one retry request creates exactly one successor',
  );
});

test('the launch, retry, PATCH and retry-response surfaces are wired to the model-column authority', () => {
  const spawn = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const routing = readFileSync(new URL('../src/prompt-routing-plan.js', import.meta.url), 'utf8');
  assertSourceContains(spawn, /resolvePromptRoutingPlan\(/, 'spawn uses the shared routing authority');
  assertSourceContains(routing, /const columnModel = recovery\?\.model \|\| operatorModelColumn\(row\);/, 'the plan reads column authority and recovery provenance');
  assertSourceContains(spawn, /const _modelColumnRecord = _connectionRouting\s*\? rowMetadata\[MODEL_COLUMN_SOURCE_KEY\]\s*: modelColumnSourceRecord\(effectiveModel, _modelColumnOverride\);/, 'infrastructure recovery preserves the original model provenance');
  assertSourceContains(spawn, /let effectiveModel = _routingPlan\.model;/, 'spawn consumes the shared plan model');
  assertSourceContains(spawn, /rowMetadata\.modelOverride\s+= _tagModelOverride;/, 'a tier stamp is not recorded as an override');
  assertSourceLacks(spawn, /modelOverride\s+=\s+_tagModelOverride \|\| !!row\.model/, 'the old !!row.model override rule is gone');

  const retry = readFileSync(new URL('../src/retry-successor.js', import.meta.url), 'utf8');
  assertSourceContains(retry, /for \(const key of RETRY_STALE_RESOLUTION_KEYS\) delete clean\[key\];/, 'stale resolution metadata is stripped');
  assertSourceContains(retry, /model: operatorModel,/, 'the successor insert uses only the explicit retry selection');
  assertSourceContains(retry, /modelColumnSourceRecord\(operatorModel, operatorModel\)/, 'an explicit retry selection records operator provenance');

  const routes = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  assertSourceContains(routes, /\[MODEL_COLUMN_SOURCE_KEY\]: modelColumnSourceRecord\(newModel, newModel\)/, 'PATCH records the operator provenance');
  assertSourceContains(routes, /\.\.\._successorModelDisclosure\(result\.successor\)/, 'the retry response discloses the successor model');
  assertSourceContains(routes, /successorModelSource: 'operator'/, 'the retry response labels an operator-selected model');

  // Both operator-facing retry surfaces say which model the successor will run.
  for (const surface of ['../src/modules/pipeline.js', '../src/dashboard.html']) {
    assertSourceContains(
      readFileSync(new URL(surface, import.meta.url), 'utf8'),
      /successorModelMessage/,
      `${surface} names the successor model`,
    );
  }
});
