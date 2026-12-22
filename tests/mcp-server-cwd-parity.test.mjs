import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { _resetServerStateForTests, startServer } from '../src/servers.js';

const mcpServerSource = [
  readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8'),
  readFileSync(new URL('../src/mcp-tools/infra.js', import.meta.url), 'utf8'),
].join('\n');

function makeFixture() {
  const root = join(tmpdir(), `orbit-mcp-cwd-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(root, { recursive: true });
  return root;
}

test('MCP server start passes project path and relative cwd resolves under it', async () => {
  const root = makeFixture();
  const relativeCwd = 'client_flutter';
  const output = join(root, 'cwd.txt');
  const slug = `orbit-mcp-cwd-${process.pid}`;
  const serverName = `cwd-${Date.now()}`;
  try {
    mkdirSync(join(root, relativeCwd), { recursive: true });
    writeFileSync(join(root, relativeCwd, 'record-cwd.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(output)}, process.cwd(), 'utf8'); process.exit(1);\n`);

    assert.match(
      mcpServerSource,
      /targets\.map\(sc => startManagedServer\(args\.project, sc\.name, \{ \.\.\.sc, _projectPath: project\.path \}\)\)/,
      'orbit_server_start must preserve project-root cwd context',
    );

    _resetServerStateForTests();
    const result = await startServer(slug, serverName, {
      command: `node ${join(root, relativeCwd, 'record-cwd.mjs')}`,
      cwd: relativeCwd,
      _projectPath: root,
    });
    assert.equal(result.ok, true);

    const deadline = Date.now() + 4000;
    let spawnedCwd;
    while (Date.now() < deadline) {
      try {
        spawnedCwd = readFileSync(output, 'utf8');
        break;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    assert.equal(spawnedCwd, realpathSync(join(root, relativeCwd)));
  } finally {
    _resetServerStateForTests();
    rmSync(root, { recursive: true, force: true });
  }
});
