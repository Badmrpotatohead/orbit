import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { isAbsolute, posix, relative, resolve } from 'node:path';

export const ARTIFACT_FORMAT = 'orbit-wsl-node-package';
export const ARTIFACT_FORMAT_VERSION = 1;
export const ELECTRON_VERSION = '33.4.11';
export const ELECTRON_ABI = '130';
export const ARCHITECTURE = 'x64';
export const PROTOCOL_RANGE = Object.freeze({ min: 1, max: 1 });
export const SUPPORTED_DISTROS = Object.freeze(['Ubuntu 22.04', 'Ubuntu 24.04']);
export const REQUIRED_RUNTIME_PACKAGES = Object.freeze([
  'ca-certificates',
  'libdrm2',
  'libgbm1',
  'libnss3',
  'python3',
  'python3-cryptography',
]);
export const RUNTIME_PACKAGES_BY_DISTRO = Object.freeze({
  'Ubuntu 22.04': Object.freeze([
    ...REQUIRED_RUNTIME_PACKAGES,
    'libasound2',
    'libatk-bridge2.0-0',
    'libatk1.0-0',
    'libcups2',
    'libgtk-3-0',
  ]),
  'Ubuntu 24.04': Object.freeze([
    ...REQUIRED_RUNTIME_PACKAGES,
    'libasound2t64',
    'libatk-bridge2.0-0t64',
    'libatk1.0-0t64',
    'libcups2t64',
    'libgtk-3-0t64',
  ]),
});
export const FORBIDDEN_PATH_PATTERNS = Object.freeze([
  /(^|\/)(?:test|tests|coverage|\.cache|headers?)(\/|$)/i,
  /(^|\/)(?:gcc|g\+\+|clang|make)(?:\.exe)?$/i,
  /\.(?:map|pdb|obj|lib|exe|dll|dylib)$/i,
  /(^|\/)(?:win32|darwin|macos)(\/|$)/i,
  /(^|\/)(?:node-gyp|electron-builder|@electron\/rebuild)(\/|$)/i,
  /(^|\/)(?:dashboard\.html|electron\/main\.js)$/,
  /gate-b2a/i,
  /(?:^|\/)vault-key$/,
]);

export function assertNativeLinuxPath(value, label = 'path') {
  const path = String(value || '').replaceAll('\\', '/');
  if (!path.startsWith('/') || /^\/mnt\/[a-z](?:\/|$)/i.test(path) || path.startsWith('//')) {
    throw new Error(`${label} must use native Linux storage`);
  }
  return path;
}

export function validateManifestMetadata(manifest, {
  architecture = ARCHITECTURE,
  electronAbi = ELECTRON_ABI,
  protocol = PROTOCOL_RANGE,
} = {}) {
  if (manifest?.format !== ARTIFACT_FORMAT || manifest?.formatVersion !== ARTIFACT_FORMAT_VERSION) throw new Error('unsupported artifact format');
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.applicationVersion || '')) throw new Error('invalid application version');
  if (manifest.architecture !== architecture) throw new Error('wrong architecture');
  if (manifest.electronVersion !== ELECTRON_VERSION || String(manifest.electronAbi) !== electronAbi) throw new Error('wrong Electron ABI');
  if (manifest.protocolRange?.min > protocol.max || manifest.protocolRange?.max < protocol.min) throw new Error('unsupported protocol package');
  if (JSON.stringify(manifest.runtimePackagesByDistro) !== JSON.stringify(RUNTIME_PACKAGES_BY_DISTRO)) throw new Error('unsupported runtime package matrix');
  if (!Array.isArray(manifest.files) || !manifest.files.length) throw new Error('empty artifact');
  return true;
}

// New-project scaffold templates (#8644 flow tests) live under a `tests/`
// folder by design: Orbit copies them into the user's project. They are
// template text, not Orbit's own tests, so only the test-folder rule is
// lifted there; every other forbidden pattern still applies.
const TEST_FOLDER_PATTERN = FORBIDDEN_PATH_PATTERNS[0];
const SCAFFOLD_TEMPLATE_ROOT = 'app/defaults/project/';

function forbiddenPath(path) {
  return FORBIDDEN_PATH_PATTERNS.some(pattern => pattern.test(path)
    && !(pattern === TEST_FOLDER_PATTERN && path.startsWith(SCAFFOLD_TEMPLATE_ROOT)));
}

function safeRelative(path) {
  if (!path || isAbsolute(path) || path.includes('\\') || path.split('/').includes('..')) throw new Error(`unsafe manifest path: ${path}`);
  if (forbiddenPath(path)) throw new Error(`forbidden artifact path: ${path}`);
  return path;
}

async function sha256(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

export async function collectManifestFiles(root) {
  const output = [];
  async function walk(directory) {
    for (const name of (await readdir(directory)).sort()) {
      const absolute = resolve(directory, name);
      const path = relative(root, absolute).replaceAll('\\', '/');
      if (path === 'manifest.json') continue;
      safeRelative(path);
      const info = await lstat(absolute);
      if (info.isSymbolicLink()) throw new Error(`artifact payload may not contain symlink: ${path}`);
      if (info.isDirectory()) {
        await walk(absolute);
      } else if (info.isFile()) {
        output.push({
          path,
          mode: info.mode & 0o777,
          size: info.size,
          sha256: await sha256(absolute),
        });
      } else {
        throw new Error(`unsupported artifact entry: ${path}`);
      }
    }
  }
  await walk(resolve(root));
  return output.sort((a, b) => a.path.localeCompare(b.path));
}

export async function verifyArtifact(root, options = {}) {
  assertNativeLinuxPath(root, 'artifact root');
  const manifest = JSON.parse(await readFile(resolve(root, 'manifest.json'), 'utf8'));
  validateManifestMetadata(manifest, options);
  const packagedApplication = JSON.parse(await readFile(resolve(root, 'app/package.json'), 'utf8'));
  if (packagedApplication.version !== manifest.applicationVersion) throw new Error('application version binding mismatch');
  const actual = await collectManifestFiles(root);
  if (JSON.stringify(actual) !== JSON.stringify(manifest.files)) throw new Error('artifact manifest digest mismatch');
  if (options.signatureEnforced === true) {
    if (!options.verifySignature || !manifest.signature) throw new Error('production signature trust material unavailable');
    if (!await options.verifySignature(manifest)) throw new Error('artifact signature invalid');
  }
  return manifest;
}

export function canonicalManifest(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}
