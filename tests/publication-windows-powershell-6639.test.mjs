import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import {
  evaluateWindowsPublicationBrokerCertification,
  sealWindowsPublicationBrokerCertificationReceipt,
} from '../src/windows-publication-security-boundary.js';

const sourceRoot = resolve(import.meta.dirname, '..');
const scriptPath = join(sourceRoot, 'scripts', 'windows-publication-broker.ps1');
const stressScriptPath = join(sourceRoot, 'scripts', 'windows-publication-broker-certification-stress.ps1');
const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function directoryInventory(path) {
  if (!existsSync(path)) return { exists: false, entries: [] };
  return {
    exists: true,
    entries: readdirSync(path, { recursive: true, withFileTypes: true })
      .map(entry => `${entry.isDirectory() ? 'd' : 'f'}:${entry.parentPath || entry.path}:${entry.name}`)
      .sort(),
  };
}

function serviceInventory() {
  const command = [
    "$names=@(Get-Service -Name 'OrbitBrokerCert6635*','OrbitBrokerForeign6635*' -ErrorAction SilentlyContinue|ForEach-Object{$_.Name}|Sort-Object)",
    '$names|ConvertTo-Json -Compress',
  ].join(';');
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], {
    cwd: sourceRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function processInventory() {
  const command = "$rows=@(Get-Process -Name 'OrbitPublicationBroker' -ErrorAction SilentlyContinue|ForEach-Object{$_.Id}|Sort-Object);$rows|ConvertTo-Json -Compress";
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], {
    cwd: sourceRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function protectedResourceInventory() {
  return {
    certificationRoot: directoryInventory(join(process.env.ProgramData, 'Orbit', 'publication-broker-certification')),
    productionRoot: directoryInventory(join(process.env.ProgramData, 'Orbit', 'publication-workspaces')),
    services: serviceInventory(),
    processes: processInventory(),
  };
}

test('Windows PowerShell 5.1 parses and tokenizes the credential helper as a return statement', {
  skip: process.platform !== 'win32' && 'requires Windows PowerShell 5.1',
}, () => {
  const escapedScriptPath = scriptPath.replaceAll("'", "''");
  const command = [
    '$tokens=$null;$errors=$null',
    `$ast=[Management.Automation.Language.Parser]::ParseFile('${escapedScriptPath}',[ref]$tokens,[ref]$errors)`,
    "$fn=$ast.Find({param($n)$n-is[Management.Automation.Language.FunctionDefinitionAst]-and$n.Name-eq'New-RandomCredential'},$true)",
    '$returns=@($fn.Body.FindAll({param($n)$n-is[Management.Automation.Language.ReturnStatementAst]},$true))',
    '$fnTokens=@($tokens|Where-Object{$_.Extent.StartOffset-ge$fn.Extent.StartOffset-and$_.Extent.EndOffset-le$fn.Extent.EndOffset}|ForEach-Object{$_.Kind.ToString()})',
    `$ambiguousKeywordTokens=@($tokens|Where-Object{$_.Text.StartsWith('return[')-or$_.Text.StartsWith("throw'")-or$_.Text.StartsWith('throw"')}|ForEach-Object{$_.Text})`,
    '[ordered]@{parserErrors=@($errors|ForEach-Object{$_.Message});functionFound=$null-ne$fn;returnStatementCount=$returns.Count;tokenKinds=$fnTokens;ambiguousKeywordTokens=$ambiguousKeywordTokens}|ConvertTo-Json -Depth 5 -Compress',
  ].join(';');
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], {
    cwd: sourceRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const parsed = JSON.parse(result.stdout);
  const source = readFileSync(scriptPath, 'utf8');
  assert.deepEqual(parsed.parserErrors, []);
  assert.equal(parsed.functionFound, true);
  assert.equal(parsed.returnStatementCount, 1);
  assert.ok(parsed.tokenKinds.includes('Return'));
  assert.deepEqual(parsed.ambiguousKeywordTokens, []);
  assert.doesNotMatch(source, /\b(?:return|throw)(?=[\['"])/i);
  assert.match(source, /return\s+\[Convert\]::ToBase64String\(\$bytes\)/);
});

test('every embedded Add-Type helper compiles under Windows PowerShell 5.1 without machine resources', {
  skip: process.platform !== 'win32' && 'requires Windows PowerShell 5.1',
}, () => {
  assert.equal(existsSync(powershell), true, `Windows PowerShell 5.1 is required at ${powershell}`);
  const source = readFileSync(scriptPath, 'utf8');
  const addTypeBlocks = source.match(/Add-Type\s+-TypeDefinition\s+@'/g) || [];
  assert.equal(addTypeBlocks.length, 1, 'every embedded Add-Type block must be accounted for');
  const embeddedCSharp = source.match(/Add-Type\s+-TypeDefinition\s+@'([\s\S]*?)'@/)?.[1] || '';
  assert.match(embeddedCSharp, /class Privilege/);
  assert.match(embeddedCSharp, /class PathIdentity/);
  assert.doesNotMatch(embeddedCSharp, /\bout\s+var\b|\busing\s+var\b|\brecord\s+|=>|\?\?=|\bis\s+not\b/);

  const certificationRoot = join(process.env.ProgramData, 'Orbit', 'publication-broker-certification');
  const sourceTempRoot = join(sourceRoot, '.orbit', 'tmp');
  const before = {
    certificationRoot: directoryInventory(certificationRoot),
    sourceTempRoot: directoryInventory(sourceTempRoot),
    services: serviceInventory(),
  };
  const result = spawnSync(powershell, [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    scriptPath,
    '-Mode',
    'CompileHelpers',
  ], {
    cwd: sourceRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const receipt = JSON.parse(result.stdout);
  const after = {
    certificationRoot: directoryInventory(certificationRoot),
    sourceTempRoot: directoryInventory(sourceTempRoot),
    services: serviceInventory(),
  };

  assert.deepEqual(after, before);
  assert.equal(receipt.mode, 'compile-helpers');
  assert.equal(receipt.windowsPowerShell51, true);
  assert.equal(receipt.powerShellEdition, 'Desktop');
  assert.equal(receipt.powerShellMajor, 5);
  assert.match(receipt.hostExecutable, /WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  assert.equal(receipt.addTypeBlocksCompiled, addTypeBlocks.length);
  assert.deepEqual(receipt.helperTypes, [
    'Orbit.PublicationBroker.Privilege',
    'Orbit.PublicationBroker.PathIdentity',
  ]);
  assert.equal(receipt.complete, true);
  assert.equal(receipt.machineMutationsPerformed, false);
});

test('Windows PowerShell 5.1 stress harness covers historical failures, bootstrap branches, and repeated zero-residue rollback', {
  skip: process.platform !== 'win32' && 'requires Windows PowerShell 5.1',
  timeout: 300_000,
}, () => {
  const before = protectedResourceInventory();
  const result = spawnSync(powershell, [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    stressScriptPath,
    '-Iterations',
    '3',
  ], {
    cwd: sourceRoot,
    encoding: 'utf8',
    timeout: 280_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const stress = JSON.parse(result.stdout);
  assert.equal(stress.mode, 'windows-powershell-5.1-certification-stress');
  assert.equal(stress.windowsPowerShell51, true);
  assert.equal(stress.iterations, 3);
  assert.equal(stress.parser.complete, true);
  assert.equal(stress.addType.compiled, true);
  assert.equal(stress.pureHelpers.complete, true);
  assert.deepEqual(stress.pureHelpers.executed, stress.pureHelpers.required);
  assert.equal(stress.readinessBoundary.complete, true);
  assert.deepEqual(stress.readinessBoundary.forbiddenReachable, null);
  assert.deepEqual(stress.readinessBoundary.prohibitedPatterns, null);
  assert.deepEqual(stress.legacyFailures, {
    complete: true,
    prompt6637AddTypeCompilerFailure: true,
    prompt6639bAdjacentReturnTokenFailure: true,
    prompt6654ReadinessEtwPrivilegeFailure: true,
  });
  assert.equal(stress.bootstrap.complete, true);
  assert.equal(stress.bootstrap.runCount, 24);
  assert.deepEqual(stress.bootstrap.coveredBranches, stress.bootstrap.branchInventory);
  assert.ok(stress.bootstrap.runs.every(run => run.cleanupSucceeded === true));
  assert.ok(stress.bootstrap.runs.every(run => run.receipt.verdict === 'BLOCKED'));
  assert.ok(stress.bootstrap.runs.every(run => run.receipt.liveCertified === false));
  assert.ok(stress.bootstrap.runs.every(run => run.receipt.windowsExclusivityProven === false));
  assert.equal(stress.residue.complete, true);
  assert.deepEqual(protectedResourceInventory(), before);

  const fixture = spawnSync(powershell, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath,
    '-Mode', 'StressFixture', '-FailureBoundary', 'observer-start',
  ], { cwd: sourceRoot, encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
  assert.equal(fixture.status, 0, fixture.stderr || fixture.stdout);
  const simulated = JSON.parse(fixture.stdout).receipt;
  assert.equal(simulated.evidenceKind, 'windows-simulated-certification-bootstrap-fixture');
  assert.equal(simulated.simulatedEvidence, true);
  assert.equal(simulated.verdict, 'BLOCKED');
  assert.equal(simulated.liveCertified, false);
  assert.equal(simulated.windowsExclusivityProven, false);
  assert.equal(sealWindowsPublicationBrokerCertificationReceipt(simulated).evidenceDigest, simulated.evidenceDigest);
  const evaluated = evaluateWindowsPublicationBrokerCertification({
    evidence: simulated,
    platform: 'win32',
    expectedSourceCommit: simulated.sourceCommit,
  });
  assert.equal(evaluated.proven, false);
});
