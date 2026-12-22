// Orbit-managed PerfWidget sampler (#8546).
//
// PerfWidget's window-less `perfwidget-sampler --feed --parent-pid <pid>` keeps
// the same v1 live.json/history files current that src/machine-health.js reads,
// so Machine health works on every node without the desktop widget. When the
// widget is open the sampler idles by itself; Orbit adds no coordination.
//
// Two sources (#8548):
// - bundled: a packaged Orbit runs the copy its installer carries at
//   <resources>/perfwidget-sampler/<binary>. The build verified it against the
//   pin before packaging and the signed app vouches for it afterwards (signing
//   rewrites the file, so its hash is not compared here). No download.
// - downloaded: a source checkout fetches the pinned release asset over plain
//   HTTPS from the public repo (src/perfwidget-sampler-fetch.js; no gh and no
//   GitHub login, #8551). Only a binary whose SHA-256 equals its
//   pin is installed; the hash is recorded beside it and re-checked at every
//   launch and every history request.
// No path is ever taken from the feed.
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import extractZip from 'extract-zip';
import {
  SAMPLER_DOWNLOAD_TIMEOUT_MS, SAMPLER_PINS, SAMPLER_RELEASE_TAG, SAMPLER_REPO, SAMPLER_VERSION,
  extractTarGzEntry, fetchVerifiedSampler, httpsDownload, resolveSamplerPin, sha256File, samplerDownloadUrl,
} from './perfwidget-sampler-fetch.js';
import { orbitDir, buildTmpDir } from './paths.js';
import { spawn as managedSpawn } from './managed-child-process.js';
import { spawnAgent, buildBaseEnv } from './spawn-helpers.js';

export { SAMPLER_PINS, SAMPLER_RELEASE_TAG, SAMPLER_REPO, SAMPLER_VERSION, extractTarGzEntry, resolveSamplerPin, sha256File, samplerDownloadUrl };
export const SAMPLER_HASH_FILE = 'perfwidget-sampler.sha256';
export const SAMPLER_SOURCES = Object.freeze(['bundled', 'downloaded']);
export const BUNDLED_SAMPLER_DIR = 'perfwidget-sampler';

export const SAMPLER_STATUSES = Object.freeze([
  'disabled', 'unsupported', 'installing', 'starting', 'running', 'idle-widget-open', 'unavailable', 'failed',
]);

export const SAMPLER_TIMING = Object.freeze({
  retryUnavailableMs: 30 * 60_000, // download/collector failures retry no more often than this
  backoffStartMs: 5_000,
  backoffCapMs: 5 * 60_000,
  giveUpFailures: 5,
  giveUpWindowMs: 10 * 60_000,
  stableRunMs: 5 * 60_000, // a run this long resets the restart backoff
  downloadTimeoutMs: SAMPLER_DOWNLOAD_TIMEOUT_MS, // ~32 MB asset
});

export function samplerBackoffMs(consecutiveFailures) {
  const n = Math.max(1, Math.floor(Number(consecutiveFailures) || 1));
  return Math.min(SAMPLER_TIMING.backoffCapMs, SAMPLER_TIMING.backoffStartMs * 2 ** Math.min(n - 1, 20));
}

const plain = value => String(value || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);

function failure(status, reason) {
  return Object.assign(new Error(reason), { samplerStatus: status, samplerReason: reason });
}

export function bundledSamplerPath(resourcesPath, pin) {
  return resourcesPath && pin ? path.join(resourcesPath, BUNDLED_SAMPLER_DIR, pin.binary) : null;
}

