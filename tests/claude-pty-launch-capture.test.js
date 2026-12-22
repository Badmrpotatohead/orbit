import test from 'node:test';
import { createWindowsAgentPtyShellResolver } from '../src/agent-pty-shell.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bindReleaseGatePtyReportFile,
  buildAgentPtyPowerShellCommand,
  buildAgentPtyPosixShellArgs,
  encodedAgentPtyPowerShellWrapperLength,
  resolveAuthoritativeExitObservation,
  resolveReleaseGatePtyReportFile,
  writeClaudePtyLaunchCapture,
} from '../src/server.js';
import { BROKER_EXIT_CONTRACT } from '../src/broker-exit-delivery.js';

test('supported broker shells preserve nonzero exit without a marker side channel', () => {
  const options = { command: 'synthetic-agent', args: ['prompt'], cwd: 'C:\\repo', markerFile: 'exit.marker', exitDeliveryContract: BROKER_EXIT_CONTRACT };
  const powershell = buildAgentPtyPowerShellCommand(options);
  assert.match(powershell, /\$orbitAgentExitCode = .*LASTEXITCODE/);
  assert.match(powershell, /exit \$orbitAgentExitCode$/);
  assert.doesNotMatch(powershell, /Set-Content -LiteralPath/);
  const posix = buildAgentPtyPosixShellArgs(options)[1];
  assert.match(posix, /orbit_exit=\$\?/);
  assert.match(posix, /exit "\$orbit_exit"/);
  assert.doesNotMatch(posix, /> "\$orbit_marker"/);
});

test('Windows PTY shell discovery checks deterministic pwsh paths before PATH lookup', async () => {
  const calls = [];
  const resolver = createWindowsAgentPtyShellResolver({
    env: { ProgramFiles: 'C:\\Program Files' },
    pathExists: () => true,
    run: async path => { calls.push(path); return { stdout: '7.3|Standard' }; },
  });
  assert.equal((await resolver()).standardArgPassing, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /PowerShell.*7.*pwsh.exe$/);
});

test('release-gate PTY wrapper emits an agent-owned completion report before the exit banner', () => {
  const reportPath = join(tmpdir(), "release-gate report 'q1'.txt");
  const wrapper = buildAgentPtyPowerShellCommand({
    command: 'synthetic-agent',
    args: ['prompt'],
    cwd: 'C:\\repo',
    markerFile: join(tmpdir(), 'orbit-test.marker'),
    standardArgPassing: true,
    stdinFile: null,
    completionReportFile: reportPath,
  });

  const reportRead = wrapper.indexOf('[IO.File]::ReadAllText');
  const payloadBuild = wrapper.indexOf('$orbitCompletionPayload = $orbitCompletionReport +', reportRead);
  const reportWrite = wrapper.indexOf('[Console]::Out.Write($orbitCompletionPayload)', payloadBuild);
  const reportFlush = wrapper.indexOf('[Console]::Out.Flush()', reportWrite);
  const reportDrain = wrapper.indexOf('Start-Sleep -Milliseconds 1000', reportFlush);
  const reportDelete = wrapper.indexOf('Remove-Item -LiteralPath', reportDrain);
  const completionBanner = wrapper.indexOf('AGENT TASK COMPLETED', payloadBuild);
  const markerWrite = wrapper.indexOf('Set-Content -LiteralPath');
  assert.equal(reportRead > 0, true);
  assert.match(wrapper, /\[Diagnostics\.ProcessStartInfo\]::new\(\)/);
  assert.match(wrapper, /\.UseShellExecute = \$false/);
  assert.match(wrapper, /\.ArgumentList\.Add\('prompt'\)/);
  assert.match(wrapper, /\.WaitForExit\(\)/);
  assert.match(wrapper, /\.ExitCode/);
  assert.match(wrapper, /\.Dispose\(\)/);
  assert.doesNotMatch(wrapper, /& 'synthetic-agent'/);
  assert.equal(payloadBuild > reportRead, true);
  assert.equal(completionBanner > payloadBuild, true);
  assert.equal(reportWrite > completionBanner, true);
  assert.equal(reportFlush > reportWrite, true);
  assert.equal(reportDrain > reportFlush, true);
  assert.equal(reportDelete > reportDrain, true);
  assert.equal(markerWrite > reportDelete, true);
  assert.doesNotMatch(wrapper, /\[Console\]::Out\.Write\(\$orbitCompletionReport\)/);
  assert.match(wrapper, /release-gate report ''q1''\.txt/);
});

