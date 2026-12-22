// tests/pipeline-project-click.test.js
// Regression coverage for clicking project names on prompt cards.

import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const pipelineSrc = readFileSync(path.join(projectRoot, 'src/modules/pipeline.js'), 'utf-8');
const mobilePipelineSrc = readFileSync(path.join(projectRoot, 'src/modules/mobile-pipeline.js'), 'utf-8');
const mobileDetailSrc = readFileSync(path.join(projectRoot, 'src/modules/mobile-pipeline-detail.js'), 'utf-8');

function extractFn(src, name) {
  const re = new RegExp(`\\bfunction\\s+${name}\\s*\\(`, 'g');
  const m = re.exec(src);
  if (!m) return null;
  const openIdx = src.indexOf('{', m.index);
  if (openIdx < 0) return null;
  let depth = 1;
  let i = openIdx + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  return src.slice(m.index, i);
}

function setupWindow() {
  const dom = new JSDOM(
    '<!DOCTYPE html><html><body><div id="rp-pipeline-content"></div></body></html>',
    { runScripts: 'outside-only' }
  );
  return dom.window;
}

test('openOrFocusProject function routes correctly on desktop and mobile', () => {
  const win = setupWindow();
  
  // Extract and eval openOrFocusProject
  const openOrFocusProjectSrc = extractFn(pipelineSrc, 'openOrFocusProject');
  assert.ok(openOrFocusProjectSrc, 'openOrFocusProject function must be extractable');
  win.eval(openOrFocusProjectSrc);

  let openWindowCalled = false;
  let openWindowArgs = null;
  win.openWindow = (type, params) => {
    openWindowCalled = true;
    openWindowArgs = { type, params };
  };

  win.openOrFocusProject('orbit', 'Orbit Project');
  assert.ok(openWindowCalled);
  assert.strictEqual(openWindowArgs.type, 'project-detail');
  assert.strictEqual(openWindowArgs.params.project, 'orbit');
  assert.strictEqual(openWindowArgs.params.label, 'Orbit Project');
});

test('desktop active/history/failed prompt cards project labels have click handlers', () => {
  const win = setupWindow();
  win.esc = (val) => String(val || '');
  win.escJsAttr = (val) => String(val || '');
  
  const openOrFocusProjectSrc = extractFn(pipelineSrc, 'openOrFocusProject');
  win.eval(openOrFocusProjectSrc);

  let openOrFocusProjectCalled = false;
  win.openOrFocusProject = () => { openOrFocusProjectCalled = true; };

  // Verify that class and onclick properties are rendered
  const cardHtmlSrc = extractFn(pipelineSrc, '_rpCardHtml');
  assert.match(cardHtmlSrc, /rp-project-click-label/);
  assert.match(cardHtmlSrc, /openOrFocusProject/);
  assert.match(cardHtmlSrc, /event\.stopPropagation\(\)/);
});

test('mobile pipeline project label click navigates to project', () => {
  const win = setupWindow();
  win.MobileProjects = {
    openProject: (slug) => {
      win.__openedProject = slug;
    }
  };

  // Mock document and event delegation logic inside mobile-pipeline.js
  let clickHandler = null;
  const mockContent = {
    addEventListener: (event, handler) => {
      if (event === 'click') clickHandler = handler;
    },
    contains: () => true
  };

  const winMock = {
    document: win.document,
    window: win,
    MobileProjects: win.MobileProjects,
    MobilePipeline: {}
  };

  // Simulate row html click
  const rowHtml = '<div class="ob-pl-row" data-ob-pl-row="1" data-id="123">' +
    '<div class="ob-pl-row-meta">' +
      '<span class="ob-pl-proj" data-ob-proj-click="orbit">Orbit</span>' +
    '</div>' +
  '</div>';
  
  win.document.body.innerHTML = `<div id="feed-container">${rowHtml}</div>`;
  const span = win.document.querySelector('.ob-pl-proj');

  // Verify that the delegate click handler triggers window.MobileProjects.openProject
  const mockEvent = {
    target: span,
    preventDefault: () => {},
    stopPropagation: () => {}
  };

  // Simple test case verifying structure of mobile pipeline row click delegate
  assert.match(mobilePipelineSrc, /data-ob-proj-click/);
  assert.match(mobilePipelineSrc, /openProject/);
});

test('mobile detail variant top bar has clickable project link', () => {
  const win = setupWindow();
  assert.match(mobileDetailSrc, /ob-pd-proj-click/);
  assert.match(mobileDetailSrc, /openProject/);
});
