import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { inflateRawSync } from 'node:zlib';

import { buildChildEnv, spawnAgent } from './spawn-helpers.js';
import { runGitInWorker } from './git-executor.js';

const VERIFIED_UPLOAD_GATES = new WeakSet();
const NATIVE_SOURCE_EXTENSIONS = new Set(['.swift', '.m', '.mm', '.java', '.kt']);

function normalizeRelativePath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function pathInside(root, candidate) {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function safeProjectPath(projectRoot, relativePath, field) {
  const normalized = normalizeRelativePath(relativePath);
  if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) {
    throw new Error(`${field} must be a non-empty project-relative path without '..'.`);
  }
  const absolute = resolve(projectRoot, normalized);
  if (!pathInside(projectRoot, absolute)) throw new Error(`${field} resolves outside the project root.`);
  return absolute;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function readPackage(projectRoot) {
  return readJson(join(projectRoot, 'package.json')) || {};
}

function readCapacitorWebDir(projectRoot) {
  const json = readJson(join(projectRoot, 'capacitor.config.json'));
  if (typeof json?.webDir === 'string' && json.webDir.trim()) return json.webDir.trim();
  for (const name of ['capacitor.config.ts', 'capacitor.config.js']) {
    const path = join(projectRoot, name);
    if (!existsSync(path)) continue;
    try {
      const match = readFileSync(path, 'utf8').match(/\bwebDir\s*:\s*['"]([^'"]+)['"]/);
      if (match?.[1]) return match[1];
    } catch {}
  }
  return 'dist';
}

function walkFiles(root, current = root, files = []) {
  if (!existsSync(current)) return files;
  for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const absolute = join(current, entry.name);
    if (entry.isDirectory()) walkFiles(root, absolute, files);
    else if (entry.isFile()) files.push({ absolute, relativePath: normalizeRelativePath(relative(root, absolute)) });
  }
  return files;
}

export function hashDirectory(root, { exclude = [] } = {}) {
  const excluded = new Set(exclude.map(normalizeRelativePath));
  const files = walkFiles(root)
    .filter(file => !excluded.has(file.relativePath))
    .map(file => {
      const content = readFileSync(file.absolute);
      return { path: file.relativePath, size: content.length, sha256: sha256(content) };
    });
  const digest = sha256(Buffer.from(files.map(file => `${file.path}\0${file.size}\0${file.sha256}`).join('\n')));
  return { digest, files };
}

function compareManifests(expected, actual, label) {
  const actualByPath = new Map(actual.files.map(file => [file.path, file]));
  for (const file of expected.files) {
    const generated = actualByPath.get(file.path);
    if (!generated) throw new Error(`${label} is stale: missing '${file.path}'.`);
    if (generated.size !== file.size || generated.sha256 !== file.sha256) {
      throw new Error(`${label} is stale: '${file.path}' does not match the web output built for this release.`);
    }
  }
}

function normalizeNativeFiles(value) {
  if (!Array.isArray(value)) return [];
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object') throw new Error(`nativeFiles[${index}] must be an object.`);
    const source = normalizeRelativePath(entry.source);
    const destination = normalizeRelativePath(entry.destination);
    if (!source || !destination) throw new Error(`nativeFiles[${index}] requires source and destination.`);
    return {
      source,
      destination,
      sync: entry.sync === true,
      compilationInput: entry.compilationInput !== false,
      binarySymbols: normalizeStringArray(entry.binarySymbols || entry.binary_symbols, `nativeFiles[${index}].binarySymbols`),
    };
  });
}

function normalizeStringArray(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`${field} must be an array of non-empty strings.`);
  }
  return [...new Set(value.map(item => item.trim()))];
}

