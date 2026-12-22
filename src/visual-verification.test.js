// Run: node --test src/visual-verification.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  detectVisualVerificationNeeded,
  parseVisualReport,
  isConcreteVisualSkipReason,
  hasSweepTarget,
  registeredSweepMapPaths,
  SWEEP_TARGET_MARKERS,
  validateVisualArtifacts,
  evaluateVisualEvidence,
  buildVisualVerificationSection,
  appendVisualVerificationInstructions,
  appendAgentBrowserSafetyInstructions,
  AGENT_BROWSER_SAFETY_INSTRUCTIONS,
  skipsLiveVisualVerification,
  isUiFile,
  MISSING_VISUAL_EVIDENCE_FLAG,
  VISUAL_VERIFICATION_INSTRUCTIONS,
} from './visual-verification.js';

// ── Detection: prompt text ───────────────────────────────────────────────────
test('detects visual verification from UI prompt text', () => {
  const d = detectVisualVerificationNeeded({
    promptText: 'Reskin the Coordinator Mode ready merge panel and update the drawer layout.',
    files: [],
  });
  assert.equal(d.needed, true);
  assert.equal(d.textSignal, true);
});

test('does not trigger on backend-only prompt text', () => {
  const d = detectVisualVerificationNeeded({
    promptText: 'Refactor the queue finalization resolver to dedupe attributed commits.',
    files: [],
  });
  assert.equal(d.needed, false);
});

// ── Detection: expected/changed files ────────────────────────────────────────
test('detects visual verification from expected UI file paths', () => {
  const d = detectVisualVerificationNeeded({
    promptText: 'Do the thing.',
    files: ['src/components/SettingsPanel.tsx', 'src/server.js'],
  });
  assert.equal(d.needed, true);
  assert.equal(d.fileSignal, true);
  assert.ok(d.uiFiles.includes('src/components/SettingsPanel.tsx'));
});

test('detects visual verification from actual changed UI files at finalization', () => {
  const d = detectVisualVerificationNeeded({
    promptText: 'Backend cleanup.',
    files: ['src/dashboard.html'],
    phase: 'finalization',
  });
  assert.equal(d.needed, true);
  assert.equal(d.fileSignal, true);
});

test('denylist paths do not trigger by themselves', () => {
  const d = detectVisualVerificationNeeded({
    promptText: 'Update docs and tests.',
    files: [
      'tests/queue-finalization.test.js',
      'src/foo.test.js',
      'README.md',
      'migrations/001_add_col.sql',
      'context/run-notes/prompt-1.md',
      'package.json',
    ],
    phase: 'finalization',
  });
  assert.equal(d.needed, false);
  assert.equal(d.fileSignal, false);
});

test('finalization trusts changed files over incidental prompt prose', () => {
  // Prompt mentions "dashboard" but the actual change set is backend-only.
  const d = detectVisualVerificationNeeded({
    promptText: 'Fix the dashboard data feed API endpoint.',
    files: ['src/routes/queue.js', 'src/server.js'],
    phase: 'finalization',
  });
  assert.equal(d.needed, false);
});

test('css/scss/vue/svelte extensions are UI files', () => {
  assert.equal(isUiFile('styles/app.scss'), true);
  assert.equal(isUiFile('src/App.vue'), true);
  assert.equal(isUiFile('src/Widget.svelte'), true);
  assert.equal(isUiFile('src/server.js'), false);
  assert.equal(isUiFile('src/foo.test.tsx'), false); // denylisted despite .tsx
});

// ── Report parsing ───────────────────────────────────────────────────────────
test('parses exact VISUAL_CHECK / VISUAL_ARTIFACTS / VISUAL_NOTES fields', () => {
  const raw = `Some prose first.

VISUAL_CHECK: passed
VISUAL_ARTIFACTS:
- artifacts/prompt-4720/dashboard-settings.png
- artifacts/prompt-4720/dashboard-mobile.png
VISUAL_NOTES:
- route: /settings
- viewport: 1440x900
- state: loaded
- notes: Verified the updated settings panel.
`;
  const parsed = parseVisualReport(raw);
  assert.equal(parsed.present, true);
  assert.equal(parsed.check, 'passed');
  assert.deepEqual(parsed.artifacts, [
    'artifacts/prompt-4720/dashboard-settings.png',
    'artifacts/prompt-4720/dashboard-mobile.png',
  ]);
  assert.equal(parsed.notes.route, '/settings');
  assert.equal(parsed.notes.viewport, '1440x900');
  assert.match(parsed.notes.notes, /settings panel/);
});

