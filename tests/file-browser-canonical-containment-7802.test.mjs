import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
mkdirSync(join(repoRoot, '.orbit', 'tmp'), { recursive: true });
const fixture = mkdtempSync(join(repoRoot, '.orbit', 'tmp', 'file-browser-7802-'));
const projectRoot = join(fixture, 'project');
const siblingPrefix = join(fixture, 'project-secret');
const outside = join(fixture, 'outside');
const extraRoot = join(fixture, 'extra-read-root');
for (const dir of [projectRoot, siblingPrefix, outside, extraRoot]) mkdirSync(dir, { recursive: true });

const textPath = join(projectRoot, 'notes.txt');
const binaryPath = join(projectRoot, 'bytes.zip');
const imagePath = join(projectRoot, 'pixel.png');
const outsidePath = join(outside, 'secret.txt');
const siblingPath = join(siblingPrefix, 'secret.txt');
const extraPath = join(extraRoot, 'extra.txt');
writeFileSync(textPath, 'alpha\nbeta\ngamma\n', 'utf8');
writeFileSync(binaryPath, Buffer.from([0x41, 0x00, 0x42]));
writeFileSync(imagePath, Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
));
writeFileSync(outsidePath, 'outside-secret', 'utf8');
writeFileSync(siblingPath, 'sibling-secret', 'utf8');
writeFileSync(extraPath, 'extra-readable', 'utf8');

const insideLink = join(projectRoot, 'inside-link.txt');
const outsideLink = join(projectRoot, 'outside-link.txt');
const brokenLink = join(projectRoot, 'broken-link.txt');
const outsideDirectoryLink = join(projectRoot, 'outside-directory-link');
let fileLinksReady = false;
let directoryLinkReady = false;
try {
  symlinkSync(textPath, insideLink, 'file');
  symlinkSync(outsidePath, outsideLink, 'file');
  symlinkSync(join(outside, 'missing.txt'), brokenLink, 'file');
  fileLinksReady = true;
} catch { /* file symlinks can require an OS privilege */ }
try {
  symlinkSync(outside, outsideDirectoryLink, process.platform === 'win32' ? 'junction' : 'dir');
  directoryLinkReady = true;
} catch { /* junction/reparse creation can be unavailable */ }

process.env.ORBIT_CONFIG_DIR = join(fixture, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });
const config = {
  projectsRoot: fixture,
  settings: { mcpReadExtraFolders: [extraRoot] },
  projects: { fixture: { path: projectRoot, settings: {}, context_dir: 'context' } },
  tokens: [],
};
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify(config), 'utf8');

const containment = await import('../src/mcp-workspace-roots.js');
const { createToolExecutor } = await import('../src/tools.js');
const projectRoots = [{ path: projectRoot, kind: 'project' }];
const allReadRoots = containment.resolveReadAllowedRoots({
  orbitDir: join(fixture, 'orbit-data'),
  projects: config.projects,
  extraFolders: config.settings.mcpReadExtraFolders,
});

