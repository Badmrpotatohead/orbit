import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { AUTONOMY_STALL_CONDITIONS } from '../src/autonomy-stall-detector.js';
import { QUEUE_ROW_STATUSES } from '../src/queue-all-row-schema.js';
import {
  MOBILE_PROMPT_STATUS_CATEGORY_MAP,
  mobilePromptStatusCategory,
  mobilePromptStatusLabel,
} from '../orbit-mobile/src/components/mobile/promptStatusVisibility.js';
import { buildNeedsYouEntries } from '../src/needs-you.js';
import { mechanicallyEnumeratePromptStatusWriters } from './helpers/prompt-status-writer-statuses.mjs';

const root = path.resolve(import.meta.dirname, '..');
const stallDetectorPath = 'src/autonomy-stall-detector.js';
const needsYouPath = 'src/needs-you.js';
const dashboardPath = 'src/dashboard.html';
const stallDetectorSource = fs.readFileSync(path.join(root, stallDetectorPath), 'utf8');
const needsYouSource = fs.readFileSync(path.join(root, needsYouPath), 'utf8');
const dashboardSource = fs.readFileSync(path.join(root, dashboardPath), 'utf8');
const contractSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const context = vm.createContext({ console });
context.globalThis = context;
vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
const store = context.OrbitPipelineStore;
const serverStatusSections = Object.fromEntries(Object.entries(context.OrbitPipelineItemContract.PIPELINE_STATUS_CLASSIFICATIONS)
  .map(([status, classification]) => [status, classification.section]));

// `finalizing-blocked` deliberately uses alarmAction's actionable ask-apollo
// fallback: there is no safe universal mechanical repair for an integration
// conflict. Every exception belongs here with its review rationale.
const ALARM_ACTION_ALLOWLIST = new Map([
  ['finalizing-blocked', 'Requires a prompt-specific human/Apollo integration decision.'],
]);

const EXTERNAL_ACTION_PRODUCERS = new Set([
  'scrub-log-credentials', // Security warning is routed through buildNeedsYouInventory.
  'view-conflict', // Legacy blocked-integration action remains accepted for remote payloads.
  'abandon-integration', // Legacy blocked-integration action remains accepted for remote payloads.
  'dismiss-alarm', // Suppressed incident history is produced by the incident store.
]);

