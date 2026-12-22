import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseCoordinatorPrompt } from '../src/coordinator-prompt-parser.js';

const fixture = `[Orbit] Prompt #5154 — dependency fixture
coordinator: true

## Phase 1:
**Subtask 1 — Create fixture**
Create the fixture.

**Subtask 2 — Consume fixture [after: Subtask 1]**
Consume the fixture.

**Subtask 3 — Independent check**
Run an independent check.
`;

test('coordinator schema parses [after:] into an intra-phase dependency while leaving peers parallel', () => {
  const parsed = parseCoordinatorPrompt(fixture);
  assert.ok(parsed);
  assert.deepEqual(parsed.subtasks.map(s => s.depends_on), [[], [0], []]);
});

test('coordinator UI cards select their live stream and strip ANSI controls', async () => {
  const source = await readFile(new URL('../src/modules/coordinator.js', import.meta.url), 'utf8');
  assert.match(source, /onclick="_coordRunSelectSession\(\$\{JSON\.stringify\(sub\.id\)\}\)"/);
  assert.match(source, /function _coordStripAnsi/);
  assert.match(source, /_coordStripAnsi\(msg\.text \|\| ''\)/);
});

test('queue listing exposes active coordinator job progress', async () => {
  const source = await readFile(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  assert.match(source, /coordinatorJobs/);
  assert.match(source, /phaseProgress/);
  assert.match(source, /elapsedMs/);
});
