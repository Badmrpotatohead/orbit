// Regression: the RunPod bridge was registered in every project's .mcp.json as
//   node "…\resources\app.asar\src\runpod-mcp-bridge.cjs"
// A spawned `node` cannot read inside an asar archive (asar is an Electron fs
// patch), so the stdio server failed to start on every packaged install while
// working fine from source. A permanently-pending MCP server then produced the
// approval prompt and the `400 Tool reference 'WaitForMcpServers' not found in
// available tools` failures on queued runs.
//
// Two halves have to hold together, so both are asserted here: the path must be
// rewritten to the unpacked copy, AND packaging must actually produce that copy.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { toUnpackedPath, isInsideAsar } from '../src/asar-unpacked.js';
import { RUNPOD_MCP_BRIDGE_PATH, buildRunpodMcpServer } from '../src/runpod-mcp.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

// The exact shape observed in an affected user's .mcp.json.
const PACKAGED = 'C:\\Users\\sample-user\\AppData\\Local\\Programs\\Orbit by Sivants\\resources\\app.asar\\src\\runpod-mcp-bridge.cjs';

test('rewrites a packaged in-archive path to the unpacked copy', () => {
  assert.equal(
    toUnpackedPath(PACKAGED),
    'C:\\Users\\sample-user\\AppData\\Local\\Programs\\Orbit by Sivants\\resources\\app.asar.unpacked\\src\\runpod-mcp-bridge.cjs',
  );
});

test('rewrites posix in-archive paths too', () => {
  assert.equal(
    toUnpackedPath('/Applications/Orbit.app/Contents/Resources/app.asar/src/runpod-mcp-bridge.cjs'),
    '/Applications/Orbit.app/Contents/Resources/app.asar.unpacked/src/runpod-mcp-bridge.cjs',
  );
});

test('leaves dev paths untouched', () => {
  const dev = join(repoRoot, 'src', 'runpod-mcp-bridge.cjs');
  assert.equal(toUnpackedPath(dev), dev);
});

test('does not rewrite a path that merely mentions app.asar in a filename', () => {
  const notASegment = '/var/log/app.asar-report.txt';
  assert.equal(toUnpackedPath(notASegment), notASegment);
});

test('is idempotent', () => {
  assert.equal(toUnpackedPath(toUnpackedPath(PACKAGED)), toUnpackedPath(PACKAGED));
});

test('the exported bridge path is never inside the archive', () => {
  assert.equal(isInsideAsar(RUNPOD_MCP_BRIDGE_PATH), false);
});

test('the generated .mcp.json entry spawns the resolved bridge path', () => {
  const server = buildRunpodMcpServer();
  assert.equal(server.command, 'node');
  assert.deepEqual(server.args, [RUNPOD_MCP_BRIDGE_PATH]);
  assert.equal(isInsideAsar(server.args[0]), false);
});

// Rewriting the path only helps if electron-builder actually emits the unpacked
// copy. Without these entries the path points at a file that does not exist,
// which fails exactly like the original bug.
test('packaging unpacks the bridge and its dependency closure', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const unpack = pkg.build?.asarUnpack || [];
  for (const required of ['src/runpod-mcp-bridge.cjs', 'src/runpod-mcp-policy.cjs']) {
    assert.ok(
      unpack.includes(required),
      `${required} must be in build.asarUnpack — the bridge cannot load from inside app.asar`,
    );
  }
});
