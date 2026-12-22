import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

import { scanProject as scanProjectImpl } from '../src/security/scanners.js';
// Every ordinary fixture supplies an explicit empty fake Vault inventory.
const scanProject = input => scanProjectImpl({ knownSecretsResult: { status: 'ready', entries: [] }, ...input });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'orbit-security-scanner-'));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}
// npm is `npm` on POSIX but a direct Node/npm-cli.js (or npm.exe) invocation on
// Windows. Identify the audit by its fixed argv rather than the executable name.
const isNpmAuditCall = (call) => Array.isArray(call?.args) && call.args.includes('audit') && call.args.includes('--package-lock-only');
const npmAuditArgs = (call) => call.args.slice(call.args.indexOf('audit'));
function npmRunner({ audit = { auditReportVersion: 2, vulnerabilities: {}, metadata: {} }, code = 0, calls = [] } = {}) {
  return async ({ command, args, cwd, shell }) => {
    calls.push({ command, args, cwd, shell });
    if (command === 'semgrep' && args[0] === '--version') return { code: 1, stdout: '', stderr: 'missing' };
    if (isNpmAuditCall({ command, args })) return { code, stdout: JSON.stringify(audit), stderr: '' };
    return { code: 1, stdout: '', stderr: '' };
  };
}

test('finds every occurrence while masking evidence and keeping identity stable across line shifts', async () => {
  const f = await fixture();
  try {
    const token = 'AKIA7Q3M9Z2X6C8V4B1N';
    await writeFile(join(f.root, 'config.js'), `const first = '${token}';\nconst second = '${token}';\n`);
    const first = await scanProject({ project: { path: f.root }, root: f.root, runCommand: npmRunner() });
    const finding = first.findings.find((item) => item.ruleId === 'aws-access-key');
    assert.ok(finding);
    assert.equal(finding.occurrences.length, 2);
    assert.equal(finding.occurrences.some((item) => item.evidence.includes(token)), false);
    assert.match(finding.occurrences[0].evidence, /redacted/);
    const id = finding.fingerprint;
    await writeFile(join(f.root, 'config.js'), `// inserted line\n${await (await import('node:fs/promises')).readFile(join(f.root, 'config.js'), 'utf8')}`);
    const second = await scanProject({ project: { path: f.root }, root: f.root, runCommand: npmRunner() });
    assert.equal(second.findings.find((item) => item.ruleId === 'aws-access-key').fingerprint, id);
  } finally { await f.cleanup(); }
});

test('distinguishes different same-line secrets with stable non-secret evidence hashes', async () => {
  const f = await fixture();
  try {
    const firstToken = 'AKIA7Q3M9Z2X6C8V4B1N';
    const secondToken = 'AKIA6P8R2T4Y7U9W3D5F';
    await writeFile(join(f.root, 'config.js'), `const secrets = '${firstToken}', '${secondToken}';\n`);
    const first = await scanProject({ project: { path: f.root }, root: f.root, runCommand: npmRunner() });
    const finding = first.findings.find((item) => item.ruleId === 'aws-access-key');
    assert.ok(finding);
    assert.equal(finding.occurrences.length, 2);
    assert.notEqual(finding.occurrences[0].evidenceHash, finding.occurrences[1].evidenceHash);
    assert.equal(finding.occurrences.every((item) => !item.evidence.includes(firstToken) && !item.evidence.includes(secondToken)), true);
    const hashes = finding.occurrences.map((item) => item.evidenceHash);
    await writeFile(join(f.root, 'config.js'), `// inserted line\n${await (await import('node:fs/promises')).readFile(join(f.root, 'config.js'), 'utf8')}`);
    const second = await scanProject({ project: { path: f.root }, root: f.root, runCommand: npmRunner() });
    assert.deepEqual(second.findings.find((item) => item.ruleId === 'aws-access-key').occurrences.map((item) => item.evidenceHash), hashes);
  } finally { await f.cleanup(); }
});

test('malicious filenames are treated as data and never shell executed', async () => {
  const f = await fixture();
  try {
    const marker = join(f.root, 'created-by-injection');
    await writeFile(join(f.root, '$(touch created-by-injection)'), 'plain text');
    const calls = [];
    const result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: npmRunner({ calls }) });
    assert.equal(result.findings.length, 0);
    await assert.rejects(access(marker));
    assert.equal(calls.every((call) => call.shell === false), true);
  } finally { await f.cleanup(); }
});

