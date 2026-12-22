'use strict';

// Loaded only inside an Orbit-spawned Image Studio Node child. The upstream
// server historically falls through from 4854 to 4855/4856 on EADDRINUSE; that
// would create a second heavy backend beside the PM2-managed shared instance.
// Keep the upstream source untouched and make every alternate listen fail inertly.
const net = require('node:net');

const allowedPort = Number(process.env.ORBIT_IMAGE_STUDIO_BACKEND_PORT || 4854);
const originalListen = net.Server.prototype.listen;

function requestedPort(args) {
  const first = args[0];
  if (typeof first === 'number') return first;
  if (typeof first === 'string' && /^\d+$/.test(first)) return Number(first);
  if (first && typeof first === 'object' && first.port != null) return Number(first.port);
  return null;
}

net.Server.prototype.listen = function guardedImageStudioListen(...args) {
  const port = requestedPort(args);
  if (Number.isInteger(port) && port > 0 && port !== allowedPort) {
    const error = new Error(`Orbit refused Image Studio alternate backend port ${port}; shared backend port is ${allowedPort}`);
    error.code = 'EADDRINUSE';
    error.errno = -4091;
    error.syscall = 'listen';
    error.address = '127.0.0.1';
    error.port = port;
    process.nextTick(() => this.emit('error', error));
    return this;
  }
  return originalListen.apply(this, args);
};

// Linux: Image Studio is spawned non-detached by either the Electron main
// process or the Orbit server, and both race to own port 4854. Only the winner
// stays tracked, and if the server's child wins, Electron's quit path never
// learns its pid — the backend is re-parented to init/systemd and keeps the
// port, so the next launch "reuses" an orphan with stale vault access. Windows
// kills the whole tree with taskkill /T; POSIX has no equivalent for a child in
// the parent's process group, so the child exits once its spawner is gone.
function watchSpawningParent({
  platform = process.platform,
  getPpid = () => process.ppid,
  expectedSpawner = Number(process.env.ORBIT_IMAGE_STUDIO_SPAWNER_PID) || null,
  exit = (code) => process.exit(code),
  intervalMs = 2000,
  setIntervalFn = setInterval,
} = {}) {
  // Linux only. macOS relaunchPreservingServer hands the backend from one
  // Electron process to the next, which this watch would read as an orphan.
  if (platform !== 'linux') return null;
  const spawner = expectedSpawner || getPpid();
  if (!Number.isInteger(spawner) || spawner <= 1) return null;
  // The spawner can die before this preload runs; then ppid is already init.
  if (getPpid() !== spawner) { exit(0); return null; }
  const timer = setIntervalFn(() => {
    if (getPpid() !== spawner) exit(0);
  }, intervalMs);
  timer?.unref?.();
  return timer;
}

// buildImageStudioChildEnv always sets the port; a test that only requires this
// file for watchSpawningParent does not, and must not arm the watch on itself.
if (process.env.ORBIT_IMAGE_STUDIO_BACKEND_PORT !== undefined) {
  watchSpawningParent();
}

module.exports = { watchSpawningParent };
