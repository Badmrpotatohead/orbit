import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  execGitInWorker,
  resetGitExecutorForTests,
  scrubGitExecutorLogText,
  setGitExecutorLoggerForTests,
} from '../src/git-executor.js';
import {
  buildLogCredentialExposureWarning,
  scanOrbitLogCredentialExposure,
  scrubOrbitLogCredentials,
} from '../src/log-secret-maintenance.js';
import { redactOrbitLogLine } from '../src/feedback-log.js';
import { redactGitDiagnostic } from '../src/git-publish-state.js';

const TOKEN_PREFIXES = ['gho_', 'ghp_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'];
const TEST_TMP_ROOT = resolve('.orbit/tmp');
mkdirSync(TEST_TMP_ROOT, { recursive: true });

test('git executor scrubber masks every supported GitHub token prefix and HTTPS userinfo', () => {
  for (const prefix of TOKEN_PREFIXES) {
    const token = `${prefix}${'Ab9_'.repeat(10)}`;
    const scrubbed = scrubGitExecutorLogText(`token=${token}`);
    assert.doesNotMatch(scrubbed, new RegExp(prefix));
    assert.match(scrubbed, /\[REDACTED:github-token\]/);
  }

  const scrubbedUrl = scrubGitExecutorLogText('git clone https://user:password@example.test/private.git');
  assert.equal(scrubbedUrl, 'git clone https://***@example.test/private.git');
  assert.doesNotMatch(scrubbedUrl, /user:password/);
});

test('secondary feedback and git-diagnostic sinks share Git credential redaction', () => {
  const token = `ghr_${'E'.repeat(36)}`;
  for (const output of [
    redactOrbitLogLine(`failure ${token} https://u:p@example.test/repo.git`),
    redactGitDiagnostic(`failure ${token} https://u:p@example.test/repo.git`),
  ]) {
    assert.doesNotMatch(output, /ghr_|u:p/);
  }
});

test('git executor rejection logging scrubs argv and generic error text before the logger', async (t) => {
  const directory = mkdtempSync(join(TEST_TMP_ROOT, 'orbit-git-redaction-'));
  const token = `gho_${'A'.repeat(36)}`;
  const logs = [];
  setGitExecutorLoggerForTests(line => logs.push(line));
  t.after(async () => {
    setGitExecutorLoggerForTests();
    await resetGitExecutorForTests();
    rmSync(directory, { recursive: true, force: true });
  });

  await assert.rejects(execGitInWorker(directory, [
    '-c', `orbit.test-token=${token}`,
    '-c', 'orbit.test-url=https://user:password@example.test/private.git',
    'not-a-real-git-command',
  ], { label: 'credential-redaction-rejection' }));

  assert.ok(logs.some(line => line.includes('[git-executor] REJECTION')));
  assert.ok(logs.every(line => !line.includes(token)));
  assert.ok(logs.every(line => !line.includes('user:password')));
  assert.ok(logs.every(line => !line.includes('caller=unknown')));
});

test('timed-out private clone log contains neither a GitHub token nor URL userinfo', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX fake git fixture');
  const directory = mkdtempSync(join(TEST_TMP_ROOT, 'orbit-git-timeout-redaction-'));
  const fakeGit = join(directory, 'git');
  const token = `gho_${'D'.repeat(36)}`;
  const logs = [];
  writeFileSync(fakeGit, '#!/bin/sh\n/bin/sleep 2\n', 'utf8');
  chmodSync(fakeGit, 0o700);
  setGitExecutorLoggerForTests(line => logs.push(line));
  t.after(async () => {
    setGitExecutorLoggerForTests();
    await resetGitExecutorForTests();
    rmSync(directory, { recursive: true, force: true });
  });

  await assert.rejects(execGitInWorker(directory, [
    'clone', `https://${token}@github.com/example/private.git`, join(directory, 'clone'),
  ], {
    timeout: 100,
    label: 'cross-node-import:private-fixture',
    env: { ...process.env, PATH: directory },
  }), error => error.code === 'ETIMEDOUT');

  assert.ok(logs.some(line => line.includes('[git-executor] TIMEOUT')));
  assert.ok(logs.every(line => !line.includes(token)));
  assert.ok(logs.every(line => !line.includes(`https://${token}@`)));
  assert.ok(logs.some(line => line.includes('https://***@github.com/example/private.git')));
  assert.ok(logs.every(line => line.includes('caller=cross-node-import:private-fixture')));
});

