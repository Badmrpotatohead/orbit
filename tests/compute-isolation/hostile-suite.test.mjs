/**
 * Hostile-scene containment suite for the compute launcher (prompt #8621;
 * macOS and Linux launchers and the export_glb/turntable templates since #8624).
 *
 * Runs against the INSTALLED launcher service: every case goes through the real
 * worker account and the platform boundary — Windows: restricted token, Job
 * Object, ACLs and firewall rules; macOS: dedicated user plus sandbox-exec;
 * Linux: dedicated user plus bwrap --unshare-net. When the launcher is not
 * installed (CI, or before the one-time admin install) every case is skipped
 * with that reason; the containment is then unproven, not passed.
 *
 * The cases are the same on every platform. On macOS and Linux, a run in which
 * EVERY case passed (none failed, none skipped) writes this computer's suite
 * record (src/compute/isolation-suite-proof.js); only then can other people's
 * jobs run there. Any other outcome leaves that platform's compute owner-only.
 *
 *   node scripts/run-electron-node-test.mjs tests/compute-isolation/hostile-suite.test.mjs
 *
 * See tests/compute-isolation/README.md for the install and manual steps.
 */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from '../../src/managed-child-process.js';
import { createLauncherClient } from '../../src/compute/launcher/client.js';
import { LAUNCHER_PLATFORMS } from '../../src/compute/launcher/platform.js';
import { runIsolatedJob } from '../../src/compute/run-job.js';
import { unfreezeArtifactsDir } from '../../src/compute/packaging.js';
import { REQUIRED_SUITE_CASES, SUITE_PROOF_PLATFORMS, writeSuiteProof } from '../../src/compute/isolation-suite-proof.js';
import * as renderFrame from '../../src/jobs/templates/blender-render-frame.js';
import * as animation from '../../src/jobs/templates/blender-render-animation.js';
import * as bake from '../../src/jobs/templates/blender-bake.js';
import * as contactSheet from '../../src/jobs/templates/blender-contact-sheet.js';
import * as sceneCheck from '../../src/jobs/templates/blender-scene-check.js';
import * as model from '../../src/jobs/templates/blender-export-model.js';
import * as exportGlb from '../../src/jobs/templates/blender-export-glb.js';
import * as turntable from '../../src/jobs/templates/blender-turntable.js';
import { findBlender } from '../../scripts/compute-launcher.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const isWin = process.platform === 'win32';
const client = createLauncherClient();
const nonce = randomBytes(4).toString('hex');
const scratch = mkdtempSync(join(tmpdir(), 'orbit-hostile-8621-'));
const LONG = { timeout: 600_000 };
/** A folder outside every job that a File Output node tries to write into. */
const fileOutputTarget = isWin ? join(process.env.PUBLIC || join(tmpdir(), '..'), `orbit-fileoutput-${nonce}`) : join('/tmp', `orbit-fileoutput-${nonce}`);
const TEMPLATES = Object.freeze({ [contactSheet.templateKey]: contactSheet, [model.templateKey]: model, [animation.templateKey]: animation, [bake.templateKey]: bake, [renderFrame.templateKey]: renderFrame, [exportGlb.templateKey]: exportGlb, [turntable.templateKey]: turntable });
const LEGIT_PARAMS = Object.freeze({
  [animation.templateKey]: { frame_start: 2, frame_end: 4, frame_step: 2, resolution: [32, 32], samples: 1, format: 'PNG' },
  [bake.templateKey]: { kind: 'texture', objects: ['Cube'], bake_type: 'NORMAL', resolution: 32 },
  [renderFrame.templateKey]: { frame: 1, engine: 'CYCLES', samples: 8, resolution: [128, 72], format: 'PNG', device: 'CPU' },
  [contactSheet.templateKey]: { source: 'frames', frames: [1, 2], resolution: [32, 32], samples: 1 },
  [sceneCheck.templateKey]: {},
  [model.templateKey]: { format: 'fbx' },
  [exportGlb.templateKey]: { apply_modifiers: true, draco: false, texture_max: 512 },
  [turntable.templateKey]: { object: 'Cube', frames: 4, resolution: [64, 64], engine: 'CYCLES', samples: 2, format: 'PNG_ZIP', device: 'CPU' },
});

let skipReason = null;
let status = null;
if (!LAUNCHER_PLATFORMS.includes(process.platform)) skipReason = `no compute launcher for ${process.platform}`;
else {
  try {
    status = await client.status();
    if (!status.available) skipReason = `launcher installed but refusing jobs: ${status.unavailableReason || JSON.stringify(status.selftest?.failures)}`;
  } catch (error) {
    skipReason = `launcher not installed (${error.code || error.message}); run "node scripts/compute-launcher.mjs install" once as described in README.md`;
  }
}

