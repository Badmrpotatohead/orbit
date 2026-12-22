import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BETTER_SQLITE3_BINDING_ENV,
  betterSqlite3PerAbiBindingPath,
  getDatabase,
  openNativeDatabase,
  resolveBetterSqlite3NativeBinding,
  withBetterSqlite3NativeBinding,
} from '../src/db-driver.js';

const ELECTRON = { electron: '33.4.11', modules: '130', node: '20.18.3' };
const PLAIN_NODE = { modules: '127', node: '22.12.0' };
const PKG = resolve('/fake/node_modules/better-sqlite3');
const PER_ABI = betterSqlite3PerAbiBindingPath(PKG, '127');

function fakeFs(present = []) {
  const seen = [];
  const set = new Set(present.map(p => resolve(p)));
  return { seen, existsSync: (p) => { seen.push(p); return set.has(resolve(p)); } };
}

test('#8513 Electron resolves to the default binding without touching the filesystem', () => {
  const fs = fakeFs([PER_ABI]);
  let packageDirCalls = 0;
  const result = resolveBetterSqlite3NativeBinding({
    versions: ELECTRON, env: {}, existsSync: fs.existsSync,
    packageDir: () => { packageDirCalls += 1; return PKG; },
  });
  assert.deepEqual(result, { nativeBinding: null, source: 'electron-default' });
  assert.equal(packageDirCalls, 0);
  assert.deepEqual(fs.seen, []);

  // The constructor options are handed through as the very same object: no
  // nativeBinding key, so better-sqlite3 takes its own build/Release path.
  const options = { readonly: true, fileMustExist: true };
  assert.equal(withBetterSqlite3NativeBinding(options, result), options);
  assert.equal(Object.hasOwn(options, 'nativeBinding'), false);
  assert.equal(withBetterSqlite3NativeBinding(undefined, result), undefined);
});

test('#8513 plain Node uses the per-ABI binary when it exists', () => {
  const fs = fakeFs([PER_ABI]);
  const result = resolveBetterSqlite3NativeBinding({
    versions: PLAIN_NODE, env: {}, existsSync: fs.existsSync, packageDir: () => PKG,
  });
  assert.deepEqual(result, { nativeBinding: PER_ABI, source: 'node-per-abi' });
  assert.equal(PER_ABI, join(PKG, 'build-node-abi127', 'better_sqlite3.node'));
  assert.deepEqual(withBetterSqlite3NativeBinding({ readonly: true }, result), { readonly: true, nativeBinding: PER_ABI });
  assert.deepEqual(withBetterSqlite3NativeBinding(undefined, result), { nativeBinding: PER_ABI });
  // A caller's explicit nativeBinding is never replaced.
  const own = { nativeBinding: '/caller/own.node' };
  assert.equal(withBetterSqlite3NativeBinding(own, result), own);
});

test('#8513 plain Node without a per-ABI binary keeps the default binding', () => {
  const fs = fakeFs([]);
  const result = resolveBetterSqlite3NativeBinding({
    versions: PLAIN_NODE, env: {}, existsSync: fs.existsSync, packageDir: () => PKG,
  });
  assert.deepEqual(result, { nativeBinding: null, source: 'node-default' });
  assert.deepEqual(fs.seen, [PER_ABI]);
  const options = { readonly: true };
  assert.equal(withBetterSqlite3NativeBinding(options, result), options);

  // An unresolvable package directory also falls back rather than throwing.
  const unresolved = resolveBetterSqlite3NativeBinding({
    versions: PLAIN_NODE, env: {}, existsSync: fs.existsSync,
    packageDir: () => { throw new Error('Cannot find module'); },
  });
  assert.deepEqual(unresolved, { nativeBinding: null, source: 'node-default' });
});

