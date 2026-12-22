/**
 * Launch policy and boundary builders for the macOS and Linux compute
 * launcher (prompt #8624). Pure functions: no I/O, so they are unit-tested on
 * every platform (tests/shared-compute-v1-8624.test.mjs) and copied verbatim
 * into the root-owned install directory next to launcher-daemon.mjs.
 *
 * The policy mirrors the Windows launcher's (OrbitComputeLauncher.cs,
 * Policy.CheckLaunch): only the configured Blender, only bundled template
 * scripts, exactly
 *
 *   --factory-startup --disable-autoexec -b <jobs/<id>/in/scene.blend> --python <bundled script> -- <json>
 *
 * (no scene only for the capability probe), and outDir/inDir must be this
 * job's own folders.
 *
 * The boundary, per platform (spec "Execution boundary"):
 *   macOS: Blender runs as the dedicated worker user inside a sandbox-exec
 *     profile that denies everything by default, allows reading only the
 *     Blender bundle, system libraries and this job's in/, writing only this
 *     job's work/, out/ and tmp/, and denies all network (loopback and local
 *     sockets included).
 *   Linux: Blender runs as the dedicated worker user inside bwrap with every
 *     namespace unshared (--unshare-net among them), a fresh /dev and /proc,
 *     read-only system directories, the Blender folder and in/ bound
 *     read-only, and only work/, out/ and tmp/ bound writable.
 */
import { posix as path } from 'node:path';

export const POSIX_LAUNCHER_VERSION = '1.1.0';
export const JOB_ID_RX = /^[A-Za-z0-9][A-Za-z0-9_-]{5,63}$/;
export const SELFTEST_JOB_ID_RX = /^_selftest-[A-Za-z0-9_-]{1,40}$/;
export const MAX_PARAMS_JSON_BYTES = 16 * 1024;
export const JOB_SUBDIRS = Object.freeze(['in', 'work', 'out', 'tmp', 'logs']);

export class PolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PolicyError';
    this.code = code;
  }
}

const violation = message => new PolicyError('policy_violation', message);

export function normalize(p) {
  if (typeof p !== 'string' || !p.startsWith('/') || p.includes('\0')) throw violation('paths must be absolute');
  return path.normalize(p).replace(/\/+$/, '') || '/';
}

export function samePath(a, b) {
  try { return normalize(a) === normalize(b); } catch { return false; }
}

export function checkJobId(jobId, selftest = false) {
  if (typeof jobId === 'string' && JOB_ID_RX.test(jobId)) return jobId;
  if (selftest && typeof jobId === 'string' && SELFTEST_JOB_ID_RX.test(jobId)) return jobId;
  throw violation('job id is not valid');
}

export function jobDir(cfg, jobId, selftest = false) {
  checkJobId(jobId, selftest);
  const root = normalize(cfg.jobsRoot);
  const dir = normalize(path.join(root, jobId));
  if (path.dirname(dir) !== root) throw violation('job directory escapes the jobs root');
  return dir;
}

export function jobDirs(dir) {
  return Object.fromEntries([['jobDir', dir], ...JOB_SUBDIRS.map(sub => [sub, path.join(dir, sub)])]);
}

export function findTemplate(cfg, id) {
  return (cfg.templates || []).find(template => template.id === id) || null;
}

/**
 * Throws PolicyError unless the request is exactly a permitted launch.
 * Returns the parsed params.
 */
