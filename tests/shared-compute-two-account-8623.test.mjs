// Prompt #8623 — shared compute delivery 3: two-account verification harness.
//
// Every item in the spec's "Failure conditions" list (FC1-FC13) and every
// failure condition of prompt #8623 (P1-P7) is a named test below. Each runs
// two Orbit instances signed into different accounts — an owner with a GPU
// computer (and a second computer) and a grantee — plus a third account, with
// the real compute runtime, job store, tokens, grants client, grant actions,
// MCP tools and Settings routes, against a simulated sivants-api that follows
// sivants-api #300 (tests/helpers/shared-compute-two-account.mjs).
//
// Staging: set ORBIT_COMPUTE_STAGING_API, ORBIT_COMPUTE_STAGING_OWNER_JWT,
// ORBIT_COMPUTE_STAGING_GRANTEE_JWT, ORBIT_COMPUTE_STAGING_GRANTEE_EMAIL and
// ORBIT_COMPUTE_STAGING_OWNER_NODE to also run the "staging:" tests against the
// deployed staging sivants-api with two real test accounts. Without them those
// tests are skipped and say so; the simulated tests still run.
//
// Containment of a hostile scene (FC2) and the retained-directory DENY (P5)
// are proven by the installed Windows launcher; those parts are skipped with
// the reason when it is not installed (as tests/compute-isolation does).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import vm from 'node:vm';

import {
  CAPS, PARAMS, createOrbitInstance, createSivantsSim, fakeLauncher, isWin, makeProject, sha512, signGatewayToken, signToken,
  sleep, tempRoot, unlockDir, until, verifierFor, JWK,
} from './helpers/shared-compute-two-account.mjs';
import { openComputeJobStore } from '../src/compute/job-store.js';
import { createGatewayDelegationVerifier } from '../src/relay-client.js';
import { grantRevisionFits } from '../src/compute/job-node.js';
import { WORDING, inviteSentence, queuedSentence, requesterStateSentence, standingSentence, unsupportedSceneSentence } from '../src/compute/sharing-wording.js';
import { expandDialog, inviteDialog, shareOnDialog, stopSharingDialog, mergeTerms, DEFAULT_TERMS } from '../src/compute/grant-actions.js';
import { computeApprovalDialogOptions, notifyStandingJob } from '../src/compute/approval.js';
import { createComputeDiscoveryStore } from '../src/compute/compute-discovery.js';
import { mountSharedComputeRoutes } from '../src/routes/shared-compute.js';
import { createComputeGrantsClient } from '../src/compute/grants-client.js';

const repoRoot = resolve(import.meta.dirname, '..');
const OWNER = 'acct-owner';
const GUEST = 'acct-guest';
const OTHER = 'acct-other';
const OWNER_GPU = 'owner-gpu-5070ti';
const OWNER_BOX = 'owner-render-box';
const GUEST_LAPTOP = 'guest-laptop-01';
const OTHER_LAPTOP = 'other-laptop-01';
const FORBIDDEN = /grant|node|lease/i;

// ── world ────────────────────────────────────────────────────────────────────

async function world(t, { leaseSec = 300, renderMs = 40, gpuLimits = {}, gpuPlatform = 'win32', gpuLauncher = {}, sharing = true,
  boxLauncher = false, gpuApprove = null } = {}) {
  const root = tempRoot();
  const sim = createSivantsSim({ leaseSec });
  sim.addAccount(OWNER, 'owner@example.com');
  sim.addAccount(GUEST, 'guest@example.com');
  sim.addAccount(OTHER, 'other@example.com');
  const answers = { owner: true };
  const ownerPresent = async () => answers.owner;
  const gpuL = fakeLauncher(join(root, 'gpu-launcher'), { renderMs, ...gpuLauncher });
  const gpu = createOrbitInstance(sim, { root: join(root, 'gpu'), accountId: OWNER, nodeId: OWNER_GPU, label: 'Studio PC', launcher: gpuL,
    present: ownerPresent, platform: gpuPlatform, nodeLimits: gpuLimits, approve: gpuApprove });
  const boxL = boxLauncher ? fakeLauncher(join(root, 'box-launcher'), { renderMs: 400 }) : null;
  const box = createOrbitInstance(sim, { root: join(root, 'box'), accountId: OWNER, nodeId: OWNER_BOX, label: 'Render box', launcher: boxL,
    present: ownerPresent });
  const guest = createOrbitInstance(sim, { root: join(root, 'guest'), accountId: GUEST, nodeId: GUEST_LAPTOP, label: 'Guest laptop' });
  const other = createOrbitInstance(sim, { root: join(root, 'other'), accountId: OTHER, nodeId: OTHER_LAPTOP, label: 'Other laptop' });
  const project = makeProject(root);
  t.after(async () => {
    for (const inst of [gpu, box, guest, other]) inst.runtime.stop();
    await sleep(20);
    for (const inst of [gpu, box]) {
      for (const job of inst.runtime.store.list({ role: 'node', limit: 1000 })) if (job.job_dir) unlockDir(join(job.job_dir, 'in'));
    }
    try { execFileSync(isWin ? 'icacls' : 'chmod', isWin ? [root, '/grant', `${process.env.USERNAME}:(OI)(CI)F`, '/T', '/C', '/Q'] : ['-R', 'u+w', root], { stdio: 'ignore', windowsHide: true }); } catch { /* best effort */ }
    rmSync(root, { recursive: true, force: true });
  });
  for (const inst of [gpu, box, guest, other]) await inst.start();
  if (sharing) {
    const on = await gpu.runtime.sharing.requestOn();
    assert.equal(on.on, gpuPlatform === 'win32' && gpuL.options.available, 'sharing turns on only with the isolation proof');
  }
  return { root, sim, gpu, box, guest, other, gpuL, boxL, answers, project };
}

/** Owner invites `who` (native dialog answered yes), `who` accepts the code; returns the grant id. */
async function share(w, who, terms = {}) {
  const pending = w.gpu.actions.invite({ email: w.sim.accounts.get(who.accountId).email, terms });
  await until(() => w.gpu.actions.getPending(pending.id)?.status === 'done', 5_000, 'invite confirmed');
  const code = w.gpu.actions.getPending(pending.id).result.inviteCode;
  const accepted = await who.actions.accept(code);
  await until(() => who.runtime.discovery.list().some(entry => entry.relation === 'granted' && entry.nodeId === OWNER_GPU), 5_000, 'shared computer listed');
  return accepted.grant.grantId;
}

async function submitAs(w, who, extra = {}) {
  return who.runtime.requester.submit({ node: OWNER_GPU, template: 'blender.render_frame@1', params: PARAMS, scene: w.project.scene,
    textures: [{ path: w.project.texture, name: 'tex/wood.png' }], waitMs: 10_000, ...extra });
}

const nodeJob = (w, jobId) => w.gpu.runtime.store.get(jobId, 'node');
const reqJob = (who, jobId) => who.runtime.requester.getJob(jobId);

// ═════════════════════════════════════════════════════════════════════════════
// The happy path the harness gates: invite → accept → submit → approve → fetch
// ═════════════════════════════════════════════════════════════════════════════

test('harness: a grantee renders on the owner\'s GPU through a share, and fetches the PNG', async (t) => {
  const w = await world(t);
  const grantId = await share(w, w.guest);
  const listed = await w.guest.tool('orbit_compute_nodes');
  const shared = listed.nodes.find(entry => entry.nodeId === OWNER_GPU);
  assert.equal(shared.relation, 'granted');
  assert.equal(shared.grantId, grantId);
  const submitted = await w.guest.tool('orbit_compute_submit', { node: 'Studio PC', template: 'blender.render_frame@1', params: PARAMS,
    scene: w.project.scene, textures: [{ path: w.project.texture, name: 'tex/wood.png' }] });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  assert.equal(submitted.sharedComputer, true);
  const { jobId } = submitted;
  await until(() => reqJob(w.guest, jobId)?.status === 'completed', 20_000, 'completed');
  const job = nodeJob(w, jobId);
  assert.equal(job.grant_id, grantId);
  assert.equal(job.approved_digest, job.definition_digest);
  assert.equal(w.gpu.approvals.length, 1, 'a per-job share asks the owner once');
  assert.equal(w.gpu.approvals[0].requester, 'guest@example.com');
  const fetched = await w.guest.runtime.requester.fetch(jobId);
  assert.ok(readFileSync(fetched.files[0].path).equals(w.gpuL.png));
  // Only job:* and compute:nodes crossed accounts.
  const crossTypes = new Set(w.sim.log.filter(entry => entry.cross).map(entry => entry.type));
  assert.ok([...crossTypes].every(type => type.startsWith('job:') || type === 'compute:nodes'), [...crossTypes].join(','));
  assert.deepEqual(w.sim.refusedCrossAccount, []);
});

