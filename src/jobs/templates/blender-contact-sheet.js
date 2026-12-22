import { inputsSchema } from './blender-export-glb.js';
import { paramsSchema as frameSchema } from './blender-render-frame.js';
import { integerIn, launchAndWait, objectName, rejectUnknown, sceneArgv, TemplateParamsError } from './blender-common.js';

export { inputsSchema };
export { parseResult } from './blender-common.js';
export const id = 'blender.contact_sheet';
export const version = 1;
export const templateKey = id + '@1';
export const scriptFile = 'contact_sheet.py';
export const tool = 'blender';
export const maxRuntimeSec = 1800;

const dimension = { type: 'integer', minimum: 4, maximum: 1024 };
const list = items => ({ type: 'array', minItems: 1, maxItems: 16, items });
const { device } = frameSchema.properties;
export const paramsSchema = {
  type: 'object', additionalProperties: false, required: ['source', 'resolution', 'samples'],
  oneOf: ['cameras', 'frames'].map(source => ({ properties: { source: { const: source } }, required: [source],
    not: { required: [source === 'frames' ? 'cameras' : 'frames'] } })),
  properties: { source: { enum: ['cameras', 'frames'] },
    cameras: list({ type: 'string', pattern: '^[A-Za-z0-9 ._-]{1,63}$' }),
    frames: list({ type: 'integer', minimum: -1048574, maximum: 1048574 }),
    resolution: { type: 'array', minItems: 2, maxItems: 2, items: dimension },
    samples: { type: 'integer', minimum: 1, maximum: 64 }, device },
};
const known = new Set(Object.keys(paramsSchema.properties));

export function validateParams(params) {
  rejectUnknown(params, known);
  const { source, resolution, samples, device: backend = 'CPU' } = params;
  if (!['cameras', 'frames'].includes(source) || Object.hasOwn(params, source === 'frames' ? 'cameras' : 'frames'))
    throw new TemplateParamsError('specify only the list selected by source');
  const items = params[source];
  if (!Array.isArray(items) || items.length < 1 || items.length > 16)
    throw new TemplateParamsError(source + ' must contain 1 to 16 entries');
  if (!Array.isArray(resolution) || resolution.length !== 2) throw new TemplateParamsError('resolution must be [width, height]');
  if (!device.enum.includes(backend)) throw new TemplateParamsError('device is not supported');
  return { source, [source]: Array.from(items, item => source === 'cameras' ? objectName(item, 'camera') :
    integerIn(item, -1048574, 1048574, 'frame')), resolution: Array.from(resolution, n => integerIn(n, 4, 1024, 'tile size')),
    samples: integerIn(samples, 1, 64, 'samples'), device: backend };
}

export function expectedOutputs() {
  const imageLimit = 96 * 1024 ** 2;
  const manifestLimit = 16 * 1024;
  return { names: ['manifest.json', 'sheet.png'], maxCount: 2, maxFileBytes: imageLimit,
    maxTotalBytes: imageLimit + manifestLimit, fileLimits: { 'manifest.json': manifestLimit }, requireAll: true };
}

export function buildArgv(params, { dirs, scriptPath }) {
  return sceneArgv(JSON.stringify({ ...validateParams(params), inDir: dirs.in, outDir: dirs.out }), { dirs, scriptPath });
}

export function run(ctx) {
  return launchAndWait(ctx, { templateKey, argv: buildArgv(ctx.params, ctx), maxRuntimeSec });
}

export function describeForApproval(p) {
  return { what: 'Render a contact sheet from ' + p.source + ' (' + p[p.source].join(', ') + ')',
    resolution: p.resolution.join('×'), samples: p.samples };
}
