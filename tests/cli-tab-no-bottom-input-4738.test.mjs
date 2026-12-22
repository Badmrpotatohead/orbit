import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const dashboardHtml = readFileSync('src/dashboard.html', 'utf8');
const dashboardCss = readFileSync('src/dashboard.css', 'utf8');

test('project-detail CLI tab has no separate bottom command input', () => {
  const removedInputMarkers = [
    'pd-cli-input-area',
    'pw-cli-composer',
    'pd-cli-input-bar',
    'pd-cli-input-idle',
    'pd-cli-stdin',
    '_pdCliUpdateInputBar',
    '_pdCliSendInput',
    '_inputAreaId',
    '_inputHistory',
  ];

  for (const marker of removedInputMarkers) {
    assert.equal(dashboardHtml.includes(marker), false, `${marker} should not remain in dashboard HTML`);
    assert.equal(dashboardCss.includes(marker), false, `${marker} should not remain in dashboard CSS`);
  }
});

test('project-detail CLI tab still sends direct xterm input to the PTY websocket', () => {
  assert.match(
    dashboardHtml,
    /entry\._ptyWsInputDisposable\s*=\s*entry\.term\.onData/,
    'xterm onData input bridge should remain',
  );
  assert.match(
    dashboardHtml,
    /ws\.send\(JSON\.stringify\(\{\s*type:\s*'input',\s*data\s*\}\)\)/,
    'terminal keystrokes should still be sent as PTY input frames',
  );
});
