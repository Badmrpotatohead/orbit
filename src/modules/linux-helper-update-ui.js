// Phase 7E1 (#5855) — structured Linux helper compatibility and update status.
(function installLinuxHelperUpdateUi(global) {
  'use strict';

  const STATUS_COPY = Object.freeze({
    current: ['Helper is current', 'The Linux helper is compatible and current.'],
    optional: ['Optional update available', 'This environment remains compatible. You can update when convenient.'],
    required: ['Update required', 'Project changes are disabled until this helper is updated.'],
    staged: ['Update staged', 'The verified update is ready to activate.'],
    activating: ['Activating update', 'The Linux service is switching to the verified version.'],
    health_check: ['Checking updated helper', 'Orbit is authenticating the updated Linux service.'],
    rolling_back: ['Restoring previous helper', 'The update did not start correctly. The previous healthy version is being restored.'],
    rolled_back: ['Previous helper restored', 'The update failed and the previous healthy service is active.'],
    continuing_disconnected: ['Update continuing in Linux', 'The controller disconnected. Linux still owns and continues this update.'],
    recovering: ['Recovering update state', 'Orbit reconnected and is reconciling the Linux-owned update journal.'],
    recovery_required: ['Update recovery required', 'The helper could not be updated or restored automatically.'],
    failed: ['Update not installed', 'The current healthy helper remains active.'],
  });

  const FAILURE_COPY = Object.freeze({
    authentication_failed: 'Orbit could not authenticate the update request.',
    capability_unsupported: 'This helper does not support the requested feature.',
    credentials_locked: 'Linux credentials are locked.',
    insufficient_space: 'There is not enough Linux storage for this update.',
    platform_incompatible: 'This Linux environment cannot install this update.',
    protocol_incompatible: 'This Orbit version cannot work with the Linux helper.',
    service_ownership_invalid: 'The Linux helper service ownership could not be verified.',
    update_artifact_invalid: 'The Linux helper update could not be verified.',
    update_conflict: 'Another Linux helper update is already active.',
    update_generation_conflict: 'The helper changed before this update request was accepted.',
    update_recovery_required: 'The Linux helper needs recovery before project changes can continue.',
    update_required: 'The Linux helper must be updated before project changes can continue.',
    update_source_invalid: 'The update was not provided by the approved Orbit release service.',
    update_source_unavailable: 'The approved Orbit release service is unavailable. The current helper remains active.',
    update_startup_failed: 'The updated helper did not start. The previous healthy helper was restored.',
  });

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[character]));
  }

  function normalizeStatus(node) {
    const compatibility = node?.compatibilityResult && typeof node.compatibilityResult === 'object'
      ? node.compatibilityResult
      : {};
    const update = node?.updateStatus && typeof node.updateStatus === 'object'
      ? node.updateStatus
      : {};
    const journalState = String(update.journalState || update.state || '').toLowerCase();
    const required = compatibility.code === 'update_required'
      || compatibility.update?.required === true
      || node?.updateRequired === true
      || node?.updateState === 'required';
    const optional = !required && (
      compatibility.update?.optional === true
      || update.optional === true
      || Boolean(update.availableVersion || node?.availableVersion)
    );
    let state = journalState && journalState !== 'committed'
      ? journalState
      : (required ? 'required' : optional ? 'optional' : 'current');
    if (update.controllerConnected === false
      && ['downloading', 'verified', 'staged', 'activating', 'health_check', 'rolling_back'].includes(journalState)) {
      state = 'continuing_disconnected';
    } else if (update.reconcileRequired === true
      && update.controllerConnected !== false
      && !['recovery_required', 'rolled_back'].includes(journalState)) {
      state = 'recovering';
    }
    if (!STATUS_COPY[state]) state = update.code ? 'failed' : 'current';
    const code = String(update.code || compatibility.code || '');
    return Object.freeze({
      schemaVersion: 1,
      nodeId: String(node?.nodeId || ''),
      applicationVersion: String(node?.applicationVersion || 'Unavailable'),
      availableVersion: String(update.availableVersion || node?.availableVersion || '') || null,
      compatibilityCode: String(compatibility.code || '') || null,
      protocol: compatibility.protocol || node?.protocol || null,
      unsupportedCapabilities: Array.isArray(compatibility.capabilities?.unsupported)
        ? compatibility.capabilities.unsupported
        : [],
      state,
      stateLabel: STATUS_COPY[state][0],
      stateDescription: STATUS_COPY[state][1],
      code: code || null,
      failureMessage: code ? (FAILURE_COPY[code] || 'The Linux helper update was not completed.') : null,
      updateRequired: required,
      updateOptional: optional,
      actionAllowed: (required || optional)
        && !['staged', 'activating', 'health_check', 'rolling_back', 'recovery_required'].includes(state),
      preservedServiceState: String(update.preservedServiceState || '') || null,
      mutationsDisabled: update.mutationsDisabled === true || state === 'recovery_required',
      recoveryCommand: state === 'recovery_required'
        && update.recoveryCommand === '/usr/bin/orbit-node-recover recover'
        ? update.recoveryCommand
        : null,
    });
  }

  function render(node) {
    if (!node || (node.platform !== 'linux' && node.environment !== 'wsl2')) return '';
    const status = normalizeStatus(node);
    const tone = ['current', 'optional', 'rolled_back'].includes(status.state)
      ? 'ok'
      : (['activating', 'health_check', 'staged', 'continuing_disconnected', 'recovering'].includes(status.state) ? 'warning' : 'error');
    const capabilityNotice = status.unsupportedCapabilities.length
      ? `<div class="prui-copy" data-compatibility-code="capability_unsupported">${
        esc(status.unsupportedCapabilities.map((item) => item.name).join(', '))
      } is unavailable in this helper. Other compatible features remain enabled.</div>`
      : '';
    return `<section class="lhui" aria-labelledby="lhui-heading" data-update-state="${esc(status.state)}">
      <div class="prui-head">
        <div><h4 id="lhui-heading" class="prui-name">Linux helper</h4>
          <div class="prui-meta">Current version ${esc(status.applicationVersion)}${
            status.availableVersion ? ` · Available ${esc(status.availableVersion)}` : ''
          }</div>
        </div>
        <span class="prui-status" data-tone="${tone}">${esc(status.stateLabel)}</span>
      </div>
      <p class="prui-copy">${esc(status.stateDescription)}</p>
      ${capabilityNotice}
      ${status.failureMessage ? `<div class="prui-error" role="alert" data-error-code="${esc(status.code)}">${
        esc(status.failureMessage)
      }${status.preservedServiceState ? ` ${esc(status.preservedServiceState === 'healthy_rolled_back'
        ? 'The previous service is healthy.'
        : status.preservedServiceState === 'healthy_unchanged'
          ? 'The existing service is healthy.'
          : '')}` : ''}</div>` : ''}
      ${status.mutationsDisabled ? '<div class="prui-error" role="status" data-mutations-disabled="true">Project changes are disabled until Linux-local update recovery completes.</div>' : ''}
      ${status.recoveryCommand ? `<div class="prui-copy">Run this fixed command inside the affected Linux environment:
        <code data-linux-recovery-command>${esc(status.recoveryCommand)}</code></div>` : ''}
      ${status.actionAllowed ? `<button type="button" class="prui-action" data-linux-helper-update
        data-node-id="${esc(status.nodeId)}">${status.updateRequired ? 'Update helper' : 'Install optional update'}</button>` : ''}
      <div class="prui-live" aria-live="polite" aria-atomic="true" data-linux-helper-live></div>
    </section>`;
  }

  function bind(root, { fetchImpl = global.fetch?.bind(global), node } = {}) {
    const button = root?.querySelector?.('[data-linux-helper-update]');
    if (!button || !fetchImpl) return;
    button.addEventListener('click', () => {
      const status = normalizeStatus(node);
      const returnFocus = button;
      const modal = global.document.createElement('div');
      modal.className = 'prui-modal-backdrop';
      modal.innerHTML = `<div class="prui-modal" role="dialog" aria-modal="true" aria-labelledby="lhui-confirm-title">
        <header><h2 id="lhui-confirm-title" class="prui-title" style="flex:1">Confirm Linux helper update</h2>
          <button type="button" class="prui-action secondary" data-action="cancel">Cancel</button></header>
        <div class="prui-modal-body">
          <p class="prui-copy">The Linux environment will verify, stage, activate, and health-check the update. Project files and stored authority state are preserved.</p>
          <div class="prui-validation"><span>Current helper</span><span class="prui-status">${esc(status.applicationVersion)}</span></div>
          <div class="prui-validation"><span>Available helper</span><span class="prui-status">${esc(status.availableVersion || 'Unavailable')}</span></div>
        </div>
        <footer><button type="button" class="prui-action secondary" data-action="cancel">Cancel</button>
          <button type="button" class="prui-action" data-action="confirm">Confirm update</button></footer>
      </div>`;
      global.document.body.appendChild(modal);
      const close = () => {
        modal.remove();
        returnFocus.focus();
      };
      modal.querySelectorAll('[data-action="cancel"]').forEach((element) => element.addEventListener('click', close));
      modal.querySelector('.prui-modal').addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          close();
        }
        if (event.key === 'Enter' && !event.target.matches('[data-action="confirm"]')) event.preventDefault();
      });
      modal.querySelector('[data-action="confirm"]').addEventListener('click', async (event) => {
        event.currentTarget.disabled = true;
        modal.querySelectorAll('[data-action="cancel"]').forEach((element) => { element.disabled = true; });
        try {
          const response = await fetchImpl(`/api/nodes/${encodeURIComponent(status.nodeId)}/helper-update`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ confirmImportantAction: true }),
          });
          const payload = await response.json();
          if (!response.ok || !payload?.result) throw payload;
          close();
          const live = root.querySelector('[data-linux-helper-live]');
          if (live) live.textContent = payload.result.status === 'completed'
            ? 'Linux helper update completed.'
            : (FAILURE_COPY[payload.result.code] || 'The Linux helper update was not completed.');
        } catch {
          close();
          const live = root.querySelector('[data-linux-helper-live]');
          if (live) live.textContent = 'The Linux helper update request could not be sent.';
        }
      });
      modal.querySelector('[data-action="cancel"]').focus();
    });
  }

  global.LinuxHelperUpdateUI = Object.freeze({
    STATUS_COPY,
    FAILURE_COPY,
    normalizeStatus,
    render,
    bind,
  });
}(typeof window !== 'undefined' ? window : globalThis));