test('parseVisualReport reports absence when no block present', () => {
  const parsed = parseVisualReport('Just a normal completion with no visual block.');
  assert.equal(parsed.present, false);
  assert.equal(parsed.check, null);
  assert.deepEqual(parsed.artifacts, []);
});

test('parseVisualReport recognizes skipped with a skip reason', () => {
  const parsed = parseVisualReport(`VISUAL_CHECK: skipped
VISUAL_NOTES:
- notes: no runnable dev server command in package.json`);
  assert.equal(parsed.check, 'skipped');
  assert.match(parsed.notes.notes, /dev server/);
});

// ── Skip-reason quality ──────────────────────────────────────────────────────
test('accepts concrete skip reasons', () => {
  assert.equal(isConcreteVisualSkipReason('no runnable dev server command in package.json'), true);
  assert.equal(isConcreteVisualSkipReason('browser tooling unavailable'), true);
  assert.equal(isConcreteVisualSkipReason('app start failure — port 3000 in use'), true);
  assert.equal(isConcreteVisualSkipReason('server start timeout after 60s'), true);
  assert.equal(isConcreteVisualSkipReason('unknown route for the changed screen'), true);
});

test('rejects generic skip reasons', () => {
  assert.equal(isConcreteVisualSkipReason('not possible'), false);
  assert.equal(isConcreteVisualSkipReason('unsupported environment'), false);
  assert.equal(isConcreteVisualSkipReason(''), false);
  assert.equal(isConcreteVisualSkipReason('n/a'), false);
});

test('accepts configured live visual verification opt-out as a concrete skip reason', () => {
  assert.equal(
    isConcreteVisualSkipReason('project setting skipLiveVisualVerification active; static verification performed'),
    true,
  );
});

// ── Artifact validation ──────────────────────────────────────────────────────
test('validates local artifact path existence when possible', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-visual-'));
  mkdirSync(join(dir, 'artifacts'), { recursive: true });
  writeFileSync(join(dir, 'artifacts', 'shot.png'), 'x');
  const res = validateVisualArtifacts(['artifacts/shot.png', 'artifacts/missing.png'], dir);
  assert.deepEqual(res.valid, ['artifacts/shot.png']);
  assert.deepEqual(res.missing, ['artifacts/missing.png']);
  assert.equal(res.validatable, true);
});

test('accepts sweep references structurally', () => {
  const res = validateVisualArtifacts(['sweep:check-1234', '.sweep/captures/home.png'], '');
  assert.equal(res.sweep.length, 2);
  assert.equal(res.valid.length, 2);
});

// ── Evidence evaluation → missing_visual_evidence ────────────────────────────
test('not needed → ok, no flag', () => {
  const r = evaluateVisualEvidence({ needed: false, report: '', projectPath: '' });
  assert.equal(r.ok, true);
  assert.equal(r.flag, null);
});

test('passed with a valid artifact → ok', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-visual-'));
  writeFileSync(join(dir, 'shot.png'), 'x');
  const report = `VISUAL_CHECK: passed
VISUAL_ARTIFACTS:
- shot.png
VISUAL_NOTES:
- route: /home`;
  const r = evaluateVisualEvidence({ needed: true, report, projectPath: dir });
  assert.equal(r.ok, true);
  assert.equal(r.flag, null);
  assert.equal(r.hasValidEvidence, true);
});

test('passed but artifact file missing → flag (never silently pass)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-visual-'));
  const report = `VISUAL_CHECK: passed
VISUAL_ARTIFACTS:
- ghost.png
VISUAL_NOTES:
- route: /home`;
  const r = evaluateVisualEvidence({ needed: true, report, projectPath: dir });
  assert.equal(r.ok, false);
  assert.equal(r.flag, MISSING_VISUAL_EVIDENCE_FLAG);
});

test('skipped with concrete blocker → ok', () => {
  const report = `VISUAL_CHECK: skipped
VISUAL_NOTES:
- notes: no runnable dev server command in package.json`;
  const r = evaluateVisualEvidence({ needed: true, report, projectPath: '' });
  assert.equal(r.ok, true);
  assert.equal(r.hasConcreteSkip, true);
});

test('skipped with generic reason → flag', () => {
  const report = `VISUAL_CHECK: skipped
VISUAL_NOTES:
- notes: not possible`;
  const r = evaluateVisualEvidence({ needed: true, report, projectPath: '' });
  assert.equal(r.ok, false);
  assert.equal(r.flag, MISSING_VISUAL_EVIDENCE_FLAG);
});

