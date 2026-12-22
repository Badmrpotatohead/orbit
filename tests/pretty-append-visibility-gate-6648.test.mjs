// Lane D guard (performance recovery): hidden CLI surfaces must not churn
// style/layout during agent streaming. A live sample under three-agent load
// measured ~107 style recalcs/second with zero paints; the sources were
// _prettyAppend (the one DOM-writing streaming primitive never wired into
// _pdCliEntryVisible — it forces scrollHeight/scrollTop layout reads per
// output chunk) and the 4 Hz qubic attention pulse calling getComputedStyle
// every tick.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dashboardSource = readFileSync(path.join(root, 'src', 'dashboard.html'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist in dashboard.html`);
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

function prettyContainerProbe() {
  const probe = {
    layoutReads: 0,
    appended: 0,
    removed: 0,
    scrollTopWrites: 0,
    children: { length: 0 },
    appendChild() { probe.appended += 1; },
    removeChild() { probe.removed += 1; },
  };
  for (const prop of ['scrollHeight', 'clientHeight']) {
    Object.defineProperty(probe, prop, { get() { probe.layoutReads += 1; return 100; } });
  }
  let scrollTop = 100;
  Object.defineProperty(probe, 'scrollTop', {
    get() { probe.layoutReads += 1; return scrollTop; },
    set(value) { probe.scrollTopWrites += 1; scrollTop = value; },
  });
  return probe;
}

function prettyHarness({ visible }) {
  const context = {
    console,
    _pdCliEntryVisible: () => visible,
    document: {
      createElement: () => {
        const el = { _html: '', firstChild: null };
        Object.defineProperty(el, 'innerHTML', { set() { /* children stay empty — append loop no-ops */ } });
        return el;
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(`${extractFunction(dashboardSource, '_prettyAppend')}\nthis._prettyAppend = _prettyAppend;`, context);
  return context;
}

test('hidden entries: _prettyAppend performs ZERO layout reads and ZERO DOM writes, marks dirty', () => {
  const context = prettyHarness({ visible: false });
  const pc = prettyContainerProbe();
  const entry = { _prettyContainer: pc };
  for (let i = 0; i < 50; i += 1) context._prettyAppend(entry, '<div>chunk</div>');
  assert.equal(pc.layoutReads, 0, 'hidden appends must not force layout reads');
  assert.equal(pc.appended + pc.removed + pc.scrollTopWrites, 0, 'hidden appends must not touch the DOM');
  assert.equal(entry._prettyVisibilityDirty, true, 'reveal path must know a re-render is owed');
});

test('visible entries: _prettyAppend still writes and pins scroll', () => {
  const context = prettyHarness({ visible: true });
  const pc = prettyContainerProbe();
  context._prettyAppend({ _prettyContainer: pc }, '<div>chunk</div>');
  assert.ok(pc.layoutReads > 0, 'visible appends read layout to keep the scroll pin');
  assert.equal(pc.scrollTopWrites, 1);
});

test('reveal re-render ownership: _cliSyncPrettyVisibility rebuilds the transcript for visible pretty entries', () => {
  // The drop-gate is only lossless because reveal re-renders from the stored
  // event array. Pin the source relationship the gate depends on.
  const sync = extractFunction(dashboardSource, '_cliSyncPrettyVisibility');
  assert.match(sync, /_pdCliRestorePrettyDOM\(entry\)/);
  assert.match(sync, /_pdCliRenderFilteredTranscript\(entry\)/);
});

test('qubic pulse: no getComputedStyle per tick, and no reapply while the document is hidden', () => {
  const elementsSource = extractFunction(dashboardSource, '_orbitQubicPulseElements');
  assert.doesNotMatch(elementsSource, /getComputedStyle/);
  const applySource = extractFunction(dashboardSource, '_orbitApplyQubicPulse');
  assert.match(applySource, /document\.hidden/);
});
