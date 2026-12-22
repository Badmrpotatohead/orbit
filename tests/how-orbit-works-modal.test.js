import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dashboardSrc = readFileSync(resolve(__dirname, '../src/dashboard.html'), 'utf8');

function extractFunctionSource(src, name) {
  const start = src.indexOf(`function ${name}`);
  assert.notEqual(start, -1, `${name} should exist`);
  const braceStart = src.indexOf('{', start);
  let depth = 0;
  let inString = null;
  let escape = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = braceStart; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') { inBlockComment = false; i += 1; }
      continue;
    }
    if (inString) {
      if (escape) { escape = false; continue; }
      if (ch === '\\') { escape = true; continue; }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '/' && next === '/') { inLineComment = true; i += 1; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i += 1; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { inString = ch; continue; }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`${name} source did not terminate`);
}

function buildHarness() {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="how-orbit-works-overlay" hidden>
      <div data-how-close="backdrop"></div>
      <section class="how-orbit-works-card" tabindex="-1">
        <button class="how-orbit-works-close"></button>
        <div id="how-orbit-works-body"></div>
        <button id="how-orbit-works-back"></button>
        <div id="how-orbit-works-progress"></div>
        <button id="how-orbit-works-next"></button>
      </section>
    </div>
    <div id="orbit-guide-overlay" hidden></div>
  </body></html>`, { url: 'http://localhost' });

  const calls = [];
  const blockStart = dashboardSrc.indexOf('var HOW_ORBIT_WORKS_STEPS');
  const blockEnd = dashboardSrc.indexOf('// ─── Onboarding: MD Handoff Screen', blockStart);
  assert.notEqual(blockStart, -1, 'modal controller block exists');
  assert.notEqual(blockEnd, -1, 'modal controller block terminates before onboarding handoff');
  const code = dashboardSrc.slice(blockStart, blockEnd)
    + '\n' + extractFunctionSource(dashboardSrc, 'apolloOpenOrbitBasicsModal')
    + '\nObject.assign(globalThis, { openHowOrbitWorksModal, closeHowOrbitWorksModal, maybeOpenHowOrbitWorksAfterDashboardLoad, maybeOpenHowOrbitWorksAfterOnboardingComplete, apolloOpenOrbitBasicsModal });';

  const context = {
    document: dom.window.document,
    window: dom.window,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    fetch: async (url, options) => {
      calls.push({ url, options, body: options?.body ? JSON.parse(options.body) : null });
      return { ok: true, json: async () => ({ ok: true }) };
    },
    state: {
      settings: {
        onboardingPath: null,
        onboardingMilestones: {},
        howOrbitWorksSeen: false,
      },
      onboarding: { pathChosen: null, milestones: {} },
    },
    esc: (value) => String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;'),
    console,
  };
  vm.createContext(context);
  vm.runInContext(code, context, { filename: 'how-orbit-works-modal.js' });
  return { dom, context, calls };
}

test('How Orbit Works modal triggers and seen persistence are correct', () => {
  const { dom, context, calls } = buildHarness();
  const overlay = dom.window.document.getElementById('how-orbit-works-overlay');

  assert.equal(context.maybeOpenHowOrbitWorksAfterDashboardLoad(), false, 'no auto-open with no path');
  context.state.settings.onboardingPath = 'guided';
  assert.equal(context.maybeOpenHowOrbitWorksAfterDashboardLoad(), false, 'guided mid-onboarding does not auto-open');

  context.state.settings.onboardingPath = 'power';
  assert.equal(context.maybeOpenHowOrbitWorksAfterDashboardLoad(), true, 'power path opens on next dashboard load');
  assert.equal(overlay.hidden, false);
  assert.equal(context.closeHowOrbitWorksModal('dismiss'), true);
  assert.deepEqual(calls.map((c) => c.body), [{ howOrbitWorksSeen: true }], 'seen flag is persisted once on first dismissal');

  context.openHowOrbitWorksModal({ source: 'manual' });
  context.closeHowOrbitWorksModal('dismiss');
  assert.equal(calls.length, 1, 'manual close after seen does not rewrite seen flag');

  context.state.settings.howOrbitWorksSeen = false;
  context.maybeOpenHowOrbitWorksAfterOnboardingComplete();
  assert.equal(overlay.hidden, false, 'completed onboarding opens when unseen');
  context.closeHowOrbitWorksModal('dismiss');
  assert.equal(calls.length, 2, 'completed-onboarding dismissal persists seen exactly once');

  context.apolloOpenOrbitBasicsModal();
  assert.equal(overlay.hidden, false, 'manual Guide menu path can reopen after seen flag');
});

// Onboarding's last beat is "click the flashing Guide", and that click is what completes
// onboarding. The completion then opened this modal on top of the Guide — two dialogs at
// once, showing the same walkthrough (the Guide's first page IS How Orbit works).
test('completing onboarding from the Guide does not stack the modal on top of it', () => {
  const { dom, context } = buildHarness();
  const overlay = dom.window.document.getElementById('how-orbit-works-overlay');
  const guide = dom.window.document.getElementById('orbit-guide-overlay');

  guide.hidden = false;
  assert.equal(context.maybeOpenHowOrbitWorksAfterOnboardingComplete(), false, 'Guide already open');
  assert.equal(overlay.hidden, true);

  // Finishing any other way (exit pill, skip) still gets the walkthrough.
  guide.hidden = true;
  assert.equal(context.maybeOpenHowOrbitWorksAfterOnboardingComplete(), true);
  assert.equal(overlay.hidden, false);
});

// These slices are tens of KB. assert.match pastes the whole input into its error,
// and on macOS node:test never finishes reporting an error that size, so a
// failure here wedged the release gate's batch instead of failing. Keep messages short.
function expect(src, re) { assert.ok(re.test(src), `expected ${re} to match`); }
function refute(src, re) { assert.ok(!re.test(src), `expected ${re} not to match`); }

test('How Orbit Works shipped copy and doc chips match the three-screen contract', () => {
  const stepsEnd = dashboardSrc.indexOf('function _howOrbitWorksSeen', dashboardSrc.indexOf('var HOW_ORBIT_WORKS_STEPS'));
  const modalSlice = dashboardSrc.slice(
    dashboardSrc.indexOf('var HOW_ORBIT_WORKS_STEPS'),
    stepsEnd
  );
  assert.notEqual(stepsEnd, -1, 'modal step definitions terminate before persistence helpers');
  refute(modalSlice, /orbit-quick-start\.md/);
  expect(modalSlice, /orbit-handbook\.md/);
  expect(modalSlice, /orbit-reference\.md/);
  expect(modalSlice, /_orbitGuideDocCardHtml/);
  expect(modalSlice, /Your coding agent builds and commits\./);
  expect(modalSlice, /Why this matters/);
  refute(modalSlice, /Hide why|Show why|toggleHowOrbitWorksWhy|how-orbit-works-why-toggle/);
  refute(modalSlice, /Gemini CLI|DeepSeek|FULL_STEPS|structure toggle|7-screen|7 screens/);
  refute(dashboardSrc, /_convIntroShow|conv-intro|conventions-intro|7-screen|7 screens/);
});
