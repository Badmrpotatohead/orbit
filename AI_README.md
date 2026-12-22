# Orbit â€” AI Context Document
_Auto-maintained. Updated on significant feature changes._

## What Orbit Is
Developer mission-control desktop app. Electron + Node.js.
Manages Claude Code sessions, prompt queues, project context, and AI chat.
Hosted at orbit.sivants.com. Individual Pro: $14.99/month or $149/year.

## Architecture
- Electron shell (electron/main.js) â€” window management, tray, IPC
- Node.js server (src/server.js) â€” REST API + SSE on port 4853
- SQLite queue (src/database.js) â€” prompt queue, QA results
- MCP server (src/tools.js) â€” 30+ tools for Claude Chat integration
- Vault (src/vault.js) â€” AES-256-GCM encrypted secrets
- Relay client (src/relay-client.js) â€” sivants-api WebSocket connection
- Chat (src/chat.js) â€” 4 provider adapters, agentic tool loop, credits

## Sivants Integration
- API: api.sivants.com (Fastify + PostgreSQL + Railway)
- Auth: Google OAuth â†’ JWT
- Tunnel: {subdomain}.orbit.sivants.com â€” per-user Cloudflare tunnel via relay
- Relay: relay.sivants.com WebSocket â€” multi-node prompt routing
- Apollo: gemini-3.1-flash-lite included in subscription (Sivants covers API cost)
- Credits: Sivants Credits for paid AI calls (100 credits = $1)

## Current Status
- Benchmark Mode frontend and backend are wired through agentic Phase 2C (#4472): API jobs and validated agentic jobs can be created, routed, monitored, cancelled, reviewed, and read via REST/MCP surfaces. Agentic runs use isolated worktrees, bounded transcripts, plain-English terminal reasons, subscription token metadata when transcripts expose it, and do not write Sivants API usage meters.
- First-time onboarding detects installed coding agents, skips repeated install questions when possible, and Apollo's icon flow shows 1-4 candidate images inline while sending bigger batches to Image Studio Pick Winners.
- Developer API Usage panel (#3998): Settings -> Developer -> Advanced now shows a reusable read-only API Usage view with 1hr/1d/7d/30d windows, total cost and tokens, provider breakdown, and raw `call_type` by model cost rows. The user-facing endpoint ignores client-supplied `user_id` values and returns aggregate-only UI fields.
- Token Capture Proxy v1 (#4198): Orbit supervises the local capture proxy on server boot/shutdown, records DeepSeek/OpenAI-compatible BYOK usage with LiteLLM-derived per-token costs, and flags local unpriced or remote missing-price rows deterministically.
- In-app Guide window (#4689): the bottom-bar Guide button opens a native four-tab docs window (How Orbit works / Setup checklist / Core features / Reference placeholder), replacing the old raw-.md-link menu. Curated docs each export a matching Download .md; the setup checklist's completion state persists server-side under `state.settings.guideChecklist` (no localStorage), and its review-chat/handoff "Where" chips open `orbit-prompt-review-guide.md` and `handoff-default.md` through the setup-docs resolver.

## Key Files
- src/server.js â€” main Express server, all REST routes
- src/chat.js â€” AI provider adapters + POST /chat SSE endpoint
- src/tools.js â€” all MCP tool definitions
- src/queue.js â€” prompt queue runner
- src/relay-client.js â€” sivants-api relay WebSocket client
- src/dashboard.html â€” entire frontend (single file)
- context/ â€” all project context files (roadmap, specs, etc.)

## FAQ Reference

The canonical public FAQ for Orbit lives at `context/orbit-faq.md`. It covers what Orbit is, the velocity story and evidence quality split across all 8 Sivants projects, who Orbit is for, portfolio and maintenance tradeoffs, current and upcoming pricing tiers (authoritative numbers: Individual Pro $14.99/mo or $149/yr; Teams $39â€“49/user/mo Phase 14; Enterprise $99+/user/mo Phase 15â€“16), AGPL v3 + CLA licensing structure, security and data handling, honest caveats, and comparisons to Claude Code direct, Cursor/Windsurf, and generic prompt managers. Do not duplicate FAQ content here â€” redirect to that file.

## Prompt Conventions
- Every prompt: complexity: low/medium/high on line 2, model: on line 3
- complexity: low â†’ Gemini CLI, medium â†’ Sonnet, high â†’ Opus
- depends_on: N to declare dependencies
- FAILURE CONDITIONS required on every prompt
