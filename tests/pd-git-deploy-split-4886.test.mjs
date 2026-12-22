import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dashboardHtml = readFileSync('src/dashboard.html', 'utf8');

function extractFunction(src, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(src);
  if (!match) throw new Error(`Function ${name} not found`);
  const openIdx = src.indexOf('{', match.index);
  let depth = 1;
  let i = openIdx + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i++];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
  }
  return src.slice(match.index, i);
}

function makeNormalizeGitDeployTabOrder() {
  const source = extractFunction(dashboardHtml, '_pdNormalizeGitDeployTabOrder');
  return new Function(`${source}; return _pdNormalizeGitDeployTabOrder;`)();
}

test('project-detail git/deploy order migration handles legacy and messy saved orders idempotently', () => {
  const normalize = makeNormalizeGitDeployTabOrder();

  assert.deepEqual(
    normalize(['status_1', 'git_deploy_1', 'dispatch_1']),
    ['status_1', 'git_1', 'deploy_1', 'dispatch_1'],
    'legacy merged tab should split in place',
  );

  assert.deepEqual(
    normalize(['status_1', 'git_1', 'queue_1', 'deploy_1', 'dispatch_1']),
    ['status_1', 'git_1', 'queue_1', 'deploy_1', 'dispatch_1'],
    'already-split Git and Deploy tabs should be left unchanged',
  );

  assert.deepEqual(
    normalize(['status_1', 'deploy_1', 'files_1', 'git_deploy_1', 'dispatch_1']),
    ['status_1', 'git_1', 'deploy_1', 'files_1', 'dispatch_1'],
    'legacy plus one split tab should collapse to one Git then one Deploy at the first related position',
  );

  assert.deepEqual(
    normalize(['status_1', 'git_deploy_1', 'git_1', 'dispatch_1']),
    ['status_1', 'git_1', 'deploy_1', 'dispatch_1'],
    'legacy plus the other split tab should also collapse to one Git then one Deploy',
  );

  assert.deepEqual(
    normalize(['status_1', 'files_1', 'custom_7']),
    ['status_1', 'files_1', 'custom_7'],
    'unrelated saved order entries should be preserved untouched',
  );

  const once = normalize(['status_1', 'git_deploy_1', 'dispatch_1']);
  assert.deepEqual(normalize(once), once, 'migration should be idempotent');
});

test('project-detail defaults and dispatch anchor use separate Git and Deploy tabs', () => {
  assert.match(dashboardHtml, /type:\s*'git'[\s\S]*label:\s*'Git'[\s\S]*tooltip:\s*'Commits and branches'/);
  assert.match(dashboardHtml, /type:\s*'deploy'[\s\S]*label:\s*'Deploy'[\s\S]*icon:\s*'rocket_launch'[\s\S]*tooltip:\s*'View and manage hosted versions'/);
  const defaultInstanceLines = dashboardHtml.split(/\r?\n/).filter(line => /^var PD_DEFAULT_INSTANCE_IDS\b/.test(line));
  assert.ok(defaultInstanceLines.length >= 2, 'both dashboard tab default copies should exist');
  for (const line of defaultInstanceLines) {
    assert.match(line, /'git_1'/);
    assert.match(line, /'deploy_1'/);
    assert.doesNotMatch(line, /'git_deploy_1'/);
  }
  assert.doesNotMatch(dashboardHtml, /_pdInsertTabAfterType\([^\n]*'git_deploy'/);
});

test('Deploy content is standalone and does not depend on Git sub-tab state', () => {
  const deployLoader = dashboardHtml.slice(
    dashboardHtml.indexOf('async function loadPdDeployContent'),
    dashboardHtml.indexOf('async function _deployLoadVercelEnvs'),
  );
  assert.doesNotMatch(deployLoader, /_gitDeploySubTab|_pdGitRenderTabs|_pdGitSubTabSwitch|pd-git-content/);
});
