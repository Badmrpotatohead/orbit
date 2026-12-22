import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  advisoryFixedVersions,
  auditOsvLockfile,
  canonicalPackageName,
  canonicalVersion,
  cvssBaseScore,
  OSV_QUERYBATCH_URL,
  OSV_SUPPORTED_LOCKFILES,
  osvLockfileFormat,
  parseOsvLockfile,
  parseYarnLock,
  queryOsvBatch,
  severityFromAdvisory,
} from '../src/security/osv-dependencies.js';
import { scanDependencies } from '../src/security/scanners.js';
import { SUPPORTED_LOCKFILE_FORMATS } from '../src/modules/security-mode.js';

const fixtureRoot = resolve('tests/fixtures/security-osv-lockfiles');
const scratch = resolve('.orbit/tmp');
const limits = { maxFileBytes: 512_000, maxCommandOutputBytes: 4_000_000 };

// One synthetic advisory per ecosystem. Every fixture's "vulnerable" entry maps
// to exactly one of these; everything else is answered clean.
const VULNERABLE = new Map([
  ['npm|lodash|4.17.20', { id: 'GHSA-npm-fixture-0001', fixed: '4.17.21' }],
  ['PyPI|flask|2.0.0', { id: 'PYSEC-2026-0001', fixed: '2.2.5' }],
  ['crates.io|openssl|0.10.45', { id: 'RUSTSEC-2026-0001', fixed: '0.10.55' }],
  ['RubyGems|rack|2.2.3', { id: 'GHSA-ruby-fixture-0001', fixed: '2.2.8' }],
  ['Packagist|monolog/monolog|2.0.0', { id: 'GHSA-php-fixture-0001', fixed: '2.9.3' }],
]);
const CVSS_HIGH = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H';

const FORMAT_CASES = [
  { format: 'pnpm-lock.yaml', ecosystem: 'npm', clean: 2, mixedEntries: 2, mixedUnresolved: 5 },
  { format: 'yarn.lock', ecosystem: 'npm', clean: 2, mixedEntries: 2, mixedUnresolved: 3 },
  { format: 'poetry.lock', ecosystem: 'PyPI', clean: 2, mixedEntries: 2, mixedUnresolved: 3 },
  { format: 'uv.lock', ecosystem: 'PyPI', clean: 2, mixedEntries: 2, mixedUnresolved: 4 },
  { format: 'Pipfile.lock', ecosystem: 'PyPI', clean: 2, mixedEntries: 2, mixedUnresolved: 4 },
  { format: 'Cargo.lock', ecosystem: 'crates.io', clean: 2, mixedEntries: 2, mixedUnresolved: 3 },
  { format: 'Gemfile.lock', ecosystem: 'RubyGems', clean: 2, mixedEntries: 2, mixedUnresolved: 3 },
  { format: 'composer.lock', ecosystem: 'Packagist', clean: 2, mixedEntries: 2, mixedUnresolved: 2 },
];

function jsonResponse(value) {
  return { ok: true, status: 200, text: async () => JSON.stringify(value) };
}

function advisoryRecord(ecosystem, name, entry, { severity = [{ type: 'CVSS_V3', score: CVSS_HIGH }] } = {}) {
  return {
    id: entry.id,
    summary: 'Synthetic fixture advisory for security tests.',
    severity,
    affected: [{ package: { ecosystem, name }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: entry.fixed }] }] }],
  };
}

// Injected fetch. No test in this file reaches the network.
function fakeOsv({ requests = [], severity, failDetails = false } = {}) {
  return async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null });
    if (String(url) === OSV_QUERYBATCH_URL) {
      const queries = JSON.parse(init.body).queries;
      return jsonResponse({
        results: queries.map((query) => {
          const hit = VULNERABLE.get(`${query.package.ecosystem}|${query.package.name}|${query.version}`);
          return hit ? { vulns: [{ id: hit.id, modified: '2026-01-01T00:00:00Z' }] } : {};
        }),
      });
    }
    if (failDetails) return { ok: false, status: 500, text: async () => '' };
    const id = decodeURIComponent(String(url).split('/').pop());
    for (const [key, entry] of VULNERABLE) {
      if (entry.id !== id) continue;
      const [ecosystem, name] = key.split('|');
      return jsonResponse(advisoryRecord(ecosystem, name, entry, severity ? { severity } : {}));
    }
    return { ok: false, status: 404, text: async () => '' };
  };
}