test('#8513 the environment override wins, and a missing override fails clearly', () => {
  const override = resolve('/packaging/better_sqlite3.node');
  for (const versions of [ELECTRON, PLAIN_NODE]) {
    const fs = fakeFs([override, PER_ABI]);
    const result = resolveBetterSqlite3NativeBinding({
      versions, env: { [BETTER_SQLITE3_BINDING_ENV]: override }, existsSync: fs.existsSync, packageDir: () => PKG,
    });
    assert.deepEqual(result, { nativeBinding: override, source: 'env-override' });
  }

  const missing = resolve('/nowhere/better_sqlite3.node');
  assert.throws(
    () => resolveBetterSqlite3NativeBinding({
      versions: ELECTRON, env: { [BETTER_SQLITE3_BINDING_ENV]: missing }, existsSync: fakeFs([]).existsSync, packageDir: () => PKG,
    }),
    (err) => err.message.includes(BETTER_SQLITE3_BINDING_ENV)
      && err.message.includes('does not exist')
      && err.message.includes(missing),
  );

  // A blank value is treated as unset.
  const blank = resolveBetterSqlite3NativeBinding({
    versions: ELECTRON, env: { [BETTER_SQLITE3_BINDING_ENV]: '   ' }, existsSync: fakeFs([]).existsSync, packageDir: () => PKG,
  });
  assert.deepEqual(blank, { nativeBinding: null, source: 'electron-default' });
});

test('#8513 the live runtime resolves to the binding it loads today', (t) => {
  if (process.env[BETTER_SQLITE3_BINDING_ENV]) t.skip('override set in this environment');
  const live = resolveBetterSqlite3NativeBinding();
  if (process.versions.electron) {
    assert.deepEqual(live, { nativeBinding: null, source: 'electron-default' });
  } else {
    assert.match(live.source, /^node-(per-abi|default)$/);
  }
  const raw = openNativeDatabase(':memory:');
  try { assert.equal(raw.pragma('user_version', { simple: true }), 0); }
  finally { raw.close(); }
  const wrapped = getDatabase(':memory:');
  try { assert.equal(wrapped.prepare('select 1 as v').get().v, 1); }
  finally { wrapped.close(); }
});

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FORMER_BYPASSES = [
  'src/agent-sessions/session-manager.js',
  'src/completion-projection-worker.js',
  'src/completion-projection-delta-worker.js',
  'src/scan-executor-worker.js',
  'src/server-respawn-safety.js',
  'src/launch-worker-operations.js',
];
// A real load of the package; `import('better-sqlite3').Database` in JSDoc and
// `require.resolve('better-sqlite3')` are not loads.
const DIRECT_LOAD = /\b(?:require|import)\s*\(\s*['"]better-sqlite3['"]\s*\)(?!\s*\.)|\bfrom\s+['"]better-sqlite3['"]/;

test('#8513 every former direct better-sqlite3 open goes through the driver', () => {
  for (const file of FORMER_BYPASSES) {
    const source = readFileSync(join(ROOT, file), 'utf8');
    assert.doesNotMatch(source, DIRECT_LOAD, `${file} still loads better-sqlite3 directly`);
    assert.match(source, /openNativeDatabase/, `${file} does not use openNativeDatabase`);
    assert.match(source, /db-driver\.js['"]/, `${file} does not import the driver`);
  }
});

test('#8513 no production source outside the driver loads better-sqlite3 directly', () => {
  const offenders = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) { walk(full); continue; }
      if (!/\.(?:m?js|cjs)$/.test(name) || /\.test\.[cm]?js$/.test(name)) continue;
      const rel = full.slice(ROOT.length).replaceAll('\\', '/').replace(/^\/+/, '');
      if (rel === 'src/db-driver.js') continue;
      if (DIRECT_LOAD.test(readFileSync(full, 'utf8'))) offenders.push(rel);
    }
  };
  walk(join(ROOT, 'src'));
  assert.deepEqual(offenders, []);
  const driver = readFileSync(join(ROOT, 'src/db-driver.js'), 'utf8');
  assert.match(driver, /new Driver\(path, withBetterSqlite3NativeBinding\(options\)\)/);
});
