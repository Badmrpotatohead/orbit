// Pipeline placement stability (2026-07-19).
//
// Three defects, all reported together as "my pipeline is messed up... it's lost
// all consistency on placement" plus "the pipeline is redrawing itself CONSTANTLY".
//
// 1. _rpPatchPipelineContent's pinned-layout block spliced pinned nodes back to
//    `currentSlot` — an index into `currentChildren` — inside `orderedNodes`, a
//    DIFFERENT array. Mixing index spaces dropped cards at arbitrary positions.
//    A second loop re-inserted pinned nodes whose key was absent from the model
//    entirely, so a finished run was resurrected into the active list while the
//    model also rendered it under History — the same prompt visible twice.
//    Reproduced live via CDP before the fix: current [A,B,C,D], model wants
//    [D,A,C] (B moved to History) → old code produced [D,B,A,C]; new code holds
//    [A,B,C,D] and reports 1 pending update.
//
// 2. History sorted on a completion timestamp that is still converging. The
//    completion projection rebuilds on every head change and rows legitimately
//    transition partial → completed, rewriting completed_at each time — so the
//    whole list re-sorted under the reader. Fix pins the ORDER (first-observed
//    completion time) while leaving the verdict free to keep correcting.
//
// 3. Card timestamps were parsed with a bare `new Date()`. The server emits two
//    shapes for the same fields — SQLite-naive "YYYY-MM-DD HH:MM:SS" (UTC, but
//    unmarked, so a bare parse reads it as local) and proper ISO with Z. A live
//    census found `time` arriving NAIVE on 53 rows and ISO on 33 simultaneously.
//    Mixing the shapes offset "queued for" by the local UTC offset — the same
//    row showed 6h 21m and then 10h 21m, exactly 4 hours apart, on EDT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const src = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'modules', 'pipeline.js'),
  'utf8',
);
const historyStoreSrc = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'modules', 'pipeline-store.js'),
  'utf8',
);

