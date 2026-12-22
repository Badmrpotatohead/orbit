import { mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { logsDir } from './paths.js';
import { connectInspector, listInspectorTargets } from './inspector-cdp.js';

// One sampled CPU profile across a whole degraded stretch. freeze-capture takes
// one stack per health miss, which cannot name a cause; this records where the
// server main thread spent its time from degraded until recovery. Measurement
// only: it runs in the supervisor, so the profile is parsed and written there.
const MAX_PROFILE_MS = 120000;
const COOLDOWN_MS = 10 * 60 * 1000;
const KEEP_FILES = 20;

export function retainFreezeProfiles(directory, keep = KEEP_FILES) {
  const files = readdirSync(directory).filter(name => name.endsWith('.cpuprofile'))
    .map(name => ({ name, mtimeMs: statSync(join(directory, name)).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  for (const file of files.slice(keep)) unlinkSync(join(directory, file.name));
}

export function createFreezeProfiler({
  directory = join(logsDir, 'freeze-profiles'),
  log = () => {},
  now = Date.now,
  connect = connectInspector,
  listTargets = listInspectorTargets,
  maxProfileMs = MAX_PROFILE_MS,
  cooldownMs = COOLDOWN_MS,
  keep = KEEP_FILES,
} = {}) {
  let lastStartedAt = -Infinity;
  let run = null; // { session, startedAt, degradedAt, timer, ready, stopReason, abandoned }

  async function begin(current, port, expectedWebSocketUrl) {
    const targets = await listTargets(port);
    const target = targets?.find(entry => !expectedWebSocketUrl || entry.webSocketDebuggerUrl === expectedWebSocketUrl);
    if (!target?.webSocketDebuggerUrl) throw new Error('server inspector not available');
    const session = await connect(target.webSocketDebuggerUrl);
    current.session = session;
    if (current.abandoned) return session.close();
    await session.send('Profiler.enable');
    await session.send('Profiler.start');
    current.ready = true;
  }

  async function finish(current) {
    const { session } = current;
    if (!session) return; // never connected: nothing to write
    try {
      if (current.abandoned || !current.ready) return;
      const { profile } = await session.send('Profiler.stop');
      const stoppedAt = now();
      if (current.abandoned || !profile) return;
      mkdirSync(directory, { recursive: true });
      const file = join(directory, `${new Date(current.startedAt).toISOString().replace(/[:.]/g, '-')}-${process.pid}.cpuprofile`);
      const metadata = {
        startedAt: new Date(current.startedAt).toISOString(),
        stoppedAt: new Date(stoppedAt).toISOString(),
        stopReason: current.stopReason,
        degradedDurationMs: stoppedAt - current.degradedAt,
        processGeneration: current.processGeneration,
      };
      await writeFile(file, JSON.stringify({ ...profile, orbitFreezeProfile: metadata }));
      retainFreezeProfiles(directory, keep);
      log(`[freeze-profile] ${current.stopReason} durationMs=${stoppedAt - current.startedAt} file=${file}`);
    } catch (error) {
      log(`[freeze-profile] failed: ${error?.message || error}`);
    } finally {
      session.close();
    }
  }

  return {
    // Called when health turns degraded. Returns false when skipped by cooldown
    // or because a profile is already running.
    start({ port, expectedWebSocketUrl, processGeneration = null }) {
      const startedAt = now();
      if (run || startedAt - lastStartedAt < cooldownMs) return false;
      lastStartedAt = startedAt;
      const current = run = {
        session: null, startedAt, degradedAt: startedAt, processGeneration,
        ready: false, stopReason: null, abandoned: false, timer: null, done: null,
      };
      current.timer = setTimeout(() => this.stop('cap'), maxProfileMs);
      current.timer.unref?.();
      current.begin = begin(current, port, expectedWebSocketUrl).catch(error => {
        current.abandoned = true;
        log(`[freeze-profile] could not start: ${error?.message || error}`);
        current.session?.close();
        if (run === current) { clearTimeout(current.timer); run = null; }
      });
      return true;
    },
    // Health recovered or the cap hit: stop sampling and write the profile.
    stop(reason) {
      const current = run;
      if (!current) return null;
      run = null;
      clearTimeout(current.timer);
      current.stopReason = reason;
      return current.begin.then(() => finish(current));
    },
    // The server child was replaced or died: the target is gone, write nothing.
    abandon(reason = 'abandoned') {
      const current = run;
      if (!current) return;
      run = null;
      clearTimeout(current.timer);
      current.abandoned = true;
      current.session?.close();
      log(`[freeze-profile] abandoned: ${reason}`);
    },
    get active() { return Boolean(run); },
  };
}
