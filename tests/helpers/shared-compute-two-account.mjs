// Prompt #8623 — two-account shared compute harness.
//
// Two (or more) Orbit instances signed into different accounts, each with its
// own compute runtime, job store, grants client, grant actions and MCP tool
// category — the real modules — talking to a simulated sivants-api:
//
//  * REST /compute/* as sivants-api #300 serves it: trusted confirmations
//    (surface header, single use, bound to the exact change), invites with an
//    email-bound token, accept, decline, list by role, PATCH (narrowing direct,
//    expansion only with a confirmation), revoke (ends queued jobs, moves
//    executing ones to cancel_pending, refuses the next lease renewal).
//  * the relay job route: every frame authorized by direction against the job
//    row; cross-account delivery limited to job:* and compute:nodes; grant,
//    template, sharing and reservation checks at submit; a fresh check at
//    start and at every lease renewal; compute:nodes carries 'granted' entries
//    only while the owner's computer shares with an isolation layer.
//
// The simulator never sends nodes:update or node:status for a grant change:
// the account roster is the relay's account-scoped map, untouched by #300.
//
// Staging mode (tests/shared-compute-two-account-8623.test.mjs) replaces this
// simulator with the deployed staging sivants-api for the REST checks.
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import jwt from 'jsonwebtoken';

import { createComputeRuntime } from '../../src/compute/runtime.js';
import { openComputeJobStore, TRANSITIONS } from '../../src/compute/job-store.js';
import { createComputeTokenVerifier } from '../../src/compute/compute-token.js';
import { createComputeGrantsClient } from '../../src/compute/grants-client.js';
import { createGrantActions } from '../../src/compute/grant-actions.js';
import { createSharingState } from '../../src/compute/sharing.js';
import { createComputeToolCategory } from '../../src/mcp-tools/compute.js';