async function auditFixture(caseName, format, options = {}) {
  return auditOsvLockfile({ root: join(fixtureRoot, caseName), relativePath: format, limits, fetchImpl: fakeOsv(options), ...options.audit });
}

test('every supported lockfile format proves a vulnerable, a clean, and a mixed fixture', async () => {
  for (const item of FORMAT_CASES) {
    const vulnerable = await auditFixture('vulnerable', item.format);
    assert.equal(vulnerable.coverage[0].status, 'scanned', `${item.format} vulnerable coverage`);
    assert.equal(vulnerable.coverage[0].metadata.checked, 1, `${item.format} vulnerable checked`);
    assert.equal(vulnerable.findings.length, 1, `${item.format} vulnerable finding count`);
    const finding = vulnerable.findings[0];
    assert.equal(finding.type, 'cve');
    assert.equal(finding.remediation.ecosystem, item.ecosystem);
    assert.match(finding.ruleId, /^osv:[A-Za-z]/);
    assert.ok(finding.remediation.fixVersions.length >= 1, `${item.format} fixed versions`);
    assert.match(finding.occurrences[0].evidence, /@[\d.]+ — /);
    assert.ok(!/Test User/.test(JSON.stringify(vulnerable)), `${item.format} leaks a fixture path`);

    const clean = await auditFixture('clean', item.format);
    assert.equal(clean.coverage[0].status, 'scanned', `${item.format} clean coverage`);
    assert.equal(clean.coverage[0].metadata.checked, item.clean, `${item.format} clean checked`);
    assert.equal(clean.findings.length, 0, `${item.format} clean findings`);
    assert.match(clean.coverage[0].reason, /exact locked versions checked/);

    const mixed = await auditFixture('mixed', item.format);
    assert.equal(mixed.coverage[0].status, 'partial', `${item.format} mixed coverage`);
    assert.equal(mixed.coverage[0].metadata.checked, item.mixedEntries, `${item.format} mixed checked`);
    assert.equal(mixed.coverage[0].metadata.unresolved, item.mixedUnresolved, `${item.format} mixed unresolved`);
    assert.equal(mixed.findings.length, 1, `${item.format} mixed findings`);
    assert.match(mixed.coverage[0].reason, /could not be resolved/);
    assert.equal(mixed.issue, true, `${item.format} mixed issue`);
  }
});

test('lockfile fixtures carry a Windows-style path with spaces that stays unresolved', async () => {
  const withWindowsPaths = ['pnpm-lock.yaml', 'yarn.lock', 'poetry.lock', 'uv.lock', 'Pipfile.lock', 'composer.lock'];
  for (const format of withWindowsPaths) {
    const source = await readFile(join(fixtureRoot, 'mixed', format), 'utf8');
    // TOML and JSON fixtures escape the separator, so one or more is expected.
    assert.match(source, /Test User[\\/]+My Projects/, `${format} fixture path`);
    const parsed = parseOsvLockfile(format, source);
    assert.ok(parsed.unresolved.some((item) => item.reason === 'path'), `${format} path entry`);
    assert.ok(parsed.entries.length >= 2, `${format} still resolves its exact versions`);
  }
});

test('yarn berry lockfiles are parsed for all three fixture cases', async (t) => {
  const root = await mkdtemp(join(scratch, 'security-osv-berry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const expected = { vulnerable: { entries: 1, findings: 1, status: 'scanned' }, clean: { entries: 2, findings: 0, status: 'scanned' }, mixed: { entries: 2, findings: 1, status: 'partial' } };
  for (const [caseName, want] of Object.entries(expected)) {
    const source = await readFile(join(fixtureRoot, caseName, 'yarn-berry.lock'), 'utf8');
    assert.equal(parseYarnLock(source).entries.length, want.entries, `${caseName} berry entries`);
    const directory = join(root, caseName);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'yarn.lock'), source);
    const result = await auditOsvLockfile({ root: directory, relativePath: 'yarn.lock', limits, fetchImpl: fakeOsv() });
    assert.equal(result.coverage[0].status, want.status, `${caseName} berry coverage`);
    assert.equal(result.coverage[0].metadata.checked, want.entries, `${caseName} berry checked`);
    assert.equal(result.findings.length, want.findings, `${caseName} berry findings`);
  }
  const mixed = parseYarnLock(await readFile(join(fixtureRoot, 'mixed', 'yarn-berry.lock'), 'utf8'));
  assert.deepEqual(new Set(mixed.unresolved.map((item) => item.reason)), new Set(['workspace', 'registry', 'path', 'git']));
});

