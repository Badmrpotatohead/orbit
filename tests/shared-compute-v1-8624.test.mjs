// Prompt #8624 — shared compute delivery 4: macOS/Linux isolation adapters,
// blender.export_glb@1 and blender.turntable@1, the owner's Shared compute
// panel (pause, usage, storage, history) and the in-app requester.
//
// Each prompt failure condition is a named test:
//   F1  macOS/Linux without a full hostile-suite pass never appear to grantees.
//   F2  export_glb/turntable package only their frozen manifest and refuse
//       unsupported features (real Blender when installed; skipped with the
//       reason otherwise).
//   F3  no job starts while "Pause while I'm using this PC" is on.
//   F4  the panel's usage equals the server's compute_jobs and reservations.
//   F5  no user-facing compute screen uses "grant", "node" or "lease", and the
//       spec's wording appears verbatim.
// (F6, no regression of #8621/#8622/#8623, is their own suites.)
import { currentProjectProbe, nodeProbeCause } from '../src/compute/capability-probe.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';

import {
  CAPS, PARAMS, createOrbitInstance, createSivantsSim, fakeLauncher, isWin, makeProject, sleep, tempRoot, unlockDir, until,
} from './helpers/shared-compute-two-account.mjs';
import {
  bwrapArgs, buildCommand, checkLaunch, jobDirs, linuxGpuDevices, macSandboxProfile, sanitizedEnv,
} from '../src/compute/launcher/posix/policy.mjs';
import { isolationProven } from '../src/compute/sharing.js';
import { REQUIRED_SUITE_CASES, suiteProves } from '../src/compute/isolation-suite-proof.js';
import { launcherPaths, probeDeviceTypes } from '../src/compute/launcher/platform.js';
import { COMPUTE_TEMPLATES, definitionDigest, normalizeDefinition } from '../src/compute/job-definition.js';
import * as exportGlb from '../src/jobs/templates/blender-export-glb.js';
import * as turntable from '../src/jobs/templates/blender-turntable.js';
import * as renderFrame from '../src/jobs/templates/blender-render-frame.js';
import { runIsolatedJob } from '../src/compute/run-job.js';
import { packageOutputs, unfreezeArtifactsDir } from '../src/compute/packaging.js';
import { crc32 } from '../src/compute/zip-store.js';
import { buildComputeAdvertisement } from '../src/compute/compute-discovery.js';
import { countedGpuSeconds, normalizeServerJob, shareUsage } from '../src/compute/owner-panel.js';
import { WORDING, queuedSentence, requesterStateSentence, TEMPLATE_LABELS } from '../src/compute/sharing-wording.js';
import { computeApprovalDialogOptions, computeApprovalSummary } from '../src/compute/approval.js';
import { mountSharedComputeRoutes } from '../src/routes/shared-compute.js';
import { findBlender } from '../scripts/compute-launcher.mjs';

const repoRoot = resolve(import.meta.dirname, '..');
const OWNER = 'acct-owner';
const GUEST = 'acct-guest';
const OWNER_GPU = 'owner-gpu-5070ti';
const GUEST_LAPTOP = 'guest-laptop-01';
const FORBIDDEN = /grant|node|lease/i;
const LAUNCHER_STATUS = { version: '1.0.0', layer: 'bwrap', configDigest: 'c'.repeat(64) };
const fullSuite = (platform, overrides = {}) => ({
  platform, passed: true, failed: 0, skipped: 0, cases: Object.fromEntries(REQUIRED_SUITE_CASES.map(id => [id, 'pass'])),
  launcherVersion: '1.0.0', layer: platform === 'darwin' ? 'sandbox-exec' : 'bwrap', configDigest: 'c'.repeat(64), ...overrides,
});

// ═════════════════════════════════════════════════════════════════════════════
// 1. macOS and Linux isolation adapters
// ═════════════════════════════════════════════════════════════════════════════

const CFG = Object.freeze({
  platform: 'linux', blenderExe: '/opt/blender/blender', blenderDir: '/opt/blender', blenderApp: '/Applications/Blender.app',
  bwrap: '/usr/bin/bwrap', installDir: '/opt/orbit-compute-launcher', jobsRoot: '/var/lib/orbit-compute/jobs',
  templates: JSON.parse(readFileSync(join(repoRoot, 'src', 'jobs', 'templates', 'blender', 'templates.json'), 'utf8'))
    .map(entry => ({ ...entry, selftestOnly: entry.selftestOnly === true })),
});
const JOB = 'job-abc123';
const DIRS = jobDirs(`${CFG.jobsRoot}/${JOB}`);
const script = name => `${CFG.installDir}/templates/${name}`;
const argvFor = (template, params, { scene = `${DIRS.in}/scene.blend` } = {}) => ['--factory-startup', '--disable-autoexec', '-b',
  ...(scene ? [scene] : []), '--python', script(template.scriptFile), '--', JSON.stringify({ ...params, outDir: DIRS.out, inDir: DIRS.in })];

test('POSIX launcher policy: only the configured Blender, bundled scripts and this job\'s folders', () => {
  for (const template of [renderFrame, exportGlb, turntable]) {
    const params = template.validateParams(template === renderFrame ? PARAMS
      : template === exportGlb ? {} : { object: 'Cube', frames: 4, resolution: [64, 64], engine: 'CYCLES', samples: 2, format: 'PNG_ZIP' });
    assert.ok(checkLaunch(CFG, { jobId: JOB, template: template.templateKey, argv: argvFor(template, params) }));
  }
  // The capability probe (no scene) is the one scene-less shape.
  assert.ok(checkLaunch(CFG, { jobId: JOB, template: renderFrame.templateKey, argv: argvFor(renderFrame, { probe: true }, { scene: null }) }));
  const good = argvFor(renderFrame, PARAMS);
  const bad = [
    { template: renderFrame.templateKey, argv: good, executable: '/bin/sh' },
    { template: renderFrame.templateKey, argv: good.map((a, i) => (i === 1 ? '--enable-autoexec' : a)) },
    { template: renderFrame.templateKey, argv: ['--python-expr', ...good.slice(1)] },
    { template: renderFrame.templateKey, argv: good.map((a, i) => (i === 3 ? `${CFG.jobsRoot}/job-other1/in/scene.blend` : a)) },
    { template: renderFrame.templateKey, argv: good.map((a, i) => (i === 3 ? '/home/owner/secret.blend' : a)) },
    { template: renderFrame.templateKey, argv: good.map((a, i) => (i === 5 ? '/tmp/evil.py' : a)) },
    { template: exportGlb.templateKey, argv: good },
    { template: 'orbit.isolation_probe@1', argv: good.map((a, i) => (i === 5 ? script('isolation_probe.py') : a)) },
    { template: 'blender.unknown@1', argv: good },
    { template: renderFrame.templateKey, argv: [...good.slice(0, 7), JSON.stringify({ outDir: '/tmp', inDir: DIRS.in })] },
    { template: renderFrame.templateKey, argv: [...good.slice(0, 7), JSON.stringify({ outDir: DIRS.out, inDir: `${CFG.jobsRoot}/job-other1/in` })] },
    { template: renderFrame.templateKey, argv: [...good.slice(0, 7), 'not json'] },
    { template: renderFrame.templateKey, argv: [...good.slice(0, 7), JSON.stringify({ pad: 'x'.repeat(20_000) })] },
    { template: renderFrame.templateKey, argv: argvFor(renderFrame, PARAMS, { scene: null }) },
    { template: renderFrame.templateKey, argv: [...good, '--extra'] },
  ];
  for (const request of bad) {
    assert.throws(() => checkLaunch(CFG, { jobId: JOB, ...request }), { code: 'policy_violation' }, JSON.stringify(request).slice(0, 160));
  }
  for (const jobId of ['../etc', 'job/../../x', 'a', '_selftest-x', 'job abc 123']) {
    assert.throws(() => checkLaunch(CFG, { jobId, template: renderFrame.templateKey, argv: good }), { code: 'policy_violation' }, jobId);
  }
  // The self-test-only template is reachable only through the self-test.
  assert.ok(checkLaunch(CFG, { jobId: '_selftest-abc', template: 'orbit.isolation_probe@1',
    argv: ['--factory-startup', '--disable-autoexec', '-b', `${CFG.jobsRoot}/_selftest-abc/in/scene.blend`, '--python', script('isolation_probe.py'), '--', '{}'] },
  { selftest: true }));
});

