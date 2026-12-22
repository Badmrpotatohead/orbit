import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
// Async cleanup must use the physical API rather than leak process.noAsar
// across an await, or interpret app.asar as a virtual directory.
const { rm } = (process.versions.electron ? require('original-fs') : require('node:fs')).promises;
const { createPackageWithOptions } = require('@electron/asar');
const { verifyPackagedRuntimeImports } = require('../scripts/verify-packaged-runtime-imports.cjs');

async function fixture(files, { unpack, unpackDir, packagedFiles = Object.keys(files), layout = 'win' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'orbit-packaged-imports-'));
  const source = join(root, 'source');
  const packageSource = join(root, 'package-source');
  const appOutDir = join(root, 'app');
  // 'mac' reproduces the bundle layout electron-builder emits on darwin. The
  // product name deliberately contains a space, as the real one does.
  const archive = layout === 'mac'
    ? join(appOutDir, 'Orbit by Sivants.app', 'Contents', 'Resources', 'app.asar')
    : join(appOutDir, 'resources', 'app.asar');
  for (const [relative, contents] of Object.entries(files)) {
    const target = join(source, ...relative.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, contents, 'utf8');
    if (packagedFiles.includes(relative)) {
      const packagedTarget = join(packageSource, ...relative.split('/'));
      await mkdir(dirname(packagedTarget), { recursive: true });
      await writeFile(packagedTarget, contents, 'utf8');
    }
  }
  await mkdir(dirname(archive), { recursive: true });
  await createPackageWithOptions(packageSource, archive, { unpack, unpackDir });
  const resourcesDir = dirname(archive);
  const securityToolsRoot = join(resourcesDir, 'security-tools');
  await mkdir(securityToolsRoot, { recursive: true });
  await writeFile(join(securityToolsRoot, 'tools.json'), JSON.stringify({
    semgrep: { version: '1.177.0', lockFile: 'semgrep.lock.txt' },
    'pip-audit': { version: '2.9.0', lockFile: 'pip-audit.lock.txt' },
  }));
  await writeFile(join(securityToolsRoot, 'semgrep.lock.txt'), 'semgrep==1.177.0\n');
  await writeFile(join(securityToolsRoot, 'pip-audit.lock.txt'), 'pip-audit==2.9.0\n');
  await mkdir(join(securityToolsRoot, 'rules'), { recursive: true });
  await writeFile(join(securityToolsRoot, 'rules', 'semgrep.yml'), 'rules: []\n');
  return { root, sourceRoot: source, appOutDir };
}

test('package configuration copies security-tools as an external resource', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.build.extraResources.some(entry => entry.from === 'security-tools' && entry.to === 'security-tools'));
  assert.ok(pkg.build.extraResources.some(entry => entry.from === 'src/security/rules' && entry.to === 'security-tools/rules'));
});

test('packaged verification fails when external security tool resources are missing', async (t) => {
  const built = await fixture({ 'src/server.js': 'export const ready = true;\n' });
  t.after(() => rm(built.root, { recursive: true, force: true }));
  await rm(join(built.appOutDir, 'resources', 'security-tools'), { recursive: true, force: true });
  assert.throws(
    () => verifyPackagedRuntimeImports({ appOutDir: built.appOutDir, sourceRoot: built.sourceRoot, logger() {} }),
    /missing external resource.*tools\.json.*semgrep\.lock\.txt.*pip-audit\.lock\.txt.*rules[\\/]semgrep\.yml/,
  );
});

test('packaged verification rejects security tool resources embedded in app.asar', async (t) => {
  const files = {
    'src/server.js': 'export const ready = true;\n',
    'security-tools/tools.json': JSON.stringify({ semgrep: {}, 'pip-audit': {} }),
    'security-tools/semgrep.lock.txt': 'embedded\n',
    'security-tools/pip-audit.lock.txt': 'embedded\n',
  };
  const built = await fixture(files);
  t.after(() => rm(built.root, { recursive: true, force: true }));
  assert.throws(
    () => verifyPackagedRuntimeImports({ appOutDir: built.appOutDir, sourceRoot: built.sourceRoot, logger() {} }),
    /must be outside app\.asar/,
  );
});

test('names a missing packaged file and the runtime importer', async (t) => {
  const built = await fixture({
    'src/server.js': "import '../scripts/not-packaged.mjs';\n",
    'electron/main.js': "require('../src/server.js');\n",
  });
  t.after(() => rm(built.root, { recursive: true, force: true }));

  assert.throws(
    () => verifyPackagedRuntimeImports({ appOutDir: built.appOutDir, sourceRoot: built.sourceRoot, logger() {} }),
    (error) => {
      assert.match(error.message, /src\/server\.js:1/);
      assert.match(error.message, /\.\.\/scripts\/not-packaged\.mjs/);
      assert.match(error.message, /scripts\/not-packaged\.mjs is absent from app\.asar/);
      return true;
    },
  );
});

