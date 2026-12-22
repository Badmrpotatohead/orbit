---
title: Apollo, the Co-pilot
description: Orbit's built-in, always-available assistant that knows your projects live and can run real operations on confirmation.
---

Apollo is the co-pilot built into Orbit. It is the operational counterpart to [Orbit Chat](/docs/concepts/orbit-chat/): where Chat is for planning, Apollo is for *doing*. It lives in a floating, always-on-top window you open from the titlebar, and it knows your projects live because it is itself a client of Orbit's MCP server.

## Live project awareness

When you open Apollo, it loads the things it needs to be useful immediately: your projects' AI reference, recent completions, and the active queue. It isn't working from a stale snapshot — it reads current state through the same MCP tools any AI client uses, so it can answer "what's running right now" and "what shipped last" accurately. A set of live status pills in its Observatory visual system reflects what's happening as it happens.

## The action system

Apollo doesn't just talk — it can execute real Orbit operations. It does this by emitting action markers that Orbit intercepts and runs: generate an image, read a file, queue a prompt, open a panel, embed icons, or run a git command through the shell tool. For high-complexity or destructive actions, Apollo surfaces a confirmation card first, so nothing irreversible happens without a deliberate click.

## Artifacts and events

Apollo keeps its output organized. A collapsible Artifacts panel holds a live setup checklist, long replies auto-extracted into documents you can drag out as Markdown, and generated images you can preview and save straight to a project. Inline event cards surface build, server, sandbox, and prompt lifecycle events in the conversation without triggering an AI turn, and they persist with the conversation.

## Persistence and handoff

Conversations are stored server-side in SQLite, so they survive restarts, and they're searchable, star-able, and renameable. A context-fill meter shows how full the current conversation is getting, and a "Hand off" action generates a summary you can carry into a fresh conversation when you're approaching the limit.

## The included model

Apollo's Sivants-included model is called **Luna** — Apollo identifies itself with it directly rather than offering a separate model dropdown, unless you've configured a BYOK model in Preferences. This is specific to Apollo: an Agent Session (the CLI/coding-agent side) always reports whichever agent and model actually answered. See [Agent Sessions & Harnesses](/docs/reference/agent-sessions/).

## Next

- [Run Operations with Apollo](/docs/how-to/apollo-actions/)
- [Orbit Chat, the Planner](/docs/concepts/orbit-chat/)
- [Apollo reference](/docs/reference/apollo/)
- [Agent Sessions & Harnesses](/docs/reference/agent-sessions/)

## Related

- [Connections & MCP](/docs/concepts/connections-mcp/)
- [Context & Handoffs](/docs/concepts/context-handoffs/)
- [Glossary: Apollo](/docs/glossary/apollo/)