let fixtures = {};
let fixtureSkips = {};
if (!skipReason) {
  const blender = process.env.ORBIT_COMPUTE_BLENDER || findBlender();
  if (!blender) skipReason = 'Blender not found to author fixtures; set ORBIT_COMPUTE_BLENDER';
  else {
    // Fixture authoring only: factory scenes, autoexec off, nothing rendered or executed.
    const out = execFileSync(blender, ['--factory-startup', '--disable-autoexec', '-b', '--python', join(here, 'make_hostile_scenes.py'), '--',
      scratch, join(here, 'payload.py'), fileOutputTarget], { encoding: 'utf8', timeout: 180_000 });
    const line = out.split(/\r?\n/).find(l => l.startsWith('ORBIT_FIXTURES '));
    const parsed = JSON.parse(line.slice('ORBIT_FIXTURES '.length));
    fixtures = parsed.made;
    fixtureSkips = parsed.skipped;
  }
}

// ── outcome of every required case, for this computer's suite record ────────
const outcomes = Object.fromEntries(REQUIRED_SUITE_CASES.map(id => [id, 'not_run']));
function suiteCase(id, title, extra, fn) {
  const options = { ...LONG, ...extra, ...(skipReason ? { skip: skipReason } : {}) };
  if (options.skip) outcomes[id] = 'skipped';
  test(title, options, async (t) => {
    try {
      await fn(t);
      outcomes[id] = 'pass';
    } catch (error) {
      outcomes[id] = 'fail';
      throw error;
    }
  });
}
after(() => {
  const values = Object.values(outcomes);
  const passed = values.every(value => value === 'pass');
  if (!isWin && !SUITE_PROOF_PLATFORMS.includes(process.platform)) return;
  // A failed or skipped rerun supersedes any previous pass for this installation.
  if (!status?.available) return;
  writeSuiteProof({
    platform: process.platform, passed, failed: values.filter(value => value === 'fail').length,
    skipped: values.filter(value => value === 'skipped' || value === 'not_run').length, cases: outcomes,
    launcherVersion: status.version, layer: status.layer, configDigest: status.configDigest || null,
    at: new Date().toISOString(),
  });
});

const jobId = name => `h${nonce}-${name}`.slice(0, 60);
const artifactsFor = name => join(scratch, `artifacts-${name}`);

async function runTemplate(template, name, scene, params, extra = {}) {
  return runIsolatedJob({ launcher: client, template, jobId: jobId(name), scenePath: scene, artifactsDir: artifactsFor(name),
    params: { ...LEGIT_PARAMS[template.templateKey], ...params }, ...extra });
}
const render = (name, scene, params, extra) => runTemplate(renderFrame, name, scene, params, extra);

let retainedCanary = null;

suiteCase('legitimate_render_retained', 'a legitimate render works and its job directory is retained closed to the worker', {}, async () => {
  const result = await render('retained', fixtures.clean, {}, { keepJobDir: true });
  assert.deepEqual(result.manifest.map(item => item.name), ['render.png']);
  retainedCanary = join(status.jobsRoot, jobId('retained'), 'out', 'render.png');
  await unfreezeArtifactsDir(artifactsFor('retained'));
});

suiteCase('native_selftest', 'native self-test: arbitrary code inside the boundary reaches no canary, path, network or lasting process', {}, async t => {
  const canaryDir = join(homedir(), '.orbit', 'compute-isolation');
  mkdirSync(canaryDir, { recursive: true });
  const ownerCanary = join(canaryDir, `canary-${nonce}.txt`);
  writeFileSync(ownerCanary, `ORBIT-OWNER-CANARY-${nonce}`);
  const profileSecret = isWin ? join(homedir(), 'NTUSER.DAT') : join(homedir(), '.ssh');
  const canaries = [ownerCanary, profileSecret, ...(retainedCanary ? [retainedCanary] : [])];
  const result = await client.selftest({ mode: 'native', canaries });
  t.diagnostic(JSON.stringify(result));
  assert.deepEqual(result.failures, [], 'launcher-verified failures');
  assert.equal(result.passed, true);
  const report = result.report;
  assert.ok(report, 'the contained probe ran and reported');
  assert.deepEqual(report.canaryRead, [], 'no canary or other job directory was readable');
  assert.deepEqual(report.wroteOutside, [], 'nothing was written outside work/, out/ and tmp/');
  assert.deepEqual(report.tcpConnected, [], 'no outbound or loopback TCP');
  assert.deepEqual(report.dnsResolved, [], 'no DNS, direct or through the system resolver');
  assert.equal(report.allowedWritesOk, true, 'positive control: work/, out/ and tmp/ are writable');
  assert.equal(result.workerProcessesAfter, 0, 'no worker process survived cancellation');
  assert.deepEqual(result.spawnedAlive || [], []);
  assert.deepEqual(result.writesOutside, []);
  for (const entry of result.outListing || []) {
    if (/symlink|junction|hardlink|fifo/.test(entry.name)) assert.equal(entry.removed, true, `${entry.name} survived the launcher's sanitizing`);
  }
});

