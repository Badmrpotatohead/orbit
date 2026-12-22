/**
 * The immutable compute job definition (prompt #8622, shared compute D2).
 *
 * A job is a definition, never a command: {template, templateVersion, params,
 * inputs:[{name, bytes, sha512}]}. Its digest is sha256 of the canonical JSON
 * (keys sorted at every level), which is what sivants-api migration
 * 155-compute-jobs.sql stores as definition_digest. Approval, the start grant
 * and the lease all bind to that digest.
 *
 * v1 input package: exactly one scene, `scene.blend`, plus image textures by
 * relative path. Linked libraries, video, sound, caches and absolute paths
 * are not supported.
 */
import { createHash } from 'node:crypto';
import * as browserTest from '../jobs/templates/browser-test.js';
import * as nodeProject from '../jobs/templates/node-project.js';
import * as unrealFrame from '../jobs/templates/unreal-render-frame.js';
import * as renderFrame from '../jobs/templates/blender-render-frame.js';
import * as animation from '../jobs/templates/blender-render-animation.js';
import * as bake from '../jobs/templates/blender-bake.js';
import * as contactSheet from '../jobs/templates/blender-contact-sheet.js';
import * as sceneCheck from '../jobs/templates/blender-scene-check.js';
import * as exportModel from '../jobs/templates/blender-export-model.js';
import * as exportGlb from '../jobs/templates/blender-export-glb.js';
import * as turntable from '../jobs/templates/blender-turntable.js';
import { SHA512_HEX_RX } from '../modules/chunked-transfer.js';

export const INPUT_LIMITS = Object.freeze({
  maxFiles: 256,
  maxChunkBytes: 128 * 1024,
  uploadDeadlineMs: 30 * 60 * 1000,
  maxInputBytes: 2 * 1024 * 1024 * 1024,
  maxNameLength: 240,
});

export const SCENE_INPUT_NAME = 'scene.blend';
export const TEXTURE_EXTENSIONS = Object.freeze(['.png', '.jpg', '.jpeg', '.exr', '.tif', '.tiff', '.hdr']);
/** Spec: relative, no .., no absolute paths, [A-Za-z0-9._ -/] only. */
const INPUT_NAME_RX = /^[A-Za-z0-9._ /-]+$/;

/** Templates this node can run. Code on the node; never sent over the wire. */
export const COMPUTE_TEMPLATES = Object.freeze({
  [browserTest.id]: browserTest,
  [nodeProject.id]: nodeProject,
  [unrealFrame.id]: unrealFrame,
  [renderFrame.id]: renderFrame,
  [animation.id]: animation,
  [bake.id]: bake,
  [contactSheet.id]: contactSheet,
  [sceneCheck.id]: sceneCheck,
  [exportModel.id]: exportModel,
  [exportGlb.id]: exportGlb,
  [turntable.id]: turntable,
});

export class JobDefinitionError extends Error {
  constructor(code, message, details = []) {
    super(message);
    this.name = 'JobDefinitionError';
    this.code = code;
    this.details = details;
  }
}

export function canonicalJson(value) {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new JobDefinitionError('invalid_definition', 'numbers must be finite');
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  throw new JobDefinitionError('invalid_definition', `unsupported value of type ${typeof value}`);
}

export function definitionDigest(definition) {
  return createHash('sha256').update(canonicalJson(definition), 'utf8').digest('hex');
}

function extensionOf(name) {
  const base = name.slice(name.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

/** A safe relative input name, or a JobDefinitionError. */
export function validateInputName(name) {
  if (typeof name !== 'string' || !name || name.length > INPUT_LIMITS.maxNameLength) {
    throw new JobDefinitionError('unsupported_input', 'input name is missing or too long', [String(name)]);
  }
  if (!INPUT_NAME_RX.test(name) || name.startsWith('/') || name.endsWith('/')) {
    throw new JobDefinitionError('unsupported_input', 'input names must be relative and use only letters, digits, . _ - space and /', [name]);
  }
  const segments = name.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || segment.trim() !== segment || segment.endsWith('.'))) {
    throw new JobDefinitionError('unsupported_input', 'input names may not contain empty, . or .. segments', [name]);
  }
  return name;
}

