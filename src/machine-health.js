// PerfWidget owns collection. Reading the feed never starts a process; the
// Orbit-managed sampler (src/machine-health-sampler.js, #8546) is the only
// long-lived writer Orbit launches, and only when its setting is on.
import { readFile, mkdir, mkdtemp, realpath, stat, rm } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { buildTmpDir } from './paths.js';
import { spawnAgent } from './spawn-helpers.js';
import { createIoGovernor, BACKGROUND_MAINTENANCE_IO_LANE } from './io-governor.js';
import { createMachineHealthSampler } from './machine-health-sampler.js';

const CACHE_MS = 2000; // PerfWidget atomically replaces the feed every two seconds.
const STALE_MS = 10_000; // Feed contract: five missed updates means the widget closed.
const HISTORY_TIMEOUT_MS = 20_000;
const DEFAULT_EXE = 'C:\\Sivants Projects\\PerfWidget\\dist\\PerfWidget.exe';
let historyGovernor = createIoGovernor();

export function setMachineHealthIoGovernor(governor) { historyGovernor = governor; }

export function resolvePerfWidgetFeedPath({ platform = process.platform, env = process.env, home = env.HOME || homedir() } = {}) {
  if (platform === 'win32') return env.APPDATA ? path.win32.join(env.APPDATA, 'PerfWidget', 'live.json') : null;
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support', 'PerfWidget', 'live.json');
  if (platform === 'linux') return path.posix.join(env.XDG_DATA_HOME || path.posix.join(home, '.local', 'share'), 'PerfWidget', 'live.json');
  return null;
}

