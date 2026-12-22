import { lstat, readlink } from 'node:fs/promises';
import { sep } from 'node:path';

import { isCredentialBearingProjectPath } from './project-credential-guard.js';

const SLASH = 0x2f;
const BACKSLASH = 0x5c;
const DOT = Buffer.from('.');
const DOT_DOT = Buffer.from('..');
const SAFE_ENV_TEMPLATES = [
  Buffer.from('.env.example'),
  Buffer.from('.env.sample'),
  Buffer.from('.env.template'),
];
const EXCLUDED_COMPONENTS = [
  '.git', 'node_modules', 'dist', 'build', 'out', '.next', 'coverage',
  '.cache', 'target', '.aws', '.azure', '.gcloud', '.kube',
].map(value => Buffer.from(value));
const PRIVATE_KEY_NAMES = [
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', '.netrc', '.npmrc', '.pypirc',
].map(value => Buffer.from(value));
const PROVIDER_CREDENTIAL_NAMES = [
  'credentials.json', 'secrets.json', 'auth.json',
  'application_default_credentials.json',
].map(value => Buffer.from(value));
const OS_METADATA_NAMES = ['.ds_store', 'thumbs.db', 'desktop.ini']
  .map(value => Buffer.from(value));

function asBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError('Git paths must remain byte buffers');
}

export function normalizeGitPathBytes(value) {
  const source = asBuffer(value);
  const normalized = Buffer.from(source);
  for (let index = 0; index < normalized.length; index += 1) {
    if (normalized[index] === BACKSLASH) normalized[index] = SLASH;
  }
  let start = normalized.length >= 2 && normalized[0] === 0x2e && normalized[1] === SLASH ? 2 : 0;
  let end = normalized.length;
  while (end > start && normalized[end - 1] === SLASH) end -= 1;
  return normalized.subarray(start, end);
}

function asciiLower(value) {
  const lowered = Buffer.from(value);
  for (let index = 0; index < lowered.length; index += 1) {
    if (lowered[index] >= 0x41 && lowered[index] <= 0x5a) lowered[index] += 0x20;
  }
  return lowered;
}

function splitPath(value) {
  const parts = [];
  let start = 0;
  for (let index = 0; index <= value.length; index += 1) {
    if (index === value.length || value[index] === SLASH) {
      if (index > start) parts.push(value.subarray(start, index));
      start = index + 1;
    }
  }
  return parts;
}

function equalsAny(value, choices) {
  return choices.some(choice => value.equals(choice));
}

function startsWith(value, prefix) {
  return value.length >= prefix.length && value.subarray(0, prefix.length).equals(prefix);
}

function endsWith(value, suffix) {
  return value.length >= suffix.length
    && value.subarray(value.length - suffix.length).equals(suffix);
}

function includesBytes(value, needle) {
  return value.indexOf(needle) !== -1;
}

function extensionIsSensitive(basename) {
  return ['.pem', '.key', '.p12', '.pfx', '.db', '.sqlite', '.sqlite3', '.mdb']
    .some(extension => endsWith(basename, Buffer.from(extension)));
}

function credentialishName(basename) {
  const hasMarker = ['token', 'secret', 'credential', 'service-account', 'service_account', 'firebase-adminsdk']
    .some(marker => includesBytes(basename, Buffer.from(marker)));
  if (!hasMarker) return false;
  if (!basename.includes(0x2e)) return true;
  return ['.json', '.txt', '.yaml', '.yml', '.toml', '.config']
    .some(extension => endsWith(basename, Buffer.from(extension)));
}

export function classifyProjectGitPath(pathBytes) {
  const normalized = normalizeGitPathBytes(pathBytes);
  if (normalized.length === 0 || normalized.includes(0)) {
    return { unsafe: true, category: 'invalid_path' };
  }
  if (isCredentialBearingProjectPath(normalized)) {
    return { unsafe: true, category: 'orbit_credentials' };
  }

  const parts = splitPath(asciiLower(normalized));
  if (parts.some(part => part.equals(DOT_DOT))) {
    return { unsafe: true, category: 'path_escape' };
  }
  if (parts.some(part => equalsAny(part, EXCLUDED_COMPONENTS))) {
    return { unsafe: true, category: 'generated_or_provider' };
  }
  const basename = parts.at(-1) || Buffer.alloc(0);
  if (
    (basename.equals(Buffer.from('.env')) || startsWith(basename, Buffer.from('.env.')))
    && !equalsAny(basename, SAFE_ENV_TEMPLATES)
  ) {
    return { unsafe: true, category: 'environment' };
  }
  if (equalsAny(basename, PRIVATE_KEY_NAMES) || extensionIsSensitive(basename)) {
    return { unsafe: true, category: 'private_key_or_database' };
  }
  if (equalsAny(basename, PROVIDER_CREDENTIAL_NAMES) || credentialishName(basename)) {
    return { unsafe: true, category: 'credentials' };
  }
  if (equalsAny(basename, OS_METADATA_NAMES)) {
    return { unsafe: true, category: 'os_metadata' };
  }
  return { unsafe: false, category: null };
}

function isAbsoluteTarget(target) {
  if (target.length === 0) return false;
  if (target[0] === SLASH || target[0] === BACKSLASH) return true;
  return target.length >= 3
    && ((target[0] >= 0x41 && target[0] <= 0x5a) || (target[0] >= 0x61 && target[0] <= 0x7a))
    && target[1] === 0x3a
    && (target[2] === SLASH || target[2] === BACKSLASH);
}

function resolveLexicalTarget(candidate, target) {
  const base = splitPath(normalizeGitPathBytes(candidate));
  base.pop();
  for (const part of splitPath(normalizeGitPathBytes(target))) {
    if (part.equals(DOT)) continue;
    if (part.equals(DOT_DOT)) {
      if (base.length === 0) return { escaped: true, path: null };
      base.pop();
    } else {
      base.push(part);
    }
  }
  return { escaped: false, path: Buffer.concat(base.flatMap((part, index) => (
    index === 0 ? [part] : [Buffer.from('/'), part]
  ))) };
}

export function projectPathFromBytes(projectRoot, pathBytes) {
  const platformPath = Buffer.from(normalizeGitPathBytes(pathBytes));
  if (sep !== '/') {
    const separator = Buffer.from(sep)[0];
    for (let index = 0; index < platformPath.length; index += 1) {
      if (platformPath[index] === SLASH) platformPath[index] = separator;
    }
  }
  return Buffer.concat([Buffer.from(projectRoot), Buffer.from(sep), platformPath]);
}

export async function inspectProjectGitCandidate(projectRoot, pathBytes, {
  lstatPath = lstat,
  readlinkPath = readlink,
} = {}) {
  const policy = classifyProjectGitPath(pathBytes);
  if (policy.unsafe) return policy;

  let stat;
  try {
    stat = await lstatPath(projectPathFromBytes(projectRoot, pathBytes));
  } catch (error) {
    if (error?.code === 'ENOENT') return policy;
    throw error;
  }
  if (!stat.isSymbolicLink()) return policy;

  const targetValue = await readlinkPath(projectPathFromBytes(projectRoot, pathBytes), { encoding: 'buffer' });
  const target = asBuffer(targetValue);
  if (isAbsoluteTarget(target)) return { unsafe: true, category: 'symlink_absolute' };
  const resolved = resolveLexicalTarget(pathBytes, target);
  if (resolved.escaped) return { unsafe: true, category: 'symlink_escape' };
  const targetPolicy = classifyProjectGitPath(resolved.path);
  return targetPolicy.unsafe
    ? { unsafe: true, category: 'symlink_excluded' }
    : policy;
}
