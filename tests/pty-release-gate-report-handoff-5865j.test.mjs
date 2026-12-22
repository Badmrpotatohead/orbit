import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildAgentPtyPowerShellCommand } from '../src/server.js';

const require = createRequire(import.meta.url);
const pty = require('node-pty');

function resolveExecutable(name) {
  return String(execFileSync('where.exe', [name], {
    encoding: 'utf8',
    windowsHide: true,
  })).trim().split(/\r?\n/)[0];
}

function runWrapper({ pwsh, electron, childScript, root, report, iteration }) {
  const reportPath = join(root, `report-${iteration}.txt`);
  const markerPath = join(root, `marker-${iteration}.txt`);
  const observationPath = join(root, `observation-${iteration}.json`);
  const encodedReport = Buffer.from(report, 'utf8').toString('base64');
  const delayMs = iteration === 1 ? 16_000 : 0;
  const exitCode = iteration === 6 ? 7 : 0;
  const fidelityArgs = ['quoted "value"', '', 'line one\nline two', 'Résumé α'];
  const wrapper = buildAgentPtyPowerShellCommand({
    command: electron,
    args: [
      childScript,
      reportPath,
      encodedReport,
      observationPath,
      String(delayMs),
      String(exitCode),
      ...fidelityArgs,
    ],
    cwd: root,
    markerFile: markerPath,
    standardArgPassing: true,
    stdinFile: null,
    completionReportFile: reportPath,
  });
  const encodedWrapper = Buffer.from(wrapper, 'utf16le').toString('base64');

  return new Promise((resolve, reject) => {
    const child = pty.spawn(pwsh, [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      encodedWrapper,
    ], {
      cwd: root,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ORBIT_PTY_REPORT_TEST_ENV: 'inherited',
      },
      cols: 220,
      rows: 50,
      useConpty: true,
    });
    let output = '';
    let dataSubscription = null;
    let exitSubscription = null;
    const timeout = setTimeout(() => {
      try { child.kill(); } catch { /* best effort */ }
      reject(new Error(`wrapper repetition ${iteration} timed out`));
    }, 30_000);
    dataSubscription = child.onData(data => { output += String(data); });
    exitSubscription = child.onExit(({ exitCode, signal }) => {
      clearTimeout(timeout);
      try { dataSubscription?.dispose?.(); } catch { /* best effort */ }
      try { exitSubscription?.dispose?.(); } catch { /* best effort */ }
      resolve({
        exitCode,
        signal,
        output,
        reportPath,
        markerPath,
        observationPath,
        fidelityArgs,
      });
    });
  });
}

test('validated synthetic wrapper hands complete multibyte reports through real ConPTY repeatedly', {
  timeout: 120_000,
}, async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows ConPTY-only regression');
    return;
  }
  let pwsh;
  let electron;
  try {
    pwsh = resolveExecutable('pwsh.exe');
    electron = require.resolve('electron/dist/electron.exe');
  } catch {
    t.skip('pwsh.exe and Electron are required');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'orbit-pty-report-handoff-5865j-'));
  try {
    const childScript = join(root, 'gui-subsystem-child.mjs');
    writeFileSync(childScript, [
      "import { writeFileSync, renameSync } from 'node:fs';",
      "const [reportPath, encodedReport, observationPath, delayText, exitText, ...fidelityArgs] = process.argv.slice(2);",
      "const delayMs = Number(delayText || 0);",
      "if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));",
      "const content = Buffer.from(encodedReport, 'base64').toString('utf8');",
      "writeFileSync(`${reportPath}.${process.pid}.tmp`, content);",
      "renameSync(`${reportPath}.${process.pid}.tmp`, reportPath);",
      "writeFileSync(observationPath, JSON.stringify({ cwd: process.cwd(), fidelityArgs, inherited: process.env.ORBIT_PTY_REPORT_TEST_ENV || null }));",
      "process.exit(Number(exitText || 0));",
      '',
    ].join('\n'), 'utf8');
    for (let iteration = 1; iteration <= 6; iteration += 1) {
      const commit = String(iteration).padStart(40, 'a');
      const summary = `Résumé α handoff repetition ${iteration}`;
      const report = [
        '<completion_report>',
        'STATUS: Shipped',
        `COMMIT: ${commit}`,
        `SUMMARY: ${summary}`,
        'FILES: src/example.js',
        `NOTES: multiline evidence ${iteration}`,
        '</completion_report>',
        '',
      ].join('\n');
      const result = await runWrapper({
        pwsh,
        electron,
        childScript,
        root,
        report,
        iteration,
      });
      assert.equal(result.exitCode, 0, `repetition ${iteration}: ${result.output}`);
      assert.match(result.output, /<completion_report>/);
      assert.match(result.output, /STATUS: Shipped/);
      assert.match(result.output, new RegExp(`COMMIT: ${commit}`));
      assert.match(result.output, new RegExp(summary));
      assert.match(result.output, /<\/completion_report>/);
      const reportStart = result.output.indexOf('<completion_report>');
      const reportEnd = result.output.indexOf('</completion_report>', reportStart);
      const expectedBanner = iteration === 6 ? 'AGENT TASK FAILED' : 'AGENT TASK COMPLETED';
      const banner = result.output.indexOf(expectedBanner, reportEnd);
      assert.ok(reportStart >= 0 && reportEnd > reportStart && banner > reportEnd);
      assert.equal((result.output.match(new RegExp(expectedBanner, 'g')) || []).length, 1);
      if (iteration === 6) assert.doesNotMatch(result.output, /AGENT TASK COMPLETED/);
      assert.doesNotMatch(result.output, /handoff missing|synthetic PTY process failed/);
      assert.equal(existsSync(result.reportPath), false);
      assert.equal(
        String(readFileSync(result.markerPath, 'utf8')).trim(),
        iteration === 6 ? '7' : '0',
      );
      assert.deepEqual(
        JSON.parse(readFileSync(result.observationPath, 'utf8')),
        {
          cwd: root,
          fidelityArgs: result.fidelityArgs,
          inherited: 'inherited',
        },
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
