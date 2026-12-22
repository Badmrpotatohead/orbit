import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');
const floatingWindowsSrc = readFileSync(resolve(projectRoot, 'src/modules/floating-windows.js'), 'utf8');
const pipelineSrc = readFileSync(resolve(projectRoot, 'src/modules/pipeline.js'), 'utf8');

function extractFn(src, name) {
  const re = new RegExp(`\\bfunction\\s+${name}\\s*\\(`, 'g');
  const match = re.exec(src);
  if (!match) throw new Error(`Function ${name} not found`);
  const paramsOpenIdx = src.indexOf('(', match.index);
  let paramsDepth = 1;
  let paramsCloseIdx = paramsOpenIdx + 1;
  while (paramsCloseIdx < src.length && paramsDepth > 0) {
    const ch = src[paramsCloseIdx++];
    if (ch === '(') paramsDepth++;
    else if (ch === ')') paramsDepth--;
  }
  const openIdx = src.indexOf('{', paramsCloseIdx);
  let depth = 1;
  let i = openIdx + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i++];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
  }
  return src.slice(match.index, i);
}

test('project close guard is slug-scoped, session-persisted, and enforced before open dedup or focus', () => {
  assert.match(floatingWindowsSrc, /orbit-explicitly-closed-project-slugs/);
  assert.match(extractFn(floatingWindowsSrc, '_doCloseWindow'), /rememberExplicitlyClosedProject\(closingProjectTab\.project\)/);

  const loadLayout = extractFn(floatingWindowsSrc, 'loadLayout');
  assert.match(loadLayout, /isProjectExplicitlyClosed\(pdTab\.project\)/);

  const openWindow = extractFn(floatingWindowsSrc, 'openWindow');
  const guardIdx = openWindow.indexOf('isProjectExplicitlyClosed(params.project)');
  const dedupIdx = openWindow.indexOf('// Project-detail dedup');
  const focusIdx = openWindow.indexOf('focusWindow(existing.id)');
  assert.ok(guardIdx >= 0, 'openWindow must check the project-slug close guard');
  assert.ok(guardIdx < dedupIdx, 'the close guard must run before project dedup');
  assert.ok(guardIdx < focusIdx, 'a suppressed open must not reach focus/z-index promotion');
  assert.match(openWindow, /options\.userInitiated === true[\s\S]*forgetExplicitlyClosedProject\(params\.project\)/);
});

test('known click and keyboard project-open entry points opt into user-initiated reopening', () => {
  for (const name of ['projectTabPickerSelect', 'openProjectInNewWindow', 'openOrFocusProjectWindow', 'openOrFocusProjectWindowBySlug']) {
    assert.match(extractFn(floatingWindowsSrc, name), /userInitiated:\s*true|forgetExplicitlyClosedProject/);
  }
  assert.match(extractFn(pipelineSrc, 'openOrFocusProject'), /userInitiated:\s*true/);
  const openCli = extractFn(pipelineSrc, 'rpPipelineOpenCli');
  assert.match(openCli, /options\.userInitiated === true \|\| window\.event\?\.isTrusted === true/);
  assert.match(openCli, /\{ userInitiated \}/);
  assert.match(pipelineSrc, /rpPipelineOpenCli\([^\n]+\{ userInitiated: true \}\)/);
});

test('programmatic browser UI action remains unmarked and is therefore suppressible', () => {
  const dashboardSrc = readFileSync(resolve(projectRoot, 'src/dashboard.html'), 'utf8');
  const pdBrowserOpenUrl = extractFn(dashboardSrc, 'pdBrowserOpenUrl');
  assert.match(pdBrowserOpenUrl, /openWindow\('project-detail',[\s\S]*\{ focus: shouldFocus \}\)/);
  assert.doesNotMatch(pdBrowserOpenUrl, /userInitiated/);
});
