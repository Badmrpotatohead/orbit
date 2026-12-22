/**
 * blender.render_frame@1 — render one frame of an uploaded scene (prompt #8621).
 *
 * Templates are code on the node. A job names this template and supplies
 * params; it never supplies argv, scripts or paths. run(ctx) builds the Blender
 * command line from validated params only, and the compute launcher re-checks
 * that command line against its fixed policy before starting the worker.
 * The bundled script (blender/render_frame.py) validates the params again
 * inside Blender and refuses script-bearing scene features.
 */
import { join } from 'node:path';

export const id = 'blender.render_frame';
export const version = 1;
export const tool = 'blender';
export const templateKey = `${id}@${version}`;
export const scriptFile = 'render_frame.py';
export const maxRuntimeSec = 30 * 60;
export const MAX_OUTPUT_BYTES = 1024 * 1024 * 1024;

const FORMATS = Object.freeze({ PNG: 'png', EXR: 'exr', JPEG: 'jpg' });
const DEVICES = Object.freeze(['CPU', 'CUDA', 'OPTIX', 'HIP', 'ONEAPI']);
const CAMERA_RX = /^[A-Za-z0-9 ._-]{1,63}$/;

export const paramsSchema = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['frame', 'engine', 'samples', 'resolution', 'format'],
  properties: {
    frame: { type: 'integer', minimum: -1048574, maximum: 1048574 },
    camera: { type: 'string', pattern: CAMERA_RX.source },
    engine: { enum: ['CYCLES', 'EEVEE'] },
    samples: { type: 'integer', minimum: 1, maximum: 4096 },
    resolution: { type: 'array', items: [{ type: 'integer', minimum: 1, maximum: 7680 }, { type: 'integer', minimum: 1, maximum: 4320 }] },
    format: { enum: Object.keys(FORMATS) },
    device: { enum: DEVICES },
  },
});

export const inputsSchema = Object.freeze({
  files: [{ name: 'scene.blend', required: true, extensions: ['.blend'] }],
  maxFiles: 1,
});

export class TemplateParamsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TemplateParamsError';
    this.code = 'invalid_params';
  }
}

function integerIn(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max) throw new TemplateParamsError(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

/** Validated, normalized params; throws TemplateParamsError for anything else. */
export function validateParams(params, { probe = false } = {}) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new TemplateParamsError('params must be an object');
  const known = new Set(Object.keys(paramsSchema.properties));
  if (probe) known.add('probe');
  for (const key of Object.keys(params)) if (!known.has(key)) throw new TemplateParamsError(`unknown param ${key}`);
  const out = {
    frame: integerIn(params.frame, -1048574, 1048574, 'frame'),
    engine: params.engine,
    samples: integerIn(params.samples, 1, 4096, 'samples'),
    format: params.format,
    device: params.device ?? 'CPU',
  };
  if (!['CYCLES', 'EEVEE'].includes(out.engine)) throw new TemplateParamsError('engine must be CYCLES or EEVEE');
  if (!Object.hasOwn(FORMATS, out.format)) throw new TemplateParamsError('format must be PNG, EXR or JPEG');
  if (!DEVICES.includes(out.device)) throw new TemplateParamsError('device is not supported');
  if (!Array.isArray(params.resolution) || params.resolution.length !== 2) throw new TemplateParamsError('resolution must be [width, height]');
  out.resolution = [integerIn(params.resolution[0], 1, 7680, 'width'), integerIn(params.resolution[1], 1, 4320, 'height')];
  if (params.camera !== undefined) {
    if (typeof params.camera !== 'string' || !CAMERA_RX.test(params.camera)) throw new TemplateParamsError('camera name is invalid');
    out.camera = params.camera;
  }
  if (probe) out.probe = true;
  return out;
}

/** The only file names packaging will accept for these params. */
export function expectedOutputs(params) {
  return { names: [`render.${FORMATS[params.format]}`], maxCount: 1, maxFileBytes: MAX_OUTPUT_BYTES, maxTotalBytes: MAX_OUTPUT_BYTES };
}

/**
 * Blender argv (executable excluded — the launcher supplies its configured one).
 * dirs: {jobDir, in, out}; scriptPath: the launcher-installed template script.
 */
export function buildArgv(params, { dirs, scriptPath, probe = false }) {
  const valid = validateParams(params, { probe });
  const json = JSON.stringify({ ...valid, outDir: dirs.out, inDir: dirs.in });
  const scene = probe ? [] : [join(dirs.in, 'scene.blend')];
  return ['--factory-startup', '--disable-autoexec', '-b', ...scene, '--python', scriptPath, '--', json];
}

/** Parse the script's single result line from the worker's stdout log. */
export function parseResult(stdoutText) {
  const lines = String(stdoutText || '').split(/\r?\n/).filter(line => line.startsWith('ORBIT_RESULT '));
  if (lines.length === 0) return null;
  try {
    const parsed = JSON.parse(lines[lines.length - 1].slice('ORBIT_RESULT '.length));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * ctx: {jobId, params, dirs, launcher, scriptPath, gpuIndex?, probe?, timeoutMs?}
 * Starts the job through the launcher and waits for it to finish and close.
 */
export async function run(ctx) {
  const argv = buildArgv(ctx.params, { dirs: ctx.dirs, scriptPath: ctx.scriptPath, probe: ctx.probe });
  const runtime = Math.min(ctx.maxRuntimeSec || maxRuntimeSec, maxRuntimeSec);
  await ctx.launcher.launch({ jobId: ctx.jobId, template: templateKey, argv, gpuIndex: ctx.gpuIndex, maxRuntimeSec: runtime });
  const deadline = Date.now() + (ctx.timeoutMs || (runtime + 120) * 1000);
  for (;;) {
    const remaining = Math.max(1000, Math.min(60_000, deadline - Date.now()));
    const state = await ctx.launcher.wait(ctx.jobId, remaining);
    if (state.state !== 'running' && state.closed) return state;
    if (state.state === 'failed') return state;
    if (Date.now() >= deadline) {
      return ctx.launcher.cancel(ctx.jobId);
    }
  }
}

export default { id, version, tool, paramsSchema, inputsSchema, maxRuntimeSec, run };
