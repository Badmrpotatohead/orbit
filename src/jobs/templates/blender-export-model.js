/** Export one model with the fixed exporter selected by format. */
import * as glb from './blender-export-glb.js';
import { launchAndWait, parseResult, rejectUnknown, sceneArgv, TemplateParamsError } from './blender-common.js';

export const id = 'blender.export_model';
export const version = 1;
export const templateKey = `${id}@${version}`;
export const scriptFile = 'export_model.py';
export const { tool, inputsSchema, maxRuntimeSec } = glb;
export { parseResult };

const formats = ['fbx', 'usd', 'obj'];
const { objects, apply_modifiers, texture_max } = glb.paramsSchema.properties;
export const paramsSchema = Object.freeze({
  type: 'object', additionalProperties: false, required: ['format'],
  properties: { format: { type: 'string', enum: formats }, objects, apply_modifiers, texture_max },
});
const known = new Set(Object.keys(paramsSchema.properties));

export function validateParams(params) {
  rejectUnknown(params, known);
  const { format, ...options } = params;
  if (!formats.includes(format)) throw new TemplateParamsError('format must be fbx, usd or obj');
  const { draco, ...normalized } = glb.validateParams(options);
  return { format, ...normalized };
}

export function expectedOutputs(params) {
  const { format } = validateParams(params);
  return { ...glb.expectedOutputs(), names: ['model.' + (format === 'usd' ? 'usdz' : format)] };
}

export function buildArgv(params, { dirs, scriptPath }) {
  return sceneArgv(JSON.stringify({ ...validateParams(params), inDir: dirs.in, outDir: dirs.out }), { dirs, scriptPath });
}

export function run(ctx) {
  return launchAndWait(ctx, { templateKey, argv: buildArgv(ctx.params, ctx), maxRuntimeSec });
}

export function describeForApproval(params) {
  const count = params.objects?.length;
  const subject = count ? `${count} object${count === 1 ? '' : 's'}` : 'the whole scene';
  return { what: `Export ${subject} as ${params.format.toUpperCase()}`, resolution: null, samples: null };
}
