/**
 * Shared compute runtime (prompt #8622): wires the node manager, the requester,
 * the job artifact source and compute discovery to the relay connection.
 *
 * relay-client.js hands every job:* and compute:* frame (and its own
 * connect/disconnect) to dispatch(); nothing here reads or writes the account
 * node roster except to ask whether a node id belongs to this account.
 *
 * #8623: sharing with other accounts. Computers shared with this account come
 * only through compute:nodes into the discovery store. Whether this computer
 * accepts other people's jobs is the owner's sharing choice AND the isolation
 * proof (sharing.js); the share behind each job is checked against the owner's
 * own share list from sivants-api, never a cached answer from the relay.
 *
 * #8624: macOS and Linux launchers (launcher/platform.js), whose proof also
 * needs this computer's hostile-suite record; the owner's "Pause while I'm
 * using this PC" switch; the owner's Shared compute panel (ownerPanel) and
 * the in-app requester (submit, cancel, fetch).
 */
import { join } from 'node:path';
import { orbitDir } from '../paths.js';
import { createComputeNode } from './job-node.js';
import { createComputeRequester } from './job-requester.js';
import { createJobArtifactSource } from './job-artifact-source.js';
import { buildComputeAdvertisement, computeTemplateKeys, createComputeDiscoveryStore, gpuSlotsFromRecord } from './compute-discovery.js';
import { openComputeJobStore } from './job-store.js';
import { currentProjectProbe, readWorkerCapabilities, runCapabilityProbe } from './capability-probe.js';
import { createSharingState, isolationProven } from './sharing.js';
import { readSuiteProof, suiteProves } from './isolation-suite-proof.js';
import { historyEntries, normalizeServerJob, shareUsage } from './owner-panel.js';
import { LAUNCHER_PLATFORMS, probeDeviceTypes } from './launcher/platform.js';
import { requesterStateSentence, WORDING } from './sharing-wording.js';
import { askOwner, shareOnDialog } from './grant-actions.js';
import { windowsRenderTools } from './render-tools.js';
import { findBrowserExecutable } from './browser-worker.js';

export const PROBE_INTERVAL_MS = 10 * 60 * 1000;
/** How long the owner's share list is reused for display; job checks always fetch fresh. */
export const OWNER_GRANTS_CACHE_MS = 30_000;
const CONNECT_SETTLE_MS = 3_000;

let current = null;
export function setComputeRuntime(runtime) { current = runtime || null; }
export function getComputeRuntime() { return current; }

// #8623 — the grant actions (sivants-api shares) for MCP and the Settings page.
let currentGrantActions = null;
export function setComputeGrantActions(actions) { currentGrantActions = actions || null; }
export function getComputeGrantActions() { return currentGrantActions; }

export const COMPUTE_FRAME_TYPES = Object.freeze([
  'compute:nodes',
  'job:submit', 'job:accepted', 'job:error', 'job:progress', 'job:complete',
  'job:input:chunk', 'job:input:ack',
  'job:start:grant', 'job:start:denied',
  'job:lease:renewed', 'job:lease:refused',
  'job:cancel',
  'job:artifact:request', 'job:artifact:ack', 'job:artifact:cancel',
  'job:artifact:chunk', 'job:artifact:complete', 'job:artifact:error',
]);

// A version alone is insufficient. Older 1.1.4 installs lack the Unreal policy.
const renderVersion = '1.1.4';
function renderStatus(status, record) {
  const matches = status?.available && status.configDigest && status.configDigest === record?.configDigest
    && status.version === record.launcherVersion;
  const blender = status?.templates?.includes('blender.render_frame@1');
  const unreal = status?.templates?.includes('unreal.render_frame@1');
  return {
    version: status?.version || null,
    blender: !blender ? null : !matches ? 'untested' : record.advertised?.length ? 'passed' : 'failed',
    unreal: !unreal ? null : !matches ? 'untested' : record.unrealFrame ? 'passed' : 'failed',
  };
}

