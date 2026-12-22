# Orbit Plugin Ecosystem
_Last updated: August 17, 2026 — v2.3_

## Overview

Orbit's plugin system is built on MCP (Model Context Protocol) — the same protocol already powering Orbit's core tools. Any developer can write a plugin that adds new MCP tools Claude Code can call, a custom UI panel in the dashboard, or both.

This is how VSCode won. Orbit's plugin ecosystem is the extension mechanism that lets the community build the long tail of integrations while Sivants maintains the core.

---

## What a Plugin Is

A plugin is a directory with a manifest (`manifest.json`) that declares what MCP tools it exposes (optional), what UI panel it adds to the dashboard (optional), and how to start the plugin process. The loader does not read `orbit-plugin.json`.

Plugins are fully trusted — they run as Node.js (or any process) with full system access. No sandbox. Orbit's users are developers who already run Claude Code with `--dangerously-skip-permissions`. A sandbox adds complexity without real benefit.

Plugins do NOT get direct database access. They communicate with Orbit through the Plugin API — a set of IPC/MCP calls covering reading and writing queue state, subscribing to events, posting toasts, and registering UI. This keeps Orbit's DB schema changeable without breaking plugins.

---

## Plugin Directory Structure

```
~/.orbit/plugins/          (Windows: %USERPROFILE%\.orbit\plugins\)
  orbit-github/
    manifest.json           ← manifest (required)
    index.js                ← entry point (required)
    panel.html              ← dashboard UI panel (optional)
    icon.svg                ← sidebar icon (optional, 24x24)
    README.md
```

Orbit scans the plugins folder on startup. Each subdirectory with a valid `manifest.json` is loaded automatically. No install command, no config editing. Drop the folder in, restart Orbit. First-party plugins (including `orbit-discord`) ship in `defaults/plugins/` and are seeded into this folder on first run when absent.

**Windows note:** All plugin loader path handling must use `path.join()` and `os.homedir()` — no hardcoded separators. Spawn commands must resolve correctly on Windows.

**Development workflow:** Developers can symlink their dev repo into the plugins folder. On Windows, use junction points (`mklink /J`). `orbit-plugin-dev` handles this automatically.

---

## Manifest Format

```json
{
  "id": "orbit-github",
  "name": "GitHub",
  "version": "1.0.0",
  "description": "Create issues, list PRs, and trigger Actions from Orbit",
  "author": "community-dev",
  "entry": "index.js",
  "requires": {
    "orbit_version": ">=1.0.0"
  },
  "permissions": ["queue:read", "queue:write", "credits:read"],
  "mcp": {
    "transport": "stdio",
    "tools": ["github_create_issue", "github_list_prs", "github_trigger_action"]
  },
  "panel": {
    "html": "panel.html",
    "icon": "icon.svg",
    "tooltip": "GitHub",
    "position": "bottom"
  },
  "config": [
    { "key": "GITHUB_TOKEN", "label": "Personal Access Token", "type": "secret" },
    { "key": "GITHUB_REPO", "label": "Default repo (owner/name)", "type": "text" }
  ],
  "tags": ["development", "version-control"],
  "license": "MIT"
}
```

Key fields:
- `requires.orbit_version` — semver range. Orbit rejects incompatible plugins with a clear error.
- `permissions` — declared bridge scopes. Bridge refuses calls outside declared scope. Available: `queue:read`, `queue:write`, `credits:read`, `projects:read`, `toasts:write`, `panels:navigate`, `tools:external`.
- `config` — Vault-backed, auto-namespaced as `plugin:<id>:<key>`. Injected as env vars on spawn.
- `license` — required for registry listing. Must be MIT, Apache-2.0, or ISC.

---

## Current server plugin queue API

The API passed to a server plugin's `activate(api)` supports
`api.queuePrompt({ project, title, body, externalRef, origin })`,
`api.getQueuedPrompt(id)` and `api.findQueuedPromptByExternalRef(ref)`.
These are queue submission and scoped read capabilities. They give plugins no
approve, cancel, edit or launch capability. Human approval and
`requiresHumanReceipt: true` remain mandatory. The bridge sketches below are
not the server API contract.

`externalRef` is optional, with 1–128 characters matching
`^[A-Za-z0-9:_-]+$`. It is stored as `metadata.pluginExternalRef`. Use a distinct
ref for each intended attempt, and reuse that ref for crash recovery. Matching
refs for the same plugin across registered projects return the existing retry
chain head with `deduplicated: true`, even if cancelled. New submissions retain
the existing queue response. Lookup returns null if absent and searches hot,
archived and retained rows through project/plugin/ref expression indexes; it
does not scan arbitrary metadata. Retry successors preserve the ref and owner.

