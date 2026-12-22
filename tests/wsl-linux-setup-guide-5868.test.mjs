import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import {
  parseWindowsWslList,
  readWindowsWslReadiness,
  readWindowsWslReadinessAsync,
} from '../src/windows-wsl-readiness.js';
import { buildLinuxAgentCliStates } from '../src/linux-agent-capability.js';

const guideSource = readFileSync(new URL('../src/modules/linux-project-setup-guide.js', import.meta.url), 'utf8');
const mainSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const preloadSource = readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8');
const routingSource = readFileSync(new URL('../src/modules/project-routing-ui.js', import.meta.url), 'utf8');
const checklistSource = readFileSync(new URL('../src/modules/setup-checklist-ui.js', import.meta.url), 'utf8');
const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const PROJECT = 'project_44444444-4444-4444-8444-444444444444';
const WINDOWS = '11111111-1111-4111-8111-111111111111';
const LINUX = '22222222-2222-4222-8222-222222222222';

function response(body, ok = true) {
  return { ok, status: ok ? 200 : 409, json: async () => JSON.parse(JSON.stringify(body)) };
}

function linuxNode(overrides = {}) {
  return {
    nodeId: LINUX,
    nodeLabel: 'Ubuntu workspace',
    platform: 'linux',
    environment: 'wsl2',
    distributionInstance: 'Ubuntu-24.04',
    distribution: 'ubuntu',
    distributionVersion: '24.04',
    ubuntuVersion: '24.04',
    architecture: 'x64',
    systemdAvailable: true,
    systemd: { supported: true, state: 'running' },
    online: true,
    setupState: 'ready',
    credentialState: 'ready',
    updateState: 'current',
    compatibilityState: 'compatible',
    capabilities: ['project-routing-v1', 'project-files-v1'],
    agentClis: [
      { id: 'claude', label: 'Claude Code', state: 'ready' },
      { id: 'codex', label: 'Codex', state: 'sign_in_required' },
      { id: 'antigravity', label: 'Antigravity', state: 'not_installed' },
    ],
    compatibilityResult: {
      compatible: true,
      code: null,
      update: { required: false, optional: false },
    },
    updateStatus: { journalState: 'committed' },
    ...overrides,
  };
}

function sourceProjection(overrides = {}) {
  return {
    projectId: PROJECT,
    registrationId: 'registration_55555555-5555-4555-8555-555555555555',
    registrationRevision: 1,
    authorityNodeId: WINDOWS,
    authorityLabel: 'This machine',
    platform: 'windows',
    environment: 'desktop',
    pathDisplay: 'C:\\projects\\fixture',
    availability: 'available',
    capabilities: ['project-routing-v1'],
    routingGeneration: 1,
    routingState: 'active',
    ...overrides,
  };
}

function targetRegistration(overrides = {}) {
  return {
    projectId: PROJECT,
    registrationId: 'registration_66666666-6666-4666-8666-666666666666',
    registrationRevision: 1,
    authorityNodeId: LINUX,
    displayName: 'Fixture project',
    platform: 'linux',
    environment: 'wsl2',
    pathDisplay: '/home/user/projects/my-app',
    availability: 'available',
    capabilities: ['project-routing-v1', 'project-files-v1'],
    routingGeneration: 1,
    routingState: 'standby',
    ...overrides,
  };
}

function roster(overrides = {}) {
  return {
    ok: true,
    linuxReadiness: {
      schemaVersion: 1,
      available: true,
      state: 'supported_found',
      distributions: [
        { name: 'Ubuntu-24.04', state: 'running', wslVersion: 2, ubuntuVersion: '24.04', supported: true },
      ],
    },
    nodes: [
      {
        nodeId: 'local',
        stableNodeId: WINDOWS,
        nodeLabel: 'This machine',
        platform: 'win32',
        environment: 'desktop',
        online: true,
        capabilities: ['project-routing-v1'],
      },
      linuxNode(),
    ],
    projections: { projects: [sourceProjection()], tombstones: [] },
    ...overrides,
  };
}

