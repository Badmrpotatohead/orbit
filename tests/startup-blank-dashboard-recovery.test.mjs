// Prompt #5684 added a "no progress" watchdog that did not measure progress: a
// one-shot timer called webContents.stop() 45s after loadURL regardless of what
// the page was doing. Once startup crossed 45s (a starved server makes the
// dashboard's module graph crawl) it guillotined every boot mid-parse, leaving a
// document with no <body> — and because webContents.stop() makes loadURL RESOLVE
// rather than reject, that was logged as success and no retry was scheduled. The
// "already loaded" guards then matched on URL alone, which a half-parsed
// document satisfies, so the blank window survived every recovery path.
//
// Observed on 2026-07-22: dashboard_ready_ms=180238, then a window whose
// document.body was null while getURL() reported the dashboard origin.
//
// main.js is an Electron entry point and cannot be imported under plain node, so
// these are source-level assertions — the same approach the #5684 test uses.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const mainSource = readFileSync(join(process.cwd(), 'electron', 'main.js'), 'utf8');

describe('blank dashboard recovery', () => {
  it('the no-progress watchdog re-arms while the document is still growing', () => {
    assert.match(mainSource, /async function _probeRendererDocument\(/);
    assert.match(mainSource, /htmlLength > _dashboardLoadState\.lastProbedHtmlLength/);
    assert.match(mainSource, /armNoProgressCheck\(\);/);
  });

  it('a renderer too busy to answer the probe is treated as alive, not stopped', () => {
    const probeStart = mainSource.indexOf('const armNoProgressCheck = () =>');
    assert.notEqual(probeStart, -1, 'the re-arming watchdog should exist');
    const block = mainSource.slice(probeStart, probeStart + 2000);
    assert.match(block, /if \(probe === null\)/);
    assert.match(block, /renderer busy/);
  });

  it('a navigation stopped by the watchdog is reported as failed so a retry runs', () => {
    assert.match(mainSource, /abortedByWatchdog: false/);
    assert.match(mainSource, /_dashboardLoadState\.abortedByWatchdog = true;/);
    const resolveStart = mainSource.indexOf('await window.loadURL(url);');
    assert.notEqual(resolveStart, -1);
    const block = mainSource.slice(resolveStart, resolveStart + 900);
    assert.match(block, /if \(_dashboardLoadState\.abortedByWatchdog\)/);
    assert.match(block, /return \{ status: 'failed' \};/);
  });

  it('the already-loaded guards ask the DOM, and only override on positive evidence of a blank page', () => {
    assert.match(mainSource, /function _rendererDefinitelyBlank\(probe\)/);
    // A null probe (renderer busy) must never count as blank, or a slow boot
    // turns into a reload loop.
    assert.match(mainSource, /probe !== null && probe !== undefined && \(probe\.hasBody !== true/);
    assert.match(mainSource, /the document has no body — reloading instead of skipping/);
    assert.match(mainSource, /the document has no body — forcing a reload/);
  });
});