export function createComputeRuntime({
  sendRelay,
  senderIdentity = () => ({}),
  localNodeId,
  roster = () => [],
  launcher,
  verifyToken,
  approve,
  store = null,
  storePath,
  artifactsRoot = join(orbitDir, 'compute', 'artifacts'),
  fetchRoot = join(orbitDir, 'compute', 'fetched'),
  readCapabilities = () => readWorkerCapabilities(),
  probe = options => runCapabilityProbe(options),
  discoverRenderTools = windowsRenderTools,
  installRender = async engines => (await import('../../scripts/compute-launcher.mjs')).installRenderWorker(engines),
  probeGpuIndices = [0],
  probeEnabled = LAUNCHER_PLATFORMS.includes(process.platform),
  probeDevices = probeDeviceTypes(process.platform),
  readSuite = () => readSuiteProof(),
  timers = { setInterval, clearInterval, setTimeout, clearTimeout },
  now = () => Date.now(),
  log = () => {},
  nodeOptions = {},
  sharingState = null,
  sharingPath,
  platform = process.platform,
  grantsClient = null,
  notifyStanding = () => {},
  // #8636: "Always allow <name>" in the approval dialog. Defaults to the
  // registered grant actions (server-wiring.js); none registered means no-op.
  alwaysAllow = async (grantId) => {
    const actions = getComputeGrantActions();
    if (!actions?.enableStandingFromApproval) throw new Error('share actions are not available');
    return actions.enableStandingFromApproval(grantId);
  },
  confirmSharingOn = dialog => askOwner(dialog),
  detectBrowser = () => findBrowserExecutable(platform),
} = {}) {
  const jobs = store || openComputeJobStore({ ...(storePath ? { path: storePath } : {}), now });
  const lower = value => String(value || '').trim().toLowerCase();
  const rosterIds = () => new Set((roster() || []).map(node => lower(node?.nodeId || node?.node_id)).filter(Boolean));
  const isOwnNode = id => Boolean(id) && (lower(id) === lower(localNodeId()) || rosterIds().has(lower(id)));
  const labelOf = id => {
    const match = (roster() || []).find(node => lower(node?.nodeId || node?.node_id) === lower(id));
    return match?.nodeLabel || match?.node_label || id;
  };

  function send(targetNodeId, frame) {
    const target = targetNodeId ? String(targetNodeId) : null;
    return sendRelay({
      ...frame,
      ...senderIdentity(),
      ...(target ? { target, targetNode: target, ...(frame.targetNodeId ? {} : { targetNodeId: target }) } : {}),
    });
  }

  let capabilityRecord = readCapabilities();
  // Do not carry a successful Unreal render across restarts. Windows may
  // have changed GPU drivers or replaced the engine at the same path.
  if (capabilityRecord?.unrealFrame) capabilityRecord = { ...capabilityRecord, unrealFrame: false };
  let launcherAvailable = false;
  let launcherStatus = null;

  const shareChoice = sharingState || createSharingState(sharingPath !== undefined ? { path: sharingPath, now } : { now });
  const proof = () => isolationProven({ platform, launcherAvailable, record: capabilityRecord, suite: readSuite(),
    launcher: launcherStatus });
  const acceptsOthers = () => shareChoice.wanted() && proof().ok;
  function templateProven(templateKey, installed = launcherStatus) {
    const suite = readSuite();
    return Boolean(installed?.available && installed.templates?.includes(templateKey) && installed.configDigest
      && suite?.configDigest === installed.configDigest && suiteProves(suite, { platform, launcher: installed }).ok);
  }
  let settingUp = false;
  let probeInFlight = null;
  let probeAbort = null;
  /** A job is ready to start. True while the test jobs still hold the launcher; they are told to stop. */
  const yieldToJobs = () => {
    if (!probeInFlight) return false;
    probeAbort?.abort();
    return true;
  };
  const paused = () => typeof shareChoice.paused === 'function' && shareChoice.paused();
  const trustOwnProjects = () => typeof shareChoice.trustsOwnProjects === 'function' && shareChoice.trustsOwnProjects();
  const browserAvailable = () => Boolean(detectBrowser());
  const browserWorkerEnabled = () => Boolean(typeof shareChoice.browserWorkerEnabled === 'function' && shareChoice.browserWorkerEnabled() && browserAvailable());
  const trustOwnBrowserTests = () => typeof shareChoice.trustsOwnBrowserTests === 'function' && shareChoice.trustsOwnBrowserTests();

  // The owner's own share list, for the job checks on this computer.
  let ownerGrants = { at: 0, grants: [] };
  async function lookupGrant(grantId, { fresh = false } = {}) {
    if (!grantsClient) return null;
    if (fresh || now() - ownerGrants.at > OWNER_GRANTS_CACHE_MS) {
      const listed = await grantsClient.listGrants('owner');
      ownerGrants = { at: now(), grants: Array.isArray(listed?.grants) ? listed.grants : [] };
    }
    return ownerGrants.grants.find(grant => grant.grantId === grantId) || null;
  }

  const node = createComputeNode({
    store: jobs, launcher, send, localNodeId, verifyToken, approve, isOwnNode, requesterLabel: labelOf,
    sharing: { acceptsOthers, templateProven }, paused: () => settingUp || paused(), holdStarts: yieldToJobs, trustOwnProjects, browserWorkerEnabled, trustOwnBrowserTests,
    lookupGrant, notifyStanding, alwaysAllow,
    gpuSlots: () => gpuSlotsFromRecord(capabilityRecord, { browserWorker: browserWorkerEnabled() }), artifactsRoot, now, timers, log, ...nodeOptions,
  });
  const requester = createComputeRequester({ store: jobs, send, localNodeId, fetchRoot, now, log });
  const artifacts = createJobArtifactSource({ getJob: id => jobs.get(id, 'node'), localNodeId, send, log, now });
  const discovery = createComputeDiscoveryStore({ isOwnNode, now });

  async function refreshLauncher() {
    try {
      launcherStatus = await launcher.status();
      launcherAvailable = launcherStatus?.available === true;
      if (capabilityRecord?.unrealFrame && (!launcherStatus?.templates?.includes('unreal.render_frame@1') ||
          !launcherStatus.configDigest || capabilityRecord.configDigest !== launcherStatus.configDigest ||
          capabilityRecord.launcherVersion !== launcherStatus.version)) {
        capabilityRecord = { ...capabilityRecord, unrealFrame: false };
      }
      if (capabilityRecord?.nodeJobs && !currentProjectProbe(capabilityRecord, launcherStatus, platform)) {
        capabilityRecord = { ...capabilityRecord, nodeJobs: false };
      }
    } catch {
      launcherStatus = null;
      launcherAvailable = false;
    }
    return launcherAvailable;
  }

  function advertise() {
    return send(null, buildComputeAdvertisement(capabilityRecord, {
      available: launcherAvailable,
      busy: settingUp || node.busy() || paused(),
      shareCompute: acceptsOthers(),
      sharedBakeProven: templateProven('blender.bake@1'),
      sharedContactSheetProven: templateProven('blender.contact_sheet@1'),
      sharedSceneCheckProven: templateProven('blender.scene_check@1'),
      sharedModelProven: templateProven('blender.export_model@1'),
      sharedAnimationProven: templateProven('blender.render_animation@1'),
      browserWorker: browserWorkerEnabled(),
    }));
  }

  /** Whenever the proof or the choice lapses, nobody else's job stays on this computer. */
  async function enforceSharing() {
    if (acceptsOthers()) return [];
    const reason = shareChoice.wanted() ? 'isolation_unavailable' : 'sharing_stopped';
    return node.stopOthers(reason);
  }

  // The launcher runs one job at a time, so the test jobs and real jobs take
  // turns, and real jobs go first: the test starts only on an idle computer,
  // and a job that becomes ready during it stops the test (see yieldToJobs).
  function probeAndAdvertise(forceRender = false) {
    if (!probeInFlight) {
      probeAbort = new AbortController();
      probeInFlight = refreshCapabilities(forceRender, probeAbort.signal).finally(() => { probeInFlight = null; probeAbort = null; node.schedule(); });
    }
    return probeInFlight;
  }

  async function refreshCapabilities(forceRender, signal) {
    let tested = false;
    if (await refreshLauncher() && probeEnabled && !node.occupied()) {
      try {
        capabilityRecord = await probe({ launcher, previous: forceRender ? null : capabilityRecord, gpuIndices: probeGpuIndices, deviceTypes: probeDevices, signal });
        tested = true;
      } catch (error) {
        // A test that could not start (code `busy`) is not a failed test: the last result stays.
        log(error?.code === 'busy' ? `[compute] capability probe skipped: ${error.message}`
          : `[compute] capability probe failed: ${error?.message || error}`);
      }
    }
    await enforceSharing();
    advertise();
    return tested;
  }

  let probeTimer = null;
  let connectTimer = null;

  async function dispatch(type, msg = {}) {
    switch (type) {
      case 'relay:connected':
        timers.clearTimeout(connectTimer);
        connectTimer = timers.setTimeout(() => {
          node.onConnected();
          void refreshLauncher().then(advertise);
        }, CONNECT_SETTLE_MS);
        connectTimer.unref?.();
        return true;
      case 'relay:disconnected':
        timers.clearTimeout(connectTimer);
        node.onDisconnected();
        return true;
      case 'compute:nodes': return discovery.handleNodes(msg);
      case 'job:submit': return node.handleSubmit(msg);
      case 'job:accepted': return requester.handleAccepted(msg);
      case 'job:error': return requester.handleError(msg);
      case 'job:progress': return requester.handleProgress(msg);
      case 'job:complete': return requester.handleComplete(msg);
      case 'job:input:chunk': return node.handleInputChunk(msg);
      case 'job:input:ack': return requester.handleInputAck(msg);
      case 'job:start:grant': return node.handleStartGrant(msg);
      case 'job:start:denied': return node.handleStartDenied(msg);
      case 'job:lease:renewed': return node.handleLeaseRenewed(msg);
      case 'job:lease:refused': return node.handleLeaseRefused(msg);
      case 'job:cancel': return node.handleCancel(msg);
      case 'job:artifact:request': return artifacts.handleRequest(msg);
      case 'job:artifact:ack': return artifacts.handleAck(msg);
      case 'job:artifact:cancel': return artifacts.handleCancel(msg);
      case 'job:artifact:chunk':
      case 'job:artifact:complete':
      case 'job:artifact:error':
        return requester.handleArtifactFrame(type, msg);
      default:
        return false;
    }
  }

  function localEntry() {
    const bw = browserWorkerEnabled();
    const slots = gpuSlotsFromRecord(capabilityRecord, { browserWorker: bw });
    if ((!launcherAvailable && !bw) || !slots.length) return null;
    const ad = buildComputeAdvertisement(capabilityRecord, { available: launcherAvailable, busy: node.busy(), browserWorker: bw }).compute;
    if (!ad.templates.length) return null;
    return { nodeId: localNodeId(), label: 'This computer', online: true, busy: ad.busy, templates: ad.templates,
      devices: ad.devices, relation: 'own', local: true };
  }

  const sharing = {
    status() {
      const p = proof();
      const nodeWorkerInstalled = Boolean(launcherStatus?.templates?.includes('node.project@1'));
      const nodeJobs = Boolean(launcherAvailable && capabilityRecord?.nodeJobs && nodeWorkerInstalled);
      return { on: acceptsOthers(), wanted: shareChoice.wanted(), isolation: p.ok, reason: p.reason,
        nodeJobs,
        nodeWorkerInstalled,
        ...(platform === 'win32' ? { renderWorker: renderStatus(launcherStatus, capabilityRecord) } : {}),
        // Why an installed worker is not ready: the launcher's own reason, else the last test job's failure.
        nodeJobsCause: nodeJobs || !nodeWorkerInstalled ? null
          : (!launcherAvailable && launcherStatus?.unavailableReason) || capabilityRecord?.nodeJobsCause || null,
        nodeSetupAvailable: ['win32', 'darwin'].includes(platform),
        trustOwnProjects: trustOwnProjects(),
        browserAvailable: browserAvailable(),
        browserWorker: browserWorkerEnabled(),
        trustOwnBrowserTests: trustOwnBrowserTests(),
        changedAt: shareChoice.snapshot().changedAt };
    },
    /** Turn sharing on: only after the owner says yes in the native dialog. */
    async requestOn() {
      const p = proof();
      if (!p.ok) return { on: false, wanted: shareChoice.wanted(), isolation: false, reason: p.reason };
      if (shareChoice.wanted()) return sharing.status();
      if (!(await confirmSharingOn(shareOnDialog()))) return { ...sharing.status(), declined: true };
      shareChoice.set(true);
      advertise();
      return sharing.status();
    },
    /**
     * Stop sharing this computer. Jobs other people are running here will stop
     * now. Your own jobs keep running (on this computer and elsewhere).
     */
    async stop() {
      shareChoice.set(false);
      const stopped = await node.stopOthers('sharing_stopped');
      advertise();
      return { ...sharing.status(), stopped, message: WORDING.stopSharing };
    },
  };

  /** Node project jobs from your own computers: start without asking, or ask once per project. */
  const ownProjects = {
    set(on) {
      if (typeof shareChoice.setTrustOwnProjects === 'function') shareChoice.setTrustOwnProjects(on === true);
      return { trustOwnProjects: trustOwnProjects() };
    },
  };

  /** Own-computers-only headless browser test worker switches. */
  const browserWorker = {
    set(on) {
      if (on === true && !browserAvailable()) {
        throw Object.assign(new Error('No supported Chrome, Edge, or Chromium browser was found on this computer.'), { code: 'browser_unavailable', status: 400 });
      }
      if (typeof shareChoice.setBrowserWorker === 'function') shareChoice.setBrowserWorker(on === true);
      advertise();
      return { browserWorker: browserWorkerEnabled(), browserAvailable: browserAvailable(), trustOwnBrowserTests: trustOwnBrowserTests() };
    },
    setTrustOwn(on) {
      if (typeof shareChoice.setTrustOwnBrowserTests === 'function') shareChoice.setTrustOwnBrowserTests(on === true);
      return { trustOwnBrowserTests: trustOwnBrowserTests() };
    },
  };

  /** #8624 — "Pause while I'm using this PC". */
  const pause = {
    status: () => ({ on: paused(), since: shareChoice.snapshot?.().pausedAt || null }),
    set(on) {
      if (typeof shareChoice.setPaused !== 'function') return pause.status();
      shareChoice.setPaused(on === true);
      if (on === true) node.onPaused(); else node.schedule();
      advertise();
      return pause.status();
    },
  };

  /**
   * The owner's Shared compute panel: jobs here (this computer's records),
   * storage against maxStorageBytes, each person's usage against their limits
   * and the job history (both from sivants-api's job and reservation records).
   */
  async function ownerPanel() {
    const here = node.jobsHere().map(job => ({
      ...job,
      requester: job.mine ? (lower(job.requesterNodeId) === lower(localNodeId()) ? 'You (this computer)' : `You (${labelOf(job.requesterNodeId)})`)
        : (job.requesterLabel || 'Someone you share with'),
    }));
    let serverJobs = null;
    let shares = [];
    let error = null;
    if (grantsClient) {
      try {
        const [listed, grants] = await Promise.all([grantsClient.listJobs(), grantsClient.listGrants('owner')]);
        serverJobs = (Array.isArray(listed?.jobs) ? listed.jobs : []).map(normalizeServerJob)
          .filter(job => !job.targetNodeId || lower(job.targetNodeId) === lower(localNodeId()));
        shares = (Array.isArray(grants?.grants) ? grants.grants : [])
          .filter(share => share.status === 'active' && lower(share.nodeId) === lower(localNodeId()));
      } catch (failure) {
        error = { code: failure?.code || 'unavailable', message: String(failure?.message || failure) };
      }
    } else {
      error = { code: 'not_signed_in', message: 'Sign in to see usage.' };
    }
    return {
      paused: pause.status(),
      sharing: sharing.status(),
      jobsHere: here,
      storage: { usedBytes: node.storageInUse(), maxBytes: node.storageLimit() },
      usage: serverJobs ? shares.map(share => shareUsage(share, serverJobs, { now: now() })) : [],
      history: serverJobs ? historyEntries(serverJobs) : [],
      usageError: error,
    };
  }

  async function exclusiveSetup(action) {
    if (settingUp) throw new Error('Worker setup is already in progress.');
    settingUp = true;
    try {
      advertise();
      return await action();
    } finally {
      settingUp = false;
      advertise();
    }
  }

  async function setupRenderWorker() {
    if (platform !== 'win32') throw new Error('Render worker setup requires Windows.');
    if (node.busy() || probeInFlight) throw new Error('Wait for the current job or test to finish and try again.');
    await refreshLauncher();
    const tools = discoverRenderTools();
    const blender = tools.blender[0];
    const unreal = tools.unreal[0];
    if (!blender && !unreal) throw new Error('Install Blender or Unreal Engine in Program Files, Tools or Epic Games, then try again.');
    const current = renderStatus(launcherStatus, capabilityRecord);
    if (current.version && current.version.localeCompare(renderVersion, 'en', { numeric: true }) > 0)
      throw new Error('This worker is newer than Orbit. Update Orbit before continuing.');
    const update = current.version !== renderVersion || !launcherAvailable ||
      (blender && !current.blender) || (unreal && !current.unreal);
    const names = [blender && 'Blender', unreal && 'Unreal Engine'].filter(Boolean).join(' and ');
    if (update && !await confirmSharingOn({ kind: 'share', message: 'Set up ' + names + ' for rendering?',
      detail: 'Windows will ask for administrator permission on this computer. Orbit will restart the worker and test each engine.',
      buttons: ['Cancel', 'Continue'], defaultId: 0, cancelId: 0 })) return sharing.status();
    await refreshLauncher();
    if (node.busy() || launcherStatus?.activeJob || probeInFlight) throw new Error('Wait for the current job or test to finish and try again.');
    if (update) await installRender({ blender, unreal });
    // Force new PNGs even if a previous Unreal probe passed for this configuration.
    if (!await probeAndAdvertise(true))
      throw new Error(launcherStatus?.unavailableReason || 'The worker could not finish its test. Try again when the worker is ready.');
    const after = sharing.status();
    const result = after.renderWorker;
    const failures = [];
    if (blender && result.blender !== 'passed') failures.push('Blender failed. ' + (capabilityRecord.results?.[0]?.cause || 'Check the Blender installation.'));
    if (unreal && result.unreal !== 'passed') failures.push('Unreal failed. ' + (capabilityRecord.unrealCause || 'Check the Unreal Engine installation.'));
    if (failures.length) throw new Error(failures.join(' '));
    return after;
  }

  return {
    setupRenderWorker: () => exclusiveSetup(setupRenderWorker),
    setupNodeWorker: () => exclusiveSetup(async () => {
      if (!['win32', 'darwin'].includes(platform)) throw new Error('Project workers require Windows or macOS.');
      if (node.busy()) throw new Error('Wait for the current job to finish before setting up the worker.');
      const confirmed = await confirmSharingOn({ kind: 'share', message: 'Set up the isolated Node worker?',
        detail: 'Setup requires administrator permission on this computer. Each project needs your approval before its first run.',
        buttons: ['Cancel', 'Set up worker'], defaultId: 0, cancelId: 0 });
      if (!confirmed) return sharing.status();
      const { installNodeWorker } = await import('../../scripts/compute-launcher.mjs');
      await installNodeWorker();
      if (platform === 'darwin') {
        // launchd returns before the contained startup test finishes (up to the launcher selftest deadline).
        const deadline = now() + 420_000;
        do {
          if (await refreshLauncher()) break;
          if (launcherStatus?.selftest?.passed === false || (launcherStatus?.unavailableReason
            && launcherStatus.unavailableReason !== 'self-test has not run')) throw new Error(launcherStatus.unavailableReason);
          if (now() >= deadline) throw new Error('The Mac worker did not finish its startup test.');
          await new Promise(resolve => timers.setTimeout(resolve, 1000));
        } while (true);
      }
      await probeAndAdvertise();
      const after = sharing.status();
      if (!after.nodeJobs) {
        throw new Error('The Node worker did not pass its isolated test job.' + (after.nodeJobsCause ? ' ' + after.nodeJobsCause : ''));
      }
      return sharing.status();
    }),
    approvedProjects: () => jobs.approvedProjects(localNodeId()),
    forgetProject: id => jobs.forgetProject(id),
    store: jobs,
    node,
    pause,
    ownProjects,
    browserWorker,
    ownerPanel,
    requester,
    artifacts,
    discovery,
    dispatch,
    advertise,
    sharing,
    lookupGrant,
    enforceSharing,
    async start() {
      await node.resume();
      node.start();
      await refreshLauncher();
      await enforceSharing();
      probeTimer = timers.setInterval(() => { if (!settingUp) void probeAndAdvertise(); }, PROBE_INTERVAL_MS);
      probeTimer.unref?.();
      void probeAndAdvertise();
    },
    stop() {
      timers.clearInterval(probeTimer);
      timers.clearTimeout(connectTimer);
      node.stop();
    },
    listNodes() {
      const local = localEntry();
      const remote = discovery.list().filter(entry => !local || lower(entry.nodeId) !== lower(local.nodeId));
      const nodes = [...(local ? [local] : []), ...remote];
      const shared = nodes.filter(entry => entry.relation === 'granted').length;
      return { nodes, sharedWithYou: shared, templates: computeTemplateKeys(), discoveryReceivedAt: discovery.receivedAt(),
        ...(shared ? {} : { sharedNote: WORDING.noSharedComputers }) };
    },
    resolveNode(idOrLabel) {
      const needle = lower(idOrLabel);
      if (!needle || needle === lower(localNodeId()) || needle === 'this computer') return localEntry();
      return discovery.find(idOrLabel);
    },
    status(jobId) {
      const mine = requester.status(jobId);
      if (mine) {
        const message = requesterStateSentence(requester.getJob(jobId));
        return { role: 'requester', ...mine, ...(message ? { message } : {}) };
      }
      const job = jobs.get(jobId, 'node');
      if (!job) return null;
      return { role: 'node', jobId: job.job_id, requester: job.requester_label || labelOf(job.requester_node_id),
        sharedWithSomeoneElse: Boolean(job.grant_id), state: job.status,
        error: job.error_code ? { code: job.error_code, message: job.error_message } : null,
        template: `${job.definition.template}@${job.definition.templateVersion}`,
        retainUntil: job.retain_until ? new Date(job.retain_until).toISOString() : null };
    },
  };
}