function fixture(fetchImpl = async () => response(roster())) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <button id="opener">Set up Linux</button>
    <div id="project-settings-modal-overlay">
      <h2 class="psm-title" tabindex="-1">Fixture project</h2>
      <input id="psm-path"><span id="psm-path-change-wrap"><button>Change</button></span>
      <div id="routing-root"></div>
    </div>
  </body></html>`, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'http://127.0.0.1/',
  });
  dom.window.fetch = fetchImpl;
  dom.window.LinuxHelperUpdateUI = {
    render(node) {
      return node?.updateState === 'required'
        ? '<section data-update-state="required"><button data-linux-helper-update>Update helper</button></section>'
        : '';
    },
    bind() {},
  };
  dom.window.eval(routingSource);
  dom.window.eval(guideSource);
  return dom;
}

test('read-only Windows inventory parses supported, stopped, duplicate-label, and unsupported distributions', () => {
  const output = `  NAME                   STATE           VERSION
* Ubuntu-24.04           Running         2
  Ubuntu-22.04           Stopped         2
  Ubuntu-24.04-Copy      Stopped         2
  Ubuntu-20.04           Stopped         2
  Legacy-Ubuntu          Stopped         1
`;
  const rows = parseWindowsWslList(output);
  assert.equal(rows.length, 5);
  assert.equal(rows.filter((row) => row.supported).length, 3);
  assert.equal(rows.find((row) => row.name === 'Ubuntu-22.04').state, 'stopped');
  const calls = [];
  const readiness = readWindowsWslReadiness({
    platform: 'win32',
    run(command, args) {
      calls.push([command, args]);
      return { status: 0, stdout: Buffer.from(output, 'utf16le') };
    },
  });
  assert.equal(readiness.state, 'supported_found');
  assert.deepEqual(calls, [['wsl.exe', ['--list', '--verbose']]]);
});

test('Windows inventory distinguishes unavailable, no supported Ubuntu, and stopped Ubuntu without lifecycle calls', () => {
  assert.equal(readWindowsWslReadiness({
    platform: 'win32',
    run: () => ({ status: 1, error: new Error('missing') }),
  }).state, 'wsl_unavailable');
  assert.equal(readWindowsWslReadiness({
    platform: 'win32',
    run: () => ({ status: 0, stdout: 'Ubuntu-20.04    Stopped    2' }),
  }).state, 'no_supported_ubuntu');
  assert.equal(readWindowsWslReadiness({
    platform: 'win32',
    run: () => ({ status: 0, stdout: 'Ubuntu-22.04    Stopped    2' }),
  }).state, 'supported_stopped');
});

test('runtime WSL inventory yields while the asynchronous probe is pending', async () => {
  let calls = 0;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const run = async () => {
    calls += 1;
    await pending;
    return { status: 0, stdout: 'Ubuntu-24.04    Running    2' };
  };
  const resultPromise = readWindowsWslReadinessAsync({ platform: 'win32', run });
  await Promise.resolve();
  assert.equal(calls, 1);
  release();
  const result = await resultPromise;
  assert.equal(result.state, 'supported_found');
});

test('Linux CLI capability summary exposes only truthful public states and no paths or credentials', () => {
  const states = buildLinuxAgentCliStates({
    platform: 'linux',
    environment: 'wsl2',
    resolveClaude: () => '/fixture/claude',
    resolveCodex: () => '/fixture/codex',
    resolveAntigravity: () => null,
    claudeAuth: () => true,
    codexAuth: () => ({ authenticated: false, authPath: '/secret/path', token: 'secret' }),
  });
  assert.deepEqual(states, [
    { id: 'claude', label: 'Claude Code', state: 'ready' },
    { id: 'codex', label: 'Codex', state: 'sign_in_required' },
    { id: 'antigravity', label: 'Antigravity', state: 'not_installed' },
  ]);
  assert.doesNotMatch(JSON.stringify(states), /fixture|secret|token|authPath/);
  assert.deepEqual(buildLinuxAgentCliStates({ platform: 'win32', environment: 'desktop' }), []);
  assert.deepEqual(buildLinuxAgentCliStates({ platform: 'darwin', environment: 'desktop' }), []);
});

test('Linux-native path validation rejects Windows, mounted Windows, and Windows share forms', () => {
  const dom = fixture();
  const check = dom.window.LinuxProjectSetupGuide.isLinuxNativePath;
  for (const path of ['/home/user/projects/my-app', '/srv/apps/example', '/opt/work/example']) {
    assert.equal(check(path), true, path);
  }
  for (const path of [
    'C:\\projects\\example',
    'D:/projects/example',
    '/mnt/c/projects/example',
    '\\\\wsl$\\Ubuntu-24.04\\home\\user\\example',
    '\\\\wsl.localhost\\Ubuntu-24.04\\home\\user\\example',
    '//wsl.localhost/Ubuntu-24.04/home/user/example',
    '/home/user/../windows',
    'relative/project',
  ]) {
    assert.equal(check(path), false, path);
  }
  dom.window.close();
});

test('all install and helper typed states remain distinct and use the authoritative roster fields', () => {
  const dom = fixture();
  const guide = dom.window.LinuxProjectSetupGuide;
  for (const [linuxReadiness, nodes, expected] of [
    [{ state: 'wsl_unavailable' }, [], 'wsl_unavailable'],
    [{ state: 'no_supported_ubuntu' }, [], 'no_supported_ubuntu'],
    [{ state: 'supported_stopped' }, [], 'supported_stopped'],
    [{ state: 'supported_found' }, [], 'supported_found'],
    [{ state: 'supported_found' }, [linuxNode()], 'ready'],
    [{ state: 'supported_found' }, [linuxNode({ architecture: 'arm64' })], 'unsupported'],
    [{ state: 'supported_found' }, [linuxNode({ ubuntuVersion: '20.04', distributionVersion: '20.04' })], 'unsupported'],
    [{ state: 'supported_found' }, [linuxNode({ systemdAvailable: false, systemd: { supported: true, state: 'stopped' } })], 'unsupported'],
  ]) {
    assert.equal(guide.deriveInstallState({ linuxReadiness, nodes }).state, expected);
  }
  for (const [fields, expected] of [
    [null, 'setup_required'],
    [{}, 'ready'],
    [{ online: false }, 'helper_offline'],
    [{ helperState: 'stopped' }, 'helper_stopped'],
    [{ setupState: 'required' }, 'setup_required'],
    [{ credentialState: 'locked' }, 'credentials_locked'],
    [{ updateState: 'required' }, 'update_required'],
    [{ compatibilityState: 'incompatible' }, 'incompatible'],
  ]) {
    assert.equal(guide.deriveHelperState(fields && linuxNode(fields)), expected);
  }
  dom.window.close();
});

test('every guided step renders required copy, agent states, troubleshooting mappings, and no normal-view internals', async () => {
  const dom = fixture();
  const opener = dom.window.document.getElementById('opener');
  opener.focus();
  await dom.window.LinuxProjectSetupGuide.open({ returnFocus: opener, fetchImpl: dom.window.fetch });
  const guide = dom.window.LinuxProjectSetupGuide;
  assert.deepEqual([...guide.STEP_IDS], ['install', 'helper', 'project', 'agent', 'connect', 'ready']);
  let allStepText = '';
  for (const step of guide.STEP_IDS) {
    dom.window.document.querySelector(`[data-guide-step="${step}"]`).click();
    assert.equal(dom.window.document.querySelector('[data-guide-panel]').dataset.guidePanel, step);
    allStepText += ` ${dom.window.document.querySelector('[data-guide-panel]').textContent}`;
  }
  assert.doesNotMatch(allStepText, /\b(?:node|ABI|relay|projection|generation|9P|UNC|vault)\b/i);
  guide.close();
  await guide.open({ returnFocus: opener, fetchImpl: dom.window.fetch, initialStep: 'project' });
  const projectText = dom.window.document.querySelector('.lpsg-content').textContent;
  assert.match(projectText, /must already exist inside Ubuntu/i);
  assert.match(projectText, /does not move, copy, convert, or sync/i);
  assert.match(projectText, /C:\\/);
  assert.match(projectText, /\/mnt\/c/);
  assert.match(projectText, /\\\\wsl\$/);
  assert.match(projectText, /\\\\wsl\.localhost/);
  assert.match(projectText, /Clone or create the project from inside Ubuntu/i);
  assert.match(projectText, /git clone https:\/\/example\.com\/your-account\/your-repository\.git/);
  assert.match(projectText, /mkdir -p ~\/projects\/my-app/);
  assert.match(projectText, /pwd/);
  assert.doesNotMatch(projectText, /fixture-project|C:\\projects\\fixture/);
  guide.close();
  await guide.open({ returnFocus: opener, fetchImpl: dom.window.fetch, initialStep: 'agent' });
  const agentPanel = dom.window.document.querySelector('[data-guide-panel="agent"]');
  assert.equal(agentPanel.querySelector('[data-agent="claude"]').dataset.agentState, 'ready');
  assert.equal(agentPanel.querySelector('[data-agent="codex"]').dataset.agentState, 'sign_in_required');
  assert.equal(agentPanel.querySelector('[data-agent="antigravity"]').dataset.agentState, 'not_installed');
  assert.equal(agentPanel.querySelector('[data-agent="codex"] [data-action="sign-in-agent"]').dataset.agentId, 'codex');
  assert.match(agentPanel.querySelector('[data-agent="antigravity"] a').href, /antigravity\.google\.com\/download/);
  assert.match(agentPanel.textContent, /Authentication does not automatically apply|Windows authentication does not automatically apply/);
  const troubleshooting = dom.window.document.querySelectorAll('[data-troubleshooting-code]');
  assert.equal(troubleshooting.length, Object.keys(guide.TROUBLESHOOTING).length);
  assert.equal(guide.TROUBLESHOOTING[guide.TROUBLESHOOTING_ALIASES.cli_not_authenticated][0], 'agent');
  assert.equal(guide.TROUBLESHOOTING[guide.TROUBLESHOOTING_ALIASES.project_routed_elsewhere][0], 'connect');
  assert.equal(guide.TROUBLESHOOTING[guide.TROUBLESHOOTING_ALIASES.offline][0], 'helper');
  const visibleText = dom.window.document.querySelector('.lpsg').textContent;
  assert.doesNotMatch(visibleText, /\b(?:ABI|relay|projection|generation|9P|UNC|vault)\b/i);
  guide.close();
  dom.window.close();
});

test('helper lifecycle, compatibility, credential, and updater states render distinct next actions', async () => {
  const cases = [
    [{ helperState: 'stopped' }, /Orbit helper stopped/i, /Check again/i],
    [{ online: false }, /Orbit helper offline/i, /Check again/i],
    [{ setupState: 'required' }, /Helper setup required/i, /Check again/i],
    [{ credentialState: 'locked' }, /Linux credentials locked/i, /Check again/i],
    [{ compatibilityState: 'incompatible' }, /Incompatible Ubuntu setup or helper/i, /Check again/i],
    [{
      updateState: 'required',
      updateRequired: true,
      compatibilityResult: { compatible: false, code: 'update_required', update: { required: true } },
    }, /Helper update required/i, /Update helper/i],
  ];
  for (const [fields, label, action] of cases) {
    const payload = roster({ nodes: [roster().nodes[0], linuxNode(fields)] });
    const dom = fixture(async () => response(payload));
    await dom.window.LinuxProjectSetupGuide.open({ fetchImpl: dom.window.fetch, initialStep: 'helper' });
    const panel = dom.window.document.querySelector('[data-guide-panel="helper"]');
    assert.match(panel.textContent, label);
    assert.match(panel.textContent, action);
    dom.window.close();
  }
});

test('missing Ubuntu shows verified copy-only install command and never executes it', async () => {
  const calls = [];
  const dom = fixture(async (url) => {
    calls.push(url);
    return response({ nodes: [], linuxReadiness: { state: 'wsl_unavailable', distributions: [] } });
  });
  await dom.window.LinuxProjectSetupGuide.open({ fetchImpl: dom.window.fetch });
  const button = dom.window.document.querySelector('[data-copy]');
  assert.equal(button.dataset.copy, 'wsl --install -d Ubuntu-24.04');
  assert.match(dom.window.document.querySelector('.lpsg-content').textContent, /will never run it for you/i);
  assert.deepEqual(calls, ['/api/nodes']);
  assert.doesNotMatch(guideSource, /execFile|spawn|child_process|systemctl|--terminate|--unregister|--shutdown/);
  dom.window.close();
});

test('routing handoff preserves validation, active-work locks, recovery, and contextual typed links', async () => {
  const requests = [];
  const dom = fixture(async (url) => {
    requests.push(String(url));
    if (url === '/api/nodes') return response(roster());
    if (String(url).includes('/project-snapshot')) return response({ ok: true, registration: targetRegistration() });
    if (url === '/api/project-routing/v1/validate') {
      return response({
        status: 'failed',
        code: 'routing_active_work',
        retryable: true,
        error: { code: 'routing_active_work' },
      }, false);
    }
    throw new Error(`unexpected ${url}`);
  });
  const root = dom.window.document.getElementById('routing-root');
  const controller = await dom.window.ProjectRoutingUI.mount({
    root,
    projectId: PROJECT,
    projectSlug: 'fixture',
    projectAgentId: 'codex',
    fetchImpl: dom.window.fetch,
  });
  assert.ok(root.querySelector('[data-action="open-guide"]'));
  assert.match(root.textContent, /How Linux projects work/);
  root.querySelector('[data-action="toggle-picker"]').click();
  root.querySelector(`[data-node-id="${LINUX}"]`).click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(controller.error.code, 'routing_active_work');
  assert.ok(root.querySelector('[data-error-code="routing_active_work"] [data-action="open-guide"]'));
  assert.equal(root.querySelector('[data-action="review"]')?.disabled ?? true, true);
  assert.ok(requests.includes('/api/project-routing/v1/validate'));
  assert.equal(requests.some((url) => url.includes('/reroute')), false);
  root.querySelector('[data-error-code="routing_active_work"] [data-action="open-guide"]').click();
  assert.equal(dom.window.document.querySelector('[data-guide-panel]').dataset.guidePanel, 'connect');
  dom.window.LinuxProjectSetupGuide.close();
  controller.phase = 'recovery';
  controller.error = dom.window.ProjectRoutingUI.typedError({ code: 'routing_recovery_required', reconcileRequired: true });
  controller.render();
  assert.match(root.textContent, /Reconcile assignment/);
  assert.ok(root.querySelector('[data-guide-code="routing_recovery_required"]'));
  dom.window.close();
});

test('ready state requires Linux registration, native path, file capability, helper readiness, and selected agent readiness', () => {
  const dom = fixture();
  const controller = {
    projectAgentId: 'codex',
    selectedNodeId: LINUX,
    source: targetRegistration(),
    target: targetRegistration(),
  };
  let snapshot = dom.window.LinuxProjectSetupGuide.setupSnapshot(roster(), controller);
  assert.equal(snapshot.projectStoredInUbuntu, true);
  assert.equal(snapshot.projectRegistered, true);
  assert.equal(snapshot.filesReady, true);
  assert.equal(snapshot.selectedAgent.state, 'sign_in_required');
  assert.equal(snapshot.ready, false);
  const readyRoster = roster({
    nodes: [
      roster().nodes[0],
      linuxNode({
        agentClis: [
          { id: 'claude', label: 'Claude Code', state: 'ready' },
          { id: 'codex', label: 'Codex', state: 'ready' },
          { id: 'antigravity', label: 'Antigravity', state: 'unavailable' },
        ],
      }),
    ],
  });
  snapshot = dom.window.LinuxProjectSetupGuide.setupSnapshot(readyRoster, controller);
  assert.equal(snapshot.ready, true);
  controller.target = targetRegistration({ pathDisplay: '/mnt/c/projects/my-app' });
  controller.source = controller.target;
  assert.equal(dom.window.LinuxProjectSetupGuide.setupSnapshot(readyRoster, controller).ready, false);
  dom.window.close();
});

test('guide traps focus, restores the opener, announces copy success, and stays narrow-layout capable', async () => {
  const dom = fixture();
  Object.defineProperty(dom.window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async () => {} },
  });
  const opener = dom.window.document.getElementById('opener');
  opener.focus();
  await dom.window.LinuxProjectSetupGuide.open({
    returnFocus: opener,
    fetchImpl: async () => response({ nodes: [], linuxReadiness: { state: 'wsl_unavailable' } }),
  });
  const close = dom.window.document.querySelector('[data-action="close"]');
  assert.equal(dom.window.document.activeElement, close);
  close.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
  assert.notEqual(dom.window.document.activeElement, dom.window.document.body);
  dom.window.document.querySelector('[data-copy]').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(dom.window.document.querySelector('[data-copy]').textContent, 'Copied');
  assert.match(dom.window.document.querySelector('.lpsg-live').textContent, /copied/i);
  dom.window.document.querySelector('[data-action="close"]').click();
  assert.equal(dom.window.document.activeElement, opener);
  assert.match(guideSource, /@media\(max-width:650px\)/);
  assert.match(guideSource, /aria-live="polite"/);
  dom.window.close();
});

test('Setup Checklist, Setup Settings, Project Settings, and helper updater are wired without a second persisted state', () => {
  assert.match(checklistSource, /Set up a Linux project/);
  assert.match(checklistSource, /LinuxProjectSetupGuide/);
  assert.match(dashboardSource, /modules\/linux-project-setup-guide\.js/);
  assert.match(dashboardSource, /projectSlug: slug/);
  assert.match(dashboardSource, /Set up a Linux project/);
  assert.match(routingSource, /How Linux projects work/);
  assert.match(mainSource, /net\.fetch/);
  assert.match(mainSource, /installHelperFromFile/);
  assert.match(mainSource, /showOpenDialog/);
  assert.match(preloadSource, /installHelperFromFile/);
  assert.match(preloadSource, /onHelperDownloadProgress/);
  assert.match(guideSource, /LinuxHelperUpdateUI\?\.render/);
  assert.match(serverSource, /linuxReadiness: await readWindowsWslReadinessAsync\(\)/);
  assert.doesNotMatch(serverSource.slice(serverSource.indexOf("app.get('/api/nodes'"), serverSource.indexOf("app.post('/api/nodes/:nodeId/helper-update'")), /readWindowsWslReadiness\(\)/);
  assert.doesNotMatch(guideSource, /localStorage|sessionStorage|indexedDB|POST.*setup|PUT.*setup/);
});

test('helper panel exposes verified release links, manual picker action, and download progress', async () => {
  let progressHandler = null;
  const calls = [];
  const dom = fixture(async () => response(roster({
    nodes: [roster().nodes[0], linuxNode({ setupState: 'required' })],
  })));
  dom.window.ORBIT_VERSION = '2.163.29';
  dom.window.orbit = {
    sivants: {
      installHelperFromFile: async (options) => {
        calls.push(options);
        return { ok: true, restartRequired: false, artifactSource: 'file' };
      },
      onHelperDownloadProgress: (callback) => {
        progressHandler = callback;
        return () => { progressHandler = null; };
      },
    },
  };
  await dom.window.LinuxProjectSetupGuide.open({ fetchImpl: dom.window.fetch, initialStep: 'helper' });
  let panel = dom.window.document.querySelector('[data-guide-panel="helper"]');
  const archiveLink = [...panel.querySelectorAll('a')].find((link) => link.textContent === 'Download archive');
  const manifestLink = [...panel.querySelectorAll('a')].find((link) => link.textContent === 'Download manifest');
  assert.match(archiveLink.href, /releases\.sivants\.com\/download\/v2\.163\.29\/orbit-linux-helper-2\.163\.29-linux-x64\.tar\.gz$/);
  assert.match(manifestLink.href, /releases\.sivants\.com\/download\/v2\.163\.29\/orbit-linux-helper-2\.163\.29-linux-x64\.manifest\.json$/);
  assert.equal(panel.querySelector('[data-action="install-helper-file"]').textContent, 'Use a file I downloaded');
  progressHandler({ receivedBytes: Math.floor(0.41 * 242 * 1024 * 1024), totalBytes: 242 * 1024 * 1024 });
  panel = dom.window.document.querySelector('[data-guide-panel="helper"]');
  assert.match(panel.querySelector('[data-helper-progress]').textContent, /Downloading helper: 41% of 242 MB/);
  panel.querySelector('[data-action="install-helper-file"]').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(JSON.stringify(calls), JSON.stringify([{ distro: 'Ubuntu-24.04', action: 'install' }]));
  dom.window.close();
});

test('step 2 offers one Install helper action, becomes Update helper, and disappears once connected', async () => {
  const calls = [];
  const payload = roster({ nodes: [roster().nodes[0], linuxNode({ setupState: 'required' })] });
  const dom = fixture(async () => response(payload));
  dom.window.orbit = {
    sivants: {
      installHelper: async (options) => {
        calls.push(options);
        return { ok: true, restartRequired: false, artifactSource: 'release' };
      },
      connectHelper: async () => ({ ok: true }),
    },
  };
  await dom.window.LinuxProjectSetupGuide.open({ fetchImpl: dom.window.fetch, initialStep: 'helper' });
  const install = dom.window.document.querySelector('[data-action="install-helper"]');
  assert.ok(install, 'the guide offers one install action');
  assert.equal(install.textContent, 'Install helper');
  assert.match(
    dom.window.document.querySelector('[data-guide-install-helper]').textContent,
    /Nothing is compiled on your computer\. Ubuntu asks for your password once\./,
  );
  install.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(JSON.stringify(calls), JSON.stringify([{ distro: 'Ubuntu-24.04', action: 'install' }]));
  dom.window.close();

  const upgradeDom = fixture(async () => response(roster({
    nodes: [roster().nodes[0], linuxNode({ updateState: 'required', updateRequired: true })],
  })));
  await upgradeDom.window.LinuxProjectSetupGuide.open({ fetchImpl: upgradeDom.window.fetch, initialStep: 'helper' });
  assert.equal(upgradeDom.window.document.querySelector('[data-action="install-helper"]').textContent, 'Update helper');
  upgradeDom.window.close();

  const readyDom = fixture(async () => response(roster()));
  await readyDom.window.LinuxProjectSetupGuide.open({ fetchImpl: readyDom.window.fetch, initialStep: 'helper' });
  const readyPanel = readyDom.window.document.querySelector('[data-guide-panel="helper"]');
  assert.match(readyPanel.textContent, /Orbit helper connected/);
  assert.equal(readyPanel.querySelector('[data-action="install-helper"]'), null);
  readyDom.window.close();
});

test('a failed helper install names the step and the exact command in plain words', async () => {
  const dom = fixture(async () => response(roster({
    nodes: [roster().nodes[0], linuxNode({ setupState: 'required' })],
  })));
  dom.window.orbit = {
    sivants: {
      installHelper: async () => ({
        ok: false,
        code: 'helper_install_failed',
        failedStepLabel: 'Install the supporting Ubuntu packages',
        failedCommand: 'apt-get install -y libnss3',
        error: 'Install the supporting Ubuntu packages did not finish. The command that failed was: apt-get install -y libnss3',
      }),
    },
  };
  await dom.window.LinuxProjectSetupGuide.open({ fetchImpl: dom.window.fetch, initialStep: 'helper' });
  dom.window.document.querySelector('[data-action="install-helper"]').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const message = dom.window.document.querySelector('[data-install-message]');
  assert.match(message.textContent, /The command that failed was: apt-get install -y libnss3/);
  assert.match(dom.window.document.querySelector('.lpsg-live').textContent, /apt-get install -y libnss3/);
  dom.window.close();
});

test('step 4 installs and signs in each supported tool through Orbit, and never shows a password prompt', async () => {
  const calls = [];
  const dom = fixture(async () => response(roster()));
  dom.window.orbit = {
    sivants: {
      installAgentCli: async (options) => { calls.push(['install', options]); return { ok: true }; },
      signInAgentCli: async (options) => { calls.push(['sign-in', options]); return { ok: true }; },
    },
  };
  await dom.window.LinuxProjectSetupGuide.open({ fetchImpl: dom.window.fetch, initialStep: 'agent' });
  const panel = () => dom.window.document.querySelector('[data-guide-panel="agent"]');
  // Antigravity is not installable from Orbit, so it keeps its own download link.
  assert.equal(panel().querySelector('[data-agent="antigravity"] [data-action="install-agent"]'), null);
  assert.ok(panel().querySelector('[data-agent="antigravity"] a'));

  panel().querySelector('[data-agent="codex"] [data-action="sign-in-agent"]').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(JSON.stringify(calls), JSON.stringify([['sign-in', { distro: 'Ubuntu-24.04', id: 'codex' }]]));
  assert.match(panel().querySelector('[data-agent-message]').textContent, /Finish signing in in the window that opened/);

  const notInstalled = fixture(async () => response(roster({
    nodes: [roster().nodes[0], linuxNode({
      agentClis: [
        { id: 'claude', label: 'Claude Code', state: 'not_installed' },
        { id: 'codex', label: 'Codex', state: 'ready' },
        { id: 'antigravity', label: 'Antigravity', state: 'not_installed' },
      ],
    })],
  })));
  notInstalled.window.orbit = { sivants: { installAgentCli: async (options) => { calls.push(['install', options]); return { ok: true }; } } };
  await notInstalled.window.LinuxProjectSetupGuide.open({ fetchImpl: notInstalled.window.fetch, initialStep: 'agent' });
  const claudeInstall = notInstalled.window.document.querySelector('[data-agent="claude"] [data-action="install-agent"]');
  assert.equal(claudeInstall.textContent, 'Install');
  claudeInstall.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(JSON.stringify(calls.at(-1)), JSON.stringify(['install', { distro: 'Ubuntu-24.04', id: 'claude' }]));
  const text = notInstalled.window.document.querySelector('[data-guide-panel="agent"]').textContent;
  assert.doesNotMatch(text, /\bpassword\b/i);
  assert.doesNotMatch(text, /\b(?:node|ABI|relay|projection|generation|9P|UNC|vault|sudo|systemd|apt)\b/i);
  notInstalled.window.close();
  dom.window.close();
});

test('Govern stays unavailable and ordinary Windows and Mac routing behavior remains unchanged', async () => {
  const dom = fixture();
  await dom.window.LinuxProjectSetupGuide.open({ fetchImpl: dom.window.fetch, initialStep: 'ready' });
  const text = dom.window.document.querySelector('[data-guide-panel="ready"]').textContent;
  assert.match(text, /Memtrace Govern: Experimental—currently unavailable/);
  assert.match(text, /does not affect ordinary Linux projects, agents, Git, files, servers, or builds/);
  assert.doesNotMatch(text, /enable Govern|Govern required/i);
  const ui = dom.window.ProjectRoutingUI;
  for (const fields of [
    { nodeId: WINDOWS, platform: 'win32', environment: 'desktop' },
    { nodeId: '33333333-3333-4333-8333-333333333333', platform: 'darwin', environment: 'desktop' },
  ]) {
    const normalized = ui.normalizeNode({ ...fields, capabilities: ['project-routing-v1'] });
    assert.equal(normalized.machineState, 'ready');
    assert.equal(normalized.agentClis.length, 0);
  }
  dom.window.close();
});
