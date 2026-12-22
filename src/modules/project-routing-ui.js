// Phase 7C1 (#5823) — project execution-environment selection and reroute UI.
// This controller consumes structured roster/projection identities only. It
// never treats labels, slugs, paths, or rendered copy as routing authority.
(function installProjectRoutingUi(global) {
  'use strict';

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const PROJECT_ID_RE = /^project_[0-9a-f-]{36}$/i;
  const REQUIRED_ROUTING_CAPABILITY = 'project-routing-v1';
  const MUTATION_FAMILIES = Object.freeze([
    'environment-selection',
    'project-settings',
    'path-settings',
    'command-configuration',
    'queue-launch',
    'git-write',
    'server-transition',
    'release-build',
  ]);
  const activeLocks = new Map();

  const STATE_COPY = Object.freeze({
    ready: ['Linux connection ready', 'This environment can run the project.', 'ready'],
    offline: ['Linux environment offline', 'Reconnect this environment before assigning the project.', 'offline'],
    unavailable: ['Linux unavailable on this PC', 'A supported Linux environment is not available.', 'unavailable'],
    helper_stopped: ['Linux helper stopped', 'Start Orbit in this environment, then try again.', 'helper_stopped'],
    incompatible: ['Incompatible environment', 'This environment cannot safely run this project.', 'incompatible'],
    setup_required: ['Setup required', 'Finish setup in this environment before selecting it.', 'setup_required'],
    credentials_locked: ['Credentials locked', 'Unlock stored credentials in this environment.', 'credentials_locked'],
    update_required: ['Linux helper update required', 'Update this environment before assigning the project.', 'update_required'],
    cli_missing: ['Required CLI missing', 'Install the required CLI in this environment.', 'cli_missing'],
    cli_auth_required: ['CLI authentication required', 'Sign in to the required CLI in this environment.', 'cli_not_authenticated'],
    project_unregistered: ['Project unregistered', 'Register this project in the selected environment first.', 'project_unregistered'],
    assigned_elsewhere: ['Project assigned elsewhere', 'The project is currently assigned to another environment.', 'project_routed_elsewhere'],
    recovery_required: ['Assignment recovery required', 'Orbit could not confirm the project assignment. Execution is paused.', 'routing_recovery_required'],
  });

  const ERROR_COPY = Object.freeze({
    authentication_failed: 'Orbit could not authenticate the selected environment.',
    capability_unsupported: 'The selected environment does not support every required project operation.',
    cli_missing: 'A required CLI is not installed in the selected environment.',
    cli_not_authenticated: 'A required CLI needs authentication in the selected environment.',
    credentials_locked: 'Required credentials are locked in the selected environment.',
    node_offline: 'The selected environment is offline.',
    project_routed_elsewhere: 'The project is assigned to another environment.',
    project_unavailable: 'The project is temporarily unavailable.',
    project_unregistered: 'This project is not registered in the selected environment.',
    protocol_incompatible: 'This Orbit version cannot work with the selected environment.',
    routing_active_work: 'Running project work must finish or be cancelled before changing environments.',
    routing_conflict: 'The project assignment changed. Refresh the environments and try again.',
    routing_recovery_required: 'Orbit could not confirm the project assignment. Execution is paused for recovery.',
    unsafe_native_path: 'Orbit refused the selected project registration because its location is invalid.',
    update_required: 'The selected environment needs an Orbit update.',
  });

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[character]));
  }

  function stableNodeId(value) {
    const nodeId = String(value || '').trim().toLowerCase();
    return UUID_RE.test(nodeId) ? nodeId : null;
  }

  function shortNodeId(value) {
    const nodeId = stableNodeId(value);
    return nodeId ? `${nodeId.slice(0, 8)}…${nodeId.slice(-4)}` : 'identity unavailable';
  }

  function platformDescription(node) {
    const platform = String(node?.platform || '').toLowerCase();
    const environment = String(node?.environment || '').toLowerCase();
    const distro = String(node?.distroName || node?.distribution || '').trim();
    if (environment === 'wsl2') return distro ? `${distro} · Linux` : 'Linux environment';
    if (platform === 'linux') return 'Linux computer';
    if (platform === 'darwin' || platform === 'mac') return 'Mac';
    if (platform === 'win32' || platform === 'windows') return 'Windows PC';
    return 'Computer';
  }

  function requiredCapabilityMissing(node, requiredCapabilities) {
    const capabilities = new Set(Array.isArray(node?.capabilities) ? node.capabilities : []);
    return requiredCapabilities.some((capability) => !capabilities.has(capability));
  }

  function deriveMachineState(node, requiredCapabilities = [REQUIRED_ROUTING_CAPABILITY]) {
    if (node?.routingState === 'recovery_required' || node?.routingState === 'routing_recovery_required') {
      return 'recovery_required';
    }
    if (node?.online === false || node?.availability === 'temporarily_unavailable') return 'offline';
    if (node?.linuxAvailable === false || node?.availability === 'unavailable') return 'unavailable';
    if (node?.helperState === 'stopped' || node?.serviceState === 'stopped') return 'helper_stopped';
    if (node?.compatibility === 'incompatible' || node?.protocolCompatible === false) return 'incompatible';
    if (node?.setupState === 'required' || node?.setupRequired === true) return 'setup_required';
    if (node?.credentialState === 'locked' || node?.credentialsLocked === true) return 'credentials_locked';
    if (node?.updateState === 'required' || node?.updateRequired === true) return 'update_required';
    if (node?.cliState === 'missing' || node?.namedCliState === 'missing') return 'cli_missing';
    if (node?.cliState === 'authentication_required' || node?.namedCliState === 'authentication_required') {
      return 'cli_auth_required';
    }
    if (node?.projectRegistrationState === 'unregistered') return 'project_unregistered';
    if (node?.assignmentState === 'elsewhere') return 'assigned_elsewhere';
    if (!stableNodeId(node?.nodeId) || requiredCapabilityMissing(node, requiredCapabilities)) return 'incompatible';
    return 'ready';
  }

  function normalizeNode(node, requiredCapabilities = [REQUIRED_ROUTING_CAPABILITY]) {
    const nodeId = stableNodeId(node?.nodeId)
      || stableNodeId(node?.stableNodeId)
      || stableNodeId(node?.authorityNodeId);
    const machineState = deriveMachineState({ ...node, nodeId }, requiredCapabilities);
    const copy = STATE_COPY[machineState] || STATE_COPY.incompatible;
    return Object.freeze({
      nodeId,
      label: String(node?.nodeLabel || node?.displayLabel || node?.name || 'Unnamed environment').slice(0, 120),
      platform: String(node?.platform || '').toLowerCase(),
      environment: String(node?.environment || '').toLowerCase(),
      description: platformDescription(node),
      shortId: shortNodeId(nodeId),
      online: node?.online !== false,
      capabilities: Array.isArray(node?.capabilities) ? node.capabilities.slice(0, 128) : [],
      machineState,
      stateLabel: copy[0],
      stateDescription: copy[1],
      code: copy[2],
      selectable: machineState === 'ready',
      cliName: String(node?.cliName || node?.namedCli || '').slice(0, 80) || null,
      distributionInstance: String(node?.distributionInstance || node?.distroName || '').slice(0, 120) || null,
      distribution: String(node?.distribution || '').slice(0, 80) || null,
      distributionVersion: String(node?.distributionVersion || node?.ubuntuVersion || '').slice(0, 32) || null,
      architecture: String(node?.architecture || '').slice(0, 32) || null,
      systemd: node?.systemd && typeof node.systemd === 'object' ? node.systemd : null,
      systemdAvailable: node?.systemdAvailable === true,
      setupState: String(node?.setupState || '').slice(0, 40) || null,
      credentialState: String(node?.credentialState || '').slice(0, 40) || null,
      updateState: String(node?.updateState || '').slice(0, 40) || null,
      helperState: String(node?.helperState || node?.serviceState || '').slice(0, 40) || null,
      agentClis: Array.isArray(node?.agentClis)
        ? node.agentClis.slice(0, 16).map((entry) => ({
          id: String(entry?.id || '').slice(0, 40),
          label: String(entry?.label || '').slice(0, 80),
          state: String(entry?.state || '').slice(0, 40),
        }))
        : [],
      applicationVersion: String(node?.applicationVersion || '').slice(0, 80) || null,
      availableVersion: String(node?.availableVersion || node?.updateStatus?.availableVersion || '').slice(0, 80) || null,
      compatibilityResult: node?.compatibilityResult && typeof node.compatibilityResult === 'object'
        ? node.compatibilityResult
        : null,
      updateStatus: node?.updateStatus && typeof node.updateStatus === 'object'
        ? node.updateStatus
        : null,
    });
  }

  function isLinuxNode(node) {
    return node.platform === 'linux' || node.environment === 'wsl2';
  }

  function normalizeRoster(payload, requiredCapabilities = [REQUIRED_ROUTING_CAPABILITY]) {
    const nodes = Array.isArray(payload?.nodes) ? payload.nodes : [];
    return nodes.map((node) => normalizeNode(node, requiredCapabilities));
  }

  function findProjection(payload, projectId) {
    if (!PROJECT_ID_RE.test(String(projectId || ''))) return null;
    const state = payload?.projections || payload?.projection || payload;
    const records = [
      ...(Array.isArray(state?.projects) ? state.projects : []),
      ...(Array.isArray(state?.tombstones) ? state.tombstones : []),
    ];
    return records.find((record) => record?.projectId === projectId
      && stableNodeId(record?.authorityNodeId)) || null;
  }

  function boundedPortability(value) {
    const source = value && typeof value === 'object' ? value : {};
    const number = (key) => Math.max(0, Math.min(9999, Number(source[key]) || 0));
    return {
      portable: number('portable'),
      revalidationRequired: number('revalidationRequired'),
      incompatible: number('incompatible'),
      shellApprovalsInvalidated: number('shellApprovalsInvalidated'),
    };
  }

  function typedError(result) {
    const code = String(result?.code || result?.error?.code || 'routing_conflict');
    return {
      code,
      message: ERROR_COPY[code] || String(result?.error?.message || 'The project assignment could not be changed.'),
      retryable: result?.retryable === true,
      reconcileRequired: result?.reconcileRequired === true || code === 'routing_recovery_required',
    };
  }

  function createRequestIdentity() {
    const uuid = global.crypto?.randomUUID?.bind(global.crypto);
    const suffix = uuid ? uuid() : `00000000-0000-4000-8000-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}`;
    return {
      transactionId: `routing:${suffix}`,
      idempotencyKey: `routing:${uuid ? uuid() : suffix}`,
    };
  }

  function buildRoutingRequest({ projectId, source, target, identity }) {
    if (!PROJECT_ID_RE.test(String(projectId || ''))
      || !stableNodeId(source?.authorityNodeId)
      || !stableNodeId(target?.authorityNodeId)) {
      throw new Error('Structured project and authority identities are required.');
    }
    return Object.freeze({
      ...(identity || createRequestIdentity()),
      projectId,
      sourceNodeId: source.authorityNodeId,
      targetNodeId: target.authorityNodeId,
      sourceRegistrationId: source.registrationId,
      sourceRegistrationRevision: Number(source.registrationRevision),
      targetRegistrationId: target.registrationId,
      targetRegistrationRevision: Number(target.registrationRevision),
      expectedRoutingGeneration: Number(source.routingGeneration || 1),
      proposedRoutingGeneration: Number(source.routingGeneration || 1) + 1,
      requiredCapabilities: [REQUIRED_ROUTING_CAPABILITY],
    });
  }

  function setMutationLock(projectId, locked, transactionId = null) {
    if (!PROJECT_ID_RE.test(String(projectId || ''))) return;
    if (locked) activeLocks.set(projectId, { transactionId, families: MUTATION_FAMILIES });
    else activeLocks.delete(projectId);
    const detail = {
      projectId,
      locked: locked === true,
      transactionId,
      mutationFamilies: [...MUTATION_FAMILIES],
    };
    global.document?.dispatchEvent?.(new global.CustomEvent('orbit:project-routing-lock', { detail }));
    for (const element of global.document?.querySelectorAll?.(`[data-project-id="${projectId}"][data-mutation-family]`) || []) {
      const affected = MUTATION_FAMILIES.includes(element.dataset.mutationFamily);
      if (!affected) continue;
      element.disabled = locked === true;
      element.setAttribute('aria-disabled', String(locked === true));
    }
    const settingsModal = global.document?.getElementById?.('project-settings-modal-overlay');
    const routingRoot = settingsModal?.querySelector?.(`[data-project-id="${projectId}"]`);
    if (routingRoot?.dataset.projectId === projectId) {
      for (const element of settingsModal.querySelectorAll('input,select,textarea,button')) {
        if (element.closest(`[data-project-id="${projectId}"]`) === routingRoot
          || element.closest('.prui-modal-backdrop')) continue;
        if (locked) {
          if (element.dataset.routingLockDisabled == null) {
            element.dataset.routingLockDisabled = String(element.disabled === true);
          }
          element.disabled = true;
          element.setAttribute('aria-disabled', 'true');
        } else if (element.dataset.routingLockDisabled != null) {
          element.disabled = element.dataset.routingLockDisabled === 'true';
          element.removeAttribute('data-routing-lock-disabled');
          element.setAttribute('aria-disabled', String(element.disabled === true));
        }
      }
    }
  }

  function isMutationBlocked(projectId, family) {
    const lock = activeLocks.get(projectId);
    return !!lock && (!family || lock.families.includes(family));
  }

  function guardMutation(projectId, family) {
    if (!isMutationBlocked(projectId, family)) return true;
    global.showToast?.('Project assignment is in progress. Conflicting changes are paused.');
    return false;
  }

  function styles() {
    if (!global.document || global.document.getElementById('project-routing-ui-styles')) return;
    const sheet = global.document.createElement('style');
    sheet.id = 'project-routing-ui-styles';
    sheet.textContent = `
      .prui { display:flex; flex-direction:column; gap:10px; padding:13px; border:1px solid var(--parchment-border); border-radius:10px; background:rgba(255,255,255,.58); }
      .prui-head { display:flex; align-items:flex-start; gap:10px; }
      .prui-title { margin:0; color:var(--parchment-text-high); font-size:13px; font-weight:700; }
      .prui-copy { margin:3px 0 0; color:var(--parchment-text-muted); font-size:11px; line-height:1.45; }
      .prui-current,.prui-validation { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:10px; align-items:center; padding:10px; border:1px solid var(--parchment-border); border-radius:8px; background:var(--parchment-surface); }
      .prui-name { color:var(--parchment-text-high); font-size:12px; font-weight:650; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .prui-meta { margin-top:2px; color:var(--parchment-text-muted); font:10.5px/1.35 'Geist Mono',ui-monospace,monospace; }
      .prui-status { display:inline-flex; align-items:center; gap:6px; margin-top:5px; color:var(--parchment-text); font-size:10.5px; font-weight:650; }
      .prui-status::before { content:''; width:7px; height:7px; border-radius:999px; background:#3A8758; }
      .prui-status[data-tone='warning']::before { background:#B06B18; }
      .prui-status[data-tone='error']::before { background:#B23A3A; }
      .prui-action { min-height:36px; padding:8px 13px; border-radius:7px; border:1px solid var(--parchment-amber); background:var(--parchment-amber); color:#fff; cursor:pointer; font:650 11.5px/1.2 inherit; }
      .prui-action.secondary { color:var(--parchment-text); background:var(--parchment-surface); border-color:#C9BB9D; }
      .prui-action:disabled { opacity:.48; cursor:not-allowed; }
      .prui-picker { position:relative; }
      .prui-list { max-height:240px; overflow:auto; padding:5px; border:1px solid #C9BB9D; border-radius:9px; background:var(--parchment-surface); box-shadow:0 10px 30px rgba(60,40,15,.16); }
      .prui-option { width:100%; display:grid; grid-template-columns:minmax(0,1fr) auto; gap:10px; align-items:center; padding:9px 10px; border:0; border-radius:7px; background:transparent; text-align:left; cursor:pointer; }
      .prui-option:hover,.prui-option[aria-selected='true'] { background:var(--parchment-surface-high); box-shadow:inset 0 0 0 1px rgba(123,79,30,.20); }
      .prui-option:focus-visible { outline:2px solid #9C6428; outline-offset:-2px; }
      .prui-option:disabled { cursor:not-allowed; opacity:.62; }
      .prui-error { padding:9px 10px; border:1px solid rgba(178,58,58,.28); border-radius:8px; color:#8E2F2F; background:rgba(178,58,58,.06); font-size:11px; line-height:1.45; }
      .prui-portability { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:6px; }
      .prui-metric { padding:7px 8px; border-radius:7px; background:var(--parchment-surface-low); color:var(--parchment-text); font-size:10.5px; }
      .prui-details { padding:8px 10px; border-radius:8px; background:var(--parchment-surface-low); color:var(--parchment-text); font:10.5px/1.55 'Geist Mono',ui-monospace,monospace; overflow-wrap:anywhere; }
      .prui-modal-backdrop { position:fixed; inset:0; z-index:11000; display:grid; place-items:center; padding:16px; background:rgba(42,33,23,.55); }
      .prui-modal { width:min(520px,100%); max-height:min(720px,calc(100vh - 32px)); overflow:auto; border:1px solid #C9BB9D; border-radius:14px; background:var(--parchment-background); box-shadow:0 24px 70px rgba(42,33,23,.3); }
      .prui-modal header,.prui-modal footer { display:flex; align-items:center; gap:10px; padding:14px 16px; background:var(--parchment-background-raised); }
      .prui-modal header { border-bottom:1px solid var(--parchment-border); }
      .prui-modal footer { justify-content:flex-end; border-top:1px solid var(--parchment-border); }
      .prui-modal-body { display:flex; flex-direction:column; gap:11px; padding:15px 16px; }
      .prui-compare { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
      .prui-compare > div { min-width:0; padding:9px; border:1px solid var(--parchment-border); border-radius:8px; background:var(--parchment-surface); }
      .prui-live { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; }
      @media (max-width:600px) {
        .prui-current,.prui-validation { grid-template-columns:1fr; }
        .prui-action { width:100%; }
        .prui-compare,.prui-portability { grid-template-columns:1fr; }
        .prui-modal-backdrop { padding:8px; align-items:end; }
        .prui-modal { width:100%; max-height:calc(100vh - 16px); border-radius:14px 14px 8px 8px; }
      }
    `;
    global.document.head.appendChild(sheet);
  }

  class ProjectRoutingUiController {
    constructor({ root, projectId, projectSlug, projectAgentId, fetchImpl, heading }) {
      this.root = root;
      this.projectId = projectId;
      this.projectSlug = projectSlug || null;
      this.projectAgentId = projectAgentId || null;
      this.fetchImpl = fetchImpl || global.fetch?.bind(global);
      this.heading = heading || null;
      this.nodes = [];
      this.allNodes = [];
      this.source = null;
      this.target = null;
      this.selectedNodeId = null;
      this.activeIndex = -1;
      this.typeahead = '';
      this.typeaheadTimer = null;
      this.identity = null;
      this.validation = null;
      this.error = null;
      this.phase = 'loading';
      this.modal = null;
      this.modalReturnFocus = null;
      this.liveMessage = '';
    }

    async init() {
      styles();
      if (!PROJECT_ID_RE.test(String(this.projectId || '')) || !this.fetchImpl) {
        this.phase = 'unregistered';
        this.error = typedError({ code: 'project_unregistered' });
        this.render();
        return this;
      }
      this.render();
      try {
        const response = await this.fetchImpl('/api/nodes', { cache: 'no-store' });
        const payload = await response.json();
        this.allNodes = normalizeRoster(payload);
        this.nodes = this.allNodes.filter(isLinuxNode);
        this.source = findProjection(payload, this.projectId);
        if (!this.source) throw typedError({ code: 'project_unregistered' });
        this.phase = this.source.routingState === 'recovery_required' ? 'recovery' : 'idle';
        if (this.phase === 'recovery') {
          setMutationLock(this.projectId, true, this.source.routingTransactionId || null);
        }
        this.applyRemotePathPolicy();
      } catch (error) {
        this.error = error?.code ? error : typedError({ code: 'project_unavailable', error });
        this.phase = this.error.reconcileRequired ? 'recovery' : 'failed';
      }
      this.render();
      return this;
    }

    applyRemotePathPolicy() {
      const authorityNode = this.nodes.find((node) => node.nodeId === this.source?.authorityNodeId);
      const remoteLinux = authorityNode && isLinuxNode(authorityNode);
      const input = global.document?.getElementById?.('psm-path');
      const change = global.document?.querySelector?.('#psm-path-change-wrap button');
      if (remoteLinux && input) {
        input.value = String(this.source.pathDisplay || '');
        input.readOnly = true;
        input.dataset.authoritativeDisplayOnly = 'true';
      }
      if (remoteLinux && change) {
        change.disabled = true;
        change.hidden = true;
        change.setAttribute('aria-hidden', 'true');
      }
    }

    currentNode() {
      return this.allNodes.find((node) => node.nodeId === this.source?.authorityNodeId) || null;
    }

    selectedNode() {
      return this.nodes.find((node) => node.nodeId === this.selectedNodeId) || null;
    }

    async selectNode(nodeId) {
      const node = this.nodes.find((entry) => entry.nodeId === nodeId);
      if (!node || !node.selectable || node.nodeId === this.source?.authorityNodeId || isMutationBlocked(this.projectId)) return;
      this.selectedNodeId = node.nodeId;
      this.target = null;
      this.validation = null;
      this.error = null;
      this.identity = createRequestIdentity();
      this.phase = 'validating';
      this.render();
      try {
        const snapshotResponse = await this.fetchImpl(`/api/nodes/${encodeURIComponent(node.nodeId)}/project-snapshot`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId: this.projectId }),
        });
        const snapshot = await snapshotResponse.json();
        if (!snapshotResponse.ok || !snapshot.registration) {
          throw typedError(snapshot.registrationResult || snapshot.result || { code: 'project_unregistered' });
        }
        this.target = snapshot.registration;
        const request = buildRoutingRequest({
          projectId: this.projectId,
          source: this.source,
          target: this.target,
          identity: this.identity,
        });
        const validationResponse = await this.fetchImpl('/api/project-routing/v1/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request),
        });
        const validation = await validationResponse.json();
        if (!validationResponse.ok || validation.status !== 'completed') throw typedError(validation);
        this.validation = validation;
        this.phase = 'validated';
      } catch (error) {
        this.error = error?.code ? error : typedError(error);
        this.phase = this.error.reconcileRequired ? 'recovery' : 'failed';
      }
      this.render();
    }

    pickerOptions() {
      return this.nodes.map((node) => {
        const selected = node.nodeId === this.selectedNodeId;
        const current = node.nodeId === this.source?.authorityNodeId;
        const blocked = current || isMutationBlocked(this.projectId);
        const cliDetail = node.cliName && (node.machineState === 'cli_missing' || node.machineState === 'cli_auth_required')
          ? ` · ${node.cliName}`
          : '';
        return `<button type="button" class="prui-option" role="option" data-node-id="${esc(node.nodeId || '')}"
          aria-selected="${selected}" ${!node.selectable ? `data-guide-code="${esc(node.code)}" aria-label="${esc(`${node.label}: ${node.stateLabel}. Open the relevant setup step.`)}"` : ''}
          ${blocked ? 'disabled aria-disabled="true"' : !node.selectable ? 'aria-disabled="true"' : ''}>
          <span><span class="prui-name">${esc(node.label)}</span><span class="prui-meta" style="display:block">${esc(node.description)} · ${esc(node.shortId)}</span>
          <span class="prui-copy" style="display:block">${esc(node.stateDescription)}</span></span>
          <span><span class="prui-status" data-tone="${node.selectable ? 'ok' : 'warning'}">${esc(current ? 'Current' : node.stateLabel + cliDetail)}</span>
          ${!node.selectable && !current ? '<span class="prui-copy" style="display:block;margin-top:4px;color:#8D4B00">Open setup step</span>' : ''}</span>
        </button>`;
      }).join('');
    }

    render() {
      if (!this.root) return;
      const currentNode = this.currentNode();
      const selectedNode = this.selectedNode();
      const recovery = this.phase === 'recovery';
      const unregistered = this.phase === 'unregistered';
      const busy = ['validating', 'preparing', 'committing', 'reconciling'].includes(this.phase);
      const canConfirm = this.phase === 'validated'
        && this.validation?.validation?.sourceValidated === true
        && this.validation?.validation?.targetValidated === true
        && this.validation?.validation?.runningWorkGate === 'clear';
      const sourceLabel = currentNode?.label || this.source?.authorityLabel || 'Current computer';
      const sourceMeta = currentNode
        ? `${currentNode.description} · ${currentNode.shortId}`
        : shortNodeId(this.source?.authorityNodeId);
      const helperNode = selectedNode || currentNode;
      const helperStatus = global.LinuxHelperUpdateUI?.render?.(helperNode) || '';
      const selectedSummary = selectedNode ? `
        <div class="prui-validation">
          <div><div class="prui-name">${esc(selectedNode.label)}</div>
          <div class="prui-meta">${esc(selectedNode.description)} · ${esc(selectedNode.shortId)}</div>
          <div class="prui-status" data-tone="${canConfirm ? 'ok' : (this.error ? 'error' : 'warning')}">${
            esc(canConfirm ? 'Source and target validated' : this.phase === 'validating' ? 'Validating both environments…' : selectedNode.stateLabel)
          }</div></div>
          <button type="button" class="prui-action" data-action="review" ${canConfirm ? '' : 'disabled'}>Review assignment</button>
        </div>` : '';
      this.root.innerHTML = `
        <section class="prui" aria-labelledby="prui-heading">
          <div class="prui-head"><span aria-hidden="true" style="color:var(--parchment-amber);font-size:17px;line-height:1">◈</span>
            <div><h3 id="prui-heading" class="prui-title">Execution environment</h3>
            <p class="prui-copy">Choose where Orbit runs this project. Project files are never copied or converted.</p></div>
          </div>
          <div class="prui-current">
            <div><div class="prui-name">${esc(sourceLabel)}</div><div class="prui-meta">${esc(sourceMeta)}</div>
            <div class="prui-status" data-tone="${recovery || unregistered ? 'error' : 'ok'}">${esc(
              recovery ? STATE_COPY.recovery_required[0] : unregistered ? STATE_COPY.project_unregistered[0] : 'Current environment',
            )}</div></div>
            <button type="button" class="prui-action secondary" data-action="copy">Copy details</button>
          </div>
          ${recovery ? `<div class="prui-error" role="alert">${esc(ERROR_COPY.routing_recovery_required)} <button type="button" class="prui-guide-link" data-action="open-guide" data-guide-code="routing_recovery_required">Open recovery step</button></div>
            <button type="button" class="prui-action" data-action="reconcile">Reconcile assignment</button>` : `
            ${unregistered ? '' : `<div class="prui-action-row"><button type="button" class="prui-action" data-action="toggle-picker" ${busy ? 'disabled' : ''}>Run this project in Linux</button>
              <button type="button" class="prui-guide-link" data-action="open-guide">How Linux projects work</button></div>
              <div class="prui-picker" hidden>
                <div class="prui-list" role="listbox" tabindex="0" aria-label="Linux execution environments">${this.pickerOptions()}</div>
              </div>`}`}
          ${selectedSummary}
          ${helperStatus}
          ${this.error ? `<div class="prui-error" role="alert" data-error-code="${esc(this.error.code)}">${esc(this.error.message)} <button type="button" class="prui-guide-link" data-action="open-guide" data-guide-code="${esc(this.error.code)}">Open relevant setup step</button></div>` : ''}
          ${busy ? `<div class="prui-copy" role="status">${esc(this.phase === 'committing' ? 'Confirming the new assignment…' : this.phase === 'reconciling' ? 'Reconciling the known assignment…' : 'Checking the environments…')}</div>` : ''}
          <div class="prui-live" aria-live="polite" aria-atomic="true">${esc(this.liveMessage)}</div>
        </section>`;
      this.bind();
      global.LinuxHelperUpdateUI?.bind?.(this.root, {
        fetchImpl: this.fetchImpl,
        node: helperNode,
      });
    }

    bind() {
      this.root.querySelector('[data-action="toggle-picker"]')?.addEventListener('click', (event) => {
        const picker = this.root.querySelector('.prui-picker');
        if (!picker) return;
        picker.hidden = !picker.hidden;
        if (!picker.hidden) {
          const options = [...this.root.querySelectorAll('.prui-option:not(:disabled)')];
          this.activeIndex = Math.max(0, options.findIndex((option) => option.dataset.nodeId === this.selectedNodeId));
          options[this.activeIndex]?.focus();
        }
        event.currentTarget.setAttribute('aria-expanded', String(!picker.hidden));
      });
      this.root.querySelectorAll('.prui-option').forEach((option) => {
        option.addEventListener('click', () => {
          if (option.dataset.guideCode) {
            this.openGuide(option.dataset.guideCode, option);
            return;
          }
          this.selectNode(option.dataset.nodeId);
        });
      });
      this.root.querySelector('.prui-list')?.addEventListener('keydown', (event) => this.onPickerKeydown(event));
      this.root.querySelector('[data-action="review"]')?.addEventListener('click', (event) => this.openConfirmation(event.currentTarget));
      this.root.querySelector('[data-action="copy"]')?.addEventListener('click', () => this.copyDetails());
      this.root.querySelector('[data-action="reconcile"]')?.addEventListener('click', () => this.reconcile());
      this.root.querySelectorAll('[data-action="open-guide"]').forEach((button) => {
        button.addEventListener('click', () => this.openGuide(button.dataset.guideCode, button));
      });
    }

    openGuide(code = null, returnFocus = null) {
      const options = {
        projectId: this.projectId,
        projectSlug: this.projectSlug,
        projectAgentId: this.projectAgentId,
        routingController: this,
        fetchImpl: this.fetchImpl,
        returnFocus: returnFocus || global.document.activeElement,
      };
      if (code) global.LinuxProjectSetupGuide?.openForCode?.(code, options);
      else global.LinuxProjectSetupGuide?.open?.({ ...options, initialStep: 'project' });
    }

    onPickerKeydown(event) {
      const options = [...this.root.querySelectorAll('.prui-option:not(:disabled)')];
      if (!options.length) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        this.root.querySelector('.prui-picker').hidden = true;
        this.root.querySelector('[data-action="toggle-picker"]')?.focus();
        return;
      }
      if (event.key === 'Home' || event.key === 'End' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (event.key === 'Home') this.activeIndex = 0;
        else if (event.key === 'End') this.activeIndex = options.length - 1;
        else {
          const delta = event.key === 'ArrowDown' ? 1 : -1;
          this.activeIndex = (Math.max(0, this.activeIndex) + delta + options.length) % options.length;
        }
        options[this.activeIndex]?.focus();
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        const option = global.document.activeElement?.closest?.('.prui-option');
        option?.click?.();
        return;
      }
      if (event.key.length === 1 && /\S/.test(event.key)) {
        this.typeahead += event.key.toLowerCase();
        global.clearTimeout(this.typeaheadTimer);
        this.typeaheadTimer = global.setTimeout(() => { this.typeahead = ''; }, 700);
        const index = options.findIndex((option) => option.querySelector('.prui-name')?.textContent.toLowerCase().startsWith(this.typeahead));
        if (index >= 0) {
          this.activeIndex = index;
          options[index].focus();
        }
      }
    }

    openConfirmation(returnFocus) {
      if (this.phase !== 'validated' || !this.target || !this.validation) return;
      const sourceNode = this.currentNode();
      const targetNode = this.selectedNode();
      const portability = boundedPortability(this.validation.portability);
      this.modalReturnFocus = returnFocus || global.document.activeElement;
      const modal = global.document.createElement('div');
      modal.className = 'prui-modal-backdrop';
      modal.innerHTML = `<div class="prui-modal" role="dialog" aria-modal="true" aria-labelledby="prui-confirm-title">
        <header><h2 id="prui-confirm-title" class="prui-title" style="font-size:15px;flex:1">Confirm execution environment</h2>
          <button type="button" class="prui-action secondary" data-modal-action="close" aria-label="Close confirmation">Close</button></header>
        <div class="prui-modal-body">
          <div class="prui-compare">
            <div><div class="prui-copy">Current environment</div><div class="prui-name">${esc(sourceNode?.label || 'Current computer')}</div><div class="prui-meta">${esc(sourceNode?.shortId || shortNodeId(this.source.authorityNodeId))}</div></div>
            <div><div class="prui-copy">Selected environment</div><div class="prui-name">${esc(targetNode?.label || 'Selected environment')}</div><div class="prui-meta">${esc(targetNode?.shortId || shortNodeId(this.target.authorityNodeId))}</div></div>
          </div>
          <div class="prui-validation"><div><div class="prui-name">Target registration</div><div class="prui-copy">Registered and compatible · required capabilities available</div></div><span class="prui-status">Validated</span></div>
          <div class="prui-validation"><div><div class="prui-name">Running work</div><div class="prui-copy">Prompts, terminals, servers, builds, Git writes, and settings changes are clear.</div></div><span class="prui-status">Clear</span></div>
          <div><div class="prui-copy" style="margin-bottom:6px">Command portability</div><div class="prui-portability">
            <div class="prui-metric">${portability.portable} ready</div>
            <div class="prui-metric">${portability.revalidationRequired} need review</div>
            <div class="prui-metric">${portability.incompatible} incompatible</div>
            <div class="prui-metric">Shell approvals will be cleared</div>
          </div></div>
          <details><summary class="prui-copy" style="cursor:pointer">Advanced diagnostic details</summary>
            <div class="prui-details">Authority: ${esc(this.target.authorityNodeId)}<br>Path: ${esc(this.target.pathDisplay || 'Unavailable')}</div></details>
          <p class="prui-copy">Orbit changes the project assignment. It does not copy or translate project files.</p>
        </div>
        <footer><button type="button" class="prui-action secondary" data-modal-action="cancel">Cancel</button>
          <button type="button" class="prui-action" data-modal-action="confirm">Confirm assignment</button></footer>
      </div>`;
      global.document.body.appendChild(modal);
      this.modal = modal;
      modal.querySelector('.prui-modal')?.addEventListener('keydown', (event) => this.onModalKeydown(event));
      modal.querySelector('[data-modal-action="close"]')?.addEventListener('click', () => this.closeConfirmation());
      modal.querySelector('[data-modal-action="cancel"]')?.addEventListener('click', () => this.closeConfirmation());
      modal.querySelector('[data-modal-action="confirm"]')?.addEventListener('click', () => this.commit());
      modal.querySelector('[data-modal-action="close"]')?.focus();
    }

    onModalKeydown(event) {
      if (!this.modal) return;
      if (event.key === 'Escape' && !['preparing', 'committing'].includes(this.phase)) {
        event.preventDefault();
        event.stopPropagation();
        this.closeConfirmation();
        return;
      }
      if (event.key === 'Enter') {
        const confirm = event.target?.matches?.('[data-modal-action="confirm"]');
        if (!confirm || this.phase !== 'validated') event.preventDefault();
      }
      if (event.key !== 'Tab') return;
      const focusable = [...this.modal.querySelectorAll('button:not(:disabled),summary,[tabindex]:not([tabindex="-1"])')];
      if (!focusable.length) return;
      const active = event.target?.closest?.('button,summary,[tabindex]') || global.document.activeElement;
      const activeAction = active?.getAttribute?.('data-modal-action');
      if (!event.shiftKey && activeAction === 'confirm') {
        event.preventDefault();
        this.modal.querySelector('[data-modal-action="close"]')?.focus();
        return;
      }
      if (event.shiftKey && activeAction === 'close') {
        event.preventDefault();
        this.modal.querySelector('[data-modal-action="confirm"]')?.focus();
        return;
      }
      const activeIndex = Math.max(0, focusable.findIndex((element) => element === active
        || (activeAction && activeAction === element.getAttribute('data-modal-action'))));
      const nextIndex = event.shiftKey
        ? (activeIndex - 1 + focusable.length) % focusable.length
        : (activeIndex + 1) % focusable.length;
      event.preventDefault();
      focusable[nextIndex].focus();
    }

    closeConfirmation() {
      if (['preparing', 'committing'].includes(this.phase)) return;
      this.modal?.remove();
      this.modal = null;
      this.modalReturnFocus?.focus?.();
    }

    async commit() {
      if (this.phase !== 'validated' || !this.target || !this.validation) return;
      const confirm = this.modal?.querySelector('[data-modal-action="confirm"]');
      if (confirm) confirm.disabled = true;
      this.phase = 'preparing';
      setMutationLock(this.projectId, true, this.identity?.transactionId);
      this.render();
      try {
        const request = buildRoutingRequest({
          projectId: this.projectId,
          source: this.source,
          target: this.target,
          identity: this.identity,
        });
        this.phase = 'committing';
        const response = await this.fetchImpl('/api/project-routing/v1/reroute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request),
        });
        const result = await response.json();
        if (!response.ok || result.status !== 'completed') throw typedError(result);
        const projectionResponse = await this.fetchImpl('/api/project-projections', { cache: 'no-store' });
        const projectionPayload = await projectionResponse.json();
        const replacement = findProjection(projectionPayload, this.projectId);
        if (!replacement || replacement.authorityNodeId !== this.target.authorityNodeId) {
          throw typedError({ code: 'routing_recovery_required', reconcileRequired: true });
        }
        this.source = replacement;
        this.phase = 'completed';
        this.liveMessage = 'Project execution environment changed.';
        this.error = null;
        this.closeConfirmation();
        setMutationLock(this.projectId, false, request.transactionId);
        this.applyRemotePathPolicy();
        this.render();
        (this.heading || global.document.querySelector('#project-settings-modal-overlay .psm-title'))?.focus?.();
      } catch (error) {
        this.error = error?.code ? error : typedError(error);
        this.phase = this.error.reconcileRequired ? 'recovery' : 'failed';
        if (this.modal) {
          this.modal.remove();
          this.modal = null;
        }
        if (!this.error.reconcileRequired) setMutationLock(this.projectId, false, this.identity?.transactionId);
        this.render();
      }
    }

    async reconcile() {
      const transactionId = this.identity?.transactionId || this.source?.routingTransactionId;
      if (!transactionId || this.phase !== 'recovery') return;
      this.phase = 'reconciling';
      setMutationLock(this.projectId, true, transactionId);
      this.render();
      try {
        const response = await this.fetchImpl('/api/project-routing/v1/reconcile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transactionId }),
        });
        const result = await response.json();
        if (!response.ok || result.status !== 'completed') throw typedError(result);
        const projectionResponse = await this.fetchImpl('/api/project-projections', { cache: 'no-store' });
        const payload = await projectionResponse.json();
        const replacement = findProjection(payload, this.projectId);
        if (!replacement) throw typedError({ code: 'routing_recovery_required', reconcileRequired: true });
        this.source = replacement;
        this.phase = 'idle';
        this.error = null;
        this.liveMessage = 'Project assignment reconciled.';
        setMutationLock(this.projectId, false, transactionId);
      } catch (error) {
        this.error = error?.code ? error : typedError(error);
        this.phase = 'recovery';
      }
      this.render();
    }

    async copyDetails() {
      const details = `Authority: ${this.source?.authorityNodeId || 'Unavailable'}\nPath: ${this.source?.pathDisplay || 'Unavailable'}`;
      try {
        await global.navigator?.clipboard?.writeText?.(details);
        this.liveMessage = 'Environment details copied.';
      } catch {
        this.liveMessage = 'Environment details could not be copied.';
      }
      this.render();
    }
  }

  async function mount(options = {}) {
    const root = typeof options.root === 'string'
      ? global.document?.querySelector?.(options.root)
      : options.root;
    if (!root) return null;
    if (PROJECT_ID_RE.test(String(options.projectId || ''))) root.dataset.projectId = options.projectId;
    const controller = new ProjectRoutingUiController({ ...options, root });
    root.__projectRoutingUi = controller;
    return controller.init();
  }

  global.ProjectRoutingUI = Object.freeze({
    MUTATION_FAMILIES,
    STATE_COPY,
    ERROR_COPY,
    normalizeNode,
    normalizeRoster,
    findProjection,
    shortNodeId,
    buildRoutingRequest,
    typedError,
    boundedPortability,
    setMutationLock,
    isMutationBlocked,
    guardMutation,
    ProjectRoutingUiController,
    mount,
  });
}(typeof window !== 'undefined' ? window : globalThis));
