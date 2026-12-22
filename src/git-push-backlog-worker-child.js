import { spawnSync } from './instrumented-child-process.js';
import {
  PUBLISH_STATES,
  describeRemoteHealthFailure,
  inspectCommitPublishStateSync,
} from './git-publish-state.js';

const OUTPUT_LIMIT_CHARS = 2000;

function _clip(value, maxChars = OUTPUT_LIMIT_CHARS) {
  const text = String(value || '');
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 3)}...`;
}

function _runGit(projectRoot, args, timeout) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' };
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR)$/i.test(key)) {
      delete env[key];
    }
  }
  return spawnSync('git', args, {
    cwd: projectRoot,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    env,
    maxBuffer: 64 * 1024,
  });
}

function _gitFailure(result) {
  return _clip(result?.stderr || result?.error?.message || result?.stdout || 'git command failed');
}

function _result(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function _fail(reason, detail = {}) {
  _result({ ok: false, reason, ...detail });
}

function _scanProject(input) {
  const slug = typeof input?.slug === 'string' ? input.slug : '';
  const projectRoot = typeof input?.projectRoot === 'string' ? input.projectRoot : '';
  if (!slug || !projectRoot) {
    _fail('invalid_input');
    return;
  }

  const isRepo = _runGit(projectRoot, ['rev-parse', '--git-dir'], 10_000);
  if (isRepo.status !== 0) {
    const timedOut = isRepo.error?.code === 'ETIMEDOUT';
    if (isRepo.status === 128 && /not a git repository/i.test(String(isRepo.stderr || ''))) {
      _result({ ok: true, skipped: true, reason: 'not_git_repo' });
    } else {
      _fail(timedOut ? 'repo_check_timeout' : 'repo_check_failed', {
        error: _gitFailure(isRepo),
        exitCode: isRepo.status,
      });
    }
    return;
  }

  const head = _runGit(projectRoot, ['rev-parse', 'HEAD'], 10_000);
  if (head.status !== 0) return _fail('head_check_failed', { stderr: _gitFailure(head) });
  const inspected = inspectCommitPublishStateSync({
    cwd: projectRoot,
    commit: String(head.stdout || '').trim(),
    project: input.projectConfig || {},
    forceRefresh: true,
  });
  if (inspected.state === PUBLISH_STATES.REMOTE_STATUS_UNKNOWN) {
    _result({
      ok: true,
      remoteUnavailable: {
        checkedAt: inspected.upstream?.fetchedAt || null,
        lastSuccessfulCheckAt: inspected.upstream?.lastSuccessfulCheckAt || null,
        reason: describeRemoteHealthFailure(inspected.upstream),
        fetchStatus: inspected.upstream?.fetchStatus || null,
      },
    });
    return;
  }
  if (inspected.state === PUBLISH_STATES.COMMITTED_NO_UPSTREAM) {
    _result({ ok: true, skipped: true, reason: inspected.upstream?.detached ? 'no_branch' : 'no_upstream' });
    return;
  }
  const branch = inspected.upstream?.branch || '';
  const upstream = inspected.upstream?.ref || '';
  const aheadCount = Number(inspected.upstream?.ahead) || 0;
  if (aheadCount === 0) {
    _result({ ok: true, skipped: true, reason: 'not_ahead', branch, upstream, aheadCount: 0 });
    return;
  }

  _result({
    ok: true,
    backlog: {
      slug,
      aheadCount,
      path: projectRoot,
      branch,
      upstream,
    },
  });
}

try {
  const input = JSON.parse(process.argv[2] || '{}');
  _scanProject(input);
} catch (err) {
  _fail('worker_exception', { error: _clip(err?.message || err) });
}
