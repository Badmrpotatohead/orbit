import { spawnSync } from './instrumented-child-process.js';
import { execFile } from './managed-child-process.js';

const SUPPORTED_UBUNTU = Object.freeze([
  { version: '24.04', match: /(?:^|[-\s])24\.04(?:$|[-\s])/i },
  { version: '22.04', match: /(?:^|[-\s])22\.04(?:$|[-\s])/i },
]);

function decodeWslOutput(value) {
  if (typeof value === 'string') return value.replace(/^\uFEFF/, '');
  if (!Buffer.isBuffer(value)) return '';
  const utf16 = value.length >= 2 && (
    value[0] === 0xff && value[1] === 0xfe
    || value.subarray(0, Math.min(value.length, 80)).some((byte, index) => index % 2 === 1 && byte === 0)
  );
  return value.toString(utf16 ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
}

export function parseWindowsWslList(value) {
  const rows = [];
  for (const rawLine of decodeWslOutput(value).split(/\r?\n/)) {
    const line = rawLine.replace(/\0/g, '').trim();
    if (!line || /^(?:NAME|Windows Subsystem for Linux)/i.test(line)) continue;
    const match = line.match(/^\*?\s*(.+?)\s{2,}(Running|Stopped)\s+([12])\s*$/i);
    if (!match) continue;
    const name = match[1].trim();
    const supported = SUPPORTED_UBUNTU.find((entry) => entry.match.test(name)) || null;
    rows.push(Object.freeze({
      name,
      state: match[2].toLowerCase(),
      wslVersion: Number(match[3]),
      ubuntuVersion: supported?.version || null,
      supported: Boolean(supported) && Number(match[3]) === 2,
    }));
  }
  return Object.freeze(rows);
}

function computeWindowsWslReadiness({
  platform = process.platform,
  run = (command, args) => spawnSync(command, args, {
    encoding: null,
    windowsHide: true,
    timeout: 5_000,
  }),
} = {}) {
  if (platform !== 'win32') {
    return Object.freeze({
      schemaVersion: 1,
      available: false,
      state: 'not_applicable',
      distributions: Object.freeze([]),
    });
  }
  let result;
  try {
    result = run('wsl.exe', ['--list', '--verbose']);
  } catch {
    result = null;
  }
  if (!result || result.error || result.status !== 0) {
    return Object.freeze({
      schemaVersion: 1,
      available: false,
      state: 'wsl_unavailable',
      distributions: Object.freeze([]),
    });
  }
  const distributions = parseWindowsWslList(result.stdout);
  const supported = distributions.filter((entry) => entry.supported);
  const state = supported.some((entry) => entry.state === 'running')
    ? 'supported_found'
    : supported.length
      ? 'supported_stopped'
      : 'no_supported_ubuntu';
  return Object.freeze({
    schemaVersion: 1,
    available: true,
    state,
    distributions,
  });
}

let processReadiness = null;
let processReadinessInFlight = null;

function runWindowsWslInventoryAsync(command = 'wsl.exe', args = ['--list', '--verbose']) {
  return new Promise((resolve) => {
    execFile(command, args, {
      encoding: null,
      windowsHide: true,
      timeout: 5_000,
      maxBuffer: 256 * 1024,
    }, (error, stdout, stderr) => {
      resolve({ status: error ? Number(error.code) || -1 : 0, error, stdout, stderr });
    });
  });
}

async function computeWindowsWslReadinessAsync({
  platform = process.platform,
  run = runWindowsWslInventoryAsync,
} = {}) {
  if (platform !== 'win32') {
    return Object.freeze({
      schemaVersion: 1,
      available: false,
      state: 'not_applicable',
      distributions: Object.freeze([]),
    });
  }
  let result;
  try {
    result = await run('wsl.exe', ['--list', '--verbose']);
  } catch {
    result = null;
  }
  if (!result || result.error || result.status !== 0) {
    return Object.freeze({
      schemaVersion: 1,
      available: false,
      state: 'wsl_unavailable',
      distributions: Object.freeze([]),
    });
  }
  const distributions = parseWindowsWslList(result.stdout);
  const supported = distributions.filter((entry) => entry.supported);
  return Object.freeze({
    schemaVersion: 1,
    available: true,
    state: supported.some((entry) => entry.state === 'running')
      ? 'supported_found'
      : supported.length ? 'supported_stopped' : 'no_supported_ubuntu',
    distributions,
  });
}

export function refreshWindowsWslReadiness(options = {}) {
  processReadiness = computeWindowsWslReadiness(options);
  return processReadiness;
}

export function readWindowsWslReadiness(options) {
  // Injected platform/run options are probes and tests, not the machine-wide
  // server fact. Keep them isolated from the process-lifetime cache.
  if (options && Object.keys(options).length) return computeWindowsWslReadiness(options);
  if (!processReadiness) processReadiness = computeWindowsWslReadiness({});
  return processReadiness;
}

// Runtime routes must use the asynchronous authority. The synchronous reader
// remains for deterministic dependency-injected probes and compatibility, but
// no dashboard request may block Electron's server thread on wsl.exe.
export async function readWindowsWslReadinessAsync(options) {
  if (options && Object.keys(options).length) return computeWindowsWslReadinessAsync(options);
  if (processReadiness) return processReadiness;
  if (!processReadinessInFlight) {
    processReadinessInFlight = computeWindowsWslReadinessAsync({})
      .then((value) => {
        processReadiness = value;
        return value;
      })
      .finally(() => { processReadinessInFlight = null; });
  }
  return processReadinessInFlight;
}
