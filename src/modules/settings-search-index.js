// Orbit #7454 — authoritative Settings destination and control search index.
//
// This is the only hand-maintained Settings search catalog. The sidebar and
// command palette consume the public functions below; neither keeps a second
// list of destinations or controls. Each control entry carries the metadata
// needed to find the real rendered control and honest recovery copy for
// conditional surfaces.
(function () {
  'use strict';

  const GROUPS = Object.freeze([
    { id: 'account', label: 'Account & Billing', icon: 'account_circle' },
    { id: 'ai', label: 'AI & Models', icon: 'auto_awesome' },
    { id: 'workspace', label: 'Workspace', icon: 'workspaces' },
    { id: 'system', label: 'System', icon: 'settings' },
  ]);

  const DESTINATIONS = Object.freeze([
    {
      id: 'account', oldId: 'account', group: 'account', label: 'Account', icon: 'person',
      description: 'Identity, client access, network reachability, subscription, and billing.',
      aliases: ['profile', 'sivants account', 'client connections'],
      controls: [
        { id: 'account-node-name', label: 'Node name', section: 'Network', description: 'Identifies this machine in the pipeline and on the Sivants relay.', aliases: ['machine name', 'computer name'], subTab: 'network', selector: '#settings-node-name' },
        { id: 'account-cli-token', label: 'Manual token auth', section: 'Sivants', description: 'Generate or revoke a one-time token for the Orbit CLI.', aliases: ['cli token', 'client token'], subTab: 'sivants' },
        { id: 'account-mcp-status', label: 'MCP client status', section: 'MCP', description: 'Claude.ai and ChatGPT client connections to this Orbit server.', aliases: ['chatgpt connection', 'claude ai connection'], subTab: 'mcp', selector: '#account-mcp-status' },
        { id: 'account-billing', label: 'Manage billing', section: 'Billing', description: 'Subscription, Sivants credits, and billing portal access.', aliases: ['subscription', 'credits', 'payment'], subTab: 'billing', selector: '#account-billing' },
        { id: 'account-relay-status', label: 'Relay status', section: 'Network', description: 'See whether this machine can reach the Sivants relay.', aliases: ['relay connection', 'network status'], subTab: 'network' },
      ],
    },
    {
      id: 'integrations', oldId: 'integrations', group: 'account', label: 'Integrations', icon: 'hub',
      description: 'Connected services and credentials Orbit uses with them.',
      aliases: ['github connection', 'api keys', 'connected services'],
      controls: [
        { id: 'integrations-github', label: 'GitHub', section: 'GitHub', description: 'Connect or disconnect the GitHub account used for project issue tracking.', aliases: ['repository issues', 'oauth'], selector: '#github-connection-section' },
        { id: 'integrations-api-keys', label: 'API keys', section: 'API keys', description: 'Open the Vault to manage provider credentials used by Orbit.', aliases: ['provider keys', 'vault credentials'] },
        { id: 'integrations-ai-chat', label: 'AI chat connection', section: 'AI chat connection (MCP)', description: 'Connect AI chat clients and inspect their connection requirements.', aliases: ['mcp services', 'external clients'], selector: '#integrations-panel' },
      ],
    },
    {
      id: 'mcp-servers', oldId: 'mcp-servers', group: 'account', label: 'MCP Servers', icon: 'lan',
      description: 'Tool servers that Orbit makes available to coding agents.',
      aliases: ['tool servers', 'model context protocol servers'],
      controls: [
        { id: 'mcp-configured-servers', kind: 'section', label: 'Configured servers', section: 'Configured servers', description: 'Enable, edit, or remove the MCP servers available to coding agents.', aliases: ['server list'], selector: '#mcp-servers-list' },
        { id: 'mcp-add-server', label: 'Add server', section: 'Add server', description: 'Add an HTTP or command-based MCP server.', aliases: ['new mcp server'], selector: '#mcp-add-server', focus: 'summary' },
        { id: 'mcp-server-name', label: 'Name', section: 'Add server', description: 'The display name for a new MCP server.', aliases: ['server name'], selector: '#mcp-server-name', disclosure: '#mcp-add-server', prepare: openMcpServerForm, requirement: 'Open Add server to create or edit an MCP server.' },
        { id: 'mcp-server-url', label: 'Server URL', section: 'Add server', description: 'The HTTPS address of a remote MCP server.', aliases: ['mcp endpoint', 'remote server address'], selector: '#mcp-server-url', disclosure: '#mcp-add-server', prepare: openMcpServerForm, requirement: 'Server URL is available while Add server is set to HTTP / Remote.' },
      ],
    },
    {
      id: 'model-tiers', oldId: 'model-tiers-agents', group: 'ai', label: 'Model Tiers & Agents', icon: 'tune',
      description: 'Model routing, agent providers, review routing, and reusable tier profiles.',
      aliases: ['models', 'routing', 'complexity tiers', 'providers'],
      controls: [
        { id: 'model-tier-profiles', label: 'Model tier profiles', section: 'Profiles', description: 'Save, apply, reset, and delete tier presets.', aliases: ['routing presets', 'profiles'] },
        { id: 'model-tier-local-toggle', label: 'Show local model tier', section: 'Tier routing', description: 'Show or hide the Local tier card. Off by default; hiding the card never disables the tier.', aliases: ['local tier', 'llama.cpp', 'devstral', 'show local'], selector: '#mt-local-tier-toggle' },
        { id: 'model-tier-local', label: 'Local tier model', section: 'Tier routing', description: 'The model served by your own local endpoint. Runs cost $0 and never fall back to a paid model.', aliases: ['local model', 'llama.cpp', 'local complexity'], selector: '#model-dropdown-local' },
        { id: 'model-tier-low', label: 'Low tier model', section: 'Tier routing', description: 'Routine refactors, copy edits, and documentation tweaks.', aliases: ['cheap model', 'low complexity'], selector: '#model-dropdown-low' },
        { id: 'model-tier-medium', label: 'Medium tier model', section: 'Tier routing', description: 'Day-to-day feature work and schema edits.', aliases: ['standard model', 'medium complexity'], selector: '#model-dropdown-medium' },
        { id: 'model-tier-high', label: 'High tier model', section: 'Tier routing', description: 'Complex features and architecture changes.', aliases: ['deep model', 'high complexity'], selector: '#model-dropdown-high' },
        { id: 'model-tier-ludicrous', label: 'Ludicrous (Preview) tier model', section: 'Tier routing', description: 'Advanced frontier models with higher usage costs.', aliases: ['frontier model', 'ludicrous complexity'], selector: '#model-dropdown-ludicrous' },
        { id: 'model-tier-coordinator', label: 'Coordinator review model', section: 'Tier routing', description: 'Gate 1 plan review and Gate 2 retrospective model.', aliases: ['coordinator model', 'gate review'], selector: '#model-dropdown-coordinatorReview' },
        { id: 'model-local-endpoints', kind: 'section', label: 'Local model endpoints', section: 'Local model endpoints', description: 'Configure local Ollama and compatible model endpoints.', aliases: ['ollama', 'lm studio'], selector: '#mt-subpanel-local-endpoints' },
        { id: 'model-prompt-review', kind: 'section', label: 'Prompt Review', section: 'Prompt Review', description: 'Choose automatic prompt-review behavior and review routing.', aliases: ['review settings', 'review toggle'], selector: '#mt-subpanel-review' },
      ],
    },
    {
      id: 'reviews', oldId: 'reviews', group: 'ai', label: 'Reviews', icon: 'rate_review',
      description: 'Standard prompt review and configurable Deep Review behavior.',
      aliases: ['prompt review', 'deep review', 'automatic reviews'],
      controls: [
        { id: 'reviews-standard', kind: 'section', label: 'Standard Prompt Review', section: 'Standard Prompt Review', description: 'Included review behavior and model routing for ordinary prompt review.', aliases: ['covered review'] },
        { id: 'reviews-pay-with', label: 'Pay with', section: 'Deep Review', description: 'Choose which billing source Deep Review runs against.', aliases: ['billing source', 'subscription or api key'], focus: '[name="authSource"]', requirement: 'Deep Review options appear after review settings finish loading.' },
        { id: 'reviews-agent', label: 'Reviewing agent', section: 'Deep Review', description: 'The agent session Deep Review runs on.', aliases: ['review runner', 'review harness'], focus: '[name="runnerId"]', requirement: 'Reviewing agents appear after review settings finish loading.' },
        { id: 'reviews-effort', label: 'Effort', section: 'Deep Review', description: 'How hard the reviewing model works.', aliases: ['reasoning effort', 'review depth'], focus: '[name="effort"]', requirement: 'Effort is available after review settings finish loading.' },
        { id: 'reviews-auto-high', label: 'Automatically Deep Review new High prompts', section: 'Automatic Deep Review', description: 'Uses the selected billing source for newly queued High prompts.', aliases: ['auto review high'], requirement: 'Automatic Deep Review options appear after review settings finish loading.' },
        { id: 'reviews-prompt', label: 'Review prompt', section: 'Deep Review', description: 'Customize the instructions used for Deep Review.', aliases: ['review instructions', 'restore shipped prompt'], selector: '#review-prompt-disclose', focus: '[name="reviewPrompt"]', requirement: 'The review prompt appears after review settings finish loading.' },
      ],
    },
    {
      id: 'agent-harnesses', oldId: 'agent-harnesses', group: 'ai', label: 'Agent Harnesses', icon: 'terminal',
      description: 'Installed coding agents, authentication status, permissions, and execution boundaries.',
      aliases: ['coding agents', 'cli agents', 'harness status'],
      controls: [
        { id: 'harness-refresh', label: 'Refresh statuses', section: 'Agent Harnesses', description: 'Check installed harnesses and their authentication status again.', aliases: ['detect agents', 'rescan harnesses'] },
        { id: 'harness-detected', kind: 'section', label: 'Detected on this computer', section: 'Detected on this computer', description: 'Harnesses that Orbit can currently dispatch.', aliases: ['available agents'] },
        { id: 'harness-permissions', label: 'Requested permission posture', section: 'Permissions & diagnostics', description: 'Choose how an editable harness asks for local permissions.', aliases: ['permission mode', 'auto review permissions'], requirement: 'This control appears inside a detected configurable CodeWhale, Grok, or OpenCode harness. Install or configure one, refresh statuses, then open its details.' },
        { id: 'harness-boundary', label: 'Execution boundary', section: 'Permissions & diagnostics', description: 'Limit an editable harness to the workspace or allow unrestricted host execution.', aliases: ['workspace only', 'host access'], requirement: 'This control appears inside a detected configurable CodeWhale, Grok, or OpenCode harness. Install or configure one, refresh statuses, then open its details.' },
        { id: 'harness-executable', label: 'Executable path', section: 'Advanced path & diagnostics', description: 'Point Orbit to an existing configurable harness executable.', aliases: ['cli path', 'binary path'], requirement: 'Executable path is available for CodeWhale, Grok, or OpenCode after their inventory row loads.' },
      ],
    },
    {
      id: 'context', oldId: 'global-context', group: 'ai', label: 'Global Context', icon: 'menu_book',
      description: 'Shared AI rules, workflow conventions, and memory applied to projects.',
      aliases: ['rules', 'memory', 'workflow context'],
      controls: [
        { id: 'context-ai-rules', kind: 'section', label: 'AI Rules', section: 'Context files', description: 'Shared instruction files for all projects.', aliases: ['global rules', 'claude instructions'], subTab: 'ai-rules', selector: '#context-ai-rules' },
        { id: 'context-workflow', kind: 'section', label: 'Workflow', section: 'Context files', description: 'Global workflow instructions used by coding agents.', aliases: ['workflow.md', 'agent workflow'], subTab: 'workflow', selector: '#context-workflow' },
        { id: 'context-memory-global', kind: 'section', label: 'Memory Global', section: 'Memory', description: 'Facts remembered across conversations.', aliases: ['global memory'], subTab: 'memory-global', selector: '#context-memory-global' },
        { id: 'context-memory-project', kind: 'section', label: 'Memory Project', section: 'Memory', description: 'Facts remembered for a selected project.', aliases: ['project memory'], subTab: 'memory-project', selector: '#context-memory-project' },
      ],
    },
    {
      id: 'intelligence', oldId: 'intelligence', group: 'ai', label: 'Intelligence', icon: 'psychology',
      description: 'Background intelligence, Orbit AI models, Coordinator advice, changelog, and QA.',
      aliases: ['background jobs', 'apollo', 'qa automation'],
      controls: [
        { id: 'intelligence-automation', kind: 'section', label: 'Automation & Intelligence', section: 'Background jobs', description: 'Configure Apollo autonomous behaviors and reference curation.', aliases: ['background intelligence', 'background jobs'], selector: '#intel-automation', focus: 'summary' },
        { id: 'intelligence-low-model', label: 'Low tier model', section: 'Orbit AI engine', description: 'Model used for QA checks, daily summaries, and code-impact analysis.', aliases: ['apollo low model'] },
        { id: 'intelligence-high-model', label: 'High tier model', section: 'Orbit AI engine', description: 'Model used for prompt review and high-tier Apollo actions.', aliases: ['apollo high model'] },
        { id: 'intelligence-advisor-model', label: 'Advisor model', section: 'Coordinator advisor', description: 'Choose the model that advises Coordinator decisions.', aliases: ['coordinator advisor'], requirement: 'Advisor options depend on the active account and configured provider credentials.' },
        { id: 'intelligence-advisor-enabled', label: 'Enable coordinator advisor', section: 'Coordinator advisor', description: 'Give the decomposing agent the advisor audit checklist and keep its revision for plan review.', aliases: ['coordinator review', 'plan advisor'], selector: '#intel-coordinator-advisor' },
        { id: 'intelligence-qa', kind: 'section', label: 'QA', section: 'QA', description: 'Automatic reviews and quality checks.', aliases: ['quality assurance', 'qa settings'], selector: '#intel-qa', focus: 'summary' },
      ],
    },
    {
      id: 'queue', oldId: 'queue-sessions', group: 'workspace', label: 'Queue & Sessions', icon: 'playlist_play',
      description: 'Approval behavior, parallel sessions, logs, costs, warmup, and timeouts.',
      aliases: ['approval', 'timeouts', 'parallel sessions'],
      controls: [
        { id: 'queue-poll-interval', label: 'Queue poll interval', section: 'Approval', description: 'How often Orbit checks for queued prompts to run.', aliases: ['queue frequency'] },
        { id: 'queue-approval-mode', label: 'Queue approval mode', section: 'Approval', description: 'Require approval before a coding agent starts a queued prompt.', aliases: ['require approval', 'manual approval'] },
        { id: 'queue-approve-all-high', label: 'Approve All includes high and ludicrous', section: 'Approval', description: 'Include high-complexity prompts when approving the queue in bulk.', aliases: ['approve high', 'approve ludicrous'] },
        { id: 'queue-pre-pull', label: 'Automatic git pull before each prompt', section: 'Approval', description: 'Update a project from Git before its agent session begins.', aliases: ['pre pull', 'git update'] },
        { id: 'queue-parallel-mode', label: 'Parallel mode', section: 'Approval', description: 'When Orbit runs multiple Code sessions at once.', aliases: ['concurrency mode'] },
        { id: 'queue-max-parallel', label: 'Max parallel Code sessions', section: 'Approval', description: 'Maximum simultaneous coding-agent sessions.', aliases: ['session concurrency', 'parallel limit'] },
        { id: 'queue-cli-output', label: 'CLI output mode', section: 'Sessions', description: 'Choose how coding-agent output is shown and retained.', aliases: ['terminal output'] },
        { id: 'queue-prompt-log-retention', label: 'Prompt log retention', section: 'Sessions', description: 'Number of prompt log files kept when Orbit starts.', aliases: ['log retention', 'keep logs'] },
        { id: 'queue-max-session-cost', label: 'Max session cost', section: 'Sessions', description: 'Stop a session when its estimated cost reaches this cap.', aliases: ['cost limit', 'session budget'] },
        { id: 'queue-swarm', kind: 'section', label: 'Swarm', section: 'Swarm', description: 'Wake Orbit-started Sessions when a Bridge note arrives, on every machine.', aliases: ['wake on note', 'wake-on-note', 'bridge notes', 'swarm', 'wake limit'], selector: '#queue-section-swarm' },
        { id: 'queue-swarm-wake', label: 'Wake sessions on Bridge notes', section: 'Swarm', description: 'Let a Bridge note wake the Session it is addressed to.', aliases: ['swarmWakeOnNote', 'wake on note'], selector: '#queue-section-swarm button[aria-label="Wake sessions on Bridge notes"]' },
        { id: 'queue-swarm-cap', label: 'Wake limit per thread', section: 'Swarm', description: 'How often agents may wake each other on one thread before a person engages it.', aliases: ['swarmWakeCapPerThread', 'wake cap'], selector: '#queue-section-swarm input[aria-label="Wake limit per thread"]' },
        { id: 'queue-session-warmup', kind: 'section', label: 'Session warmup', section: 'Session warmup', description: 'Schedule a small private ping before you usually begin work.', aliases: ['warmup schedule', 'prewarm agents'], selector: '#queue-section-session-warmup' },
        { id: 'queue-nightly-release-check', kind: 'section', label: 'Nightly release check', section: 'Nightly release check', description: 'Release tests on the primary machine; new launches are held while running rows finish.', aliases: ['release tests', 'nightly tests', 'release health'], selector: '#queue-section-nightly-release-check' },
        { id: 'queue-inactivity-timeout', label: 'Inactivity timeout', section: 'Timeouts', description: 'Minutes of silence before Orbit stops a session.', aliases: ['silence timeout', 'idle timeout'] },
        { id: 'queue-max-runtime', label: 'Max runtime', section: 'Timeouts', description: 'Maximum session runtime regardless of output.', aliases: ['runtime timeout'] },
        { id: 'queue-dead-process-timeout', label: 'Dead process timeout', section: 'Timeouts', description: 'Minutes before Orbit treats an orphaned coding process as dead.', aliases: ['orphan timeout', 'process timeout'], selector: '#queue-section-timeouts' },
        { id: 'queue-stuck-session-alert', label: 'Stuck session alert threshold', section: 'Timeouts', description: 'Minutes before a running session is reported as stuck.', aliases: ['stuck timeout', 'session alert'], selector: '#queue-section-timeouts' },
        { id: 'queue-wait-loop-message-count', label: 'Wait-loop message count', section: 'Timeouts', description: 'Repeated wait-only messages that trigger stall recovery.', aliases: ['wait loop limit', 'stall messages'], selector: '#queue-section-timeouts' },
        { id: 'queue-wait-loop-window', label: 'Wait-loop window', section: 'Timeouts', description: 'Seconds without meaningful progress used by wait-loop recovery.', aliases: ['stall window', 'wait loop seconds'], selector: '#queue-section-timeouts' },
        { id: 'queue-project-timeout-overrides', kind: 'section', label: 'Per-project timeout overrides', section: 'Timeouts', description: 'Override global timeout values for one project.', aliases: ['project timeout', 'timeout override'], selector: '#queue-section-project-timeouts' },
      ],
    },
    {
      id: 'captures', oldId: 'captures', group: 'workspace', label: 'Captures', icon: 'screenshot_monitor',
      description: 'Screenshot uploads, storage limits, and source-specific retention.',
      aliases: ['screenshots', 'clipboard captures', 'capture storage'],
      controls: [
        { id: 'captures-auto', label: 'Auto-capture screenshots', section: 'Screenshots', description: 'Allow paired mobile devices to upload screenshots to this desktop.', aliases: ['receive screenshots'], requirement: 'Capture controls appear after capture storage settings finish loading.' },
        { id: 'captures-storage', kind: 'section', label: 'Storage', section: 'Storage', description: 'Storage usage, storage limit, and capture retention.', aliases: ['capture disk usage'], selector: '#captures-storage', focus: 'summary', requirement: 'Storage controls appear after capture settings finish loading.' },
        { id: 'captures-storage-limit', label: 'Storage limit', section: 'Storage', description: 'Older captures beyond this limit are pruned after each save.', aliases: ['capture size limit'], selector: '#captures-storage-limit', requirement: 'Storage limit appears after capture settings finish loading.' },
        { id: 'captures-desktop-retention', label: 'Desktop captures', section: 'Storage', description: 'Delete older desktop captures after each new save.', aliases: ['desktop retention'], requirement: 'Retention controls appear after capture settings finish loading.' },
        { id: 'captures-keep-last', label: 'Keep last captures', section: 'Storage', description: 'Choose how many captures to keep for each source.', aliases: ['capture count', 'retention count'], selector: '#captures-storage', requirement: 'Retention controls appear after capture settings finish loading.' },
      ],
    },
    {
      id: 'plugins', oldId: 'plugins', group: 'workspace', label: 'Plugins', icon: 'extension',
      description: 'Installed plugins, panel availability, and marketplace access.',
      aliases: ['extensions', 'installed panels', 'plugin marketplace'],
      controls: [
        { id: 'plugins-installed', kind: 'section', label: 'Installed', section: 'Installed', description: 'View installed plugin status and open available plugin panels.', aliases: ['installed plugins'], requirement: 'Installed plugin rows appear after the plugin inventory finishes loading.' },
        { id: 'plugins-marketplace', kind: 'section', label: 'Marketplace', section: 'Marketplace', description: 'Browse plugins when marketplace support becomes available.', aliases: ['plugin store'] },
        { id: 'plugins-browse', label: 'Browse plugins — coming soon', section: 'Marketplace', description: 'Marketplace browsing is not available in this build.', aliases: ['browse extensions'], requirement: 'The plugin marketplace is coming soon; installed plugins remain available above.' },
      ],
    },
    {
      id: 'shared-compute', oldId: 'shared-compute', group: 'workspace', label: 'Shared computers', icon: 'devices',
      description: 'Let people you choose run Blender jobs on this computer, and use computers shared with you.',
      aliases: ['share this computer', 'shared compute', 'gpu sharing', 'blender render sharing', 'invite code'],
      controls: [
        { id: 'shared-compute-sharing', kind: 'section', label: 'This computer', section: 'This computer', description: 'Turn sharing on, or stop sharing this computer.', aliases: ['turn on sharing', 'stop sharing'], requirement: 'Sharing controls appear after shared computers finish loading.' },
        { id: 'shared-compute-people', kind: 'section', label: 'People who can use this computer', section: 'People who can use this computer', description: 'Change what someone can do here, or remove their access.', aliases: ['remove access', 'daily limit'], requirement: 'People appear after shared computers finish loading.' },
        { id: 'shared-compute-invite', label: 'Invite by email', section: 'Share this computer', description: 'Share this computer with someone by email.', aliases: ['invite someone', 'share with email'], requirement: 'The invite form appears once sharing is on.' },
        { id: 'shared-compute-with-you', kind: 'section', label: 'Shared with you', section: 'Shared with you', description: 'Computers other people share with you, and invite codes.', aliases: ['accept invite', 'decline invite', 'stop using'], requirement: 'Computers shared with you appear after shared computers finish loading.' },
      ],
    },
    {
      id: 'mobile-setup', oldId: 'mobile-setup', group: 'workspace', label: 'Mobile Setup', icon: 'qr_code_2',
      description: 'Pair a phone, copy its upload token, and control sidebar visibility.',
      aliases: ['phone setup', 'qr code', 'mobile pairing'],
      controls: [
        { id: 'mobile-pair-device', kind: 'section', label: 'Pair a device', section: 'Pair a device', description: 'Scan the QR code to connect a phone to Orbit.', aliases: ['pair phone', 'mobile qr code'] },
        { id: 'mobile-upload-token', label: 'Upload token', section: 'Pair a device', description: 'Copy the token your phone uses during setup.', aliases: ['mobile upload token', 'phone token', 'upload credential'], focus: '.ms-tab [aria-label="Upload token"]' },
        { id: 'mobile-hide-sidebar', label: 'Hide Mobile Setup from the main-lefthand sidebar', section: 'Sidebar visibility', description: 'Keep Settings access while removing the main sidebar row.', aliases: ['hide mobile setup from sidebar', 'hide phone setup'], focus: '[aria-label="Hide Mobile Setup from the main-lefthand sidebar"]' },
        { id: 'mobile-auto-hide', label: 'Auto-hide once a device pairs', section: 'Sidebar visibility', description: 'Hide the Mobile Setup row after the first phone pairs.', aliases: ['auto-hide mobile setup after pairing', 'hide after pair'], focus: '[aria-label="Auto-hide once a device pairs"]' },
      ],
    },
    {
      id: 'general', oldId: 'general', group: 'system', label: 'General', icon: 'settings_suggest',
      description: 'Appearance, notifications, keyboard shortcuts, startup, privacy, and backups.',
      aliases: ['preferences', 'notifications', 'hotkeys'],
      controls: [
        { id: 'general-theme', label: 'Theme', section: 'Appearance', description: 'Choose Light, Dark, or the operating system appearance.', aliases: ['dark mode', 'light mode', 'device theme'] },
        { id: 'general-machine-header-tint', label: 'Machine Header Tint', section: 'Appearance', description: "Tint this installation's app header so remote sessions are easy to distinguish; stored only in this renderer's localStorage.", aliases: ['header tint', 'machine tint', 'window color', 'remote session tint'], selector: '#dt-machine-header-tint' },
        { id: 'general-notifications', kind: 'section', label: 'Notifications', section: 'Notifications', description: 'Choose which desktop notifications Orbit shows.', aliases: ['alerts'], selector: '#general-notifications' },
        { id: 'general-window-completion', label: 'Apollo window on prompt completion', section: 'Notifications', description: 'Pulse the project window border when a prompt completes.', aliases: ['completion pulse', 'window completion notification'], selector: '#general-notifications button[aria-label="Apollo window on prompt completion"]' },
        { id: 'general-window-stuck', label: 'Apollo window on stuck session', section: 'Notifications', description: 'Pulse the window orange when a session has been stuck.', aliases: ['stuck pulse', 'window stuck notification'], selector: '#general-notifications button[aria-label="Apollo window on stuck session"]' },
        { id: 'general-os-notify-completion', label: 'OS notification on prompt completion', section: 'Notifications', description: 'Show a system notification when a prompt finishes.', aliases: ['desktop completion notification', 'completion alert'], selector: '#general-notifications button[aria-label="OS notification on prompt completion"]' },
        { id: 'general-os-notify-deploy-failure', label: 'OS notification on deploy failure', section: 'Notifications', description: 'Show a system notification when a deployment fails.', aliases: ['deployment alert', 'deploy notification'], selector: '#general-notifications button[aria-label="OS notification on deploy failure"]' },
        { id: 'general-shortcuts', kind: 'section', label: 'Keyboard shortcuts', section: 'Keyboard shortcuts', description: 'Review Orbit hotkeys and navigation shortcuts.', aliases: ['hotkeys', 'key bindings'], selector: '#general-shortcuts', focus: 'summary' },
        { id: 'general-minimize-tray', label: 'Minimize to tray', section: 'Window & startup', description: 'Keep Orbit reachable from mobile when the close button is pressed.', aliases: ['close to tray', 'closeToTray', 'background app'], selector: '#general-window-startup input[aria-label="Minimize to tray"]' },
        { id: 'general-quit-entirely', label: 'Quit entirely', section: 'Window & startup', description: 'Exit Orbit when its close button is pressed.', aliases: ['do not close to tray', 'exit on close'], selector: '#general-window-startup input[aria-label="Quit entirely"]' },
        { id: 'general-launch-at-startup', label: 'Launch at startup', section: 'Window & startup', description: 'Start Orbit automatically when you sign in to your computer.', aliases: ['startup', 'launch', 'launchAtStartup', 'open on login'], selector: '#general-window-startup button[aria-label="Launch at startup"]' },
        { id: 'general-crash-reports', label: 'Send crash reports', section: 'Privacy', description: 'Send scrubbed crash and error reports after the next launch.', aliases: ['crash reporting', 'error reports'], selector: '#general-privacy button[aria-label="Send crash reports"]' },
        { id: 'general-backup-export', label: 'Export Orbit backup', section: 'Backup and restore', description: 'Create a password-protected archive of projects, vault, and context files.', aliases: ['backup', 'export config', 'backup export'], selector: '#general-backup-restore button[aria-label="Export Orbit backup"]' },
        { id: 'general-backup-import', label: 'Import Orbit backup', section: 'Backup and restore', description: 'Restore projects, vault, and context files from a password-protected archive.', aliases: ['backup', 'import config', 'backup import', 'restore backup'], selector: '#general-backup-restore button[aria-label="Import Orbit backup"]' },
        { id: 'general-reset-dismissed-patterns', label: 'Reset dismissed patterns', section: 'Advanced tuning', description: 'Show patterns that were previously dismissed with their close buttons.', aliases: ['restore dismissed patterns', 'reset hidden patterns'], selector: '#general-advanced' },
        { id: 'general-port', label: 'Orbit server port', section: 'Advanced tuning', description: 'Changing the port requires restarting Orbit and updating the tunnel config.', aliases: ['server port', 'listen port'], selector: '#settings-port-input', disclosure: '#general-advanced' },
      ],
    },
    {
      id: 'updates', oldId: 'updates', group: 'system', label: 'Updates', icon: 'system_update_alt',
      description: 'Version, license, update checks, and complete teardown controls.',
      aliases: ['about', 'version', 'license', 'reset orbit'],
      controls: [
        { id: 'updates-status', label: 'Status', section: 'Update controls', description: 'Live updater state and manual update check.', aliases: ['check for updates'], selector: '#settings-updates-status-line' },
        { id: 'updates-automatic', label: 'Automatic updates', section: 'Update controls', description: 'Check for updates on launch and install a downloaded update on quit when idle.', aliases: ['auto update'], selector: '#settings-updates-auto-toggle' },
        { id: 'updates-apply', label: 'Apply update & restart', section: 'Ready update', description: 'Apply a downloaded update after queue sessions finish.', aliases: ['install update'], selector: '#settings-updates-apply-btn', requirement: 'This control appears only after an update has downloaded and stays disabled while the queue is active.' },
        { id: 'updates-reset', label: 'Reset Orbit (complete teardown)', section: 'Destructive reset', description: 'Wipe Orbit data and return to first-run onboarding.', aliases: ['factory reset', 'delete all data'], selector: '#settings-updates-reset-confirm' },
      ],
    },
    {
      id: 'developer', oldId: 'developer', group: 'system', label: 'Developer', icon: 'terminal',
      description: 'CLI provider paths, remote debugging, logs, API usage, and system monitoring.',
      aliases: ['debugging', 'logs', 'advanced'],
      controls: [
        { id: 'developer-claude', kind: 'section', label: 'Claude', section: 'CLI providers', description: 'Claude Code authentication and executable overrides.', aliases: ['claude auth mode', 'claude code path'], selector: '#dev-claude', focus: 'summary' },
        { id: 'developer-codex', kind: 'section', label: 'Codex', section: 'CLI providers', description: 'Codex CLI authentication and executable overrides.', aliases: ['codex auth', 'codex path'], selector: '#dev-codex', focus: 'summary' },
        { id: 'developer-remote-debug', kind: 'section', label: 'Remote debugging', section: 'Debugging', description: 'Allow local DevTools access for active development.', aliases: ['devtools port', 'debug access'], selector: '#dev-remote-debug', focus: 'summary' },
        { id: 'developer-logs', kind: 'section', label: 'Orbit logs', section: 'Debugging', description: 'Inspect Orbit application logs.', aliases: ['application logs'], selector: '#dev-logs', focus: 'summary' },
        { id: 'developer-api-usage', kind: 'section', label: 'API usage', section: 'Debugging', description: 'Inspect subscription-covered and BYOK model calls.', aliases: ['token usage', 'model spend'], selector: '#dev-api-usage', focus: 'summary' },
      ],
    },
    {
      id: 'setup', oldId: 'setup', group: 'system', label: 'Setup', icon: 'checklist',
      description: 'Onboarding, coding-agent prerequisites, setup recovery, and checklist progress.',
      aliases: ['onboarding', 'first run', 'setup checklist'],
      controls: [
        { id: 'setup-wizard', label: 'Run setup wizard', section: 'Onboarding', description: 'Open the guided flow to add projects, generate tokens, or configure API keys.', aliases: ['first launch wizard'] },
        { id: 'setup-guide', label: 'Download onboarding guide', section: 'Onboarding', description: 'Download the Claude.ai guide for a guided tour of Orbit.', aliases: ['setup guide'] },
        { id: 'setup-checklist', kind: 'section', label: 'Checklist', section: 'Checklist', description: 'Review first-run setup progress and missing prerequisites.', aliases: ['setup progress'] },
        { id: 'setup-reset', label: 'Reset onboarding', section: 'Danger zone', description: 'Clear onboarding progress and reload the welcome flow.', aliases: ['restart onboarding'], selector: '#setup-reset-btn' },
      ],
    },
  ]);

  const ACTIONS = Object.freeze([
    { id: 'action-refresh-models', kind: 'action', label: 'Refresh models', icon: 'refresh', description: 'Re-fetch the available model list for every provider', aliases: ['reload models'], run: function () { if (typeof window.showToast === 'function') window.showToast('Refreshing models…', 'info'); if (typeof window.refreshModelLists === 'function') window.refreshModelLists(); } },
    { id: 'action-export-config', kind: 'action', label: 'Export config', icon: 'download', description: 'Download a password-protected backup of your Orbit setup', aliases: ['backup settings'], run: function () { if (typeof window.startBackupExport === 'function') window.startBackupExport(); } },
    { id: 'action-run-setup-wizard', kind: 'action', label: 'Run setup wizard', icon: 'auto_fix_high', description: 'Re-open the first-launch onboarding wizard', aliases: ['onboarding'], run: function () { if (typeof window.openFirstLaunchOverlay === 'function') window.openFirstLaunchOverlay(true); } },
    { id: 'action-sign-out', kind: 'action', label: 'Sign out', icon: 'logout', description: 'Disconnect this machine from your Sivants account', aliases: ['log out'], destructive: true, confirm: 'Sign out of Sivants? You’ll need to sign in again.', run: function () { if (typeof window.sivantsLogout === 'function') window.sivantsLogout(); } },
  ]);

  function openMcpServerForm() {
    if (typeof window.mcpServersOpenForm === 'function') window.mcpServersOpenForm();
  }

  function normalize(value) {
    return String(value == null ? '' : value)
      .toLowerCase()
      .replace(/[–—]/g, '-')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function allAliases(entry) {
    return Array.isArray(entry.aliases) ? entry.aliases : [];
  }

  function matchScore(entry, query) {
    const q = normalize(query);
    if (!q) return 0;
    const label = normalize(entry.label);
    const aliases = allAliases(entry).map(normalize);
    if (label === q) return 0;
    if (aliases.includes(q)) return 1;
    if (label.startsWith(q)) return 2;
    if (aliases.some((alias) => alias.startsWith(q))) return 3;
    const fields = [label, normalize(entry.description), normalize(entry.section), ...aliases].filter(Boolean);
    if (fields.some((field) => field.includes(q))) return 4;
    const tokens = q.split(' ').filter(Boolean);
    if (!tokens.length) return -1;
    // A query may abbreviate every word ("notif complet"), and the words
    // may occur in different metadata fields ("backup export"). This keeps
    // short operator phrasing useful without falling back to fuzzy matching.
    const tokenized = fields.map((field) => field.split(' ').filter(Boolean));
    return tokens.every((token) => tokenized.some((fieldTokens) => fieldTokens.some((word) => word.startsWith(token)))) ? 5 : -1;
  }

  function publicDestination(destination) {
    return {
      id: destination.id,
      oldId: destination.oldId,
      group: destination.group,
      label: destination.label,
      icon: destination.icon,
      description: destination.description,
      sublabel: destination.description,
      aliases: allAliases(destination).slice(),
    };
  }

  function search(query, options) {
    const opts = Object.assign({ includeTabs: true, includeActions: true }, options || {});
    const q = normalize(query);
    const results = [];
    DESTINATIONS.forEach(function (destination, destinationOrder) {
      if (opts.includeTabs) {
        const score = q ? matchScore(destination, q) : 0;
        if (score >= 0) results.push(Object.assign(publicDestination(destination), {
          id: 'tab:' + destination.id,
          kind: 'tab',
          destinationId: destination.id,
          parentTab: destination.id,
          score: score,
          order: destinationOrder * 1000,
        }));
      }
      if (!q) return;
      destination.controls.forEach(function (control, controlOrder) {
        const score = matchScore(control, q);
        if (score < 0) return;
        results.push(Object.assign({}, control, {
          kind: control.kind || 'control',
          destinationId: destination.id,
          parentTab: destination.id,
          destinationLabel: destination.label,
          icon: destination.icon,
          sublabel: control.description || '',
          score: score,
          order: destinationOrder * 1000 + controlOrder + 1,
        }));
      });
    });
    if (opts.includeActions && q) {
      ACTIONS.forEach(function (action, actionOrder) {
        const score = matchScore(action, q);
        if (score >= 0) results.push(Object.assign({}, action, {
          sublabel: action.description || '', score: score, order: 100000 + actionOrder,
        }));
      });
    }
    let mobileHidden = false;
    try { if (typeof window.mobileSetupShouldShow === 'function') mobileHidden = !window.mobileSetupShouldShow(); } catch (e) { /* recovery remains searchable */ }
    if (mobileHidden) {
      results.forEach(function (result) {
        if (result.destinationId !== 'mobile-setup') return;
        const note = 'Hidden from the main sidebar — opening this result still restores Mobile Setup.';
        result.description = result.description ? result.description + ' ' + note : note;
        result.sublabel = result.description;
      });
    }
    return results.sort(function (a, b) { return a.score - b.score || a.order - b.order; });
  }

  function findEntry(id) {
    const key = String(id || '');
    if (key.startsWith('tab:')) {
      const destination = DESTINATIONS.find((candidate) => candidate.id === key.slice(4));
      return destination ? Object.assign(publicDestination(destination), { id: key, kind: 'tab', destinationId: destination.id }) : null;
    }
    for (const destination of DESTINATIONS) {
      const control = destination.controls.find((candidate) => candidate.id === key);
      if (control) return Object.assign({}, control, { kind: control.kind || 'control', destinationId: destination.id, destinationLabel: destination.label, icon: destination.icon });
    }
    return ACTIONS.find((candidate) => candidate.id === key) || null;
  }

  function validateIndex(index) {
    const source = index || { groups: GROUPS, destinations: DESTINATIONS, actions: ACTIONS };
    const errors = [];
    const groupIds = new Set();
    const destinationIds = new Set();
    const entryIds = new Set();
    (source.groups || []).forEach(function (group) {
      if (!group || !group.id) errors.push('Group is missing an id.');
      else if (groupIds.has(group.id)) errors.push('Duplicate group id: ' + group.id);
      else groupIds.add(group.id);
    });
    (source.destinations || []).forEach(function (destination) {
      if (!destination || !destination.id) { errors.push('Destination is missing an id.'); return; }
      if (destinationIds.has(destination.id)) errors.push('Duplicate destination id: ' + destination.id);
      destinationIds.add(destination.id);
      if (!destination.oldId) errors.push('Destination ' + destination.id + ' is missing oldId.');
      if (!groupIds.has(destination.group)) errors.push('Destination ' + destination.id + ' references unknown group ' + destination.group + '.');
      (destination.controls || []).forEach(function (control) {
        if (!control || !control.id) { errors.push('Control in ' + destination.id + ' is missing an id.'); return; }
        if (entryIds.has(control.id)) errors.push('Duplicate search id: ' + control.id);
        entryIds.add(control.id);
        if (!control.label) errors.push('Control ' + control.id + ' is missing a label.');
        for (const key of ['selector', 'focus', 'disclosure']) {
          if (!control[key]) continue;
          try { document.createDocumentFragment().querySelector(control[key]); }
          catch (error) { errors.push('Invalid ' + key + ' for ' + control.id + ': ' + control[key]); }
        }
      });
    });
    (source.actions || []).forEach(function (action) {
      if (!action || !action.id) { errors.push('Action is missing an id.'); return; }
      if (entryIds.has(action.id)) errors.push('Duplicate search id: ' + action.id);
      entryIds.add(action.id);
    });
    return errors;
  }

  function destinationFor(entry) {
    return entry && DESTINATIONS.find((candidate) => candidate.id === entry.destinationId);
  }

  function openDestination(destination) {
    if (!destination) return;
    if (typeof window.orbitSettingsIsOpen === 'function' && !window.orbitSettingsIsOpen()) {
      if (typeof window.openSidebarDrawer === 'function') window.openSidebarDrawer('settings');
    }
    if (typeof window.orbitSettingsActivateTab === 'function') window.orbitSettingsActivateTab(destination.id);
    else if (typeof window._settingsSetSubTab === 'function') window._settingsSetSubTab(destination.oldId);
  }

  function comparableText(node) {
    return normalize(node && node.textContent);
  }

  function findByLabel(root, entry) {
    if (!root) return null;
    const wanted = normalize(entry.label);
    const candidates = root.querySelectorAll('[aria-label], .sr-field-title, .sr-section-label, .st2-section-label, summary, h2, h3, label > span, button');
    for (const node of candidates) {
      const aria = normalize(node.getAttribute && node.getAttribute('aria-label'));
      if (aria === wanted || comparableText(node) === wanted) {
        if (node.classList && node.classList.contains('sr-field-title')) return node.closest('.st2-row') || node;
        if (node.matches && node.matches('label > span')) return node.closest('label') || node;
        return node;
      }
    }
    return null;
  }

  function findTarget(root, entry) {
    if (!root) return null;
    if (entry.selector) {
      try {
        const selected = root.querySelector(entry.selector);
        if (selected) return selected;
      } catch (e) { return null; }
    }
    if (entry.focus) {
      try {
        const focusCandidate = root.querySelector(entry.focus);
        if (focusCandidate) return focusCandidate.closest('.st2-row, .st2-disclose, .ah-card, .sr-card, section, label') || focusCandidate;
      } catch (e) { return null; }
    }
    return findByLabel(root, entry);
  }

  function openDisclosures(root, target, entry) {
    try {
      if (typeof window.orbitSettingsExpandCollapsible === 'function') window.orbitSettingsExpandCollapsible(target);
    } catch (e) { /* continue with native details elements */ }
    const disclosures = [];
    if (entry.disclosure) {
      try {
        const explicit = root.querySelector(entry.disclosure);
        if (explicit) disclosures.push(explicit);
      } catch (e) { /* validation reports malformed selectors */ }
    }
    if (target && target.matches && target.matches('details')) disclosures.push(target);
    let parent = target && target.parentElement;
    while (parent) {
      if (parent.matches && parent.matches('details')) disclosures.push(parent);
      parent = parent.parentElement;
    }
    disclosures.forEach(function (details) {
      if (!details.open) {
        details.open = true;
        try { details.dispatchEvent(new Event('toggle')); } catch (e) { /* native toggle still follows */ }
      }
    });
  }

  function focusTarget(root, target, entry) {
    let focusNode = null;
    if (entry.focus) {
      try { focusNode = root.querySelector(entry.focus); } catch (e) { focusNode = null; }
    }
    if (!focusNode && target && target.matches && target.matches('input, select, textarea, button, a[href], summary, [tabindex]')) focusNode = target;
    if (!focusNode && target && target.querySelector) {
      focusNode = target.querySelector('input:not([type="hidden"]), select, textarea, button, a[href], summary, [tabindex]:not([tabindex="-1"])');
    }
    if (!focusNode) focusNode = target;
    if (!focusNode || focusNode.disabled) return { node: focusNode, focused: false };
    if (!focusNode.matches('input, select, textarea, button, a[href], summary, [tabindex]')) focusNode.setAttribute('tabindex', '-1');
    try { focusNode.focus({ preventScroll: true }); } catch (e) { try { focusNode.focus(); } catch (e2) { return { node: focusNode, focused: false }; } }
    return { node: focusNode, focused: document.activeElement === focusNode };
  }

  function statusHost() {
    return document.querySelector('#settings-sub-content .settings-content-inner') || document.getElementById('settings-sub-content') || document.body;
  }

  function showStatus(message, isUnavailable) {
    let status = document.getElementById('settings-search-status');
    if (!status) {
      status = document.createElement('div');
      status.id = 'settings-search-status';
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      status.setAttribute('aria-atomic', 'true');
      status.setAttribute('tabindex', '-1');
      const host = statusHost();
      if (host.firstChild) host.insertBefore(status, host.firstChild);
      else host.appendChild(status);
    }
    status.className = 'settings-search-status' + (isUnavailable ? ' settings-search-status-unavailable' : '');
    status.textContent = message;
    return status;
  }

  function identifyTarget(target, focusNode, entry, destination) {
    document.querySelectorAll('.sk-jump-target').forEach((node) => node.classList.remove('sk-jump-target'));
    const highlight = target.closest && target.closest('.st2-row, .st2-disclose, .ah-card, .sr-card, section') || target;
    highlight.classList.add('sk-jump-target', 'sk-jump-flash');
    window.setTimeout(function () { highlight.classList.remove('sk-jump-flash'); }, 1300);
    try { highlight.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
    catch (e) { try { highlight.scrollIntoView(); } catch (e2) { /* ignore */ } }
    const status = showStatus('Focused ' + entry.label + ' in Settings › ' + destination.label + '.', false);
    if (focusNode && focusNode.setAttribute) {
      const describedBy = (focusNode.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
      if (!describedBy.includes(status.id)) describedBy.push(status.id);
      focusNode.setAttribute('aria-describedby', describedBy.join(' '));
    }
  }

  function highlightMatches(query, destinationId, options) {
    const opts = Object.assign({ scroll: false }, options || {});
    const root = document.getElementById('settings-sub-content');
    if (!root) return [];
    root.querySelectorAll('.sk-filter-match').forEach((node) => node.classList.remove('sk-filter-match'));
    const q = normalize(query);
    if (!q || !destinationId) return [];
    const matches = search(q, { includeTabs: false, includeActions: false })
      .filter((entry) => entry.kind !== 'tab' && entry.destinationId === destinationId);
    const targets = [];
    matches.forEach(function (entry) {
      const target = findTarget(root, entry);
      if (!target) return;
      const highlight = target.closest && target.closest('.st2-row, .st2-disclose, .ah-card, .sr-card, section, label') || target;
      highlight.classList.add('sk-filter-match');
      targets.push(highlight);
    });
    if (opts.scroll && targets[0]) {
      try { targets[0].scrollIntoView({ block: 'center', behavior: 'smooth' }); }
      catch (e) { try { targets[0].scrollIntoView(); } catch (e2) { /* ignore */ } }
    }
    return targets;
  }

  function unavailable(entry, destination) {
    const detail = entry.requirement || 'This control is not available in the current account, project, or loaded state.';
    const status = showStatus('Opened Settings › ' + destination.label + '. ' + entry.label + ' is unavailable right now. ' + detail, true);
    try { status.focus({ preventScroll: true }); } catch (e) { try { status.focus(); } catch (e2) { /* ignore */ } }
    return { ok: false, reason: 'unavailable', entry: entry, destination: destination, message: status.textContent };
  }

  function locateAndFocus(entry, destination, options) {
    const opts = Object.assign({ maxFrames: 48, timeoutMs: 4000 }, options || {});
    return new Promise(function (resolve) {
      let settled = false;
      let frames = 0;
      let prepared = false;
      let observer = null;
      let timeout = null;
      const finish = function (value) {
        if (settled) return;
        settled = true;
        if (observer) observer.disconnect();
        if (timeout != null) window.clearTimeout(timeout);
        resolve(value);
      };
      const attempt = function () {
        if (settled) return;
        const root = document.getElementById('settings-sub-content');
        if (root && !prepared) {
          prepared = true;
          try { if (typeof entry.prepare === 'function') entry.prepare(); } catch (e) { /* unavailable copy handles it */ }
        }
        const target = findTarget(root, entry);
        if (target) {
          openDisclosures(root, target, entry);
          const focus = focusTarget(root, target, entry);
          if (focus.focused || entry.kind === 'section') {
            identifyTarget(target, focus.node, entry, destination);
            finish({ ok: true, entry: entry, destination: destination, target: target, focus: focus.node });
            return;
          }
          if (focus.node && focus.node.disabled) { finish(unavailable(entry, destination)); return; }
        }
        if (frames++ < opts.maxFrames && typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(attempt);
      };
      if (typeof window.MutationObserver === 'function') {
        observer = new window.MutationObserver(attempt);
        observer.observe(document.body, { childList: true, subtree: true });
      }
      timeout = window.setTimeout(function () { finish(unavailable(entry, destination)); }, Math.max(0, opts.timeoutMs));
      attempt();
    });
  }

  function openResult(id, options) {
    const entry = typeof id === 'object' && id ? id : findEntry(id);
    if (!entry) {
      const status = showStatus('That Settings search result is no longer available.', true);
      return Promise.resolve({ ok: false, reason: 'invalid-result', message: status.textContent });
    }
    if (entry.kind === 'action') return Promise.resolve({ ok: true, action: entry });
    const destination = destinationFor(entry) || DESTINATIONS.find((candidate) => candidate.id === entry.destinationId);
    if (!destination) return Promise.resolve({ ok: false, reason: 'invalid-destination', entry: entry });
    openDestination(destination);
    if (entry.kind === 'tab') return Promise.resolve({ ok: true, entry: entry, destination: destination });
    if (entry.subTab && typeof window.switchSubTab === 'function') window.switchSubTab(destination.id, entry.subTab);
    return locateAndFocus(entry, destination, options);
  }

  const INDEX = Object.freeze({ groups: GROUPS, destinations: DESTINATIONS, actions: ACTIONS });
  const validationErrors = validateIndex(INDEX);
  if (validationErrors.length) console.error('[settings-search-index] invalid index', validationErrors);

  window.OrbitSettingsSearchIndex = INDEX;
  window.orbitSettingsGetGroups = function () { return GROUPS.map((group) => Object.assign({}, group)); };
  window.orbitSettingsGetTabs = function () { return DESTINATIONS.map(publicDestination); };
  window.orbitSettingsGetActions = function () { return ACTIONS.slice(); };
  window.orbitSettingsSearch = search;
  window.orbitSettingsFindSearchEntry = findEntry;
  window.orbitSettingsOpenSearchResult = openResult;
  window.orbitSettingsHighlightSearchMatches = highlightMatches;
  window.orbitSettingsValidateSearchIndex = validateIndex;
})();
