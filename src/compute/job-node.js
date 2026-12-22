/**
 * The node side of a compute job (prompt #8622, shared compute D2).
 *
 * Lifecycle on the machine that runs the job:
 *
 *   job:submit  -> verify the definition, its digest and the RS256 token
 *                  (purpose compute-job, aud = this node, jobId, digest);
 *                  prepare launcher dirs; persist; state uploading.
 *   job:input:* -> write straight into in/, bounded by each declared size,
 *                  ≤ 128 KB per chunk, within 30 min of submit. When every
 *                  byte has arrived: the launcher seals in/ (read-only to the
 *                  owner), then Orbit hashes what is there and requires the
 *                  declared sha512 and no other entries. State awaiting_approval.
 *   approval    -> native dialog bound to the definition digest. State queued.
 *   start       -> always job:start:request, then a fresh job:start:grant that
 *                  answers that exact request on this connection. Never from a
 *                  cached decision: after a restart or reconnect every queued
 *                  job asks again. The grant's token exp is the lease.
 *   run         -> one running job per GPU slot; the GPU index goes to the
 *                  launcher. The lease is renewed every 60 s. A refused renewal
 *                  or an expired lease (e.g. offline) kills the process tree;
 *                  the job reports cancel_pending until the launcher confirms
 *                  it is gone.
 *   package     -> trusted packaging (packaging.js) freezes artifacts; then
 *                  job:complete with the manifest. Artifacts are served until
 *                  retain_until (24 h) by job-artifact-source.js.
 *
 * #8623 — someone else's job. A job from a node outside this account's roster
 * is accepted only when the owner turned sharing on, this platform's isolation
 * proof passed, the relay's submit token carries an integer grantRevision equal
 * to the frame's, and the owner's own share list (sivants-api, fetched fresh)
 * shows that share active, for this computer, with the job's template. Every
 * start grant and lease renewal must carry a grantRevision of the right kind:
 * null for your own jobs, an integer no older than the submit for someone
 * else's. Per-job shares ask in the native dialog; standing shares notify.
 * Stop sharing ends every job someone else has here and leaves your own alone.
 *
 * #8624 — "Pause while I'm using this PC" (paused()): while it is on no job
 * starts here, the owner's own included. No start is requested, a start grant
 * that still arrives is not used (the job stays queued), and a job caught
 * between its grant and its launch is stopped before Blender runs. Running
 * jobs finish.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  COMPUTE_TEMPLATES,
  INPUT_LIMITS,
  JobDefinitionError,
  templateFor,
  validateInputName,
  verifyReceivedDefinition,
} from './job-definition.js';
import { TERMINAL_STATES } from './job-store.js';
import { orbitDir } from '../paths.js';
import { createOrderedFileSink, sha512OfDescriptor } from '../modules/chunked-transfer.js';
import { runIsolatedJob } from './run-job.js';
import { runBrowserTestJob } from './browser-worker.js';
import { unfreezeArtifactsDir, windowsReparseFlags } from './packaging.js';
import { computeApprovalSummary } from './approval.js';

export const JOB_ID_RX = /^[A-Za-z0-9][A-Za-z0-9_-]{5,63}$/;
export const NODE_LIMITS = Object.freeze({
  leaseRenewMs: 60_000,
  leaseCheckMs: 5_000,
  retainMs: 24 * 60 * 60 * 1000,
  maxStorageBytes: 50 * 1024 * 1024 * 1024,
  outputEstimateBytes: 256 * 1024 * 1024,
  maxConcurrent: 1,
  tickMs: 30_000,
});

// Log once when an upload goes quiet this long (diagnostic only; the 30-minute deadline still decides).
const UPLOAD_STALL_LOG_MS = 60_000;
const ACTIVE_STATES = ['submitted', 'uploading', 'awaiting_approval', 'queued', 'starting', 'running', 'packaging', 'cancel_pending'];
const GRANT_ID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A compute token's grantRevision must match the kind of job: null for your own, an integer for someone else's. */
export function grantRevisionFits(job, claims) {
  if (!job || !claims) return false;
  if (!job.grant_id) return claims.grantRevision === null;
  return Number.isInteger(claims.grantRevision) && claims.grantRevision >= Number(job.grant_revision);
}

export function jobDirs(jobDir) {
  return { jobDir, in: join(jobDir, 'in'), work: join(jobDir, 'work'), out: join(jobDir, 'out'), tmp: join(jobDir, 'tmp') };
}

function codeOf(error, fallback) {
  return String(error?.code || fallback).toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 64) || fallback;
}

/** Every regular file and directory under root, as forward-slash relative names; links are reported as such. */
function listTree(root, rel = '') {
  const out = [];
  for (const name of readdirSync(join(root, rel))) {
    const relative = rel ? `${rel}/${name}` : name;
    const st = lstatSync(join(root, relative));
    if (st.isSymbolicLink()) out.push({ name: relative, kind: 'link' });
    else if (st.isDirectory()) { out.push({ name: relative, kind: 'directory' }); out.push(...listTree(root, relative)); }
    else if (st.isFile()) out.push({ name: relative, kind: 'file', nlink: st.nlink });
    else out.push({ name: relative, kind: 'other' });
  }
  return out;
}

const needsTemplateProof = key => key === 'blender.bake@1' || key === 'blender.render_animation@1' || key === 'blender.export_model@1' || key === 'blender.contact_sheet@1' || key === 'blender.scene_check@1';

