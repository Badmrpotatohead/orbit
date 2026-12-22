/**
 * Worker capability probe (prompt #8621).
 *
 * Finding Blender in the owner's session proves nothing about the worker, so a
 * device/engine combination counts only after a 64x64, 4-sample Cycles render
 * succeeds through the full isolated launch path (launcher -> worker account ->
 * Job Object -> bundled template) on that GPU. Results are stored locally; no
 * relay advertisement exists yet.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import * as nodeProject from '../jobs/templates/node-project.js';
import * as unreal from '../jobs/templates/unreal-render-frame.js';
import * as renderFrame from '../jobs/templates/blender-render-frame.js';
import { runIsolatedJob } from './run-job.js';
import { unfreezeArtifactsDir } from './packaging.js';

export const CAPABILITIES_PATH = join(homedir(), '.orbit', 'compute', 'worker-capabilities.json');
/** Cycles gained Blackwell (RTX 50-series) support in Blender 4.4. */
export const MIN_BLACKWELL_BLENDER = [4, 4];
const PROBE_PARAMS = Object.freeze({ frame: 1, engine: 'CYCLES', samples: 4, resolution: [64, 64], format: 'PNG' });

export function parseBlenderVersion(text) {
  const match = /^(\d+)\.(\d+)/.exec(String(text || ''));
  return match ? [Number(match[1]), Number(match[2])] : null;
}

export function versionAtLeast(version, minimum) {
  if (!version) return false;
  return version[0] > minimum[0] || (version[0] === minimum[0] && version[1] >= minimum[1]);
}

export function isBlackwell(deviceNames = []) {
  return deviceNames.some(name => /RTX\s*50\d\d|Blackwell/i.test(name));
}

/**
 * Advertise a GPU combination only when its probe passed and, for Blackwell
 * GPUs, Blender is at least 4.4. CPU passes are always advertisable.
 */
export function advertisable(results) {
  return results.filter(result => {
    if (!result.passed) return false;
    if (result.deviceType === 'CPU') return true;
    if (isBlackwell(result.deviceNames) && !versionAtLeast(parseBlenderVersion(result.blenderVersion), MIN_BLACKWELL_BLENDER)) return false;
    return true;
  }).map(({ gpuIndex, deviceType, engine }) => ({ gpuIndex, deviceType, engine }));
}

export function supportsProjectLauncher(status) {
  if (!status?.templates?.includes(nodeProject.templateKey)) return false;
  if (status.layer === 'appcontainer') return !status.platform || status.platform === 'win32';
  return status.platform === 'darwin' && status.layer === 'sandbox-exec' && Boolean(status.configDigest);
}

export function currentProjectProbe(record, launcher, platform) {
  return Boolean(record?.nodeJobs && supportsProjectLauncher(record) && supportsProjectLauncher(launcher)
    && launcher.layer === record.layer && (platform !== 'darwin' || (launcher.platform === 'darwin'
      && launcher.configDigest === record.configDigest)));
}

/**
 * One line saying why the isolated Node test job failed: the worker's own
 * error line when its stderr has one (for example "Error: EPERM: operation not
 * permitted, lstat 'C:\'"), otherwise the launcher's code and message.
 */
