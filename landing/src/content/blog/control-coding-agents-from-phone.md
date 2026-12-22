---
title: "Control Claude Code (and Codex) from your phone"
publishedAt: "2026-10-23"
excerpt: "When Claude Code Remote Control is enough, and when Orbit's phone interface helps you manage a queue across agents and projects."
author: "Chris Rupp"
---

## Start with Anthropic's Remote Control

If you want to continue a local Claude Code session from your phone, Anthropic's own [Remote Control](https://code.claude.com/docs/en/remote-control) may be all you need. It connects the Claude mobile app or a browser to Claude Code running on your computer. Your files and execution remain on that computer, and the conversation stays in sync between devices.

From an existing Claude Code session, use `/remote-control` and follow the connection instructions. Keep the computer running and connected. Check Anthropic's current requirements for your account, organization and version; Remote Control requires an eligible claude.ai login rather than API-key authentication. The linked page was checked for this guide.

Choose this when your goal is to follow and steer Claude Code work already running locally. You do not need to adopt an orchestrator just to leave your desk.

## When Orbit's phone app fits

Orbit's [mobile interface](/docs/start/mobile/) is useful when the thing you want to control is a queue across projects and agents, including Claude Code and Codex. From the phone you can queue a new prompt, approve or cancel queued work, inspect completions and follow running output. Agent execution stays on the connected computer; the phone is the control surface.

To connect:

1. Open **Settings → Mobile Setup** on the desktop and use the QR pairing flow, or open your Orbit tunnel URL in the phone browser.
2. Authenticate using the Vault shared secret used for desktop remote access. Treat the token and pairing details as credentials.
3. Install the PWA if desired: use the browser's install prompt on supported Android browsers, or **Share → Add to Home Screen** on iOS.
4. Open **Pipeline** to inspect the queue. Tap a running entry to view live output. Review the task before approving it.

The [Mobile PWA reference](/docs/reference/mobile-pwa/) describes the Projects, Pipeline, Apollo, CLI and Captures tabs. The running-output view is for monitoring; terminal interaction is available separately through CLI. You can also inspect Git branches and commits, pull and push, and trigger the documented mobile build actions.

## Keep the execution machine available

Test phone access before relying on it away from home. If Orbit is minimized to the tray, its Wake Receiver can bring the server up. If you fully quit the desktop app, a phone wake request cannot start it until you open the app again. See the [mobile setup guide](/docs/start/mobile/) for that distinction.

For several computers, use [multi-node routing](/blog/run-ai-coding-agents-multiple-computers) to choose where work executes. Read the [overnight safety checklist](/blog/run-coding-agents-overnight) before approving a batch you will not watch. Phone access does not change the permissions or credentials granted to the agent.