test('UI-changing work with no visual block at all → flag', () => {
  const r = evaluateVisualEvidence({ needed: true, report: 'Shipped the panel. Looks good.', projectPath: '' });
  assert.equal(r.ok, false);
  assert.equal(r.flag, MISSING_VISUAL_EVIDENCE_FLAG);
  assert.equal(r.present, false);
});

// ── Instruction injection ────────────────────────────────────────────────────
test('buildVisualVerificationSection injects only when needed', () => {
  assert.equal(buildVisualVerificationSection({ promptText: 'refactor backend queue', files: [] }), '');
  const section = buildVisualVerificationSection({ promptText: 'update the onboarding screen copy', files: [] });
  assert.match(section, /Visual Verification Required/);
  assert.match(section, /VISUAL_CHECK: passed \| failed \| skipped/);
});

test('appendVisualVerificationInstructions is a no-op for backend prompts', () => {
  const body = 'Do backend work.';
  assert.equal(appendVisualVerificationInstructions(body, { promptText: body, files: ['src/server.js'] }), body);
});

test('appendVisualVerificationInstructions appends for UI prompts', () => {
  const body = 'Restyle the settings panel.';
  const out = appendVisualVerificationInstructions(body, { promptText: body, files: [] });
  assert.ok(out.startsWith(body));
  assert.match(out, /Visual Verification Required/);
});

test('project metadata can opt into static visual verification fallback', () => {
  const projectMeta = { settings: { skipLiveVisualVerification: true } };
  assert.equal(skipsLiveVisualVerification(projectMeta), true);

  const section = buildVisualVerificationSection({
    promptText: 'Restyle the dashboard panel.',
    files: ['src/dashboard.html'],
    projectMeta,
  });
  assert.match(section, /static fallback/i);
  assert.match(section, /Do not open a browser, Playwright/);
  assert.doesNotMatch(section, /Open the changed screen with browser\/Playwright/);
});

test('projects without opt-out keep live screenshot instructions', () => {
  const section = buildVisualVerificationSection({
    promptText: 'Restyle the dashboard panel.',
    files: ['src/dashboard.html'],
    projectMeta: { settings: {} },
  });
  assert.match(section, /Open the changed screen with browser\/Playwright/);
  assert.doesNotMatch(section, /static fallback/i);
});

test('#7396 browser safety instructions are universal and expose one sanctioned wrapper', () => {
  assert.match(AGENT_BROWSER_SAFETY_INSTRUCTIONS, /ORBIT_AGENT_BROWSER_HELPER/);
  assert.match(AGENT_BROWSER_SAFETY_INSTRUCTIONS, /headless, hidden/);
  assert.match(AGENT_BROWSER_SAFETY_INSTRUCTIONS, /absolute run profiles/);
  assert.match(AGENT_BROWSER_SAFETY_INSTRUCTIONS, /limited to one retry/);
  assert.match(AGENT_BROWSER_SAFETY_INSTRUCTIONS, /operator-owned browser controller/);
  const backendPrompt = appendAgentBrowserSafetyInstructions('Refactor a queue resolver.');
  assert.match(backendPrompt, /Managed browser automation/);
  assert.equal(appendAgentBrowserSafetyInstructions('x', { enabled: false }), 'x');
});


// ── #7054 — a project with a Sweep target cannot answer "static review" ───────
//
// Preferences shipped visibly broken through three layers that each passed it.
// This was the third: `skipLiveVisualVerification` is set for Orbit, so every
// UI-changing prompt could report
//   VISUAL_CHECK: skipped / route: static review /
//   state: project setting skipLiveVisualVerification active
// and satisfy the contract with no rendered evidence at all. Where the screens are
// mapped and reachable, that is a decision, not a blocker.

test('#7054 — a project carrying .sweep/surfaces.cjs is a registered Sweep target', () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  assert.equal(hasSweepTarget(repoRoot), true, 'Orbit itself has a Sweep target');
  assert.equal(hasSweepTarget(join(repoRoot, 'src')), false);
  assert.equal(hasSweepTarget(''), false);
  assert.equal(hasSweepTarget(null), false);
});

// #8021 — Sweep's own default map name is `.sweep/surfaces.js`, and its viewer's
// "New project" flow seeds exactly that file. Detection that only knew Orbit's
// `.cjs` left every project onboarded through Sweep's UI without a target.
function sweepProject(mapPath) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-sweep-target-'));
  if (mapPath) {
    mkdirSync(join(dir, mapPath, '..'), { recursive: true });
    writeFileSync(join(dir, mapPath), "module.exports = { TARGET: { id: 'x' }, SURFACES: [] };\n");
  }
  return dir;
}

