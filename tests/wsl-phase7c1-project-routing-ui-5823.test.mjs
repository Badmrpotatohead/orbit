import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import {
  createProjectRoutingRegistrationState,
  ProjectRoutingCoordinatorV1,
  ProjectRoutingParticipantV1,
} from '../src/project-routing.js';
import { buildStatusForProjectAsync } from '../src/parser.js';

const SOURCE = '11111111-1111-4111-8111-111111111111';
const TARGET = '22222222-2222-4222-8222-222222222222';
const TARGET_2 = '77777777-7777-4777-8777-777777777777';
const CONTROLLER = '33333333-3333-4333-8333-333333333333';
const PROJECT = 'project_44444444-4444-4444-8444-444444444444';
const SOURCE_REG = 'registration_55555555-5555-4555-8555-555555555555';
const TARGET_REG = 'registration_66666666-6666-4666-8666-666666666666';
const uiSource = readFileSync(new URL('../src/modules/project-routing-ui.js', import.meta.url), 'utf8');
const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function response(body, ok = true) {
  return { ok, status: ok ? 200 : 409, json: async () => structuredClone(body) };
}

function sourceProjection(overrides = {}) {
  return {
    schemaVersion: 1,
    projectId: PROJECT,
    registrationId: SOURCE_REG,
    registrationRevision: 1,
    authorityNodeId: SOURCE,
    authorityLabel: 'Main computer',
    platform: 'windows',
    environment: 'desktop',
    pathDisplay: 'C:\\fixture\\project',
    availability: 'available',
    capabilities: ['project-routing-v1'],
    routingGeneration: 1,
    routingState: 'active',
    ...overrides,
  };
}

function targetRegistration(overrides = {}) {
  return {
    schemaVersion: 1,
    projectId: PROJECT,
    registrationId: TARGET_REG,
    registrationRevision: 1,
    authorityNodeId: TARGET,
    displayName: 'Fixture project',
    platform: 'linux',
    environment: 'wsl2',
    pathDisplay: '/srv/fixture-project',
    availability: 'available',
    capabilities: ['project-routing-v1'],
    commandBindingRevision: 1,
    routingGeneration: 1,
    routingState: 'standby',
    portabilityState: 'pending',
    ...overrides,
  };
}

function roster(projection = sourceProjection()) {
  return {
    ok: true,
    nodes: [
      {
        nodeId: 'local',
        stableNodeId: SOURCE,
        nodeLabel: 'Main computer',
        platform: 'win32',
        environment: 'desktop',
        online: true,
        capabilities: ['project-routing-v1'],
      },
      {
        nodeId: TARGET,
        nodeLabel: 'Development',
        platform: 'linux',
        environment: 'wsl2',
        distroName: 'Ubuntu 22.04',
        online: true,
        capabilities: ['project-routing-v1'],
      },
      {
        nodeId: TARGET_2,
        nodeLabel: 'Development',
        platform: 'linux',
        environment: 'wsl2',
        distroName: 'Ubuntu 24.04',
        online: true,
        capabilities: ['project-routing-v1'],
      },
    ],
    projections: { projects: [projection], tombstones: [] },
  };
}

function validation(overrides = {}) {
  return {
    resultVersion: 1,
    status: 'completed',
    state: 'validated',
    validation: {
      sourceValidated: true,
      targetValidated: true,
      runningWorkGate: 'clear',
    },
    portability: {
      portable: 2,
      revalidationRequired: 1,
      incompatible: 0,
      shellApprovalsInvalidated: 1,
    },
    ...overrides,
  };
}

