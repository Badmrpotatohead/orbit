import { integerIn, booleanParam, objectName, rejectUnknown, sceneArgv, launchAndWait, TemplateParamsError } from './blender-common.js';
import { inputsSchema } from './blender-export-glb.js';
export { inputsSchema };
export { parseResult } from './blender-common.js';

export const id = 'blender.bake';
export const version = 1;
export const templateKey = id + '@1';
export const scriptFile = 'bake.py';
export const tool = 'blender';
export const maxRuntimeSec = 3600;

const types = ['NORMAL', 'AO', 'DIFFUSE', 'COMBINED', 'EMIT', 'SHADOW'];
const cache = { frame_start: { type: 'integer', minimum: 1, maximum: 1048574 }, frame_end: { type: 'integer', minimum: 1, maximum: 1048574 } };
const texture = {
  objects: { type: 'array', minItems: 1, maxItems: 64, uniqueItems: true, items: { type: 'string', pattern: '^[A-Za-z0-9 ._-]{1,63}$' } },
  bake_type: { enum: types }, resolution: { type: 'integer', minimum: 1, maximum: 4096 },
  margin: { type: 'integer', minimum: 0, maximum: 64 }, selected_to_active: { type: 'boolean' },
};
export const paramsSchema = { oneOf: [
  { type: 'object', properties: { kind: { const: 'cache' }, ...cache }, required: ['kind', 'frame_start', 'frame_end'], additionalProperties: false },
  { type: 'object', properties: { kind: { const: 'texture' }, ...texture }, required: ['kind', 'objects'], additionalProperties: false },
] };

export function validateParams(params) {
  const kind = params?.kind;
  if (!['cache', 'texture'].includes(kind)) throw new TemplateParamsError('kind must be cache or texture');
  rejectUnknown(params, new Set(['kind', ...Object.keys(kind === 'cache' ? cache : texture)]));
  if (kind === 'cache') {
    const frame_start = integerIn(params.frame_start, 1, 1048574, 'frame_start');
    const frame_end = integerIn(params.frame_end, frame_start, Math.min(frame_start + 359, 1048574), 'frame_end');
    return { kind, frame_start, frame_end };
  }
  if (!Array.isArray(params.objects) || !params.objects.length || params.objects.length > 64) throw new TemplateParamsError('expected 1 to 64 mesh names');
  const objects = Array.from(params.objects, value => objectName(value, 'objects'));
  if (new Set(objects).size !== objects.length) throw new TemplateParamsError('duplicate object');
  const { bake_type = 'NORMAL', resolution = 1024, margin = 16 } = params;
  if (!types.includes(bake_type)) throw new TemplateParamsError('unsupported bake_type');
  const selected_to_active = booleanParam(params.selected_to_active, 'selected_to_active', false);
  if (selected_to_active && objects.length < 2) throw new TemplateParamsError('name sources followed by the active target');
  return { kind, objects, bake_type, resolution: integerIn(resolution, 1, 4096, 'resolution'),
    margin: integerIn(margin, 0, 64, 'margin'), selected_to_active };
}

export function expectedOutputs(params, result = {}) {
  if (params.kind === 'cache') {
    const count = integerIn(result.cacheFiles, 1, 4096, 'cacheFiles');
    const names = Array.from({ length: count }, (_, i) => 'cache-' + i + '.bin');
    return { names: [...names, 'manifest.json'], maxCount: count + 1, maxFileBytes: 128 * 1024 ** 2,
      fileLimits: { 'manifest.json': 1024 ** 2 }, maxTotalBytes: 2 * 1024 ** 3, requireAll: true };
  }
  const count = params.selected_to_active ? 1 : params.objects.length;
  return { names: Array.from({ length: count }, (_, i) => 'bake-' + i + '.png'), maxCount: count,
    maxFileBytes: 128 * 1024 ** 2, maxTotalBytes: 2 * 1024 ** 3, requireAll: true };
}

export function bundleOutputs(params) {
  return params.kind === 'cache' ? { name: 'cache.zip', sidecar: 'manifest.json', requireAll: true } : null;
}

export function buildArgv(params, { dirs, scriptPath }) {
  return sceneArgv(JSON.stringify({ ...validateParams(params), inDir: dirs.in, outDir: dirs.out }), { dirs, scriptPath });
}

export function run(ctx) {
  return launchAndWait(ctx, { templateKey, argv: buildArgv(ctx.params, ctx), maxRuntimeSec });
}

export function describeForApproval(params) {
  return { what: params.kind === 'cache' ? `Bake simulation frames ${params.frame_start}–${params.frame_end}`
    : `Bake ${params.bake_type} textures at ${params.resolution}×${params.resolution}` };
}

export default { id, version, tool, paramsSchema, inputsSchema, maxRuntimeSec, run };