export function createComputeNode({
  store,
  launcher,
  send,
  localNodeId,
  verifyToken,
  approve,
  isOwnNode,
  requesterLabel = id => id,
  sharing = { acceptsOthers: () => false },
  paused = () => false,
  // Asked when a queued job is ready: true while the worker test jobs still hold the launcher.
  // The job stays queued (nothing is refused) and the runtime schedules again once they stop.
  holdStarts = () => false,
  trustOwnProjects = () => false,
  browserWorkerEnabled = () => false,
  trustOwnBrowserTests = () => false,
  lookupGrant = async () => null,
  notifyStanding = () => {},
  // #8636: "Always allow <name>" in the approval dialog makes that share standing.
  alwaysAllow = async () => {},
  gpuSlots = () => [null],
  artifactsRoot,
  browserJobsRoot = join(orbitDir, 'compute', 'browser-jobs'),
  templates = COMPUTE_TEMPLATES,
  runJob = runIsolatedJob,
  runBrowserJob = runBrowserTestJob,
  reparseProbe = windowsReparseFlags,
  unfreeze = unfreezeArtifactsDir,
  limits = {},
  now = () => Date.now(),
  timers = { setInterval, clearInterval, setTimeout, clearTimeout },
  log = () => {},
} = {}) {
  const L = { ...NODE_LIMITS, ...limits };
  const uploads = new Map();      // jobId -> {sinks: Map<index, sink>, done: Set<index>, finishing}
  const pendingStart = new Map(); // jobId -> {requestId, gpuIndex, generation}
  const running = new Map();      // jobId -> {gpuIndex, leaseExpiresAt, cancelReason, timers}
  const asking = new Set();
  const unsent = new Set();       // jobIds whose latest progress never reached the relay
  let generation = 0;
  let connected = false;
  let tickTimer = null;

  const nodeId = () => String(localNodeId() || '').trim();
  const getJob = jobId => store.get(jobId, 'node');

  function progress(job, extra = {}) {
    if (!job) return;
    const ahead = job.status === 'queued' ? queuePosition(job.job_id) : null;
    const sent = send(job.requester_node_id, {
      type: 'job:progress', jobId: job.job_id, state: job.status,
      ...(job.error_code ? { errorCode: job.error_code, error: job.error_message } : {}),
      ...(ahead !== null ? { progress: { ahead } } : {}),
      ...extra,
    });
    // #8623: a state reached while offline (a lease that ran out, a kill the
    // launcher confirmed) is reported on the next connection.
    if (sent === false) unsent.add(job.job_id); else unsent.delete(job.job_id);
  }

  function moveTo(jobId, to, fields = {}, from = null) {
    const job = store.transition(jobId, 'node', to, fields, { from });
    progress(job);
    return job;
  }

  async function removeJobDir(jobId) {
    const job = getJob(jobId);
    if (job?.definition?.template === 'browser.test') {
      if (job.job_dir) {
        try { rmSync(job.job_dir, { recursive: true, force: true }); } catch (error) {
          log(`[compute] could not remove browser job dir ${jobId}: ${error?.message || error}`);
        }
      }
      return;
    }
    try { await launcher.remove(jobId); } catch (error) { log(`[compute] could not remove job ${jobId}: ${error?.message || error}`); }
  }

  function dropUpload(jobId) {
    const upload = uploads.get(jobId);
    if (!upload) return;
    for (const sink of upload.sinks.values()) sink.abort();
    uploads.delete(jobId);
  }

  async function endJob(jobId, to, code, message) {
    dropUpload(jobId);
    pendingStart.delete(jobId);
    const job = getJob(jobId);
    if (!job || TERMINAL_STATES.has(job.status)) return job;
    let ended = job;
    try {
      ended = moveTo(jobId, to, { error_code: code, error_message: String(message || '').slice(0, 2000), finished_at: now() });
    } catch (error) {
      log(`[compute] ${jobId}: could not move to ${to}: ${error.message}`);
    }
    await removeJobDir(jobId);
    return ended;
  }

  function storageInUse() {
    let total = 0;
    for (const job of store.list({ role: 'node', statuses: [...ACTIVE_STATES, 'completed'], limit: 10_000 })) {
      if (job.status === 'completed') {
        if (job.artifacts_dir && Number.isFinite(job.retain_until) && job.retain_until > now()) {
          total += (job.artifact_manifest || []).reduce((sum, entry) => sum + (Number(entry.bytes) || 0), 0);
        }
        continue;
      }
      total += (job.definition?.inputs || []).reduce((sum, input) => sum + input.bytes, 0) + L.outputEstimateBytes;
    }
    return total;
  }

  // ── submit ────────────────────────────────────────────────────────────────

  async function handleSubmit(msg = {}) {
    const jobId = String(msg.jobId || '').trim();
    const requester = String(msg.requesterNodeId || msg.sourceNodeId || '').trim();
    const refuse = (code, error) => {
      if (requester) send(requester, { type: 'job:error', jobId, errorCode: code, error });
      log(`[compute] refused job ${jobId || '(no id)'} from ${requester || '(unknown)'}: ${code} ${error}`);
      return { ok: false, code };
    };
    if (!JOB_ID_RX.test(jobId)) return refuse('invalid_job_id', 'The job id is not valid.');
    if (!requester) return refuse('not_same_account', 'The job has no sender.');
    if (msg.sourceNodeId && msg.requesterNodeId && msg.sourceNodeId !== msg.requesterNodeId) {
      return refuse('invalid_compute_token', 'The authenticated sender differs from the requester.');
    }
    const own = isOwnNode(requester);
    const grantId = own ? null : String(msg.grantId || '').trim();
    if (!own) {
      if (!sharing.acceptsOthers()) return refuse('compute_not_shared', 'That computer is not sharing right now.');
      if (!GRANT_ID_RX.test(grantId) || !Number.isInteger(msg.grantRevision)) {
        return refuse('not_shared_with_you', 'That computer is not shared with you.');
      }
    } else if (msg.grantId) {
      return refuse('invalid_compute_token', 'A job between your own computers cannot name a share.');
    }
    const existing = getJob(jobId);
    if (existing) {
      if (existing.definition_digest !== msg.definitionDigest || existing.requester_node_id !== requester) {
        return refuse('idempotency_conflict', 'A different job already uses that id.');
      }
      progress(existing);
      return { ok: true, job: existing, duplicate: true };
    }
    let definition;
    try {
      definition = verifyReceivedDefinition(msg.definition, msg.definitionDigest, { templates });
    } catch (error) {
      return refuse(error.code || 'invalid_definition', `${error.message}${error.details?.length ? `: ${error.details.join('; ')}` : ''}`);
    }
    if (!own && definition.template === 'unreal.render_frame') return refuse('private_template', 'Unreal jobs require your own computer.');
    if (!own && definition.template === 'browser.test') return refuse('private_template', 'Browser test jobs only run on your own computers.');
    if (definition.template === 'browser.test' && !browserWorkerEnabled()) return refuse('worker_unavailable', 'Enable the Browser test worker in Settings on that computer.');
    if (!own && definition.template === 'node.project' && !definition.params.allowShared) return refuse('private_project', 'This project only runs on its own computers.');
    let claims;
    try {
      claims = await verifyToken(msg.token, { jobId, definitionDigest: msg.definitionDigest });
    } catch (error) {
      return refuse('invalid_compute_token', error.message);
    }
    let requesterName = null;
    if (own) {
      if (claims.grantRevision !== null) return refuse('invalid_compute_token', 'A job between your own computers carried a share revision.');
    } else {
      if (claims.grantRevision !== msg.grantRevision) return refuse('invalid_compute_token', 'The job token does not match the share it names.');
      let grant = null;
      try { grant = await lookupGrant(grantId, { fresh: true }); } catch (error) {
        log(`[compute] could not check the share for job ${jobId}: ${error?.message || error}`);
      }
      const templateKey = `${definition.template}@${definition.templateVersion}`;
      if (!grant || grant.status !== 'active' || String(grant.nodeId || '').toLowerCase() !== nodeId().toLowerCase()
        || !(Number(grant.revision) >= claims.grantRevision)) {
        return refuse('not_shared_with_you', 'That computer is not shared with you.');
      }
      if (needsTemplateProof(templateKey) && !sharing.templateProven?.(templateKey)) return refuse('isolation_unavailable', 'This template needs a passing isolation suite on this computer.');
      if (!(grant.terms?.templates || []).includes(templateKey)) return refuse('template_not_granted', 'That kind of job is not shared with you on this computer.');
      if (!sharing.acceptsOthers()) return refuse('compute_not_shared', 'That computer is not sharing right now.');
      requesterName = String(grant.granteeEmail || 'Someone you share with').slice(0, 200);
    }
    const inputBytes = definition.inputs.reduce((sum, input) => sum + input.bytes, 0);
    if (storageInUse() + inputBytes + L.outputEstimateBytes > L.maxStorageBytes) {
      return refuse('node_storage_full', 'This computer has no room for another job right now.');
    }
    let dirs;
    try {
      if (definition.template === 'browser.test') {
        const jobDir = join(browserJobsRoot, jobId);
        dirs = jobDirs(jobDir);
        for (const dir of [dirs.in, dirs.work, dirs.out, dirs.tmp]) mkdirSync(dir, { recursive: true, mode: 0o700 });
      } else {
        const prepared = await launcher.prepare(jobId);
        dirs = jobDirs(prepared.jobDir);
      }
    } catch (error) {
      return refuse(codeOf(error, 'isolation_unavailable'), error.message);
    }
    const submittedAt = now();
    store.insert({
      job_id: jobId, role: 'node', requester_node_id: requester, target_node_id: nodeId(), definition,
      definition_digest: msg.definitionDigest, status: 'submitted', upload_deadline_at: submittedAt + INPUT_LIMITS.uploadDeadlineMs,
      job_dir: dirs.jobDir, submitted_at: submittedAt,
      grant_id: grantId, grant_revision: own ? null : claims.grantRevision, requester_label: requesterName,
    });
    const job = moveTo(jobId, 'uploading');
    uploads.set(jobId, { sinks: new Map(), done: new Set(), finishing: false, receivedBytes: 0, lastChunkAt: now(), stallLogged: false });
    log(`[compute] accepted job ${jobId} from ${requesterName || requester}; waiting for ${definition.inputs.reduce((n, i) => n + i.bytes, 0)} bytes of input`);
    // Empty inputs are complete as soon as they exist.
    for (const [index, input] of definition.inputs.entries()) {
      if (input.bytes === 0) {
        try { openSink(job, index).finish(); uploads.get(jobId).done.add(index); } catch (error) {
          await endJob(jobId, 'failed', codeOf(error, 'invalid_input'), error.message);
          return { ok: false, code: 'invalid_input' };
        }
      }
    }
    if (uploads.get(jobId)?.done.size === definition.inputs.length) void finishUpload(jobId);
    return { ok: true, job };
  }

  // ── upload ────────────────────────────────────────────────────────────────

  function safeInputPath(inDir, name) {
    validateInputName(name);
    const segments = name.split('/');
    let current = inDir;
    for (const segment of segments.slice(0, -1)) {
      current = join(current, segment);
      let st = null;
      try { st = lstatSync(current); } catch { st = null; }
      if (!st) mkdirSync(current, { mode: 0o700 });
      else if (st.isSymbolicLink() || !st.isDirectory()) throw new JobDefinitionError('unsupported_input', 'an input folder is not a plain folder', [name]);
    }
    return join(current, segments.at(-1));
  }

  function openSink(job, index) {
    const upload = uploads.get(job.job_id);
    const input = job.definition.inputs[index];
    const path = safeInputPath(jobDirs(job.job_dir).in, input.name);
    const sink = createOrderedFileSink({ path, expectedBytes: input.bytes, expectedSha512: input.sha512,
      maxChunkBytes: INPUT_LIMITS.maxChunkBytes });
    upload.sinks.set(index, sink);
    return sink;
  }

  async function handleInputChunk(msg = {}) {
    const jobId = String(msg.jobId || '').trim();
    const job = getJob(jobId);
    const sourceNodeId = String(msg.sourceNodeId || '').trim();
    if (!job || job.status !== 'uploading' || sourceNodeId !== job.requester_node_id) return { ok: false, code: 'unauthorized_upload' };
    const upload = uploads.get(jobId);
    if (!upload) return { ok: false, code: 'unauthorized_upload' };
    if (now() > job.upload_deadline_at) {
      await endJob(jobId, 'expired', 'upload_deadline', 'The upload did not finish within 30 minutes.');
      return { ok: false, code: 'upload_deadline' };
    }
    const index = Number(msg.file);
    if (!Number.isInteger(index) || index < 0 || index >= job.definition.inputs.length || upload.done.has(index)) {
      return { ok: false, code: 'unknown_input' };
    }
    const seq = Number(msg.seq);
    let buffer;
    try {
      const text = String(msg.data || '');
      if (text.length > Math.ceil(INPUT_LIMITS.maxChunkBytes / 3) * 4 + 4) throw Object.assign(new Error('chunk is too large'), { code: 'chunk_too_large' });
      buffer = Buffer.from(text, 'base64');
      const sink = upload.sinks.get(index) || openSink(job, index);
      const outcome = sink.write(seq, buffer);
      upload.receivedBytes += buffer.length;
      upload.lastChunkAt = now();
      if (upload.stallLogged) { upload.stallLogged = false; log(`[compute] upload of ${jobId} resumed`); }
      send(job.requester_node_id, { type: 'job:input:ack', jobId, file: index, seq });
      if (outcome === 'written' && sink.complete) {
        sink.finish();
        upload.done.add(index);
        if (upload.done.size === job.definition.inputs.length) void finishUpload(jobId);
      }
      return { ok: true };
    } catch (error) {
      const code = { size_exceeded: 'input_size_exceeded', hash_mismatch: 'input_hash_mismatch' }[error.code] || codeOf(error, 'upload_failed');
      await endJob(jobId, 'failed', code, error.message);
      return { ok: false, code };
    }
  }

  async function verifyInputs(job) {
    const dirs = jobDirs(job.job_dir);
    const isBrowserJob = job.definition.template === 'browser.test';
    if (!isBrowserJob) {
      const sealed = await launcher.seal(job.job_id);
      const listing = Array.isArray(sealed?.in) ? sealed.in : [];
      if (listing.some(entry => entry.removed)) throw Object.assign(new Error('links or multi-link files were found in in/'), { code: 'unsafe_input' });
    }
    const expected = new Set(job.definition.inputs.map(input => input.name));
    const found = listTree(dirs.in);
    for (const entry of found) {
      if (entry.kind === 'directory') {
        if (![...expected].some(name => name.startsWith(`${entry.name}/`))) throw Object.assign(new Error(`unexpected folder ${entry.name}`), { code: 'unexpected_input' });
        continue;
      }
      if (entry.kind !== 'file' || !expected.has(entry.name)) throw Object.assign(new Error(`unexpected entry ${entry.name}`), { code: 'unexpected_input' });
    }
    const files = found.filter(entry => entry.kind === 'file');
    if (files.length !== expected.size) throw Object.assign(new Error('an input is missing'), { code: 'missing_input' });
    const paths = job.definition.inputs.map(input => join(dirs.in, ...input.name.split('/')));
    const flags = await reparseProbe([dirs.in, ...paths]);
    if (flags.some(Boolean)) throw Object.assign(new Error('a reparse point was found in in/'), { code: 'unsafe_input' });
    for (const [i, input] of job.definition.inputs.entries()) {
      const st = lstatSync(paths[i], { bigint: true });
      if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) throw Object.assign(new Error(`${input.name} is not a regular file`), { code: 'unsafe_input' });
      const fd = openSync(paths[i], 'r');
      try {
        const opened = fstatSync(fd, { bigint: true });
        if (opened.ino !== st.ino || opened.dev !== st.dev) throw Object.assign(new Error(`${input.name} changed`), { code: 'unsafe_input' });
        const { bytes, sha512 } = sha512OfDescriptor(fd);
        if (bytes !== input.bytes) throw Object.assign(new Error(`${input.name} has ${bytes} bytes, ${input.bytes} were declared`), { code: 'input_size_mismatch' });
        if (sha512 !== input.sha512) throw Object.assign(new Error(`${input.name} does not match its sha512`), { code: 'input_hash_mismatch' });
      } finally {
        closeSync(fd);
      }
    }
    if (!isBrowserJob) {
      // in/ must now refuse writes from this (owner) process.
      const probe = join(dirs.in, `.orbit-write-probe-${randomBytes(4).toString('hex')}`);
      let writable = false;
      try { writeFileSync(probe, '', { flag: 'wx' }); writable = true; } catch { writable = false; }
      if (writable) {
        try { unlinkSync(probe); } catch { /* sealed later by remove */ }
        throw Object.assign(new Error('in/ is still writable after sealing'), { code: 'input_not_sealed' });
      }
    }
  }

  async function finishUpload(jobId) {
    const upload = uploads.get(jobId);
    if (!upload || upload.finishing) return;
    upload.finishing = true;
    uploads.delete(jobId);
    const job = getJob(jobId);
    if (!job || job.status !== 'uploading') return;
    try {
      await verifyInputs(job);
    } catch (error) {
      await endJob(jobId, 'failed', codeOf(error, 'input_verification_failed'), error.message);
      return;
    }
    const current = getJob(jobId);
    if (!current || current.status !== 'uploading') return;
    log(`[compute] upload of ${jobId} finished`);
    moveTo(jobId, 'awaiting_approval');
    await askApproval(jobId);
  }

  // ── approval ──────────────────────────────────────────────────────────────

  const projectDialogs = new Map();
  async function projectApproval(job, summary) {
    // Simultaneous shards share a remembered decision. Allow once covers just one digest.
    const key = JSON.stringify([job.requester_node_id, job.target_node_id, job.grant_id,
      job.definition.params.projectKey, job.grant_id ? job.definition.params.revision : '*']);
    const previous = projectDialogs.get(key) || Promise.resolve();
    const decision = previous.catch(() => {}).then(async () => {
      if (getJob(job.job_id)?.status !== 'awaiting_approval') return { allowed: false };
      if (store.trustsProject(job)) return { allowed: true, approvedDigest: summary.definitionDigest };
      const answer = await approve(summary);
      if (answer?.allowed && answer.rememberProject && answer.approvedDigest === summary.definitionDigest
        && getJob(job.job_id)?.status === 'awaiting_approval') store.rememberProject(job);
      return answer;
    });
    projectDialogs.set(key, decision);
    try { return await decision; }
    finally { if (projectDialogs.get(key) === decision) projectDialogs.delete(key); }
  }

  async function askApproval(jobId) {
    if (asking.has(jobId)) return;
    const job = getJob(jobId);
    if (!job || job.status !== 'awaiting_approval') return;
    if (job.approved_digest && job.approved_digest === job.definition_digest) {
      moveTo(jobId, 'queued', {}, 'awaiting_approval');
      schedule();
      return;
    }
    asking.add(jobId);
    try {
      const template = templateFor(job.definition, templates);
      const summary = computeApprovalSummary({ job, template, requesterLabel: job.requester_label || requesterLabel(job.requester_node_id) });
      let standing = false;
      if (job.grant_id) {
        // Someone else's job: their share decides between the dialog and a notice.
        let grant = null;
        try { grant = await lookupGrant(job.grant_id, { fresh: true }); } catch { grant = null; }
        if (!grant || grant.status !== 'active') {
          await endJob(jobId, 'denied', 'grant_revoked', 'Access to that computer was removed.');
          return;
        }
        standing = grant.terms?.approvalMode === 'standing' && Number(grant.revision) >= Number(job.grant_revision);
      }
      // #8636 (owner decision 2026-11-30): a job from one of this account's own
      // computers starts without the dialog, so the owner's Mac can use this PC's
      // Blender. "Own" is the roster check at submit plus a relay token with no
      // share (grant_id null). Someone else's job still asks, or notifies on a
      // standing share; "Pause while I'm using this PC" still holds every job.
      const own = !job.grant_id;
      const projectJob = job.definition.template === 'node.project';
      const browserJob = job.definition.template === 'browser.test';
      if (own && !projectJob && !browserJob) log(`[compute] own-account job ${jobId} allowed without asking`);
      let answer;
      // The owner's "Run project jobs from my computers without asking" switch
      // extends #8636 to Node projects. Other people's project jobs still ask.
      if (browserJob) {
        if (own && trustOwnBrowserTests()) {
          log(`[compute] own-account browser test ${jobId} allowed without asking`);
          answer = { allowed: true, approvedDigest: summary.definitionDigest };
        } else {
          answer = await approve(summary);
        }
      } else if (projectJob && own && trustOwnProjects()) {
        log(`[compute] own-account project job ${jobId} allowed without asking`);
        answer = { allowed: true, approvedDigest: summary.definitionDigest };
      } else if (projectJob) answer = await projectApproval(job, summary);
      else if (own || standing) answer = { allowed: true, approvedDigest: summary.definitionDigest, standing };
      else answer = await approve(summary);
      if (standing && !projectJob && !browserJob) {
        try { notifyStanding(summary); } catch { /* a notice failure never blocks */ }
      }
      const latest = getJob(jobId);
      if (!latest || latest.status !== 'awaiting_approval') return;
      if (answer?.allowed === true && answer.approvedDigest === summary.definitionDigest && summary.definitionDigest === latest.definition_digest) {
        moveTo(jobId, 'queued', { approved_digest: answer.approvedDigest, approved_at: now() }, 'awaiting_approval');
        schedule();
        if (!projectJob && answer.always === true && job.grant_id) {
          // This job runs either way; a failure only means the next job asks again.
          Promise.resolve()
            .then(() => alwaysAllow(job.grant_id))
            .then(() => log(`[compute] share ${job.grant_id} set to always allow from the approval dialog`))
            .catch(error => log(`[compute] could not set share ${job.grant_id} to always allow: ${error?.message || error}`));
        }
      } else {
        await endJob(jobId, 'denied', answer?.reason === 'approval_unavailable' ? 'approval_unavailable' : 'not_allowed',
          answer?.reason === 'approval_unavailable' ? 'No one could be asked to approve this render on that computer.' : 'The computer\'s owner did not allow this render.');
      }
    } finally {
      asking.delete(jobId);
    }
  }

  // ── start, run, lease ─────────────────────────────────────────────────────

  function busySlots() {
    const busy = new Set();
    for (const entry of running.values()) busy.add(entry.gpuIndex);
    for (const entry of pendingStart.values()) busy.add(entry.gpuIndex);
    return busy;
  }

  /**
   * Start order: the owner's own jobs first, then round-robin between the
   * people this computer is shared with, first come first served within each.
   */
  function startOrder() {
    const queued = store.list({ role: 'node', statuses: ['queued'], limit: 500 });
    const own = queued.filter(job => !job.grant_id);
    const buckets = new Map();
    for (const job of queued) {
      if (!job.grant_id) continue;
      if (!buckets.has(job.grant_id)) buckets.set(job.grant_id, []);
      buckets.get(job.grant_id).push(job);
    }
    const others = [];
    const lists = [...buckets.values()];
    for (let round = 0; lists.some(list => list.length > round); round += 1) {
      for (const list of lists) if (list[round]) others.push(list[round]);
    }
    return [...own, ...others];
  }

  /** Jobs that will start before this one: everything running or starting, then those ahead in the start order. */
  function queuePosition(jobId) {
    const order = startOrder().filter(job => !pendingStart.has(job.job_id));
    const index = order.findIndex(job => job.job_id === jobId);
    return running.size + pendingStart.size + Math.max(0, index);
  }

  function schedule() {
    if (!connected || paused()) return;
    const queued = startOrder();
    if (queued.length && holdStarts()) return;
    for (const job of queued) {
      if (pendingStart.has(job.job_id) || running.has(job.job_id)) continue;
      if (running.size + pendingStart.size >= L.maxConcurrent) return;
      const busy = busySlots();
      const slot = gpuSlots().find(candidate => !busy.has(candidate));
      if (slot === undefined) return;
      const requestId = `start-${randomBytes(8).toString('hex')}`;
      pendingStart.set(job.job_id, { requestId, gpuIndex: slot, generation });
      if (!send(null, { type: 'job:start:request', jobId: job.job_id, requestId })) pendingStart.delete(job.job_id);
    }
  }

  function pendingFor(msg) {
    const jobId = String(msg.jobId || '').trim();
    const pending = pendingStart.get(jobId);
    if (!pending || pending.generation !== generation || String(msg.requestId || '') !== pending.requestId) return null;
    return { jobId, pending };
  }

  async function handleStartGrant(msg = {}) {
    const match = pendingFor(msg);
    if (!match) {
      log(`[compute] ignored a start grant for ${msg.jobId} that answers no current request`);
      return { ok: false, code: 'unsolicited_grant' };
    }
    const { jobId, pending } = match;
    pendingStart.delete(jobId);
    if (paused()) {
      log(`[compute] ${jobId}: start grant not used: the owner paused this computer`);
      return { ok: false, code: 'owner_paused' };
    }
    const job = getJob(jobId);
    if (!job || job.status !== 'queued') return { ok: false, code: 'not_queued' };
    if (!job.approved_digest || job.approved_digest !== job.definition_digest) {
      await endJob(jobId, 'denied', 'approval_mismatch', 'The approval does not cover this job definition.');
      return { ok: false, code: 'approval_mismatch' };
    }
    let claims;
    try {
      claims = await verifyToken(msg.token, { jobId, definitionDigest: job.definition_digest });
      if (!grantRevisionFits(job, claims)) throw new Error('the token is for a different kind of job');
    } catch (error) {
      log(`[compute] ${jobId}: start grant refused: ${error.message}`);
      schedule();
      return { ok: false, code: 'invalid_compute_token' };
    }
    const templateKey = `${job.definition.template}@${job.definition.templateVersion}`;
    if (job.grant_id && (!sharing.acceptsOthers() || (needsTemplateProof(templateKey) && !sharing.templateProven?.(templateKey)))) {
      await endJob(jobId, 'cancelled', 'sharing_stopped', 'This computer stopped sharing.');
      return { ok: false, code: 'sharing_stopped' };
    }
    const leaseExpiresAt = claims.exp * 1000;
    if (leaseExpiresAt <= now()) { schedule(); return { ok: false, code: 'lease_expired' }; }
    const latest = getJob(jobId);
    if (!latest || latest.status !== 'queued') return { ok: false, code: 'not_queued' };
    moveTo(jobId, 'starting', { gpu_index: pending.gpuIndex, lease_expires_at: leaseExpiresAt }, 'queued');
    startRun(jobId, pending.gpuIndex, leaseExpiresAt, claims.definition_digest);
    return { ok: true };
  }

  async function handleStartDenied(msg = {}) {
    const match = pendingFor(msg);
    if (!match) return { ok: false, code: 'unsolicited_denial' };
    pendingStart.delete(match.jobId);
    const to = msg.errorCode === 'expired' || msg.code === 'expired' ? 'expired' : 'denied';
    await endJob(match.jobId, to, String(msg.errorCode || msg.code || to), msg.error || 'The start was refused.');
    schedule();
    return { ok: true };
  }

  function guardedLauncher(jobId, entry, grantDigest) {
    return {
      ...launcher,
      launch: async (request) => {
        const job = getJob(jobId);
        if (job?.grant_id && needsTemplateProof(request.template) && !sharing.templateProven?.(request.template, await launcher.status())) {
          throw Object.assign(new Error('The installed launcher needs a passing template isolation suite.'), { code: 'isolation_unavailable' });
        }
        if (entry.cancelReason) throw Object.assign(new Error('the job was stopped before it started'), { code: entry.cancelReason });
        if (paused()) throw Object.assign(new Error('the owner paused this computer before the job started'), { code: 'owner_paused' });
        if (now() >= entry.leaseExpiresAt) throw Object.assign(new Error('the lease expired before the job started'), { code: 'lease_expired' });
        if (!job || job.approved_digest !== job.definition_digest || job.definition_digest !== grantDigest) {
          throw Object.assign(new Error('the approved definition is not the one being started'), { code: 'approval_mismatch' });
        }
        const result = await launcher.launch(request);
        entry.launched = true;
        try { moveTo(jobId, 'running', { started_at: now() }, 'starting'); } catch { /* cancel_pending already */ }
        if (entry.cancelReason) { try { await launcher.cancel(jobId); } catch { /* reported by wait */ } }
        return result;
      },
    };
  }

  function startRun(jobId, gpuIndex, leaseExpiresAt, grantDigest) {
    const entry = { gpuIndex, leaseExpiresAt, cancelReason: null, launched: false, startedAt: now() };
    running.set(jobId, entry);
    entry.renew = timers.setInterval(() => {
      send(null, { type: 'job:lease:renew', jobId, requestId: `renew-${randomBytes(6).toString('hex')}` });
    }, L.leaseRenewMs);
    entry.check = timers.setInterval(() => {
      if (now() >= entry.leaseExpiresAt) void kill(jobId, 'lease_expired');
    }, L.leaseCheckMs);
    entry.renew.unref?.();
    entry.check.unref?.();
    const job = getJob(jobId);
    const template = templateFor(job.definition, templates);
    const artifactsDir = join(artifactsRoot, jobId);
    const isBrowserJob = template.id === 'browser.test';
    if (isBrowserJob) entry.browserAbort = new AbortController();
    entry.promise = (async () => {
      let outcome;
      try {
        if (isBrowserJob) {
          if (entry.cancelReason) throw Object.assign(new Error('the job was stopped before it started'), { code: entry.cancelReason });
          if (paused()) throw Object.assign(new Error('the owner paused this computer before the job started'), { code: 'owner_paused' });
          if (now() >= entry.leaseExpiresAt) throw Object.assign(new Error('the lease expired before the job started'), { code: 'lease_expired' });
          const current = getJob(jobId);
          if (!current || current.approved_digest !== current.definition_digest || current.definition_digest !== grantDigest) {
            throw Object.assign(new Error('the approved definition is not the one being started'), { code: 'approval_mismatch' });
          }
          entry.launched = true;
          try { moveTo(jobId, 'running', { started_at: now() }, 'starting'); } catch { /* cancel_pending already */ }
          outcome = { ok: true, value: await runBrowserJob({
            jobId, jobDir: job.job_dir, artifactsDir, params: job.definition.params,
            signal: entry.browserAbort.signal, maxRuntimeSec: template.maxRuntimeSec, log,
          }) };
        } else {
          outcome = { ok: true, value: await runJob({
            launcher: guardedLauncher(jobId, entry, grantDigest), template, jobId, params: job.definition.params,
            artifactsDir, gpuIndex: gpuIndex ?? undefined, prepared: jobDirs(job.job_dir), maxRuntimeSec: template.maxRuntimeSec,
          }) };
        }
      } catch (error) {
        outcome = { ok: false, error };
      }
      timers.clearInterval(entry.renew);
      timers.clearInterval(entry.check);
      try {
        if (entry.cancelReason) {
          await confirmTerminated(jobId);
          running.delete(jobId);
          const current = getJob(jobId);
          if (current && current.status === 'cancel_pending') {
            moveTo(jobId, 'cancelled', { error_code: entry.cancelReason, finished_at: now() }, 'cancel_pending');
          }
          await removeJobDir(jobId);
        } else if (outcome.ok) {
          running.delete(jobId);
          const finishedAt = now();
          moveTo(jobId, 'packaging', {}, 'running');
          const done = moveTo(jobId, 'completed', {
            artifacts_dir: outcome.value.artifactsDir, artifact_manifest: outcome.value.manifest,
            gpu_seconds: Math.max(0, (finishedAt - entry.startedAt) / 1000), finished_at: finishedAt,
            retain_until: finishedAt + L.retainMs, lease_expires_at: null,
          }, 'packaging');
          send(done.requester_node_id, { type: 'job:complete', jobId, manifest: done.artifact_manifest,
            gpuSeconds: done.gpu_seconds, retainUntil: done.retain_until });
        } else {
          running.delete(jobId);
          const error = outcome.error;
          await endJob(jobId, 'failed', codeOf(error, 'render_failed'),
            `${error?.message || error}${error?.details?.length ? ` (${error.details.join('; ')})` : ''}`);
        }
      } catch (error) {
        running.delete(jobId);
        log(`[compute] ${jobId}: finishing failed: ${error?.message || error}`);
        await endJob(jobId, 'failed', 'finish_failed', error?.message);
      }
      schedule();
    })();
  }

  /** Resolves once the launcher reports the job's process tree is gone. */
  async function confirmTerminated(jobId) {
    if (getJob(jobId)?.definition?.template === 'browser.test') return;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const state = await launcher.wait(jobId, 1_000);
        if (state && state.state !== 'running' && (state.closed || state.state === 'failed' || state.state === 'prepared')) return;
      } catch (error) {
        if (error?.code === 'not_found') return; // removed: the launcher refuses to remove a running job
        // No launcher service means no Job Object: kill-on-close ended the tree.
        if (error?.code === 'launcher_not_installed') return;
      }
      try { await launcher.cancel(jobId); } catch { /* retried */ }
      if (attempt > 0) await new Promise(resolve => timers.setTimeout(resolve, 5_000));
    }
  }

  async function kill(jobId, reason) {
    const entry = running.get(jobId);
    if (!entry || entry.cancelReason) return false;
    entry.cancelReason = reason;
    try {
      moveTo(jobId, 'cancel_pending', { error_code: reason }, ['starting', 'running', 'packaging']);
    } catch (error) {
      log(`[compute] ${jobId}: ${error.message}`);
    }
    if (entry.browserAbort) {
      entry.browserAbort.abort();
      return true;
    }
    try { await launcher.cancel(jobId); } catch (error) { log(`[compute] ${jobId}: cancel request failed: ${error?.message || error}`); }
    return true;
  }

  async function handleLeaseRenewed(msg = {}) {
    const jobId = String(msg.jobId || '').trim();
    const entry = running.get(jobId);
    const job = getJob(jobId);
    if (!entry || !job || entry.cancelReason) return { ok: false };
    try {
      const claims = await verifyToken(msg.token, { jobId, definitionDigest: job.definition_digest });
      if (!grantRevisionFits(job, claims)) throw new Error('the token is for a different kind of job');
      const next = claims.exp * 1000;
      if (next > entry.leaseExpiresAt && next > now()) {
        entry.leaseExpiresAt = next;
        store.update(jobId, 'node', { lease_expires_at: next });
      }
      return { ok: true };
    } catch (error) {
      log(`[compute] ${jobId}: lease renewal token refused: ${error.message}`);
      return { ok: false };
    }
  }

  /**
   * Stop sharing: every job someone else has on this computer ends now (a
   * running one is killed and reports cancel_pending until the launcher
   * confirms); the owner's own jobs are not touched.
   */
  async function stopOthers(reason = 'sharing_stopped') {
    const stopped = [];
    for (const job of store.list({ role: 'node', statuses: ACTIVE_STATES, limit: 10_000 })) {
      if (!job.grant_id) continue;
      if (running.has(job.job_id)) {
        if (await kill(job.job_id, reason)) stopped.push(job.job_id);
        continue;
      }
      if (job.status === 'cancel_pending') continue;
      pendingStart.delete(job.job_id);
      await endJob(job.job_id, 'cancelled', reason, 'This computer stopped sharing.');
      stopped.push(job.job_id);
    }
    schedule();
    return stopped;
  }

  async function handleLeaseRefused(msg = {}) {
    return { ok: await kill(String(msg.jobId || '').trim(), 'lease_refused') };
  }

  async function handleCancel(msg = {}) {
    const jobId = String(msg.jobId || '').trim();
    const job = getJob(jobId);
    const sender = String(msg.sourceNodeId || '').trim();
    // The requester, this computer, or another of the owner's own computers
    // (the relay authorizes the owner's cancel and stamps that sender).
    if (!job || (sender !== job.requester_node_id && sender !== nodeId() && !isOwnNode(sender))) return { ok: false, code: 'unauthorized_cancel' };
    if (running.has(jobId)) return { ok: await kill(jobId, 'cancelled') };
    if (TERMINAL_STATES.has(job.status) || job.status === 'cancel_pending') return { ok: true, state: job.status };
    await endJob(jobId, 'cancelled', 'cancelled', 'The job was cancelled.');
    schedule();
    return { ok: true };
  }

  // ── restart, reconnect, housekeeping ──────────────────────────────────────

  /** After an Orbit restart: nothing that was in flight continues on a cached decision. */
  async function resume() {
    for (const job of store.list({ role: 'node', statuses: ['submitted', 'uploading'], limit: 10_000 })) {
      await endJob(job.job_id, 'failed', 'upload_interrupted', 'Orbit restarted during the upload.');
    }
    for (const job of store.list({ role: 'node', statuses: ['starting', 'running', 'packaging', 'cancel_pending'], limit: 10_000 })) {
      try { await launcher.cancel(job.job_id); } catch { /* not running */ }
      await confirmTerminated(job.job_id);
      const reason = job.status === 'cancel_pending' ? (job.error_code || 'cancelled') : 'node_restarted';
      if (job.status !== 'cancel_pending') {
        try { store.transition(job.job_id, 'node', 'cancel_pending', { error_code: reason }); } catch { /* reported below */ }
      }
      try { moveTo(job.job_id, 'cancelled', { error_code: reason, finished_at: now() }, 'cancel_pending'); } catch { /* reported */ }
      await removeJobDir(job.job_id);
    }
  }

  function onConnected() {
    connected = true;
    generation += 1;
    pendingStart.clear();
    for (const job of store.list({ role: 'node', statuses: ['awaiting_approval'], limit: 500 })) void askApproval(job.job_id);
    for (const job of store.list({ role: 'node', statuses: ['queued', 'running', 'cancel_pending'], limit: 500 })) progress(job);
    for (const jobId of [...unsent]) {
      const job = getJob(jobId);
      if (job && TERMINAL_STATES.has(job.status)) progress(job); else if (!job) unsent.delete(jobId);
    }
    schedule();
  }

  function onDisconnected() {
    connected = false;
    generation += 1;
    pendingStart.clear();
  }

  const orphanUploadsLogged = new Set();
  async function tick() {
    const t = now();
    for (const job of store.list({ role: 'node', statuses: ['uploading'], limit: 10_000 })) {
      if (t > job.upload_deadline_at) {
        const upload = uploads.get(job.job_id);
        log(`[compute] upload of ${job.job_id} expired after 30 minutes with ${upload?.receivedBytes || 0} bytes received`);
        await endJob(job.job_id, 'expired', 'upload_deadline', 'The upload did not finish within 30 minutes.');
        continue;
      }
      const upload = uploads.get(job.job_id);
      if (upload && !upload.stallLogged && t - upload.lastChunkAt > UPLOAD_STALL_LOG_MS) {
        upload.stallLogged = true;
        log(`[compute] upload of ${job.job_id} stalled: ${upload.receivedBytes} bytes received, nothing for ${Math.round((t - upload.lastChunkAt) / 1000)}s`);
      } else if (!upload && !orphanUploadsLogged.has(job.job_id)) {
        orphanUploadsLogged.add(job.job_id);
        log(`[compute] upload of ${job.job_id} has no receiver (Orbit restarted); it will expire at the deadline`);
      }
    }
    for (const job of store.list({ role: 'node', statuses: ['completed'], limit: 10_000 })) {
      if (job.artifacts_dir && Number.isFinite(job.retain_until) && t > job.retain_until) {
        try {
          await unfreeze(job.artifacts_dir);
          rmSync(job.artifacts_dir, { recursive: true, force: true });
          store.update(job.job_id, 'node', { artifacts_dir: null });
        } catch (error) {
          log(`[compute] ${job.job_id}: could not delete expired results: ${error?.message || error}`);
        }
      }
    }
    schedule();
  }

  return {
    handleSubmit,
    handleInputChunk,
    handleStartGrant,
    handleStartDenied,
    handleLeaseRenewed,
    handleLeaseRefused,
    handleCancel,
    stopOthers,
    resume,
    onConnected,
    onDisconnected,
    tick,
    schedule,
    start() {
      tickTimer = timers.setInterval(() => { void tick(); }, L.tickMs);
      tickTimer.unref?.();
    },
    stop() {
      if (tickTimer) timers.clearInterval(tickTimer);
      for (const entry of running.values()) { timers.clearInterval(entry.renew); timers.clearInterval(entry.check); }
    },
    busy: () => running.size > 0,
    /** A job is running or has asked to start: the launcher is, or is about to be, in use. */
    occupied: () => running.size + pendingStart.size > 0,
    /** #8624: pausing drops start requests not yet answered; their grants are then ignored. */
    onPaused() { pendingStart.clear(); generation += 1; },
    storageInUse,
    storageLimit: () => L.maxStorageBytes,
    /** Jobs on this computer that have not finished, in start order where queued. */
    jobsHere() {
      const order = new Map(startOrder().map((job, index) => [job.job_id, index]));
      return store.list({ role: 'node', statuses: ACTIVE_STATES, limit: 500 }).map(job => ({
        jobId: job.job_id, mine: !job.grant_id, requesterNodeId: job.requester_node_id, requesterLabel: job.requester_label,
        template: `${job.definition.template}@${job.definition.templateVersion}`, state: job.status,
        gpuIndex: running.get(job.job_id)?.gpuIndex ?? job.gpu_index ?? null,
        ahead: job.status === 'queued' ? queuePosition(job.job_id) : null, order: order.get(job.job_id) ?? null,
        submittedAt: job.submitted_at,
      }));
    },
    runningJob: jobId => running.get(jobId) || null,
    pendingStartFor: jobId => pendingStart.get(jobId) || null,
    getJob,
  };
}
