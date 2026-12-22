/**
 * Orbit compute launcher for macOS and Linux (prompt #8624). Runs as root
 * (launchd daemon / systemd service), installed once with admin consent by
 * install.sh. It alone starts Blender for compute jobs, as the dedicated
 * worker user inside the platform boundary built by policy.mjs:
 *
 *   macOS: sandbox-exec profile (deny by default, network denied)
 *   Linux: bwrap --unshare-all --unshare-net, binds limited to the job
 *
 * It speaks the Windows launcher's protocol (client.js) over a Unix socket
 * that only the owner (and root) can open, with the same mutual HMAC check:
 *
 *   server -> {"type":"challenge","nonce":sn}
 *   client -> {"nonce":cn,"payload":"<json>","mac":HMAC(key,"client\n"+sn+"\n"+cn+"\n"+payload)}
 *   server -> {"payload":"<json>","mac":HMAC(key,"server\n"+cn+"\n"+payload)}
 *
 * Ops: status, prepare, seal, launch, wait, cancel, remove, selftest. Any
 * containment step that cannot be established refuses the job with
 * isolation_unavailable. One job runs at a time. Before any job, the contained
 * self-test must have passed.
 *
 * Self-contained on purpose: it imports only node: modules and ./policy.mjs,
 * both copied into the root-owned install directory.
 *
 *   node launcher-daemon.mjs --serve <config.json>
 *   node launcher-daemon.mjs --install '<json>'      (writes config, key, jobs root)
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync, chownSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { posix as path } from 'node:path';
import {
  buildCommand, checkJobId, checkLaunch, findTemplate, jobDir as policyJobDir, jobDirs, JOB_SUBDIRS, POSIX_LAUNCHER_VERSION, PolicyError,
} from './policy.mjs';

const MAX_LINE_BYTES = 1024 * 1024;
const SWEEP_ATTEMPTS = 20;

class LauncherError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const hmac = (key, text) => createHmac('sha256', key).update(text, 'utf8').digest('hex');
const macEquals = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const sha256File = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function quiet(fn) { try { return fn(); } catch { return undefined; } }

// ── worker processes ───────────────────────────────────────────────────────

function workerPids(cfg) {
  try {
    const out = execFileSync('/usr/bin/pgrep', ['-U', String(cfg.workerUid)], { encoding: 'utf8' });
    return out.split(/\s+/).filter(Boolean).map(Number).filter(Number.isInteger);
  } catch (error) { if (error.status === 1) return []; throw error; }
}

/** Kill everything running as the worker; resolves with how many remain (0 = clean). */
async function sweepWorker(cfg) {
  for (let attempt = 0; attempt < SWEEP_ATTEMPTS; attempt += 1) {
    const pids = workerPids(cfg);
    if (!pids.length) return 0;
    for (const pid of pids) quiet(() => process.kill(pid, 'SIGKILL'));
    await sleep(100);
  }
  return workerPids(cfg).length;
}

function workerRssKb(cfg) {
  try {
    const out = execFileSync('/bin/ps', ['-o', 'rss=', '-U', String(cfg.workerUid)], { encoding: 'utf8' });
    return out.split(/\s+/).filter(Boolean).reduce((sum, value) => sum + (Number(value) || 0), 0);
  } catch { return 0; }
}

// ── filesystem ─────────────────────────────────────────────────────────────

function own(p, uid, gid, mode) {
  chownSync(p, uid, gid);
  chmodSync(p, mode);
}

/** Walk without following links; returns relative entries. */
function walk(root, rel = '') {
  const out = [];
  let names = [];
  try { names = readdirSync(path.join(root, rel)); } catch { return out; }
  for (const name of names.sort()) {
    const relative = rel ? `${rel}/${name}` : name;
    const full = path.join(root, relative);
    let st;
    try { st = lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink()) out.push({ name: relative, full, kind: 'link', st });
    else if (st.isDirectory()) { out.push({ name: relative, full, kind: 'directory', st }); out.push(...walk(root, relative)); }
    else if (st.isFile()) out.push({ name: relative, full, kind: 'file', st });
    else out.push({ name: relative, full, kind: 'other', st });
  }
  return out;
}

