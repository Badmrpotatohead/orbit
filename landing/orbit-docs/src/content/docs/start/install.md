---
title: Install Orbit
description: Install Orbit on Windows or macOS, and run Ubuntu (Linux) projects through the Orbit Linux helper. Covers requirements, installers, and the background server.
---

Orbit ships as a desktop application backed by a small local server. It runs on **Windows, macOS, and Ubuntu (Linux)**: the desktop app installs on Windows or macOS, and Ubuntu projects run through the Orbit Linux helper. You install once; after that, Orbit updates the server in place without a reinstall.

## Requirements

- **Windows 10 or later**, or a **Mac with Apple Silicon** (M1 or later), for the desktop app.
- **Ubuntu 22.04 or 24.04** under WSL2 for [Linux projects](/docs/concepts/linux-projects/); the Orbit window stays on Windows.
- A coding agent on your PATH if you want prompts to run — Claude Code, Codex CLI, or Gemini CLI. Orbit can detect and configure these during onboarding, and you can also skip this and add one later.
- Optional: an AI provider key (Anthropic, OpenAI, or Google) if you want Apollo or agent execution to use your own key instead of Sivants Credits.

Every installer is published on the [releases page](https://github.com/Badmrpotatohead/orbit-releases/releases/latest), and [orbitdev.app/install](https://www.orbitdev.app/install) links straight to the current one for your platform.

## Windows

1. Download the Windows installer (`Orbit-by-Sivants-Setup-<version>.exe`) from [orbitdev.app/install](https://www.orbitdev.app/install).
2. Run it. The NSIS installer lets you choose the install folder, places the app, registers a desktop shortcut and Start Menu entry, and adds a system-tray icon.
3. The installer also sets up two background Windows services — the Cloudflare Tunnel and the Wake Receiver — so your phone can reach Orbit even when the desktop window is closed to the tray. Both are reversed cleanly on uninstall.

## macOS

1. Download the Mac disk image (`Orbit-by-Sivants-<version>-arm64.dmg`) from [orbitdev.app/install](https://www.orbitdev.app/install). It is built for Apple Silicon.
2. Open the disk image and drag **Orbit** into **Applications**.
3. Launch Orbit from Applications. A Mac can run Orbit on its own, or join a Windows PC on the same account as a [multi-node](/docs/concepts/multi-node/) peer — iOS builds, for example, need a Mac.

## Ubuntu (Linux)

Ubuntu projects run through the **Orbit Linux helper**, a prebuilt package published with each Orbit release for Ubuntu 22.04 and 24.04 (x64). Orbit drives the project's files, commands, agents, dev servers, and builds inside Ubuntu while the Orbit window runs on Windows.

1. Install Orbit on Windows (above).
2. If Ubuntu isn't installed yet, run `wsl --install -d Ubuntu-24.04` from an elevated Windows terminal and restart Windows.
3. Open **Setup Checklist → Set up a Linux project**. The guide checks WSL2 and Ubuntu, sets up or updates the Orbit helper, checks your Linux-side coding agents, and hands you to project routing.
4. Clone or create the project **inside Ubuntu** (for example `/home/you/projects/my-app`), then choose **Run this project in Linux** in Project Settings.

See [Set Up a Linux Project](/docs/how-to/linux-project-setup/) for each step and what to do when a check fails.

## The Orbit window and the server

The Electron shell is a standalone app. It loads and runs whether or not the background server is on, so the window always opens to a usable interface.

## First launch

On first launch, with no configuration present, Orbit walks you through a short setup flow: pick your project folders, choose which discovered projects to add, optionally drop in an AI provider key, and optionally connect a coding agent. The whole thing takes about thirty seconds for a power user and a couple of minutes for a beginner. See [First Run & Onboarding](/docs/start/first-run/) for the walkthrough.

## Keeping Orbit up to date

Orbit updates the server in place — there is no need to reinstall the desktop app to get new server features. The shortcut, the window, and your data stay exactly where they are; only the server process updates.

## Uninstalling

Uninstalling stops and removes both background services and the app, and leaves your data directory (`~/.orbit/`) intact unless you explicitly choose to remove all data.

## Next

- [First Run & Onboarding](/docs/start/first-run/)
- [Connect a Coding Agent](/docs/start/connect-agent/)

## Related

- [What is Orbit](/docs/start/what-is-orbit/)
- [Architecture Overview](/docs/concepts/architecture/)
- [Linux Projects (WSL)](/docs/concepts/linux-projects/)
- [Set Up Multi-Node](/docs/how-to/multi-node-setup/)
- [Plans & Free Trial](/docs/start/plans/)
