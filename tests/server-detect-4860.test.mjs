import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { detectProjectServerScripts } from '../src/server.js';
import { registerServerConfigEntry } from '../src/server-config.js';
import { _resetServerStateForTests, startServer } from '../src/servers.js';

function makeFixture(name) {
  const root = join(tmpdir(), `orbit-detect-4860-${name}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(root, { recursive: true });
  return root;
}

function write(root, rel, content = '') {
  const file = join(root, ...rel.split('/'));
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content, 'utf8');
}

function cleanup(root) {
  rmSync(root, { recursive: true, force: true });
}

function hostCompatibleHome() {
  if (process.platform === 'win32') return 'C:\\Users\\orbit\\python';
  if (process.platform === 'darwin') return '/Users/orbit/python';
  return '/usr/local/python';
}

function nonHostInterpreterRel() {
  return process.platform === 'win32' ? '.venv/bin/python' : '.venv/Scripts/python.exe';
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return null;
}

test('detects root FastAPI with resolved module and compatible venv python', async () => {
  const root = makeFixture('root-fastapi');
  try {
    write(root, 'requirements.txt', 'fastapi\nuvicorn\n');
    write(root, 'main.py', 'from fastapi import FastAPI\napp = FastAPI()\n');
    const pythonRel = process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python';
    write(root, '.venv/pyvenv.cfg', 'home = fixture\n');
    write(root, pythonRel, '');

    const result = await detectProjectServerScripts(root);
    assert.equal(result.detected.length, 1);
    assert.equal(result.detected[0].cwd, '.');
    assert.equal(result.detected[0].port, 8000);
    assert.match(result.detected[0].command, /-m uvicorn main:app --port 8000$/);
    assert.match(result.detected[0].command, /\.venv/);
    assert.doesNotMatch(result.detected[0].command, /^"/);
    assert.doesNotMatch(result.detected[0].command, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  } finally {
    cleanup(root);
  }
});

test('detects in-project venv in a spaced project root as cwd-relative interpreter', async () => {
  const root = makeFixture('spaced project root');
  try {
    write(root, 'requirements.txt', 'fastapi\nuvicorn\n');
    write(root, 'main.py', 'from fastapi import FastAPI\napp = FastAPI()\n');
    const venvName = process.platform === 'win32' ? '.venv-win' : '.venv';
    const pythonRel = process.platform === 'win32' ? `${venvName}/Scripts/python.exe` : `${venvName}/bin/python`;
    write(root, `${venvName}/pyvenv.cfg`, `home = ${hostCompatibleHome()}\n`);
    write(root, pythonRel, '');

    const result = await detectProjectServerScripts(root);
    assert.equal(result.detected.length, 1);
    assert.equal(result.detected[0].cwd, '.');
    assert.match(result.detected[0].command, new RegExp(`^${venvName.replace('.', '\\.')}`));
    assert.doesNotMatch(result.detected[0].command, /^"/);
    assert.doesNotMatch(result.detected[0].command, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  } finally {
    cleanup(root);
  }
});

test('falls back to system python when .venv lacks the host interpreter', async () => {
  const root = makeFixture('mac-venv-bin-only');
  try {
    write(root, 'requirements.txt', 'fastapi\nuvicorn\n');
    write(root, 'main.py', 'from fastapi import FastAPI\napp = FastAPI()\n');
    write(root, '.venv/pyvenv.cfg', 'home = /Users/orbit/python\n');
    write(root, nonHostInterpreterRel(), '');

    const result = await detectProjectServerScripts(root);
    assert.equal(result.detected.length, 1);
    assert.equal(result.detected[0].command, 'python -m uvicorn main:app --port 8000');
    assert.match(result.detected[0].source, /system python fallback/i);
    assert.match(result.detected[0].source, /missing the host interpreter|built for/i);
  } finally {
    cleanup(root);
  }
});

test('prefers a host-compatible alternative venv over an incompatible .venv', async () => {
  const root = makeFixture('alt-venv');
  try {
    write(root, 'requirements.txt', 'fastapi\nuvicorn\n');
    write(root, 'main.py', 'from fastapi import FastAPI\napp = FastAPI()\n');
    write(root, '.venv/pyvenv.cfg', 'home = /Users/orbit/python\n');
    write(root, nonHostInterpreterRel(), '');
    const altVenv = process.platform === 'win32' ? '.venv-win' : 'venv';
    const altExe = process.platform === 'win32' ? `${altVenv}/Scripts/python.exe` : `${altVenv}/bin/python`;
    write(root, `${altVenv}/pyvenv.cfg`, `home = ${hostCompatibleHome()}\n`);
    write(root, altExe, '');

    const result = await detectProjectServerScripts(root);
    assert.match(result.detected[0].command, new RegExp(altVenv.replace('.', '\\.')));
    assert.match(result.detected[0].source, /using/i);
  } finally {
    cleanup(root);
  }
});

test('detects first-level FastAPI and resolves app/main.py before other FastAPI apps', async () => {
  const root = makeFixture('subdir-fastapi');
  try {
    write(root, 'backend/requirements.txt', 'fastapi\nuvicorn\n');
    write(root, 'backend/api/server.py', 'from fastapi import FastAPI\napp = FastAPI()\n');
    write(root, 'backend/app/main.py', 'from fastapi import FastAPI\napp = FastAPI()\n');

    const result = await detectProjectServerScripts(root);
    assert.equal(result.detected.length, 1);
    assert.equal(result.detected[0].cwd, 'backend');
    assert.equal(result.detected[0].command, 'python -m uvicorn app.main:app --port 8000');
  } finally {
    cleanup(root);
  }
});

test('detects mixed backend and Flutter subdirectories without static fallback', async () => {
  const root = makeFixture('mixed');
  try {
    write(root, 'backend/requirements.txt', 'fastapi\nuvicorn\n');
    write(root, 'backend/api/server.py', 'from fastapi import FastAPI\napp = FastAPI()\n');
    write(root, 'client_flutter/pubspec.yaml', 'name: client_flutter\ndependencies:\n  flutter:\n    sdk: flutter\n');

    const result = await detectProjectServerScripts(root, {
      registeredServers: [{ name: 'api', port: 8000 }, { name: 'web', port: 5173 }],
    });
    const byName = Object.fromEntries(result.detected.map(d => [d.name, d]));

    assert.equal(result.detected.length, 2);
    assert.equal(byName.fastapi.cwd, 'backend');
    assert.equal(byName.fastapi.port, 8001);
    assert.equal(byName.fastapi.command, 'python -m uvicorn api.server:app --port 8001');
    assert.equal(byName['flutter-web'].cwd, 'client_flutter');
    assert.equal(byName['flutter-web'].port, 5174);
    assert.equal(byName['flutter-web'].command, 'flutter run -d web-server --web-port 5174');
    assert.equal(result.detected.some(d => d.name === 'static'), false);
  } finally {
    cleanup(root);
  }
});

test('subdir proposal cwd is written to config and used as spawn cwd', async () => {
  const root = makeFixture('cwd-chain');
  const slug = `orbit-detect-cwd-${process.pid}`;
  const output = join(root, 'cwd.txt');
  try {
    write(root, 'client_flutter/pubspec.yaml', 'name: client_flutter\ndependencies:\n  flutter:\n    sdk: flutter\n');
    write(root, 'client_flutter/record-cwd.mjs', `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(output)}, process.cwd(), 'utf8');\nprocess.exit(1);\n`);

    const detection = await detectProjectServerScripts(root);
    const proposal = detection.detected.find(d => d.name === 'flutter-web');
    assert.ok(proposal);
    assert.equal(proposal.cwd, 'client_flutter');

    let savedConfig = { projects: { [slug]: { path: root, servers: [] } } };
    const registered = registerServerConfigEntry(slug, {
      name: proposal.name,
      command: `node ${join(root, 'client_flutter', 'record-cwd.mjs')}`,
      port: null,
      cwd: proposal.cwd,
    }, {
      load: () => savedConfig,
      save: (next) => { savedConfig = next; },
      emit: () => {},
    });
    const entry = registered.servers.find(s => s.name === proposal.name);
    assert.equal(entry.cwd, 'client_flutter');

    _resetServerStateForTests();
    const start = await startServer(slug, entry.name, { ...entry, _projectPath: root });
    assert.equal(start.ok, true);
    const spawnedCwd = await waitFor(() => {
      try { return readFileSync(output, 'utf8'); } catch { return null; }
    });
    assert.equal(spawnedCwd, join(root, 'client_flutter'));
  } finally {
    _resetServerStateForTests();
    cleanup(root);
  }
});

test('detects Node at root and does not scan excluded first-level directories', async () => {
  const root = makeFixture('node-exclusions');
  try {
    write(root, 'package.json', JSON.stringify({ scripts: { dev: 'vite --host 0.0.0.0' } }));
    for (const dir of ['node_modules', '.venv', 'venv', '.venv-win', 'build', 'dist', '.dart_tool', '.archive', 'coverage']) {
      write(root, `${dir}/package.json`, JSON.stringify({ scripts: { dev: 'vite --port 9999' } }));
      write(root, `${dir}/requirements.txt`, 'fastapi\nuvicorn\n');
      write(root, `${dir}/main.py`, 'from fastapi import FastAPI\napp = FastAPI()\n');
    }

    const result = await detectProjectServerScripts(root);
    assert.equal(result.detected.length, 1);
    assert.equal(result.detected[0].name, 'dev');
    assert.equal(result.detected[0].cwd, '.');
    assert.equal(result.detected[0].port, 5173);
    assert.equal(result.detected.some(d => d.port === 9999), false);
    assert.equal(result.detected.some(d => d.source.includes('node_modules') || d.source.includes('.dart_tool')), false);
  } finally {
    cleanup(root);
  }
});

test('uses static fallback only for an empty repo', async () => {
  const root = makeFixture('empty');
  try {
    const result = await detectProjectServerScripts(root);
    assert.equal(result.detected.length, 1);
    assert.equal(result.detected[0].name, 'static');
    assert.equal(result.detected[0].cwd, '.');
    assert.equal(result.detected[0].port, 3000);
    assert.equal(result.hint, "Orbit couldn't inspect this project yet. You can add a server manually.");
  } finally {
    cleanup(root);
  }
});
