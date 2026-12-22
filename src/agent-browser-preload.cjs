'use strict';

// Loaded into Node processes descended from an Orbit-managed coding agent via
// NODE_OPTIONS. The incident launcher was a hand-written .cjs file; governing
// child_process here means that launcher receives the same policy as sanctioned
// helpers without changing each launcher. Install the shared Windows console
// policy first, then add this browser-specific command guard around it.

require('./managed-child-process.cjs');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const { promisify } = require('node:util');
const path = require('node:path');

const POLICY = 'managed-headless-v1';
if (process.env.ORBIT_AGENT_BROWSER_POLICY === POLICY && !globalThis.__orbitAgentBrowserGuardV1) {
  globalThis.__orbitAgentBrowserGuardV1 = true;

  const originals = {
    spawn: childProcess.spawn,
    spawnSync: childProcess.spawnSync,
    execFile: childProcess.execFile,
    execFileSync: childProcess.execFileSync,
    exec: childProcess.exec,
    execSync: childProcess.execSync,
  };
  const scopeDir = path.resolve(String(process.env.ORBIT_AGENT_BROWSER_SCOPE_DIR || ''));
  const attemptsDir = path.resolve(String(process.env.ORBIT_AGENT_BROWSER_ATTEMPTS_DIR || ''));
  const profilesDir = path.resolve(String(process.env.ORBIT_AGENT_BROWSER_PROFILES_DIR || ''));
  const eventFile = path.resolve(String(process.env.ORBIT_AGENT_BROWSER_EVENT_FILE || ''));
  const configuredMax = Number(process.env.ORBIT_AGENT_BROWSER_MAX_CONCURRENT || process.env.ORBIT_AGENT_BROWSER_MAX_ATTEMPTS);
  const maxConcurrent = Number.isSafeInteger(configuredMax) && configuredMax > 0 ? configuredMax : 2;
  const configuredTotal = Number(process.env.ORBIT_AGENT_BROWSER_MAX_TOTAL_LAUNCHES);
  const maxTotalLaunches = Number.isSafeInteger(configuredTotal) && configuredTotal > 0 ? configuredTotal : 12;
  const configuredWait = Number(process.env.ORBIT_AGENT_BROWSER_SLOT_WAIT_MS);
  const slotWaitMs = Number.isSafeInteger(configuredWait) && configuredWait >= 0 ? configuredWait : 120_000;
  const maxAttempts = maxTotalLaunches;
  const extraNames = String(process.env.ORBIT_AGENT_BROWSER_EXECUTABLE_NAMES || '')
    .split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
  const browserNames = new Set([
    'chrome', 'chrome.exe', 'chromium', 'chromium.exe', 'msedge', 'msedge.exe',
    'google-chrome', 'google-chrome-stable', 'chrome-headless-shell', 'headless_shell',
    'google chrome', 'google chrome for testing', 'microsoft edge',
    ...extraNames,
  ]);

  function insideScope(candidate, parent) {
    const relative = path.relative(parent, candidate);
    return relative && !relative.startsWith('..') && !path.isAbsolute(relative);
  }

  function assertRuntime() {
    if (!path.isAbsolute(scopeDir) || !path.isAbsolute(attemptsDir) || !path.isAbsolute(profilesDir)
        || !path.isAbsolute(eventFile) || !insideScope(attemptsDir, scopeDir)
        || !insideScope(profilesDir, scopeDir) || !insideScope(eventFile, scopeDir)) {
      throw Object.assign(new Error('Orbit browser policy has no valid absolute run scope.'), {
        code: 'ORBIT_BROWSER_SCOPE_INVALID',
      });
    }
  }

  function event(state, detail = {}) {
    try {
      fs.appendFileSync(eventFile, `${JSON.stringify({
        policy: POLICY,
        state,
        maxAttempts,
        ...detail,
      })}\n`, 'utf8');
    } catch { /* the launch policy remains authoritative even if telemetry fails */ }
  }

  function isBrowserCommand(command) {
    const base = path.basename(String(command || '')).toLowerCase();
    return browserNames.has(base);
  }

  function sleepSync(ms) {
    if (ms <= 0) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }

  function processAlive(pid) {
    try { process.kill(Number(pid), 0); return true; }
    catch (error) { return error?.code === 'EPERM'; }
  }

  function releaseSlot(claimed) {
    if (!claimed?.claim) return;
    try { fs.unlinkSync(claimed.claim); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }

  function claimTotalLaunch() {
    const counter = path.join(attemptsDir, 'total-launches.count');
    const lock = `${counter}.lock`;
    for (;;) {
      let fd;
      try { fd = fs.openSync(lock, 'wx'); }
      catch (error) {
        if (error?.code === 'EEXIST') { sleepSync(10); continue; }
        throw error;
      }
      try {
        const current = Number(fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8') : 0) || 0;
        if (current >= maxTotalLaunches) return null;
        const next = current + 1;
        fs.writeFileSync(counter, String(next));
        return next;
      } finally {
        fs.closeSync(fd);
        try { fs.unlinkSync(lock); } catch { /* another refusal remains authoritative */ }
      }
    }
  }

  function claimAttempt() {
    assertRuntime();
    const started = Date.now();
    for (;;) {
      for (let slot = 1; slot <= maxConcurrent; slot += 1) {
        const claim = path.join(attemptsDir, `slot-${slot}.claim`);
        try {
          const fd = fs.openSync(claim, 'wx');
          fs.writeFileSync(fd, JSON.stringify({ ownerPid: process.pid, claimedAt: Date.now() }));
          fs.closeSync(fd);
          const profileDir = path.resolve(profilesDir, `slot-${slot}`);
          if (!insideScope(profileDir, scopeDir)) throw Object.assign(new Error('Orbit browser profile escaped its run scope.'), { code: 'ORBIT_BROWSER_PROFILE_INVALID' });
          fs.mkdirSync(profileDir, { recursive: true });
          const attempt = claimTotalLaunch();
          if (attempt == null) {
            releaseSlot({ claim });
            const error = Object.assign(new Error(`Orbit's browser limit stopped this check after ${maxTotalLaunches} launches. Re-run checks to continue.`), { code: 'ORBIT_BROWSER_TOTAL_LIMIT' });
            event('limit-blocked', { attempt: maxTotalLaunches, message: error.message });
            throw error;
          }
          return { attempt, slot, claim, profileDir };
        } catch (error) {
          if (error?.code !== 'EEXIST') throw error;
          try {
            const held = JSON.parse(fs.readFileSync(claim, 'utf8'));
            if (held.browserPid && !processAlive(held.browserPid)) fs.unlinkSync(claim);
          } catch { /* owner is between claim and spawn, or another waiter reclaimed it */ }
        }
      }
      const waitedMs = Date.now() - started;
      if (waitedMs >= slotWaitMs) {
        const error = Object.assign(new Error(`Orbit's browser limit stopped 1 check because ${maxConcurrent} browsers stayed busy for ${Math.round(slotWaitMs / 1000)} seconds. Re-run checks.`), { code: 'ORBIT_BROWSER_CAPACITY_TIMEOUT' });
        event('limit-blocked', { message: error.message, waitedMs });
        throw error;
      }
      event('waiting', { message: `Waiting for one of ${maxConcurrent} browser slots.`, waitedMs });
      sleepSync(Math.min(100, slotWaitMs - waitedMs));
    }
  }

  function rewriteArgs(inputArgs, profileDir) {
    const args = Array.isArray(inputArgs) ? [...inputArgs].map(String) : [];
    const rewritten = [];
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index];
      if (arg === '--user-data-dir') { index += 1; continue; }
      if (/^--user-data-dir=/i.test(arg)) continue;
      if (/^--headless(?:=.*)?$/i.test(arg) || arg === '--headed' || arg === '--headless=false') continue;
      rewritten.push(arg);
    }
    rewritten.push(
      '--headless=new',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-breakpad',
      '--disable-crash-reporter',
      '--noerrdialogs',
      '--disable-session-crashed-bubble',
    );
    return rewritten;
  }

  function normalizeOptions(options) {
    const next = options && typeof options === 'object' ? { ...options } : {};
    next.windowsHide = true;
    next.detached = false;
    next.shell = false;
    return next;
  }

  function prepare(command, args, options) {
    if (!isBrowserCommand(command)) return null;
    const macNative = process.platform === 'darwin' && !extraNames.includes(path.basename(String(command)).toLowerCase());
    if (macNative && (!(process.env.ORBIT_AGENT_HOST_PORT || process.env.ORBIT_AGENT_HOST_SOCKET) || !process.env.ORBIT_AGENT_HOST_HELPER || !process.env.ORBIT_AGENT_HOST_NODE)) {
      const error = Object.assign(new Error('Managed Mac browser host is unavailable. Report browser verification blocked; do not retry Chrome inside the agent sandbox.'), { code: 'ORBIT_BROWSER_HOST_UNAVAILABLE' });
      event('failed', { message: error.message, executable: String(command) });
      throw error;
    }
    if (process.env.ORBIT_AGENT_BROWSER_VISIBLE === '1') {
      const error = Object.assign(
        new Error('Orbit-managed agents cannot launch a visible browser. Use the operator-owned browser controller for a deliberate visible session.'),
        { code: 'ORBIT_BROWSER_VISIBLE_BLOCKED' },
      );
      event('blocked', { message: error.message, executable: String(command || '') });
      throw error;
    }
    const claimed = claimAttempt();
    const executable = path.resolve(String(command));
    const normalized = {
      command,
      args: rewriteArgs(args, claimed.profileDir),
      options: normalizeOptions(options),
      executable,
      ...claimed,
    };
    if (macNative) {
      normalized.command = process.env.ORBIT_AGENT_HOST_NODE;
      normalized.args = [process.env.ORBIT_AGENT_HOST_HELPER, 'browser', JSON.stringify({
        executable, args: normalized.args, profileDir: claimed.profileDir,
      })];
    }
    event('launching', {
      attempt: claimed.attempt,
      executable,
      profileDir: claimed.profileDir,
      message: `Headless browser launch ${claimed.attempt} of ${maxTotalLaunches} using slot ${claimed.slot} of ${maxConcurrent}.`,
    });
    return normalized;
  }

  function cleanupProfile(profileDir) {
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
    catch { /* the Orbit run-end cleanup owns the final attempt */ }
  }

  function observeChild(child, prepared) {
    if (!prepared || !child) return child;
    try { fs.writeFileSync(prepared.claim, JSON.stringify({ ownerPid: process.pid, browserPid: child.pid, attempt: prepared.attempt, slot: prepared.slot })); }
    catch { /* the in-memory child and run process tree still own cleanup */ }
    event('running', {
      attempt: prepared.attempt,
      executable: prepared.executable,
      profileDir: prepared.profileDir,
      message: `Headless browser started (attempt ${prepared.attempt} of ${maxAttempts}).`,
    });
    child.once?.('error', error => {
      event('failed', {
        attempt: prepared.attempt,
        executable: prepared.executable,
        profileDir: prepared.profileDir,
        message: String(error?.message || error),
      });
      cleanupProfile(prepared.profileDir);
      releaseSlot(prepared);
    });
    child.once?.('close', code => {
      event(code === 0 ? 'closed' : 'failed', {
        attempt: prepared.attempt,
        executable: prepared.executable,
        profileDir: prepared.profileDir,
        message: code === 0
          ? `Headless browser closed (attempt ${prepared.attempt} of ${maxAttempts}).`
          : `Headless browser exited with code ${code} (attempt ${prepared.attempt} of ${maxAttempts}).`,
      });
      cleanupProfile(prepared.profileDir);
      releaseSlot(prepared);
    });
    return child;
  }

  childProcess.spawn = function orbitBrowserSpawn(command, args, options) {
    const prepared = prepare(command, args, options);
    if (!prepared) return originals.spawn.apply(this, arguments);
    return observeChild(originals.spawn.call(this, prepared.command, prepared.args, prepared.options), prepared);
  };
  Object.defineProperty(childProcess.spawn, Symbol.for('orbit.agent-browser-spawn'), { value: true });

  childProcess.spawnSync = function orbitBrowserSpawnSync(command, args, options) {
    const prepared = prepare(command, args, options);
    if (!prepared) return originals.spawnSync.apply(this, arguments);
    const result = originals.spawnSync.call(this, prepared.command, prepared.args, prepared.options);
    const failed = Boolean(result?.error) || (Number.isInteger(result?.status) && result.status !== 0);
    event(failed ? 'failed' : 'closed', {
      attempt: prepared.attempt,
      executable: prepared.executable,
      profileDir: prepared.profileDir,
      message: failed
        ? String(result?.error?.message || `Headless browser exited with code ${result?.status}.`)
        : `Headless browser closed (attempt ${prepared.attempt} of ${maxAttempts}).`,
    });
    cleanupProfile(prepared.profileDir);
    releaseSlot(prepared);
    return result;
  };

  childProcess.execFile = function orbitBrowserExecFile(file, args, options, callback) {
    if (!isBrowserCommand(file)) return originals.execFile.apply(this, arguments);
    let actualArgs = args;
    let actualOptions = options;
    let actualCallback = callback;
    if (!Array.isArray(actualArgs)) {
      actualCallback = typeof actualOptions === 'function' ? actualOptions : actualCallback;
      actualOptions = actualArgs;
      actualArgs = [];
    }
    if (typeof actualOptions === 'function') {
      actualCallback = actualOptions;
      actualOptions = {};
    }
    const prepared = prepare(file, actualArgs, actualOptions);
    const child = originals.execFile.call(this, prepared.command, prepared.args, prepared.options, actualCallback);
    return observeChild(child, prepared);
  };

  childProcess.execFileSync = function orbitBrowserExecFileSync(file, args, options) {
    const prepared = prepare(file, args, options);
    if (!prepared) return originals.execFileSync.apply(this, arguments);
    try {
      const result = originals.execFileSync.call(this, prepared.command, prepared.args, prepared.options);
      event('closed', { attempt: prepared.attempt, executable: prepared.executable, profileDir: prepared.profileDir, message: 'Headless browser closed.' });
      return result;
    } catch (error) {
      event('failed', { attempt: prepared.attempt, executable: prepared.executable, profileDir: prepared.profileDir, message: String(error?.message || error) });
      throw error;
    } finally {
      cleanupProfile(prepared.profileDir);
      releaseSlot(prepared);
    }
  };

  function shellBrowserError(command) {
    if (!/(?:^|[\\/\s"'])(?:chrome|chromium|msedge|google-chrome|chrome-headless-shell)(?:\.exe)?(?:[\s"']|$)/i.test(String(command || ''))) return null;
    const error = Object.assign(
      new Error('Orbit blocked a shell-string browser launch because its arguments cannot be governed safely. Use ORBIT_AGENT_BROWSER_HELPER with argv instead.'),
      { code: 'ORBIT_BROWSER_SHELL_BLOCKED' },
    );
    event('blocked', { message: error.message });
    return error;
  }

  childProcess.exec = function orbitBrowserExec(command) {
    const error = shellBrowserError(command);
    if (!error) return originals.exec.apply(this, arguments);
    const callback = [...arguments].find(value => typeof value === 'function');
    if (callback) process.nextTick(() => callback(error, '', ''));
    throw error;
  };

  childProcess.execSync = function orbitBrowserExecSync(command) {
    const error = shellBrowserError(command);
    if (error) throw error;
    return originals.execSync.apply(this, arguments);
  };

  // Generic promisify keeps only the first callback value. Preserve Node's
  // two-stream contract while routing every launch through these guards.
  for (const launch of [childProcess.exec, childProcess.execFile]) {
    Object.defineProperty(launch, promisify.custom, { value: (...args) => new Promise((resolve, reject) => {
      launch(...args, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stdout, stderr }));
        else resolve({ stdout, stderr });
      });
    }) });
  }

  // ESM consumers (`import { spawn } from 'node:child_process'`) otherwise keep
  // Node's original named export even though the CommonJS facade is patched.
  syncBuiltinESMExports();
}