function samplerEnv(env) {
  // The sampler writes to the OS data paths the reader uses; keep only what it
  // needs to find them, never the server's secrets.
  const keep = ['XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'TMPDIR'];
  return { ...buildBaseEnv(), ...Object.fromEntries(keep.filter(key => env[key]).map(key => [key, env[key]])) };
}

export function createMachineHealthSampler({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  installRoot = path.join(orbitDir, 'perfwidget-sampler'),
  tmpDir = buildTmpDir,
  parentPid = process.pid,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  hashFile = sha256File,
  // Managed spawn helper (macOS quarantine clear only), argument array, no shell, bounded time.
  runTool = options => spawnAgent(options),
  // HTTPS downloader: (url, destPath, { signal }); tests inject an offline one.
  download = httpsDownload,
  govern = (_label, job) => job(),
  launch = (command, args, options) => managedSpawn(command, args, options),
  extractZipArchive = (archive, dir) => extractZip(archive, { dir }),
  extractTarGz = extractTarGzEntry,
  // A packaged Orbit runs the installer's copy and never downloads.
  packaged = env.ORBIT_IS_PACKAGED === '1',
  resourcesPath = process.resourcesPath,
  registerProcess = () => () => {},
  log = () => {},
  // Tests substitute a fixture pin; production always uses the table above.
  pin = resolveSamplerPin(platform, arch),
} = {}) {
  const source = packaged ? 'bundled' : 'downloaded';
  const versionDir = path.join(installRoot, SAMPLER_VERSION);
  const binaryPath = pin ? (packaged ? bundledSamplerPath(resourcesPath, pin) : path.join(versionDir, pin.binary)) : null;
  let enabled = false;
  let disposed = false;
  let status = pin ? 'disabled' : 'unsupported';
  let reason = pin ? null : `PerfWidget’s sampler has no build for ${platform}-${arch}.`;
  let child = null;
  let unregister = null;
  let startedAt = 0;
  let nextAttemptAt = 0;
  let timer = null;
  let inflight = null;
  let consecutiveFailures = 0;
  let failures = [];
  const stopping = new WeakSet();

  const setStatus = (next, why = null) => { status = next; reason = why; };

  function schedule(delayMs) {
    if (timer) clearTimer(timer);
    timer = null;
    if (disposed || !enabled || !Number.isFinite(delayMs)) return;
    timer = setTimer(() => { timer = null; void ensureRunning(); }, Math.max(0, delayMs));
    timer?.unref?.();
  }

  async function verifyInstalled() {
    if (!pin) return { ok: false, reason: 'unsupported' };
    if (packaged) {
      // The build-time pin check is the gate; signing changed the bytes since.
      try { return binaryPath && (await stat(binaryPath)).isFile() ? { ok: true, binary: binaryPath } : { ok: false, reason: 'bundle-missing' }; }
      catch { return { ok: false, reason: 'bundle-missing' }; }
    }
    let recorded;
    try { recorded = (await readFile(path.join(versionDir, SAMPLER_HASH_FILE), 'utf8')).trim().split(/\s+/)[0]; }
    catch { return { ok: false, reason: 'missing' }; }
    if (recorded !== pin.binarySha256) return { ok: false, reason: 'record-mismatch' };
    let actual;
    try { actual = await hashFile(binaryPath); } catch { return { ok: false, reason: 'missing' }; }
    if (actual !== recorded) return { ok: false, reason: 'hash-mismatch' };
    return { ok: true, binary: binaryPath };
  }

  async function install() {
    await mkdir(installRoot, { recursive: true });
    await mkdir(tmpDir, { recursive: true });
    const downloadDir = await mkdtemp(path.join(tmpDir, 'perfwidget-sampler-'));
    // Staging sits beside the version folder so the final rename is atomic.
    const staging = path.join(installRoot, `.staging-${randomBytes(6).toString('hex')}`);
    try {
      const { binaryPath: extracted, binarySha256 } = await fetchVerifiedSampler({
        pin, destinationDir: staging, downloadDir, hashFile, extractZipArchive, extractTarGz,
        download, timeoutMs: SAMPLER_TIMING.downloadTimeoutMs,
      });
      await chmod(extracted, 0o755);
      if (platform === 'darwin') {
        // Quarantine does not change contents; a missing attribute exits non-zero.
        await runTool({ cmd: 'xattr', args: ['-d', 'com.apple.quarantine', extracted], cwd: downloadDir, projectRoot: tmpDir, label: 'machine-health-sampler-xattr', timeoutMs: 10_000, maxOutputBytes: 64 * 1024 }).catch(() => {});
      }
      await writeFile(path.join(staging, SAMPLER_HASH_FILE), `${binarySha256}  ${pin.binary}\n`);
      await rm(versionDir, { recursive: true, force: true });
      await rename(staging, versionDir);
      log(`[machine-health] installed PerfWidget sampler ${SAMPLER_VERSION} (${pin.asset})`);
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      await rm(downloadDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  function handleExit(proc, code, signal, error) {
    if (proc.__orbitSamplerExited) return;
    proc.__orbitSamplerExited = true;
    if (child === proc) { child = null; unregister?.(); unregister = null; }
    if (stopping.has(proc) || disposed || !enabled) return;
    const at = now();
    if (code === 2) {
      setStatus('failed', 'Collector failed to start (sampler exit code 2). See PerfWidget’s error.log.');
      nextAttemptAt = at + SAMPLER_TIMING.retryUnavailableMs;
      schedule(SAMPLER_TIMING.retryUnavailableMs);
      return;
    }
    if (at - startedAt >= SAMPLER_TIMING.stableRunMs) consecutiveFailures = 0;
    consecutiveFailures += 1;
    failures = failures.filter(time => at - time < SAMPLER_TIMING.giveUpWindowMs);
    failures.push(at);
    const what = error ? `could not start (${plain(error.code || error.message)})` : `exited (${code != null ? `code ${code}` : `signal ${signal}`})`;
    if (failures.length >= SAMPLER_TIMING.giveUpFailures) {
      setStatus('failed', `Sampler ${what}. It failed ${failures.length} times in 10 minutes, so Orbit stopped restarting it. Use Retry.`);
      nextAttemptAt = Infinity;
      return;
    }
    const delay = samplerBackoffMs(consecutiveFailures);
    setStatus('starting', `Sampler ${what}; restarting in ${Math.round(delay / 1000)} s.`);
    nextAttemptAt = at + delay;
    schedule(delay);
  }

  function spawnSampler(binary) {
    startedAt = now();
    setStatus('starting', null);
    let proc;
    try {
      proc = launch(binary, ['--feed', '--parent-pid', String(parentPid)], {
        cwd: path.dirname(binary), env: samplerEnv(env),
        stdio: 'ignore', windowsHide: true, shell: false, detached: false,
      });
    } catch (error) {
      handleExit({}, null, null, error);
      return;
    }
    child = proc;
    try { unregister = registerProcess({ pid: proc.pid, label: 'perfwidget-sampler' }) || null; } catch { unregister = null; }
    proc.once?.('spawn', () => { if (child === proc) setStatus('running', null); });
    proc.once?.('error', error => handleExit(proc, null, null, error));
    proc.once?.('exit', (code, signal) => handleExit(proc, code, signal, null));
    log(`[machine-health] PerfWidget sampler started pid=${proc.pid ?? 'unknown'}`);
  }

  function ensureRunning() {
    if (inflight) return inflight;
    inflight = (async () => {
      if (disposed) return;
      if (!pin) { setStatus('unsupported', reason); return; }
      if (!enabled) { setStatus('disabled', null); return; }
      if (child || now() < nextAttemptAt) return;
      try {
        let verified = await verifyInstalled();
        if (!verified.ok && packaged) {
          // An installed build never falls back to a download: the installer is incomplete.
          throw failure('failed', `This Orbit install is incomplete: PerfWidget’s sampler is missing from ${binaryPath || 'the app resources'}. Reinstall Orbit.`);
        }
        if (!verified.ok) {
          if (verified.reason !== 'missing') {
            log(`[machine-health] installed sampler failed its hash check (${verified.reason}); reinstalling`);
            await rm(versionDir, { recursive: true, force: true });
          }
          setStatus('installing', `Downloading PerfWidget’s sampler ${SAMPLER_VERSION}.`);
          await govern('machineHealth.samplerInstall', async () => {
            if (!enabled || disposed) throw failure('disabled', null);
            await install();
          });
          verified = await verifyInstalled();
          if (!verified.ok) throw failure('failed', 'The installed sampler failed its hash check.');
        }
        if (!enabled || disposed || child) return;
        spawnSampler(verified.binary);
      } catch (error) {
        if (!enabled || disposed) { setStatus(enabled ? status : 'disabled', null); return; }
        setStatus(error.samplerStatus || 'failed', error.samplerReason || `Sampler setup failed: ${plain(error.message)}`);
        nextAttemptAt = now() + SAMPLER_TIMING.retryUnavailableMs;
        schedule(SAMPLER_TIMING.retryUnavailableMs);
      }
    })().finally(() => { inflight = null; });
    return inflight;
  }

  function stopChild() {
    if (timer) clearTimer(timer);
    timer = null;
    const proc = child;
    child = null;
    unregister?.();
    unregister = null;
    if (proc) {
      stopping.add(proc);
      try { proc.kill(); } catch { /* already exited */ }
    }
  }

  function setEnabled(next) {
    const wasEnabled = enabled;
    enabled = next === true && !disposed;
    if (!pin) return getState();
    if (!enabled) { stopChild(); setStatus('disabled', null); return getState(); }
    if (!wasEnabled) {
      // Turning the setting back on is an explicit operator action.
      nextAttemptAt = 0;
      failures = [];
      consecutiveFailures = 0;
      if (!child) setStatus('starting', null);
    }
    void ensureRunning();
    return getState();
  }

  return {
    start({ enabled: on = true, delayMs = 0 } = {}) {
      enabled = on === true && !disposed;
      if (!pin) return getState();
      if (!enabled) { setStatus('disabled', null); return getState(); }
      setStatus('starting', 'Orbit starts the sampler shortly after launch.');
      nextAttemptAt = 0;
      if (delayMs > 0) schedule(delayMs); else void ensureRunning();
      return getState();
    },
    setEnabled,
    async retry() {
      if (!pin || !enabled || disposed) return getState();
      nextAttemptAt = 0;
      failures = [];
      consecutiveFailures = 0;
      if (timer) clearTimer(timer);
      timer = null;
      await ensureRunning();
      return getState();
    },
    stop: stopChild,
    shutdown() { disposed = true; stopChild(); },
    ensureRunning,
    verifyInstalled,
    async trustedHistoryExecutable() {
      const verified = await verifyInstalled();
      return verified.ok ? verified.binary : null;
    },
    getState,
  };

  function getState() {
    return { status, version: SAMPLER_VERSION, source, reason, pid: child?.pid ?? null };
  }
}
