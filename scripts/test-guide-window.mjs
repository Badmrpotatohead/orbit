// ─────────────────────────────────────────────────────────────────────────────
// #4689 — Guide window stress test
//
// Covers:
//  (a) Checklist persistence contract: the client persists to state.settings
//      .guideChecklist via POST /config/settings, and NO localStorage is used
//      anywhere in the Guide feature.
//  (b) Doc resolver: both new bare keys resolve, and slashed / '..' traversal
//      inputs are still rejected (the security guard is intact).
//  (c) Nav + "Where" chips: all five nav entries exist and both "Where" chips
//      wire to a resolvable doc (no dead clicks).
//
// Run: node scripts/test-guide-window.mjs
// ─────────────────────────────────────────────────────────────────────────────
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { resolveKnownOrbitDoc } from '../src/apollo/setup-docs.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const dashboard = readFileSync(join(root, 'src', 'dashboard.html'), 'utf8');
const css = readFileSync(join(root, 'src', 'dashboard.css'), 'utf8');

let failures = 0;
function ok(name, cond, detail = '') {
  const status = cond ? 'PASS' : 'FAIL';
  if (!cond) failures++;
  console.log(`  [${status}] ${name}${detail ? ' — ' + detail : ''}`);
}

// Isolate the Guide feature JS region so localStorage assertions are scoped.
// Anchor on the (unique) data declaration, not the earlier HTML overlay comment.
const guideStart = dashboard.indexOf('const ORBIT_GUIDE_NAV = [');
const guideEnd = dashboard.indexOf('Onboarding: MD Handoff Screen (Prompt #672)', guideStart);
const guideRegion = guideStart >= 0 && guideEnd > guideStart
  ? dashboard.slice(guideStart, guideEnd)
  : '';

console.log('(a) Checklist persistence contract');
ok('Guide feature region located', guideRegion.length > 2000);
ok('persists guideChecklist via POST /config/settings',
  /guideChecklist/.test(guideRegion) && /\/config\/settings/.test(guideRegion));
ok('reads state.settings.guideChecklist', /state\.settings\.guideChecklist/.test(guideRegion)
  || /state\.settings && state\.settings\.guideChecklist/.test(guideRegion));
// Match real usage (localStorage.getItem / localStorage[...]), not the word in a comment.
ok('NO localStorage usage anywhere in the Guide feature', !/localStorage\s*[.\[]/.test(guideRegion));
ok('checklist markdown export omits completion state',
  /Completion state is intentionally omitted/.test(guideRegion));

console.log('(b) Doc resolver — new keys resolve, traversal rejected');
const reviewRes = resolveKnownOrbitDoc('orbit-prompt-review-guide.md');
ok('orbit-prompt-review-guide.md resolves', reviewRes.ok === true,
  reviewRes.ok ? reviewRes.path : reviewRes.error);
const handoffRes = resolveKnownOrbitDoc('handoff-default.md');
ok('handoff-default.md resolves', handoffRes.ok === true,
  handoffRes.ok ? handoffRes.path : handoffRes.error);

for (const bad of [
  '../context/core/handoff-default.md',
  'context/core/handoff-default.md',
  '..\\handoff-default.md',
  'foo/orbit-prompt-review-guide.md',
  '../../etc/passwd',
]) {
  const r = resolveKnownOrbitDoc(bad);
  const rejected = r.ok === false
    && (r.code === 'PATH_TRAVERSAL_REJECTED' || r.code === 'UNKNOWN_FILE');
  ok(`rejects "${bad}"`, rejected, r.code || 'no-code');
}
// Slashed/backslashed inputs must specifically hit the traversal guard.
for (const trav of ['../handoff-default.md', 'a/b.md', 'a\\b.md']) {
  const r = resolveKnownOrbitDoc(trav);
  ok(`traversal guard fires for "${trav}"`, r.ok === false && r.code === 'PATH_TRAVERSAL_REJECTED', r.code);
}

console.log('(c) Nav entries + Where chips (no dead clicks)');
for (const entry of ['Alpha Tester Guide', 'How Orbit works', 'Setup checklist', 'Core features', 'Reference']) {
  ok(`nav entry present: ${entry}`, guideRegion.includes(entry));
}
for (const panel of ['Memtrace', 'Sandbox Sessions', 'Sweep', 'Audits']) {
  ok(`panel explainer absent from Guide nav: ${panel}`,
    !new RegExp(`id: '[^']+',[^\\n]+label: '${panel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`).test(guideRegion));
}
ok('panel explainers reopen from their own panels',
  /function openOrbitPanelExplainer/.test(guideRegion)
  && (dashboard.match(/<button[^>]*class="[^"]*panel-explainer-btn/g) || []).length >= 4);
ok('bottom-bar Guide button opens the window (openOrbitGuide)',
  /taskbar-guide-link[^>]*onclick="openOrbitGuide\(event\)"/.test(dashboard));
ok('legacy toggleOrbitGuideMenu popup removed',
  !/function toggleOrbitGuideMenu/.test(dashboard));

// Both Where chips must target a resolvable doc. The chip onclick is built from
// a template placeholder (`${escJsAttr(it.whereDoc)}`), so the literal filename
// lives in the CHECK_ITEMS data, not the onclick string — assert both.
const rendersOpen = /onclick="apolloOpenOrbitDoc\('\$\{escJsAttr\(it\.whereDoc\)\}'\)"/.test(guideRegion);
const rendersReveal = /onclick="apolloRevealOrbitDoc\('\$\{escJsAttr\(it\.whereDoc\)\}'\)"/.test(guideRegion);
ok('checklist render wires a "Where" (open) chip from whereDoc', rendersOpen);
ok('checklist render wires a Download (reveal) affordance from whereDoc', rendersReveal);
const whereChips = ['orbit-prompt-review-guide.md', 'handoff-default.md'];
for (const chip of whereChips) {
  const declared = guideRegion.includes(`whereDoc: '${chip}'`);
  const resolves = resolveKnownOrbitDoc(chip).ok === true;
  ok(`Where chip target "${chip}" declared + resolves`, declared && resolves && rendersOpen && rendersReveal,
    `declared=${declared} resolve=${resolves}`);
}
ok('client fallback resolver includes both new keys',
  /'orbit-prompt-review-guide\.md': 'context\/core\/orbit-prompt-review-guide\.md'/.test(dashboard)
  && /'handoff-default\.md': 'context\/core\/handoff-default\.md'/.test(dashboard));

console.log('(d) Copy corrections (no Gemini CLI / DeepSeek-as-agent in shipped copy)');
ok('no "Gemini CLI" in Guide copy', !/Gemini CLI/.test(guideRegion));
ok('agent list names Antigravity (AGY)', /Antigravity \(launched with the AGY command\)/.test(guideRegion));
ok('DeepSeek only appears as an API/local provider line',
  /local\/API providers like DeepSeek/.test(guideRegion));

console.log('(e) CSS + markdown builders present');
ok('Guide window CSS present', /\.orbit-guide-card\s*\{/.test(css));
for (const fn of ['_orbitGuideHowMarkdown', '_orbitGuideChecklistMarkdown', '_orbitGuideCoreMarkdown']) {
  ok(`toMarkdown builder present: ${fn}`, guideRegion.includes(`function ${fn}(`));
}
ok('Download exports the ACTIVE doc from its builder',
  /orbitGuideDownloadActive/.test(guideRegion));

console.log('');
if (failures) {
  console.error(`❌ ${failures} check(s) failed.`);
  process.exit(1);
}
console.log('✅ All Guide window checks passed.');
