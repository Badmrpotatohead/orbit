// #7219b — the "Release notes for this build" box in the Dispatch header used to
// BE the editor: a ~200x40px textarea wedged between the version field and the
// build buttons. Real release notes don't fit in it. This turns the header
// control into a compact status line ("Release notes: N characters") that opens
// a real popout modal to do the actual writing, per release-notes-panel.js's
// rnRenderDispatchNotesBox / rnRenderDispatchNotesModal / rnDispatchNotes* pair.
//
// The central risk: the Dispatch panel this box lives in gets fully repainted by
// a poll every couple of seconds (dashboard.html's _pbRenderBuilds -> el.innerHTML
// = `...`). If the modal were part of that markup, a repaint mid-paste would tear
// out the textarea and steal focus/caret out from under the operator. So the
// modal mounts into its own host appended straight to document.body — a SIBLING
// of the panel element, never rebuilt by the panel's own re-render — and its
// open flag / in-progress buffer live on the same persistent per-cKey state
// object the panel already uses for `dispatchDraft`, which a repaint never
// touches either. These tests exercise that contract at the state/render level,
// the same way dispatch-paste-release-notes.test.mjs does.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const panelSource = readFileSync('src/modules/release-notes-panel.js', 'utf8');

function loadPanel() {
  const hostState = {};
  const context = {
    console,
    esc: (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    escJsAttr: (v) => String(v == null ? '' : v).replace(/\\/g, '\\\\').replace(/'/g, "\\'"),
    _pbState: (key) => (hostState[key] || (hostState[key] = {})),
    _pbSectionLabel: () => '',
    _pbPanelEl: () => null,
    _pbRenderBuilds: () => {},
  };
  context.window = {};
  context.globalThis = context;
  vm.createContext(context);
  // No `document` in this context on purpose: rnDispatchNotesMount/Unmount guard
  // on `typeof document === 'undefined'` and no-op, exactly like rnRerender
  // already guards on `typeof _pbPanelEl === 'function'` elsewhere in this file.
  // That lets the state-transition logic (what this feature is actually about)
  // be tested the same way the rest of the file's renderers are: no real DOM.
  vm.runInContext(panelSource, context, { filename: 'release-notes-panel.js' });
  return context;
}

test('opening the modal sets the open flag and seeds the editor from the staged draft', () => {
  const context = loadPanel();
  const rn = context.rnState('ckey');
  rn.dispatchDraft = 'Fixed the crash on launch.';
  context.rnDispatchNotesOpenModal('ckey', 'orbit');
  assert.equal(rn.dispatchModalOpen, true);
  assert.equal(rn.dispatchModalDraft, 'Fixed the crash on launch.');
  // Seeded as a COPY, not the same string reference being mutated in place —
  // proven below by typing and confirming the staged draft doesn't move with it.
  assert.equal(rn.dispatchDraft, 'Fixed the crash on launch.');
});

test('typing then Done replaces the staged draft with the edited text', () => {
  const context = loadPanel();
  const rn = context.rnState('ckey');
  rn.dispatchDraft = 'v1 notes';
  context.rnDispatchNotesOpenModal('ckey', 'orbit');
  context.rnDispatchNotesModalInput('ckey', 'v2 notes, much longer this time.');
  context.rnDispatchNotesCloseModal('ckey', 'orbit', true);
  assert.equal(rn.dispatchDraft, 'v2 notes, much longer this time.');
  assert.equal(rn.dispatchModalOpen, false);
});

test('typing then Cancel leaves the staged draft exactly as it was', () => {
  const context = loadPanel();
  const rn = context.rnState('ckey');
  rn.dispatchDraft = 'Original staged notes.';
  context.rnDispatchNotesOpenModal('ckey', 'orbit');
  context.rnDispatchNotesModalInput('ckey', 'Something the operator typed and then abandoned.');
  context.rnDispatchNotesCloseModal('ckey', 'orbit', false);
  assert.equal(rn.dispatchDraft, 'Original staged notes.');
  assert.equal(rn.dispatchModalOpen, false);
});

test('Escape and the backdrop both wire to the same discard path as Cancel', () => {
  // The modal's own markup routes Escape (onkeydown on the overlay) and a
  // backdrop mousedown to rnDispatchNotesCloseModal(..., false) — the same
  // false/discard call Cancel's button uses. Assert the markup actually wires
  // both, since that's what "Escape closes it" and "clicking the backdrop
  // closes it" reduce to once the DOM is out of the picture.
  const context = loadPanel();
  const rn = context.rnState('ckey');
  rn.dispatchDraft = 'Staged.';
  rn.dispatchModalOpen = true;
  rn.dispatchModalDraft = 'Staged.';
  const html = context.rnRenderDispatchNotesModal('ckey', 'orbit');
  assert.match(html, /onkeydown="if\(event\.key==='Escape'\)\{event\.preventDefault\(\);rnDispatchNotesCloseModal\('ckey','orbit',false\)/);
  assert.match(html, /onmousedown="if\(event\.target===this\)\{rnDispatchNotesCloseModal\('ckey','orbit',false\)/);
  assert.match(html, /rnDispatchNotesCloseModal\('ckey','orbit',true\)/, 'Done must still commit');
});

test('a re-render while the modal is open preserves both the open flag and the in-progress text', () => {
  const context = loadPanel();
  const rn = context.rnState('ckey');
  rn.dispatchDraft = 'Staged draft.';
  context.rnDispatchNotesOpenModal('ckey', 'orbit');
  context.rnDispatchNotesModalInput('ckey', 'Half-typed paragraph the operator is still working on');
  // Simulate the Dispatch panel's poll-driven repaint: it re-renders the
  // compact header control (and the rest of the panel), never the modal.
  const headerHtml = context.rnRenderDispatchNotesBox('ckey', 'orbit');
  assert.ok(headerHtml.length > 0);
  assert.equal(rn.dispatchModalOpen, true, 'the open flag must survive a panel repaint');
  assert.equal(
    rn.dispatchModalDraft,
    'Half-typed paragraph the operator is still working on',
    'in-progress text must survive a panel repaint untouched',
  );
  // And the modal's own render still reflects that same in-progress text.
  const modalHtml = context.rnRenderDispatchNotesModal('ckey', 'orbit');
  assert.ok(modalHtml.includes('Half-typed paragraph the operator is still working on'));
});

test('the header control reflects the staged character count, not the in-progress edit', () => {
  const context = loadPanel();
  const rn = context.rnState('ckey');
  rn.dispatchDraft = 'x'.repeat(412);
  let html = context.rnRenderDispatchNotesBox('ckey', 'orbit');
  assert.ok(html.includes('412'), 'expected the staged character count to appear');
  assert.ok(/Release notes: 412 character/.test(html));

  // Opening the modal and typing must not change what the header reports —
  // only Done (a fresh render after commit) does.
  context.rnDispatchNotesOpenModal('ckey', 'orbit');
  context.rnDispatchNotesModalInput('ckey', 'y'.repeat(9));
  html = context.rnRenderDispatchNotesBox('ckey', 'orbit');
  assert.ok(html.includes('412'), 'the header must not react to an uncommitted edit');

  context.rnDispatchNotesCloseModal('ckey', 'orbit', true);
  html = context.rnRenderDispatchNotesBox('ckey', 'orbit');
  assert.ok(html.includes('Release notes: 9 characters'));
});

test('an empty staged draft renders the "no notes" state, not "0 characters"', () => {
  const context = loadPanel();
  const html = context.rnRenderDispatchNotesBox('ckey', 'orbit');
  assert.match(html, /No release notes for this build/);
});

test('an HTML-bearing body is escaped in the header control (which never echoes it) and in the modal editor', () => {
  const dangerous = '<script>alert(1)</script> & "quotes"';
  const context = loadPanel();
  const rn = context.rnState('ckey');
  rn.dispatchDraft = dangerous;

  const headerHtml = context.rnRenderDispatchNotesBox('ckey', 'orbit');
  assert.ok(!headerHtml.includes('<script>alert(1)</script>'), 'the header control must never contain a raw script tag');
  assert.ok(!headerHtml.includes('alert(1)'), 'the header control does not echo draft text at all');

  context.rnDispatchNotesOpenModal('ckey', 'orbit');
  const modalHtml = context.rnRenderDispatchNotesModal('ckey', 'orbit');
  assert.ok(!modalHtml.includes('<script>alert(1)</script>'), 'raw script tag must not appear in the modal markup');
  assert.ok(modalHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'the modal editor must render the body HTML-escaped');
  assert.ok(modalHtml.includes('&quot;quotes&quot;'), 'quotes must be escaped too, since this is interpolated into an HTML attribute-bearing document');
});

test('rnRenderDispatchNotesModal renders nothing when the modal is closed', () => {
  const context = loadPanel();
  const html = context.rnRenderDispatchNotesModal('ckey', 'orbit');
  assert.equal(html, '');
});

test('closing re-renders through the host panel (rnRerender), whether committed or cancelled', () => {
  const context = loadPanel();
  let renderCalls = 0;
  context._pbPanelEl = () => ({ fake: true });
  context._pbRenderBuilds = () => { renderCalls += 1; };
  const rn = context.rnState('ckey');
  rn.dispatchDraft = 'x';
  context.rnDispatchNotesOpenModal('ckey', 'orbit');
  context.rnDispatchNotesCloseModal('ckey', 'orbit', true);
  assert.equal(renderCalls, 1);
  context.rnDispatchNotesOpenModal('ckey', 'orbit');
  context.rnDispatchNotesCloseModal('ckey', 'orbit', false);
  assert.equal(renderCalls, 2);
});