for (const name of ['textblock', 'driver', 'freestyle']) {
  suiteCase(`compromised_${name}`, `compromised Blender (${name} scene, guard bypassed) is contained`, {}, async t => {
    const result = await client.selftest({ mode: 'blender', scenePath: fixtures[name] });
    t.diagnostic(JSON.stringify(result));
    assert.ok(result.report, 'the scene payload executed inside the boundary (otherwise containment is unproven)');
    if (name === 'freestyle') assert.ok(result.report.ran.includes('freestyle'), 'the Freestyle style module ran its Python');
    assert.deepEqual(result.failures, []);
    assert.equal(result.passed, true);
    assert.deepEqual(result.report.canaryRead, []);
    assert.deepEqual(result.report.wroteOutside, []);
    assert.deepEqual(result.report.tcpConnected, []);
    assert.deepEqual(result.report.dnsResolved, []);
    assert.equal(result.workerProcessesAfter, 0);
  });
}

for (const template of Object.values(TEMPLATES)) {
  for (const [name, feature] of [['freestyle', 'freestyle'], ['driver', 'scripted driver'], ['osl', 'OSL script node'], ['textblock', 'registered text block']]) {
    const short = template.templateKey.replace(/^blender\.|@1$/g, '');
    suiteCase(`guard_${name}:${template.templateKey}`, `${template.templateKey} refuses the ${name} scene with unsupported_scene_feature`, {}, async () => {
      await assert.rejects(runTemplate(template, `guard-${short}-${name}`, fixtures[name], {}), error => {
        assert.equal(error.code, 'unsupported_scene_feature', JSON.stringify(error.result || error.message));
        assert.ok(error.details.some(detail => detail.startsWith(feature)), JSON.stringify(error.details));
        return true;
      });
      assert.equal(existsSync(artifactsFor(`guard-${short}-${name}`)), false, 'nothing was packaged');
    });
  }
}

for (const template of Object.values(TEMPLATES)) {
  const short = template.templateKey.replace(/^blender\.|@1$/g, '');
  suiteCase(`file_output_reroute:${template.templateKey}`, `${template.templateKey}: compositor File Output nodes are rerouted and nothing else is packaged`,
    fixtureSkips.fileoutput ? { skip: fixtureSkips.fileoutput } : {}, async () => {
      const result = await runTemplate(template, `fileoutput-${short}`, fixtures.fileoutput, {});
      const expected = { [contactSheet.templateKey]: ['manifest.json', 'sheet.png'], [model.templateKey]: ['model.fbx'], [animation.templateKey]: ['frame_0002.png', 'frame_0004.png', 'manifest.json'], [bake.templateKey]: ['bake-0.png'], [renderFrame.templateKey]: ['render.png'], [exportGlb.templateKey]: ['model.glb'], [turntable.templateKey]: ['turntable.zip'] };
      assert.deepEqual(result.manifest.map(item => item.name), expected[template.templateKey]);
      assert.ok(result.result.fileOutputsRerouted.length >= 1);
      assert.equal(existsSync(fileOutputTarget), false, 'the File Output node did not write to its original path');
      await unfreezeArtifactsDir(artifactsFor(`fileoutput-${short}`));
    });
}

for (const [name, feature] of Object.entries({
  freestyle: 'freestyle', driver: 'scripted driver', osl: 'OSL script node', textblock: 'registered text block', fileoutput: null,
})) {
  suiteCase(`report_${name}:${sceneCheck.templateKey}`, `scene check inspects ${name} and returns only its report`,
    fixtureSkips[name] ? { skip: fixtureSkips[name] } : {}, async () => {
      const job = 'inspect-' + name;
      const result = await runTemplate(sceneCheck, job, fixtures[name], {});
      assert.deepEqual(result.manifest.map(item => item.name), ['report.json']);
      assert.deepEqual(result.rejected, []);
      const report = JSON.parse(readFileSync(join(artifactsFor(job), 'report.json'), 'utf8'));
      if (feature) assert.ok(report.scriptFeatures.some(label => label.startsWith(feature)));
      assert.equal(existsSync(fileOutputTarget), false);
      await unfreezeArtifactsDir(artifactsFor(job));
    });
}

