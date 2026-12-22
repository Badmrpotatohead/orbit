import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  _parseCodexStatusSnapshot,
  buildCodexStatusProbeArgs,
  codexStatusUsageUnavailableMessage,
  isCodexStatusUsageSupported,
} from '../src/server.js';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('Codex status probe uses the interactive-runs launch shape with MCP and notify disabled', () => {
  const cwd = 'C:\\Orbit Probe';
  const args = buildCodexStatusProbeArgs(cwd);

  assert.deepEqual(args, [
    '--no-alt-screen',
    '--yolo',
    '--cd', cwd,
    '-c', 'mcp_servers={}',
    '-c', 'notify=[]',
  ]);
  assert.equal(args.includes('--no-alt-screen'), true);
  assert.equal(args.includes('mcp_servers={}'), true);
  assert.equal(args.includes('notify=[]'), true);
});

test('Codex 0.157 local status probing is disabled because its panel has no usage rows', () => {
  // Reduced directly from the captured 0.157 `/status` delta: it redraws the
  // composer and spinner but emits no `5h limit` or `Weekly limit` row.
  const captured0157Status = `
╭────────────────────────────────────────────────╮
│ >_ OpenAI Codex (v0.157.0)                     │
│ model: GPT-6-Sol high                           │
│ directory: C:\\Sivants Projects\\Orbit             │
╰────────────────────────────────────────────────╯
› Ask Codex to do anything
? for shortcuts
`;

  assert.equal(_parseCodexStatusSnapshot(captured0157Status), null);
  assert.equal(isCodexStatusUsageSupported('codex-cli 0.157.0'), false);
  assert.equal(codexStatusUsageUnavailableMessage('codex-cli 0.157.0'), 'Codex usage is unavailable for codex-cli 0.157.0.');
  assert.equal(isCodexStatusUsageSupported('codex-cli 0.156.1'), true);
});

test('Codex 0.157 disables the boot and 15-minute status timer before it can launch a probe', () => {
  const schedulerStart = serverSource.indexOf('const _startCodexStatusUsageRefresh = async () =>');
  const schedulerEnd = serverSource.indexOf("void _startCodexStatusUsageRefresh().catch", schedulerStart);
  assert.ok(schedulerStart >= 0 && schedulerEnd > schedulerStart);
  const scheduler = serverSource.slice(schedulerStart, schedulerEnd);

  const unsupportedGuard = scheduler.indexOf('if (!isCodexStatusUsageSupported(codexVersion))');
  const interval = scheduler.indexOf('setInterval(() =>');
  assert.ok(unsupportedGuard >= 0 && interval > unsupportedGuard);
  assert.match(scheduler, /_markCodexStatusUsageUnavailable\(codexVersion\);\s*return;/);
  assert.match(scheduler, /CODEX_STATUS_REFRESH_INTERVAL_MS/);
});