test('quick scans exclude Git-ignored files and never promote redaction-only paths to findings', async () => {
  const f = await fixture();
  try {
    execFileSync('git', ['init', '-q'], { cwd: f.root });
    await writeFile(join(f.root, '.gitignore'), '.mcp.json\n*.exe\n.orbit/\n');
    await writeFile(join(f.root, '.mcp.json'), 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz1234\n');
    await writeFile(join(f.root, 'cloudflared.exe'), Buffer.alloc(600_000));
    await mkdir(join(f.root, 'node_modules', 'fixture'), { recursive: true });
    await writeFile(join(f.root, 'node_modules', 'fixture', 'credentials.js'), 'ignored dependency material\n');
    await writeFile(join(f.root, 'source.js'), 'export const ok = true;\n');
    const result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: npmRunner() });
    assert.equal(result.findings.some((finding) => finding.path === '.mcp.json' || finding.ruleId === 'orbit-path'), false);
    for (const ignored of ['.mcp.json', 'cloudflared.exe']) {
      assert.ok(result.coverage.some((entry) => entry.scanner === 'secrets' && entry.path === ignored && entry.status === 'not_applicable' && /Git-ignored path/.test(entry.reason)));
      assert.equal(result.coverage.some((entry) => entry.path === ignored && entry.status === 'gap'), false);
    }
    assert.equal(result.coverage.some((entry) => entry.path.includes('node_modules')), false);
  } finally { await f.cleanup(); }
});

test('nested npm locks parse exit-one vulnerability JSON and report registry metadata', async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.root, 'packages', 'api'), { recursive: true });
    await writeFile(join(f.root, 'package-lock.json'), '{}');
    await writeFile(join(f.root, 'packages', 'api', 'package-lock.json'), '{}');
    const audit = { auditReportVersion: 2, vulnerabilities: { lodash: { severity: 'high', via: [{ source: 123, title: 'Prototype pollution', severity: 'high', url: 'https://example.invalid/advisory' }] } }, metadata: {} };
    const calls = [];
    const result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: npmRunner({ audit, code: 1, calls }) });
    const dependencies = result.coverage.filter((entry) => entry.scanner === 'dependencies');
    assert.equal(dependencies.length, 2);
    assert.equal(dependencies.every((entry) => entry.status === 'scanned'), true);
    assert.equal(dependencies.every((entry) => entry.metadata.registryNetwork === true), true);
    assert.equal(result.findings.filter((item) => item.type === 'cve').length, 2);
    const npmCall = calls.find(isNpmAuditCall);
    assert.deepEqual(npmAuditArgs(npmCall), ['audit', '--json', '--package-lock-only', '--ignore-scripts', '--omit=dev']);
    assert.equal(npmCall.shell, false);
    assert.equal(/\.(?:cmd|bat)$/i.test(npmCall.command), false);
  } finally { await f.cleanup(); }
});

test('audits only bounded Python requirements manifests without invoking npm', async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.root, 'requirements', 'nested'), { recursive: true });
    await mkdir(join(f.root, 'packages', 'service', 'requirements', 'nested'), { recursive: true });
    await writeFile(join(f.root, 'requirements.txt'), 'requests==2.31.0\n');
    await writeFile(join(f.root, 'requirements-dev.txt'), 'urllib3==2.0.7\n');
    await writeFile(join(f.root, 'requirements', 'runtime.txt'), 'flask==3.0.0\n');
    await writeFile(join(f.root, 'requirements', 'nested', 'ignored.txt'), 'django==5.0.0\n');
    await writeFile(join(f.root, 'packages', 'service', 'requirements', 'runtime.txt'), 'fastapi==0.110.0\n');
    await writeFile(join(f.root, 'packages', 'service', 'requirements', 'nested', 'ignored.txt'), 'django==5.0.0\n');
    await writeFile(join(f.root, 'arbitrary.txt'), 'requests==2.31.0\n');
    const unsupported = ['pyproject.toml', 'uv.lock', 'poetry.lock', 'Pipfile', 'Pipfile.lock', 'yarn.lock', 'pnpm-lock.yaml', 'Cargo.lock', 'go.mod', 'go.sum', 'Gemfile.lock', 'composer.lock'];
    await Promise.all(unsupported.map((name) => writeFile(join(f.root, name), 'synthetic\n')));
    const calls = [];
    const result = await scanProject({
      project: { path: f.root }, root: f.root,
      runCommand: async ({ command, args, shell }) => {
        calls.push({ command, args, shell });
        if (command === 'semgrep') return { code: 1, stdout: '', stderr: '' };
        if (command === 'pip-audit') {
          const [packageName, version] = (await readFile(args[1], 'utf8')).trim().split('==');
          return { code: 1, stdout: JSON.stringify({ dependencies: [{ name: packageName, version, vulns: [{ id: 'PYSEC-2024-1', description: 'synthetic', fix_versions: ['9.9.9'] }] }] }), stderr: '' };
        }
        return { code: 1, stdout: '', stderr: '' };
      },
    });
    const pythonCalls = calls.filter((call) => call.command === 'pip-audit');
    assert.equal(pythonCalls.length, 4);
    assert.equal(calls.some(isNpmAuditCall), false);
    assert.equal(result.findings.filter((finding) => finding.ruleId === 'pypi:PYSEC-2024-1').length, 4);
    assert.equal(result.coverage.filter((entry) => entry.scanner === 'dependencies' && entry.status === 'scanned').length, 4);
    assert.deepEqual(new Set(result.coverage.filter((entry) => entry.scanner === 'dependencies' && entry.status === 'gap').map((entry) => entry.path)), new Set(unsupported));
  } finally { await f.cleanup(); }
});

