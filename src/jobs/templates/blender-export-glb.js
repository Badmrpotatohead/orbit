/**
 * blender.export_glb@1 — export an uploaded scene (or named objects) as one
 * .glb (prompt #8624, spec "Blender templates (v1)").
 *
 * Same shape and rules as blender.render_frame@1: code on the node, argv built
 * from validated params only, the bundled script (blender/export_glb.py)
 * validates again inside Blender, refuses script-bearing scene features with
 * unsupported_scene_feature, reroutes compositor File Output nodes into out/,
 * and writes only out/model.glb. Orbit packages afterwards.
 */
import {
  booleanParam, integerIn, launchAndWait, objectName, parseResult as parse, rejectUnknown, sceneArgv, TemplateParamsError,
} from './blender-common.js';

export const id = 'blender.export_glb';
export const version = 1;
export const tool = 'blender';
export const templateKey = `${id}@${version}`;
export const scriptFile = 'export_glb.py';
export const maxRuntimeSec = 10 * 60;
export const MAX_OUTPUT_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_OBJECTS = 64;
export const OUTPUT_NAME = 'model.glb';

export const paramsSchema = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: [],
  properties: {
    objects: { type: 'array', maxItems: MAX_OBJECTS, items: { type: 'string', pattern: '^[A-Za-z0-9 ._-]{1,63}$' } },
    apply_modifiers: { type: 'boolean' },
    draco: { type: 'boolean' },
    texture_max: { type: 'integer', minimum: 16, maximum: 4096 },
  },
});

export const inputsSchema = Object.freeze({
  files: [{ name: 'scene.blend', required: true, extensions: ['.blend'] }],
  maxFiles: 256,
});

export { TemplateParamsError };

const KNOWN = new Set(Object.keys(paramsSchema.properties));

/** Validated, normalized params (defaults filled so the digest is stable). */
export function validateParams(params) {
  rejectUnknown(params, KNOWN);
  const out = {
    apply_modifiers: booleanParam(params.apply_modifiers, 'apply_modifiers', true),
    draco: booleanParam(params.draco, 'draco', false),
    texture_max: params.texture_max === undefined ? 4096 : integerIn(params.texture_max, 16, 4096, 'texture_max'),
  };
  if (params.objects !== undefined) {
    if (!Array.isArray(params.objects) || params.objects.length === 0 || params.objects.length > MAX_OBJECTS) {
      throw new TemplateParamsError(`objects must list 1 to ${MAX_OBJECTS} object names`);
    }
    const names = params.objects.map(name => objectName(name, 'objects'));
    if (new Set(names).size !== names.length) throw new TemplateParamsError('objects must not repeat a name');
    out.objects = [...names].sort();
  }
  return out;
}

export function expectedOutputs() {
  return { names: [OUTPUT_NAME], maxCount: 1, maxFileBytes: MAX_OUTPUT_BYTES, maxTotalBytes: MAX_OUTPUT_BYTES };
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

/** What the owner's approval dialog shows for this kind of job. */
export function describeForApproval(params = {}) {
  const what = Array.isArray(params.objects) && params.objects.length ? `${params.objects.length} objects` : 'the whole scene';
  return { what: `Export ${what} as a 3D model`, resolution: null, samples: null };
}

export default { id, version, tool, paramsSchema, inputsSchema, maxRuntimeSec, run };