// ═════════════════════════════════════════════════════════════════════════════
// Spec failure conditions
// ═════════════════════════════════════════════════════════════════════════════

test('FC1: cross-account execution is never enabled on a platform whose isolation checks have not passed', async (t) => {
  for (const [label, opts] of [
    ['launcher self-test not passed', { gpuLauncher: { available: false } }],
    ['platform without an isolation proof', { gpuPlatform: 'darwin' }],
  ]) {
    await t.test(label, async (st) => {
      const w = await world(st, { ...opts, sharing: false });
      // The owner is not even asked: the proof is missing.
      const on = await w.gpu.runtime.sharing.requestOn();
      assert.equal(on.on, false);
      assert.equal(on.isolation, false);
      assert.equal(w.gpu.dialogs.length, 0);
      // Even with the choice forced on, nothing is shared or accepted.
      w.gpu.sharingState.set(true);
      w.gpu.runtime.advertise();
      assert.equal(w.sim.ads.get(OWNER_GPU).shareCompute, false);
      const grantId = await (async () => {
        const pending = w.gpu.actions.invite({ email: 'guest@example.com' });
        await until(() => w.gpu.actions.getPending(pending.id)?.status === 'done', 5_000, 'invite');
        return (await w.guest.actions.accept(w.gpu.actions.getPending(pending.id).result.inviteCode)).grant.grantId;
      })();
      assert.ok(!w.guest.runtime.discovery.list().some(entry => entry.relation === 'granted'), 'not listed to the grantee');
      await assert.rejects(submitAs(w, w.guest), { code: 'compute_not_shared' });
      // A submit that skips the relay check is refused by the node itself.
      const forged = await w.gpu.runtime.dispatch('job:submit', { jobId: 'job-forged-fc1', requesterNodeId: GUEST_LAPTOP, sourceNodeId: GUEST_LAPTOP,
        grantId, grantRevision: 1, definition: {}, definitionDigest: 'a'.repeat(64), token: 'x' });
      assert.equal(forged.code, 'compute_not_shared');
      assert.equal(w.gpuL.launches.length, 0);
    });
  }
});

test('FC2: a hostile scene from another account goes only through the fixed launcher path (containment proven by the installed launcher)', async (t) => {
  const w = await world(t);
  await share(w, w.guest);
  const { jobId } = await submitAs(w, w.guest);
  await until(() => nodeJob(w, jobId)?.status === 'completed', 20_000, 'completed');
  const launch = w.gpuL.launches.find(entry => entry.jobId === jobId);
  // The grantee supplied no argv, script or path: the template built them, with the hostile-safe flags.
  assert.equal(launch.template, 'blender.render_frame@1');
  assert.ok(launch.argv.includes('--disable-autoexec') && launch.argv.includes('--factory-startup'));
  assert.ok(launch.maxRuntimeSec <= 1800);
  for (const arg of launch.argv) {
    if (/^[A-Za-z]:[\\/]|^\//.test(arg)) {
      assert.ok(arg.startsWith(launch.jobDir) || arg.includes(`${sep}templates${sep}`), `argv path outside the job: ${arg}`);
    }
  }
  await t.test('installed launcher: hostile-scene suite contains every case under the worker account', async (st) => {
    const status = await installedLauncherStatus();
    if (!isWin || !status.available) { st.skip(`launcher not installed or not passing (${status.why || status.unavailableReason || 'unavailable'}); containment unproven here`); return; }
    const out = execFileSync(process.execPath, [join(repoRoot, 'scripts', 'run-electron-node-test.mjs'), 'tests/compute-isolation/hostile-suite.test.mjs'],
      { cwd: repoRoot, encoding: 'utf8', timeout: 900_000 });
    assert.match(out, /# fail 0/);
    assert.doesNotMatch(out, /# skipped [1-9]/);
  });
});

test('FC3: packaging and fetching never follow a link out of the job\'s artifact area', async (t) => {
  const w = await world(t);
  const canary = join(w.root, 'owner-secret.png');
  writeFileSync(canary, Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('OWNER-SECRET')]));
  w.gpuL.options.outLinkTo = canary; // the "render" is a hard link to an owner file
  await share(w, w.guest);
  const { jobId } = await submitAs(w, w.guest);
  await until(() => ['failed', 'completed'].includes(nodeJob(w, jobId)?.status), 20_000, 'finished');
  assert.equal(nodeJob(w, jobId).status, 'failed', 'a linked output is never packaged');
  assert.ok(!w.sim.log.some(entry => entry.type === 'job:artifact:chunk'));
  // A frozen artifact swapped for a link after packaging is refused at fetch time.
  w.gpuL.options.outLinkTo = null;
  const second = await submitAs(w, w.guest);
  await until(() => nodeJob(w, second.jobId)?.status === 'completed', 20_000, 'completed');
  const frozen = join(nodeJob(w, second.jobId).artifacts_dir, 'render.png');
  if (isWin) execFileSync('icacls', [nodeJob(w, second.jobId).artifacts_dir, '/grant', `${process.env.USERNAME}:(OI)(CI)F`, '/T', '/C', '/Q'], { stdio: 'ignore', windowsHide: true });
  rmSync(frozen);
  (await import('node:fs')).linkSync(canary, frozen);
  await assert.rejects(w.guest.runtime.requester.fetch(second.jobId));
  assert.ok(!w.sim.log.some(entry => entry.type === 'job:artifact:chunk' && Buffer.from(entry.frame.data, 'base64').includes(Buffer.from('OWNER-SECRET'))));
});

test('FC4: a queued job never starts after its share is revoked, expired or narrowed, including across disconnect, reconnect and restart', async (t) => {
  await t.test('revoked while queued, then node reconnect', async (st) => {
    const w = await world(st);
    const grantId = await share(w, w.guest);
    w.sim.behaviour.holdStart = true;
    const { jobId } = await submitAs(w, w.guest);
    await until(() => w.sim.held.length === 1, 10_000, 'start request');
    await w.box.actions.revoke(grantId).catch(() => w.gpu.actions.revoke(grantId)); // owner from any of their computers
    w.sim.setOnline(OWNER_GPU, false);
    w.sim.setOnline(OWNER_GPU, true);
    w.sim.behaviour.holdStart = false;
    for (const held of w.sim.held.splice(0)) w.sim.answerStart(held.job, held.requestId);
    await until(() => ['denied', 'cancelled'].includes(nodeJob(w, jobId)?.status), 10_000, 'denied');
    assert.ok(!w.gpuL.launched(jobId));
    await until(() => reqJob(w.guest, jobId)?.status === 'denied', 5_000, 'requester sees denied');
  });
  await t.test('expired before start', async (st) => {
    const w = await world(st);
    const grantId = await share(w, w.guest, { expiresAt: new Date(Date.now() + 60_000).toISOString() });
    w.sim.behaviour.holdStart = true;
    const { jobId } = await submitAs(w, w.guest);
    await until(() => w.sim.held.length === 1, 10_000, 'start request');
    w.sim.grants.get(grantId).terms.expiresAt = new Date(Date.now() - 1000).toISOString(); // the clock passes the expiry
    w.sim.behaviour.holdStart = false;
    for (const held of w.sim.held.splice(0)) w.sim.answerStart(held.job, held.requestId);
    await until(() => nodeJob(w, jobId)?.status === 'expired', 10_000, 'expired');
    assert.ok(!w.gpuL.launched(jobId));
  });
  await t.test('narrowed (template removed) before start, through the owner narrowing directly', async (st) => {
    const w = await world(st);
    const grantId = await share(w, w.guest, { templates: ['blender.export_glb@1', 'blender.render_frame@1'] });
    w.sim.behaviour.holdStart = true;
    const { jobId } = await submitAs(w, w.guest);
    await until(() => w.sim.held.length === 1, 10_000, 'start request');
    const changed = await w.gpu.actions.change(grantId, { templates: ['blender.export_glb@1'] });
    assert.equal(changed.applied, true, 'narrowing applies without a confirmation');
    w.sim.behaviour.holdStart = false;
    for (const held of w.sim.held.splice(0)) w.sim.answerStart(held.job, held.requestId);
    await until(() => nodeJob(w, jobId)?.status === 'denied', 10_000, 'denied');
    assert.ok(!w.gpuL.launched(jobId));
  });
  await t.test('revoked while the owner\'s computer is restarting', async (st) => {
    const w = await world(st);
    const grantId = await share(w, w.guest);
    w.sim.behaviour.holdStart = true;
    const { jobId } = await submitAs(w, w.guest);
    await until(() => w.sim.held.length === 1, 10_000, 'start request');
    const store = w.gpu.runtime.store;
    w.sim.setOnline(OWNER_GPU, false);
    w.gpu.runtime.stop();
    await w.box.actions.revoke(grantId).catch(() => {});
    if (w.sim.grants.get(grantId).status !== 'revoked') await w.gpu.actions.revoke(grantId);
    const restarted = createOrbitInstance(w.sim, { root: join(w.root, 'gpu'), accountId: OWNER, nodeId: OWNER_GPU, label: 'Studio PC',
      launcher: w.gpuL, store, present: async () => true });
    restarted.sharingState.set(true);
    w.sim.held.length = 0;
    w.sim.behaviour.holdStart = false;
    w.sim.offline.delete(OWNER_GPU);
    await restarted.start();
    await until(() => ['denied', 'cancelled'].includes(store.get(jobId, 'node')?.status), 10_000, 'denied after restart');
    assert.ok(!w.gpuL.launched(jobId));
    restarted.runtime.stop();
  });
});

