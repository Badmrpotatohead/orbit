import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function functionBody(source, name, nextName) {
  const start = source.indexOf(`function ${name}`);
  assert.notEqual(start, -1, `${name} must exist`);
  const end = source.indexOf(`function ${nextName}`, start + 1);
  assert.notEqual(end, -1, `${nextName} must follow ${name}`);
  return source.slice(start, end);
}

test('#6260 recurring deployment-health polling never fans out into per-project Git', () => {
  const globalPoll = functionBody(dashboard, 'refreshAllDeploymentHealth', '_startDeploymentHealthPolling');
  assert.doesNotMatch(globalPoll, /_deployRefreshVercelGitState/);
  assert.match(globalPoll, /_applyDeployHealth/);
});

test('#6260 deploy Git inspection remains demand-driven and completion-driven', () => {
  const deployLoad = functionBody(dashboard, '_deployLoadVercelLatest', '_deployLoadHealth');
  assert.match(deployLoad, /_deployRefreshVercelGitState/);
  assert.match(dashboard, /completedDeployState\?\.vercelLocalHead[\s\S]{0,200}_deployRefreshVercelGitState\(completedSlug\)/);
});

test('#6260 Git head probes carry an attributable arbiter label', () => {
  const gitApi = functionBody(server, '_gitApiExec', '_gitApiErrorMessage');
  assert.match(gitApi, /label:\s*options\.label\s*\|\|\s*`git-api:/);
});