test('dependency remediation preserves sanitized npm fix availability and context', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'package-lock.json'), '{}');
    const audit = {
      auditReportVersion: 2,
      vulnerabilities: {
        lodash: {
          severity: 'high', range: '<4.17.21', isDirect: true, version: '4.17.20',
          fixAvailable: { name: 'lodash', version: '4.17.21', isSemVerMajor: false },
          via: [{ source: 123, title: 'Prototype pollution', severity: 'high' }],
        },
        minimist: {
          severity: 'moderate', fixAvailable: true,
          via: [{ source: 456, title: 'Prototype pollution', severity: 'moderate' }],
        },
      },
      metadata: {},
    };
    const result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: npmRunner({ audit, code: 1 }) });
    const lodash = result.findings.find((item) => item.container === 'lodash');
    assert.deepEqual(lodash.remediation.fixAvailable, { name: 'lodash', version: '4.17.21', isSemVerMajor: false });
    assert.equal(lodash.remediation.range, '<4.17.21');
    assert.equal(lodash.remediation.currentVersion, '4.17.20');
    assert.equal(lodash.remediation.isDirect, true);
    assert.equal(result.findings.find((item) => item.container === 'minimist').remediation.fixAvailable, true);
  } finally { await f.cleanup(); }
});

test('malformed npm output is a coverage gap rather than a clean result', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'package-lock.json'), '{}');
    const result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: async (call) => isNpmAuditCall(call) ? { code: 1, stdout: 'not json', stderr: 'registry failed' } : { code: 1, stdout: '', stderr: '' } });
    const dependency = result.coverage.find((entry) => entry.scanner === 'dependencies');
    assert.equal(dependency.status, 'gap');
    assert.equal(result.status, 'partial');
  } finally { await f.cleanup(); }
});

test('secret and surface reads keep the configured file bound', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'large.js'), 'x'.repeat(128));
    const result = await scanProject({
      project: { path: f.root }, root: f.root, limits: { maxFileBytes: 32 }, runCommand: npmRunner(),
    });
    assert.equal(result.findings.some((finding) => finding.path === 'large.js'), false);
    assert.ok(result.coverage.some((entry) => entry.scanner === 'secrets' && entry.path === 'large.js' && entry.status === 'gap'));
    assert.ok(result.coverage.some((entry) => entry.scanner === 'surfaces' && entry.path === 'large.js' && entry.status === 'gap'));
    assert.equal(result.status, 'partial');
  } finally { await f.cleanup(); }
});

test('an oversized early file records its own gap and does not hide later source or manifests', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'cloudflared.exe'), Buffer.alloc(256, 1));
    await writeFile(join(f.root, 'package-lock.json'), '{}');
    await mkdir(join(f.root, 'src'), { recursive: true });
    await writeFile(join(f.root, 'src', 'config.js'), `export const token = 'ghp_aB3dE5fG7hI9jK2mN4pQ6rS8tU0vW1xYzAQ7';\n`);
    const result = await scanProject({
      project: { path: f.root }, root: f.root,
      limits: { maxFileBytes: 96, maxBytes: 192 }, runCommand: npmRunner(),
    });
    assert.ok(result.coverage.some(entry => entry.scanner === 'secrets' && entry.path === 'cloudflared.exe' && entry.status === 'not_applicable' && /binary asset/.test(entry.reason)));
    assert.ok(result.coverage.some(entry => entry.scanner === 'secrets' && entry.path === 'src/config.js' && entry.status === 'scanned'));
    assert.ok(result.coverage.some(entry => entry.scanner === 'dependencies' && entry.path === 'package-lock.json' && entry.status === 'scanned'));
    assert.equal(result.coverage.some(entry => entry.scanner === 'dependencies' && entry.status === 'gap'), false);
    assert.ok(result.findings.some(finding => finding.path === 'src/config.js' && finding.ruleId === 'github-pat'));
  } finally { await f.cleanup(); }
});