function functionSource(source, name, sourcePath) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist in ${sourcePath}`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let index = bodyStart; index < source.length; index += 1) {
    const character = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = '';
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      quote = character;
      continue;
    }
    if (character === '{') depth += 1;
    if (character === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  assert.fail(`${name} in ${sourcePath} has no complete function body`);
}

function alarmActionConditionIds(source) {
  const body = functionSource(source, 'alarmAction', needsYouPath);
  const ids = new Set();
  for (const match of body.matchAll(/condition\s*===\s*['"]([^'"]+)['"]/g)) ids.add(match[1]);
  for (const match of body.matchAll(/\[([^\]]*)\]\.includes\(condition\)/g)) {
    for (const literal of match[1].matchAll(/['"]([^'"]+)['"]/g)) ids.add(literal[1]);
  }
  return ids;
}

function alarmCoverageErrors(declaredConditions, handlerSource, allowlist = ALARM_ACTION_ALLOWLIST) {
  const mapped = alarmActionConditionIds(handlerSource);
  return declaredConditions
    .map(condition => condition.id)
    .filter(id => !mapped.has(id) && !allowlist.has(id))
    .map(id => `${id} is declared in ${stallDetectorPath} but has no explicit non-fallback mapping in alarmAction() in ${needsYouPath}`);
}

function needsYouActionTypes(source) {
  return new Set([...source.matchAll(/\btype\s*:\s*['"]([^'"]+)['"]/g)].map(match => match[1]));
}

function needsYouDispatchTypes(source) {
  const body = functionSource(source, 'needsYouRunAction', dashboardPath);
  return new Set([...body.matchAll(/action\.type\s*===\s*['"]([^'"]+)['"]/g)].map(match => match[1]));
}

function needsYouLabelTypes(source) {
  const body = functionSource(source, '_needsYouActionLabel', dashboardPath);
  const objectStart = body.indexOf('({');
  const objectEnd = body.indexOf('})[action.type]', objectStart);
  assert.ok(objectStart >= 0 && objectEnd > objectStart, `label map must exist in ${dashboardPath}`);
  const labelMap = body.slice(objectStart + 2, objectEnd);
  const labels = new Set();
  for (const match of labelMap.matchAll(/(?:^|,)\s*(?:['"]([^'"]+)['"]|([a-zA-Z][\w-]*))\s*:/gm)) {
    labels.add(match[1] || match[2]);
  }
  return labels;
}

function actionCoverageErrors(producerSource, uiSource) {
  const produced = needsYouActionTypes(producerSource);
  const dispatched = needsYouDispatchTypes(uiSource);
  const labelled = needsYouLabelTypes(uiSource);
  const errors = [];
  for (const type of produced) {
    if (!dispatched.has(type)) errors.push(`${type} is produced in ${needsYouPath} but has no dispatch arm in ${dashboardPath}`);
    if (!labelled.has(type)) errors.push(`${type} is produced in ${needsYouPath} but has no label in ${dashboardPath}`);
  }
  for (const type of dispatched) {
    if (!produced.has(type) && !EXTERNAL_ACTION_PRODUCERS.has(type)) errors.push(`${type} has a dispatch arm in ${dashboardPath} but no producer in ${needsYouPath}`);
  }
  for (const type of labelled) {
    if (!produced.has(type) && !EXTERNAL_ACTION_PRODUCERS.has(type)) errors.push(`${type} has a label in ${dashboardPath} but no producer in ${needsYouPath}`);
  }
  return errors;
}

function mechanicallyEnumerateLiteralWriters() {
  return mechanicallyEnumeratePromptStatusWriters(root, QUEUE_ROW_STATUSES);
}

function coverageErrors(mapping, writers, surface) {
  const validCategories = surface === 'desktop'
    ? new Set(store.PIPELINE_SECTIONS)
    : new Set(['pending', 'running', 'other', 'completed']);
  const errors = [];
  for (const [status, statusWriters] of writers) {
    const category = mapping[status];
    if (!category || !validCategories.has(category)) {
      const handlerPath = surface === 'desktop'
        ? 'src/modules/pipeline-store.js'
        : 'orbit-mobile/src/components/mobile/promptStatusVisibility.js';
      errors.push(`${status} from ${[...statusWriters].join(', ')} has no ${surface} UI bucket in ${handlerPath}`);
    }
  }
  return errors;
}

test('#6123 every declared stall condition has an explicit alarmAction mapping or reviewed exemption', () => {
  // Importing the registry above reads the declaration from its real runtime
  // module; the handler vocabulary is independently extracted from its source.
  assert.match(stallDetectorSource, /AUTONOMY_STALL_CONDITIONS/);
  const errors = alarmCoverageErrors(AUTONOMY_STALL_CONDITIONS, needsYouSource);
  assert.deepEqual(errors, [], errors.join('\n'));
});

test('#6123 removing an alarmAction arm names the condition and both source paths', () => {
  const mapped = alarmActionConditionIds(needsYouSource);
  const condition = AUTONOMY_STALL_CONDITIONS.find(candidate => mapped.has(candidate.id));
  assert.ok(condition, 'fixture requires at least one explicitly mapped condition');
  const mutatedHandler = needsYouSource.replace(`'${condition.id}'`, `'deleted-${condition.id}'`);
  const errors = alarmCoverageErrors(AUTONOMY_STALL_CONDITIONS, mutatedHandler);
  assert.ok(errors.some(error => error.includes(condition.id)
    && error.includes(stallDetectorPath) && error.includes(needsYouPath)), errors.join('\n'));
});

test('#6123 a newly declared condition fails until its explicit exemption is reviewed', () => {
  const added = { id: 'future-condition-without-action' };
  const declared = [...AUTONOMY_STALL_CONDITIONS, added];
  const errors = alarmCoverageErrors(declared, needsYouSource);
  assert.ok(errors.some(error => error.includes(added.id)
    && error.includes(stallDetectorPath) && error.includes(needsYouPath)), errors.join('\n'));

  const reviewedAllowlist = new Map(ALARM_ACTION_ALLOWLIST);
  reviewedAllowlist.set(added.id, 'Test-only reviewed exemption proving the allowlist contract.');
  assert.deepEqual(alarmCoverageErrors(declared, needsYouSource, reviewedAllowlist), []);
});

test('#6123 every Needs You action producer, dispatch arm, and label stays bidirectionally covered', () => {
  const errors = actionCoverageErrors(needsYouSource, dashboardSource);
  assert.deepEqual(errors, [], errors.join('\n'));
});

test('#6105 every code-writable prompt status maps to exactly one visible desktop and mobile category', () => {
  const writers = mechanicallyEnumerateLiteralWriters();
  const desktopErrors = coverageErrors(serverStatusSections, writers, 'desktop');
  const mobileErrors = coverageErrors(MOBILE_PROMPT_STATUS_CATEGORY_MAP, writers, 'mobile');
  assert.deepEqual(desktopErrors, [], `desktop unmapped statuses:\n${desktopErrors.join('\n')}`);
  assert.deepEqual(mobileErrors, [], `mobile unmapped statuses:\n${mobileErrors.join('\n')}`);

  for (const status of writers.keys()) {
    const sectionCount = store.PIPELINE_SECTIONS.filter(
      (section) => store.derivePresentation({ queueRowId: 6105, status, section: serverStatusSections[status] }).section === section,
    ).length;
    assert.equal(sectionCount, 1, `${status} must render in exactly one desktop category`);
  }
});

test('#6105 coverage failure names a removed status and its source writers', () => {
  const writers = mechanicallyEnumerateLiteralWriters();
  const withoutFinalizing = { ...serverStatusSections };
  delete withoutFinalizing.finalizing;
  const errors = coverageErrors(withoutFinalizing, writers, 'desktop');
  assert.ok(errors.some((message) => message.includes('finalizing') && message.includes('src/queue.js')),
    `expected finalizing and its writers, got: ${errors.join('\n')}`);
});

test('#6105 formerly invisible scratch rows and q493 finalizing remain visible exactly once', () => {
  const statuses = [
    'finalizing', 'finalizing_blocked', 'evidence_incomplete', 'pending_confirmation',
    'cancel_requested', 'orphaned', 'detachment_failed', 'retrying', 'suspended', 'needs_input',
  ];
  let state = store.createPipelineState();
  statuses.forEach((status, index) => {
    state = store.reducePipeline(state, {
      type: 'SSE_TRANSITION',
      item: { queueRowId: 493 + index, project: 'orbit', promptNumber: 6105, status, section: serverStatusSections[status] },
    });
  });
  for (const [index, status] of statuses.entries()) {
    const key = `queue:${493 + index}`;
    const visible = store.PIPELINE_SECTIONS.flatMap(
      (section) => store.selectSectionViewModels(state, store.createOverlayState(), section),
    ).filter((model) => model.renderKey === key);
    assert.equal(visible.length, 1, `scratch status ${status} should be visible once`);
    assert.notEqual(mobilePromptStatusCategory(status), undefined, `mobile status ${status} should be categorized`);
  }
  assert.equal(store.derivePresentation({ queueRowId: 493, status: 'finalizing', section: 'verifying' }).section, 'verifying');
});

test('#7414 unknown future statuses require a server-authored section', () => {
  const raw = 'future_reconciliation_state';
  // #7926d — missing placement is surfaced, not thrown: Needs attention + tag.
  const presentation = store.derivePresentation({ queueRowId: 99999, status: raw });
  assert.equal(presentation.section, 'needs-attention');
  assert.equal(presentation.sectionUnresolved, true);
  assert.equal(mobilePromptStatusCategory(raw), 'other');
  assert.match(mobilePromptStatusLabel(raw), new RegExp(raw));
});

test('#6105 coverage extends to the Needs You decision surface without double-counting', () => {
  const rows = [
    { id: 1, project: 'orbit', prompt_number: '6118', status: 'pending_approval', content: 'Approve me' },
    { id: 2, project: 'orbit', prompt_number: '6119', status: 'finalizing_blocked', content: 'Resolve me' },
    { id: 3, project: 'orbit', prompt_number: '6120', status: 'needs_input', content: 'Answer me' },
    { id: 4, project: 'orbit', prompt_number: '6121', status: 'partial', content: 'Verify me', terminal_reason: JSON.stringify({ evidence: { verificationState: 'verification_failed' } }) },
  ];
  const entries = buildNeedsYouEntries({
    rows,
    partialMasterStatesByQueueRowId: new Map([[4, { state: 'unintegrated', availability: 'loaded' }]]),
  });
  assert.deepEqual(entries.map(entry => entry.queueRowId).sort((a, b) => a - b), [1, 2, 3, 4]);
  assert.equal(new Set(entries.map(entry => entry.key)).size, entries.length);
});
