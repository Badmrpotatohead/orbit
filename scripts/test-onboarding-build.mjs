#!/usr/bin/env node
// scripts/test-onboarding-build.mjs — onboarding regression guard.
// Exercises the critical path end-to-end: themed build → file assertions →
// icon embed → file assertions. Run against a live Orbit on :4853.
// Exits 0 on pass, non-zero on fail.
//
// Usage: node scripts/test-onboarding-build.mjs
// Required: Orbit running on :4853. Test project "qubic-test" is created and torn down.

import { readFile, writeFile, mkdir, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve } from 'node:path';

const ORBIT = 'http://localhost:4853';
const TEST_SLUG = 'qubic-test';
const TEST_PATH = resolve(homedir(), 'Orbit Projects', 'Qubic-Test');
const TMP = join(tmpdir(), `orbit-onboarding-test-${Date.now()}`);

let failures = 0;
const fail = (msg) => { console.error(`❌ FAIL: ${msg}`); failures++; };
const pass = (msg) => console.log(`✅ ${msg}`);
const step = (msg) => console.log(`\n── ${msg} ──`);

async function fetchJson(method, path, body) {
  const res = await fetch(`${ORBIT}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { _raw: text }; }
  return { status: res.status, json };
}

// ──────────────────────────────────────────────────────────────────
// Setup: 32x32 solid-color PNGs encoded inline. No external deps.
// ──────────────────────────────────────────────────────────────────

// 32x32 solid red PNG (for X piece)
const RED_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAIUlEQVRYw+3NMQEAAAjDMMC/5yEB' +
  'f1IkyXWnBwAAAAAAAADgugEBygH9w7tDGQAAAABJRU5ErkJggg==';
// 32x32 solid blue PNG (for O piece)
const BLUE_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAIUlEQVRYw+3NMQEAAAjDMMC/5yAB' +
  'v1IkyXWnBwAAAAAAAADgegEBygAAAOtzmKkAAAAASUVORK5CYII=';
// 32x32 solid green PNG (for app icon)
const GREEN_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAIUlEQVRYw+3NMQEAAAjDMMC/5yEB' +
  'f1IkyXWnBwAAAAAAAADg2gEBygH9dDABYQAAAABJRU5ErkJggg==';

async function setup() {
  step('Setup');
  await mkdir(TMP, { recursive: true });
  await writeFile(join(TMP, 'x.png'), Buffer.from(RED_PNG_B64, 'base64'));
  await writeFile(join(TMP, 'o.png'), Buffer.from(BLUE_PNG_B64, 'base64'));
  await writeFile(join(TMP, 'app.png'), Buffer.from(GREEN_PNG_B64, 'base64'));
  pass(`Test icons written to ${TMP}`);

  if (existsSync(TEST_PATH)) {
    await rm(TEST_PATH, { recursive: true, force: true });
    pass(`Cleaned up leftover ${TEST_PATH}`);
  }

  const createRes = await fetchJson('POST', '/api/test/create-project', {
    slug: TEST_SLUG,
    name: 'Qubic Test',
    path: TEST_PATH,
  });
  if (!createRes.json.ok) {
    fail(`Could not create test project: ${createRes.status} ${JSON.stringify(createRes.json)}`);
    throw new Error('Setup failed — cannot continue.');
  }
  pass(`Test project "${TEST_SLUG}" registered at ${TEST_PATH}`);
}

async function teardown() {
  step('Teardown');
  try {
    await fetchJson('DELETE', `/api/test/create-project/${TEST_SLUG}`);
    pass(`Deregistered test project "${TEST_SLUG}" from config`);
  } catch (err) { console.warn(`Could not deregister test project: ${err.message}`); }
  try {
    await rm(TMP, { recursive: true, force: true });
    pass(`Removed ${TMP}`);
  } catch (err) { console.warn(`Could not remove ${TMP}: ${err.message}`); }
  try {
    await rm(TEST_PATH, { recursive: true, force: true });
    pass(`Removed ${TEST_PATH}`);
  } catch (err) { console.warn(`Could not remove ${TEST_PATH}: ${err.message}`); }
}

async function testThemedBuild() {
  step('Test 1: Themed build via /api/qubic/build-from-theme');

  const theme = {
    bg: '#3a2818',
    bg_secondary: '#2d1f1a',
    p1_color: '#c4a882',
    p2_color: '#8b5a2b',
    mark_p1: 'X',
    mark_p2: 'O',
    font: "'Cormorant Garamond', serif",
    celebration: '⚔',
    win_color: '#f5c518',
  };

  const buildRes = await fetchJson('POST', '/api/qubic/build-from-theme', {
    project: TEST_SLUG,
    theme,
  });

  if (buildRes.status !== 200) {
    fail(`Build endpoint returned ${buildRes.status}: ${JSON.stringify(buildRes.json)}`);
    return;
  }
  if (!buildRes.json.ok) {
    fail(`Build returned ok=false: ${JSON.stringify(buildRes.json)}`);
    return;
  }
  pass(`Build endpoint returned 200 ok`);

  const indexPath = join(TEST_PATH, 'index.html');
  if (!existsSync(indexPath)) {
    fail(`index.html NOT written to ${indexPath}`);
    return;
  }
  pass(`index.html exists at ${indexPath}`);

  const s = await stat(indexPath);
  if (s.size < 10000) {
    fail(`index.html too small (${s.size} bytes, expected >10KB) — likely truncated`);
    return;
  }
  if (s.size > 50000) {
    fail(`index.html unexpectedly large (${s.size} bytes, expected <50KB) — likely has inline icons before embed step`);
    return;
  }
  pass(`index.html size reasonable (${s.size} bytes)`);

  const html = await readFile(indexPath, 'utf8');
  if (!html.includes('#c4a882')) fail(`p1_color (#c4a882) not found in HTML`);
  else pass(`p1_color present`);
  if (!html.includes('#3a2818')) fail(`bg (#3a2818) not found in HTML`);
  else pass(`bg present`);

  if (!html.includes('WINNING_LINES')) fail(`WINNING_LINES missing — game logic stripped`);
  else pass(`WINNING_LINES intact`);
  if (!html.includes('--mark-p1')) fail(`--mark-p1 CSS var missing — embed-icons will fail`);
  else pass(`--mark-p1 CSS var present`);
  if (!html.includes('--mark-p2')) fail(`--mark-p2 CSS var missing`);
  else pass(`--mark-p2 CSS var present`);
  if (!html.includes('.cell.x::after')) fail(`.cell.x::after rule missing — embed-icons will fail`);
  else pass(`.cell.x::after rule present`);
  if (!html.includes('.cell.o::after')) fail(`.cell.o::after rule missing`);
  else pass(`.cell.o::after rule present`);

  if (!Array.isArray(buildRes.json.keyDetails) || buildRes.json.keyDetails.length === 0) {
    fail(`keyDetails array missing from build response (expected post-#1263)`);
  } else {
    pass(`keyDetails array present (${buildRes.json.keyDetails.length} entries)`);
  }
}

async function testEmbedIcons() {
  step('Test 2: Embed icons via /api/qubic/embed-icons');

  const xPath = join(TMP, 'x.png');
  const oPath = join(TMP, 'o.png');
  const appPath = join(TMP, 'app.png');

  const embedRes = await fetchJson('POST', '/api/qubic/embed-icons', {
    project_slug: TEST_SLUG,
    x_icon_uri: xPath,
    o_icon_uri: oPath,
    app_icon_uri: appPath,
  });

  if (embedRes.status !== 200) {
    fail(`Embed endpoint returned ${embedRes.status}: ${JSON.stringify(embedRes.json)}`);
    return;
  }
  if (!embedRes.json.success) {
    fail(`Embed returned success=false: ${JSON.stringify(embedRes.json)}`);
    return;
  }
  pass(`Embed endpoint returned 200 success`);

  const patches = embedRes.json.patches_applied || [];
  const expectedPatches = ['--mark-p1', '--mark-p2', '.cell.x::after rule', '.cell.o::after rule', 'icon.png'];
  for (const p of expectedPatches) {
    if (!patches.includes(p)) fail(`Expected patch "${p}" not applied`);
    else pass(`Patch applied: ${p}`);
  }

  const iconPath = join(TEST_PATH, 'icon.png');
  if (!existsSync(iconPath)) {
    fail(`icon.png NOT written to ${iconPath}`);
  } else {
    pass(`icon.png written`);
  }

  const html = await readFile(join(TEST_PATH, 'index.html'), 'utf8');
  if (!html.match(/--mark-p1:\s*url\("data:image/)) {
    fail(`--mark-p1 does not contain data URI after embed`);
  } else {
    pass(`--mark-p1 patched with data URI`);
  }
  if (!html.match(/--mark-p2:\s*url\("data:image/)) {
    fail(`--mark-p2 does not contain data URI after embed`);
  } else {
    pass(`--mark-p2 patched with data URI`);
  }

  if (!html.match(/\.cell\.x::after\s*\{[^}]*background-image:\s*var\(--mark-p1\)/)) {
    fail(`.cell.x::after did not switch to background-image`);
  } else {
    pass(`.cell.x::after switched to background-image`);
  }
  if (!html.match(/\.cell\.o::after\s*\{[^}]*background-image:\s*var\(--mark-p2\)/)) {
    fail(`.cell.o::after did not switch to background-image`);
  } else {
    pass(`.cell.o::after switched to background-image`);
  }

  if (!html.includes('WINNING_LINES')) fail(`WINNING_LINES missing after embed — icon patching corrupted game logic`);
  else pass(`WINNING_LINES intact after embed`);

  const s = await stat(join(TEST_PATH, 'index.html'));
  if (s.size < 15000) {
    fail(`index.html too small after embed (${s.size} bytes) — icons likely not embedded`);
  } else {
    pass(`index.html size grew to ${s.size} bytes post-embed`);
  }
}

async function testEmbedIconsRejectsOversized() {
  step('Test 3: embed-icons rejects oversized icons (500KB cap)');

  const bigPath = join(TMP, 'big.png');
  const bigBuf = Buffer.alloc(600 * 1024, 0xff);
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  pngHeader.copy(bigBuf, 0);
  await writeFile(bigPath, bigBuf);

  const embedRes = await fetchJson('POST', '/api/qubic/embed-icons', {
    project_slug: TEST_SLUG,
    x_icon_uri: bigPath,
    o_icon_uri: join(TMP, 'o.png'),
    app_icon_uri: join(TMP, 'app.png'),
  });

  if (embedRes.status === 200 && embedRes.json.success) {
    fail(`Oversized icon was accepted — 500KB cap not enforced`);
  } else if (embedRes.json.error && /too large/i.test(embedRes.json.error)) {
    pass(`Oversized icon rejected with expected error: ${embedRes.json.error}`);
  } else {
    fail(`Oversized icon rejected but error message unexpected: ${JSON.stringify(embedRes.json)}`);
  }
}

async function testFlashThemeAutoMerge() {
  // Test 4 covers: (core) apply-theme-js endpoint with src/theme.js;
  //               (4a) flat-shape planner payload detected and routes to fast-path;
  //               (4b) wrapped-shape payload detected and builds correctly;
  //               (4c) Flash auto-merge guard accepts theme.js (root) AND src/theme.js.
  step('Test 4: Flash theme.js → apply-theme-js → index.html (regression guard for Flash fallback path)');

  // ── Core: src/theme.js → apply-theme-js ──────────────────────────
  const srcDir = join(TEST_PATH, 'src');
  await mkdir(srcDir, { recursive: true });
  const themeJs = `const theme = {
  bg: "#1a1a2e",
  bg_secondary: "#16213e",
  p1_color: "#e94560",
  p2_color: "#0f3460",
  p1_color_light: "#ff6b8a",
  p2_color_light: "#1a5276",
  mark_p1: "X",
  mark_p2: "O",
  font: "'Orbitron', monospace",
  font_import: "https://fonts.googleapis.com/css2?family=Orbitron&display=swap",
  cell_bg: "#0d0d1a",
  cell_border: "#e94560",
  cell_hover: "#1a1a3e",
  win_color: "#e94560",
  win_color_bg: "#2a0a14",
  celebration: "🚀",
  win_animation: "pulse"
};

export default theme;`;
  await writeFile(join(srcDir, 'theme.js'), themeJs, 'utf8');
  pass('Wrote src/theme.js (simulating Flash output)');

  const applyRes = await fetchJson('POST', '/api/qubic/apply-theme-js', { project: TEST_SLUG });

  if (applyRes.status !== 200) {
    fail(`apply-theme-js returned ${applyRes.status}: ${JSON.stringify(applyRes.json)}`);
    return;
  }
  if (!applyRes.json.ok) {
    fail(`apply-theme-js returned ok=false: ${JSON.stringify(applyRes.json)}`);
    return;
  }
  pass('apply-theme-js endpoint returned 200 ok');

  const indexPath = join(TEST_PATH, 'index.html');
  if (!existsSync(indexPath)) {
    fail(`index.html NOT written after apply-theme-js`);
    return;
  }
  pass('index.html exists after apply-theme-js');

  const html = await readFile(indexPath, 'utf8');
  if (!html.includes('#1a1a2e')) fail('bg (#1a1a2e) not found in HTML — theme values not applied');
  else pass('bg (#1a1a2e) present');
  if (!html.includes('#e94560')) fail('p1_color (#e94560) not found in HTML');
  else pass('p1_color (#e94560) present');
  if (!html.includes('WINNING_LINES')) fail('WINNING_LINES missing — game logic stripped during merge');
  else pass('WINNING_LINES intact');
  if (!html.includes("@import url('https://fonts.googleapis.com")) fail('font_import not injected into HTML');
  else pass('font_import injected');

  if (!Array.isArray(applyRes.json.keyDetails) || applyRes.json.keyDetails.length === 0) {
    fail('keyDetails missing from apply-theme-js response');
  } else {
    pass(`keyDetails present (${applyRes.json.keyDetails.length} entries)`);
  }

  // ── Variant 4a — Flat-shape canonical planner payload routes to fast-path ─
  step('Test 4a: Flat-shape planner payload detected by isQubicThemeBuild + builds correctly');
  const SLUG_4A = 'qubic-test-4a';
  const PATH_4A = resolve(homedir(), 'Orbit Projects', 'Qubic-Test-4a');
  try {
    const reg4a = await fetchJson('POST', '/api/test/create-project', { slug: SLUG_4A, name: 'Qubic Test 4a', path: PATH_4A });
    if (!reg4a.json.ok) { fail(`4a: Could not create test project: ${JSON.stringify(reg4a.json)}`); }
    else {
      const flatContent = `[Qubic] Prompt #1 — Theme Qubic: Neon
complexity: low
build_type: themed_merge

{
  "bg": "#0d0d1a",
  "p1_color": "#00ffcc",
  "p2_color": "#ff4080",
  "mark_p1": "X",
  "mark_p2": "O",
  "win_color": "#00ffcc",
  "font": "'Share Tech Mono', monospace"
}

## Failure Conditions
- Theme not applied = FAILURE`;
      const detectRes = await fetchJson('POST', '/api/test/qubic-detect-theme', { content: flatContent });
      if (!detectRes.json.isThemeBuild) fail('4a: isQubicThemeBuild returned false for flat-shape payload — detection broken');
      else pass('4a: isQubicThemeBuild returns true for flat-shape payload');

      if (!detectRes.json.normalizedPayload?.project || !detectRes.json.normalizedPayload?.theme) {
        fail('4a: normalizedPayload missing project or theme field — normalization broken');
      } else {
        pass('4a: normalizedPayload has {project, theme} wrapped shape');
      }

      // Verify the normalized payload successfully builds
      const buildRes4a = await fetchJson('POST', '/api/qubic/build-from-theme', {
        project: SLUG_4A,
        theme: detectRes.json.normalizedPayload?.theme || {},
      });
      if (!buildRes4a.json.ok) fail(`4a: build-from-theme failed with normalized payload: ${JSON.stringify(buildRes4a.json)}`);
      else {
        pass('4a: build-from-theme succeeded with normalized payload');
        const html4a = await readFile(join(PATH_4A, 'index.html'), 'utf8');
        if (!html4a.includes('#0d0d1a')) fail('4a: bg (#0d0d1a) not found — CSS-var substitution broken');
        else pass('4a: CSS-var values present in output index.html');
        if (!html4a.includes('WINNING_LINES')) fail('4a: WINNING_LINES missing — game logic stripped');
        else pass('4a: WINNING_LINES intact');
      }

      // False-positive guard: a real prompt must NOT be detected as a theme build
      const promptContent = `[Orbit] Prompt #999 — Fix something
complexity: low
content: Please fix the bug in the payment flow.
prompt: The checkout page is broken.`;
      const falsePositiveRes = await fetchJson('POST', '/api/test/qubic-detect-theme', { content: promptContent });
      if (falsePositiveRes.json.isThemeBuild) fail('4a: false-positive guard failed — real prompt detected as theme build');
      else pass('4a: false-positive guard works — real prompts not detected as theme builds');
    }
  } finally {
    try { await fetchJson('DELETE', `/api/test/create-project/${SLUG_4A}`); } catch { /* ignore */ }
    try { await rm(PATH_4A, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  // ── Variant 4b — Wrapped-shape payload routes to fast-path ─────────────────
  step('Test 4b: Wrapped-shape {project, theme} payload detected and builds correctly');
  const SLUG_4B = 'qubic-test-4b';
  const PATH_4B = resolve(homedir(), 'Orbit Projects', 'Qubic-Test-4b');
  try {
    const reg4b = await fetchJson('POST', '/api/test/create-project', { slug: SLUG_4B, name: 'Qubic Test 4b', path: PATH_4B });
    if (!reg4b.json.ok) { fail(`4b: Could not create test project: ${JSON.stringify(reg4b.json)}`); }
    else {
      const wrappedContent = `[Qubic] Prompt #1 — Theme Qubic: Tavern
complexity: low
build_type: themed_merge

{
  "project": "qubic",
  "theme": {
    "bg": "#2a1a0e",
    "p1_color": "#c4a882",
    "p2_color": "#8b5a2b",
    "mark_p1": "X",
    "mark_p2": "O",
    "win_color": "#f5c518",
    "font": "'Cinzel', serif",
    "description": "Gritty tavern theme"
  }
}

## Failure Conditions
- Theme not applied = FAILURE`;
      const detectRes = await fetchJson('POST', '/api/test/qubic-detect-theme', { content: wrappedContent });
      if (!detectRes.json.isThemeBuild) fail('4b: isQubicThemeBuild returned false for wrapped-shape payload');
      else pass('4b: isQubicThemeBuild returns true for wrapped-shape payload');

      // description field must NOT trigger false-positive exclusion
      const withDescContent = `{"project":"qubic","theme":{"bg":"#111","p1_color":"#fff"},"description":"test"}`;
      const descDetect = await fetchJson('POST', '/api/test/qubic-detect-theme', { content: withDescContent });
      if (!descDetect.json.isThemeBuild) fail('4b: description field incorrectly excluded wrapped payload — false-positive guard is over-broad');
      else pass('4b: description field does not break detection (not excluded)');

      const buildRes4b = await fetchJson('POST', '/api/qubic/build-from-theme', {
        project: SLUG_4B,
        theme: { bg: '#2a1a0e', p1_color: '#c4a882', p2_color: '#8b5a2b', mark_p1: 'X', mark_p2: 'O', win_color: '#f5c518' },
      });
      if (!buildRes4b.json.ok) fail(`4b: build-from-theme failed: ${JSON.stringify(buildRes4b.json)}`);
      else {
        pass('4b: build-from-theme succeeded with wrapped payload');
        const html4b = await readFile(join(PATH_4B, 'index.html'), 'utf8');
        if (!html4b.includes('#2a1a0e')) fail('4b: bg (#2a1a0e) not found in output');
        else pass('4b: CSS-var values present in output index.html');
      }
    }
  } finally {
    try { await fetchJson('DELETE', `/api/test/create-project/${SLUG_4B}`); } catch { /* ignore */ }
    try { await rm(PATH_4B, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  // ── Variant 4c — Flash auto-merge accepts theme.js (root) AND src/theme.js ─
  step('Test 4c: Flash auto-merge guard fires for theme.js (root) and src/theme.js');
  const themeJsContent = `const theme = {
  bg: "#1c1c2e",
  p1_color: "#e94560",
  p2_color: "#0f3460",
  mark_p1: "X",
  mark_p2: "O",
  win_color: "#e94560"
};
export default theme;`;

  // 4c-themejs: root-level theme.js
  const SLUG_4C_ROOT = 'qubic-test-4c-themejs';
  const PATH_4C_ROOT = resolve(homedir(), 'Orbit Projects', 'Qubic-Test-4c-themejs');
  try {
    const reg4cr = await fetchJson('POST', '/api/test/create-project', { slug: SLUG_4C_ROOT, name: 'Qubic Test 4c root', path: PATH_4C_ROOT });
    if (!reg4cr.json.ok) { fail(`4c (root): Could not create test project`); }
    else {
      await writeFile(join(PATH_4C_ROOT, 'theme.js'), themeJsContent, 'utf8');
      pass('4c (root): Wrote theme.js at project root (simulating Flash writing top-level file)');
      const mergeRes = await fetchJson('POST', '/api/test/qubic-flash-theme-merge', { project: SLUG_4C_ROOT, themeFile: 'theme.js' });
      if (!mergeRes.json.ok) fail(`4c (root): auto-merge failed for theme.js: ${JSON.stringify(mergeRes.json)}`);
      else {
        pass('4c (root): auto-merge guard fired for root-level theme.js');
        const html4cr = await readFile(join(PATH_4C_ROOT, 'index.html'), 'utf8');
        if (!html4cr.includes('#1c1c2e')) fail('4c (root): bg (#1c1c2e) not found — auto-merge did not apply values');
        else pass('4c (root): index.html written with correct CSS-var values');
        if (!html4cr.includes('WINNING_LINES')) fail('4c (root): WINNING_LINES missing after auto-merge');
        else pass('4c (root): WINNING_LINES intact');
      }
    }
  } finally {
    try { await fetchJson('DELETE', `/api/test/create-project/${SLUG_4C_ROOT}`); } catch { /* ignore */ }
    try { await rm(PATH_4C_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  // 4c-src-themejs: src/theme.js (existing path still works)
  const SLUG_4C_SRC = 'qubic-test-4c-src-themejs';
  const PATH_4C_SRC = resolve(homedir(), 'Orbit Projects', 'Qubic-Test-4c-src-themejs');
  try {
    const reg4cs = await fetchJson('POST', '/api/test/create-project', { slug: SLUG_4C_SRC, name: 'Qubic Test 4c src', path: PATH_4C_SRC });
    if (!reg4cs.json.ok) { fail(`4c (src): Could not create test project`); }
    else {
      await mkdir(join(PATH_4C_SRC, 'src'), { recursive: true });
      await writeFile(join(PATH_4C_SRC, 'src', 'theme.js'), themeJsContent, 'utf8');
      pass('4c (src): Wrote src/theme.js (confirming existing path still works)');
      const mergeResSrc = await fetchJson('POST', '/api/test/qubic-flash-theme-merge', { project: SLUG_4C_SRC, themeFile: 'src/theme.js' });
      if (!mergeResSrc.json.ok) fail(`4c (src): auto-merge failed for src/theme.js: ${JSON.stringify(mergeResSrc.json)}`);
      else {
        pass('4c (src): auto-merge guard fired for src/theme.js');
        const html4cs = await readFile(join(PATH_4C_SRC, 'index.html'), 'utf8');
        if (!html4cs.includes('#1c1c2e')) fail('4c (src): bg (#1c1c2e) not found in output');
        else pass('4c (src): index.html written with correct CSS-var values');
      }
    }
  } finally {
    try { await fetchJson('DELETE', `/api/test/create-project/${SLUG_4C_SRC}`); } catch { /* ignore */ }
    try { await rm(PATH_4C_SRC, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function testMilestonesFired() {
  step('Test 5: Milestones endpoint reachable');

  const stateRes = await fetchJson('GET', '/api/onboarding/state');
  if (stateRes.status !== 200) {
    fail(`/api/onboarding/state returned ${stateRes.status}`);
    return;
  }
  const milestones = stateRes.json.milestones || {};
  pass(`/api/onboarding/state reachable; milestones = ${JSON.stringify(milestones)}`);
}

async function main() {
  console.log(`\n🧪 Orbit onboarding regression test — ${new Date().toISOString()}\n`);
  try {
    const preflight = await fetchJson('GET', '/status').catch(() => ({ status: 0 }));
    if (preflight.status !== 200) {
      console.error(`❌ Orbit not reachable at ${ORBIT}/status — is it running?`);
      process.exitCode = 2;
      return;
    }

    await setup();
    await testThemedBuild();
    await testEmbedIcons();
    await testEmbedIconsRejectsOversized();
    await testFlashThemeAutoMerge();
    await testMilestonesFired();
  } catch (err) {
    console.error(`\n💥 Test run aborted: ${err.message}`);
    failures++;
  } finally {
    await teardown();
  }

  console.log(`\n${'─'.repeat(60)}`);
  if (failures === 0) {
    console.log(`✅ ALL CHECKS PASSED — onboarding critical path intact`);
    process.exitCode = 0;
  } else {
    console.log(`❌ ${failures} CHECK(S) FAILED — onboarding is broken`);
    process.exitCode = 1;
  }
}

main();
