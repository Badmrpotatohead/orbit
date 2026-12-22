// #7611 — chats can browse workspace folders and view images through Orbit.
//
// WHAT THIS GUARDS
// On the Mac mini (2026-09-17) ChatGPT asked orbit_list_files for a Screenshots
// folder that sits beside the registered projects — its parent StudioAnchor is
// not itself a project — and was refused, because the allowed read roots were
// "~/.orbit plus each registered project path". orbit_read_file could only ever
// answer with text, so an image could not be viewed even inside a project, and
// the 10,000-character transport backstop was cutting orbit_list_files output.
//
// These tests drive the REAL /mcp-v2 transport — initialize, then tools/call —
// rather than asserting a helper's return value, because the defect was in what
// an external client received. The unit tests at the end cover the rules that
// need locations this machine cannot create (POSIX volume roots, another
// user's home directory) and the structural gate that keeps the two read tools
// on one shared rule.

import assert from 'node:assert/strict';
import test from 'node:test';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

// ── Fixture: the Mac mini's shape ────────────────────────────────────────────
// Two registered projects share the StudioAnchor parent. Screenshots is their
// sibling, and Outside is one level above the shared parent.
mkdirSync(join(repoRoot, '.orbit', 'tmp'), { recursive: true });
const fixture = mkdtempSync(join(repoRoot, '.orbit', 'tmp', 'workspace-read-7611-'));
const studio = join(fixture, 'StudioAnchor');
const appA = join(studio, 'AppA');
const appB = join(studio, 'AppB');
const screenshots = join(studio, 'Screenshots');
const outside = join(fixture, 'Outside');
const operatorShared = join(fixture, 'OperatorShared');
const many = join(screenshots, 'many');
for (const dir of [appA, appB, screenshots, outside, operatorShared, many]) mkdirSync(dir, { recursive: true });

// A genuine 1x1 PNG, so the image fixture is really an image rather than a file
// that merely ends in .png.
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
assert.deepEqual([...ONE_PIXEL_PNG.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'fixture must be a real PNG');
// A genuine 1x1 GIF89a, for the second image extension.
const ONE_PIXEL_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
assert.equal(ONE_PIXEL_GIF.subarray(0, 6).toString('latin1'), 'GIF89a', 'fixture must be a real GIF');

const pngPath = join(screenshots, 'shot.png');
writeFileSync(pngPath, ONE_PIXEL_PNG);
writeFileSync(join(screenshots, 'shot.gif'), ONE_PIXEL_GIF);
writeFileSync(join(outside, 'note.txt'), 'outside the shared parent');
writeFileSync(join(operatorShared, 'operator.png'), ONE_PIXEL_PNG);
writeFileSync(join(screenshots, 'inside-target.txt'), 'inside the allowed root');
const insideLink = join(screenshots, 'inside-link.txt');
const outsideLink = join(screenshots, 'outside-link.txt');
const outsideJunction = join(screenshots, 'outside-junction');
let insideLinkReady = false;
let outsideLinkReady = false;
let outsideJunctionReady = false;
try {
  symlinkSync(join(screenshots, 'inside-target.txt'), insideLink, 'file');
  insideLinkReady = true;
} catch { /* symlink creation can be disabled on Windows */ }
try {
  symlinkSync(join(outside, 'note.txt'), outsideLink, 'file');
  outsideLinkReady = true;
} catch { /* symlink creation can be disabled on Windows */ }
try {
  symlinkSync(outside, outsideJunction, process.platform === 'win32' ? 'junction' : 'dir');
  outsideJunctionReady = true;
} catch { /* junction/symlink creation can be disabled on Windows */ }
// Over the 5 MB image cap. Never read: the size is refused first.
writeFileSync(join(screenshots, 'huge.png'), Buffer.alloc(5 * 1024 * 1024 + 1));
// Enough entries that one unpaginated response would far exceed the backstop.
const MANY_FILES = 300;
for (let i = 0; i < MANY_FILES; i += 1) {
  writeFileSync(join(many, `capture-${String(i).padStart(4, '0')}-screenshot-of-a-window.png`), 'x');
}

// ── Real MCP server (the #7574 harness) ──────────────────────────────────────
process.env.ORBIT_CONFIG_DIR = join(fixture, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR);
const config = {
  // A sandbox data dir refuses to default its projects root, so it is explicit.
  projectsRoot: fixture,
  settings: {},
  projects: {
    appa: { path: appA, settings: {} },
    appb: { path: appB, settings: {} },
  },
  tokens: [],
};
const persistConfig = async (next) => {
  writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify(next));
};
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify(config));