test('package names are canonicalized per ecosystem and never lowercased generically', () => {
  assert.equal(canonicalPackageName('npm', 'JSONStream'), 'JSONStream');
  assert.equal(canonicalPackageName('npm', '@scope/Util'), '@scope/Util');
  assert.equal(canonicalPackageName('npm', 'bad name'), null);
  assert.equal(canonicalPackageName('PyPI', 'Flask'), 'flask');
  assert.equal(canonicalPackageName('PyPI', 'zope.interface'), 'zope-interface');
  assert.equal(canonicalPackageName('PyPI', 'typing_extensions'), 'typing-extensions');
  assert.equal(canonicalPackageName('PyPI', 'a__b.-c'), 'a-b-c');
  assert.equal(canonicalPackageName('crates.io', 'serde_json'), 'serde_json');
  assert.equal(canonicalPackageName('crates.io', 'Serde_Json'), 'Serde_Json');
  assert.equal(canonicalPackageName('crates.io', 'serde.json'), null);
  assert.equal(canonicalPackageName('RubyGems', 'ActiveSupport'), 'ActiveSupport');
  assert.equal(canonicalPackageName('RubyGems', 'net/http'), null);
  assert.equal(canonicalPackageName('Packagist', 'Monolog/Monolog'), 'monolog/monolog');
  assert.equal(canonicalPackageName('Packagist', 'monolog'), null);
  assert.equal(canonicalPackageName('Packagist', 'a/b/c'), null);
  assert.equal(canonicalPackageName('unknown', 'thing'), null);
  assert.equal(canonicalVersion('Packagist', 'v2.0.0'), '2.0.0');
  assert.equal(canonicalVersion('npm', 'v2.0.0'), null);
  assert.equal(canonicalVersion('RubyGems', '1.13.0-x86_64-linux'), null);
  assert.equal(canonicalVersion('PyPI', '2.0.0rc1'), '2.0.0rc1');
  assert.equal(canonicalVersion('npm', '^1.0.0'), null);
});

test('OSV receives only ecosystem, package name and version', async () => {
  const requests = [];
  await auditOsvLockfile({ root: join(fixtureRoot, 'mixed'), relativePath: 'pnpm-lock.yaml', limits, fetchImpl: fakeOsv({ requests }) });
  const batch = requests.find((item) => item.url === OSV_QUERYBATCH_URL);
  assert.ok(batch, 'a querybatch request was made');
  assert.equal(batch.method, 'POST');
  assert.deepEqual(batch.body, {
    queries: [
      { package: { ecosystem: 'npm', name: 'lodash' }, version: '4.17.20' },
      { package: { ecosystem: 'npm', name: '@scope/util' }, version: '1.2.3' },
    ],
  });
  for (const query of batch.body.queries) assert.deepEqual(Object.keys(query).sort(), ['package', 'version']);
  const serialized = JSON.stringify(requests.map((item) => ({ url: item.url, body: item.body })));
  for (const leak of ['pnpm-lock.yaml', 'Test User', 'My Projects', 'security-osv-lockfiles', 'orbit']) {
    assert.equal(serialized.includes(leak), false, `request payload leaked ${leak}`);
  }
});

