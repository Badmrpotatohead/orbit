// #7848 — parked Needs You work must come back, and must never be silently
// stranded. Lanternwake's 2026-09-23 park moved eleven paths (including a
// 745 MB LFS map) into refs/salvage/needs-you-lanternwake-… and nothing ever
// said they were missing. These fixtures prove the park record, the
// persistent alarm, the guarded restore, discard, backfill, and retention.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  AUTONOMY_STALL_CONDITIONS,
  clearImmediateAutonomyAlarm,
  createAutonomyStallDetector,
  ensureStallIncidentSchema,
  inspectCanonicalProjectStates,
  recordImmediateAutonomyAlarm,
} from '../src/autonomy-stall-detector.js';
import { buildNeedsYouInventory } from '../src/needs-you.js';
import { parkCanonicalOverlay } from '../src/needs-you-actions.js';
import {
  PARKED_WORK_CONDITION,
  discardParkedWork,
  missingLfsObjects,
  parkRecordPath,
  parkedWorkAlarm,
  parkedWorkDiscardPhrase,
  parkedWorkRetention,
  readParkRecord,
  reconcileParkedWork,
  restoreParkedWork,
  setParkedWorkAlarmSink,
} from '../src/parked-work.js';
import { discardSalvageRef, listSalvageRefs, listSalvageRefsSummary } from '../src/run-branch-reconciler.js';

process.env.GIT_CONFIG_COUNT = '1';
process.env.GIT_CONFIG_KEY_0 = 'core.hooksPath';
process.env.GIT_CONFIG_VALUE_0 = '/dev/null';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', ORBIT_TEST_DISABLE_GIT_HOOKS: '1', MEMTRACE_PRECOMMIT: 'off' };

function git(cwd, args, { allowFailure = false, input } = {}) {
  const result = spawnSync('git', args, {
    cwd, encoding: 'utf8', windowsHide: true, env: GIT_ENV, maxBuffer: 64 * 1024 * 1024,
    ...(input !== undefined ? { input } : {}),
  });
  if (!allowFailure && result.status !== 0) throw new Error(`git ${args.join(' ')}: ${String(result.stderr || result.stdout).trim()}`);
  return result;
}

function runGit(cwd, args, options = {}) {
  const result = git(cwd, args, { allowFailure: true, input: options.input });
  return Promise.resolve({ status: result.status, stdout: result.stdout, stderr: result.stderr });
}

// A stand-in for git-lfs: `clean` stores the content in .git/lfs/objects and
// emits a real v1 pointer; `smudge` turns the pointer back into content. The
// stash therefore holds a pointer blob and the working file holds real bytes,
// exactly the shape that made Lanternwake's map need filter-aware hashing.
const FAKE_LFS = `
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const chunks = [];
process.stdin.on('data', chunk => chunks.push(chunk));
process.stdin.on('end', () => {
  const input = Buffer.concat(chunks);
  const local = oid => join(process.cwd(), '.git', 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid);
  // The shared directory stands in for the LFS server a real clone downloads from.
  const shared = oid => join(process.argv[3], oid);
  const store = oid => (existsSync(local(oid)) ? local(oid) : shared(oid));
  if (process.argv[2] === 'clean') {
    const oid = createHash('sha256').update(input).digest('hex');
    for (const path of [local(oid), shared(oid)]) {
      mkdirSync(join(path, '..'), { recursive: true });
      if (!existsSync(path)) writeFileSync(path, input);
    }
    process.stdout.write('version https://git-lfs.github.com/spec/v1\\noid sha256:' + oid + '\\nsize ' + input.length + '\\n');
    return;
  }
  const match = /oid sha256:([a-f0-9]{64})/.exec(input.toString('utf8'));
  process.stdout.write(match && existsSync(store(match[1])) ? readFileSync(store(match[1])) : input);
});
`;

