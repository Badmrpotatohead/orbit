/**
 * blender.turntable@1 — render one object turning a full circle (prompt #8624,
 * spec "Blender templates (v1)").
 *
 * Same shape and rules as blender.render_frame@1. The bundled script
 * (blender/turntable.py) validates again inside Blender, refuses script-bearing
 * scene features, reroutes compositor File Output nodes into out/ and writes
 * only out/turntable.mp4 (format MP4) or out/frame_0001.png … (format
 * PNG_ZIP). For PNG_ZIP Orbit, never Blender, zips the frames it accepted into
 * turntable.zip after trusted packaging (run-job.js, packaging.js).
 */
import {
  DEVICES, integerIn, launchAndWait, objectName, parseResult as parse, rejectUnknown, sceneArgv, TemplateParamsError,
} from './blender-common.js';

export const id = 'blender.turntable';
export const version = 1;
export const tool = 'blender';
export const templateKey = `${id}@${version}`;
export const scriptFile = 'turntable.py';
export const maxRuntimeSec = 60 * 60;
export const MAX_FRAMES = 360;
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;
const FORMATS = Object.freeze(['MP4', 'PNG_ZIP']);

export const paramsSchema = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['object', 'frames', 'resolution', 'engine', 'samples', 'format'],
  properties: {
    object: { type: 'string', pattern: '^[A-Za-z0-9 ._-]{1,63}$' },
    frames: { type: 'integer', minimum: 2, maximum: MAX_FRAMES },
    resolution: { type: 'array', items: [{ type: 'integer', minimum: 16, maximum: 1920 }, { type: 'integer', minimum: 16, maximum: 1080 }] },
    engine: { enum: ['CYCLES', 'EEVEE'] },
    samples: { type: 'integer', minimum: 1, maximum: 512 },
    format: { enum: FORMATS },
    device: { enum: DEVICES },
  },
});

export const inputsSchema = Object.freeze({
  files: [{ name: 'scene.blend', required: true, extensions: ['.blend'] }],
  maxFiles: 256,
});

export { TemplateParamsError };

const KNOWN = new Set(Object.keys(paramsSchema.properties));

export function validateParams(params) {
  rejectUnknown(params, KNOWN);
  const out = {
    object: objectName(params.object, 'object'),
    frames: integerIn(params.frames, 2, MAX_FRAMES, 'frames'),
    engine: params.engine,
    samples: integerIn(params.samples, 1, 512, 'samples'),
    format: params.format,
    device: params.device ?? 'CPU',
  };
  if (!['CYCLES', 'EEVEE'].includes(out.engine)) throw new TemplateParamsError('engine must be CYCLES or EEVEE');
  if (!FORMATS.includes(out.format)) throw new TemplateParamsError('format must be MP4 or PNG_ZIP');
  if (!DEVICES.includes(out.device)) throw new TemplateParamsError('device is not supported');
  if (!Array.isArray(params.resolution) || params.resolution.length !== 2) throw new TemplateParamsError('resolution must be [width, height]');
  out.resolution = [integerIn(params.resolution[0], 16, 1920, 'width'), integerIn(params.resolution[1], 16, 1080, 'height')];
  // H.264 needs even dimensions.
  if (out.format === 'MP4' && (out.resolution[0] % 2 || out.resolution[1] % 2)) throw new TemplateParamsError('MP4 needs an even width and height');
  return out;
}

export function frameNames(frames) {
  return Array.from({ length: frames }, (_, i) => `frame_${String(i + 1).padStart(4, '0')}.png`);
}

/** The only files packaging accepts from out/. */
export function expectedOutputs(params) {
  if (params.format === 'MP4') return { names: ['turntable.mp4'], maxCount: 1, maxFileBytes: MAX_VIDEO_BYTES, maxTotalBytes: MAX_VIDEO_BYTES };
  return { names: frameNames(params.frames), maxCount: params.frames, maxFileBytes: MAX_FRAME_BYTES, maxTotalBytes: params.frames * MAX_FRAME_BYTES };
}

/** PNG_ZIP: Orbit bundles every accepted frame into one zip; all frames must be there. */
export function bundleOutputs(params) {
  return params.format === 'PNG_ZIP' ? { name: 'turntable.zip', requireAll: true } : null;
}

export function buildArgv(params, { dirs, scriptPath }) {
  const valid = validateParams(params);
  return sceneArgv(JSON.stringify({ ...valid, outDir: dirs.out, inDir: dirs.in }), { dirs, scriptPath });
}

export const parseResult = parse;

export async function run(ctx) {
  const argv = buildArgv(ctx.params, { dirs: ctx.dirs, scriptPath: ctx.scriptPath });
  return launchAndWait(ctx, { templateKey, argv, maxRuntimeSec });
}

export function describeForApproval(params = {}) {
  return { what: `Turntable of ${params.object} (${params.frames} frames)`,
    resolution: Array.isArray(params.resolution) ? `${params.resolution[0]}×${params.resolution[1]}` : 'default', samples: params.samples };
}

export default { id, version, tool, paramsSchema, inputsSchema, maxRuntimeSec, run };