const { initQueue } = await import('../src/queue.js');
await initQueue();
const { mountMcpServer } = await import('../src/mcp-server.js');
const { LOCAL_MCP_TOKEN_SCOPE, mintStoredToken } = await import('../src/auth-token-store.js');
const workspaceRoots = await import('../src/mcp-workspace-roots.js');

const { token } = await mintStoredToken(config, {
  label: 'workspace read fixture',
  scope: LOCAL_MCP_TOKEN_SCOPE,
  persist: persistConfig,
});

const app = express();
mountMcpServer({
  app,
  config,
  _internalServerToken: null,
  pkg: { version: 'test' },
  _qaRegistry: {},
  activeCodeProcesses: new Map(),
  isLocalhost: req => ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.remoteAddress),
  getRemoteMcpDevBypassStatus: () => ({ active: false }),
  getCachedOauthSecret: () => null,
  _getMcpDiscoveryUrls: () => ({}),
  getLocalNodeName: () => 'test',
  broadcastDeployEvent: () => {},
});
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const port = server.address().port;

test.after(() => {
  server.closeAllConnections();
  server.close();
  // The queue keeps its SQLite handle open inside the temp config dir, so the
  // removal is best effort; the leftover stays under the designated scratch
  // directory .orbit/tmp/.
  try {
    rmSync(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (err) {
    console.log(`[#7611] fixture left in place: ${err?.code || err?.message}`);
  }
});

function entryFor(clientName) {
  return {
    url: `http://127.0.0.1:${port}/mcp-v2`,
    http_headers: { Authorization: `Bearer ${token}` },
    session: null,
    clientName,
  };
}

async function rpc(entry, method, params = {}) {
  const response = await fetch(entry.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...entry.http_headers,
      ...(entry.session ? { 'Mcp-Session-Id': entry.session } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  entry.session = response.headers.get('mcp-session-id') || entry.session;
  assert.equal(response.status, 200);
  const body = await response.text();
  const result = body.startsWith('event:') || body.startsWith('data:')
    ? JSON.parse(body.split('\n').find(line => line.startsWith('data:')).slice(5))
    : JSON.parse(body);
  assert.equal(result.error, undefined, JSON.stringify(result));
  return result.result;
}

async function openSession(clientName = 'openai-mcp') {
  const entry = entryFor(clientName);
  await rpc(entry, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: clientName, version: '1' },
  });
  return entry;
}

let session = null;
async function callTool(name, args) {
  if (!session) session = await openSession();
  return rpc(session, 'tools/call', { name, arguments: args });
}

function payloadOf(result) {
  assert.equal(result.isError, true, `expected a refusal, got ${JSON.stringify(result).slice(0, 400)}`);
  assert.equal(result.content[0].type, 'text');
  return JSON.parse(result.content[0].text);
}

// ── The sibling folder ───────────────────────────────────────────────────────

test('#7611 orbit_read_file returns a .png in the StudioAnchor sibling folder as an image content block', async () => {
  const result = await callTool('orbit_read_file', { path: pngPath });

  assert.equal(result.isError, undefined, JSON.stringify(result).slice(0, 500));
  const image = result.content[0];
  assert.equal(image.type, 'image', 'the first content block must be an MCP image content block');
  assert.equal(image.mimeType, 'image/png');
  assert.equal(typeof image.data, 'string');
  assert.ok(image.data.length > 0, 'the image block must carry base64 data');
  assert.equal(Buffer.from(image.data, 'base64').subarray(0, 4).toString('hex'), '89504e47');

  // FAILURE CONDITION: the image must not arrive as base64 inside a text/JSON block.
  for (const block of result.content) {
    if (block.type !== 'text') continue;
    assert.doesNotMatch(block.text, /iVBORw0KGgo/, 'no text block may carry the image base64');
  }
  const meta = JSON.parse(result.content[1].text);
  assert.equal(meta.mimeType, 'image/png');
  assert.equal(meta.encoding, 'image');
});

test('#7611 orbit_read_file returns a .gif in an allowed folder as an image content block', async () => {
  const result = await callTool('orbit_read_file', { path: join(screenshots, 'shot.gif') });
  assert.equal(result.content[0].type, 'image');
  assert.equal(result.content[0].mimeType, 'image/gif');
  assert.equal(Buffer.from(result.content[0].data, 'base64').subarray(0, 6).toString('latin1'), 'GIF89a');
});

test('#7611 orbit_list_files can list the sibling folder that was refused before', async () => {
  const result = await callTool('orbit_list_files', { path: screenshots });
  assert.equal(result.isError, undefined, JSON.stringify(result).slice(0, 400));
  const payload = JSON.parse(result.content[0].text);
  const names = payload.entries.map(entry => entry.name);
  assert.ok(names.includes('shot.png'), `expected shot.png in ${JSON.stringify(names)}`);
  assert.ok(names.includes('many'), 'expected the subdirectory to be listed');
});

test('#7627 links stay within allowed roots and cannot expose outside targets', async (t) => {
  if (!insideLinkReady || !outsideLinkReady || !outsideJunctionReady) {
    t.skip(`real link fixtures unavailable: inside=${insideLinkReady}, outside=${outsideLinkReady}, junction=${outsideJunctionReady}`);
    return;
  }
  assert.ok(lstatSync(insideLink).isSymbolicLink(), 'inside fixture must be a real symlink');
  assert.ok(lstatSync(outsideLink).isSymbolicLink(), 'outside fixture must be a real symlink');
  assert.ok(lstatSync(outsideJunction).isSymbolicLink(), 'outside directory fixture must be a real link/junction');

  const inside = await callTool('orbit_read_file', { path: insideLink });
  assert.equal(inside.isError, undefined, JSON.stringify(inside));
  assert.match(inside.content[0].text, /inside the allowed root/);

  const refused = payloadOf(await callTool('orbit_read_file', { path: outsideLink }));
  assert.equal(refused.error, 'Access denied');

  const listed = JSON.parse((await callTool('orbit_list_files', { path: screenshots, depth: 1, limit: 100 })).content[0].text);
  for (const name of ['outside-link.txt', 'outside-junction']) {
    const entry = listed.entries.find(candidate => candidate.name === name);
    assert.ok(entry, `expected refused link ${name} in listing`);
    assert.equal(entry.type, 'link');
    assert.equal(entry.refused, true);
    assert.match(entry.error, /outside allowed roots/);
  }
  const deepListed = JSON.parse((await callTool('orbit_list_files', { path: screenshots, depth: 2 })).content[0].text);
  assert.equal(deepListed.entries.some(entry => entry.relativePath.includes('outside-junction/') && entry.name === 'note.txt'), false,
    'a refused junction must never be descended into');
});

// ── Refusals that must survive the widening ──────────────────────────────────

test('#7611 a folder above the shared parent is refused, and the message names the allowed roots', async () => {
  const result = await callTool('orbit_read_file', { path: join(outside, 'note.txt') });
  const payload = payloadOf(result);
  assert.equal(payload.error, 'Access denied');
  assert.match(payload.message, /allowed roots/);
  assert.ok(payload.allowedRoots.some(root => root.endsWith('StudioAnchor')),
    `the shared parent must be named: ${JSON.stringify(payload.allowedRoots)}`);
  assert.ok(payload.allowedRoots.every(root => !root.startsWith(outside)),
    'no allowed root may sit above the shared parent');

  const listed = payloadOf(await callTool('orbit_list_files', { path: outside }));
  assert.match(listed.message, /orbit_list_files can only read inside these allowed roots/);
});

test('#7611 orbit_write_file and orbit_delete_file still refuse the sibling folder', async () => {
  const write = payloadOf(await callTool('orbit_write_file', {
    path: join(screenshots, 'chat-written.txt'),
    content: 'a chat must not be able to write here',
  }));
  assert.match(write.error, /Access denied/);
  assert.ok(!JSON.stringify(write.allowedRoots || []).includes('Screenshots'));

  const remove = payloadOf(await callTool('orbit_delete_file', { path: join(screenshots, 'shot.png') }));
  assert.match(remove.error, /Access denied/);
  assert.ok(!JSON.stringify(remove.allowedRoots || []).includes('Screenshots'));

  // The file the write was refused for must not exist, and the image must survive.
  assert.equal(readFileSync(pngPath).subarray(0, 4).toString('hex'), '89504e47');
});

test('#7611 a PNG larger than 5 MB is refused with its size named', async () => {
  const result = await callTool('orbit_read_file', { path: join(screenshots, 'huge.png') });
  const payload = payloadOf(result);
  assert.match(payload.error, /too large/);
  assert.equal(payload.size, 5 * 1024 * 1024 + 1);
  assert.match(payload.error, /5242881 bytes/);
  assert.equal(payload.limitBytes, 5 * 1024 * 1024);
});

// ── Pagination bounds its own output ─────────────────────────────────────────

test('#7611 orbit_list_files paginates the sibling folder and never lets the backstop cut it', async () => {
  const BACKSTOP = 10000;
  const seen = new Set();
  let cursor;
  let pages = 0;
  let largest = 0;
  let sawTruncated = false;

  do {
    // No limit is passed: the default page must already bound itself.
    const args = cursor ? { path: many, cursor } : { path: many };
    const result = await callTool('orbit_list_files', args);
    assert.equal(result.isError, undefined, JSON.stringify(result).slice(0, 400));
    const text = result.content[0].text;
    largest = Math.max(largest, text.length);
    assert.ok(text.length < BACKSTOP,
      `page ${pages} serialized to ${text.length} chars, at or over the ${BACKSTOP}-char transport backstop`);
    const payload = JSON.parse(text);
    assert.equal(payload.degraded, undefined, 'no page may be degraded by the transport truncator');
    assert.ok('truncated' in payload, 'a page must report whether it is complete');
    assert.equal(payload.truncated, payload.nextCursor !== null,
      'truncated must agree with whether a next cursor was offered');
    for (const entry of payload.entries) {
      assert.ok(entry.name && entry.relativePath && entry.type, 'entries carry name/relativePath/type');
      assert.ok('size' in entry && 'modified' in entry, 'entries carry size and modified');
      seen.add(entry.relativePath);
    }
    sawTruncated = sawTruncated || payload.truncated;
    pages += 1;
    cursor = payload.nextCursor;
    assert.ok(pages < 500, 'pagination must terminate');
  } while (cursor);

  assert.ok(sawTruncated, 'this fixture is larger than one page');
  assert.equal(seen.size, MANY_FILES, `every file must be reachable through cursors (saw ${seen.size})`);
  console.log(`[#7611] ${MANY_FILES} files paged in ${pages} pages, largest page ${largest} chars`);
});

// ── The Settings extra folder ────────────────────────────────────────────────

test('#7611 a folder in the Settings extra list becomes readable', async () => {
  const file = join(operatorShared, 'operator.png');
  const before = payloadOf(await callTool('orbit_read_file', { path: file }));
  assert.equal(before.error, 'Access denied');

  // What the operator's saved Settings entry produces on the live config.
  config.settings.mcpReadExtraFolders = [operatorShared];
  try {
    const after = await callTool('orbit_read_file', { path: file });
    assert.equal(after.isError, undefined, JSON.stringify(after).slice(0, 400));
    assert.equal(after.content[0].type, 'image');
    assert.equal(after.content[0].mimeType, 'image/png');

    const listed = JSON.parse((await callTool('orbit_list_files', { path: operatorShared })).content[0].text);
    assert.ok(listed.entries.some(entry => entry.name === 'operator.png'));
  } finally {
    delete config.settings.mcpReadExtraFolders;
  }

  const restored = payloadOf(await callTool('orbit_read_file', { path: file }));
  assert.equal(restored.error, 'Access denied');
});

// ── Rules this machine cannot exercise through the filesystem ────────────────

test('#7611 the shared parent never resolves to a volume root, a home directory, or the filesystem root', () => {
  // Absolute paths are kept in the style they are written (see asAbsolute in
  // src/mcp-workspace-roots.js), so both path families are asserted on every
  // host. Every candidate below is reported as a directory, so a null result
  // can only come from the safety rule and never from a missing path.
  const asDirectory = { statSync: () => ({ isDirectory: () => true }) };
  const darwin = { platform: 'darwin', homeDir: '/Users/chris', ...asDirectory };
  const win = { platform: 'win32', homeDir: 'C:\\Users\\chris', ...asDirectory };

  const volumes = '/Volumes/Sivants Projects';
  assert.equal(
    workspaceRoots.resolveSharedWorkspaceParent([`${volumes}/StudioAnchor/AppA`, `${volumes}/StudioAnchor/AppB`], darwin),
    `${volumes}/StudioAnchor`,
    'two projects under StudioAnchor must yield StudioAnchor, not the volume',
  );
  assert.equal(
    workspaceRoots.resolveSharedWorkspaceParent([`${volumes}/StudioAnchor/Screenshots/AppA`, `${volumes}/StudioAnchor/Screenshots/AppB`], darwin),
    `${volumes}/StudioAnchor/Screenshots`,
    'a folder inside a volume is an ordinary folder and may be the shared parent',
  );
  assert.equal(
    workspaceRoots.resolveSharedWorkspaceParent([`${volumes}/AppA`, `${volumes}/AppB`], darwin),
    null,
    'two projects directly on a volume must not expose the volume root',
  );
  assert.equal(workspaceRoots.resolveSharedWorkspaceParent(['/Volumes/AppA', '/Volumes/AppB'], darwin), null,
    '/Volumes itself must never become a read root');
  assert.equal(
    workspaceRoots.resolveSharedWorkspaceParent(['/Users/chris/work/appA', '/Users/chris/work/appB'], darwin),
    '/Users/chris/work',
    'an ordinary shared folder under the home directory is allowed',
  );
  assert.equal(
    workspaceRoots.resolveSharedWorkspaceParent(['/Users/chris/appA', '/Users/chris/appB'], darwin),
    null,
    'the home directory must never become a read root',
  );
  assert.equal(workspaceRoots.resolveSharedWorkspaceParent(['/srv/appA', '/srv/appB'], darwin), '/srv');

  assert.equal(
    workspaceRoots.resolveSharedWorkspaceParent(['C:\\Work\\StudioAnchor\\AppA', 'C:\\Work\\StudioAnchor\\AppB'], win),
    'C:\\Work\\StudioAnchor',
  );
  assert.equal(workspaceRoots.resolveSharedWorkspaceParent(['C:\\AppA', 'C:\\AppB'], win), null,
    'two projects directly on a drive must not expose the drive root');
  assert.equal(workspaceRoots.resolveSharedWorkspaceParent(['D:\\AppA', 'D:\\AppB'], win), null,
    'a second drive root must be refused too');
  assert.equal(
    workspaceRoots.resolveSharedWorkspaceParent(['C:\\Users\\chris\\work\\appA', 'C:\\Users\\chris\\work\\appB'], win),
    'C:\\Users\\chris\\work',
  );
  assert.equal(
    workspaceRoots.resolveSharedWorkspaceParent(['C:\\Users\\chris\\appA', 'C:\\Users\\chris\\appB'], win),
    null,
    'the Windows home directory must never become a read root',
  );

  // The classifier, for every location that must never be a read root, on both
  // platforms.
  const refused = [
    ['/', darwin],
    ['/Volumes', darwin],
    ['/Volumes/External', darwin],
    ['/Users', darwin],
    ['/Users/chris', darwin],
    ['/Users/someone-else/pictures', darwin],
    ['/System', darwin],
    ['/System/Library/Frameworks', darwin],
    ['/etc', darwin],
    ['/bin', darwin],
    ['/Users/chris/.ssh', darwin],
    ['/Users/chris/.aws/credentials', darwin],
    ['C:\\', win],
    ['D:\\', win],
    ['C:\\Users', win],
    ['C:\\Users\\chris', win],
    ['C:\\Users\\someone-else\\pictures', win],
    ['C:\\Windows\\System32', win],
    ['C:\\Program Files\\App', win],
    ['C:\\ProgramData', win],
  ];
  for (const [candidate, options] of refused) {
    assert.ok(
      workspaceRoots.describeUnsafeReadRoot(candidate, options),
      `${candidate} (${options.platform}) must be classified as an unsafe read root`,
    );
  }
  // ...and an ordinary workspace folder is not refused, on both platforms.
  assert.equal(workspaceRoots.describeUnsafeReadRoot('/Users/chris/Pictures/Screenshots', darwin), null);
  assert.equal(workspaceRoots.describeUnsafeReadRoot('C:\\Work\\StudioAnchor\\Screenshots', win), null);
});

test('#7611 an extra read folder is refused when it is a root, a home directory, or a system folder', () => {
  const asDirectory = { statSync: () => ({ isDirectory: () => true }), existsSync: () => true };
  const darwin = { platform: 'darwin', homeDir: '/Users/chris', ...asDirectory };
  const win = { platform: 'win32', homeDir: 'C:\\Users\\chris', ...asDirectory };

  assert.equal(workspaceRoots.validateExtraReadFolder('/Users/chris/Pictures/Screenshots', darwin).ok, true);
  assert.equal(workspaceRoots.validateExtraReadFolder('C:\\Work\\StudioAnchor\\Screenshots', win).ok, true);

  const cases = [
    ['/', darwin, 'the filesystem root'],
    ['/Volumes', darwin, '/Volumes as a whole'],
    ['/Volumes/Backup', darwin, 'the volume root'],
    ['/Users', darwin, '/Users as a whole'],
    ['/Users/chris', darwin, 'a home directory'],
    ['/System/Library', darwin, 'the system directory'],
    ['/Users/chris/.ssh', darwin, 'the credential directory'],
    ['C:\\', win, 'a volume root'],
    ['C:\\Users', win, 'the container holding user home directories'],
    ['C:\\Users\\chris', win, 'a home directory'],
    ['C:\\Windows\\System32', win, 'the system directory'],
    ['C:\\Program Files', win, 'the system directory'],
    ['relative/folder', darwin, 'must be an absolute path'],
    ['', darwin, 'non-empty path string'],
  ];
  for (const [entry, options, expected] of cases) {
    const result = workspaceRoots.validateExtraReadFolder(entry, options);
    assert.equal(result.ok, false, `${entry} must be refused`);
    assert.match(result.error, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }

  // A whole list fails on the first bad entry rather than silently dropping it.
  const list = workspaceRoots.normalizeExtraReadFolders(['/Users/chris/Pictures', '/etc'], darwin);
  assert.equal(list.ok, false);
  assert.match(list.error, /refused because it is/);
  assert.deepEqual(workspaceRoots.normalizeExtraReadFolders(undefined).value, []);
  assert.equal(workspaceRoots.normalizeExtraReadFolders('not-an-array').ok, false);
});

test('#7611 read roots widen, write roots do not', () => {
  const isDirectory = () => ({ isDirectory: () => true });
  const read = workspaceRoots.resolveReadAllowedRoots({
    orbitDir: join(fixture, 'orbitdata'),
    sandboxDir: join(fixture, 'sandbox'),
    projects: config.projects,
    extraFolders: [operatorShared],
    statSync: isDirectory,
  });
  const kinds = read.map(entry => entry.kind);
  assert.ok(kinds.includes('workspace'), `the shared parent must be a read root: ${JSON.stringify(read)}`);
  assert.ok(kinds.includes('extra'), 'the Settings folder must be a read root');
  assert.ok(read.some(entry => entry.path === operatorShared));

  const write = workspaceRoots.resolveWriteAllowedRoots({ orbitDir: join(fixture, 'orbitdata'), projects: config.projects });
  assert.deepEqual(write.map(entry => entry.kind), ['global-context', 'project', 'project']);
  for (const entry of write) {
    assert.notEqual(entry.path, operatorShared, 'a Settings folder must never be a write root');
    assert.notEqual(entry.path, studio, 'the shared parent must never be a write root');
  }
  assert.equal(workspaceRoots.isPathAllowedByRoots(join(screenshots, 'x.txt'), write), false);
});

test('#7611 every image extension maps to the right mime type', () => {
  assert.deepEqual({ ...workspaceRoots.MCP_IMAGE_MIME_TYPES }, {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
  });
});

test('#7611 max_dimension downsizes an image before returning', async (t) => {
  let sharp = null;
  try {
    const imported = await import('sharp');
    sharp = imported?.default || imported;
  } catch {
    sharp = null;
  }
  if (!sharp) {
    t.skip('sharp is unavailable in this runtime');
    return;
  }
  const big = join(screenshots, 'big.png');
  const original = await sharp({
    create: { width: 120, height: 90, channels: 3, background: { r: 10, g: 120, b: 200 } },
  }).png().toBuffer();
  writeFileSync(big, original);

  const result = await callTool('orbit_read_file', { path: big, max_dimension: 16 });
  assert.equal(result.content[0].type, 'image');
  assert.equal(result.content[0].mimeType, 'image/png');
  const returned = Buffer.from(result.content[0].data, 'base64');
  assert.ok(returned.length < original.length, 'the resized image must be smaller');
  const meta = JSON.parse(result.content[1].text);
  assert.equal(meta.resized, true);
  assert.equal(meta.maxDimension, 16);
  const dimensions = await sharp(returned).metadata();
  assert.equal(dimensions.width, 16);
  assert.equal(dimensions.height, 12);
});

// ── Structural gate: one rule, two read tools ────────────────────────────────

function region(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start > -1, `${startMarker} not found in mcp-server.js`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `${endMarker} must follow ${startMarker}`);
  return source.slice(start, end);
}

test('#7611 neither read tool keeps its own copy of the allowed-root rule', async () => {
  const source = readFileSync(join(repoRoot, 'src', 'mcp-server.js'), 'utf8');

  const readFileRegion = region(source, "if (name === 'orbit_read_file') {", "if (name === 'orbit_list_files') {");
  const listRegion = region(source, "if (name === 'orbit_list_files') {", "if (name === 'orbit_decompose') {");

  for (const [tool, body] of [['orbit_read_file', readFileRegion], ['orbit_list_files', listRegion]]) {
    assert.doesNotMatch(body, /allowedRoots/, `${tool} must not build its own allowed-root list`);
    assert.doesNotMatch(body, /startsWith\(nr/, `${tool} must not re-implement the containment check`);
  }
  assert.match(readFileRegion, /readWorkspaceFile\(/, 'orbit_read_file must delegate to the shared reader');
  assert.match(listRegion, /listWorkspaceDirectory\(/, 'orbit_list_files must delegate to the shared lister');

  // Exactly one definition of each root set, both in the shared module.
  const readRootCalls = source.match(/resolveReadAllowedRoots\(/g) || [];
  const writeRootCalls = source.match(/resolveWriteAllowedRoots\(/g) || [];
  assert.equal(readRootCalls.length, 1, 'read roots must be computed in exactly one place');
  assert.equal(writeRootCalls.length, 1, 'write roots must be computed in exactly one place');

  // The write and delete tools still use the write root set, and never the read one.
  const writeRegion = region(source, "if (name === 'orbit_write_file') {", "if (name === 'orbit_delete_file') {");
  const deleteRegion = region(source, "if (name === 'orbit_delete_file') {", "if (name === 'orbit_open_url') {");
  for (const [tool, body] of [['orbit_write_file', writeRegion], ['orbit_delete_file', deleteRegion]]) {
    assert.match(body, /mcpWriteAllowedRoots\(\)/, `${tool} must use the shared write roots`);
    assert.doesNotMatch(body, /mcpReadAllowedRoots/, `${tool} must not reach the read-side widening`);
    assert.doesNotMatch(body, /const (writeRoots|deleteRoots) = \[/, `${tool} must not build its own root list`);
  }

  const shared = readFileSync(join(repoRoot, 'src', 'mcp-workspace-roots.js'), 'utf8');
  assert.match(shared, /export function resolveReadAllowedRoots/);
  assert.match(shared, /export function resolveWriteAllowedRoots/);
});

test('#7611 the extra-folder setting is validated on both settings write paths, operator only', () => {
  const source = readFileSync(join(repoRoot, 'src', 'routes', 'settings.js'), 'utf8');
  assert.match(source, /normalizeExtraReadFolders\(updates\[MCP_READ_EXTRA_FOLDERS_KEY\]\)/,
    'the value must be validated by the shared module');
  assert.match(source, /isAgentClaimedSettingsRequest\(req\)/,
    'an agent session must be refused the setting');
  assert.match(source, /Only the Orbit operator can configure/);

  const calls = source.match(/if \(!applyExtraReadFoldersUpdate\(req, updates, res\)\) return;/g) || [];
  assert.equal(calls.length, 2, 'both POST /config/settings and PATCH /api/settings must validate');
  const posts = source.match(/app\.(post|patch)\('(\/config\/settings|\/api\/settings)'/g) || [];
  assert.equal(posts.length, 2, 'the two write paths this file mounts are still the two guarded ones');
});

test('#7611 the Settings UI exposes the list the operator configures', () => {
  const source = readFileSync(join(repoRoot, 'src', 'modules', 'settings.js'), 'utf8');
  // The label the refusal payload points the caller at must be the label the
  // Settings UI actually shows, so the two cannot drift apart.
  assert.ok(source.includes(workspaceRoots.EXTRA_FOLDERS_SETTINGS_LABEL),
    `the UI must use the shared label "${workspaceRoots.EXTRA_FOLDERS_SETTINGS_LABEL}"`);
  const payload = workspaceRoots.buildAccessDeniedPayload({ tool: 'orbit_read_file', path: '/x', roots: [], reason: 'test' });
  assert.ok(payload.hint.includes(workspaceRoots.EXTRA_FOLDERS_SETTINGS_LABEL));
  assert.match(source, /mcpServersAddReadFolder\(\)/);
  assert.match(source, /body: JSON\.stringify\(\{ mcpReadExtraFolders: next \}\)/);
  assert.match(source, /mcpServersLoadReadFolders\(\)/);
  assert.match(source, /read-only/i, 'the list must state that it is read-only');
});