export function resolveMobileReleaseContract({ projectRoot, projectConfig = {}, targetConfig = {}, platform }) {
  if (platform !== 'ios' && platform !== 'android') throw new Error(`Unsupported mobile release platform '${platform}'.`);
  const platformConfig = projectConfig?.mobile?.[platform] || {};
  const declared = platformConfig.release_integrity || platformConfig.releaseIntegrity || targetConfig.releaseIntegrity || {};
  const pkg = readPackage(projectRoot);
  const scripts = pkg?.scripts || {};
  const scriptName = `cap-sync-${platform}`;
  const explicitPreparation = declared.prepareCommand || declared.prepare_command || platformConfig.prepare_command || null;
  const preparationCommand = explicitPreparation
    || (typeof scripts[scriptName] === 'string' && scripts[scriptName].trim() ? `npm run ${scriptName}` : `npx cap sync ${platform}`);
  const webOutputDir = declared.webOutputDir || declared.web_output_dir || readCapacitorWebDir(projectRoot);
  const generatedWebDir = declared.generatedWebDir || declared.generated_web_dir
    || (platform === 'ios' ? 'ios/App/App/public' : 'android/app/src/main/assets/public');
  return {
    platform,
    webBuildCommand: declared.webBuildCommand || declared.web_build_command || 'npm run build',
    preparationCommand,
    preparationSource: explicitPreparation ? 'configured' : (preparationCommand === `npm run ${scriptName}` ? 'package-script' : 'capacitor-default'),
    stampCommand: declared.stampCommand || declared.stamp_command || null,
    webOutputDir: normalizeRelativePath(webOutputDir),
    generatedWebDir: normalizeRelativePath(generatedWebDir),
    nativeFiles: normalizeNativeFiles(declared.nativeFiles || declared.native_files),
    entitlements: normalizeStringArray(declared.entitlements, 'entitlements'),
    frameworks: normalizeStringArray(declared.frameworks, 'frameworks'),
    xcodeProject: normalizeRelativePath(declared.xcodeProject || declared.xcode_project || 'ios/App/App.xcodeproj/project.pbxproj'),
    iosAppName: String(declared.iosAppName || declared.ios_app_name || 'App').trim(),
  };
}

async function defaultCommandRunner(command, { projectRoot, label, env = {}, onLine = null } = {}) {
  const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-lc', command];
  const result = await spawnAgent({
    cmd: shell,
    args,
    cwd: projectRoot,
    projectRoot,
    env: { ...buildChildEnv(), ...env },
    timeoutMs: 1_800_000,
    label,
    onStdout: chunk => onLine?.(chunk.toString('utf8')),
    onStderr: chunk => onLine?.(chunk.toString('utf8')),
  });
  if (result.code !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim();
    throw new Error(`${label} failed with exit code ${result.code}${detail ? `: ${detail}` : ''}`);
  }
  return result;
}

async function getSourceCommit(projectRoot) {
  try {
    const result = await runGitInWorker(projectRoot, ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
      label: 'mobile-release-provenance',
    });
    if (result.status === 0 && String(result.stdout || '').trim()) return String(result.stdout).trim();
  } catch {
    // Fall through to the filesystem-only fallback used by minimal fixtures.
  }
  try {
    const head = readFileSync(join(projectRoot, '.git', 'HEAD'), 'utf8').trim();
    if (!head.startsWith('ref: ')) return head;
    return readFileSync(join(projectRoot, '.git', head.slice(5)), 'utf8').trim();
  } catch {
    return 'unknown';
  }
}

function synchronizeNativeFiles(projectRoot, nativeFiles) {
  for (const rule of nativeFiles) {
    const source = safeProjectPath(projectRoot, rule.source, 'nativeFiles.source');
    const destination = safeProjectPath(projectRoot, rule.destination, 'nativeFiles.destination');
    if (!existsSync(source)) throw new Error(`Canonical native source '${rule.source}' is missing.`);
    if (rule.sync) {
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(source, destination);
    }
  }
}

