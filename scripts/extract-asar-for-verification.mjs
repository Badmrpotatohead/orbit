import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, isAbsolute, normalize } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const asar = require('@electron/asar');

// afterPack deliberately removes these foreign native binaries from the unpacked
// tree. Their ASAR entries remain, but no current-platform loader selects them.
function intentionallyPruned(file, platform, arch) {
  if (platform !== 'win32' || !['x64', 'arm64', 'ia32'].includes(arch)) return false;
  const prebuild = file.match(/^node_modules\/node-pty\/prebuilds\/(win32|darwin|linux)-(x64|arm64|ia32)\//);
  if (prebuild) return prebuild[1] !== platform || prebuild[2] !== arch;
  const conpty = file.match(/^node_modules\/node-pty\/third_party\/conpty\/[^/]+\/win10-(x64|arm64|ia32)\//);
  if (conpty) return conpty[1] !== arch;
  const clipboard = file.match(/^node_modules\/clipboardy\/fallbacks\/windows\/clipboard_(x86_64|aarch64|i686)\.exe$/);
  return Boolean(clipboard && clipboard[1] !== { x64: 'x86_64', arm64: 'aarch64', ia32: 'i686' }[arch]);
}

export function extractForVerification(archive, destination, { platform = process.platform, arch = process.arch } = {}) {
  let pruned = 0;
  for (const entry of asar.listPackage(archive)) {
    const file = entry.replace(/^[\\/]/, '').replace(/\\/g, '/');
    const output = join(destination, file);
    const rel = relative(destination, output);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`Unsafe ASAR path: ${file}`);
    const nativePath = normalize(file);
    const info = asar.statFile(archive, nativePath);
    if ('files' in info) continue;
    if (info.unpacked && !existsSync(join(`${archive}.unpacked`, file)) && intentionallyPruned(file, platform, arch)) {
      pruned++;
      continue;
    }
    // Every other missing file remains fatal, including current-architecture natives.
    const content = asar.extractFile(archive, nativePath);
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, content);
  }
  return { pruned };
}
