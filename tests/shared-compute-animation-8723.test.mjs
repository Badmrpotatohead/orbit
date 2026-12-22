import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as animation from '../src/jobs/templates/blender-render-animation.js';
import { COMPUTE_TEMPLATES } from '../src/compute/job-definition.js';
import { packageOutputs } from '../src/compute/packaging.js';
import { DEFAULT_TERMS, INVITE_TEMPLATES } from '../src/compute/grant-actions.js';
import { TEMPLATE_LABELS } from '../src/compute/sharing-wording.js';
import { REQUIRED_SUITE_CASES } from '../src/compute/isolation-suite-proof.js';

const params = { frame_start: 3, frame_end: 8, frame_step: 2, resolution: [64, 64], samples: 1, format: 'PNG' };
const workerDir = join(import.meta.dirname, '../src/jobs/templates/blender');

test('animation validates the same range, device, format and byte budget on both sides', () => {
  const good = [params, { ...params, frame_end: 3, device: 'CUDA' }, { ...params, frame_end: 241 }];
  const bad = [{ frame_step: 0 }, { frame_step: 1.5 }, { frame_start: true }, { frame_end: 2 },
    { frame_end: 243 }, { samples: 0 }, { resolution: [7680, 4320], frame_end: 15 }, { format: 'EXR' },
    { device: null }, { device: 'bogus' }, { script: 'custom.py' }, { probe: true }];
  for (const patch of bad) assert.throws(() => animation.validateParams({ ...params, ...patch }), { code: 'invalid_params' });
  const rows = [...good, ...bad.map(patch => ({ ...params, ...patch }))];
  const code = [
    'import json, sys, render_animation, scene_guard',
    'for p in json.load(sys.stdin):',
    '    try: print(json.dumps(render_animation.validate(dict(p, inDir="in", outDir="out"))["device"]))',
    '    except scene_guard.GuardError as e: print(json.dumps(e.code))',
  ].join('\n');
  const out = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', code],
    { cwd: workerDir, input: JSON.stringify(rows), encoding: 'utf8' });
  assert.deepEqual(out.trim().split(/\r?\n/).map(s => JSON.parse(s)),
    [...good.map(p => animation.validateParams(p).device), ...bad.map(() => 'invalid_params')]);
});

test('animation is pinned, registered, described and opt-in for invitees', () => {
  const key = animation.templateKey;
  const pin = JSON.parse(readFileSync(join(workerDir, 'templates.json'))).find(p => p.id === key);
  assert.equal(pin.script, animation.scriptFile);
  assert.deepEqual(pin.files, ['render_animation.py', 'scene_guard.py', 'template_common.py']);
  assert.equal(pin.maxRuntimeSec, animation.maxRuntimeSec);
  assert.equal(pin.maxRuntimeSec, 3600);
  assert.equal(COMPUTE_TEMPLATES[animation.id], animation);
  assert.equal(TEMPLATE_LABELS[key], 'Render animations');
  assert.ok(!DEFAULT_TERMS.templates.includes(key));
  assert.ok(INVITE_TEMPLATES.everything.terms.templates.includes(key));
  assert.match(animation.describeForApproval(params).what, /3–8, step 2 \(3 images/);
  for (const feature of ['guard_driver', 'guard_freestyle', 'guard_textblock', 'guard_osl', 'file_output_reroute', 'write_outside_out']) {
    assert.ok(REQUIRED_SUITE_CASES.includes(feature + ':' + key));
  }
});

test('packaging requires exactly the stepped frame set and a bounded manifest', async t => {
  const expected = animation.expectedOutputs(params);
  assert.deepEqual(expected.names, ['frame_0003.png', 'frame_0005.png', 'frame_0007.png', 'manifest.json']);
  assert.equal(expected.maxTotalBytes, 512 * 1024 ** 2);
  const root = mkdtempSync(join(tmpdir(), 'orbit-animation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outDir = join(root, 'out');
  mkdirSync(outDir);
  for (const name of expected.names.slice(0, -1)) writeFileSync(join(outDir, name), 'frame');
  const pack = dest => packageOutputs({ outDir, expected, artifactsDir: join(root, dest), freeze: false });
  await assert.rejects(pack('missing'), { code: 'incomplete_output' });
  writeFileSync(join(outDir, 'manifest.json'), Buffer.alloc(16385));
  await assert.rejects(pack('oversize'), { code: 'incomplete_output' });
  writeFileSync(join(outDir, 'manifest.json'), '{}');
  const first = join(outDir, expected.names[0]);
  truncateSync(first, expected.maxTotalBytes);
  await assert.rejects(pack('total'), { code: 'output_too_large' });
  truncateSync(first, 5);
  writeFileSync(join(outDir, 'frame_0004.png'), 'unexpected');
  assert.deepEqual((await pack('complete')).manifest.map(row => row.name), expected.names);
});

test('the bundled worker sets the scene frame before each PNG and writes an ordered manifest', t => {
  const out = mkdtempSync(join(tmpdir(), 'orbit-animation-worker-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const code = [
    'import json, pathlib, sys, types, render_animation as worker',
    'from types import SimpleNamespace as NS',
    'p = json.load(sys.stdin)',
    'render = NS(image_settings=NS())',
    'scene = NS(render=render, cycles=NS(), frame_set=lambda n: setattr(scene, "frame_current", n))',
    'def write_still(write_still):',
    '    assert write_still and scene.render.engine == "CYCLES" and scene.cycles.device == "CPU"',
    '    assert render.image_settings.file_format == "PNG" and render.image_settings.color_depth == "8"',
    '    assert [render.resolution_x, render.resolution_y] == p["resolution"]',
    '    pathlib.Path(render.filepath).write_text(str(scene.frame_current))',
    'sys.modules["bpy"] = NS(context=NS(scene=scene), data=NS(images=[]), types=NS(bpy_prop_collection=list),',
    '    ops=NS(render=NS(render=write_still)))',
    'sys.argv = ["blender", "--", json.dumps(p)]',
    'worker.main()',
  ].join('\n');
  const stdout = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', code],
    { cwd: workerDir, input: JSON.stringify({ ...params, inDir: out, outDir: out }), encoding: 'utf8' });
  assert.equal(animation.parseResult(stdout).ok, true);
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json')));
  assert.deepEqual(manifest.frames, animation.expectedOutputs(params).names.slice(0, -1));
  assert.deepEqual(manifest.frames.map(name => readFileSync(join(out, name), 'utf8')), ['3', '5', '7']);
});
