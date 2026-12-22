import { integerIn, rejectUnknown, launchAndWait, sceneArgv, TemplateParamsError } from './blender-common.js';
import * as frame from './blender-render-frame.js';
import { inputsSchema } from './blender-export-glb.js';
export { inputsSchema };
export { parseResult } from './blender-common.js';

export const id = 'blender.render_animation';
export const version = 1;
export const templateKey = id + '@1';
export const scriptFile = 'render_animation.py';
export const tool = 'blender';
export const maxRuntimeSec = 3600;
const MAX_FRAMES = 120;
const MAX_TOTAL_BYTES = 512 * 1024 ** 2;
const MANIFEST_BYTES = 16 * 1024;
const rangeField = { type: 'integer', minimum: 1, maximum: 1048574 };
const { resolution, samples, device } = frame.paramsSchema.properties;
export const paramsSchema = {
  type: 'object', additionalProperties: false,
  required: ['frame_start', 'frame_end', 'frame_step', 'resolution', 'samples', 'format'],
  properties: { frame_start: rangeField, frame_end: rangeField, frame_step: rangeField,
    resolution: { ...resolution, minItems: 2, maxItems: 2 }, samples, device, format: { enum: ['PNG'] } },
};
const known = new Set(Object.keys(paramsSchema.properties));
const countFrames = p => Math.floor((p.frame_end - p.frame_start) / p.frame_step) + 1;

export function validateParams(params) {
  rejectUnknown(params, known);
  const start = integerIn(params.frame_start, 1, rangeField.maximum, 'frame_start');
  const end = integerIn(params.frame_end, start, rangeField.maximum, 'frame_end');
  const step = integerIn(params.frame_step, 1, rangeField.maximum, 'frame_step');
  if (params.device !== undefined && !device.enum.includes(params.device)) throw new TemplateParamsError('device is not supported');
  if (params.format !== 'PNG') throw new TemplateParamsError('format must be PNG');
  const valid = frame.validateParams({ frame: start, engine: 'CYCLES', samples: params.samples,
    resolution: params.resolution, format: params.format, device: params.device });
  const count = countFrames(params);
  if (count > MAX_FRAMES) throw new TemplateParamsError('at most 120 frames per animation');
  const [width, height] = valid.resolution;
  if (width * height * 4 * count + MANIFEST_BYTES > MAX_TOTAL_BYTES) throw new TemplateParamsError('animation exceeds the 512 MiB output budget');
  return { frame_start: start, frame_end: end, frame_step: step, resolution: valid.resolution,
    samples: valid.samples, device: valid.device, format: 'PNG' };
}

export function expectedOutputs(params) {
  const names = Array.from({ length: countFrames(params) }, (_, i) =>
    'frame_' + String(params.frame_start + i * params.frame_step).padStart(4, '0') + '.png');
  names.push('manifest.json');
  return { names, maxCount: names.length, maxFileBytes: MAX_TOTAL_BYTES, maxTotalBytes: MAX_TOTAL_BYTES,
    fileLimits: { 'manifest.json': MANIFEST_BYTES }, requireAll: true };
}

export function buildArgv(params, { dirs, scriptPath }) {
  return sceneArgv(JSON.stringify({ ...validateParams(params), inDir: dirs.in, outDir: dirs.out }), { dirs, scriptPath });
}

export function run(ctx) {
  return launchAndWait(ctx, { templateKey, argv: buildArgv(ctx.params, ctx), maxRuntimeSec });
}

export default { id, version, tool, paramsSchema, inputsSchema, maxRuntimeSec, run };

export function describeForApproval(p) {
  return { what: `Render frames ${p.frame_start}–${p.frame_end}, step ${p.frame_step} (${countFrames(p)} images at ${p.resolution.join('×')}, ${p.samples} samples)` };
}
