import test from 'node:test';
import assert from 'node:assert/strict';
import xtermHeadless from '@xterm/headless';

import { createPtyScreenMirror } from '../src/pty-screen-mirror.js';

const { Terminal } = xtermHeadless;
const write = (term, data) => new Promise((resolve) => term.write(data, resolve));

// A viewer xterm seeded from a mirror snapshot must report mouse events in the
// encoding the agent asked for. Before #8553's follow-up the snapshot restored
// any-motion tracking (?1003h) without SGR encoding (?1006h), so hovering over
// a freshly opened run pane sent legacy X10 reports (ESC [ M + 3 raw bytes).
// The agent read the ESC as an interrupt and the raw bytes as typed text.
async function seededViewerMouseReport(agentSetup) {
  const mirror = createPtyScreenMirror({ cols: 120, rows: 40, debounceMs: 1 });
  mirror.feed(agentSetup);
  const snapshot = await mirror.beginSnapshot().promise;
  mirror.dispose?.();

  const viewer = new Terminal({ cols: 120, rows: 40, allowProposedApi: true });
  await write(viewer, snapshot);
  const sent = [];
  viewer.onData((data) => sent.push(data));
  viewer.onBinary?.((data) => sent.push(data));
  // Internal API: the same path xterm's DOM mouse handler drives on hover.
  viewer._core.coreMouseService.triggerMouseEvent({
    col: 56, row: 17, button: 3, action: 32, ctrl: false, alt: false, shift: false,
  });
  viewer.dispose();
  return { snapshot, sent };
}

test('snapshot replays SGR mouse encoding so hover never emits an X10 report', async () => {
  const { snapshot, sent } = await seededViewerMouseReport(
    '\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h\x1b[?2004hDo you want to proceed?',
  );
  assert.ok(snapshot.endsWith('\x1b[?1006h'), 'snapshot must restore the SGR encoding mode');
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^\x1b\[<\d+;\d+;\d+[Mm]$/, 'mouse motion must be an SGR report');
  assert.ok(!sent[0].startsWith('\x1b[M'), 'legacy X10 report would interrupt the agent');
});

test('an agent that turned SGR encoding back off is not given it again', async () => {
  const { snapshot } = await seededViewerMouseReport('\x1b[?1003h\x1b[?1006h\x1b[?1006l');
  assert.ok(!snapshot.includes('\x1b[?1006h'));
});

test('no mouse modes means no encoding suffix', async () => {
  const { snapshot, sent } = await seededViewerMouseReport('plain output');
  assert.ok(!snapshot.includes('\x1b[?100'));
  assert.deepEqual(sent, [], 'without tracking, a hover writes zero bytes');
});

test('queued runs carry the ORBIT_UNATTENDED_RUN marker the dcg stash allowance is conditioned on', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.match(source, /_protectedRunEnv\.ORBIT_UNATTENDED_RUN = '1';/);
});
