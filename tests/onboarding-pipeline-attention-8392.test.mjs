import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');
const apollo = readFileSync(new URL('../electron/apollo-window.js', import.meta.url), 'utf8');
const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const functions = dashboard.slice(dashboard.indexOf('let _orbitPipePulseTimer = null;'), dashboard.indexOf('let _orbitQubicPulseTimer = null;'));
function harness() {
  let button;
  let tick;
  let starts = 0;
  let clears = 0;
  const document = {
    hidden: false,
    getElementById: () => button,
    querySelectorAll: () => button ? [button] : [],
  };
  const context = vm.createContext({ document, setInterval(fn, delay) { assert.equal(delay, 250); tick = fn; starts++; return 1; }, clearInterval() { tick = null; clears++; } });
  vm.runInContext(functions, context);
  const replace = () => { const classes = new Set(); button = { classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) } }; return button; };
  return { context, document, replace, tick: () => tick?.(), counts: () => ({ starts, clears }) };
}

test('cue starts without a button, survives replacement, and stops without resurrection', () => {
  const h = harness();
  h.context._orbitStartPipePulse();
  const old = h.replace(); h.tick();
  assert.ok(old.classList.contains('orbit-pipe-attention'));
  const current = h.replace(); h.tick();
  assert.ok(current.classList.contains('orbit-pipe-attention'));
  h.context._orbitStartPipePulse();
  assert.equal(h.counts().starts, 1);
  h.context._orbitStopPipePulse(); h.tick();
  assert.ok(!current.classList.contains('orbit-pipe-attention'));
  assert.equal(h.counts().clears, 1);
  h.context._orbitStartPipePulse();
  assert.ok(current.classList.contains('orbit-pipe-attention'));
});

test('hidden-document reapply resumes when visible', () => {
  const h = harness(); const button = h.replace();
  h.document.hidden = true; h.context._orbitStartPipePulse();
  assert.ok(!button.classList.contains('orbit-pipe-attention'));
  h.document.hidden = false; h.tick();
  assert.ok(button.classList.contains('orbit-pipe-attention'));
});

test('only a successful Pipeline open dismisses the cue, including after rerender', () => {
  const toggle = dashboard.match(/function toggleRightPanel\(name, options = \{\}\) \{[\s\S]*?\n\}/)[0];
  const stop = toggle.indexOf('_orbitStopPipePulse();');
  assert.ok(stop > toggle.indexOf('_pipelineOpenAllowedNow'));
  assert.ok(stop > toggle.indexOf('_rpShowMaxPanelPrompt'));
  assert.ok(stop > toggle.indexOf('_notePipelineOpened();'));
  assert.doesNotMatch(functions, /addEventListener\('click'/, 'a rejected click must not dismiss the cue');
});

test('native Apollo leaves the button AND callout visible at default Mac and Windows sizes', () => {
  const geometry = apollo.match(/function getOnboardingApolloWindowBounds\(mainWindow\) \{[\s\S]*?\n\}/)[0];
  const defaults = main.match(/const wa = screen.getPrimaryDisplay\(\).workArea;[\s\S]*?windowOpts = \{[^\n]+/)[0];
  for (const platform of ['darwin', 'win32']) {
    for (const [width, height] of [[1024, 768], [1280, 800], [1366, 768], [1440, 900], [1920, 1080], [2560, 1440]]) {
      const workArea = { x: 0, y: platform === 'darwin' ? 25 : 0, width, height: height - (platform === 'darwin' ? 25 : 40) };
      const screen = { getPrimaryDisplay: () => ({ workArea }), getDisplayNearestPoint: () => ({ workArea }) };
      const context = vm.createContext({ screen });
      vm.runInContext('let windowOpts; ' + defaults + '; globalThis.bounds = windowOpts; ' + geometry, context);
      const bounds = context.bounds;
      const native = context.getOnboardingApolloWindowBounds({ isDestroyed: () => false, getBounds: () => bounds });
      // 48px rail, centered 36px button, 8px callout gap, 112px label.
      const cueLeft = bounds.x + bounds.width - 48 + 6 - 8 - 112;
      assert.ok(cueLeft >= native.x + native.width, platform + ' ' + width + 'x' + height + ': callout must clear native Apollo');
    }
  }
  assert.match(dashboard, /#right-icon-strip\{isolation:isolate;z-index:9603;overflow:visible\}/);
  assert.match(css, /floating[\s\S]*?windows \(max 9589\)/);
});

test('steady halo and callout remain in reduced motion; ring peaks above 0.8 and expands 28px', () => {
  assert.match(css, /#rp-btn-pipeline\.orbit-pipe-attention \{[^}]*box-shadow: 0 0 0 3px[^}]*0 0 20px 6px/s);
  assert.match(css, /28px var\(--theme-longtail-c1419dcb4d\)/);
  assert.match(css, /opacity: 0\.9/);
  assert.match(css, /content: 'Your Pipeline →'/);
  assert.match(css, /prefers-reduced-motion: reduce\) \{\s*#rp-btn-pipeline\.orbit-pipe-attention::before \{ animation: none;/);
  // The green token is stable across themes; the label uses adaptive surface/ink.
  assert.match(css, /background: var\(--parchment-surface\);\s*color: var\(--theme-color-on-surface\)/);
});
