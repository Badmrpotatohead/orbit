import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as check from '../src/jobs/templates/blender-scene-check.js';
import { COMPUTE_TEMPLATES } from '../src/compute/job-definition.js';
import { DEFAULT_TERMS, INVITE_TEMPLATES } from '../src/compute/grant-actions.js';
import { TEMPLATE_LABELS } from '../src/compute/sharing-wording.js';
import { packageOutputs } from '../src/compute/packaging.js';

const worker = join(import.meta.dirname, '../src/jobs/templates/blender');
function python(code, ...args) {
  return execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', code, ...args],
    { cwd: worker, encoding: 'utf8' });
}

test('scene check is pinned, explicitly granted, and accepts only report detail on both sides', () => {
  assert.equal(COMPUTE_TEMPLATES[check.id], check);
  assert.equal(check.maxRuntimeSec, 300);
  assert.ok(!DEFAULT_TERMS.templates.includes(check.templateKey));
  assert.ok(INVITE_TEMPLATES.everything.terms.templates.includes(check.templateKey));
  assert.match(TEMPLATE_LABELS[check.templateKey], /Inspect a scene/);
  assert.match(check.describeForApproval({detail: 'full'}).what, /full report/);
  const pin = JSON.parse(readFileSync(join(worker, 'templates.json'))).find(p => p.id === check.templateKey);
  assert.deepEqual(pin, { id: check.templateKey, maxRuntimeSec: 300, script: check.scriptFile,
    files: ['scene_check.py', 'template_common.py', 'scene_guard.py'] });
  const dirs = { in: 'in', out: 'out' };
  const argv = check.buildArgv({}, { dirs, scriptPath: check.scriptFile });
  assert.deepEqual(argv.slice(0, 7), ['--factory-startup', '--disable-autoexec', '-b', join('in', 'scene.blend'), '--python', check.scriptFile, '--']);
  assert.deepEqual(JSON.parse(argv[7]), { detail: 'summary', inDir: 'in', outDir: 'out' });
  const cases = [{}, { detail: 'full' }, { detail: 'summary' }, { detail: null }, { detail: ['full'] },
    { detail: 'debug' }, { script: 'caller.py' }];
  const expected = cases.map((params, index) => {
    if (index < 3) return check.validateParams(params).detail;
    assert.throws(() => check.validateParams(params), { code: 'invalid_params' });
    return null;
  });
  assert.deepEqual(JSON.parse(python(`
import json, sys, scene_check, scene_guard
result = []
for params in json.loads(sys.argv[1]):
    try: result.append(scene_check.validate(dict(params, inDir="in", outDir="out"))["detail"])
    except scene_guard.GuardError: result.append(None)
print(json.dumps(result))
`, JSON.stringify(cases))), expected);
});

test('read-only worker reports original metadata and only its report can be fetched', async t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-scene-check-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const out = join(root, 'out');
  mkdirSync(out);
  const code = `
import json, sys, scene_check
from pathlib import Path
from types import SimpleNamespace as N
root = Path(sys.argv[1])
render = N(engine="CYCLES", resolution_x=80, resolution_y=60, resolution_percentage=50, use_freestyle=True)
scene = N(name="Scene", render=render, frame_start=-1, frame_end=12, cycles=N(samples=16))
mod = N(type="CLOTH", name="Fabric")
obj = N(name="Flag", modifiers=[mod], particle_systems=[], field=None)
images = [N(name=str(i), size=(i, 2), packed_file=True) for i in range(1, 13)]
data = N(objects=[obj], meshes=[N(polygons=[N(loop_total=5)])], materials=[], images=images,
         scenes=[scene], texts=[N(name="notes.py", use_module=True)])
bpy = N(data=data, app=N(version_string="fixture"), context=N(scene=scene), types=N(bpy_prop_collection=list),
        utils=N(blend_paths=lambda **kw: [str(root / "absent.png")]))
sys.modules["bpy"] = bpy
assert len(scene_check.report(bpy, root, "full")["largestTextures"]) == 12
sys.argv = ["blender", "--", json.dumps({"inDir": str(root), "outDir": str(root / "out")})]
scene_check.main()
`;
  assert.equal(check.parseResult(python(code, root)).ok, true);
  assert.deepEqual(readdirSync(out), ['report.json']);
  const report = JSON.parse(readFileSync(join(out, 'report.json')));
  const cloth = { object: 'Flag', name: 'Fabric', type: 'CLOTH' };
  assert.deepEqual(report, { blenderVersion: 'fixture', counts: { objects: 1, meshes: 1, materials: 0 },
    triangleCount: 3, modifiers: [cloth], physicsSystems: [cloth], unresolvedAssetPaths: ['absent.png'],
    largestTextures: Array.from({length: 10}, (_, i) => ({name: String(12-i), width: 12-i, height: 2})),
    frameRange: [-1, 12], render: {engine: 'CYCLES', resolution: [80,60], resolutionPercentage: 50, samples: 16},
    scriptFeatures: ["freestyle (scene 'Scene')", "registered text block 'notes.py'"] });
  assert.throws(() => python(code, root), error => error.status === 5);
  writeFileSync(join(out, 'sidecar.txt'), 'unexpected');
  const result = await packageOutputs({ outDir: out, artifactsDir: join(root, 'artifacts'), expected: check.expectedOutputs(), freeze: false });
  assert.deepEqual(result.manifest.map(f => [f.name, f.mime]), [['report.json', 'application/json']]);
  assert.equal(result.rejected[0].name, 'sidecar.txt');
});