test('bounded scanners inspect workflows, manifests, and security runtime before low-value files', async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.root, 'assets'), { recursive: true });
    await mkdir(join(f.root, 'tests'), { recursive: true });
    for (let index = 0; index < 40; index += 1) {
      await writeFile(join(f.root, 'assets', `bundle-${index}.js`), 'asset();');
      await writeFile(join(f.root, 'tests', `fixture-${index}.js`), 'fixture();');
    }
    await mkdir(join(f.root, '.github', 'workflows'), { recursive: true });
    await writeFile(join(f.root, '.github', 'workflows', 'release.yml'), 'permissions: { contents: read }');
    await mkdir(join(f.root, 'src', 'security'), { recursive: true });
    await writeFile(join(f.root, 'src', 'security', 'auth.js'), `export const token = 'ghp_aB3dE5fG7hI9jK2mN4pQ6rS8tU0vW1xYzAQ7';\n`);
    await mkdir(join(f.root, 'src', 'security', 'data'), { recursive: true });
    for (let index = 0; index < 10; index += 1) await writeFile(join(f.root, 'src', 'security', 'data', `reference-${index}.json`), '{}');
    await writeFile(join(f.root, 'package-lock.json'), '{}');
    const result = await scanProject({
      project: { path: f.root }, root: f.root,
      limits: { maxFiles: 3, maxBytes: 4_000, maxFileBytes: 2_000 }, runCommand: npmRunner(),
    });
    assert.ok(result.coverage.some(entry => entry.scanner === 'secrets' && entry.path === 'src/security/auth.js' && entry.status === 'scanned'));
    assert.ok(result.coverage.some(entry => entry.scanner === 'secrets' && entry.path === '.github/workflows/release.yml' && entry.status === 'scanned'));
    assert.ok(result.coverage.some(entry => entry.scanner === 'secrets' && entry.path === 'package-lock.json' && entry.status === 'scanned'));
    assert.ok(result.findings.some(finding => finding.path === 'src/security/auth.js' && finding.ruleId === 'github-pat'));
    const aggregate = result.coverage.find(entry => entry.scanner === 'secrets' && entry.path === '[remaining lower-priority files]');
    assert.ok(aggregate);
    assert.equal(result.coverage.filter(entry => entry.scanner === 'secrets' && entry.status === 'gap').length, 1);
  } finally { await f.cleanup(); }
});

test('secret candidates reject prose, standalone key headers, and low-entropy placeholders', async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.root, 'src'), { recursive: true });
    await writeFile(join(f.root, 'src', 'messages.js'), [
      "const prose = 'Bearer token';",
      "const placeholder = 'ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';",
      "const awsExample = 'AKIAIOSFODNN7EXAMPLE';",
      "const headerOnly = '-----BEGIN PRIVATE KEY-----';",
      "const realBearer = 'Bearer mF9qL2vX7cR4nP8sT1wY6zK3dH5jB0uE';",
    ].join('\n'));
    const result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: npmRunner() });
    assert.deepEqual(result.findings.map(finding => finding.ruleId), ['bearer-token']);
    assert.equal(result.findings[0].occurrences.length, 1);
  } finally { await f.cleanup(); }
});

test('a provider credential at the start of a file remains detectable', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'credential.txt'), 'ghp_aB3dE5fG7hI9jK2mN4pQ6rS8tU0vW1xYzAQ7');
    const result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: npmRunner() });
    assert.ok(result.findings.some(finding => finding.ruleId === 'github-pat'));
  } finally { await f.cleanup(); }
});

test('generic provider patterns in test fixtures require explicit scope, while known Vault matches remain eligible', async () => {
  const f = await fixture();
  try {
    const token = 'ghp_aB3dE5fG7hI9jK2mN4pQ6rS8tU0vW1xYzAQ7';
    await writeFile(join(f.root, 'auth.test.js'), `const fixtureToken = '${token}';\n`);
    const ordinary = await scanProject({ project: { path: f.root }, root: f.root, runCommand: npmRunner() });
    assert.equal(ordinary.findings.length, 0);
    const explicit = await scanProject({ project: { path: f.root }, root: f.root, scope: { paths: ['auth.test.js'] }, runCommand: npmRunner() });
    assert.ok(explicit.findings.some(finding => finding.ruleId === 'github-pat'));
    const known = await scanProject({ project: { path: f.root }, root: f.root, knownSecretsResult: { status: 'ready', entries: [{ id: 'known', provider: 'Vault', value: token }] }, runCommand: npmRunner() });
    assert.ok(known.findings.some(finding => finding.scanner === 'vault'));
  } finally { await f.cleanup(); }
});

test('a private-key header is actionable only when a complete high-entropy block is present', async () => {
  const f = await fixture();
  try {
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7vY3mN8rT2pL6qW4zK9dH5sF1jB0uE8cR';
    await writeFile(join(f.root, 'key.pem'), `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`);
    const result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: npmRunner() });
    assert.ok(result.findings.some(finding => finding.ruleId === 'private-key-header'));
  } finally { await f.cleanup(); }
});

test('binary files remain not applicable after canonical bounded reads', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'asset.js'), Buffer.from([0x63, 0x00, 0x64, 0x65]));
    const result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: npmRunner() });
    assert.equal(result.findings.some((finding) => finding.path === 'asset.js'), false);
    assert.ok(result.coverage.some((entry) => entry.scanner === 'secrets' && entry.path === 'asset.js' && entry.status === 'not_applicable'));
    assert.ok(result.coverage.some((entry) => entry.scanner === 'surfaces' && entry.path === 'asset.js' && entry.status === 'not_applicable'));
  } finally { await f.cleanup(); }
});

