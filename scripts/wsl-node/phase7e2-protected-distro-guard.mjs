import assert from 'node:assert/strict';
import { spawnSync } from '../../src/managed-child-process.js';
import { createHash } from 'node:crypto';

export const PROTECTED_NAME = 'Ubuntu-24.04';
export const FORBIDDEN_GLOBAL_ACTIONS = new Set(['--shutdown', 'shutdown']);

export function normalizeDistroName(value) {
  return String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase('en-US');
}

export function assertExactDisposableName(name, allowedNames) {
  assert.equal(typeof name, 'string', 'lifecycle target must be an exact string');
  assert.ok(name.length > 0, 'lifecycle target must not be empty');
  assert.equal(/[?*[\]]/.test(name), false, 'wildcard lifecycle targets are forbidden');
  assert.notEqual(
    normalizeDistroName(name),
    normalizeDistroName(PROTECTED_NAME),
    `protected distribution ${PROTECTED_NAME} cannot be a lifecycle target`,
  );
  assert.ok(allowedNames.includes(name), `distribution ${name} is not in the exact disposable allowlist`);
  return name;
}

export function assertLifecycleCommand(action, name, allowedNames) {
  assert.equal(FORBIDDEN_GLOBAL_ACTIONS.has(String(action).toLocaleLowerCase('en-US')), false,
    'global WSL shutdown is forbidden');
  assert.ok(['import', 'start', 'stop', 'export', 'unregister'].includes(action),
    `unsupported lifecycle action: ${action}`);
  return assertExactDisposableName(name, allowedNames);
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function run(file, args, { encoding = 'utf8', allowFailure = false } = {}) {
  const result = spawnSync(file, args, {
    encoding,
    windowsHide: true,
    shell: false,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (!allowFailure && (result.error || result.status !== 0)) {
    throw result.error ?? new Error(
      `${file} ${args.join(' ')} failed (${result.status}): ${String(result.stderr ?? '').trim()}`,
    );
  }
  return result;
}

function decodeWslList(buffer) {
  if (!Buffer.isBuffer(buffer)) return String(buffer ?? '').replaceAll('\0', '');
  return buffer.toString('utf16le').replaceAll('\0', '');
}

export function listDistributions() {
  const output = decodeWslList(run('wsl.exe', ['--list', '--verbose'], { encoding: null }).stdout);
  const distributions = new Map();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const match = line.match(/^\s*(\*)?\s*(.+?)\s{2,}(Running|Stopped)\s+(\d+)\s*$/i);
    if (!match) continue;
    distributions.set(match[2], {
      name: match[2],
      default: Boolean(match[1]),
      state: match[3].toLocaleLowerCase('en-US'),
      version: Number(match[4]),
    });
  }
  return distributions;
}

export function readRegistryDistributions() {
  const root = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss`;
  const defaultOutput = run('reg.exe', ['query', root, '/v', 'DefaultDistribution']).stdout;
  const defaultMatch = defaultOutput.match(/DefaultDistribution\s+REG_SZ\s+(\{[^}]+\})/i);
  assert.ok(defaultMatch, 'WSL DefaultDistribution registry identity is unavailable');
  const output = run('reg.exe', ['query', root, '/s']).stdout;
  const identities = new Map();
  let identity = null;
  for (const line of output.split(/\r?\n/)) {
    const key = line.match(/\\(\{[^}]+\})\s*$/);
    if (key) {
      identity = key[1];
      continue;
    }
    const name = line.match(/^\s*DistributionName\s+REG_SZ\s+(.+?)\s*$/i);
    if (identity && name) identities.set(name[1], identity);
  }
  return { defaultIdentity: defaultMatch[1], identities };
}

function protectedProbe() {
  return String.raw`set -eu
printf '%s\n' '---BOOT---'
cat /proc/sys/kernel/random/boot_id
printf '%s\n' '---MACHINE---'
sha256sum /etc/machine-id | cut -d' ' -f1
printf '%s\n' '---OS_RELEASE_B64---'
base64 -w0 /etc/os-release
printf '\n%s\n' '---WSL_CONF_B64---'
if [ -f /etc/wsl.conf ]; then base64 -w0 /etc/wsl.conf; else printf 'MISSING'; fi
printf '\n%s\n' '---AUTHORITY---'
present=0
for p in /var/lib/orbit /var/lib/orbit-node /etc/orbit /opt/orbit /etc/systemd/system/orbit-node.service /usr/local/lib/orbit; do
  if [ -e "$p" ]; then printf '%s\n' "$p"; present=1; fi
done
if [ "$present" -eq 0 ]; then printf '%s\n' 'missing'; fi
printf '%s\n' '---INVENTORY---'
dpkg-query -W -f='\${binary:Package}\t\${Version}\t\${Architecture}\n' | LC_ALL=C sort`;
}

function parseSections(output) {
  const sections = new Map();
  let current = null;
  for (const line of output.split(/\r?\n/)) {
    const marker = line.match(/^---([A-Z0-9_]+)---$/);
    if (marker) {
      current = marker[1];
      sections.set(current, []);
    } else if (current) {
      sections.get(current).push(line);
    }
  }
  return Object.fromEntries([...sections].map(([key, lines]) => {
    while (lines.at(-1) === '') lines.pop();
    return [key, lines.join('\n')];
  }));
}

export function captureProtectedState() {
  const distributions = listDistributions();
  const protectedDistro = distributions.get(PROTECTED_NAME);
  assert.ok(protectedDistro, `${PROTECTED_NAME} is not registered`);
  assert.equal(protectedDistro.state, 'running', `${PROTECTED_NAME} is not running`);
  assert.equal(protectedDistro.default, true, `${PROTECTED_NAME} is not default`);

  const registry = readRegistryDistributions();
  const registryIdentity = registry.identities.get(PROTECTED_NAME);
  assert.ok(registryIdentity, `${PROTECTED_NAME} registry identity is unavailable`);
  assert.equal(registry.defaultIdentity.toLocaleLowerCase('en-US'),
    registryIdentity.toLocaleLowerCase('en-US'), `${PROTECTED_NAME} registry identity is not default`);

  const result = run('wsl.exe', [
    '--distribution', PROTECTED_NAME,
    '--user', 'root',
    '--exec', '/bin/sh', '-c', protectedProbe(),
  ]);
  const sections = parseSections(result.stdout);
  assert.equal(sections.AUTHORITY, 'missing', `${PROTECTED_NAME} contains Orbit authority state`);
  const osReleaseBytes = Buffer.from(sections.OS_RELEASE_B64, 'base64');
  const wslConfBytes = sections.WSL_CONF_B64 === 'MISSING'
    ? null
    : Buffer.from(sections.WSL_CONF_B64, 'base64');
  const inventory = `${sections.INVENTORY}\n`;
  return {
    name: PROTECTED_NAME,
    registryIdentity,
    running: true,
    default: true,
    bootId: sections.BOOT,
    machineIdSha256: sections.MACHINE,
    osReleaseBytes,
    osReleaseSha256: sha256(osReleaseBytes),
    wslConfBytes,
    wslConfSha256: wslConfBytes ? sha256(wslConfBytes) : sha256('missing'),
    packageInventory: inventory,
    packageInventorySha256: sha256(inventory),
    orbitAuthorityState: 'missing',
  };
}

export function compareProtectedState(baseline, current, stage) {
  for (const key of [
    'name',
    'registryIdentity',
    'running',
    'default',
    'bootId',
    'machineIdSha256',
    'osReleaseSha256',
    'wslConfSha256',
    'packageInventorySha256',
    'orbitAuthorityState',
  ]) {
    assert.deepEqual(current[key], baseline[key], `${stage}: protected state changed at ${key}`);
  }
  assert.equal(current.osReleaseBytes.equals(baseline.osReleaseBytes), true,
    `${stage}: os-release bytes changed`);
  assert.equal(
    current.wslConfBytes === null
      ? baseline.wslConfBytes === null
      : current.wslConfBytes.equals(baseline.wslConfBytes),
    true,
    `${stage}: wsl.conf bytes changed`,
  );
  assert.equal(current.packageInventory, baseline.packageInventory,
    `${stage}: protected package inventory changed`);
}

export function captureQuickProtectedState(expectedIdentity) {
  const distributions = listDistributions();
  const protectedDistro = distributions.get(PROTECTED_NAME);
  assert.ok(protectedDistro, `${PROTECTED_NAME} is not registered`);
  assert.equal(protectedDistro.state, 'running', `${PROTECTED_NAME} stopped during child run`);
  assert.equal(protectedDistro.default, true, `${PROTECTED_NAME} lost default status during child run`);
  const registry = readRegistryDistributions();
  const identity = registry.identities.get(PROTECTED_NAME);
  assert.equal(identity?.toLocaleLowerCase('en-US'), expectedIdentity.toLocaleLowerCase('en-US'),
    `${PROTECTED_NAME} registry identity changed during child run`);
  assert.equal(registry.defaultIdentity.toLocaleLowerCase('en-US'),
    expectedIdentity.toLocaleLowerCase('en-US'), `${PROTECTED_NAME} lost registry default status`);
  const bootId = run('wsl.exe', [
    '--distribution', PROTECTED_NAME,
    '--user', 'root',
    '--exec', '/bin/cat', '/proc/sys/kernel/random/boot_id',
  ]).stdout.trim();
  return { bootId };
}
