// ============================================================================
// Unit tests for the Sweep reviewer role (#4516).
//   • The spawn layer is STUBBED — no real Sweep repo, Playwright, or lanes.
//   • Clean envelope → grounded verdict; actionable == dispatchEligible:true.
//   • Context buckets (quarantined/accepted/info/reachability/needsReferences)
//     are never actionable.
//   • dispatchEligible absent → context + schema-mismatch warning (no
//     reimplemented eligibility).
//   • Dirty stdout (wrapper logs) → still parses one JSON object.
//   • Non-zero exit / unparseable stdout / timeout → operational error, no
//     fabricated verdict; timeout reports the child tree was killed.
//   • not-configured target (no slug / sweepEnabled false) → not-configured.
//   • Reviewer runs as a separate spawn/context from any builder.
// Run: node --test src/sweep-reviewer.test.js
// ============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  runReviewerCheck,
  resolveReviewerTarget,
  classifyEnvelope,
  parseCheckStdout,
  reviewerEnvelopePath,
  resolveSweepRepoPath,
  resolveSweepBrowsersPath,
  resolveSweepTargetRegistryFiles,
} from './sweep-reviewer.js';

const ARTIFACT_DIR = join(tmpdir(), 'orbit-sweep-reviewer-test');
const NOW = () => 1730000000000;

// A reviewer-enabled Orbit project: registered + surfaces with sweepEnabled +
// a concrete slug.
function enabledDeps({ slug = 'demo' } = {}) {
  return {
    getProject: (s) => (s === 'demo' ? { path: 'C:\\fake\\demo' } : (s === 'sweep' ? { path: 'C:\\fake\\Sweep' } : null)),
    loadSurfaces: () => ({ id: slug, slug, sweepEnabled: true }),
  };
}

// A stub spawn that returns a fixture without touching a real Sweep repo.
function stubSpawn(fixture) {
  const calls = [];
  const fn = async (opts) => { calls.push(opts); return fixture; };
  fn.calls = calls;
  return fn;
}

function envelope({ overall = 'fail', findings = [] } = {}) {
  return JSON.stringify({ target: 'demo', verdict: { overall, findings } });
}

// ── Clean envelope → grounded verdict ───────────────────────────────────────

test('clean stdout envelope → grounded verdict; actionable == dispatchEligible-true only', async () => {
  const stdout = envelope({
    overall: 'fail',
    findings: [
      { id: 'f1', severity: 'high', dispatchEligible: true },
      { id: 'f2', severity: 'critical', dispatchEligible: false, bucket: 'quarantined' },
      { id: 'f3', severity: 'high', dispatchEligible: false, bucket: 'accepted' },
    ],
  });
  const spawnImpl = stubSpawn({ ok: true, stdout, stderr: 'progress: lane 1/3\n', code: 0, signal: null, timedOut: false });
  const result = await runReviewerCheck({
    projectSlug: 'demo', ...enabledDeps(), spawnImpl, artifactDir: ARTIFACT_DIR, now: NOW,
  });

  assert.equal(result.ok, true);
  assert.equal(result.target, 'demo');
  assert.equal(result.overallVerdict, 'fail');
  assert.equal(result.actionable.length, 1);
  assert.equal(result.actionable[0].id, 'f1');
  // A high/critical severity finding that is NOT dispatchEligible is context.
  assert.equal(result.context.quarantined.length, 1);
  assert.equal(result.context.accepted.length, 1);
  assert.equal(result.warnings.length, 0);
  assert.ok(result.envelopePath && result.envelopePath.startsWith(ARTIFACT_DIR));
});

test('severity never implies eligibility — a critical finding without the flag is context', () => {
  const grounded = classifyEnvelope({
    verdict: { overall: 'fail', findings: [{ id: 'x', severity: 'critical', dispatchEligible: false, bucket: 'accepted' }] },
  });
  assert.equal(grounded.actionable.length, 0);
  assert.equal(grounded.context.accepted.length, 1);
});