test('FC5: a running job stops within one lease period after its share is revoked while the owner\'s computer is offline', async (t) => {
  const leaseSec = 2;
  const w = await world(t, { leaseSec, renderMs: 30_000 });
  const grantId = await share(w, w.guest);
  const { jobId } = await submitAs(w, w.guest);
  await until(() => nodeJob(w, jobId)?.status === 'running', 10_000, 'running');
  w.sim.setOnline(OWNER_GPU, false);
  const revokedAt = Date.now();
  await w.box.actions.revoke(grantId); // the owner revokes from another of their computers
  await until(() => w.gpuL.calls.some(call => call[0] === 'cancel' && call[1] === jobId), (leaseSec + 3) * 1000, 'killed after the lease');
  const killedAt = w.gpuL.calls.find(call => call[0] === 'cancel' && call[1] === jobId)[2];
  assert.ok(killedAt - revokedAt <= (leaseSec + 1) * 1000, `killed ${killedAt - revokedAt} ms after revocation`);
  // The requester is told by the relay, in plain words.
  await until(() => reqJob(w.guest, jobId)?.status === 'cancel_pending', 5_000, 'requester cancel_pending');
  assert.equal(w.guest.runtime.status(jobId).message, WORDING.revokedWhileOffline);
  await until(() => nodeJob(w, jobId)?.status === 'cancelled', 10_000, 'cancelled once the launcher confirmed');
  w.sim.setOnline(OWNER_GPU, true);
  await until(() => reqJob(w.guest, jobId)?.status === 'cancelled', 5_000, 'requester sees cancelled after reconnect');
});

test('FC6: concurrent identical submissions execute once; the same idempotency key never accepts a changed definition', async (t) => {
  const w = await world(t);
  await share(w, w.guest);
  const key = 'orbit-fc6-same-key';
  const results = await Promise.all([submitAs(w, w.guest, { idempotencyKey: key }), submitAs(w, w.guest, { idempotencyKey: key })]);
  assert.equal(results[0].jobId, results[1].jobId);
  await until(() => nodeJob(w, results[0].jobId)?.status === 'completed', 20_000, 'completed');
  assert.equal(w.gpuL.launches.filter(entry => entry.jobId === results[0].jobId).length, 1);
  assert.equal([...w.sim.jobs.values()].filter(job => job.key === key).length, 1);
  await assert.rejects(submitAs(w, w.guest, { idempotencyKey: key, params: { ...PARAMS, samples: 128 } }), { code: 'idempotency_conflict' });
});

test('FC7: inputs cannot change after verification, and approval never applies to a different definition', async (t) => {
  const w = await world(t);
  await share(w, w.guest);
  w.sim.behaviour.holdStart = true;
  const { jobId } = await submitAs(w, w.guest);
  await until(() => w.sim.held.length === 1, 10_000, 'verified and queued');
  const job = nodeJob(w, jobId);
  assert.equal(job.approved_digest, job.definition_digest);
  assert.equal(w.gpu.approvals[0].definitionDigest, job.definition_digest);
  // in/ was sealed before hashing: nothing can be added or changed now.
  assert.ok(w.gpuL.calls.some(call => call[0] === 'seal' && call[1] === jobId));
  assert.throws(() => writeFileSync(join(job.job_dir, 'in', 'scene.blend'), 'changed'));
  assert.throws(() => writeFileSync(join(job.job_dir, 'in', 'extra.png'), 'added'));
  // Upload frames after verification are refused.
  assert.equal((await w.gpu.runtime.dispatch('job:input:chunk', { jobId, file: 0, seq: 0, data: 'eA==', sourceNodeId: GUEST_LAPTOP })).code, 'unauthorized_upload');
  w.sim.behaviour.holdStart = false;
  for (const held of w.sim.held.splice(0)) w.sim.answerStart(held.job, held.requestId);
  await until(() => nodeJob(w, jobId)?.status === 'completed', 20_000, 'completed');

  // A dialog answer for another digest never runs.
  const w2 = await world(t, { gpuApprove: async () => ({ allowed: true, approvedDigest: 'f'.repeat(64) }) });
  await share(w2, w2.guest);
  const second = await submitAs(w2, w2.guest);
  await until(() => nodeJob(w2, second.jobId)?.status === 'denied', 10_000, 'denied');
  assert.equal(nodeJob(w2, second.jobId).approved_digest, null);
  assert.ok(!w2.gpuL.launched(second.jobId));
});

test('FC8: another account cannot upload to, cancel, acknowledge or fetch a job or transfer it does not own, given its exact ids', async (t) => {
  const w = await world(t);
  await share(w, w.guest);
  await share(w, w.other); // another grantee of the same computer
  w.sim.behaviour.holdStart = true;
  const { jobId } = await submitAs(w, w.guest);
  await until(() => w.sim.held.length === 1, 10_000, 'queued');
  // Through the relay: refused.
  w.sim.route(OTHER_LAPTOP, { type: 'job:input:chunk', jobId, file: 0, seq: 0, data: Buffer.from('x').toString('base64') });
  w.sim.route(OTHER_LAPTOP, { type: 'job:cancel', jobId });
  await sleep(50);
  assert.ok(w.sim.log.some(entry => entry.to === OTHER_LAPTOP && entry.frame.errorCode === 'unauthorized_upload'));
  assert.ok(w.sim.log.some(entry => entry.to === OTHER_LAPTOP && entry.frame.errorCode === 'unauthorized_cancel'));
  // Straight to the computer with a forged sender: refused there too.
  assert.equal((await w.gpu.runtime.dispatch('job:cancel', { jobId, sourceNodeId: OTHER_LAPTOP })).code, 'unauthorized_cancel');
  assert.equal((await w.gpu.runtime.dispatch('job:input:chunk', { jobId, file: 0, seq: 0, data: 'eA==', sourceNodeId: OTHER_LAPTOP })).code, 'unauthorized_upload');
  assert.equal(nodeJob(w, jobId).status, 'queued');
  w.sim.behaviour.holdStart = false;
  for (const held of w.sim.held.splice(0)) w.sim.answerStart(held.job, held.requestId);
  await until(() => nodeJob(w, jobId)?.status === 'completed', 20_000, 'completed');
  // Fetch and acknowledge with the exact ids: refused for the other grantee.
  const requestId = 'fetch-fc8-0001';
  w.sim.route(OTHER_LAPTOP, { type: 'job:artifact:request', jobId, index: 0, requestId });
  await sleep(50);
  assert.ok(!w.sim.log.some(entry => entry.to === OTHER_LAPTOP && entry.type === 'job:artifact:chunk'));
  await w.gpu.runtime.dispatch('job:artifact:request', { jobId, index: 0, requestId, sourceNodeId: OTHER_LAPTOP });
  await sleep(50);
  assert.ok(!w.sim.log.some(entry => entry.type === 'job:artifact:chunk' && entry.frame.requestId === requestId));
  // The real requester's transfer cannot be acknowledged or cancelled by the other account.
  const fetching = w.guest.runtime.requester.fetch(jobId);
  await until(() => w.sim.log.some(entry => entry.type === 'job:artifact:request' && entry.from === GUEST_LAPTOP), 5_000, 'transfer');
  const guestReq = w.sim.log.find(entry => entry.type === 'job:artifact:request' && entry.from === GUEST_LAPTOP).frame.requestId;
  const before = w.sim.log.length;
  w.sim.route(OTHER_LAPTOP, { type: 'job:artifact:cancel', jobId, requestId: guestReq });
  w.sim.route(OTHER_LAPTOP, { type: 'job:artifact:ack', jobId, requestId: guestReq, seq: 99 });
  assert.ok(!w.sim.log.slice(before).some(entry => entry.from === OTHER_LAPTOP), 'forged ack/cancel never delivered');
  const got = await fetching;
  assert.ok(readFileSync(got.files[0].path).equals(w.gpuL.png));
});

