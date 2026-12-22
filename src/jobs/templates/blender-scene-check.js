import { inputsSchema } from './blender-export-glb.js';
import { launchAndWait, parseResult, rejectUnknown, sceneArgv, TemplateParamsError } from './blender-common.js';

export { inputsSchema, parseResult };
export const id = 'blender.scene_check';
export const version = 1;
export const templateKey = `${id}@${version}`;
export const tool = 'blender';
export const scriptFile = 'scene_check.py';
export const maxRuntimeSec = 300;
const levels = ['summary', 'full'];
const known = new Set(['detail']);
export const paramsSchema = Object.freeze({
  type: 'object', additionalProperties: false, required: [],
  properties: { detail: { type: 'string', enum: levels } },
});

export function validateParams(params) {
  rejectUnknown(params, known);
  const { detail = 'summary' } = params;
  if (!levels.includes(detail)) throw new TemplateParamsError('detail must be summary or full');
  return { detail };
}

export function expectedOutputs() {
  const limit = 16 * 1024 * 1024;
  return { names: ['report.json'], maxCount: 1, maxFileBytes: limit, maxTotalBytes: limit };
}

export function buildArgv(params, { dirs, scriptPath }) {
  return sceneArgv(JSON.stringify({ ...validateParams(params), inDir: dirs.in, outDir: dirs.out }), { dirs, scriptPath });
}

export function run(ctx) {
  return launchAndWait(ctx, { templateKey, argv: buildArgv(ctx.params, ctx), maxRuntimeSec });
}

export function describeForApproval(params = {}) {
  return { what: `Inspect the scene and return a ${validateParams(params).detail} report`, resolution: null, samples: null };
}
