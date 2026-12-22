// Onboarding sends the user to the CLI tab to watch the themed Qubic build, but that
// build is a server-side merge with no PTY -- nothing wrote the .pty.raw sidecar, so the
// pane rendered an empty xterm and the replay modal reported "full recording (0 KB).
// Recording still in progress." for a run that had finished.
//
// The build now feeds the terminal capture the SAME lines it already writes to the text
// log (target path, the theme summary with every CSS var before -> after, keys applied,
// bytes written). Nothing is synthesized -- this is the real merge output rendered in the
// widget onboarding already points at, rather than invented terminal traffic. A run that
// emits little shows little.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const SERVER = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');
const src = readFileSync(SERVER, 'utf8');
const stripComments = (s) => s.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

// The emitter and the closer, comments removed so assertions match code not prose.
function emitterBody() {
  const start = src.indexOf('    const _emit = (data) => {');
  assert.notEqual(start, -1, '_emit not found');
  const end = src.indexOf('_persistLifecycleOwnerWriteAhead', start);
  assert.notEqual(end, -1, 'end of the emitter region not found');
  return stripComments(src.slice(start, end));
}

const body = emitterBody();

test('every emitted line reaches the terminal capture, not only the text log', () => {
  assert.match(body, /appendRawPty/, 'the build must feed the raw PTY capture');
  assert.match(body, /_qubicLogWriter\?\.append\('stdout', data\)/, 'the text log must still be written');
});

test('the terminal capture carries the same data the log does', () => {
  // Guards against someone later "enriching" the terminal view with invented content:
  // the raw write must derive from `data`, the same argument the text log receives.
  const raw = body.split('\n').find((l) => l.includes('appendRawPty'));
  assert.ok(raw, 'raw append line not found');
  assert.match(raw, /String\(data\)/, 'the terminal bytes must come from the emitted data');
});

test('line endings are normalised to CRLF for xterm', () => {
  const raw = body.split('\n').find((l) => l.includes('appendRawPty'));
  assert.match(raw, /replace\(\/\\r\?\\n\/g, '\\r\\n'\)/, 'a bare \\n leaves xterm indented at the last column');
});

test('the capture is marked complete, so replay stops claiming it is in progress', () => {
  const closer = stripComments(src.slice(src.indexOf('const _closeQubicLog'), src.indexOf('const _closeQubicLog') + 500));
  assert.match(closer, /markRawPtyCaptureComplete/);
  const markAt = closer.indexOf('markRawPtyCaptureComplete');
  const closeAt = closer.indexOf('close?.()');
  assert.ok(markAt !== -1 && closeAt !== -1 && markAt < closeAt, 'complete marker must be written before close');
});

test('a failure to paint the pane never fails the build', () => {
  // Both writes are pane-only side effects of a build that has already done its real work.
  const raw = body.split('\n').find((l) => l.includes('appendRawPty'));
  assert.match(raw, /try \{.*\} catch/, 'the raw append must be wrapped');
});