test.after(() => {
  try { rmSync(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* scratch only */ }
});

function payload(result) {
  return JSON.parse(result.content.find(block => block.type === 'text').text);
}

test('#7802 canonical contract rejects traversal and sibling-prefix collisions', () => {
  assert.throws(
    () => containment.resolveExistingReadPathByRoots(outsidePath, projectRoots),
    error => error.code === 'READ_PATH_OUTSIDE_ROOT',
  );
  assert.throws(
    () => containment.resolveExistingReadPathByRoots(siblingPath, projectRoots),
    error => error.code === 'READ_PATH_OUTSIDE_ROOT',
  );
  assert.throws(
    () => containment.resolveExistingReadPathByRoots(join(projectRoot, '..', 'outside', 'secret.txt'), projectRoots),
    error => error.code === 'READ_PATH_OUTSIDE_ROOT',
  );
});

test('#7802 in-root links remain readable while escape and broken links fail closed', { skip: !fileLinksReady }, () => {
  const inside = containment.withContainedReadFileSync(
    insideLink,
    projectRoots,
    ({ fd }) => readFileSync(fd, 'utf8'),
  );
  assert.match(inside, /alpha/);
  assert.throws(
    () => containment.withContainedReadFileSync(outsideLink, projectRoots, () => null),
    error => error.code === 'READ_PATH_OUTSIDE_ROOT',
  );
  assert.throws(
    () => containment.withContainedReadFileSync(brokenLink, projectRoots, () => null),
    error => error.code === 'READ_PATH_NOT_FOUND',
  );
});

test('#7802 an outside directory junction or reparse link is refused', { skip: !directoryLinkReady }, () => {
  assert.throws(
    () => containment.readContainedDirectorySync(outsideDirectoryLink, projectRoots),
    error => error.code === 'READ_PATH_OUTSIDE_ROOT',
  );
});

test('#7802 a link swap between resolution and open is rejected', { skip: !fileLinksReady }, () => {
  assert.throws(
    () => containment.withContainedReadFileSync(insideLink, projectRoots, () => null, {
      beforeOpen() {
        unlinkSync(insideLink);
        symlinkSync(outsidePath, insideLink, 'file');
      },
    }),
    error => ['READ_PATH_CHANGED', 'READ_PATH_OUTSIDE_ROOT'].includes(error.code),
  );
  unlinkSync(insideLink);
  symlinkSync(textPath, insideLink, 'file');
});

test('#7802 MCP read response families use the same canonical contract', async () => {
  const text = payload(await containment.readWorkspaceFile({ path: textPath, roots: allReadRoots }));
  assert.equal(text.encoding, 'text');
  assert.match(text.content, /alpha/);

  const range = payload(await containment.readWorkspaceFile({
    path: textPath,
    startLine: 2,
    endLine: 2,
    roots: allReadRoots,
  }));
  assert.deepEqual(range.lineRange, { start: 2, end: 2 });
  assert.equal(range.content, 'beta');

  const binary = payload(await containment.readWorkspaceFile({
    path: binaryPath,
    encoding: 'base64',
    roots: allReadRoots,
  }));
  assert.equal(binary.encoding, 'base64');
  assert.deepEqual(Buffer.from(binary.content, 'base64'), Buffer.from([0x41, 0x00, 0x42]));

  const image = await containment.readWorkspaceFile({ path: imagePath, roots: allReadRoots });
  assert.equal(image.content[0].type, 'image');
  assert.equal(image.content[0].mimeType, 'image/png');

  const listed = payload(containment.listWorkspaceDirectory({ path: projectRoot, roots: allReadRoots, limit: 100 }));
  assert.ok(listed.entries.some(entry => entry.name === 'notes.txt'));
  if (fileLinksReady) {
    for (const name of ['outside-link.txt', 'broken-link.txt']) {
      const entry = listed.entries.find(candidate => candidate.name === name);
      assert.equal(entry?.refused, true, JSON.stringify(entry));
    }
  }

  const extra = payload(await containment.readWorkspaceFile({ path: extraPath, roots: allReadRoots }));
  assert.match(extra.content, /extra-readable/);
});

test('#7802 local text, binary, image, range, list, and grep tools share canonical reads', async () => {
  const execute = createToolExecutor(config);
  const text = await execute('orbit_read_file', { project: 'fixture', path: 'notes.txt' });
  assert.equal(text.type, 'text');
  assert.match(text.content, /alpha/);

  const range = await execute('orbit_read_file', { project: 'fixture', path: 'notes.txt', startLine: 2, endLine: 2 });
  assert.deepEqual(range.lineRange, { start: 2, end: 2 });
  assert.equal(range.content, 'beta');

  const binary = await execute('orbit_read_file', { project: 'fixture', path: 'bytes.zip' });
  assert.equal(binary.type, 'binary');
  const image = await execute('orbit_read_file', { project: 'fixture', path: 'pixel.png' });
  assert.equal(image.type, 'image');

  const listed = await execute('orbit_list_files', { project: 'fixture' });
  assert.ok(listed.entries.some(entry => entry.name === 'notes.txt'));
  const sibling = await execute('orbit_read_file', { project: 'fixture', path: '../project-secret/secret.txt' });
  assert.match(sibling.error, /outside/i);

  const grep = await execute('orbit_grep_file', { path: extraPath, pattern: 'extra-readable' });
  assert.equal(grep.totalMatches, 1, JSON.stringify(grep));

  if (fileLinksReady) {
    const refusedRead = await execute('orbit_read_file', { project: 'fixture', path: 'outside-link.txt' });
    assert.match(refusedRead.error, /outside/i);
    const refusedGrep = await execute('orbit_grep_file', { path: outsideLink, pattern: 'outside-secret' });
    assert.equal(refusedGrep.code, 'ERR_PATH_NOT_ALLOWED');
  }
});

test('#7802 HTTP content, raw, tree, and legacy file responses enforce canonical containment', async (t) => {
  const { initQueue } = await import('../src/queue.js');
  await initQueue();
  const { createApp } = await import('../src/server.js');
  const app = await createApp(config);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = path => fetch(`${base}${path}`);

  const contentResponse = await get('/files/fixture/content?path=notes.txt');
  assert.equal(contentResponse.status, 200);
  assert.match((await contentResponse.json()).content, /alpha/);

  const binaryResponse = await get('/files/fixture/content?path=bytes.zip');
  assert.deepEqual(await binaryResponse.json(), { binary: true });

  const rawResponse = await get('/files/fixture/raw?path=pixel.png');
  assert.equal(rawResponse.status, 200);
  assert.equal(Buffer.from(await rawResponse.arrayBuffer()).subarray(0, 4).toString('hex'), '89504e47');

  const treeResponse = await get('/files/fixture/tree');
  assert.equal(treeResponse.status, 200);
  assert.ok((await treeResponse.json()).children.some(entry => entry.name === 'notes.txt'));

  const legacyResponse = await get('/files/fixture/notes.txt');
  assert.equal(legacyResponse.status, 200);
  assert.match((await legacyResponse.json()).content, /alpha/);

  const globalContent = await get(`/global-files/content?path=${encodeURIComponent(textPath)}`);
  assert.equal(globalContent.status, 200);
  assert.match((await globalContent.json()).content, /alpha/);
  const globalTree = await get(`/global-files/tree?path=${encodeURIComponent(projectRoot)}`);
  assert.equal(globalTree.status, 200);
  assert.ok((await globalTree.json()).children.some(entry => entry.name === 'notes.txt'));

  const traversalResponse = await get('/files/fixture/content?path=..%2Foutside%2Fsecret.txt');
  assert.equal(traversalResponse.status, 403);
  const siblingResponse = await get('/files/fixture/content?path=..%2Fproject-secret%2Fsecret.txt');
  assert.equal(siblingResponse.status, 403);

  if (fileLinksReady) {
    const insideResponse = await get('/files/fixture/content?path=inside-link.txt');
    assert.equal(insideResponse.status, 200);
    assert.match((await insideResponse.json()).content, /alpha/);

    for (const path of [
      '/files/fixture/content?path=outside-link.txt',
      '/files/fixture/raw?path=outside-link.txt',
      '/files/fixture/outside-link.txt',
    ]) {
      const refused = await get(path);
      assert.equal(refused.status, 403, path);
      assert.doesNotMatch(await refused.text(), /outside-secret/);
    }
    const broken = await get('/files/fixture/content?path=broken-link.txt');
    assert.equal(broken.status, 404);

    const tree = await (await get('/files/fixture/tree')).json();
    for (const name of ['outside-link.txt', 'broken-link.txt']) {
      const entry = tree.children.find(candidate => candidate.name === name);
      assert.equal(entry?.refused, true, JSON.stringify(entry));
    }
  }

  if (directoryLinkReady) {
    const junction = await get('/files/fixture/tree?path=outside-directory-link');
    assert.equal(junction.status, 403);
  }
});
