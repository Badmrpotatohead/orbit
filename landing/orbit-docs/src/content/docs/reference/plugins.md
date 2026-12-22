---
title: Plugins
description: Reference for the plugin system and the Discord plugin.
---

## Plugin system + Discord plugin

The right icon strip → Plugins/Discord panel, and **Settings → Plugins**. A crash-isolated plugin loader (`~/.orbit/plugins/`) with an event bus and a namespaced vault. The first plugin, Discord, does outbound ship/fail/promote webhooks, channel monitoring with watch rules, and automatic Apollo digests of flagged messages.

**MCP tools (plugin-registered):** `discord_read`, `discord_channels`, `discord_monitor_add`, `discord_digest`.
**Deep dive:** `context/plugin-ecosystem.md`.