export const isWin = process.platform === 'win32';
export const sha512 = buf => createHash('sha512').update(buf).digest('hex');
export const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function until(predicate, ms = 15_000, label = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await predicate()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

// ── the relay's signing key ──────────────────────────────────────────────────
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const JWK = { ...publicKey.export({ format: 'jwk' }), kid: 'compute-8623', alg: 'RS256', use: 'sig' };
export function signToken(claims, { lifetimeSec = 300 } = {}) {
  const iat = Math.floor(Date.now() / 1000);
  return jwt.sign({ iss: 'https://api.sivants.com', purpose: 'compute-job', grantRevision: null, iat, exp: iat + lifetimeSec, ...claims },
    privateKey, { algorithm: 'RS256', keyid: 'compute-8623' });
}
/** A gateway delegation token as sivants-api issueDelegation signs it (same key and JWKS). */
export function signGatewayToken({ nodeId, accountId = 'acct', method = 'tools/call', tool = 'orbit_status', params = {}, requestId = `req-${randomBytes(4).toString('hex')}` }) {
  const iat = Math.floor(Date.now() / 1000);
  return jwt.sign({ iss: 'https://api.sivants.com', sub: accountId, aud: `urn:orbit:node:${nodeId}`, resource: 'https://api.sivants.com/node-mcp-v2',
    node_id: nodeId, session_id: 'sess-1', jti: requestId, method,
    operation_hash: createHash('sha256').update(JSON.stringify({ method, tool, params })).digest('hex'),
    scope: 'mcp:orbit', human_approved: false, iat, exp: iat + 20 }, privateKey, { algorithm: 'RS256', keyid: 'compute-8623' });
}
export const verifierFor = nodeId => createComputeTokenVerifier({ fetchJwks: async () => ({ keys: [JWK] }), readNodeId: () => nodeId });

// ── in/ seal on this platform (what the launcher's seal op does) ─────────────
function lockDir(dir) {
  if (isWin) execFileSync('icacls', [dir, '/deny', `${process.env.USERNAME}:(OI)(CI)(WD,AD)`], { windowsHide: true, stdio: 'ignore' });
  else execFileSync('chmod', ['-R', 'a-w', dir]);
}
export function unlockDir(dir) {
  if (!existsSync(dir)) return;
  try {
    if (isWin) execFileSync('icacls', [dir, '/remove:d', process.env.USERNAME, '/T', '/C', '/Q'], { windowsHide: true, stdio: 'ignore' });
    else execFileSync('chmod', ['-R', 'u+w', dir]);
  } catch { /* already gone */ }
}

// ── fake launcher with the D1 pipe semantics ─────────────────────────────────
export function fakeLauncher(root, { renderMs = 40, cancelConfirmMs = 150, available = true, outLinkTo = null } = {}) {
  const jobs = new Map();
  const calls = [];
  const launches = [];
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(64 * 1024)]);
  const notFound = () => Object.assign(new Error('unknown job'), { code: 'not_found' });
  // #8624: what each template writes into out/ (the real scripts' output names).
  const outputsFor = (template, params = {}) => {
    if (template === 'blender.render_animation@1') {
      const frames = [];
      for (let frame = params.frame_start; frame <= params.frame_end; frame += params.frame_step) {
        frames.push({ name: 'frame_' + String(frame).padStart(4, '0') + '.png', bytes: png });
      }
      return [...frames, { name: 'manifest.json', bytes: Buffer.from(JSON.stringify({ frames: frames.map(f => f.name), resolution: params.resolution })) }];
    }
    if (template === 'blender.bake@1') {
      if (params.kind === 'cache') return [{ name: 'cache-0.bin', bytes: Buffer.from('cache') },
        { name: 'manifest.json', bytes: Buffer.from(JSON.stringify({ frames: [1, 2], files: [{ entry: 'cache-0.bin', path: 'simulation/cache.bphys' }] })) }];
      return (params.selected_to_active ? params.objects.slice(-1) : params.objects).map((_, i) => ({ name: 'bake-' + i + '.png', bytes: png }));
    }
    if (template === 'blender.contact_sheet@1') return [{ name: 'manifest.json', bytes: Buffer.from('{}') }, { name: 'sheet.png', bytes: png }];
    if (template === 'blender.scene_check@1') return [{ name: 'report.json', bytes: Buffer.from('{}') }];
    if (template === 'blender.export_model@1') return [{ name: 'model.' + (params.format === 'usd' ? 'usdz' : params.format), bytes: Buffer.from('model') }];
    if (template === 'blender.export_glb@1') return [{ name: 'model.glb', bytes: Buffer.concat([Buffer.from('glTF'), randomBytes(2048)]) }];
    if (template === 'blender.turntable@1') {
      if (params.format === 'MP4') return [{ name: 'turntable.mp4', bytes: Buffer.concat([Buffer.alloc(4), Buffer.from('ftyp'), randomBytes(4096)]) }];
      return Array.from({ length: params.frames || 2 }, (_, i) => ({ name: `frame_${String(i + 1).padStart(4, '0')}.png`, bytes: png }));
    }
    return [{ name: 'render.png', bytes: png }];
  };
  const describe = (jobId, rec) => ({ jobId, state: rec.state, closed: rec.closed,
    out: rec.closed && rec.state === 'exited' ? (rec.outputs || [{ name: 'render.png', bytes: png }])
      .map(file => ({ name: file.name, kind: 'file', bytes: file.bytes.length, removed: false })) : [] });
  const api = {
    calls, launches, png, jobs,
    options: { renderMs, available, outLinkTo },
    status: async () => ({ available: api.options.available, installDir: root, layer: 'appcontainer', version: '1.1.0',
      ...(api.options.available ? {} : { unavailableReason: 'self-test has not passed' }) }),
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
    launch: async (request) => {
      const { jobId } = request;
      const rec = jobs.get(jobId);
      launches.push({ ...request, jobDir: rec.jobDir });
      calls.push(['launch', jobId, request.gpuIndex, request.template]);
      rec.state = 'running';
      let params = {};
      try { params = JSON.parse(request.argv.at(-1)); } catch { params = {}; }
      rec.outputs = outputsFor(request.template, params);
      rec.timer = setTimeout(() => {
        const out = join(rec.jobDir, 'out', 'render.png');
        if (api.options.outLinkTo) linkSync(api.options.outLinkTo, out);
        else for (const file of rec.outputs) writeFileSync(join(rec.jobDir, 'out', file.name), file.bytes);
        writeFileSync(join(rec.jobDir, 'logs', 'stdout.log'), `ORBIT_RESULT ${JSON.stringify({ ok: true, devices: ['RTX 5070 Ti'], ...(params.kind === 'cache' ? { cacheFiles: 1 } : {}) })}\n`);
        rec.state = 'exited';
        rec.closed = true;
      }, api.options.renderMs);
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
    launched: jobId => launches.some(entry => entry.jobId === jobId),
  };
  return api;
}

export const CAPS = Object.freeze({
  probedAt: '2026-11-29T00:00:00.000Z', available: true, layer: 'appcontainer',
  results: [{ gpuIndex: 0, deviceType: 'OPTIX', engine: 'CYCLES', passed: true, deviceNames: ['NVIDIA GeForce RTX 5070 Ti'], blenderVersion: '5.1.2' }],
});

// ── simulated sivants-api ────────────────────────────────────────────────────
const TEMPLATES = ['blender.bake@1', 'blender.contact_sheet@1', 'blender.export_glb@1', 'blender.export_model@1', 'blender.render_animation@1', 'blender.render_frame@1', 'blender.scene_check@1', 'blender.turntable@1'];
const TEMPLATE_MAX_RUNTIME = { 'blender.render_animation@1': 3600, 'blender.bake@1': 3600, 'blender.render_frame@1': 1800, 'blender.export_glb@1': 600, 'blender.export_model@1': 600, 'blender.contact_sheet@1': 1800, 'blender.scene_check@1': 300, 'blender.turntable@1': 3600 };
const DEFAULT_TERMS = Object.freeze({ maxActiveJobs: 3, maxRuntimeSec: null, gpuSecondsPerDay: 14400, maxInputBytes: 2 * 1024 ** 3,
  allowedHours: null, expiresAt: null, approvalMode: 'per_job' });
const canonicalDeep = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonicalDeep).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalDeep(value[k])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
};
const EXECUTING = new Set(['starting', 'running', 'packaging']);
const PRE_START = new Set(['submitted', 'uploading', 'awaiting_approval', 'queued']);
const TERMINAL = new Set(['completed', 'cancelled', 'failed', 'denied', 'expired']);