test('timed-out private clone writes only scrubbed command text to orbit.log', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX fake git fixture');
  const directory = mkdtempSync(join(TEST_TMP_ROOT, 'orbit-log-timeout-redaction-'));
  const binDir = join(directory, 'bin');
  const fakeGit = join(binDir, 'git');
  mkdirSync(binDir);
  writeFileSync(fakeGit, '#!/bin/sh\n/bin/sleep 1\n', 'utf8');
  chmodSync(fakeGit, 0o700);
  const source = `
    import { execGitInWorker, resetGitExecutorForTests } from './src/git-executor.js';
    const token = 'gho_' + 'F'.repeat(36);
    try {
      await execGitInWorker(process.cwd(), ['clone', 'https://' + token + '@github.com/example/private.git', 'fixture'], {
        timeout: 100,
        label: 'cross-node-import:orbit-log-fixture',
        env: process.env,
      });
    } catch {}
    await resetGitExecutorForTests();
  `;

  try {
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
      cwd: process.cwd(),
      env: { ...process.env, ORBIT_CONFIG_DIR: directory, PATH: binDir },
      encoding: 'utf8',
      timeout: 5_000,
    });
    assert.equal(child.status, 0, child.stderr);
    const logText = readFileSync(join(directory, 'orbit.log'), 'utf8');
    assert.match(logText, /\[git-executor\] TIMEOUT/);
    assert.match(logText, /caller=cross-node-import:orbit-log-fixture/);
    assert.doesNotMatch(logText, /gho_/);
    assert.match(logText, /https:\/\/\*\*\*@github\.com/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('startup scan flags credential-shaped strings without rewriting history', () => {
  const directory = mkdtempSync(join(TEST_TMP_ROOT, 'orbit-log-scan-'));
  const logPath = join(directory, 'orbit.log');
  const token = `gho_${'B'.repeat(36)}`;
  writeFileSync(logPath, `[git-executor] TIMEOUT git clone https://${token}@github.com/example/private.git\n`, 'utf8');

  try {
    const before = readFileSync(logPath, 'utf8');
    const scan = scanOrbitLogCredentialExposure({ logPath, includeRotated: false });
    const warning = buildLogCredentialExposureWarning(scan);
    assert.equal(scan.detected, true);
    assert.equal(readFileSync(logPath, 'utf8'), before);
    assert.equal(warning.kind, 'security_warning');
    assert.match(warning.reason, /revoke or rotate/i);
    assert.deepEqual(warning.actions, [{ type: 'scrub-log-credentials' }]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('maintenance action scrubs active and rotated Orbit log files only', () => {
  const directory = mkdtempSync(join(TEST_TMP_ROOT, 'orbit-log-scrub-'));
  const logPath = join(directory, 'orbit.log');
  const rotatedPath = join(directory, 'orbit.log.2026-08-08T12-00-00-000Z.old');
  const unrelatedPath = join(directory, 'other.log');
  const token = `github_pat_${'C'.repeat(82)}`;
  writeFileSync(logPath, `active ${token}\n`, 'utf8');
  writeFileSync(rotatedPath, 'rotated https://name:secret@example.test/private.git\n', 'utf8');
  writeFileSync(unrelatedPath, `leave ${token}\n`, 'utf8');
  chmodSync(logPath, 0o600);

  try {
    const result = scrubOrbitLogCredentials({ logPath });
    assert.equal(result.scrubbedCount, 2);
    assert.doesNotMatch(readFileSync(logPath, 'utf8'), /github_pat_/);
    assert.match(readFileSync(logPath, 'utf8'), /\[REDACTED:github-token\]/);
    assert.equal(readFileSync(rotatedPath, 'utf8'), 'rotated https://***@example.test/private.git\n');
    assert.match(readFileSync(unrelatedPath, 'utf8'), /github_pat_/);
    assert.equal(scanOrbitLogCredentialExposure({ logPath }).detected, false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Mission Control exposes the startup warning and confirmed maintenance action', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(server, /scanOrbitLogCredentialExposure\(\{ includeRotated: false \}\)/);
  assert.match(server, /items\.unshift\(_logCredentialExposureWarning\)/);
  assert.match(server, /\/api\/maintenance\/scrub-log-credentials/);
  assert.match(dashboard, /Scrub exposed credentials/);
  assert.match(dashboard, /The exposed token remains compromised and must still be revoked or rotated in GitHub\./);
});
