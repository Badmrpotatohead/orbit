# Orbit — Free vs. Subscription, Explained Honestly
_Updated: 2026-12-22_

Orbit has two ways to run it, and we'd rather tell you exactly where the line is than have you discover it by hitting a wall. The short version: **everything that runs on your machine is free. Everything that runs on ours is paid.** That's the whole rule. There are no feature flags, no crippled free mode, no "upgrade to unlock" buttons bolted onto things your computer could do by itself.

> **[UNVERIFIED] Remote-service boundary:** This repository contains client
> presentation and entitlement checks, but not the account/billing service that
> originates trial dates, plan grants, tunnel allocation, relay availability,
> or charges. Revalidate those service-owned claims before publishing pricing
> or entitlement copy externally.

---

## The Free Tier (Bring Your Own Keys)

If you install Orbit and plug in your own credentials — a Claude Code login, your own Anthropic/OpenAI/Google/DeepSeek API keys in the vault — you get the full local orchestration platform. That means:

- The **prompt queue** and full pipeline: draft, approve, execute, review, ship
- The **dashboard** — live status, completion logs, errors, dependency chains
- **Multi-project management** with per-project context, conventions, and handoffs
- The complete **MCP tool surface** — for clients that connect locally or through your own network setup (Claude Code, Claude Desktop, config-file clients, the API). Important caveat: connecting **Claude.ai or ChatGPT** to your Orbit requires an internet-reachable route to your machine — that's the managed tunnel, which is a subscription service (included in the 14-day Pro trial). After the trial, hosted-AI access to your MCP tools requires either subscribing or self-hosting your own tunnel. The tools themselves are never gated; the road to them from a hosted AI is.
- The **automated review pipeline** (routed through whichever models your keys can reach)
- **Git worktree management**, spawn locking, server management, the file browser, the vault
- **Local agent orchestration** for Claude Code, Codex CLI, and any CLI agent that reads files

This is not a demo. It's the same engine subscribers run. If your workflow is "me, my desk, my machine," the free tier is genuinely complete, and we're fine with that — the license (AGPL-3.0-only) explicitly permits personal and commercial development use.

**What BYOK costs you:** you manage your own provider accounts, billing, and keys. One thing worth knowing up front: Orbit's background intelligence features (automated prompt review, completion-note enrichment, daily summaries, and similar) make provider calls, and on BYOK those bill your key. Every one of them has an individual toggle in Settings → Intelligence, and turning a toggle off truly stops the call — no silent spend. That's the trade, and for a lot of power users it's a good one.

**The rule in one sentence, straight from the code:** BYOK and free/local Orbit operations are never gated. That's not marketing copy — it's the invariant our spend-governance system is built around.

---

## The Subscription ($9.99/month, solo)

**How the trial works.** Alpha accounts are free now, with no trial running. After alpha, each account gets 14 days of Pro. No card is needed and nothing is charged when it ends: you move to the free plan unless you subscribe.

The subscription isn't a feature unlock — it's a set of **services, networks, and licenses** that structurally can't run on your machine alone:

**Infrastructure we run for you**
- **Managed tunnel + Wake Receiver** — secure remote access to your Orbit from anywhere, without configuring your own tunnel, domain, or secrets. (The 14-day Pro trial includes the managed tunnel, so you can try remote access before deciding.)
- **Multi-node relay** — coordinate Orbit instances across machines (e.g., Windows PC + Mac) through our relay
- **Managed AI proxy** — background features (reviews, onboarding assistant, low-tier routing) work out of the box with zero provider accounts on your end
- **Mac build runner** — Fastlane-driven iOS builds without owning the pipeline

**Networks you join**
- **Bridge** — connect your chat sessions with other Orbit users' sessions through shared channels, with human approval gates and budgets. Bridge is inherently multi-party: it only works because both ends meet at our relay. There is nothing to self-host here — the value *is* the network.
- **Benchmark intelligence (aggregate)** — cross-user model-routing recommendations drawn from the whole Orbit population. Note the split: *running your own benchmarks* — testing which model handles your prompt best, on your keys, in local worktrees — is part of the free tier, because it runs on your machine. The *aggregate* layer, which gets smarter as the user base grows, lives server-side by nature and is subscription-only.

