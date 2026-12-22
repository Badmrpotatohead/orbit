import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { analyzeFiles, analyzeRepository, classifyFindings, collectSourceFiles, recordTruthSurfaceConcerns } from '../scripts/performance-hotpath-gate.mjs';
import { generateTruthSurfaceInventory } from '../scripts/generate-truth-surface-inventory.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_ROOT = 'tests/fixtures/performance-hotpath-gate';
const provenance = JSON.parse(readFileSync(path.join(ROOT, FIXTURE_ROOT, 'provenance.json'), 'utf8')).fixtures;

const EXPECTED_RULES = new Map([
  ['write-on-read-path.js', 'write-on-read-path'],
  ['unbounded-needs-you-query.js', 'unbounded-query'],
  ['unmemoized-scrypt.js', 'sync-work-proportional-to-count'],
  ['unthrottled-poll-sweep.js', 'subprocess-in-proportional-loop'],
  ['unthrottled-startup-sweep.js', 'subprocess-in-proportional-loop'],
  ['transitive-reconcile-fanout.js', 'subprocess-in-proportional-loop'],
]);

test('all six shipped regressions are rejected from provenance-tagged fixtures', () => {
  assert.equal(provenance.length, 6);
  for (const fixture of provenance) {
    const result = analyzeFiles([`${FIXTURE_ROOT}/${fixture.file}`]);
    const rule = EXPECTED_RULES.get(fixture.file);
    assert.ok(rule, `fixture ${fixture.file} has an expected gate rule`);
    assert.ok(result.findings.some((finding) => finding.rule === rule), `${fixture.file} must trigger ${rule}`);
  }
});

test('the reconciler regression is caught through the transitive route call graph', () => {
  const result = analyzeFiles([`${FIXTURE_ROOT}/transitive-reconcile-fanout.js`]);
  const finding = result.findings.find((candidate) => candidate.rule === 'subprocess-in-proportional-loop');
  assert.ok(finding);
  assert.ok(finding.path.length >= 3, `expected a transitive path, got ${finding.path.join(' -> ')}`);
  assert.match(finding.root.label, /^route:GET:/);
});

test('hot handlers are discovered structurally rather than from a route-name inventory', () => {
  const gateSource = readFileSync(path.join(ROOT, 'scripts/performance-hotpath-gate.mjs'), 'utf8');
  assert.doesNotMatch(gateSource, /\/api\/needs-you|\/credits|\/vault/);
  const result = analyzeFiles([`${FIXTURE_ROOT}/unbounded-needs-you-query.js`]);
  assert.equal(result.metrics.routesScanned, 1);
  assert.equal(result.findings[0]?.root.kind, 'request');
});

test('#7110 a filtered row-materializing timer query still requires LIMIT', () => {
  const result = analyzeFiles([`${FIXTURE_ROOT}/filtered-unbounded-poll-query.js`]);
  const finding = result.findings.find((candidate) => candidate.rule === 'unbounded-query');
  assert.ok(finding, 'WHERE without LIMIT must not exempt a recurring sweep');
  assert.equal(finding.root.kind, 'poll');
  assert.match(finding.detail, /WHERE but no LIMIT/);
});

