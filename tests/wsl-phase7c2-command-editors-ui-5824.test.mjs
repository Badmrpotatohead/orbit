import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const PROJECT = 'project_11111111-1111-4111-8111-111111111111';
const REGISTRATION = 'registration_22222222-2222-4222-8222-222222222222';
const AUTHORITY = '33333333-3333-4333-8333-333333333333';
const source = readFileSync(new URL('../src/modules/project-command-editors.js', import.meta.url), 'utf8');
const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function response(body, ok = true) {
  return { ok, status: ok ? 200 : 409, json: async () => structuredClone(body) };
}

function projection(overrides = {}) {
  return {
    projectId: PROJECT,
    registrationId: REGISTRATION,
    registrationRevision: 2,
    authorityNodeId: AUTHORITY,
    authorityLabel: 'Linux',
    platform: 'linux',
    environment: 'wsl2',
    routingGeneration: 4,
    routingState: 'active',
    capabilities: ['managed-server-command-editor-v1', 'release-command-editor-v1'],
    ...overrides,
  };
}

function directRecord(role, generation = 1, patch = {}) {
  return {
    generation,
    authority: { nodeId: AUTHORITY, registrationId: REGISTRATION },
    platform: 'linux',
    commandMode: 'exec',
    migrationStatus: 'migrated_exec_active',
    approvalRequired: false,
    disabledReason: null,
    commandRecord: {
      schemaVersion: 1,
      mode: 'exec',
      executable: '/usr/bin/node',
      args: ['', '  ', '雪', '"quoted"', '$(literal)', 'semi;colon'],
      cwd: { base: 'project', relative: '.' },
      environment: {
        inherit: 'orbit-safe-v1',
        set: {
          EMPTY: { kind: 'literal', value: '' },
          REF: { kind: 'secretRef', service: 'fixture/service' },
        },
        unset: ['REMOVE_ME'],
      },
      timeout: { milliseconds: 1000, graceMilliseconds: 50 },
      output: { maxStdoutBytes: 4096, maxStderrBytes: 4096, maxLogBytes: 8192 },
    },
    preservedLegacy: { original: null, sourceDigest: null },
    role,
    policies: {
      cwdPolicy: 'Registered project directory and contained relative paths only',
      environment: 'Orbit safe inherited environment',
    },
    ...patch,
  };
}

function records() {
  return {
    managed: [
      directRecord({ scope: 'managed', serverName: 'web' }),
      directRecord({ scope: 'managed', serverName: 'legacy' }, 3, {
        commandMode: 'legacy',
        migrationStatus: 'edit_required',
        commandRecord: null,
        preservedLegacy: {
          original: 'printf "%s" "$VALUE" | sed "s/x/y/"',
          sourceDigest: 'legacy-digest',
        },
      }),
    ],
    worktree: [directRecord({ scope: 'worktree', name: 'verify' }, 1, { commandRecord: null, migrationStatus: 'disabled' })],
    release: [
      directRecord({ scope: 'target', targetId: 'linux', name: 'build' }),
      directRecord({ scope: 'target', targetId: 'linux', name: 'verify' }),
      directRecord({ scope: 'root', name: 'verify' }),
      directRecord({ scope: 'root', name: 'version' }),
      directRecord({ scope: 'root', name: 'releaseNotes' }),
    ],
  };
}

