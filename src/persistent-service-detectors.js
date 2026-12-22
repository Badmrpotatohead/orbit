import { execFile } from './managed-child-process.js';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const PM2_JLIST_TIMEOUT_MS = 5_000;
const PM2_JLIST_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

function canonicalPath(value) {
  const normalized = resolve(String(value || '')).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isPathInside(rootPath, candidatePath) {
  if (!rootPath || !candidatePath) return false;
  const root = canonicalPath(rootPath);
  const candidate = canonicalPath(candidatePath);
  return candidate === root || candidate.startsWith(`${root}/`);
}

function pm2Service(entry, source, worktreePath) {
  if (!entry || typeof entry !== 'object') return null;
  const environment = entry.pm2_env && typeof entry.pm2_env === 'object' ? entry.pm2_env : entry;
  const cwd = String(environment.pm_cwd || entry.pm_cwd || '').trim();
  const execPath = String(environment.pm_exec_path || entry.pm_exec_path || '').trim();
  const matchedPath = isPathInside(worktreePath, cwd)
    ? cwd
    : isPathInside(worktreePath, execPath) ? execPath : '';
  if (!matchedPath) return null;
  return {
    manager: 'pm2',
    name: String(entry.name || environment.name || `pm2-${entry.pm_id ?? environment.pm_id ?? 'unknown'}`),
    cwd: cwd || dirname(execPath),
    execPath: execPath || null,
    matchedPath,
    sources: [source],
  };
}

function parsePm2List(value, source, worktreePath) {
  const text = String(value || '').trim();
  if (!text) return [];
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  const parsed = JSON.parse(start >= 0 && end >= start ? text.slice(start, end + 1) : text);
  if (!Array.isArray(parsed)) throw new Error(`${source} did not contain a JSON array`);
  return parsed.map(entry => pm2Service(entry, source, worktreePath)).filter(Boolean);
}

function runExecFile(execFileImpl, command, args, options) {
  return new Promise((resolveResult) => {
    try {
      execFileImpl(command, args, options, (error, stdout, stderr) => {
        resolveResult({ error: error || null, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    } catch (error) {
      resolveResult({ error, stdout: '', stderr: '' });
    }
  });
}

function diagnostic(manager, source, error) {
  return {
    manager,
    source,
    error: String(error?.message || error || 'unknown detector failure'),
  };
}

function mergeServices(services) {
  const merged = new Map();
  for (const service of services) {
    const key = [service.manager, service.name, canonicalPath(service.cwd), canonicalPath(service.execPath || service.cwd)].join('\u0000');
    const prior = merged.get(key);
    if (!prior) {
      merged.set(key, { ...service, sources: [...service.sources] });
      continue;
    }
    prior.sources = [...new Set([...prior.sources, ...service.sources])];
  }
  return [...merged.values()];
}

export async function inspectPm2PersistentServices({
  worktreePath,
  pm2Home = process.env.PM2_HOME || join(homedir(), '.pm2'),
  readFileImpl = readFile,
  execFileImpl = execFile,
  command = null,
} = {}) {
  const dumpPath = join(pm2Home, 'dump.pm2');
  const liveCommand = command || (process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : 'pm2');
  const liveArgs = !command && process.platform === 'win32'
    ? ['/d', '/s', '/c', 'pm2 jlist']
    : ['jlist'];
  const dumpPromise = Promise.resolve()
    .then(() => readFileImpl(dumpPath, 'utf8'))
    .then(content => ({ services: parsePm2List(content, 'dump', worktreePath), diagnostics: [] }))
    .catch(error => error?.code === 'ENOENT'
      ? ({ services: [], diagnostics: [] })
      : ({ services: [], diagnostics: [diagnostic('pm2', 'dump', error)] }));
  const livePromise = runExecFile(execFileImpl, liveCommand, liveArgs, {
    encoding: 'utf8',
    env: { ...process.env, PM2_SILENT: 'true' },
    timeout: PM2_JLIST_TIMEOUT_MS,
    maxBuffer: PM2_JLIST_MAX_BUFFER_BYTES,
    windowsHide: true,
  }).then(result => {
    if (result.error) {
      return { services: [], diagnostics: [diagnostic('pm2', 'live', result.error)] };
    }
    try {
      return { services: parsePm2List(result.stdout, 'live', worktreePath), diagnostics: [] };
    } catch (error) {
      return { services: [], diagnostics: [diagnostic('pm2', 'live', error)] };
    }
  });
  const [dump, live] = await Promise.all([dumpPromise, livePromise]);
  return {
    services: mergeServices([...dump.services, ...live.services]),
    diagnostics: [...dump.diagnostics, ...live.diagnostics],
  };
}

export const PERSISTENT_SERVICE_DETECTORS = Object.freeze([
  Object.freeze({ manager: 'pm2', inspect: inspectPm2PersistentServices }),
]);

export async function detectPersistentServicesRootedInWorktree({
  worktreePath,
  detectors = PERSISTENT_SERVICE_DETECTORS,
} = {}) {
  const inspections = await Promise.all((Array.isArray(detectors) ? detectors : []).map(async detector => {
    try {
      const result = await detector.inspect({ worktreePath });
      return {
        services: Array.isArray(result?.services) ? result.services : [],
        diagnostics: Array.isArray(result?.diagnostics) ? result.diagnostics : [],
      };
    } catch (error) {
      return { services: [], diagnostics: [diagnostic(detector?.manager || 'unknown', 'detector', error)] };
    }
  }));
  return {
    services: mergeServices(inspections.flatMap(result => result.services)),
    diagnostics: inspections.flatMap(result => result.diagnostics),
  };
}

export const _persistentServiceDetectorInternals = Object.freeze({
  isPathInside,
  parsePm2List,
});
