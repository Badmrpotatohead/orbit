import assert from 'node:assert/strict';
import {
  existsSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import {
  protectedAppend,
  protectedUpdateSection,
  protectedWrite,
  __protectedWriteInternals,
} from '../src/protected-write.js';

const CLASSIFICATIONS = [
  'user_edit',
  'context_editor',
  'import_export',
  'handoff_sync',
  'roadmap_maintenance',
  'completion_log',
  'queue_runner',
  'mcp_tool',
  'agent_writeback',
  'raw_fs',
];

const FILES = {
  roadmap: ['context', 'roadmap.md'],
  claude: ['CLAUDE.md'],
  completionLog: ['COMPLETION_LOG.md'],
  otherContext: ['context', 'notes.md'],
};

const EXPECTED = {
  user_edit: { roadmap: 'write_backup', claude: 'write_backup', completionLog: 'denied', otherContext: 'write_backup' },
  context_editor: { roadmap: 'write_backup', claude: 'write_backup', completionLog: 'denied', otherContext: 'write_backup' },
  import_export: { roadmap: 'write_backup', claude: 'denied', completionLog: 'denied', otherContext: 'write_backup' },
  handoff_sync: { roadmap: 'denied', claude: 'denied', completionLog: 'denied', otherContext: 'append_only' },
  roadmap_maintenance: { roadmap: 'append_only', claude: 'denied', completionLog: 'denied', otherContext: 'denied' },
  completion_log: { roadmap: 'denied', claude: 'denied', completionLog: 'append_only', otherContext: 'denied' },
  queue_runner: { roadmap: 'denied', claude: 'denied', completionLog: 'append_only', otherContext: 'denied' },
  mcp_tool: { roadmap: 'write_backup', claude: 'write_backup', completionLog: 'append_only', otherContext: 'write_backup' },
  agent_writeback: { roadmap: 'denied_loud', claude: 'denied_loud', completionLog: 'denied_loud', otherContext: 'denied_loud' },
  raw_fs: { roadmap: 'denied_loud', claude: 'denied_loud', completionLog: 'denied_loud', otherContext: 'denied_loud' },
};

function tempRoot(name) {
  const root = join(tmpdir(), `orbit-${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(root, 'project', 'context'), { recursive: true });
  return root;
}

function seedFile(root, kind) {
  const file = join(root, 'project', ...FILES[kind]);
  mkdirSync(join(root, 'project', 'context'), { recursive: true });
  writeFileSync(file, '# Section\nold\n', 'utf8');
  return file;
}

function setOrbitHome(root) {
  process.env.ORBIT_HOME = join(root, '.orbit');
}

function backupCount(root, relativePrefix = null) {
  const dir = join(process.env.ORBIT_HOME, 'backups', 'project');
  if (!existsSync(dir)) return 0;
  return readdirSync(dir).filter(name => !relativePrefix || name.startsWith(relativePrefix)).length;
}

function shouldAllow(policy, operation) {
  if (policy === 'write_backup') return operation === 'write' || operation === 'update-section';
  if (policy === 'append_only') return operation === 'append';
  return false;
}

function runOperation(operation, file, classification) {
  if (operation === 'write') {
    return protectedWrite({ path: file, content: 'new\n', classification });
  }
  if (operation === 'append') {
    return protectedAppend({ path: file, content: 'append\n', classification });
  }
  return protectedUpdateSection({ path: file, anchor: '# Section', content: 'updated', classification });
}

for (const classification of CLASSIFICATIONS) {
  for (const [kind] of Object.entries(FILES)) {
    for (const operation of ['write', 'append', 'update-section']) {
      const root = tempRoot(`matrix-${classification}-${kind}-${operation}`);
      setOrbitHome(root);
      const file = seedFile(root, kind);
      const before = readFileSync(file, 'utf8');
      const policy = EXPECTED[classification][kind];
      const allowed = shouldAllow(policy, operation);
      const beforeBackups = backupCount(root);

      let loudMessage = '';
      const originalError = console.error;
      console.error = (message) => { loudMessage += String(message); };
      try {
        if (allowed) {
          runOperation(operation, file, classification);
          assert.notEqual(readFileSync(file, 'utf8'), before, `${classification}/${kind}/${operation} should write`);
          const expectedBackups = policy === 'write_backup' ? 1 : 0;
          assert.equal(backupCount(root) - beforeBackups, expectedBackups, `${classification}/${kind}/${operation} backup count`);
        } else {
          assert.throws(() => runOperation(operation, file, classification), /Protected file write denied/);
          assert.equal(readFileSync(file, 'utf8'), before, `${classification}/${kind}/${operation} should not write`);
          if (policy === 'denied_loud') {
            assert.match(loudMessage, /caller=/, `${classification}/${kind}/${operation} should log caller`);
            assert.match(loudMessage, new RegExp(classification), `${classification}/${kind}/${operation} should log classification`);
          }
        }
      } finally {
        console.error = originalError;
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
}

{
  const root = tempRoot('backup-retention-new');
  setOrbitHome(root);
  const file = seedFile(root, 'roadmap');
  const target = __protectedWriteInternals.classifyProtectedPath(file);
  const dir = join(process.env.ORBIT_HOME, 'backups', 'project');
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 25; i++) {
    const p = __protectedWriteInternals.backupPathFor(target, new Date(Date.now() - i * 1000));
    writeFileSync(p, String(i), 'utf8');
  }
  __protectedWriteInternals.pruneBackups(target);
  assert.equal(backupCount(root, 'context_roadmap.md.'), 20);
  rmSync(root, { recursive: true, force: true });
}

{
  const root = tempRoot('backup-retention-old');
  setOrbitHome(root);
  const file = seedFile(root, 'roadmap');
  const target = __protectedWriteInternals.classifyProtectedPath(file);
  const now = Date.now();
  mkdirSync(join(process.env.ORBIT_HOME, 'backups', 'project'), { recursive: true });
  for (let i = 0; i < 25; i++) {
    const p = __protectedWriteInternals.backupPathFor(target, new Date(now - i * 1000));
    writeFileSync(p, String(i), 'utf8');
    const mtime = i >= 15 ? new Date(now - 31 * 24 * 60 * 60 * 1000 - i * 1000) : new Date(now - i * 1000);
    utimesSync(p, mtime, mtime);
  }
  __protectedWriteInternals.pruneBackups(target, now);
  assert.equal(backupCount(root, 'context_roadmap.md.'), 15);
  rmSync(root, { recursive: true, force: true });
}

{
  const root = tempRoot('backup-retention-floor');
  setOrbitHome(root);
  const file = seedFile(root, 'roadmap');
  const target = __protectedWriteInternals.classifyProtectedPath(file);
  const now = Date.now();
  mkdirSync(join(process.env.ORBIT_HOME, 'backups', 'project'), { recursive: true });
  for (let i = 0; i < 6; i++) {
    const p = __protectedWriteInternals.backupPathFor(target, new Date(now - i * 1000));
    writeFileSync(p, String(i), 'utf8');
    const old = new Date(now - 31 * 24 * 60 * 60 * 1000 - i * 1000);
    utimesSync(p, old, old);
  }
  __protectedWriteInternals.pruneBackups(target, now);
  assert.equal(backupCount(root, 'context_roadmap.md.'), 1);
  rmSync(root, { recursive: true, force: true });
}

{
  const root = tempRoot('backup-debounce');
  setOrbitHome(root);
  const file = seedFile(root, 'roadmap');
  protectedWrite({ path: file, content: 'same replacement\n', classification: 'mcp_tool' });
  protectedWrite({ path: file, content: 'same replacement\n', classification: 'mcp_tool' });
  assert.equal(backupCount(root, 'context_roadmap.md.'), 1);
  rmSync(root, { recursive: true, force: true });
}

{
  const root = tempRoot('backup-failure');
  setOrbitHome(root);
  const file = seedFile(root, 'roadmap');
  const before = readFileSync(file, 'utf8');
  const err = new Error('disk full');
  __protectedWriteInternals.setBackupWriterForTest(() => { throw err; });
  assert.throws(() => protectedWrite({ path: file, content: 'new\n', classification: 'mcp_tool' }), /disk full/);
  assert.equal(readFileSync(file, 'utf8'), before);
  __protectedWriteInternals.setBackupWriterForTest(null);
  rmSync(root, { recursive: true, force: true });
}

{
  const win = __protectedWriteInternals.classifyProtectedPath(join('C:\\Temp\\Project', 'completion_log.md'), 'win32');
  const linux = __protectedWriteInternals.classifyProtectedPath('/tmp/project/completion_log.md', 'linux');
  assert.equal(win.protected, true);
  assert.equal(win.kind, 'completionLog');
  assert.equal(linux.protected, false);
}

{
  const root = tempRoot('symlink');
  setOrbitHome(root);
  seedFile(root, 'otherContext');
  const linkDir = join(root, 'project', 'linked-context');
  const link = join(linkDir, 'notes.md');
  try {
    symlinkSync(join(root, 'project', 'context'), linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => protectedWrite({ path: link, content: 'blocked\n', classification: 'agent_writeback' }), /Protected file write denied/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

{
  const root = tempRoot('override');
  setOrbitHome(root);
  const file = seedFile(root, 'completionLog');
  let warning = '';
  const originalWarn = console.warn;
  console.warn = (message) => { warning += String(message); };
  try {
    protectedWrite({ path: file, content: 'override\n', classification: 'mcp_tool', override: { reason: 'maintainer repair' } });
    assert.equal(readFileSync(file, 'utf8'), 'override\n');
    assert.match(warning, /maintainer repair/);
    assert.equal(backupCount(root), 1);
  } finally {
    console.warn = originalWarn;
    rmSync(root, { recursive: true, force: true });
  }
}

{
  const root = tempRoot('specifics');
  setOrbitHome(root);
  const roadmap = seedFile(root, 'roadmap');
  const log = seedFile(root, 'completionLog');
  protectedWrite({ path: roadmap, content: 'mcp\n', classification: 'mcp_tool' });
  protectedAppend({ path: log, content: 'append\n', classification: 'mcp_tool' });
  assert.throws(() => protectedWrite({ path: log, content: 'deny\n', classification: 'mcp_tool' }), /Protected file write denied/);
  for (const kind of Object.keys(FILES)) {
    const f = seedFile(root, kind);
    assert.throws(() => protectedWrite({ path: f, content: 'deny\n', classification: 'agent_writeback' }), /Protected file write denied/);
  }
  rmSync(root, { recursive: true, force: true });
}

{
  const root = tempRoot('merge-markers');
  setOrbitHome(root);
  const file = seedFile(root, 'roadmap');
  const marked = 'a\n<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> branch\n';
  assert.throws(() => protectedWrite({ path: file, content: marked, classification: 'mcp_tool' }), /merge markers/);
  rmSync(root, { recursive: true, force: true });
}

{
  const root = tempRoot('atomic-rename-retry');
  setOrbitHome(root);
  const file = join(root, 'project', 'plain.txt');
  writeFileSync(file, 'old\n', 'utf8');
  let readHandle = openSync(file, 'r');
  let attempts = 0;
  __protectedWriteInternals.setAtomicRenameForTest((tmpPath, finalPath) => {
    attempts += 1;
    if (attempts === 1) {
      const err = new Error('target is temporarily unavailable');
      err.code = 'EPERM';
      closeSync(readHandle);
      readHandle = null;
      throw err;
    }
    renameSync(tmpPath, finalPath);
  });
  try {
    protectedWrite({ path: file, content: 'new\n', classification: 'raw_fs' });
    assert.equal(readFileSync(file, 'utf8'), 'new\n');
    assert.equal(attempts, 2);
  } finally {
    if (readHandle !== null) closeSync(readHandle);
    __protectedWriteInternals.setAtomicRenameForTest(null);
    rmSync(root, { recursive: true, force: true });
  }
}

{
  // Canonical-writer scratch roots (`orbit-canonical-write-<tag>-<mkdtemp suffix>`)
  // must share one backups folder per tag instead of minting a folder per write.
  const root = tempRoot('backup-scratch-slug');
  setOrbitHome(root);
  const slugFor = __protectedWriteInternals.backupSlugFor;
  assert.equal(slugFor(join(root, 'orbit-canonical-write-orbit-W3lL02')), 'orbit-canonical-write-orbit');
  assert.equal(slugFor(join(root, 'orbit-canonical-write-cadenze-api-sBCouD')), 'orbit-canonical-write-cadenze-api');
  assert.equal(slugFor(join(root, 'project')), 'project');
  assert.equal(slugFor(join(root, 'my-project-abcdef')), 'my-project-abcdef');

  const dirs = [];
  for (const suffix of ['AAAAAA', 'BBBBBB', 'CCCCCC']) {
    const scratch = join(root, `orbit-canonical-write-orbit-${suffix}`);
    mkdirSync(join(scratch, 'context'), { recursive: true });
    const file = join(scratch, 'context', 'roadmap.md');
    writeFileSync(file, '# Section\nold\n', 'utf8');
    const target = __protectedWriteInternals.classifyProtectedPath(file);
    dirs.push(join(__protectedWriteInternals.backupPathFor(target), '..'));
  }
  assert.equal(new Set(dirs.map(d => resolvePath(d))).size, 1, 'one backups folder for every scratch root of a tag');
  assert.ok(resolvePath(dirs[0]).endsWith('orbit-canonical-write-orbit'));
  rmSync(root, { recursive: true, force: true });
}

{
  // The shared folder is held to the normal per-family count limit.
  const root = tempRoot('backup-scratch-limit');
  setOrbitHome(root);
  const scratch = join(root, 'orbit-canonical-write-orbit-ZZZZZZ');
  mkdirSync(join(scratch, 'context'), { recursive: true });
  const file = join(scratch, 'context', 'roadmap.md');
  writeFileSync(file, '# Section\nold\n', 'utf8');
  const target = __protectedWriteInternals.classifyProtectedPath(file);
  const dir = join(process.env.ORBIT_HOME, 'backups', 'orbit-canonical-write-orbit');
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 25; i++) {
    writeFileSync(__protectedWriteInternals.backupPathFor(target, new Date(Date.now() - i * 1000)), String(i), 'utf8');
  }
  __protectedWriteInternals.pruneBackups(target);
  assert.equal(readdirSync(dir).length, 20);
  rmSync(root, { recursive: true, force: true });
}

{
  // The age sweep reclaims legacy per-publication scratch folders (a single
  // .bak that the keep-newest rule would never delete) and removes the empty
  // folder, while leaving recent scratch folders and ordinary project backups.
  const root = tempRoot('backup-scratch-sweep');
  setOrbitHome(root);
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const bakName = at => `COMPLETION_LOG.md.${new Date(at).toISOString().replace(/:/g, '-')}.bak`;
  const seed = (folder, ageDays) => {
    const dir = join(process.env.ORBIT_HOME, 'backups', folder);
    mkdirSync(dir, { recursive: true });
    const at = now - ageDays * day;
    const path = join(dir, bakName(at));
    writeFileSync(path, 'x', 'utf8');
    utimesSync(path, new Date(at), new Date(at));
    return dir;
  };
  const staleScratch = seed('orbit-canonical-write-orbit-OLDOLD', 20);
  const freshScratch = seed('orbit-canonical-write-orbit-NEWNEW', 1);
  const ordinary = seed('project', 20);
  const result = __protectedWriteInternals.prunePreEditBackupsOlderThan(14, now);
  assert.equal(existsSync(staleScratch), false, 'stale scratch backup folder is reclaimed');
  assert.equal(existsSync(freshScratch), true, 'recent scratch backup folder is kept');
  assert.equal(readdirSync(ordinary).length, 1, 'newest ordinary project backup is still kept');
  assert.equal(result.deleted, 1);
  rmSync(root, { recursive: true, force: true });
}

console.log('protected-write tests passed');