test('ordinary PTY wrapper retains the native call-operator path', () => {
  const wrapper = buildAgentPtyPowerShellCommand({
    command: 'C:\\Program Files\\agent.exe',
    args: ['arg one', ''],
    cwd: 'C:\\repo',
    markerFile: 'C:\\tmp\\exit.txt',
    standardArgPassing: true,
    stdinFile: null,
  });
  assert.match(wrapper, /& 'C:\\Program Files\\agent\.exe' 'arg one' ''/);
  assert.match(wrapper, /\$global:LASTEXITCODE/);
  assert.doesNotMatch(wrapper, /ProcessStartInfo|ArgumentList|WaitForExit/);
});

test('release-gate PTY report paths are exact-attempt scoped and bound once', () => {
  const first = resolveReleaseGatePtyReportFile({
    configDir: 'C:\\orbit-state',
    queueRowId: 7,
    launchAttemptId: '11111111-1111-4111-8111-111111111111',
  });
  const second = resolveReleaseGatePtyReportFile({
    configDir: 'C:\\orbit-state',
    queueRowId: 7,
    launchAttemptId: '22222222-2222-4222-8222-222222222222',
  });
  assert.notEqual(first, second);
  assert.match(first, /q7-attempt-11111111-1111-4111-8111-111111111111\.txt$/);
  assert.equal(
    bindReleaseGatePtyReportFile('before\nSTUB_REPORT_FILE: stale\n\nafter', first),
    `before\nSTUB_REPORT_FILE: ${first}\n\nafter`,
  );
  assert.throws(
    () => resolveReleaseGatePtyReportFile({
      configDir: 'C:\\orbit-state',
      queueRowId: 7,
      launchAttemptId: '',
    }),
    /exact launch attempt id/,
  );
  assert.throws(
    () => bindReleaseGatePtyReportFile(
      'STUB_REPORT_FILE: one\nSTUB_REPORT_FILE: two',
      first,
    ),
    /multiple report-file directives/,
  );
});

test('authoritative exit uses the agent marker while preserving a distinct PTY wrapper observation', () => {
  const clean = resolveAuthoritativeExitObservation({
    wrapperExitCode: 1,
    wrapperSignal: null,
    markerExitCode: 0,
    ptyMode: true,
    completionEvidenceClose: true,
  });
  assert.equal(clean.code, 0);
  assert.equal(clean.signal, null);
  assert.equal(clean.layer, 'agent-command-marker');
  assert.equal(clean.disagreement, true);
  assert.deepEqual(clean.observations.wrapper, { code: 1, signal: null, layer: 'pty-shell' });
  assert.deepEqual(clean.observations.agentMarker, { code: 0, signal: null, layer: 'agent-command-marker' });

  const failed = resolveAuthoritativeExitObservation({
    wrapperExitCode: 7,
    wrapperSignal: null,
    markerExitCode: 7,
    ptyMode: true,
  });
  assert.equal(failed.code, 7);
  assert.equal(failed.signal, null);
  assert.equal(failed.layer, 'agent-command-marker');
  assert.equal(failed.disagreement, false);
});

test('terminal-evidence teardown is named when Orbit closes the wrapper before an agent marker exists', () => {
  const observed = resolveAuthoritativeExitObservation({
    wrapperExitCode: 1,
    wrapperSignal: 'SIGTERM',
    markerExitCode: null,
    ptyMode: true,
    completionEvidenceClose: true,
  });
  assert.equal(observed.code, 0);
  assert.equal(observed.signal, null);
  assert.equal(observed.layer, 'terminal-completion-evidence');
  assert.equal(observed.reason, 'orbit-closed-wrapper-after-terminal-evidence');
  assert.equal(observed.disagreement, true);
});

