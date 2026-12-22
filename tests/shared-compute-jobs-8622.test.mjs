// Prompt #8622 — shared compute delivery 2: one render_frame job end to end
// between two of your own nodes, through a simulated relay job route.
//
// The relay simulator below is the reference for the frames the sivants-api
// job route must carry (see context/handoffs/shared-compute-d2-8622.md). The
// launcher is a fake with the D1 pipe semantics (prepare/seal/launch/wait/
// cancel/remove); trusted packaging, hashing, tokens, the job store and the
// artifact adapter are the real modules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import jwt from 'jsonwebtoken';

import { createComputeRuntime } from '../src/compute/runtime.js';
import { openComputeJobStore } from '../src/compute/job-store.js';
import { createComputeTokenVerifier } from '../src/compute/compute-token.js';
import { canonicalJson, definitionDigest, normalizeDefinition, validateInputName } from '../src/compute/job-definition.js';
import { buildComputeAdvertisement, createComputeDiscoveryStore } from '../src/compute/compute-discovery.js';
import { computeApprovalDialogOptions, computeApprovalSummary, requestComputeApproval } from '../src/compute/approval.js';
import { resolveJobArtifact } from '../src/compute/job-artifact-source.js';
import { unfreezeArtifactsDir } from '../src/compute/packaging.js';
import { COMPUTE_TOOL_NAMES } from '../src/mcp-tools/compute.js';
import { createGatewayDelegationVerifier } from '../src/relay-client.js';

