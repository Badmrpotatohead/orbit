// PROMPT #5868 — in-app Linux project setup and troubleshooting.
// This guide reads the existing roster, helper, project registration, and
// routing controllers. It does not own or persist any of those states.
(function installLinuxProjectSetupGuide(global) {
  'use strict';

  const INSTALL_COMMAND = 'wsl --install -d Ubuntu-24.04';
  const HELPER_RELEASE_ORIGIN = 'https://releases.sivants.com';
  const STEP_IDS = Object.freeze(['install', 'helper', 'project', 'agent', 'connect', 'ready']);
  const SUPPORTED_AGENT_COPY = Object.freeze({
    claude: {
      label: 'Claude Code',
      install: 'Choose Install and Orbit runs the official Claude Code installer inside Ubuntu.',
      signIn: 'Choose Sign in and Orbit opens an Ubuntu window where you finish signing in.',
      href: 'https://claude.ai/download',
      installable: true,
      signInCommand: 'claude /login',
    },
    codex: {
      label: 'Codex',
      install: 'Choose Install and Orbit runs the official Codex installer inside Ubuntu.',
      signIn: 'Choose Sign in and Orbit opens an Ubuntu window where you finish signing in.',
      href: 'https://www.npmjs.com/package/%40openai/codex',
      installable: true,
      signInCommand: 'codex login',
    },
    antigravity: {
      label: 'Antigravity',
      install: 'Install Antigravity inside Ubuntu using its official download instructions.',
      signIn: 'Open Antigravity inside Ubuntu and complete its sign-in there.',
      href: 'https://antigravity.google.com/download',
      installable: false,
      signInCommand: null,
    },
  });

  const TROUBLESHOOTING = Object.freeze({
    wsl_unavailable: ['install', 'WSL is unavailable', 'Windows could not report a working WSL installation.', 'Use the install command shown in step 1, restart Windows if asked, then choose Check again.'],
    no_supported_ubuntu: ['install', 'No supported Ubuntu installation', 'Orbit did not find Ubuntu 22.04 LTS or 24.04 LTS on WSL2.', 'Install Ubuntu 24.04 LTS, then choose Check again.'],
    helper_stopped: ['helper', 'Orbit helper stopped', 'Ubuntu is installed, but its Orbit helper is not connected.', 'Open Ubuntu and start the installed Orbit helper, then choose Check again.'],
    helper_offline: ['helper', 'Orbit helper offline', 'Orbit temporarily lost the Linux connection.', 'Check that Ubuntu is available and reconnect the helper, then choose Check again.'],
    setup_required: ['helper', 'Helper setup required', 'This Ubuntu installation has not finished Orbit helper setup.', 'Complete the supplied Orbit helper setup inside Ubuntu, then choose Check again.'],
    update_required: ['helper', 'Helper update required', 'The installed helper must be updated before project routing can change.', 'Use Update helper in step 2.'],
    incompatible: ['helper', 'Incompatible version', 'This Ubuntu setup or helper version is not supported.', 'Use x64 Ubuntu 22.04 or 24.04 on WSL2 with systemd enabled, then choose Check again.'],
    credentials_locked: ['helper', 'Credentials locked', 'The helper cannot use its stored sign-in state.', 'Unlock the Linux credentials in Ubuntu, then choose Check again.'],
    cli_missing: ['agent', 'Agent CLI missing', 'The selected AI tool is not installed in Ubuntu.', 'Follow the install guidance in step 4, then choose Check again.'],
    cli_auth_required: ['agent', 'Agent sign-in required', 'The selected AI tool is installed but not signed in inside Ubuntu.', 'Sign in from Ubuntu, then choose Check again.'],
    project_unregistered: ['project', 'Project not registered', 'Orbit cannot find this project in the selected Ubuntu environment.', 'Create or clone it inside Ubuntu, run orbit-helper add for that Linux path as shown in step 3, then return to step 5.'],
    assigned_elsewhere: ['connect', 'Project assigned elsewhere', 'The project is currently assigned to another environment.', 'Open Project Settings and review the current assignment before trying again.'],
    routing_active_work: ['connect', 'Active work prevents routing', 'Orbit found project work that must not move while it is running.', 'Finish or cancel the active work, then retry from Project Settings.'],
    routing_recovery_required: ['connect', 'Routing recovery required', 'Orbit could not safely confirm the last project assignment change.', 'Use Reconcile assignment in Project Settings before doing more project work.'],
    unsafe_native_path: ['project', 'Project location is not Linux-native', 'The registered location points to Windows or a Windows filesystem bridge.', 'Clone or create the project under /home in Ubuntu and register that path.'],
  });
  const TROUBLESHOOTING_ALIASES = Object.freeze({
    unavailable: 'wsl_unavailable',
    offline: 'helper_offline',
    authentication_failed: 'helper_offline',
    protocol_incompatible: 'incompatible',
    capability_unsupported: 'incompatible',
    cli_not_authenticated: 'cli_auth_required',
    project_routed_elsewhere: 'assigned_elsewhere',
    project_unavailable: 'helper_offline',
    routing_conflict: 'routing_recovery_required',
  });

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[character]));
  }

  function helperReleaseLinks() {
    const version = String(global.ORBIT_VERSION || global.orbit?.runtime?.version || '').trim().replace(/^v/i, '');
    if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) return '';
    const tag = encodeURIComponent(`v${version}`);
    const base = `${HELPER_RELEASE_ORIGIN}/download/${tag}`;
    const archive = `orbit-linux-helper-${version}-linux-x64.tar.gz`;
    const manifest = `orbit-linux-helper-${version}-linux-x64.manifest.json`;
    return `<div class="lpsg-callout"><strong>Download the files with your browser</strong><p>If Orbit cannot reach the release, download both files, then choose <strong>Use a file I downloaded</strong>.</p><div class="prui-action-row"><a class="lpsg-button secondary" href="${esc(`${base}/${archive}`)}" target="_blank" rel="noopener">Download archive</a><a class="lpsg-button secondary" href="${esc(`${base}/${manifest}`)}" target="_blank" rel="noopener">Download manifest</a></div></div>`;
  }

  function helperProgressCopy(progress = {}) {
    const received = Number(progress.receivedBytes);
    const total = Number(progress.totalBytes);
    if (!Number.isFinite(received) || !Number.isFinite(total) || total <= 0) return 'Preparing the downloaded helper…';
    const percent = Math.min(100, Math.max(0, Math.round((received / total) * 100)));
    const megabytes = total / (1024 * 1024);
    const totalLabel = `${megabytes >= 10 ? Math.round(megabytes) : megabytes.toFixed(1)} MB`;
    return `${progress.phase === 'verify' ? 'Verifying helper' : 'Downloading helper'}: ${percent}% of ${totalLabel}`;
  }

  function isLinuxNativePath(value) {
    const path = String(value || '').trim().replace(/\\/g, '/');
    if (!path.startsWith('/') || path.startsWith('//')) return false;
    if (/^\/mnt\/[a-z](?:\/|$)/i.test(path)) return false;
    if (/^\/(?:run\/desktop\/mnt|media\/sf_|Volumes\/)/i.test(path)) return false;
    return !/(?:^|\/)\.\.(?:\/|$)/.test(path);
  }

  function normalizedAgentClis(node) {
    const source = Array.isArray(node?.agentClis) ? node.agentClis : [];
    const byId = new Map(source
      .filter((entry) => entry && SUPPORTED_AGENT_COPY[entry.id])
      .map((entry) => [entry.id, entry]));
    return Object.keys(SUPPORTED_AGENT_COPY).map((id) => {
      const entry = byId.get(id);
      const state = ['not_installed', 'sign_in_required', 'ready', 'unavailable'].includes(entry?.state)
        ? entry.state
        : 'unavailable';
      return Object.freeze({ id, label: SUPPORTED_AGENT_COPY[id].label, state });
    });
  }

  function deriveInstallState(payload = {}) {
    const readiness = payload.linuxReadiness || {};
    const rawNodes = Array.isArray(payload.nodes) ? payload.nodes : [];
    const linuxNodes = rawNodes.filter((node) => node?.environment === 'wsl2' || node?.platform === 'linux');
    const supported = linuxNodes.find((node) => (
      ['22.04', '24.04'].includes(String(node?.ubuntuVersion || node?.distributionVersion || ''))
      && String(node?.architecture || '').toLowerCase() === 'x64'
      && (node?.systemdAvailable === true || node?.systemd?.state === 'running')
    ));
    const unsupported = linuxNodes.find((node) => !supported || node !== supported);
    if (supported) return Object.freeze({ state: 'ready', node: supported, readiness });
    if (unsupported) return Object.freeze({ state: 'unsupported', node: unsupported, readiness });
    if (readiness.state === 'wsl_unavailable') return Object.freeze({ state: 'wsl_unavailable', node: null, readiness });
    if (readiness.state === 'supported_stopped') return Object.freeze({ state: 'supported_stopped', node: null, readiness });
    if (readiness.state === 'supported_found') return Object.freeze({ state: 'supported_found', node: null, readiness });
    return Object.freeze({ state: 'no_supported_ubuntu', node: null, readiness });
  }

  function deriveHelperState(node) {
    if (!node) return 'setup_required';
    if (node.online === false || node.availability === 'temporarily_unavailable') return 'helper_offline';
    if (node.helperState === 'stopped' || node.serviceState === 'stopped') return 'helper_stopped';
    if (node.credentialState === 'locked' || node.credentialsLocked === true) return 'credentials_locked';
    if (node.updateState === 'required' || node.updateRequired === true
      || node.compatibilityResult?.code === 'update_required') return 'update_required';
    if (node.setupState === 'required' || node.setupRequired === true) return 'setup_required';
    if (node.compatibilityState === 'incompatible'
      || node.compatibilityResult?.compatible === false
      || node.protocolCompatible === false) return 'incompatible';
    return 'ready';
  }

  function setupSnapshot(payload = {}, routingController = null) {
    const install = deriveInstallState(payload);
    const linuxNodes = (Array.isArray(payload.nodes) ? payload.nodes : [])
      .filter((node) => node?.environment === 'wsl2' || node?.platform === 'linux');
    const selected = linuxNodes.find((node) => (
      node.nodeId === routingController?.selectedNodeId
      || node.nodeId === routingController?.source?.authorityNodeId
    )) || install.node || linuxNodes[0] || null;
    const helper = deriveHelperState(selected);
    const registration = routingController?.target || routingController?.source || null;
    const path = String(registration?.pathDisplay || registration?.canonicalPath || '');
    const projectStoredInUbuntu = isLinuxNativePath(path);
    const projectRegistered = Boolean(registration?.registrationId && projectStoredInUbuntu);
    const capabilities = new Set(Array.isArray(registration?.capabilities) ? registration.capabilities : []);
    const filesReady = projectRegistered && (
      capabilities.has('project-routing-v1')
      || capabilities.has('project-files-v1')
      || registration?.availability === 'available'
    );
    const agentClis = normalizedAgentClis(selected);
    const selectedAgent = routingController?.projectAgentId
      ? agentClis.find((entry) => entry.id === routingController.projectAgentId) || {
        id: routingController.projectAgentId,
        state: 'unavailable',
      }
      : null;
    const routedToLinux = Boolean(
      projectRegistered
      && selected
      && selected.nodeId === registration?.authorityNodeId,
    );
    return Object.freeze({
      install,
      selected,
      helper,
      path,
      projectStoredInUbuntu,
      projectRegistered,
      filesReady,
      agentClis,
      selectedAgent,
      routedToLinux,
      ready: install.state === 'ready'
        && helper === 'ready'
        && projectStoredInUbuntu
        && projectRegistered
        && filesReady
        && (!selectedAgent || selectedAgent.state === 'ready')
        && routedToLinux,
    });
  }

  function styles() {
    if (!global.document || global.document.getElementById('linux-project-setup-guide-styles')) return;
    const sheet = global.document.createElement('style');
    sheet.id = 'linux-project-setup-guide-styles';
    sheet.textContent = `
      .lpsg-backdrop{position:fixed;inset:0;z-index:12000;display:grid;place-items:center;padding:16px;background:rgba(42,33,23,.58)}
      .lpsg{width:min(900px,100%);max-height:min(820px,calc(100vh - 32px));display:grid;grid-template-rows:auto minmax(0,1fr);overflow:hidden;border:1px solid #C9BB9D;border-radius:16px;background:var(--parchment-background);color:var(--parchment-text-high);box-shadow:0 24px 70px rgba(42,33,23,.34)}
      .lpsg-header{display:flex;align-items:flex-start;gap:12px;padding:16px 18px;border-bottom:1px solid var(--parchment-border);background:var(--parchment-background-raised)}
      .lpsg-header-copy{flex:1;min-width:0}.lpsg-title{margin:0;font-size:17px;line-height:1.3}.lpsg-subtitle{margin:4px 0 0;color:#756A55;font-size:11.5px;line-height:1.45}
      .lpsg-close,.lpsg-button,.lpsg-step{min-height:36px;border-radius:8px;font:650 11.5px/1.25 inherit;cursor:pointer}
      .lpsg-close{padding:7px 11px;border:1px solid #C9BB9D;background:var(--parchment-surface);color:var(--parchment-text)}
      .lpsg-layout{min-height:0;display:grid;grid-template-columns:210px minmax(0,1fr)}
      .lpsg-nav{overflow:auto;padding:12px;border-right:1px solid var(--parchment-border);background:#EFE7D6}
      .lpsg-step{width:100%;display:grid;grid-template-columns:26px minmax(0,1fr);align-items:center;gap:8px;margin:0 0 5px;padding:8px 9px;border:1px solid transparent;background:transparent;color:var(--parchment-text);text-align:left}
      .lpsg-step[aria-current='step']{border-color:#C9BB9D;background:var(--parchment-surface)}.lpsg-step:focus-visible,.lpsg-close:focus-visible,.lpsg-button:focus-visible,.lpsg-copy:focus-visible{outline:2px solid #8D4B00;outline-offset:2px}
      .lpsg-number{width:24px;height:24px;display:grid;place-items:center;border-radius:999px;background:#DDD1B8;color:#66543D;font-size:10.5px}.lpsg-step[aria-current='step'] .lpsg-number{background:#8D4B00;color:#fff}
      .lpsg-content{min-width:0;overflow:auto;padding:20px}.lpsg-panel{display:flex;flex-direction:column;gap:13px}.lpsg-panel h3{margin:0;font-size:16px}.lpsg-panel h4{margin:0;font-size:12px}.lpsg-copytext{margin:0;color:#6F634E;font-size:12px;line-height:1.55}
      .lpsg-callout{padding:13px;border:1px solid #D9B474;border-radius:10px;background:#FFF8E8}.lpsg-callout strong{display:block;margin-bottom:4px;font-size:12.5px}.lpsg-callout p{margin:4px 0;color:#604C2E;font-size:11.5px;line-height:1.5}
      .lpsg-state{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px;align-items:center;padding:12px;border:1px solid var(--parchment-border);border-radius:10px;background:var(--parchment-surface)}.lpsg-state[data-tone='ok']{border-color:#A8CBB2}.lpsg-state[data-tone='error']{border-color:#D8A9A2}.lpsg-state-label{font-size:12px;font-weight:700}.lpsg-state-copy{margin-top:3px;color:#756A55;font-size:11px;line-height:1.45}
      .lpsg-button{display:inline-flex;align-items:center;justify-content:center;padding:8px 13px;border:1px solid var(--parchment-amber);background:var(--parchment-amber);color:#fff;text-decoration:none}.lpsg-button.secondary{border-color:#C9BB9D;background:var(--parchment-surface);color:var(--parchment-text)}.lpsg-button:disabled{opacity:.48;cursor:not-allowed}
      .lpsg-code-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;align-items:center}.lpsg-code{min-width:0;padding:10px;border:1px solid #D8C9AA;border-radius:8px;background:#2D2822;color:#F9EBD0;font:11px/1.45 'Geist Mono',ui-monospace,monospace;overflow:auto}
      .lpsg-copy{min-height:36px;padding:8px 11px;border:1px solid #C9BB9D;border-radius:8px;background:var(--parchment-surface);color:var(--parchment-text);cursor:pointer;font:650 11px/1.2 inherit}
      .lpsg-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.lpsg-card{min-width:0;padding:11px;border:1px solid var(--parchment-border);border-radius:9px;background:var(--parchment-surface)}.lpsg-card p{margin:4px 0 0;color:#756A55;font-size:11px;line-height:1.45}
      .lpsg-checklist{display:flex;flex-direction:column;gap:7px}.lpsg-check{display:grid;grid-template-columns:18px minmax(0,1fr) auto;gap:8px;align-items:center;padding:9px 10px;border:1px solid var(--parchment-border);border-radius:8px;background:var(--parchment-surface);font-size:11.5px}.lpsg-check-mark{color:#8B6B42}.lpsg-check[data-complete='true'] .lpsg-check-mark{color:#2E7D4D}
      .lpsg-trouble{border-top:1px solid var(--parchment-border);padding-top:12px}.lpsg-trouble summary{cursor:pointer;color:#6B4B28;font-size:11.5px;font-weight:700}.lpsg-trouble-list{display:flex;flex-direction:column;gap:7px;margin-top:9px}.lpsg-trouble-row{padding:10px;border:1px solid var(--parchment-border);border-radius:8px;background:var(--parchment-surface)}.lpsg-trouble-row strong{display:block;font-size:11.5px}.lpsg-trouble-row p{margin:3px 0;color:#756A55;font-size:10.5px;line-height:1.45}.lpsg-trouble-row button{border:0;background:none;color:#8D4B00;padding:2px 0;font:700 10.5px/1.3 inherit;cursor:pointer}
      .lpsg-ready{padding:14px;border:1px solid #A8CBB2;border-radius:10px;background:#F0F8F2}.lpsg-ready h4{color:#245F3A;font-size:14px}.lpsg-live{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
      .lpsg .lhui{display:flex;flex-direction:column;gap:8px;padding:12px;border:1px solid var(--parchment-border);border-radius:10px;background:var(--parchment-surface)}.lpsg .prui-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}.lpsg .prui-name{color:var(--parchment-text-high);font-size:12px;font-weight:700}.lpsg .prui-meta{margin-top:2px;color:#756A55;font:10.5px/1.4 'Geist Mono',ui-monospace,monospace}.lpsg .prui-copy{margin:0;color:#756A55;font-size:11px;line-height:1.45}.lpsg .prui-status{display:inline-flex;align-items:center;gap:6px;color:var(--parchment-text);font-size:10.5px;font-weight:700}.lpsg .prui-status::before{content:'';width:7px;height:7px;border-radius:999px;background:#3A8758}.lpsg .prui-status[data-tone='warning']::before{background:#B06B18}.lpsg .prui-status[data-tone='error']::before{background:#B23A3A}.lpsg .prui-error{padding:9px 10px;border:1px solid rgba(178,58,58,.28);border-radius:8px;color:#8E2F2F;background:rgba(178,58,58,.06);font-size:11px;line-height:1.45}.lpsg .prui-action{align-self:flex-start;min-height:36px;padding:8px 13px;border-radius:7px;border:1px solid var(--parchment-amber);background:var(--parchment-amber);color:#fff;cursor:pointer;font:650 11.5px/1.2 inherit}.lpsg .prui-live{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
      .prui-action-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.prui-guide-link,.setup-linux-guide-btn{border:0;background:none;color:#8D4B00;text-decoration:underline;text-underline-offset:2px;cursor:pointer;font:650 11px/1.3 inherit;padding:5px 1px}
      @media(max-width:650px){.lpsg-backdrop{padding:8px;align-items:end}.lpsg{max-height:calc(100vh - 16px);border-radius:14px 14px 8px 8px}.lpsg-layout{grid-template-columns:1fr;grid-template-rows:auto minmax(0,1fr)}.lpsg-nav{display:flex;gap:5px;overflow:auto;border-right:0;border-bottom:1px solid var(--parchment-border);padding:8px}.lpsg-step{flex:0 0 auto;width:auto;grid-template-columns:22px auto;margin:0;padding:6px 8px}.lpsg-number{width:20px;height:20px}.lpsg-content{padding:14px}.lpsg-grid{grid-template-columns:1fr}.lpsg-state{grid-template-columns:1fr}.lpsg-state .lpsg-button{width:100%}.lpsg-code-row{grid-template-columns:1fr}.lpsg-copy{width:100%}.prui-action-row{align-items:stretch;flex-direction:column}}
    `;
    global.document.head.appendChild(sheet);
  }

  function installPanel(snapshot) {
    const map = {
      ready: ['Supported Ubuntu is ready', 'Orbit found a supported x64 Ubuntu installation with systemd enabled.', 'ok'],
      supported_found: ['Supported Ubuntu found', 'Ubuntu is installed. Finish opening it and connecting the Orbit helper.', 'warning'],
      supported_stopped: ['Ubuntu is stopped', 'A supported Ubuntu installation is available but not currently running.', 'warning'],
      unsupported: ['Ubuntu configuration is not supported', 'Use WSL2, x64, Ubuntu 22.04 or 24.04 LTS, with systemd enabled.', 'error'],
      wsl_unavailable: ['WSL is unavailable', 'Windows could not report a working WSL installation.', 'error'],
      no_supported_ubuntu: ['No supported Ubuntu installation', 'Install Ubuntu 22.04 or 24.04 LTS on WSL2. Ubuntu 24.04 is recommended for new installations.', 'error'],
    };
    const copy = map[snapshot.install.state] || map.no_supported_ubuntu;
    return `
      <section class="lpsg-panel" data-guide-panel="install" aria-labelledby="lpsg-panel-title">
        <h3 id="lpsg-panel-title">1. Install Linux</h3>
        <p class="lpsg-copytext">Orbit supports WSL2 with x64 Ubuntu 22.04 LTS or Ubuntu 24.04 LTS and systemd enabled. Ubuntu 24.04 is recommended for new installations.</p>
        <div class="lpsg-state" data-tone="${copy[2]}"><div><div class="lpsg-state-label">${copy[0]}</div><div class="lpsg-state-copy">${copy[1]}</div></div><button type="button" class="lpsg-button secondary" data-action="refresh">Check again</button></div>
        ${['wsl_unavailable', 'no_supported_ubuntu'].includes(snapshot.install.state) ? `
          <div class="lpsg-callout"><strong>Install from Windows</strong><p>Open PowerShell as an administrator and copy this verified Microsoft command. Orbit will never run it for you. Windows may ask you to restart.</p>
            <div class="lpsg-code-row"><code class="lpsg-code">${INSTALL_COMMAND}</code><button type="button" class="lpsg-copy" data-copy="${INSTALL_COMMAND}">Copy command</button></div>
          </div>` : ''}
      </section>`;
  }

  function helperPanel(snapshot) {
    const map = {
      ready: ['Orbit helper connected', 'The installed helper is connected and supported.', 'ok', 'Check again'],
      setup_required: ['Helper setup required', 'Complete the supplied Orbit helper setup from inside Ubuntu.', 'warning', 'Check again'],
      helper_stopped: ['Orbit helper stopped', 'Open Ubuntu and start the installed Orbit helper.', 'warning', 'Check again'],
      helper_offline: ['Orbit helper offline', 'Check the Ubuntu connection and reconnect the installed helper.', 'error', 'Check again'],
      update_required: ['Helper update required', 'Use Orbit’s verified helper update below before changing project routing.', 'error', 'Update helper'],
      incompatible: ['Incompatible Ubuntu setup or helper', 'Use a supported Ubuntu configuration and current Orbit helper.', 'error', 'Check again'],
      credentials_locked: ['Linux credentials locked', 'Unlock the credentials from inside Ubuntu. Orbit will not copy credentials from Windows.', 'error', 'Check again'],
    };
    const copy = map[snapshot.helper] || map.setup_required;
    const updateUi = snapshot.helper === 'update_required'
      ? (global.LinuxHelperUpdateUI?.render?.(snapshot.selected) || '')
      : '';
    return `
      <section class="lpsg-panel" data-guide-panel="helper" aria-labelledby="lpsg-panel-title">
        <h3 id="lpsg-panel-title">2. Install or update the Orbit helper</h3>
        <p class="lpsg-copytext">The Orbit helper connects this Ubuntu installation to the Windows dashboard. Setup, start, update, and recovery stay owned by the existing helper controls.</p>
        <div class="lpsg-state" data-tone="${copy[2]}"><div><div class="lpsg-state-label">${copy[0]}</div><div class="lpsg-state-copy">${copy[1]}</div></div>${snapshot.helper === 'update_required' && updateUi ? '' : `<button type="button" class="lpsg-button secondary" data-action="refresh">${copy[3]}</button>`}</div>
        ${updateUi}
        ${helperInstallControl(snapshot)}
        ${helperConnectControl(snapshot)}
        <div class="lpsg-callout"><strong>Credentials stay in Ubuntu</strong><p>Orbit does not copy sign-in data or secrets from Windows into Linux.</p></div>
      </section>`;
  }

  function projectPanel() {
    return `
      <section class="lpsg-panel" data-guide-panel="project" aria-labelledby="lpsg-panel-title">
        <h3 id="lpsg-panel-title">3. Put the project in Ubuntu</h3>
        <div class="lpsg-callout">
          <strong>The project must already exist inside Ubuntu</strong>
          <p>Use a Linux path such as <code>/home/user/projects/my-app</code>.</p>
          <p>Orbit does not move, copy, convert, or sync a Windows project into Linux.</p>
          <p><code>C:\\...</code>, <code>/mnt/c/...</code>, <code>\\\\wsl$</code>, and <code>\\\\wsl.localhost</code> are not valid locations for a Linux-routed project.</p>
          <p>Clone or create the project from inside Ubuntu before connecting it to Orbit.</p>
        </div>
        <div class="lpsg-grid">
          <div class="lpsg-card"><h4>Clone an existing repository</h4><p>Use obvious placeholders and replace them yourself.</p><div class="lpsg-code-row" style="margin-top:8px"><code class="lpsg-code">git clone https://example.com/your-account/your-repository.git ~/projects/my-app</code><button type="button" class="lpsg-copy" data-copy="git clone https://example.com/your-account/your-repository.git ~/projects/my-app">Copy</button></div></div>
          <div class="lpsg-card"><h4>Create a new project directory</h4><p>Create it from an Ubuntu terminal.</p><div class="lpsg-code-row" style="margin-top:8px"><code class="lpsg-code">mkdir -p ~/projects/my-app &amp;&amp; cd ~/projects/my-app</code><button type="button" class="lpsg-copy" data-copy="mkdir -p ~/projects/my-app && cd ~/projects/my-app">Copy</button></div></div>
        </div>
        <div class="lpsg-card"><h4>Identify the Linux path</h4><p>From the project directory in Ubuntu, run this and use the absolute path it prints.</p><div class="lpsg-code-row" style="margin-top:8px"><code class="lpsg-code">pwd</code><button type="button" class="lpsg-copy" data-copy="pwd">Copy</button></div></div>
        <div class="lpsg-card"><h4>Tell the Ubuntu helper about it</h4><p>The helper runs as your own Ubuntu login, so any folder in your home works. Run this once from the project directory, replacing <code>my-app</code> with the name you want to see in Orbit.</p><div class="lpsg-code-row" style="margin-top:8px"><code class="lpsg-code">orbit-helper add my-app --path "$(pwd)"</code><button type="button" class="lpsg-copy" data-copy="orbit-helper add my-app --path &quot;$(pwd)&quot;">Copy</button></div><p>Then choose Check again. A folder on a Windows drive, including anything under <code>/mnt</code>, cannot be used.</p></div>
      </section>`;
  }

  function agentPanel(snapshot, busyId = '', agentMessage = '') {
    const states = {
      not_installed: ['Not installed', 'warning'],
      sign_in_required: ['Sign-in required', 'warning'],
      ready: ['Ready', 'ok'],
      unavailable: ['Unavailable', 'error'],
    };
    return `
      <section class="lpsg-panel" data-guide-panel="agent" aria-labelledby="lpsg-panel-title">
        <h3 id="lpsg-panel-title">4. Set up an agent</h3>
        <p class="lpsg-copytext">An AI agent is optional. Projects without one can still use Linux files, Git, commands, servers, and builds.</p>
        <div class="lpsg-checklist">${snapshot.agentClis.map((agent) => {
          const copy = SUPPORTED_AGENT_COPY[agent.id];
          const stateCopy = states[agent.state];
          const guidance = agent.state === 'not_installed' ? copy.install
            : agent.state === 'sign_in_required' ? copy.signIn
              : agent.state === 'ready' ? 'Installed and signed in inside Ubuntu.'
                : 'Orbit does not have a verified Linux-local status for this CLI.';
          const busy = busyId === agent.id;
          const action = agent.state === 'not_installed'
            ? (copy.installable
              ? `<button type="button" class="lpsg-button secondary" data-action="install-agent" data-agent-id="${esc(agent.id)}" ${busy ? 'disabled' : ''}>${busy ? 'Working…' : 'Install'}</button>`
              : `<a class="lpsg-button secondary" href="${esc(copy.href)}" target="_blank" rel="noopener">Open install guide</a>`)
            : agent.state === 'sign_in_required' && copy.signInCommand
              ? `<button type="button" class="lpsg-button secondary" data-action="sign-in-agent" data-agent-id="${esc(agent.id)}" ${busy ? 'disabled' : ''}>${busy ? 'Working…' : 'Sign in'}</button>`
              : '';
          return `<div class="lpsg-state" data-tone="${stateCopy[1]}" data-agent="${esc(agent.id)}" data-agent-state="${esc(agent.state)}"><div><div class="lpsg-state-label">${esc(agent.label)} · ${stateCopy[0]}</div><div class="lpsg-state-copy">${esc(guidance)}</div></div>${action}</div>`;
        }).join('')}</div>
        ${agentMessage ? `<div class="lpsg-state-copy" data-agent-message>${esc(agentMessage)}</div>` : ''}
        <div class="lpsg-callout"><strong>Sign in from Ubuntu</strong><p>Windows authentication does not automatically apply in Ubuntu. Orbit never copies credentials between them and never displays your secrets.</p></div>
        <button type="button" class="lpsg-button secondary" data-action="refresh">Check again</button>
      </section>`;
  }

  function connectPanel(snapshot, hasProject) {
    const locked = global.ProjectRoutingUI?.isMutationBlocked?.(controllerState.options?.projectId) === true;
    return `
      <section class="lpsg-panel" data-guide-panel="connect" aria-labelledby="lpsg-panel-title">
        <h3 id="lpsg-panel-title">5. Connect the project</h3>
        <div class="lpsg-callout"><strong>Before you continue</strong><p>The project must already be stored and registered at a Linux-native path inside Ubuntu. Clicking <strong>Run this project in Linux</strong> does not copy or convert a Windows project.</p></div>
        <p class="lpsg-copytext">Project Settings will authenticate the selected environment, verify the supported helper, confirm the Linux registration and path, check required project features, and block the change while work or recovery is active. Its normal review and rollback safeguards remain in control.</p>
        <div class="lpsg-state" data-tone="${locked ? 'error' : hasProject ? 'warning' : 'error'}"><div><div class="lpsg-state-label">${locked ? 'Project change is locked' : hasProject ? 'Continue in Project Settings' : 'Open a project first'}</div><div class="lpsg-state-copy">${locked ? 'Finish the active work or required recovery before changing where this project runs.' : hasProject ? 'The existing routing flow performs the final checks and confirmation.' : 'Open Project Settings for the project you want to connect.'}</div></div>
          <button type="button" class="lpsg-button" data-action="open-routing" ${!hasProject || locked ? 'disabled' : ''}>Run this project in Linux</button>
        </div>
      </section>`;
  }

  function readyPanel(snapshot, hasProject) {
    const checks = [
      ['Linux installed', snapshot.install.state === 'ready'],
      ['Orbit helper connected', snapshot.helper === 'ready'],
      ['Project stored in Ubuntu', snapshot.projectStoredInUbuntu],
      ['Project registered', snapshot.projectRegistered],
      ['Git and file access ready', snapshot.filesReady],
      ['Selected agent ready, if applicable', !snapshot.selectedAgent || snapshot.selectedAgent.state === 'ready'],
    ];
    return `
      <section class="lpsg-panel" data-guide-panel="ready" aria-labelledby="lpsg-panel-title">
        <h3 id="lpsg-panel-title">6. Ready check</h3>
        <div class="lpsg-checklist">${checks.map(([label, complete]) => `<div class="lpsg-check" data-complete="${complete}"><span class="lpsg-check-mark" aria-hidden="true">${complete ? '✓' : '○'}</span><span>${label}</span><span>${complete ? 'Ready' : 'Check'}</span></div>`).join('')}</div>
        ${snapshot.ready ? `<div class="lpsg-ready" role="status"><h4>Linux connection ready</h4><p class="lpsg-copytext">Orbit will run this project’s files, Git, commands, and AI tools in Ubuntu. You can keep using Orbit normally on Windows.</p></div>` : `<div class="lpsg-state" data-tone="warning"><div><div class="lpsg-state-label">Setup is not complete yet</div><div class="lpsg-state-copy">Open the steps marked Check, then use Check again.</div></div><button type="button" class="lpsg-button secondary" data-action="refresh">Check again</button></div>`}
        <button type="button" class="lpsg-button" data-action="open-project" ${!hasProject ? 'disabled' : ''}>Open project</button>
        <details class="lpsg-card"><summary><strong>What changes when a project runs in Linux</strong></summary>
          <p>Orbit’s dashboard stays on Windows.</p><p>Project files, Git, file watching, commands, agents, servers, builds, and releases run inside Ubuntu.</p><p>Preview safely opens Linux-hosted development servers in your Windows browser.</p><p>Open in editor uses Orbit’s controlled editor integration.</p><p>A temporary disconnection never silently moves work back to Windows.</p><p>Orbit never uses a slower Windows filesystem bridge for Linux-routed project work.</p>
        </details>
        <div class="lpsg-callout"><strong>Memtrace Govern: Experimental—currently unavailable</strong><p>This does not affect ordinary Linux projects, agents, Git, files, servers, or builds.</p></div>
      </section>`;
  }

  function troubleshootingHtml() {
    return `<details class="lpsg-trouble"><summary>Troubleshooting</summary><div class="lpsg-trouble-list">${
      Object.entries(TROUBLESHOOTING).map(([code, item]) => `<div class="lpsg-trouble-row" data-troubleshooting-code="${esc(code)}"><strong>${esc(item[1])}</strong><p>${esc(item[2])}</p><p>${esc(item[3])}</p><button type="button" data-guide-step="${esc(item[0])}">Open relevant step</button></div>`).join('')
    }</div></details>`;
  }

  const controllerState = {
    modal: null,
    options: null,
    payload: null,
    step: 'install',
    liveMessage: '',
    helperConnectBusy: false,
    helperConnectMessage: '',
    helperConnectCommand: '',
    helperInstallBusy: false,
    helperInstallMessage: '',
    helperInstallCommand: '',
    helperInstallSteps: [],
    helperInstallProgress: '',
    helperProgressCleanup: null,
    agentBusyId: '',
    agentMessage: '',
  };

  // The helper cannot join the account by itself: provisioning needs the
  // account token that only this desktop holds. "Connect helper" provisions
  // for the helper's own identity and hands the result to its admin channel.
  function helperConnectDistro(snapshot) {
    if (snapshot.helper === 'ready') return null;
    const distributions = snapshot.install?.readiness?.distributions || [];
    const supported = distributions.filter((entry) => entry && entry.supported);
    return supported[0]?.name || null;
  }

  function helperConnectControl(snapshot) {
    const distro = helperConnectDistro(snapshot);
    if (!distro) return '';
    const busy = controllerState.helperConnectBusy === true;
    const message = controllerState.helperConnectMessage || '';
    const command = controllerState.helperConnectCommand || '';
    return `
      <div class="lpsg-state" data-tone="${command ? 'warning' : 'ok'}" data-guide-connect-helper="${esc(distro)}">
        <div>
          <div class="lpsg-state-label">Connect this helper to your account</div>
          <div class="lpsg-state-copy">Orbit sets up ${esc(distro)} with its own connection to your Sivants account from this computer. Ubuntu never needs a browser sign-in or a pasted key.</div>
          ${message ? `<div class="lpsg-state-copy">${esc(message)}</div>` : ''}
          ${command ? `<div class="lpsg-code-row" style="margin-top:8px"><code class="lpsg-code">${esc(command)}</code><button type="button" class="lpsg-copy" data-copy="${esc(command)}">Copy</button></div>` : ''}
        </div>
        <button type="button" class="lpsg-button" data-action="connect-helper" ${busy ? 'disabled' : ''}>${busy ? 'Connecting…' : 'Connect helper'}</button>
      </div>`;
  }

  // Step 2's one action. Orbit fetches the helper built for this version of
  // Orbit, puts it in Ubuntu, and sets it up. Ubuntu asks for your password
  // once; Orbit never sees or stores it.
  function helperInstallControl(snapshot) {
    if (snapshot.helper === 'ready') return '';
    const distro = helperConnectDistro(snapshot) || snapshot.install?.readiness?.distributions?.find((entry) => entry?.supported)?.name;
    if (!distro) return '';
    const busy = controllerState.helperInstallBusy === true;
    const upgrade = snapshot.helper === 'update_required';
    const label = upgrade ? 'Update helper' : 'Install helper';
    const message = controllerState.helperInstallMessage || '';
    const command = controllerState.helperInstallCommand || '';
    const steps = Array.isArray(controllerState.helperInstallSteps) ? controllerState.helperInstallSteps : [];
    const progress = controllerState.helperInstallProgress || '';
    return `
      <div class="lpsg-state" data-tone="${command ? 'warning' : 'ok'}" data-guide-install-helper="${esc(distro)}">
        <div>
          <div class="lpsg-state-label">${label} for ${esc(distro)}</div>
          <div class="lpsg-state-copy">Orbit puts the Orbit helper built for this version of Orbit into ${esc(distro)} and sets it up. Nothing is compiled on your computer. Ubuntu asks for your password once.</div>
          ${message ? `<div class="lpsg-state-copy" data-install-message>${esc(message)}</div>` : ''}
          ${progress ? `<div class="lpsg-state-copy" data-helper-progress>${esc(progress)}</div>` : ''}
          ${steps.length ? `<ul class="lpsg-state-copy" data-install-steps>${steps.map((step) => `<li>${esc(step.label || step)}</li>`).join('')}</ul>` : ''}
          ${command ? `<div class="lpsg-code-row" style="margin-top:8px"><code class="lpsg-code">${esc(command)}</code><button type="button" class="lpsg-copy" data-copy="${esc(command)}">Copy</button></div>` : ''}
        </div>
         <div class="prui-action-row"><button type="button" class="lpsg-button" data-action="install-helper" ${busy ? 'disabled' : ''}>${busy ? 'Working…' : label}</button><button type="button" class="lpsg-button secondary" data-action="install-helper-file" ${busy ? 'disabled' : ''}>Use a file I downloaded</button></div>
      </div>
      ${helperReleaseLinks()}`;
  }

  function updateHelperProgress(progress) {
    controllerState.helperInstallProgress = helperProgressCopy(progress);
    const node = controllerState.modal?.querySelector('[data-helper-progress]');
    if (node) node.textContent = controllerState.helperInstallProgress;
    else render();
  }

  async function installHelper(fromFile = false) {
    const snapshot = setupSnapshot(controllerState.payload || {}, controllerState.options?.routingController);
    const distro = helperConnectDistro(snapshot) || snapshot.install?.readiness?.distributions?.find((entry) => entry?.supported)?.name;
    if (!distro) return;
    controllerState.helperInstallBusy = true;
    controllerState.helperInstallMessage = fromFile
      ? 'Choose the downloaded helper archive. Orbit will verify it before staging.'
      : 'Setting up the Orbit helper in Ubuntu. This can take a few minutes.';
    controllerState.helperInstallCommand = '';
    controllerState.helperInstallSteps = [];
    controllerState.helperInstallProgress = fromFile ? 'Preparing the downloaded helper…' : 'Preparing helper download…';
    render();
    let result = null;
    try {
      const payload = { distro, action: snapshot.helper === 'update_required' ? 'upgrade' : 'install' };
      result = fromFile
        ? await global.orbit?.sivants?.installHelperFromFile?.(payload)
        : await global.orbit?.sivants?.installHelper?.(payload);
    } catch (error) {
      result = { ok: false, error: error?.message || 'The Orbit helper setup did not finish.' };
    }
    controllerState.helperInstallBusy = false;
    controllerState.helperInstallProgress = '';
    controllerState.helperInstallCommand = String(result?.command || '');
    controllerState.helperInstallSteps = Array.isArray(result?.steps) ? result.steps : [];
    if (result?.ok) {
      controllerState.helperInstallMessage = result.restartRequired
        ? 'Background services were turned on. Close Ubuntu and open it again, then choose Install helper once more.'
        : 'The Orbit helper is set up. Connecting it to your account now.';
      await refresh();
      if (!result.restartRequired) await connectHelper();
      return;
    }
    controllerState.helperInstallMessage = String(result?.error || 'The Orbit helper setup did not finish.');
    await refresh();
    announce(controllerState.helperInstallMessage);
  }

  function announce(message) {
    controllerState.liveMessage = String(message || '');
    const live = controllerState.modal?.querySelector('.lpsg-live');
    if (live) live.textContent = controllerState.liveMessage;
  }

  async function agentAction(action, id) {
    const snapshot = setupSnapshot(controllerState.payload || {}, controllerState.options?.routingController);
    const distro = snapshot.install?.readiness?.distributions?.find((entry) => entry?.supported)?.name;
    if (!distro || !id) return;
    controllerState.agentBusyId = id;
    controllerState.agentMessage = action === 'install'
      ? 'Installing the tool inside Ubuntu.'
      : 'Opening a window where you can sign in.';
    render();
    let result = null;
    try {
      result = action === 'install'
        ? await global.orbit?.sivants?.installAgentCli?.({ distro, id })
        : await global.orbit?.sivants?.signInAgentCli?.({ distro, id });
    } catch (error) {
      result = { ok: false, error: error?.message || 'That did not finish.' };
    }
    controllerState.agentBusyId = '';
    controllerState.agentMessage = result?.ok
      ? (action === 'install'
        ? 'Installed. Choose Check again to confirm.'
        : 'Finish signing in in the window that opened, then choose Check again.')
      : String(result?.error || 'That did not finish.');
    await refresh();
    announce(controllerState.agentMessage);
  }

  async function connectHelper() {
    const distro = helperConnectDistro(setupSnapshot(controllerState.payload || {}, controllerState.options?.routingController));
    if (!distro) return;
    controllerState.helperConnectBusy = true;
    controllerState.helperConnectMessage = '';
    controllerState.helperConnectCommand = '';
    render();
    let result = null;
    try {
      result = await global.orbit?.sivants?.connectHelper?.({ distro });
    } catch (error) {
      result = { ok: false, error: error?.message || 'Connect helper failed.' };
    }
    controllerState.helperConnectBusy = false;
    controllerState.helperConnectCommand = String(result?.command || '');
    controllerState.helperConnectMessage = result?.ok
      ? 'Helper connected. Choose Check again to confirm.'
      : String(result?.error || 'Connect helper failed.');
    await refresh();
    controllerState.liveMessage = controllerState.helperConnectMessage;
    const live = controllerState.modal?.querySelector('.lpsg-live');
    if (live) live.textContent = controllerState.liveMessage;
  }


  async function refresh() {
    const fetchImpl = controllerState.options?.fetchImpl || global.fetch?.bind(global);
    const active = global.document?.activeElement;
    const restoreSelector = active?.getAttribute?.('data-action')
      ? `[data-action="${active.getAttribute('data-action')}"]`
      : active?.getAttribute?.('data-guide-step')
        ? `[data-guide-step="${active.getAttribute('data-guide-step')}"]`
        : null;
    try {
      const response = await fetchImpl('/api/nodes', { cache: 'no-store' });
      controllerState.payload = await response.json();
      controllerState.liveMessage = 'Linux setup status checked.';
    } catch {
      controllerState.payload = {
        nodes: [],
        linuxReadiness: { state: 'wsl_unavailable', distributions: [] },
      };
      controllerState.liveMessage = 'Linux setup status could not be checked.';
    }
    render();
    if (restoreSelector) controllerState.modal?.querySelector(restoreSelector)?.focus?.();
  }

  function render() {
    const modal = controllerState.modal;
    if (!modal) return;
    const routingController = controllerState.options?.routingController || null;
    const snapshot = setupSnapshot(controllerState.payload || {}, routingController);
    const hasProject = Boolean(controllerState.options?.projectId && routingController);
    const panels = {
      install: () => installPanel(snapshot),
      helper: () => helperPanel(snapshot),
      project: () => projectPanel(snapshot),
      agent: () => agentPanel(snapshot, controllerState.agentBusyId, controllerState.agentMessage),
      connect: () => connectPanel(snapshot, hasProject),
      ready: () => readyPanel(snapshot, hasProject),
    };
    const labels = ['Install Linux', 'Orbit helper', 'Project in Ubuntu', 'Agent', 'Connect project', 'Ready check'];
    modal.innerHTML = `<div class="lpsg" role="dialog" aria-modal="true" aria-labelledby="lpsg-title">
      <header class="lpsg-header"><div class="lpsg-header-copy"><h2 id="lpsg-title" class="lpsg-title">Set up a Linux project</h2><p class="lpsg-subtitle">Configure, verify, and troubleshoot Ubuntu project routing without leaving Orbit.</p></div><button type="button" class="lpsg-close" data-action="close" aria-label="Close Linux project setup">Close</button></header>
      <div class="lpsg-layout"><nav class="lpsg-nav" aria-label="Linux project setup steps">${STEP_IDS.map((id, index) => `<button type="button" class="lpsg-step" data-guide-step="${id}" ${controllerState.step === id ? 'aria-current="step"' : ''}><span class="lpsg-number">${index + 1}</span><span>${labels[index]}</span></button>`).join('')}</nav>
        <main class="lpsg-content">${panels[controllerState.step]()}${troubleshootingHtml()}</main></div>
      <div class="lpsg-live" aria-live="polite" aria-atomic="true">${esc(controllerState.liveMessage)}</div>
    </div>`;
    bind();
    if (controllerState.step === 'helper' && snapshot.helper === 'update_required') {
      global.LinuxHelperUpdateUI?.bind?.(modal, {
        fetchImpl: controllerState.options?.fetchImpl || global.fetch?.bind(global),
        node: snapshot.selected,
      });
    }
  }

  function setStep(step, { focus = true } = {}) {
    if (!STEP_IDS.includes(step)) return;
    controllerState.step = step;
    render();
    if (focus) controllerState.modal?.querySelector('#lpsg-panel-title')?.setAttribute('tabindex', '-1');
    if (focus) controllerState.modal?.querySelector('#lpsg-panel-title')?.focus();
  }

  function close() {
    const returnFocus = controllerState.options?.returnFocus;
    controllerState.helperProgressCleanup?.();
    controllerState.helperProgressCleanup = null;
    controllerState.modal?.remove();
    controllerState.modal = null;
    returnFocus?.focus?.();
  }

  function onKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = [...controllerState.modal.querySelectorAll('button:not(:disabled),summary,[href],[tabindex]:not([tabindex="-1"])')];
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && global.document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && global.document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function bind() {
    const modal = controllerState.modal;
    modal.querySelector('[data-action="close"]')?.addEventListener('click', close);
    modal.querySelectorAll('[data-guide-step]').forEach((button) => button.addEventListener('click', () => setStep(button.dataset.guideStep)));
    modal.querySelectorAll('[data-action="refresh"]').forEach((button) => button.addEventListener('click', refresh));
    modal.querySelector('[data-action="connect-helper"]')?.addEventListener('click', connectHelper);
    modal.querySelector('[data-action="install-helper"]')?.addEventListener('click', () => installHelper(false));
    modal.querySelector('[data-action="install-helper-file"]')?.addEventListener('click', () => installHelper(true));
    modal.querySelectorAll('[data-action="install-agent"]').forEach((button) => button
      .addEventListener('click', () => agentAction('install', button.dataset.agentId)));
    modal.querySelectorAll('[data-action="sign-in-agent"]').forEach((button) => button
      .addEventListener('click', () => agentAction('sign-in', button.dataset.agentId)));
    modal.querySelectorAll('[data-copy]').forEach((button) => button.addEventListener('click', async () => {
      try {
        await global.navigator?.clipboard?.writeText?.(button.dataset.copy);
        button.textContent = 'Copied';
        controllerState.liveMessage = 'Command copied.';
      } catch {
        button.textContent = 'Copy failed';
        controllerState.liveMessage = 'The command could not be copied.';
      }
      const live = modal.querySelector('.lpsg-live');
      if (live) live.textContent = controllerState.liveMessage;
    }));
    modal.querySelector('[data-action="open-routing"]')?.addEventListener('click', () => {
      const routing = controllerState.options?.routingController;
      close();
      const button = routing?.root?.querySelector?.('[data-action="toggle-picker"]');
      button?.focus?.();
      button?.click?.();
    });
    modal.querySelector('[data-action="open-project"]')?.addEventListener('click', () => {
      const slug = controllerState.options?.projectSlug;
      close();
      if (slug && typeof global.openTabInActivePanel === 'function') {
        global.openTabInActivePanel('project-detail', { project: slug, label: slug });
      }
    });
  }

  async function open(options = {}) {
    styles();
    if (controllerState.modal) controllerState.modal.remove();
    controllerState.options = {
      ...options,
      returnFocus: options.returnFocus || global.document?.activeElement,
    };
    controllerState.step = STEP_IDS.includes(options.initialStep) ? options.initialStep : 'install';
    controllerState.liveMessage = '';
    controllerState.helperInstallProgress = '';
    const modal = global.document.createElement('div');
    modal.className = 'lpsg-backdrop';
    modal.addEventListener('keydown', onKeydown);
    controllerState.modal = modal;
    const onHelperDownloadProgress = controllerState.options?.onHelperDownloadProgress
      || global.orbit?.sivants?.onHelperDownloadProgress;
    controllerState.helperProgressCleanup = typeof onHelperDownloadProgress === 'function'
      ? onHelperDownloadProgress(updateHelperProgress)
      : null;
    global.document.body.appendChild(modal);
    render();
    modal.querySelector('[data-action="close"]')?.focus();
    await refresh();
    return Object.freeze({ close, setStep, refresh });
  }

  function openForCode(code, options = {}) {
    const normalized = TROUBLESHOOTING_ALIASES[String(code || '')] || String(code || '');
    const item = TROUBLESHOOTING[normalized];
    return open({ ...options, initialStep: item?.[0] || 'install' });
  }

  global.LinuxProjectSetupGuide = Object.freeze({
    INSTALL_COMMAND,
    STEP_IDS,
    TROUBLESHOOTING,
    TROUBLESHOOTING_ALIASES,
    isLinuxNativePath,
    normalizedAgentClis,
    deriveInstallState,
    deriveHelperState,
    setupSnapshot,
    open,
    openForCode,
    close,
  });
}(typeof window !== 'undefined' ? window : globalThis));
