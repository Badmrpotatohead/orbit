import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { createSafeWriter, isClosedPipeError } = require('../scripts/performance-recovery-safe-stdio.cjs');

test('#6585 safe diagnostic writer absorbs a closed parent pipe', () => {
  const stream = new EventEmitter();
  let closedCount = 0;
  stream.destroyed = false;
  stream.writableEnded = false;
  stream.write = () => {
    const error = Object.assign(new Error('broken pipe'), { code: 'EPIPE' });
    stream.emit('error', error);
  };

  const writer = createSafeWriter(stream, { onClosed: () => { closedCount += 1; } });
  assert.doesNotThrow(() => writer.write('progress\n'));
  assert.equal(writer.isWritable(), false);
  assert.equal(closedCount, 1);
  assert.equal(writer.write('ignored after closure\n'), false);
  assert.equal(isClosedPipeError(writer.lastError()), true);
});

test('#6585 Electron authority records parent disconnects and never writes progress directly', () => {
  const source = readFileSync(new URL('../scripts/performance-recovery-renderer-soak-electron.mjs', import.meta.url), 'utf8');
  assert.match(source, /process\.once\('disconnect'/);
  assert.match(source, /authority parent disconnected before shutdown acknowledgement/);
  assert.match(source, /atomicWriteJson\(`\$\{outputPath\}\.error\.json`/);
  assert.match(source, /app\.on\('window-all-closed', \(\) => \{\}\)/);
  assert.match(source, /window\.on\('closed',[\s\S]{0,200}reportPhase\('window-closed'/);
  assert.match(source, /window\.on\('unresponsive',[\s\S]{0,200}reportPhase\('window-unresponsive'/);
  assert.match(source, /stdoutWriter\.write\(`\$\{consoleMessage\}\\n`\)/);
  assert.doesNotMatch(source, /process\.stdout\.write\(/);
  assert.doesNotMatch(source, /process\.stderr\.write\(/);
});

test('#6585 fixture shutdown closes SSE streams before awaiting server close', () => {
  const source = readFileSync(new URL('../scripts/performance-recovery-renderer-soak-electron.mjs', import.meta.url), 'utf8');
  assert.match(source, /for \(const stream of \[\.\.\.dashboardStreams, \.\.\.terminalStreams\]\)/);
  assert.match(source, /try \{ stream\.end\(\); \} catch \{\}/);
  assert.match(source, /dashboardStreams\.clear\(\)/);
  assert.match(source, /terminalStreams\.clear\(\)/);
  assert.match(source, /authority\.stop\(\);\s*await new Promise\(\(resolve\) => authority\.server\.close\(resolve\)\)/);
});

test('#6585 control lane can disable History virtualization without enforcing its mounted-card bound', () => {
  const source = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  assert.match(
    source,
    /reconcileRoot\.querySelectorAll\(':scope > \[data-render-key\]'\)\.length/,
  );
  assert.doesNotMatch(
    source,
    /if \(section === 'history' && reconcileRoot\.childElementCount > historyMountedBound\)/,
  );
  assert.match(
    source,
    /_rpRunViewportTransaction\(\{ reason: 'navigation' \}, \(\) => \{\s*_rpPipelineReconcileSectionDom\('history'/,
  );
  assert.match(source, /focusedHistoryCard\.blur\(\)/);
  assert.match(source, /selection\?\.isCollapsed === false/);
});
