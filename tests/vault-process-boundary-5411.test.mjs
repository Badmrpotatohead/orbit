import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const electron = readFileSync(resolve(root, 'electron/main.js'), 'utf8');
const server = readFileSync(resolve(root, 'src/server.js'), 'utf8');

test('Electron proxies vault import through the relay-owning server process', () => {
  const start = electron.indexOf("ipcMain.handle('vault:import:list'");
  const end = electron.indexOf("ipcMain.handle('sivants:startGithubSignIn'", start);
  assert.ok(start >= 0 && end > start, 'vault import IPC handlers are missing');
  const handlers = electron.slice(start, end);

  assert.match(handlers, /api\/vault\/import\/list/);
  assert.match(handlers, /api\/vault\/import\/pull/);
  assert.doesNotMatch(handlers, /import\('\.\.\/src\/relay-client\.js'\)/);
  assert.match(handlers, /sender\.send\('vault:import:code'/);
});

test('server owns localhost-only list, pull, approval, and approval-event wiring', () => {
  for (const route of ['list', 'pull', 'approval']) {
    assert.match(server, new RegExp(`app\\.post\\('/api/vault/import/${route}', requireLocalhost`));
  }
  assert.match(server, /requestVaultList\(sourceNode\)/);
  assert.match(server, /importVaultKeys\(sourceNode, serviceSlugs/);
  assert.match(server, /resolveUserApproval\(correlationId/);
  assert.match(server, /onApprovalRequest:\s*\(payload\).*vault:approval:request/s);
});
