import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const root = process.cwd();
const pipelineSource = readFileSync(join(root, 'src/modules/pipeline.js'), 'utf8');
const serverSource = readFileSync(join(root, 'src/server.js'), 'utf8');

function loadPipelineHelpers(statuses) {
  const start = pipelineSource.indexOf('function _rpQueuePausedReasons()');
  const end = pipelineSource.indexOf('function _rpPauseSourceLabel(source)');
  assert.notEqual(start, -1, 'queue-pause helpers must exist');
  assert.notEqual(end, -1, 'queue-pause helper boundary must exist');
  const context = { state: { statuses } };
  context.globalThis = context;
  vm.runInNewContext(pipelineSource.slice(start, end), context);
  return context;
}

function loadRestoreHelpers(rows) {
  const start = serverSource.indexOf('function _canonicalUserQueuePauseReason()');
  const end = serverSource.indexOf('// ——————————————————————————————————————————————————', start);
  assert.notEqual(start, -1, 'persisted pause restore helper must exist');
  assert.notEqual(end, -1, 'restore helper boundary must exist');
  const context = {
    _queuePausedReasons: new Map(),
    queueListProjectPauseStates: () => rows,
    queueSetProjectPauseState: (_project, update) => ({
      ...rows.find(row => row.project === _project),
      systemPaused: update.systemPaused === true,
      systemReason: update.systemReason || null,
      paused: rows.find(row => row.project === _project)?.userPaused === true || update.systemPaused === true,
    }),
    _isoIsCapacityPauseReason: reason => Boolean(reason)
      && typeof reason === 'object'
      && (reason.type === 'worktree-capacity' || reason.state === 'WORKTREE_CAPACITY_EXHAUSTED'),
    log: () => {},
  };
  context.globalThis = context;
  vm.runInNewContext(serverSource.slice(start, end).replaceAll('export function', 'function'), context);
  return context;
}

test('#5953 user-pause reasons produce no per-project cards', () => {
  const statuses = Array.from({ length: 28 }, (_, index) => ({
    slug: `project-${index + 1}`,
    queuePausedReason: {
      type: 'user-pause', reason: 'manual', headline: 'Queue paused by user',
      detail: 'This project will not dispatch queued work until you resume it.',
      message: 'Paused by user', pauseSource: 'user-pause', restoredFromLastSession: true,
    },
  }));
  const context = loadPipelineHelpers(statuses);
  assert.equal(statuses.length, 28, 'live status shape starts with 28 paused projects');
  assert.equal(context._rpQueuePausedReasons().length, 0, 'all 28 user pauses are covered by the global paused banner');
});

test('#5953 a non-conflict system pause still reaches the generic card branch', () => {
  const context = loadPipelineHelpers([{ slug: 'orbit', queuePausedReason: {
    type: 'worktree-provisioning', headline: 'Provisioning paused', detail: 'Set nativeRuntime.', pauseSource: 'system-pause',
  } }]);
  assert.equal(context._rpQueuePausedReasons().length, 1);
  assert.match(pipelineSource, /if \(!_rpHasConflictSpecificPauseReason\(reason\)\)/);
  assert.match(pipelineSource, /rp-queue-paused-generic/);
});

test('#5953 restore normalizes legacy user-pause headline and detail', () => {
  const context = loadRestoreHelpers([{ project: 'orbit', paused: true, reason: {
    type: 'user-pause', reason: 'manual', message: 'Paused by user', pauseSource: 'user-pause',
  } }]);
  assert.equal(context.restorePersistedQueuePauseStates(), 1);
  const reason = context._queuePausedReasons.get('orbit');
  assert.equal(reason.headline, 'Queue paused by user');
  assert.equal(reason.detail, 'This project will not dispatch queued work until you resume it.');
  const pipeline = loadPipelineHelpers([{ slug: 'orbit', queuePausedReason: reason }]);
  assert.equal(pipeline._rpQueuePausedReasons().length, 0);
});

test('legacy worktree-capacity state is cleared instead of restored as a pause', () => {
  const context = loadRestoreHelpers([{
    project: 'orbit',
    paused: true,
    userPaused: false,
    systemPaused: true,
    systemReason: {
      type: 'worktree-capacity',
      state: 'WORKTREE_CAPACITY_EXHAUSTED',
    },
    reason: {
      type: 'worktree-capacity',
      state: 'WORKTREE_CAPACITY_EXHAUSTED',
    },
  }]);
  assert.equal(context.restorePersistedQueuePauseStates(), 0);
  assert.equal(context._queuePausedReasons.has('orbit'), false);
});

test('#5953 non-object pause payloads still render reason unavailable', () => {
  const restore = loadRestoreHelpers([{ project: 'orbit', paused: true, reason: 'paused' }]);
  assert.equal(restore.restorePersistedQueuePauseStates(), 1);
  assert.equal(restore._queuePausedReasons.get('orbit').headline, undefined, 'restore leaves malformed payloads unnormalized');
  const context = loadPipelineHelpers([{ slug: 'orbit', queuePausedReason: 'paused' }]);
  const [reason] = context._rpQueuePausedReasons();
  assert.equal(reason._rpPauseReasonUnavailable, true);
  assert.match(pipelineSource, /paused, reason unavailable for/);
});
