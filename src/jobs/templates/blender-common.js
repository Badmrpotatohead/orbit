/**
 * Shared pieces of the bundled Blender templates (prompt #8624).
 *
 * blender.render_frame@1 (#8621) keeps its own copies; export_glb@1 and
 * turntable@1 use these. Every template builds the same argv shape, which the
 * compute launcher re-checks against its fixed policy:
 *
 *   --factory-startup --disable-autoexec -b <in/scene.blend> --python <bundled script> -- <json>
 */
import { join } from 'node:path';
import { parseResult as parseRenderResult, TemplateParamsError } from './blender-render-frame.js';

export { TemplateParamsError };
export const parseResult = parseRenderResult;
export const DEVICES = Object.freeze(['CPU', 'CUDA', 'OPTIX', 'HIP', 'ONEAPI', 'METAL']);
/** Blender object names a job may name: what the scene guard re-checks inside Blender. */
export const OBJECT_NAME_RX = /^[A-Za-z0-9 ._-]{1,63}$/;

export function integerIn(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max) throw new TemplateParamsError(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

export function booleanParam(value, name, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new TemplateParamsError(`${name} must be true or false`);
  return value;
}

export function objectName(value, name) {
  if (typeof value !== 'string' || !OBJECT_NAME_RX.test(value)) throw new TemplateParamsError(`${name} is not a valid object name`);
  return value;
}

export function rejectUnknown(params, known) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new TemplateParamsError('params must be an object');
  for (const key of Object.keys(params)) if (!known.has(key)) throw new TemplateParamsError(`unknown param ${key}`);
}

/** argv from validated params only; the scene is always this job's in/scene.blend. */
export function sceneArgv(json, { dirs, scriptPath }) {
  return ['--factory-startup', '--disable-autoexec', '-b', join(dirs.in, 'scene.blend'), '--python', scriptPath, '--', json];
}

/** Start through the launcher and wait until the job ended and the launcher closed it. */
export async function launchAndWait(ctx, { templateKey, argv, maxRuntimeSec }) {
  const runtime = Math.min(ctx.maxRuntimeSec || maxRuntimeSec, maxRuntimeSec);
  await ctx.launcher.launch({ jobId: ctx.jobId, template: templateKey, argv, gpuIndex: ctx.gpuIndex, maxRuntimeSec: runtime });
  const deadline = Date.now() + (ctx.timeoutMs || (runtime + 120) * 1000);
  for (;;) {
    const remaining = Math.max(1000, Math.min(60_000, deadline - Date.now()));
    const state = await ctx.launcher.wait(ctx.jobId, remaining);
    if (state.state !== 'running' && state.closed) return state;
    if (state.state === 'failed') return state;
    if (Date.now() >= deadline) return ctx.launcher.cancel(ctx.jobId);
  }
}