test('fails when a covered source runtime file itself was not emitted', async (t) => {
  const built = await fixture({
    'main.js': "import './src/server.js';\n",
    'src/server.js': 'export const ready = true;\n',
  }, { packagedFiles: ['src/server.js'] });
  t.after(() => rm(built.root, { recursive: true, force: true }));

  assert.throws(
    () => verifyPackagedRuntimeImports({ appOutDir: built.appOutDir, sourceRoot: built.sourceRoot, logger() {} }),
    /main\.js is unavailable: absent from app\.asar/,
  );
});

test('fails when an asar-unpacked entry has no emitted physical file', async (t) => {
  const built = await fixture({
    'src/server.js': "import '../scripts/optional.mjs';\n",
    'scripts/optional.mjs': 'export const ready = true;\n',
  }, { unpackDir: 'scripts' });
  t.after(() => rm(built.root, { recursive: true, force: true }));
  await rm(join(built.appOutDir, 'resources', 'app.asar.unpacked', 'scripts'), { recursive: true, force: true });

  assert.throws(
    () => verifyPackagedRuntimeImports({ appOutDir: built.appOutDir, sourceRoot: built.sourceRoot, logger() {} }),
    (error) => {
      assert.match(error.message, /src\/server\.js:1/);
      assert.match(error.message, /scripts\/optional\.mjs/);
      assert.match(error.message, /marked unpacked in app\.asar but missing/);
      return true;
    },
  );
});

test('resolves bare package exports against emitted package files', async (t) => {
  const built = await fixture({
    'src/server.js': "import value from 'fixture-package/feature.js';\nexport default value;\n",
    'node_modules/fixture-package/package.json': JSON.stringify({
      name: 'fixture-package',
      exports: { './*': './dist/*' },
    }),
    'node_modules/fixture-package/dist/feature.js': 'export default true;\n',
  });
  t.after(() => rm(built.root, { recursive: true, force: true }));

  const result = verifyPackagedRuntimeImports({ appOutDir: built.appOutDir, sourceRoot: built.sourceRoot, logger() {} });
  assert.ok(result.resolvedImports.some((entry) => (
    entry.specifier === 'fixture-package/feature.js'
    && entry.resolved === 'node_modules/fixture-package/dist/feature.js'
  )));
});

test('covers src, electron, root main.js, static require, and imports followed outside roots', async (t) => {
  const built = await fixture({
    'src/server.js': "export { helper } from '../scripts/helper.mjs';\n",
    'electron/main.js': "const value = require('../src/value.cjs');\nmodule.exports = value;\n",
    'main.js': "import './src/server.js';\n",
    'src/value.cjs': "module.exports = require('./value.json');\n",
    'src/value.json': '{"ok":true}\n',
    'scripts/helper.mjs': "export { leaf as helper } from './leaf.mjs';\n",
    'scripts/leaf.mjs': 'export const leaf = true;\n',
  });
  t.after(() => rm(built.root, { recursive: true, force: true }));

  const result = verifyPackagedRuntimeImports({ appOutDir: built.appOutDir, sourceRoot: built.sourceRoot, logger() {} });
  assert.deepEqual(
    result.scannedFiles,
    ['electron/main.js', 'main.js', 'scripts/helper.mjs', 'scripts/leaf.mjs', 'src/server.js', 'src/value.cjs'],
  );
  assert.ok(result.resolvedImports.some((entry) => entry.kind === 'require' && entry.resolved === 'src/value.json'));
});

test('resolves the macOS bundle layout, where the archive sits inside the .app', async (t) => {
  const built = await fixture({
    'src/server.js': "const value = require('./value.cjs');\nmodule.exports = value;\n",
    'src/value.cjs': "module.exports = require('./value.json');\n",
    'src/value.json': '{"ok":true}\n',
    'electron/main.js': "require('../src/server.js');\n",
  }, { layout: 'mac' });
  t.after(() => rm(built.root, { recursive: true, force: true }));

  // Windows and Linux emit <appOutDir>/resources/app.asar; macOS nests it at
  // <appOutDir>/<Product>.app/Contents/Resources. afterPack runs on every
  // platform, so assuming the Windows shape failed every mac build with
  // "app.asar was not emitted" while the archive was present one level deeper.
  const result = verifyPackagedRuntimeImports({ appOutDir: built.appOutDir, sourceRoot: built.sourceRoot, logger() {} });
  assert.deepEqual(result.scannedFiles, ['electron/main.js', 'src/server.js', 'src/value.cjs']);
});

test('a genuinely missing archive still fails, and names the bundle path on macOS layouts', async (t) => {
  const built = await fixture({
    'src/server.js': "module.exports = 1;\n",
    'electron/main.js': "require('../src/server.js');\n",
  }, { layout: 'mac' });
  t.after(() => rm(built.root, { recursive: true, force: true }));
  await rm(join(built.appOutDir, 'Orbit by Sivants.app', 'Contents', 'Resources', 'app.asar'), { force: true });

  assert.throws(
    () => verifyPackagedRuntimeImports({ appOutDir: built.appOutDir, sourceRoot: built.sourceRoot, logger() {} }),
    (error) => {
      assert.match(error.message, /app\.asar was not emitted/);
      assert.match(error.message, /Orbit by Sivants\.app[\\/]Contents[\\/]Resources/);
      return true;
    },
  );
});