function sweepRegistry(entries) {
  const sweepRoot = mkdtempSync(join(tmpdir(), 'orbit-sweep-repo-'));
  mkdirSync(join(sweepRoot, 'config'), { recursive: true });
  const file = join(sweepRoot, 'config', 'targets.generated.json');
  writeFileSync(file, JSON.stringify(entries));
  return { sweepRoot, file };
}

test('#8021 — .sweep/surfaces.js (Sweep\'s default map) and .sweep/surfaces.cjs both count', () => {
  assert.deepEqual(SWEEP_TARGET_MARKERS, ['.sweep/surfaces.cjs', '.sweep/surfaces.js']);
  assert.equal(hasSweepTarget(sweepProject('.sweep/surfaces.js')), true);
  assert.equal(hasSweepTarget(sweepProject('.sweep/surfaces.cjs')), true);
  assert.equal(hasSweepTarget(sweepProject(null)), false);
  assert.equal(hasSweepTarget(sweepProject('.sweep/other.js')), false, 'an unregistered custom map is not guessed');
});

test('#8021 — a custom mapPath registered in Sweep\'s targets registry counts', () => {
  const project = sweepProject('ui/sweep-map.cjs');
  const other = sweepProject('ui/sweep-map.cjs');
  const { file } = sweepRegistry({ app: { repoPath: project, mapPath: 'ui/sweep-map.cjs' } });
  assert.deepEqual(registeredSweepMapPaths(project, [file]), ['ui/sweep-map.cjs']);
  assert.equal(hasSweepTarget(project, { registryFiles: [file] }), true);
  assert.equal(hasSweepTarget(project), false, 'without the registry the custom path is unknown');
  assert.equal(hasSweepTarget(other, { registryFiles: [file] }), false, 'another repo\'s pointer does not count');
});

test('#8021 — registry pointers resolve like Sweep and never escape the project', () => {
  // A relative repoPath resolves from the Sweep repo root, as in Sweep; an omitted
  // mapPath means Sweep's default.
  const project = sweepProject('.sweep/surfaces.js');
  const sweepRoot = mkdtempSync(join(tmpdir(), 'orbit-sweep-repo-'));
  mkdirSync(join(sweepRoot, 'config'), { recursive: true });
  const relFile = join(sweepRoot, 'config', 'targets.generated.json');
  writeFileSync(relFile, JSON.stringify({ rel: { repoPath: relative(sweepRoot, project) } }));
  assert.deepEqual(registeredSweepMapPaths(project, [relFile]), ['.sweep/surfaces.js']);

  const outside = sweepProject('.sweep/surfaces.js');
  const bare = sweepProject(null);
  const { file: escape } = sweepRegistry({
    a: { repoPath: bare, mapPath: relative(bare, join(outside, '.sweep', 'surfaces.js')) },
    b: { repoPath: bare, mapPath: join(outside, '.sweep', 'surfaces.js') },
  });
  assert.equal(hasSweepTarget(bare, { registryFiles: [escape] }), false);

  const corruptRoot = mkdtempSync(join(tmpdir(), 'orbit-sweep-corrupt-'));
  const corrupt = join(corruptRoot, 'targets.generated.json');
  writeFileSync(corrupt, '{ not json');
  assert.deepEqual(registeredSweepMapPaths(bare, [corrupt, join(corruptRoot, 'missing.json')]), []);
});

test('#8021 — finalization treats a Sweep-registered map as a target', () => {
  const project = sweepProject('ui/sweep-map.cjs');
  const { file } = sweepRegistry({ app: { repoPath: project, mapPath: 'ui/sweep-map.cjs' } });
  const report = [
    'VISUAL_CHECK: skipped',
    'VISUAL_NOTES:',
    '- route: static review',
    '- state: project setting skipLiveVisualVerification active',
  ].join('\n');
  const without = evaluateVisualEvidence({ needed: true, report, projectPath: project });
  const withRegistry = evaluateVisualEvidence({
    needed: true, report, projectPath: project, sweepRegistryFiles: [file],
  });
  assert.equal(without.ok, true);
  assert.equal(withRegistry.ok, false);
  assert.equal(withRegistry.sweepTargetRegistered, true);
});

test('#7054 — static review stays concrete for a project with NO Sweep target', () => {
  const reason = 'route: static review state: project setting skipLiveVisualVerification active';
  assert.equal(isConcreteVisualSkipReason(reason), true);
  assert.equal(isConcreteVisualSkipReason(reason, { sweepTargetRegistered: false }), true);
});

