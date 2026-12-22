import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as bake from '../src/jobs/templates/blender-bake.js';
import { COMPUTE_TEMPLATES } from '../src/compute/job-definition.js';
import { packageOutputs } from '../src/compute/packaging.js';
import { DEFAULT_TERMS, INVITE_TEMPLATES } from '../src/compute/grant-actions.js';
import { TEMPLATE_LABELS } from '../src/compute/sharing-wording.js';
import { REQUIRED_SUITE_CASES, suiteProves } from '../src/compute/isolation-suite-proof.js';

const texture = { kind: 'texture', objects: ['Cube'] };
const cache = { kind: 'cache', frame_start: 1, frame_end: 360 };

test('bake validation agrees on the wire and inside Blender', () => {
  const good = [cache, texture, { ...texture, resolution: 4096, margin: 0 },
    { ...texture, objects: ['Z', 'A'], selected_to_active: true }];
  const bad = [null, {}, { ...cache, frame_end: 361 }, { ...cache, frame_end: 0 },
    { ...cache, objects: ['Cube'] }, { ...texture, script: 'user.py' }, { ...texture, resolution: 4097 },
    { ...texture, margin: 65 }, { ...texture, selected_to_active: true }, { ...texture, selected_to_active: null },
    { ...texture, objects: ['A', 'A'] }, { ...texture, objects: ['é'] }, { ...texture, objects: ['x/y'] },
    { ...texture, objects: Array.from({ length: 65 }, (_, i) => String(i)) }, { ...texture, bake_type: 'CUSTOM' }];
  const validated = good.map(bake.validateParams);
  for (const params of bad) assert.throws(() => bake.validateParams(params), { code: 'invalid_params' });
  for (const params of [{ ...texture, inDir: 'other' }, { ...cache, outDir: 'other' }]) assert.throws(() => bake.validateParams(params));
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const code = [
    'import json, sys, scene_guard',
    'rows = []',
    'for p in json.load(sys.stdin):',
    '    try:',
    '        args = dict(p, inDir="in", outDir="out") if isinstance(p, dict) else p',
    '        row = scene_guard.validate_bake_params(args)',
    '        del row["inDir"], row["outDir"]',
    '        rows.append(row)',
    '    except scene_guard.GuardError as err: rows.append(err.code)',
    'print(json.dumps(rows))',
  ].join('\n');
  const rows = execFileSync(python, ['-B', '-c', code], { cwd: join(import.meta.dirname, '../src/jobs/templates/blender'),
    input: JSON.stringify([...good, ...bad]), encoding: 'utf8' });
  assert.deepEqual(JSON.parse(rows), [...validated, ...bad.map(() => 'invalid_params')]);
});

test('every fixed Blender template refuses caller scripts and bake is pinned and opt-in', () => {
  for (const template of Object.values(COMPUTE_TEMPLATES).filter(t => t.tool === 'blender')) {
    assert.throws(() => template.validateParams({ ...(template === bake ? texture : {}), script: 'custom.py' }), /unknown param/);
  }
  const entries = JSON.parse(readFileSync(join(import.meta.dirname, '../src/jobs/templates/blender/templates.json')));
  const pin = entries.find(t => t.id === bake.templateKey);
  assert.deepEqual(pin.files, ['bake.py', 'scene_guard.py', 'template_common.py']);
  assert.equal(pin.maxRuntimeSec, 3600);
  assert.equal(COMPUTE_TEMPLATES[bake.id], bake);
  assert.equal(TEMPLATE_LABELS[bake.templateKey], 'Bake simulations and textures');
  assert.ok(INVITE_TEMPLATES.everything.terms.templates.includes(bake.templateKey));
  assert.ok(!DEFAULT_TERMS.templates.includes(bake.templateKey));
  for (const feature of ['guard_driver', 'guard_freestyle', 'guard_textblock', 'guard_osl', 'file_output_reroute', 'write_outside_out']) {
    const id = feature + ':' + bake.templateKey;
    assert.ok(REQUIRED_SUITE_CASES.includes(id));
    const cases = Object.fromEntries(REQUIRED_SUITE_CASES.map(key => [key, 'pass']));
    delete cases[id];
    assert.deepEqual(suiteProves({ platform: 'win32', passed: true, failed: 0, skipped: 0, cases }, { platform: 'win32' }).missing, [id]);
  }
});

test('cache packaging refuses missing, linked and oversized members', async t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-bake-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outDir = join(root, 'out');
  mkdirSync(outDir);
  const expected = bake.expectedOutputs(cache, { cacheFiles: 1 });
  assert.throws(() => bake.expectedOutputs(cache, { cacheFiles: 4097 }));
  assert.deepEqual(bake.expectedOutputs({ ...texture, objects: ['a', 'b'] }).names, ['bake-0.png', 'bake-1.png']);
  writeFileSync(join(root, 'outside'), 'outside');
  linkSync(join(root, 'outside'), join(outDir, 'cache-0.bin'));
  writeFileSync(join(outDir, 'manifest.json'), Buffer.alloc(expected.fileLimits['manifest.json'] + 1));
  await assert.rejects(packageOutputs({ expected, outDir, artifactsDir: join(root, 'artifacts'), freeze: false }), error => {
    assert.deepEqual(error.rejected.map(r => r.reason).sort(), ['file_too_large', 'hard_link']);
    return true;
  });
  rmSync(join(outDir, 'manifest.json'));
  rmSync(join(outDir, 'cache-0.bin'));
  writeFileSync(join(outDir, 'cache-0.bin'), 'data');
  await assert.rejects(packageOutputs({ expected, outDir, artifactsDir: join(root, 'incomplete'), freeze: false }), { code: 'incomplete_output' });
});
