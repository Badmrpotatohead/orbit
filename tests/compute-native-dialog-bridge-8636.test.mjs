// #8636: on ChrisPC every compute job submitted through Orbit (relay job a255af79, 2026-11-30)
// ended "denied: approval_unavailable". Electron main registers the native dialogs, but it
// runs the server as a child process, whose copies of approval.js and grant-actions.js had
// no presenter. The child now forwards the request over its IPC channel and main answers
// with the dialog it registered. These tests use a real child process and IPC channel.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  computeApprovalDialogOptions, registerComputeApprovalPresenter, registerComputeNoticePresenter, requestComputeApproval,
} from '../src/compute/approval.js';
import { registerOwnerConfirmationPresenter } from '../src/compute/grant-actions.js';
import { BRIDGE_ENV, handleNativeDialogRequest } from '../src/compute/native-dialog-bridge.js';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const url = rel => pathToFileURL(join(repo, rel)).href;

// The child: what src/index.js does in the server child, then asks each question once.
const CHILD = `
import { installNativeDialogBridge } from '${url('src/compute/native-dialog-bridge.js')}';
import { requestComputeApproval, notifyStandingJob } from '${url('src/compute/approval.js')}';
import { hasOwnerConfirmationPresenter, presentOwnerConfirmation } from '${url('src/compute/grant-actions.js')}';
const installed = installNativeDialogBridge(process);
const approval = await requestComputeApproval({ jobId: 'j1', definitionDigest: 'd'.repeat(64), requester: 'Me', resolution: '640x360', samples: 32, uploadBytes: 1, maxRuntimeSec: 60 });
const owner = hasOwnerConfirmationPresenter() ? await presentOwnerConfirmation({ kind: 'invite', message: 'Share?', detail: '', buttons: ['Cancel', 'Share'] }) : null;
notifyStandingJob({ requester: 'Friend', what: 'a render' });
process.send({ type: 'done', installed, approval, owner });
`;

