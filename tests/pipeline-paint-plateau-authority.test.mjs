// Lane A authority guard (performance recovery): a settled visible Pipeline
// must not continuously paint merely because prompts are running.
//
// The runtime measurement lives in scripts/pipeline-paint-plateau-authority.mjs
// (offscreen Electron + real dashboard.css + fixture running cards + paint-frame
// counting + shimmer sensitivity self-check). This test pins:
//   • the harness contract — it must stay a runtime paint measurement with a
//     sensitivity self-check, not degrade into a source-shape check;
//   • the stylesheet invariants the measurement proved — running-state
//     affordances stay static, attention states keep their pulse, and the
//     running state stays visually distinct.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const css = readFileSync(path.join(root, 'src', 'dashboard.css'), 'utf8');
const harness = readFileSync(path.join(root, 'scripts', 'pipeline-paint-plateau-electron.cjs'), 'utf8');
const controller = readFileSync(path.join(root, 'scripts', 'pipeline-paint-plateau-authority.mjs'), 'utf8');

function ruleBlock(selector) {
  const index = css.indexOf(selector);
  assert.ok(index >= 0, `selector ${selector} must exist in dashboard.css`);
  const open = css.indexOf('{', index);
  const close = css.indexOf('}', open);
  return css.slice(open, close + 1);
}

test('running-state Pipeline affordances are static (no infinite animation)', () => {
  for (const selector of [
    '.rp-pipeline-card.rp-running {',
    '.rp-coordinator-card.rp-coord-executing {',
    '.rp-badge-running ',
    '.rp-badge-coordinating ',
    '.rp-badge-executing ',
    '.rp-ql-status-running .rp-ql-dot {',
    '.coord-mode-status-dot.running {',
    '.coord-phase-box-dot.running {',
  ]) {
    const block = ruleBlock(selector);
    assert.doesNotMatch(block, /animation\s*:(?!\s*none)/, `${selector} must not animate`);
  }
  // The continuous shimmer ring may not return in any form.
  assert.doesNotMatch(css, /rp-shimmer|coord-shimmer|orbitRunningPulse/);
  assert.ok(!css.includes('.rp-pipeline-card.rp-running::before'), 'running-card ::before decoration must stay removed');
  // The pipeline live dot no longer pulses forever while the surface is idle.
  const liveDot = css.slice(css.indexOf('.rp-pipeline-header .rp-live-dot'), css.indexOf('.rp-pipeline-header .rp-live-dot') + 500);
  assert.doesNotMatch(liveDot.slice(0, liveDot.indexOf('}')), /animation\s*:/);
});

test('the running-card glyph overrides the global .spin rotation', () => {
  const index = css.indexOf('.rp-pipeline-card.rp-running .material-symbols-outlined.spin');
  assert.ok(index >= 0);
  const block = css.slice(css.indexOf('{', index), css.indexOf('}', index) + 1);
  assert.match(block, /animation\s*:\s*none/);
});

test('prompt state stays visually unambiguous: distinct running border + attention pulses kept', () => {
  assert.match(ruleBlock('.rp-pipeline-card.rp-running {'), /border-color:\s*var\(--theme-longtail-dedca6f39f\)/);
  assert.match(ruleBlock('.rp-coordinator-card.rp-coord-executing {'), /border-color:\s*var\(--theme-longtail-a16fd545ca\)/);
  // Attention states demand action and KEEP their pulse — removing them would
  // be scope creep beyond the running-state plateau and would dull real alerts.
  for (const selector of ['.rp-badge-stuck ', '.rp-badge-needs_input ', '.rp-badge-pending_review ']) {
    assert.match(ruleBlock(selector), /pd-badge-pulse/, `${selector} must keep its attention pulse`);
  }
});