test('npm audit valid JSON with a fatal exit remains a coverage gap and keeps useful findings', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'package-lock.json'), '{}');
    const audit = { auditReportVersion: 2, vulnerabilities: { lodash: { severity: 'high', via: [{ source: 123, title: 'Synthetic advisory', severity: 'high' }] } }, metadata: {} };
    const result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: async (call) => isNpmAuditCall(call) ? { code: 2, stdout: JSON.stringify(audit), stderr: 'audit transport failed' } : { code: 1, stdout: '', stderr: '' } });
    const dependency = result.coverage.find((entry) => entry.scanner === 'dependencies');
    assert.equal(dependency.status, 'gap');
    assert.equal(result.findings.some((item) => item.type === 'cve' && item.container === 'lodash'), true);
    assert.equal(result.status, 'partial');
  } finally { await f.cleanup(); }
});

test('cancelled npm audit JSON is retained as a cancellation gap', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'package-lock.json'), '{}');
    const result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: async (call) => isNpmAuditCall(call)
      ? { code: null, cancelled: true, stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: {} }), stderr: '' }
      : { code: 1, stdout: '', stderr: '' } });
    const dependency = result.coverage.find((entry) => entry.scanner === 'dependencies');
    assert.equal(dependency.status, 'gap');
    assert.equal(result.status, 'cancelled');
  } finally { await f.cleanup(); }
});

test('symlinks are not followed and become explicit gaps', async () => {
  const f = await fixture();
  try {
    const outside = await mkdtemp(join(tmpdir(), 'orbit-security-outside-'));
    try {
      await writeFile(join(outside, 'secret.js'), 'AKIA7Q3M9Z2X6C8V4B1N');
      await symlink(outside, join(f.root, 'linked')); 
      const result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: npmRunner() });
      assert.equal(result.findings.some((item) => item.path.includes('linked')), false);
      assert.ok(result.coverage.some((entry) => entry.path === 'linked' && entry.status === 'gap'));
    } finally { await rm(outside, { recursive: true, force: true }); }
  } finally { await f.cleanup(); }
});

test('cancellation preserves finished coverage and marks remaining scanners unavailable', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'a.js'), 'const value = 1;');
    await writeFile(join(f.root, 'b.js'), 'const value = 2;');
    const controller = new AbortController();
    const result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: npmRunner(), onProgress: ({ scanner, path }) => { if (scanner === 'secrets' && path === 'a.js') controller.abort(); }, signal: controller.signal });
    assert.equal(result.status, 'cancelled');
    assert.ok(result.coverage.some((entry) => entry.scanner === 'secrets' && entry.path === 'a.js' && entry.status === 'scanned'));
    assert.ok(result.coverage.some((entry) => entry.scanner === 'dependencies' && entry.status === 'not_applicable'));
    assert.equal(result.findings.length, 0);
  } finally { await f.cleanup(); }
});

test('Semgrep uses only the local bundled config with metrics disabled', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'app.js'), 'eval(input);');
    const calls = [];
    const runner = async ({ command, args, shell }) => {
      calls.push({ command, args, shell });
      if (command === 'semgrep' && args[0] === '--version') return { code: 0, stdout: '1.0.0', stderr: '' };
      if (command === 'semgrep') return { code: 0, stdout: JSON.stringify({ results: [{ check_id: 'orbit.security.eval', path: 'app.js', start: { line: 1 }, extra: { message: 'Avoid eval', severity: 'WARNING', lines: 'eval(input);' } }], paths: { scanned: [join(args.at(-1), 'app.js')] } }), stderr: '' };
      return { code: 0, stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: {} }), stderr: '' };
    };
    const result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: runner });
    const semgrep = calls.find((call) => call.command === 'semgrep' && call.args[0] !== '--version');
    assert.ok(semgrep.args.includes('--metrics=off'));
    assert.equal(semgrep.args.includes('--config'), true);
    assert.equal(semgrep.args.some((arg) => arg === 'auto'), false);
    const configPath = semgrep.args[semgrep.args.indexOf('--config') + 1];
    assert.equal(configPath.includes('%20'), false);
    assert.equal(configPath.replaceAll('\\', '/').endsWith('/src/security/rules/semgrep.yml'), true);
    assert.equal(semgrep.shell, false);
    assert.equal(result.findings.some((item) => item.type === 'code'), true);
  } finally { await f.cleanup(); }
});

