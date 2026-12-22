import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
  const open = source.indexOf('{', match.index);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < source.length && depth > 0) {
    if (source[cursor] === '{') depth += 1;
    if (source[cursor] === '}') depth -= 1;
    cursor += 1;
  }
  return source.slice(match.index, cursor);
}

const stageLaneMovementsSource = extractFunction(pipelineSource, '_rpPipelineStageLaneMovements');
const atomicDestinationSectionsSource = extractFunction(pipelineSource, '_rpPipelineAtomicDestinationSections');
const atomicReconcileOrderSource = extractFunction(pipelineSource, '_rpPipelineAtomicReconcileOrder');
const SECTIONS = ['approval', 'launchpad', 'waiting', 'running', 'verifying', 'needs-attention', 'history'];
const KEY = 'queue:536';
const REFRESH_DELAY_MS = 180_000;

function sectionForStatus(status) {
  return ['partial', 'completed', 'failed'].includes(status) ? 'history' : 'running';
}

function setup(status = 'partial') {
  const context = vm.createContext({
    OrbitPipelineStore: {
      PIPELINE_SECTIONS: SECTIONS,
      derivePresentation(item) { return { section: sectionForStatus(item.status) }; },
    },
    _rpPipelineSelectorOptionsBySection: Object.fromEntries(SECTIONS.map((section) => [
      section, { allowedKeys: new Set(section === 'running' ? [KEY] : []) },
    ])),
    _rpPipelinePendingLaneMovements: new Map(),
  });
  vm.runInContext(`
    function _rpPipelineReducerSectionForItem(item) { return OrbitPipelineStore.derivePresentation(item).section; }
    ${stageLaneMovementsSource}
    ${atomicDestinationSectionsSource}
    ${atomicReconcileOrderSource}
  `, context);
  const before = { order: [KEY], itemsByKey: { [KEY]: { renderKey: KEY, status: 'running' } } };
  const after = { order: [KEY], itemsByKey: { [KEY]: { renderKey: KEY, status } } };
  const renderedProjection = Object.fromEntries(SECTIONS.map((section) => [section, []]));
  renderedProjection.running.push(KEY);
  return { context, before, after, renderedProjection };
}

function renderedLanes(renderedProjection) {
  return SECTIONS.filter((section) => renderedProjection[section].includes(KEY));
}

function reconcileSection(context, renderedProjection, after, section, onMutation) {
  const desiredSection = sectionForStatus(after.itemsByKey[KEY].status);
  const allowed = context._rpPipelineSelectorOptionsBySection[section].allowedKeys.has(KEY);
  const desired = section === desiredSection && allowed;
  const existing = renderedProjection[section].includes(KEY);
  if (desired && !existing) {
    renderedProjection[section].push(KEY);
    onMutation('insert', section);
  } else if (!desired && existing) {
    renderedProjection[section] = renderedProjection[section].filter((key) => key !== KEY);
    onMutation('remove', section);
  }
}

function assertAlwaysReachable(samples) {
  for (const sample of samples) {
    assert.ok(sample.lanes.length >= 1, `prompt vanished after ${sample.operation} in ${sample.section}`);
  }
}

test('#6149 reproduces the stale rendered-window blackout for 180000ms', () => {
  const { context, after, renderedProjection } = setup('partial');
  const samples = [];
  const sample = (time, operation, section) => samples.push({ time, operation, section, lanes: renderedLanes(renderedProjection) });

  for (const section of SECTIONS) reconcileSection(context, renderedProjection, after, section, (operation, lane) => sample(0, operation, lane));
  assert.deepEqual(renderedLanes(renderedProjection), [], 'pre-fix projection owns the key in neither rendered lane');
  context._rpPipelineSelectorOptionsBySection.history.allowedKeys.add(KEY);
  reconcileSection(context, renderedProjection, after, 'history', (operation, lane) => sample(REFRESH_DELAY_MS, operation, lane));

  const zeroSample = samples.find((entry) => entry.lanes.length === 0);
  const restoredSample = samples.find((entry) => entry.time === REFRESH_DELAY_MS && entry.lanes.length === 1);
  assert.ok(zeroSample, 'the reproduction must observe the zero-lane state');
  assert.ok(restoredSample, 'the later full projection rebuild must restore the card');
  assert.equal(restoredSample.time - zeroSample.time, REFRESH_DELAY_MS);
});

test('#6149 terminal lane movement stays rendered-lane reachable and ends in exactly one lane', () => {
  for (const status of ['partial', 'completed', 'failed']) {
    const { context, before, after, renderedProjection } = setup(status);
    context._before = before;
    context._after = after;
    vm.runInContext('_rpPipelineStageLaneMovements(_before, _after)', context);
    const order = vm.runInContext('_rpPipelineAtomicReconcileOrder()', context);
    assert.equal(order[0], 'history', `${status} inserts into the destination first`);

    const samples = [{ operation: 'before', section: 'running', lanes: renderedLanes(renderedProjection) }];
    for (const section of order) {
      reconcileSection(context, renderedProjection, after, section, (operation, lane) => {
        samples.push({ operation, section: lane, lanes: renderedLanes(renderedProjection) });
      });
    }
    assertAlwaysReachable(samples);
    assert.deepEqual(renderedLanes(renderedProjection), ['history'], `${status} finishes in exactly the history lane`);
  }
});

test('#6149 rendered-projection assertion has teeth against remove-before-insert order', () => {
  const { context, before, after, renderedProjection } = setup('partial');
  context._before = before;
  context._after = after;
  vm.runInContext('_rpPipelineStageLaneMovements(_before, _after)', context);
  const samples = [];
  for (const section of ['running', 'history']) {
    reconcileSection(context, renderedProjection, after, section, (operation, lane) => {
      samples.push({ operation, section: lane, lanes: renderedLanes(renderedProjection) });
    });
  }
  assert.throws(() => assertAlwaysReachable(samples), /prompt vanished after remove in running/);
});
