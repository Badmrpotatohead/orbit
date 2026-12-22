import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dashboard = readFileSync(path.join(root, 'src', 'dashboard.html'), 'utf8');

test('#7047 project settings exposes a validated inherited parallel-session cap', () => {
  assert.match(dashboard, /Max Parallel Code Sessions/);
  assert.match(dashboard, /pd-settings-max-parallel-/);
  assert.match(dashboard, /saveProjectMaxParallelSessions/);
  assert.match(dashboard, /Project session cap must be a whole number from 1 to 5/);
  assert.match(dashboard, /Keep Orbit low while dogfooding; raise stable target repos only as they earn it\./);
  assert.match(dashboard, /placeholder="Use global \(\$\{esc\(state\.settings\.maxParallelSessions \|\| 3\)\}\)"/);
});
