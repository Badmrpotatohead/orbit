/**
 * The requester side of a compute job (prompt #8622, shared compute D2).
 *
 * submit():  builds the immutable definition from local files without running
 *            the scene: each file is opened once, checked to be a regular file
 *            (no links), hashed with sha512, and later uploaded from that same
 *            descriptor. job:submit goes to the relay; job:accepted returns the
 *            job id; inputs stream as job:input:chunk with the 16-chunk window.
 * status():  this machine's mirror of the job, updated from job:progress and
 *            job:complete frames sent by the target node.
 * fetch():   job:artifact:request per frozen manifest entry; bytes are written
 *            in order, bounded by the recorded size, and must match the
 *            recorded sha512 before the file is given its final name.
 * cancel():  job:cancel.
 *
 * Frames from the node count only when their authenticated sender is the
 * job's target node.
 */
import { createHash, createPublicKey, sign, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  COMPUTE_TEMPLATES,
  INPUT_LIMITS,
  JobDefinitionError,
  SCENE_INPUT_NAME,
  definitionDigest,
  normalizeDefinition,
  validateInputName,
} from './job-definition.js';
import { buildPythonBundle } from './python-project.js';
import { zipDirectoryTree } from './browser-worker.js';
import * as unreal from '../jobs/templates/unreal-render-frame.js';
import * as browserTest from '../jobs/templates/browser-test.js';
import * as nodeProject from '../jobs/templates/node-project.js';
import { TERMINAL_STATES, TRANSITIONS } from './job-store.js';
import { createChunkedSender, createOrderedFileSink, openDescriptorStream, sha512OfDescriptor } from '../modules/chunked-transfer.js';

const ACCEPT_TIMEOUT_MS = 30_000;
const FETCH_IDLE_TIMEOUT_MS = 120_000;
const ARTIFACT_NAME_RX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const IDEMPOTENCY_RX = /^[A-Za-z0-9._:-]{1,128}$/;

export class ComputeRequestError extends Error {
  constructor(code, message, details = []) {
    super(message);
    this.name = 'ComputeRequestError';
    this.code = code;
    this.details = details;
  }
}

/** Shortest legal path between two states (the mirror may miss intermediate frames). */
export function transitionPath(from, to) {
  if (from === to) return [];
  const queue = [[from]];
  const seen = new Set([from]);
  while (queue.length) {
    const path = queue.shift();
    for (const next of TRANSITIONS[path.at(-1)] || []) {
      if (seen.has(next)) continue;
      if (next === to) return [...path.slice(1), next];
      seen.add(next);
      queue.push([...path, next]);
    }
  }
  return null;
}

/** Open a regular, unlinked local file once; the descriptor is hashed now and uploaded later. */
function openInput(path, name, limit = INPUT_LIMITS.maxInputBytes) {
  const absolute = resolve(String(path || ''));
  let st;
  try { st = lstatSync(absolute, { bigint: true }); } catch {
    throw new ComputeRequestError('input_missing', `${name}: ${absolute} does not exist`);
  }
  if (st.isSymbolicLink() || !st.isFile()) throw new ComputeRequestError('unsupported_input', `${name} must be a regular file, not a link`);
  if (st.size > BigInt(limit)) throw new ComputeRequestError('input_too_large', name + ' exceeds the input size limit');
  const fd = openSync(absolute, 'r');
  const opened = fstatSync(fd, { bigint: true });
  if (opened.ino !== st.ino || opened.dev !== st.dev) {
    closeSync(fd);
    throw new ComputeRequestError('unsupported_input', `${name} changed while it was opened`);
  }
  const { bytes, sha512 } = sha512OfDescriptor(fd);
  return { name, fd, bytes, sha512, path: absolute };
}

