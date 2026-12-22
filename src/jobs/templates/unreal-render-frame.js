// Only content assets cross the wire. The service supplies the descriptor,
// executable and Python entry point, and the worker validates assets again.
import { MAX_OUTPUT_BYTES, maxRuntimeSec } from './blender-render-frame.js';

export const id = 'unreal.render_frame';
export const version = 1;
export const tool = 'unreal';
export const templateKey = id + '@1';
export const scriptFile = 'unreal_frame.py';
export { maxRuntimeSec };
export const bundleName = 'content.zip';

export function isAsset(name) {
  return /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:umap|uasset|ubulk|uexp|uptnl)$/i.test(name);
}

export function validateParams(params, { probe = false } = {}) {
  if (probe) return { probe: true };
  const asset = value => typeof value === 'string' && value.length <= 240 &&
    /^\/Game(?:\/[A-Za-z0-9_]+)+$/.test(value);
  if (!params || typeof params !== 'object' || Array.isArray(params) ||
      Object.keys(params).some(k => !['map', 'sequence', 'frame', 'resolution'].includes(k)) ||
      !asset(params.map) || (params.sequence !== undefined && !asset(params.sequence))) {
    throw new Error('Specify a /Game map and optional Level Sequence without file extensions.');
  }
  const { frame = 0, resolution = [1920, 1080] } = params;
  if (!Number.isSafeInteger(frame) || frame < 0 || frame > 1048574 ||
      !Array.isArray(resolution) || resolution.length !== 2 ||
      !resolution.every((n, i) => Number.isInteger(n) && n >= 1 && n <= [7680, 4320][i])) {
    throw new Error('Invalid Unreal frame or resolution.');
  }
  if (!params.sequence && frame !== 0) throw new Error('A nonzero frame requires a Level Sequence.');
  return { map: params.map, ...(params.sequence ? { sequence: params.sequence } : {}), frame, resolution };
}

export function expectedOutputs() {
  return { names: ['render.png'], maxCount: 1, maxFileBytes: MAX_OUTPUT_BYTES, maxTotalBytes: MAX_OUTPUT_BYTES };
}

export function parseResult(stdout, state) {
  if (state?.state === 'timed_out') {
    const milestones = [
      ['LogMovieRenderPipeline:', 'Movie Render Queue'],
      ['LogPython: Using Python', 'Python initialization'],
      ['LogShaderCompilers:', 'shader compilation'],
      ["InternalLoadLibrary: 'TurnkeySupport'", 'SDK discovery'],
      ['LogD3D12RHI:', 'Direct3D initialization'],
    ];
    const phase = milestones.find(([marker]) => stdout.includes(marker));
    return { ok: false, code: 'unreal_timeout', message: phase
      ? `Unreal Editor timed out. The last recognized startup or render phase was ${phase[1]}.`
      : 'Unreal Editor timed out before a recognized startup phase was logged.' };
  }
  if (state?.state !== 'exited') return { ok: false };
  if (state.exitCode !== 0) return { ok: false, code: 'unreal_editor_exit', message: `Unreal Editor exited with code ${state.exitCode}.` };
  if (state.out?.some(file => file.name === 'render.png' && !file.removed)) return { ok: true };
  const hint = stdout.trim()
    ? 'Inspect the editor log for Python or Movie Render Queue errors.'
    : 'The editor emitted no stdout. Capture work/Saved/Crashes during a launcher probe to diagnose early startup failures.';
  return { ok: false, code: 'unreal_missing_frame', message: `Unreal Editor exited with code 0 without an accepted render.png. ${hint}` };
}

export async function run({ launcher, jobId, params, probe, maxRuntimeSec: limit }) {
  const runtime = Math.min(limit || maxRuntimeSec, maxRuntimeSec);
  const argv = [JSON.stringify(validateParams(params, { probe }))];
  await launcher.launch({ jobId, template: templateKey, argv, maxRuntimeSec: runtime });
  // Use the same lease and deadline as other isolated frame jobs.
  const deadline = Date.now() + (runtime + 120) * 1000;
  for (;;) {
    const state = await launcher.wait(jobId, Math.max(1000, Math.min(60000, deadline - Date.now())));
    if ((state.state !== 'running' && state.closed) || state.state === 'failed') return state;
    if (Date.now() >= deadline) return launcher.cancel(jobId);
  }
}