test('bundled Semgrep rules keep shell and HTML matches actionable', async () => {
  const config = await readFile(join(process.cwd(), 'src/security/rules/semgrep.yml'), 'utf8');
  assert.doesNotMatch(config, /pattern: \$CP\.exec\(/);
  assert.doesNotMatch(config, /pattern: \$CP\.execSync\(/);
  assert.match(config, /pattern: require\("node:child_process"\)\.exec\(/);
  assert.match(config, /pattern-not: \$X\.innerHTML = "\.\.\."/);
  assert.match(config, /pattern-not: \$X\.innerHTML = `\.\.\.`/);
  assert.match(config, /pattern: \$X\.innerHTML = `\.\.\.\$\{\$Y\}\.\.\.`/);
});

test('innerHTML findings advertise only the reviewed textContent preview transform', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'app.js'), 'element.innerHTML = value;\n');
    const runner = async ({ command, args }) => {
      if (command === 'semgrep' && args[0] === '--version') return { code: 0, stdout: '1.177.0', stderr: '' };
      if (command === 'semgrep') return { code: 0, stdout: JSON.stringify({
        results: [
          { check_id: 'src.security.rules.orbit.security.innerhtml', path: 'app.js', start: { line: 1 }, extra: { message: 'Review HTML insertion', lines: 'requires login' } },
          { check_id: 'src.security.rules.orbit.security.eval', path: 'app.js', start: { line: 1 }, extra: { message: 'Avoid eval', lines: 'element.innerHTML = value;' } },
          { check_id: 'src.security.rules.orbit.security.dynamic-function', path: 'app.js', start: { line: 1 }, extra: { message: 'Avoid dynamic function', severity: 'ERROR', lines: 'element.innerHTML = value;' } },
        ],
        paths: { scanned: [join(args.at(-1), 'app.js')] },
      }), stderr: '' };
      return { code: 0, stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: {} }), stderr: '' };
    };
    const result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: runner });
    const html = result.findings.find((item) => item.ruleId === 'orbit.security.innerhtml');
    const evalFinding = result.findings.find((item) => item.ruleId === 'orbit.security.eval');
    const dynamic = result.findings.find((item) => item.ruleId === 'orbit.security.dynamic-function');
    assert.equal(html.remediation.supportedTransform, 'innerHTML-to-textContent');
    assert.match(html.remediation.reviewNote, /literal text/);
    assert.equal(html.occurrences[0].evidence, 'element.innerHTML = value;');
    assert.equal(evalFinding.remediation.supportedTransform, undefined);
    assert.equal(dynamic.severity, 'important');
  } finally { await f.cleanup(); }
});

test('sensitive console findings expose only the reviewed low-risk removal marker', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'app.js'), 'console.log(password);\nconsole.log(readPassword());\nconsole.log(account.password);\nif (enabled) console.log(token);\nfunction returned() { return console.log(token); }\nconsume(console.log(token));\nconsole.debug(token);\n');
    const runner = async ({ command, args }) => {
      if (command === 'semgrep' && args[0] === '--version') return { code: 0, stdout: '1.177.0', stderr: '' };
      if (command === 'semgrep') return { code: 0, stdout: JSON.stringify({
        results: [
          { check_id: 'src.security.rules.orbit.security.sensitive-console', path: 'app.js', start: { line: 1 }, extra: { message: 'Do not write credential-like values to console logs.', severity: 'WARNING', lines: 'console.log(password);' } },
          { check_id: 'src.security.rules.orbit.security.sensitive-console', path: 'app.js', start: { line: 4 }, extra: { message: 'Do not write credential-like values to console logs.', severity: 'WARNING', lines: 'if (enabled) console.log(token);' } },
          { check_id: 'src.security.rules.orbit.security.sensitive-console', path: 'app.js', start: { line: 5 }, extra: { message: 'Do not write credential-like values to console logs.', severity: 'WARNING', lines: 'function returned() { return console.log(token); }' } },
          { check_id: 'src.security.rules.orbit.security.sensitive-console', path: 'app.js', start: { line: 6 }, extra: { message: 'Do not write credential-like values to console logs.', severity: 'WARNING', lines: 'consume(console.log(token));' } },
          { check_id: 'src.security.rules.orbit.security.sensitive-console', path: 'app.js', start: { line: 7 }, extra: { message: 'Do not write credential-like values to console logs.', severity: 'WARNING', lines: 'console.debug(token);' } },
          { check_id: 'src.security.rules.orbit.security.eval', path: 'app.js', start: { line: 2 }, extra: { message: 'Avoid eval', severity: 'WARNING', lines: 'console.log(readPassword());' } },
        ],
        paths: { scanned: [join(args.at(-1), 'app.js')] },
      }), stderr: '' };
      return { code: 0, stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: {} }), stderr: '' };
    };
    const result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: runner });
    const finding = result.findings.find((item) => item.ruleId === 'orbit.security.sensitive-console');
    assert.ok(finding);
    assert.equal(finding.severity, 'smaller');
    assert.equal(finding.remediation.mechanical, true);
    assert.equal(finding.remediation.risk, 'low');
    assert.equal(finding.remediation.supportedTransform, 'remove-sensitive-console');
    assert.match(finding.remediation.summary, /credential-like values.*console logs/i);
    assert.match(finding.remediation.steps.join(' '), /redacted diagnostic/i);
    const sensitiveFindings = result.findings.filter((item) => item.ruleId === 'orbit.security.sensitive-console');
    assert.equal(sensitiveFindings.length, 5);
    assert.equal(sensitiveFindings.filter((item) => item.remediation.supportedTransform === 'remove-sensitive-console').length, 2);
    assert.equal(result.findings.some((item) => item.remediation.supportedTransform === 'remove-sensitive-console' && item.ruleId !== 'orbit.security.sensitive-console'), false);
  } finally { await f.cleanup(); }
});

