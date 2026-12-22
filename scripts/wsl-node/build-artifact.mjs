#!/usr/bin/env node
import { cp, chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import {
  ARCHITECTURE,
  ARTIFACT_FORMAT,
  ARTIFACT_FORMAT_VERSION,
  ELECTRON_ABI,
  ELECTRON_VERSION,
  PROTOCOL_RANGE,
  REQUIRED_RUNTIME_PACKAGES,
  RUNTIME_PACKAGES_BY_DISTRO,
  SUPPORTED_DISTROS,
  assertNativeLinuxPath,
  canonicalManifest,
  collectManifestFiles,
} from './package-contract.mjs';

const [sourceArg, dependencyRootArg, electronRootArg, outputArg] = process.argv.slice(2);
if (![sourceArg, dependencyRootArg, electronRootArg, outputArg].every(Boolean)) {
  throw new Error('usage: build-artifact.mjs <source> <production-node-modules-root> <electron-dist> <output>');
}
const source = assertNativeLinuxPath(resolve(sourceArg), 'source');
const dependencies = assertNativeLinuxPath(resolve(dependencyRootArg), 'dependency root');
const electron = assertNativeLinuxPath(resolve(electronRootArg), 'Electron runtime');
const output = assertNativeLinuxPath(resolve(outputArg), 'artifact output');
if (process.platform !== 'linux' || process.arch !== ARCHITECTURE) throw new Error('Linux x64 build host required');
if (process.versions.electron && process.versions.electron !== ELECTRON_VERSION) throw new Error('wrong Electron build runtime');

const pkg = JSON.parse(await readFile(resolve(source, 'package.json'), 'utf8'));
const artifactApplicationVersion = String(
  process.env.ORBIT_WSL_ARTIFACT_APPLICATION_VERSION || pkg.version,
).trim();
if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(artifactApplicationVersion)) {
  throw new Error('invalid artifact application version');
}
const resumeManifest = process.env.ORBIT_WSL_ARTIFACT_RESUME === '1';
if (!resumeManifest) {
await rm(output, { recursive: true, force: true });
await mkdir(resolve(output, 'app'), { recursive: true });
await cp(resolve(source, 'src'), resolve(output, 'app/src'), {
  recursive: true,
  filter: (path) => !/(?:^|[\\/])(?:dashboard\.html|dashboard\..*\.css|.*\.test\.(?:js|mjs)|__snapshots__)(?:$|[\\/])/i.test(path),
});
for (const item of ['package.json', 'package-lock.json', 'schema-version.json', 'LICENSE']) {
  await cp(resolve(source, item), resolve(output, 'app', basename(item)));
}
if (artifactApplicationVersion !== pkg.version) {
  const packaged = JSON.parse(await readFile(resolve(output, 'app/package.json'), 'utf8'));
  packaged.version = artifactApplicationVersion;
  await writeFile(resolve(output, 'app/package.json'), `${JSON.stringify(packaged, null, 2)}\n`);
}
await cp(
  resolve(source, 'electron/apollo-approval-registry.js'),
  resolve(output, 'app/electron/apollo-approval-registry.js'),
);
// The package contract is the ONE definition of the helper's shape and it is
// imported by src/ at load time (linux-helper-release-asset.js →
// linux-helper-release-state.js / publish-runner.js, wsl-helper-install-script.js)
// via `../scripts/wsl-node/package-contract.mjs`. An artifact that copied only
// src/ failed to boot on the node with ERR_MODULE_NOT_FOUND for that path.
await cp(
  resolve(source, 'scripts/wsl-node/package-contract.mjs'),
  resolve(output, 'app/scripts/wsl-node/package-contract.mjs'),
);
for (const item of ['defaults', 'assets/images/startup']) {
  await cp(resolve(source, item), resolve(output, 'app', item), { recursive: true });
}
await cp(resolve(dependencies, 'node_modules'), resolve(output, 'app/node_modules'), {
  recursive: true,
  dereference: true,
  filter: (path) => !/(?:^|[\\/])(?:\.cache|test|tests|coverage|headers?|docs|example|examples)(?:$|[\\/])/i.test(path)
    && !/(?:^|[\\/])(?:node-gyp|electron-builder)(?:$|[\\/])/i.test(path)
    && !/(?:^|[\\/])@electron[\\/]rebuild(?:$|[\\/])/i.test(path)
    && !/\.(?:map|pdb|obj|lib|exe|dll|dylib)$/i.test(path)
    && !/(?:^|[\\/])keytar(?:$|[\\/])/i.test(path),
});
await cp(electron, resolve(output, 'runtime/electron'), { recursive: true, dereference: true });
await cp(resolve(source, 'scripts/wsl-node/credential-broker.py'), resolve(output, 'broker/credential-broker.py'));
await chmod(resolve(output, 'broker/credential-broker.py'), 0o755);
await cp(resolve(source, 'scripts/wsl-node/orbit-node-launcher'), resolve(output, 'service/orbit-node'));
await cp(resolve(source, 'scripts/wsl-node/orbit-node.service'), resolve(output, 'service/orbit-node.service'));
await cp(resolve(source, 'scripts/wsl-node/orbit-credential-broker.service'), resolve(output, 'service/orbit-credential-broker.service'));
await cp(resolve(source, 'scripts/wsl-node/orbit-node-updater.service'), resolve(output, 'service/orbit-node-updater.service'));
await cp(resolve(source, 'scripts/wsl-node/orbit-node-updater.path'), resolve(output, 'service/orbit-node-updater.path'));
await cp(resolve(source, 'scripts/wsl-node/orbit-node-update-worker.mjs'), resolve(output, 'updater/orbit-node-update-worker.mjs'));
await cp(resolve(source, 'scripts/wsl-node/orbit-node-recover'), resolve(output, 'updater/orbit-node-recover'));
await cp(resolve(source, 'scripts/wsl-node/orbit-node-admin.sh'), resolve(output, 'admin/orbit-node-admin.sh'));
await cp(resolve(source, 'scripts/wsl-node/verify-package.py'), resolve(output, 'admin/verify-package.py'));
// The connect prep runs as the orbit-node user under the installed runtime and
// imports app/src/wsl-helper-connect.js, so an upgraded helper carries both.
await cp(resolve(source, 'scripts/wsl-node/connect-node.mjs'), resolve(output, 'admin/connect-node.mjs'));
await chmod(resolve(output, 'service/orbit-node'), 0o755);
await chmod(resolve(output, 'admin/orbit-node-admin.sh'), 0o755);
await chmod(resolve(output, 'admin/verify-package.py'), 0o755);
await chmod(resolve(output, 'admin/connect-node.mjs'), 0o755);
await chmod(resolve(output, 'updater/orbit-node-update-worker.mjs'), 0o755);
await chmod(resolve(output, 'updater/orbit-node-recover'), 0o755);
}

const manifest = {
  format: ARTIFACT_FORMAT,
  formatVersion: ARTIFACT_FORMAT_VERSION,
  applicationVersion: artifactApplicationVersion,
  protocolRange: PROTOCOL_RANGE,
  runtimeVersion: `Electron ${ELECTRON_VERSION}`,
  electronVersion: ELECTRON_VERSION,
  electronAbi: ELECTRON_ABI,
  architecture: ARCHITECTURE,
  supportedDistros: SUPPORTED_DISTROS,
  requiredRuntimePackages: REQUIRED_RUNTIME_PACKAGES,
  runtimePackagesByDistro: RUNTIME_PACKAGES_BY_DISTRO,
  updatePolicy: {
    manifestVersion: 1,
    signatureAlgorithm: 'ed25519',
    signatureEnforced: true,
    approvedReleaseOrigin: 'https://releases.sivants.com',
    minimumInstallerVersion: '1.0.0',
    schemaCompatibility: 'additive-compatible',
  },
  files: await collectManifestFiles(output),
};
await writeFile(resolve(output, 'manifest.json'), canonicalManifest(manifest), { mode: 0o644 });
process.stdout.write(`${JSON.stringify({ output, version: artifactApplicationVersion, files: manifest.files.length })}\n`);