function harness(overrides = {}) {
  const calls = [];
  const state = records();
  const fetchImpl = overrides.fetchImpl || (async (url, options = {}) => {
    if (url === '/api/nodes') {
      return response({
        nodes: [{ nodeId: AUTHORITY, platform: 'linux', environment: 'wsl2' }],
        projections: { projects: [projection()], tombstones: [] },
      });
    }
    if (url !== '/api/project-operations/v1') throw new Error(`Unexpected URL ${url}`);
    const envelope = JSON.parse(options.body);
    calls.push(envelope);
    if (envelope.operationType === 'managed-command.read') {
      return response({ status: 'completed', data: { records: state.managed } });
    }
    if (envelope.operationType === 'release-command.read') {
      return response({ status: 'completed', data: { records: envelope.payload.role.scope === 'worktree' ? state.worktree : state.release } });
    }
    if (envelope.operationType.endsWith('.write')) {
      if (overrides.writeFailure) return response(overrides.writeFailure, false);
      const family = envelope.operationType.startsWith('managed') ? 'managed' : envelope.payload.role.scope === 'worktree' ? 'worktree' : 'release';
      const role = family === 'managed'
        ? { scope: 'managed', serverName: envelope.payload.serverName }
        : envelope.payload.role;
      const index = state[family].findIndex((entry) => JSON.stringify(entry.role) === JSON.stringify(role));
      const current = state[family][index];
      if (envelope.payload.commandRecord?.mode === 'retain-shell') {
        state[family][index] = {
          ...current,
          generation: current.generation + 1,
          migrationStatus: 'shell_confirmation_required',
          commandMode: 'shell',
          commandRecord: {
            schemaVersion: 1,
            mode: 'shell',
            shell: { family: 'posix-sh' },
            cwd: { base: 'project', relative: '.' },
            environment: { inherit: 'orbit-safe-v1', set: {}, unset: [] },
            timeout: {},
            output: {},
          },
        };
        return response({
          status: 'completed',
          data: { generation: current.generation + 1, importantActionToken: 'approval:single-use' },
        });
      }
      if (envelope.payload.approvalAction) {
        state[family][index] = {
          ...current,
          generation: current.generation + 1,
          migrationStatus: 'migrated_exec_active',
        };
        return response({ status: 'completed', data: { generation: current.generation + 1 } });
      }
      const edit = envelope.payload.commandRecord;
      state[family][index] = {
        ...current,
        generation: current.generation + 1,
        migrationStatus: 'migrated_exec_active',
        commandMode: 'exec',
        commandRecord: {
          schemaVersion: 1,
          mode: 'exec',
          executable: edit.executable,
          args: [...edit.args],
          cwd: { base: 'project', relative: edit.relativeCwd },
          environment: {
            inherit: 'orbit-safe-v1',
            set: Object.fromEntries(edit.environment.set.map((row) => {
              const { name, ...descriptor } = row;
              return [name, descriptor];
            })),
            unset: [...edit.environment.unset],
          },
          timeout: { milliseconds: edit.timeoutMilliseconds, graceMilliseconds: edit.graceMilliseconds },
          output: edit.output,
        },
      };
      return response({ status: 'completed', data: { generation: current.generation + 1 } });
    }
    throw new Error(`Unexpected operation ${envelope.operationType}`);
  });
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  dom.window.fetch = fetchImpl;
  dom.window.eval(source);
  return {
    dom,
    root: dom.window.document.getElementById('root'),
    ui: dom.window.ProjectCommandEditors,
    fetchImpl,
    calls,
    state,
  };
}

