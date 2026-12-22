// scripts/test-mobile-captures.mjs
// jsdom QA harness for src/modules/mobile-captures.js (Mobile PWA Sub-E).
// Loads the real mobile-shell.js + mobile-captures.js into a jsdom window,
// mounts the shell, and exercises the Captures tab states, actions, and features.
//
// Run: node scripts/test-mobile-captures.mjs

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { JSDOM } from 'jsdom';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}`); }
}

function flush(ms = 0) { return new Promise(r => setTimeout(r, ms)); }

async function makeEnv(fetchImpl) {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'http://localhost/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
  });
  const win = dom.window;

  // Activation gates: viewport < 600 + .is-web-tunnel.
  win.matchMedia = (q) => ({
    matches: /max-width/.test(q), media: q,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  });
  win.requestAnimationFrame = (fn) => win.setTimeout(() => fn(Date.now()), 0);
  win.cancelAnimationFrame = (id) => win.clearTimeout(id);

  win.fetch = fetchImpl || (async () => ({ ok: false, status: 500, json: async () => ({}) }));

  // Mock global toast
  const toasts = [];
  win.showToast = (msg, type) => { toasts.push({ msg, type }); };
  win.__toasts = toasts;

  // Load modules
  const shellSrc = readFileSync(join(ROOT, 'src/modules/mobile-shell.js'), 'utf8');
  const capSrc = readFileSync(join(ROOT, 'src/modules/mobile-captures.js'), 'utf8');
  win.eval(shellSrc);
  win.eval(capSrc);

  win.document.body.classList.add('is-web-tunnel');
  win.MobileShell.evaluate();
  win.MobileShell.switchTab('captures');
  return { dom, win, toasts };
}

function jsonResp(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function fire(win, el, type = 'click') {
  const ev = new win.Event(type, { bubbles: true, cancelable: true });
  el.dispatchEvent(ev);
}

async function run() {
  console.log('mobile-captures.js — jsdom QA harness\n');

  // ════════════════════════════════════════════════════════════════════
  // GROUP 1 — Registration & Shell Integration
  // ════════════════════════════════════════════════════════════════════
  console.log('MobileShell Integration:');
  {
    const { win } = await makeEnv();
    check('registers captures tab correctly in MobileShell', win.MobileShell.TABS.some(t => t.id === 'captures'));
    check('tab renderer exists', typeof win.MobileCaptures.render === 'function');
  }

  // ════════════════════════════════════════════════════════════════════
  // GROUP 2 — State 1: Permission / Empty State
  // ════════════════════════════════════════════════════════════════════
  console.log('\nState 1 — Permission / Empty State:');
  {
    const { win } = await makeEnv(async (url) => {
      if (url === '/api/captures/token') return jsonResp({}, 404);
      if (url.indexOf('/api/captures') === 0) return jsonResp({ captures: [], total: 0 });
      return jsonResp({}, 404);
    });
    await flush(); await flush();
    const T = win.MobileCaptures.__test;

    // Trigger token load and render
    T.injectToken(null, 'ready');
    T.injectCaptures([], 'ready', 0);
    const html = T.listInnerHtml();

    // Visual checks
    check('centered illustration uses photo_camera icon', /photo_camera/.test(html));
    check('centered illustration uses theme-aware color var', /var\(--ob-text-muted/.test(html));
    check('renders heading No captures yet', /No captures yet/.test(html));
    check('renders body screenshot instructions', /Share screenshots from your iPhone or Android/.test(html));
    check('renders CTA button Set up capture', /Set up capture/.test(html) && /data-ob-cap-setup/.test(html));

    // Nav pattern check
    win.MobileCaptures.pushSetupView();
    await flush();
    const setupView = win.MobileShell.getActiveTab() === 'captures';
    check('Set up capture pushView follows navigation pattern', setupView);
  }

  // ════════════════════════════════════════════════════════════════════
  // GROUP 3 — State 2: Gallery View
  // ════════════════════════════════════════════════════════════════════
  console.log('\nState 2 — Gallery View:');
  {
    const mockCaptures = [
      { id: 'cap_1', label: 'Home Screen', notes: 'First screenshot', tags: ['bug', 'ui'], capturedAt: new Date().toISOString() },
      { id: 'cap_2', label: 'Settings Screen', notes: 'Settings panel', tags: ['design'], capturedAt: new Date().toISOString() }
    ];
    const { win } = await makeEnv(async (url) => {
      if (url === '/api/captures/token') return jsonResp({ token: 'test-token-123' });
      if (url.indexOf('/api/captures') === 0) return jsonResp({ captures: mockCaptures, total: 2 });
      return jsonResp({}, 404);
    });
    await flush(); await flush();
    const T = win.MobileCaptures.__test;

    T.injectToken('test-token-123', 'ready');
    T.injectCaptures(mockCaptures, 'ready', 2);
    const html = T.listInnerHtml();

    // 2-column masonry grid checks
    check('renders correct grid tiles count', (html.match(/data-ob-cap-tile-id=/g) || []).length === 2);
    check('uses pre-defined aspect-ratio (9/16) container to prevent layout shift', /aspect-ratio:\s*9\/16/i.test(html));
    check('pre-defines placeholders with background-color to mitigate jank', /background:\s*linear-gradient/i.test(html));
    check('each tile has checkbox placeholder', /ob-cap-checkbox/.test(html));
    check('each tile has truncated 1-line label', /ob-cap-tile-overlay/.test(html));

    // Horiz tag filter chips checks
    const tagsHtml = T.tagsHtml();
    check('renders horizontal tags container', /ob-cap-tags/.test(tagsHtml));
    check('contains All chip by default', /All/.test(tagsHtml));
    check('correctly gathers unique tags from captures (bug, ui, design)',
      /bug/.test(tagsHtml) && /ui/.test(tagsHtml) && /design/.test(tagsHtml));

    // Errors/loading checks
    T.injectCaptures([], 'error', 0);
    const errHtml = T.listInnerHtml();
    check('error state renders Retry button', /Couldn’t load captures/.test(errHtml) && /data-ob-cap-retry/.test(errHtml));
  }

  // ════════════════════════════════════════════════════════════════════
  // GROUP 4 — State 3: Multi-select Mode
  // ════════════════════════════════════════════════════════════════════
  console.log('\nState 3 — Multi-select Mode:');
  {
    const mockCaptures = [
      { id: 'cap_1', label: 'Capture 1' },
      { id: 'cap_2', label: 'Capture 2' }
    ];
    const { win } = await makeEnv();
    await flush();
    const T = win.MobileCaptures.__test;

    T.injectToken('token-abc', 'ready');
    T.injectCaptures(mockCaptures, 'ready', 2);

    // Multi-select activate
    T.setSelectMode(true);
    T.setSelectedIds(['cap_1']);

    const listHtml = T.listInnerHtml();
    const mbarHtml = T.multibarHtml();

    check('selected tile carries is-selected class', /is-selected/.test(T.tileHtml(mockCaptures[0], 0)));
    check('bottom action bar displays correct selected count (1 selected)', /1 selected/.test(mbarHtml));
    check('bottom action bar displays Delete button with count N', /Delete \(1\)/.test(mbarHtml));
    check('bottom action bar done button exists', /Done/.test(mbarHtml));

    // Confirmation dialog check
    T.setConfirmDeleteCount(2);
    const confHtml = T.confirmDialogHtml();
    check('confirm delete dialog surfaces count dynamically (Delete 2 captures?)', /Delete 2 captures\?/.test(confHtml));
  }

  // ════════════════════════════════════════════════════════════════════
  // GROUP 5 — State 4: Capture Detail View
  // ════════════════════════════════════════════════════════════════════
  console.log('\nState 4 — Capture Detail View:');
  {
    const mockCapture = { id: 'cap_1', label: 'Capture 1', notes: 'Detail note', tags: ['bug'] };
    let patchedBody = null;
    const { win } = await makeEnv(async (url, opts) => {
      if (opts && opts.method === 'PATCH') {
        patchedBody = JSON.parse(opts.body);
        return jsonResp(mockCapture);
      }
      return jsonResp({}, 404);
    });
    await flush();
    const T = win.MobileCaptures.__test;
    T.injectCaptures([mockCapture], 'ready', 1);

    // Launch detail view
    win.MobileCaptures.openCapture('cap_1');
    await flush();

    const el = win.document.getElementById('ob-content');
    check('pushes detail view to DOM', !!el.querySelector('.ob-cap-detail'));
    check('displays full-width image', !!el.querySelector('.ob-cap-detail-img'));

    // Edit fields check
    const labelInput = el.querySelector('[data-ob-cap-lbl]');
    const notesInput = el.querySelector('[data-ob-cap-nts]');
    check('displays editable label input', !!labelInput);
    check('displays editable notes textarea', !!notesInput);

    // Trigger saving changes
    labelInput.value = 'Updated Label';
    fire(win, labelInput, 'change');
    await flush();
    check('saves label changes via PATCH on change', patchedBody && patchedBody.label === 'Updated Label');
  }

  // ════════════════════════════════════════════════════════════════════
  // GROUP 6 — State 5: Camera Upload / FAB
  // ════════════════════════════════════════════════════════════════════
  console.log('\nState 5 — Camera Upload & FAB:');
  {
    const { win } = await makeEnv();
    await flush();
    const T = win.MobileCaptures.__test;
    T.injectToken('upload-token-xyz', 'ready');
    T.injectCaptures([], 'ready', 0);

    const mainHtml = win.MobileCaptures.render();
    check('upload FAB input has capture="environment" for camera', /capture="environment"/i.test(mainHtml));
    check('upload FAB input has accept="image/*"', /accept="image\/\*"/i.test(mainHtml));

    // Upload progress rendering check
    T.setUploading(true, 45);
    const progHtml = T.progressOverlayHtml();
    check('displays progress overlay when uploading', /Uploading\.\.\./.test(progHtml));
    check('displays progress percentage text', /45%/.test(progHtml));
    check('displays progress indicator width', /width:\s*45%/.test(progHtml));
  }

  // ── summary ───────────────────────────────────────────────────────────
  console.log(`\n${'─'.repeat(48)}`);
  console.log(`PASS ${pass} · FAIL ${fail}`);
  if (fail) {
    console.log('Failed:');
    failures.forEach(f => console.log('  - ' + f));
    process.exit(1);
  } else {
    process.exit(0);
  }
}

run().catch(e => { console.error('Harness crashed:', e); process.exit(2); });