class SimError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

function simTerms(input = {}, base = DEFAULT_TERMS) {
  const merged = { ...DEFAULT_TERMS, ...base };
  for (const [key, value] of Object.entries(input || {})) {
    if (value !== undefined && (key in DEFAULT_TERMS || key === 'templates')) merged[key] = value;
  }
  const templates = Array.isArray(merged.templates) ? [...new Set(merged.templates)].sort() : null;
  if (!templates || !templates.length || templates.some(t => !TEMPLATES.includes(t))) throw new SimError('invalid_terms', 'templates');
  if (!['per_job', 'standing'].includes(merged.approvalMode)) throw new SimError('invalid_terms', 'approvalMode');
  return { templates, maxActiveJobs: merged.maxActiveJobs, maxRuntimeSec: merged.maxRuntimeSec, gpuSecondsPerDay: merged.gpuSecondsPerDay,
    maxInputBytes: merged.maxInputBytes, allowedHours: merged.allowedHours, expiresAt: merged.expiresAt, approvalMode: merged.approvalMode };
}

// Independent of src/compute/grant-actions.js on purpose: the server is the authority.
function simExpanded(before, after) {
  const cap = v => (v === null ? Infinity : v);
  return after.templates.some(t => !before.templates.includes(t)) || after.maxActiveJobs > before.maxActiveJobs
    || cap(after.maxRuntimeSec) > cap(before.maxRuntimeSec) || after.gpuSecondsPerDay > before.gpuSecondsPerDay
    || after.maxInputBytes > before.maxInputBytes || (before.allowedHours && !after.allowedHours)
    || (after.expiresAt === null ? Infinity : Date.parse(after.expiresAt)) > (before.expiresAt === null ? Infinity : Date.parse(before.expiresAt))
    || (after.approvalMode === 'standing' && before.approvalMode !== 'standing');
}

