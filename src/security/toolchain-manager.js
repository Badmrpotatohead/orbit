import { randomBytes } from 'node:crypto';
import { spawn } from '../managed-child-process.js';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';

import {
  findCompatiblePython,
  isCmdOrBat,
  isPathInsideAsar,
  loadSecurityToolCatalog,
  managedInvoke,
  managedManifestPath,
  managedVenvDir,
  parseVersion,
  resolveSecurityToolsRoot,
  resolveSecurityTool,
  venvPythonPath,
} from './toolchain-resolver.js';

export const SECURITY_TOOL_NAMES = Object.freeze(['semgrep', 'pip-audit']);

function run(command, args, options = {}) {
  return new Promise((complete) => {
    if (isCmdOrBat(command)) return complete({ status: null, stdout: '', stderr: '', error: new Error('Refusing to spawn a command script.') });
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    let settled = false; let timer = null; const finish = value => { if (settled) return; settled = true; clearTimeout(timer); complete(value); };
    timer = setTimeout(() => { child.kill(); finish({ status: null, stdout, stderr, error: new Error('Security tool command timed out.') }); }, options.timeoutMs ?? 300_000);
    timer.unref?.(); child.once('error', error => finish({ status: null, stdout, stderr, error }));
    child.once('close', status => finish({ status, stdout, stderr, error: null }));
  });
}

function requirementBlocks(source) {
  const blocks = []; let current = '';
  for (const raw of String(source).replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (current.endsWith('\\')) current = `${current.slice(0, -1)} ${line}`;
    else { if (current) blocks.push(current.trim()); current = line; }
  }
  if (current) blocks.push(current.trim());
  return blocks;
}

export function lockedPackages(source) {
  return requirementBlocks(source).map((block) => {
    const match = block.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s;\\]+)/);
    if (!match || !/--hash=sha256:[a-fA-F0-9]{64}/.test(block)) throw new Error('Security tool lock contains an unhashed or unpinned requirement.');
    return Object.freeze({ name: match[1], version: match[2] });
  });
}

function commandFailure(label, result) {
  if (!result?.error && result?.status === 0) return;
  throw Object.assign(new Error(`${label}: ${result?.error?.message || result?.stderr || result?.stdout || `exit ${result?.status}`}`.slice(0, 2000)), { code: 'failed' });
}