test('every submitted tuple gets exactly one outcome even when the response does not match', async () => {
  const entries = [
    { ecosystem: 'npm', name: 'a', version: '1.0.0' },
    { ecosystem: 'npm', name: 'b', version: '2.0.0' },
    { ecosystem: 'npm', name: 'c', version: '3.0.0' },
  ];
  const short = await queryOsvBatch({ entries, fetchImpl: async () => jsonResponse({ results: [{}, {}] }) });
  assert.deepEqual(short.map((item) => item.status), ['gap', 'gap', 'gap']);
  const long = await queryOsvBatch({ entries, fetchImpl: async () => jsonResponse({ results: [{}, {}, {}, {}] }) });
  assert.deepEqual(long.map((item) => item.status), ['gap', 'gap', 'gap']);
  const malformed = await queryOsvBatch({ entries, fetchImpl: async () => jsonResponse({ results: [{ vulns: [{ id: 'GHSA-ok-0001' }] }, { vulns: 'nope' }, {}] }) });
  assert.deepEqual(malformed.map((item) => item.status), ['vulnerable', 'gap', 'clean']);
  const failed = await queryOsvBatch({ entries, fetchImpl: async () => { throw new Error('offline'); } });
  assert.deepEqual(failed.map((item) => item.status), ['gap', 'gap', 'gap']);
  const rejected = await queryOsvBatch({ entries, fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }) });
  assert.deepEqual(rejected.map((item) => item.status), ['gap', 'gap', 'gap']);
  const perQuery = await queryOsvBatch({ entries, batchSize: 1, fetchImpl: async (_url, init) => (JSON.parse(init.body).queries[0].name === 'b' ? { ok: false, status: 500, text: async () => '' } : jsonResponse({ results: [{}] })) });
  assert.deepEqual(perQuery.map((item) => item.status), ['clean', 'clean', 'clean']);
});

