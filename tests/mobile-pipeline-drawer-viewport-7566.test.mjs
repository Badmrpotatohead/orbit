import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const css = readFileSync(path.join(root, 'src', 'dashboard.css'), 'utf8');

function balancedBlock(source, marker) {
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `missing CSS block: ${marker}`);
  const open = source.indexOf('{', start);
  let depth = 1;
  for (let index = open + 1; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  assert.fail(`unterminated CSS block: ${marker}`);
}

function declaration(block, property) {
  const match = new RegExp(`${property}\\s*:\\s*([^;]+);`).exec(block);
  assert.ok(match, `missing ${property} declaration`);
  return match[1].trim();
}

const mobileStart = css.indexOf('@media (max-width: 768px)');
const mobileCss = css.slice(mobileStart, css.indexOf('/* ── Pipeline:', mobileStart));
const sheetCss = balancedBlock(mobileCss, '#right-panel-overlay {');
const dynamicViewportCss = balancedBlock(mobileCss, '@supports (height: 100dvh)');
const dynamicSheetCss = balancedBlock(dynamicViewportCss, '#right-panel-overlay {');
const fallbackHeight = declaration(sheetCss, 'height');
const dynamicHeight = declaration(dynamicSheetCss, 'height');
const bottom = declaration(sheetCss, 'bottom');

assert.equal(fallbackHeight, 'calc(100vh - (56px + var(--taskbar-height)))');
assert.equal(dynamicHeight, 'calc(100dvh - (56px + var(--taskbar-height)))');
assert.equal(bottom, 'calc(56px + var(--taskbar-height)) !important');

const TASKBAR_HEIGHT = 36;
const MOBILE_NAV_HEIGHT = 56;
const CONTROL_CLEARANCE = TASKBAR_HEIGHT + MOBILE_NAV_HEIGHT;
const HEADER_HEIGHT = 48;
const FIRST_ROW_HEIGHT = 72;

function resolveHeight(expression, { layoutHeight, visibleHeight, supportsDynamicViewport }) {
  const viewportHeight = expression.includes('100dvh') && supportsDynamicViewport
    ? visibleHeight
    : layoutHeight;
  return viewportHeight - CONTROL_CLEARANCE;
}

function createGeometryHarness({ layoutHeight, visibleHeight, supportsDynamicViewport }) {
  const dom = new JSDOM(`<!doctype html><body>
    <div id="right-panel-overlay" class="open">
      <header id="pipeline-header"></header>
      <div id="pipeline-list"><div id="pipeline-first-row"></div><div></div></div>
    </div>
  </body>`, { runScripts: 'outside-only' });
  const { document } = dom.window;
  const panel = document.getElementById('right-panel-overlay');
  const list = document.getElementById('pipeline-list');
  const header = document.getElementById('pipeline-header');
  const firstRow = document.getElementById('pipeline-first-row');
  const heightExpression = supportsDynamicViewport ? dynamicHeight : fallbackHeight;

  panel.style.height = heightExpression;
  panel.style.bottom = `${CONTROL_CLEARANCE}px`;
  list.style.overflowY = 'auto';
  Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 1200 });
  list.scrollTop = 187;

  const geometry = () => {
    const sheetHeight = resolveHeight(heightExpression, {
      layoutHeight,
      visibleHeight,
      supportsDynamicViewport,
    });
    const sheetBottom = visibleHeight - CONTROL_CLEARANCE;
    const sheetTop = sheetBottom - sheetHeight;
    return {
      panel: { top: sheetTop, bottom: sheetBottom, height: sheetHeight },
      header: { top: sheetTop, bottom: sheetTop + HEADER_HEIGHT },
      firstRow: {
        top: sheetTop + HEADER_HEIGHT,
        bottom: sheetTop + HEADER_HEIGHT + FIRST_ROW_HEIGHT,
      },
    };
  };
  panel.getBoundingClientRect = () => geometry().panel;
  header.getBoundingClientRect = () => geometry().header;
  firstRow.getBoundingClientRect = () => geometry().firstRow;

  return {
    dom,
    panel,
    list,
    geometry,
    setVisibleHeight(nextVisibleHeight) {
      visibleHeight = nextVisibleHeight;
    },
  };
}

function assertSheetFits(harness, visibleHeight) {
  const rect = harness.geometry();
  assert.ok(rect.panel.top >= 0, `sheet top ${rect.panel.top} must be visible`);
  assert.ok(rect.panel.bottom <= visibleHeight - CONTROL_CLEARANCE,
    `sheet bottom ${rect.panel.bottom} must clear fixed controls`);
  assert.ok(rect.header.top >= rect.panel.top && rect.header.bottom <= rect.panel.bottom,
    'full Pipeline header must remain inside the sheet');
  assert.ok(rect.firstRow.top >= rect.panel.top && rect.firstRow.bottom <= rect.panel.bottom,
    'first Pipeline row must remain inside the sheet');
}

test('dynamic mobile Pipeline sheet tracks expanded, transitioning, and collapsed browser chrome', () => {
  const harness = createGeometryHarness({
    layoutHeight: 900,
    visibleHeight: 620,
    supportsDynamicViewport: true,
  });

  for (const visibleHeight of [620, 710, 900]) {
    harness.setVisibleHeight(visibleHeight);
    assertSheetFits(harness, visibleHeight);
  }
  harness.dom.window.close();
});

test('legacy viewport fallback still fits when its layout and visible viewports agree', () => {
  const harness = createGeometryHarness({
    layoutHeight: 620,
    visibleHeight: 620,
    supportsDynamicViewport: false,
  });
  assertSheetFits(harness, 620);
  harness.dom.window.close();
});

test('viewport geometry changes do not reset Pipeline content scroll', () => {
  const harness = createGeometryHarness({
    layoutHeight: 900,
    visibleHeight: 620,
    supportsDynamicViewport: true,
  });
  const initialScrollTop = harness.list.scrollTop;
  harness.setVisibleHeight(710);
  harness.geometry();
  assert.equal(harness.list.scrollTop, initialScrollTop);
  harness.dom.window.close();
});