function verifyNativeFiles(projectRoot, contract) {
  const xcodeProjectPath = contract.platform === 'ios'
    ? safeProjectPath(projectRoot, contract.xcodeProject, 'xcodeProject')
    : null;
  const xcodeProject = xcodeProjectPath && existsSync(xcodeProjectPath) ? readFileSync(xcodeProjectPath, 'utf8') : '';
  for (const rule of contract.nativeFiles) {
    const source = safeProjectPath(projectRoot, rule.source, 'nativeFiles.source');
    const destination = safeProjectPath(projectRoot, rule.destination, 'nativeFiles.destination');
    if (!existsSync(destination)) throw new Error(`Generated native file '${rule.destination}' is missing; expected canonical '${rule.source}'.`);
    const sourceHash = sha256(readFileSync(source));
    const destinationHash = sha256(readFileSync(destination));
    if (sourceHash !== destinationHash) {
      throw new Error(`Generated native file '${rule.destination}' is stale and does not match canonical '${rule.source}'.`);
    }
    if (!rule.compilationInput || !NATIVE_SOURCE_EXTENSIONS.has(extname(rule.destination).toLowerCase())) continue;
    if (contract.platform === 'ios') {
      if (!xcodeProject) throw new Error(`Xcode project '${contract.xcodeProject}' is missing; cannot verify Sources build phase membership.`);
      const fileName = basename(rule.destination);
      const sourcesSection = xcodeProject.match(/\/\* Begin PBXSourcesBuildPhase section \*\/[\s\S]*?\/\* End PBXSourcesBuildPhase section \*\//)?.[0] || '';
      if (!sourcesSection.includes(fileName)) {
        throw new Error(`Declared iOS native file '${fileName}' is absent from the Xcode Sources build phase.`);
      }
    } else if (!/android\/app\/src\/(?:main|[^/]+)\/(?:java|kotlin)\//.test(normalizeRelativePath(rule.destination))) {
      throw new Error(`Declared Android native file '${rule.destination}' is outside Gradle's app source-set compilation inputs.`);
    }
  }
}

function replaceOrThrow(text, pattern, replacement, field) {
  if (!pattern.test(text)) throw new Error(`Could not stamp ${field}; the expected native setting was not found after synchronization.`);
  return text.replace(pattern, replacement);
}

export async function stampMobileVersion({ projectRoot, contract, version, buildNumber, runCommand = defaultCommandRunner, onLine = null }) {
  if (contract.stampCommand) {
    await runCommand(contract.stampCommand, {
      projectRoot,
      label: `${contract.platform} version stamping`,
      env: { ORBIT_RELEASE_VERSION: String(version || ''), ORBIT_RELEASE_BUILD_NUMBER: String(buildNumber || '') },
      onLine,
    });
    return;
  }
  if (!version && buildNumber == null) return;
  if (contract.platform === 'android') {
    const candidates = ['android/app/build.gradle', 'android/app/build.gradle.kts'];
    const path = candidates.map(candidate => join(projectRoot, candidate)).find(existsSync);
    if (!path) throw new Error('Could not stamp Android version: app build.gradle(.kts) is missing.');
    let text = readFileSync(path, 'utf8');
    if (version) text = replaceOrThrow(text, /\bversionName\s*(?:=\s*)?["'][^"']+["']/, `versionName ${path.endsWith('.kts') ? '= ' : ''}"${version}"`, 'Android versionName');
    if (buildNumber !== undefined && buildNumber !== null) text = replaceOrThrow(text, /\bversionCode\s*(?:=\s*)?\d+/, `versionCode ${path.endsWith('.kts') ? '= ' : ''}${buildNumber}`, 'Android versionCode');
    writeFileSync(path, text, 'utf8');
    return;
  }
  const projectPath = safeProjectPath(projectRoot, contract.xcodeProject, 'xcodeProject');
  let text = readFileSync(projectPath, 'utf8');
  if (version) text = replaceOrThrow(text, /MARKETING_VERSION\s*=\s*[^;]+;/g, `MARKETING_VERSION = ${version};`, 'iOS MARKETING_VERSION');
  if (buildNumber !== undefined && buildNumber !== null) text = replaceOrThrow(text, /CURRENT_PROJECT_VERSION\s*=\s*[^;]+;/g, `CURRENT_PROJECT_VERSION = ${buildNumber};`, 'iOS CURRENT_PROJECT_VERSION');
  writeFileSync(projectPath, text, 'utf8');
}

function readZipEntries(archivePath) {
  const archive = readFileSync(archivePath);
  let eocd = -1;
  for (let offset = archive.length - 22; offset >= Math.max(0, archive.length - 65_557); offset -= 1) {
    if (archive.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0) throw new Error(`Artifact '${basename(archivePath)}' is not a readable zip archive.`);
  const count = archive.readUInt16LE(eocd + 10);
  let cursor = archive.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let index = 0; index < count; index += 1) {
    if (archive.readUInt32LE(cursor) !== 0x02014b50) throw new Error('Artifact zip central directory is malformed.');
    const method = archive.readUInt16LE(cursor + 10);
    const compressedSize = archive.readUInt32LE(cursor + 20);
    const nameLength = archive.readUInt16LE(cursor + 28);
    const extraLength = archive.readUInt16LE(cursor + 30);
    const commentLength = archive.readUInt16LE(cursor + 32);
    const localOffset = archive.readUInt32LE(cursor + 42);
    const name = normalizeRelativePath(archive.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8'));
    if (!name.endsWith('/')) {
      const localNameLength = archive.readUInt16LE(localOffset + 26);
      const localExtraLength = archive.readUInt16LE(localOffset + 28);
      const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
      const compressed = archive.subarray(dataOffset, dataOffset + compressedSize);
      const content = method === 0 ? Buffer.from(compressed) : (method === 8 ? inflateRawSync(compressed) : null);
      if (content) entries.set(name, content);
    }
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function artifactWebPrefix(platform, entries) {
  if (platform === 'ios') {
    const provenance = [...entries.keys()].find(name => /Payload\/[^/]+\.app\/public\/.orbit\/release-provenance\.json$/.test(name));
    return provenance ? provenance.slice(0, -'.orbit/release-provenance.json'.length) : null;
  }
  for (const candidate of ['base/assets/public/', 'assets/public/']) {
    if (entries.has(`${candidate}.orbit/release-provenance.json`)) return candidate;
  }
  return null;
}

function verifyArtifactWebAssets(entries, prefix, expectedManifest) {
  for (const file of expectedManifest.files) {
    const content = entries.get(`${prefix}${file.path}`);
    if (!content) throw new Error(`Packaged artifact is stale: current web asset '${file.path}' is missing.`);
    if (content.length !== file.size || sha256(content) !== file.sha256) {
      throw new Error(`Packaged artifact is stale: web asset '${file.path}' does not match this release build.`);
    }
  }
}

async function inspectIosSecurity({ artifactPath, contract, runInspectionCommand }) {
  if (typeof runInspectionCommand === 'function') return runInspectionCommand({ artifactPath, contract });
  if (process.platform !== 'darwin') {
    throw new Error('Signed iOS entitlement verification requires macOS codesign/security tools.');
  }
  const scratch = mkdtempSync(join(tmpdir(), 'orbit-ipa-verify-'));
  try {
    await defaultCommandRunner(`ditto -x -k "${artifactPath.replaceAll('"', '\\"')}" "${scratch.replaceAll('"', '\\"')}"`, { projectRoot: scratch, label: 'extract signed IPA' });
    const appPath = join(scratch, 'Payload', `${contract.iosAppName}.app`);
    const entitlements = await defaultCommandRunner(`codesign -d --entitlements :- "${appPath.replaceAll('"', '\\"')}"`, { projectRoot: scratch, label: 'inspect signed app entitlements' });
    const provisioning = await defaultCommandRunner(`security cms -D -i "${join(appPath, 'embedded.mobileprovision').replaceAll('"', '\\"')}"`, { projectRoot: scratch, label: 'inspect embedded provisioning profile' });
    const linked = contract.frameworks.length
      ? await defaultCommandRunner(`otool -L "${join(appPath, contract.iosAppName).replaceAll('"', '\\"')}"`, { projectRoot: scratch, label: 'inspect linked iOS frameworks' })
      : { stdout: '' };
    const declaredSymbols = contract.nativeFiles.flatMap(file => file.binarySymbols);
    const symbols = declaredSymbols.length
      ? await defaultCommandRunner(`nm -gjU "${join(appPath, contract.iosAppName).replaceAll('"', '\\"')}"`, { projectRoot: scratch, label: 'inspect linked iOS bridge symbols' })
      : { stdout: '' };
    const info = await defaultCommandRunner(`plutil -convert json -o - "${join(appPath, 'Info.plist').replaceAll('"', '\\"')}"`, { projectRoot: scratch, label: 'inspect packaged iOS version' });
    return {
      appEntitlements: String(entitlements.stdout || entitlements.stderr || ''),
      provisioningEntitlements: String(provisioning.stdout || ''),
      linkedFrameworks: String(linked.stdout || ''),
      executableSymbols: String(symbols.stdout || ''),
      version: readJsonFromText(info.stdout)?.CFBundleShortVersionString,
      buildNumber: readJsonFromText(info.stdout)?.CFBundleVersion,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function readJsonFromText(value) {
  try { return JSON.parse(String(value || '')); } catch { return {}; }
}

function containsPlistKey(text, key) {
  return new RegExp(`<key>\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*</key>`).test(String(text || ''));
}

function inspectAndroidVersion(entries) {
  const metadata = entries.get('BUNDLE-METADATA/com.android.tools.build.gradle/app-metadata.properties')
    || entries.get('META-INF/com/android/build/gradle/app-metadata.properties');
  if (!metadata) return {};
  const text = metadata.toString('utf8');
  const version = text.match(/^versionName=(.+)$/m)?.[1]?.trim();
  const buildNumber = text.match(/^versionCode=(.+)$/m)?.[1]?.trim();
  return { version, buildNumber };
}

async function runInspectionTool(command, args, artifactPath, label) {
  const useCmd = process.platform === 'win32';
  try {
    const result = await spawnAgent({
      cmd: useCmd ? 'cmd.exe' : command,
      args: useCmd ? ['/d', '/s', '/c', command, ...args] : args,
      cwd: dirname(artifactPath),
      projectRoot: dirname(artifactPath),
      env: buildChildEnv(),
      timeoutMs: 60_000,
      label,
    });
    return result.code === 0 ? String(result.stdout || '').trim() : '';
  } catch {
    return '';
  }
}

async function inspectAndroidArtifactVersion(artifactPath, entries) {
  const embedded = inspectAndroidVersion(entries);
  if (embedded.version && embedded.buildNumber) return embedded;
  const version = await runInspectionTool('apkanalyzer', ['manifest', 'version-name', artifactPath], artifactPath, 'inspect Android version name')
    || await runInspectionTool('bundletool', ['dump', 'manifest', `--bundle=${artifactPath}`, '--xpath=/manifest/@android:versionName'], artifactPath, 'inspect Android bundle version name');
  const buildNumber = await runInspectionTool('apkanalyzer', ['manifest', 'version-code', artifactPath], artifactPath, 'inspect Android version code')
    || await runInspectionTool('bundletool', ['dump', 'manifest', `--bundle=${artifactPath}`, '--xpath=/manifest/@android:versionCode'], artifactPath, 'inspect Android bundle version code');
  return { version: version || embedded.version, buildNumber: buildNumber || embedded.buildNumber };
}

export async function verifyMobileArtifact({
  artifactPath,
  contract,
  expectedWebManifest,
  provenance,
  version,
  buildNumber,
  runInspectionCommand = null,
}) {
  if (!artifactPath || !existsSync(artifactPath)) throw new Error('Release artifact is missing after the native build.');
  const entries = readZipEntries(artifactPath);
  const prefix = artifactWebPrefix(contract.platform, entries);
  if (!prefix) throw new Error('Release artifact is missing Orbit provenance; its web bundle cannot be trusted.');
  verifyArtifactWebAssets(entries, prefix, expectedWebManifest);
  const packagedProvenance = readJsonFromText(entries.get(`${prefix}.orbit/release-provenance.json`)?.toString('utf8'));
  if (packagedProvenance.sourceCommit !== provenance.sourceCommit || packagedProvenance.buildIdentity !== provenance.buildIdentity) {
    throw new Error('Release artifact provenance does not match the source commit and build identity prepared for this release.');
  }
  if (String(packagedProvenance.version ?? '') !== String(provenance.version ?? '')
      || String(packagedProvenance.buildNumber ?? '') !== String(provenance.buildNumber ?? '')) {
    throw new Error('Release artifact provenance does not contain the selected version and build number.');
  }
  let inspection = {};
  if (contract.platform === 'ios') {
    inspection = await inspectIosSecurity({ artifactPath, contract, runInspectionCommand });
    for (const entitlement of contract.entitlements) {
      if (!containsPlistKey(inspection.appEntitlements, entitlement)) {
        throw new Error(`Signed iOS application is missing declared entitlement '${entitlement}'.`);
      }
      if (!containsPlistKey(inspection.provisioningEntitlements, entitlement)) {
        throw new Error(`Embedded provisioning profile does not permit declared entitlement '${entitlement}'.`);
      }
    }
    for (const framework of contract.frameworks) {
      if (!String(inspection.linkedFrameworks || '').includes(framework)) {
        throw new Error(`Final iOS executable is missing declared linked framework '${framework}'.`);
      }
    }
    for (const symbol of contract.nativeFiles.flatMap(file => file.binarySymbols)) {
      if (!String(inspection.executableSymbols || '').includes(symbol)) {
        throw new Error(`Final iOS executable is missing declared native bridge symbol '${symbol}'.`);
      }
    }
  } else {
    inspection = typeof runInspectionCommand === 'function'
      ? await runInspectionCommand({ artifactPath, contract, entries })
      : await inspectAndroidArtifactVersion(artifactPath, entries);
  }
  if (version && String(inspection.version || '') !== String(version)) {
    throw new Error(`Artifact version '${inspection.version || 'missing'}' does not match requested release version '${version}'.`);
  }
  if (buildNumber !== undefined && buildNumber !== null && String(inspection.buildNumber || '') !== String(buildNumber)) {
    throw new Error(`Artifact build number '${inspection.buildNumber || 'missing'}' does not match requested build number '${buildNumber}'.`);
  }
  return { entries: entries.size, provenance: packagedProvenance, inspection };
}

export function assertVerifiedMobileUploadGate(gate, platform) {
  if (!gate || !VERIFIED_UPLOAD_GATES.has(gate) || gate.platform !== platform) {
    throw new Error(`${platform} upload blocked: canonical mobile artifact verification has not passed.`);
  }
}

// Reuse a finished build without recompilation only when its durable verifier
// result and checksum attest these exact bytes. A UI status or a log message
// cannot mint this capability. Recheck the packaged identity as well.
export async function verifyRetainedMobileUpload({ row, artifact }) {
  // Dispatch records the build host in row.platform and the artifact type in row.kind.
  const platform = row?.kind === 'aab' ? 'android' : row?.kind === 'ipa' ? 'ios' : null;
  if (!platform || row.verify_result !== 'passed' || !(row.finished_at || row.ended_at)
    || !['awaiting-notes', 'upload-refused', 'succeeded'].includes(row.status)
    || !artifact?.sha512 || !artifact.path || !row.source_commit || !row.version || row.build_number == null) {
    throw new Error('This build has no reusable verified artifact record. Its existing files and log remain available.');
  }
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(artifact.path)) hash.update(chunk);
  if (hash.digest('hex') !== artifact.sha512) throw new Error('The retained artifact checksum changed; upload refused.');
  const entries = readZipEntries(artifact.path);
  const prefix = artifactWebPrefix(platform, entries);
  const provenance = readJsonFromText(entries.get(`${prefix}.orbit/release-provenance.json`)?.toString('utf8'));
  if (!prefix || !provenance.buildIdentity || provenance.platform !== platform
    || provenance.sourceCommit !== row.source_commit || String(provenance.version) !== String(row.version)
    || String(provenance.buildNumber) !== String(row.build_number)) {
    throw new Error('The retained artifact does not match the recorded build/source identity.');
  }
  const gate = { platform, artifactPath: artifact.path, provenance, verification: { retainedChecksumVerified: true } };
  VERIFIED_UPLOAD_GATES.add(gate);
  return gate;
}

export async function runMobileReleasePipeline({
  platform,
  projectRoot,
  projectConfig = {},
  targetConfig = {},
  version = null,
  buildNumber = null,
  runCommand = defaultCommandRunner,
  stamp = stampMobileVersion,
  buildArtifact,
  inspectArtifact = verifyMobileArtifact,
  verifyProjectArtifact = null,
  uploadArtifact = null,
  shouldUpload = false,
  runInspectionCommand = null,
  onLine = null,
}) {
  if (typeof buildArtifact !== 'function') throw new Error('Canonical mobile release pipeline requires a buildArtifact operation.');
  const contract = resolveMobileReleaseContract({ projectRoot, projectConfig, targetConfig, platform });
  await runCommand(contract.webBuildCommand, { projectRoot, label: `${platform} web build`, onLine });
  const webOutputPath = safeProjectPath(projectRoot, contract.webOutputDir, 'webOutputDir');
  if (!existsSync(webOutputPath) || !statSync(webOutputPath).isDirectory()) {
    throw new Error(`Web build output '${contract.webOutputDir}' is missing after the web build command.`);
  }
  const sourceWebManifest = hashDirectory(webOutputPath, { exclude: ['.orbit/release-provenance.json'] });
  const provenance = {
    schemaVersion: 1,
    sourceCommit: await getSourceCommit(projectRoot),
    buildIdentity: randomUUID(),
    platform,
    version: version == null ? null : String(version),
    buildNumber: buildNumber == null ? null : String(buildNumber),
    sourceWebDigest: sourceWebManifest.digest,
  };
  const provenancePath = join(webOutputPath, '.orbit', 'release-provenance.json');
  mkdirSync(dirname(provenancePath), { recursive: true });
  writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');
  const packagedWebManifest = hashDirectory(webOutputPath);

  await runCommand(contract.preparationCommand, { projectRoot, label: `${platform} native preparation`, onLine });
  synchronizeNativeFiles(projectRoot, contract.nativeFiles);
  await stamp({ projectRoot, contract, version, buildNumber, runCommand, onLine });

  const generatedWebPath = safeProjectPath(projectRoot, contract.generatedWebDir, 'generatedWebDir');
  if (!existsSync(generatedWebPath)) throw new Error(`Generated ${platform} web assets '${contract.generatedWebDir}' are missing after preparation.`);
  compareManifests(packagedWebManifest, hashDirectory(generatedWebPath), `Generated ${platform} web assets`);
  verifyNativeFiles(projectRoot, contract);

  const artifactPath = await buildArtifact({ contract, provenance, expectedWebManifest: packagedWebManifest });
  const verification = await inspectArtifact({
    artifactPath,
    contract,
    expectedWebManifest: packagedWebManifest,
    provenance,
    version,
    buildNumber,
    runInspectionCommand,
  });
  if (typeof verifyProjectArtifact === 'function') {
    await verifyProjectArtifact({ artifactPath, contract, provenance, verification });
  }
  const gate = { platform, artifactPath, provenance, verification };
  VERIFIED_UPLOAD_GATES.add(gate);
  if (shouldUpload) {
    if (typeof uploadArtifact !== 'function') throw new Error(`${platform} upload requested but no upload operation was provided.`);
    await uploadArtifact({ artifactPath, gate, contract, provenance, verification });
  }
  onLine?.(`[mobile-release] verified platform=${platform} commit=${provenance.sourceCommit} web=${packagedWebManifest.digest} build=${provenance.buildIdentity}`);
  return { artifactPath, contract, gate, provenance, verification, webManifest: packagedWebManifest };
}

export const _mobileReleasePipelineForTests = {
  compareManifests,
  readZipEntries,
  verifyNativeFiles,
};