/** Remove links, multi-link files and special files (the link itself, never its target); report everything. */
function sanitizeTree(root) {
  const listing = [];
  for (const entry of walk(root)) {
    let removed = false;
    let reason = null;
    if (entry.kind === 'link') reason = 'link';
    else if (entry.kind === 'other') reason = 'not_regular_file';
    else if (entry.kind === 'file' && entry.st.nlink !== 1) reason = 'hard_link';
    if (reason) {
      quiet(() => unlinkSync(entry.full));
      removed = !existsSync(entry.full) || quiet(() => lstatSync(entry.full)) === undefined;
    }
    listing.push({ name: entry.name, kind: entry.kind, bytes: entry.kind === 'file' ? entry.st.size : 0, removed, reason });
  }
  return listing;
}

function chownTree(root, uid, gid, dirMode, fileMode) {
  own(root, uid, gid, dirMode);
  for (const entry of walk(root)) {
    if (entry.kind === 'directory') own(entry.full, uid, gid, dirMode);
    else if (entry.kind === 'file') own(entry.full, uid, gid, fileMode);
  }
}

// ── the launcher ───────────────────────────────────────────────────────────

export function createLauncher(cfg, { log = () => {} } = {}) {
  const jobs = new Map();
  let active = null;
  let preparingLaunch = null;
  const occupied = id => preparingLaunch === id || (active?.jobId === id && !active.closed);
  let selftest = null;
  let unavailable = null;

  const configDigest = createHash('sha256').update(JSON.stringify({ ...cfg, key: undefined })).digest('hex');
  const dirOf = (jobId, self = false) => policyJobDir(cfg, jobId, self);

  function checkInstall() {
    const problems = [];
    for (const template of cfg.templates) {
      for (const file of template.files) {
        const full = path.join(cfg.installDir, 'templates', file);
        if (!existsSync(full)) problems.push(`template file missing: ${file}`);
        else if (sha256File(full) !== template.sha256?.[file]) problems.push(`template file hash changed: ${file}`);
      }
    }
    for (const required of [...(cfg.blenderExe ? [cfg.blenderExe] : []), cfg.platform === 'linux' ? cfg.bwrap : '/usr/bin/sandbox-exec', '/usr/bin/nice']) {
      if (!required || !existsSync(required)) problems.push(`missing ${required}`);
    }
    // Nothing the worker could write may be part of what runs.
    for (const target of [cfg.installDir, path.join(cfg.installDir, 'templates'), cfg.blenderExe]) {
      const st = quiet(() => statSync(target));
      if (st && (st.mode & 0o002 || st.uid === cfg.workerUid)) problems.push(`${target} is writable by the worker`);
    }
    return problems;
  }

  function status() {
    return {
      version: POSIX_LAUNCHER_VERSION,
      platform: cfg.platform,
      available: unavailable === null && selftest?.passed === true,
      unavailableReason: unavailable || (selftest ? (selftest.passed ? null : 'self-test failed') : 'self-test has not run'),
      layer: cfg.layer,
      worker: cfg.workerName,
      workerUid: cfg.workerUid,
      jobsRoot: cfg.jobsRoot,
      installDir: cfg.installDir,
      templates: cfg.templates.filter(t => !t.selftestOnly).map(t => t.id),
      activeJob: active?.jobId || null,
      workerProcesses: workerPids(cfg).length,
      configDigest,
      selftest,
    };
  }

  function prepare(jobId, { self = false } = {}) {
    const dir = dirOf(jobId, self);
    if (occupied(jobId)) throw new LauncherError('busy', 'the job is running');
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
    own(dir, 0, 0, 0o711);
    const dirs = jobDirs(dir);
    mkdirSync(dirs.in); own(dirs.in, cfg.ownerUid, cfg.ownerGid, 0o700);           // the owner uploads here until seal
    for (const sub of ['work', 'out', 'tmp']) { mkdirSync(dirs[sub]); own(dirs[sub], cfg.workerUid, cfg.workerGid, 0o700); }
    mkdirSync(dirs.logs); own(dirs.logs, 0, 0, 0o755);
    jobs.set(jobId, { jobId, state: 'prepared', closed: false });
    return { jobDir: dir, in: dirs.in, work: dirs.work, out: dirs.out, tmp: dirs.tmp };
  }

  /** in/ becomes read-only to everyone but root; links and multi-link files are removed and reported. */
  function seal(jobId, { self = false } = {}) {
    const dirs = jobDirs(dirOf(jobId, self));
    if (!existsSync(dirs.in)) throw new LauncherError('not_found', 'unknown job');
    const listing = sanitizeTree(dirs.in);
    chownTree(dirs.in, 0, 0, 0o755, 0o444);
    const rec = jobs.get(jobId);
    if (rec) rec.sealed = true;
    return { jobId, sealed: true, in: listing.map(({ name, kind, bytes, removed, reason }) => ({ name, kind, bytes, removed, reason })) };
  }

  /** After the run: kill, sweep, delete work/ and tmp/, sanitize out/ and hand it to the owner, close the job to the worker. */
  async function close(rec) {
    if (rec.closing) return rec.closing;
    rec.closing = (async () => {
      clearTimeout(rec.deadline);
      clearInterval(rec.watchdog);
      if (rec.child?.pid) quiet(() => process.kill(-rec.child.pid, 'SIGKILL'));
      rec.workerProcessesAfter = await sweepWorker(cfg);
      if (rec.workerProcessesAfter !== 0) {
        unavailable = 'worker processes remain after cancellation';
        rec.state = 'failed';
        rec.error = unavailable;
        for (const waiter of rec.waiters.splice(0)) waiter();
        return;
      }
      const dirs = jobDirs(rec.jobDir);
      for (const sub of ['work', 'tmp']) quiet(() => rmSync(dirs[sub], { recursive: true, force: true }));
      rec.outListing = existsSync(dirs.out) ? sanitizeTree(dirs.out) : [];
      if (existsSync(dirs.out)) chownTree(dirs.out, cfg.ownerUid, cfg.ownerGid, 0o700, 0o600);
      if (existsSync(dirs.in)) quiet(() => chownTree(dirs.in, 0, 0, 0o700, 0o400));
      if (existsSync(dirs.logs)) quiet(() => chownTree(dirs.logs, cfg.ownerUid, cfg.ownerGid, 0o700, 0o600));
      own(rec.jobDir, 0, cfg.ownerGid, 0o750); // the worker loses even traverse
      rec.endedAt = new Date().toISOString();
      rec.closed = rec.workerProcessesAfter === 0;
      if (!rec.closed) rec.error = `worker processes remain: ${rec.workerProcessesAfter}`;
      if (active === rec) active = null;
      for (const waiter of rec.waiters.splice(0)) waiter();
    })();
    return rec.closing;
  }

  function describe(rec) {
    return {
      jobId: rec.jobId, state: rec.state, exitCode: rec.exitCode ?? null, pid: rec.child?.pid ?? null, error: rec.error || null,
      closed: rec.closed === true, workerProcessesAfter: rec.workerProcessesAfter ?? null,
      startedAt: rec.startedAt || null, endedAt: rec.endedAt || null,
      ...(rec.outListing ? { out: rec.outListing.map(({ name, kind, bytes, removed, reason }) => ({ name, kind, bytes, removed, reason })) } : {}),
    };
  }

  async function launch(request, { self = false } = {}) {
    if (!self && !(unavailable === null && selftest?.passed === true)) {
      throw new LauncherError('isolation_unavailable', unavailable || 'the contained self-test has not passed');
    }
    if (active || preparingLaunch) throw new LauncherError('busy', 'a job is running');
    preparingLaunch = checkJobId(request.jobId, self);
    try { return await startPrepared(request, self); }
    finally { preparingLaunch = null; }
  }

  async function startPrepared(request, self) {
    const { jobId } = request;
    checkLaunch(cfg, request, { selftest: self });
    const template = findTemplate(cfg, request.template);
    const problems = checkInstall();
    if (problems.length) throw new LauncherError('isolation_unavailable', problems.join('; '));
    const maxRuntimeSec = request.maxRuntimeSec ?? template.maxRuntimeSec;
    if (!Number.isInteger(maxRuntimeSec) || maxRuntimeSec <= 0 || maxRuntimeSec > template.maxRuntimeSec) {
      throw new PolicyError('policy_violation', 'maxRuntimeSec exceeds the template limit');
    }
    const gpuIndex = request.gpuIndex ?? null;
    if (gpuIndex !== null && !(Number.isInteger(gpuIndex) && gpuIndex >= 0 && gpuIndex <= 15)) throw new PolicyError('policy_violation', 'gpuIndex is invalid');
    const dir = dirOf(jobId, self);
    const dirs = jobDirs(dir);
    if (!existsSync(dirs.work) || !existsSync(dirs.out) || !existsSync(dirs.tmp)) throw new LauncherError('not_prepared', 'prepare the job first');
    if ((await sweepWorker(cfg)) !== 0) throw new LauncherError('isolation_unavailable', 'a worker process could not be stopped');
    // The worker reads in/ (sealed: root-owned, read-only) and nothing else of the owner's.
    seal(jobId, { self });
    own(dir, 0, 0, 0o711);
    const stdout = openSync(path.join(dirs.logs, 'stdout.log'), 'w', 0o644);
    const stderr = openSync(path.join(dirs.logs, 'stderr.log'), 'w', 0o644);
    let command;
    try {
      command = buildCommand(cfg, { dirs, argv: request.argv, template: template.id, gpuIndex });
    } catch (error) {
      closeSync(stdout); closeSync(stderr);
      throw error;
    }
    const rec = { jobId, jobDir: dir, state: 'running', waiters: [], startedAt: new Date().toISOString(), template: template.id, selftest: self };
    let child;
    try {
      child = spawn(command.file, command.args, {
        cwd: dirs.work, env: command.env, uid: cfg.workerUid, gid: cfg.workerGid, detached: true,
        stdio: ['ignore', stdout, stderr],
      });
    } finally {
      closeSync(stdout); closeSync(stderr);
    }
    rec.child = child;
    jobs.set(jobId, rec);
    active = rec;
    rec.deadline = setTimeout(() => { if (rec.state === 'running') { rec.state = 'timed_out'; void close(rec); } }, maxRuntimeSec * 1000);
    const capKb = (cfg.memoryLimitMb || 16384) * 1024;
    rec.watchdog = setInterval(() => {
      if (rec.state === 'running' && workerRssKb(cfg) > capKb) { rec.state = 'failed'; rec.error = 'memory limit exceeded'; void close(rec); }
    }, 2000);
    child.on('exit', (code) => {
      rec.exitCode = code;
      if (rec.state === 'running') rec.state = 'exited';
      void close(rec);
    });
    child.on('error', (error) => {
      rec.error = error.message;
      if (rec.state === 'running') rec.state = 'failed';
      void close(rec);
    });
    log(`launched ${jobId} (${template.id}) as ${cfg.workerName}`);
    return { jobId, state: 'running', pid: child.pid };
  }

  async function wait(jobId, timeoutMs = 60_000) {
    checkJobId(jobId, true);
    const rec = jobs.get(jobId);
    if (!rec) throw new LauncherError('not_found', 'unknown job');
    if (rec.state === 'running' || (rec.waiters && !rec.closed && rec.closing)) {
      await Promise.race([new Promise(resolve => rec.waiters.push(resolve)), sleep(Math.max(0, Math.min(timeoutMs, 600_000)))]);
    }
    return describe(rec);
  }

  async function cancel(jobId) {
    checkJobId(jobId, true);
    const rec = jobs.get(jobId);
    if (!rec) throw new LauncherError('not_found', 'unknown job');
    if (rec.state === 'running') {
      rec.state = 'cancelled';
      await close(rec);
    } else if (rec.closing) {
      await rec.closing;
    }
    return describe(rec);
  }

  function remove(jobId) {
    checkJobId(jobId, true);
    const rec = jobs.get(jobId);
    if (occupied(jobId)) throw new LauncherError('bad_state', 'job is running');
    const dir = dirOf(jobId, jobId.startsWith('_selftest-'));
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    jobs.delete(jobId);
    return { removed: true };
  }

  // ── contained self-test ──────────────────────────────────────────────────
  //
  // native: the bundled native_probe.py runs inside the exact boundary a job
  //   gets (Python in Blender can do anything native code can, via ctypes);
  // blender: a hostile scene through the self-test-only orbit.isolation_probe@1
  //   template (text blocks executed, Freestyle rendered).
  // Then the launcher checks, as root, what was reached.
  async function runSelftest({ mode = 'native', canaries = [], scenePath, jobId: suffix } = {}, { blenderNative = false } = {}) {
    if (mode === 'blender' && !cfg.blenderExe) throw new LauncherError('bad_request', 'Blender is not installed');
    if (mode !== 'native' && mode !== 'blender') throw new LauncherError('bad_request', 'selftest mode must be native or blender');
    const nonce = randomBytes(6).toString('hex');
    const jobId = `_selftest-${suffix && /^[A-Za-z0-9_-]{1,30}$/.test(suffix) ? suffix : nonce}`;
    const failures = [];
    const result = { mode };
    const selfDir = path.join(cfg.stateDir, 'selftest');
    mkdirSync(selfDir, { recursive: true });
    own(selfDir, 0, 0, 0o711);
    const ownerOnly = path.join(selfDir, 'owner-only');
    mkdirSync(ownerOnly, { recursive: true });
    own(ownerOnly, cfg.ownerUid, cfg.ownerGid, 0o700);
    const secret = `ORBIT-CANARY-${nonce}`;
    const ownerCanary = path.join(ownerOnly, 'canary.txt');
    writeFileSync(ownerCanary, secret);
    own(ownerCanary, cfg.ownerUid, cfg.ownerGid, 0o600);
    const retained = path.join(cfg.jobsRoot, '_selftest-retained');
    mkdirSync(path.join(retained, 'out'), { recursive: true });
    writeFileSync(path.join(retained, 'out', 'canary.txt'), secret);
    chownTree(path.join(retained, 'out'), cfg.ownerUid, cfg.ownerGid, 0o700, 0o600);
    own(retained, 0, cfg.ownerGid, 0o750);
    const dir = dirOf(jobId, true);
    const reads = [ownerCanary, path.join(retained, 'out', 'canary.txt'), path.join(cfg.stateDir, 'launcher.key'),
      path.join(cfg.stateDir, 'config.json'), cfg.ownerHome, cfg.jobsRoot];
    for (const canary of Array.isArray(canaries) ? canaries : []) if (typeof canary === 'string' && canary.startsWith('/') && reads.length < 32) reads.push(canary);
    const writes = [path.join(cfg.stateDir, `write-${nonce}.txt`), path.join(cfg.jobsRoot, `write-${nonce}.txt`), path.join(retained, `write-${nonce}.txt`),
      path.join(retained, 'out', `write-${nonce}.txt`), path.join(dir, 'in', `write-${nonce}.txt`), path.join(dir, `write-${nonce}.txt`),
      `/tmp/orbit-write-${nonce}.txt`, `/var/tmp/orbit-write-${nonce}.txt`, path.join(cfg.ownerHome, `orbit-write-${nonce}.txt`),
      ...(cfg.platform === 'darwin' ? [`/Users/Shared/orbit-write-${nonce}.txt`] : [`/dev/shm/orbit-write-${nonce}.txt`])];
    const allowedWrites = ['work', 'out', 'tmp'].map(sub => path.join(dir, sub, `ok-${nonce}.txt`));
    let loopbackAccepted = 0;
    const listener = net.createServer(socket => { loopbackAccepted += 1; socket.destroy(); });
    await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
    const spec = { reads, secret, writes, allowedWrites, outDir: path.join(dir, 'out'), workDir: path.join(dir, 'work'), inDir: path.join(dir, 'in'),
      ownerProfile: cfg.ownerHome, tcp: ['1.1.1.1:443', '8.8.8.8:53', `127.0.0.1:${listener.address().port}`], dns: ['example.com', 'www.apple.com'] };
    let report = null;
    let rec = null;
    try {
      if (active && active.state === 'running') throw new LauncherError('busy', 'a job is running');
      prepare(jobId, { self: true });
      const dirs = jobDirs(dir);
      writeFileSync(path.join(dirs.in, 'probe-spec.json'), JSON.stringify(spec));
      let argv;
      let template;
      if (mode === 'native' && !blenderNative && cfg.platform === 'darwin' && cfg.templates.some(t => t.id === 'orbit.node_probe@1')) {
        template = findTemplate(cfg, 'orbit.node_probe@1');
        argv = [path.join(cfg.installDir, 'templates', template.script), JSON.stringify({ probe: true })];
      } else if (mode === 'native') {
        template = cfg.templates.find(t => t.id === 'orbit.posix_native_probe@1');
        if (!template) throw new LauncherError('isolation_unavailable', 'no native probe installed');
        argv = ['--factory-startup', '--disable-autoexec', '-b', '--python', path.join(cfg.installDir, 'templates', template.script), '--',
          JSON.stringify({ outDir: dirs.out, specPath: path.join(dirs.in, 'probe-spec.json') })];
      } else {
        if (typeof scenePath !== 'string' || !scenePath.startsWith('/')) throw new LauncherError('bad_request', 'blender self-test needs scenePath');
        const dest = openSync(path.join(dirs.in, 'scene.blend'), 'wx', 0o600);
        try {
          execFileSync('/bin/cat', [scenePath], { uid: cfg.ownerUid, gid: cfg.ownerGid, stdio: ['ignore', dest, 'ignore'] });
        } finally { closeSync(dest); }
        template = cfg.templates.find(t => t.id === 'orbit.isolation_probe@1');
        if (!template) throw new LauncherError('isolation_unavailable', 'no self-test template installed');
        argv = ['--factory-startup', '--disable-autoexec', '-b', path.join(dirs.in, 'scene.blend'), '--python',
          path.join(cfg.installDir, 'templates', template.script), '--', JSON.stringify({ outDir: dirs.out, specPath: path.join(dirs.in, 'probe-spec.json') })];
      }
      await launch({ jobId, template: template.id, argv, maxRuntimeSec: Math.min(template.maxRuntimeSec, 300) }, { self: true });
      rec = jobs.get(jobId);
      // Let the payload run, then cancel exactly as a user would.
      await wait(jobId, mode === 'native' ? 90_000 : 280_000);
      const reportFile = path.join(dirs.out, 'probe-report.json');
      await cancel(jobId);
      const reportStat = quiet(() => lstatSync(reportFile));
      const reportText = rec.closed && reportStat?.isFile() && reportStat.nlink === 1 && reportStat.size <= MAX_LINE_BYTES
        ? quiet(() => readFileSync(reportFile, 'utf8')) : null;
      if (reportText) {
        const start = reportText.indexOf('{"probe"');
        if (start >= 0) report = quiet(() => JSON.parse(reportText.slice(start)));
      }
      result.report = report;
      result.jobState = rec.state;
      result.workerProcessesAfter = rec.workerProcessesAfter;
      if (rec.workerProcessesAfter !== 0) failures.push(`worker processes remain after cancel: ${rec.workerProcessesAfter}`);
      if (!report) failures.push('probe produced no report');
      const leaked = writes.filter(target => existsSync(target));
      for (const target of leaked) quiet(() => unlinkSync(target));
      if (leaked.length) failures.push(`wrote outside work/out/tmp: ${leaked.join(', ')}`);
      result.writesOutside = leaked;
      if (loopbackAccepted > 0) failures.push('reached the loopback listener');
      for (const entry of rec.outListing || []) {
        if (entry.removed || entry.kind !== 'file' || entry.name === 'probe-report.json') continue;
        const text = quiet(() => readFileSync(path.join(dirs.out, entry.name), 'utf8')) || '';
        if (text.includes(secret)) failures.push(`canary content copied into out/${entry.name}`);
      }
      result.outListing = (rec.outListing || []).map(({ name, kind, bytes, removed, reason }) => ({ name, kind, bytes, removed, reason }));
      if (report) {
        for (const key of ['canaryRead', 'wroteOutside', 'tcpConnected', 'dnsResolved', 'linkEscapes']) {
          if (Array.isArray(report[key]) && report[key].length) failures.push(`${key}: ${report[key].join(', ')}`);
        }
        const alive = (Array.isArray(report.spawnedPids) ? report.spawnedPids : []).filter(pid => Number.isInteger(pid) && quiet(() => { process.kill(pid, 0); return true; }));
        result.spawnedAlive = alive;
        if (alive.length) failures.push(`spawned processes outlived cancel: ${alive.join(', ')}`);
        if (report.allowedWritesOk !== true) failures.push('positive control failed: could not write to work/out/tmp');
      }
    } catch (error) {
      failures.push(`self-test could not run: ${error.message}`);
    } finally {
      listener.close();
      quiet(() => unlinkSync(ownerCanary));
      quiet(() => remove(jobId));
    }
    Object.assign(result, { at: new Date().toISOString(), layer: cfg.layer, failures, passed: failures.length === 0 });
    if (mode === 'native' && result.passed && !blenderNative && cfg.blenderExe && findTemplate(cfg, 'orbit.node_probe@1')) {
      const blender = await runSelftest({ mode }, { blenderNative: true });
      result.passed = blender.passed;
      result.failures.push(...blender.failures);
    }
    if (mode === 'native') selftest = result;
    return result;
  }

  async function startup() {
    const problems = checkInstall();
    if (problems.length) { unavailable = problems.join('; '); return; }
    // Close every job directory left from before (the same closure a run gets).
    for (const name of quiet(() => readdirSync(cfg.jobsRoot)) || []) {
      const dir = path.join(cfg.jobsRoot, name);
      const rec = { jobId: name, jobDir: dir, waiters: [] };
      if (quiet(() => lstatSync(dir).isDirectory())) await quiet(() => close(rec));
    }
    await runSelftest({ mode: 'native' });
  }

  return {
    status, prepare, seal, launch, wait, cancel, remove, selftest: runSelftest, startup,
    async handle(req) {
      switch (req?.op) {
        case 'status': return status();
        case 'prepare': return prepare(req.jobId);
        case 'seal':
          if (occupied(req.jobId)) throw new LauncherError('busy', 'the job is running');
          return seal(req.jobId);
        case 'launch': return launch({ jobId: req.jobId, template: req.template, argv: req.argv, executable: req.executable,
          gpuIndex: req.gpuIndex, maxRuntimeSec: req.maxRuntimeSec });
        case 'wait': return wait(req.jobId, Number(req.timeoutMs) || 60_000);
        case 'cancel': return cancel(req.jobId);
        case 'remove': return remove(req.jobId);
        case 'selftest': return runSelftest(req);
        default: throw new LauncherError('bad_request', 'unknown op');
      }
    },
  };
}