function extractFunction(name) {
  const start = src.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} not found`);
  const braceStart = src.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  assert.fail(`unbalanced braces in ${name}`);
}

// --- 1. Reconciler: defer, never relocate ------------------------------------

test('the reconciler never splices a currentChildren index into orderedNodes', () => {
  const body = extractFunction('_rpPatchPipelineContent');
  // The exact leak: a slot number taken from the current DOM used as an insert
  // position in the model-ordered array.
  assert.ok(!/orderedNodes\.splice\(\s*Math\.min\(\s*currentSlot/.test(body),
    'must not splice pinned nodes to a currentChildren index');
  assert.ok(!/const currentSlot = currentIndexByKey\.get\(key\)/.test(body),
    'the currentSlot relocation path must be gone entirely');
});

test('the reconciler never re-inserts a node the model dropped', () => {
  const body = extractFunction('_rpPatchPipelineContent');
  // Resurrecting a node absent from nextKeys is what put one prompt in two
  // sections at once. Nothing may add a node back on a !nextKeys.has(key) branch.
  assert.ok(!/if \(nextKeys\.has\(key\) \|\| orderedNodes\.includes\(pinnedNode\)\) continue;/.test(body),
    'the resurrect-removed-pinned-node loop must be gone');
  assert.ok(!/orderedNodes\.splice\(insertAt, 0, pinnedNode\)/.test(body),
    'must not re-insert a dropped pinned node');
});

test('a pinned card whose position or presence would change defers instead', () => {
  const body = extractFunction('_rpPatchPipelineContent');
  assert.ok(/deferredStructuralChanges/.test(body), 'must track deferred structural changes');
  // Deferral must key on both conditions: model removed it, or model moved it.
  assert.ok(/if \(!nextKeys\.has\(key\)\) \{ deferredStructuralChanges\+\+; continue; \}/.test(body),
    'a pinned card the model removed must count as deferred');
  assert.ok(/orderedNodes\.indexOf\(pinnedNode\) !== currentIndexByKey\.get\(key\)/.test(body),
    'a pinned card the model moved must count as deferred');
});

test('the deferral SETS the pending count rather than accumulating it', () => {
  const body = extractFunction('_rpPatchPipelineContent');
  const setIdx = body.indexOf('_rpSetPendingLayoutChanges(deferredStructuralChanges)');
  assert.notEqual(setIdx, -1, 'must set the absolute backlog size');
  // Bumping would re-count every poll while the view stays pinned and turn the
  // badge into a tally of render passes (the known refresh-badge defect).
  assert.ok(!/_rpBumpPendingLayoutChanges\(/.test(body),
    'the deferral path must not bump/accumulate the pending count');
});

test('the deferral still allows in-place content refresh of unpinned cards', () => {
  const body = extractFunction('_rpPatchPipelineContent');
  const deferIdx = body.indexOf('if (deferredStructuralChanges > 0)');
  assert.notEqual(deferIdx, -1, 'defer branch not found');
  const deferBlock = body.slice(deferIdx, body.indexOf('} else {', deferIdx));
  assert.ok(/!pinnedByKey\.has\(key\)/.test(deferBlock),
    'pinned cards must keep their existing node so their height cannot shift');
  // Compared through _rpComparableHtml, which normalises inline styles so a
  // FLIP-animated card is not seen as changed on every poll.
  assert.ok(/_rpComparableHtml\(nextNode\) !== _rpComparableHtml\(child\)/.test(deferBlock),
    'unpinned cards must still take content updates while the view is held');
});

// --- 2. History order is authoritative completion time ----------------------

test('history never uses first-observed time, wall clock, or observed ordinal as an ordering authority', () => {
  const selector = historyStoreSrc.slice(
    historyStoreSrc.indexOf('function selectHistoryViewModels('),
    historyStoreSrc.indexOf('function activeSortTime('),
  );
  assert.doesNotMatch(selector, /firstObservedHistorySortTime|observedOrdinal|Date\.now\(/);
  assert.match(selector, /resolveTerminalCompletionTimestamp\(item\)/);
  assert.match(selector, /Timestamped cards always come first/);
  assert.doesNotMatch(src, /function _rpPipelineObserveTerminalItems\(/);
});

test('overlay persistence is bounded without participating in history order', () => {
  assert.match(src, /OrbitPipelineStore\.pruneOverlay\(/);
  assert.match(historyStoreSrc, /while \(order\.length > limit && removable\.length\)/,
    'stale overlay entries must be pruned to a fixed limit');
});

// --- 3. Zone-aware timestamp parsing -----------------------------------------

test('card wait and elapsed times parse through the zone-aware helper', () => {
  assert.ok(!/new Date\(waitStartVal\)/.test(src) && !/new Date\(waitCreateVal\)/.test(src),
    '"queued for" must not bare-parse either side');
  assert.ok(!/Date\.now\(\) - new Date\(startVal\)\.getTime\(\)/.test(src),
    'the running elapsed clock must not bare-parse startedAt');
  assert.ok(/_rpParseDateValue\(waitStartVal\)/.test(src) && /_rpParseDateValue\(waitCreateVal\)/.test(src),
    'both wait endpoints must use _rpParseDateValue');
  assert.ok(/data-rp-duration-since/.test(src),
    'running cards must carry their start timestamp for the in-place ticker');
  assert.ok(/_rpParseDateValue\(raw\)/.test(extractFunction('_rpTickRelativeAgoLabels')),
    'the in-place elapsed ticker must use _rpParseDateValue');
});

// --- 4. Inline editor survives re-render ------------------------------------
//
// rpPipelineEditPrompt swaps a card's <pre> for a <textarea> IN PLACE; there is
// no modal, so the editor's lifetime is the card node's lifetime. The reconciler
// keeps a card only when its outerHTML matches the model's — which an open
// editor guarantees it does not — so the next render replaced the node and the
// editor vanished ("opens the edit and then immediately closes it"). Measured
// live: in-card DOM died after 504ms; with the guard it survived >22s while a
// control card still refreshed after 1001ms.

test('the reconciler holds a card that has an inline editor open', () => {
  const body = extractFunction('_rpPatchPipelineContent');
  // The editor guard is now folded into _rpIsCardInteractionLocked, which also
  // covers a card the pointer is pressed on (a replacement mid-press cancels
  // the click outright).
  const guardIdx = body.indexOf('_rpIsCardInteractionLocked(current)');
  assert.notEqual(guardIdx, -1, 'the keep path must check the interaction lock');
  assert.ok(/_rpIsEditingCard\(el\) \|\| _rpIsPointerHeldCard\(el\)/.test(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'modules', 'pipeline.js'), 'utf8')),
    'the lock must cover BOTH editing and pointer-held cards');
  const pinnedIdx = body.indexOf('pinnedByKey.has(key)');
  assert.ok(guardIdx < pinnedIdx,
    'the editing guard must be evaluated before the pinned/content branches');
  // The defer path must not content-replace an editing card either.
  assert.ok(/!_rpIsCardInteractionLocked\(child\)/.test(body),
    'the deferral path must skip content replacement for a locked card');
});

test('editing state is set before the first render and cleared on cancel', () => {
  const open = extractFunction('rpPipelineEditPrompt');
  const setIdx = open.indexOf('_rpSetCardEditing(itemId, true)');
  const renderIdx = open.indexOf('rpPipelineRender({ force: true })');
  assert.ok(setIdx !== -1 && renderIdx !== -1 && setIdx < renderIdx,
    'the card must be marked as editing BEFORE any render can swap the node');
  assert.ok(/_rpSetCardEditing\('\$\{esc\(itemId\)\}', false\); rpPipelineRender/.test(open),
    'Cancel must release the hold before re-rendering');
});

test('a failed save keeps the editor open so unsaved text is not lost', () => {
  const dash = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'dashboard.html'),
    'utf8',
  );
  const start = dash.indexOf('async function _rpPipelineSaveEdit(');
  assert.notEqual(start, -1, '_rpPipelineSaveEdit not found');
  const fn = dash.slice(start, dash.indexOf('\n}', start));
  assert.ok(/_rpPipelineSaveEdit\(project, queueRowId, itemId\)/.test(fn),
    'save must receive the itemId so it can release the hold');
  const releaseIdx = fn.indexOf('_rpSetCardEditing?.(itemId, false)');
  const successIdx = fn.indexOf("showToast('Prompt updated.'");
  assert.ok(releaseIdx !== -1 && successIdx !== -1 && releaseIdx > successIdx,
    'the hold must be released only AFTER a confirmed successful save');
  const refreshIdx = fn.indexOf('rpPipelineRefresh({ force: true })');
  assert.ok(releaseIdx < refreshIdx,
    'the hold must be released before the refresh that repaints the card');
});

test('_rpParseDateValue still treats an unmarked SQLite timestamp as UTC', () => {
  const body = extractFunction('_rpParseDateValue');
  assert.ok(/value\.replace\(' ', 'T'\) \+ \(value\.includes\('\+'\) \|\| value\.includes\('Z'\) \? '' : 'Z'\)/.test(body),
    'naive "YYYY-MM-DD HH:MM:SS" must be normalized to UTC, not read as local');
});
