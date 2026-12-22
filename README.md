# Orbit

**The office your AI coding agents go to work at.**

[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)

Orbit is a free, open-source desktop app for running Claude Code, Codex, Gemini and other coding agents side by side. You queue the work and approve it. Each run gets its own copy of the code, and Orbit checks git to see what really shipped.

[Download](https://www.orbitdev.app/install) · [Live demo](https://www.orbitdev.app/demo) · [Docs](https://www.orbitdev.app/docs/start/what-is-orbit/) · [Build from source](SETUP.md)

![Orbit's Daily Summary, with shipped prompts, agent usage and project activity](landing/public/images/screens/daily.webp)

## Quick start

1. [Download Orbit](https://www.orbitdev.app/install) for Windows 10+ or an Apple Silicon Mac, and install it.
2. Open it and sign in with GitHub or Google.
3. Pick a project folder and connect a coding agent you already use.
4. Queue your first task with the [first prompt guide](https://www.orbitdev.app/docs/start/first-prompt/), then approve it.

Ubuntu 22.04 and 24.04 projects run through the Linux helper, with the Orbit window on Windows. To run Orbit from a source checkout, see [SETUP.md](SETUP.md).

## What it does

- **One queue** for every project and machine. Work survives a reboot.
- **A separate git worktree for every run**, so agents don't edit the same working copy.
- **An approval gate.** Work waits for your yes before it runs.
- **Verdicts from git.** The commit and the diff decide what shipped, not the agent's own summary.
- **A completion ledger** that outlives the session, the agent and the machine.
- **MCP tools** that let any connected agent read the queue, check results and propose work.
- **A phone app** to queue, read and approve from anywhere.
- **More in the box:** a secrets vault, security scans, model benchmarks, usage and cost tracking, and release builds.

Every feature is described on the [features page](https://www.orbitdev.app/features) and in the [docs](https://www.orbitdev.app/docs/start/what-is-orbit/).

## What is free and what is paid

The app is free and open source. Some services run on Sivants's servers: the relay between machines, AI checks on Sivants's account, and Studio credits. Those are free while Orbit is in alpha, and a [Pro plan](https://www.orbitdev.app/pricing) will cover them after that. You pay your own coding-agent providers directly.

## Architecture

```
Your chat or agent (orchestrator)
    │  MCP tools / orbit_queue_prompt
    ▼
Orbit Server (localhost:4853)
    │  SQLite queue
    ▼
Coding agent (Claude Code, Codex, Gemini...)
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

## Contributing

Bug reports and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md) and the [issue tracker](https://github.com/Badmrpotatohead/orbit/issues). Contributors sign the [Contributor License Agreement](CLA.md). Send security reports privately to [support@sivants.com](mailto:support@sivants.com).

## License

Orbit is licensed under the [GNU Affero General Public License version 3 only](LICENSE) (AGPL-3.0-only). See [third-party notices](THIRD_PARTY_NOTICES.md) for bundled components.
