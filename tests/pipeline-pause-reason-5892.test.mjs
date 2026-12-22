import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const root = process.cwd();
const pipelineSource = readFileSync(join(root, 'src/modules/pipeline.js'), 'utf8');
const helperStart = pipelineSource.indexOf('function _rpStoredPauseReason(reason)');
const helperEnd = pipelineSource.indexOf('function _rpConflictAutoFixKey(reason)');
assert.notEqual(helperStart, -1, 'pause-reason helpers must exist');
assert.notEqual(helperEnd, -1, 'pause-reason helper boundary must exist');

const esc = value => String(value)
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;');
const helperContext = { esc };
helperContext.globalThis = helperContext;
vm.runInNewContext(pipelineSource.slice(helperStart, helperEnd), helperContext);

const storedReasonHtml = helperContext._rpStoredPauseReasonHtml;

test('#5892 worktree provisioning uses its stored headline and detail without a git attribution', () => {
  const html = storedReasonHtml({
    project: 'orbit',
    type: 'worktree-provisioning',
    headline: 'Worktree provisioning failed — row paused.',
    detail: 'worktree.nativeRuntime is required and must be explicit (electron|node).',
    pauseSource: 'system-pause',
  }, '#334155');

  assert.match(html, /Worktree provisioning failed/);
  assert.match(html, /nativeRuntime is required/);
  assert.match(html, /worktree-provisioning/);
  assert.doesNotMatch(html, /git|unfinished work/i);
});

test('#5892 stale stash retains its controls and renders the stored reason', () => {
  const html = storedReasonHtml({
    project: 'orbit',
    type: 'stale-stash',
    headline: 'A stale Orbit stash needs attention',
    detail: 'Review, pop, or drop it before resuming the queue.',
    pauseSource: 'system-pause',
  }, '#7c2d12');

  assert.match(html, /A stale Orbit stash needs attention/);
  assert.match(html, /Review, pop, or drop it/);
  assert.match(pipelineSource, /rpPopStaleStash/);
  assert.match(pipelineSource, /rpDropStaleStash/);
  assert.match(pipelineSource, /Check again/);
});

test('#5892 unknown pause types use the generic stored-reason fallback', () => {
  assert.match(pipelineSource, /rp-queue-paused-generic/);
  assert.match(pipelineSource, /if \(!_rpHasConflictSpecificPauseReason\(reason\)\)/);
  const html = storedReasonHtml({
    project: 'orbit',
    type: 'invented-pause-type',
    headline: 'An invented pause occurred',
    detail: 'This is the stored diagnostic detail.',
    pauseSource: 'system-pause',
  }, '#334155');
  assert.match(html, /invented-pause-type/);
  assert.match(html, /An invented pause occurred/);
  assert.match(html, /stored diagnostic detail/);
});

test('#5892 user and system pauses are visibly distinguished', () => {
  const userHtml = storedReasonHtml({
    type: 'user-pause', headline: 'Queue paused by user', detail: 'Resume it when ready.', pauseSource: 'user-pause',
  }, '#334155');
  const systemHtml = storedReasonHtml({
    type: 'worktree-provisioning', headline: 'Provisioning paused', detail: 'Set nativeRuntime.', pauseSource: 'system-pause',
  }, '#334155');
  assert.match(userHtml, /Paused by user/);
  assert.match(systemHtml, /Paused by system/);
});

test('#5892 malformed or absent reason renders a neutral state without throwing', () => {
  const malformed = storedReasonHtml({ project: 'orbit', _rpPauseReasonUnavailable: true }, '#334155');
  const absent = storedReasonHtml({ project: 'orbit', type: 'worktree-provisioning', pauseSource: 'system-pause' }, '#334155');
  assert.match(malformed, /paused, reason unavailable for orbit/);
  assert.match(absent, /paused, reason unavailable for orbit/);
  assert.doesNotMatch(malformed, /git|conflict|unfinished work/i);
});

test('#5892 unpaused projects do not produce a paused banner reason', () => {
  const queueReasonStart = pipelineSource.indexOf('function _rpQueuePausedReasons()');
  const queueReasonEnd = pipelineSource.indexOf('function _rpStoredPauseReason(reason)');
  const context = { state: { statuses: [{ slug: 'orbit', queuePausedReason: null }] } };
  context.globalThis = context;
  vm.runInNewContext(pipelineSource.slice(queueReasonStart, queueReasonEnd), context);
  assert.deepEqual(context._rpQueuePausedReasons(), []);
});