export function checkLaunch(cfg, { jobId, template: templateId, executable, argv }, { selftest = false } = {}) {
  checkJobId(jobId, selftest);
  if (templateId === 'node.project@1' || templateId === 'orbit.node_probe@1') {
    const probe = templateId === 'orbit.node_probe@1';
    const script = probe ? 'node-probe.mjs' : 'node-worker.mjs';
    if (cfg.platform !== 'darwin' || !findTemplate(cfg, templateId) || (probe && !selftest)
      || executable != null || !Array.isArray(argv) || argv.length !== 2
      || argv[0] !== path.join(cfg.installDir, 'templates', script)
      || typeof argv[1] !== 'string' || Buffer.byteLength(argv[1]) > MAX_PARAMS_JSON_BYTES) {
      throw violation('project jobs require the installed Mac worker and a JSON input');
    }
    const params = JSON.parse(argv[1]);
    if (!params || (Object.keys(params).join() !== 'input' && !(params.probe === true && Object.keys(params).length === 1))) {
      throw violation('invalid project job input');
    }
    return params;
  }
  if (executable !== undefined && executable !== null && !samePath(executable, cfg.blenderExe)) {
    throw violation('only the configured Blender executable may run');
  }
  const template = findTemplate(cfg, String(templateId || ''));
  if (!template) throw violation('template is not in the launcher policy');
  if (template.selftestOnly && !selftest) throw violation('template is reserved for the self-test');
  if (!Array.isArray(argv) || argv.length < 6 || argv.length > 8 || argv.some(arg => typeof arg !== 'string')) throw violation('argv has an unexpected shape');
  if (argv[0] !== '--factory-startup' || argv[1] !== '--disable-autoexec' || argv[2] !== '-b') {
    throw violation('argv must start with --factory-startup --disable-autoexec -b');
  }
  const dir = jobDir(cfg, jobId, selftest);
  const hasScene = argv[3] !== '--python';
  if (['blender.bake@1', 'blender.render_animation@1', 'blender.export_model@1', 'blender.contact_sheet@1', 'blender.scene_check@1'].includes(templateId) && !hasScene) throw violation('this template requires the job scene');
  let i = 3;
  if (hasScene) {
    if (!samePath(argv[3], path.join(dir, 'in', 'scene.blend'))) throw violation('scene must be in/scene.blend of this job');
    i = 4;
  }
  if (argv.length !== i + 4) throw violation('argv has an unexpected length');
  if (argv[i] !== '--python') throw violation('--python must follow the scene');
  if (!samePath(argv[i + 1], path.join(cfg.installDir, 'templates', template.script))) throw violation('script is not the bundled template script');
  if (argv[i + 2] !== '--') throw violation('params must follow --');
  const json = argv[i + 3];
  if (Buffer.byteLength(json, 'utf8') > MAX_PARAMS_JSON_BYTES) throw violation('params are missing or too large');
  let params;
  try { params = JSON.parse(json); } catch { throw violation('params are not a JSON object'); }
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw violation('params are not a JSON object');
  if (!hasScene && params.probe !== true && !selftest) throw violation('only the capability probe may run without a scene');
  for (const key of ['outDir', 'inDir']) {
    if (!(key in params)) continue;
    if (typeof params[key] !== 'string' || !samePath(params[key], path.join(dir, key === 'outDir' ? 'out' : 'in'))) {
      throw violation(`${key} must be this job's directory`);
    }
  }
  return params;
}

/** Allowlisted environment: everything temporary and per-user points inside the job's tmp/. */
export function sanitizedEnv(dirs, { gpuIndex = null, platform = 'linux' } = {}) {
  const env = {
    PATH: platform === 'darwin' ? '/usr/bin:/bin' : '/usr/bin:/bin',
    HOME: dirs.tmp,
    TMPDIR: dirs.tmp,
    TEMP: dirs.tmp,
    TMP: dirs.tmp,
    XDG_CACHE_HOME: path.join(dirs.tmp, 'cache'),
    XDG_CONFIG_HOME: path.join(dirs.tmp, 'config'),
    XDG_DATA_HOME: path.join(dirs.tmp, 'data'),
    XDG_RUNTIME_DIR: dirs.tmp,
    CUDA_CACHE_PATH: path.join(dirs.tmp, 'cuda-cache'),
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  };
  if (Number.isInteger(gpuIndex) && gpuIndex >= 0 && gpuIndex <= 15) {
    env.CUDA_VISIBLE_DEVICES = String(gpuIndex);
    env.HIP_VISIBLE_DEVICES = String(gpuIndex);
  } else {
    env.CUDA_VISIBLE_DEVICES = '';
    env.HIP_VISIBLE_DEVICES = '';
  }
  return env;
}

