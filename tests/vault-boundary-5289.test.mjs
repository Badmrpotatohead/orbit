import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { auditVaultAccess, buildVaultGetResult, resolveVaultEnv } from '../src/vault-boundary.js';
import {
  redactVaultToolResult,
  setVaultRedactionEntries,
} from '../src/vault-redaction.js';
import { createPromptLogWriter } from '../src/prompt-log.js';
import { buildDeterministicCompletionNote } from '../src/queue-finalization.js';
import { appendMainEntry } from '../src/completion-log.js';
import { scrubVaultSecretFile } from '../src/vault-scrub.js';
import { runQaScript } from '../src/qa.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = join(repoRoot, 'tests', '.tmp-vault-boundary-5289');
const fakeSecret = 'rp_fake_5289_secret_value';
const entries = [{ service: 'runpod', value: fakeSecret }];

function resetTemp() {
  if (existsSync(tempRoot)) rmSync(tempRoot, { recursive: true, force: true });
  mkdirSync(tempRoot, { recursive: true });
  setVaultRedactionEntries(entries);
}

function spawnNode(script, args, env) {
  return new Promise((resolveChild, rejectChild) => {
    const child = spawn(process.execPath, ['-e', script, ...args], {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', rejectChild);
    child.on('close', (code) => resolveChild({ code, stdout, stderr }));
  });
}

test('vaultEnv injection keeps an echoed HTTP header out of tool, transcript, and completion persistence', async () => {
  resetTemp();
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ authorization: req.headers.authorization || null }));
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();

  try {
    const resolvedEnv = resolveVaultEnv(
      { RUNPOD_API_KEY: 'runpod' },
      { getSecret: (service) => service === 'runpod' ? fakeSecret : null },
    );
    assert.deepEqual(resolvedEnv.services, ['runpod']);

    const child = await spawnNode(
      "const http=require('http');http.get(process.argv[1],{headers:{authorization:'Bearer '+process.env.RUNPOD_API_KEY}},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>process.stdout.write(b));});",
      [`http://127.0.0.1:${address.port}/headers`],
      resolvedEnv.env,
    );
    assert.equal(child.code, 0, child.stderr);
    assert.match(child.stdout, new RegExp(fakeSecret));

    const toolResult = redactVaultToolResult({ content: [{ type: 'text', text: child.stdout }] });
    const toolText = toolResult.content[0].text;
    assert.doesNotMatch(toolText, new RegExp(fakeSecret));
    assert.match(toolText, /\[VAULT:runpod\]/);

    const writer = createPromptLogWriter({ promptNumber: '5289', queueId: 'orbit--q9351', logsRoot: tempRoot });
    writer.append('stdout', `${child.stdout}\n`);
    await writer.close();
    const transcript = readFileSync(writer.path, 'utf8');
    assert.doesNotMatch(transcript, new RegExp(fakeSecret));
    assert.match(transcript, /\[VAULT:runpod\]/);

    const completion = buildDeterministicCompletionNote({
      status: 'partial',
      finalState: 'partial',
      terminalReason: { headline: `script echoed ${fakeSecret}` },
    });
    assert.doesNotMatch(completion.completionNote, new RegExp(fakeSecret));
    assert.match(completion.completionNote, /\[VAULT:runpod\]/);

    const completionLog = join(tempRoot, 'COMPLETION_LOG.md');
    writeFileSync(completionLog, '# Completion Log — Fixture\n\n', 'utf8');
    appendMainEntry(completionLog, `## PROMPT #5289\n**Notes:** echoed ${fakeSecret}\n`);
    const persistedCompletion = readFileSync(completionLog, 'utf8');
    assert.doesNotMatch(persistedCompletion, new RegExp(fakeSecret));
    assert.match(persistedCompletion, /\[VAULT:runpod\]/);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});

test('orbit_run_script execution path receives vaultEnv and its deliberate echo is redactable', async () => {
  resetTemp();
  const scriptPath = join(tempRoot, 'scripts', 'qa', 'qa-vault-echo.mjs');
  mkdirSync(dirname(scriptPath), { recursive: true });
  writeFileSync(scriptPath, "console.log(JSON.stringify({pass:true,checks:[process.env.RUNPOD_API_KEY]}));\n", 'utf8');
  const resolvedEnv = resolveVaultEnv(
    { RUNPOD_API_KEY: 'runpod' },
    { getSecret: () => fakeSecret },
  );
  const result = await runQaScript('qa-vault-echo', tempRoot, { scope: 'project', env: resolvedEnv.env });
  assert.equal(result.pass, true);
  const secured = redactVaultToolResult({ content: [{ type: 'text', text: JSON.stringify(result) }] });
  assert.doesNotMatch(secured.content[0].text, new RegExp(fakeSecret));
  assert.match(secured.content[0].text, /\[VAULT:runpod\]/);
});

test('vault_get masks by default and audited unmask records caller context', () => {
  resetTemp();
  const masked = buildVaultGetResult({ service: 'runpod', value: fakeSecret });
  assert.equal(masked.unmasked, false);
  assert.doesNotMatch(masked.text, new RegExp(fakeSecret));
  assert.match(masked.text, /Use vaultEnv/);

  const unmasked = buildVaultGetResult({ service: 'runpod', value: fakeSecret, unmask: true });
  assert.equal(unmasked.text, fakeSecret);
  const auditPath = join(tempRoot, 'vault-access.jsonl');
  auditVaultAccess({
    service: 'runpod',
    reason: unmasked.auditReason,
    callerContext: { tool: 'orbit_vault_get', sessionId: 'test-5289' },
    auditPath,
    timestamp: '2026-07-16T12:00:00.000Z',
  });
  const row = JSON.parse(readFileSync(auditPath, 'utf8').trim());
  assert.equal(row.service, 'runpod');
  assert.equal(row.reason, 'unmask_parameter');
  assert.equal(row.callerContext.sessionId, 'test-5289');
  assert.equal(JSON.stringify(row).includes(fakeSecret), false);
});

test('scrub utility reports fixture hits without mutation and replaces only with --fix semantics', () => {
  resetTemp();
  const fixture = join(tempRoot, 'fixture.log');
  const original = `before ${fakeSecret} middle ${fakeSecret} after`;
  writeFileSync(fixture, original, 'utf8');

  const report = scrubVaultSecretFile(fixture, { entries, fix: false });
  assert.equal(report.total, 2);
  assert.equal(report.services.runpod, 2);
  assert.equal(readFileSync(fixture, 'utf8'), original);

  const fixed = scrubVaultSecretFile(fixture, { entries, fix: true });
  assert.equal(fixed.total, 2);
  assert.equal(readFileSync(fixture, 'utf8'), 'before [VAULT:runpod] middle [VAULT:runpod] after');
});

test.after(() => {
  setVaultRedactionEntries([]);
  if (existsSync(tempRoot)) rmSync(tempRoot, { recursive: true, force: true });
});