export function createSivantsSim({ leaseSec = 300, retainMs = 24 * 60 * 60 * 1000 } = {}) {
  const accounts = new Map();       // accountId -> {email, nodes: Map<nodeId, label>}
  const runtimes = new Map();       // nodeId -> {accountId, runtime}
  const offline = new Set();        // nodeIds whose relay connection is down
  const ads = new Map();            // nodeId -> sanitized advertisement
  const grants = new Map();         // grantId -> row
  const invites = new Map();        // token -> row
  const confirmations = new Map();  // token -> {accountId, action, digest, used, surface}
  const jobs = new Map();           // jobId -> row
  const transfers = new Map();      // `${jobId}:${requestId}` -> {requester, target}
  const log = [];                   // every delivered frame
  const refusedCrossAccount = [];   // non-compute frames refused across accounts
  const rosterFrames = [];          // nodes:update / node:status the relay sent
  const restCalls = [];
  const behaviour = { holdStart: false };
  const held = [];

  const accountOf = nodeId => runtimes.get(nodeId)?.accountId || [...accounts].find(([, a]) => a.nodes.has(nodeId))?.[0] || null;
  const isOnline = nodeId => runtimes.has(nodeId) && !offline.has(nodeId);

  function addAccount(accountId, email) {
    accounts.set(accountId, { email, nodes: new Map() });
  }
  function addNode(accountId, nodeId, label) {
    accounts.get(accountId).nodes.set(nodeId, label);
    // Joining an account changes that account's roster, and only that one.
    rosterFrames.push({ accountId, type: 'nodes:update', nodes: [...accounts.get(accountId).nodes.keys()] });
  }

  // The single delivery point. Refuses any non-compute frame across accounts.
  function deliver(fromNode, toNode, frame) {
    const fromAccount = fromNode ? accountOf(fromNode) : null;
    const toAccount = accountOf(toNode);
    const cross = fromAccount && toAccount && fromAccount !== toAccount;
    if (cross && !(frame.type.startsWith('job:') || frame.type === 'compute:nodes')) {
      refusedCrossAccount.push({ from: fromNode, to: toNode, type: frame.type });
      return false;
    }
    if (!isOnline(toNode)) return false;
    log.push({ from: fromNode, to: toNode, type: frame.type, cross: Boolean(cross), frame });
    const target = runtimes.get(toNode).runtime;
    setImmediate(() => { void target.dispatch(frame.type, frame); });
    return true;
  }
  const reply = (toNode, frame) => deliver(null, toNode, frame);

  function grantFor(nodeId, granteeAccountId) {
    return [...grants.values()].find(g => g.node_id === nodeId && g.grantee === granteeAccountId && g.status === 'active') || null;
  }
  function publicGrant(g, role) {
    const base = { grantId: g.grant_id, nodeId: g.node_id, nodeLabel: g.node_label, status: g.status, revision: g.revision, terms: { ...g.terms } };
    return role === 'owner'
      ? { ...base, role, granteeAccountId: g.grantee, granteeEmail: accounts.get(g.grantee)?.email || null }
      : { ...base, role, ownerEmail: accounts.get(g.owner)?.email || null };
  }

  function nodesFor(accountId) {
    const out = [];
    for (const [nodeId, label] of accounts.get(accountId)?.nodes || []) {
      const ad = ads.get(nodeId);
      if (!ad || !ad.templates.length) continue;
      out.push({ nodeId, label, online: isOnline(nodeId), busy: ad.busy, templates: ad.templates, devices: ad.devices, relation: 'own' });
    }
    for (const g of grants.values()) {
      if (g.grantee !== accountId || g.status !== 'active') continue;
      const ad = ads.get(g.node_id);
      if (!ad || !ad.shareCompute || !ad.isolation) continue;
      const templates = ad.templates.filter(t => g.terms.templates.includes(t));
      if (!templates.length) continue;
      out.push({ nodeId: g.node_id, label: g.node_label || 'Shared computer', online: isOnline(g.node_id), busy: ad.busy, templates,
        devices: ad.devices, relation: 'granted', grantId: g.grant_id });
    }
    return out;
  }
  function refreshAccount(accountId) {
    if (!accountId) return;
    const nodes = nodesFor(accountId);
    for (const nodeId of accounts.get(accountId)?.nodes.keys() || []) reply(nodeId, { type: 'compute:nodes', nodes });
  }
  function refreshForNode(nodeId) {
    const owner = accountOf(nodeId);
    refreshAccount(owner);
    for (const g of grants.values()) if (g.node_id === nodeId && g.status === 'active') refreshAccount(g.grantee);
  }
  function notifyRequester(job) {
    deliver(job.target, job.requesterNode, { type: 'job:progress', jobId: job.jobId, state: job.status,
      ...(job.errorCode ? { errorCode: job.errorCode } : {}), sourceNodeId: job.target, relay: true });
  }
  function transition(job, to, errorCode = null) {
    if (job.status === to) return true;
    if (!(TRANSITIONS[job.status] || []).includes(to)) return false;
    job.status = to;
    if (errorCode) job.errorCode = errorCode;
    if (TERMINAL.has(to) && job.reservation) {
      job.finishedAt = job.finishedAt || Date.now();
      if (job.reservation.status === 'held') job.reservation.status = to === 'completed' ? 'consumed' : 'released';
    }
    return true;
  }
  /** #8624 — a compute_jobs row as GET /compute/jobs returns it to an owner or a requester. */
  function publicJob(job) {
    return { jobId: job.jobId, grantId: job.grantId, grantRevision: job.grantRevisionAtSubmit, requesterNodeId: job.requesterNode,
      requesterEmail: accounts.get(job.requesterAccount)?.email || null, targetNodeId: job.target, template: job.templateKey,
      definitionDigest: job.digest, status: job.status, errorCode: job.errorCode, submittedAt: new Date(job.submittedAt).toISOString(),
      finishedAt: job.finishedAt ? new Date(job.finishedAt).toISOString() : null, gpuSeconds: job.gpuSeconds,
      reservedGpuSeconds: job.reservation?.status === 'held' ? job.reservation.gpuSeconds : 0, reservationStatus: job.reservation?.status || null,
      inputBytes: job.inputBytes };
  }
  const activeJobsOf = grantId => [...jobs.values()].filter(j => j.grantId === grantId && !TERMINAL.has(j.status)).length;

  function startCheck(job) {
    if (job.status !== 'queued') return { ok: false, reason: 'not_queued', errorCode: 'denied' };
    if (job.grantId) {
      const g = grants.get(job.grantId);
      if (!g || g.status !== 'active') return { ok: false, reason: 'grant_revoked', errorCode: 'denied' };
      if (g.terms.expiresAt && Date.parse(g.terms.expiresAt) <= Date.now()) return { ok: false, reason: 'grant_expired', errorCode: 'expired' };
      if (!g.terms.templates.includes(job.templateKey)) return { ok: false, reason: 'template_not_granted', errorCode: 'denied' };
      if (g.terms.maxRuntimeSec !== null && g.terms.maxRuntimeSec < TEMPLATE_MAX_RUNTIME[job.templateKey]) return { ok: false, reason: 'runtime_narrowed', errorCode: 'denied' };
    }
    return { ok: true };
  }
  const tokenFor = (job, lifetimeSec = leaseSec) => signToken({ aud: job.target, jobId: job.jobId, definition_digest: job.digest,
    grantRevision: job.grantId ? grants.get(job.grantId).revision : null }, { lifetimeSec });

  // ── relay frames from a node ──────────────────────────────────────────────
  function route(fromNode, frame) {
    if (offline.has(fromNode)) return false;
    const fromAccount = accountOf(fromNode);
    const msg = { ...frame, sourceNodeId: fromNode };
    delete msg.target; delete msg.targetNode;
    const job = msg.jobId ? jobs.get(String(msg.jobId)) : null;
    const isTarget = job && fromNode === job.target;
    const isRequester = job && fromNode === job.requesterNode;
    switch (msg.type) {
      case 'compute:advertise': {
        const c = msg.compute || {};
        ads.set(fromNode, { templates: c.templates || [], devices: c.devices || [], busy: c.busy === true, isolation: c.isolation || null,
          shareCompute: c.shareCompute === true });
        refreshForNode(fromNode);
        return true;
      }
      case 'job:submit': {
        const key = msg.idempotencyKey;
        const refuse = (errorCode, error = errorCode) => { reply(fromNode, { type: 'job:error', idempotencyKey: key, errorCode, error }); return true; };
        const targetNode = String(msg.targetNodeId || '');
        const sameAccount = accountOf(targetNode) === fromAccount;
        let grant = null;
        if (!sameAccount) {
          grant = grantFor(targetNode, fromAccount);
          if (!grant) return refuse('target_unavailable');
          if (!isOnline(targetNode)) return refuse('node_offline');
          const ad = ads.get(targetNode);
          if (!ad || !ad.shareCompute || !ad.isolation) return refuse('compute_not_shared');
        }
        const templateKey = `${msg.definition?.template}@${msg.definition?.templateVersion}`;
        const existing = [...jobs.values()].find(j => j.requesterAccount === fromAccount && j.key === key);
        if (existing) {
          if (existing.digest !== msg.definitionDigest) return refuse('idempotency_conflict');
          reply(fromNode, { type: 'job:accepted', jobId: existing.jobId, idempotencyKey: key, definitionDigest: existing.digest, duplicate: true });
          return true;
        }
        if (grant) {
          if (!grant.terms.templates.includes(templateKey)) return refuse('template_not_granted');
          if (activeJobsOf(grant.grant_id) >= grant.terms.maxActiveJobs) return refuse('max_active_jobs');
        }
        const jobId = `job-${randomBytes(6).toString('hex')}`;
        const created = { jobId, key, requesterAccount: fromAccount, requesterNode: fromNode, ownerAccount: accountOf(targetNode),
          target: targetNode, grantId: grant?.grant_id || null, grantRevisionAtSubmit: grant?.revision ?? null, digest: msg.definitionDigest,
          templateKey, status: 'submitted', errorCode: null, manifest: null, retainUntil: null,
          // #8624: the audit columns and the reservation GET /compute/jobs reports.
          submittedAt: Date.now(), finishedAt: null, gpuSeconds: null,
          inputBytes: (msg.definition?.inputs || []).reduce((sum, input) => sum + (Number(input.bytes) || 0), 0),
          reservation: { gpuSeconds: TEMPLATE_MAX_RUNTIME[templateKey] ?? 0, status: 'held' } };
        jobs.set(jobId, created);
        deliver(fromNode, targetNode, { type: 'job:submit', jobId, requesterNodeId: fromNode, definition: msg.definition,
          definitionDigest: msg.definitionDigest, token: signToken({ aud: targetNode, jobId, definition_digest: msg.definitionDigest,
            grantRevision: created.grantRevisionAtSubmit }, { lifetimeSec: 600 }),
          grantId: created.grantId, grantRevision: created.grantRevisionAtSubmit, sourceNodeId: fromNode });
        reply(fromNode, { type: 'job:accepted', jobId, idempotencyKey: key, definitionDigest: msg.definitionDigest, targetNodeId: targetNode });
        return true;
      }
      case 'job:input:chunk':
        if (!job || !isRequester || !['submitted', 'uploading'].includes(job.status)) {
          reply(fromNode, { type: 'job:error', jobId: msg.jobId, errorCode: 'unauthorized_upload', error: 'refused' });
          return true;
        }
        deliver(fromNode, job.target, msg);
        return true;
      case 'job:input:ack':
      case 'job:error':
        if (!job || !isTarget) return true;
        deliver(fromNode, job.requesterNode, msg);
        return true;
      case 'job:progress': {
        if (!job || !isTarget) return true;
        if (TERMINAL.has(job.status) && job.status !== msg.state) return true;
        if (!transition(job, String(msg.state), msg.errorCode)) return true;
        deliver(fromNode, job.requesterNode, msg);
        return true;
      }
      case 'job:complete':
        if (!job || !isTarget) return true;
        if (!transition(job, 'completed')) { if (!(job.status === 'packaging' || job.status === 'running')) return true; job.status = 'completed'; }
        job.manifest = msg.manifest;
        job.retainUntil = Date.now() + retainMs;
        job.gpuSeconds = Number(msg.gpuSeconds) || 0;
        job.finishedAt = Date.now();
        if (job.reservation) job.reservation.status = 'consumed';
        deliver(fromNode, job.requesterNode, { ...msg, retainUntil: job.retainUntil });
        return true;
      case 'job:start:request': {
        if (!job || !isTarget) return true;
        if (behaviour.holdStart) { held.push({ job, requestId: msg.requestId }); return true; }
        return answerStart(job, msg.requestId);
      }
      case 'job:lease:renew': {
        if (!job || !isTarget) return true;
        const g = job.grantId ? grants.get(job.grantId) : null;
        if (job.status === 'cancel_pending' || (job.grantId && (!g || g.status !== 'active'))) {
          reply(fromNode, { type: 'job:lease:refused', jobId: job.jobId, requestId: msg.requestId, errorCode: 'grant_revoked' });
          return true;
        }
        reply(fromNode, { type: 'job:lease:renewed', jobId: job.jobId, requestId: msg.requestId, token: tokenFor(job) });
        return true;
      }
      case 'job:cancel': {
        const ownerSide = job && accountOf(fromNode) === job.ownerAccount;
        if (!job || !(isRequester || ownerSide)) {
          reply(fromNode, { type: 'job:error', jobId: msg.jobId, errorCode: 'unauthorized_cancel', error: 'refused' });
          return true;
        }
        deliver(fromNode, job.target, msg);
        return true;
      }
      case 'job:artifact:request': {
        const ownerSide = job && accountOf(fromNode) === job.ownerAccount;
        const ok = job && (isRequester || ownerSide) && job.status === 'completed' && job.retainUntil > Date.now()
          && Number.isInteger(msg.index) && msg.index >= 0 && msg.index < (job.manifest || []).length;
        if (!ok) {
          reply(fromNode, { type: 'job:artifact:error', jobId: msg.jobId, requestId: msg.requestId, errorCode: 'artifact_unavailable', error: 'refused' });
          return true;
        }
        transfers.set(`${job.jobId}:${msg.requestId}`, { requester: fromNode, target: job.target });
        deliver(fromNode, job.target, msg);
        return true;
      }
      case 'job:artifact:ack':
      case 'job:artifact:cancel': {
        const t = transfers.get(`${msg.jobId}:${msg.requestId}`);
        if (!t || t.requester !== fromNode) return true;
        deliver(fromNode, t.target, msg);
        return true;
      }
      case 'job:artifact:chunk':
      case 'job:artifact:complete':
      case 'job:artifact:error': {
        const t = transfers.get(`${msg.jobId}:${msg.requestId}`);
        if (!t || t.target !== fromNode) return true;
        deliver(fromNode, t.requester, msg);
        return true;
      }
      default: {
        // Any other frame stays inside the sender's account (account-scoped routing, unchanged).
        const to = String(frame.targetNodeId || frame.target || '');
        if (to && accountOf(to) !== fromAccount) { refusedCrossAccount.push({ from: fromNode, to, type: msg.type }); return false; }
        return true;
      }
    }
  }

  function answerStart(job, requestId) {
    const check = startCheck(job);
    if (check.ok) {
      transition(job, 'starting');
      reply(job.target, { type: 'job:start:grant', jobId: job.jobId, requestId, token: tokenFor(job) });
    } else {
      reply(job.target, { type: 'job:start:denied', jobId: job.jobId, requestId, errorCode: check.errorCode, reason: check.reason, error: 'refused' });
    }
    return true;
  }

  // ── REST /compute/* ───────────────────────────────────────────────────────
  function subjectFor(accountId, request) {
    if (request?.action === 'invite') {
      if (!accounts.get(accountId)?.nodes.has(request.nodeId)) throw new SimError('node_not_found', 'not yours', 404);
      return { action: 'invite', nodeId: request.nodeId, email: String(request.email || '').toLowerCase(), terms: simTerms(request.terms || {}) };
    }
    if (request?.action === 'expand') {
      const g = grants.get(request.grantId);
      if (!g || g.owner !== accountId) throw new SimError('grant_not_found', 'not found', 404);
      return { action: 'expand', grantId: g.grant_id, revision: g.revision, terms: simTerms(request.patch || {}, g.terms) };
    }
    throw new SimError('invalid_confirmation', 'action');
  }
  function consume(accountId, subject, token) {
    const entry = typeof token === 'string' ? confirmations.get(token) : null;
    if (!entry || entry.used || entry.accountId !== accountId || entry.action !== subject.action || entry.digest !== canonicalDeep(subject)) {
      throw new SimError('confirmation_required', 'the owner must confirm this in Orbit or on the web', 403);
    }
    entry.used = true;
  }
  function endJobsOfGrant(g) {
    const ended = [];
    for (const job of jobs.values()) {
      if (job.grantId !== g.grant_id || TERMINAL.has(job.status) || job.status === 'cancel_pending') continue;
      let to = null;
      if (job.status === 'awaiting_approval' || job.status === 'queued') to = 'denied';
      else if (job.status === 'submitted' || job.status === 'uploading') to = 'cancelled';
      else if (EXECUTING.has(job.status)) to = 'cancel_pending';
      if (to && transition(job, to, 'grant_revoked')) ended.push(job);
    }
    return ended;
  }

  async function handleRest(accountId, method, path, headers, body) {
    restCalls.push({ accountId, method, path, body });
    const url = new URL(path, 'http://sim');
    const parts = url.pathname.split('/').filter(Boolean); // compute, grants, ...
    if (parts[0] !== 'compute') throw new SimError('not_found', 'no route', 404);
    if (method === 'POST' && parts[1] === 'grants' && parts[2] === 'confirmations') {
      const surface = headers['X-Orbit-Confirmation-Surface'] || headers['x-orbit-confirmation-surface'];
      if (!['orbit-native-dialog', 'web-ui'].includes(surface)) throw new SimError('untrusted_surface', 'untrusted', 403);
      const subject = subjectFor(accountId, body);
      const token = randomBytes(32).toString('base64url');
      confirmations.set(token, { accountId, action: subject.action, digest: canonicalDeep(subject), used: false, surface });
      return { status: 201, data: { confirmationToken: token, action: subject.action, subject } };
    }
    if (method === 'POST' && parts[1] === 'grants' && parts[2] === 'invites' && parts.length === 3) {
      const subject = subjectFor(accountId, { action: 'invite', nodeId: body.nodeId, email: body.email, terms: body.terms });
      consume(accountId, subject, body.confirmationToken);
      const token = randomBytes(32).toString('base64url');
      const invite = { inviteId: randomUUID(), owner: accountId, nodeId: subject.nodeId, email: subject.email, terms: subject.terms, status: 'pending' };
      invites.set(token, invite);
      return { status: 201, data: { invite: { inviteId: invite.inviteId, nodeId: invite.nodeId, email: invite.email, status: 'pending', terms: invite.terms }, inviteToken: token } };
    }
    if (method === 'POST' && parts[1] === 'grants' && parts[2] === 'invites' && (parts[4] === 'accept' || parts[4] === 'decline')) {
      const invite = invites.get(parts[3]);
      if (!invite) throw new SimError('invite_not_found', 'not found', 404);
      if (invite.status !== 'pending') throw new SimError('invite_used', 'used', 409);
      if (accounts.get(accountId)?.email !== invite.email) throw new SimError('email_mismatch', 'different email', 403);
      if (parts[4] === 'decline') { invite.status = 'declined'; return { status: 200, data: { inviteId: invite.inviteId, status: 'declined' } }; }
      invite.status = 'accepted';
      let g = [...grants.values()].find(row => row.node_id === invite.nodeId && row.grantee === accountId);
      if (g && g.status === 'active') throw new SimError('grant_exists', 'exists', 409);
      if (g) Object.assign(g, { terms: { ...invite.terms }, revision: g.revision + 1, status: 'active' });
      else {
        g = { grant_id: randomUUID(), node_id: invite.nodeId, owner: invite.owner, grantee: accountId, terms: { ...invite.terms }, revision: 1,
          status: 'active', node_label: accounts.get(invite.owner).nodes.get(invite.nodeId) };
        grants.set(g.grant_id, g);
      }
      refreshAccount(g.owner); refreshAccount(g.grantee);
      return { status: 200, data: { grant: publicGrant(g, 'grantee') } };
    }
    if (method === 'GET' && parts[1] === 'grants' && parts.length === 2) {
      const role = url.searchParams.get('role');
      if (role === 'owner') {
        return { status: 200, data: {
          grants: [...grants.values()].filter(g => g.owner === accountId).map(g => publicGrant(g, 'owner')),
          invites: [...invites.values()].filter(i => i.owner === accountId && i.status === 'pending')
            .map(i => ({ inviteId: i.inviteId, nodeId: i.nodeId, email: i.email, status: i.status, terms: i.terms })),
        } };
      }
      return { status: 200, data: { grants: [...grants.values()].filter(g => g.grantee === accountId).map(g => publicGrant(g, 'grantee')) } };
    }
    if (method === 'PATCH' && parts[1] === 'grants' && parts[2]) {
      const g = grants.get(parts[2]);
      if (!g || g.owner !== accountId) throw new SimError('grant_not_found', 'not found', 404);
      if (g.status !== 'active') throw new SimError('grant_revoked', 'revoked', 409);
      const after = simTerms(body.terms || {}, g.terms);
      if (canonicalDeep(after) === canonicalDeep(g.terms)) return { status: 200, data: { grant: publicGrant(g, 'owner'), changed: false } };
      if (simExpanded(g.terms, after)) consume(accountId, { action: 'expand', grantId: g.grant_id, revision: g.revision, terms: after }, body.confirmationToken);
      g.terms = after;
      g.revision += 1;
      refreshAccount(g.owner); refreshAccount(g.grantee);
      return { status: 200, data: { grant: publicGrant(g, 'owner'), changed: true } };
    }
    if (method === 'DELETE' && parts[1] === 'grants' && parts[2]) {
      const g = grants.get(parts[2]);
      if (!g || (g.owner !== accountId && g.grantee !== accountId)) throw new SimError('grant_not_found', 'not found', 404);
      if (g.status === 'revoked') return { status: 200, data: { grant: publicGrant(g, g.owner === accountId ? 'owner' : 'grantee'), jobs: [] } };
      g.status = 'revoked';
      g.revision += 1;
      const ended = endJobsOfGrant(g);
      for (const job of ended) notifyRequester(job);
      refreshAccount(g.owner); refreshAccount(g.grantee);
      return { status: 200, data: { grant: publicGrant(g, g.owner === accountId ? 'owner' : 'grantee'), jobs: ended.map(j => ({ jobId: j.jobId, status: j.status })) } };
    }
    if (method === 'GET' && parts[1] === 'jobs' && parts.length === 2) {
      const grantFilter = url.searchParams.get('grant_id');
      const visible = [...jobs.values()].filter(job => (job.ownerAccount === accountId || job.requesterAccount === accountId)
        && (!grantFilter || job.grantId === grantFilter));
      return { status: 200, data: { jobs: visible.map(publicJob) } };
    }
    throw new SimError('not_found', 'no route', 404);
  }

  /** A fetch implementation bound to one signed-in account. */
  function fetchFor(accountId) {
    return async (url, init = {}) => {
      const path = String(url).replace(/^https?:\/\/[^/]+/, '');
      const body = init.body ? JSON.parse(init.body) : {};
      let status = 200;
      let data;
      try {
        ({ status, data } = await handleRest(accountId, init.method || 'GET', path, init.headers || {}, body));
      } catch (error) {
        if (!(error instanceof SimError)) throw error;
        status = error.status;
        data = { error: error.code, message: error.message };
      }
      return { ok: status >= 200 && status < 300, status, json: async () => data };
    };
  }

  return {
    accounts, runtimes, offline, ads, grants, invites, confirmations, jobs, log, refusedCrossAccount, rosterFrames, restCalls, behaviour, held,
    addAccount, addNode, route, deliver, answerStart, refreshAccount, fetchFor, accountOf, startCheck,
    setOnline(nodeId, online) {
      if (online) {
        offline.delete(nodeId);
        const runtime = runtimes.get(nodeId)?.runtime;
        if (runtime) { runtime.node.onConnected(); runtime.advertise(); }
      } else {
        offline.add(nodeId);
        runtimes.get(nodeId)?.runtime.node.onDisconnected();
        refreshForNode(nodeId);
      }
    },
  };
}