export function nodeProbeCause(error) {
  const lines = String(error?.stderr || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const errorLine = lines.find(line => /^[A-Za-z]*Error\b.*:/.test(line));
  const exit = Number.isInteger(error?.state?.exitCode) ? ` (exit code ${error.state.exitCode})` : '';
  const text = errorLine ? errorLine + exit : `${error?.code || 'error'}: ${error?.message || error}${exit}`;
  return text.slice(0, 300);
}

/**
 * The launcher runs one job at a time and refuses a second with code `busy`.
 * A test job refused that way, or stopped because a real job needs the
 * launcher (`signal`), says nothing about the worker: the whole probe stops
 * and the last stored result stays as it was.
 */
function notTested() {
  return Object.assign(new Error('another job needed the worker, so its test jobs did not finish'), { code: 'busy' });
}
function stopIfNotTested(error, signal) {
  if (error?.code === 'busy' || signal?.aborted) throw notTested();
}

/** The launcher as the probe uses it: no test job starts after `signal` aborts, and a running one is stopped. */
function yieldingLauncher(launcher, signal) {
  if (!signal) return launcher;
  let current = null;
  const stop = () => { if (current) void Promise.resolve().then(() => launcher.cancel(current)).catch(() => {}); };
  signal.addEventListener('abort', stop, { once: true });
  return {
    ...launcher,
    launch: async (request) => {
      if (signal.aborted) throw notTested();
      current = request.jobId;
      const started = await launcher.launch(request);
      if (signal.aborted) stop();
      return started;
    },
  };
}

export function readWorkerCapabilities(path = CAPABILITIES_PATH) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function writeAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

/**
 * @param {object} options
 * @param {object} options.launcher   createLauncherClient()
 * @param {number[]} [options.gpuIndices]
 * @param {string[]} [options.deviceTypes]  GPU device types to try per index
 * @param {string} [options.path]
 * @param {AbortSignal} [options.signal]  aborted when a real job needs the launcher
 */
export async function runCapabilityProbe({ launcher: installed, previous, gpuIndices = [0], deviceTypes = ['OPTIX', 'CUDA'], path = CAPABILITIES_PATH,
  now = () => new Date(), signal } = {}) {
  const launcher = yieldingLauncher(installed, signal);
  const status = await launcher.status();
  const results = [];
  const attempts = [{ gpuIndex: null, deviceType: 'CPU' }];
  for (const gpuIndex of gpuIndices) for (const deviceType of deviceTypes) attempts.push({ gpuIndex, deviceType });
  for (const attempt of (status.templates && !status.templates.includes(renderFrame.templateKey) ? [] : attempts)) {
    const jobId = `probe-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const artifactsDir = join(tmpdir(), `orbit-compute-probe-${jobId}`);
    const entry = { gpuIndex: attempt.gpuIndex, deviceType: attempt.deviceType, engine: 'CYCLES', passed: false };
    try {
      const run = await runIsolatedJob({ launcher, template: renderFrame, jobId, probe: true, artifactsDir,
        params: { ...PROBE_PARAMS, device: attempt.deviceType },
        ...(attempt.gpuIndex === null ? {} : { gpuIndex: attempt.gpuIndex }) });
      const png = run.manifest.find(item => item.name === 'render.png');
      entry.passed = Boolean(png && png.bytes > 0);
      entry.deviceNames = run.result.devices || [];
      entry.blenderVersion = run.result.blenderVersion || null;
      if (!entry.passed) entry.cause = 'no image was produced';
    } catch (error) {
      stopIfNotTested(error, signal);
      entry.cause = `${error.code || 'error'}: ${error.message}${error.details?.length ? ` (${error.details.join('; ')})` : ''}`;
    } finally {
      try { await unfreezeArtifactsDir(artifactsDir); rmSync(artifactsDir, { recursive: true, force: true }); } catch { /* temp copy only */ }
    }
    results.push(entry);
  }
  let nodeJobs = false;
  let nodeJobsCause = null;
  if (status.available && supportsProjectLauncher(status)) {
    const jobId = 'probe-node-' + randomBytes(8).toString('hex');
    const artifactsDir = join(tmpdir(), 'orbit-compute-' + jobId);
    try {
      const run = await runIsolatedJob({ launcher, template: nodeProject, jobId, artifactsDir, probe: true, params: {} });
      nodeJobs = run.manifest.some(item => item.name === 'result.json') && JSON.parse(readFileSync(join(artifactsDir, 'result.json'), 'utf8')).ready === true;
      if (!nodeJobs) nodeJobsCause = 'the test job finished without its result';
    } catch (error) {
      stopIfNotTested(error, signal);
      // Advertise only a successful isolated probe, but keep why it failed.
      nodeJobsCause = nodeProbeCause(error);
    } finally { try { await unfreezeArtifactsDir(artifactsDir); rmSync(artifactsDir, { recursive: true, force: true }); } catch {} }
  }
  let unrealFrame = false;
  let unrealCause;
  const canProbe = status.available && status.layer === 'appcontainer' && status.templates?.includes(unreal.templateKey);
  // A full editor boot is expensive. Reuse only a successful render in
  // this runtime for the same installed launcher and pinned script hashes.
  if (canProbe && previous?.unrealFrame && status.configDigest && previous.configDigest === status.configDigest &&
      previous.launcherVersion === status.version) {
    unrealFrame = true;
  } else if (canProbe) {
    const jobId = 'probe-unreal-' + randomBytes(8).toString('hex');
    const artifactsDir = join(tmpdir(), 'orbit-compute-' + jobId);
    try {
      const run = await runIsolatedJob({ launcher, template: unreal, jobId, artifactsDir, probe: true, params: {} });
      unrealFrame = run.manifest.some(item => item.name === 'render.png' && item.bytes > 0);
      if (!unrealFrame) unrealCause = 'No image was produced.';
    } catch (error) {
      stopIfNotTested(error, signal);
      unrealCause = error.message;
    } finally {
      try { await unfreezeArtifactsDir(artifactsDir); rmSync(artifactsDir, { recursive: true, force: true }); } catch {}
    }
  }
  const record = {
    ...(status.templates?.includes(unreal.templateKey) ? { unrealFrame, unrealCause } : {}),
    nodeJobs,
    ...(nodeJobsCause ? { nodeJobsCause } : {}),
    platform: status.platform,
    probedAt: now().toISOString(),
    launcherVersion: status.version,
    layer: status.layer,
    // #8624: the macOS/Linux suite proof must match the launcher this probe ran on.
    ...(status.configDigest ? { configDigest: status.configDigest } : {}),
    // #8624: the templates this launcher has pinned; only these are offered.
    ...(Array.isArray(status.templates) ? { templates: status.templates.filter(id => typeof id === 'string') } : {}),
    available: status.available,
    results,
    advertised: advertisable(results),
  };
  writeAtomic(path, record);
  return record;
}
