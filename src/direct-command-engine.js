import { spawn as nodeSpawn } from './managed-child-process.js';
import {
  constants as fsConstants,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
  statfsSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, delimiter, extname, dirname } from 'node:path';
import { tmpdir } from 'node:os';

import {
  LOCAL_TYPED_COMMAND_CAPABILITIES,
  supportsTypedCommandProtocol,
} from './command-capabilities.js';

export const COMMAND_SPEC_VERSION = 1;
export const COMMAND_RESULT_VERSION = 1;
export const COMMAND_ENVIRONMENT_PROFILE = 'orbit-safe-v1';

const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MAX_GRACE_MS = 30_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_ENV_ENTRIES = 128;
const MAX_ENV_VALUE_BYTES = 16 * 1024;
const MAX_INTERPRETER_DEPTH = 8;
const MAX_HASH_BYTES = 256 * 1024 * 1024;
const MAX_IDEMPOTENCY_ENTRIES = 1024;
const WINDOWS_EXECUTABLE_SUFFIXES = new Set(['.exe', '.com']);
const WSL_FORBIDDEN_SUFFIXES = /\.(?:exe|cmd|bat|com|ps1)$/i;
const POSIX_EXECUTABLE_MODE = 0o111;
const NATIVE_LINUX_FS_MAGIC = new Set([
  0xef53, // ext2/3/4
  0x01021994, // tmpfs
  0x794c7630, // overlayfs
  0x58465342, // xfs
  0x9123683e, // btrfs
]);
const WINDOWS_PATH_RE = /^(?:[a-z]:[\\/]|\\\\|\/\/)/i;
const WSL_WINDOWS_MOUNT_RE = /^\/(?:mnt\/[a-z](?:\/|$)|run\/desktop\/mnt\/host\/[a-z](?:\/|$))/i;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_ENV_NAMES = new Set([
  'PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'PYTHONPATH',
  'PYTHONHOME',
  'RUBYOPT',
  'PERL5OPT',
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'COMSPEC',
  'PATHEXT',
  'PSMODULEPATH',
  'POWERSHELL_TELEMETRY_OPTOUT',
]);
const SAFE_ENV_NAMES = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LANGUAGE',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'TZ',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'VIRTUAL_ENV',
  'SYSTEMROOT',
  'WINDIR',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
]);
const ALLOWED_SPEC_FIELDS = new Set([
  'schemaVersion',
  'mode',
  'executable',
  'args',
  'cwd',
  'environment',
  'owner',
  'timeout',
  'output',
  'label',
]);
const TERMINAL_OUTCOMES = new Set([
  'completed',
  'nonzero_exit',
  'failed_to_spawn',
  'timed_out',
  'cancelled',
  'killed_after_grace',
  'node_unavailable',
  'command_protocol_unsupported',
  'command_platform_incompatible',
  'executable_missing',
  'unsafe_executable',
  'unsafe_cwd',
  'secret_unavailable',
  'node_lost',
]);
const idempotencyRegistry = new Map();

function plainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function byteLength(value) {
  return Buffer.byteLength(String(value ?? ''), 'utf8');
}