function fixture(t, name) {
  const root = mkdtempSync(join(scratchRoot, `parked-work-7848-${name}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  const repo = join(root, 'canon');
  const peer = join(root, 'peer');
  const filter = join(root, 'fake-lfs.mjs').replace(/\\/g, '/');
  writeFileSync(filter, FAKE_LFS);
  git(root, ['init', '-q', '--bare', '-b', 'main', remote]);
  git(root, ['clone', '-q', remote, repo]);
  configure(repo, filter);
  writeFileSync(join(repo, '.gitattributes'), '*.umap filter=fakelfs -text\n*.txt -text\n');
  writeFileSync(join(repo, 'a.txt'), 'alpha\n');
  writeFileSync(join(repo, 'd.txt'), 'delete me\n');
  writeFileSync(join(repo, 'shared.txt'), 'shared\n');
  writeFileSync(join(repo, 'Hearthollow.umap'), 'approved-map-v1 '.repeat(64));
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'base']);
  git(repo, ['push', '-q', 'origin', 'HEAD:main']);
  // Configure the filter before the peer's checkout so it smudges the map
  // instead of checking out (and later recommitting) its pointer text.
  git(root, ['clone', '-q', '--no-checkout', remote, peer]);
  configure(peer, filter);
  git(peer, ['reset', '-q', '--hard', 'HEAD']);
  return { root, repo, peer, remote, project: { path: repo } };
}

function configure(cwd, filter) {
  const shared = join(filter, '..', 'lfs-server').replace(/\\/g, '/');
  git(cwd, ['config', 'user.email', 'test@orbit.local']);
  git(cwd, ['config', 'user.name', 'Orbit Test']);
  git(cwd, ['config', 'core.hooksPath', '/dev/null']);
  git(cwd, ['config', 'core.autocrlf', 'false']);
  git(cwd, ['config', 'filter.fakelfs.clean', `node "${filter}" clean "${shared}"`]);
  git(cwd, ['config', 'filter.fakelfs.smudge', `node "${filter}" smudge "${shared}"`]);
  git(cwd, ['config', 'filter.fakelfs.required', 'true']);
}

// Integration moved main while the work was parked: a peer commit is pushed and
// the canonical checkout fast-forwards to it.
function fastForward(fx, files) {
  git(fx.peer, ['pull', '-q', '--ff-only', 'origin', 'main']);
  for (const [path, content] of Object.entries(files)) writeFileSync(join(fx.peer, path), content);
  git(fx.peer, ['add', '-A']);
  git(fx.peer, ['commit', '-qm', 'upstream']);
  git(fx.peer, ['push', '-q', 'origin', 'HEAD:main']);
  git(fx.repo, ['pull', '-q', '--ff-only', 'origin', 'main']);
}

function captureSink(t) {
  const raised = [];
  const cleared = [];
  const release = setParkedWorkAlarmSink({ raise: alarm => raised.push(alarm), clear: identity => cleared.push(identity) });
  t.after(release);
  return { raised, cleared };
}

const read = (repo, path) => readFileSync(join(repo, path), 'utf8');
const status = repo => git(repo, ['status', '--porcelain', '--untracked-files=all']).stdout.trim();
const NOW = new Date('2026-09-23T20:05:40.977Z');
const PARKED_MAP = 'author-approved-745MB-map '.repeat(80);

function dirtyCheckout(repo) {
  writeFileSync(join(repo, 'a.txt'), 'alpha parked edit\n');
  unlinkSync(join(repo, 'd.txt'));
  writeFileSync(join(repo, 'u.txt'), 'untracked story draft\n');
  writeFileSync(join(repo, 'Hearthollow.umap'), PARKED_MAP);
}

test('park writes a durable record, then park → fast-forward → Restore puts modified, untracked, deleted, and LFS paths back', async (t) => {
  const fx = fixture(t, 'restore');
  const sink = captureSink(t);
  dirtyCheckout(fx.repo);
  const parked = await parkCanonicalOverlay({ projectSlug: 'lanternwake', project: fx.project, runGit, now: NOW, reason: 'test park' });
  assert.equal(parked.parkRecordError, null);
  assert.equal(status(fx.repo), '', 'the park removed every path from the working folder');

  const record = readParkRecord(fx.repo, parked.ref);
  assert.ok(record, 'a park record exists for the new ref');
  assert.ok(parkRecordPath(fx.repo, parked.ref).includes(join('.git', 'orbit', 'parked-work')), 'the record lives in the Git directory, not the working folder');
  assert.equal(record.state, 'pending');
  assert.equal(record.tip, parked.tip);
  const byPath = Object.fromEntries(record.paths.map(entry => [entry.path, entry]));
  assert.equal(byPath['a.txt'].status, 'M');
  assert.equal(byPath['d.txt'].status, 'D');
  assert.equal(byPath['u.txt'].status, 'U');
  assert.equal(byPath['Hearthollow.umap'].status, 'M');
  assert.equal(byPath['a.txt'].headBlob, git(fx.repo, ['rev-parse', `${record.baseCommit}:a.txt`]).stdout.trim());
  const mapOid = createHash('sha256').update(PARKED_MAP).digest('hex');
  assert.deepEqual(byPath['Hearthollow.umap'].lfs, { oid: mapOid, size: Buffer.byteLength(PARKED_MAP) });
  assert.equal(byPath['Hearthollow.umap'].size, Buffer.byteLength(PARKED_MAP), 'an LFS path records the real file size, not the pointer size');
  assert.deepEqual(record.lfsMissing, [], 'the parked LFS object is present locally');
  // `git lfs prune` ignores refs/salvage/*: a pruned object must be reported.
  const objectPath = join(fx.repo, '.git', 'lfs', 'objects', mapOid.slice(0, 2), mapOid.slice(2, 4), mapOid);
  renameSync(objectPath, `${objectPath}.aside`);
  assert.deepEqual(missingLfsObjects(fx.repo, record), ['Hearthollow.umap']);
  assert.match(parkedWorkAlarm(record, { lfsMissing: ['Hearthollow.umap'] }).diagnosis, /large-file \(LFS\) content for Hearthollow\.umap is not in this computer's LFS store/);
  renameSync(`${objectPath}.aside`, objectPath);

  assert.equal(sink.raised.length, 1, 'parked work waiting is raised right after the park');
  const alarm = sink.raised[0];
  assert.equal(alarm.conditionId, PARKED_WORK_CONDITION);
  assert.match(alarm.diagnosis, /These files were removed from your working folder and are waiting to be put back\./);
  assert.match(alarm.diagnosis, /Hearthollow\.umap \(modified, 2\.0 KB, LFS\)/);
  assert.equal(alarm.metadata.fileCount, 4);

  fastForward(fx, { 'shared.txt': 'shared, moved upstream\n' });
  const restored = await restoreParkedWork({ runGit, projectSlug: 'lanternwake', projectRoot: fx.repo, ref: parked.ref });
  assert.equal(restored.ok, true, `${restored.message} ${JSON.stringify(restored.conflicts)}`);
  assert.deepEqual([...restored.restored].sort(), ['Hearthollow.umap', 'a.txt', 'd.txt', 'u.txt']);
  assert.equal(read(fx.repo, 'a.txt'), 'alpha parked edit\n');
  assert.equal(existsSync(join(fx.repo, 'd.txt')), false, 'the parked deletion is restored');
  assert.equal(read(fx.repo, 'u.txt'), 'untracked story draft\n');
  assert.equal(read(fx.repo, 'Hearthollow.umap'), PARKED_MAP, 'the LFS path comes back as content, not as its pointer');
  assert.equal(read(fx.repo, 'shared.txt'), 'shared, moved upstream\n', 'the fast-forwarded upstream change is untouched');
  const after = readParkRecord(fx.repo, parked.ref);
  assert.equal(after.state, 'restored');
  assert.ok(after.paths.every(entry => entry.resolution === 'restored'));
  assert.equal(sink.cleared.length, 1, 'restoring clears the alarm');
  assert.equal(git(fx.repo, ['rev-parse', parked.ref]).stdout.trim(), parked.tip, 'the parked ref is kept after restore');
});

test('a path changed upstream restores nothing and returns a per-file conflict report; explicit per-file choices then apply', async (t) => {
  const fx = fixture(t, 'upstream');
  captureSink(t);
  dirtyCheckout(fx.repo);
  const parked = await parkCanonicalOverlay({ projectSlug: 'lanternwake', project: fx.project, runGit, now: NOW });
  fastForward(fx, { 'a.txt': 'alpha changed upstream\n' });

  const report = await restoreParkedWork({ runGit, projectRoot: fx.repo, ref: parked.ref });
  assert.equal(report.ok, false);
  assert.equal(report.code, 'PARKED_WORK_CONFLICT');
  assert.deepEqual(report.conflicts.map(item => item.path), ['a.txt']);
  assert.match(report.conflicts[0].reason, /changed upstream since the park/);
  assert.deepEqual(report.restorable.sort(), ['Hearthollow.umap', 'd.txt', 'u.txt']);
  assert.equal(status(fx.repo), '', 'nothing was applied — not even the non-conflicting paths');
  assert.equal(readParkRecord(fx.repo, parked.ref).state, 'pending');

  await assert.rejects(
    restoreParkedWork({ runGit, projectRoot: fx.repo, ref: parked.ref, resolutions: {} }),
    error => error.code === 'PARKED_WORK_RESOLUTION_REQUIRED' && /a\.txt/.test(error.message),
  );
  await assert.rejects(
    restoreParkedWork({ runGit, projectRoot: fx.repo, ref: parked.ref, resolutions: { 'a.txt': 'mine' } }),
    error => error.code === 'PARKED_WORK_OVERWRITE_UNCONFIRMED',
  );
  assert.equal(status(fx.repo), '', 'a refused resolution applies nothing');

  const resolved = await restoreParkedWork({ runGit, projectRoot: fx.repo, ref: parked.ref, resolutions: { 'a.txt': 'both' } });
  assert.equal(resolved.ok, true, resolved.message);
  assert.equal(resolved.state, 'restored');
  assert.equal(read(fx.repo, 'a.txt'), 'alpha changed upstream\n', 'keep both leaves the current file');
  const copy = resolved.kept.find(item => item.path === 'a.txt').parkedCopyPath;
  assert.equal(readFileSync(copy, 'utf8'), 'alpha parked edit\n', 'keep both writes the parked version aside');
  assert.ok(copy.replace(/\\/g, '/').includes('/.orbit/parked-work/'));
  assert.equal(read(fx.repo, 'u.txt'), 'untracked story draft\n', 'non-conflicting paths applied with the confirmed resolution');
  assert.equal(read(fx.repo, 'Hearthollow.umap'), PARKED_MAP);
});

test('restore mine overwrites a changed path only with confirmation, after copying the current file aside', async (t) => {
  const fx = fixture(t, 'mine');
  captureSink(t);
  writeFileSync(join(fx.repo, 'a.txt'), 'alpha parked edit\n');
  const parked = await parkCanonicalOverlay({ projectSlug: 'fixture', project: fx.project, runGit, now: NOW });
  fastForward(fx, { 'a.txt': 'alpha changed upstream\n' });
  const result = await restoreParkedWork({ runGit, projectRoot: fx.repo, ref: parked.ref, resolutions: { 'a.txt': 'mine' }, confirmOverwrite: true });
  assert.equal(result.ok, true, result.message);
  assert.equal(read(fx.repo, 'a.txt'), 'alpha parked edit\n');
  assert.equal(readFileSync(result.backups[0].backupPath, 'utf8'), 'alpha changed upstream\n');
});

test('a dirty target path refuses the safe restore and changes nothing', async (t) => {
  const fx = fixture(t, 'dirty');
  captureSink(t);
  dirtyCheckout(fx.repo);
  const parked = await parkCanonicalOverlay({ projectSlug: 'fixture', project: fx.project, runGit, now: NOW });
  writeFileSync(join(fx.repo, 'u.txt'), 'someone else wrote this meanwhile\n');
  const report = await restoreParkedWork({ runGit, projectRoot: fx.repo, ref: parked.ref });
  assert.equal(report.code, 'PARKED_WORK_CONFLICT');
  assert.deepEqual(report.conflicts.map(item => item.path), ['u.txt']);
  assert.match(report.conflicts[0].reason, /uncommitted changes/);
  assert.equal(read(fx.repo, 'a.txt'), 'alpha\n', 'the clean parked path was not applied either');
  assert.equal(read(fx.repo, 'u.txt'), 'someone else wrote this meanwhile\n');
  assert.equal(readParkRecord(fx.repo, parked.ref).state, 'pending');
});

test('discard needs the typed confirmation, marks the record discarded, and keeps the ref', async (t) => {
  const fx = fixture(t, 'discard');
  const sink = captureSink(t);
  dirtyCheckout(fx.repo);
  const parked = await parkCanonicalOverlay({ projectSlug: 'lanternwake', project: fx.project, runGit, now: NOW });
  const record = readParkRecord(fx.repo, parked.ref);
  assert.equal(parkedWorkDiscardPhrase(record), 'DISCARD 4 PARKED FILES FROM lanternwake');

  const server = readFileSync(resolve('src/server.js'), 'utf8');
  const route = server.slice(server.indexOf("app.post('/api/needs-you/incidents/:id/discard-parked-work'"));
  assert.match(route.slice(0, 1600), /const expected = parkedWorkDiscardPhrase\(record\);\s*if \(!_operatorConfirmation\(req, expected\)\)/);
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  assert.match(dashboard, /phrase: `DISCARD \$\{count\} PARKED FILE\$\{count === 1 \? '' : 'S'\} FROM \$\{item\.project\}`/);
  assert.match(dashboard, /detailLines: \[_needsYouParkedAgeLine\(item\), \.\.\._needsYouParkedFileLines\(item\)\]/, 'the discard dialog lists the file names');

  const discarded = discardParkedWork({ projectRoot: fx.repo, ref: parked.ref, actor: 'test-operator' });
  assert.deepEqual(discarded.discarded.sort(), ['Hearthollow.umap', 'a.txt', 'd.txt', 'u.txt']);
  assert.equal(discarded.refKept, true);
  assert.equal(git(fx.repo, ['rev-parse', parked.ref]).stdout.trim(), parked.tip, 'discard never deletes the ref');
  assert.equal(readParkRecord(fx.repo, parked.ref).state, 'discarded');
  assert.equal(sink.cleared.length, 1);
  assert.throws(() => discardParkedWork({ projectRoot: fx.repo, ref: parked.ref }), /already discarded/);
});

test('retention: salvage cleanup leaves unrestored and unrecorded park refs alone', async (t) => {
  const fx = fixture(t, 'retention');
  captureSink(t);
  writeFileSync(join(fx.repo, 'a.txt'), 'alpha parked edit\n');
  const pending = await parkCanonicalOverlay({ projectSlug: 'fixture', project: fx.project, runGit, now: NOW });
  writeFileSync(join(fx.repo, 'shared.txt'), 'second park\n');
  const unrecorded = await parkCanonicalOverlay({ projectSlug: 'fixture', project: fx.project, runGit, now: new Date('2026-09-23T21:00:00.000Z') });
  unlinkSync(parkRecordPath(fx.repo, unrecorded.ref));

  assert.throws(() => discardSalvageRef({ projectSlug: 'fixture', project: fx.project, ref: pending.ref }), error => error.code === 'PARKED_WORK_PENDING');
  assert.throws(() => discardSalvageRef({ projectSlug: 'fixture', project: fx.project, ref: unrecorded.ref }), error => error.code === 'PARKED_WORK_PENDING');
  assert.equal(git(fx.repo, ['rev-parse', pending.ref]).stdout.trim(), pending.tip);
  assert.equal(git(fx.repo, ['rev-parse', unrecorded.ref]).stdout.trim(), unrecorded.tip);

  const listed = listSalvageRefs({ projectSlug: 'fixture', project: fx.project });
  assert.equal(listed.find(item => item.ref === pending.ref).parkedWork.retirable, false);
  const summary = listSalvageRefsSummary({ projectSlug: 'fixture', project: fx.project });
  assert.equal(summary.find(item => item.ref === unrecorded.ref).parkedWork.state, 'unclassified');
  const inventory = buildNeedsYouInventory({ salvageRefsByProject: { fixture: summary } });
  const salvageEntry = [...inventory.needsYou, ...inventory.reference].find(entry => entry.key === `salvage:fixture:${pending.ref}`);
  assert.ok(salvageEntry, 'the parked ref is still listed as salvage evidence');
  assert.ok(salvageEntry.actions.every(action => action.disabled), 'Needs You never offers delete/land for pending parked work');

  discardParkedWork({ projectRoot: fx.repo, ref: pending.ref });
  assert.equal(parkedWorkRetention(fx.repo, pending.ref).protected, false, 'an explicitly discarded park may later be retired');
});

test('backfill classifies restored, partial, unrestored, and bookmark refs and alarms only on partial and unrestored', async (t) => {
  const fx = fixture(t, 'backfill');
  const sink = captureSink(t);
  const legacyPark = async (stamp, mutate) => {
    mutate();
    const parked = await parkCanonicalOverlay({ projectSlug: 'lanternwake', project: fx.project, runGit, now: new Date(stamp) });
    unlinkSync(parkRecordPath(fx.repo, parked.ref)); // a pre-#7848 park had no record
    return parked;
  };

  // Lanternwake's shape: content files restored by hand, two Orbit-managed
  // files deliberately left out. Built with raw stash so the managed files are
  // inside the stash exactly as the 2026-09-23 park captured them.
  writeFileSync(join(fx.repo, 'a.txt'), 'alpha hand-restored\n');
  writeFileSync(join(fx.repo, 'u.txt'), 'draft hand-restored\n');
  mkdirSync(join(fx.repo, '.codex'), { recursive: true });
  mkdirSync(join(fx.repo, '.orbit'), { recursive: true });
  writeFileSync(join(fx.repo, '.codex', 'orbit-mcp-managed.json'), '{"managed":true}\n');
  writeFileSync(join(fx.repo, '.orbit', 'managed-mcp-project.json'), '{"managed":true}\n');
  git(fx.repo, ['stash', 'push', '--include-untracked', '-m', 'lanternwake legacy park']);
  const restoredRef = 'refs/salvage/needs-you-lanternwake-2026-09-23T20-05-40-977Z';
  git(fx.repo, ['update-ref', restoredRef, 'stash@{0}']);
  git(fx.repo, ['stash', 'drop', '-q']);
  writeFileSync(join(fx.repo, 'a.txt'), 'alpha hand-restored\n');
  writeFileSync(join(fx.repo, 'u.txt'), 'draft hand-restored\n');
  git(fx.repo, ['add', '-A', '--', 'a.txt', 'u.txt']);
  git(fx.repo, ['commit', '-qm', 'hand restore of the parked content']);

  const unrestored = await legacyPark('2026-09-23T21:00:00.000Z', () => {
    writeFileSync(join(fx.repo, 'd.txt'), 'never came back\n');
  });

  const partial = await legacyPark('2026-09-23T22:00:00.000Z', () => {
    writeFileSync(join(fx.repo, 'shared.txt'), 'partial one\n');
    writeFileSync(join(fx.repo, 'p2.txt'), 'partial two\n');
  });
  writeFileSync(join(fx.repo, 'p2.txt'), 'partial two\n'); // only one of two put back

  const bookmarkRef = 'refs/salvage/needs-you-lanternwake-bookmark';
  git(fx.repo, ['update-ref', bookmarkRef, 'HEAD~1']);
  git(fx.repo, ['update-ref', 'refs/salvage/slot-3-2026-09-20', 'HEAD~1']);

  sink.raised.length = 0; // count only what the backfill raises
  const summary = await reconcileParkedWork({ runGit, projectSlug: 'lanternwake', projectRoot: fx.repo, now: new Date('2026-09-24T12:00:00.000Z') });
  const byRef = Object.fromEntries(summary.results.map(item => [item.ref, item]));
  assert.equal(byRef[restoredRef].classification, 'restored', 'hand-restored content with managed files left out is resolved');
  assert.equal(byRef[restoredRef].alarmed, false);
  const lanternwake = readParkRecord(fx.repo, restoredRef);
  assert.equal(lanternwake.state, 'restored');
  assert.deepEqual(lanternwake.paths.filter(entry => entry.managed).map(entry => entry.path).sort(),
    ['.codex/orbit-mcp-managed.json', '.orbit/managed-mcp-project.json']);
  assert.equal(byRef[partial.ref].classification, 'partial');
  assert.equal(byRef[partial.ref].pending, 1);
  assert.equal(byRef[unrestored.ref].classification, 'unrestored');
  assert.equal(byRef[bookmarkRef].classification, 'bookmark');
  assert.equal(readParkRecord(fx.repo, bookmarkRef), null, 'a bookmark gets no park record');
  assert.equal(byRef['refs/salvage/slot-3-2026-09-20'], undefined, 'non-park salvage refs are not parked work');

  const alarmedRefs = sink.raised.map(alarm => alarm.metadata.ref).sort();
  assert.deepEqual(alarmedRefs, [partial.ref, unrestored.ref].sort());
  assert.ok(sink.cleared.some(identity => identity.instanceKey.endsWith(restoredRef)));
  for (const ref of [restoredRef, partial.ref, unrestored.ref, bookmarkRef]) {
    assert.ok(git(fx.repo, ['rev-parse', '--verify', ref]).stdout.trim(), `${ref} is never deleted or moved by backfill`);
  }
});

test('the parked-work alarm persists after the dirty-checkout alarm clears and offers Restore and Discard', async (t) => {
  const fx = fixture(t, 'persist');
  const db = new DatabaseSync(':memory:');
  ensureStallIncidentSchema(db);
  t.after(release);
  function release() { setParkedWorkAlarmSink(null); }
  setParkedWorkAlarmSink({
    raise: alarm => recordImmediateAutonomyAlarm(db, alarm),
    clear: identity => clearImmediateAutonomyAlarm(db, identity),
  });
  const dirty = AUTONOMY_STALL_CONDITIONS.find(condition => condition.id === 'canonical-worktree-dirty');
  const detector = createAutonomyStallDetector({
    db, projects: { lanternwake: fx.project }, thresholds: { [dirty.thresholdKey]: 0 }, conditions: [dirty],
    inspectProjects: projects => inspectCanonicalProjectStates(projects, {
      runGit: async (_command, args, options) => {
        const result = await runGit(options.cwd, args);
        return { ...result, ok: result.status === 0 };
      },
    }),
    now: () => Date.parse('2026-09-23T20:00:00.000Z'),
  });
  dirtyCheckout(fx.repo);
  assert.equal((await detector.cycle()).alarms.length, 1, 'the dirty checkout alarms first');
  await parkCanonicalOverlay({ projectSlug: 'lanternwake', project: fx.project, runGit, now: NOW });
  const cycle = await detector.cycle();
  assert.equal(cycle.clears.length, 1, 'the dirty-checkout alarm clears once the checkout is clean');
  const open = db.prepare('SELECT * FROM autonomy_stall_incidents WHERE cleared_at IS NULL').all();
  assert.deepEqual(open.map(row => row.condition_id), [PARKED_WORK_CONDITION], 'only parked work waiting remains');
  await detector.cycle();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM autonomy_stall_incidents WHERE cleared_at IS NULL AND condition_id = ?').get(PARKED_WORK_CONDITION).n, 1, 'later detector cycles never clear it');

  const inventory = buildNeedsYouInventory({ incidents: db.prepare('SELECT * FROM autonomy_stall_incidents').all() });
  const item = inventory.needsYou.find(entry => entry.conditionId === PARKED_WORK_CONDITION);
  assert.ok(item, 'parked work waiting is admitted to Needs You');
  assert.deepEqual(item.actions.map(action => action.type), ['restore-parked-work', 'discard-parked-work', 'ask-apollo']);
  assert.match(item.reason, /These files were removed from your working folder/);

  const server = readFileSync(resolve('src/server.js'), 'utf8');
  assert.match(server, /if \(incident\.condition_id === PARKED_WORK_CONDITION\) return res\.status\(409\)\.json\(\{ error: _parkedWorkUndismissable \}\);/, 'dismiss refuses parked work');
});

test('Orbit-regenerated files are never parked by the park-overlay action', async (t) => {
  const fx = fixture(t, 'managed');
  captureSink(t);
  mkdirSync(join(fx.repo, '.codex'), { recursive: true });
  writeFileSync(join(fx.repo, '.codex', 'orbit-mcp-managed.json'), '{"managed":true}\n');
  writeFileSync(join(fx.repo, 'a.txt'), 'alpha parked edit\n');
  const parked = await parkCanonicalOverlay({ projectSlug: 'fixture', project: fx.project, runGit, now: NOW });
  assert.deepEqual(parked.paths, ['a.txt']);
  assert.equal(existsSync(join(fx.repo, '.codex', 'orbit-mcp-managed.json')), true);
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  assert.match(dashboard, /These files leave your working folder until you restore them\./, 'the park confirmation says the files leave the working folder');
  assert.match(dashboard, /use its Restore action/);
});