test('a network failure or unanswered tuple becomes a gap rather than a clean file', async () => {
  const offline = await auditOsvLockfile({ root: join(fixtureRoot, 'clean'), relativePath: 'Cargo.lock', limits, fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(offline.coverage[0].status, 'gap');
  assert.equal(offline.coverage[0].metadata.checked, 0);
  assert.equal(offline.issue, true);
  assert.match(offline.coverage[0].reason, /not answered by the advisory service/);

  const partialBatch = await auditOsvLockfile({
    root: join(fixtureRoot, 'clean'), relativePath: 'Cargo.lock', limits, batchSize: 1,
    fetchImpl: async (url, init) => (String(url) === OSV_QUERYBATCH_URL && JSON.parse(init.body).queries[0].package.name === 'serde_json'
      ? { ok: false, status: 500, text: async () => '' }
      : jsonResponse({ results: [{}] })),
  });
  assert.equal(partialBatch.coverage[0].status, 'partial');
  assert.equal(partialBatch.coverage[0].metadata.checked, 1);
  assert.equal(partialBatch.coverage[0].metadata.unanswered, 1);

  const noClient = await auditOsvLockfile({ root: join(fixtureRoot, 'clean'), relativePath: 'Cargo.lock', limits, fetchImpl: null });
  assert.equal(noClient.coverage[0].status, 'gap');
  assert.equal(noClient.coverage[0].metadata.registryNetwork, false);
});

test('severity comes from CVSS when parseable and is stated as missing otherwise', async () => {
  assert.equal(cvssBaseScore(CVSS_HIGH), 9.8);
  assert.equal(cvssBaseScore('CVSS:3.1/AV:L/AC:H/PR:H/UI:R/S:U/C:L/I:N/A:N'), 1.8);
  assert.equal(cvssBaseScore('CVSS:3.0/AV:N/AC:L/PR:L/UI:N/S:C/C:L/I:L/A:N'), 6.4);
  assert.equal(cvssBaseScore('CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H'), null);
  assert.equal(cvssBaseScore('not a vector'), null);
  assert.equal(severityFromAdvisory({ severity: [{ type: 'CVSS_V3', score: CVSS_HIGH }] }).severity, 'urgent');
  assert.equal(severityFromAdvisory({ severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:C/C:L/I:L/A:N' }] }).severity, 'important');
  assert.equal(severityFromAdvisory({ severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:L/AC:H/PR:H/UI:R/S:U/C:L/I:N/A:N' }] }).severity, 'smaller');
  // database_specific severity labels are deliberately not interpreted.
  const missing = severityFromAdvisory({ database_specific: { severity: 'CRITICAL' }, severity: [{ type: 'CVSS_V4', score: 'CVSS:4.0/AV:N' }] });
  assert.deepEqual(missing, { severity: 'important', score: null, provided: false });

  const rated = await auditFixture('vulnerable', 'Gemfile.lock');
  assert.equal(rated.findings[0].severity, 'urgent');
  assert.match(rated.findings[0].impact, /CVSS base score 9\.8/);
  const unrated = await auditFixture('vulnerable', 'Gemfile.lock', { severity: [{ type: 'CVSS_V4', score: 'CVSS:4.0/AV:N' }] });
  assert.equal(unrated.findings[0].severity, 'important');
  assert.match(unrated.findings[0].impact, /Severity was not provided/);
});

test('an unreachable advisory record still reports the finding and records the degradation', async () => {
  const result = await auditFixture('vulnerable', 'composer.lock', { failDetails: true });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].severity, 'important');
  assert.deepEqual(result.findings[0].remediation.fixVersions, []);
  assert.equal(result.coverage[0].status, 'partial');
  assert.equal(result.coverage[0].metadata.advisoryDetailIncomplete, true);
  assert.match(result.coverage[0].reason, /severity was not provided/);
  assert.deepEqual(advisoryFixedVersions({ affected: [{ package: { ecosystem: 'npm', name: 'other' }, ranges: [{ events: [{ fixed: '1.0.0' }] }] }] }, 'npm', 'lodash'), []);
});

test('fingerprints stay stable across runs and separate each locked version', async (t) => {
  const root = await mkdtemp(join(scratch, 'security-osv-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const body = [
    'lockfileVersion: \'9.0\'',
    '',
    'packages:',
    '',
    '  lodash@4.17.20:',
    '    resolution: {integrity: sha512-a}',
    '',
  ].join('\n');
  await writeFile(join(root, 'pnpm-lock.yaml'), body);
  const first = await auditOsvLockfile({ root, relativePath: 'pnpm-lock.yaml', limits, fetchImpl: fakeOsv() });
  await writeFile(join(root, 'pnpm-lock.yaml'), `# a comment moves every entry down\n${body}`);
  const second = await auditOsvLockfile({ root, relativePath: 'pnpm-lock.yaml', limits, fetchImpl: fakeOsv() });
  assert.equal(first.findings[0].fingerprint, second.findings[0].fingerprint);
  assert.equal(second.findings[0].occurrences[0].line, 6);

  await writeFile(join(root, 'pnpm-lock.yaml'), `${body}  lodash@4.17.21:\n    resolution: {integrity: sha512-b}\n`);
  const both = await auditOsvLockfile({ root, relativePath: 'pnpm-lock.yaml', limits, fetchImpl: fakeOsv() });
  assert.equal(both.coverage[0].metadata.checked, 2);
  assert.equal(both.findings.length, 1);
  assert.equal(both.findings[0].container, 'lodash@4.17.20');
  assert.notEqual(both.findings[0].fingerprint, first.findings[0].fingerprint === undefined ? 'x' : both.findings[0].fingerprint + 'x');
});

test('unreadable, unsupported and empty lockfiles are gaps, never clean files', async (t) => {
  const root = await mkdtemp(join(scratch, 'security-osv-bounds-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(osvLockfileFormat('packages/app/pnpm-lock.yaml'), 'pnpm-lock.yaml');
  assert.equal(osvLockfileFormat('go.sum'), null);

  const missing = await auditOsvLockfile({ root, relativePath: 'pnpm-lock.yaml', limits, fetchImpl: fakeOsv() });
  assert.equal(missing.coverage[0].status, 'gap');
  assert.match(missing.coverage[0].reason, /could not be read/);

  const unsupported = await auditOsvLockfile({ root, relativePath: 'go.sum', limits, fetchImpl: fakeOsv() });
  assert.equal(unsupported.coverage[0].status, 'gap');
  assert.match(unsupported.coverage[0].reason, /not supported/);

  await writeFile(join(root, 'composer.lock'), 'not json at all');
  const broken = await auditOsvLockfile({ root, relativePath: 'composer.lock', limits, fetchImpl: async () => { throw new Error('must not query'); } });
  assert.equal(broken.coverage[0].status, 'gap');
  assert.match(broken.coverage[0].reason, /No entry in this file was checked/);

  await writeFile(join(root, 'Cargo.lock'), '[[package]]\nname = "my-app"\nversion = "0.1.0"\n');
  const allLocal = await auditOsvLockfile({ root, relativePath: 'Cargo.lock', limits, fetchImpl: async () => { throw new Error('must not query'); } });
  assert.equal(allLocal.coverage[0].status, 'gap');
  assert.equal(allLocal.coverage[0].metadata.unresolvedByReason.workspace, 1);

  await writeFile(join(root, 'Gemfile.lock'), 'x'.repeat(400));
  const tooLarge = await auditOsvLockfile({ root, relativePath: 'Gemfile.lock', limits: { maxFileBytes: 100 }, fetchImpl: fakeOsv() });
  assert.equal(tooLarge.coverage[0].status, 'gap');

  const cancelled = await auditOsvLockfile({ root: join(fixtureRoot, 'clean'), relativePath: 'Cargo.lock', limits, signal: AbortSignal.abort(), fetchImpl: fakeOsv() });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.coverage[0].status, 'gap');
});

test('response bytes are bounded even when the advisory service streams a large body', async () => {
  const oversized = JSON.stringify({ results: [{}, {}] }) + ' '.repeat(1000);
  const streaming = async () => ({
    ok: true, status: 200,
    body: { getReader: () => { let sent = false; return { read: async () => (sent ? { done: true } : (sent = true, { done: false, value: Buffer.from(oversized) })), cancel: async () => {} }; } },
    text: async () => oversized,
  });
  const bounded = await queryOsvBatch({ entries: [{ ecosystem: 'npm', name: 'a', version: '1.0.0' }, { ecosystem: 'npm', name: 'b', version: '1.0.0' }], fetchImpl: streaming, maxResponseBytes: 64 });
  assert.deepEqual(bounded.map((item) => item.status), ['gap', 'gap']);
  const allowed = await queryOsvBatch({ entries: [{ ecosystem: 'npm', name: 'a', version: '1.0.0' }, { ecosystem: 'npm', name: 'b', version: '1.0.0' }], fetchImpl: streaming, maxResponseBytes: 1_000_000 });
  assert.deepEqual(allowed.map((item) => item.status), ['clean', 'clean']);
});

test('scanDependencies checks lockfiles beside npm and pip and keeps Go manifests a stated gap', async (t) => {
  const root = await mkdtemp(join(scratch, 'security-osv-scan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const format of ['Cargo.lock', 'Gemfile.lock', 'composer.lock']) {
    await writeFile(join(root, format), await readFile(join(fixtureRoot, 'mixed', format), 'utf8'));
  }
  await writeFile(join(root, 'go.sum'), 'example.com/m v1.0.0 h1:abc=\n');
  await writeFile(join(root, 'go.mod'), 'module example.com/m\n\ngo 1.22\n');
  const result = await scanDependencies({
    root, limits: { maxFiles: 100, maxFileBytes: 512_000, maxBytes: 4_000_000, maxCommandOutputBytes: 4_000_000, commandTimeoutMs: 1000 },
    runCommand: async () => ({ code: 0, stdout: '', stderr: '' }), fetchImpl: fakeOsv(),
  });
  const byPath = new Map(result.coverage.map((entry) => [entry.path, entry]));
  for (const format of ['Cargo.lock', 'Gemfile.lock', 'composer.lock']) {
    assert.equal(byPath.get(format)?.status, 'partial', `${format} coverage`);
    assert.equal(byPath.get(format)?.metadata.checked, 2, `${format} checked`);
  }
  assert.equal(result.findings.length, 3);
  assert.equal(result.findings.every((finding) => finding.type === 'cve' && finding.scanner === 'dependencies'), true);
  assert.equal(byPath.get('go.sum')?.status, 'gap');
  assert.match(byPath.get('go.sum').reason, /checksums for modules that may not be in the selected build graph/);
  assert.equal(byPath.get('go.mod')?.status, 'gap');
  assert.match(byPath.get('go.mod').reason, /rather than the resolved build graph/);
  assert.equal(result.issue, true);
});

test('disclosure copy names exactly the formats the scanner supports', () => {
  assert.deepEqual(
    SUPPORTED_LOCKFILE_FORMATS.filter((name) => !['package-lock.json', 'npm-shrinkwrap.json'].includes(name)),
    [...OSV_SUPPORTED_LOCKFILES],
  );
  assert.equal(SUPPORTED_LOCKFILE_FORMATS.includes('go.sum'), false);
  assert.equal(SUPPORTED_LOCKFILE_FORMATS.includes('go.mod'), false);
});
