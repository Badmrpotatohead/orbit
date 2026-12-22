import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const root = process.cwd();
const dashboard = readFileSync(join(root, 'src/dashboard.html'), 'utf8');
const css = readFileSync(join(root, 'src/dashboard.css'), 'utf8');

function loadQueuePauseContext() {
  const start = dashboard.indexOf('function _pdQueuePauseContext(');
  const end = dashboard.indexOf('function _pdQueuePauseContextForRow(', start);
  assert.notEqual(start, -1, 'queue pause context helper must exist');
  assert.notEqual(end, -1, 'queue pause context helper boundary must exist');
  const context = {};
  vm.runInNewContext(dashboard.slice(start, end), context);
  return context._pdQueuePauseContext;
}

test('#6806 status loads the durable project and global pause states', () => {
  assert.match(dashboard, /fetch\(`\/api\/queue\/pause\?project=\$\{encodeURIComponent\(slug\)\}`/);
  assert.match(dashboard, /fetch\('\/api\/queue\/pause', \{ \.\.\.fetchOpts, cache: 'no-store' \}\)/);
  assert.match(dashboard, /projectPauseState, globalPauseState, pauseErr/);
  assert.match(dashboard, /Checking the authoritative queue pause state/);
});

test('#6806 status mutations are project-scoped and refresh authoritative state', () => {
  assert.match(dashboard, /body: JSON\.stringify\(\{ project: slug, paused, actor: 'operator', surface: 'project-status-queue-control' \}\)/);
  assert.match(dashboard, /loadPdStatusContent\(winId, slug, status, container\)/);
  assert.match(dashboard, /Running work can finish/);
});

test('#6806 global pause takes precedence over a project resume affordance', () => {
  const queuePauseContext = loadQueuePauseContext();
  const context = queuePauseContext('orbit', { paused: true, reason: { type: 'user-pause' } }, { paused: true, attribution: { actor: 'operator' } });
  assert.equal(context.paused, true);
  assert.equal(context.global, true);
  assert.equal(context.reason.type, 'user-pause', 'project reason is retained for explanation');
  assert.match(dashboard, /Paused globally/);
  assert.match(dashboard, /resuming this project's queue cannot override the global pause/);
});

test('#6806 sidebar gives an individually paused queue an explicit amber PAUSED marker', () => {
  assert.match(dashboard, /_sidebarQueuePausePresentation\(s\.queuePausedReason\)/);
  assert.match(dashboard, /queue-paused/);
  assert.match(dashboard, /pause_circle.*PAUSED/);
  assert.match(dashboard, /Paused automatically for safety/);
  assert.match(css, /\.sb-row\.queue-paused/);
  assert.match(css, /background: #fff3d6/);
});

test('#6806 lifecycle status remains separate from queue dispatch state', () => {
  assert.match(dashboard, /Lifecycle status <span>Organizes the project; queue dispatch is controlled separately\.<\/span>/);
  assert.match(dashboard, /title="Set organizational lifecycle to \$\{ps\}; this does not pause queue dispatch"/);
  assert.match(dashboard, /Lifecycle paused/);
  assert.match(dashboard, /Mark lifecycle paused/);
});

test('#6806 automatic safety pauses retain source, reason, and recovery guidance', () => {
  assert.match(dashboard, /Automatic safety pause/);
  assert.match(dashboard, /opts\.projectPauseState\?\.systemPauseRecovery/);
  assert.match(dashboard, /Running work can finish\. Resume when this project is ready for new dispatch\./);
  assert.match(dashboard, /pdQueueResumePausedQueue/);
});

test('#6806 removes every status-page Phase 2 placeholder and adds a real Queue pause action', () => {
  assert.doesNotMatch(dashboard, /Coming in Phase 2/);
  assert.match(dashboard, /function _pdQueuePauseActionHtml/);
  assert.match(dashboard, /pdQueuePauseProject/);
  assert.match(dashboard, /project-queue-pause-action/);
});