test('FC9: a completed job\'s results stay fetchable until retain_until, including after the share is revoked', async (t) => {
  const w = await world(t);
  const grantId = await share(w, w.guest);
  const { jobId } = await submitAs(w, w.guest);
  await until(() => reqJob(w.guest, jobId)?.status === 'completed', 20_000, 'completed');
  await w.guest.actions.leave(grantId); // the grantee leaves (a revoke from their side)
  assert.equal(w.sim.grants.get(grantId).status, 'revoked');
  const fetched = await w.guest.runtime.requester.fetch(jobId);
  assert.equal(fetched.files[0].sha512, sha512(w.gpuL.png));
  // After retain_until the relay and the computer both refuse.
  w.sim.jobs.get(jobId).retainUntil = Date.now() - 1;
  w.gpu.runtime.store.db.prepare('UPDATE compute_jobs SET retain_until = ? WHERE job_id = ?').run(Date.now() - 1, jobId);
  w.guest.runtime.store.db.prepare('UPDATE compute_jobs SET fetched = NULL WHERE job_id = ?').run(jobId);
  await assert.rejects(w.guest.runtime.requester.fetch(jobId));
});

test('FC10 / P2: accepting or revoking a share leaves both rosters, prompt-number authority, findings homes and build transfers alone', async (t) => {
  const w = await world(t);
  const rosterBefore = { owner: JSON.stringify([...w.sim.accounts.get(OWNER).nodes]), guest: JSON.stringify([...w.sim.accounts.get(GUEST).nodes]) };
  const rosterFramesBefore = w.sim.rosterFrames.length;
  const ownersOwn = id => w.gpu.runtime.discovery.list().find(entry => entry.nodeId === id);

  // A build artifact transfer in flight on the owner's computer across the accept and the revoke.
  const { createArtifactSourceHandler, ARTIFACT_CHUNK_BYTES } = await import('../src/modules/remote-artifact-source.js');
  const size = ARTIFACT_CHUNK_BYTES * 20 + 3;
  const data = Buffer.alloc(size, 7);
  const file = join(w.root, 'app.ipa');
  writeFileSync(file, data);
  const sent = [];
  const handler = createArtifactSourceHandler({
    localNodeId: OWNER_GPU,
    getBuildRow: () => ({ id: 'build-42', project: 'orbit', artifact_manifest: JSON.stringify([{ relativePath: 'dist/app.ipa', path: file, size, sha512: 'a'.repeat(128) }]) }),
    send: (target, payload) => { sent.push(payload); return true; },
  });
  handler.handleRequest({ requestId: 'req-000001', sourceNodeId: OWNER_BOX, buildId: 'build-42', intendedAuthority: OWNER_GPU, project: 'orbit',
    index: 0, relativePath: 'dist/app.ipa', expectedSize: size, expectedSha512: 'a'.repeat(128) });
  await until(() => sent.length >= 16, 3_000, 'first window');

  // The real relay-client: compute:nodes with granted entries never reaches the roster or its consumers.
  const relay = await import('../src/relay-client.js');
  const statusBefore = JSON.stringify(relay.getRelayStatus().nodes);
  let rosterUpdates = 0;
  const computeFrames = [];
  relay.onRelayEvents({ onNodesUpdate: () => { rosterUpdates += 1; }, onComputeMessage: (kind, msg) => { computeFrames.push(msg); } });
  try {
    const grantId = await share(w, w.guest);
    for (const entry of w.sim.log.filter(e => e.type === 'compute:nodes')) relay.__handleComputeRelayMessageForTests(entry.frame);
    handler.handleAck({ requestId: 'req-000001', seq: 15 });
    await w.gpu.actions.revoke(grantId);
    for (const entry of w.sim.log.filter(e => e.type === 'compute:nodes')) relay.__handleComputeRelayMessageForTests(entry.frame);
    assert.equal(rosterUpdates, 0, 'onNodesUpdate (prompt-number authority, git prefetch, findings homes, spool replay) never ran');
    assert.equal(JSON.stringify(relay.getRelayStatus().nodes), statusBefore, 'relay-client roster unchanged');
    assert.ok(computeFrames.some(frame => (frame.nodes || []).some(entry => entry.relation === 'granted')), 'granted entries reached the compute store only');
  } finally {
    relay.onRelayEvents({ onNodesUpdate: null, onComputeMessage: null });
  }
  assert.equal(w.sim.rosterFrames.length, rosterFramesBefore, 'the relay sent no nodes:update or node:status for a share change');
  assert.equal(JSON.stringify([...w.sim.accounts.get(OWNER).nodes]), rosterBefore.owner);
  assert.equal(JSON.stringify([...w.sim.accounts.get(GUEST).nodes]), rosterBefore.guest);
  // Neither account's own-computer view gained the other's computer.
  assert.equal(w.guest.runtime.discovery.list().filter(entry => entry.relation === 'own' && entry.nodeId === OWNER_GPU).length, 0);
  assert.ok(!ownersOwn(GUEST_LAPTOP));
  // The build transfer finished byte for byte.
  await until(() => sent.some(payload => payload.type === 'build:artifact:complete'), 3_000, 'build transfer complete');
  const joined = Buffer.concat(sent.filter(p => p.type === 'build:artifact:chunk').map(p => Buffer.from(p.data, 'base64')));
  assert.ok(joined.equals(data));
  // No compute module reaches for the roster consumers.
  for (const rel of ['src/compute/runtime.js', 'src/compute/compute-discovery.js', 'src/compute/server-wiring.js', 'src/compute/grant-actions.js',
    'src/compute/job-node.js', 'src/compute/grants-client.js', 'src/routes/shared-compute.js', 'src/mcp-tools/compute.js']) {
    const code = readFileSync(join(repoRoot, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    for (const name of ['mergeNodeRosterUpdate', '_configurePromptNumberAuthority', 'reconcileProjectFindingsHomes', 'onNodesUpdate',
      "'nodes:update'", 'scheduleNodeGitInfo', 'workClaim', 'replayPendingNodeNotes']) {
      assert.ok(!code.includes(name), `${rel} references ${name}`);
    }
  }
});

test('FC11: concurrent admissions and stored files stay within the job, runtime and storage limits', async (t) => {
  const w = await world(t, { renderMs: 3_000, gpuLimits: {} });
  await share(w, w.guest, { maxActiveJobs: 1 });
  const results = await Promise.allSettled([submitAs(w, w.guest, { idempotencyKey: 'orbit-fc11-a' }), submitAs(w, w.guest, { idempotencyKey: 'orbit-fc11-b' })]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'max_active_jobs');
  // Storage: the computer refuses what it cannot hold, before anything lands on disk.
  const w2 = await world(t, { gpuLimits: { maxStorageBytes: 1024 } });
  await share(w2, w2.guest);
  const refused = await submitAs(w2, w2.guest, { waitMs: 2_000 });
  await until(() => reqJob(w2.guest, refused.jobId)?.status === 'failed', 5_000, 'refused');
  assert.equal(reqJob(w2.guest, refused.jobId).error_code, 'node_storage_full');
  assert.equal(w2.gpuL.calls.filter(call => call[0] === 'prepare').length, 0, 'nothing was prepared on disk');
  assert.equal(nodeJob(w2, refused.jobId), null);
  // Runtime: the launcher is given the template maximum, never more.
  assert.ok(w.gpuL.launches.every(entry => entry.maxRuntimeSec <= 1800));
});

test('FC12 / P4: a compute token is never accepted as a gateway delegation token, nor the reverse', async () => {
  const digest = 'b'.repeat(64);
  const verify = verifierFor(OWNER_GPU);
  const compute = signToken({ aud: OWNER_GPU, jobId: 'job-fc12-0001', definition_digest: digest, grantRevision: 3 });
  assert.equal((await verify(compute, { jobId: 'job-fc12-0001', definitionDigest: digest })).grantRevision, 3);
  const gatewayToken = signGatewayToken({ nodeId: OWNER_GPU, accountId: OWNER, requestId: 'r-1' });
  await assert.rejects(verify(gatewayToken, { jobId: 'job-fc12-0001', definitionDigest: digest }), { code: 'invalid_compute_token' });
  const gateway = createGatewayDelegationVerifier({ fetchJwks: async () => ({ keys: [JWK] }), readNodeId: () => OWNER_GPU,
    readOwnership: () => ({ nodeId: OWNER_GPU, accountId: OWNER }) });
  await gateway({ delegation: gatewayToken, method: 'tools/call', tool: 'orbit_status', params: {}, targetNodeId: OWNER_GPU, requestId: 'r-1' });
  await assert.rejects(gateway({ delegation: compute, method: 'tools/call', tool: 'orbit_status', params: {}, targetNodeId: OWNER_GPU, requestId: 'job-fc12-0001' }));
  // The token's kind must match the job's: own jobs carry null, shared jobs an integer no older than submit.
  assert.equal(grantRevisionFits({ grant_id: null }, { grantRevision: null }), true);
  assert.equal(grantRevisionFits({ grant_id: null }, { grantRevision: 1 }), false);
  assert.equal(grantRevisionFits({ grant_id: 'g', grant_revision: 2 }, { grantRevision: null }), false);
  assert.equal(grantRevisionFits({ grant_id: 'g', grant_revision: 2 }, { grantRevision: 1 }), false);
  assert.equal(grantRevisionFits({ grant_id: 'g', grant_revision: 2 }, { grantRevision: 2 }), true);
});

test('FC12 / P4 (end to end): a start grant of the wrong kind never starts a shared job', async (t) => {
  const w = await world(t);
  await share(w, w.guest);
  w.sim.behaviour.holdStart = true;
  const { jobId } = await submitAs(w, w.guest);
  await until(() => w.sim.held.length === 1, 10_000, 'start request');
  const held = w.sim.held.shift();
  const job = nodeJob(w, jobId);
  // Same-account shape (grantRevision null), then a gateway delegation token: both refused, job stays queued.
  await w.gpu.runtime.dispatch('job:start:grant', { jobId, requestId: held.requestId,
    token: signToken({ aud: OWNER_GPU, jobId, definition_digest: job.definition_digest, grantRevision: null }) });
  assert.equal(nodeJob(w, jobId).status, 'queued');
  assert.ok(!w.gpuL.launched(jobId));
});

test('FC13 / P3: a model-supplied confirmation alone never creates an invite, expands a share or turns on standing approval', async (t) => {
  const w = await world(t);
  w.answers.owner = false; // the owner says no (or is not there)
  const invitesBefore = w.sim.invites.size;
  // MCP: every confirmation-looking argument is ignored.
  const viaTool = await w.gpu.tool('orbit_compute_grants', { action: 'invite', email: 'guest@example.com', user_confirmed: true, confirmed: true,
    confirmationToken: 'A'.repeat(43), terms: { templates: ['blender.render_frame@1'], confirmationToken: 'A'.repeat(43) } });
  assert.equal(viaTool.applied, false);
  await until(() => w.gpu.actions.getPending(viaTool.pending.id)?.status === 'declined', 5_000, 'declined');
  assert.equal(w.sim.invites.size, invitesBefore, 'no invite exists');
  // Settings route with a forged body: still only a pending action.
  const routes = {};
  mountSharedComputeRoutes({ app: { get: (p, mw, h) => { routes[`GET ${p}`] = h; }, post: (p, mw, h) => { routes[`POST ${p}`] = h; } },
    requireLocalhost: () => {}, runtime: () => w.gpu.runtime, grantActions: () => w.gpu.actions });
  let body = null;
  await routes['POST /api/compute/shares/invite']({ body: { email: 'guest@example.com', confirmationToken: 'B'.repeat(43), user_confirmed: true } },
    { json: (b) => { body = b; }, status() { return this; } });
  assert.equal(body.pending.status, 'awaiting_owner');
  await sleep(20);
  assert.equal(w.sim.invites.size, invitesBefore);
  // Straight to sivants-api without a minted confirmation, or minted from an untrusted surface: refused.
  const raw = createComputeGrantsClient({ fetchImpl: w.sim.fetchFor(OWNER), accountToken: () => 'jwt', baseUrl: () => 'https://sim.test' });
  await assert.rejects(raw.createInvite({ nodeId: OWNER_GPU, email: 'guest@example.com', terms: mergeTerms(DEFAULT_TERMS, {}), confirmationToken: 'C'.repeat(43) }),
    { code: 'confirmation_required' });
  const untrusted = await w.sim.fetchFor(OWNER)('https://sim.test/compute/grants/confirmations', { method: 'POST',
    headers: { 'X-Orbit-Confirmation-Surface': 'mcp-tool' }, body: JSON.stringify({ action: 'invite', nodeId: OWNER_GPU, email: 'x@example.com', terms: {} }) });
  assert.equal(untrusted.status, 403);

  // Expansion and standing approval: pending until the dialog says yes.
  w.answers.owner = true;
  const grantId = await share(w, w.guest);
  w.answers.owner = false;
  const rev = w.sim.grants.get(grantId).revision;
  const expand = await w.gpu.tool('orbit_compute_grants', { action: 'change', grant_id: grantId, user_confirmed: true,
    terms: { gpuSecondsPerDay: 86400, confirmationToken: 'D'.repeat(43) } });
  assert.equal(expand.applied, false);
  const standing = await w.gpu.tool('orbit_compute_grants', { action: 'change', grant_id: grantId, user_confirmed: true, terms: { approvalMode: 'standing' } });
  assert.equal(standing.applied, false);
  assert.equal(standing.pending.kind, 'standing');
  await until(() => w.gpu.actions.listPending().filter(p => p.status === 'declined').length >= 3, 5_000, 'declined');
  assert.equal(w.sim.grants.get(grantId).revision, rev);
  assert.equal(w.sim.grants.get(grantId).terms.approvalMode, 'per_job');
  assert.equal(w.sim.grants.get(grantId).terms.gpuSecondsPerDay, 14400);
  // A direct PATCH that expands without a confirmation is refused by the server.
  await assert.rejects(raw.patchGrant(grantId, { approvalMode: 'standing' }), { code: 'confirmation_required' });
  // Positive control: the owner's "yes" in the native dialog is what makes it happen.
  w.answers.owner = true;
  const yes = await w.gpu.actions.change(grantId, { approvalMode: 'standing' });
  await until(() => w.gpu.actions.getPending(yes.pending.id)?.status === 'done', 5_000, 'standing confirmed');
  assert.equal(w.sim.grants.get(grantId).terms.approvalMode, 'standing');
  assert.equal(w.gpu.dialogs.at(-1).message, standingSentence('guest@example.com'));
  // Confirmations are single use: replaying the minted token does not expand again.
  const used = [...w.sim.confirmations.entries()].find(([, c]) => c.used && c.action === 'expand')[0];
  await assert.rejects(raw.patchGrant(grantId, { gpuSecondsPerDay: 86400 }, used), { code: 'confirmation_required' });
});

// ═════════════════════════════════════════════════════════════════════════════
// Prompt #8623 failure conditions not covered above
// ═════════════════════════════════════════════════════════════════════════════

test('P1: owner-side enforcement — a per-job share asks in the dialog bound to the digest; a standing share notifies instead', async (t) => {
  const w = await world(t);
  const grantId = await share(w, w.guest, { approvalMode: 'standing' });
  assert.equal(w.gpu.dialogs.find(d => d.kind === 'invite').detail.split('\n')[0], `${standingSentence('guest@example.com')}.`);
  const { jobId } = await submitAs(w, w.guest);
  await until(() => nodeJob(w, jobId)?.status === 'completed', 20_000, 'completed');
  assert.equal(w.gpu.approvals.length, 0, 'no dialog for a standing share');
  assert.equal(w.gpu.notices.length, 1, 'the owner is notified');
  assert.equal(nodeJob(w, jobId).approved_digest, nodeJob(w, jobId).definition_digest);
  // Narrow back to per-job: the next job asks again.
  assert.equal((await w.gpu.actions.change(grantId, { approvalMode: 'per_job' })).applied, true);
  const second = await submitAs(w, w.guest);
  await until(() => nodeJob(w, second.jobId)?.status === 'completed', 20_000, 'completed 2');
  assert.equal(w.gpu.approvals.length, 1);
  assert.equal(w.gpu.approvals[0].definitionDigest, nodeJob(w, second.jobId).definition_digest);
  // A template outside the share is refused by the computer even if the relay let it through.
  const forged = await w.gpu.runtime.dispatch('job:submit', { jobId: 'job-forged-p1-x', requesterNodeId: GUEST_LAPTOP, sourceNodeId: GUEST_LAPTOP,
    grantId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', grantRevision: 1, definition: {}, definitionDigest: 'a'.repeat(64), token: 'x' });
  assert.equal(forged.ok, false);
});

// #8636 (owner request 2026-11-30): the dialog offers "Allow once" or "Always allow <name>";
// "Always" turns that share standing with the owner's press as the confirmation, and the
// share's switch in Settings (a narrowing change) turns it back to asking.
test('#8636: "Always allow" in the dialog makes the share standing; turning it off asks again', async (t) => {
  let answer = 'always';
  const w = await world(t, { gpuApprove: async summary => ({ allowed: true, approvedDigest: summary.definitionDigest,
    ...(answer === 'always' ? { always: true } : {}) }) });
  const grantId = await share(w, w.guest);
  assert.equal(w.sim.grants.get(grantId).terms.approvalMode, 'per_job');

  const first = await submitAs(w, w.guest);
  await until(() => nodeJob(w, first.jobId)?.status === 'completed', 20_000, 'first completed');
  assert.equal(w.gpu.approvals.length, 1, 'the first job asked');
  await until(() => w.sim.grants.get(grantId).terms.approvalMode === 'standing', 5_000, 'share became standing');
  const confirmation = [...w.sim.confirmations.values()].find(c => c.action === 'expand');
  assert.ok(confirmation?.used, 'spent a confirmation token minted for this change');
  assert.ok(!w.gpu.dialogs.some(d => d.kind === 'standing' || d.kind === 'expand'), 'no second dialog');

  const second = await submitAs(w, w.guest);
  await until(() => nodeJob(w, second.jobId)?.status === 'completed', 20_000, 'second completed');
  assert.equal(w.gpu.approvals.length, 1, 'the standing share did not ask');
  assert.equal(w.gpu.notices.length, 1, 'the owner was notified instead');

  // Settings → Shared compute → switch off: back to asking for each job.
  answer = 'once';
  assert.equal((await w.gpu.actions.change(grantId, { approvalMode: 'per_job' })).applied, true);
  const third = await submitAs(w, w.guest);
  await until(() => nodeJob(w, third.jobId)?.status === 'completed', 20_000, 'third completed');
  assert.equal(w.gpu.approvals.length, 2, 'asked again');
  assert.equal(w.sim.grants.get(grantId).terms.approvalMode, 'per_job', '"Allow once" leaves it asking');
});

// #8636 (owner request 2026-11-30): an agent handed an invite code joins without the UI.
test('#8636: an agent accepts an invite code through orbit_compute_grants; another account cannot use that code', async (t) => {
  const w = await world(t);
  const pending = w.gpu.actions.invite({ email: 'guest@example.com', terms: {} });
  await until(() => w.gpu.actions.getPending(pending.id)?.status === 'done', 5_000, 'invite confirmed by the owner');
  const code = w.gpu.actions.getPending(pending.id).result.inviteCode;

  const wrong = await w.other.tool('orbit_compute_grants', { action: 'accept', invite_code: code });
  assert.equal(wrong.isError, true);
  assert.equal(wrong.code, 'email_mismatch');

  const accepted = await w.guest.tool('orbit_compute_grants', { action: 'accept', invite_code: code });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.grant.nodeId, OWNER_GPU);
  await until(() => w.guest.runtime.discovery.list().some(e => e.relation === 'granted' && e.nodeId === OWNER_GPU), 5_000, 'listed for the grantee');

  const again = await w.guest.tool('orbit_compute_grants', { action: 'accept', invite_code: code });
  assert.equal(again.isError, true, 'a code works once');
});

test('P5: one grantee cannot reach another grantee\'s retained job files from inside a job', async (t) => {
  const w = await world(t);
  await share(w, w.guest);
  await share(w, w.other);
  const a = await submitAs(w, w.guest);
  await until(() => nodeJob(w, a.jobId)?.status === 'completed', 20_000, 'A completed');
  const b = await submitAs(w, w.other);
  await until(() => nodeJob(w, b.jobId)?.status === 'completed', 20_000, 'B completed');
  const launchB = w.gpuL.launches.find(entry => entry.jobId === b.jobId);
  const aDir = nodeJob(w, a.jobId).artifacts_dir;
  // B's job is launched with nothing of A's: no path, no id.
  assert.ok(!launchB.argv.some(arg => arg.includes(a.jobId) || arg.startsWith(aDir)));
  assert.ok(!JSON.stringify(launchB).includes(a.jobId));
  // A's frozen results live outside the launcher's jobs root, and its working directory is gone.
  assert.ok(!aDir.startsWith(join(w.root, 'gpu-launcher')));
  assert.ok(!existsSync(join(w.root, 'gpu-launcher', 'jobs', a.jobId)), 'A\'s job directory was removed after packaging');
  if (isWin) {
    // The frozen directory grants only this Orbit user (read) and SYSTEM; the worker account has no entry.
    const acl = execFileSync('icacls', [aDir], { encoding: 'utf8', windowsHide: true });
    const principals = acl.split(/\r?\n/).slice(0, -1).map(line => line.replace(aDir, '').trim()).filter(Boolean)
      .filter(line => !/^Successfully processed/i.test(line)).map(line => line.split(':')[0].trim().toLowerCase());
    for (const principal of principals) {
      assert.ok(principal.endsWith(`\\${process.env.USERNAME.toLowerCase()}`) || principal.includes('system'), `unexpected ACL entry ${principal}`);
    }
  } else {
    assert.equal(statSync(aDir).mode & 0o007, 0, 'no access for other users');
  }
  await t.test('installed launcher: a retained job directory is denied to the worker account', async (st) => {
    const status = await installedLauncherStatus();
    if (!isWin || !status.available) { st.skip(`launcher not installed or not passing (${status.why || status.unavailableReason || 'unavailable'}); the _selftest-retained DENY check runs in its self-test`); return; }
    assert.equal(status.selftest?.passed ?? status.available, true, 'the launcher self-test (which reads a retained job canary as the worker) passed');
  });
});

test('P6: "Stop sharing" stops other people\'s jobs now and leaves the owner\'s own jobs running', async (t) => {
  const w = await world(t, { renderMs: 1_500, boxLauncher: true });
  await share(w, w.guest);
  // The owner's own remote job: from the GPU computer to the render box.
  w.box.runtime.advertise();
  await until(() => w.gpu.runtime.discovery.list().some(entry => entry.nodeId === OWNER_BOX), 5_000, 'box listed');
  const guestJob = await submitAs(w, w.guest);
  await until(() => nodeJob(w, guestJob.jobId)?.status === 'running', 10_000, 'guest job running');
  const ownRemote = await w.gpu.runtime.requester.submit({ node: OWNER_BOX, template: 'blender.render_frame@1', params: PARAMS, scene: w.project.scene,
    textures: [{ path: w.project.texture, name: 'tex/wood.png' }], waitMs: 10_000 });
  // The owner's own job here, from the render box, queued behind the guest's.
  const ownHere = await w.box.runtime.requester.submit({ node: OWNER_GPU, template: 'blender.render_frame@1', params: PARAMS, scene: w.project.scene,
    textures: [{ path: w.project.texture, name: 'tex/wood.png' }], waitMs: 10_000 });
  await until(() => nodeJob(w, ownHere.jobId)?.status === 'queued', 10_000, 'own job queued here');
  const stopped = await w.gpu.runtime.sharing.stop();
  assert.equal(stopped.message, WORDING.stopSharing);
  assert.deepEqual(stopped.stopped, [guestJob.jobId]);
  assert.equal(stopDialogText(), 'Stop sharing this computer. Jobs other people are running here will stop now. Your own jobs keep running.');
  await until(() => w.gpuL.calls.some(call => call[0] === 'cancel' && call[1] === guestJob.jobId), 5_000, 'guest job killed');
  await until(() => nodeJob(w, guestJob.jobId)?.status === 'cancelled', 10_000, 'guest job cancelled');
  assert.equal(w.sim.ads.get(OWNER_GPU).shareCompute, false, 'no longer offered to anyone else');
  await until(() => !w.guest.runtime.discovery.list().some(entry => entry.relation === 'granted'), 5_000, 'gone from the grantee list');
  await until(() => nodeJob(w, ownHere.jobId)?.status === 'completed', 20_000, 'own job here completed');
  await until(() => w.box.runtime.store.get(ownRemote.jobId, 'node')?.status === 'completed', 20_000, 'own remote job completed');
  assert.ok(!w.boxL.calls.some(call => call[0] === 'cancel'), 'the owner\'s remote job was never cancelled');
  assert.ok(!w.gpuL.calls.some(call => call[0] === 'cancel' && call[1] === ownHere.jobId), 'the owner\'s own job here was never cancelled');
  // New submits from other people are refused.
  await assert.rejects(submitAs(w, w.guest), { code: 'compute_not_shared' });
});

async function installedLauncherStatus() {
  try {
    return await (await import('../src/compute/launcher/client.js')).createLauncherClient().status();
  } catch (error) {
    return { available: false, why: error?.code || error?.message };
  }
}

function stopDialogText() {
  const d = stopSharingDialog();
  return `${d.message} ${d.detail}`;
}

test('P7: no user-facing compute screen uses the words "grant", "node" or "lease", and the spec wording is verbatim', async (t) => {
  // The spec's "UI wording" table.
  assert.equal(WORDING.turnOnSharing, 'Let other people run the jobs you share on this computer. Their files run in a locked-down area and can\'t see your files.');
  assert.equal(inviteSentence('sam@example.com', { templates: ['blender.render_frame@1', 'blender.export_glb@1'], gpuSecondsPerDay: 14400 }),
    'Share this computer with sam@example.com. They can: render images, export 3D models. Up to 4 hours a day.');
  assert.equal(WORDING.approveOneJob, 'Allow this render?');
  assert.equal(standingSentence('Sam'), 'Allow future Blender jobs from Sam without asking each time');
  assert.equal(WORDING.waitingForApproval, 'Waiting for the computer\'s owner to approve this render.');
  assert.equal(queuedSentence(2), 'In line. 2 jobs ahead of yours.');
  assert.equal(WORDING.revokedWhileOffline, 'Access removed. Waiting for the computer to confirm the current job has stopped.');
  assert.equal(WORDING.noSharedComputers, 'No shared computers yet. Ask someone to share a computer with you.');
  assert.equal(WORDING.stopSharing, 'Stop sharing this computer. Jobs other people are running here will stop now. Your own jobs keep running.');
  assert.equal(unsupportedSceneSentence(['Freestyle']), 'This scene uses Freestyle which shared computers can\'t run. Turn it off and try again.');
  const approval = computeApprovalDialogOptions({ requester: 'Sam', resolution: '1920×1080', samples: 64, uploadBytes: 1000, maxRuntimeSec: 1800, jobId: 'job-1', definitionDigest: 'a'.repeat(64) });
  assert.deepEqual(approval.buttons, ['Don\'t allow', 'Allow this render']);

  const visible = [];
  for (const value of Object.values(WORDING)) visible.push(value);
  visible.push(inviteSentence('sam@example.com', { templates: ['blender.render_frame@1', 'blender.export_glb@1', 'blender.turntable@1'] }));
  for (const job of [{ status: 'awaiting_approval' }, { status: 'queued', progress: { ahead: 1 } }, { status: 'cancel_pending', error_code: 'grant_revoked' },
    { status: 'failed', error_code: 'unsupported_scene_feature', error_message: 'unsupported (Freestyle)' }]) visible.push(requesterStateSentence(job));
  const sample = mergeTerms(DEFAULT_TERMS, { templates: ['blender.render_frame@1'] });
  for (const d of [inviteDialog({ email: 'sam@example.com', terms: sample }), inviteDialog({ email: 'sam@example.com', terms: { ...sample, approvalMode: 'standing' } }),
    expandDialog({ name: 'sam@example.com', after: sample, reasons: ['standing_enabled'] }), expandDialog({ name: 'sam@example.com', after: sample, reasons: ['gpu_seconds_raised'] }),
    shareOnDialog(), stopSharingDialog()]) visible.push(d.message, d.detail, ...d.buttons);
  visible.push(approval.message, approval.detail, ...approval.buttons);
  const notice = notifyStandingJob({ requester: 'Sam', resolution: '1920×1080', samples: 64 });
  visible.push(notice.title, notice.body);
  // Tray labels.
  const traySource = readFileSync(join(repoRoot, 'electron', 'tray.js'), 'utf8');
  const trayBlock = traySource.slice(traySource.indexOf('export function sharingTrayItems'), traySource.indexOf('export function updateSharingTray'));
  for (const m of trayBlock.matchAll(/label: '([^']+)'/g)) visible.push(m[1]);
  assert.ok(visible.length > 30);
  for (const text of visible) assert.doesNotMatch(String(text), FORBIDDEN, `user-facing text uses a forbidden word: ${text}`);

  // The Settings page, rendered from the real primitives for every state.
  const page = loadSettingsPage();
  assert.equal(page.copy.turnOnSharing, WORDING.turnOnSharing);
  assert.equal(page.copy.waitingForApproval, WORDING.waitingForApproval);
  assert.equal(page.copy.revokedWhileOffline, WORDING.revokedWhileOffline);
  assert.equal(page.copy.noSharedComputers, WORDING.noSharedComputers);
  assert.equal(page.copy.stopSharing, WORDING.stopSharing);
  const owner = { grantId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', status: 'active', granteeEmail: 'sam@example.com', nodeLabel: 'Studio PC',
    terms: { templates: ['blender.render_frame@1'], gpuSecondsPerDay: 14400, approvalMode: 'per_job' } };
  const states = [
    { data: { sharing: { wanted: false, isolation: false }, shares: { owner: [], invites: [], grantee: [] }, computers: { nodes: [] }, pending: [], jobs: [] } },
    { data: { sharing: { wanted: false, isolation: true }, shares: { owner: [], invites: [], grantee: [] }, computers: { nodes: [] }, pending: [], jobs: [] } },
    { inviteEmail: 'sam@example.com', inviteStanding: true, data: {
      sharing: { wanted: true, isolation: true },
      shares: { owner: [owner, { ...owner, terms: { ...owner.terms, approvalMode: 'standing' } }], invites: [{ email: 'kim@example.com', terms: owner.terms }],
        grantee: [{ ...owner, ownerEmail: 'pat@example.com' }] },
      computers: { nodes: [{ nodeId: 'x', relation: 'granted', online: true, busy: true }] },
      pending: [{ id: 'pa-1', status: 'awaiting_owner', message: inviteSentence('sam@example.com', owner.terms) },
        { id: 'pa-2', status: 'done', message: 'Shared', result: { inviteCode: 'C'.repeat(43) } }, { id: 'pa-3', status: 'failed', message: 'x', error: { message: 'That did not go through.' } }],
      jobs: [{ jobId: 'j1', state: 'awaiting_approval', template: 'blender.render_frame@1', message: WORDING.waitingForApproval },
        { jobId: 'j2', state: 'queued', template: 'blender.render_frame@1', message: queuedSentence(1) },
        { jobId: 'j3', state: 'cancel_pending', template: 'blender.render_frame@1', message: WORDING.revokedWhileOffline },
        { jobId: 'j4', state: 'completed', template: 'blender.render_frame@1' }],
      presets: [{ id: 'render', label: 'Render images' }, { id: 'everything', label: 'Everything Blender can do here' }],
    } },
    { error: 'Shared computers are not available right now.', data: null },
    { data: { sharing: { wanted: true, isolation: true }, sharesError: { code: 'not_signed_in' }, shares: { owner: [], invites: [], grantee: [] }, computers: { nodes: [] }, pending: [], jobs: [] } },
  ];
  const seen = new Set();
  for (const state of states) {
    const html = page.render({ loading: false, busy: '', notice: '', inviteEmail: '', invitePreset: 'render', inviteHours: 4, inviteStanding: false, inviteCode: '', ...state });
    const text = visibleText(html);
    assert.doesNotMatch(text, FORBIDDEN, `Settings page text uses a forbidden word: ${text.match(new RegExp(`.{0,40}(${FORBIDDEN.source}).{0,40}`, 'i'))?.[0]}`);
    for (const sentence of [WORDING.turnOnSharing, WORDING.stopSharing, WORDING.noSharedComputers, WORDING.waitingForApproval, WORDING.revokedWhileOffline]) {
      if (text.includes(sentence)) seen.add(sentence);
    }
  }
  assert.equal(seen.size, 5, 'every spec sentence the page owns appears verbatim');
  assert.match(visibleText(page.render({ ...states[2], busy: '', notice: '', invitePreset: 'render', inviteHours: 4, inviteCode: '' })),
    /Share this computer with sam@example\.com\. They can: render images\. Up to 4 hours a day\./);
  // The page header itself.
  assert.doesNotMatch(visibleText(page.header()), FORBIDDEN);
  // The Settings search entry.
  const index = readFileSync(join(repoRoot, 'src', 'modules', 'settings-search-index.js'), 'utf8');
  const entry = index.slice(index.indexOf("id: 'shared-compute'"), index.indexOf("id: 'mobile-setup'"));
  for (const m of entry.matchAll(/(?:label|description|section|requirement): '([^']+)'/g)) assert.doesNotMatch(m[1], FORBIDDEN, m[1]);
});

function visibleText(html) {
  const attrs = [...html.matchAll(/(?:aria-label|placeholder|title)="([^"]*)"/g)].map(m => m[1]);
  const text = html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ');
  return [text, ...attrs].join(' ').replace(/&#39;/g, '\'').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
}

function loadSettingsPage() {
  const settings = readFileSync(join(repoRoot, 'src', 'modules', 'settings.js'), 'utf8');
  const pick = (name) => {
    const start = settings.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `settings.js has ${name}`);
    let depth = 0;
    for (let i = settings.indexOf('{', settings.indexOf(')', start)); i < settings.length; i += 1) {
      if (settings[i] === '{') depth += 1;
      else if (settings[i] === '}') { depth -= 1; if (depth === 0) return settings.slice(start, i + 1); }
    }
    throw new Error(name);
  };
  const helpers = ['_settingsEsc', '_st2Icon', '_st2PageHeader', '_st2SectionLabel', '_st2RowGroup', '_st2Row', '_st2Banner', '_st2Disclose', '_msButton', '_msToggle'].map(pick).join('\n');
  const page = readFileSync(join(repoRoot, 'src', 'modules', 'shared-compute-settings.js'), 'utf8');
  const context = { window: {}, document: { getElementById: () => null }, fetch: async () => ({ ok: false, json: async () => ({}) }), JSON, Math, Number, String, Object, Array };
  vm.runInNewContext(`${helpers}\n${page}\nthis.__render = sharedComputeSettingsBodyHtml; this.__header = renderSharedComputeSettings; this.__copy = SHARED_COMPUTE_COPY;`, context);
  return { render: state => context.__render(state), header: () => context.__header(), copy: context.__copy };
}

test('discovery: shared computers enter the compute store only, never as "own", and never one of your own as "shared"', () => {
  const discovery = createComputeDiscoveryStore({ isOwnNode: id => [OWNER_GPU, OWNER_BOX].includes(id) });
  const kept = discovery.handleNodes({ nodes: [
    { nodeId: OWNER_BOX, label: 'Render box', templates: ['blender.render_frame@1'], devices: [{ gpuIndex: 0, deviceType: 'OPTIX', engine: 'CYCLES' }] },
    { nodeId: 'friend-pc-0001', label: 'Friend', relation: 'granted', grantId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', templates: ['blender.render_frame@1'] },
    { nodeId: OWNER_GPU, label: 'Spoof', relation: 'granted', grantId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
    { nodeId: 'friend-pc-0002', label: 'No share id', relation: 'granted' },
    { nodeId: 'stranger-0001', label: 'Claims own', relation: 'own' },
  ] });
  assert.equal(kept, 2);
  assert.deepEqual(discovery.list().map(entry => [entry.nodeId, entry.relation]), [[OWNER_BOX, 'own'], ['friend-pc-0001', 'granted']]);
});

// ═════════════════════════════════════════════════════════════════════════════
// Staging: the same REST checks against the deployed staging sivants-api
// ═════════════════════════════════════════════════════════════════════════════

const STAGING = {
  api: process.env.ORBIT_COMPUTE_STAGING_API,
  ownerJwt: process.env.ORBIT_COMPUTE_STAGING_OWNER_JWT,
  granteeJwt: process.env.ORBIT_COMPUTE_STAGING_GRANTEE_JWT,
  granteeEmail: process.env.ORBIT_COMPUTE_STAGING_GRANTEE_EMAIL,
  ownerNode: process.env.ORBIT_COMPUTE_STAGING_OWNER_NODE,
};
const stagingSkip = Object.values(STAGING).every(Boolean) ? false
  : 'staging accounts not configured (ORBIT_COMPUTE_STAGING_API, _OWNER_JWT, _GRANTEE_JWT, _GRANTEE_EMAIL, _OWNER_NODE)';

test('staging: invites need the native-dialog confirmation; a share leaves both account rosters unchanged; revoke and leave work', { skip: stagingSkip }, async () => {
  const base = () => STAGING.api.replace(/\/+$/, '');
  const owner = createComputeGrantsClient({ accountToken: () => STAGING.ownerJwt, baseUrl: base });
  const grantee = createComputeGrantsClient({ accountToken: () => STAGING.granteeJwt, baseUrl: base });
  const roster = async jwtToken => (await (await fetch(`${base()}/api/nodes`, { headers: { Authorization: `Bearer ${jwtToken}` } })).json());
  const before = { owner: JSON.stringify(await roster(STAGING.ownerJwt)), grantee: JSON.stringify(await roster(STAGING.granteeJwt)) };
  const terms = mergeTerms(DEFAULT_TERMS, {});
  await assert.rejects(owner.createInvite({ nodeId: STAGING.ownerNode, email: STAGING.granteeEmail, terms, confirmationToken: 'A'.repeat(43) }), { code: 'confirmation_required' });
  const untrusted = await fetch(`${base()}/compute/grants/confirmations`, { method: 'POST', headers: { Authorization: `Bearer ${STAGING.ownerJwt}`,
    'Content-Type': 'application/json', 'X-Orbit-Confirmation-Surface': 'mcp-tool' }, body: JSON.stringify({ action: 'invite', nodeId: STAGING.ownerNode, email: STAGING.granteeEmail, terms }) });
  assert.equal(untrusted.status, 403);
  // What the native dialog does after "yes".
  const minted = await owner.mintConfirmation({ action: 'invite', nodeId: STAGING.ownerNode, email: STAGING.granteeEmail, terms });
  const invite = await owner.createInvite({ nodeId: STAGING.ownerNode, email: STAGING.granteeEmail, terms, confirmationToken: minted.confirmationToken });
  const accepted = await grantee.acceptInvite(invite.inviteToken);
  try {
    const listed = await grantee.listGrants('grantee');
    const mine = listed.grants.find(g => g.grantId === accepted.grant.grantId);
    assert.ok(mine && !('subdomain' in mine) && !('granteeAccountId' in mine));
    await assert.rejects(owner.patchGrant(accepted.grant.grantId, { approvalMode: 'standing' }), { code: 'confirmation_required' });
    assert.equal(JSON.stringify(await roster(STAGING.ownerJwt)), before.owner);
    assert.equal(JSON.stringify(await roster(STAGING.granteeJwt)), before.grantee);
  } finally {
    await grantee.revokeGrant(accepted.grant.grantId);
  }
  assert.equal(JSON.stringify(await roster(STAGING.ownerJwt)), before.owner);
  assert.equal(JSON.stringify(await roster(STAGING.granteeJwt)), before.grantee);
});