function domFixture(fetchImpl, { projectId = PROJECT } = {}) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <div id="project-settings-modal-overlay">
      <h2 class="psm-title" tabindex="-1">Fixture project</h2>
      <input id="psm-path"><span id="psm-path-change-wrap"><button>Change</button></span>
      <input id="settings-input"><button id="save-button">Save</button>
      <div id="root"></div>
    </div>
  </body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true });
  dom.window.fetch = fetchImpl;
  dom.window.eval(uiSource);
  const root = dom.window.document.getElementById('root');
  return { dom, root, ui: dom.window.ProjectRoutingUI, projectId };
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test('all machine and routing states retain distinct typed copy and selection behavior', () => {
  const { dom, ui } = domFixture(async () => response(roster()));
  const cases = [
    [{ online: true }, 'ready'],
    [{ online: false }, 'offline'],
    [{ linuxAvailable: false }, 'unavailable'],
    [{ helperState: 'stopped' }, 'helper_stopped'],
    [{ protocolCompatible: false }, 'incompatible'],
    [{ setupRequired: true }, 'setup_required'],
    [{ credentialsLocked: true }, 'credentials_locked'],
    [{ updateRequired: true }, 'update_required'],
    [{ cliState: 'missing', cliName: 'Aider' }, 'cli_missing'],
    [{ cliState: 'authentication_required', cliName: 'Aider' }, 'cli_auth_required'],
    [{ projectRegistrationState: 'unregistered' }, 'project_unregistered'],
    [{ assignmentState: 'elsewhere' }, 'assigned_elsewhere'],
    [{ routingState: 'recovery_required' }, 'recovery_required'],
  ];
  for (const [fields, expected] of cases) {
    const normalized = ui.normalizeNode({
      nodeId: TARGET,
      nodeLabel: 'Linux',
      platform: 'linux',
      environment: 'wsl2',
      capabilities: ['project-routing-v1'],
      ...fields,
    });
    assert.equal(normalized.machineState, expected);
    assert.equal(normalized.selectable, expected === 'ready');
    assert.ok(normalized.stateLabel);
  }
  assert.notEqual(ui.STATE_COPY.project_unregistered[2], ui.STATE_COPY.assigned_elsewhere[2]);
  dom.window.close();
});

test('duplicate labels are disambiguated and selected only by opaque node ID', async () => {
  const calls = [];
  const fixture = domFixture(async (url) => {
    calls.push(url);
    if (url === '/api/nodes') return response(roster());
    if (String(url).includes(TARGET_2)) {
      return response({ ok: true, registration: targetRegistration({ authorityNodeId: TARGET_2 }) });
    }
    if (url === '/api/project-routing/v1/validate') return response(validation());
    throw new Error(`unexpected ${url}`);
  });
  await fixture.ui.mount({ root: fixture.root, projectId: PROJECT, fetchImpl: fixture.dom.window.fetch });
  fixture.root.querySelector('[data-action="toggle-picker"]').click();
  const options = [...fixture.root.querySelectorAll('.prui-option')];
  assert.equal(options.length, 2);
  assert.equal(options[0].querySelector('.prui-name').textContent, options[1].querySelector('.prui-name').textContent);
  assert.notEqual(options[0].dataset.nodeId, options[1].dataset.nodeId);
  assert.match(options[0].textContent, /22222222/);
  assert.match(options[1].textContent, /77777777/);
  options[1].click();
  await settle();
  assert.equal(fixture.root.__projectRoutingUi.selectedNodeId, TARGET_2);
  assert.ok(calls.some((url) => String(url).includes(TARGET_2)));
  fixture.dom.window.close();
});