function canonicalPlatform(platform = process.platform) {
  if (platform === 'win32' || platform === 'windows') return 'windows';
  if (platform === 'darwin') return 'darwin';
  if (platform === 'linux') return 'linux';
  return String(platform || '');
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (plainObject(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function digest(value) {
  const input = typeof value === 'string' || Buffer.isBuffer(value) ? value : stableJson(value);
  return createHash('sha256').update(input).digest('hex');
}

function safeErrorMessage(code) {
  const messages = {
    command_schema_unsupported: 'The typed command schema version is not supported.',
    command_mode_unsupported: 'The typed command mode is not supported.',
    command_validation_failed: 'The typed command is invalid.',
    command_protocol_unsupported: 'The authority node does not support typed command execution.',
    command_platform_incompatible: 'The command is incompatible with the project authority platform.',
    node_unavailable: 'The project authority node is unavailable.',
    executable_missing: 'The native executable is not installed on the project authority node.',
    unsafe_executable: 'The executable did not pass native safety validation.',
    unsafe_cwd: 'The command working directory is outside the authoritative project root.',
    secret_unavailable: 'A required command secret is unavailable on the project authority node.',
    node_lost: 'The project authority node was lost while the command was running.',
    failed_to_spawn: 'The validated native executable could not be started.',
  };
  return messages[code] || messages.command_validation_failed;
}

export class CommandEngineError extends Error {
  constructor(code, details = null) {
    super(safeErrorMessage(code));
    this.name = 'CommandEngineError';
    this.code = code;
    this.details = details;
  }
}

function reject(code, details = null) {
  throw new CommandEngineError(code, details);
}

function assertExactFields(value, allowed, label) {
  if (!plainObject(value)) reject('command_validation_failed', `${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) reject('command_validation_failed', `${label}.${key} is not supported`);
  }
}

function validateInteger(value, label, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    reject('command_validation_failed', `${label} is out of range`);
  }
  return value;
}

function validateEnvironment(environment) {
  assertExactFields(environment, new Set(['inherit', 'set', 'unset']), 'environment');
  if (environment.inherit !== COMMAND_ENVIRONMENT_PROFILE) {
    reject('command_validation_failed', 'environment.inherit is unsupported');
  }
  if (!plainObject(environment.set) || !Array.isArray(environment.unset)) {
    reject('command_validation_failed', 'environment set/unset shape is invalid');
  }
  if (Object.keys(environment.set).length + environment.unset.length > MAX_ENV_ENTRIES) {
    reject('command_validation_failed', 'environment has too many entries');
  }
  const normalizedSet = {};
  for (const [name, descriptor] of Object.entries(environment.set)) {
    if (!ENV_NAME_RE.test(name) || FORBIDDEN_ENV_NAMES.has(name.toUpperCase())) {
      reject('command_validation_failed', `environment variable ${name} is forbidden`);
    }
    if (!plainObject(descriptor)) reject('command_validation_failed', `environment.set.${name} is invalid`);
    if (descriptor.kind === 'literal') {
      assertExactFields(descriptor, new Set(['kind', 'value']), `environment.set.${name}`);
      if (typeof descriptor.value !== 'string' || byteLength(descriptor.value) > MAX_ENV_VALUE_BYTES) {
        reject('command_validation_failed', `environment.set.${name}.value is invalid`);
      }
      normalizedSet[name] = { kind: 'literal', value: descriptor.value };
    } else if (descriptor.kind === 'secretRef') {
      assertExactFields(descriptor, new Set(['kind', 'service', 'field', 'optional']), `environment.set.${name}`);
      if (typeof descriptor.service !== 'string' || !descriptor.service.trim()) {
        reject('command_validation_failed', `environment.set.${name}.service is invalid`);
      }
      if (descriptor.field !== undefined && (typeof descriptor.field !== 'string' || !descriptor.field.trim())) {
        reject('command_validation_failed', `environment.set.${name}.field is invalid`);
      }
      if (descriptor.optional !== undefined && typeof descriptor.optional !== 'boolean') {
        reject('command_validation_failed', `environment.set.${name}.optional is invalid`);
      }
      normalizedSet[name] = {
        kind: 'secretRef',
        service: descriptor.service.trim(),
        ...(descriptor.field === undefined ? {} : { field: descriptor.field.trim() }),
        ...(descriptor.optional === true ? { optional: true } : {}),
      };
    } else {
      reject('command_validation_failed', `environment.set.${name}.kind is unsupported`);
    }
  }
  const normalizedUnset = [];
  for (const name of environment.unset) {
    if (typeof name !== 'string' || !ENV_NAME_RE.test(name) || FORBIDDEN_ENV_NAMES.has(name.toUpperCase())) {
      reject('command_validation_failed', 'environment.unset contains an invalid name');
    }
    if (!normalizedUnset.includes(name)) normalizedUnset.push(name);
  }
  return { inherit: COMMAND_ENVIRONMENT_PROFILE, set: normalizedSet, unset: normalizedUnset };
}

export function validateCommandSpecV1(spec) {
  assertExactFields(spec, ALLOWED_SPEC_FIELDS, 'command');
  if (spec.schemaVersion !== COMMAND_SPEC_VERSION) reject('command_schema_unsupported');
  if (spec.mode !== 'exec') reject('command_mode_unsupported');
  if (Object.hasOwn(spec, 'shell') || Object.hasOwn(spec, 'command')) {
    reject('command_validation_failed', 'shell fields are forbidden in exec mode');
  }
  if (typeof spec.executable !== 'string' || !spec.executable.trim() || spec.executable.includes('\0')) {
    reject('command_validation_failed', 'executable must be a non-empty string');
  }
  if (!Array.isArray(spec.args) || spec.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    reject('command_validation_failed', 'args must be a string array');
  }
  assertExactFields(spec.cwd, new Set(['base', 'relative']), 'cwd');
  if (spec.cwd.base !== 'project' || typeof spec.cwd.relative !== 'string' || spec.cwd.relative.includes('\0')) {
    reject('command_validation_failed', 'cwd must be project-relative');
  }
  assertExactFields(spec.owner, new Set(['source', 'nodeId', 'platform', 'nodeKind']), 'owner');
  if (spec.owner.source !== 'project-authority'
      || typeof spec.owner.nodeId !== 'string'
      || !spec.owner.nodeId.trim()
      || !['windows', 'darwin', 'linux'].includes(spec.owner.platform)
      || !['desktop', 'wsl', 'native'].includes(spec.owner.nodeKind)) {
    reject('command_validation_failed', 'owner metadata is invalid');
  }
  assertExactFields(spec.timeout, new Set(['milliseconds', 'graceMilliseconds']), 'timeout');
  const timeout = {
    milliseconds: validateInteger(spec.timeout.milliseconds, 'timeout.milliseconds', 1, MAX_TIMEOUT_MS),
    graceMilliseconds: validateInteger(spec.timeout.graceMilliseconds, 'timeout.graceMilliseconds', 0, MAX_GRACE_MS),
  };
  assertExactFields(spec.output, new Set([
    'encoding',
    'maxStdoutBytes',
    'maxStderrBytes',
    'maxLogBytes',
  ]), 'output');
  if (spec.output.encoding !== 'utf8') reject('command_validation_failed', 'output.encoding is unsupported');
  const output = {
    encoding: 'utf8',
    maxStdoutBytes: validateInteger(spec.output.maxStdoutBytes, 'output.maxStdoutBytes', 1, MAX_OUTPUT_BYTES),
    maxStderrBytes: validateInteger(spec.output.maxStderrBytes, 'output.maxStderrBytes', 1, MAX_OUTPUT_BYTES),
    maxLogBytes: validateInteger(spec.output.maxLogBytes, 'output.maxLogBytes', 1, MAX_OUTPUT_BYTES),
  };
  if (spec.label !== undefined && (typeof spec.label !== 'string' || byteLength(spec.label) > 256)) {
    reject('command_validation_failed', 'label is invalid');
  }
  return {
    schemaVersion: COMMAND_SPEC_VERSION,
    mode: 'exec',
    executable: spec.executable,
    args: [...spec.args],
    cwd: { base: 'project', relative: spec.cwd.relative },
    environment: validateEnvironment(spec.environment),
    owner: { ...spec.owner },
    timeout,
    output,
    ...(spec.label === undefined ? {} : { label: spec.label }),
  };
}

export function createLocalAuthority({
  nodeId,
  projectRoot,
  platform = process.platform,
  nodeKind = process.env.ORBIT_NODE_MODE === 'wsl-node' ? 'wsl' : 'desktop',
  available = true,
  capabilities = LOCAL_TYPED_COMMAND_CAPABILITIES,
} = {}) {
  if (typeof nodeId !== 'string' || !nodeId.trim()) reject('command_validation_failed', 'authority nodeId is required');
  if (typeof projectRoot !== 'string' || !projectRoot.trim()) reject('unsafe_cwd');
  return Object.freeze({
    nodeId: nodeId.trim(),
    projectRoot,
    platform: canonicalPlatform(platform),
    nodeKind,
    available: available === true,
    capabilities: [...capabilities],
  });
}

function validateAuthority(spec, authority) {
  if (!authority?.available) reject('node_unavailable');
  if (!supportsTypedCommandProtocol(authority.capabilities)) reject('command_protocol_unsupported');
  if (spec.owner.nodeId !== authority.nodeId
      || spec.owner.platform !== authority.platform
      || spec.owner.nodeKind !== authority.nodeKind) {
    reject('command_platform_incompatible');
  }
  if (authority.nodeKind === 'wsl' && authority.platform !== 'linux') reject('command_platform_incompatible');
}

function pathInside(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
}

function isWslUnsafePath(value) {
  const text = String(value || '');
  return WINDOWS_PATH_RE.test(text)
    || WSL_WINDOWS_MOUNT_RE.test(text.replace(/\\/g, '/'))
    || /^\\\\wsl[$\\/]/i.test(text)
    || WSL_FORBIDDEN_SUFFIXES.test(text);
}

function nativeLinuxFilesystem(target, statfs = statfsSync) {
  try {
    const type = Number(statfs(target).type);
    return NATIVE_LINUX_FS_MAGIC.has(type);
  } catch {
    return false;
  }
}

export function resolveCommandCwd(spec, authority, {
  realpath = realpathSync.native,
  stat = statSync,
  statfs = statfsSync,
} = {}) {
  validateAuthority(spec, authority);
  const rel = spec.cwd.relative.replace(/\\/g, '/');
  if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) reject('unsafe_cwd');
  if (authority.nodeKind === 'wsl' && isWslUnsafePath(rel)) reject('unsafe_cwd');
  let root;
  let candidate;
  try {
    root = realpath(authority.projectRoot);
    candidate = realpath(resolve(root, rel));
    if (!stat(candidate).isDirectory()) reject('unsafe_cwd');
  } catch (error) {
    if (error instanceof CommandEngineError) throw error;
    reject('unsafe_cwd');
  }
  if (!pathInside(root, candidate)) reject('unsafe_cwd');
  if (authority.nodeKind === 'wsl'
      && (isWslUnsafePath(root) || isWslUnsafePath(candidate) || !nativeLinuxFilesystem(candidate, statfs))) {
    reject('unsafe_cwd');
  }
  return candidate;
}

function sanitizedPathEntries(pathValue, authority, {
  stat = statSync,
  realpath = realpathSync.native,
  // Injectable so the POSIX ownership rules are testable from any host. Production
  // always resolves on the authority node itself, where getuid() exists.
  getuid = () => (typeof process.getuid === 'function' ? process.getuid() : null),
} = {}) {
  const entries = String(pathValue || '').split(delimiter).filter(Boolean);
  const out = [];
  const temp = resolve(tmpdir());
  for (const raw of entries) {
    if (!isAbsolute(raw) || raw.includes('\0')) continue;
    if (authority.nodeKind === 'wsl' && isWslUnsafePath(raw)) continue;
    try {
      const canonical = realpath(raw);
      const info = stat(canonical);
      if (!info.isDirectory()) continue;
      const currentUid = getuid();
      if (authority.platform !== 'windows') {
        // World-writable is an escalation vector for every account on the box and is
        // rejected unconditionally, including for directories this user owns.
        if (info.mode & 0o002) continue;
        // Group-writable only lets OTHER accounts plant a binary. When the directory
        // belongs to the current user it grants them nothing they do not already have,
        // and rejecting it outright broke real toolchains: Homebrew ships
        // /opt/homebrew/bin as 0o775 owned by the installing user on Apple Silicon, so
        // `node` and `npm` became unresolvable and every macOS release build routed
        // through the typed engine (#5803) failed with executable_missing.
        if ((info.mode & 0o020)
            && !(currentUid !== null && Number(info.uid) === currentUid)) continue;
      }
      if (authority.platform !== 'windows'
          && currentUid !== null
          && Number(info.uid) !== 0
          && Number(info.uid) !== currentUid) continue;
      if (canonical === temp || pathInside(temp, canonical)) continue;
      if (!out.includes(canonical)) out.push(canonical);
    } catch {
      // Missing/unreadable PATH entries are not candidates.
    }
  }
  return out;
}

function executableCandidates(executable, entries, authority) {
  if (isAbsolute(executable)) return [executable];
  if (/[\\/]/.test(executable)) return [];
  if (authority.platform !== 'windows') return entries.map(entry => resolve(entry, executable));
  const extension = extname(executable).toLowerCase();
  if (extension) return WINDOWS_EXECUTABLE_SUFFIXES.has(extension)
    ? entries.map(entry => resolve(entry, executable))
    : [];
  return entries.flatMap(entry => [...WINDOWS_EXECUTABLE_SUFFIXES].map(suffix => resolve(entry, `${executable}${suffix}`)));
}

function fileIdentity(target, info, content) {
  return {
    path: target,
    device: Number(info.dev),
    inode: Number(info.ino),
    size: Number(info.size),
    mode: Number(info.mode),
    mtimeMs: Math.trunc(Number(info.mtimeMs)),
    digest: digest(content),
  };
}

function sameIdentity(left, right) {
  return !!left && !!right
    && left.path === right.path
    && left.device === right.device
    && left.inode === right.inode
    && left.size === right.size
    && left.mode === right.mode
    && left.mtimeMs === right.mtimeMs
    && left.digest === right.digest;
}

function readExecutableForIdentity(target, info, read = readFileSync) {
  if (info.size > MAX_HASH_BYTES) reject('unsafe_executable', 'executable exceeds identity hash bound');
  return read(target);
}

function parseShebang(content) {
  const first = Buffer.isBuffer(content)
    ? content.subarray(0, Math.min(content.length, 4096)).toString('utf8').split(/\r?\n/, 1)[0]
    : String(content).split(/\r?\n/, 1)[0];
  if (!first.startsWith('#!')) return null;
  const tokens = first.slice(2).trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;
  if (tokens[0] === '/usr/bin/env') {
    if (tokens.length !== 2 || tokens[1].startsWith('-')) reject('unsafe_executable', 'unsupported env shebang');
    return { executable: tokens[1], viaEnv: true };
  }
  return { executable: tokens[0], viaEnv: false };
}

function validExecutableType(content, platform) {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
  if (bytes.subarray(0, 2).equals(Buffer.from('#!'))) return platform !== 'windows';
  if (platform === 'windows') return bytes.subarray(0, 2).equals(Buffer.from('MZ'));
  if (platform === 'linux') return bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  if (platform === 'darwin') {
    const magic = bytes.subarray(0, 4).toString('hex');
    return new Set([
      'feedface',
      'feedfacf',
      'cefaedfe',
      'cffaedfe',
      'cafebabe',
      'bebafeca',
      'cafebabf',
      'bfbafeca',
    ]).has(magic);
  }
  return false;
}

function approvedNativeExecutablePath(target, authority) {
  if (authority.nodeKind === 'wsl') {
    if (isWslUnsafePath(target) || !nativeLinuxFilesystem(target)) return false;
    return ['/bin', '/usr', '/opt', '/snap', '/home', '/var/lib/orbit-node']
      .some(root => target === root || target.startsWith(`${root}/`))
      || pathInside(realpathSync.native(authority.projectRoot), target);
  }
  if (authority.platform === 'linux') {
    return ['/bin', '/usr', '/opt', '/snap', '/home'].some(root => target === root || target.startsWith(`${root}/`))
      || pathInside(realpathSync.native(authority.projectRoot), target);
  }
  if (authority.platform === 'darwin') {
    return ['/bin', '/usr', '/opt', '/Applications', '/Users'].some(root => target === root || target.startsWith(`${root}/`))
      || pathInside(realpathSync.native(authority.projectRoot), target);
  }
  if (authority.platform === 'windows') {
    if (target.startsWith('\\\\') || target.startsWith('//')) return false;
    const lower = target.toLowerCase();
    const approved = [
      process.env.SystemRoot,
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.LOCALAPPDATA,
      process.env.APPDATA,
      process.env.USERPROFILE,
      authority.projectRoot,
    ].filter(Boolean).map(item => resolve(item).toLowerCase());
    return approved.some(root => lower === root || lower.startsWith(`${root}\\`) || lower.startsWith(`${root}/`));
  }
  return false;
}

export async function resolveNativeExecutable(executable, authority, {
  pathValue = process.env.PATH,
  maxDepth = MAX_INTERPRETER_DEPTH,
  _seen = new Set(),
} = {}) {
  if (!authority?.available) reject('node_unavailable');
  if (!supportsTypedCommandProtocol(authority.capabilities)) reject('command_protocol_unsupported');
  if (typeof executable !== 'string' || !executable.trim() || executable.includes('\0')) reject('executable_missing');
  if (authority.nodeKind === 'wsl' && isWslUnsafePath(executable)) reject('unsafe_executable');
  if (maxDepth < 0) reject('unsafe_executable', 'interpreter chain is too deep');
  const entries = sanitizedPathEntries(pathValue, authority);
  const candidates = executableCandidates(executable, entries, authority);
  if (!candidates.length) reject('executable_missing');
  let sawUnsafe = false;
  for (const candidate of candidates) {
    try {
      const linkInfo = lstatSync(candidate);
      if (!linkInfo.isFile() && !linkInfo.isSymbolicLink()) {
        sawUnsafe = true;
        continue;
      }
      const canonical = realpathSync.native(candidate);
      if (_seen.has(canonical)) reject('unsafe_executable', 'interpreter cycle');
      const info = statSync(canonical);
      if (!info.isFile()) {
        sawUnsafe = true;
        continue;
      }
      if (authority.platform !== 'windows' && (info.mode & POSIX_EXECUTABLE_MODE) === 0) {
        sawUnsafe = true;
        continue;
      }
      const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
      if (authority.platform !== 'windows'
          && currentUid !== null
          && Number(info.uid) !== 0
          && Number(info.uid) !== currentUid) {
        sawUnsafe = true;
        continue;
      }
      if (authority.platform === 'windows' && !WINDOWS_EXECUTABLE_SUFFIXES.has(extname(canonical).toLowerCase())) {
        sawUnsafe = true;
        continue;
      }
      if (!approvedNativeExecutablePath(canonical, authority)) {
        sawUnsafe = true;
        continue;
      }
      if (authority.nodeKind === 'wsl'
          && (isWslUnsafePath(canonical) || WSL_FORBIDDEN_SUFFIXES.test(canonical) || !nativeLinuxFilesystem(canonical))) {
        sawUnsafe = true;
        continue;
      }
      const content = readExecutableForIdentity(canonical, info);
      if (!validExecutableType(content, authority.platform)) {
        sawUnsafe = true;
        continue;
      }
      const identity = fileIdentity(canonical, info, content);
      const shebang = authority.platform === 'windows' ? null : parseShebang(content);
      let interpreterChain = [];
      if (shebang) {
        const nextSeen = new Set(_seen);
        nextSeen.add(canonical);
        let interpreter;
        try {
          interpreter = await resolveNativeExecutable(shebang.executable, authority, {
            pathValue,
            maxDepth: maxDepth - 1,
            _seen: nextSeen,
          });
        } catch {
          reject('unsafe_executable', 'interpreter chain is not native and approved');
        }
        interpreterChain = [interpreter.identity, ...interpreter.interpreterChain];
      }
      return {
        requested: executable,
        path: canonical,
        resolutionSource: isAbsolute(executable) ? 'absolute' : 'sanitized-path',
        identity,
        interpreterChain,
        sanitizedPath: entries.join(delimiter),
        platform: authority.platform,
      };
    } catch (error) {
      if (error instanceof CommandEngineError) {
        if (error.code === 'unsafe_executable') sawUnsafe = true;
        else if (error.code !== 'executable_missing') throw error;
      }
    }
  }
  reject(sawUnsafe ? 'unsafe_executable' : 'executable_missing');
}

export function verifyResolvedExecutable(resolution) {
  try {
    const info = statSync(resolution.path);
    const current = fileIdentity(resolution.path, info, readExecutableForIdentity(resolution.path, info));
    if (!sameIdentity(resolution.identity, current)) reject('unsafe_executable', 'executable identity changed');
    for (const interpreter of resolution.interpreterChain || []) {
      const interpreterInfo = statSync(interpreter.path);
      const currentInterpreter = fileIdentity(
        interpreter.path,
        interpreterInfo,
        readExecutableForIdentity(interpreter.path, interpreterInfo),
      );
      if (!sameIdentity(interpreter, currentInterpreter)) reject('unsafe_executable', 'interpreter identity changed');
    }
    return true;
  } catch (error) {
    if (error instanceof CommandEngineError) throw error;
    reject('unsafe_executable', 'executable identity unavailable');
  }
}

function inheritedSafeEnvironment(source, sanitizedPath, platform = null) {
  const env = {};
  for (const [name, value] of Object.entries(source || {})) {
    if (value === undefined) continue;
    const upper = name.toUpperCase();
    if (FORBIDDEN_ENV_NAMES.has(upper)) continue;
    if (SAFE_ENV_NAMES.has(upper) || upper.startsWith('LC_')) env[name] = String(value);
  }
  env.PATH = Array.isArray(sanitizedPath) ? sanitizedPath.join(delimiter) : String(sanitizedPath || '');
  // PATHEXT governs what the SPAWNED program can resolve for itself, not what this engine
  // agrees to spawn — executableCandidates() only ever accepts WINDOWS_EXECUTABLE_SUFFIXES and
  // never reads PATHEXT. Restricting the child to .COM/.EXE therefore buys no safety while
  // breaking every Windows JS toolchain, because npm, npx, and node_modules/.bin ship .cmd
  // shims: `npm run build` resolves electron-builder.cmd or it fails outright.
  if (platform === 'windows') env.PATHEXT = '.COM;.EXE;.CMD;.BAT';
  return env;
}

function redactText(value, secrets) {
  let out = String(value ?? '');
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join('[REDACTED]');
    try {
      const encoded = Buffer.from(secret, 'utf8').toString('base64');
      if (encoded) out = out.split(encoded).join('[REDACTED]');
    } catch {
      // Ignore encoding failures; the exact value path still applies.
    }
  }
  return out;
}

function createStreamingRedactor(secrets) {
  const tokenMap = new Map();
  for (const secret of secrets) {
    if (!secret) continue;
    const values = [secret];
    try {
      values.push(Buffer.from(secret, 'utf8').toString('base64'));
    } catch {
      // The exact UTF-8 value remains protected.
    }
    for (const value of values) {
      if (!value) continue;
      const token = Buffer.from(value, 'utf8');
      tokenMap.set(token.toString('hex'), token);
    }
  }
  const tokens = [...tokenMap.values()].sort((left, right) => right.length - left.length);
  const replacement = Buffer.from('[REDACTED]', 'utf8');
  const maxTokenBytes = tokens.reduce((max, token) => Math.max(max, token.length), 0);
  let pending = Buffer.alloc(0);

  const transform = (chunk = Buffer.alloc(0), final = false) => {
    const input = Buffer.concat([pending, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    if (!tokens.length) {
      pending = Buffer.alloc(0);
      return input;
    }
    const safeLimit = final ? input.length : Math.max(0, input.length - maxTokenBytes + 1);
    const parts = [];
    let index = 0;
    while (index < safeLimit) {
      const matched = tokens.find(token => (
        index + token.length <= input.length
        && input.subarray(index, index + token.length).equals(token)
      ));
      if (matched) {
        parts.push(replacement);
        index += matched.length;
      } else {
        parts.push(input.subarray(index, index + 1));
        index += 1;
      }
    }
    pending = input.subarray(index);
    return parts.length ? Buffer.concat(parts) : Buffer.alloc(0);
  };

  return {
    push(chunk) {
      return transform(chunk, false);
    },
    flush() {
      return transform(Buffer.alloc(0), true);
    },
  };
}

export async function buildCommandEnvironment(spec, resolution, {
  sourceEnvironment = process.env,
  resolveSecret = null,
} = {}) {
  const env = inheritedSafeEnvironment(sourceEnvironment, resolution.sanitizedPath, resolution.platform);
  const secrets = [];
  const secretReferences = [];
  const droppedSecrets = [];
  for (const [name, descriptor] of Object.entries(spec.environment.set)) {
    if (descriptor.kind === 'literal') {
      env[name] = descriptor.value;
      continue;
    }
    const missingDetail = `${name} references missing vault service '${descriptor.service}'`;
    let value;
    let resolutionFailed = false;
    if (typeof resolveSecret !== 'function') {
      resolutionFailed = true;
    } else {
      try {
        value = await resolveSecret({ service: descriptor.service, field: descriptor.field, name });
      } catch {
        resolutionFailed = true;
      }
      if (typeof value !== 'string' || !value) resolutionFailed = true;
    }
    if (resolutionFailed) {
      if (descriptor.optional === true) {
        droppedSecrets.push({ name, service: descriptor.service });
        continue;
      }
      reject('secret_unavailable', missingDetail);
    }
    env[name] = value;
    secrets.push(value);
    secretReferences.push({ name, service: descriptor.service, field: descriptor.field || null });
  }
  for (const name of spec.environment.unset) delete env[name];
  return { env, secrets, secretReferences, droppedSecrets };
}

function appendBoundedTail(current, chunk, maxBytes) {
  const next = Buffer.concat([current, chunk]);
  return next.length <= maxBytes ? next : next.subarray(next.length - maxBytes);
}

function baseResult({ executionId, requestKey, nodeId }) {
  return {
    resultVersion: COMMAND_RESULT_VERSION,
    executionId,
    requestKey,
    state: 'terminal',
    outcome: 'failed_to_spawn',
    nodeId,
    started: false,
    exitCode: null,
    signal: null,
    timedOut: false,
    cancelled: false,
    forced: false,
    outputTruncated: false,
    stdout: '',
    stderr: '',
    error: null,
  };
}

export function commandErrorResult(error, {
  executionId = randomUUID(),
  requestKey = null,
  nodeId = null,
} = {}) {
  const code = error instanceof CommandEngineError ? error.code : 'failed_to_spawn';
  const outcome = TERMINAL_OUTCOMES.has(code) ? code : 'failed_to_spawn';
  const details = error instanceof CommandEngineError ? error.details : null;
  const message = typeof details === 'string' && details
    ? `${safeErrorMessage(code)} (${details})`
    : safeErrorMessage(code);
  return {
    ...baseResult({ executionId, requestKey, nodeId }),
    outcome,
    error: { code, message },
  };
}

function auditExecutable(resolution) {
  return {
    requestedDigest: digest(resolution.requested),
    resolutionSource: resolution.resolutionSource,
    resolvedPath: resolution.path,
    identity: {
      device: resolution.identity.device,
      inode: resolution.identity.inode,
      size: resolution.identity.size,
      mode: resolution.identity.mode,
      mtimeMs: resolution.identity.mtimeMs,
      digest: resolution.identity.digest,
    },
    interpreterChain: resolution.interpreterChain.map(item => ({
      path: item.path,
      digest: item.digest,
      device: item.device,
      inode: item.inode,
    })),
  };
}

function emitAudit(audit, record) {
  try {
    if (typeof audit === 'function') audit(Object.freeze(record));
  } catch {
    // Audit delivery must not destabilize process cleanup.
  }
}

function pruneIdempotencyRegistry() {
  while (idempotencyRegistry.size > MAX_IDEMPOTENCY_ENTRIES) {
    idempotencyRegistry.delete(idempotencyRegistry.keys().next().value);
  }
}

async function processStartIdentity(pid, platform) {
  if (platform === 'linux') {
    try {
      const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const commandEnd = raw.lastIndexOf(')');
      const fieldsAfterCommand = commandEnd >= 0
        ? raw.slice(commandEnd + 1).trim().split(/\s+/)
        : [];
      return { pid, startMarker: fieldsAfterCommand[19] || null };
    } catch {
      return { pid, startMarker: null };
    }
  }
  return { pid, startMarker: null };
}

function processIdentityStillMatches(expected, platform) {
  if (!expected?.pid) return false;
  if (platform !== 'linux' || expected.startMarker == null) return true;
  try {
    const raw = readFileSync(`/proc/${expected.pid}/stat`, 'utf8');
    const commandEnd = raw.lastIndexOf(')');
    const fieldsAfterCommand = commandEnd >= 0
      ? raw.slice(commandEnd + 1).trim().split(/\s+/)
      : [];
    return (fieldsAfterCommand[19] || null) === expected.startMarker;
  } catch {
    return false;
  }
}

function signalOwnedTree(child, authority, signal, {
  spawnImpl = nodeSpawn,
  expectedIdentity = null,
} = {}) {
  if (!child?.pid || child.exitCode !== null) return false;
  if (expectedIdentity && !processIdentityStillMatches(expectedIdentity, authority.platform)) return false;
  if (authority.platform === 'windows') {
    try {
      const killer = spawnImpl('taskkill.exe', [
        ...(signal === 'SIGKILL' ? ['/F'] : []),
        '/T',
        '/PID',
        String(child.pid),
      ], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.unref?.();
      return true;
    } catch {
      try { child.kill(); return true; } catch { return false; }
    }
  }
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch {
    try { child.kill(signal); return true; } catch { return false; }
  }
}

async function createDirectHandle({
  spec: rawSpec,
  authority,
  requestKey,
  site,
  project,
  resolvedExecutable = null,
  resolveSecret = null,
  sourceEnvironment = process.env,
  audit = null,
  onStdout = null,
  onStderr = null,
  spawnImpl = nodeSpawn,
}) {
  const executionId = randomUUID();
  if (typeof requestKey !== 'string' || !requestKey.trim()) {
    throw new CommandEngineError('command_validation_failed', 'requestKey is required');
  }
  const spec = validateCommandSpecV1(rawSpec);
  validateAuthority(spec, authority);
  const cwd = resolveCommandCwd(spec, authority);
  const resolution = resolvedExecutable || await resolveNativeExecutable(spec.executable, authority);
  if (resolution.requested !== spec.executable) reject('unsafe_executable', 'resolution does not match executable');
  verifyResolvedExecutable(resolution);
  const environment = await buildCommandEnvironment(spec, resolution, { sourceEnvironment, resolveSecret });
  verifyResolvedExecutable(resolution);

  const specDigest = digest(spec);
  const startEvidence = {
    auditVersion: 1,
    executionId,
    requestKey,
    site: String(site || 'direct-command').slice(0, 80),
    project: String(project || '').slice(0, 160),
    nodeId: authority.nodeId,
    platform: authority.platform,
    nodeKind: authority.nodeKind,
    schemaVersion: spec.schemaVersion,
    mode: spec.mode,
    specDigest,
    executable: auditExecutable(resolution),
    argvCount: spec.args.length,
    argvDigests: spec.args.map(arg => digest(arg)),
    cwd,
    environment: {
      policy: spec.environment.inherit,
      literalNames: Object.entries(spec.environment.set).filter(([, value]) => value.kind === 'literal').map(([name]) => name),
      secretReferences: environment.secretReferences,
      unsetNames: [...spec.environment.unset],
    },
    fallbackAttempted: false,
    fallbackNodeId: null,
    decision: 'start-approved',
  };
  let child;
  try {
    child = spawnImpl(resolution.path, [...spec.args], {
      cwd,
      env: environment.env,
      shell: false,
      detached: authority.platform !== 'windows',
      windowsHide: authority.platform === 'windows',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const result = commandErrorResult(new CommandEngineError('failed_to_spawn'), {
      executionId,
      requestKey,
      nodeId: authority.nodeId,
    });
    emitAudit(audit, { ...startEvidence, decision: 'terminal', outcome: result.outcome, errorCode: result.error.code });
    return { child: null, result: Promise.resolve(result), cancel: async () => result, markNodeLost: async () => result, executionId, requestKey, resolution };
  }

  const processIdentity = await processStartIdentity(child.pid, authority.platform);
  const processTreeIdentity = authority.platform === 'windows' ? `pid:${child.pid}` : `pgid:${child.pid}`;
  emitAudit(audit, {
    ...startEvidence,
    processIdentity,
    processTreeIdentity,
    decision: 'start',
  });
  let stdoutTail = Buffer.alloc(0);
  let stderrTail = Buffer.alloc(0);
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let eventBytes = 0;
  let logBytes = 0;
  const maxEventBytes = Math.min(
    spec.output.maxStdoutBytes + spec.output.maxStderrBytes,
    spec.output.maxLogBytes,
    MAX_OUTPUT_BYTES,
  );
  let outputTruncated = false;
  let timer = null;
  let graceTimer = null;
  let terminationOwner = null;
  let forceSent = false;
  let settled = false;
  let settleResult;
  let resolveResult;
  const stdoutRedactor = createStreamingRedactor(environment.secrets);
  const stderrRedactor = createStreamingRedactor(environment.secrets);
  const result = new Promise(resolveResultPromise => { resolveResult = resolveResultPromise; });

  const emitRedacted = (stream, redacted) => {
    if (!redacted.length) return;
    if (stream === 'stdout') {
      stdoutTail = appendBoundedTail(stdoutTail, redacted, spec.output.maxStdoutBytes);
    } else {
      stderrTail = appendBoundedTail(stderrTail, redacted, spec.output.maxStderrBytes);
    }
    const remainingEvent = Math.max(0, maxEventBytes - eventBytes);
    const remainingLog = Math.max(0, spec.output.maxLogBytes - logBytes);
    const emitBytes = Math.min(redacted.length, remainingEvent, remainingLog);
    if (emitBytes < redacted.length) outputTruncated = true;
    if (emitBytes > 0) {
      const emitted = redacted.subarray(0, emitBytes);
      eventBytes += emitted.length;
      logBytes += emitted.length;
      try {
        if (stream === 'stdout') onStdout?.(emitted);
        else onStderr?.(emitted);
      } catch {
        // Consumer failures do not stop pipe draining or child cleanup.
      }
    }
  };

  const finish = (patch) => {
    if (settled) return settleResult;
    settled = true;
    if (timer) clearTimeout(timer);
    if (graceTimer) clearTimeout(graceTimer);
    emitRedacted('stdout', stdoutRedactor.flush());
    emitRedacted('stderr', stderrRedactor.flush());
    const outcome = patch.outcome;
    const terminal = {
      ...baseResult({ executionId, requestKey, nodeId: authority.nodeId }),
      ...patch,
      state: 'terminal',
      outcome,
      started: true,
      outputTruncated,
      stdout: redactText(stdoutTail.toString('utf8'), environment.secrets),
      stderr: redactText(stderrTail.toString('utf8'), environment.secrets),
      error: patch.error || null,
      droppedSecrets: environment.droppedSecrets,
    };
    settleResult = terminal;
    emitAudit(audit, {
      auditVersion: 1,
      executionId,
      requestKey,
      site: startEvidence.site,
      project: startEvidence.project,
      nodeId: authority.nodeId,
      platform: authority.platform,
      nodeKind: authority.nodeKind,
      schemaVersion: spec.schemaVersion,
      mode: spec.mode,
      specDigest,
      executable: startEvidence.executable,
      argvCount: spec.args.length,
      argvDigests: startEvidence.argvDigests,
      cwd,
      environment: startEvidence.environment,
      processIdentity,
      processTreeIdentity,
      decision: 'terminal',
      outcome,
      exitCode: terminal.exitCode,
      signal: terminal.signal,
      timeoutOwner: terminal.timedOut ? terminationOwner : null,
      cancellationOwner: terminal.cancelled ? terminationOwner : null,
      forced: terminal.forced,
      output: { stdoutBytes, stderrBytes, eventBytes, logBytes, truncated: outputTruncated },
      fallbackAttempted: false,
      fallbackNodeId: null,
    });
    resolveResult(terminal);
    return terminal;
  };

  const consume = (stream, chunk) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (stream === 'stdout') {
      stdoutBytes += buffer.length;
      if (stdoutBytes > spec.output.maxStdoutBytes) outputTruncated = true;
    } else {
      stderrBytes += buffer.length;
      if (stderrBytes > spec.output.maxStderrBytes) outputTruncated = true;
    }
    const redacted = stream === 'stdout'
      ? stdoutRedactor.push(buffer)
      : stderrRedactor.push(buffer);
    emitRedacted(stream, redacted);
  };

  child.stdout?.on('data', chunk => consume('stdout', chunk));
  child.stderr?.on('data', chunk => consume('stderr', chunk));
  child.once('error', () => finish({
    outcome: 'failed_to_spawn',
    exitCode: null,
    signal: null,
    error: { code: 'failed_to_spawn', message: safeErrorMessage('failed_to_spawn') },
  }));
  child.once('close', (code, signal) => {
    if (settled) return;
    if (terminationOwner === 'node-lost') {
      finish({ outcome: 'node_lost', exitCode: code, signal, error: { code: 'node_lost', message: safeErrorMessage('node_lost') } });
    } else if (forceSent) {
      finish({
        outcome: 'killed_after_grace',
        exitCode: code,
        signal,
        timedOut: terminationOwner === 'timeout',
        cancelled: terminationOwner === 'cancel',
        forced: true,
      });
    } else if (terminationOwner === 'timeout') {
      finish({ outcome: 'timed_out', exitCode: code, signal, timedOut: true });
    } else if (terminationOwner === 'cancel') {
      finish({ outcome: 'cancelled', exitCode: code, signal, cancelled: true });
    } else {
      finish({ outcome: code === 0 ? 'completed' : 'nonzero_exit', exitCode: code, signal });
    }
  });

  const terminate = async (owner) => {
    if (settled) return settleResult;
    if (!terminationOwner) terminationOwner = owner;
    if (owner === 'node-lost') terminationOwner = owner;
    signalOwnedTree(child, authority, 'SIGTERM', { spawnImpl, expectedIdentity: processIdentity });
    if (spec.timeout.graceMilliseconds === 0) {
      forceSent = signalOwnedTree(child, authority, 'SIGKILL', { spawnImpl, expectedIdentity: processIdentity });
      return result;
    }
    if (!graceTimer) {
      graceTimer = setTimeout(() => {
        if (settled) return;
        forceSent = signalOwnedTree(child, authority, 'SIGKILL', { spawnImpl, expectedIdentity: processIdentity });
      }, spec.timeout.graceMilliseconds);
      graceTimer.unref?.();
    }
    return result;
  };

  timer = setTimeout(() => { void terminate('timeout'); }, spec.timeout.milliseconds);
  timer.unref?.();

  return {
    child,
    result,
    cancel: () => terminate('cancel'),
    markNodeLost: () => terminate('node-lost'),
    executionId,
    requestKey,
    resolution,
    processIdentity,
  };
}

export async function startDirectCommand(options) {
  const requestKey = options?.requestKey;
  if (typeof requestKey !== 'string' || !requestKey.trim()) {
    throw new CommandEngineError('command_validation_failed', 'requestKey is required');
  }
  if (idempotencyRegistry.has(requestKey)) return idempotencyRegistry.get(requestKey);
  const pending = createDirectHandle(options);
  idempotencyRegistry.set(requestKey, pending);
  pruneIdempotencyRegistry();
  try {
    return await pending;
  } catch (error) {
    const rejected = commandErrorResult(error, {
      requestKey,
      nodeId: options?.authority?.nodeId || null,
    });
    emitAudit(options?.audit, {
      auditVersion: 1,
      executionId: rejected.executionId,
      requestKey,
      site: String(options?.site || 'direct-command').slice(0, 80),
      project: String(options?.project || '').slice(0, 160),
      nodeId: options?.authority?.nodeId || null,
      platform: options?.authority?.platform || null,
      nodeKind: options?.authority?.nodeKind || null,
      decision: 'terminal-rejected',
      outcome: rejected.outcome,
      errorCode: rejected.error?.code || 'failed_to_spawn',
      fallbackAttempted: false,
      fallbackNodeId: null,
    });
    const handle = Object.freeze({
      child: null,
      result: Promise.resolve(rejected),
      cancel: async () => rejected,
      markNodeLost: async () => rejected,
      executionId: rejected.executionId,
      requestKey,
      resolution: options?.resolvedExecutable || null,
      processIdentity: null,
    });
    idempotencyRegistry.set(requestKey, handle);
    return handle;
  }
}

export async function runDirectCommand(options) {
  const executionId = randomUUID();
  try {
    const handle = await startDirectCommand(options);
    return await handle.result;
  } catch (error) {
    return commandErrorResult(error, {
      executionId,
      requestKey: options?.requestKey || null,
      nodeId: options?.authority?.nodeId || null,
    });
  }
}

export function clearDirectCommandIdempotencyForTests() {
  idempotencyRegistry.clear();
}

export const _directCommandInternalsForTests = Object.freeze({
  canonicalPlatform,
  digest,
  inheritedSafeEnvironment,
  isWslUnsafePath,
  nativeLinuxFilesystem,
  redactText,
  sameIdentity,
  sanitizedPathEntries,
  validExecutableType,
});
