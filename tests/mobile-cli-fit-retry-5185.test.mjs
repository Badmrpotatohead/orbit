import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(__dirname, '../orbit-mobile/src/components/CLI.tsx'), 'utf8');

test('mobile CLI waits for a measurable host and retries fitting instead of sending 80x24 on WebSocket open', () => {
  const fitAndResize = source.slice(source.indexOf('const fitAndResize'), source.indexOf('const ensureTerminal'));
  const onOpenStart = source.indexOf('ws.onopen = () =>');
  const onOpen = source.slice(onOpenStart, source.indexOf('ws.onmessage', onOpenStart));

  assert.match(fitAndResize, /host\.clientWidth <= 0 \|\| host\.clientHeight <= 0/);
  assert.match(fitAndResize, /attemptsRemaining > 0/);
  assert.match(fitAndResize, /requestAnimationFrame\(\(\) => fitAndSendWhenLaidOut/);
  assert.doesNotMatch(onOpen, /cols: terminal\?\.cols \|\| 80/);
  assert.match(onOpen, /fitAndResize\(\)/);
});
