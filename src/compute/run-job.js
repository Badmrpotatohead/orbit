/**
 * Run one template job through the isolated launcher and freeze its output
 * (prompt #8621, shared compute delivery 1; no relay, grants or upload yet).
 *
 * Orbit never starts Blender itself. It asks the launcher to prepare the job
 * directories, copies the local input into in/, lets the template build argv
 * from validated params, waits for the launcher to report the job closed, and
 * then packages out/ itself.
 */
import { closeSync, copyFileSync, fstatSync, lstatSync, openSync, readSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { bundleArtifacts, PackagingError, packageOutputs, unfreezeArtifactsDir } from './packaging.js';

const MAX_LOG_BYTES = 1024 * 1024;

export class ComputeJobError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ComputeJobError';
    this.code = code;
    Object.assign(this, details);
  }
}

export function readWorkerLog(jobDir, name = 'stdout.log') {
  let fd;
  try {
    fd = openSync(join(jobDir, 'logs', name), 'r');
    const size = fstatSync(fd).size;
    const length = Math.min(size, MAX_LOG_BYTES);
    const tail = Buffer.alloc(length);
    const bytes = readSync(fd, tail, 0, length, size - length);
    return tail.toString('utf8', 0, bytes);
  } catch {
    return '';
  } finally { if (fd !== undefined) closeSync(fd); }
}

/**
 * @param {object} options
 * @param {ReturnType<import('./launcher/client.js').createLauncherClient>} options.launcher
 * @param {object} options.template      a src/jobs/templates/* module
 * @param {string} options.jobId
 * @param {object} options.params
 * @param {string} [options.scenePath]   local .blend copied to in/scene.blend (omitted for the probe)
 * @param {string} options.artifactsDir  fresh directory that receives frozen artifacts
 * @param {number} [options.gpuIndex]
 * @param {boolean} [options.probe]
 * @param {boolean} [options.keepJobDir] keep the launcher job directory (retained, worker-denied)
 * @param {object} [options.prepared]   #8622: dirs of a job already prepared and sealed (uploaded inputs);
 *                                       nothing is copied into in/
 * @param {number} [options.maxRuntimeSec]
 */
export async function runIsolatedJob({ launcher, template, jobId, params, scenePath, artifactsDir, gpuIndex, probe = false,
  keepJobDir = false, onStarted, prepared = null, maxRuntimeSec }) {
  const valid = template.validateParams(params, { probe });
  const status = await launcher.status();
  if (!status.available) throw new ComputeJobError('isolation_unavailable', status.unavailableReason || 'the launcher self-test has not passed');
  const dirs = prepared || await launcher.prepare(jobId);
  let finalState = null;
  try {
    if (!probe && !prepared) {
      if (!scenePath) throw new ComputeJobError('invalid_input', 'a scene file is required');
      const st = lstatSync(scenePath);
      if (!st.isFile() || st.isSymbolicLink()) throw new ComputeJobError('invalid_input', 'the scene must be a regular file');
      copyFileSync(scenePath, join(dirs.in, 'scene.blend'));
    }
    const scriptPath = join(status.installDir, 'templates', template.scriptFile);
    if (onStarted) onStarted({ jobId, dirs });
    finalState = await template.run({ jobId, params: valid, dirs, launcher, scriptPath, gpuIndex, probe, maxRuntimeSec });
    const result = template.parseResult(readWorkerLog(dirs.jobDir), finalState);
    if (finalState.state !== 'exited' || (template.id === 'node.project' && finalState.exitCode !== 0) || !result?.ok) {
      throw new ComputeJobError(result?.code || (finalState.state === 'exited' ? 'render_failed' : finalState.state),
        (template.id === 'unreal.render_frame' && result?.message) ||
          `job ended ${finalState.state}${result?.code ? `: ${result.code}` : ''}`,
        // A probe runs only Orbit's own worker script, so its stderr is safe to keep for the cause.
        { details: result?.details || [], state: finalState, result, ...(probe ? { stderr: readWorkerLog(dirs.jobDir, 'stderr.log').slice(-4096) } : {}) });
    }
    const expected = template.expectedOutputs(valid, result);
    const bundle = typeof template.bundleOutputs === 'function' ? template.bundleOutputs(valid) : null;
    if (!bundle) {
      const packaged = await packageOutputs({ outDir: dirs.out, artifactsDir, expected, launcherListing: finalState.out || [] });
      return { jobId, state: finalState, result, ...packaged };
    }
    // #8624: accept and copy each file first (same checks as always), then
    // bundle Orbit's own copies; the worker never builds what is served.
    const stagingDir = `${artifactsDir}.staging`;
    try {
      const staged = await packageOutputs({ outDir: dirs.out, artifactsDir: stagingDir, expected, launcherListing: finalState.out || [], freeze: false });
      if (bundle.requireAll && staged.manifest.length !== expected.names.length) {
        throw new PackagingError('incomplete_output', `${staged.manifest.length} of ${expected.names.length} outputs were accepted`,
          { rejected: staged.rejected });
      }
      const bundled = await bundleArtifacts({ stagingDir, staged: staged.manifest, artifactsDir, name: bundle.name, sidecar: bundle.sidecar });
      return { jobId, state: finalState, result, ...bundled, rejected: staged.rejected };
    } finally {
      try { await unfreezeArtifactsDir(stagingDir); rmSync(stagingDir, { recursive: true, force: true }); } catch { /* staging copy only */ }
    }
  } finally {
    if (!keepJobDir) {
      try { await launcher.remove(jobId); } catch { /* a running job is cancelled by its deadline */ }
    }
  }
}
