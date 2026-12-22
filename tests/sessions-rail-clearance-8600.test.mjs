// #8600 — the Sessions workspace must start to the right of the left sidebar rail, expanded
// or collapsed, and the collapsed 40px rail must not lose its project dots to a scrollbar.
// Static CSS contract: jsdom has no layout engine, so geometry is asserted on the rules.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const sessionsCss = readFileSync(new URL('../src/modules/sessions-workspace.css', import.meta.url), 'utf8');
const dashboardCss = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');

function ruleBody(css, selector) {
  const start = css.indexOf(`${selector} {`);
  assert.notEqual(start, -1, `${selector} rule exists`);
  return css.slice(start, css.indexOf('}', start));
}

describe('Sessions panel clears the left rail', () => {
  const panel = ruleBody(sessionsCss, '#sessions-mode-panel');

  it('offsets by the live sidebar width, which follows the collapsed 40px rail', () => {
    assert.match(panel, /margin-left:\s*var\(--sidebar-width\)/);
    assert.doesNotMatch(panel, /margin-left:\s*var\(--canvas-margin-left\)/,
      '--canvas-margin-left is resolved on :root and stays at the expanded width when the body collapses the rail');
  });

  it('can shrink and clips, so it never grows over the rail', () => {
    assert.match(panel, /min-width:\s*0/);
    assert.match(panel, /overflow:\s*hidden/);
  });

  it('takes the full width at the 768px overlay-sidebar breakpoint like the other modes', () => {
    const mobile = dashboardCss.slice(dashboardCss.indexOf('@media (max-width: 768px)'));
    const list = mobile.slice(0, mobile.indexOf('margin-left: 0 !important;'));
    assert.match(list, /#sessions-mode-panel/);
  });
});

describe('collapsed rail keeps its project dots visible', () => {
  it('hides the nav scrollbar gutter instead of overlaying the 40px rail', () => {
    assert.match(dashboardCss, /body\.sidebar-collapsed #left-sidebar-panel nav \{[^}]*scrollbar-width:\s*none/);
    assert.match(dashboardCss, /body\.sidebar-collapsed #left-sidebar-panel nav::-webkit-scrollbar \{\s*width:\s*0/);
  });

  it('still defines the collapsed width the panel offsets by', () => {
    assert.match(dashboardCss, /body\.sidebar-collapsed \{ --sidebar-width: 40px; \}/);
  });
});