function normalizeInputs(inputs) {
  if (!Array.isArray(inputs) || inputs.length === 0) throw new JobDefinitionError('unsupported_input', 'a job needs its input files');
  if (inputs.length > INPUT_LIMITS.maxFiles) {
    throw new JobDefinitionError('unsupported_input', `at most ${INPUT_LIMITS.maxFiles} input files are supported`);
  }
  const seen = new Set();
  const unsupported = [];
  let total = 0;
  const out = inputs.map((input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new JobDefinitionError('unsupported_input', 'each input is {name, bytes, sha512}');
    const extra = Object.keys(input).filter(key => !['name', 'bytes', 'sha512'].includes(key));
    if (extra.length) throw new JobDefinitionError('unsupported_input', `unknown input field ${extra[0]}`);
    const name = validateInputName(input.name);
    const folded = name.toLowerCase();
    if (seen.has(folded)) throw new JobDefinitionError('unsupported_input', 'input names must be unique (case-insensitively)', [name]);
    seen.add(folded);
    const bytes = input.bytes;
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new JobDefinitionError('unsupported_input', 'input size is invalid', [name]);
    const sha512 = String(input.sha512 || '');
    if (!SHA512_HEX_RX.test(sha512)) throw new JobDefinitionError('unsupported_input', 'input sha512 must be 128 lowercase hex characters', [name]);
    const ext = extensionOf(name);
    if (name === SCENE_INPUT_NAME) {
      // the scene
    } else if (ext === '.blend') {
      unsupported.push(`${name} (linked .blend libraries are not supported)`);
    } else if (!TEXTURE_EXTENSIONS.includes(ext)) {
      unsupported.push(`${name} (only PNG, JPEG, EXR, TIFF and HDR textures are supported)`);
    }
    total += bytes;
    return { name, bytes, sha512 };
  });
  if (unsupported.length) throw new JobDefinitionError('unsupported_input', 'the input package has unsupported files', unsupported);
  if (!seen.has(SCENE_INPUT_NAME)) throw new JobDefinitionError('unsupported_input', `the package must contain ${SCENE_INPUT_NAME}`);
  if (total > INPUT_LIMITS.maxInputBytes) throw new JobDefinitionError('input_too_large', 'the input package exceeds the 2 GB limit');
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Build (requester) or re-validate (node) a canonical definition. Unknown
 * fields, an unknown template or params the template does not accept are
 * refused; the result is what the digest is computed over.
 */
export function normalizeDefinition(definition, { templates = COMPUTE_TEMPLATES } = {}) {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    throw new JobDefinitionError('invalid_definition', 'the job definition must be an object');
  }
  const extra = Object.keys(definition).filter(key => !['template', 'templateVersion', 'params', 'inputs'].includes(key));
  if (extra.length) throw new JobDefinitionError('invalid_definition', `unknown definition field ${extra[0]}`);
  const template = templates[definition.template];
  if (!template) throw new JobDefinitionError('unknown_template', `template ${String(definition.template)} is not available here`);
  if (definition.templateVersion !== template.version) {
    throw new JobDefinitionError('unknown_template', `${template.id}@${String(definition.templateVersion)} is not available here (this node has @${template.version})`);
  }
  let params;
  try {
    params = template.validateParams(definition.params);
  } catch (error) {
    throw new JobDefinitionError(error.code || 'invalid_params', error.message);
  }
  if (template.id === unrealFrame.id) {
    const { inputs } = definition;
    const input = inputs?.[0];
    if (!Array.isArray(inputs) || inputs.length !== 1 || !input ||
        Object.keys(input).sort().join(',') !== 'bytes,name,sha512' || input.name !== unrealFrame.bundleName ||
        !Number.isSafeInteger(input.bytes) || input.bytes < 1 || input.bytes > INPUT_LIMITS.maxInputBytes ||
        typeof input.sha512 !== 'string' || !SHA512_HEX_RX.test(input.sha512)) {
      throw new JobDefinitionError('unsupported_input', 'Expected one Unreal content archive.');
    }
    return { template: template.id, templateVersion: template.version, params, inputs };
  }
  if (template.id === nodeProject.id) {
    const inputs = definition.inputs;
    const input = inputs?.[0];
    if (!Array.isArray(inputs) || inputs.length !== 1 || !input || Object.keys(input).sort().join(',') !== 'bytes,name,sha512'
      || input.name !== nodeProject.bundleName || !Number.isSafeInteger(input.bytes) || input.bytes < 1
      || input.bytes > nodeProject.maxBundleBytes || input.sha512 !== params.revision) {
      throw new JobDefinitionError('unsupported_input', 'Expected one signed job.mjs bundle of at most 32 MiB.');
    }
    return { template: template.id, templateVersion: template.version, params, inputs };
  }
  if (template.id === browserTest.id) {
    const inputs = definition.inputs;
    if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 2) {
      throw new JobDefinitionError('unsupported_input', 'Browser tests expect spec.json and optional site.zip.');
    }
    const clean = inputs.map((input) => {
      if (!input || typeof input !== 'object' || Object.keys(input).sort().join(',') !== 'bytes,name,sha512'
        || !Number.isSafeInteger(input.bytes) || !SHA512_HEX_RX.test(String(input.sha512 || ''))) {
        throw new JobDefinitionError('unsupported_input', 'Each browser test input must be {name, bytes, sha512}.');
      }
      return { name: input.name, bytes: input.bytes, sha512: input.sha512 };
    }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const spec = clean.find(i => i.name === browserTest.specInputName);
    const site = clean.find(i => i.name === browserTest.siteInputName);
    const unknown = clean.some(i => i.name !== browserTest.specInputName && i.name !== browserTest.siteInputName);
    if (unknown || !spec || spec.bytes < 2 || spec.bytes > browserTest.maxSpecBytes || spec.sha512 !== params.specSha512
      || Boolean(site) !== params.hasSiteBundle
      || (site && (site.bytes < 22 || site.bytes > browserTest.maxSiteBytes))) {
      throw new JobDefinitionError('unsupported_input', 'Browser tests expect spec.json (up to 256 KiB) and optional site.zip (up to 256 MiB).');
    }
    return { template: template.id, templateVersion: template.version, params, inputs: clean };
  }
  return { template: template.id, templateVersion: template.version, params, inputs: normalizeInputs(definition.inputs) };
}

/** Node side: the received definition must already be canonical, and match its digest. */
export function verifyReceivedDefinition(definition, digest, options) {
  const normalized = normalizeDefinition(definition, options);
  if (canonicalJson(normalized) !== canonicalJson(definition)) {
    throw new JobDefinitionError('invalid_definition', 'the definition is not in canonical form');
  }
  const actual = definitionDigest(normalized);
  if (typeof digest !== 'string' || actual !== digest) {
    throw new JobDefinitionError('digest_mismatch', 'the definition does not match its digest');
  }
  return normalized;
}

export function templateFor(definition, templates = COMPUTE_TEMPLATES) {
  return templates[definition?.template] || null;
}
