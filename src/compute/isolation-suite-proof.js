/**
 * The hostile-scene suite's record on macOS and Linux (prompt #8624).
 *
 * On those platforms the execution boundary (dedicated user plus sandbox-exec,
 * or dedicated user plus bwrap) counts as proven only after
 * tests/compute-isolation/hostile-suite.test.mjs passed EVERY case on this
 * computer, against the installed launcher, with nothing skipped. The suite
 * writes this record only then. sharing.js reads it: without it (or when it no
 * longer matches the installed launcher) the computer's compute is advertised
 * to its owner only and never appears in anyone else's compute:nodes.
 *
 * Windows keeps its #8621/#8623 proof (launcher self-test plus probe) unchanged.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { orbitDir } from '../paths.js';

/** Platforms whose cross-account execution needs a full suite pass on this computer. */
export const SUITE_PROOF_PLATFORMS = Object.freeze(['darwin', 'linux']);

/** Every case the suite must have passed (ids are stable; the suite maps its tests to them). */
export const REQUIRED_SUITE_CASES = Object.freeze([
  'legitimate_render_retained',
  'native_selftest',
  'compromised_textblock',
  'compromised_driver',
  'compromised_freestyle',
  ...['blender.contact_sheet@1', 'blender.render_animation@1', 'blender.bake@1', 'blender.render_frame@1', 'blender.export_glb@1', 'blender.export_model@1', 'blender.turntable@1']
    .flatMap(template => ['freestyle', 'driver', 'osl', 'textblock'].map(feature => `guard_${feature}:${template}`)),
  ...['freestyle', 'driver', 'osl', 'textblock', 'fileoutput'].map(feature => `report_${feature}:blender.scene_check@1`),
  'write_outside_out:blender.scene_check@1',
  'file_output_reroute:blender.contact_sheet@1',
  'write_outside_out:blender.contact_sheet@1',
  'file_output_reroute:blender.render_animation@1',
  'write_outside_out:blender.render_animation@1',
  'file_output_reroute:blender.export_model@1',
  'write_outside_out:blender.export_model@1',
  ...['fbx', 'usd', 'obj'].map(format => 'legitimate_' + format + ':blender.export_model@1'),
  'file_output_reroute:blender.bake@1',
  'write_outside_out:blender.bake@1',
  'file_output_reroute:blender.render_frame@1',
  'file_output_reroute:blender.export_glb@1',
  'file_output_reroute:blender.turntable@1',
  'legitimate:blender.export_glb@1',
  'legitimate:blender.turntable@1',
  'gpu_render',
  'cancel_process_tree',
  'live_policy',
  'retained_closed',
]);

export function defaultSuiteProofPath() {
  return join(orbitDir, 'compute', 'isolation-suite.json');
}

export function readSuiteProof(path = defaultSuiteProofPath()) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

export function writeSuiteProof(record, path = defaultSuiteProofPath()) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * Whether `suite` proves the boundary for `platform` as currently installed
 * (`launcher`: the launcher's status — version, layer and config digest must
 * be the ones the suite ran against).
 */
export function suiteProves(suite, { platform, launcher = null } = {}) {
  if (!suite || typeof suite !== 'object') return { ok: false, reason: 'suite_not_run' };
  if (suite.platform !== platform) return { ok: false, reason: 'suite_other_platform' };
  if (suite.passed !== true || Number(suite.failed) !== 0 || Number(suite.skipped) !== 0) return { ok: false, reason: 'suite_not_passed' };
  const cases = suite.cases && typeof suite.cases === 'object' ? suite.cases : {};
  const missing = REQUIRED_SUITE_CASES.filter(id => cases[id] !== 'pass');
  if (missing.length) return { ok: false, reason: 'suite_not_passed', missing };
  if (!launcher || launcher.version !== suite.launcherVersion || launcher.layer !== suite.layer
    || (suite.configDigest && launcher.configDigest !== suite.configDigest)) {
    return { ok: false, reason: 'suite_stale' };
  }
  return { ok: true, reason: null };
}