test('Apollo context uses the shared bounded active-summary query instead of per-project history scans', () => {
  const serverSource = readFileSync(path.join(ROOT, 'src', 'server.js'), 'utf8');
  const start = serverSource.indexOf('async function buildApolloSystemPrompt');
  const end = serverSource.indexOf("app.get('/api/apollo/context'", start);
  assert.ok(start > 0 && end > start, 'Apollo context assembly block must exist');
  const contextBlock = serverSource.slice(start, end);
  assert.doesNotMatch(contextBlock, /getQueueAll\s*\(/, 'Apollo context must never materialize project history');
  assert.match(contextBlock, /getApolloActiveQueueSummary\s*\(/, 'Apollo context must use the shared active projection');
  assert.equal((contextBlock.match(/getApolloActiveQueueSummary\s*\(/g) || []).length, 1,
    'one shared projection must serve both all-project rows and the active-project count');

  const queueSource = readFileSync(path.join(ROOT, 'src', 'queue.js'), 'utf8');
  const queryStart = queueSource.indexOf('export function getApolloActiveQueueSummaryWithDb');
  const queryEnd = queueSource.indexOf('\nexport function ', queryStart + 20);
  assert.ok(queryStart > 0 && queryEnd > queryStart, 'shared Apollo queue query must be exported');
  const queryBlock = queueSource.slice(queryStart, queryEnd);
  assert.match(queryBlock, /SELECT\s+id\s*,\s*project\s*,\s*status\s*,/i);
  assert.match(queryBlock, /status\s+IN\s*\(/i);
  assert.match(queryBlock, /LIMIT\s+\?/i);
  assert.doesNotMatch(queryBlock, /SELECT\s+\*/i);
});

test('fixture needles are present in each real hotfix parent when historical objects are available', (t) => {
  for (const fixture of provenance) {
    const available = spawnSync('git', ['cat-file', '-e', `${fixture.parent}^{commit}`], { cwd: ROOT, encoding: 'utf8' });
    if (available.status !== 0) {
      t.diagnostic(`history object ${fixture.parent} unavailable in this checkout; fixture provenance remains pinned`);
      continue;
    }
    const source = execFileSync('git', ['show', `${fixture.parent}:${fixture.sourcePath}`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    assert.ok(source.includes(fixture.needle), `${fixture.file} needle must exist in ${fixture.parent}:${fixture.sourcePath}`);
    const parent = execFileSync('git', ['rev-parse', `${fixture.hotfix}^`], { cwd: ROOT, encoding: 'utf8' }).trim();
    assert.equal(parent, fixture.parent, `${fixture.parent} must be the first parent of ${fixture.hotfix}`);
  }
});

test('the fixed current tree passes with a measured zero post-allowlist false-positive rate', () => {
  const result = analyzeRepository();
  assert.deepEqual(result.findings, []);
  assert.ok(result.metrics.routesScanned > 0);
  assert.equal(result.metrics.flaggedRouteRoots, 0);
  assert.equal(result.metrics.falsePositiveRate, 0);
  assert.ok(result.metrics.candidateRouteRoots < 30, `candidate noise unexpectedly grew to ${result.metrics.candidateRouteRoots} routes`);
  tlog(`routes=${result.metrics.routesScanned} candidates=${result.metrics.candidateRouteRoots} allowlisted=${result.metrics.allowlistedRouteRoots} false_positive_rate=0.00%`);
});

test('baseline comparison separates new findings from pre-existing debt', () => {
  const preExisting = analyzeFiles([`${FIXTURE_ROOT}/unthrottled-poll-sweep.js`]).findings[0];
  const newlyIntroduced = analyzeFiles([`${FIXTURE_ROOT}/transitive-reconcile-fanout.js`]).findings[0];
  const classified = classifyFindings([preExisting, newlyIntroduced], [preExisting]);
  assert.deepEqual(classified.preExistingFindings.map((finding) => finding.fingerprint), [preExisting.fingerprint]);
  assert.deepEqual(classified.newFindings.map((finding) => finding.fingerprint), [newlyIntroduced.fingerprint]);
});

test('truth-surface Git and completion-log checks detect by default and can warn during pre-commit migration', () => {
  const result = analyzeFiles([`${FIXTURE_ROOT}/truth-surface-advisories.js`]);
  assert.equal(result.findings.length, 2);
  assert.deepEqual(result.findings.map((finding) => finding.rule).sort(), [
    'completion-log-runtime-read',
    'direct-git-invocation',
  ]);
  const warned = analyzeFiles([`${FIXTURE_ROOT}/truth-surface-advisories.js`], { warnTruthSurface: true });
  assert.deepEqual(warned.findings, []);
  assert.equal(warned.advisories.length, 2);
  assert.ok(warned.advisories.some((finding) => finding.fingerprint.startsWith('direct-git|request|')));
  assert.ok(warned.advisories.some((finding) => finding.fingerprint.startsWith('completion-log-read|poll|')));
  assert.ok(!warned.advisories.some((finding) => finding.detail.includes('runGitInWorker')),
    'the sanctioned worker path must not be reported');
});

test('truth-surface inventory fingerprints remain byte-identical to gate findings for shared reachable callsites', () => {
  const files = collectSourceFiles().filter((file) => !/(?:^|\/)(?:tests?\/|[^/]+\.test\.)/i.test(file));
  const inventory = generateTruthSurfaceInventory(files);
  const gate = analyzeFiles(files, { includeTruthSurfaceInventory: false });
  const keyFor = (item) => `${item.fingerprintRule || item.kind}|${item.sink?.file || item.file}|${item.sink?.function || item.function}`;
  const fingerprintsByCallsite = (items) => items.reduce((map, item) => {
    const key = keyFor(item);
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(item.fingerprint);
    return map;
  }, new Map());
  const inventoryByCallsite = fingerprintsByCallsite(inventory.entries.filter((entry) => entry.rootKind !== 'unreachable'));
  const gateByCallsite = fingerprintsByCallsite(gate.rawFindings
    .filter((finding) => finding.fingerprintRule === 'direct-git' || finding.fingerprintRule === 'completion-log-read'));
  const sharedCallsites = [...gateByCallsite.keys()].filter((key) => inventoryByCallsite.has(key));
  assert.ok(sharedCallsites.length > 0, 'the parity assertion must exercise shared truth-surface callsites');
  for (const key of sharedCallsites) {
    assert.deepEqual([...inventoryByCallsite.get(key)].sort(), [...gateByCallsite.get(key)].sort(),
      `inventory and gate fingerprints drifted at ${key}`);
  }
});

test('literal dispatcher arguments traverse only their selected tool branch', () => {
  const result = analyzeFiles([`${FIXTURE_ROOT}/literal-dispatch.js`]);
  assert.equal(result.findings.filter((finding) => finding.root.label === 'route:GET:/handoffs/open').length, 0);
  assert.ok(result.findings.some((finding) => finding.root.label === 'route:GET:/direct-git' && finding.rule === 'direct-git-invocation'));
});

test('CI ratchet records unowned truth-surface findings and reports expired temporary migrations', async () => {
  const fixtureRoot = mkdtempSync(path.join(tmpdir(), 'orbit-performance-ratchet-'));
  try {
    const sourceDir = path.join(fixtureRoot, 'src');
    const routePath = path.join(sourceDir, 'route.js');
    const allowlistPath = path.join(fixtureRoot, 'performance-hotpath-allowlist.json');
    mkdirSync(sourceDir);
    writeFileSync(routePath, "import { execSync } from 'node:child_process';\nconst app = { get() {} };\napp.get('/ratchet', () => execSync('git status'));\n");
    writeFileSync(allowlistPath, '{"entries":[]}\n');
    const run = () => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'performance-hotpath-gate.mjs'), '--all'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, ORBIT_PERFORMANCE_REPO_ROOT: fixtureRoot },
    });
    const unowned = run();
    assert.equal(unowned.status, 0, 'an unowned direct git route must proceed after recording');
    assert.match(unowned.stderr, /RECORDED NEW/);
    const fingerprint = /allowlist fingerprint: (.+)/.exec(unowned.stderr)?.[1];
    assert.ok(fingerprint, unowned.stderr);
    const captured = [];
    const detected = analyzeFiles([routePath], { allowlistPath });
    const concernResult = await recordTruthSurfaceConcerns(detected.findings, [], {
      rowId: 6344,
      queueApi: {
        initQueue() {},
        clearOperatorConcern() { return { ok: true, changed: false }; },
        recordOperatorConcern(rowId, kind, message) { captured.push({ rowId, kind, message }); return { ok: true }; },
      },
    });
    assert.deepEqual(concernResult, { recorded: true, rowId: 6344 });
    assert.equal(captured[0].rowId, 6344);
    assert.equal(captured[0].kind, 'performance-hotpath-truth-surface');
    const concern = captured[0].message;
    assert.equal(concern.evidence.findings[0].fingerprint, detected.findings[0].fingerprint);
    assert.equal(concern.evidence.findings[0].root, 'route:GET:/ratchet');
    const temporary = {
      fingerprint,
      reason: 'Test-only owned migration exception.',
      reviewedBy: 'Prompt #6229 test',
      kind: 'migration_temporary',
      owner: 'Prompt #6229',
      expires: '#6230',
    };
    writeFileSync(allowlistPath, `${JSON.stringify({ entries: [temporary] })}\n`);
    assert.equal(run().status, 0, 'a properly-owned temporary entry must pass CI');
    temporary.expires = '2000-01-01';
    writeFileSync(allowlistPath, `${JSON.stringify({ entries: [temporary] })}\n`);
    const expired = run();
    assert.equal(expired.status, 0, 'an expired temporary entry must proceed after recording');
    assert.match(expired.stderr, /expired on 2000-01-01/);
    assert.match(expired.stderr, /RECORDED NEW/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

function tlog(message) {
  process.stdout.write(`[performance-gate-metrics] ${message}\n`);
}