// ── Context buckets ─────────────────────────────────────────────────────────

test('quarantined/accepted/info/reachability/needs-references route to context, never actionable', () => {
  const grounded = classifyEnvelope({
    verdict: {
      overall: 'fail',
      findings: [
        { id: 'q', dispatchEligible: false, bucket: 'quarantined' },
        { id: 'a', dispatchEligible: false, bucket: 'accepted' },
        { id: 'i', dispatchEligible: false, bucket: 'info-aggregate' },
        { id: 'r', dispatchEligible: false, bucket: 'reachability' },
        { id: 'n', dispatchEligible: false, bucket: 'needs-references' },
      ],
    },
  });
  assert.equal(grounded.actionable.length, 0);
  assert.equal(grounded.context.quarantined.length, 1);
  assert.equal(grounded.context.accepted.length, 1);
  assert.equal(grounded.context.info.length, 1);
  assert.equal(grounded.context.reachability.length, 1);
  assert.equal(grounded.context.needsReferences.length, 1);
  assert.equal(grounded.warnings.length, 0);
});

// ── Schema mismatch: dispatchEligible absent ────────────────────────────────

test('dispatchEligible absent → context + schema-mismatch warning, never actionable', () => {
  const grounded = classifyEnvelope({
    verdict: { overall: 'fail', findings: [{ id: 'nf', severity: 'high', bucket: 'info' }] },
  });
  assert.equal(grounded.actionable.length, 0);
  assert.equal(grounded.context.info.length, 1);
  assert.equal(grounded.warnings.length, 1);
  assert.match(grounded.warnings[0], /missing dispatchEligible/i);
});

// ── Dirty stdout ────────────────────────────────────────────────────────────

test('mixed/dirty stdout (wrapper logs around the object) still parses one JSON object', () => {
  const dirty = [
    '[wrapper] launching check…',
    'progress noise that is not json',
    JSON.stringify({ target: 'demo', verdict: { overall: 'pass', findings: [] } }),
    '[wrapper] done',
  ].join('\n');
  const parsed = parseCheckStdout(dirty);
  assert.ok(parsed);
  assert.equal(parsed.verdict.overall, 'pass');
});

test('empty / non-JSON stdout → null (no fabricated envelope)', () => {
  assert.equal(parseCheckStdout(''), null);
  assert.equal(parseCheckStdout('just some logs\nno json here'), null);
});

// ── Operational errors — never a fabricated verdict ─────────────────────────

test('check.js non-zero exit → operational error, no verdict/buckets', async () => {
  const spawnImpl = stubSpawn({ ok: true, stdout: 'partial garbage', stderr: 'boom', code: 2, signal: null, timedOut: false });
  const result = await runReviewerCheck({ projectSlug: 'demo', ...enabledDeps(), spawnImpl, artifactDir: ARTIFACT_DIR, now: NOW });
  assert.equal(result.ok, false);
  assert.equal(result.error.kind, 'check_failed');
  assert.equal(result.error.exitCode, 2);
  assert.equal(result.envelopePath, null);
  assert.equal(result.actionable, undefined);
  assert.equal(result.context, undefined);
});

test('unparseable stdout on a clean exit → operational error, no verdict', async () => {
  const spawnImpl = stubSpawn({ ok: true, stdout: 'not json at all', stderr: '', code: 0, signal: null, timedOut: false });
  const result = await runReviewerCheck({ projectSlug: 'demo', ...enabledDeps(), spawnImpl, artifactDir: ARTIFACT_DIR, now: NOW });
  assert.equal(result.ok, false);
  assert.equal(result.error.kind, 'unparseable_stdout');
  assert.equal(result.envelopePath, null);
});

test('timeout → operational error (kind:timeout), child tree killed, no fabricated pass', async () => {
  const spawnImpl = stubSpawn({ ok: true, stdout: '', stderr: 'hung', code: null, signal: 'SIGKILL', timedOut: true });
  const result = await runReviewerCheck({ projectSlug: 'demo', ...enabledDeps(), spawnImpl, artifactDir: ARTIFACT_DIR, now: NOW, timeoutMs: 1000 });
  assert.equal(result.ok, false);
  assert.equal(result.error.kind, 'timeout');
  assert.match(result.error.message, /child tree killed/i);
  assert.equal(result.envelopePath, null);
});

