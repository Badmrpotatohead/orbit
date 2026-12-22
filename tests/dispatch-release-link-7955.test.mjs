import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function extractFunction(name) {
  const start = dashboard.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} should exist`);
  const bodyStart = dashboard.indexOf('{', start);
  let depth = 0;
  for (let index = bodyStart; index < dashboard.length; index += 1) {
    if (dashboard[index] === '{') depth += 1;
    if (dashboard[index] === '}') {
      depth -= 1;
      if (depth === 0) return dashboard.slice(start, index + 1);
    }
  }
  throw new Error(`Could not extract ${name}`);
}

function loadReleaseUrlHelper() {
  const context = {};
  vm.runInNewContext(extractFunction('_pbGitHubReleasesUrl'), context);
  return context;
}

function loadHistoryRowRenderer() {
  const esc = value => String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  const escJsAttr = value => esc(String(value == null ? '' : value).replace(/\\/g, '\\\\').replace(/'/g, "\\'"));
  const context = {
    esc,
    escJsAttr,
    _pbVerifyKind: build => String(build?.verify_result || '').toLowerCase() === 'failed' ? 'failed' : 'passed',
    _pbCanPublishFromHistory: () => false,
    _pbPublishState: build => String(build?.publish_state || 'none').toLowerCase(),
    _pbIsRemoteBuild: build => build?.source === 'remote',
    _pbBuildKey: build => `${build?.sourceNodeId || 'local'}:${build?.id || ''}`,
    _pbBuildVersion: build => `v${build?.version || '1.0.0'}`,
    _pbBtn: (label, icon, onclick, color, disabled) => `<button ${disabled ? 'disabled ' : ''}data-label="${label}" onclick="${onclick}">${label}</button>`,
    _pbRemotePublishTitle: () => 'Remote publishing is unavailable.',
    _pbTargetLabel: () => 'Target',
    _pbPlatformIcon: () => 'platform',
    _pbBuildSourceLabel: build => build?.sourceNodeId || 'local',
    _pbNodeBadge: () => '',
    _pbPublishBadge: () => '',
    _pbReleaseGroupPresentation: () => null,
    _pbDisplayedBuildStatus: build => build?.status || '',
    _pbArtifactsText: () => '',
    _pbRelativeTime: () => '',
    _pbSigningSummaryLine: () => '',
    _pbVerifyChip: () => '',
    _pbVersionRecordWarning: () => '',
    _pbBlockedChip: kind => `<span>${kind === 'failed' ? 'verify failed' : kind}</span>`,
    _mbFormatDuration: () => '',
    _pbIcon: () => '',
    orbitThemeColor: () => '',
  };
  context.globalThis = context;
  vm.runInNewContext(extractFunction('_pbRenderHistoryRow'), context);
  return context;
}

test('GitHub release destination is derived only from a valid provider and owner/repo', () => {
  const context = loadReleaseUrlHelper();
  assert.equal(
    context._pbGitHubReleasesUrl({ publish: { provider: 'GitHub', repo: 'Badmrpotatohead/orbit-releases' } }),
    'https://github.com/Badmrpotatohead/orbit-releases/releases',
  );
  assert.equal(context._pbGitHubReleasesUrl({ publish: { provider: 'gitlab', repo: 'owner/repo' } }), '');
  assert.equal(context._pbGitHubReleasesUrl({ publish: { provider: 'github', repo: 'owner' } }), '');
  assert.equal(context._pbGitHubReleasesUrl({ publish: { provider: 'github', repo: 'owner/repo/releases' } }), '');
  assert.equal(context._pbGitHubReleasesUrl({}), '');
});

test('Dispatch header keeps Open releases available without build history or after a failed build', () => {
  const renderer = readFileSync(new URL('../src/modules/dispatch-release-card.js', import.meta.url), 'utf8');
  assert.match(renderer, /_pbGitHubReleasesUrl\(config\)/);
  assert.match(renderer, /_pbBtn\('Open releases', 'open_in_new'/);
  assert.match(renderer, /const advanced =/);

});

test('Remote draft and published history rows expose navigation only, never remote publishing', () => {
  const context = loadHistoryRowRenderer();
  for (const publishState of ['draft', 'published']) {
    const html = context._pbRenderHistoryRow('panel', 'orbit', {
      id: `${publishState}-1`,
      source: 'remote',
      sourceNodeId: 'mac-1',
      platform: 'mac',
      target: 'mac',
      status: 'completed',
      publish_state: publishState,
      publish_url: `https://github.com/owner/repo/releases/tag/v1-${publishState}`,
    }, '#123456', false);
    assert.match(html, /data-label="Release"/);
    assert.ok(html.includes(`_pbOpenExternal('https://github.com/owner/repo/releases/tag/v1-${publishState}'`));
    assert.doesNotMatch(html, /data-label="Publish"/);
    assert.doesNotMatch(html, /Go Live/);
  }
});

test('Failed local history remains blocked and does not gain a release destination', () => {
  const context = loadHistoryRowRenderer();
  const html = context._pbRenderHistoryRow('panel', 'orbit', {
    id: 'failed-1',
    source: 'local',
    sourceNodeId: 'local',
    platform: 'win',
    target: 'win',
    status: 'failed',
    verify_result: 'failed',
    publish_state: 'none',
  }, '#123456', false);
  assert.match(html, /verify failed/);
  assert.doesNotMatch(html, /_pbOpenExternal/);
  assert.doesNotMatch(html, /data-label="Publish"/);
});
