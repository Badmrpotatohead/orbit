---
title: Watch Deploy Health
description: See Vercel and Railway deploy status at a glance and open logs and failure snippets without leaving Orbit.
---

Orbit surfaces deploy health right on your project rows so you don't keep a Vercel or Railway tab open.

## Steps

1. Connect the project's Vercel or Railway credentials in the [Vault](/docs/concepts/vault/).
2. A **health dot** appears on the project row or card — live, failed, building, or unknown.
3. Click it to open the **Deploy Health** panel with logs and failure snippets.
4. If a deploy failed, Apollo can **draft a fix** from the logs. It never auto-queues — you review and approve.

## From an AI client

`orbit_vercel_status`, `orbit_railway_deployments`, `orbit_vercel_logs`, and `orbit_railway_logs` expose the same data.

## Related

- [Project Window reference](/docs/reference/project-window/)
- [MCP Tool Catalog](/docs/reference/mcp-tools/)