function runChild(env) {
  mkdirSync(join(repo, '.orbit', 'tmp'), { recursive: true });
  const dir = mkdtempSync(join(repo, '.orbit', 'tmp', 'native-dialog-8636-'));
  const file = join(dir, 'child.mjs');
  writeFileSync(file, CHILD);
  const child = fork(file, [], { env: { ...process.env, ...env }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const seen = [];
  return new Promise((resolve, reject) => {
    child.on('message', (message) => {
      if (message?.type === 'done') { child.disconnect(); resolve({ done: message, seen }); return; }
      seen.push(message);
      handleNativeDialogRequest(message, child);
    });
    child.on('error', reject);
    child.on('exit', code => { if (code) reject(new Error(`child exited ${code}`)); });
  });
}

test('the server child asks main, and main\'s native dialog answers', { timeout: 30_000 }, async () => {
  const shown = [];
  registerComputeApprovalPresenter(async (options) => { shown.push(['approval', options.message, options.detail]); return true; });
  registerOwnerConfirmationPresenter(async (dialog) => { shown.push(['owner', dialog.message]); return false; });
  registerComputeNoticePresenter((notice) => { shown.push(['notice', notice.title]); });
  try {
    const { done, seen } = await runChild({ [BRIDGE_ENV]: '1' });
    assert.equal(done.installed, true);
    assert.deepEqual(done.approval, { allowed: true, approvedDigest: 'd'.repeat(64), reason: null }, 'bound to the digest the child built');
    assert.equal(done.owner, false, 'the owner pressed Cancel in main');
    assert.deepEqual(seen.map(m => m.kind), ['compute-approval', 'owner-confirmation', 'compute-notice']);
    assert.equal(shown[0][1], 'Allow this render?');
    assert.match(shown[0][2], /Job j1/);
    assert.deepEqual(shown.slice(1), [['owner', 'Share?'], ['notice', 'Shared computer']]);
  } finally {
    registerComputeApprovalPresenter(null); registerOwnerConfirmationPresenter(null); registerComputeNoticePresenter(null);
  }
});

test('with no dialog registered in main the answer is still "Don\'t allow"', { timeout: 30_000 }, async () => {
  const { done } = await runChild({ [BRIDGE_ENV]: '1' });
  assert.equal(done.approval.allowed, false);
  assert.equal(done.approval.approvedDigest, null);
  assert.equal(done.owner, false);
});

test('without the server-manager flag nothing is installed (headless and daemon keep approval_unavailable)', { timeout: 30_000 }, async () => {
  const { done, seen } = await runChild({ [BRIDGE_ENV]: '' });
  assert.equal(done.installed, false);
  assert.deepEqual(done.approval, { allowed: false, approvedDigest: null, reason: 'approval_unavailable' });
  assert.equal(done.owner, null);
  assert.deepEqual(seen, []);
});

test('main ignores anything that is not a dialog request, and unknown kinds', () => {
  const sent = [];
  const child = { connected: true, send: m => sent.push(m) };
  assert.equal(handleNativeDialogRequest({ type: 'orbit:boot-readiness' }, child), false);
  assert.equal(handleNativeDialogRequest({ type: 'orbit:native-dialog', id: 'x', kind: 'run-shell' }, child), false);
  assert.equal(handleNativeDialogRequest({ type: 'orbit:native-dialog', kind: 'compute-approval' }, child), false);
  assert.deepEqual(sent, []);
});

// #8636 (owner request): someone else's job offers "Allow once" or "Always allow <name>".
const SHARED = { jobId: 'j2', definitionDigest: 'e'.repeat(64), requester: 'guest@example.com', resolution: '640x360',
  samples: 32, uploadBytes: 1, maxRuntimeSec: 60, grantId: '11111111-2222-4333-8444-555555555555' };

test('the dialog for a shared job has Don\'t allow / Allow once / Always allow <name>; an own job has two buttons', () => {
  assert.deepEqual(computeApprovalDialogOptions(SHARED).buttons, ['Don\'t allow', 'Allow once', 'Always allow guest@example.com']);
  assert.deepEqual(computeApprovalDialogOptions({ ...SHARED, grantId: null }).buttons, ['Don\'t allow', 'Allow this render']);
  assert.equal(computeApprovalDialogOptions(SHARED).defaultId, 0, 'Enter is still "Don\'t allow"');
  assert.equal(computeApprovalDialogOptions(SHARED).cancelId, 0);
});

test('the pressed button decides: 0 denies, 1 allows once, 2 allows always (only for a share)', async () => {
  const answer = async (response, summary = SHARED) => {
    registerComputeApprovalPresenter(async () => response);
    try { return await requestComputeApproval(summary); } finally { registerComputeApprovalPresenter(null); }
  };
  assert.deepEqual(await answer(0), { allowed: false, approvedDigest: null, reason: 'not_allowed' });
  assert.deepEqual(await answer(1), { allowed: true, approvedDigest: SHARED.definitionDigest, reason: null });
  assert.deepEqual(await answer(2), { allowed: true, approvedDigest: SHARED.definitionDigest, reason: null, always: true });
  assert.deepEqual(await answer(true), { allowed: true, approvedDigest: SHARED.definitionDigest, reason: null }, 'older true/false presenters');
  assert.equal((await answer(2, { ...SHARED, grantId: null })).always, undefined, 'no "always" without a share');
  assert.equal((await answer(7)).allowed, false, 'an unknown button is "Don\'t allow"');
});

test('the bridge carries the pressed button through the IPC reply', async () => {
  const sent = [];
  const child = { connected: true, send: m => sent.push(m) };
  registerComputeApprovalPresenter(async () => 2);
  try {
    handleNativeDialogRequest({ type: 'orbit:native-dialog', id: 'r1', kind: 'compute-approval', payload: { options: {} } }, child);
    await new Promise(r => setTimeout(r, 10));
  } finally { registerComputeApprovalPresenter(null); }
  assert.deepEqual(sent, [{ type: 'orbit:native-dialog:result', id: 'r1', confirmed: true, response: 2 }]);
});
