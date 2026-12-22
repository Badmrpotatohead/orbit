---
title: "Kanban board for AI coding agents"
publishedAt: "2026-10-23"
excerpt: "Use Orbit Boards to keep durable plans, findings and running notes alongside the queue that executes agent work."
author: "Chris Rupp"
---

A kanban workflow makes ongoing work visible: what is planned, what is in progress and what needs review. For AI coding agents, keep the task's acceptance criteria and evidence of completion with that status so another session can pick it up.

## Orbit Boards: durable context for ongoing work

Open **Sidebar → Boards** for Orbit's [Boards workspace](/docs/reference/boards/). It stores structured findings, plans and running notes across projects. You can group related boards, archive and restore them, and inspect a board's change history.

Use a board to record the outcome you want, the current owner, dependencies, unresolved questions and links to implementation evidence. For a kanban-style process, agree on explicit states such as planned, active and ready for review in your team's board content. The documented Boards capability is durable structured storage; this guide does not imply automatic kanban columns or drag-and-drop task transitions.

## Connect the plan to agent execution

Board content is available through MCP and Apollo context, so a new agent can read the plan and update the running notes without a manual copy-paste handoff. Keep the executable request in Orbit's prompt queue and use Boards for the context that survives individual runs. See [Queue & Approve](/docs/how-to/queue-approve/) for dispatching that work.

The shared Boards window can keep several boards open together and restore its pane layout between sessions. This helps when one board holds the project plan and another holds cross-project decisions.

Before recording a task as complete, link its commit and actual check results. Use [the verification checklist](/blog/verify-ai-agent-finished) to assess the evidence, then preserve unresolved work for the next agent. Read the [Boards reference](/docs/reference/boards/) for the supported workspace and MCP operations, or explore [Orbit's features](/features).