test('sidebar/list running indicators are static too (#6669)', () => {
  // Live causal proof 2026-08-25: pausing the last four infinite animations
  // (three rotating running glyphs + the sidebar agent-run pulse) dropped the
  // busiest renderer's Paint from 1390ms to 10ms and Layerize from 1622ms to
  // 4ms per 6s trace under three-agent load. Running indicators stay static.
  const dashboard = readFileSync(path.join(root, 'src', 'dashboard.html'), 'utf8');
  assert.doesNotMatch(dashboard, /'running'\) return '<span class="material-symbols-outlined spin/);
  assert.doesNotMatch(dashboard, /item\.status === 'running' \? '<span class="material-symbols-outlined spin/);
  const promptSpinner = dashboard.slice(dashboard.indexOf('.sb-prompt-spinner {'), dashboard.indexOf('.sb-prompt-ring'));
  assert.doesNotMatch(promptSpinner, /animation:/);
  const agentRun = css.slice(css.indexOf('.sb-sdot.agent-run::before {', css.indexOf('.sb-sdot.git-dirty')), css.indexOf('.sb-sdot.agent-idle'));
  assert.doesNotMatch(agentRun, /animation:/);
});

test('second-wave running indicators are static too (#6777)', () => {
  // 2026-08-28 live causal proof: seven infinite running-state animations
  // (coordinator HUD spin glyph, two QA run-button spins, CLI session running
  // dots, sidebar global-activity dot, footer activity dot) were the entire
  // Pipeline jank — pausing them dropped Paint 865ms→14ms and Layerize
  // 1648ms→11ms per 6s trace. Running = static; reconnecting/attention keep
  // motion.
  const dashboard = readFileSync(path.join(root, 'src', 'dashboard.html'), 'utf8');
  assert.doesNotMatch(dashboard, /material-symbols-outlined spin" style="font-size:0\.8rem;color:\$\{s\.color\}/);
  assert.doesNotMatch(dashboard, /running \? 'spin' : ''/);
  const cliDot = css.slice(css.indexOf('.pd-cli-session-tab .cli-session-dot.running.pulse-dot'), css.indexOf('.pd-cli-session-tab .cli-session-dot.reconnecting'));
  assert.match(cliDot, /animation: none/);
  const globalRunning = css.slice(css.indexOf('.sidebar-global-activity-dot.global-running'), css.indexOf('.sidebar-global-activity-dot.global-paused'));
  assert.doesNotMatch(globalRunning, /animation:\s*sidebar-agent-pulse/);
  const footerDot = css.slice(css.indexOf('#rp-footer-activity-dot.active'), css.indexOf('#rp-footer-activity-dot.active') + 300);
  assert.doesNotMatch(footerDot.slice(0, footerDot.indexOf('}')), /animation:/);
  // Reconnecting keeps its pulse — transient problem state, not running.
  assert.match(css, /\.cli-session-dot\.reconnecting\.pulse-dot \{ animation: pulse-dot/);
});

test('harness contract: runtime paint measurement with sensitivity self-check', () => {
  // Real stylesheet, not a copy.
  assert.match(harness, /['"]dashboard\.css['"]/);
  // Real paint-frame counting on an offscreen renderer.
  assert.match(harness, /offscreen:\s*true/);
  assert.match(harness, /backgroundThrottling:\s*false/);
  assert.match(harness, /webContents\.on\('paint'/);
  // Live CSSOM animation inventory, not source text.
  assert.match(harness, /getAnimations\(\{ subtree: true \}\)/);
  // Sensitivity self-check: the old shimmer must make the instrument fail.
  assert.match(harness, /rp-shimmer-authority-probe/);
  assert.match(harness, /instrumentValid.*sensitivityPaints >= MIN_SENSITIVITY_PAINTS/s);
  assert.match(harness, /result\.pass = result\.instrumentValid && result\.plateau/);
  // Fixture covers the surfaces the production trace implicated.
  for (const cls of ['rp-pipeline-card rp-running', 'rp-coord-executing', 'rp-badge-running', 'rp-live-dot', 'rp-ql-status-running']) {
    assert.ok(harness.includes(cls), `fixture must include ${cls}`);
  }
  // Controller fails on missing results and propagates the verdict.
  assert.match(controller, /process\.exit\(result\.pass \? 0 :/);
});
