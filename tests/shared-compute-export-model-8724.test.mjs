import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as model from '../src/jobs/templates/blender-export-model.js';
import { COMPUTE_TEMPLATES } from '../src/compute/job-definition.js';
import { DEFAULT_TERMS, INVITE_TEMPLATES } from '../src/compute/grant-actions.js';
import { TEMPLATE_LABELS } from '../src/compute/sharing-wording.js';
import { packageOutputs } from '../src/compute/packaging.js';

const workerDir = join(import.meta.dirname, '../src/jobs/templates/blender');
test('node and worker accept only the fixed model formats and bounded export options', () => {
  const valid = ['fbx', 'usd', 'obj'].map(format => ({ format, objects: ['Tree', 'Base'], apply_modifiers: false, texture_max: 16 }));
  const invalid = [{}, { format: 'usdz' }, { format: '../fbx' }, ...[
    { script: 'other.py' }, { draco: true }, { texture_max: 4097 }, { objects: ['x', 'x'] },
    { apply_modifiers: null }, { objects: null }, { objects: ['a/b'] },
  ].map(p => ({ format: 'fbx', ...p }))];
  for (const p of invalid) assert.throws(() => model.validateParams(p), { code: 'invalid_params' });
  const code = [
    'import json, sys, export_model, scene_guard',
    'for p in json.load(sys.stdin):',
    '    try: print(json.dumps(export_model.validate(dict(p, inDir="in", outDir="out"))))',
    '    except scene_guard.GuardError: print("null")',
  ].join('\n');
  const output = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', code],
    { cwd: workerDir, input: JSON.stringify([...valid, ...invalid]), encoding: 'utf8' });
  assert.deepEqual(output.trim().split(/\r?\n/).map(row => JSON.parse(row)),
    [...valid.map(p => ({ ...model.validateParams(p), inDir: 'in', outDir: 'out' })), ...invalid.map(() => null)]);
});

test('the installed model export has explicit grant and approval wording', () => {
  assert.equal(COMPUTE_TEMPLATES[model.id], model);
  assert.ok(!DEFAULT_TERMS.templates.includes(model.templateKey));
  assert.ok(INVITE_TEMPLATES.everything.terms.templates.includes(model.templateKey));
  assert.match(TEMPLATE_LABELS[model.templateKey], /FBX.*USD.*OBJ/);
  assert.match(model.describeForApproval({format: 'usd', objects: ['Tree']}).what, /1 object.*USD/);
  const pin = JSON.parse(readFileSync(join(workerDir, 'templates.json'))).find(p => p.id === model.templateKey);
  assert.equal(pin.script, model.scriptFile);
  for (const dependency of ['export_model.py', 'export_glb.py', 'scene_guard.py', 'template_common.py']) assert.ok(pin.files.includes(dependency));
});

test('each format packages exactly its model file', async t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-export-model-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  for (const [format, ext] of [['fbx', 'fbx'], ['usd', 'usdz'], ['obj', 'obj']]) {
    const outDir = join(root, format);
    mkdirSync(outDir);
    const name = 'model.' + ext;
    writeFileSync(join(outDir, name), 'model');
    writeFileSync(join(outDir, 'material.mtl'), 'unexpected');
    const expected = model.expectedOutputs({ format });
    assert.deepEqual(expected.names, [name]);
    const result = await packageOutputs({ outDir, expected, artifactsDir: outDir + '-artifacts', freeze: false });
    assert.deepEqual(result.manifest.map(row => row.name), [name]);
  }
});

test('worker dispatches each fixed exporter and rejects a sidecar', t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-model-worker-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const code = [
    'import json, pathlib, sys, export_model as worker',
    'from types import SimpleNamespace as NS',
    'def record(op, **options):',
    '    assert op == fmt',
    '    if op == "fbx": assert options["embed_textures"] and not options["use_mesh_modifiers"] and not options["use_selection"]',
    '    if op == "obj": assert not options["export_materials"] and not options["apply_modifiers"] and not options["export_selected_objects"]',
    '    if op == "usd": assert not modifier.show_render and not options["selected_objects_only"]',
    '    pathlib.Path(options["filepath"]).write_bytes(b"test model")',
    '    return {"FINISHED"}',
    'modifier = NS(show_render=True)',
    'scene = NS(objects=[NS(modifiers=[modifier])])',
    'ops = NS(export_scene=NS(fbx=lambda **kw: record("fbx", **kw)), wm=NS(obj_export=lambda **kw: record("obj", **kw), usd_export=lambda **kw: record("usd", **kw)))',
    'sys.modules["bpy"] = NS(ops=ops, data=NS(images=[]), types=NS(bpy_prop_collection=list), context=NS(scene=scene), app=NS(version_string="test"))',
    'root = pathlib.Path(sys.argv[1])',
    'for case in ["fbx", "usd", "obj", "extra"]:',
    '    fmt = "obj" if case == "extra" else case',
    '    out = root / case',
    '    out.mkdir()',
    '    if case == "extra": (out / "extra.mtl").touch()',
    '    sys.argv = ["blender", "--", json.dumps(dict(format=fmt, apply_modifiers=False, outDir=str(out), inDir=str(root)))]',
    '    try: worker.main()',
    '    except SystemExit as e: assert e.code == (5 if case == "extra" else 0)',
  ].join('\n');
  const stdout = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', code, root],
    { cwd: workerDir, encoding: 'utf8' });
  const results = stdout.trim().split(/\r?\n/).map(line => model.parseResult(line));
  assert.deepEqual(results.map(r => r.output || r.code), ['model.fbx', 'model.usdz', 'model.obj', 'export_failed']);
});
