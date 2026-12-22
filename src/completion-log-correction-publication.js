import { isAbsolute, resolve } from 'node:path';

// Terminal-verdict correction is normally a fire-and-forget follow-up to a
// queue write. It must therefore never guess a repository from the process
// working directory: a wrong guess can publish an unrelated completion log.
export const COMPLETION_LOG_CORRECTION_FIXTURE_ROOT_ENV = 'ORBIT_TEST_COMPLETION_LOG_CORRECTION_ROOT';

function samePath(left, right) {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

export function authorizeCompletionLogCorrectionPublication({
  projectRoot,
  env = process.env,
} = {}) {
  const root = String(projectRoot || '').trim();
  if (!root) return { ok: false, reason: 'explicit_repository_root_required' };
  if (!isAbsolute(root)) return { ok: false, reason: 'explicit_repository_root_must_be_absolute' };

  // NODE_TEST_CONTEXT is set by node:test in every test worker. A test that
  // needs this writer must name the disposable repository it created; merely
  // inheriting the operator configuration is never authority to publish there.
  if (env.NODE_TEST_CONTEXT) {
    const fixtureRoot = String(env[COMPLETION_LOG_CORRECTION_FIXTURE_ROOT_ENV] || '').trim();
    if (!fixtureRoot) return { ok: false, reason: 'test_fixture_root_required' };
    if (!isAbsolute(fixtureRoot) || !samePath(resolve(fixtureRoot), resolve(root))) {
      return { ok: false, reason: 'test_fixture_root_mismatch' };
    }
  }

  return { ok: true, projectRoot: resolve(root) };
}
