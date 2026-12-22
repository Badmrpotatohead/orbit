import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { git, gitAsyncWithInput } from './helpers/git.mjs';

async function runGitForPublication(cwd, args, options = {}) {
  try {
    const { stdout, stderr } = await gitAsyncWithInput(cwd, args, {
      input: options.input || '',
      extraEnv: options.env || {},
    });
    return { status: 0, stdout, stderr };
  } catch (error) {
    return {
      status: Number.isInteger(error?.code) ? error.code : 1,
      stdout: String(error?.stdout || ''),
      stderr: String(error?.stderr || error?.message || ''),
    };
  }
}

test('real orbit_register_completion publishes standalone projection without dirtying canonical', async t => {
  const scratch = join(resolve('.'), '.orbit', 'tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'registration-8013-'));
  process.env.ORBIT_CONFIG_DIR = root;
  process.env.ORBIT_COMPLETION_REGISTRATION_ENABLED = '1';
  const repo = join(root, 'project');
  mkdirSync(repo);
  git(repo, ['init']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  writeFileSync(join(repo, 'seed.txt'), 'seed');
  git(repo, ['add', '.']);
  git(repo, ['-c', 'core.hooksPath=', 'commit', '-m', 'seed']);
  const remote = join(root, 'remote.git');
  git(root, ['init', '--bare', remote]);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['branch', '-M', 'master']);
  git(repo, ['push', '-u', 'origin', 'master']);
  const head = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', '-b', 'unpublished']);
  writeFileSync(join(repo, 'repair.txt'), 'incomplete implementation');
  git(repo, ['add', 'repair.txt']);
  git(repo, ['-c', 'core.hooksPath=', 'commit', '-m', '[Fixture] Prompt #351 — incomplete work']);
  const commit = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', 'master']);
  const config = { projectsRoot: root, projects: { fixture: { path: repo, completion_log: 'COMPLETION_LOG.md', gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } } } };
  writeFileSync(join(root, 'config.json'), JSON.stringify(config));
  const queue = await import('../src/queue.js');
  await queue.initQueue();
  const { createToolExecutor } = await import('../src/tools.js');
  const { createCompletionProjectionDeltaRuntime } = await import('../src/completion-projection-delta-runtime.js');
  const cache = join(root, 'fixture.json');
  const runtime = createCompletionProjectionDeltaRuntime({
    dbPath: join(root, 'queue.db'), getDb: queue.getDb,
    getProject: slug => config.projects[slug], cachePathForProject: slug => join(root, `${slug}.json`),
    log: () => {}, runGit: runGitForPublication,
  });
  const otherRepo = join(root, 'other');
  mkdirSync(otherRepo);
  git(otherRepo, ['init']);
  git(otherRepo, ['config', 'user.name', 'Orbit Test']);
  git(otherRepo, ['config', 'user.email', 'orbit-test@example.invalid']);
  writeFileSync(join(otherRepo, 'seed.txt'), 'other');
  git(otherRepo, ['add', '.']);
  git(otherRepo, ['-c', 'core.hooksPath=', 'commit', '-m', 'other seed']);
  const otherRemote = join(root, 'other-remote.git');
  git(root, ['init', '--bare', otherRemote]);
  git(otherRepo, ['remote', 'add', 'origin', otherRemote]);
  git(otherRepo, ['branch', '-M', 'master']);
  git(otherRepo, ['push', '-u', 'origin', 'master']);
  config.projects.other = {
    path: otherRepo,
    completion_log: 'COMPLETION_LOG.md',
    gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
  };
  const descriptors = [];
  let rejectScheduling = false;
  const unsubscribe = queue.addProjectionInvalidationListener(descriptor => {
    descriptors.push(descriptor);
    if (rejectScheduling) throw new Error('scheduler unavailable fixture');
    return runtime.invalidate(descriptor);
  });
  const execute = createToolExecutor(config, {
    getProjectionViewEntries: async slug => JSON.parse(readFileSync(join(root, `${slug}.json`), 'utf8')).entries,
  });
  const submit = args => execute('orbit_register_completion', { project: 'fixture', ...args });
  const report = { prompt_label: '351', status: 'partial', commit_hash: commit,
    summary: 'Original incomplete work', notes: 'Original detailed notes' };
  const db = queue.getDb();
  const snapshot = () => JSON.parse(readFileSync(cache, 'utf8'));
  const main = join(repo, 'COMPLETION_LOG.md');
  const archive = join(repo, 'COMPLETION_LOG.archive.md');
  let registrationHead = null;
  const canonicalStatus = () => git(repo, ['status', '--porcelain', '--', 'COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md']);
  async function visible(label, status, note) {
    const list = await execute('orbit_get_completions', { project: 'fixture', number: label });
    assert.equal(list.entries.length, 1);
    assert.match(list.entries[0].status.toLowerCase(), new RegExp(status));
    const feed = await execute('orbit_get_completions', { project: 'fixture', count: 50 });
    assert.equal(feed.entries.filter(entry => entry.number === label).length, 1);
    const full = await execute('orbit_get_completion_full', { project: 'fixture', number: label });
    assert.equal(full.entry.notes, note);
    assert.equal(snapshot().entries.filter(entry => entry.number === label).length, 1);
    assert.equal(readFileSync(main, 'utf8').split('\n').filter(line => line.startsWith(`| #${label} |`)).length, 1);
    assert.match(readFileSync(archive, 'utf8'), new RegExp(note));
    assert.equal(canonicalStatus(), '', 'canonical completion-log family stays clean after registration publication');
    assert.equal(git(repo, ['rev-parse', 'HEAD']), git(remote, ['rev-parse', 'master']), 'registration publication fast-forwards canonical');
    assert.equal(snapshot().head, git(repo, ['rev-parse', 'HEAD']), 'registration snapshot records the publication commit');
  }
  try {
    await t.test('standalone Partial with unpublished commit; cancelled original attempt then absent', async () => {
      const cancelled = db.prepare("INSERT INTO prompts(project,prompt_number,status,content,cancelled_by_user) VALUES ('fixture','351','cancelled','cancelled original attempt',1)").run().lastInsertRowid;
      const original = db.prepare('SELECT * FROM prompts WHERE id=?').get(cancelled);
      assert.equal(original.status, 'cancelled');
      db.prepare('DELETE FROM prompts WHERE id=?').run(cancelled);
      const result = await submit(report);
      assert.equal(result.action, 'inserted');
      assert.equal(result.registration.queue_row_id, null);
      assert.equal(result.registration.resolved_state, 'COMMITTED_NOT_PUSHED');
      assert.equal(result.reportSaved, true);
      assert.equal(result.projection.state, 'pending');
      assert.equal(result.projection.logsCurrent, false);
      assert.equal(result.projection.scheduled, true);
      assert.equal(descriptors.length, 1, 'registration must signal the existing projection scheduler');
      await runtime.whenIdle();
      await visible('351', 'partial', report.notes);
      assert.equal(snapshot().entries.find(entry => entry.number === '351').commit, commit);
      registrationHead = git(repo, ['rev-parse', 'HEAD']);
      assert.notEqual(registrationHead, head);
      assert.match(git(repo, ['log', '-1', '--format=%s']), /completion-registration projection: 1 entry for fixture/);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM prompts WHERE project='fixture'").get().n, 0);
    });
    await t.test('registration update and identical retry are visible and duplicate-free without HEAD movement', async () => {
      report.summary = 'Updated incomplete work';
      report.notes = 'Updated detailed notes';
      assert.equal((await submit(report)).reason, 'report-updated');
      await runtime.whenIdle();
      await visible('351', 'partial', report.notes);
      const updatedHead = git(repo, ['rev-parse', 'HEAD']);
      assert.notEqual(updatedHead, registrationHead);
      const bytes = [readFileSync(main, 'utf8'), readFileSync(archive, 'utf8')];
      assert.equal((await submit(report)).action, 'noop');
      await runtime.whenIdle();
      await visible('351', 'partial', report.notes);
      assert.deepEqual([readFileSync(main, 'utf8'), readFileSync(archive, 'utf8')], bytes);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM completion_registrations WHERE project='fixture' AND prompt_label='351'").get().n, 1);
      assert.equal(git(repo, ['rev-parse', 'HEAD']), updatedHead);
    });
    await t.test('standalone failed and commitless terminal reports use the same feed and log writer', async () => {
      for (const [label, status] of [['352', 'failed'], ['354', 'completed']]) {
        await submit({ prompt_label: label, status, summary: `${status} without commit`, notes: `${status} detailed evidence` });
        await runtime.whenIdle();
        await visible(label, status === 'completed' ? 'completed' : status, `${status} detailed evidence`);
        assert.equal(snapshot().entries.find(entry => entry.number === label).commit, null);
        assert.notEqual(snapshot().entries.find(entry => entry.number === label).finalState, 'SHIPPED');
      }
    });
    await t.test('a linked cancelled queue row stays cancelled, and its later deletion cannot erase registration', async () => {
      const id = Number(db.prepare("INSERT INTO prompts(project,prompt_number,status,content,cancelled_by_user) VALUES ('fixture','355','cancelled','cancelled evidence',1)").run().lastInsertRowid);
      const args = { prompt_label: '355', queue_row_id: id, status: 'partial', summary: 'Outside result after cancellation', notes: 'Cancelled attempt remains independent' };
      await submit(args);
      await runtime.whenIdle();
      assert.equal(db.prepare('SELECT status FROM prompts WHERE id=?').get(id).status, 'cancelled');
      assert.equal(db.prepare('SELECT cancelled_by_user FROM prompts WHERE id=?').get(id).cancelled_by_user, 1);
      await visible('355', 'partial', args.notes);
      db.prepare('DELETE FROM prompts WHERE id=?').run(id);
      await submit(args);
      await runtime.whenIdle();
      await visible('355', 'partial', args.notes);
      assert.equal(db.prepare('SELECT id FROM prompts WHERE id=?').get(id), undefined);
    });
    await t.test('saved report distinguishes scheduling failure, and the identical retry recovers it', async () => {
      rejectScheduling = true;
      const args = { prompt_label: '356', status: 'failed', summary: 'Retained report', notes: 'Failure evidence retained for the next registration retry.' };
      const saved = await submit(args);
      assert.equal(saved.reportSaved, true);
      assert.equal(saved.projection.logsCurrent, false);
      assert.equal(saved.projection.scheduled, false);
      assert.match(saved.projection.error, /scheduler unavailable fixture/);
      assert.ok(db.prepare("SELECT 1 FROM completion_projection_pending WHERE project='fixture'").get());
      rejectScheduling = false;
      assert.equal((await submit(args)).action, 'noop');
      await runtime.whenIdle();
      await visible('356', 'failed', args.notes);
    });
    await t.test('projection write failure retains journal and actionable error, then recovers without restart', async () => {
      const previousArchive = readFileSync(archive, 'utf8');
      rmSync(archive);
      mkdirSync(archive);
      const args = { prompt_label: '357', status: 'partial', summary: 'Writer recovery', notes: 'Writer recovery detailed evidence' };
      const result = await submit(args);
      assert.equal(result.reportSaved, true);
      while (!runtime.diagnostics().telemetry.some(pass => pass.error)) await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(db.prepare("SELECT 1 FROM completion_projection_pending WHERE project='fixture'").get());
      const retry = await submit(args);
      assert.equal(retry.projection.logsCurrent, false);
      assert.ok(retry.projection.error, 'previous projection failure must reach the caller');
      rmSync(archive, { recursive: true });
      writeFileSync(archive, previousArchive);
      await runtime.whenIdle();
      await visible('357', 'partial', args.notes);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM completion_projection_pending WHERE project='fixture'").get().n, 0);
    });
    await t.test('project isolation and identity collision keep the original exact-number result', async () => {
      await execute('orbit_register_completion', { project: 'other', prompt_label: '351', status: 'failed', summary: 'Other project', notes: 'Other project notes' });
      await runtime.whenIdle();
      assert.equal(snapshot().entries.some(entry => entry.notes === 'Other project notes'), false);
      const other = await execute('orbit_get_completions', { project: 'other', number: '351' });
      assert.match(other.entries[0].status.toLowerCase(), /failed/);
      git(repo, ['checkout', '-b', 'collision']);
      writeFileSync(join(repo, 'collision.txt'), 'different task');
      git(repo, ['add', 'collision.txt']);
      git(repo, ['-c', 'core.hooksPath=', 'commit', '-m', '[Fixture] Prompt #351 — different work']);
      const collisionCommit = git(repo, ['rev-parse', 'HEAD']);
      git(repo, ['checkout', 'master']);
      const collision = await submit({ ...report, commit_hash: collisionCommit, summary: 'Different work', notes: 'Different identity notes' });
      assert.equal(collision.registration.prompt_label, '351a');
      await runtime.whenIdle();
      await visible('351', 'partial', report.notes);
      assert.equal(snapshot().entries.find(entry => entry.number === '351a').commit, collisionCommit);
    });
    await t.test('later publication preserves Partial and does not release a waiting dependency', async () => {
      const dependent = Number(db.prepare("INSERT INTO prompts(project,prompt_number,status,content,depends_on) VALUES ('fixture','353','waiting','depends on original Partial','351')").run().lastInsertRowid);
      git(repo, ['merge', '--no-ff', '--no-edit', 'unpublished']);
      git(repo, ['push', 'origin', 'master']);
      const published = await submit(report);
      assert.equal(published.registration.resolved_state, 'SHIPPED');
      assert.equal(published.registration.status, 'partial');
      await runtime.whenIdle();
      await visible('351', 'partial', report.notes);
      const entry = snapshot().entries.find(entry => entry.number === '351');
      assert.equal(entry.publicationState, 'SHIPPED');
      const { toViewEntry } = await import('../src/completion-projection.js');
      assert.equal(toViewEntry(entry).publicationState, 'SHIPPED');
      assert.match(toViewEntry(entry).status, /Partial/);
      assert.equal(entry.finalState, 'PARTIAL');
      assert.equal(db.prepare('SELECT status FROM prompts WHERE id=?').get(dependent).status, 'waiting');
      const rejected = await submit({ ...report, status: 'shipped' });
      assert.match(rejected.message, /explicit supersession/);
    });
    await t.test('explicit supersession cannot be undone by retry or previous log spine', async () => {
      const prior = db.prepare("SELECT id FROM completion_registrations WHERE project='fixture' AND prompt_label='356'").get();
      const next = db.prepare("SELECT id FROM completion_registrations WHERE project='fixture' AND prompt_label='357'").get();
      db.prepare('UPDATE completion_registrations SET superseded_by=? WHERE id=?').run(next.id, prior.id);
      const retry = await submit({ prompt_label: '356', status: 'failed', summary: 'Retained report', notes: 'Failure evidence retained for the next registration retry.' });
      assert.equal(retry.projection.state, 'superseded');
      await submit(report);
      await runtime.whenIdle();
      assert.equal(snapshot().entries.some(entry => entry.number === '356'), false);
    });
    await t.test('standalone recovery publishes through the protected Git writer', () => {
      const recover = () => execFileSync(process.execPath, [
        'scripts/reproject-completion-registration.mjs', '--project', 'fixture', '--number', '351',
      ], { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORBIT_CONFIG_DIR: root } });
      const result = JSON.parse(recover().trim().split(/\r?\n/).at(-1));
      assert.equal(result.pendingDescriptors, 0);
      assert.equal(result.status, 'partial');
      assert.equal(result.publicationState, 'SHIPPED');
      assert.equal(result.commit, commit);
      assert.equal(canonicalStatus(), '');
      assert.equal(git(repo, ['rev-parse', 'HEAD']), git(repo, ['rev-parse', 'origin/master']));

      // Simulate missing generated logs on the remote while a developer is editing elsewhere.
      git(repo, ['rm', 'COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md']);
      git(repo, ['commit', '-m', 'fixture with missing logs']);
      git(repo, ['push', 'origin', 'master']);
      git(repo, ['checkout', '-b', 'developer']);
      const before = git(repo, ['rev-parse', 'HEAD']);
      writeFileSync(join(repo, 'seed.txt'), 'local edit');
      for (const pass of ['publish', 'retry']) {
        const recovered = JSON.parse(recover().trim().split(/\r?\n/).at(-1));
        assert.equal(recovered.pendingDescriptors, 0, pass);
        assert.equal(recovered.status, 'partial');
        assert.equal(git(repo, ['branch', '--show-current']), 'developer');
        assert.equal(git(repo, ['rev-parse', 'HEAD']), before);
        assert.equal(readFileSync(join(repo, 'seed.txt'), 'utf8'), 'local edit');
        assert.match(git(repo, ['show', 'origin/master:COMPLETION_LOG.md']), /351/);
        assert.equal(canonicalStatus(), '');
      }
    });
  } finally {
    unsubscribe();
    await runtime.close();
  }
});
