import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from '../src/managed-child-process.js';
import renderFrameDefault, * as renderFrame from '../src/jobs/templates/blender-render-frame.js';
import { advertisable, isBlackwell, parseBlenderVersion, versionAtLeast } from '../src/compute/capability-probe.js';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const dirs = { jobDir: 'C:\\ProgramData\\OrbitCompute\\jobs\\job-1', in: 'C:\\ProgramData\\OrbitCompute\\jobs\\job-1\\in',
  out: 'C:\\ProgramData\\OrbitCompute\\jobs\\job-1\\out' };
const scriptPath = 'C:\\Program Files\\Orbit Compute Launcher\\templates\\render_frame.py';
const good = { frame: 12, engine: 'CYCLES', samples: 128, resolution: [1920, 1080], format: 'PNG', device: 'OPTIX' };

test('the template exports the job template contract', () => {
  for (const key of ['id', 'version', 'tool', 'paramsSchema', 'inputsSchema', 'maxRuntimeSec', 'run']) {
    assert.ok(key in renderFrameDefault, key);
  }
  assert.equal(renderFrame.templateKey, 'blender.render_frame@1');
  assert.equal(renderFrame.maxRuntimeSec, 1800);
  assert.equal(typeof renderFrame.run, 'function');
});

test('argv is built from validated params only, flags before the scene', () => {
  const argv = renderFrame.buildArgv(good, { dirs, scriptPath });
  assert.deepEqual(argv.slice(0, 7), ['--factory-startup', '--disable-autoexec', '-b', `${dirs.in}\\scene.blend`, '--python', scriptPath, '--']);
  assert.equal(argv.length, 8);
  assert.deepEqual(JSON.parse(argv[7]), { ...good, outDir: dirs.out, inDir: dirs.in });
  const probe = renderFrame.buildArgv({ ...good, resolution: [64, 64], samples: 4 }, { dirs, scriptPath, probe: true });
  assert.deepEqual(probe.slice(0, 6), ['--factory-startup', '--disable-autoexec', '-b', '--python', scriptPath, '--']);
  assert.equal(JSON.parse(probe[6]).probe, true);
});

test('params outside the template contract are refused', () => {
  const bad = [
    { ...good, samples: 4097 }, { ...good, samples: 1.5 }, { ...good, resolution: [7681, 100] }, { ...good, resolution: [100, 4321] },
    { ...good, resolution: [100] }, { ...good, format: 'TIFF' }, { ...good, engine: 'WORKBENCH' }, { ...good, device: 'METAL' },
    { ...good, camera: '../../etc' }, { ...good, script: 'evil.py' }, { ...good, outDir: 'C:\\Users\\Public' },
    { ...good, argv: ['--python-expr'] }, { ...good, probe: true }, null, [],
  ];
  for (const params of bad) assert.throws(() => renderFrame.validateParams(params), { code: 'invalid_params' }, JSON.stringify(params));
  assert.equal(renderFrame.validateParams({ ...good, device: undefined }).device, 'CPU');
});

test('packaging expects exactly one image named for the format', () => {
  assert.deepEqual(renderFrame.expectedOutputs({ ...good, format: 'EXR' }).names, ['render.exr']);
  assert.deepEqual(renderFrame.expectedOutputs({ ...good, format: 'JPEG' }).names, ['render.jpg']);
  assert.equal(renderFrame.expectedOutputs(good).maxCount, 1);
});

test('the result line is parsed defensively', () => {
  assert.deepEqual(renderFrame.parseResult('noise\nORBIT_RESULT {"ok":true,"output":"render.png"}\n'), { ok: true, output: 'render.png' });
  assert.equal(renderFrame.parseResult('ORBIT_RESULT not json'), null);
  assert.equal(renderFrame.parseResult('ORBIT_RESULT [1]'), null);
  assert.equal(renderFrame.parseResult(''), null);
});

