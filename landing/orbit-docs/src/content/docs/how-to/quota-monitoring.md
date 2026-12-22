---
title: Monitor Quotas & Cost
description: Watch live provider quota across Claude, Antigravity, and Codex, and let Orbit auto-fall back when a model hits a wall.
---

Orbit gives you live visibility into how much provider quota you have left, and reroutes automatically when a model runs out.

## Watching quota

1. Open the **Quota** drawer from the sidebar (Developer Tools). Each provider gets its own panel.
   - **Claude Max** shows real 5-hour and weekly usage from a connected claude.ai session, with one-click Reconnect when it expires.
   - **Antigravity** polls `agy /usage` for per-model remaining quota with refresh timers.
   - **Codex** uses provider-specific quota detection.

## Auto-fallback

When a queued prompt's primary model hits a confirmed quota wall, Orbit clones it into a fresh, auto-approved row targeting the tier's **fallback model**, shows a toast, and cross-links the two pipeline cards (an orange "⤵ fallback" badge on the retry, "↻ retried with <model>" on the original). If the fallback also hits quota, the prompt goes straight to FAILED — there's no second retry.

## Related

- [Quota & Cost Monitoring reference](/docs/reference/quota-cost/)
- [Complexity Tiers & Routing](/docs/concepts/complexity-tiers/)
