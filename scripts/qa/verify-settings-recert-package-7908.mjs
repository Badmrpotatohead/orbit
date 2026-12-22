#!/usr/bin/env node
// Read-only package provenance check. --write-identity only writes beside the artifact.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const asar = require('@electron/asar');
const args = process.argv.slice(2);
const value = (name) => {
  const index = args.indexOf(name);
  return index < 0 ? null : args[index + 1];
};
const source = resolve(value('--source') || '.');
const artifact = resolve(value('--artifact') || join(source, 'dist', 'win-unpacked'));
const writeIdentity = args.includes('--write-identity');
const git = (...gitArgs) => execFileSync('git', gitArgs, { cwd: source, encoding: 'utf8' }).trim();
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fail = (message) => { throw new Error(message); };

const dirty = spawnSync('git', ['diff', '--quiet', 'HEAD', '--', 'src', 'electron', 'scripts'], { cwd: source });
if (dirty.status !== 0) fail('Tracked packaged source differs from source HEAD.');
const sourceCommit = git('rev-parse', 'HEAD');
const sourceTree = git('rev-parse', 'HEAD^{tree}');
const tracked = new Set(git('ls-files', '--', 'src', 'electron', 'scripts').split(/\r?\n/).filter(Boolean));
const asarPath = join(artifact, 'resources', 'app.asar');
const exePath = join(artifact, 'Orbit by Sivants.exe');
const entries = asar.listPackage(asarPath)
  .map((name) => name.replace(/^[/\\]/, '').replaceAll('\\', '/'))
  .filter((name) => /^(src|electron|scripts)\//.test(name));
let matchedTrackedFiles = 0;
const mismatches = [];
const generated = [];
for (const path of entries) {
  let packaged;
  try { packaged = asar.extractFile(asarPath, path); } catch { continue; } // directory
  if (!tracked.has(path)) { generated.push(path); continue; }
  const sourceBytes = readFileSync(join(source, path));
  if (sha256(packaged) !== sha256(sourceBytes)) mismatches.push(path);
  else matchedTrackedFiles += 1;
}
if (mismatches.length) fail(`Packaged tracked source differs from HEAD: ${mismatches.slice(0, 12).join(', ')}`);
for (const required of [
  'electron/main.js', 'src/modules/settings.js', 'src/modules/settings-search-index.js',
  'src/routes/settings.js', 'src/provider-cli-check-policy.js',
]) {
  if (!entries.includes(required)) fail(`Required source is absent from app.asar: ${required}`);
}
if (matchedTrackedFiles < 1000) fail(`Too few tracked source files matched: ${matchedTrackedFiles}`);
const version = JSON.parse(asar.extractFile(asarPath, 'package.json').toString('utf8')).version;
const files = [];
function inventory(directory, prefix = '') {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (relative === 'settings-recert-7908-identity.json') continue;
    const full = join(directory, entry.name);
    if (lstatSync(full).isSymbolicLink()) fail(`Artifact contains a link: ${relative}`);
    if (entry.isDirectory()) inventory(full, relative);
    else if (entry.isFile()) files.push({ path: relative, sha256: sha256(readFileSync(full)) });
    else fail(`Artifact contains a non-file entry: ${relative}`);
  }
}
inventory(artifact);
files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const identity = {
  prompt: '#7908', sourceCommit, sourceTree, version, matchedTrackedFiles,
  generatedUntrackedFiles: generated.filter((path) => !path.endsWith('/')),
  exeSha256: sha256(readFileSync(exePath)),
  asarSha256: sha256(readFileSync(asarPath)),
  files,
};
if (writeIdentity) {
  writeFileSync(join(artifact, 'settings-recert-7908-identity.json'), `${JSON.stringify(identity, null, 2)}\n`);
} else {
  const recorded = JSON.parse(readFileSync(join(artifact, 'settings-recert-7908-identity.json'), 'utf8'));
  if (JSON.stringify(recorded) !== JSON.stringify(identity)) fail('Recorded artifact identity differs from package/source inventory.');
}
process.stdout.write(`${JSON.stringify({
  prompt: identity.prompt, sourceCommit, sourceTree, version, matchedTrackedFiles,
  generatedUntrackedFiles: identity.generatedUntrackedFiles,
  exeSha256: identity.exeSha256, asarSha256: identity.asarSha256,
  artifactFiles: files.length,
  identitySha256: sha256(readFileSync(join(artifact, 'settings-recert-7908-identity.json'))),
}, null, 2)}\n`);