test('run() hands the launcher the template key and the built argv, and waits for close', async () => {
  const calls = [];
  const launcher = {
    launch: async request => { calls.push(['launch', request]); return { state: 'running' }; },
    wait: async (jobId) => { calls.push(['wait', jobId]); return calls.filter(c => c[0] === 'wait').length < 2
      ? { state: 'running', closed: false } : { state: 'exited', closed: true, exitCode: 0 }; },
    cancel: async () => { throw new Error('not expected'); },
  };
  const state = await renderFrame.run({ jobId: 'job-1', params: renderFrame.validateParams(good), dirs, launcher, scriptPath, gpuIndex: 0 });
  assert.equal(state.state, 'exited');
  const launch = calls.find(c => c[0] === 'launch')[1];
  assert.equal(launch.template, 'blender.render_frame@1');
  assert.equal(launch.gpuIndex, 0);
  assert.equal(launch.maxRuntimeSec, 1800);
  assert.deepEqual(launch.argv, renderFrame.buildArgv(good, { dirs, scriptPath }));
});

test('the launcher manifest pins exactly the bundled template files', () => {
  const manifest = JSON.parse(readFileSync(join(repo, 'src', 'jobs', 'templates', 'blender', 'templates.json'), 'utf8'));
  const render = manifest.find(entry => entry.id === renderFrame.templateKey);
  assert.equal(render.script, renderFrame.scriptFile);
  assert.equal(render.maxRuntimeSec, renderFrame.maxRuntimeSec);
  assert.ok(!render.selftestOnly);
  const probe = manifest.find(entry => entry.id === 'orbit.isolation_probe@1');
  assert.equal(probe.selftestOnly, true, 'the unguarded probe template is reserved for the self-test');
  for (const entry of manifest) for (const file of entry.files) assert.ok(existsSync(join(repo, 'src', 'jobs', 'templates', 'blender', file)), file);
});

test('capability advertisement needs a passing probe and Blender 4.4+ for RTX 50-series', () => {
  assert.deepEqual(parseBlenderVersion('5.1.2'), [5, 1]);
  assert.equal(versionAtLeast([4, 3], [4, 4]), false);
  assert.equal(versionAtLeast([4, 4], [4, 4]), true);
  assert.equal(isBlackwell(['NVIDIA GeForce RTX 5070 Ti']), true);
  assert.equal(isBlackwell(['NVIDIA GeForce RTX 4090']), false);
  const results = [
    { gpuIndex: null, deviceType: 'CPU', engine: 'CYCLES', passed: true },
    { gpuIndex: 0, deviceType: 'OPTIX', engine: 'CYCLES', passed: true, deviceNames: ['NVIDIA GeForce RTX 5070 Ti'], blenderVersion: '5.1.2' },
    { gpuIndex: 0, deviceType: 'CUDA', engine: 'CYCLES', passed: false, deviceNames: [] },
    { gpuIndex: 1, deviceType: 'OPTIX', engine: 'CYCLES', passed: true, deviceNames: ['NVIDIA GeForce RTX 5080'], blenderVersion: '4.3.2' },
  ];
  assert.deepEqual(advertisable(results), [
    { gpuIndex: null, deviceType: 'CPU', engine: 'CYCLES' },
    { gpuIndex: 0, deviceType: 'OPTIX', engine: 'CYCLES' },
  ]);
});

function findPython() {
  const candidates = [];
  const blenderRoot = join(process.env.ProgramFiles || 'C:\\Program Files', 'Blender Foundation');
  if (existsSync(blenderRoot)) {
    for (const version of ['5.1', '5.0', '4.5', '4.4', '4.3', '4.2']) {
      candidates.push(join(blenderRoot, `Blender ${version}`, version, 'python', 'bin', 'python.exe'));
    }
  }
  for (const exe of candidates) if (existsSync(exe)) return exe;
  for (const exe of ['python3', 'python']) {
    const probe = spawnSync(exe, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) return exe;
  }
  return null;
}

const python = findPython();
test('the bundled scene guard refuses script-bearing scene features (Python unit tests)', { skip: !python && 'no Python interpreter found' }, () => {
  const result = spawnSync(python, ['-I', '-B', join(repo, 'tests', 'compute-isolation', 'test_scene_guard.py')], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /OK/);
});