test('sweep repo missing → operational error, never a verdict', async () => {
  const spawnImpl = stubSpawn({ ok: false, missing: true, checkPath: 'C:\\fake\\Sweep\\harness\\check.js' });
  const result = await runReviewerCheck({ projectSlug: 'demo', ...enabledDeps(), spawnImpl, artifactDir: ARTIFACT_DIR, now: NOW });
  assert.equal(result.ok, false);
  assert.equal(result.error.kind, 'sweep_repo_missing');
});

// ── Not-configured ──────────────────────────────────────────────────────────

test('sweepEnabled false → not-configured (no spawn attempted)', async () => {
  const spawnImpl = stubSpawn({ ok: true, stdout: envelope(), stderr: '', code: 0, signal: null, timedOut: false });
  const result = await runReviewerCheck({
    projectSlug: 'demo',
    getProject: () => ({ path: 'C:\\fake\\demo' }),
    loadSurfaces: () => ({ id: 'demo', slug: 'demo', sweepEnabled: false }),
    spawnImpl, artifactDir: ARTIFACT_DIR, now: NOW,
  });
  assert.equal(result.ok, false);
  assert.equal(result.notConfigured, true);
  assert.equal(result.reason, 'sweep-not-enabled');
  assert.equal(spawnImpl.calls.length, 0, 'must not spawn a check for a non-reviewer target');
});

test('sweepEnabled true but no slug → not-configured (never guesses a slug from project name)', () => {
  const resolved = resolveReviewerTarget({
    projectSlug: 'demo',
    getProject: () => ({ path: 'C:\\fake\\demo' }),
    loadSurfaces: () => ({ sweepEnabled: true }), // no id, no slug
  });
  assert.equal(resolved.configured, false);
  assert.equal(resolved.reason, 'no-target-slug');
  assert.equal(resolved.sweepSlug, undefined);
});

test('unregistered project → not-configured', () => {
  const resolved = resolveReviewerTarget({ projectSlug: 'ghost', getProject: () => null, loadSurfaces: () => null });
  assert.equal(resolved.configured, false);
  assert.equal(resolved.reason, 'project-not-registered');
});

// ── Distinct reviewer context ───────────────────────────────────────────────

test('reviewer runs as a separate spawn/context — a fresh headless check per call, cwd = Sweep repo', async () => {
  const stdout = envelope({ overall: 'pass', findings: [] });
  const spawnImpl = stubSpawn({ ok: true, stdout, stderr: '', code: 0, signal: null, timedOut: false });
  const deps = enabledDeps();

  const r1 = await runReviewerCheck({ projectSlug: 'demo', ...deps, spawnImpl, artifactDir: ARTIFACT_DIR, now: NOW });
  const r2 = await runReviewerCheck({ projectSlug: 'demo', ...deps, spawnImpl, artifactDir: ARTIFACT_DIR, now: NOW });

  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  // Two independent spawns — never a reused builder session.
  assert.equal(spawnImpl.calls.length, 2);
  for (const call of spawnImpl.calls) {
    assert.equal(call.sweepRepoPath, 'C:\\fake\\Sweep', 'check runs in the Sweep repo, not the target repo');
    assert.equal(call.sweepSlug, 'demo');
    // Envelope path is Orbit-owned, not inside the target repo.
    assert.ok(call.envelopePath.startsWith(ARTIFACT_DIR));
    assert.ok(!call.envelopePath.includes('demo\\'.replace('demo', 'fake\\demo')));
  }
});

test('envelope path is Orbit-owned and never inside the target repo', () => {
  const p = reviewerEnvelopePath({ sweepSlug: 'demo', artifactDir: ARTIFACT_DIR, now: NOW });
  assert.ok(p.startsWith(ARTIFACT_DIR));
  assert.ok(!p.includes('fake\\demo'));
  assert.match(p, /demo-1730000000000\.json$/);
});