async function mount(fixture) {
  return fixture.ui.mount({
    root: fixture.root,
    projectId: PROJECT,
    fetchImpl: fixture.fetchImpl,
  });
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test('production settings surface mounts managed commands and all five release roles from authority operations', async () => {
  const fixture = harness();
  await mount(fixture);
  assert.match(fixture.root.textContent, /Structured commands/);
  assert.equal(fixture.root.querySelectorAll('[data-role-select="managed"] option').length, 2);
  assert.equal(fixture.root.querySelectorAll('[data-role-select="release"] option').length, 5);
  assert.deepEqual(fixture.calls.slice(0, 2).map((call) => call.operationType), [
    'managed-command.read',
    'release-command.read',
  ]);
  assert.ok(fixture.calls.every((call) => call.projectId === PROJECT
    && call.registrationId === REGISTRATION
    && call.intendedAuthorityNodeId === AUTHORITY));
  assert.match(dashboardSource, /id="psm-command-editors"/);
  assert.match(dashboardSource, /modules\/project-command-editors\.js/);
  fixture.dom.window.close();
});

test('every typed migration and target-binding state has distinct accessible copy', () => {
  const fixture = harness();
  for (const state of [
    'migrated_exec_active',
    'shell_confirmation_required',
    'edit_required',
    'invalid_disabled',
    'disabled',
    'revalidation_required',
    'target_binding_changed',
  ]) {
    assert.ok(fixture.ui.STATE_COPY[state], state);
    assert.equal(fixture.ui.STATE_COPY[state].length, 2);
  }
  assert.notEqual(
    fixture.ui.STATE_COPY.shell_confirmation_required[0],
    fixture.ui.STATE_COPY.edit_required[0],
  );
  fixture.dom.window.close();
});

test('a missing release config does not hide authoritative managed-server commands', async () => {
  const base = harness();
  const originalFetch = base.fetchImpl;
  base.fetchImpl = async (url, options = {}) => {
    if (url !== '/api/project-operations/v1') return originalFetch(url, options);
    const envelope = JSON.parse(options.body);
    if (envelope.operationType === 'release-command.read') {
      return response({
        status: 'failed',
        code: 'release_failed',
        error: { code: 'release_failed', message: 'missing' },
      }, false);
    }
    return originalFetch(url, options);
  };
  await mount(base);
  assert.match(base.root.querySelector('[data-family="managed"]').textContent, /web/i);
  assert.equal(base.root.querySelector('[data-family="release"] .pce-error').dataset.errorCode, 'release_failed');
  base.dom.window.close();
});

test('exact argv and typed environment values remain distinct through save and fresh read', async () => {
  const fixture = harness();
  await mount(fixture);
  const controller = fixture.root.__projectCommandEditors;
  const draft = controller.draft('managed');
  assert.deepEqual(Array.from(draft.args), ['', '  ', '雪', '"quoted"', '$(literal)', 'semi;colon']);
  assert.equal(draft.environment.find((row) => row.name === 'EMPTY').value, '');
  fixture.root.querySelector('[data-family="managed"] [data-action="save"]').click();
  await settle();
  const write = fixture.calls.find((call) => call.operationType === 'managed-command.write');
  assert.deepEqual(write.payload.commandRecord.args, ['', '  ', '雪', '"quoted"', '$(literal)', 'semi;colon']);
  assert.deepEqual(write.payload.commandRecord.environment.set.find((row) => row.name === 'REF'), {
    name: 'REF',
    kind: 'secretRef',
    service: 'fixture/service',
  });
  assert.equal(fixture.calls.filter((call) => call.operationType === 'managed-command.read').length, 2);
  assert.match(fixture.root.textContent, /freshly re-read/i);
  fixture.dom.window.close();
});

test('argument add, remove, and reorder controls preserve empty and whitespace-only elements', async () => {
  const fixture = harness();
  await mount(fixture);
  const controller = fixture.root.__projectCommandEditors;
  controller.addArg('managed');
  assert.equal(controller.draft('managed').args.at(-1), '');
  controller.moveArg('managed', 1, -1);
  assert.deepEqual(Array.from(controller.draft('managed').args.slice(0, 2)), ['  ', '']);
  controller.removeArg('managed', 1);
  assert.equal(controller.draft('managed').args[0], '  ');
  assert.ok(fixture.root.querySelector('[aria-label="Move argument 1 down"]'));
  fixture.dom.window.close();
});

test('recoverable generation errors preserve unsaved edits and focus the typed error', async () => {
  const fixture = harness({
    writeFailure: {
      status: 'failed',
      code: 'generation_conflict',
      error: { code: 'generation_conflict', message: 'stale' },
      retryable: true,
    },
  });
  await mount(fixture);
  const input = fixture.root.querySelector('[data-family="managed"] [data-field="executable"]');
  input.value = '/custom/executable';
  fixture.root.querySelector('[data-family="managed"] [data-action="save"]').click();
  await settle();
  assert.equal(fixture.root.__projectCommandEditors.draft('managed').executable, '/custom/executable');
  assert.equal(fixture.root.querySelector('.pce-error').dataset.errorCode, 'generation_conflict');
  assert.equal(fixture.dom.window.document.activeElement, fixture.root.querySelector('.pce-error'));
  fixture.dom.window.close();
});

test('shell retention requires an edit operation and a separate one-use important-action confirmation', async () => {
  const fixture = harness();
  await mount(fixture);
  const select = fixture.root.querySelector('[data-role-select="managed"]');
  select.value = 'managed:legacy';
  select.dispatchEvent(new fixture.dom.window.Event('change', { bubbles: true }));
  const keep = fixture.root.querySelector('[data-family="managed"] [data-action="retain-shell"]');
  keep.click();
  await settle();
  const modal = fixture.dom.window.document.querySelector('.pce-modal');
  assert.ok(modal);
  assert.match(modal.textContent, /single-use/i);
  assert.match(modal.textContent, /POSIX shell/i);
  modal.querySelector('[data-action="approve-shell"]').click();
  await settle();
  const writes = fixture.calls.filter((call) => call.operationType === 'managed-command.write');
  assert.equal(writes.length, 2);
  assert.ok(writes[0].payload.commandRecord);
  assert.equal(writes[0].payload.approvalAction, null);
  assert.equal(writes[1].payload.commandRecord, null);
  assert.equal(writes[1].payload.approvalAction.importantActionToken, 'approval:single-use');
  assert.ok(!writes.some((call) => call.payload.commandRecord && call.payload.approvalAction));
  fixture.dom.window.close();
});

test('validation focuses the first invalid field and routing recovery disables writes without fallback', async () => {
  const fixture = harness();
  await mount(fixture);
  const executable = fixture.root.querySelector('[data-family="managed"] [data-field="executable"]');
  executable.value = '';
  fixture.root.querySelector('[data-family="managed"] [data-action="save"]').click();
  await settle();
  assert.equal(fixture.dom.window.document.activeElement.dataset.field, 'executable');
  assert.equal(fixture.calls.filter((call) => call.operationType.endsWith('.write')).length, 0);
  fixture.root.__projectCommandEditors.projection.routingState = 'recovery_required';
  fixture.root.__projectCommandEditors.render();
  assert.match(fixture.root.textContent, /could not confirm/i);
  assert.ok([...fixture.root.querySelectorAll('[data-action="save"]')].every((button) => button.disabled));
  assert.ok(!fixture.calls.some((call) => JSON.stringify(call).includes('windowsPath')
    || JSON.stringify(call).includes('uncPath')
    || JSON.stringify(call).includes('fallback')));
  fixture.dom.window.close();
});

test('keyboard modal focus trap and narrow responsive rules are present', async () => {
  const fixture = harness();
  await mount(fixture);
  const select = fixture.root.querySelector('[data-role-select="managed"]');
  select.value = 'managed:legacy';
  select.dispatchEvent(new fixture.dom.window.Event('change', { bubbles: true }));
  fixture.root.querySelector('[data-action="retain-shell"]').click();
  await settle();
  const controller = fixture.root.__projectCommandEditors;
  const buttons = [...controller.modal.querySelectorAll('button')];
  buttons.at(-1).focus();
  controller.onModalKeydown({
    key: 'Tab',
    shiftKey: false,
    preventDefault() {},
  });
  assert.equal(fixture.dom.window.document.activeElement, buttons[0]);
  controller.onModalKeydown({ key: 'Escape', preventDefault() {} });
  assert.equal(fixture.dom.window.document.querySelector('.pce-modal'), null);
  assert.match(source, /@media \(max-width:600px\)/);
  assert.match(source, /aria-label="Argument/);
  assert.match(source, /role="alert"/);
  fixture.dom.window.close();
});

test('project settings saves the integration flow test through the verify editor', async () => {
  const fixture = harness();
  try {
    const editor = await mount(fixture);
    const section = fixture.root.querySelector('[data-family="worktree"]');
    section.querySelector('[data-field="executable"]').value = 'npm';
    assert.equal(section.querySelector('[data-field="timeout"]').value, '300000');
    assert.equal(section.querySelector('[data-field="cwd"]'), null);
    editor.draft('worktree').args = ['run', 'test:e2e'];
    await editor.save('worktree');
    const write = fixture.calls.find(call => call.operationType === 'release-command.write');
    assert.equal(write.payload.role.scope, 'worktree');
    assert.deepEqual(write.payload.commandRecord.args, ['run', 'test:e2e']);
    assert.equal(editor.current('worktree').commandRecord.executable, 'npm');
  } finally { fixture.dom.window.close(); }
});
