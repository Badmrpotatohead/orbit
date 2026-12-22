import { createHash, createPublicKey, verify } from 'node:crypto';
import { launchAndWait, parseResult } from './blender-common.js';
export { parseResult };

export const id = 'node.project';
export const version = 1;
export const templateKey = 'node.project@1';
export const scriptFile = 'node-worker.mjs';
export const maxRuntimeSec = 1800;
export const bundleName = 'job.mjs';
export const maxBundleBytes = 32 * 1024 * 1024;

function invalid(message) { throw Object.assign(new Error(message), { code: 'invalid_params' }); }

export function signingMessage(label, revision, allowShared) {
  return Buffer.from(JSON.stringify([templateKey, label, revision, allowShared]));
}

export function validateParams(params, { probe = false } = {}) {
  if (probe) return {};
  if (!params || Object.keys(params).sort().join(',') !== 'allowShared,input,label,projectKey,revision,signature'
    || typeof params.allowShared !== 'boolean' || typeof params.label !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,63}$/.test(params.label)
    || !/^[a-f0-9]{128}$/.test(params.revision) || !/^[a-f0-9]{64}$/.test(params.projectKey)
    || !/^[a-f0-9]{128}$/.test(params.signature) || Buffer.byteLength(JSON.stringify(params)) > 12000) {
    invalid('A Node job requires a signed project revision and up to 12 KB of JSON settings.');
  }
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(params.projectKey, 'hex').toString('base64url') }, format: 'jwk' });
  if (!verify(null, signingMessage(params.label, params.revision, params.allowShared), key, Buffer.from(params.signature, 'hex'))) invalid('Invalid project signature.');
  return params;
}

export function describeForApproval(p) {
  return { what: p.label + ' · project ' + createHash('sha256').update(p.projectKey).digest('hex').slice(0, 12) + ' · revision ' + p.revision.slice(0, 12) };
}

export function expectedOutputs() {
  return { names: ['result.json'], maxCount: 1, maxFileBytes: maxBundleBytes, maxTotalBytes: maxBundleBytes };
}

export function run(ctx) {
  const payload = ctx.probe ? { probe: true } : { input: ctx.params.input };
  return launchAndWait(ctx, { templateKey, maxRuntimeSec, argv: [ctx.scriptPath, JSON.stringify(payload)] });
}