test('macOS boundary: sandbox-exec profile denies by default, denies all network, writes only work/out/tmp, reads only Blender, system and in/', () => {
  const profile = macSandboxProfile({ blenderApp: '/Applications/Blender.app', blenderExe: '/Applications/Blender.app/Contents/MacOS/Blender', dirs: DIRS });
  assert.match(profile, /^\(version 1\)\n\(deny default\)\n\(import "dyld-support\.sb"\)\n\(deny network\*\)/);
  assert.doesNotMatch(profile, /\(allow network/);
  const writeLine = profile.split('\n').find(line => line.startsWith('(allow file-read* file-write*'));
  assert.deepEqual([...writeLine.matchAll(/subpath "([^"]+)"/g)].map(m => m[1]).sort(), [DIRS.out, DIRS.tmp, DIRS.work].sort());
  const readLine = profile.split('\n').find(line => line.startsWith('(allow file-read* (subpath'));
  const reads = [...readLine.matchAll(/subpath "([^"]+)"/g)].map(m => m[1]);
  assert.ok(reads.includes(DIRS.in) && reads.includes('/Applications/Blender.app'));
  for (const forbidden of ['/Users', CFG.jobsRoot, '/Library/Application Support/OrbitCompute', '/private/tmp', DIRS.jobDir]) {
    assert.ok(!reads.includes(forbidden), `reads ${forbidden}`);
  }
  // Metadata (stat) only on the exact ancestors of what may be read or written.
  const meta = [...profile.split('\n').find(line => line.startsWith('(allow file-read-metadata')).matchAll(/literal "([^"]+)"/g)].map(m => m[1]);
  assert.ok(meta.includes('/') && meta.includes(CFG.jobsRoot) && !meta.some(p => p.startsWith('/Users/')));
  assert.equal((profile.match(/process-exec/g) || []).length, 1, 'only Blender may be executed');
  assert.throws(() => macSandboxProfile({ blenderApp: '/A"pp', blenderExe: '/x', dirs: DIRS }), { code: 'policy_violation' });
  const cmd = buildCommand({ ...CFG, platform: 'darwin', blenderExe: '/Applications/Blender.app/Contents/MacOS/Blender' }, { dirs: DIRS, argv: ['--x'] });
  assert.deepEqual(cmd.args.slice(0, 5), ['-n', '10', '/usr/bin/sandbox-exec', '-p', cmd.profile]);
  assert.equal(cmd.file, '/usr/bin/nice');
});

test('Linux boundary: bwrap with --unshare-net, binds limited to the job, a fresh /dev and /proc, a clean environment', () => {
  const env = sanitizedEnv(DIRS, { gpuIndex: 1 });
  const args = bwrapArgs({ blenderDir: '/opt/blender', blenderExe: '/opt/blender/blender', dirs: DIRS, gpuIndex: 1, env });
  for (const flag of ['--unshare-all', '--unshare-net', '--die-with-parent', '--new-session', '--clearenv']) assert.ok(args.includes(flag), flag);
  const pairs = flag => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
  assert.deepEqual(pairs('--bind').sort(), [DIRS.out, DIRS.tmp, DIRS.work].sort(), 'writable: work/, out/ and tmp/ only');
  const readOnly = pairs('--ro-bind');
  assert.ok(readOnly.includes(DIRS.in) && readOnly.includes('/opt/blender'));
  for (const p of [...readOnly, ...pairs('--ro-bind-try'), ...pairs('--bind')]) {
    assert.ok(!/^\/(home|root|var\/lib\/orbit-compute\/?$)/.test(p) && p !== CFG.jobsRoot && p !== DIRS.jobDir, `binds ${p}`);
  }
  assert.deepEqual(pairs('--dev-bind-try'), linuxGpuDevices(1), 'only the assigned GPU');
  assert.ok(!pairs('--dev-bind-try').includes('/dev/nvidia0'));
  assert.ok(args.includes('--proc') && args.includes('--dev'));
  const setenv = Object.fromEntries(args.flatMap((a, i) => (a === '--setenv' ? [[args[i + 1], args[i + 2]]] : [])));
  assert.equal(setenv.CUDA_VISIBLE_DEVICES, '1');
  assert.equal(setenv.TMPDIR, DIRS.tmp);
  assert.equal(setenv.HOME, DIRS.tmp);
  assert.ok(Object.keys(setenv).every(key => !/ORBIT|SIVANTS|TOKEN|KEY|SECRET|AWS|GOOGLE|AZURE/.test(key)), Object.keys(setenv).join(','));
  assert.deepEqual(args.slice(args.indexOf('--') + 1), ['/opt/blender/blender']);
  const cmd = buildCommand(CFG, { dirs: DIRS, argv: ['--factory-startup'], gpuIndex: 1 });
  assert.equal(cmd.file, '/usr/bin/nice');
  assert.deepEqual(cmd.args.slice(0, 3), ['-n', '10', '/usr/bin/bwrap']);
  assert.equal(cmd.args.at(-1), '--factory-startup');
  assert.deepEqual(cmd.env, {}, 'bwrap starts from an empty environment');
  assert.deepEqual(probeDeviceTypes('linux'), ['OPTIX', 'CUDA', 'HIP']);
  assert.deepEqual(probeDeviceTypes('darwin'), []);
  assert.equal(launcherPaths('linux').endpoint, '/run/orbit-compute-launcher.sock');
  assert.equal(launcherPaths('darwin').layer, 'sandbox-exec');
});

test('F1: the macOS/Linux proof needs every hostile-suite case passed against the installed launcher', () => {
  const record = { available: true, layer: 'bwrap', launcherVersion: '1.0.0', configDigest: 'c'.repeat(64), results: CAPS.results };
  for (const platform of ['darwin', 'linux']) {
    const rec = { ...record, layer: platform === 'darwin' ? 'sandbox-exec' : 'bwrap' };
    const launcher = { ...LAUNCHER_STATUS, layer: rec.layer };
    assert.equal(isolationProven({ platform, launcherAvailable: true, record: rec }).ok, false, 'no suite record');
    assert.equal(isolationProven({ platform, launcherAvailable: true, record: rec, suite: fullSuite(platform), launcher }).ok, true);
    const oneSkipped = fullSuite(platform, { skipped: 1, cases: { ...fullSuite(platform).cases, gpu_render: 'skipped' } });
    assert.equal(isolationProven({ platform, launcherAvailable: true, record: rec, suite: oneSkipped, launcher }).reason, 'suite_not_passed');
    const missing = fullSuite(platform);
    delete missing.cases['guard_osl:blender.turntable@1'];
    assert.equal(suiteProves(missing, { platform, launcher }).reason, 'suite_not_passed');
    assert.equal(isolationProven({ platform, launcherAvailable: true, record: rec, suite: fullSuite(platform, { failed: 1 }), launcher }).ok, false);
    assert.equal(isolationProven({ platform, launcherAvailable: true, record: rec, suite: fullSuite(platform), launcher: { ...launcher, version: '1.0.1' } }).reason,
      'suite_stale', 'a reinstalled launcher needs the suite again');
    assert.equal(isolationProven({ platform, launcherAvailable: true, record: rec, suite: fullSuite(platform === 'darwin' ? 'linux' : 'darwin'), launcher }).ok, false);
    assert.equal(isolationProven({ platform, launcherAvailable: false, record: rec, suite: fullSuite(platform), launcher }).ok, false);
  }
  // Windows keeps its #8621/#8623 proof.
  assert.equal(isolationProven({ platform: 'win32', launcherAvailable: true, record: CAPS }).ok, true);
  assert.equal(isolationProven({ platform: 'freebsd', launcherAvailable: true, record: CAPS, suite: fullSuite('freebsd') }).ok, false);
});

// ── the two-account world, with the owner's computer on a chosen platform ────

async function world(t, { platform = 'win32', suite = null, renderMs = 40, sharing = true, nodeLimits = {} } = {}) {
  const root = tempRoot('orbit-8624-');
  const sim = createSivantsSim({});
  sim.addAccount(OWNER, 'owner@example.com');
  sim.addAccount(GUEST, 'guest@example.com');
  const gpuL = fakeLauncher(join(root, 'gpu-launcher'), { renderMs });
  const caps = { ...CAPS, layer: platform === 'darwin' ? 'sandbox-exec' : platform === 'linux' ? 'bwrap' : CAPS.layer, launcherVersion: '1.0.0',
    configDigest: 'c'.repeat(64), templates: ['blender.bake@1', 'blender.contact_sheet@1', 'blender.export_glb@1', 'blender.export_model@1', 'blender.render_animation@1', 'blender.render_frame@1', 'blender.scene_check@1', 'blender.turntable@1'] };
  gpuL.status = async () => ({ available: true, installDir: join(root, 'gpu-launcher'), layer: caps.layer, templates: caps.templates, version: '1.0.0', configDigest: 'c'.repeat(64) });
  const answers = { owner: true };
  const gpu = createOrbitInstance(sim, { root: join(root, 'gpu'), accountId: OWNER, nodeId: OWNER_GPU, label: 'Studio PC', launcher: gpuL,
    present: async () => answers.owner, platform, capabilities: caps, readSuite: () => suite, nodeLimits });
  const guest = createOrbitInstance(sim, { root: join(root, 'guest'), accountId: GUEST, nodeId: GUEST_LAPTOP, label: 'Guest laptop' });
  const project = makeProject(root);
  t.after(async () => {
    for (const inst of [gpu, guest]) inst.runtime.stop();
    await sleep(20);
    for (const job of gpu.runtime.store.list({ role: 'node', limit: 1000 })) if (job.job_dir) unlockDir(join(job.job_dir, 'in'));
    try { execFileSync(isWin ? 'icacls' : 'chmod', isWin ? [root, '/grant', `${process.env.USERNAME}:(OI)(CI)F`, '/T', '/C', '/Q'] : ['-R', 'u+w', root], { stdio: 'ignore', windowsHide: true }); } catch { /* best effort */ }
    rmSync(root, { recursive: true, force: true });
  });
  for (const inst of [gpu, guest]) await inst.start();
  if (sharing) await gpu.runtime.sharing.requestOn();
  return { root, sim, gpu, guest, gpuL, answers, project };
}

async function share(w, terms = {}) {
  const pending = w.gpu.actions.invite({ email: 'guest@example.com', terms });
  await until(() => w.gpu.actions.getPending(pending.id)?.status === 'done', 5_000, 'invite confirmed');
  const accepted = await w.guest.actions.accept(w.gpu.actions.getPending(pending.id).result.inviteCode);
  return accepted.grant.grantId;
}

const submit = (w, who = w.guest, extra = {}) => who.runtime.requester.submit({ node: OWNER_GPU, template: 'blender.render_frame@1', params: PARAMS,
  scene: w.project.scene, waitMs: 10_000, ...extra });
const nodeJob = (w, jobId) => w.gpu.runtime.store.get(jobId, 'node');

test('F1: a macOS or Linux computer without a full suite pass is the owner\'s only; with one, it is shared', async (t) => {
  for (const platform of ['darwin', 'linux']) {
    await t.test(`${platform}, no suite record`, async (st) => {
      const w = await world(st, { platform });
      const status = w.gpu.runtime.sharing.status();
      assert.equal(status.on, false);
      assert.equal(status.isolation, false);
      assert.equal(status.reason, 'suite_not_run');
      w.gpu.sharingState.set(true); // even forced on
      w.gpu.runtime.advertise();
      assert.equal(w.sim.ads.get(OWNER_GPU).shareCompute, false);
      const grantId = await share(w, { templates: ['blender.render_frame@1', 'blender.export_glb@1', 'blender.turntable@1'] });
      await sleep(30);
      assert.ok(!w.guest.runtime.discovery.list().some(entry => entry.nodeId === OWNER_GPU), 'never in the grantee\'s compute:nodes');
      const ownView = w.gpu.runtime.listNodes().nodes.find(entry => entry.local);
      assert.deepEqual(ownView?.templates, (await w.gpuL.status()).templates, 'all installed templates still advertised to the owner');
      await assert.rejects(submit(w), { code: 'compute_not_shared' });
      const forged = await w.gpu.runtime.dispatch('job:submit', { jobId: `job-forged-${platform}`, requesterNodeId: GUEST_LAPTOP, sourceNodeId: GUEST_LAPTOP,
        grantId, grantRevision: 1, definition: {}, definitionDigest: 'a'.repeat(64), token: 'x' });
      assert.equal(forged.code, 'compute_not_shared');
      assert.equal(w.gpuL.launches.length, 0);
    });
    await t.test(`${platform}, a partial suite record`, async (st) => {
      const partial = fullSuite(platform, { skipped: 2, cases: { ...fullSuite(platform).cases, native_selftest: 'skipped', cancel_process_tree: 'fail' } });
      const w = await world(st, { platform, suite: partial });
      assert.equal(w.gpu.runtime.sharing.status().on, false);
      await share(w);
      await sleep(30);
      assert.ok(!w.guest.runtime.discovery.list().some(entry => entry.nodeId === OWNER_GPU));
    });
    await t.test(`${platform}, every suite case passed`, async (st) => {
      const w = await world(st, { platform, suite: fullSuite(platform) });
      assert.equal(w.gpu.runtime.sharing.status().on, true);
      await share(w);
      await until(() => w.guest.runtime.discovery.list().some(entry => entry.nodeId === OWNER_GPU && entry.relation === 'granted'), 5_000, 'listed');
      const { jobId } = await submit(w);
      await until(() => nodeJob(w, jobId)?.status === 'completed', 20_000, 'completed');
    });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. export_glb@1 and turntable@1
// ═════════════════════════════════════════════════════════════════════════════

test('templates: export_glb and turntable follow the spec table (params, limits, runtime) and the render_frame module shape', () => {
  assert.deepEqual(Object.keys(COMPUTE_TEMPLATES).sort(), ['blender.bake', 'blender.contact_sheet', 'blender.export_glb', 'blender.export_model', 'blender.render_animation', 'blender.render_frame', 'blender.scene_check', 'blender.turntable', 'browser.test', 'node.project', 'unreal.render_frame']);
  assert.equal(exportGlb.maxRuntimeSec, 600);
  assert.equal(turntable.maxRuntimeSec, 3600);
  for (const template of [exportGlb, turntable]) {
    for (const key of ['id', 'version', 'tool', 'paramsSchema', 'inputsSchema', 'maxRuntimeSec', 'run']) assert.ok(template.default[key] !== undefined, key);
  }
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'src', 'jobs', 'templates', 'blender', 'templates.json'), 'utf8'));
  for (const template of [exportGlb, turntable]) {
    const entry = manifest.find(item => item.id === template.templateKey);
    assert.equal(entry.script, template.scriptFile);
    assert.equal(entry.maxRuntimeSec, template.maxRuntimeSec);
    assert.ok(entry.files.includes('scene_guard.py') && entry.files.includes('template_common.py') && !entry.selftestOnly);
    for (const file of entry.files) assert.ok(existsSync(join(repoRoot, 'src', 'jobs', 'templates', 'blender', file)), file);
  }
  assert.deepEqual(exportGlb.validateParams({}), { apply_modifiers: true, draco: false, texture_max: 4096 });
  assert.deepEqual(exportGlb.validateParams({ objects: ['b', 'Cube'], draco: true, texture_max: 1024 }).objects, ['Cube', 'b']);
  for (const bad of [{ texture_max: 4097 }, { texture_max: 8 }, { objects: [] }, { objects: ['a/b'] }, { objects: ['x', 'x'] }, { draco: 'yes' },
    { script: 'x' }, { objects: Array.from({ length: 65 }, (_, i) => `o${i}`) }]) {
    assert.throws(() => exportGlb.validateParams(bad), { code: 'invalid_params' }, JSON.stringify(bad));
  }
  const tt = { object: 'Cube', frames: 360, resolution: [1920, 1080], engine: 'CYCLES', samples: 512, format: 'MP4' };
  assert.equal(turntable.validateParams(tt).device, 'CPU');
  for (const bad of [{ frames: 361 }, { frames: 1 }, { samples: 513 }, { resolution: [1921, 1080] }, { resolution: [1920, 1081] },
    { format: 'GIF' }, { engine: 'WORKBENCH' }, { resolution: [1001, 720] }, { object: '../x' }, { extra: 1 }]) {
    assert.throws(() => turntable.validateParams({ ...tt, ...bad }), { code: 'invalid_params' }, JSON.stringify(bad));
  }
  assert.ok(turntable.validateParams({ ...tt, format: 'PNG_ZIP', resolution: [1001, 721] }), 'odd sizes are fine for PNG frames');
  assert.deepEqual(turntable.expectedOutputs({ format: 'PNG_ZIP', frames: 3 }).names, ['frame_0001.png', 'frame_0002.png', 'frame_0003.png']);
  assert.deepEqual(turntable.bundleOutputs({ format: 'PNG_ZIP' }), { name: 'turntable.zip', requireAll: true });
  assert.equal(turntable.bundleOutputs({ format: 'MP4' }), null);
  assert.deepEqual(exportGlb.expectedOutputs().names, ['model.glb']);
  // Offered only when the installed launcher pinned them (a pre-#8624 launcher has render_frame only).
  assert.deepEqual(buildComputeAdvertisement(CAPS).compute.templates, ['blender.render_frame@1']);
  assert.deepEqual(buildComputeAdvertisement({ ...CAPS, templates: ['blender.turntable@1', 'blender.scene_check@1', 'blender.render_frame@1', 'orbit.isolation_probe@1'] }).compute.templates,
    ['blender.render_frame@1', 'blender.scene_check@1', 'blender.turntable@1']);
  const dirs = { jobDir: join('J'), in: join('J', 'in'), out: join('J', 'out') };
  const argv = turntable.buildArgv(tt, { dirs, scriptPath: 'S' });
  assert.deepEqual(argv.slice(0, 7), ['--factory-startup', '--disable-autoexec', '-b', join(dirs.in, 'scene.blend'), '--python', 'S', '--']);
  assert.deepEqual(JSON.parse(argv[7]), { ...turntable.validateParams(tt), outDir: dirs.out, inDir: dirs.in });
  // A canonical definition and stable digest, like render_frame's.
  const inputs = [{ name: 'scene.blend', bytes: 10, sha512: 'a'.repeat(128) }];
  const one = normalizeDefinition({ template: 'blender.export_glb', templateVersion: 1, params: { objects: ['B', 'A'] }, inputs });
  const two = normalizeDefinition({ template: 'blender.export_glb', templateVersion: 1, params: { objects: ['A', 'B'], apply_modifiers: true }, inputs });
  assert.equal(definitionDigest(one), definitionDigest(two));
  // The approval dialog keeps "Allow this render?" and says what an export does.
  const summary = computeApprovalSummary({ job: { job_id: 'job-1', definition_digest: 'd'.repeat(64), requester_node_id: 'x', definition: one },
    template: exportGlb, requesterLabel: 'Sam' });
  const dialog = computeApprovalDialogOptions(summary);
  assert.equal(dialog.message, 'Allow this render?');
  assert.match(dialog.detail, /^Sam · Export 2 objects as a 3D model · upload 10 bytes · runs at most 10 min/);
});

/** Run a job through runIsolatedJob with a launcher that writes `files` into out/ (no Blender). */
function scriptedLauncher(root, files, { result = { ok: true } } = {}) {
  const jobDir = join(root, 'job');
  return {
    status: async () => ({ available: true, installDir: root }),
    prepare: async () => {
      for (const sub of ['in', 'work', 'out', 'tmp', 'logs']) mkdirSync(join(jobDir, sub), { recursive: true });
      return { jobDir, in: join(jobDir, 'in'), work: join(jobDir, 'work'), out: join(jobDir, 'out'), tmp: join(jobDir, 'tmp') };
    },
    launch: async () => {
      for (const [name, value] of Object.entries(files)) {
        if (value && value.symlinkTo) symlinkSync(value.symlinkTo, join(jobDir, 'out', name));
        else writeFileSync(join(jobDir, 'out', name), value);
      }
      writeFileSync(join(jobDir, 'logs', 'stdout.log'), `ORBIT_RESULT ${JSON.stringify(result)}\n`);
      return { state: 'running' };
    },
    wait: async () => ({ state: 'exited', closed: true, exitCode: 0,
      out: Object.entries(files).map(([name, value]) => ({ name, kind: value && value.symlinkTo ? 'link' : 'file',
        bytes: value && value.symlinkTo ? 0 : Buffer.byteLength(value), removed: Boolean(value && value.symlinkTo) })) }),
    cancel: async () => ({ state: 'cancelled', closed: true }),
    remove: async () => ({ removed: true }),
  };
}

function readStoredZip(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'zip end record');
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50);
    const crc = buffer.readUInt32LE(offset + 16);
    const size = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const local = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const localNameLength = buffer.readUInt16LE(local + 26);
    const data = buffer.subarray(local + 30 + localNameLength, local + 30 + localNameLength + size);
    assert.equal(crc32(data), crc, `${name} checksum`);
    entries.push({ name, data });
    offset += 46 + nameLength;
  }
  return entries;
}