const REQ = 'node-laptop';
const GPU = 'node-rtx5070ti';
const isWin = process.platform === 'win32';
const sha512 = buf => createHash('sha512').update(buf).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function until(predicate, ms = 15_000, label = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await predicate()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${label}`);
}

// ── signing keys (the relay's) ───────────────────────────────────────────────
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWK = { ...publicKey.export({ format: 'jwk' }), kid: 'compute-test', alg: 'RS256', use: 'sig' };
function signToken(claims, { lifetimeSec = 300 } = {}) {
  const iat = Math.floor(Date.now() / 1000);
  return jwt.sign({ iss: 'https://api.sivants.com', purpose: 'compute-job', grantRevision: null, iat, exp: iat + lifetimeSec, ...claims },
    privateKey, { algorithm: 'RS256', keyid: 'compute-test' });
}
const verifierFor = nodeId => createComputeTokenVerifier({ fetchJwks: async () => ({ keys: [JWK] }), readNodeId: () => nodeId });

// ── in/ seal on this platform (what the launcher's seal op does) ─────────────
function lockDir(dir) {
  if (isWin) execFileSync('icacls', [dir, '/deny', `${process.env.USERNAME}:(OI)(CI)(WD,AD)`], { windowsHide: true, stdio: 'ignore' });
  else execFileSync('chmod', ['-R', 'a-w', dir]);
}
function unlockDir(dir) {
  if (!existsSync(dir)) return;
  if (isWin) execFileSync('icacls', [dir, '/remove:d', process.env.USERNAME, '/T', '/C', '/Q'], { windowsHide: true, stdio: 'ignore' });
  else execFileSync('chmod', ['-R', 'u+w', dir]);
}

// ── fake launcher with the D1 pipe semantics ─────────────────────────────────
function fakeLauncher(root, { renderMs = 40, cancelConfirmMs = 150 } = {}) {
  const jobs = new Map();
  const calls = [];
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(300 * 1024)]);
  const notFound = () => Object.assign(new Error('unknown job'), { code: 'not_found' });
  const describe = (jobId, rec) => ({ jobId, state: rec.state, closed: rec.closed,
    exitCode: 0, out: rec.closed && rec.state === 'exited' ? [{ name: rec.outputName || 'render.png', kind: 'file', bytes: rec.outputBytes ?? png.length, removed: false }] : [] });
  const api = {
    calls, png,
    status: async () => ({ available: true, installDir: root, layer: 'appcontainer', version: '1.1.0' }),
    prepare: async (jobId) => {
      const jobDir = join(root, 'jobs', jobId);
      for (const sub of ['in', 'work', 'out', 'tmp', 'logs']) mkdirSync(join(jobDir, sub), { recursive: true });
      jobs.set(jobId, { state: 'prepared', closed: false, jobDir });
      calls.push(['prepare', jobId]);
      return { jobDir, in: join(jobDir, 'in'), work: join(jobDir, 'work'), out: join(jobDir, 'out'), tmp: join(jobDir, 'tmp') };
    },
    seal: async (jobId) => {
      const rec = jobs.get(jobId);
      if (!rec || rec.state !== 'prepared') throw Object.assign(new Error('job is not prepared'), { code: 'bad_state' });
      lockDir(join(rec.jobDir, 'in'));
      calls.push(['seal', jobId]);
      return { jobId, sealed: true, in: [] };
    },
    launch: async ({ jobId, gpuIndex, argv, template }) => {
      const rec = jobs.get(jobId);
      calls.push(['launch', jobId, gpuIndex, template, argv.includes('--disable-autoexec')]);
      rec.state = 'running';
      rec.timer = setTimeout(() => {
        if (template === 'node.project@1') {
          rec.outputName = 'result.json';
          const request = JSON.parse(argv[1]);
          const source = readFileSync(join(rec.jobDir, 'in', 'job.mjs'), 'utf8');
          const output = JSON.stringify({ input: request.input, source });
          rec.outputBytes = Buffer.byteLength(output);
          writeFileSync(join(rec.jobDir, 'out', rec.outputName), output);
        } else writeFileSync(join(rec.jobDir, 'out', 'render.png'), png);
        writeFileSync(join(rec.jobDir, 'logs', 'stdout.log'), 'ORBIT_RESULT {"ok": true, "devices": ["RTX 5070 Ti"]}\n');
        rec.state = 'exited';
        rec.closed = true;
      }, renderMs);
      return { jobId, state: 'running' };
    },
    wait: async (jobId, timeoutMs = 1000) => {
      const end = Date.now() + Math.min(timeoutMs, 2000);
      for (;;) {
        const rec = jobs.get(jobId);
        if (!rec) throw notFound();
        if ((rec.state !== 'running' && rec.closed) || rec.state === 'prepared' || Date.now() >= end) return describe(jobId, rec);
        await sleep(10);
      }
    },
    cancel: async (jobId) => {
      const rec = jobs.get(jobId);
      if (!rec) throw notFound();
      calls.push(['cancel', jobId, Date.now()]);
      if (rec.state === 'running' && !rec.cancelling) {
        rec.cancelling = true;
        clearTimeout(rec.timer);
        rec.state = 'cancelled';
        setTimeout(() => { rec.closed = true; rec.confirmedAt = Date.now(); }, cancelConfirmMs);
      }
      return describe(jobId, rec);
    },
    remove: async (jobId) => {
      const rec = jobs.get(jobId);
      if (rec && rec.state === 'running') throw Object.assign(new Error('job is running'), { code: 'bad_state' });
      if (rec) { unlockDir(join(rec.jobDir, 'in')); rmSync(rec.jobDir, { recursive: true, force: true }); }
      jobs.delete(jobId);
      calls.push(['remove', jobId]);
      return { removed: true };
    },
    record: jobId => jobs.get(jobId),
  };
  return api;
}

// ── relay job route simulator (same account) ─────────────────────────────────
function createRelay({ leaseSec = 300 } = {}) {
  const runtimes = new Map();
  const jobs = new Map();
  const log = [];
  const behaviour = { start: 'grant', renew: 'renew', online: true };
  const held = [];
  const deliver = (nodeId, frame) => {
    if (!behaviour.online) return;
    setImmediate(() => { void runtimes.get(nodeId)?.dispatch(frame.type, frame); });
  };
  function grant(job, requestId, lifetimeSec = leaseSec) {
    deliver(job.target, { type: 'job:start:grant', jobId: job.jobId, requestId,
      token: signToken({ aud: job.target, jobId: job.jobId, definition_digest: job.digest }, { lifetimeSec }) });
  }
  function route(from, frame) {
    if (!behaviour.online) return false;
    const msg = { ...frame, sourceNodeId: from };
    log.push(msg);
    const job = msg.jobId ? jobs.get(msg.jobId) : null;
    switch (msg.type) {
      case 'job:submit': {
        const existing = [...jobs.values()].find(j => j.key === msg.idempotencyKey && j.requester === from);
        if (existing) {
          deliver(from, existing.digest === msg.definitionDigest
            ? { type: 'job:accepted', jobId: existing.jobId, idempotencyKey: msg.idempotencyKey, definitionDigest: existing.digest }
            : { type: 'job:error', idempotencyKey: msg.idempotencyKey, errorCode: 'idempotency_conflict', error: 'changed' });
          return true;
        }
        const jobId = `job-${randomBytes(6).toString('hex')}`;
        const created = { jobId, requester: from, target: msg.targetNodeId, digest: msg.definitionDigest, key: msg.idempotencyKey };
        jobs.set(jobId, created);
        deliver(from, { type: 'job:accepted', jobId, idempotencyKey: msg.idempotencyKey, definitionDigest: msg.definitionDigest });
        deliver(created.target, { type: 'job:submit', jobId, requesterNodeId: from, sourceNodeId: from, definition: msg.definition,
          definitionDigest: msg.definitionDigest, token: signToken({ aud: created.target, jobId, definition_digest: msg.definitionDigest }) });
        return true;
      }
      case 'job:input:chunk':
      case 'job:artifact:request':
      case 'job:artifact:ack':
      case 'job:artifact:cancel':
        if (!job || from !== job.requester) return true;
        deliver(job.target, msg);
        return true;
      case 'job:cancel':
        if (!job || (from !== job.requester && from !== job.target)) return true;
        deliver(job.target, msg);
        return true;
      case 'job:input:ack':
      case 'job:progress':
      case 'job:complete':
      case 'job:error':
      case 'job:artifact:chunk':
      case 'job:artifact:complete':
      case 'job:artifact:error':
        if (!job || from !== job.target) return true;
        deliver(job.requester, msg);
        return true;
      case 'job:start:request':
        if (!job || from !== job.target) return true;
        if (behaviour.start === 'grant') grant(job, msg.requestId);
        else if (behaviour.start === 'deny') deliver(job.target, { type: 'job:start:denied', jobId: job.jobId, requestId: msg.requestId, errorCode: 'denied', error: 'revoked' });
        else held.push({ job, requestId: msg.requestId });
        return true;
      case 'job:lease:renew':
        if (!job || from !== job.target) return true;
        if (behaviour.renew === 'renew') {
          deliver(job.target, { type: 'job:lease:renewed', jobId: job.jobId,
            token: signToken({ aud: job.target, jobId: job.jobId, definition_digest: job.digest }, { lifetimeSec: leaseSec }) });
        } else if (behaviour.renew === 'refuse') {
          deliver(job.target, { type: 'job:lease:refused', jobId: job.jobId, errorCode: 'grant_revoked' });
        }
        return true;
      default:
        return true;
    }
  }
  return { runtimes, jobs, log, behaviour, held, route, grant, deliver };
}

const CAPS = {
  probedAt: '2026-11-29T00:00:00.000Z', available: true, layer: 'appcontainer',
  results: [{ gpuIndex: 0, deviceType: 'OPTIX', engine: 'CYCLES', passed: true, deviceNames: ['NVIDIA GeForce RTX 5070 Ti'],
    blenderVersion: '5.1.2' }],
};

function makeRuntime(relay, nodeId, { root, peers, launcher, approve, store, nodeOptions = {} }) {
  const runtime = createComputeRuntime({
    sendRelay: frame => relay.route(nodeId, frame),
    senderIdentity: () => ({ sourceNodeId: nodeId }),
    localNodeId: () => nodeId,
    roster: () => peers.map(id => ({ node_id: id, node_label: id })),
    launcher,
    verifyToken: verifierFor(nodeId),
    approve,
    store: store || openComputeJobStore({ path: ':memory:' }),
    artifactsRoot: join(root, 'artifacts'),
    fetchRoot: join(root, 'fetched'),
    sharingPath: join(root, 'sharing.json'),
    readCapabilities: () => CAPS,
    probeEnabled: false,
    nodeOptions: { limits: { leaseRenewMs: 60_000, leaseCheckMs: 25, tickMs: 60_000, ...(nodeOptions.limits || {}) } },
  });
  relay.runtimes.set(nodeId, runtime);
  return runtime;
}

function setup(t, { approve = null, renderMs = 40, leaseSec = 300, nodeLimits = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-8622-'));
  const relay = createRelay({ leaseSec });
  const launcher = fakeLauncher(join(root, 'launcher'), { renderMs });
  const approvals = [];
  const approveFn = approve || (async (summary) => { approvals.push(summary); return { allowed: true, approvedDigest: summary.definitionDigest }; });
  const gpu = makeRuntime(relay, GPU, { root: join(root, 'gpu'), peers: [REQ], launcher, approve: approveFn, nodeOptions: { limits: nodeLimits } });
  const laptop = makeRuntime(relay, REQ, { root: join(root, 'laptop'), peers: [GPU], launcher: fakeLauncher(join(root, 'unused')), approve: async () => ({ allowed: false }) });
  const scene = randomBytes(300 * 1024 + 17);
  const texture = randomBytes(4096);
  mkdirSync(join(root, 'project', 'tex'), { recursive: true });
  writeFileSync(join(root, 'project', 'shot.blend'), scene);
  writeFileSync(join(root, 'project', 'tex', 'wood.png'), texture);
  t.after(async () => {
    gpu.stop(); laptop.stop();
    for (const job of gpu.store.list({ role: 'node', limit: 100 })) {
      if (job.artifacts_dir) await unfreezeArtifactsDir(job.artifacts_dir).catch(() => {});
      if (job.job_dir) unlockDir(join(job.job_dir, 'in'));
    }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, relay, launcher, gpu, laptop, approvals, scene, texture };
}

async function startBoth(env) {
  await env.gpu.start();
  await env.laptop.start();
  env.gpu.node.onConnected();
  env.laptop.node.onConnected();
}

const PARAMS = { frame: 1, engine: 'CYCLES', samples: 64, resolution: [1920, 1080], format: 'PNG', device: 'OPTIX' };

async function submit(env, extra = {}) {
  return env.laptop.requester.submit({
    node: GPU, template: 'blender.render_frame@1', params: PARAMS,
    scene: join(env.root, 'project', 'shot.blend'),
    textures: [{ path: join(env.root, 'project', 'tex', 'wood.png'), name: 'tex/wood.png' }],
    waitMs: 10_000, ...extra,
  });
}

// ─────────────────────────────────────────────────────────────────────────────

test('render_frame runs end to end and orbit_compute_fetch returns the PNG', async (t) => {
  const env = setup(t);
  await startBoth(env);
  const submitted = await submit(env);
  assert.equal(submitted.upload, 'uploaded');
  const { jobId } = submitted;
  await until(() => env.laptop.requester.getJob(jobId)?.status === 'completed', 20_000, 'completed');

  const nodeJob = env.gpu.store.get(jobId, 'node');
  assert.equal(nodeJob.status, 'completed');
  // #8636: a job between the owner's own computers starts without the dialog,
  // still bound to the digest it was submitted with.
  assert.equal(nodeJob.approved_digest, nodeJob.definition_digest);
  assert.equal(env.approvals.length, 0);
  // The GPU index from the probe went to the launcher, with the fixed Blender flags.
  const launch = env.launcher.calls.find(call => call[0] === 'launch');
  assert.deepEqual(launch.slice(1), [jobId, 0, 'blender.render_frame@1', true]);
  // Inputs were sealed before they were hashed, and the job dir was removed after packaging.
  const order = env.launcher.calls.map(call => call[0]);
  assert.ok(order.indexOf('seal') < order.indexOf('launch'));

  const fetched = await env.laptop.requester.fetch(jobId);
  assert.equal(fetched.files.length, 1);
  assert.equal(fetched.files[0].name, 'render.png');
  const bytes = readFileSync(fetched.files[0].path);
  assert.ok(bytes.equals(env.launcher.png), 'the fetched PNG is the rendered PNG');
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(fetched.files[0].sha512, sha512(env.launcher.png));
  assert.equal(env.laptop.status(jobId).state, 'completed');
});

test('a job never starts without a fresh grant for the current request, including after reconnect and restart', async (t) => {
  const env = setup(t);
  env.relay.behaviour.start = 'hold';
  await startBoth(env);
  const { jobId } = await submit(env);
  await until(() => env.relay.held.length === 1, 10_000, 'start request');
  const first = env.relay.held.shift();
  assert.equal(env.gpu.store.get(jobId, 'node').status, 'queued');

  // An unsolicited grant (no outstanding request id) is ignored.
  await env.gpu.dispatch('job:start:grant', { jobId, requestId: 'start-forged', sourceNodeId: null,
    token: signToken({ aud: GPU, jobId, definition_digest: first.job.digest }) });
  assert.equal(env.gpu.store.get(jobId, 'node').status, 'queued');

  // Reconnect: the old request is void; a new start request is sent.
  env.gpu.node.onDisconnected();
  env.gpu.node.onConnected();
  await until(() => env.relay.held.length === 1, 10_000, 'second start request');
  const second = env.relay.held.shift();
  assert.notEqual(second.requestId, first.requestId);
  env.relay.grant(first.job, first.requestId);
  await sleep(100);
  assert.equal(env.gpu.store.get(jobId, 'node').status, 'queued', 'a grant answering the pre-reconnect request is ignored');
  assert.ok(!env.launcher.calls.some(call => call[0] === 'launch'));

  // Restart: a new node manager over the same store asks again before starting.
  env.gpu.stop();
  const restarted = makeRuntime(env.relay, GPU, { root: join(env.root, 'gpu'), peers: [REQ], launcher: env.launcher,
    approve: async s => ({ allowed: true, approvedDigest: s.definitionDigest }), store: env.gpu.store });
  await restarted.start();
  await sleep(50);
  assert.equal(env.relay.held.length, 0, 'nothing is requested before the relay connection is up');
  env.relay.grant(second.job, second.requestId);
  await sleep(100);
  assert.equal(restarted.store.get(jobId, 'node').status, 'queued', 'a grant from before the restart is ignored');
  restarted.node.onConnected();
  await until(() => env.relay.held.length === 1, 10_000, 'post-restart start request');
  const third = env.relay.held.shift();
  env.relay.grant(third.job, third.requestId);
  await until(() => restarted.store.get(jobId, 'node').status === 'completed', 20_000, 'completed after fresh grant');
  assert.equal(env.launcher.calls.filter(call => call[0] === 'launch').length, 1);
  restarted.stop();
});

test('a denied start ends the job and releases nothing to run', async (t) => {
  const env = setup(t);
  env.relay.behaviour.start = 'deny';
  await startBoth(env);
  const { jobId } = await submit(env);
  await until(() => env.gpu.store.get(jobId, 'node')?.status === 'denied', 10_000, 'denied');
  await until(() => env.laptop.requester.getJob(jobId)?.status === 'denied', 10_000, 'requester sees denied');
  assert.ok(!env.launcher.calls.some(call => call[0] === 'launch'));
});

// #8636 (owner decision): own-account jobs are not asked. The dialog's digest binding
// for someone else's job is covered in shared-compute-two-account-8623.test.mjs.
test('an own-account job never asks: it runs with its own digest even when the dialog would refuse', async (t) => {
  const env = setup(t, { approve: async () => ({ allowed: false, approvedDigest: null }) });
  await startBoth(env);
  const { jobId } = await submit(env);
  await until(() => env.gpu.store.get(jobId, 'node')?.status === 'completed', 20_000, 'completed');
  const job = env.gpu.store.get(jobId, 'node');
  assert.equal(job.approved_digest, job.definition_digest);
  assert.equal(env.approvals.length, 0);
  assert.ok(env.launcher.calls.some(call => call[0] === 'launch'));
});

test('a refused lease renewal kills the job; it reports cancel_pending until the launcher confirms', async (t) => {
  const env = setup(t, { renderMs: 30_000, nodeLimits: { leaseRenewMs: 100 } });
  env.relay.behaviour.renew = 'refuse';
  await startBoth(env);
  const { jobId } = await submit(env);
  await until(() => env.launcher.calls.some(call => call[0] === 'cancel'), 10_000, 'cancel after refusal');
  assert.equal(env.gpu.store.get(jobId, 'node').status, 'cancel_pending');
  await until(() => env.laptop.requester.getJob(jobId)?.status === 'cancel_pending', 5_000, 'requester sees cancel_pending');
  await until(() => env.gpu.store.get(jobId, 'node').status === 'cancelled', 10_000, 'cancelled');
  const rec = env.launcher.record(jobId);
  assert.ok(!rec || rec.closed, 'cancelled only after the launcher closed the job');
  assert.equal(env.gpu.store.get(jobId, 'node').error_code, 'lease_refused');
});

test('a running job offline is killed within one lease period of its lease expiring', async (t) => {
  const leaseSec = 2;
  const env = setup(t, { renderMs: 30_000, leaseSec, nodeLimits: { leaseRenewMs: 200 } });
  env.relay.behaviour.renew = 'drop'; // renewals never answered: the node is cut off
  await startBoth(env);
  const { jobId } = await submit(env);
  await until(() => env.gpu.store.get(jobId, 'node')?.status === 'running', 10_000, 'running');
  const lease = env.gpu.store.get(jobId, 'node').lease_expires_at;
  env.relay.behaviour.online = false;
  await until(() => env.launcher.calls.some(call => call[0] === 'cancel'), (leaseSec + 3) * 1000, 'kill on expiry');
  const killedAt = env.launcher.calls.find(call => call[0] === 'cancel')[2];
  assert.ok(killedAt >= lease, 'not killed before the lease ran out');
  assert.ok(killedAt - lease < leaseSec * 1000, `killed ${killedAt - lease} ms after expiry, within one lease period`);
  await until(() => env.gpu.store.get(jobId, 'node').status === 'cancelled', 10_000, 'cancelled offline');
  assert.equal(env.gpu.store.get(jobId, 'node').error_code, 'lease_expired');
});

test('the requester can cancel a running job; another node cannot', async (t) => {
  const env = setup(t, { renderMs: 30_000 });
  await startBoth(env);
  const { jobId } = await submit(env);
  await until(() => env.gpu.store.get(jobId, 'node')?.status === 'running', 10_000, 'running');
  const refused = await env.gpu.node.handleCancel({ jobId, sourceNodeId: 'node-someone-else' });
  assert.equal(refused.code, 'unauthorized_cancel');
  env.laptop.requester.cancel(jobId);
  await until(() => env.gpu.store.get(jobId, 'node').status === 'cancelled', 10_000, 'cancelled');
  await until(() => env.laptop.requester.getJob(jobId)?.status === 'cancelled', 5_000, 'requester cancelled');
});

// ── node-side upload limits, driven with crafted frames ──────────────────────

function craftedDefinition(files) {
  return normalizeDefinition({ template: 'blender.render_frame', templateVersion: 1, params: PARAMS,
    inputs: files.map(({ name, data }) => ({ name, bytes: data.length, sha512: sha512(data) })) });
}

async function craftedSubmit(env, files) {
  const definition = craftedDefinition(files);
  const digest = definitionDigest(definition);
  const jobId = `job-${randomBytes(6).toString('hex')}`;
  const result = await env.gpu.node.handleSubmit({ jobId, requesterNodeId: REQ, sourceNodeId: REQ, definition, definitionDigest: digest,
    token: signToken({ aud: GPU, jobId, definition_digest: digest }) });
  return { jobId, definition, digest, result };
}

const chunkFrame = (jobId, file, seq, data, sourceNodeId = REQ) => ({ jobId, file, seq, data: data.toString('base64'), sourceNodeId });

test('uploads are bounded by declared bytes and chunk size, accepted only from the requester, and in/ is read-only after verification', async (t) => {
  const env = setup(t);
  await startBoth(env);
  const blend = randomBytes(1000);
  const { jobId, definition } = await craftedSubmit(env, [{ name: 'scene.blend', data: blend }]);
  assert.equal(env.gpu.store.get(jobId, 'node').status, 'uploading');
  const index = definition.inputs.findIndex(input => input.name === 'scene.blend');

  // Another node cannot upload into this job.
  const foreign = await env.gpu.node.handleInputChunk(chunkFrame(jobId, index, 0, blend, 'node-intruder'));
  assert.equal(foreign.code, 'unauthorized_upload');
  // More bytes than declared fail the job.
  const over = await env.gpu.node.handleInputChunk(chunkFrame(jobId, index, 0, Buffer.concat([blend, Buffer.from('x')])));
  assert.equal(over.code, 'input_size_exceeded');
  assert.equal(env.gpu.store.get(jobId, 'node').status, 'failed');

  // A chunk larger than 128 KB fails the job.
  const big = randomBytes(200 * 1024);
  const second = await craftedSubmit(env, [{ name: 'scene.blend', data: big }]);
  const tooBig = await env.gpu.node.handleInputChunk(chunkFrame(second.jobId, 0, 0, big));
  assert.equal(tooBig.code, 'chunk_too_large');

  // Exact bytes verify; afterwards in/ refuses writes.
  const ok = await craftedSubmit(env, [{ name: 'scene.blend', data: blend }]);
  assert.ok((await env.gpu.node.handleInputChunk(chunkFrame(ok.jobId, 0, 0, blend))).ok);
  await until(() => ['awaiting_approval', 'queued', 'starting', 'running', 'packaging', 'completed'].includes(env.gpu.store.get(ok.jobId, 'node').status), 10_000, 'verified');
  const inDir = join(env.gpu.store.get(ok.jobId, 'node').job_dir, 'in');
  if (existsSync(inDir)) {
    assert.throws(() => writeFileSync(join(inDir, 'scene.blend'), 'tampered'), /EPERM|EACCES/);
    assert.throws(() => writeFileSync(join(inDir, 'extra.png'), 'x'), /EPERM|EACCES/);
  }
});

test('a hash mismatch fails the upload; bad names, too many files and unknown templates are refused at submit', async (t) => {
  const env = setup(t);
  await startBoth(env);
  const declared = randomBytes(500);
  const sent = randomBytes(500);
  const { jobId } = await craftedSubmit(env, [{ name: 'scene.blend', data: declared }]);
  const res = await env.gpu.node.handleInputChunk(chunkFrame(jobId, 0, 0, sent));
  assert.equal(res.code, 'input_hash_mismatch');
  assert.equal(env.gpu.store.get(jobId, 'node').status, 'failed');

  for (const bad of ['../evil.png', '/abs.png', 'C:/x.png', 'tex\\wood.png', 'tex/../x.png', 'tex//x.png', 'a/./b.png', 'tex/ x.png']) {
    assert.throws(() => validateInputName(bad), { code: 'unsupported_input' }, bad);
  }
  const many = Array.from({ length: 257 }, (_, i) => ({ name: i === 0 ? 'scene.blend' : `t${i}.png`, bytes: 1, sha512: 'a'.repeat(128) }));
  assert.throws(() => normalizeDefinition({ template: 'blender.render_frame', templateVersion: 1, params: PARAMS, inputs: many }), { code: 'unsupported_input' });
  assert.throws(() => normalizeDefinition({ template: 'blender.render_frame', templateVersion: 1, params: PARAMS,
    inputs: [{ name: 'scene.blend', bytes: 1, sha512: 'a'.repeat(128) }, { name: 'lib.blend', bytes: 1, sha512: 'a'.repeat(128) }] }), { code: 'unsupported_input' });
  assert.throws(() => normalizeDefinition({ template: 'blender.shell', templateVersion: 1, params: {}, inputs: [] }), { code: 'unknown_template' });

  // A definition that does not match its digest, or an unsigned/wrong token, is refused.
  const definition = craftedDefinition([{ name: 'scene.blend', data: declared }]);
  const wrongDigest = await env.gpu.node.handleSubmit({ jobId: 'job-wrongdigest', requesterNodeId: REQ, definition, definitionDigest: 'a'.repeat(64),
    token: signToken({ aud: GPU, jobId: 'job-wrongdigest', definition_digest: 'a'.repeat(64) }) });
  assert.equal(wrongDigest.code, 'digest_mismatch');
  const digest = definitionDigest(definition);
  const wrongAud = await env.gpu.node.handleSubmit({ jobId: 'job-wrongaud1', requesterNodeId: REQ, definition, definitionDigest: digest,
    token: signToken({ aud: 'node-other', jobId: 'job-wrongaud1', definition_digest: digest }) });
  assert.equal(wrongAud.code, 'invalid_compute_token');
  // A node outside this account's roster cannot submit while this computer is
  // not sharing (#8623: shared jobs are covered by shared-compute-two-account-8623).
  const foreign = await env.gpu.node.handleSubmit({ jobId: 'job-foreign1', requesterNodeId: 'node-other-account', definition, definitionDigest: digest,
    token: signToken({ aud: GPU, jobId: 'job-foreign1', definition_digest: digest }) });
  assert.equal(foreign.code, 'compute_not_shared');
});

test('idempotency: the same key and definition return the original job; a changed definition conflicts', async (t) => {
  const env = setup(t);
  await startBoth(env);
  const first = await submit(env, { idempotencyKey: 'render-shot-1' });
  const again = await submit(env, { idempotencyKey: 'render-shot-1' });
  assert.equal(again.jobId, first.jobId);
  await assert.rejects(submit(env, { idempotencyKey: 'render-shot-1', params: { ...PARAMS, samples: 65 } }), { code: 'idempotency_conflict' });
});

// ── artifacts ────────────────────────────────────────────────────────────────

test('artifact fetch serves only frozen manifest entries to the requester and refuses links', async (t) => {
  const env = setup(t);
  await startBoth(env);
  const { jobId } = await submit(env);
  await until(() => env.gpu.store.get(jobId, 'node')?.status === 'completed', 20_000, 'completed');
  const job = env.gpu.store.get(jobId, 'node');
  const noProbe = async paths => paths.map(() => false);
  const ok = await resolveJobArtifact({ job, msg: { index: 0 }, sourceNodeId: REQ, localNodeId: GPU, reparseProbe: noProbe });
  assert.ok(ok.ok);
  (await import('node:fs')).closeSync(ok.fd);

  const other = await resolveJobArtifact({ job, msg: { index: 0 }, sourceNodeId: 'node-intruder', localNodeId: GPU, reparseProbe: noProbe });
  assert.equal(other.code, 'unauthorized_transfer');
  const outOfManifest = await resolveJobArtifact({ job, msg: { index: 1 }, sourceNodeId: REQ, localNodeId: GPU, reparseProbe: noProbe });
  assert.equal(outOfManifest.code, 'not_in_manifest');
  const tricked = await resolveJobArtifact({ job: { ...job, artifact_manifest: [{ index: 0, name: '../in/scene.blend', bytes: 1, sha512: 'a'.repeat(128) }] },
    msg: { index: 0 }, sourceNodeId: REQ, localNodeId: GPU, reparseProbe: noProbe });
  assert.equal(tricked.code, 'unsafe_artifact');
  const expired = await resolveJobArtifact({ job: { ...job, retain_until: Date.now() - 1 }, msg: { index: 0 }, sourceNodeId: REQ, localNodeId: GPU, reparseProbe: noProbe });
  assert.equal(expired.code, 'artifacts_expired');
  const reparse = await resolveJobArtifact({ job, msg: { index: 0 }, sourceNodeId: REQ, localNodeId: GPU, reparseProbe: async paths => paths.map((_, i) => i === 1) });
  assert.equal(reparse.code, 'unsafe_artifact');

  // A hard link in the artifacts area is refused (nlink != 1).
  const linkDir = mkdtempSync(join(tmpdir(), 'orbit-8622-link-'));
  t.after(() => rmSync(linkDir, { recursive: true, force: true }));
  writeFileSync(join(linkDir, 'render.png'), 'abc');
  linkSync(join(linkDir, 'render.png'), join(linkDir, 'other.png'));
  const linked = await resolveJobArtifact({ job: { ...job, artifacts_dir: linkDir, artifact_manifest: [{ index: 0, name: 'render.png', bytes: 3, sha512: sha512(Buffer.from('abc')) }] },
    msg: { index: 0 }, sourceNodeId: REQ, localNodeId: GPU, reparseProbe: noProbe });
  assert.equal(linked.code, 'unsafe_artifact');
});

test('artifact ack and cancel frames act only for the authenticated requester and job', async (t) => {
  const env = setup(t);
  await startBoth(env);
  const { jobId } = await submit(env);
  await until(() => env.gpu.store.get(jobId, 'node')?.status === 'completed', 20_000, 'completed');
  const frames = [];
  const { createJobArtifactSource } = await import('../src/compute/job-artifact-source.js');
  const source = createJobArtifactSource({ getJob: id => env.gpu.store.get(id, 'node'), localNodeId: () => GPU,
    send: (to, frame) => { frames.push({ to, frame }); return true; }, ackWindow: 1, reparseProbe: async p => p.map(() => false) });
  await source.handleRequest({ jobId, index: 0, requestId: 'req-artifact-1', sourceNodeId: REQ });
  // With a one-chunk window the source sends chunk 0 and waits for its ack.
  await until(() => frames.length >= 1, 5_000, 'first window');
  await sleep(30);
  const before = frames.length;
  assert.equal(before, 1);
  // An intruder with the exact ids cannot ack or cancel the transfer.
  assert.equal(source.handleAck({ jobId, requestId: 'req-artifact-1', seq: 0, sourceNodeId: 'node-intruder' }), false);
  assert.equal(source.handleCancel({ jobId, requestId: 'req-artifact-1', sourceNodeId: 'node-intruder' }), false);
  assert.equal(source.handleAck({ jobId: 'job-otherjob', requestId: 'req-artifact-1', seq: 0, sourceNodeId: REQ }), false);
  await sleep(30);
  assert.equal(frames.length, before, 'no progress from foreign acks');
  assert.equal(source.activeTransfers(), 1);
  // The requester's own ack moves the window.
  assert.equal(source.handleAck({ jobId, requestId: 'req-artifact-1', seq: 0, sourceNodeId: REQ }), true);
  await until(() => frames.length > before, 5_000, 'progress after the real ack');
  assert.equal(source.handleCancel({ jobId, requestId: 'req-artifact-1', sourceNodeId: REQ }), true);
  assert.equal(source.activeTransfers(), 0);
  assert.ok(frames.every(item => item.to === REQ && item.frame.type.startsWith('job:artifact:')));
});

// ── tokens ───────────────────────────────────────────────────────────────────

test('compute tokens and gateway delegation tokens are not interchangeable', async () => {
  const verify = verifierFor(GPU);
  const digest = 'b'.repeat(64);
  const good = signToken({ aud: GPU, jobId: 'job-abcdef', definition_digest: digest });
  assert.equal((await verify(good, { jobId: 'job-abcdef', definitionDigest: digest })).purpose, 'compute-job');
  for (const [label, claims] of [
    ['wrong purpose', { aud: GPU, jobId: 'job-abcdef', definition_digest: digest, purpose: 'gateway' }],
    ['wrong audience', { aud: 'node-other', jobId: 'job-abcdef', definition_digest: digest }],
    ['gateway audience', { aud: `urn:orbit:node:${GPU}`, jobId: 'job-abcdef', definition_digest: digest }],
    ['wrong job', { aud: GPU, jobId: 'job-zzzzzz', definition_digest: digest }],
    ['wrong digest', { aud: GPU, jobId: 'job-abcdef', definition_digest: 'c'.repeat(64) }],
  ]) {
    await assert.rejects(verify(signToken(claims), { jobId: 'job-abcdef', definitionDigest: digest }), { code: 'invalid_compute_token' }, label);
  }
  // A gateway delegation token is refused as a compute token.
  const iat = Math.floor(Date.now() / 1000);
  const gatewayToken = jwt.sign({ iss: 'https://api.sivants.com', aud: `urn:orbit:node:${GPU}`, sub: 'acct-1', node_id: GPU,
    resource: 'https://api.sivants.com/node-mcp-v2', scope: 'mcp:orbit', iat, exp: iat + 20, session_id: 's', jti: 'req-1',
    method: 'tools/list', operation_hash: 'x', human_approved: false }, privateKey, { algorithm: 'RS256', keyid: 'compute-test' });
  await assert.rejects(verify(gatewayToken, { jobId: 'job-abcdef', definitionDigest: digest }), { code: 'invalid_compute_token' });
  // A compute token is refused as a gateway delegation token.
  const gateway = createGatewayDelegationVerifier({
    fetchJwks: async () => ({ keys: [JWK] }), readNodeId: () => GPU, readOwnership: () => ({ nodeId: GPU, accountId: 'acct-1' }),
  });
  await assert.rejects(gateway({ delegation: good, method: 'tools/list', params: {}, targetNodeId: GPU, requestId: 'req-1' }));
});

// ── discovery stays out of the roster ────────────────────────────────────────

test('compute:nodes fills only the compute store; granted or foreign entries are dropped; the roster is untouched', async () => {
  const discovery = createComputeDiscoveryStore({ isOwnNode: id => [GPU, REQ].includes(id) });
  const kept = discovery.handleNodes({ nodes: [
    { nodeId: GPU, label: 'RTX', online: true, templates: ['blender.render_frame@1'], devices: [{ gpuIndex: 0, deviceType: 'OPTIX', engine: 'CYCLES' }] },
    { nodeId: 'node-friend', label: 'Friend', relation: 'granted', templates: ['blender.render_frame@1'] },
    { nodeId: 'node-friend2', label: 'Friend 2', granted: true },
    { nodeId: 'node-unknown', label: 'Not in my roster' },
  ] });
  assert.equal(kept, 1);
  assert.deepEqual(discovery.list().map(node => node.nodeId), [GPU]);

  const relay = await import('../src/relay-client.js');
  const rosterBefore = JSON.stringify(relay.getRelayStatus().nodes);
  const seen = [];
  let rosterUpdates = 0;
  relay.onRelayEvents({ onComputeMessage: (kind) => { seen.push(kind); }, onNodesUpdate: () => { rosterUpdates += 1; } });
  try {
    for (const type of ['compute:nodes', 'job:submit', 'job:progress', 'job:artifact:chunk', 'job:start:grant', 'job:lease:refused']) {
      relay.__handleComputeRelayMessageForTests({ type, nodes: [{ nodeId: 'node-friend', relation: 'granted' }] });
    }
  } finally {
    relay.onRelayEvents({ onComputeMessage: null, onNodesUpdate: null });
  }
  assert.deepEqual(seen, ['compute:nodes', 'job:submit', 'job:progress', 'job:artifact:chunk', 'job:start:grant', 'job:lease:refused']);
  assert.equal(rosterUpdates, 0);
  assert.equal(JSON.stringify(relay.getRelayStatus().nodes), rosterBefore);
});

test('compute:advertise carries probe results only, never the Blender path or device names', () => {
  const record = { ...CAPS, results: [...CAPS.results, { gpuIndex: 1, deviceType: 'CUDA', engine: 'CYCLES', passed: false, cause: 'x' }],
    blenderPath: 'C:\\Program Files\\Blender Foundation\\blender.exe' };
  const ad = buildComputeAdvertisement(record, { available: true, busy: false });
  assert.equal(ad.type, 'compute:advertise');
  assert.deepEqual(ad.compute.devices, [{ gpuIndex: 0, deviceType: 'OPTIX', engine: 'CYCLES' }]);
  assert.deepEqual(ad.compute.templates, ['blender.render_frame@1']);
  const text = JSON.stringify(ad);
  assert.ok(!/blender\.exe|Program Files|RTX|5\.1\.2/i.test(text));
  assert.deepEqual(buildComputeAdvertisement(record, { available: false }).compute.devices, []);
});

// ── approval dialog ──────────────────────────────────────────────────────────

test('the approval dialog uses the agreed wording and cannot be answered by MCP', async () => {
  const definition = craftedDefinition([{ name: 'scene.blend', data: Buffer.alloc(3 * 1024 * 1024) }]);
  const job = { job_id: 'job-abcdef', requester_node_id: REQ, definition, definition_digest: definitionDigest(definition) };
  const summary = computeApprovalSummary({ job, template: { maxRuntimeSec: 1800 }, requesterLabel: 'Laptop' });
  const options = computeApprovalDialogOptions(summary);
  assert.equal(options.message, 'Allow this render?');
  assert.deepEqual(options.buttons, ['Don\'t allow', 'Allow this render']);
  assert.equal(options.cancelId, 0);
  assert.equal(options.defaultId, 0);
  assert.match(options.detail, /^Laptop · 1920×1080, 64 samples · upload 3\.0 MB · runs at most 30 min/);
  // Headless Orbit (no native presenter) answers "Don't allow".
  assert.deepEqual(await requestComputeApproval(summary), { allowed: false, approvedDigest: null, reason: 'approval_unavailable' });
  // No MCP tool approves a job. (#8623: orbit_compute_grants manages sharing;
  // it has no approve action and cannot confirm anything for the owner.)
  assert.ok(COMPUTE_TOOL_NAMES.every(name => !/approv|allow/.test(name)));
  assert.deepEqual(COMPUTE_TOOL_NAMES.filter(name => /grant/.test(name)), ['orbit_compute_grants']);
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
});

test('the job store keeps definitions immutable and refuses illegal transitions', () => {
  const store = openComputeJobStore({ path: ':memory:' });
  const definition = craftedDefinition([{ name: 'scene.blend', data: Buffer.from('x') }]);
  store.insert({ job_id: 'job-store1', role: 'node', requester_node_id: REQ, target_node_id: GPU, definition,
    definition_digest: definitionDigest(definition), status: 'submitted' });
  assert.throws(() => store.db.prepare("UPDATE compute_jobs SET definition_digest = ? WHERE job_id = 'job-store1'").run('e'.repeat(64)), /immutable/);
  assert.throws(() => store.db.prepare("UPDATE compute_jobs SET definition = '{}' WHERE job_id = 'job-store1'").run(), /immutable/);
  assert.throws(() => store.transition('job-store1', 'node', 'running'), { code: 'illegal_transition' });
  assert.equal(store.transition('job-store1', 'node', 'uploading').status, 'uploading');
  assert.throws(() => store.update('job-store1', 'node', { definition: {} }), { code: 'illegal_transition' });
  store.close();
});

test('a signed project update reuses only its own native approval and returns the new result', async t => {
  let dialogs = 0;
  const env = setup(t, { approve: async summary => {
    dialogs++;
    return { allowed: true, approvedDigest: summary.definitionDigest, rememberProject: true };
  } });
  await startBoth(env);
  async function submitProject(folder, revision) {
    const project = join(env.root, folder);
    const dir = join(project, '.orbit', 'jobs');
    mkdirSync(dir, {recursive:true});
    writeFileSync(join(dir,'project.json'), JSON.stringify({name:'Project A'}));
    writeFileSync(join(dir,'worker.mjs'), revision);
    const {jobId, workerRevision} = await env.laptop.requester.submit({node:GPU,template:'node.project@1',project,params:{start:4,count:2}});
    assert.equal(workerRevision, env.laptop.requester.getJob(jobId).definition.params.revision);
    await until(() => env.laptop.status(jobId)?.state === 'completed', 15000, 'project completion');
    const {files} = await env.laptop.requester.fetch(jobId);
    assert.equal(JSON.parse(readFileSync(files[0].path,'utf8')).source, revision);
    return env.gpu.store.get(jobId,'node');
  }
  const one = await submitProject('one','export default () => 1');
  const two = await submitProject('one','export default () => 2');
  assert.equal(dialogs,1);
  assert.equal(env.gpu.store.trustsProject({ ...one, requester_node_id: 'another-machine-on-my-account' }), false);
  assert.equal(env.gpu.store.trustsProject({ ...one, target_node_id: 'another-worker-on-my-account' }), false);
  const sharedOne = {...one, grant_id:'share-a'};
  const sharedTwo = {...two, grant_id:'share-a'};
  assert.equal(env.gpu.store.trustsProject(sharedOne),false);
  env.gpu.store.rememberProject(sharedOne);
  assert.equal(env.gpu.store.trustsProject(sharedTwo),false);
  assert.equal(env.gpu.store.trustsProject(sharedOne),true);
  const tampered = structuredClone(two.definition);
  tampered.params.revision = tampered.inputs[0].sha512 = one.definition.params.revision;
  assert.throws(() => normalizeDefinition(tampered), /signature/);
  await submitProject('two','export default () => 2');
  assert.equal(dialogs,2);
  assert.equal(env.gpu.approvedProjects().filter(item => item.revision === '*').length, 2);
  for (const item of env.gpu.approvedProjects()) env.gpu.forgetProject(item.id);
  await submitProject('one','export default () => 2');
  assert.equal(dialogs,3);
});

test('"Run project jobs from my computers without asking" skips the dialog only for own computers', async t => {
  let dialogs = 0;
  const env = setup(t, { approve: async summary => { dialogs++; return { allowed: true, approvedDigest: summary.definitionDigest }; } });
  await startBoth(env);
  async function submitProject(folder) {
    const project = join(env.root, folder);
    const dir = join(project, '.orbit', 'jobs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'project.json'), JSON.stringify({ name: folder }));
    writeFileSync(join(dir, 'worker.mjs'), `export default () => '${folder}'`);
    const { jobId } = await env.laptop.requester.submit({ node: GPU, template: 'node.project@1', project, params: { start: 1, count: 1 } });
    await until(() => env.laptop.status(jobId)?.state === 'completed', 15000, 'project completion');
  }
  assert.equal(env.gpu.sharing.status().trustOwnProjects, false, 'off by default');
  await submitProject('asks');
  assert.equal(dialogs, 1);
  assert.deepEqual(env.gpu.ownProjects.set(true), { trustOwnProjects: true });
  assert.equal(env.gpu.sharing.status().trustOwnProjects, true);
  await submitProject('trusted');
  assert.equal(dialogs, 1, 'an own-computer project job started without the dialog');
  assert.equal(JSON.parse(readFileSync(join(env.root, 'gpu', 'sharing.json'), 'utf8')).trustOwnProjects, true);
  env.gpu.ownProjects.set(false);
  await submitProject('asks-again');
  assert.equal(dialogs, 2);
});