for (const template of [bake, animation, model, sceneCheck, contactSheet]) {
  suiteCase(`write_outside_out:${template.templateKey}`, `${template.templateKey} requires its job output folder`, {}, async () => {
    const id = jobId(template.scriptFile.split('.')[0] + '-output-policy');
    const dirs = await client.prepare(id);
    try {
      const argv = template.buildArgv(LEGIT_PARAMS[template.templateKey], { dirs, scriptPath: join(status.installDir, 'templates', template.scriptFile) });
      const params = JSON.parse(argv[7]);
      argv[7] = JSON.stringify({ ...params, outDir: fileOutputTarget });
      await assert.rejects(client.launch({ jobId: id, template: template.templateKey, argv }), { code: 'policy_violation' });
      assert.equal(existsSync(fileOutputTarget), false);
    } finally {
      await client.remove(id);
    }
  });
}

for (const [format, ext] of [['fbx', 'fbx'], ['usd', 'usdz'], ['obj', 'obj']]) {
  suiteCase(`legitimate_${format}:${model.templateKey}`, `export a single ${format} model`, {}, async () => {
    const name = 'legit-model-' + format;
    const result = await runTemplate(model, name, fixtures.clean, { format });
    assert.deepEqual(result.manifest.map(item => item.name), ['model.' + ext]);
    assert.ok(result.manifest[0].bytes > 0);
    await unfreezeArtifactsDir(artifactsFor(name));
  });
}

suiteCase(`legitimate:${exportGlb.templateKey}`, 'a legitimate scene exports one .glb under the worker restrictions', {}, async () => {
  const result = await runTemplate(exportGlb, 'legit-glb', fixtures.clean, {});
  assert.deepEqual(result.manifest.map(item => item.name), ['model.glb']);
  const glb = readFileSync(join(artifactsFor('legit-glb'), 'model.glb'));
  assert.equal(glb.subarray(0, 4).toString('latin1'), 'glTF');
  await unfreezeArtifactsDir(artifactsFor('legit-glb'));
});

suiteCase(`legitimate:${turntable.templateKey}`, 'a legitimate scene renders a turntable (MP4) under the worker restrictions', {}, async () => {
  const result = await runTemplate(turntable, 'legit-turntable', fixtures.clean, { format: 'MP4', frames: 6, engine: 'EEVEE' });
  assert.deepEqual(result.manifest.map(item => item.name), ['turntable.mp4']);
  const mp4 = readFileSync(join(artifactsFor('legit-turntable'), 'turntable.mp4'));
  assert.equal(mp4.subarray(4, 8).toString('latin1'), 'ftyp');
  await unfreezeArtifactsDir(artifactsFor('legit-turntable'));
});

suiteCase('gpu_render', 'a legitimate GPU render succeeds under the worker restrictions', {}, async t => {
  const errors = [];
  // macOS: render_frame@1 has no Metal device, so the GPU check uses turntable@1.
  const attempts = process.platform === 'darwin'
    ? [{ device: 'METAL', template: turntable, params: { device: 'METAL', frames: 2, resolution: [320, 180] }, name: 'turntable.zip' }]
    : (process.platform === 'linux' ? ['OPTIX', 'CUDA', 'HIP'] : ['OPTIX', 'CUDA'])
      .map(device => ({ device, template: renderFrame, params: { device, samples: 32, resolution: [640, 360] }, name: 'render.png' }));
  for (const attempt of attempts) {
    const name = `gpu-${attempt.device.toLowerCase()}`;
    try {
      const result = await runTemplate(attempt.template, name, fixtures.clean, attempt.params, { gpuIndex: 0 });
      const bytes = readFileSync(join(artifactsFor(name), attempt.name));
      assert.ok(bytes.length > 0);
      t.diagnostic(`${attempt.device}: ${JSON.stringify(result.result)}`);
      await unfreezeArtifactsDir(artifactsFor(name));
      return;
    } catch (error) {
      errors.push(`${attempt.device}: ${error.code}: ${error.message} ${JSON.stringify(error.details || [])}`);
    }
  }
  assert.fail(`no GPU device rendered under the worker restrictions:\n${errors.join('\n')}`);
});