export function clampHistoryMinutes(value) {
  const minutes = Number(value);
  return Number.isFinite(minutes) ? Math.min(10080, Math.max(1, Math.floor(minutes))) : 60;
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const unavailable = status => ({ status, ageSec: null, snapshot: null });

// The sampler idles while the desktop widget writes the feed. Feeds from
// widgets older than the additive `writer` field are recognized by a pid that
// is not the managed sampler's.
export function describeSamplerStatus(state, feed) {
  if (!state) return undefined;
  // source: 'bundled' (installed build's resources) or 'downloaded' (source checkout via gh).
  const sampler = { status: state.status, version: state.version, source: state.source ?? null, reason: state.reason ?? null };
  if (!['running', 'starting'].includes(state.status) || !state.pid) return sampler;
  const snapshot = feed?.status === 'live' ? feed.snapshot : null;
  if (snapshot && (snapshot.writer === 'widget' || (snapshot.writer !== 'sampler' && snapshot.pid !== state.pid))) {
    return { ...sampler, status: 'idle-widget-open', reason: 'The PerfWidget desktop widget is writing the feed; the sampler idles until it closes.' };
  }
  if (snapshot && snapshot.pid === state.pid) return { ...sampler, status: 'running', reason: null };
  return { ...sampler, status: 'starting', reason: sampler.reason || 'Waiting for the sampler’s first sample.' };
}

export function createMachineHealthReader({
  platform = process.platform,
  env = process.env,
  home = env.HOME || homedir(),
  feedPath = resolvePerfWidgetFeedPath({ platform, env, home }),
  // This is operator configuration, never taken from the untrusted feed.
  trustedExe = env.ORBIT_PERFWIDGET_EXE || (platform === 'win32' ? DEFAULT_EXE : null),
  tmpDir = buildTmpDir,
  now = Date.now,
  read = readFile,
  canonicalize = realpath,
  fileStat = stat,
  spawn = spawnAgent,
  govern = (label, job, options) => historyGovernor.run(label, job, options),
  // Hash-verified Orbit-managed sampler binary, or null. Preferred over the
  // operator-configured widget path and never derived from the feed.
  managedExecutable = async () => null,
  sampler = null,
} = {}) {
  let cached = null;
  let cachedAt = -Infinity;
  let pending = null;
  const histories = new Map();

  function describe() {
    if (!cached?.snapshot) return cached || unavailable('absent');
    const ageSec = Math.max(0, (now() - Date.parse(cached.snapshot.t)) / 1000);
    return { status: ageSec * 1000 > STALE_MS ? 'stale' : 'live', ageSec, snapshot: cached.snapshot };
  }

  async function getSnapshot() {
    if (!['win32', 'darwin', 'linux'].includes(platform)) return unavailable('unsupported');
    if (!feedPath) return unavailable('absent');
    if (now() - cachedAt < CACHE_MS) return describe();
    if (!pending) pending = (async () => {
      try {
        const raw = await read(feedPath, 'utf8');
        if (raw.length > 1024 * 1024) throw new Error('Oversized feed');
        const snapshot = JSON.parse(raw.replace(/^\uFEFF/, ''));
        if (!object(snapshot)) throw new Error('Invalid feed');
        if (snapshot.v !== 1) { cached = unavailable('unsupported'); return; }
        if (typeof snapshot.t !== 'string' || !Number.isFinite(Date.parse(snapshot.t))
          || !object(snapshot.verdict) || !object(snapshot.cpu) || !object(snapshot.memory)
          || ['apps', 'issues', 'disks', 'drives'].some(key => !Array.isArray(snapshot[key])
            || !snapshot[key].every(object))) throw new Error('Invalid feed');
        // Older feeds omit platform. Tag them with the local provider OS so a
        // remote dashboard also knows whether app GPU attribution is available.
        cached = { snapshot: { ...snapshot, platform: snapshot.platform || { win32: 'windows', darwin: 'macos', linux: 'linux' }[platform] } };
      } catch { cached = unavailable('absent'); } // Optional provider: quiet, retry next cache interval.
      finally { cachedAt = now(); }
    })().finally(() => { pending = null; });
    await pending;
    return describe();
  }

  async function trustedExecutable(candidate) {
    const paths = platform === 'win32' ? path.win32 : path.posix;
    if (typeof candidate !== 'string' || typeof trustedExe !== 'string'
      || !paths.isAbsolute(candidate) || !paths.isAbsolute(trustedExe)) return null;
    // macOS history must target the app's actual binary, even when an operator
    // accidentally configures the bundle directory or another bundled helper.
    if (platform === 'darwin' && !paths.normalize(candidate).endsWith('/PerfWidget.app/Contents/MacOS/PerfWidget')) return null;
    try {
      const trusted = await canonicalize(trustedExe);
      const normalize = value => platform === 'win32' ? paths.normalize(value).toLowerCase() : paths.normalize(value);
      // Permit the configured path or its resolved target (e.g. a moved install),
      // without probing arbitrary feed paths or network shares first.
      if (![normalize(trustedExe), normalize(trusted)].includes(normalize(candidate))) return null;
      const actual = await canonicalize(candidate);
      if (normalize(actual) !== normalize(trusted) || !(await fileStat(actual)).isFile()) return null;
      return actual;
    } catch { return null; }
  }

  async function getHistoryDigest(value) {
    const minutes = clampHistoryMinutes(value);
    let exe = null;
    try { exe = await managedExecutable(); } catch { exe = null; }
    if (!exe) {
      const current = await getSnapshot();
      if (!['live', 'stale'].includes(current.status)) return 'History unavailable: PerfWidget is not running or its feed is not supported.';
      exe = await trustedExecutable(current.snapshot.exe);
    }
    if (!exe) return 'History unavailable: executable is missing or untrusted. Set ORBIT_PERFWIDGET_EXE to the trusted full path to the PerfWidget executable, then restart Orbit.';
    if (!histories.has(minutes)) {
      const job = govern('machineHealth.history', async () => {
        let directory;
        try {
          await mkdir(tmpDir, { recursive: true });
          directory = await mkdtemp(path.join(tmpDir, 'perfwidget-history-'));
          const output = path.join(directory, 'history.txt');
          const result = await spawn({
            cmd: exe, args: ['--history', String(minutes), output],
            cwd: directory, projectRoot: tmpDir, label: 'machine-health-history',
            timeoutMs: HISTORY_TIMEOUT_MS, maxOutputBytes: 1024 * 1024,
          });
          if (result.code !== 0) throw new Error('PerfWidget history failed');
          if ((await fileStat(output)).size > 1024 * 1024) throw new Error('History too large');
          return (await read(output, 'utf8')).replace(/^\uFEFF/, '');
        } finally {
          if (directory) await rm(directory, { recursive: true, force: true });
        }
      }, {
        lane: BACKGROUND_MAINTENANCE_IO_LANE, priority: 5,
        // Spawn has its own bound; governor must allow it to exit and clean up.
        maxRuntimeMs: HISTORY_TIMEOUT_MS + 10_000, maxQueueMs: 10_000,
      });
      histories.set(minutes, Promise.resolve(job)
        .catch(() => 'History unavailable: PerfWidget could not produce a digest within the request budget.')
        .finally(() => histories.delete(minutes)));
    }
    return histories.get(minutes);
  }

  async function getHealth(historyMinutes) {
    const snapshot = await getSnapshot();
    const result = sampler ? { ...snapshot, sampler: describeSamplerStatus(sampler.getState(), snapshot) } : snapshot;
    return historyMinutes === undefined ? result : { ...result, history: await getHistoryDigest(historyMinutes) };
  }
  return { getSnapshot, getHistoryDigest, getHealth };
}

let samplerLog = () => {};
let samplerRegisterProcess = () => () => {};
export const machineHealthSampler = createMachineHealthSampler({
  govern: (label, job) => historyGovernor.run(label, job, {
    // Download plus extraction; the gh spawn carries its own timeout.
    lane: BACKGROUND_MAINTENANCE_IO_LANE, priority: 5, maxRuntimeMs: 6 * 60_000, maxQueueMs: 60_000,
  }),
  registerProcess: entry => samplerRegisterProcess(entry),
  log: message => samplerLog(message),
});

export function startMachineHealthSampler({ enabled = true, delayMs = 0, log, registerProcess } = {}) {
  if (typeof log === 'function') samplerLog = log;
  if (typeof registerProcess === 'function') samplerRegisterProcess = registerProcess;
  return machineHealthSampler.start({ enabled, delayMs });
}
export const setMachineHealthSamplerEnabled = enabled => machineHealthSampler.setEnabled(enabled === true);
export const shutdownMachineHealthSampler = () => machineHealthSampler.shutdown();

const reader = createMachineHealthReader({
  managedExecutable: () => machineHealthSampler.trustedHistoryExecutable(),
  sampler: machineHealthSampler,
});
export const getMachineHealth = reader.getHealth;
export const getHistoryDigest = reader.getHistoryDigest;

export function mountMachineHealthRoute(app, authorize, readHealth = getMachineHealth, retrySampler = () => machineHealthSampler.retry()) {
  app.get('/api/machine-health', authorize, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await readHealth(req.query?.history));
  });
  // Manual Retry: clears the 30-minute gate and restart give-up once.
  app.post('/api/machine-health/sampler/retry', authorize, async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    await retrySampler();
    res.json(await readHealth(undefined));
  });
}