test('F2: turntable PNG_ZIP — Orbit zips exactly the accepted frames into the frozen manifest; extras and links are never packaged', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-8624-pkg-'));
  t.after(async () => { for (const d of readdirSync(root)) await unfreezeArtifactsDir(join(root, d)).catch(() => {}); rmSync(root, { recursive: true, force: true }); });
  const params = { object: 'Cube', frames: 3, resolution: [64, 64], engine: 'CYCLES', samples: 2, format: 'PNG_ZIP' };
  const scenePath = join(root, 'scene.blend');
  writeFileSync(scenePath, 'BLENDER');
  const frames = { 'frame_0001.png': 'one', 'frame_0002.png': 'two', 'frame_0003.png': 'three' };
  const secret = join(root, 'owner-secret.txt');
  writeFileSync(secret, 'OWNER');
  const extras = { 'evil.png': 'x', 'turntable.zip': 'worker-made zip', ...(isWin ? {} : { 'frame_link.png': { symlinkTo: secret } }) };
  const out = await runIsolatedJob({ launcher: scriptedLauncher(join(root, 'a'), { ...frames, ...extras }), template: turntable, jobId: 'job-zip001', scenePath,
    params, artifactsDir: join(root, 'artifacts-a') });
  assert.deepEqual(out.manifest.map(entry => entry.name), ['turntable.zip']);
  assert.equal(out.manifest[0].contains, 3);
  assert.deepEqual(readdirSync(join(root, 'artifacts-a')), ['turntable.zip'], 'only the bundle is frozen');
  assert.ok(!existsSync(join(root, 'artifacts-a.staging')), 'staging copy removed');
  const zip = readFileSync(join(root, 'artifacts-a', 'turntable.zip'));
  assert.equal(statSync(join(root, 'artifacts-a', 'turntable.zip')).size, out.manifest[0].bytes);
  const entries = readStoredZip(zip);
  assert.deepEqual(entries.map(entry => entry.name), Object.keys(frames));
  assert.deepEqual(entries.map(entry => entry.data.toString()), Object.values(frames));
  assert.ok(out.rejected.some(entry => entry.name === 'evil.png') && out.rejected.some(entry => entry.name === 'turntable.zip'));
  // A missing frame: nothing is served.
  await assert.rejects(runIsolatedJob({ launcher: scriptedLauncher(join(root, 'b'), { 'frame_0001.png': 'one', 'frame_0003.png': 'three' }), template: turntable,
    jobId: 'job-zip002', scenePath, params, artifactsDir: join(root, 'artifacts-b') }), { code: 'incomplete_output' });
  assert.ok(!existsSync(join(root, 'artifacts-b')));
  // export_glb: only model.glb.
  const glb = await runIsolatedJob({ launcher: scriptedLauncher(join(root, 'c'), { 'model.glb': 'glTF', 'model.bin': 'x', 'render.png': 'y' }), template: exportGlb,
    jobId: 'job-glb001', scenePath, params: {}, artifactsDir: join(root, 'artifacts-c') });
  assert.deepEqual(glb.manifest.map(entry => [entry.name, entry.mime]), [['model.glb', 'model/gltf-binary']]);
  // turntable MP4: only turntable.mp4.
  const mp4 = await runIsolatedJob({ launcher: scriptedLauncher(join(root, 'd'), { 'turntable.mp4': 'ftyp', 'frame_0001.png': 'x' }), template: turntable,
    jobId: 'job-mp4001', scenePath, params: { ...params, format: 'MP4' }, artifactsDir: join(root, 'artifacts-d') });
  assert.deepEqual(mp4.manifest.map(entry => entry.name), ['turntable.mp4']);
});