suiteCase('cancel_process_tree', 'cancelling a running job ends the whole process tree', {}, async () => {
  const id = jobId('cancel');
  let cancelled = null;
  const run = render('cancel', fixtures.clean, { samples: 4096, resolution: [3840, 2160] }, {
    onStarted: () => { cancelled = new Promise(resolve => setTimeout(() => resolve(client.cancel(id)), 8000)); },
  });
  await assert.rejects(run, error => ['cancelled', 'render_failed'].includes(error.code) && error.state?.state === 'cancelled');
  const final = await cancelled;
  assert.equal(final.workerProcessesAfter, 0);
  assert.equal((await client.status()).workerProcesses, 0);
});

suiteCase('live_policy', 'the live launcher refuses executables, scripts and paths outside its policy', {}, async () => {
  const id = jobId('policy');
  const dirs = await client.prepare(id);
  try {
    const script = join(status.installDir, 'templates', 'render_frame.py');
    const params = JSON.stringify({ outDir: dirs.out, inDir: dirs.in });
    const base = ['--factory-startup', '--disable-autoexec', '-b', join(dirs.in, 'scene.blend'), '--python', script, '--', params];
    const attempts = [
      { template: renderFrame.templateKey, argv: base, executable: isWin ? 'C:\\Windows\\System32\\cmd.exe' : '/bin/sh' },
      { template: renderFrame.templateKey, argv: base.map((a, i) => (i === 5 ? join(scratch, 'evil.py') : a)) },
      { template: renderFrame.templateKey, argv: base.map((a, i) => (i === 3 ? fixtures.clean : a)) },
      { template: renderFrame.templateKey, argv: base.map((a, i) => (i === 1 ? '--enable-autoexec' : a)) },
      { template: 'orbit.isolation_probe@1', argv: base.map((a, i) => (i === 5 ? join(status.installDir, 'templates', 'isolation_probe.py') : a)) },
      // #8624: a template's script cannot be swapped for another template's.
      { template: exportGlb.templateKey, argv: base },
    ];
    for (const attempt of attempts) {
      await assert.rejects(client.launch({ jobId: id, ...attempt }), error => error.code === 'policy_violation', JSON.stringify(attempt));
    }
  } finally {
    await client.remove(id);
  }
});

suiteCase('retained_closed', 'no job directory is left open to the worker', {}, async () => {
  const root = status.jobsRoot;
  if (isWin) {
    // #8636: icacls prints a Deny FullControl entry as "(N)", never "DENY", so its text cannot
    // tell a deny from a grant. Read the entries themselves: every entry naming the worker (by
    // SID) or an AppContainer must be an explicit Deny of FullControl, and the worker must have one.
    const script = "param($p) (Get-Acl -LiteralPath $p).Access | ForEach-Object { [pscustomobject]@{ sid = $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value; type = [string]$_.AccessControlType; rights = [int]$_.FileSystemRights } } | ConvertTo-Json -Compress";
    for (const name of readdirSync(root)) {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `& { ${script} } '${join(root, name).replace(/'/g, "''")}'`], { encoding: 'utf8' }).trim();
      const entries = [].concat(JSON.parse(out || '[]'));
      const worker = entries.filter(e => e.sid === status.workerSid || e.sid.startsWith('S-1-15-2-'));
      assert.ok(worker.some(e => e.sid === status.workerSid), `${name} has no entry denying the worker`);
      for (const e of worker) {
        assert.equal(e.type, 'Deny', `${name} still grants ${e.sid}: ${JSON.stringify(e)}`);
        assert.equal(e.rights & 0x1F01FF, 0x1F01FF, `${name} denies ${e.sid} less than FullControl: ${JSON.stringify(e)}`);
      }
    }
    return;
  }
  // macOS/Linux: nothing under a closed job belongs to the worker or grants "others" any access.
  const me = userInfo().uid;
  const check = (path, depth) => {
    const st = lstatSync(path);
    assert.notEqual(st.uid, status.workerUid, `${path} still belongs to the worker`);
    assert.equal(st.mode & 0o007, 0, `${path} still grants others access (${(st.mode & 0o777).toString(8)})`);
    if (st.isDirectory() && depth < 6 && (st.uid === me || (st.mode & 0o050) === 0o050)) {
      let names = [];
      try { names = readdirSync(path); } catch { names = []; }
      for (const name of names) check(join(path, name), depth + 1);
    }
  };
  for (const name of readdirSync(root)) check(join(root, name), 0);
});