function sbString(value) {
  if (/["\\\n\r\0]/.test(value)) throw violation('a path cannot be placed in the sandbox profile');
  return `"${value}"`;
}

/** Every ancestor directory of p, from "/" down (exclusive of p itself). */
export function ancestors(p) {
  const out = [];
  let current = path.dirname(normalize(p));
  for (;;) {
    out.unshift(current);
    if (current === '/') break;
    current = path.dirname(current);
  }
  return out;
}

/**
 * The macOS sandbox-exec profile (SBPL) for one run. Deny by default; the
 * worker user's own permissions apply underneath it as a second layer.
 */
export function macSandboxProfile({ blenderApp, blenderExe, dirs, metal = false, project = false, templatesDir }) {
  const readRoots = [blenderApp, dirs.in, '/System', '/usr/lib', '/usr/share', '/Library/Apple', '/private/var/db/dyld',
    '/System/Volumes/Preboot/Cryptexes'];
  if (templatesDir) readRoots.push(templatesDir);
  const writeRoots = [dirs.work, dirs.out, dirs.tmp];
  const metadata = new Set();
  for (const root of [...readRoots, ...writeRoots, blenderExe]) for (const dir of ancestors(root)) metadata.add(dir);
  const lines = [
    '(version 1)',
    '(deny default)',
    '(import "dyld-support.sb")',
    '(deny network*)',
    ...(project ? [] : ['(allow process-fork)']),
    `(allow process-exec (literal ${sbString(normalize(blenderExe))}))`,
    '(allow signal (target same-sandbox))',
    '(allow sysctl-read)',
    '(allow ipc-posix-shm-read-data ipc-posix-shm-write-data ipc-posix-shm-write-create (ipc-posix-name-prefix "orbit."))',
    `(allow file-read* ${readRoots.map(root => `(subpath ${sbString(normalize(root))})`).join(' ')}`,
    '  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom") (literal "/private/etc/localtime"))',
    `(allow file-read* file-write* ${writeRoots.map(root => `(subpath ${sbString(normalize(root))})`).join(' ')} (literal "/dev/null"))`,
    `(allow file-read-metadata ${[...metadata].sort().map(dir => `(literal ${sbString(dir)})`).join(' ')})`,
    '(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center"))',
  ];
  if (metal) {
    lines.push('(allow iokit-open (iokit-user-client-class "AGXDeviceUserClient") (iokit-user-client-class "IOSurfaceRootUserClient") (iokit-user-client-class "AGXSharedUserClient"))');
    lines.push('(allow mach-lookup (global-name "com.apple.MTLCompilerService") (global-name "com.apple.gpumemd.source"))');
  }
  return `${lines.join('\n')}\n`;
}

/** Device nodes bwrap exposes for the assigned GPU only. */
export function linuxGpuDevices(gpuIndex) {
  if (!Number.isInteger(gpuIndex) || gpuIndex < 0 || gpuIndex > 15) return [];
  return ['/dev/nvidiactl', '/dev/nvidia-uvm', '/dev/nvidia-uvm-tools', `/dev/nvidia${gpuIndex}`, '/dev/kfd', `/dev/dri/renderD${128 + gpuIndex}`];
}

/**
 * bwrap argv (bwrap itself excluded) for one run on Linux. Run as the worker
 * user. --unshare-all includes the network namespace (a fresh one with only
 * its own loopback), and --unshare-net is passed explicitly as well.
 */
export function bwrapArgs({ blenderDir, blenderExe, templatesDir, dirs, gpuIndex = null, env }) {
  const args = ['--unshare-all', '--unshare-net', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv'];
  for (const [key, value] of Object.entries(env || {})) args.push('--setenv', key, value);
  for (const dir of ['/usr', '/etc/ld.so.cache', '/etc/ld.so.conf', '/etc/ld.so.conf.d', '/etc/fonts', '/etc/alternatives']) {
    args.push(dir === '/usr' ? '--ro-bind' : '--ro-bind-try', dir, dir);
  }
  for (const link of ['/lib', '/lib64', '/bin', '/sbin']) args.push('--ro-bind-try', link, link);
  args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/run');
  for (const device of linuxGpuDevices(gpuIndex)) args.push('--dev-bind-try', device, device);
  if (Number.isInteger(gpuIndex)) args.push('--ro-bind-try', '/sys/dev/char', '/sys/dev/char', '--ro-bind-try', '/sys/devices', '/sys/devices', '--ro-bind-try', '/sys/module/nvidia', '/sys/module/nvidia');
  args.push('--ro-bind', normalize(blenderDir), normalize(blenderDir));
  if (templatesDir) args.push('--ro-bind', normalize(templatesDir), normalize(templatesDir));
  args.push('--ro-bind', normalize(dirs.in), normalize(dirs.in));
  for (const dir of [dirs.work, dirs.out, dirs.tmp]) args.push('--bind', normalize(dir), normalize(dir));
  args.push('--chdir', normalize(dirs.work));
  args.push('--', normalize(blenderExe));
  return args;
}

/**
 * The full command for one run: {file, args, env}. Orbit's argv (already
 * checked) is appended after the boundary wrapper; the process runs at a lower
 * CPU priority through nice.
 */
export function buildCommand(cfg, { dirs, argv, template, gpuIndex = null, platform = cfg.platform }) {
  const env = sanitizedEnv(dirs, { gpuIndex, platform });
  if (platform === 'darwin') {
    const project = template === 'node.project@1' || template === 'orbit.node_probe@1';
    const executable = project ? path.join(cfg.installDir, 'node') : cfg.blenderExe;
    const templatesDir = path.join(cfg.installDir, 'templates');
    const profile = macSandboxProfile({ blenderApp: project ? executable : cfg.blenderApp, blenderExe: executable,
      templatesDir, dirs, project, metal: !project && cfg.allowMetal === true });
    if (template === 'node.project@1') {
      argv = ['--permission', '--allow-worker', '--allow-fs-read=' + argv[0],
        '--allow-fs-read=' + path.join(dirs.in, 'job.mjs'), '--allow-fs-write=' + path.join(dirs.out, 'result.json'), ...argv];
    }
    return { file: '/usr/bin/nice', args: ['-n', '10', '/usr/bin/sandbox-exec', '-p', profile, normalize(executable), ...argv], env, profile };
  }
  if (platform === 'linux') {
    return { file: '/usr/bin/nice', args: ['-n', '10', cfg.bwrap || '/usr/bin/bwrap',
      ...bwrapArgs({ blenderDir: cfg.blenderDir, blenderExe: cfg.blenderExe, templatesDir: path.join(cfg.installDir, 'templates'), dirs, gpuIndex, env }), ...argv], env: {} };
  }
  throw new PolicyError('isolation_unavailable', `no boundary for platform ${platform}`);
}