`origin` is an optional single line of at most 120 characters. It occupies
header line six as `Requested through the {plugin name} plugin: {origin}`.
The fixed prefix keeps routing-like text inert; the body still starts after
the 12-line header. Omission retains the original panel wording.

Read-back v2 returns only these fields:

```text
readbackVersion: 2
id, project, promptNumber, status, phase, verdict
deliveryStatus, implementationCompleteness, verificationStatus
commitHash, integratedCommitHash, pushConfirmedAt, pushRef, pushRemote
createdAt, startedAt, completedAt
reportSummary, reportSummaryTruncated, externalRef
retryOfQueueId, replacedByQueueId, rootQueueRowId, headQueueId
```

`getQueuedPrompt` projects the requested row; external-ref lookup projects its
head. Both enforce `metadata.queuedByPlugin` ownership, including archive reads.
Lineage follows at most 20 successor links, stopping before foreign rows,
missing rows or cycles. `reportSummary` is capped at 4,000 characters with an
explicit truncation flag. Prompt content, log/worktree paths and pids are not
returned. Verdict comes from `resolveVerdict`; delivery, implementation and
verification come from the completion reader. Verification is orthogonal to
delivery and is one of `verified`, `pending`, `blocked`, `failed`,
`not_applicable`. A shipped verdict can still have failed verification.

The exported `PLUGIN_QUEUE_PHASES` maps existing queue statuses to `review`,
`approval`, `confirmation`, `scheduled`, `starting`, `running`, `needs_input`,
`attention`, `finalizing` or `terminal`. Unknown statuses fail closed instead
of silently choosing a phase. Phase is a lifecycle projection, not a verdict.
Consumers gating a “fixed” notification must require `verdict === 'shipped'`,
push confirmation, `verificationStatus === 'verified'` and `id === headQueueId`.
`api.getProjects()` retains its existing slug/name/path fields and adds
`publishMode`, normalized from each project's `gitPublish.mode` (default
`commit-only`). The host logs `[plugins] queue read-back v2 available` once
per initialization. Observing this in the running app requires the operator's
next restart.

### Private vault scope

Add `"secretScope": "private"` to `manifest.json` to pass the full plugin id
as the vault scope for `api.setSecret` / `api.getSecret`. For `orbit-triage`,
`TOKEN` is stored as service `orbit-triage.token` in scope `orbit-triage`,
rather than project scope `orbit`. `orbit-itsaplan` uses the same private scope:
each paired agent key is stored as `orbit-itsaplan.AGENT_KEY_a<N>` in scope
`orbit-itsaplan`. Plugins omitting the field keep the current
first-id-segment scope and lookup fallback order, including configured scopes.
This does not migrate or delete existing secrets.

Source verification: `vault.js` stores the scope as `project_id` and reads only
the requested scope plus global entries. The vault UI can select an entry's
exact scope, and operator-authorized `orbit_vault_search` reads a matching
entry using that scope (`vault-mcp.js`). `orbit_vault_get` without a scope
reads global entries only. `mcp-project-auth.js` blocks project agents from
both value-returning tools. Project `vaultEnv`, including delegated grants,
resolves using the bound project (`vault-boundary.js`,
`vault-exec-delegation.js`); an `orbit` grant cannot read an `orbit-triage`
entry. The isolated vault regression test verifies these boundaries. Scope is
an API access boundary, not a sandbox for trusted plugins or arbitrary code
with local filesystem access; a project deliberately registered under the
plugin id would share that exact scope.

The current vault UI labels an unregistered plugin-id scope as
`Orphaned - Global`, retaining `original_project_id` for reads and edits
(`server.js`'s `decorateVaultSecrets` and `dashboard.html`'s `openVaultModal`).
That label does not make the stored entry global; its original scope still
governs project access.

## Install-Time Consent Screen

Before installing any plugin, Orbit shows:

```
Installing: GitHub by community-dev

This plugin will run with full system permissions and can:
  • Read and write to your Orbit queue
  • Access the network
  • Read and write files on your system

Declared permissions: queue:read, queue:write
MCP tools: github_create_issue, github_list_prs, github_trigger_action

Only install plugins you trust.

[ Cancel ]  [ Install Plugin ]
```

This is not a sandbox — it provides informed awareness, not technical restriction.

---

## UI Panels

A plugin panel is an HTML file rendered in an iframe inside the Orbit dashboard. Appears as an icon in the right sidebar alongside Pipeline, Coordinator, etc.

Panel HTML files must declare a CSP that forbids external scripts:
```html
<meta http-equiv="Content-Security-Policy"
  content="default-src 'self'; script-src 'self' 'unsafe-inline'; connect-src 'self' localhost:*;">
```

Orbit injects `window.orbitPlugin` into the panel iframe:

```js
window.orbitPlugin = {
  // Bridge version — plugins feature-detect with e.g. if (orbitPlugin.vault?.set)
  version: "1.0.0",

  // Read (requires queue:read)
  getQueue(projectSlug),
  getCompletions(projectSlug),
  getProjects(),
  getActiveProject(),

  // Write (requires queue:write)
  queuePrompt(projectSlug, promptText),
  cancelPrompt(promptId),
  respondToInput(promptId, response),

  // Events
  on('queue:update', fn),
  on('prompt:shipped', fn),
  on('project:change', fn),
  on('panel:open', fn),
  on('panel:close', fn),
  on('plugin:unload', fn),

  // UI (requires toasts:write / panels:navigate)
  showToast(message, type, actionLabel, actionFn),
  openPanel(panelId),

  // This plugin's own MCP tools only
  callTool(toolName, args),

  // Config (Vault-backed manifest-declared keys, read-only from panel)
  getConfig(key),

  // Credits (requires credits:read)
  getCredits(),

  // OAuth — Orbit's main process owns the callback server lifecycle
  // (port selection, error handling, "Complete sign-in in your browser" state).
  // Plugins must never implement their own localhost callback servers.
  // The flow is verifiable at the bridge level — Orbit confirms scopes and destination.
  oauth: {
    startFlow({ authUrl, clientId, scopes, tokenUrl, redirectPort? })
      → Promise<{ accessToken, refreshToken, expiresAt, userInfo }>
  },

  // Runtime Vault — scoped to plugin:<id>:*
  // Distinct from manifest-declared config secrets (injected at spawn as env vars).
  // Required for multi-account flows that add accounts after plugin spawn without a restart.
  // Settings UI shows only manifest-declared config fields — runtime vault entries
  // are never surfaced in the Settings form. Entries are visible in the Vault UI.
  vault: {
    set(key, value),
    get(key),
  },

  // Plugin-scoped SQLite database (better-sqlite3, already shipped with Orbit).
  // Returns a better-sqlite3 connection to ~/.orbit/plugins/<id>/data/<name>.db.
  // Rule: use saveBlob/loadBlob for small whole-file data; use openDatabase for
  // queryable datasets, paginated data, or anything with indexed queries.
  // No plugin-level ORM or migration framework — plugins manage their own schemas.
  openDatabase(name),

  // Utilities
  openExternal(url),
  saveBlob(name, data),
  loadBlob(name),
}
```

`callTool` calls only this plugin's own declared MCP tools. To call external tools, declare `tools:external` in permissions and list specific tool names in manifest.

---

## MCP Tool Registration

**stdio (default):** Orbit spawns `node index.js`, communicates via stdin/stdout. Config secrets injected as env vars.

**http:** Orbit connects to a running MCP HTTP server. Strongly discouraged for community plugins — means users' data flows through your server.

**WebSocket (v2):** Future transport for event-push plugins.

---

## Plugin Lifecycle

**Startup:** Scan plugins folder → check `requires.orbit_version` → spawn process (if mcp) → register MCP server → add sidebar icon (if panel).

**Health monitoring:** Orbit sends an MCP `ping` notification to each plugin every 30 seconds. Plugins must respond with a `pong` notification within 10 seconds to count as alive; 3 missed pings triggers a warning in the UI. The plugin SDK handles this automatically — plugin authors don't implement it manually. Crash → same warning, logs to `~/.orbit/logs/plugins.log`. A broken plugin never takes down core.

**Uninstall:** Removes folder, purges `plugin:<id>:*` from Vault, fires `plugin:unload`, removes MCP registration.

**Upgrade:** Downloads to temp dir, validates manifest, atomically replaces folder. Vault entries (user config) preserved.

---

## Plugin Storage

Each plugin gets `~/.orbit/plugins/<id>/data/` for its own storage. Use `saveBlob`/`loadBlob` from panels for small whole-file data, `openDatabase(name)` for queryable or indexed data, or direct file access from the process.

**OAuth flows:** Call `orbitPlugin.oauth.startFlow(...)` from panels, or equivalent IPC from the plugin process. Orbit's main process owns the callback server lifecycle — port selection, error handling, and the user-facing "Complete sign-in in your browser" state are all Orbit's responsibility. Per-plugin localhost callback servers are explicitly not supported.

**Multi-account token storage pattern:**

Vault entries keyed by `plugin:<id>:account:<uuid>`, where the UUID is generated on first auth (not the email, to survive renames). Email and display name are stored inside the blob value. Account metadata (sync settings, display name) lives in plugin SQLite, not Vault. Vault holds tokens only. Vault entries are visible in the Vault UI so users can see which plugins have stored credentials.