**Licenses we bundle**
- **Memtrace** — bundled free for early subscribers under our OEM partnership

If a feature ever appears in the paid column and you think "my laptop could do that," tell us — we'll look into it.

---

## Sivants Credits — the third option

Alongside the free tier and the subscription there's a pay-per-use layer:
**Sivants Credits** — purchasable on their own, no subscription required.
Everything AI-powered in Orbit follows the same key-vs-credits rule as the
orchestration core. **Sivants Studio** is the clearest example — you can use
configured provider keys or buy Sivants Credits and use one balance across
supported models.

The same choice applies across the whole AI surface. Prompt review, Apollo chat, Sweep's automated design and code review, Security Mode's scan-and-fix pipeline (coming soon), background intelligence, and any model call Orbit makes for you can run on your own keys or on credits — mixed and matched per provider. A common pattern: bring your own Anthropic key for the heavy stuff, use credits for the providers you touch occasionally and can't be bothered to set up billing with. There's no lock-in either direction, and switching is a settings toggle, not a migration.

---

## Can I self-host the paid parts?

Some of them, partially, if you enjoy that kind of thing. You can run your own Cloudflare tunnel, manage your own secrets, and wire up remote access by hand. We don't block it and won't pretend it's impossible — but we also don't build guided setup for it, because maintaining that infrastructure is exactly what the subscription pays us to do. The parts you *can't* self-host — Bridge and Benchmark — aren't gated by effort; they're gated by physics. A network of one isn't a network.

One honest technical footnote for the self-hosters: getting Claude.ai or ChatGPT talking to your Orbit involves two separate things. First, *reachability* — the hosted AI has to reach your machine over the internet, which means a tunnel (ours, or one you run yourself). Second, *auth* — those platforms connect via OAuth, and Orbit's OAuth is issued by Sivants, so that path requires a free Sivants account even on full BYOK. Clients where you control the connection directly (Claude Code, Claude Desktop, the API, anything with a config file) skip both: they connect locally with a locally-generated Orbit token and never touch our servers.

---

## Why give the core away?

Because our whole growth strategy depends on it, and we'd rather say that plainly. The theory: power users adopt Orbit on the free tier, push it hard, and become its loudest advocates — to the much larger group of developers who don't want to manage API keys and tunnels, they just want the thing to *work*. Those people subscribe, because $9.99 for "it just works, from anywhere" is a good trade. And both groups bring Orbit to work, where the pain of coordinating AI-driven development across a team is bigger than any solo workflow — which is where Team and Enterprise tiers come in. Free users aren't a cost center in this model; they're the top of the funnel and the proof the tool is real. If the free tier makes you productive and you never pay us a dollar, the deal still worked.

---

## Quick reference

| | Free (BYOK) | Subscription |
|---|---|---|
| Prompt queue, pipeline, dashboard | ✅ | ✅ |
| MCP tools — local clients (Claude Code, Desktop, API) | ✅ | ✅ |
| MCP tools — from Claude.ai / ChatGPT | 14-day trial, then self-host tunnel | ✅ Managed tunnel |
| Review pipeline, worktrees | ✅ | ✅ |
| Multi-project, context, handoffs | ✅ | ✅ |
| AI provider access | Your keys | Your keys or managed proxy |
| Remote / mobile access | 14-day trial, then DIY only | ✅ Managed tunnel + wake |
| Multi-node relay | ❌ | ✅ |
| Bridge (cross-user sessions) | ❌ | ✅ |
| Local benchmark runs (your keys) | ✅ | ✅ |
| Aggregate routing intelligence | ❌ | ✅ |
| Mac build runner | ❌ | ✅ |
| Sivants Studio | ✅ Your keys | ✅ Your keys or credits |
| Prompt review / Apollo / background AI | ✅ Your keys (toggleable) | ✅ Your keys or credits |
| Memtrace license | ❌ | ✅ Bundled |

*License: GNU Affero General Public License version 3 only.*
