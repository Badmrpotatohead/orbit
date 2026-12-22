[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)
[![CLA Assistant](https://img.shields.io/badge/CLA-required-brightgreen.svg)](CLA.md)

**The office your agents go to work at.** Orbit is an open-source Electron desktop app — a durable prompt queue, an approval gate, git-derived verdicts, and a permanent completion ledger that outlives any one session, harness, or machine. The AI harnesses (Claude Code CLI, Codex CLI, Gemini CLI) supply the intelligence and get better on their own; Orbit is the workplace they clock into, and the system of record for what actually shipped.

> Built by a solo developer, for solo developers. Model-agnostic, self-hosted, BYOK.

---

## What Orbit Does

-   **Queue prompts to Code** from any AI chat session via MCP — no copy-pasting, no terminal switching
-   **View and manage the prompt queue** live from the dashboard or mobile PWA, with support for offline queuing and optimistic UI updates, plus a dedicated queue ledger panel for detailed status and history.
-   **Watch Code work in real time** — with a dedicated live log streaming sidebar, completion log (with inline QA results, validation trimming, and kill-switch capabilities) featuring a resilient hybrid parser for both compact and verbose logs, session status, and alerts for stuck sessions, enhanced watchdog for resilient background execution, hidden terminal windows for a cleaner experience, and semantic classification of AI stream events for clearer diagnostics. Replay completed CLI logs with selective process filtering.
-   **Manage all your projects** from one dashboard — status, servers (with per-project controls for start/stop and port display), context, completions, queue, start dates, customized tab order, a dedicated Roadmap Panel, and a global project color system with drag-and-drop organization. Includes "Bold Surface" UI for project windows (Git, Issues, Deploy/Env, Preview, Code Graph, and KPI metrics), enhanced Triage views for project management, an All Projects Map view, an integrated Project Database tab, and granular pipeline density controls (including advanced density modes). Pre-populated reference, guide, brand, and conventions are provided in the defaults/ directory.
-   **Manage and organize project context, documentation, and chat sessions** in a dedicated Docs tab, featuring an integrated chat system with tool injection, prompt drafting, a memory system, and context health monitoring. Save chat messages directly to documentation, and interact directly with them via copy, retry, and edit actions.
-   **Guide your Orbit setup and configuration with an interactive checklist**, featuring per-item auto-detection, progress tracking, and automated vault initialization on fresh installs. Includes an interactive alpha guide modal, About tab for onboarding, v2 primitives for settings and mobile setup, and self-driving onboarding E2E scripts.
-   **Orchestrate complex, multi-step development workflows** with Coordinator Mode, featuring parallel worktrees, automated conflict detection (including integration branch and D/F branch reconciliation), and the **Apollo Action Intercept System** with **Observatory UI** for streaming, multi-action AI capabilities. Features a dedicated Artifacts Panel for generated outputs, server-enforced staged confirmation gates for critical/destructive operations, read-only access to 70+ Orbit MCP tools, and server-side persistence for Apollo conversations with real-time voice input/transcription. Includes advanced personality presets, refined sidebar shells, sandbox queue routing via MCP for isolated prompt execution, and **rule-based pattern lanes** for workflow automation, including deterministic onboarding state machines and high-complexity review policies.
-   **Bridge external AI APIs** through a native proxy layer, featuring SSE support, automated polling fallbacks, channel management, vault-persisted token security, and **native routing for Google/Gemini/DeepSeek/MiniMax/Flash-lite providers** with seed model tier profiles and a **curated model catalog** for BYOK discovery. Bridge relay MCP tools enable cross-provider orchestration, curated model discovery, and **BYOK agent capture proxying**.
-   **Leverage proactive AI background intelligence** for automated workflow presence, roadmap generation, semantic diffs, audit extraction, comprehensive changelogs, drift detection, system load metrics with anomaly detection, and a dedicated **Audit Center** with detail views, triage functionality, and onboarding gap analysis. Includes **Memtrace** for value-ledger monitoring, project history tracking, and workspace hydration.
-   **Enhance productivity with Windows Inside Orbit**, offering a customizable tiling layout, embedded browser, and a dedicated Pipeline Panel, featuring optimistic UI updates, fluid FLIP transitions, visual affordances for card management, and global context viewer modals. Includes **drift detection** for Vercel environments and automated project status reporting.
-   **Securely store and manage API keys** with an integrated Vault, featuring enhanced backup metadata, automated safety checks, self-healing re-provisioning to prevent auth deadlocks, and automated DeepSeek managed tier toggling.
-   **Seamlessly generate and manage AI images** within your workflow, with Image Studio now bundled directly into Orbit (including `create-recraft-style` and `reve-remix-image` MCP tools).
-   **Visualize project history** with a timeline of prompts, deploys, and QA runs.
-   **Streamline mobile app deployment** to both Android and iOS, including platform-specific build management, version bumping, multi-platform release flows, and real-time deployment health monitoring with inline build-log diagnosis.
-   **Manage and interact with various integrations** (e.g., Discord, Vercel, Railway, DanceOS) through dedicated, native dashboard panels for channel monitoring, message digests, and granular notification settings.
-   **Integrate Git version control** for branches, commits, advanced worktree management, stash/drop support, and automated pre-prompt pull/post-completion push with git trigger allowlists.
-   **Safely experiment and test with Sandbox Mode**, featuring an isolated sandbox session preview UI, comprehensive dashboard status panel, full pipeline card rendering, and MCP-based queue routing for sandbox prompts with automated worktree preflight checks.
-   **Access from anywhere** — React-based PWA on Android/iOS (Web Share Target support for Android), Cloudflare Tunnel, multi-token auth with OAuth persistence (including GitHub OAuth). Includes a mobile React preview route for testing.
-   **Track AI Quotas and Costs** in real-time, including support for Claude/Codex/Gemini/DeepSeek quota monitoring, percentage-based widgets, fallback model execution, persistent PTY session health gating, and granular billing splitting.
-   **70+ MCP tools** for AI chat sessions to monitor, control, and query your entire dev workflow, including specialized image generation (`create-recraft-style`, `reve-remix-image`), health payload reporting (`mcp_online`), bridge relay tools for cross-provider orchestration, verdict summary tools (`report_summary`), `orbit_pipeline_errors`, `orbit_get_completions` (with nextNumber tracking), workflow automation tools, build metadata injection, parallel conflict guards, queue prompt view capabilities, BYOK agent proxy routing, and event-stream GET support.
-   **Configurable safety controls** including bypass flags for MCP approvals (`bypassApprovalForMCP`), staged confirmation gates for destructive operations, granular chat permissions, and verification input trimming.
-   **Native Desktop Integration** including auto-launch on startup, desktop shortcuts, self-contained server management, and auto-discovery of local CLI paths.

---

## Anonymous usage sharing

Orbit can send anonymous tool-usage events to help improve it. **It is off by default.** You are asked once during setup and can change it any time in Settings, General, Privacy ("Help improve Orbit: share anonymous tool usage"). While it is off, Orbit sends nothing, reads nothing for sending, and keeps no queue. Turning it on starts from that moment: calls recorded before are never sent. Turning it off clears anything waiting.

When it is on, Orbit posts batches to `POST /orbit-usage/events` on the Sivants API (`https://api.sivants.com`), with no cookies and no sign-in token. Each event contains only these fields:

| Field | What it is |
| --- | --- |
| `kind` | `tool_call` or `surface` |
| `install_id` | a random ID made once on this computer. It is not your account id and is not linked to it |
| `session_hash` | the agent session id, hashed with a salt that never leaves this computer |
| `orbit_version` | the Orbit version |
| `client_name`, `client_version` | the agent's own name and version, as it reported them |
| `tool` | the name of an Orbit tool (only Orbit's own tools are reported) |
| `result` | `ok`, `error`, `refused` or `timeout` |
| `error_code` | a short code, never a message |
| `duration_bucket` | one of `lt_100ms`, `lt_1s`, `lt_5s`, `lt_30s`, `gte_30s` |
| `surface`, `action` | for a scorecard screen: its name, and `shown`, `followed` or `dismissed` |

Never sent: your account id or email, project names, file paths, prompts, intents, tool arguments or results. Events are batched every 5 minutes or 500 events, queued while you are offline and retried with backoff, and capped at 2,000 events a day. The complete sender is [src/agent-scorecard/usage-sender.js](src/agent-scorecard/usage-sender.js).

## Architecture

```
Claude Chat (orchestrator)
    │  MCP tools / orbit_queue_prompt
    ▼
Orbit Server (localhost:4853)
    │  SQLite queue
    ▼
Claude Code (executor)
    │  writes
    ▼
COMPLETION_LOG.md ← Orbit auto-append via git log
    │  watched by
    ▼
Orbit Dashboard (Electron)
    │  via Cloudflare Tunnel
    ▼
orbit.yourdomain.com (mobile PWA / remote access)
```

---

## Quick Start

Download Orbit for Windows or Apple Silicon Macs from the [official install page](https://www.orbitdev.app/install). Ubuntu projects can run through the Linux helper on a Windows host. For a source checkout or a local export, see [SETUP.md](SETUP.md).

Read the [first prompt guide](https://www.orbitdev.app/docs/start/first-prompt/) to connect a coding agent and try the queue. Send security reports privately to [Sivants support](mailto:support@sivants.com).

## License and contributions

Orbit is licensed under the [GNU Affero General Public License version 3 only](LICENSE) (AGPL-3.0-only). Contributors sign the [Contributor License Agreement](CLA.md). See [third-party notices](THIRD_PARTY_NOTICES.md) for bundled components.
