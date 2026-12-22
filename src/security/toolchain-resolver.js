import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from '../managed-child-process.js';
import { dirname, join, resolve as resolvePath, win32, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SECURITY_TEST_SETUP_HINT = 'Semgrep is not installed for Security tests. Run: npm run setup:security-tests';

const SOURCE_TOOLS_ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..', 'security-tools');
const MANIFEST_NAME = 'orbit-tool-manifest.json';

export function resolveSecurityToolsRoot({
  toolsRoot,
  resourcesPath = process.resourcesPath,
  packaged = process.env.ORBIT_IS_PACKAGED === '1',
} = {}) {
  if (toolsRoot) return resolvePath(toolsRoot);
  if (packaged && resourcesPath) return resolvePath(resourcesPath, 'security-tools');
  return SOURCE_TOOLS_ROOT;
}

export function isPathInsideAsar(pathname) {
  return String(pathname || '').split(/[\\/]/).some(part => part.toLowerCase() === 'app.asar');
}

export function packagedSecurityToolRulePath(tool, options = {}) {
  return join(resolveSecurityToolsRoot(options), 'rules', `${tool}.yml`);
}

function pathMod(platform) {
  return platform === 'win32' ? win32 : posix;
}

function result({ status, source = null, command = null, prefix = [], version = null, reason = null }) {
  return { status, source, command, prefix, version, reason };
}

export function parseVersion(value) {
  const match = String(value ?? '').match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
}

function compareVersions(left, right) {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const a = left[index] || 0;
    const b = right[index] || 0;
    if (a < b) return -1;
    if (a > b) return 1;
  }
  return 0;
}

function versionInInclusiveRange(version, min, max) {
  if (!version || !min || !max) return false;
  return compareVersions(version, min) >= 0 && compareVersions(version, max) <= 0;
}

function pythonInRange(version, min, max) {
  if (!version || !min || !max) return false;
  return compareVersions(version.slice(0, 2), min.slice(0, 2)) >= 0
    && compareVersions(version.slice(0, 2), max.slice(0, 2)) <= 0;
}

