import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('PWA deployment provenance is sourced from the deployed revision, never completion-log order', () => {
  const config = read('orbit-mobile/vite.config.ts');
  const identity = read('orbit-mobile/src/services/pwaBuild.ts');

  assert.doesNotMatch(config, /COMPLETION_LOG/);
  assert.match(config, /ORBIT_MOBILE_BUILD_REVISION/);
  assert.match(config, /VERCEL_GIT_COMMIT_SHA/);
  assert.match(config, /git', \['rev-parse', 'HEAD'\]/);
  assert.match(config, /revision: buildRevision/);
  assert.match(identity, /revision: __BUILD_REVISION__/);
});

test('a saved valid PWA token repairs a missing authentication cookie from the sign-in document', () => {
  const server = read('src/server.js');
  const loginPage = server.slice(server.indexOf('const _ORBIT_LOGIN_PAGE_HTML'), server.indexOf('async function _requireDashboardAuth'));

  assert.match(loginPage, /const savedToken = localStorage\.getItem\('orbit-token'\)/);
  assert.match(loginPage, /if \(savedToken\) login\(savedToken\)/);
  assert.match(loginPage, /document\.cookie = 'orbit-token='/);
  assert.match(loginPage, /Authorization: 'Bearer ' \+ tok/);
});

test('the mobile recovery surface retains update, navigation, ordering, and individual Apollo-review decisions', () => {
  const settings = read('orbit-mobile/src/components/Settings.tsx');
  const pipeline = read('orbit-mobile/src/components/Pipeline.tsx');
  const update = read('orbit-mobile/src/services/pwaUpdate.js');
  const worker = read('orbit-mobile/public/sw.js');

  assert.match(settings, /Check for updates/);
  assert.match(settings, /Force update and reset app cache/);
  assert.match(settings, /Web version/);
  assert.match(pipeline, /aria-label="Refresh Pipeline"/);
  assert.match(pipeline, /sortPipelineEntries\(data\)/);
  assert.match(pipeline, /Review Apollo feedback/);
  assert.match(pipeline, /data-apollo-finding=/);
  assert.match(pipeline, /Save Review Decisions/);
  assert.match(update, /currentRegistration\?\.waiting/);
  assert.match(worker, /ORBIT_MOBILE_SKIP_WAITING/);
});
