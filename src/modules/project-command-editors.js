// Phase 7C2 (#5824) — structured managed-server and release command editors.
// Commands remain arrays and typed environment descriptors from input through
// the authenticated project-operation boundary; display strings are never parsed.
(function installProjectCommandEditors(global) {
  'use strict';

  const CAPABILITIES = Object.freeze({
    managed: 'managed-server-command-editor-v1',
    release: 'release-command-editor-v1',
  });
  const STATE_COPY = Object.freeze({
    migrated_exec_active: ['Ready', 'The authority validated this structured command.'],
    shell_confirmation_required: ['Confirmation required', 'Review the advanced shell boundary before this command can run.'],
    edit_required: ['Editing required', 'Convert the preserved value to a direct command or explicitly retain it as a shell command.'],
    invalid_disabled: ['Invalid and disabled', 'Correct the command fields before enabling it.'],
    disabled: ['Disabled', 'This command will not run until it is configured.'],
    revalidation_required: ['Revalidation required', 'The command binding changed and must be validated in this environment.'],
    target_binding_changed: ['Revalidation required', 'The command binding changed and must be validated in this environment.'],
  });
  const ERROR_COPY = Object.freeze({
    capability_unsupported: 'This environment does not support command editing.',
    command_approval_required: 'The shell confirmation expired, changed, or was already used.',
    command_platform_incompatible: 'This command is not compatible with the project environment.',
    command_validation_failed: 'The authority rejected one or more command fields.',
    generation_conflict: 'This command changed elsewhere. Your unsaved edits are preserved.',
    node_offline: 'The project environment is offline. Nothing was saved locally.',
    project_routed_elsewhere: 'The project is assigned to another environment.',
    project_unavailable: 'The project environment is unavailable.',
    protocol_incompatible: 'This Orbit version cannot edit commands in the selected environment.',
    release_failed: 'The authoritative release configuration could not be loaded.',
    routing_conflict: 'The project assignment changed. Refresh before saving.',
    routing_recovery_required: 'Orbit could not confirm the project assignment. Command changes are paused.',
    server_not_found: 'The managed server is no longer registered.',
  });

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[character]));
  }

  function uuid() {
    return global.crypto?.randomUUID?.()
      || `00000000-0000-4000-8000-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}`;
  }

  function roleKey(role) {
    if (role?.scope === 'worktree') return 'worktree:verify';
    if (role?.scope === 'managed') return `managed:${role.serverName}`;
    if (role?.scope === 'target') return `release:target:${role.targetId}:${role.name}`;
    return `release:root:${role?.name}`;
  }

  function roleLabel(role) {
    if (role?.scope === 'worktree') return 'Integration flow test';
    if (role?.scope === 'managed') return role.serverName;
    if (role?.scope === 'target') {
      return `${role.targetId} · ${role.name === 'build' ? 'Target build' : 'Target verify'}`;
    }
    return {
      verify: 'Root verify',
      version: 'Root version',
      releaseNotes: 'Root release notes',
    }[role?.name] || 'Release command';
  }

  function operationError(result) {
    const code = String(result?.code || result?.error?.code || 'command_validation_failed');
    return {
      code,
      message: ERROR_COPY[code] || String(result?.error?.message || 'The command operation failed.'),
      retryable: result?.retryable === true,
      reconcileRequired: result?.reconcileRequired === true,
    };
  }

  function environmentRows(environment = {}) {
    return [
      ...Object.entries(environment.set || {}).map(([name, descriptor]) => ({
        id: uuid(),
        name,
        kind: descriptor?.kind === 'secretRef' ? 'secretRef' : 'literal',
        value: descriptor?.kind === 'literal' ? String(descriptor.value ?? '') : '',
        service: descriptor?.kind === 'secretRef' ? String(descriptor.service || '') : '',
        field: descriptor?.kind === 'secretRef' ? String(descriptor.field || '') : '',
      })),
      ...(Array.isArray(environment.unset) ? environment.unset : []).map((name) => ({
        id: uuid(), name, kind: 'unset', value: '', service: '', field: '',
      })),
    ];
  }

  function draftFromRecord(record) {
    const spec = record?.commandRecord;
    return {
      mode: spec?.mode === 'exec' || record?.role?.scope === 'worktree' ? 'exec' : 'legacy',
      executable: spec?.mode === 'exec' ? String(spec.executable || '') : '',
      args: spec?.mode === 'exec' && Array.isArray(spec.args) ? [...spec.args] : [],
      relativeCwd: spec?.cwd?.relative || '.',
      environment: environmentRows(spec?.environment),
      timeoutMilliseconds: Number(spec?.timeout?.milliseconds) || (record?.role?.scope === 'worktree' ? 300_000 : 1_800_000),
      graceMilliseconds: Number(spec?.timeout?.graceMilliseconds) || 5_000,
      maxStdoutBytes: Number(spec?.output?.maxStdoutBytes) || 131_072,
      maxStderrBytes: Number(spec?.output?.maxStderrBytes) || 131_072,
      maxLogBytes: Number(spec?.output?.maxLogBytes) || 8_388_608,
    };
  }

  function structuredRecord(draft) {
    const set = [];
    const unset = [];
    for (const row of draft.environment) {
      if (row.kind === 'unset') unset.push(row.name);
      else if (row.kind === 'secretRef') {
        set.push({
          name: row.name,
          kind: 'secretRef',
          service: row.service,
          ...(row.field ? { field: row.field } : {}),
        });
      } else set.push({ name: row.name, kind: 'literal', value: row.value });
    }
    return {
      editorVersion: 1,
      mode: 'exec',
      executable: draft.executable,
      args: [...draft.args],
      relativeCwd: draft.relativeCwd,
      environment: { inherit: 'orbit-safe-v1', set, unset },
      timeoutMilliseconds: Number(draft.timeoutMilliseconds),
      graceMilliseconds: Number(draft.graceMilliseconds),
      output: {
        maxStdoutBytes: Number(draft.maxStdoutBytes),
        maxStderrBytes: Number(draft.maxStderrBytes),
        maxLogBytes: Number(draft.maxLogBytes),
      },
    };
  }

  function projectionFromNodes(payload, projectId) {
    const projection = payload?.projections || payload?.projection || {};
    return [...(projection.projects || []), ...(projection.tombstones || [])]
      .find((entry) => entry?.projectId === projectId) || null;
  }

  function styles() {
    if (!global.document || global.document.getElementById('pce-styles')) return;
    const sheet = global.document.createElement('style');
    sheet.id = 'pce-styles';
    sheet.textContent = `
      .pce { display:flex; flex-direction:column; gap:12px; padding:13px; border:1px solid var(--parchment-border); border-radius:10px; background:rgba(255,255,255,.58); }
      .pce h3,.pce h4 { margin:0; color:var(--parchment-text-high); }
      .pce h3 { font-size:13px; } .pce h4 { font-size:12px; }
      .pce-copy { margin:3px 0 0; color:#7F725D; font-size:11px; line-height:1.45; }
      .pce-group { display:flex; flex-direction:column; gap:9px; padding:10px; border:1px solid var(--parchment-border); border-radius:9px; background:var(--parchment-surface); }
      .pce-select,.pce-input { width:100%; min-height:36px; padding:7px 9px; border:1px solid #C9BB9D; border-radius:7px; background:var(--parchment-surface); color:var(--parchment-text-high); font:11.5px/1.35 inherit; }
      .pce-input.mono,.pce-select { font-family:'Geist Mono',ui-monospace,monospace; }
      .pce-input:focus,.pce-select:focus,.pce button:focus-visible { outline:2px solid #9C6428; outline-offset:1px; }
      .pce-label { display:flex; flex-direction:column; gap:4px; color:var(--parchment-text); font-size:10.5px; font-weight:650; }
      .pce-state { display:flex; align-items:flex-start; justify-content:space-between; gap:10px; padding:8px 9px; border-radius:7px; background:#F7F1E4; }
      .pce-badge { white-space:nowrap; color:var(--parchment-amber); font-size:10px; font-weight:700; }
      .pce-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; }
      .pce-args,.pce-env { display:flex; flex-direction:column; gap:6px; }
      .pce-row { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:6px; align-items:center; }
      .pce-env-row { display:grid; grid-template-columns:minmax(90px,.7fr) minmax(100px,.6fr) minmax(0,1.2fr) auto; gap:6px; align-items:center; }
      .pce-row-actions { display:flex; gap:4px; }
      .pce-btn { min-height:34px; padding:7px 11px; border:1px solid var(--parchment-amber); border-radius:7px; background:var(--parchment-amber); color:#fff; cursor:pointer; font:650 11px/1 inherit; }
      .pce-btn.secondary { background:var(--parchment-surface); color:var(--parchment-text); border-color:#C9BB9D; }
      .pce-btn.danger { background:var(--parchment-surface); color:#8E2F2F; border-color:#D8A8A2; }
      .pce-btn:disabled,.pce-input:disabled,.pce-select:disabled { opacity:.48; cursor:not-allowed; }
      .pce-actions { display:flex; flex-wrap:wrap; gap:7px; }
      .pce-legacy { padding:8px; border-radius:7px; background:var(--parchment-text-high); color:#F6EEDB; white-space:pre-wrap; overflow-wrap:anywhere; font:10.5px/1.5 'Geist Mono',ui-monospace,monospace; }
      .pce-policies { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:6px; }
      .pce-policy { padding:8px; border-radius:7px; background:var(--parchment-surface-low); color:#615541; font-size:10.5px; line-height:1.4; }
      .pce-error { padding:9px; border:1px solid #D8A8A2; border-radius:7px; background:#FFF4F1; color:#8E2F2F; font-size:11px; }
      .pce-modal-backdrop { position:fixed; inset:0; z-index:12000; display:grid; place-items:center; padding:14px; background:rgba(42,33,23,.58); }
      .pce-modal { width:min(500px,100%); max-height:calc(100vh - 28px); overflow:auto; border:1px solid #C9BB9D; border-radius:13px; background:#F7F1E4; box-shadow:0 24px 70px rgba(42,33,23,.3); }
      .pce-modal > * { padding:14px 16px; } .pce-modal header { border-bottom:1px solid var(--parchment-border); } .pce-modal footer { display:flex; justify-content:flex-end; gap:8px; border-top:1px solid var(--parchment-border); }
      .pce-live { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); }
      @media (max-width:600px) {
        .pce-grid,.pce-policies { grid-template-columns:1fr; }
        .pce-env-row { grid-template-columns:1fr 1fr; }
        .pce-env-row .pce-env-value { grid-column:1 / -1; }
        .pce-actions .pce-btn { flex:1 1 140px; }
        .pce-modal-backdrop { align-items:end; padding:8px; }
        .pce-modal { width:100%; border-radius:13px 13px 7px 7px; }
      }
    `;
    global.document.head.appendChild(sheet);
  }

  class ProjectCommandEditorsController {
    constructor({ root, projectId, fetchImpl }) {
      this.root = root;
      this.projectId = projectId;
      this.fetchImpl = fetchImpl || global.fetch?.bind(global);
      this.projection = null;
      this.node = null;
      this.records = { managed: [], release: [], worktree: [] };
      this.familyErrors = { managed: null, release: null, worktree: null };
      this.selected = { managed: null, release: null, worktree: null };
      this.drafts = new Map();
      this.error = null;
      this.loading = true;
      this.writeActive = false;
      this.liveMessage = '';
      this.modal = null;
      this.modalReturnFocus = null;
    }

    blocked() {
      return this.writeActive
        || global.ProjectRoutingUI?.isMutationBlocked?.(this.projectId, 'command-configuration')
        || this.projection?.routingState === 'recovery_required';
    }

    async init() {
      styles();
      global.document?.addEventListener?.('orbit:project-routing-lock', (event) => {
        if (event.detail?.projectId === this.projectId) this.render();
      });
      try {
        const response = await this.fetchImpl('/api/nodes', { cache: 'no-store' });
        const payload = await response.json();
        this.projection = projectionFromNodes(payload, this.projectId);
        this.node = (payload.nodes || []).find((entry) => (
          entry?.nodeId === this.projection?.authorityNodeId
          || entry?.stableNodeId === this.projection?.authorityNodeId
        )) || null;
        if (!this.projection) throw operationError({ code: 'project_unavailable' });
        await this.refresh();
      } catch (error) {
        this.error = error?.code ? error : operationError(error);
      }
      this.loading = false;
      this.render();
      return this;
    }

    envelope(operationType, payload, idempotencyId = uuid()) {
      const capability = operationType.startsWith('managed-') ? CAPABILITIES.managed : CAPABILITIES.release;
      return {
        envelopeVersion: 1,
        requestId: uuid(),
        idempotencyId,
        projectId: this.projection.projectId,
        registrationId: this.projection.registrationId,
        expectedRegistrationRevision: Number(this.projection.registrationRevision),
        expectedRoutingGeneration: Number(this.projection.routingGeneration || 1),
        intendedAuthorityNodeId: this.projection.authorityNodeId,
        requiredCapability: capability,
        protocolMin: 1,
        protocolMax: 1,
        capabilityVersion: 1,
        operationType,
        payload,
      };
    }

    async invoke(operationType, payload, idempotencyId) {
      const response = await this.fetchImpl('/api/project-operations/v1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(this.envelope(operationType, payload, idempotencyId)),
      });
      const result = await response.json();
      if (!response.ok || result.status !== 'completed') throw operationError(result);
      return result.data || {};
    }

    async refresh() {
      const [managed, release, worktree] = await Promise.allSettled([
        this.invoke('managed-command.read', { serverName: '*' }),
        this.invoke('release-command.read', { role: { scope: 'all', name: 'all' } }),
        this.invoke('release-command.read', { role: { scope: 'worktree', name: 'verify' } }),
      ]);
      for (const [family, result] of [['managed', managed], ['release', release], ['worktree', worktree]]) {
        if (result.status === 'fulfilled') {
          this.records[family] = Array.isArray(result.value.records) ? result.value.records : [];
          this.familyErrors[family] = null;
        } else {
          this.familyErrors[family] = result.reason?.code ? result.reason : operationError(result.reason);
        }
      }
      if (managed.status === 'rejected' && release.status === 'rejected' && worktree.status === 'rejected') throw managed.reason;
      for (const family of ['managed', 'release', 'worktree']) {
        if (!this.selected[family] || !this.records[family].some((record) => roleKey(record.role) === this.selected[family])) {
          this.selected[family] = this.records[family][0] ? roleKey(this.records[family][0].role) : null;
        }
        for (const record of this.records[family]) {
          const key = roleKey(record.role);
          if (!this.drafts.has(key)) this.drafts.set(key, draftFromRecord(record));
        }
      }
    }

    current(family) {
      return this.records[family].find((record) => roleKey(record.role) === this.selected[family]) || null;
    }

    draft(family) {
      const record = this.current(family);
      return record ? this.drafts.get(roleKey(record.role)) : null;
    }

    select(family, key) {
      this.selected[family] = key;
      this.error = null;
      this.render();
    }

    convert(family) {
      const record = this.current(family);
      if (!record || this.blocked()) return;
      this.drafts.set(roleKey(record.role), {
        ...draftFromRecord(null),
        mode: 'exec',
        timeoutMilliseconds: this.draft(family)?.timeoutMilliseconds || (family === 'managed' ? 86_400_000 : 1_800_000),
      });
      this.render();
      this.root.querySelector(`[data-family="${family}"] [data-field="executable"]`)?.focus();
    }

    validate(family) {
      const draft = this.draft(family);
      if (family !== 'worktree' && !draft?.executable?.trim()) return { field: 'executable', message: 'Enter one executable.' };
      for (const row of draft.environment) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.name)) return { field: `env-name:${row.id}`, message: 'Enter a valid environment name.' };
        if (row.kind === 'secretRef' && !row.service.trim()) return { field: `env-value:${row.id}`, message: 'Choose a secure reference.' };
      }
      return null;
    }

    syncDraftFromDom(family) {
      const draft = this.draft(family);
      const section = this.root.querySelector(`[data-family="${family}"]`);
      if (!draft || !section) return;
      draft.executable = section.querySelector('[data-field="executable"]')?.value ?? draft.executable;
      draft.relativeCwd = section.querySelector('[data-field="cwd"]')?.value ?? draft.relativeCwd;
      draft.timeoutMilliseconds = section.querySelector('[data-field="timeout"]')?.value ?? draft.timeoutMilliseconds;
      draft.maxStdoutBytes = section.querySelector('[data-field="stdout"]')?.value ?? draft.maxStdoutBytes;
      draft.maxStderrBytes = section.querySelector('[data-field="stderr"]')?.value ?? draft.maxStderrBytes;
      draft.maxLogBytes = section.querySelector('[data-field="log"]')?.value ?? draft.maxLogBytes;
      section.querySelectorAll('[data-arg-index]').forEach((input) => {
        draft.args[Number(input.dataset.argIndex)] = input.value;
      });
      for (const row of draft.environment) {
        row.name = section.querySelector(`[data-field="env-name:${row.id}"]`)?.value ?? row.name;
        row.kind = section.querySelector(`[data-env-kind="${row.id}"]`)?.value ?? row.kind;
        const value = section.querySelector(`[data-field="env-value:${row.id}"]`)?.value ?? '';
        if (row.kind === 'literal') row.value = value;
        else if (row.kind === 'secretRef') row.service = value;
      }
    }

    async save(family) {
      if (this.blocked()) return;
      this.syncDraftFromDom(family);
      const invalid = this.validate(family);
      if (invalid) {
        this.error = { code: 'command_validation_failed', message: invalid.message };
        this.render();
        this.root.querySelector(`[data-family="${family}"] [data-field="${invalid.field}"]`)?.focus();
        return;
      }
      const record = this.current(family);
      this.writeActive = true;
      this.error = null;
      this.render();
      try {
        const draft = this.draft(family);
        const commandRecord = family === 'worktree' && !draft.executable.trim()
          ? { editorVersion: 1, mode: 'disabled' } : structuredRecord(draft);
        await this.write(family, record, { commandRecord, approvalAction: null });
        this.drafts.delete(roleKey(record.role));
        await this.refresh();
        this.liveMessage = `${roleLabel(record.role)} saved and freshly re-read.`;
      } catch (error) {
        this.error = error?.code ? error : operationError(error);
      } finally {
        this.writeActive = false;
        this.render();
        if (this.error) this.root.querySelector('.pce-error')?.focus();
      }
    }

    async retainShell(family, returnFocus) {
      if (this.blocked()) return;
      const record = this.current(family);
      this.writeActive = true;
      this.error = null;
      this.render();
      try {
        const result = await this.write(family, record, {
          commandRecord: {
            editorVersion: 1,
            mode: 'retain-shell',
            shellFamily: record.platform === 'win32' ? 'powershell' : 'posix-sh',
            sourceDigest: record.preservedLegacy?.sourceDigest || null,
          },
          approvalAction: null,
        });
        this.drafts.delete(roleKey(record.role));
        await this.refresh();
        this.openApproval(family, result.importantActionToken, returnFocus);
      } catch (error) {
        this.error = error?.code ? error : operationError(error);
      } finally {
        this.writeActive = false;
        this.render();
        if (this.error) this.root.querySelector('.pce-error')?.focus();
      }
    }

    async approveShell(family, token) {
      if (!token || this.blocked()) return;
      const record = this.current(family);
      this.writeActive = true;
      this.modal?.querySelector('[data-action="approve-shell"]')?.setAttribute('disabled', '');
      try {
        await this.write(family, record, {
          commandRecord: null,
          approvalAction: { action: 'approve_shell', importantActionToken: token },
        });
        this.closeApproval(false);
        this.drafts.delete(roleKey(record.role));
        await this.refresh();
        this.liveMessage = `${roleLabel(record.role)} shell command confirmed once and freshly re-read.`;
        this.error = null;
      } catch (error) {
        this.error = error?.code ? error : operationError(error);
        this.closeApproval(false);
      } finally {
        this.writeActive = false;
        this.render();
        if (this.error) this.root.querySelector('.pce-error')?.focus();
      }
    }

    async write(family, record, patch) {
      const operationType = family === 'managed' ? 'managed-command.write' : 'release-command.write';
      const payload = family === 'managed'
        ? { serverName: record.role.serverName, expectedGeneration: record.generation, ...patch }
        : { role: record.role, expectedGeneration: record.generation, ...patch };
      return this.invoke(operationType, payload);
    }

    addArg(family) {
      this.syncDraftFromDom(family);
      this.draft(family).args.push('');
      this.render();
      const args = this.root.querySelectorAll(`[data-family="${family}"] [data-arg-index]`);
      args[args.length - 1]?.focus();
    }

    moveArg(family, index, delta) {
      this.syncDraftFromDom(family);
      const args = this.draft(family).args;
      const target = index + delta;
      if (target < 0 || target >= args.length) return;
      [args[index], args[target]] = [args[target], args[index]];
      this.render();
      this.root.querySelector(`[data-family="${family}"] [data-arg-index="${target}"]`)?.focus();
    }

    removeArg(family, index) {
      this.syncDraftFromDom(family);
      this.draft(family).args.splice(index, 1);
      this.render();
    }

    addEnvironment(family, kind) {
      this.syncDraftFromDom(family);
      this.draft(family).environment.push({
        id: uuid(), name: '', kind, value: '', service: '', field: '',
      });
      this.render();
      const rows = this.root.querySelectorAll(`[data-family="${family}"] [data-env-name]`);
      rows[rows.length - 1]?.focus();
    }

    removeEnvironment(family, id) {
      this.syncDraftFromDom(family);
      const draft = this.draft(family);
      draft.environment = draft.environment.filter((row) => row.id !== id);
      this.render();
    }

    openApproval(family, token, returnFocus) {
      if (!token) {
        this.error = operationError({ code: 'command_approval_required' });
        return;
      }
      const record = this.current(family);
      const shellFamily = record.commandRecord?.shell?.family
        || (record.platform === 'win32' ? 'powershell' : 'posix-sh');
      const shellLabel = {
        'posix-sh': 'POSIX shell',
        powershell: 'PowerShell',
        cmd: 'Windows command shell',
      }[shellFamily] || shellFamily;
      this.modalReturnFocus = returnFocus || global.document.activeElement;
      const modal = global.document.createElement('div');
      modal.className = 'pce-modal-backdrop';
      modal.innerHTML = `<div class="pce-modal" role="dialog" aria-modal="true" aria-labelledby="pce-approval-title">
        <header><h3 id="pce-approval-title">Confirm advanced shell command</h3></header>
        <div>
          <p class="pce-copy">The ${esc(shellLabel)} interpreter on ${esc(record.platform || 'the project environment')} will interpret the preserved command. Shell syntax can start other programs and redirect input or output.</p>
          <p class="pce-copy">This confirmation is single-use and is bound to this command, project registration, environment, role, generation, and command binding. Any edit or reassignment clears it.</p>
        </div>
        <footer><button type="button" class="pce-btn secondary" data-action="cancel-approval">Cancel</button>
          <button type="button" class="pce-btn danger" data-action="approve-shell">Confirm shell command once</button></footer>
      </div>`;
      global.document.body.appendChild(modal);
      this.modal = modal;
      modal.querySelector('[data-action="cancel-approval"]')?.addEventListener('click', () => this.closeApproval());
      modal.querySelector('[data-action="approve-shell"]')?.addEventListener('click', () => this.approveShell(family, token));
      modal.querySelector('.pce-modal')?.addEventListener('keydown', (event) => this.onModalKeydown(event));
      modal.querySelector('[data-action="cancel-approval"]')?.focus();
    }

    onModalKeydown(event) {
      if (event.key === 'Escape' && !this.writeActive) {
        event.preventDefault();
        this.closeApproval();
        return;
      }
      if (event.key !== 'Tab') return;
      const buttons = [...this.modal.querySelectorAll('button:not(:disabled)')];
      const index = buttons.indexOf(global.document.activeElement);
      if (!event.shiftKey && index === buttons.length - 1) {
        event.preventDefault();
        buttons[0]?.focus();
      } else if (event.shiftKey && index <= 0) {
        event.preventDefault();
        buttons[buttons.length - 1]?.focus();
      }
    }

    closeApproval(restore = true) {
      this.modal?.remove();
      this.modal = null;
      if (restore) this.modalReturnFocus?.focus?.();
    }

    renderRecord(family) {
      const record = this.current(family);
      const draft = this.draft(family);
      if (!record || !draft) {
        const error = this.familyErrors[family];
        return error
          ? `<div class="pce-error" role="alert" data-error-code="${esc(error.code)}">${esc(error.message)}</div>`
          : '<p class="pce-copy">No commands are registered for this section.</p>';
      }
      const state = STATE_COPY[record.migrationStatus] || STATE_COPY.invalid_disabled;
      const blocked = this.blocked();
      const direct = draft.mode === 'exec';
      const legacy = record.preservedLegacy?.original;
      const options = this.records[family].map((entry) => `<option value="${esc(roleKey(entry.role))}" ${roleKey(entry.role) === this.selected[family] ? 'selected' : ''}>${esc(roleLabel(entry.role))}</option>`).join('');
      const args = draft.args.map((argument, index) => `<div class="pce-row">
        <label class="pce-label"><span class="pce-live">Argument ${index + 1}</span><input class="pce-input mono" data-arg-index="${index}" value="${esc(argument)}" aria-label="Argument ${index + 1}" ${blocked ? 'disabled' : ''}></label>
        <div class="pce-row-actions"><button type="button" class="pce-btn secondary" data-action="arg-up" data-index="${index}" aria-label="Move argument ${index + 1} up" ${blocked || index === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" class="pce-btn secondary" data-action="arg-down" data-index="${index}" aria-label="Move argument ${index + 1} down" ${blocked || index === draft.args.length - 1 ? 'disabled' : ''}>↓</button>
          <button type="button" class="pce-btn secondary" data-action="arg-remove" data-index="${index}" aria-label="Remove argument ${index + 1}" ${blocked ? 'disabled' : ''}>Remove</button></div>
      </div>`).join('');
      const environment = draft.environment.map((row) => {
        const value = row.kind === 'literal' ? row.value : row.kind === 'secretRef' ? row.service : '';
        const placeholder = row.kind === 'secretRef' ? 'Secure reference name' : row.kind === 'literal' ? 'Literal value' : 'No value';
        return `<div class="pce-env-row">
          <input class="pce-input mono" data-env-name data-field="env-name:${esc(row.id)}" value="${esc(row.name)}" aria-label="Environment name" ${blocked ? 'disabled' : ''}>
          <select class="pce-select" data-env-kind="${esc(row.id)}" aria-label="Environment entry type" ${blocked ? 'disabled' : ''}>
            <option value="literal" ${row.kind === 'literal' ? 'selected' : ''}>Literal value</option>
            <option value="secretRef" ${row.kind === 'secretRef' ? 'selected' : ''}>Secure reference</option>
            <option value="unset" ${row.kind === 'unset' ? 'selected' : ''}>Unset name</option>
          </select>
          <input class="pce-input mono pce-env-value" data-field="env-value:${esc(row.id)}" value="${esc(value)}" placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}" ${blocked || row.kind === 'unset' ? 'disabled' : ''}>
          <button type="button" class="pce-btn secondary" data-action="env-remove" data-row-id="${esc(row.id)}" aria-label="Remove environment entry" ${blocked ? 'disabled' : ''}>Remove</button>
        </div>`;
      }).join('');
      return `
        ${family === 'worktree' ? '' : `<label class="pce-label">Command role<select class="pce-select" data-role-select="${family}" ${blocked ? 'disabled' : ''}>${options}</select></label>`}
        <div class="pce-state"><div><h4>${esc(state[0])}</h4><p class="pce-copy">${esc(state[1])}</p></div><span class="pce-badge">${esc(record.commandMode || 'legacy')}</span></div>
        ${legacy != null ? `<div><span class="pce-label">Preserved original value</span><div class="pce-legacy" aria-label="Preserved original command">${esc(legacy)}</div></div>` : ''}
        ${!direct ? `<div class="pce-actions">
          <button type="button" class="pce-btn" data-action="convert" ${blocked ? 'disabled' : ''}>Convert to direct command</button>
          ${legacy != null ? `<button type="button" class="pce-btn secondary" data-action="retain-shell" ${blocked ? 'disabled' : ''}>Keep as shell command</button>` : ''}
        </div>` : `
          <label class="pce-label">Executable<input class="pce-input mono" data-field="executable" value="${esc(draft.executable)}" autocomplete="off" ${blocked ? 'disabled' : ''}></label>
          <div><div class="pce-label">Ordered arguments</div><div class="pce-args">${args || '<p class="pce-copy">No arguments. Empty arguments can be added and are preserved.</p>'}</div>
            <button type="button" class="pce-btn secondary" data-action="arg-add" ${blocked ? 'disabled' : ''}>Add argument</button></div>
          ${family === 'worktree' ? '' : `<div><div class="pce-label">Environment entries</div><div class="pce-env">${environment || '<p class="pce-copy">No environment changes.</p>'}</div>
            <div class="pce-actions"><button type="button" class="pce-btn secondary" data-action="env-add" data-kind="literal" ${blocked ? 'disabled' : ''}>Add literal</button>
              <button type="button" class="pce-btn secondary" data-action="env-add" data-kind="secretRef" ${blocked ? 'disabled' : ''}>Add secure reference</button>
              <button type="button" class="pce-btn secondary" data-action="env-add" data-kind="unset" ${blocked ? 'disabled' : ''}>Add unset name</button></div></div>`}
          <div class="pce-grid">
            ${family === 'worktree' ? '' : `<label class="pce-label">Relative working directory<input class="pce-input mono" data-field="cwd" value="${esc(draft.relativeCwd)}" ${blocked ? 'disabled' : ''}></label>`}
            <label class="pce-label">Timeout (milliseconds)<input class="pce-input mono" type="number" min="100" max="86400000" data-field="timeout" value="${esc(draft.timeoutMilliseconds)}" ${blocked ? 'disabled' : ''}></label>
            ${family === 'worktree' ? '' : `<label class="pce-label">Standard output limit<input class="pce-input mono" type="number" min="1024" max="16777216" data-field="stdout" value="${esc(draft.maxStdoutBytes)}" ${blocked ? 'disabled' : ''}></label>
            <label class="pce-label">Error output limit<input class="pce-input mono" type="number" min="1024" max="16777216" data-field="stderr" value="${esc(draft.maxStderrBytes)}" ${blocked ? 'disabled' : ''}></label>
            <label class="pce-label">Log limit<input class="pce-input mono" type="number" min="1024" max="67108864" data-field="log" value="${esc(draft.maxLogBytes)}" ${blocked ? 'disabled' : ''}></label>`}
          </div>
          <div class="pce-actions"><button type="button" class="pce-btn" data-action="save" ${blocked ? 'disabled' : ''}>Save structured command</button></div>`}
        ${family === 'worktree' ? '' : `<div class="pce-policies"><div class="pce-policy"><strong>Authority and platform</strong><br>Inherited from ${esc(record.platform || 'the project environment')}; not editable here.</div>
          <div class="pce-policy"><strong>Working directory</strong><br>${esc(record.policies?.cwdPolicy || 'Registered project paths only')}</div>
          <div class="pce-policy"><strong>Environment</strong><br>${esc(record.policies?.environment || 'Orbit safe inherited environment')}</div></div>`}`;
    }

    bindFamily(family) {
      const section = this.root.querySelector(`[data-family="${family}"]`);
      if (!section) return;
      section.querySelector(`[data-role-select="${family}"]`)?.addEventListener('change', (event) => {
        this.syncDraftFromDom(family);
        this.select(family, event.target.value);
      });
      section.querySelector('[data-action="convert"]')?.addEventListener('click', () => this.convert(family));
      section.querySelector('[data-action="retain-shell"]')?.addEventListener('click', (event) => this.retainShell(family, event.currentTarget));
      section.querySelector('[data-action="save"]')?.addEventListener('click', () => this.save(family));
      section.querySelector('[data-action="arg-add"]')?.addEventListener('click', () => this.addArg(family));
      section.querySelectorAll('[data-action="arg-up"]').forEach((button) => button.addEventListener('click', () => this.moveArg(family, Number(button.dataset.index), -1)));
      section.querySelectorAll('[data-action="arg-down"]').forEach((button) => button.addEventListener('click', () => this.moveArg(family, Number(button.dataset.index), 1)));
      section.querySelectorAll('[data-action="arg-remove"]').forEach((button) => button.addEventListener('click', () => this.removeArg(family, Number(button.dataset.index))));
      section.querySelectorAll('[data-action="env-add"]').forEach((button) => button.addEventListener('click', () => this.addEnvironment(family, button.dataset.kind)));
      section.querySelectorAll('[data-action="env-remove"]').forEach((button) => button.addEventListener('click', () => this.removeEnvironment(family, button.dataset.rowId)));
      section.querySelectorAll('[data-env-kind]').forEach((select) => select.addEventListener('change', () => {
        this.syncDraftFromDom(family);
        this.render();
      }));
    }

    render() {
      if (!this.root) return;
      const recovery = this.projection?.routingState === 'recovery_required';
      this.root.innerHTML = `<section class="pce" aria-labelledby="pce-heading">
        <div><h3 id="pce-heading">Structured commands</h3><p class="pce-copy">Edit exact executables, ordered arguments, and environment policies on the project authority.</p></div>
        ${this.loading ? '<p class="pce-copy" role="status">Loading authoritative command records…</p>' : ''}
        ${recovery ? `<div class="pce-error" role="alert">Orbit could not confirm the project assignment. Command changes are paused until reconciliation completes.</div>` : ''}
        ${this.error ? `<div class="pce-error" role="alert" tabindex="-1" data-error-code="${esc(this.error.code)}">${esc(this.error.message)}</div>` : ''}
        ${!this.loading ? `<section class="pce-group" data-family="managed" aria-labelledby="pce-managed-title"><div><h4 id="pce-managed-title">Managed servers</h4><p class="pce-copy">Commands used to start and restart project servers.</p></div>${this.renderRecord('managed')}</section>
          <section class="pce-group" data-family="release" aria-labelledby="pce-release-title"><div><h4 id="pce-release-title">Release commands</h4><p class="pce-copy">Target build, target verify, root verify, root version, and root release-notes roles.</p></div>${this.renderRecord('release')}</section>
          <section class="pce-group" data-family="worktree" aria-labelledby="pce-worktree-title"><div><h4 id="pce-worktree-title">Integration flow test</h4><p class="pce-copy">Orbit runs this command before accepting an integration. Clear the executable and save to disable it.</p></div>${this.renderRecord('worktree')}</section>` : ''}
        <div class="pce-live" aria-live="polite" aria-atomic="true">${esc(this.liveMessage)}</div>
      </section>`;
      this.bindFamily('managed');
      this.bindFamily('release');
      this.bindFamily('worktree');
    }
  }

  async function mount(options = {}) {
    const root = typeof options.root === 'string'
      ? global.document?.querySelector?.(options.root)
      : options.root;
    if (!root) return null;
    const controller = new ProjectCommandEditorsController({ ...options, root });
    root.__projectCommandEditors = controller;
    return controller.init();
  }

  global.ProjectCommandEditors = Object.freeze({
    CAPABILITIES,
    STATE_COPY,
    ERROR_COPY,
    draftFromRecord,
    structuredRecord,
    roleKey,
    roleLabel,
    operationError,
    ProjectCommandEditorsController,
    mount,
  });
}(typeof window !== 'undefined' ? window : globalThis));