export async function installManagedSecurityTool({ tool, managedRoot, toolsRoot, resourcesPath, packaged, platform = process.platform, env = process.env, orbitVersion = 'unknown', runCommand = run, now = () => new Date().toISOString() }) {
  const resolvedToolsRoot = resolveSecurityToolsRoot({ toolsRoot, resourcesPath, packaged });
  const catalog = loadSecurityToolCatalog({ toolsRoot: resolvedToolsRoot, tool });
  if (isPathInsideAsar(catalog.lockFile)) {
    throw Object.assign(new Error('Security tool locks must be external packaged resources.'), { code: 'unsafe_lock_path' });
  }
  if (!catalog.platforms.includes(platform)) throw Object.assign(new Error(`${tool} is not supported on ${platform}.`), { code: 'unsupported-platform' });
  const lockSource = await readFile(catalog.lockFile, 'utf8');
  const packages = lockedPackages(lockSource);
  if (!packages.some(item => item.name.toLowerCase() === tool && item.version === catalog.version)) throw new Error(`Lock does not contain ${tool}==${catalog.version}.`);
  const python = findCompatiblePython({ env, platform, catalog, toolsRoot });
  if (python.status !== 'ready') throw Object.assign(new Error(python.reason || 'A supported Python installation is required.'), { code: python.status });
  const destination = managedVenvDir(managedRoot, tool, catalog.version, platform);
  if (existsSync(destination)) {
    const current = resolveSecurityTool({ tool, managedRoot, toolsRoot: resolvedToolsRoot, platform, env, catalog });
    if (current.status === 'ready' && current.source === 'managed') return current;
    throw Object.assign(new Error(`The managed ${tool} ${catalog.version} directory exists but is not valid. Remove it through Security settings before retrying.`), { code: 'failed' });
  }
  const toolRoot = dirname(destination); const temporary = join(toolRoot, `.tmp-${catalog.version}-${randomBytes(8).toString('hex')}`);
  await mkdir(toolRoot, { recursive: true });
  try {
    commandFailure('Could not create the private tool environment', await runCommand(python.command, ['-m', 'venv', temporary], { env, timeoutMs: 60_000 }));
    const venvPython = venvPythonPath(temporary, platform);
    if (!existsSync(venvPython) || isCmdOrBat(venvPython)) throw new Error('The new tool environment has no safe Python executable.');
    const installEnv = { ...env, PYTHONNOUSERSITE: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1' };
    commandFailure('Hash-verified package installation failed', await runCommand(venvPython, ['-m', 'pip', 'install', '--require-hashes', '--no-deps', '--disable-pip-version-check', '-r', catalog.lockFile], { env: installEnv, timeoutMs: 300_000 }));
    const invocation = managedInvoke(temporary, tool, platform, existsSync, catalog.module);
    if (!invocation) throw new Error(`The new ${tool} executable is missing.`);
    const probe = await runCommand(invocation.command, [...invocation.prefix, '--version'], { env: installEnv, timeoutMs: 60_000 });
    commandFailure(`Could not verify ${tool}`, probe);
    const reported = parseVersion(`${probe.stdout}\n${probe.stderr}`)?.join('.');
    if (reported !== catalog.version) throw new Error(`Installed ${tool} ${reported || 'unknown'} does not match ${catalog.version}.`);
    await writeFile(join(temporary, 'orbit-tool-manifest.json'), `${JSON.stringify({ tool, version: catalog.version, pythonVersion: python.version, lockHash: catalog.lockHash, orbitVersion, installedAt: now() }, null, 2)}\n`, { flag: 'wx' });
    await rename(temporary, destination);
    return Object.freeze({ status: 'ready', source: 'managed', command: invocation.command.replace(temporary, destination), prefix: invocation.prefix.map(value => value.replace?.(temporary, destination) ?? value), version: catalog.version, reason: null });
  } catch (error) {
    await rm(temporary, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function managedVersions(managedRoot, tool) {
  const root = join(managedRoot, tool); const result = [];
  let entries = [];
  try { entries = await readdir(root, { withFileTypes: true }); } catch { return result; }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
    try {
      const manifest = JSON.parse(await readFile(join(root, entry.name, 'orbit-tool-manifest.json'), 'utf8'));
      if (manifest.tool === tool && manifest.version === entry.name) result.push(manifest);
    } catch { /* invalid directories are never managed installs */ }
  }
  return result;
}

export function createSecurityToolchainManager({ managedRoot, toolsRoot, resourcesPath, packaged, platform = process.platform, env = process.env, orbitVersion = process.env.ORBIT_VERSION || 'unknown', installer = installManagedSecurityTool, resolverRunCommand = null } = {}) {
  if (!isAbsolute(String(managedRoot || ''))) throw new Error('Security tools need an absolute managed root.');
  const resolvedToolsRoot = resolveSecurityToolsRoot({ toolsRoot, resourcesPath, packaged });
  const leases = new Map(); const waiters = new Map(); const failures = new Map();
  const catalogFor = tool => loadSecurityToolCatalog({ toolsRoot: resolvedToolsRoot, tool });
  const resolveTool = tool => resolveSecurityTool({ tool, managedRoot, toolsRoot: resolvedToolsRoot, platform, env, catalog: catalogFor(tool), ...(resolverRunCommand ? { runCommand: resolverRunCommand } : {}) });
  async function describe(tool) {
    if (!SECURITY_TOOL_NAMES.includes(tool)) throw Object.assign(new Error('Unknown Security scanning tool.'), { code: 'not_found' });
    const spec = catalogFor(tool); const resolved = resolveTool(tool); const installed = await managedVersions(managedRoot, tool); const old = installed.find(item => item.version !== spec.version);
    const failure = failures.get(tool);
    const effectiveStatus = old && resolved.status !== 'ready' ? 'unsupported-version' : resolved.status;
    return Object.freeze({ tool, pinnedVersion: spec.version, version: resolved.status === 'ready' ? resolved.version : old?.version || null, status: failure ? 'failed' : effectiveStatus,
      source: resolved.source, uiState: failure ? 'failed' : resolved.status === 'ready' ? 'installed' : old ? 'update-available' : 'not-installed', reason: failure?.message || resolved.reason,
      python: { min: spec.pythonMinLabel, max: spec.pythonMaxLabel }, managed: resolved.source === 'managed' || Boolean(old),
      packages: lockedPackages(await readFile(spec.lockFile, 'utf8')), downloadSize: null, downloadSizeCopy: 'Size unavailable until package metadata is checked' });
  }
  async function install(tool) {
    failures.delete(tool);
    try { await installer({ tool, managedRoot, toolsRoot: resolvedToolsRoot, platform, env, orbitVersion }); return describe(tool); }
    catch (error) { failures.set(tool, { message: error.message, code: error.code || 'failed' }); throw error; }
  }
  async function acquire(tool) {
    const resolved = resolveTool(tool); const descriptor = Object.freeze({ tool, status: resolved.status, command: resolved.command, prefix: Object.freeze([...(resolved.prefix || [])]), version: resolved.version, source: resolved.source, reason: resolved.reason });
    const directory = resolved.source === 'managed' ? managedVenvDir(managedRoot, tool, catalogFor(tool).version, platform) : null;
    if (directory) leases.set(directory, (leases.get(directory) || 0) + 1);
    let released = false;
    return Object.freeze({ descriptor, release() { if (released || !directory) return; released = true; const count = (leases.get(directory) || 1) - 1; if (count > 0) leases.set(directory, count); else { leases.delete(directory); for (const done of waiters.get(directory) || []) done(); waiters.delete(directory); } } });
  }
  async function remove(tool, version, { removeAll = false } = {}) {
    const spec = catalogFor(tool); const installed = await managedVersions(managedRoot, tool);
    if (removeAll && version !== undefined && version !== null && String(version)) {
      throw Object.assign(new Error('Choose either one managed version or the explicit remove-all option.'), { code: 'invalid_remove' });
    }
    const requested = version === undefined || version === null || String(version) === '' ? null : String(version);
    let versions;
    if (removeAll) versions = [...new Set(installed.map(item => item.version))];
    else if (requested) {
      const target = managedVenvDir(managedRoot, tool, requested, platform);
      try {
        const targetStat = await lstat(target);
        if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) throw Object.assign(new Error('Managed tool removal refused a link or non-directory.'), { code: 'unsafe_remove' });
        versions = [requested];
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        versions = [];
      }
    } else versions = [...new Set(installed.filter(item => item.version !== spec.version).map(item => item.version))];
    if (!versions.length) {
      failures.delete(tool);
      return Object.freeze({ ...(await describe(tool)), removal: 'not-installed', removedVersions: Object.freeze([]) });
    }
    const rootReal = await realpath(managedRoot);
    for (const selected of versions) {
      const target = managedVenvDir(managedRoot, tool, selected, platform); const targetStat = await lstat(target);
      if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) throw Object.assign(new Error('Managed tool removal refused a link or non-directory.'), { code: 'unsafe_remove' });
      const targetReal = await realpath(target); const rel = relative(rootReal, targetReal);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw Object.assign(new Error('Managed tool removal escaped the Security tools directory.'), { code: 'unsafe_remove' });
      const manifest = JSON.parse(await readFile(managedManifestPath(managedRoot, tool, selected, platform), 'utf8'));
      if (manifest.tool !== tool || manifest.version !== selected) throw Object.assign(new Error('Managed tool manifest does not match the requested directory.'), { code: 'unsafe_remove' });
      if (leases.get(target)) await new Promise(resolveWait => { const list = waiters.get(target) || []; list.push(resolveWait); waiters.set(target, list); });
      await rm(target, { recursive: true, force: false });
    }
    failures.delete(tool);
    return Object.freeze({ ...(await describe(tool)), removal: 'removed', removedVersions: Object.freeze([...versions]) });
  }
  return Object.freeze({ root: managedRoot, describe, list: () => Promise.all(SECURITY_TOOL_NAMES.map(describe)), install, update: install, remove, acquire, resolve: resolveTool });
}