// ── one Orbit instance (one computer signed into one account) ───────────────
export function createOrbitInstance(sim, { root, accountId, nodeId, label = nodeId, launcher = null, approve = null, present = null,
  platform = 'win32', capabilities = CAPS, nodeLimits = {}, sharing = false, now = () => Date.now(), store = null,
  readSuite = () => null, runtimeOptions = {} }) {
  const approvals = [];
  const notices = [];
  const dialogs = [];
  const grantsClient = createComputeGrantsClient({ fetchImpl: sim.fetchFor(accountId), accountToken: () => `jwt-${accountId}`, baseUrl: () => 'https://sim.test' });
  const sharingState = createSharingState({ path: null });
  const ownerPresent = async (dialog) => { dialogs.push(dialog); return present ? present(dialog) : false; };
  const runtime = createComputeRuntime({
    sendRelay: frame => sim.route(nodeId, frame),
    senderIdentity: () => ({ sourceNodeId: nodeId }),
    localNodeId: () => nodeId,
    roster: () => [...sim.accounts.get(accountId).nodes].map(([id, name]) => ({ node_id: id, node_label: name })),
    launcher: launcher || fakeLauncher(join(root, 'no-launcher'), { available: false }),
    verifyToken: verifierFor(nodeId),
    approve: async (summary) => {
      approvals.push(summary);
      return approve ? approve(summary) : { allowed: true, approvedDigest: summary.definitionDigest };
    },
    store: store || openComputeJobStore({ path: ':memory:', now }),
    artifactsRoot: join(root, 'artifacts'),
    fetchRoot: join(root, 'fetched'),
    readCapabilities: () => capabilities,
    probeEnabled: false,
    platform,
    readSuite, // #8624: this computer's hostile-suite record (macOS/Linux proof); none unless a test supplies one
    sharingState,
    grantsClient,
    notifyStanding: summary => notices.push(summary),
    // #8636: this instance's own share actions (created below), not the process-wide ones.
    alwaysAllow: grantId => actions.enableStandingFromApproval(grantId),
    confirmSharingOn: ownerPresent,
    now,
    nodeOptions: { limits: { leaseRenewMs: 60_000, leaseCheckMs: 25, tickMs: 60_000, ...nodeLimits } },
    ...runtimeOptions,
  });
  const actions = createGrantActions({ client: grantsClient, present: ownerPresent, localNodeId: () => nodeId,
    onChange: () => { void runtime.enforceSharing(); } });
  const tools = createComputeToolCategory({ runtime: () => runtime, grantActions: () => actions });
  sim.runtimes.set(nodeId, { accountId, runtime });
  if (!sim.accounts.get(accountId).nodes.has(nodeId)) sim.addNode(accountId, nodeId, label);
  if (sharing) sharingState.set(true);
  return {
    accountId, nodeId, runtime, actions, tools, grantsClient, sharingState, approvals, notices, dialogs, launcher: runtime.node && launcher,
    async start() {
      await runtime.start();
      runtime.node.onConnected();
      runtime.advertise();
    },
    async tool(name, args = {}) {
      const out = await tools.execute(name, args);
      return { ...JSON.parse(out.content[0].text), isError: out.isError === true };
    },
  };
}

/** A scene and texture the requester uploads (bytes only; never opened here). */
export function makeProject(root) {
  const dir = join(root, 'project');
  mkdirSync(join(dir, 'tex'), { recursive: true });
  const scene = join(dir, 'shot.blend');
  writeFileSync(scene, Buffer.concat([Buffer.from('BLENDER-v405'), randomBytes(4096)]));
  const texture = join(dir, 'tex', 'wood.png');
  writeFileSync(texture, Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(2048)]));
  return { scene, texture };
}

export const PARAMS = Object.freeze({ frame: 1, engine: 'CYCLES', samples: 64, resolution: [1920, 1080], format: 'PNG', device: 'OPTIX' });

export function tempRoot(prefix = 'orbit-8623-') {
  return mkdtempSync(join(tmpdir(), prefix));
}