export function createComputeRequester({
  store,
  send,
  localNodeId,
  fetchRoot,
  templates = COMPUTE_TEMPLATES,
  now = () => Date.now(),
  log = () => {},
  acceptTimeoutMs = ACCEPT_TIMEOUT_MS,
  fetchIdleTimeoutMs = FETCH_IDLE_TIMEOUT_MS,
  timers = { setTimeout, clearTimeout },
} = {}) {
  const pendingAccept = new Map();   // idempotencyKey -> {resolve, reject, timer, targetNodeId}
  const uploads = new Map();         // jobId -> {sent: number, total: number, error}
  const fetches = new Map();         // requestId -> transfer
  const sender = createChunkedSender({ log, logPrefix: '[compute-upload]' });
  const nodeId = () => String(localNodeId() || '').trim();
  const getJob = jobId => store.get(jobId, 'requester');

  function advance(jobId, to, fields = {}) {
    const job = getJob(jobId);
    if (!job) return null;
    const path = transitionPath(job.status, to);
    if (!path) return store.update(jobId, 'requester', fields);
    let current = job;
    path.forEach((state, i) => {
      current = store.transition(jobId, 'requester', state, i === path.length - 1 ? fields : {});
    });
    if (!path.length && Object.keys(fields).length) current = store.update(jobId, 'requester', fields);
    return current;
  }

  function fromTarget(msg) {
    const job = getJob(String(msg.jobId || '').trim());
    if (!job || String(msg.sourceNodeId || '').trim() !== job.target_node_id) return null;
    return job;
  }

  // ── submit and upload ─────────────────────────────────────────────────────

  async function submit({ node, template, params, project, expectedRevision, shared = false, scene, siteDir, siteZip, textures = [], idempotencyKey = null, waitMs = 90_000 } = {}) {
    const targetNodeId = String(node || '').trim();
    if (!targetNodeId) throw new ComputeRequestError('invalid_request', 'Name the computer to run the job on.');
    const key = idempotencyKey ? String(idempotencyKey) : `orbit-${randomUUID()}`;
    if (!IDEMPOTENCY_RX.test(key)) throw new ComputeRequestError('invalid_request', 'The idempotency key is not valid.');
    const [templateId, versionText] = String(template || '').split('@');
    const templateModule = templates[templateId];
    if (!templateModule) throw new ComputeRequestError('unknown_template', `Unknown template ${template}.`);
    const templateVersion = versionText ? Number(versionText) : templateModule.version;
    if (!Array.isArray(textures) || textures.length > INPUT_LIMITS.maxFiles - 1) {
      throw new ComputeRequestError('unsupported_input', `At most ${INPUT_LIMITS.maxFiles - 1} textures are supported.`);
    }
    const opened = [];
    const tempFiles = [];
    try {
      if (templateId === unreal.id) {
        if (shared) throw new ComputeRequestError('private_template', 'Unreal renders run on owned computers only.');
        if (!project || !isAbsolute(project) || scene || textures.length || siteDir || siteZip) {
          throw new ComputeRequestError('invalid_request', 'Specify the absolute Unreal project directory.');
        }
        params = unreal.validateParams(params);
        const content = join(realpathSync.native(project), 'Content');
        if (realpathSync.native(content) !== content) throw new ComputeRequestError('unsupported_input', 'Content must be inside the project.');
        const archive = join(tmpdir(), 'orbit-unreal-' + randomUUID() + '.zip');
        tempFiles.push(archive);
        for (const [asset, suffix] of [[params.map, '.umap'], [params.sequence, '.uasset']]) {
          if (!asset) continue;
          const path = join(content, asset.slice('/Game/'.length) + suffix);
          if (realpathSync.native(path) !== path || !lstatSync(path).isFile()) {
            throw new ComputeRequestError('unsupported_input', 'Map and Level Sequence must be regular project assets.');
          }
        }
        zipDirectoryTree(content, archive, INPUT_LIMITS.maxInputBytes, { include: unreal.isAsset, reproducible: true });
        const file = openInput(archive, unreal.bundleName);
        file.cleanupPath = archive;
        opened.push(file);
      } else if (templateId === browserTest.id) {
        if (shared) throw new ComputeRequestError('private_template', 'Browser test jobs only run on your own computers.');
        if (scene || project || textures.length) {
          throw new ComputeRequestError('invalid_request', 'Browser tests accept params plus optional siteDir or siteZip.');
        }
        if (siteDir && siteZip) throw new ComputeRequestError('invalid_request', 'Specify either siteDir or siteZip, not both.');
        let siteFile = null;
        if (siteDir) {
          const tempZip = join(tmpdir(), `orbit-browser-site-${randomUUID()}.zip`);
          tempFiles.push(tempZip);
          zipDirectoryTree(siteDir, tempZip, browserTest.maxSiteBytes);
          siteFile = openInput(tempZip, browserTest.siteInputName, browserTest.maxSiteBytes);
          siteFile.cleanupPath = tempZip;
          opened.push(siteFile);
        } else if (siteZip) {
          siteFile = openInput(siteZip, browserTest.siteInputName, browserTest.maxSiteBytes);
          opened.push(siteFile);
        }
        const fallbackLabel = siteDir ? basename(resolve(siteDir)) : siteZip ? basename(resolve(siteZip)) : 'Browser test';
        const { specBytes, params: canonicalParams } = browserTest.buildCanonicalSpec(params, {
          hasSiteBundle: Boolean(siteFile),
          fallbackLabel,
        });
        opened.push({
          name: browserTest.specInputName,
          bytes: specBytes.length,
          sha512: canonicalParams.specSha512,
          *open({ highWaterMark }) {
            for (let offset = 0; offset < specBytes.length; offset += highWaterMark) {
              yield specBytes.subarray(offset, offset + highWaterMark);
            }
          },
        });
        opened.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        params = canonicalParams;
      } else if (templateId === nodeProject.id) {
        if (!project || !isAbsolute(project) || scene || textures.length) throw new ComputeRequestError('invalid_request', 'Specify the absolute project folder for a Node job.');
        const root = realpathSync.native(project);
        const local = name => {
          const path = join(root, '.orbit', 'jobs', name);
          if (realpathSync.native(path) !== path) throw new ComputeRequestError('unsupported_input', 'The project job files must be inside the project folder.');
          return path;
        };
        const configPath = local('project.json');
        if (lstatSync(configPath).size > 4096) throw new ComputeRequestError('invalid_request', 'Project settings exceed 4 KB.');
        const config = JSON.parse(readFileSync(configPath, 'utf8'));
        if (shared && config.allowSharedComputers !== true) throw new ComputeRequestError('private_project', 'This project only runs on your own computers.');
        let file;
        if (config.runtime === 'python') {
          const source = openInput(local('worker.py'), 'worker.py', nodeProject.maxBundleBytes);
          let bundle;
          try {
            bundle = await buildPythonBundle(root, readFileSync(source.fd, 'utf8'), nodeProject.maxBundleBytes);
          } finally { closeSync(source.fd); }
          file = { name: nodeProject.bundleName, bytes: bundle.length,
            sha512: createHash('sha512').update(bundle).digest('hex'),
            *open({ highWaterMark }) {
              for (let offset = 0; offset < bundle.length; offset += highWaterMark) {
                yield bundle.subarray(offset, offset + highWaterMark);
              }
            },
          };
        } else {
          if (config.runtime != null && config.runtime !== 'node') throw new ComputeRequestError('invalid_request', 'Unknown project runtime.');
          file = openInput(local('worker.mjs'), nodeProject.bundleName, nodeProject.maxBundleBytes);
        }
        opened.push(file);
        if (expectedRevision && file.sha512 !== expectedRevision) throw new ComputeRequestError('revision_changed', 'The project worker changed during this batch.');
        const privateKey = store.projectSigningKey(process.platform === 'win32' ? root.toLowerCase() : root);
        const key = createPublicKey(privateKey).export({format:'jwk'});
        const allowShared = config.allowSharedComputers === true;
        params = { label: config.name, allowShared, revision: file.sha512, input: params, projectKey: Buffer.from(key.x,'base64url').toString('hex'),
          signature: sign(null, nodeProject.signingMessage(config.name, file.sha512, allowShared), privateKey).toString('hex') };
      } else {
        opened.push(openInput(scene, SCENE_INPUT_NAME));
      }
      for (const texture of textures) {
        const name = typeof texture === 'string' ? basename(texture) : texture?.name;
        const path = typeof texture === 'string' ? texture : texture?.path;
        try { validateInputName(name); } catch (error) { throw new ComputeRequestError(error.code, error.message, error.details); }
        opened.push(openInput(path, name));
      }
      let definition;
      try {
        definition = normalizeDefinition({ template: templateId, templateVersion, params,
          inputs: opened.map(({ name, bytes, sha512 }) => ({ name, bytes, sha512 })) }, { templates });
      } catch (error) {
        if (error instanceof JobDefinitionError) throw new ComputeRequestError(error.code, error.message, error.details);
        throw error;
      }
      const digest = definitionDigest(definition);
      const revision = templateId === nodeProject.id ? { workerRevision: params.revision } : {};
      const existing = store.getByIdempotencyKey('requester', targetNodeId, key);
      if (existing) {
        if (existing.definition_digest !== digest) throw new ComputeRequestError('idempotency_conflict', 'That idempotency key was used for a different job.');
        return { jobId: existing.job_id, status: existing.status, ...revision, duplicate: true };
      }
      // #8623: a second submit with the same key while the first waits for
      // the relay joins it rather than replacing it (one job, never two).
      const inflight = pendingAccept.get(key);
      if (inflight) {
        if (inflight.digest !== digest) throw new ComputeRequestError('idempotency_conflict', 'That idempotency key was used for a different job.');
        const sameJob = await inflight.promise;
        return { jobId: sameJob, status: getJob(sameJob)?.status, ...revision, duplicate: true };
      }
      const entry = { targetNodeId, digest };
      entry.promise = new Promise((resolveAccept, rejectAccept) => {
        const timer = timers.setTimeout(() => {
          pendingAccept.delete(key);
          rejectAccept(new ComputeRequestError('relay_timeout', 'The relay did not accept the job in time. Is the relay job route deployed?'));
        }, acceptTimeoutMs);
        timer.unref?.();
        Object.assign(entry, { resolve: resolveAccept, reject: rejectAccept, timer });
        pendingAccept.set(key, entry);
        const ok = send(null, { type: 'job:submit', targetNodeId, idempotencyKey: key, definition, definitionDigest: digest });
        if (!ok) {
          timers.clearTimeout(timer);
          pendingAccept.delete(key);
          rejectAccept(new ComputeRequestError('relay_unavailable', 'Orbit is not connected to the relay.'));
        }
      });
      const jobId = await entry.promise;
      const already = getJob(jobId);
      if (already) return { jobId, status: already.status, ...revision, duplicate: true };
      store.insert({ job_id: jobId, role: 'requester', requester_node_id: nodeId(), target_node_id: targetNodeId, idempotency_key: key,
        definition, definition_digest: digest, status: 'submitted', submitted_at: now() });
      advance(jobId, 'uploading');
      const files = opened.splice(0);
      tempFiles.length = 0;
      const upload = uploadAll(jobId, definition, files);
      const outcome = await Promise.race([upload.then(() => 'uploaded', () => 'failed'),
        new Promise(r => { const t = timers.setTimeout(() => r('waiting'), waitMs); t.unref?.(); })]);
      const job = getJob(jobId);
      return { jobId, status: job?.status, ...revision, upload: outcome, uploadProgress: uploads.get(jobId) || null };
    } finally {
      for (const file of opened) { try { if (file.fd !== undefined) closeSync(file.fd); } catch { /* closed */ } }
      for (const p of tempFiles) { try { rmSync(p, { force: true }); } catch { /* temp zip */ } }
    }
  }

  async function uploadAll(jobId, definition, files) {
    const byName = new Map(files.map(file => [file.name, file]));
    const cleanupPaths = files.map(file => file.cleanupPath).filter(Boolean);
    const total = definition.inputs.reduce((sum, input) => sum + input.bytes, 0);
    // sentBytes: handed to the relay. confirmedBytes: acknowledged by the target node.
    const state = { sentBytes: 0, confirmedBytes: 0, total, error: null, done: false, unacked: new Map() };
    uploads.set(jobId, state);
    try {
      for (const [index, input] of definition.inputs.entries()) {
        const file = byName.get(input.name);
        byName.delete(input.name);
        if (input.bytes === 0) { closeSync(file.fd); continue; }
        await new Promise((resolveFile, rejectFile) => {
          const key = `${jobId}:${index}`;
          sender.start(key, {
            label: `${jobId} ${input.name}`,
            open: file.open || openDescriptorStream(file.fd),
            sendChunk: (seq, data) => {
              const bytes = Math.floor(data.length * 3 / 4);
              state.sentBytes += bytes;
              state.unacked.set(`${index}:${seq}`, bytes);
              return send(null, { type: 'job:input:chunk', jobId, file: index, seq, data });
            },
            sendComplete: () => resolveFile(),
            sendError: error => rejectFile(error),
            onEnd: () => rejectFile(new ComputeRequestError('upload_failed', `${input.name} did not finish uploading.`)),
          });
        });
      }
      state.done = true;
    } catch (error) {
      state.error = error.message;
      log(`[compute] upload of ${jobId} failed: ${error.message}`);
      throw error;
    } finally {
      for (const file of byName.values()) { try { if (file.fd !== undefined) closeSync(file.fd); } catch { /* closed */ } }
      for (const p of cleanupPaths) { try { rmSync(p, { force: true }); } catch { /* temp zip */ } }
    }
  }

  // ── frames from the relay and the target node ─────────────────────────────

  function handleAccepted(msg = {}) {
    const pending = pendingAccept.get(String(msg.idempotencyKey || ''));
    if (!pending) return false;
    const jobId = String(msg.jobId || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{5,63}$/.test(jobId) || (msg.definitionDigest && msg.definitionDigest !== pending.digest)) {
      pending.reject(new ComputeRequestError('relay_protocol', 'The relay answered with an invalid job.'));
    } else {
      pending.resolve(jobId);
    }
    timers.clearTimeout(pending.timer);
    pendingAccept.delete(String(msg.idempotencyKey));
    return true;
  }

  function handleError(msg = {}) {
    const pending = msg.idempotencyKey ? pendingAccept.get(String(msg.idempotencyKey)) : null;
    if (pending) {
      timers.clearTimeout(pending.timer);
      pendingAccept.delete(String(msg.idempotencyKey));
      pending.reject(new ComputeRequestError(String(msg.errorCode || msg.code || 'job_refused'), String(msg.error || 'The job was refused.')));
      return true;
    }
    const job = msg.jobId ? getJob(String(msg.jobId)) : null;
    const from = String(msg.sourceNodeId || '').trim();
    // A frame without a node sender comes from the relay itself.
    if (job && !TERMINAL_STATES.has(job.status) && (from === job.target_node_id || !from)) {
      advance(job.job_id, 'failed', { error_code: String(msg.errorCode || 'job_refused').slice(0, 64), error_message: String(msg.error || '').slice(0, 2000) });
      return true;
    }
    return false;
  }

  function handleInputAck(msg = {}) {
    const job = fromTarget(msg);
    if (!job) return false;
    const state = uploads.get(job.job_id);
    const chunk = `${Number(msg.file)}:${Number(msg.seq)}`;
    if (state?.unacked?.has(chunk)) {
      state.confirmedBytes += state.unacked.get(chunk);
      state.unacked.delete(chunk);
    }
    return sender.ack(`${job.job_id}:${Number(msg.file)}`, msg.seq);
  }

  function handleProgress(msg = {}) {
    const job = fromTarget(msg);
    if (!job) return false;
    const fields = {};
    if (msg.errorCode) { fields.error_code = String(msg.errorCode).slice(0, 64); fields.error_message = String(msg.error || '').slice(0, 2000); }
    if (msg.progress && typeof msg.progress === 'object') fields.progress = msg.progress;
    if (typeof msg.logTail === 'string') fields.log_tail = msg.logTail.slice(-8000);
    const state = String(msg.state || '');
    if (!TRANSITIONS[state]) return false;
    advance(job.job_id, state, fields);
    if (TERMINAL_STATES.has(state) && state !== 'completed') {
      for (const [index] of job.definition.inputs.entries()) sender.cancel(`${job.job_id}:${index}`);
    }
    return true;
  }

  function handleComplete(msg = {}) {
    const job = fromTarget(msg);
    if (!job) return false;
    const manifest = Array.isArray(msg.manifest) ? msg.manifest.filter(entry => entry && ARTIFACT_NAME_RX.test(String(entry.name || ''))
      && Number.isSafeInteger(entry.bytes) && /^[0-9a-f]{128}$/.test(String(entry.sha512 || ''))) : [];
    advance(job.job_id, 'completed', {
      artifact_manifest: manifest.map((entry, index) => ({ index, name: entry.name, bytes: entry.bytes, sha512: entry.sha512, mime: entry.mime || null })),
      gpu_seconds: Number(msg.gpuSeconds) || 0,
      retain_until: Number(msg.retainUntil) || null,
      finished_at: now(),
    });
    return true;
  }

  // ── fetch ─────────────────────────────────────────────────────────────────

  function handleArtifactFrame(type, msg = {}) {
    const transfer = fetches.get(String(msg.requestId || '').trim());
    if (!transfer) return false;
    if (String(msg.jobId || '') !== transfer.jobId) return false;
    const from = String(msg.sourceNodeId || '').trim();
    // #8623: the relay refuses a fetch itself (no sender), e.g. after
    // retain_until; only a refusal may come from it, never data.
    const relayRefusal = type === 'job:artifact:error' && !from;
    if (from !== transfer.targetNodeId && !relayRefusal) return false;
    transfer.touch();
    if (type === 'job:artifact:error') {
      transfer.fail(new ComputeRequestError(String(msg.errorCode || 'transfer_failed'), String(msg.error || 'The computer refused the transfer.')));
      return true;
    }
    if (type === 'job:artifact:complete') {
      if (Number(msg.chunks) !== transfer.sink.nextSeq) {
        transfer.fail(new ComputeRequestError('partial_transfer', 'Some of the file did not arrive.'));
        return true;
      }
      try {
        const result = transfer.sink.finish();
        renameSync(transfer.partial, transfer.final);
        transfer.done(result);
      } catch (error) {
        transfer.fail(new ComputeRequestError(error.code || 'transfer_failed', error.message));
      }
      return true;
    }
    try {
      const outcome = transfer.sink.write(Number(msg.seq), Buffer.from(String(msg.data || ''), 'base64'));
      send(null, { type: 'job:artifact:ack', jobId: transfer.jobId, requestId: transfer.requestId, seq: Number(msg.seq),
        targetNodeId: transfer.targetNodeId });
      return outcome === 'written' || outcome === 'duplicate';
    } catch (error) {
      transfer.fail(new ComputeRequestError(error.code || 'transfer_failed', error.message));
      return true;
    }
  }

  function fetchOne(job, entry, dir) {
    return new Promise((resolveFetch, rejectFetch) => {
      const requestId = `fetch-${randomBytes(8).toString('hex')}`;
      const final = join(dir, entry.name);
      const partial = `${final}.partial-${requestId}`;
      rmSync(final, { force: true });
      const sink = createOrderedFileSink({ path: partial, expectedBytes: entry.bytes, expectedSha512: entry.sha512 });
      const transfer = {
        requestId, jobId: job.job_id, targetNodeId: job.target_node_id, sink, partial, final, timer: null, settled: false,
        touch() {
          timers.clearTimeout(this.timer);
          this.timer = timers.setTimeout(() => this.fail(new ComputeRequestError('partial_transfer', 'The computer stopped sending the file.')), fetchIdleTimeoutMs);
          this.timer.unref?.();
        },
        done(result) {
          if (this.settled) return;
          this.settled = true;
          timers.clearTimeout(this.timer);
          fetches.delete(requestId);
          resolveFetch({ index: entry.index, name: entry.name, path: final, bytes: result.bytes, sha512: result.sha512 });
        },
        fail(error) {
          if (this.settled) return;
          this.settled = true;
          timers.clearTimeout(this.timer);
          fetches.delete(requestId);
          sink.abort();
          rmSync(partial, { force: true });
          send(null, { type: 'job:artifact:cancel', jobId: job.job_id, requestId, targetNodeId: job.target_node_id });
          rejectFetch(error);
        },
      };
      fetches.set(requestId, transfer);
      transfer.touch();
      if (!send(null, { type: 'job:artifact:request', jobId: job.job_id, index: entry.index, requestId, targetNodeId: job.target_node_id })) {
        transfer.fail(new ComputeRequestError('relay_unavailable', 'Orbit is not connected to the relay.'));
      }
    });
  }

  async function fetch(jobId) {
    const job = getJob(jobId);
    if (!job) throw new ComputeRequestError('unknown_job', 'This computer did not submit that job.');
    if (job.status !== 'completed') throw new ComputeRequestError('job_not_completed', `The job is ${job.status}.`);
    const manifest = Array.isArray(job.artifact_manifest) ? job.artifact_manifest : [];
    if (!manifest.length) throw new ComputeRequestError('no_artifacts', 'The job reported no results.');
    const dir = join(fetchRoot, job.job_id);
    mkdirSync(dir, { recursive: true });
    const files = [];
    for (const entry of manifest) {
      if (!ARTIFACT_NAME_RX.test(entry.name)) throw new ComputeRequestError('unsafe_artifact', `Refusing result name ${entry.name}.`);
      files.push(await fetchOne(job, entry, dir));
    }
    store.update(job.job_id, 'requester', { fetched: files });
    return { jobId: job.job_id, files };
  }

  function cancel(jobId) {
    const job = getJob(jobId);
    if (!job) throw new ComputeRequestError('unknown_job', 'This computer did not submit that job.');
    if (TERMINAL_STATES.has(job.status)) return { jobId, status: job.status, sent: false };
    const sent = send(null, { type: 'job:cancel', jobId, targetNodeId: job.target_node_id });
    return { jobId, status: job.status, sent };
  }

  function status(jobId) {
    const job = getJob(jobId);
    if (!job) return null;
    return {
      jobId: job.job_id,
      node: job.target_node_id,
      template: `${job.definition.template}@${job.definition.templateVersion}`,
      state: job.status,
      error: job.error_code ? { code: job.error_code, message: job.error_message } : null,
      definitionDigest: job.definition_digest,
      upload: uploads.get(job.job_id) || null,
      progress: job.progress || null,
      logTail: job.log_tail || null,
      results: job.artifact_manifest || null,
      fetched: job.fetched || null,
      gpuSeconds: job.gpu_seconds,
      retainUntil: job.retain_until ? new Date(job.retain_until).toISOString() : null,
      submittedAt: new Date(job.submitted_at).toISOString(),
    };
  }

  return {
    submit,
    fetch,
    cancel,
    status,
    list: () => store.list({ role: 'requester', limit: 50 }).map(job => status(job.job_id)),
    handleAccepted,
    handleError,
    handleInputAck,
    handleProgress,
    handleComplete,
    handleArtifactFrame,
    getJob,
    fetchRoot,
  };
}
