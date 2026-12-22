import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { auditPythonRequirements, parseSecurityPythonPins } from '../src/security/python-dependencies.js';
import { assertPrivateWindowsAcl } from './helpers/windows-acl-inspect.mjs';
const scratch = resolve('.orbit/tmp');
const limits = { maxFileBytes: 64_000, commandTimeoutMs: 1000, maxCommandOutputBytes: 64_000 };
async function fixture(t, source = 'Flask==2.0.0\nrequests==2.32.4\n') {
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'security-python-test-'));
  await writeFile(join(root, 'requirements.txt'), source);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, relativePath: 'requirements.txt', limits, temporaryRoot: root };
}
const complete = () => ({ code: 0, stdout: JSON.stringify({ dependencies: [{ name: 'flask', version: '2.0.0', vulns: [] }, { name: 'requests', version: '2.32.4', vulns: [] }] }) });

test('Python audit materializes literal pins and forbids dependency resolution or install', async t => {
  const options = await fixture(t, '# harmless fixture\nFlask == 2.0.0 # note\nrequests==2.32.4\n');
  const before = await readFile(join(options.root, options.relativePath), 'utf8');
  let temporary;
  const result = await auditPythonRequirements({ ...options, runCommand: async input => {
    assert.equal(input.command, 'pip-audit');
    assert.ok(input.args.includes('--no-deps')); assert.ok(input.args.includes('--disable-pip')); assert.ok(!input.args.includes('--fix'));
    assert.notEqual(input.cwd, options.root); temporary = input.cwd;
    const file = input.args[input.args.indexOf('--requirement') + 1];
    assert.equal(await readFile(file, 'utf8'), 'flask==2.0.0\nrequests==2.32.4\n');
    if (process.platform === 'win32') assertPrivateWindowsAcl(file);
    else assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(input.env.PYTHONNOUSERSITE, '1');
    return complete();
  } });
  assert.equal(result.issue, false); assert.equal(result.coverage[0].status, 'scanned');
  assert.equal(await readFile(join(options.root, options.relativePath), 'utf8'), before);
  await assert.rejects(stat(temporary), { code: 'ENOENT' });
});

test('unsafe or unresolved requirements are coverage gaps without invoking any command', async t => {
  for (const source of ['-r ../private.txt', '--index-url https://secret@example.invalid', 'demo @ https://example.invalid/archive.tgz', '-e .', 'Flask>=2', 'Flask==2.0.0; python_version < "3.11"', 'Flask==2.0.0\nflask==3.0.0', 'demo==' + '1'.repeat(129)]) {
    const options = await fixture(t, source);
    const result = await auditPythonRequirements({ ...options, runCommand: () => { throw new Error('must not execute'); } });
    assert.equal(result.coverage[0].status, 'gap'); assert.equal(result.coverage[0].metadata.registryNetwork, false);
  }
});

test('Python advisories retain stable identity, fixes and redacted evidence', async t => {
  const options = await fixture(t);
  const credential = 'ghp_' + 'q'.repeat(36);
  const output = complete(); output.code = 1;
  const data = JSON.parse(output.stdout);
  data.dependencies[0].vulns = [{ id: 'PYSEC-2023-62', description: `Synthetic advisory ${credential}`, fix_versions: ['2.2.5', 'https://attacker.invalid'] }, { id: 'PYSEC-2023-62', description: 'Duplicate advisory record', fix_versions: ['2.2.5'] }];
  output.stdout = JSON.stringify(data);
  const result = await auditPythonRequirements({ ...options, runCommand: async () => output });
  assert.equal(result.issue, false); assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].ruleId, 'pypi:PYSEC-2023-62');
  assert.deepEqual(result.findings[0].remediation.fixVersions, ['2.2.5']);
  assert.ok(!JSON.stringify(result).includes(credential));
  await writeFile(join(options.root, 'requirements.txt'), '# moved down\nFlask==2.0.0\nrequests==2.32.4\n');
  const moved = await auditPythonRequirements({ ...options, runCommand: async () => output });
  assert.equal(moved.findings[0].fingerprint, result.findings[0].fingerprint);
  assert.equal(moved.findings[0].occurrences[0].line, 2);
});

test('missing, skipped or malformed Python package results cannot look clean', async t => {
  const options = await fixture(t);
  for (const output of [{ dependencies: [] }, { dependencies: [{ name: 'flask', version: '2.0.0', skip_reason: 'unavailable' }] }, { dependencies: [{ name: 'flask', version: '3.0.0', vulns: [] }] }, { dependencies: [{ name: 'flask', version: '2.0.0', vulns: [{}] }, { name: 'requests', version: '2.32.4', vulns: [] }] }]) {
    const result = await auditPythonRequirements({ ...options, runCommand: async () => ({ code: 0, stdout: JSON.stringify(output) }) });
    assert.equal(result.coverage[0].status, 'gap');
  }
});

test('Python tool failure and cancellation preserve explicit gaps', async t => {
  const options = await fixture(t);
  for (const reply of [{ code: 2, stdout: complete().stdout }, { code: null, error: { code: 'ENOENT' } }, { code: null, cancelled: true }, { code: 0, stdout: 'not json' }]) {
    const result = await auditPythonRequirements({ ...options, runCommand: async () => reply });
    assert.equal(result.issue, true); assert.equal(result.cancelled, !!reply.cancelled);
  }
});

test('Python literal pin parsing bounds work and does not silently discard directives', () => {
  assert.equal(parseSecurityPythonPins('demo==1.2.0rc1\ndemo==1.2.0rc1').pins.length, 1);
  assert.equal(parseSecurityPythonPins(Array.from({ length: 301 }, (_, index) => `package${index}==1.0.0`).join('\n')).issue, true);
  assert.equal(parseSecurityPythonPins('demo==1.0 \\\n --hash=sha256:abc').issue, true);
});


test('excess advisory output is bounded and retains a coverage gap', async t => {
  const options = await fixture(t);
  const output = JSON.parse(complete().stdout);
  output.dependencies[0].vulns = Array.from({ length: 201 }, (_, index) => ({ id: `PYSEC-fixture-${index}`, fix_versions: [] }));
  const result = await auditPythonRequirements({ ...options, runCommand: async () => ({ code: 1, stdout: JSON.stringify(output) }) });
  assert.equal(result.findings.length, 200);
  assert.equal(result.issue, true);
  assert.match(result.coverage[0].reason, /scan limits/);
});