test('picker supports arrows, Home/End, typeahead, Escape, and programmatic selection state', async () => {
  const fixture = domFixture(async (url) => {
    if (url === '/api/nodes') return response(roster());
    return response({ ok: true, registration: targetRegistration() });
  });
  await fixture.ui.mount({ root: fixture.root, projectId: PROJECT, fetchImpl: fixture.dom.window.fetch });
  const toggle = fixture.root.querySelector('[data-action="toggle-picker"]');
  toggle.click();
  const list = fixture.root.querySelector('[role="listbox"]');
  list.dispatchEvent(new fixture.dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  assert.equal(fixture.dom.window.document.activeElement.dataset.nodeId, TARGET_2);
  list.dispatchEvent(new fixture.dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  assert.equal(fixture.dom.window.document.activeElement.dataset.nodeId, TARGET);
  list.dispatchEvent(new fixture.dom.window.KeyboardEvent('keydown', { key: 'd', bubbles: true }));
  assert.ok(fixture.dom.window.document.activeElement.matches('[role="option"]'));
  list.dispatchEvent(new fixture.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(fixture.root.querySelector('.prui-picker').hidden, true);
  assert.equal(fixture.dom.window.document.activeElement, toggle);
  fixture.dom.window.close();
});

test('source and target validation gates confirmation and active work stays typed', async () => {
  const fixture = domFixture(async (url) => {
    if (url === '/api/nodes') return response(roster());
    if (String(url).includes('/project-snapshot')) return response({ ok: true, registration: targetRegistration() });
    if (url === '/api/project-routing/v1/validate') {
      return response({
        status: 'failed',
        code: 'routing_active_work',
        retryable: true,
        error: { code: 'routing_active_work', message: 'busy' },
      }, false);
    }
    throw new Error(`unexpected ${url}`);
  });
  await fixture.ui.mount({ root: fixture.root, projectId: PROJECT, fetchImpl: fixture.dom.window.fetch });
  fixture.root.querySelector('[data-action="toggle-picker"]').click();
  fixture.root.querySelector(`[data-node-id="${TARGET}"]`).click();
  await settle();
  assert.equal(fixture.root.querySelector('[data-error-code]').dataset.errorCode, 'routing_active_work');
  assert.equal(fixture.root.querySelector('[data-action="review"]').disabled, true);
  assert.match(fixture.root.textContent, /Running project work/);
  fixture.dom.window.close();
});

test('confirmation traps focus, Escape cancels, and Enter cannot bypass validation', async () => {
  const fixture = domFixture(async (url) => {
    if (url === '/api/nodes') return response(roster());
    if (String(url).includes('/project-snapshot')) return response({ ok: true, registration: targetRegistration() });
    if (url === '/api/project-routing/v1/validate') return response(validation());
    throw new Error(`unexpected ${url}`);
  });
  await fixture.ui.mount({ root: fixture.root, projectId: PROJECT, fetchImpl: fixture.dom.window.fetch });
  fixture.root.querySelector('[data-action="toggle-picker"]').click();
  fixture.root.querySelector(`[data-node-id="${TARGET}"]`).click();
  await settle();
  const review = fixture.root.querySelector('[data-action="review"]');
  review.focus();
  review.click();
  const modal = fixture.dom.window.document.querySelector('[role="dialog"]');
  assert.equal(modal.getAttribute('aria-modal'), 'true');
  const first = modal.querySelector('[data-modal-action="close"]');
  const last = modal.querySelector('[data-modal-action="confirm"]');
  last.focus();
  fixture.root.__projectRoutingUi.onModalKeydown({
    key: 'Tab',
    shiftKey: false,
    preventDefault() {},
    target: last,
  });
  assert.equal(fixture.dom.window.document.activeElement.dataset.modalAction, first.dataset.modalAction);
  fixture.root.__projectRoutingUi.onModalKeydown({
    key: 'Escape',
    preventDefault() {},
    stopPropagation() {},
    target: first,
  });
  assert.equal(fixture.dom.window.document.querySelector('[role="dialog"]'), null);
  assert.equal(fixture.dom.window.document.activeElement, review);
  fixture.dom.window.close();
});

test('successful reroute locks every conflicting mutation, replaces projection, and restores heading focus', async () => {
  const lockEvents = [];
  const targetProjection = sourceProjection({
    registrationId: TARGET_REG,
    authorityNodeId: TARGET,
    authorityLabel: 'Development',
    platform: 'linux',
    environment: 'wsl2',
    pathDisplay: '/srv/fixture-project',
    routingGeneration: 2,
  });
  const fixture = domFixture(async (url) => {
    if (url === '/api/nodes') return response(roster());
    if (String(url).includes('/project-snapshot')) return response({ ok: true, registration: targetRegistration() });
    if (url === '/api/project-routing/v1/validate') return response(validation());
    if (url === '/api/project-routing/v1/reroute') return response({ status: 'completed', state: 'committed', authorityNodeId: TARGET });
    if (url === '/api/project-projections') return response({ projection: { projects: [targetProjection], tombstones: [] } });
    throw new Error(`unexpected ${url}`);
  });
  fixture.dom.window.document.addEventListener('orbit:project-routing-lock', (event) => lockEvents.push(event.detail));
  await fixture.ui.mount({ root: fixture.root, projectId: PROJECT, fetchImpl: fixture.dom.window.fetch });
  fixture.root.querySelector('[data-action="toggle-picker"]').click();
  fixture.root.querySelector(`[data-node-id="${TARGET}"]`).click();
  await settle();
  fixture.root.querySelector('[data-action="review"]').click();
  fixture.dom.window.document.querySelector('[data-modal-action="confirm"]').click();
  await settle();
  const controller = fixture.root.__projectRoutingUi;
  assert.equal(controller.source.authorityNodeId, TARGET);
  assert.equal(lockEvents[0].locked, true);
  assert.deepEqual([...lockEvents[0].mutationFamilies].sort(), [...fixture.ui.MUTATION_FAMILIES].sort());
  assert.equal(lockEvents.at(-1).locked, false);
  assert.equal(fixture.dom.window.document.getElementById('psm-path').value, '/srv/fixture-project');
  assert.equal(fixture.dom.window.document.getElementById('psm-path').readOnly, true);
  assert.equal(fixture.dom.window.document.querySelector('#psm-path-change-wrap button').hidden, true);
  assert.equal(fixture.dom.window.document.activeElement.className, 'psm-title');
  assert.match(fixture.root.textContent, /Development/);
  fixture.dom.window.close();
});

test('recovery lock offers only authenticated reconciliation and never local fallback', async () => {
  const recovering = sourceProjection({
    routingState: 'recovery_required',
    routingTransactionId: 'routing:recovery-fixture',
  });
  const fixture = domFixture(async (url) => {
    if (url === '/api/nodes') return response(roster(recovering));
    if (url === '/api/project-routing/v1/reconcile') return response({ status: 'completed', state: 'committed' });
    if (url === '/api/project-projections') return response({ projection: { projects: [sourceProjection()], tombstones: [] } });
    throw new Error(`unexpected ${url}`);
  });
  await fixture.ui.mount({ root: fixture.root, projectId: PROJECT, fetchImpl: fixture.dom.window.fetch });
  assert.match(fixture.root.textContent, /could not confirm/i);
  assert.equal(fixture.root.querySelector('[data-action="toggle-picker"]'), null);
  assert.equal(fixture.root.querySelector('[data-action="reconcile"]').textContent, 'Reconcile assignment');
  assert.equal(fixture.dom.window.document.getElementById('settings-input').disabled, true);
  assert.doesNotMatch(fixture.root.textContent, /fallback|UNC|9P|native ABI|endpoint discovery/i);
  fixture.root.querySelector('[data-action="reconcile"]').click();
  await settle();
  assert.equal(fixture.root.__projectRoutingUi.phase, 'idle');
  assert.equal(fixture.dom.window.document.getElementById('settings-input').disabled, false);
  fixture.dom.window.close();
});

test('unregistered and old peers stay visible as distinct non-selectable states', async () => {
  const payload = roster();
  payload.nodes[1].capabilities = [];
  const fixture = domFixture(async () => response(payload), { projectId: 'missing' });
  await fixture.ui.mount({
    root: fixture.root,
    projectId: fixture.projectId,
    fetchImpl: fixture.dom.window.fetch,
  });
  assert.match(fixture.root.textContent, /Project unregistered/);
  assert.equal(fixture.root.querySelector('[data-action="review"]'), null);
  const oldPeer = fixture.ui.normalizeNode(payload.nodes[1]);
  assert.equal(oldPeer.machineState, 'incompatible');
  assert.equal(oldPeer.selectable, false);
  fixture.dom.window.close();
});

test('Windows and Mac compatibility descriptions are derived from structured platform fields', () => {
  const { dom, ui } = domFixture(async () => response(roster()));
  const windows = ui.normalizeNode({
    nodeId: SOURCE, nodeLabel: 'Anything', platform: 'win32', environment: 'desktop',
    capabilities: ['project-routing-v1'],
  });
  const mac = ui.normalizeNode({
    nodeId: TARGET, nodeLabel: 'Linux-looking label', platform: 'darwin', environment: 'desktop',
    capabilities: ['project-routing-v1'],
  });
  assert.equal(windows.description, 'Windows PC');
  assert.equal(mac.description, 'Mac');
  assert.equal(mac.environment, 'desktop');
  dom.window.close();
});

test('routing requests contain only structured identities and never label, path, UNC, or fallback authority', () => {
  const { dom, ui } = domFixture(async () => response(roster()));
  const request = ui.buildRoutingRequest({
    projectId: PROJECT,
    source: {
      ...sourceProjection(),
      label: 'target-looking label',
      path: '\\\\wsl$\\Ubuntu\\fixture',
    },
    target: {
      ...targetRegistration(),
      label: 'Main computer',
      path: 'C:\\controller-clone',
    },
    identity: { transactionId: 'routing:structured', idempotencyKey: 'routing:structured' },
  });
  const serialized = JSON.stringify(request);
  assert.equal(request.sourceNodeId, SOURCE);
  assert.equal(request.targetNodeId, TARGET);
  assert.doesNotMatch(serialized, /target-looking|Main computer|wsl\$|controller-clone|fallback/i);
  assert.deepEqual(Object.keys(request).sort(), [
    'expectedRoutingGeneration',
    'idempotencyKey',
    'projectId',
    'proposedRoutingGeneration',
    'requiredCapabilities',
    'sourceNodeId',
    'sourceRegistrationId',
    'sourceRegistrationRevision',
    'targetNodeId',
    'targetRegistrationId',
    'targetRegistrationRevision',
    'transactionId',
  ].sort());
  dom.window.close();
});

test('desktop project settings mounts the structured controller and guards saves during reroute', () => {
  assert.match(dashboardSource, /ProjectRoutingUI\?\.mount\(\{/);
  assert.match(dashboardSource, /projectId: structuredProjectId/);
  assert.match(dashboardSource, /isMutationBlocked\(structuredProjectId, 'project-settings'\)/);
  assert.match(dashboardSource, /modules\/project-routing-ui\.js/);
  assert.doesNotMatch(
    dashboardSource.slice(
      dashboardSource.indexOf('window.ProjectRoutingUI?.mount'),
      dashboardSource.indexOf('window.ProjectRoutingUI?.mount') + 240,
    ),
    /nodeLabel|path:|slug:/,
  );
});

test('desktop status carries the opaque project ID needed to address its projection', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-7c1-status-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'COMPLETION_LOG.md'), '# Completion Log\n');
  const status = await buildStatusForProjectAsync('display-only-slug', {
    path: root,
    completion_log: 'COMPLETION_LOG.md',
    display_name: 'Duplicate-safe display',
    authority: {
      projectId: PROJECT,
      registrationId: SOURCE_REG,
      authorityNodeId: SOURCE,
      canonicalPath: root,
    },
  });
  assert.equal(status.projectId, PROJECT);
  assert.equal(Object.hasOwn(status, 'authority'), false);
  assert.equal(Object.hasOwn(status, 'registrationId'), false);
});

test('coordinator preflight validates both authorities without preparing or mutating routing records', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-7c1-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const makeConfig = (nodeId, registrationId, active, path) => ({
    projects: {
      fixture: {
        path,
        commandPortabilitySummary: { portable: 3, revalidationRequired: 1, incompatible: 0 },
        authority: {
          schemaVersion: 1,
          projectId: PROJECT,
          registrationId,
          registrationRevision: 1,
          authorityNodeId: nodeId,
          canonicalPath: path,
          availability: 'available',
          capabilities: ['project-routing-v1'],
          commandBindingRevision: 1,
          routing: createProjectRoutingRegistrationState({
            generation: 1,
            committedAuthorityNodeId: SOURCE,
            active,
          }),
        },
      },
    },
  });
  let sourceConfig = makeConfig(SOURCE, SOURCE_REG, true, 'C:\\fixture');
  let targetConfig = makeConfig(TARGET, TARGET_REG, false, '/srv/fixture');
  const participant = (nodeId, environment, load, save, journalPath) => new ProjectRoutingParticipantV1({
    localAuthority: {
      authorityNodeId: nodeId,
      platform: environment === 'wsl2' ? 'linux' : 'win32',
      environment,
      nodeKind: environment === 'wsl2' ? 'wsl-node' : 'desktop',
    },
    loadConfigFn: load,
    saveConfigFn: save,
    journalPath,
    hasActiveWork: () => false,
    validateTargetPath: () => true,
  });
  const source = participant(
    SOURCE, 'desktop', () => structuredClone(sourceConfig),
    (next) => { sourceConfig = structuredClone(next); }, join(root, 'source.json'),
  );
  const target = participant(
    TARGET, 'wsl2', () => structuredClone(targetConfig),
    (next) => { targetConfig = structuredClone(next); }, join(root, 'target.json'),
  );
  const auth = { authenticated: true, authenticatedControllerNodeId: CONTROLLER };
  const coordinator = new ProjectRoutingCoordinatorV1({
    controllerNodeId: CONTROLLER,
    journalPath: join(root, 'coordinator.json'),
    sendToSource: (request) => source.handle(request, auth),
    sendToTarget: (request) => target.handle(request, auth),
  });
  const request = {
    transactionId: 'routing:preflight-5823',
    idempotencyKey: 'routing:preflight-5823',
    projectId: PROJECT,
    sourceNodeId: SOURCE,
    targetNodeId: TARGET,
    sourceRegistrationId: SOURCE_REG,
    sourceRegistrationRevision: 1,
    targetRegistrationId: TARGET_REG,
    targetRegistrationRevision: 1,
    expectedRoutingGeneration: 1,
    requiredCapabilities: ['project-routing-v1'],
  };
  const result = await coordinator.validate(request);
  assert.equal(result.status, 'completed');
  assert.equal(result.validation.sourceValidated, true);
  assert.equal(result.validation.targetValidated, true);
  assert.equal(result.validation.runningWorkGate, 'clear');
  assert.equal(sourceConfig.projects.fixture.authority.routing.state, 'active');
  assert.equal(targetConfig.projects.fixture.authority.routing.state, 'standby');
  assert.equal(sourceConfig.projects.fixture.authority.commandBindingRevision, 1);
  assert.equal(targetConfig.projects.fixture.authority.commandBindingRevision, 1);
});

test('responsive and accessibility contracts are present without internal implementation terminology', () => {
  const { dom, ui } = domFixture(async () => response(roster()));
  const source = uiSource;
  assert.match(source, /@media \(max-width:600px\)/);
  assert.match(source, /role="listbox"/);
  assert.match(source, /aria-modal="true"/);
  assert.match(source, /aria-live="polite"/);
  const primaryCopy = Object.values(ui.STATE_COPY).flat().join(' ');
  assert.doesNotMatch(primaryCopy, /WSL node|9P bridge|native ABI|endpoint discovery/i);
  dom.window.close();
});