test('#7054 — and stops being concrete once the project has one', () => {
  const reason = 'route: static review state: project setting skipLiveVisualVerification active';
  assert.equal(isConcreteVisualSkipReason(reason, { sweepTargetRegistered: true }), false);
  // A real blocker is still a real blocker. The gate narrows one family of excuse,
  // not the ability to say a capture genuinely could not run.
  assert.equal(
    isConcreteVisualSkipReason('app start failure — port 4853 in use', { sweepTargetRegistered: true }),
    true,
  );
  assert.equal(
    isConcreteVisualSkipReason('no runnable dev server command in package.json', { sweepTargetRegistered: true }),
    true,
  );
});

test('#7054 — the exact block #4807 made acceptable is now missing_visual_evidence', () => {
  const report = [
    'VISUAL_CHECK: skipped',
    'VISUAL_NOTES:',
    '- route: static review',
    '- state: project setting skipLiveVisualVerification active',
  ].join('\n');
  const withTarget = evaluateVisualEvidence({ needed: true, report, sweepTargetRegistered: true });
  assert.equal(withTarget.ok, false);
  assert.equal(withTarget.flag, MISSING_VISUAL_EVIDENCE_FLAG);
  assert.match(withTarget.detail, /Sweep target/);

  // Unchanged for every project that has no target — this does not become a new
  // way to fail prompts in repos Sweep has never mapped.
  const withoutTarget = evaluateVisualEvidence({ needed: true, report, sweepTargetRegistered: false });
  assert.equal(withoutTarget.ok, true);
  assert.equal(withoutTarget.flag, null);
});

test('#7054 — a Sweep artifact from this run satisfies a target project', () => {
  const report = [
    'VISUAL_CHECK: passed',
    'VISUAL_ARTIFACTS:',
    '- sweep:orbit/agent-sessions.preferences',
    'VISUAL_NOTES:',
    '- notes: captured and compared',
  ].join('\n');
  const result = evaluateVisualEvidence({ needed: true, report, sweepTargetRegistered: true });
  assert.equal(result.ok, true);
  assert.equal(result.flag, null);
  assert.deepEqual(result.sweepArtifacts, ['sweep:orbit/agent-sessions.preferences']);
});

test('#7054 — a hand-taken screenshot alone does not satisfy a target project', () => {
  const report = [
    'VISUAL_CHECK: passed',
    'VISUAL_ARTIFACTS:',
    '- /tmp/my-screenshot.png',
    'VISUAL_NOTES:',
    '- notes: looked at it myself',
  ].join('\n');
  const withTarget = evaluateVisualEvidence({ needed: true, report, sweepTargetRegistered: true });
  assert.equal(withTarget.ok, false);
  assert.equal(withTarget.flag, MISSING_VISUAL_EVIDENCE_FLAG);
  assert.deepEqual(withTarget.sweepArtifacts, [], 'no Sweep artifact was reported');

  // A REAL file that is still not a Sweep artifact: the point is the source of the
  // evidence, not whether the path resolves.
  const dir = mkdtempSync(join(tmpdir(), 'orbit-vv-7054-'));
  writeFileSync(join(dir, 'shot.png'), 'x');
  const realReport = [
    'VISUAL_CHECK: passed',
    'VISUAL_ARTIFACTS:',
    '- shot.png',
    'VISUAL_NOTES:',
    '- notes: looked at it myself',
  ].join(String.fromCharCode(10));
  const realWithTarget = evaluateVisualEvidence({
    needed: true, report: realReport, projectPath: dir, sweepTargetRegistered: true,
  });
  assert.equal(realWithTarget.ok, false);
  assert.match(realWithTarget.detail, /none of them are Sweep artifacts/);
  const realWithout = evaluateVisualEvidence({
    needed: true, report: realReport, projectPath: dir, sweepTargetRegistered: false,
  });
  assert.equal(realWithout.ok, true, 'unchanged for a project with no Sweep target');
});

test('#7054 — the instructions say how to run Sweep against an isolated Orbit', () => {
  assert.match(VISUAL_VERIFICATION_INSTRUCTIONS, /ORBIT_CONFIG_DIR=~\/\.orbit-sweep/);
  assert.match(VISUAL_VERIFICATION_INSTRUCTIONS, /--port 4856/);
  assert.match(VISUAL_VERIFICATION_INSTRUCTIONS, /node harness\/check\.js --target orbit/);
  assert.match(VISUAL_VERIFICATION_INSTRUCTIONS, /ORBIT_BASE_URL=http:\/\/127\.0\.0\.1:4856/);
  // And that it must never touch the operator's own server.
  assert.match(VISUAL_VERIFICATION_INSTRUCTIONS, /never against the operator's\s+running Orbit/);
  assert.match(VISUAL_VERIFICATION_INSTRUCTIONS, /static review.{0,40}NOT a blocker/s);
});