test('Semgrep normalizes config-prefixed rule IDs and enforces targeted paths', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'app.js'), 'eval(input);\n');
    await writeFile(join(f.root, 'other.js'), 'eval(other);\n');
    const roots = [];
    const runner = async ({ command, args }) => {
      if (command === 'semgrep' && args[0] === '--version') return { code: 0, stdout: '1.177.0', stderr: '' };
      if (command === 'semgrep') {
        roots.push(args.at(-1));
        return { code: 0, stdout: JSON.stringify({
          results: [{ check_id: 'Volumes.SivantsProjects.src.security.rules.orbit.security.eval', path: 'app.js', start: { line: 1 }, extra: { message: 'Avoid eval', severity: 'WARNING', lines: 'eval(input);' } }],
          paths: { scanned: [join(args.at(-1), 'app.js')] },
        }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: {} }), stderr: '' };
    };
    const first = await scanProject({ project: { path: f.root }, root: f.root, scope: { paths: ['app.js'], rules: ['orbit.security.eval'] }, runCommand: runner });
    const second = await scanProject({ project: { path: f.root }, root: f.root, scope: { paths: ['app.js'], rules: ['orbit.security.eval'] }, runCommand: runner });
    assert.equal(first.findings.length, 1);
    assert.equal(first.findings[0].ruleId, 'orbit.security.eval');
    assert.equal(first.findings[0].path, 'app.js');
    assert.equal(first.findings[0].fingerprint, second.findings[0].fingerprint);
    assert.equal(first.coverage.find((entry) => entry.scanner === 'sast' && entry.path === '.').status, 'scanned');
    assert.equal(roots.length, 2);
    assert.notEqual(roots[0], f.root);
  } finally { await f.cleanup(); }
});

test('Semgrep does not claim clean coverage when targets are skipped or command fails', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'app.js'), 'const value = 1;\n');
    await writeFile(join(f.root, 'other.js'), 'const value = 2;\n');
    let mode = 'skipped';
    const runner = async ({ command, args }) => {
      if (command === 'semgrep' && args[0] === '--version') return { code: 0, stdout: '1.177.0', stderr: '' };
      if (command === 'semgrep') {
        const root = args.at(-1);
        const output = mode === 'skipped'
          ? { results: [], paths: { scanned: [join(root, 'app.js')], skipped: [{ path: join(root, 'other.js'), reason: 'fixture' }] } }
          : { results: [], paths: { scanned: [join(root, 'app.js'), join(root, 'other.js')] }, errors: [{ path: join(root, 'app.js'), type: 'Timeout', message: 'engine failed' }] };
        return { code: mode === 'skipped' ? 0 : 2, stdout: JSON.stringify(output), stderr: 'engine failed' };
      }
      return { code: 0, stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: {} }), stderr: '' };
    };
    let result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: runner });
    assert.equal(result.status, 'partial');
    assert.equal(result.coverage.find((entry) => entry.scanner === 'sast' && entry.path === '.').status, 'gap');
    mode = 'error';
    result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: runner });
    assert.equal(result.status, 'partial');
    assert.equal(result.coverage.find((entry) => entry.scanner === 'sast' && entry.path === '.').status, 'gap');
    const errorCoverage = result.coverage.find((entry) => entry.scanner === 'sast' && entry.path === 'app.js');
    assert.equal(errorCoverage.status, 'gap');
    assert.match(errorCoverage.reason, /Timeout/);
  } finally { await f.cleanup(); }
});

test('Semgrep materialization excludes ignored directories and symlink targets', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'safe.js'), 'const value = 1;\n');
    await mkdir(join(f.root, 'node_modules', 'nested'), { recursive: true });
    await writeFile(join(f.root, 'node_modules', 'nested', 'ignored.js'), 'eval(input);\n');
    const outside = await mkdtemp(join(tmpdir(), 'orbit-security-sast-outside-'));
    try {
      await writeFile(join(outside, 'secret.js'), 'eval(input);\n');
      await symlink(outside, join(f.root, 'linked'));
      let scanRoot;
      const runner = async ({ command, args }) => {
        if (command === 'semgrep' && args[0] === '--version') return { code: 0, stdout: '1.177.0', stderr: '' };
        if (command === 'semgrep') {
          scanRoot = args.at(-1);
          const files = await readdir(scanRoot, { recursive: true });
          return { code: 0, stdout: JSON.stringify({ results: [], paths: { scanned: files.map((entry) => join(scanRoot, entry)).filter((entry) => entry.endsWith('.js')) } }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: {} }), stderr: '' };
      };
      const result = await scanProject({ project: { path: f.root }, root: f.root, runCommand: runner });
      assert.equal(result.findings.some((item) => item.path.includes('ignored') || item.path.includes('linked')), false);
      assert.ok(result.coverage.some((entry) => entry.scanner === 'sast' && entry.path === 'linked' && entry.status === 'gap'));
      assert.ok(scanRoot);
    } finally { await rm(outside, { recursive: true, force: true }); }
  } finally { await f.cleanup(); }
});