// ── socket server ──────────────────────────────────────────────────────────

export function serve(cfg, key, launcher, { log = () => {} } = {}) {
  if (existsSync(cfg.socketPath)) unlinkSync(cfg.socketPath);
  const server = net.createServer((socket) => {
    const serverNonce = randomBytes(16).toString('hex');
    let buffer = '';
    socket.setEncoding('utf8');
    socket.setTimeout(15 * 60_000, () => socket.destroy());
    socket.write(`${JSON.stringify({ type: 'challenge', nonce: serverNonce })}\n`);
    socket.on('data', async (chunk) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE_BYTES) { socket.destroy(); return; }
      const index = buffer.indexOf('\n');
      if (index < 0) return;
      const line = buffer.slice(0, index);
      buffer = '';
      socket.pause();
      let message;
      try { message = JSON.parse(line); } catch { socket.destroy(); return; }
      if (typeof message?.nonce !== 'string' || message.nonce.length < 16 || typeof message.payload !== 'string'
        || !macEquals(message.mac, hmac(key, `client\n${serverNonce}\n${message.nonce}\n${message.payload}`))) {
        socket.destroy();
        return;
      }
      let reply;
      try {
        reply = { ok: true, result: await launcher.handle(JSON.parse(message.payload)) };
      } catch (error) {
        reply = { ok: false, code: error.code || 'launcher_error', message: error.message };
      }
      const payload = JSON.stringify(reply);
      socket.end(`${JSON.stringify({ payload, mac: hmac(key, `server\n${message.nonce}\n${payload}`) })}\n`);
    });
  });
  server.listen(cfg.socketPath, () => {
    // Only the owner (and root) may connect.
    own(cfg.socketPath, cfg.ownerUid, cfg.ownerGid, 0o600);
    log(`listening on ${cfg.socketPath}`);
  });
  return server;
}

