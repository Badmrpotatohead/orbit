import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from './helpers/sqlite.mjs';

mkdirSync(resolve('.orbit/tmp'), { recursive: true });
const scratch = mkdtempSync(resolve('.orbit/tmp/path-publication-'));
process.env.ORBIT_CONFIG_DIR = join(scratch, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({ projectsRoot: scratch, projects: {}, settings: {} }));
const { mountSettingsRoutes } = await import('../src/routes/settings.js');
const { configurePublicationWriterGateRuntime, resetPublicationWriterGateRuntimeForTests,
  authorizePublicationMutation, completePublicationMutation, waitForPublicationWriterGateHydration,
  publicationWriterGateRuntime, LANE_MODES, WRITER_GATE_RESULTS } = await import('../src/publication-writer-gate.js');

test.after(() => rmSync(scratch, { recursive: true, force: true }));

for (const kind of ['field', 'reload', 'init-path']) {
  test(`${kind} awaits publication registration when the repository path changes`, async () => {
    const db = new DatabaseSync(':memory:');
    const before = join(scratch, kind, 'before');
    const after = join(scratch, kind, 'after');
    mkdirSync(after, { recursive: true });
    const live = { projects: { book: { path: before, display_name: 'Book' } }, settings: {} };
    let disk = structuredClone(live);
    const identity = root => ({ ok: true, status: 'resolved', bare: false,
      repositoryIdentity: `git-common-dir:${createHash('sha256').update(root).digest('hex')}`,
      comparisonKey: join(root, '.git'), gitCommonDir: join(root, '.git'), repositoryRoot: root, repositoryPath: root });
    configurePublicationWriterGateRuntime({ db, projects: live.projects,
      identityResolver: async ({ repositoryPath }) => identity(repositoryPath) });
    await waitForPublicationWriterGateHydration();
    const paths = new Map();
    const app = Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map(method =>
      [method, (path, ...handlers) => paths.set(`${method} ${path}`, handlers.at(-1))]));
    mountSettingsRoutes({ app, config: live, requireLocalhost() {}, broadcastDeployEvent() {},
      __dirname: resolve('src'), _loadConfigOverride: () => disk,
      _saveConfigOverride: async value => { disk = structuredClone(value); } });
    let response;
    const res = { code: 200, status(code) { this.code = code; return this; }, json(value) { response = value; return this; } };
    try {
      if (kind === 'reload') {
        disk.projects.book.path = after;
        await paths.get('post /config/reload')({}, res);
      } else if (kind === 'field') {
        await paths.get('put /config/project-field/:project')({ params: { project: 'book' }, body: { field: 'path', value: after } }, res);
      } else {
        await paths.get('post /config/project/:slug/init-path')({ params: { slug: 'book' }, body: { path: after } }, res);
      }
      assert.equal(res.code, 200, JSON.stringify(response));
      assert.equal(response.ok, true);
      assert.equal(live.projects.book.path, after);
      const gate = authorizePublicationMutation({ repositoryPath: after, writerSite: 'finalization-publish:executePublication' });
      assert.equal(gate.result, WRITER_GATE_RESULTS.LEGACY_PERMIT);
      completePublicationMutation(gate);
      const runtime = publicationWriterGateRuntime();
      const lane = runtime.store.latestLane(identity(after).repositoryIdentity);
      runtime.store.transitionLaneMode({ repositoryIdentity: lane.repositoryIdentity, gitCommonDir: lane.gitCommonDir,
        expectedGeneration: lane.generation, nextMode: LANE_MODES.PAUSED, createdBy: 'test' });
      await paths.get('put /config/project-field/:project')({ params: { project: 'book' }, body: { field: 'path', value: after } }, res);
      assert.equal(authorizePublicationMutation({ repositoryPath: after, writerSite: 'finalization-publish:executePublication' }).result,
        WRITER_GATE_RESULTS.PAUSED, 'path refresh preserves an existing paused lane');
    } finally { resetPublicationWriterGateRuntimeForTests(); db.close(); }
  });
}