**Cross-device sync:** Vault entries sync across devices by default (that's the existing Vault contract). Plugins that store tokens should note this in their install-time consent screen, e.g. _"This plugin stores account tokens in your Vault, which syncs across your Orbit installations."_

---

## Plugin SDK

```bash
npx create-orbit-plugin my-plugin
npx orbit-plugin-dev   # hot-reload + bridge simulation
```

---

## Plugin Registry

`plugins.sivants.com` backed by `github.com/sivants/orbit-plugins`. Orbit has Settings → Plugins → Browse for one-click install.

**Submission:** PR to registry repo. Requirements: valid manifest, public repo, MIT/Apache-2.0/ISC license, works on Windows and Mac.

**Featured plugins:** Featured criteria: published pre-launch. [TODO]

---

## First-Party Launch Plugins

### orbit-slack
MCP tools: `slack_post_message`, `slack_list_channels`. No panel. Demonstrates: stdio + external API + vault secrets.

### orbit-github-issues
MCP tools: `github_create_issue`, `github_list_issues`, `github_get_issue`. Panel: open issues for active project, create issue form. Demonstrates: full plugin surface (MCP + panel + bridge write APIs).

### orbit-obsidian
MCP tools: `obsidian_create_note`, `obsidian_append_note`, `obsidian_search`. No panel. Local file I/O only, no network. Demonstrates: local integration plugins (Bear, Things, Logseq follow same pattern).

### orbit-inbox ⭐ Bundled
Ships with Orbit by default. Multi-account Gmail + Thunderbird bridge.

MCP tools: `inbox_list_messages`, `inbox_send`, `inbox_create_draft`, `inbox_search`, `inbox_get_thread`, `inbox_mark_read`, `inbox_archive`

Panel: Full email client UI — multi-account inbox, thread view, compose, search. Project-aware.

Ships in `~/.orbit/plugins/orbit-inbox/`, listed in Settings → Plugins as "Built by Sivants". Can be disabled. Gets own version number.

Spec: see `context/orbit-inbox-spec.md`.

Open architecture questions (needs Opus review):
- Persistent storage: plugin data folder vs plugin-scoped SQLite?
- Gmail OAuth: localhost callback pattern in Electron — issues on Windows?
- Multi-account: one blob per account, single JSON, or separate Vault entries?

---

## Acknowledgements

### In the App

**Settings → About → Contributors** — scrollable list of everyone whose code ships in base Orbit.

Contribution categories:
- **Promoted plugins** — community plugins that graduated to core
- **Core contributors** — direct code contributions to Orbit itself
- **Issue triage** — sustained help reproducing and closing issues
- **Documentation** — significant doc or guide contributions

Format:
```
GitHub integration
Originally by @username · Promoted to core in v2.3
```

`@username` handles are linked — clicking opens the contributor's GitHub profile.

**Opt-in/anonymity:** Contributors choose their display name or "Anonymous" at promotion time and can request removal later.

Screen exists at launch even if empty: "No community contributors yet — be the first."

### In the Codebase

CONTRIBUTORS.md at repo root, auto-generated from git history. Release notes call out promotions explicitly. There is also a "How to contribute" link on the Contributors screen.

### Promotion to Core

- Plugin gains significant adoption, stable on Windows + Mac
- Sivants reviews, tests, merges
- Author credited permanently in-app
- Requires DCO sign-off on promotion PR

**Compensation:** Sivants Credits grants for promoted plugins are under consideration for a future update. Not in v1.

---

## License Policy

- Registry plugins must be MIT, Apache-2.0, or ISC
- Promotion-to-core requires DCO sign-off
- Plugins can require external paid services — fine
- Plugins can charge separately via their own payment flow — fine, but payment UI must be outside Orbit
- Sivants takes no revenue cut from plugins

---

## Launch Checklist

- [ ] Plugin loader (scan folder, spawn, register MCP, Windows paths)
- [ ] `orbitPlugin` bridge with permission enforcement
- [ ] Health monitoring (ping, warning state)
- [ ] Install-time consent screen
- [ ] Uninstall flow (folder + Vault purge)
- [ ] Settings → Plugins screen
- [ ] Plugin config form auto-rendered
- [ ] Settings → About → Contributors screen
- [ ] `create-orbit-plugin` SDK on npm
- [ ] `orbit-plugin-dev` dev tool
- [ ] `plugins.sivants.com` registry
- [ ] 4 first-party plugins (slack, github-issues, obsidian, inbox)
- [ ] Blog post: "Building an Orbit plugin in 30 minutes"

---

## Success Metric

The plugin ecosystem is working when Orbit has integrations Sivants never built — Linear, Notion, Outlook — all community-contributed, all credited in the app. Sivants maintains the core. The community builds the world.
