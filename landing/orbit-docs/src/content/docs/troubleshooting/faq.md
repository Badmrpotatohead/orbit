---
title: FAQ
description: Common questions about Orbit — what it is, what it costs, which agents it works with, and how remote access works.
---

## What is Orbit, in one line?

A desktop command center that sits between Apollo, your queue, and your coding agent, handling everything around writing code — orchestration, monitoring, planning, deploys, secrets, and design. See [What is Orbit](/docs/start/what-is-orbit/).

## Does Orbit write code?

No. Your editor and your coding agent write code. Orbit orchestrates the prompts, watches what's running, and manages everything around the editing loop.

## Which coding agents does it work with?

Any agent that reads files — Claude Code, Codex CLI, Gemini CLI, Cursor, Aider — plus local and custom OpenAI-compatible endpoints. You map each [complexity tier](/docs/concepts/complexity-tiers/) to whichever agent and model you want.

## Which operating systems does Orbit run on?

Windows, macOS, and Ubuntu (Linux). The desktop app installs on Windows 10 or later and on Apple Silicon Macs; Ubuntu 22.04 and 24.04 projects run through the Orbit Linux helper under WSL2, with the Orbit window on Windows. See [Install Orbit](/docs/start/install/).

## What does it cost?

Orbit has a free local layer plus subscription-backed Pro features. Local operations and bring-your-own-key usage are not gated by Sivants billing; AI work that runs through Sivants can use [Sivants Credits](/docs/concepts/credits/) that never expire.

New installs get a 14-day full-Pro trial that bypasses the free-tier limits. When it expires, Orbit applies the current plan limits and explains which subscription-backed features are unavailable, including remote/mobile access through the tunnel where that access depends on Sivants infrastructure.

## Does my API key leave my machine?

No. Keys live in the [Vault](/docs/concepts/vault/), encrypted locally with AES-256-GCM, and are never sent to Sivants.

## How does my phone reach Orbit?

Through a Cloudflare Tunnel or equivalent remote URL and a small Wake Receiver service, authenticated with the Vault shared secret. During the full-Pro trial this remote path is available while Orbit bypasses free-tier limits; after expiry it follows the current plan limits and Orbit shows which subscription-backed remote features are unavailable. If the desktop app is in the tray, your phone can wake the server in about thirty seconds. If you fully quit Orbit on the desktop, a wake request is recorded but the server can't start until you open the app again. See [Orbit on Your Phone](/docs/start/mobile/).

## What is Apollo?

[Apollo](/docs/concepts/apollo/) is Orbit's unified chat, planning, and co-pilot surface. It knows your projects live, helps shape work into clear prompts, and can run real Orbit operations on confirmation.

## Does Apollo write code by itself?

No. Apollo can help plan, queue prompts, read project context, generate assets, and run Orbit operations you confirm. Your configured coding agent still performs code changes through the prompt queue.

## Does Orbit work offline?

The desktop app does. The Electron shell loads and runs without the background server — you can browse projects, read context, use the Vault, and view the queue. Live work (running prompts, streaming output, mobile, the tunnel) needs the server on.

## What happens if the desktop server crashes or won't start?

Orbit replaces a stale window with a server-down view showing the last failure and how old the cached state is, rather than leaving you looking at frozen data. **Relaunch Orbit** starts a fresh process from that screen; if recovery still can't start, it reports the failure (redacted of sensitive detail) in place instead of hanging.

## What license is Orbit under?

Orbit is licensed under the GNU Affero General Public License version 3 only (AGPL-3.0-only). The Capture SDK has its own license.
