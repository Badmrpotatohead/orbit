import assert from 'node:assert/strict';
import test from 'node:test';

import {
  classifyProviderRefusal,
  createProviderRefusalScanner,
} from '../src/provider-launch-failure.js';
import {
  cleanProviderText,
  createHarnessFallbackContinuationScanner,
  createHarnessModelFallbackScanner,
  extractHarnessModelFallback,
  extractUsageBlockDetails,
} from '../src/provider-usage-block.js';
import { createReportCaptureWindow } from '../src/report-capture-window.js';
import { createIncrementalPtyScanner } from '../src/pty-stream-scan-core.js';

test('#7599 provider refusal scanner detects quota and auth failures across chunk boundaries', () => {
  const refusalOutput = "\x1b[31mError: You've hit your usage limit. Try again at 4:00 PM UTC.\x1b[0m\n";
  const scanner = createProviderRefusalScanner();

  // Split refusal across two chunks
  const splitPoint = 18;
  const chunk1 = refusalOutput.slice(0, splitPoint);
  const chunk2 = refusalOutput.slice(splitPoint);

  const clean1 = cleanProviderText(chunk1);
  const clean2 = cleanProviderText(chunk2);

  const res1 = scanner(chunk1, 'stdout', clean1);
  assert.equal(res1, null, 'partial chunk before keyword does not trigger refusal');

  const res2 = scanner(chunk2, 'stdout', clean2);
  assert.ok(res2, 'refusal split across chunks is detected');
  assert.equal(res2.failureClass, 'quota');
  assert.equal(res2.usageBlock.resetText, '4:00 PM UTC');
});

test('#7599 harness model fallback and continuation scanner detect split markers and idle composer', () => {
  const fallbackScanner = createHarnessModelFallbackScanner();
  const continuationScanner = createHarnessFallbackContinuationScanner();

  const msg = 'Automatically switched to Luna Reserve xhigh due to usage limits.\n';
  const splitIndex = 25;
  const c1 = msg.slice(0, splitIndex);
  const c2 = msg.slice(splitIndex);

  const cleanC1 = cleanProviderText(c1);
  const cleanC2 = cleanProviderText(c2);

  assert.equal(fallbackScanner(c1, 'stdout', cleanC1), null);
  const fallback = fallbackScanner(c2, 'stdout', cleanC2);
  assert.ok(fallback, 'split harness model fallback detected');
  assert.equal(fallback.model, 'Luna Reserve');
  assert.equal(fallback.effort, 'xhigh');

  // Feed into continuation scanner
  assert.equal(continuationScanner(c1, cleanC1), null);
  assert.equal(continuationScanner(c2, cleanC2), null);

  const idleChunk = '› Ask Codex to do anything\n';
  const continuation = continuationScanner(idleChunk, cleanProviderText(idleChunk));
  assert.ok(continuation, 'continuation triggered when composer appears');
  assert.equal(continuation.trigger, 'harness-fallback-idle-composer');
  assert.equal(continuation.fallback.model, 'Luna Reserve');
});

test('#7599 report capture window detects completion report split across chunks with single-pass cleaning', () => {
  const window = createReportCaptureWindow();
  const report = [
    'Some preceding text before report...',
    '<completion_report>',
    'STATUS: Shipped',
    'SUMMARY: Unified live agent output scanning.',
    'FILES: src/spawn/spawn-claude-code.js, src/provider-launch-failure.js',
    'COMMIT: 92b5007b',
    'NOTES: Landed, unobserved.',
    '</completion_report>',
    'Trailing noise that should be cut off',
  ].join('\n');

  // Split in the middle of opening tag and closing tag
  const split1 = report.indexOf('<completion_') + 6;
  const chunk1 = report.slice(0, split1);
  const chunk2 = report.slice(split1);

  window.append(chunk1, cleanProviderText(chunk1));
  assert.equal(window.closed, false);

  window.append(chunk2, cleanProviderText(chunk2));
  assert.equal(window.closed, true);
  assert.match(window.value(), /Unified live agent output scanning/);
  assert.match(window.value(), /COMMIT: 92b5007b/);
  assert.doesNotMatch(window.value(), /Trailing noise/);
});

test('#7599 each scanner maintains detection fidelity on recorded stream', () => {
  const streamChunks = [
    'Starting prompt execution...\n',
    '\x1b[32m✔ Project configured\x1b[0m\n',
    'Automatically switched to Luna Reserve high due to usage limits.\n',
    'Turn failed: Model output truncated: provider stop reason `length`; no complete response or tool call was accepted.\n',
    '<completion_report>\nSTATUS: Shipped\nSUMMARY: Stream fidelity verified\nFILES: src/server.js\nCOMMIT: a1b2c3d4\nNOTES: None\n</completion_report>\n',
  ];

  const refusalScanner = createProviderRefusalScanner();
  const fallbackScanner = createHarnessModelFallbackScanner();
  const continuationScanner = createHarnessFallbackContinuationScanner();
  const reportWin = createReportCaptureWindow();
  const ptyScanner = createIncrementalPtyScanner({ sessionId: 'stream-test', agentLabel: 'codewhale' });

  let observedFallback = null;
  let ptyEvents = [];
  let seq = 1;

  for (const chunk of streamChunks) {
    const clean = cleanProviderText(chunk);
    refusalScanner(chunk, 'stdout', clean);
    const fb = fallbackScanner(chunk, 'stdout', clean);
    if (fb) observedFallback = fb;
    continuationScanner(chunk, clean);
    reportWin.append(chunk, clean);
    ptyEvents.push(...ptyScanner.push(chunk, seq++));
  }

  assert.ok(observedFallback, 'harness fallback detected on stream');
  assert.equal(observedFallback.model, 'Luna Reserve');
  assert.equal(observedFallback.effort, 'high');

  assert.ok(reportWin.closed, 'report window captured closed report');
  assert.match(reportWin.value(), /STATUS: Shipped/);

  const truncEvent = ptyEvents.find(e => e.metadata?.label === 'codewhale-turn-truncated');
  assert.ok(truncEvent, '#7578 truncation continuation detected on codewhale runner stream');

  const reportEvent = ptyEvents.find(e => e.metadata?.kind === 'completion_report');
  assert.ok(reportEvent, 'PTY completion report detected');
});