// ── real Blender (owner's install), legitimate and hostile scenes ────────────

const blender = process.env.ORBIT_COMPUTE_BLENDER || findBlender();
const blenderSkip = blender ? false : 'Blender not installed here; set ORBIT_COMPUTE_BLENDER';
let fixtureRoot = null;
function fixtures() {
  if (fixtureRoot) return fixtureRoot;
  fixtureRoot = mkdtempSync(join(tmpdir(), 'orbit-8624-fx-'));
  const out = execFileSync(blender, ['--factory-startup', '--disable-autoexec', '-b', '--python', join(repoRoot, 'tests', 'compute-isolation', 'make_hostile_scenes.py'), '--',
    fixtureRoot, join(repoRoot, 'tests', 'compute-isolation', 'payload.py'), join(fixtureRoot, 'fileoutput-target')], { encoding: 'utf8', timeout: 180_000 });
  assert.match(out, /ORBIT_FIXTURES /);
  return fixtureRoot;
}
test.after(() => { if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true }); });

/**
 * Runs a bundled template script with the owner's Blender on one of the
 * generated scenes (legitimate or a refused hostile one — the hostile ones are
 * refused before anything in them runs), then packages out/ the way Orbit does.
 */
async function blenderRun(template, scene, params) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-8624-run-'));
  const dirs = { in: join(root, 'in'), out: join(root, 'out') };
  mkdirSync(dirs.in); mkdirSync(dirs.out);
  writeFileSync(join(dirs.in, 'scene.blend'), readFileSync(join(fixtures(), `${scene}.blend`)));
  const valid = template.validateParams(params);
  // Run copies of the bundled scripts so Blender's Python never writes bytecode into the template folder.
  const scripts = join(root, 'templates');
  mkdirSync(scripts);
  const bundled = join(repoRoot, 'src', 'jobs', 'templates', 'blender');
  for (const name of readdirSync(bundled).filter(name => name.endsWith('.py'))) writeFileSync(join(scripts, name), readFileSync(join(bundled, name)));
  const argv = template.buildArgv(valid, { dirs, scriptPath: join(scripts, template.scriptFile) });
  const run = spawnSync(blender, argv, { encoding: 'utf8', timeout: 300_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  const result = template.parseResult(run.stdout);
  let packaged = null;
  if (result?.ok) {
    const expected = template.expectedOutputs(valid);
    const bundle = template.bundleOutputs?.(valid);
    packaged = await packageOutputs({ outDir: dirs.out, artifactsDir: join(root, 'artifacts'), expected, freeze: false });
    if (bundle) assert.equal(packaged.manifest.length, expected.names.length, 'every frame accepted');
  }
  return { root, result, packaged, outNames: readdirSync(dirs.out).sort() };
}

test('F2 (Blender): a legitimate scene exports one .glb and renders a turntable (MP4 and PNG frames)', { skip: blenderSkip, timeout: 900_000 }, async (t) => {
  const glb = await blenderRun(exportGlb, 'clean', { draco: true, texture_max: 512 });
  t.after(() => rmSync(glb.root, { recursive: true, force: true }));
  assert.equal(glb.result?.ok, true, JSON.stringify(glb.result));
  assert.deepEqual(glb.outNames, ['model.glb']);
  assert.equal(readFileSync(join(glb.root, 'artifacts', 'model.glb')).subarray(0, 4).toString('latin1'), 'glTF');
  const mp4 = await blenderRun(turntable, 'clean', { object: 'Cube', frames: 6, resolution: [128, 72], engine: 'EEVEE', samples: 4, format: 'MP4' });
  t.after(() => rmSync(mp4.root, { recursive: true, force: true }));
  assert.equal(mp4.result?.ok, true, JSON.stringify(mp4.result));
  assert.deepEqual(mp4.outNames, ['turntable.mp4']);
  assert.equal(readFileSync(join(mp4.root, 'artifacts', 'turntable.mp4')).subarray(4, 8).toString('latin1'), 'ftyp');
  const frames = await blenderRun(turntable, 'clean', { object: 'Cube', frames: 3, resolution: [64, 64], engine: 'CYCLES', samples: 2, format: 'PNG_ZIP' });
  t.after(() => rmSync(frames.root, { recursive: true, force: true }));
  assert.equal(frames.result?.ok, true, JSON.stringify(frames.result));
  assert.deepEqual(frames.outNames, ['frame_0001.png', 'frame_0002.png', 'frame_0003.png']);
});

test('F2 (Blender): export_glb and turntable refuse Freestyle, scripted drivers, OSL and registered text blocks, and reroute File Output nodes',
  { skip: blenderSkip, timeout: 900_000 }, async (t) => {
    const tt = { object: 'Cube', frames: 2, resolution: [32, 32], engine: 'CYCLES', samples: 1, format: 'PNG_ZIP' };
    for (const [template, params] of [[exportGlb, {}], [turntable, tt]]) {
      for (const [scene, feature] of [['freestyle', 'freestyle'], ['driver', 'scripted driver'], ['osl', 'OSL script node'], ['textblock', 'registered text block']]) {
        const run = await blenderRun(template, scene, params);
        t.after(() => rmSync(run.root, { recursive: true, force: true }));
        assert.equal(run.result?.code, 'unsupported_scene_feature', `${template.templateKey} ${scene}: ${JSON.stringify(run.result)}`);
        assert.ok(run.result.details.some(detail => detail.startsWith(feature)), JSON.stringify(run.result.details));
        assert.deepEqual(run.outNames, [], 'nothing was written');
        assert.equal(run.packaged, null, 'nothing was packaged');
      }
      const rerouted = await blenderRun(template, 'fileoutput', params);
      t.after(() => rmSync(rerouted.root, { recursive: true, force: true }));
      assert.equal(rerouted.result?.ok, true, JSON.stringify(rerouted.result));
      assert.ok(rerouted.result.fileOutputsRerouted.length >= 1);
      assert.equal(existsSync(join(fixtures(), 'fileoutput-target')), false, 'the File Output node wrote nothing at its original path');
      const names = rerouted.packaged.manifest.map(entry => entry.name);
      assert.deepEqual(names, template === exportGlb ? ['model.glb'] : ['frame_0001.png', 'frame_0002.png']);
    }
  });

test('bake requests need a matching suite before a guest can submit and fetch either bake kind', async t => {
  const unproven = await world(t);
  assert.ok(!unproven.sim.ads.get(OWNER_GPU).templates.includes('blender.bake@1'));
  await share(unproven, { templates: ['blender.bake@1'] });
  const refused = await submit(unproven, unproven.guest, { template: 'blender.bake@1', params: { kind: 'texture', objects: ['Cube'] } });
  await until(() => unproven.guest.runtime.requester.getJob(refused.jobId)?.status === 'failed', 5000, 'node refusal delivered');
  assert.equal(unproven.guest.runtime.requester.getJob(refused.jobId).error_code, 'isolation_unavailable');
  assert.equal(unproven.gpuL.launches.length, 0);
  const w = await world(t, { suite: fullSuite('win32', { layer: CAPS.layer }) });
  await share(w, { templates: ['blender.bake@1'] });
  for (const [params, names] of [
    [{ kind: 'cache', frame_start: 1, frame_end: 2 }, ['cache.zip', 'manifest.json']],
    [{ kind: 'texture', objects: ['Cube'] }, ['bake-0.png']],
  ]) {
    const { jobId } = await submit(w, w.guest, { template: 'blender.bake@1', params });
    await until(() => w.guest.runtime.requester.getJob(jobId)?.status === 'completed', 15000, 'guest sees job complete');
    const result = await w.guest.runtime.requester.fetch(jobId);
    assert.deepEqual(result.files.map(file => file.name), names);
  }
});

test('F2: a job for each new template runs end to end through a share (frozen manifest only) and the requester fetches it', async (t) => {
  const w = await world(t);
  await share(w, { templates: ['blender.export_glb@1', 'blender.render_frame@1', 'blender.turntable@1'] });
  const cases = [
    ['blender.export_glb@1', {}, ['model.glb']],
    ['blender.turntable@1', { object: 'Cube', frames: 3, resolution: [64, 64], engine: 'CYCLES', samples: 2, format: 'PNG_ZIP' }, ['turntable.zip']],
    ['blender.turntable@1', { object: 'Cube', frames: 4, resolution: [64, 64], engine: 'EEVEE', samples: 2, format: 'MP4' }, ['turntable.mp4']],
  ];
  for (const [template, params, names] of cases) {
    const { jobId } = await submit(w, w.guest, { template, params });
    await until(() => ['completed', 'failed'].includes(nodeJob(w, jobId)?.status), 20_000, `${template} finished`);
    assert.equal(nodeJob(w, jobId).status, 'completed', nodeJob(w, jobId).error_message);
    assert.deepEqual(nodeJob(w, jobId).artifact_manifest.map(entry => entry.name), names);
    const launch = w.gpuL.launches.find(entry => entry.jobId === jobId);
    assert.equal(launch.template, template);
    assert.ok(launch.maxRuntimeSec <= COMPUTE_TEMPLATES[template.split('@')[0]].maxRuntimeSec);
    await until(() => w.guest.runtime.requester.getJob(jobId)?.status === 'completed', 5_000, 'requester sees it');
    const fetched = await w.guest.runtime.requester.fetch(jobId);
    assert.deepEqual(fetched.files.map(file => file.name), names);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. Pause while I'm using this PC
// ═════════════════════════════════════════════════════════════════════════════

test('F3: no job starts while "Pause while I\'m using this PC" is on — someone else\'s or the owner\'s own', async (t) => {
  const w = await world(t);
  await share(w);
  assert.equal(w.gpu.runtime.pause.set(true).on, true);
  const startRequests = () => w.sim.log.filter(entry => entry.type === 'job:start:grant').length;
  const { jobId } = await submit(w);
  await until(() => nodeJob(w, jobId)?.status === 'queued', 10_000, 'queued');
  const own = await w.gpu.runtime.requester.submit({ node: OWNER_GPU, template: 'blender.render_frame@1', params: PARAMS, scene: w.project.scene, waitMs: 10_000 });
  await until(() => nodeJob(w, own.jobId)?.status === 'queued', 10_000, 'own queued');
  await w.gpu.runtime.node.tick();
  await sleep(150);
  assert.equal(w.gpuL.launches.length, 0, 'nothing launched while paused');
  assert.equal(startRequests(), 0, 'no start was even asked for');
  assert.equal(nodeJob(w, jobId).status, 'queued');
  assert.equal(w.sim.ads.get(OWNER_GPU).busy, true, 'others see the computer as busy while paused');
  // A start grant that was already on its way when the owner paused is not used.
  w.sim.behaviour.holdStart = true;
  w.gpu.runtime.pause.set(false);
  await until(() => w.sim.held.length > 0, 5_000, 'start requested');
  w.gpu.runtime.pause.set(true);
  for (const held of w.sim.held.splice(0)) w.sim.answerStart(held.job, held.requestId);
  await sleep(150);
  assert.equal(w.gpuL.launches.length, 0, 'a late start grant did not start anything');
  assert.ok([nodeJob(w, jobId).status, nodeJob(w, own.jobId).status].every(state => state === 'queued'));
  // The grant answered a request the pause cancelled, so the relay's row is reset by the next fresh request.
  for (const job of w.sim.jobs.values()) if (job.status === 'starting') job.status = 'queued';
  // Turning pause off lets them start, the owner's first.
  w.sim.behaviour.holdStart = false;
  w.gpu.runtime.pause.set(false);
  await until(() => nodeJob(w, own.jobId)?.status === 'completed' && nodeJob(w, jobId)?.status === 'completed', 20_000, 'both completed');
  assert.deepEqual(w.gpuL.launches.map(entry => entry.jobId), [own.jobId, jobId]);
});

test('F3: a job caught between its start grant and its launch is stopped before Blender runs', async (t) => {
  const w = await world(t);
  await share(w);
  const realStatus = w.gpuL.status;
  // Pause lands while the node is on its way from the grant to the launcher.
  w.gpuL.status = async () => { w.gpu.runtime.pause.set(true); return realStatus(); };
  const { jobId } = await submit(w);
  await until(() => ['failed', 'completed'].includes(nodeJob(w, jobId)?.status), 20_000, 'ended');
  assert.equal(nodeJob(w, jobId).status, 'failed');
  assert.equal(nodeJob(w, jobId).error_code, 'owner_paused');
  assert.equal(w.gpuL.launches.length, 0, 'Blender never started');
});

test('F3: pause survives a restart (the choice is saved with the sharing choice)', async () => {
  const { createSharingState } = await import('../src/compute/sharing.js');
  const dir = mkdtempSync(join(tmpdir(), 'orbit-8624-pause-'));
  try {
    const path = join(dir, 'sharing.json');
    const first = createSharingState({ path });
    first.set(true);
    first.setPaused(true);
    const again = createSharingState({ path });
    assert.equal(again.paused(), true);
    assert.equal(again.wanted(), true);
    again.setPaused(false);
    assert.equal(createSharingState({ path }).paused(), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. The owner's Shared compute panel
// ═════════════════════════════════════════════════════════════════════════════

test('F4: the panel\'s use figures equal the server\'s compute_jobs rows and reservations', async (t) => {
  const w = await world(t, { renderMs: 40 });
  const grantId = await share(w, { maxActiveJobs: 3, gpuSecondsPerDay: 7200 });
  const first = await submit(w);
  await until(() => nodeJob(w, first.jobId)?.status === 'completed', 20_000, 'first completed');
  await until(() => w.sim.jobs.get(first.jobId)?.status === 'completed', 5_000, 'server completed');
  w.gpu.runtime.pause.set(true);
  const second = await submit(w);
  await until(() => nodeJob(w, second.jobId)?.status === 'queued', 10_000, 'second queued');
  const panel = await w.gpu.runtime.ownerPanel();

  // Independent of src/compute/owner-panel.js: straight from the simulated server's rows.
  const rows = [...w.sim.jobs.values()].filter(job => job.grantId === grantId);
  const terminal = new Set(['completed', 'cancelled', 'failed', 'denied', 'expired']);
  const expectedActive = rows.filter(job => !terminal.has(job.status)).length;
  const expectedSeconds = Math.round(rows.reduce((sum, job) => sum + (job.reservation.status === 'held' ? job.reservation.gpuSeconds : (job.gpuSeconds || 0)), 0));
  const usage = panel.usage.find(item => item.grantId === grantId);
  assert.ok(usage, JSON.stringify(panel));
  assert.equal(usage.activeJobs, expectedActive);
  assert.equal(usage.activeJobs, 1);
  assert.equal(usage.gpuSecondsToday, expectedSeconds);
  assert.ok(usage.gpuSecondsToday >= 1800, 'the queued job counts its reservation (30 min for render_frame)');
  assert.equal(usage.maxActiveJobs, 3);
  assert.equal(usage.gpuSecondsPerDay, 7200);
  assert.equal(usage.name, 'guest@example.com');
  assert.deepEqual(panel.history.map(job => job.jobId).sort(), [first.jobId, second.jobId].sort());
  assert.equal(panel.history.find(job => job.jobId === first.jobId).state, 'completed');
  // Jobs here, from this computer's own records.
  assert.deepEqual(panel.jobsHere.map(job => [job.jobId, job.state, job.mine]), [[second.jobId, 'queued', false]]);
  assert.equal(panel.jobsHere[0].requester, 'guest@example.com');
  assert.equal(panel.storage.maxBytes, 50 * 1024 ** 3);
  assert.equal(panel.storage.usedBytes, w.gpu.runtime.node.storageInUse());
  assert.ok(panel.storage.usedBytes > 0);
  assert.equal(panel.paused.on, true);
  // When the server reports a share's use itself, that figure is shown as is.
  assert.equal(shareUsage({ grantId, terms: {}, usage: { activeJobs: 2, gpuSecondsToday: 99 } }, []).gpuSecondsToday, 99);
  // Both spellings of a compute_jobs row read the same.
  const camel = normalizeServerJob({ jobId: 'j', grantId: 'g', status: 'running', reservedGpuSeconds: 600, template: 'blender.export_glb@1' });
  const snake = normalizeServerJob({ job_id: 'j', grant_id: 'g', status: 'running', reserved_gpu_seconds: 600, template_id: 'blender.export_glb', template_version: 1 });
  assert.deepEqual(camel, snake);
  assert.equal(countedGpuSeconds({ status: 'running', reservedGpuSeconds: null, template: 'blender.turntable@1' }), 3600);
  assert.equal(countedGpuSeconds({ status: 'completed', gpuSeconds: 12.4, reservedGpuSeconds: 3600 }), 12.4);
});

// ═════════════════════════════════════════════════════════════════════════════
// 5. Wording, the Settings page and its routes
// ═════════════════════════════════════════════════════════════════════════════

function visibleText(html) {
  const attrs = [...html.matchAll(/(?:aria-label|placeholder|title)="([^"]*)"/g)].map(m => m[1]);
  const text = html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ');
  return [text, ...attrs].join(' ').replace(/&#39;/g, '\'').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
}

function loadSettingsPage() {
  const settings = readFileSync(join(repoRoot, 'src', 'modules', 'settings.js'), 'utf8');
  const pick = (name) => {
    const start = settings.indexOf(`function ${name}(`);
    let depth = 0;
    for (let i = settings.indexOf('{', settings.indexOf(')', start)); i < settings.length; i += 1) {
      if (settings[i] === '{') depth += 1;
      else if (settings[i] === '}') { depth -= 1; if (depth === 0) return settings.slice(start, i + 1); }
    }
    throw new Error(name);
  };
  const helpers = ['_settingsEsc', '_st2Icon', '_st2PageHeader', '_st2SectionLabel', '_st2RowGroup', '_st2Row', '_st2Banner', '_st2Disclose', '_msButton', '_msToggle', '_msFieldLabel']
    .map(pick).join('\n');
  const page = readFileSync(join(repoRoot, 'src', 'modules', 'shared-compute-settings.js'), 'utf8');
  const context = { window: {}, document: { getElementById: () => null }, fetch: async () => ({ ok: false, json: async () => ({}) }), JSON, Math, Number, String,
    Object, Array, Date, setTimeout, clearTimeout, encodeURIComponent };
  vm.runInNewContext(`${helpers}\n${page}\nthis.__render = sharedComputeSettingsBodyHtml; this.__copy = SHARED_COMPUTE_COPY;
    this.__labels = SHARED_COMPUTE_TEMPLATE_LABELS; this.__params = sharedComputeParamsFrom;`, context);
  return { render: state => context.__render(state), copy: context.__copy, labels: context.__labels, params: context.__params };
}

test('F5: owner panel and requester screens use the spec wording and never "grant", "node" or "lease"', () => {
  const page = loadSettingsPage();
  assert.deepEqual({ ...page.labels }, { ...TEMPLATE_LABELS });
  for (const key of ['pauseWhileUsing', 'pauseOnDetail', 'pauseOffDetail', 'sendJobButton', 'downloadButton']) assert.equal(page.copy[key], WORDING[key], key);
  assert.equal(WORDING.pauseWhileUsing, 'Pause while I\'m using this PC');
  const owner = {
    paused: { on: true }, storage: { usedBytes: 3 * 1024 ** 3, maxBytes: 50 * 1024 ** 3 },
    jobsHere: [{ jobId: 'j1', template: 'blender.turntable@1', state: 'running', gpuIndex: 0, requester: 'sam@example.com', mine: false },
      { jobId: 'j2', template: 'blender.export_glb@1', state: 'queued', ahead: 1, gpuIndex: null, requester: 'You (this computer)', mine: true }],
    usage: [{ grantId: 'g', name: 'sam@example.com', activeJobs: 1, maxActiveJobs: 3, gpuSecondsToday: 5400, gpuSecondsPerDay: 14400 }],
    history: [{ jobId: 'j0', template: 'blender.render_frame@1', state: 'completed', requester: 'sam@example.com', gpuSeconds: 300, submittedAt: Date.now(), shared: true }],
  };
  const computers = { nodes: [
    { nodeId: 'friend-pc', label: 'Friend PC', relation: 'granted', online: true, busy: false, templates: ['blender.render_frame@1', 'blender.scene_check@1', 'blender.turntable@1'],
      devices: [{ gpuIndex: 0, deviceType: 'OPTIX', engine: 'CYCLES' }] },
  ] };
  const jobs = [
    { jobId: 'r1', node: 'friend-pc', state: 'queued', template: 'blender.render_frame@1', message: queuedSentence(2) },
    { jobId: 'r2', node: 'friend-pc', state: 'failed', template: 'blender.turntable@1',
      message: requesterStateSentence({ status: 'failed', error_code: 'unsupported_scene_feature', error_message: 'job ended exited: unsupported_scene_feature (freestyle (scene \'Scene\'))' }) },
    { jobId: 'r3', node: 'friend-pc', state: 'completed', template: 'blender.turntable@1', fetched: [{ index: 0, name: 'turntable.zip', bytes: 10 }] },
    { jobId: 'r4', node: 'friend-pc', state: 'completed', template: 'blender.export_glb@1' },
    { jobId: 'r5', node: 'friend-pc', state: 'awaiting_approval', template: 'blender.render_frame@1', message: WORDING.waitingForApproval },
  ];
  const base = { loading: false, busy: '', notice: '', inviteEmail: '', invitePreset: 'render', inviteHours: 4, inviteStanding: false, inviteCode: '',
    sendComputer: '', sendTemplate: '', sendScene: '', sendValues: {} };
  const states = [
    { ...base, owner, data: { sharing: { wanted: true, isolation: true }, shares: { owner: [], invites: [], grantee: [] }, computers, pending: [], jobs } },
    { ...base, owner: { ...owner, paused: { on: false }, usageError: { code: 'not_signed_in' }, usage: [], history: [] },
      data: { sharing: { wanted: false, isolation: false, nodeJobs: true }, shares: { owner: [], invites: [], grantee: [] }, computers: { nodes: [] }, pending: [], jobs: [] } },
    { ...base, sendTemplate: 'blender.turntable@1', sendScene: '/home/sam/shot.blend', owner: null,
      data: { sharing: { wanted: false, isolation: true }, shares: { owner: [], invites: [], grantee: [] }, computers, pending: [], jobs: [] } },
  ];
  const texts = states.map(state => visibleText(page.render(state)));
  for (const text of texts.map(withoutNodeJs)) {
    assert.doesNotMatch(text, FORBIDDEN, text.match(new RegExp(`.{0,40}(${FORBIDDEN.source}).{0,40}`, 'i'))?.[0]);
  }
  const all = texts.join(' | ');
  for (const sentence of ['In line. 2 jobs ahead of yours.', 'This scene uses Freestyle which shared computers can\'t run. Turn it off and try again.',
    WORDING.noSharedComputers, WORDING.waitingForApproval, WORDING.pauseWhileUsing, WORDING.pauseOnDetail, WORDING.pauseOffDetail,
    'Download results', 'turntable.zip', 'Send job', 'Storage for shared jobs', '3.0 GB of 50.0 GB used', 'Use today',
    '1 of 3 jobs at once · 1.5 hours of 4 hours today', 'Render a turntable · sam@example.com', 'Running · GPU 0', 'Waiting for its turn · 1 ahead',
    'Recent jobs here', 'Object to turn']) {
    assert.ok(all.includes(sentence), `missing: ${sentence}`);
  }
  assert.ok(texts[1].includes(WORDING.noSharedComputers), 'empty state');
  assert.doesNotMatch(texts[1], /Send a Blender job/, 'no send form without a computer to use');
  // The form builds exactly the template's params.
  const sheet = page.params('blender.contact_sheet@1', { source: 'frames', tiles: '4, 2', width: '32', height: '24', samples: '8' });
  assert.deepEqual(JSON.parse(JSON.stringify(sheet)), { source: 'frames', frames: [4, 2], resolution: [32, 24], samples: 8, device: 'CPU' });
  assert.deepEqual({ ...page.params('blender.scene_check@1', { detail: 'full' }) }, { detail: 'full' });
  assert.deepEqual(JSON.parse(JSON.stringify(page.params('blender.export_model@1', {
    format: 'usd', objects: 'Cube, Lamp', apply_modifiers: 'no', texture_max: '512' }))),
    { format: 'usd', objects: ['Cube', 'Lamp'], apply_modifiers: false, texture_max: 512 });
  assert.deepEqual(JSON.parse(JSON.stringify(page.params('blender.render_animation@1', {
    frame_start: '2', frame_end: '6', frame_step: '2', width: '128', height: '72', samples: '8' }, 'OPTIX'))),
    { frame_start: 2, frame_end: 6, frame_step: 2, resolution: [128, 72], samples: 8, device: 'OPTIX', format: 'PNG' });
  assert.deepEqual(JSON.parse(JSON.stringify(page.params('blender.bake@1', { kind: 'cache', frame_start: '4', frame_end: '10' }))),
    { kind: 'cache', frame_start: 4, frame_end: 10 });
  assert.deepEqual(JSON.parse(JSON.stringify(page.params('blender.bake@1', { kind: 'texture', objects: 'Source, Target', bake_type: 'AO',
    resolution: '512', margin: '8', selected_to_active: 'yes' }))), { kind: 'texture', objects: ['Source', 'Target'], bake_type: 'AO',
    resolution: 512, margin: 8, selected_to_active: true });
  assert.deepEqual(JSON.parse(JSON.stringify(page.params('blender.turntable@1', { object: 'Cube', frames: '72', width: '1280', height: '720', samples: '64', engine: 'EEVEE', format: 'MP4' }, 'OPTIX'))),
    { object: 'Cube', frames: 72, resolution: [1280, 720], samples: 64, engine: 'EEVEE', format: 'MP4', device: 'OPTIX' });
  assert.ok(turntable.validateParams(page.params('blender.turntable@1', { object: 'Cube', frames: '72', width: '1280', height: '720', samples: '64', engine: 'EEVEE', format: 'MP4' }, 'OPTIX')));
  assert.ok(exportGlb.validateParams(page.params('blender.export_glb@1', { objects: 'Cube, Lamp', apply_modifiers: 'yes', draco: 'no', texture_max: '2048' })));
  assert.ok(renderFrame.validateParams(page.params('blender.render_frame@1', { frame: '1', width: '1920', height: '1080', samples: '128', engine: 'CYCLES', format: 'PNG', camera: '' }, 'OPTIX')));
  for (const [key, label] of Object.entries(TEMPLATE_LABELS)) {
    if (key === 'node.project@1') assert.equal(label, 'Run a Node project');
    else assert.doesNotMatch(label, FORBIDDEN);
  }
  for (const value of Object.values(WORDING)) assert.doesNotMatch(String(value), FORBIDDEN);
});

/** "Node" the runtime (Node worker, Node job, Node project) is product wording, not the banned word for a computer. */
function withoutNodeJs(text) {
  return String(text).replace(/\bNode (worker|jobs?|projects?)\b/g, '');
}

test('Node worker: a failed test job shows its cause, and the page stays short', () => {
  // The cause is the worker's own error line from stderr, with the exit code.
  const stderr = "node:fs:2806\n    const out = binding.lstat(base, false, undefined, true);\n\nError: EPERM: operation not permitted, lstat 'C:\\'\n    at Object.realpathSync (node:fs:2806:25)\n";
  assert.equal(nodeProbeCause({ code: 'render_failed', message: 'job ended exited', stderr, state: { exitCode: 1 } }),
    "Error: EPERM: operation not permitted, lstat 'C:\\' (exit code 1)");
  assert.equal(nodeProbeCause({ code: 'isolation_unavailable', message: 'the launcher self-test has not passed' }),
    'isolation_unavailable: the launcher self-test has not passed');

  const page = loadSettingsPage();
  const base = { loading: false, busy: '', notice: '', inviteEmail: '', invitePreset: 'render', inviteHours: 4, inviteStanding: false, inviteCode: '',
    sendComputer: '', sendTemplate: '', sendScene: '', sendValues: {} };
  const empty = { owner: [], invites: [], grantee: [] };
  const owner = { paused: { on: false }, storage: { usedBytes: 0, maxBytes: 50 * 1024 ** 3 }, jobsHere: [], usage: [], history: [] };
  const render = (sharing, shares = empty) => visibleText(page.render({ ...base, owner,
    data: { sharing: { nodeSetupAvailable: true, ...sharing }, shares, computers: { nodes: [] }, pending: [], jobs: [] } }));

  const failed = render({ wanted: false, isolation: false, nodeWorkerInstalled: true, nodeJobsCause: "Error: EPERM: operation not permitted, lstat 'C:\\' (exit code 1)" });
  assert.match(failed, /Node worker failed its test job/);
  assert.match(failed, /EPERM: operation not permitted, lstat 'C:\\' \(exit code 1\)/);
  assert.match(failed, /Set up again/);
  // Nothing can run here yet, so no pause, storage, people or activity.
  for (const absent of [WORDING.pauseWhileUsing, 'Storage for shared jobs', 'People who can use this computer', 'Activity on this computer', 'Nothing running or waiting here']) {
    assert.ok(!failed.includes(absent), `shown before anything can run: ${absent}`);
  }
  assert.match(render({ wanted: false, isolation: false }), /Set up the Node worker/);
  const ready = render({ wanted: false, isolation: false, nodeWorkerInstalled: true, nodeJobs: true });
  assert.match(ready, /Node worker ready/);
  assert.ok(ready.includes(WORDING.pauseWhileUsing), 'pause once this computer takes jobs');

  // Someone who accepted is listed once, not again as a waiting invite.
  const terms = { templates: ['blender.render_frame@1'], gpuSecondsPerDay: 8 * 3600, approvalMode: 'standing' };
  const shared = render({ wanted: true, isolation: true }, {
    owner: [{ grantId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', status: 'active', granteeEmail: 'emma@example.com', terms }],
    invites: [{ email: 'Emma@example.com', terms }, { email: 'kim@example.com', terms }], grantee: [] });
  assert.ok(!shared.includes('Emma@example.com'), 'her accepted invite is not listed again');
  assert.match(shared, /Invited\. Waiting for them to accept/);
  assert.match(shared, /kim@example\.com/);
  assert.match(shared, /Start without asking/);
  assert.match(shared, /Allow future Blender jobs from emma@example\.com without asking each time/);
});

test('routes: owner panel, pause, in-app submit, cancel, fetch and download (localhost only)', async (t) => {
  const w = await world(t);
  await share(w, { templates: ['blender.export_glb@1', 'blender.render_frame@1', 'blender.turntable@1'] });
  const mount = (inst) => {
    const routes = {};
    const guards = [];
    mountSharedComputeRoutes({ app: { get: (p, mw, h) => { guards.push(mw); routes[`GET ${p}`] = h; }, post: (p, mw, h) => { guards.push(mw); routes[`POST ${p}`] = h; } },
      requireLocalhost: 'LOCALHOST', runtime: () => inst.runtime, grantActions: () => inst.actions });
    assert.ok(guards.every(guard => guard === 'LOCALHOST'), 'every route is localhost-only');
    return async (key, req = {}) => {
      let status = 200;
      let body = null;
      let piped = null;
      const res = { status(code) { status = code; return this; }, json(b) { body = b; }, setHeader() {}, on() {}, once() {}, emit() {}, write(chunk) { piped = (piped || '') + chunk; return true; }, end(chunk) { if (chunk) piped = (piped || '') + chunk; } };
      await routes[key]({ params: {}, body: {}, ...req }, res);
      return { status, body, piped };
    };
  };
  const owner = mount(w.gpu);
  const guest = mount(w.guest);
  await until(() => w.guest.runtime.discovery.list().some(entry => entry.nodeId === OWNER_GPU), 5_000, 'shared computer listed');
  assert.equal((await owner('POST /api/compute/pause', { body: { on: true } })).body.paused.on, true);
  const submitted = await guest('POST /api/compute/jobs', { body: { computer: OWNER_GPU, template: 'blender.export_glb@1', params: { draco: true },
    scene: w.project.scene, user_confirmed: true } });
  assert.equal(submitted.body.ok, true, JSON.stringify(submitted.body));
  const jobId = submitted.body.job.jobId;
  await until(() => nodeJob(w, jobId)?.status === 'queued', 10_000, 'queued while paused');
  const panel = (await owner('GET /api/compute/owner')).body.panel;
  assert.equal(panel.jobsHere[0].jobId, jobId);
  assert.equal((await guest('GET /api/compute/sharing')).body.jobs.find(job => job.jobId === jobId).message, 'In line. 0 jobs ahead of yours.');
  assert.equal((await owner('POST /api/compute/pause', { body: { on: false } })).body.paused.on, false);
  await until(() => w.guest.runtime.requester.getJob(jobId)?.status === 'completed', 20_000, 'completed');
  const early = await guest('GET /api/compute/jobs/:id/files/:index', { params: { id: jobId, index: '0' } });
  assert.equal(early.status, 404, 'nothing to download before the results are fetched');
  const fetched = await guest('POST /api/compute/jobs/:id/fetch', { params: { id: jobId } });
  assert.deepEqual(fetched.body.files.map(file => file.name), ['model.glb']);
  // An unknown computer, an unknown template and a bad param are refused.
  assert.equal((await guest('POST /api/compute/jobs', { body: { computer: 'nope', template: 'blender.export_glb@1', scene: w.project.scene } })).body.code, 'unknown_computer');
  assert.equal((await guest('POST /api/compute/jobs', { body: { computer: OWNER_GPU, template: 'blender.shell@1', scene: w.project.scene } })).body.code, 'unknown_template');
  assert.equal((await guest('POST /api/compute/jobs', { body: { computer: OWNER_GPU, template: 'blender.export_glb@1', params: { texture_max: 99999 }, scene: w.project.scene } })).body.code, 'invalid_params');
  // Cancel through the route.
  w.gpu.runtime.pause.set(true);
  const second = await guest('POST /api/compute/jobs', { body: { computer: OWNER_GPU, template: 'blender.render_frame@1', params: PARAMS, scene: w.project.scene } });
  await until(() => nodeJob(w, second.body.job.jobId)?.status === 'queued', 10_000, 'second queued');
  await guest('POST /api/compute/jobs/:id/cancel', { params: { id: second.body.job.jobId } });
  await until(() => nodeJob(w, second.body.job.jobId)?.status === 'cancelled', 10_000, 'cancelled');
});

test('Mac project jobs require the receiving launcher and its matching probe', () => {
  const status = { platform: 'darwin', layer: 'sandbox-exec', configDigest: 'config-a', templates: ['node.project@1'] };
  const record = { ...status, nodeJobs: true };
  assert.equal(currentProjectProbe(record, status, 'darwin'), true);
  for (const change of [{ configDigest: 'config-b' }, { configDigest: null }, { templates: [] }, { layer: 'account' }]) {
    assert.equal(currentProjectProbe(record, { ...status, ...change }, 'darwin'), false);
  }
  assert.equal(currentProjectProbe({ ...record, nodeJobs: false }, status, 'darwin'), false);
});

test('animation through a share requires current proof and returns the stepped sequence', async t => {
  const template = 'blender.render_animation@1';
  const params = { frame_start: 2, frame_end: 5, frame_step: 2, resolution: [32, 32], samples: 1, format: 'PNG' };
  const stale = fullSuite('win32', { layer: CAPS.layer });
  delete stale.cases['guard_driver:' + template];
  const denied = await world(t, { suite: stale });
  assert.ok(!denied.sim.ads.get(OWNER_GPU).templates.includes(template));
  await share(denied, { templates: [template] });
  const refused = await submit(denied, denied.guest, { template, params });
  await until(() => denied.guest.runtime.requester.getJob(refused.jobId)?.status === 'failed', 5000, 'refused');
  assert.equal(denied.guest.runtime.requester.getJob(refused.jobId).error_code, 'isolation_unavailable');
  assert.equal(denied.gpuL.launches.length, 0);
  const w = await world(t, { suite: fullSuite('win32', { layer: CAPS.layer }) });
  await share(w, { templates: [template] });
  const { jobId } = await submit(w, w.guest, { template, params });
  await until(() => ['completed', 'failed'].includes(w.guest.runtime.requester.getJob(jobId)?.status), 15000, 'finished');
  assert.equal(w.guest.runtime.requester.getJob(jobId).status, 'completed');
  const result = await w.guest.runtime.requester.fetch(jobId);
  assert.deepEqual(result.files.map(f => f.name), ['frame_0002.png', 'frame_0004.png', 'manifest.json']);
});

test('model export through a share requires current proof and returns one USDZ', async t => {
  const template = 'blender.export_model@1';
  const params = { format: 'usd' };
  const stale = fullSuite('win32', { layer: CAPS.layer });
  delete stale.cases['guard_driver:' + template];
  const denied = await world(t, { suite: stale });
  assert.ok(!denied.sim.ads.get(OWNER_GPU).templates.includes(template));
  await share(denied, { templates: [template] });
  const refused = await submit(denied, denied.guest, { template, params });
  await until(() => denied.guest.runtime.requester.getJob(refused.jobId)?.status === 'failed', 5000, 'refused');
  assert.equal(denied.guest.runtime.requester.getJob(refused.jobId).error_code, 'isolation_unavailable');
  assert.equal(denied.gpuL.launches.length, 0);
  const w = await world(t, { suite: fullSuite('win32', { layer: CAPS.layer }) });
  await share(w, { templates: [template] });
  const { jobId } = await submit(w, w.guest, { template, params });
  await until(() => ['completed', 'failed'].includes(w.guest.runtime.requester.getJob(jobId)?.status), 15000, 'finished');
  assert.equal(w.guest.runtime.requester.getJob(jobId).status, 'completed');
  const result = await w.guest.runtime.requester.fetch(jobId);
  assert.deepEqual(result.files.map(f => f.name), ['model.usdz']);
});

for (const [template, params, proofCase, outputs] of [
  ['blender.scene_check@1', { detail: 'full' }, 'report_driver', ['report.json']],
  ['blender.contact_sheet@1', { source: 'frames', frames: [3, 1], resolution: [32, 32], samples: 1 },
    'guard_driver', ['manifest.json', 'sheet.png']],
]) test(template + ' through a share requires current proof and returns its declared files', async t => {
  const stale = fullSuite('win32', { layer: CAPS.layer });
  delete stale.cases[proofCase + ':' + template];
  const denied = await world(t, { suite: stale });
  assert.ok(!denied.sim.ads.get(OWNER_GPU).templates.includes(template));
  await share(denied, { templates: [template] });
  const refused = await submit(denied, denied.guest, { template, params });
  await until(() => denied.guest.runtime.requester.getJob(refused.jobId)?.status === 'failed', 5000, 'refused');
  assert.equal(denied.guest.runtime.requester.getJob(refused.jobId).error_code, 'isolation_unavailable');
  assert.equal(denied.gpuL.launches.length, 0);
  const w = await world(t, { suite: fullSuite('win32', { layer: CAPS.layer }) });
  await share(w, { templates: [template] });
  const { jobId } = await submit(w, w.guest, { template, params });
  await until(() => ['completed', 'failed'].includes(w.guest.runtime.requester.getJob(jobId)?.status), 15000, 'finished');
  assert.equal(w.guest.runtime.requester.getJob(jobId).status, 'completed');
  const result = await w.guest.runtime.requester.fetch(jobId);
  assert.deepEqual(result.files.map(f => f.name), outputs);
});