test('full history uses POSIX-compatible translated Git patterns', async () => {
  const f = await fixture();
  try {
    const calls = [];
    const runner = async ({ command, args, shell }) => {
      calls.push({ command, args, shell });
      if (command === 'git' && args[0] === 'log') return { code: 0, stdout: '0123456789abcdef\n', stderr: '' };
      if (command === 'git' && args[0] === 'grep') return { code: 1, stdout: '', stderr: '' };
      if (command === 'semgrep' && args[0] === '--version') return { code: 1, stdout: '', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const result = await scanProject({ project: { path: f.root }, root: f.root, profile: 'history', runCommand: runner });
    const grepCalls = calls.filter((call) => call.command === 'git' && call.args[0] === 'grep');
    assert.ok(grepCalls.length > 0);
    assert.equal(grepCalls.every((call) => !call.args.includes('-P') && !call.args.some((arg) => arg.includes('(?:') || arg.includes('\\s'))), true);
    assert.equal(result.coverage.find((entry) => entry.path === 'history').status, 'scanned');
  } finally { await f.cleanup(); }
});

test('history preserves distinct same-line and cross-commit occurrences and known test-path matches without raw evidence', async () => {
  const f = await fixture();
  try {
    const commits = ['a'.repeat(40), 'b'.repeat(40)];
    const marker = 'configured-fixture-' + 'history-value';
    const token1 = 'AKIA' + '7Q3M9Z2X6C8V4B1N', token2 = 'AKIA' + '6P8R2T4Y7U9W3D5F';
    const runner = async ({ command, args }) => {
      if (command === 'git' && args[0] === 'log') return { code: 0, stdout: commits.join('\n') };
      if (command === 'git' && args[0] === 'ls-tree') return { code: 0, stdout: `100644 blob ${'c'.repeat(40)}\ttests/fixture.js\0` };
      if (command === 'git' && args[0] === 'show') return { code: 0, stdout: `const values = '${marker}', '${marker}';` };
      if (command === 'git' && args[0] === 'grep' && args[args.indexOf('-e') + 1].startsWith('AKIA')) return {
        code: 0, stdout: `${args.at(-2)}:config.js:1:const values = '${token1}', '${token2}';` };
      return { code: 1, stdout: '', stderr: 'fixture tool unavailable' };
    };
    const scan = () => scanProject({ root: f.root, profile: 'history', runCommand: runner,
      knownSecretsResult: { status: 'ready', entries: [{ value: marker }] } });
    const first = await scan(), second = await scan();
    for (const ruleId of ['aws-access-key', 'known-secret']) {
      const found = first.findings.find(item => item.ruleId === ruleId);
      assert.equal(found.occurrences.length, 4);
      assert.equal(new Set(found.occurrences.map(item => item.evidenceHash)).size, 4);
      assert.deepEqual(found.occurrences, second.findings.find(item => item.ruleId === ruleId).occurrences);
    }
    assert.equal(first.coverage.find(row => row.scanner === 'vault' && row.path === 'history').status, 'scanned');
    for (const raw of [marker, token1, token2]) assert.equal(JSON.stringify(first).includes(raw), false);
  } finally { await f.cleanup(); }
});

test('incomplete Vault matching withholds source-derived tool evidence and short supported known values stay redacted', async () => {
  const f = await fixture();
  try {
    const marker = 'opaque-value-' + '7957';
    await writeFile(join(f.root, 'view.js'), `const view = '${marker}';`);
    const runner = async ({ command, args }) => {
      if (command === 'semgrep' && args[0] === '--version') return { code: 0, stdout: '1.0.0' };
      if (command !== 'semgrep') return { code: 1, stdout: '' };
      const path = `${args.at(-1)}/view.js`;
      return { code: 0, stdout: JSON.stringify({ results: [{ check_id: 'fixture-rule', path, start: { line: 1 },
        extra: { message: marker, lines: marker, severity: 'WARNING' } }], paths: { scanned: [path] } }) };
    };
    const incomplete = await scanProjectImpl({ root: f.root, knownSecretsResult: { status: 'unavailable', entries: [] }, runCommand: runner });
    assert.ok(incomplete.findings.some(row => row.scanner === 'sast'));
    assert.equal(JSON.stringify(incomplete).includes(marker), false);
    assert.equal(incomplete.status, 'partial');
    const short = 'Q7x2Z9b4';
    await writeFile(join(f.root, 'auth.test.js'), `const value = '${short}', '${short}';`);
    const result = await scanProject({ root: f.root, knownSecretsResult: { status: 'ready', entries: [{ value: short }] }, runCommand: npmRunner() });
    const known = result.findings.find(row => row.scanner === 'vault');
    assert.equal(known.occurrences.length, 2);
    assert.equal(new Set(known.occurrences.map(row => row.evidenceHash)).size, 2);
    assert.equal(JSON.stringify(result).includes(short), false);
  } finally { await f.cleanup(); }
});