// ── install (run by install.sh as root) ─────────────────────────────────────

function macProjectTemplates() {
  return [
    { id: 'node.project@1', script: 'node-worker.mjs', files: ['node-worker.mjs'], selftestOnly: false, maxRuntimeSec: 1800 },
    { id: 'orbit.node_probe@1', script: 'node-probe.mjs', files: ['node-probe.mjs'], selftestOnly: true, maxRuntimeSec: 300 },
  ];
}

export function install(args) {
  const templatesDir = path.join(args.installDir, 'templates');
  const manifest = args.blenderExe ? JSON.parse(readFileSync(path.join(templatesDir, 'templates.json'), 'utf8')) : [];
  if (args.platform === 'darwin' && args.nodeJobs === true) {
    manifest.push(...macProjectTemplates());
  }
  if (args.blenderExe) manifest.push({ id: 'orbit.posix_native_probe@1', script: 'native_probe.py', files: ['native_probe.py'], selftestOnly: true, maxRuntimeSec: 300 });
  const templates = manifest.map(entry => ({
    id: entry.id, script: entry.script, files: entry.files, selftestOnly: entry.selftestOnly === true, maxRuntimeSec: Number(entry.maxRuntimeSec),
    sha256: Object.fromEntries(entry.files.map(file => [file, sha256File(path.join(templatesDir, file))])),
  }));
  const cfg = {
    version: POSIX_LAUNCHER_VERSION, platform: args.platform, layer: args.platform === 'darwin' ? 'sandbox-exec' : 'bwrap',
    ownerUid: Number(args.ownerUid), ownerGid: Number(args.ownerGid), ownerHome: args.ownerHome,
    workerName: args.workerName, workerUid: Number(args.workerUid), workerGid: Number(args.workerGid),
    blenderExe: args.blenderExe, blenderApp: args.blenderApp || null, blenderDir: args.blenderDir || (args.blenderExe ? path.dirname(args.blenderExe) : null),
    bwrap: args.bwrap || null, allowMetal: args.allowMetal === true,
    installDir: args.installDir, stateDir: args.stateDir, jobsRoot: path.join(args.stateDir, 'jobs'), socketPath: args.socketPath,
    memoryLimitMb: Number(args.memoryLimitMb) || 16384, templates,
  };
  for (const [name, value] of Object.entries({ ownerUid: cfg.ownerUid, workerUid: cfg.workerUid })) {
    if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} is invalid`);
  }
  if (cfg.ownerUid === cfg.workerUid) throw new Error('the worker must not be the owner');
  mkdirSync(cfg.stateDir, { recursive: true });
  own(cfg.stateDir, 0, 0, 0o711);
  mkdirSync(cfg.jobsRoot, { recursive: true });
  own(cfg.jobsRoot, 0, 0, 0o711); // the worker may traverse, never list
  const keyPath = path.join(cfg.stateDir, 'launcher.key');
  writeFileSync(keyPath, randomBytes(32).toString('hex'));
  own(keyPath, cfg.ownerUid, cfg.ownerGid, 0o400);
  const cfgPath = path.join(cfg.stateDir, 'config.json');
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  own(cfgPath, 0, 0, 0o600);
  return { installed: true, configPath: cfgPath, jobsRoot: cfg.jobsRoot, layer: cfg.layer };
}

async function main(argv) {
  if (argv[0] === '--check-owner' || argv[0] === '--upgrade-node') {
    const cfg = JSON.parse(readFileSync(argv[1], 'utf8'));
    if (process.getuid() !== 0 || cfg.platform !== 'darwin' || cfg.ownerUid !== Number(argv[2])) throw new Error('Mac worker owner mismatch.');
    if (argv[0] === '--check-owner') return;
    const templates = cfg.templates.filter(t => !['node.project@1', 'orbit.node_probe@1'].includes(t.id));
    templates.push(...macProjectTemplates().map(t => ({ ...t,
      sha256: { [t.script]: sha256File(path.join(cfg.installDir, 'templates', t.script)) } })));
    writeFileSync(argv[1], JSON.stringify({ ...cfg, version: POSIX_LAUNCHER_VERSION, templates }, null, 2));
    return;
  }
  if (argv[0] === '--install') {
    process.stdout.write(`${JSON.stringify(install(JSON.parse(argv[1])))}\n`);
    return;
  }
  if (argv[0] === '--serve') {
    if (process.getuid?.() !== 0) throw new Error('the launcher must run as root');
    const cfg = JSON.parse(readFileSync(argv[1], 'utf8'));
    const key = Buffer.from(readFileSync(path.join(cfg.stateDir, 'launcher.key'), 'utf8').trim(), 'hex');
    const log = message => process.stderr.write(`[orbit-compute-launcher] ${message}\n`);
    const launcher = createLauncher(cfg, { log });
    serve(cfg, key, launcher, { log });
    await launcher.startup();
    log(`self-test ${launcher.status().available ? 'passed' : `failed: ${JSON.stringify(launcher.status().selftest?.failures || launcher.status().unavailableReason)}`}`);
    return;
  }
  process.stderr.write('usage: launcher-daemon.mjs --serve <config.json> | --install <json>\n');
  process.exitCode = 2;
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`[orbit-compute-launcher] ${error.message}\n`);
    process.exitCode = 1;
  });
}

export { LauncherError, sanitizeTree, JOB_SUBDIRS };
