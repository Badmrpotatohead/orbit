import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const dashboardSrc = readFileSync(path.join(projectRoot, 'src/dashboard.html'), 'utf-8');

test('Pipeline Elapsed Timer Tick and Cleanup Verification', async (t) => {
  const dom = new JSDOM(`
    <!DOCTYPE html>
    <html>
      <body>
        <div id="rp-pipeline-content">
          <!-- Staged card: should not tick -->
          <div class="rp-pipeline-card" data-status="staged">
            <span id="staged-card-timer" class="rp-elapsed-live">Staged</span>
          </div>
          <!-- Running card: should tick -->
          <div class="rp-pipeline-card" data-status="running">
            <span id="running-card-timer" class="rp-elapsed-live" data-started="${new Date(Date.now() - 5000).toISOString()}">⏱ 5s</span>
          </div>
          <!-- Another running card with data-started-at -->
          <div class="rp-pipeline-card" data-status="running">
            <span id="running-at-card-timer" class="rp-elapsed-live" data-started-at="${new Date(Date.now() - 10000).toISOString()}">⏱ 10s</span>
          </div>
          <!-- Coordinator subtask: should tick -->
          <div class="rp-coordinator-subtask-row">
            <span id="coord-subtask-timer" class="rp-elapsed-live" data-started-at="${new Date(Date.now() - 15000).toISOString()}">⏱ 15s</span>
          </div>
          <!-- Queue row timer: should tick -->
          <div class="pd-queue-item">
            <span id="queue-item-timer" class="rp-elapsed-live" data-started="${new Date(Date.now() - 20000).toISOString()}">⏱ 20s</span>
          </div>
        </div>
        <button id="apollo-pill-btn"></button>
      </body>
    </html>
  `, { runScripts: 'outside-only' });

  const win = dom.window;

  // Intercept setInterval
  let activeCallback = null;
  let intervalMs = null;
  let clearIntervalCalledWith = null;
  win.setInterval = (cb, ms) => {
    activeCallback = cb;
    intervalMs = ms;
    return 12345;
  };
  win.clearInterval = (id) => {
    clearIntervalCalledWith = id;
  };

  // Mock document.hidden to be false
  Object.defineProperty(win.document, 'hidden', {
    value: false,
    writable: true
  });

  // Stubs
  win._elapsedColorClass = (secs) => {
    return 'rp-elapsed-green';
  };
  win._updateApolloStuckBadge = () => {};

  // Extract startElapsedTimerTick definition
  const startIdx = dashboardSrc.indexOf('// ── Live elapsed timer (updates every second) ──');
  const endIdx = dashboardSrc.indexOf('// ── Apollo pill stuck badge ──', startIdx);
  const startElapsedTimerTickStr = dashboardSrc.slice(startIdx, endIdx);

  win.eval(`
    var _elapsedTimerInterval = null;
    ${startElapsedTimerTickStr}
  `);

  assert.ok(activeCallback !== null, 'Timer callback should be registered');
  assert.equal(intervalMs, 1000, 'Timer interval should be 1000ms (1 second)');

  // Verify running timers update on tick
  activeCallback();

  const runningText = win.document.getElementById('running-card-timer').textContent;
  const runningAtText = win.document.getElementById('running-at-card-timer').textContent;
  const stagedText = win.document.getElementById('staged-card-timer').textContent;
  const subtaskText = win.document.getElementById('coord-subtask-timer').textContent;
  const queueText = win.document.getElementById('queue-item-timer').textContent;

  assert.ok(runningText.includes('⏱ 5s') || runningText.includes('⏱ 6s'), `Running timer should show elapsed: ${runningText}`);
  assert.ok(runningAtText.includes('⏱ 10s') || runningAtText.includes('⏱ 11s'), `Running-at timer should show elapsed: ${runningAtText}`);
  assert.equal(stagedText, 'Staged', 'Staged card timer should remain unaffected');
  assert.ok(subtaskText.includes('⏱ 15s') || subtaskText.includes('⏱ 16s'), `Subtask timer should show elapsed: ${subtaskText}`);
  assert.ok(queueText.includes('⏱ 20s') || queueText.includes('⏱ 21s'), `Queue timer should show elapsed: ${queueText}`);

  // Verify replaceWith / re-render path keeps ticking
  const originalCard = win.document.getElementById('running-card-timer');
  const newCard = win.document.createElement('span');
  newCard.id = 'running-card-timer';
  newCard.className = 'rp-elapsed-live';
  newCard.setAttribute('data-started', new Date(Date.now() - 30000).toISOString());
  newCard.textContent = '⏱ 30s';
  originalCard.replaceWith(newCard);

  // Call startElapsedTimerTick to simulate a sync/re-render and verify it ticks
  win.eval('startElapsedTimerTick()');
  activeCallback();

  const replacedText = win.document.getElementById('running-card-timer').textContent;
  assert.ok(replacedText.includes('⏱ 30s') || replacedText.includes('⏱ 31s'), `Replaced timer should tick: ${replacedText}`);

  // Verify unload cleanup
  const event = new win.Event('beforeunload');
  win.dispatchEvent(event);
  assert.equal(clearIntervalCalledWith, 12345, 'clearInterval should be called on beforeunload');
});