function pathDirectories(env, platform) {
  const value = platform === 'win32' ? (env?.Path ?? env?.PATH ?? env?.path ?? '') : (env?.PATH ?? '');
  const separator = platform === 'win32' ? ';' : ':';
  return String(value)
    .split(separator)
    .map((entry) => entry.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
}

export function isCmdOrBat(command) {
  return /\.(?:cmd|bat)$/i.test(String(command || ''));
}

function defaultRunCommand(command, args, options = {}) {
  if (isCmdOrBat(command)) {
    return { status: null, stdout: '', stderr: '', error: Object.assign(new Error('refusing to spawn .cmd/.bat'), { code: 'EINVAL' }) };
  }
  const spawned = spawnSync(command, args, {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: options.timeoutMs ?? 15_000,
    env: options.env,
    cwd: options.cwd,
  });
  return {
    status: spawned.status,
    stdout: spawned.stdout || '',
    stderr: spawned.stderr || '',
    error: spawned.error || null,
  };
}

export function hashLockContents(contents) {
  const text = Buffer.isBuffer(contents) ? contents.toString('utf8') : String(contents);
  return createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
}

export function managedVenvDir(managedRoot, tool, version, platform = process.platform) {
  if (!version) throw new Error('Managed security tool paths require an explicit version.');
  return pathMod(platform).join(managedRoot, tool, version);
}

export function managedManifestPath(managedRoot, tool, version, platform = process.platform) {
  return pathMod(platform).join(managedVenvDir(managedRoot, tool, version, platform), MANIFEST_NAME);
}

export function toolBinaryPath(venvDir, tool, platform = process.platform) {
  const name = platform === 'win32' ? `${tool}.exe` : tool;
  return pathMod(platform).join(venvDir, platform === 'win32' ? 'Scripts' : 'bin', name);
}

export function venvPythonPath(venvDir, platform = process.platform) {
  return pathMod(platform).join(venvDir, platform === 'win32' ? 'Scripts' : 'bin', platform === 'win32' ? 'python.exe' : 'python');
}

export const SEMGREP_PYTHON_LAUNCHER = 'import sys; from semgrep.main import main; sys.argv=["semgrep", *sys.argv[1:]]; raise SystemExit(main())';

export function managedWrapperPath(venvDir, tool, platform = process.platform) {
  return pathMod(platform).join(venvDir, `orbit-${tool}.py`);
}

export function managedInvoke(venvDir, tool, platform, fileExists, moduleName = tool) {
  const python = venvPythonPath(venvDir, platform);
  const wrapper = managedWrapperPath(venvDir, tool, platform);
  if (fileExists(python) && !isCmdOrBat(python)) {
    if (fileExists(wrapper)) return { command: python, prefix: [wrapper] };
    if (tool === 'semgrep') return { command: python, prefix: ['-c', SEMGREP_PYTHON_LAUNCHER] };
    return { command: python, prefix: ['-m', moduleName] };
  }
  const binary = toolBinaryPath(venvDir, tool, platform);
  if (fileExists(binary) && !isCmdOrBat(binary)) return { command: binary, prefix: [] };
  return null;
}

function interpreterVersion(command, runCommand, env) {
  const probe = runCommand(command, ['-c', 'import sys; print("%d.%d.%d" % sys.version_info[:3])'], { env, timeoutMs: 8_000 });
  if (probe.error || probe.status !== 0) return null;
  const line = String(probe.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop();
  return parseVersion(line);
}

function extractVersion(output) {
  return parseVersion(output);
}

export function loadSecurityToolCatalog({ toolsRoot, resourcesPath, packaged, tool = 'semgrep', readFile = readFileSync } = {}) {
  const resolvedToolsRoot = resolveSecurityToolsRoot({ toolsRoot, resourcesPath, packaged });
  const catalogPath = join(resolvedToolsRoot, 'tools.json');
  let parsed;
  try {
    parsed = JSON.parse(readFile(catalogPath, 'utf8'));
  } catch (error) {
    throw Object.assign(new Error(`Security tool catalog could not be read: ${error.message}`), { code: 'SECURITY_TOOL_CATALOG' });
  }
  const entry = parsed?.[tool];
  if (!entry || typeof entry.version !== 'string') {
    throw Object.assign(new Error(`Security tool catalog has no pinned ${tool} entry.`), { code: 'SECURITY_TOOL_CATALOG' });
  }
  const pythonMin = parseVersion(entry.python?.min);
  const pythonMax = parseVersion(entry.python?.max);
  const version = parseVersion(entry.version);
  if (!pythonMin || !pythonMax || !version) {
    throw Object.assign(new Error(`Security tool catalog has an invalid ${tool} version range.`), { code: 'SECURITY_TOOL_CATALOG' });
  }
  const lockFile = join(resolvedToolsRoot, entry.lockFile || `${tool}.lock.txt`);
  let lockHash = null;
  try {
    lockHash = hashLockContents(readFile(lockFile));
  } catch {
    lockHash = null;
  }
  return {
    tool,
    version: entry.version,
    versionRange: version,
    pythonMin,
    pythonMax,
    pythonMinLabel: String(entry.python.min),
    pythonMaxLabel: String(entry.python.max),
    lockFile,
    lockHash,
    module: entry.module || tool.replaceAll('-', '_'),
    platforms: Array.isArray(entry.platforms) ? entry.platforms.map(String) : ['win32', 'darwin', 'linux'],
    generate: entry.generate || null,
    verify: entry.verify || null,
  };
}

function collectPythonCommands({ env, platform, fileExists, runCommand }) {
  const commands = [];
  const seen = new Set();
  const add = (candidate) => {
    if (!candidate || isCmdOrBat(candidate)) return;
    const key = platform === 'win32' ? String(candidate).toLowerCase() : String(candidate);
    if (seen.has(key) || !fileExists(candidate)) return;
    seen.add(key);
    commands.push(candidate);
  };

  const directories = pathDirectories(env, platform);
  const joinPath = pathMod(platform).join;
  const launchers = [];
  if (platform === 'win32') {
    for (const directory of directories) add(joinPath(directory, 'py.exe'));
    add(joinPath(env?.SystemRoot || env?.windir || 'C:\\Windows', 'py.exe'));
    if (env?.LOCALAPPDATA) add(joinPath(env.LOCALAPPDATA, 'Programs', 'Python', 'Launcher', 'py.exe'));
    launchers.push(...commands);
  }

  for (const launcher of launchers) {
    const listed = runCommand(launcher, ['-0p'], { env, timeoutMs: 8_000 });
    if (listed.error || listed.status !== 0) continue;
    for (const line of String(listed.stdout || '').split(/\r?\n/)) {
      const match = line.match(/[A-Za-z]:\\[^\s\r\n]*python\.exe/i);
      if (match) add(match[0]);
    }
  }

  const names = platform === 'win32' ? ['python.exe'] : ['python3', 'python'];
  for (const directory of directories) {
    for (const name of names) add(pathMod(platform).join(directory, name));
  }
  return commands.filter((command) => !/py\.exe$/i.test(command));
}

export function findCompatiblePython({
  env = process.env,
  platform = process.platform,
  catalog,
  toolsRoot,
  runCommand = defaultRunCommand,
  fileExists = existsSync,
} = {}) {
  let spec = catalog;
  try {
    spec = spec || loadSecurityToolCatalog({ toolsRoot });
  } catch (error) {
    return { status: 'failed', command: null, version: null, reason: error.message };
  }
  const commands = collectPythonCommands({ env, platform, fileExists, runCommand });
  const compatible = [];
  for (const command of commands) {
    const version = interpreterVersion(command, runCommand, env);
    if (!version) continue;
    if (!pythonInRange(version, spec.pythonMin, spec.pythonMax)) continue;
    compatible.push({ command, version });
  }
  compatible.sort((left, right) => compareVersions(right.version, left.version));
  if (compatible.length) {
    const chosen = compatible[0];
    return {
      status: 'ready',
      command: chosen.command,
      version: chosen.version.join('.'),
      reason: null,
    };
  }
  return {
    status: 'python-missing',
    command: null,
    version: null,
    reason: `No compatible Python found (need ${spec.pythonMinLabel}–${spec.pythonMaxLabel}).`,
  };
}

function readManifest(pathname, readFile) {
  try {
    return JSON.parse(readFile(pathname, 'utf8'));
  } catch {
    return null;
  }
}

function probeToolVersion(command, prefix, runCommand, env) {
  const probe = runCommand(command, [...prefix, '--version'], { env, timeoutMs: 60_000 });
  if (probe.error || probe.status !== 0) return null;
  return extractVersion(`${probe.stdout}\n${probe.stderr}`);
}

function ready(source, command, prefix, version) {
  return result({ status: 'ready', source, command, prefix, version: version.join('.'), reason: null });
}

/**
 * Resolve a security scanner toolchain without encoding a storage path.
 * Precedence: verified managed install under managedRoot, then PATH, then `python -m <tool>`.
 */
export function resolveSecurityTool({
  tool = 'semgrep',
  managedRoot,
  env = process.env,
  platform = process.platform,
  toolsRoot,
  catalog,
  runCommand = defaultRunCommand,
  fileExists = existsSync,
  readFile = readFileSync,
} = {}) {
  let spec;
  try {
    spec = catalog || loadSecurityToolCatalog({ toolsRoot, tool, readFile });
  } catch (error) {
    return result({ status: 'failed', reason: error.message });
  }
  if (spec.tool !== tool) {
    return result({ status: 'failed', reason: `Catalog tool ${spec.tool} does not match ${tool}.` });
  }
  const supportedPlatforms = spec.platforms || ['win32', 'darwin', 'linux'];
  const moduleName = spec.module || tool.replaceAll('-', '_');
  if (!supportedPlatforms.includes(platform)) {
    return result({ status: 'unsupported-platform', reason: `${tool} is not supported on ${platform} by this Orbit build.` });
  }

  const versionOk = (version) => versionInInclusiveRange(version, spec.versionRange, spec.versionRange);
  const incompatible = [];

  if (managedRoot) {
    const root = resolvePath(managedRoot);
    const venvDir = managedVenvDir(root, tool, spec.version, platform);
    const manifestPath = managedManifestPath(root, tool, spec.version, platform);
    if (fileExists(venvDir)) {
      const manifest = fileExists(manifestPath) ? readManifest(manifestPath, readFile) : null;
      const invoke = managedInvoke(venvDir, tool, platform, fileExists, moduleName);
      if (!manifest || typeof manifest !== 'object') {
        // Interrupted or corrupt managed tree is never ready.
      } else if (manifest.tool !== tool) {
        // wrong tool
      } else if (!spec.lockHash || manifest.lockHash !== spec.lockHash) {
        // lock drift
      } else if (String(manifest.version || '') !== spec.version) {
        incompatible.push(`managed ${manifest.version}`);
      } else if (!invoke) {
        // missing executable
      } else {
        const version = probeToolVersion(invoke.command, invoke.prefix, runCommand, env);
        if (version && versionOk(version)) return ready('managed', invoke.command, invoke.prefix, version);
        if (version) incompatible.push(`managed ${version.join('.')}`);
      }
    }
    try {
      const toolRoot = pathMod(platform).join(root, tool);
      for (const entry of readdirSync(toolRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name === spec.version || entry.name.startsWith('.')) continue;
        const candidate = pathMod(platform).join(toolRoot, entry.name);
        if (lstatSync(candidate).isSymbolicLink()) continue;
        const manifest = readManifest(pathMod(platform).join(candidate, MANIFEST_NAME), readFile);
        if (manifest?.tool === tool && manifest.version === entry.name) incompatible.push(`managed ${manifest.version}`);
      }
    } catch { /* absent or unreadable version inventory is not ready */ }
  }

  const directories = pathDirectories(env, platform);
  const pathName = platform === 'win32' ? `${tool}.exe` : tool;
  for (const directory of directories) {
    const binary = pathMod(platform).join(directory, pathName);
    if (!fileExists(binary) || isCmdOrBat(binary)) continue;
    const version = probeToolVersion(binary, [], runCommand, env);
    if (!version) continue;
    if (versionOk(version)) return ready('path', binary, [], version);
    incompatible.push(`PATH ${version.join('.')}`);
  }

  const python = findCompatiblePython({ env, platform, catalog: spec, toolsRoot, runCommand, fileExists });
  if (python.status === 'ready') {
    const version = probeToolVersion(python.command, ['-m', moduleName], runCommand, env);
    if (version && versionOk(version)) {
      return ready('module', python.command, ['-m', moduleName], version);
    }
    if (version) incompatible.push(`python -m ${tool} ${version.join('.')}`);
  }

  if (incompatible.length) {
    const pathVersion = incompatible.find(value => value.startsWith('PATH '));
    return result({
      status: 'unsupported-version',
      reason: pathVersion
        ? `${tool} on PATH is ${pathVersion.slice('PATH '.length)}, but this Orbit build needs ${spec.version}.`
        : `${tool} was found at an incompatible version (${incompatible.join('; ')}); this Orbit build needs ${spec.version}.`,
    });
  }
  if (python.status === 'python-missing') {
    return result({ status: 'python-missing', reason: python.reason });
  }
  return result({
    status: 'missing',
    reason: python.reason || `${tool} was not found as a managed install, on PATH, or via python -m ${moduleName}.`,
  });
}

export function formatSecurityToolFailure(resolved) {
  const reason = resolved?.reason ? `\n${resolved.reason}` : '';
  return `${SECURITY_TEST_SETUP_HINT}${reason}`;
}

export function defaultSecurityToolsRoot() {
  return resolveSecurityToolsRoot();
}