test('headless native nonzero exit remains authoritative without PTY normalization', () => {
  const observed = resolveAuthoritativeExitObservation({
    wrapperExitCode: 9,
    wrapperSignal: null,
    ptyMode: false,
  });
  assert.equal(observed.code, 9);
  assert.equal(observed.signal, null);
  assert.equal(observed.layer, 'child-process');
  assert.equal(observed.disagreement, false);
});

test('PTY completion banner cannot independently settle a failed queue row', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const branchStart = source.indexOf(
    'agent exited ${_agentExit} (banner fired) — deferring failure settlement to process exit',
  );
  const branchEnd = source.indexOf(
    '_fireCompletionSignal(`pty-agent-failed-exit-${_agentExit}`);',
    branchStart,
  );
  assert.ok(branchStart >= 0 && branchEnd > branchStart);
  const branch = source.slice(branchStart, branchEnd);
  assert.doesNotMatch(branch, /queueUpdateStatus|finalizeRun|_appendCompletionEntry|releaseProjectLock/);
});

test('release-gate fixture publishes the PTY report handoff atomically', () => {
  const source = readFileSync(
    new URL('./fixtures/release-gate-stub-agent.mjs', import.meta.url),
    'utf8',
  );
  const tempWrite = source.indexOf('await writeFile(reportTempFile');
  const publishRename = source.indexOf('await rename(reportTempFile, inheritedReportFile)', tempWrite);
  assert.ok(tempWrite >= 0);
  assert.ok(publishRename > tempWrite);
  assert.doesNotMatch(source, /await writeFile\(inheritedReportFile,\s*`\$\{report\}/);
});

test('Claude PTY launch capture writes durable payload artifact with exact wrapper length and content', async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-claude-pty-capture-'));
  const effectiveContent = [
    '[ORBIT SYSTEM - read before anything else]',
    'ACTIVE PROJECT: orbit | PATH: C:\\Sivants Projects\\Orbit',
    '[END ORBIT SYSTEM]',
    '',
    'Body with "quotes" and a divider.',
    '---',
    'tail marker',
  ].join('\n');
  const ptyArgs = ['--permission-mode', 'bypassPermissions', effectiveContent];
  const encodedWrapperLength = encodedAgentPtyPowerShellWrapperLength({
    command: 'claude',
    args: ptyArgs,
    cwd: projectRoot,
    markerFile: join(tmpdir(), 'orbit-test.marker'),
    standardArgPassing: true,
    stdinFile: null,
  });
  const compositionMetadata = {
    systemBytes: 123,
    promptBodyBytes: 456,
    totalBytes: Buffer.byteLength(effectiveContent, 'utf8'),
  };

  try {
    const capture = await writeClaudePtyLaunchCapture({
      projectRoot,
      queueRowId: 4790,
      effectiveContent,
      encodedWrapperLength,
      compositionMetadata,
      createdAt: '2026-07-08T12:00:00.000Z',
    });

    assert.equal(capture.encodedWrapperChars, encodedWrapperLength);
    assert.equal(capture.effectiveContentBytes, Buffer.byteLength(effectiveContent, 'utf8'));
    assert.ok(capture.path.replace(/\\/g, '/').endsWith('/.orbit/runs/4790.claude-pty-payload.json'));

    const parsed = JSON.parse(readFileSync(capture.path, 'utf8'));
    assert.equal(parsed.kind, 'claude-pty-launch-capture');
    assert.equal(parsed.queueRowId, 4790);
    assert.equal(parsed.encodedWrapperChars, encodedWrapperLength);
    assert.equal(parsed.effectiveContentBytes, Buffer.byteLength(effectiveContent, 'utf8'));
    assert.equal(parsed.effectiveContent, effectiveContent);
    assert.deepEqual(parsed.compositionMetadata, compositionMetadata);

    if (process.platform !== 'win32') {
      assert.equal(statSync(join(projectRoot, '.orbit', 'runs')).mode & 0o777, 0o700);
      assert.equal(statSync(capture.path).mode & 0o777, 0o600);
    }
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
    const { resetScanExecutorForTests } = await import('../src/scan-executor.js');
    await resetScanExecutorForTests();
  }
});