// ── #4707 resolver precedence: provisioned userData > config > (bundled) ─────

test('resolveSweepRepoPath: provisioned userData/sweep-tools (has node_modules) wins over config path', () => {
  const toolsDir = join(tmpdir(), 'orbit-sweep-tools-provisioned');
  const loadConfigFn = () => ({ sweep: { toolsDir } });
  // node_modules present at the provisioned dir → precedence 1 returns it.
  const p = resolveSweepRepoPath({
    getProject: () => ({ path: 'C:\\fake\\Sweep' }),
    loadConfigFn,
    existsFn: (candidate) => candidate === join(toolsDir, 'node_modules'),
  });
  assert.equal(p, toolsDir, 'provisioned install with node_modules must win over the config project path');
});

test('resolveSweepRepoPath: falls back to config project path when userData install is not provisioned', () => {
  const toolsDir = join(tmpdir(), 'orbit-sweep-tools-empty');
  const loadConfigFn = () => ({ sweep: { toolsDir } });
  // No node_modules anywhere → precedence 1 skipped, precedence 2 (config) used.
  const p = resolveSweepRepoPath({
    getProject: () => ({ path: 'C:\\fake\\Sweep' }),
    loadConfigFn,
    existsFn: () => false,
  });
  assert.equal(p, 'C:\\fake\\Sweep', 'unprovisioned userData install must not shadow the config path');
});

test('resolveSweepRepoPath: never returns the hardcoded install path in packaged builds', () => {
  // No cfg.sweep, no registered project → dev hardcoded path is only reachable
  // when process.resourcesPath is absent (dev). This asserts the config path is
  // preferred and the resolver does not fabricate the old C:\Sivants Projects path.
  const p = resolveSweepRepoPath({
    getProject: () => ({ path: '/opt/registered/sweep' }),
    loadConfigFn: () => ({}),
    existsFn: () => false,
  });
  assert.equal(p, '/opt/registered/sweep');
});

test('#8021 — resolveSweepTargetRegistryFiles: the registered Sweep copy\'s generated targets registry', () => {
  const sweepRoot = join(tmpdir(), 'orbit-registered-sweep');
  const files = resolveSweepTargetRegistryFiles({
    getProject: (slug) => (slug === 'sweep' ? { path: sweepRoot } : null),
    loadConfigFn: () => ({}),
  });
  // resolveSweepRepoPath and the registered project name the same copy: listed once.
  assert.deepEqual(files, [join(sweepRoot, 'config', 'targets.generated.json')]);
});

test('resolveSweepBrowsersPath: reads the persisted per-user chromium cache from config', () => {
  const browsersPath = join(tmpdir(), 'orbit-ms-playwright');
  assert.equal(resolveSweepBrowsersPath({ loadConfigFn: () => ({ sweep: { browsersPath } }) }), browsersPath);
  assert.equal(resolveSweepBrowsersPath({ loadConfigFn: () => ({}) }), '', 'absent config → empty (no PLAYWRIGHT_BROWSERS_PATH forced)');
});

// ── #4707 readiness gate: capture on an unprovisioned copy is a clear error ──

test('runReviewerCheck: unprovisioned Sweep copy → sweep_not_provisioned operational error, never a verdict', async () => {
  const spawnImpl = async ({ sweepRepoPath }) => ({ ok: false, notProvisioned: true, sweepRepoPath });
  const deps = enabledDeps();
  const r = await runReviewerCheck({ projectSlug: 'demo', ...deps, spawnImpl, artifactDir: ARTIFACT_DIR, now: NOW });
  assert.equal(r.ok, false);
  assert.equal(r.error.kind, 'sweep_not_provisioned');
  assert.equal(r.target, 'demo');
  assert.ok(!r.verdict, 'a not-provisioned check must never fabricate a verdict');
});
