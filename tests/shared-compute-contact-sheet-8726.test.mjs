import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import * as sheet from '../src/jobs/templates/blender-contact-sheet.js';
import { COMPUTE_TEMPLATES } from '../src/compute/job-definition.js';
import { DEFAULT_TERMS, INVITE_TEMPLATES } from '../src/compute/grant-actions.js';
import { TEMPLATE_LABELS, TEMPLATE_ABILITIES } from '../src/compute/sharing-wording.js';
import { packageOutputs } from '../src/compute/packaging.js';

const worker = join(import.meta.dirname, '../src/jobs/templates/blender');
const frames = { source: 'frames', frames: [3, 1, 2], resolution: [4, 4], samples: 1 };
const cameras = { source: 'cameras', cameras: ['C', 'A', 'B'], resolution: [4, 4], samples: 64 };
const python = (code, ...args) => execFileSync(process.platform === 'win32' ? 'python' : 'python3',
  ['-B', '-c', code, ...args], { cwd: worker, encoding: 'utf8' });

test('contact sheet is pinned, explicitly granted, and validates both sides of the launcher', () => {
  assert.equal(COMPUTE_TEMPLATES[sheet.id], sheet);
  assert.equal(sheet.maxRuntimeSec, 1800);
  assert.ok(!DEFAULT_TERMS.templates.includes(sheet.templateKey));
  assert.ok(INVITE_TEMPLATES.everything.terms.templates.includes(sheet.templateKey));
  assert.match(TEMPLATE_LABELS[sheet.templateKey], /contact sheet/);
  assert.match(TEMPLATE_ABILITIES[sheet.templateKey], /contact sheet/);
  assert.match(sheet.describeForApproval(cameras).what, /C, A, B/);
  const pin = JSON.parse(readFileSync(join(worker, 'templates.json'))).find(p => p.id === sheet.templateKey);
  assert.deepEqual(pin, { id: sheet.templateKey, script: sheet.scriptFile,
    files: ['contact_sheet.py', 'template_common.py', 'scene_guard.py'], maxRuntimeSec: 1800 });
  const valid = [frames, cameras, { ...frames, frames: Array(16).fill(-1048574), resolution: [1024, 1024], device: 'OPTIX' }];
  const invalid = [{ ...frames, cameras: [] }, { ...frames, frames: [] }, { ...frames, frames: Array(17).fill(1) },
    { ...frames, frames: [1048575] }, { ...frames, frames: [true] }, { ...cameras, cameras: ['../Camera'] },
    { ...frames, source: 'other' }, { ...frames, resolution: [1025, 4] }, { ...frames, samples: 65 },
    { ...frames, resolution: [3, 4] }, { ...frames, device: null }, { ...frames, script: 'custom.py' }];
  for (const params of invalid) assert.throws(() => sheet.validateParams(params), { code: 'invalid_params' });
  const output = python(`
import contact_sheet as s, scene_guard, sys, json
results = []
for p in json.loads(sys.argv[1]):
    try:
        val = s.validate(dict(p, inDir='in', outDir='out'))
        del val['inDir'], val['outDir']
        results.append(val)
    except scene_guard.GuardError:
        results.append(None)
print(json.dumps(results))`, JSON.stringify([...valid, ...invalid]));
  assert.deepEqual(JSON.parse(output), [...valid.map(sheet.validateParams), ...invalid.map(() => null)]);
});

for (const params of [frames, cameras]) test('fixture tiles from ' + params.source + ' preserve order and package as one sheet and manifest', async t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-contact-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outDir = join(root, 'out');
  mkdirSync(outDir);
  const code = `
import json, struct, sys
from types import SimpleNamespace as N
import contact_sheet as s
p = json.loads(sys.argv[1])
objects = {name: N(type="CAMERA", name=name) for name in ["A","B","C"]}
scene = N(objects=objects, render=N(image_settings=N()), cycles=N())
scene.frame_set = lambda n: setattr(scene, "frame", n)
def render(write_still):
    assert write_still and scene.cycles.samples == p["samples"] and scene.cycles.device == "CPU"
    assert scene.cycles.use_layer_samples == "IGNORE"
    v = scene.frame if p["source"] == "frames" else ord(scene.camera.name)-64
    with open(scene.render.filepath, "wb") as dest:
        dest.write(struct.pack("<BBB9xHHBB",0,0,2,4,4,24,0) + bytes([0,0,v])*8 + bytes([0,v,0])*8)
sys.modules["bpy"] = N(context=N(scene=scene), ops=N(render=N(render=render)))
s.common.guard_scene = lambda *a: None
s.common.reroute_file_outputs = lambda *a: []
sys.argv = ["blender", "--", sys.argv[1]]
s.main()
`;
  const argv = sheet.buildArgv(params, { dirs: { in: root, out: outDir }, scriptPath: sheet.scriptFile });
  assert.equal(sheet.parseResult(python(code, argv[7])).ok, true);
  assert.deepEqual(readdirSync(outDir).sort(), ['manifest.json', 'sheet.png']);
  const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json')));
  assert.deepEqual(manifest.tiles, params[params.source].map((value, i) => ({
    [params.source === 'frames' ? 'frame' : 'camera']: value, x: (i % 2) * 4, y: Math.floor(i / 2) * 4 })));
  const png = readFileSync(join(outDir, 'sheet.png'));
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [8, 8]);
  const pixels = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const value = [[3, 1], [2, 0]][Math.floor(y / 4)][Math.floor(x / 4)];
      const offset = 25 * y + 1 + 3 * x;
      assert.deepEqual([...pixels.subarray(offset, offset + 3)], y % 4 < 2 ? [0, value, 0] : [value, 0, 0]);
    }
  }
  writeFileSync(join(outDir, 'extra.txt'), 'extra');
  const opts = { outDir, artifactsDir: join(root, 'artifacts'), expected: sheet.expectedOutputs(), freeze: false };
  const result = await packageOutputs(opts);
  assert.deepEqual(result.manifest.map(f => f.name), ['manifest.json', 'sheet.png']);
  assert.equal(result.rejected[0].name, 'extra.txt');
  unlinkSync(join(outDir, 'sheet.png'));
  await assert.rejects(packageOutputs({ ...opts, artifactsDir: join(root, 'missing') }), { code: 'incomplete_output' });
});
