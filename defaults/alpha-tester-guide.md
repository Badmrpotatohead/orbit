# Orbit by Sivants — Alpha Tester Guide

*Pre-release · Confidential · Thank you for being here.*

**Download:** https://orbitdev.app/install — Windows 10+, or macOS on Apple Silicon. Sign in with Google or GitHub; there is no separate account or password. If your invite email came with a code, the sign-in screen asks for it once.

---

## Why you're reading this

You're one of the first people outside of one person's late-night coding sessions to use this. You'll hit rough edges. Everything in Orbit is in active development, and what you do and say over the next few weeks shapes what it becomes.

This doc covers three things: what Orbit is, how it works, and what to try. It's deliberately short. For the step-by-step version, open the in-app guide (**Guide** button, bottom bar) and work through the Setup Checklist: connect your coding agent, optionally connect a planner over MCP, add your first project, etc. Or go through the onboarding wizard which walks you through it. Every guide doc can be read yourself or handed to your own AI chat so it understands Orbit and can help you drive it.

---

## Part 1 — What Orbit is

Orbit is the place your coding agents work, not another agent. Claude Code, Codex, Grok, and the other CLIs do the work; Orbit is the structure around them. Concretely, that structure is five things:

- a durable queue of approved work across all your projects (the job board);
- a separate git worktree for every run, so agents never work on top of each other (the desks);
- an approval step before anything runs and a verification step after (the gate);
- a completion record whose verdicts come from git, never from the agent's own summary (the record);
- the rest of the tooling a product needs to ship and stay shipped: Sivants Studio for images and icons, Sweep for design and code review, Deploy, Dispatch for builds and store submissions, Git and pull requests, servers, databases, and the code graph, all in the same place the work is done.

If you're vibe-coding with agents, you've felt the problem this solves. Every planning session starts with re-establishing context: pasting logs, explaining state, restating conventions. Switching projects means switching sessions and hunting for the right terminal. Finding a bug on your phone at 10pm means walking back to the desk before anything can happen.

With Orbit, the chat you plan in already knows. Ask "what shipped today?" and it checks. Say "fix that layout bug" and it drafts a prompt in your conventions and queues it. You approve, an agent runs it on its own desk, the record updates, and your chat sees that too. Queue three more while the first runs. Walk away. At 10 prompts a day the saved overhead is modest. At 100, Orbit is the reason you can do 100.

---

## Part 2 — How it works

### First launch

Sign in, accept the terms, and Apollo, Orbit's built-in assistant, walks you through the rest: it builds a small game called Qubic so you see the whole loop once (prompt drafted, approved, run, shipped), detects the coding agents on your machine, and sets up your first real project and MCP connection. This is the recommended path. If a recovery banner appears, use its button; sending more messages does not push it forward.

Orbit starts in **Basic mode**. The Advanced toggle is at the bottom of the sidebar; most testers will want it once oriented.

### Agents run on your subscriptions

Your existing Claude, Codex, Grok, or Gemini subscription powers the agents. Log in to the CLI once and Orbit rides it. API keys work too (encrypted in the Vault), but until team scale, subscriptions are the economical way to run this. Orbit's own background intelligence (QA checks, automatic prompt review, Apollo) is covered by Sivants. During the alpha you get the full subscription tier free, and alpha accounts are exempt from trial expiry while it runs.

### The pieces

**Pipeline.** The queue. Prompts carry a complexity tag that routes them to a model tier (Settings → Model Tiers & Agents), show live status from pending to shipped or failed, and nothing runs without your explicit approval. Every run gets its own git worktree. A run's verdict comes from git, not from the agent's summary; if a run is marked shipped and the commit isn't there, or partial when the work plainly landed, tell me.

**Apollo and Agent Sessions.** Apollo is the in-app assistant: onboarding, quick help, untangling a git error, questions about Orbit. From the terminal-prompt icon in Apollo's title bar you can also start an **Agent Session**: a real coding agent (Claude Code, Codex, AGY, Grok, or OpenCode, whichever are installed and signed in) working in a project folder, rendered as a conversation with the raw terminal one toggle away. You pick the folder (Orbit never guesses it), the agent and model, and how far it can reach: **Project Access** stays in the folder, **Full Access** can do anything your account can and shows a consent card once per project. Shell commands in a reply get a **Run** button. When context fills, Orbit offers a handoff to a fresh session. Apollo is included in Orbit; an Agent Session runs on your own vendor subscription and says so for the whole run. Agent Sessions are labelled **Preview**.

**The MCP connection.** Optional, and for many people the heart of it. Orbit exposes an MCP endpoint your Claude.ai, ChatGPT, or Cursor account connects to. Once connected, the chat you already think in has live tools: status, code search, completions, drafting and queueing prompts, context files. At the end of onboarding Apollo hands you a connection doc; drag it into your chat and it walks itself through connecting. The URL is also in Settings → Account, under Your MCP URL. Someone who prefers to plan with Apollo and run Agent Sessions never has to connect an outside chat.

**Projects.** Point Orbit at a directory. Each project gets a color, live status on its dev server and git state, and a `context/` folder of markdown that makes your chat project-aware and gets injected into agent runs. Orbit scaffolds ORBIT.md (plus CLAUDE.md, AGENTS.md, GEMINI.md) automatically.

**Prompt review.** Medium prompts get an automatic review before they run; low ones get a pre-check that escalates if anything looks risky. For high-complexity prompts, **Deep Review** (Settings → Reviews) runs Orbit's full review guide on the agent and billing source you choose (essentially fires up a headless subscription cli session that reviews your prompt), or use the recommended path: a dedicated Opus-level chat with the review guide pasted in as its instructions. Send high prompts there first, reconcile, then queue.

**Coordinator.** Multi-agent orchestration for jobs too big for one prompt: phases, subtasks, agents in parallel, merge gated behind your review.

**Benchmark Mode.** Run the same prompt across several models or agents, compare side by side, apply the winner. Anonymous scores feed an aggregate corpus; no prompts, code, or transcripts leave your machine.

**Security Mode.** Open **Security** in the top bar and audit a project. It leads with the single most important problem in plain English, with the proper security term alongside, then walks you through fixing it one finding at a time or as a sequenced fix plan; every fix is shown to you before it's applied. It tracks findings across projects over time and always shows what it couldn't check. It never gives a score and never tells you your code is secure. Scanning runs on your machine; the AI review steps use your own API key if you've configured one, otherwise your Sivants account.

**Memtrace.** Bundled code intelligence from Alex and the Memtrace team, so agents and your chat find code by meaning rather than grep luck. Included free for alpha testers. Its add-on, MemCortex, adds decision memory. Both are young and improving fast.

**Sivants Studio and Credits.** Built-in image, icon, and video generation. Every generation shows its credit cost first. Your invite grants 250 welcome credits; credits are only for media, everything else is covered. Balance and purchase options are in the Credits panel ($ icon, top bar).

**Sweep.** Design and code review: checks whether the built UI matches the mockup or spec it came from and flags where it diverges. Works today, still sharpening.

**Sandbox.** Run a risky prompt in an isolated branch copy. Works? Promote it. Doesn't? Discard with zero impact.

**Bridge.** Experimental: relay messages between your chat and a collaborator's, with human approval on everything outbound. Only one of you needs Orbit.

**The phone.** Open your tunnel URL on your phone with the Orbit PWA: browse projects, approve prompts, talk to Apollo (voice included), run a live terminal, check git. Find a bug in your app on your phone and have Orbit fixing it before you put the phone down.

**WSL helper (Windows, Preview).** If you already use WSL2, Orbit can run an Ubuntu helper inside it as a second machine on your account. Settings → Sivants account has a guided install: one checksummed script, one sudo prompt, then **Connect helper**. Once connected it appears on your machine roster and Agent Sessions can run on it (Claude Code and Codex so far), so Linux-only tooling and Linux paths are available without leaving Orbit. It runs as your own user inside the distro. If something goes wrong there, the helper's log is at `/var/lib/orbit-node/.orbit/orbit.log` inside the distro, not in the system journal; attach that.

---

## Part 3 — What to test

Alpha testing isn't "find every bug." It's "use this for real things you actually want to do, and tell me what broke or confused you."

### The core loop (most important)

Add a real project and work the way you already work, either in Apollo or through your connected chat. Describe a task, let it draft a prompt, approve it, watch it run, see it ship or fail. Do this several times with real tasks. If this loop feels right, almost everything else is a feature. If it feels wrong or brittle, that's the most important thing you can tell me.

### Specific areas

**Onboarding.** Go through it fresh; don't skip it. Restart Orbit afterward and confirm it doesn't replay.

**The gate and the record.** Queue a prompt and confirm it waits for you. Approve one from the phone. Run two prompts at once and confirm neither touched the other's files. Let one fail: does Orbit say so clearly, can you retry, does the queue keep going?

**Agent Sessions.** Start one with Project Access and one with Full Access; the consent card should appear only for Full Access, and the session should state your vendor account for the whole run. Answer a permission ask, run a command from a reply, toggle the terminal, accept a handoff, end it and confirm the files stayed.

**Your connected chat's awareness.** Ask it what just shipped, what's queued, what the dev server is doing. Then ask it to act. Where is it confidently wrong?

**Multi-project switching.** Two or three real projects. Does context stay correct?

**Security Mode.** Audit a real project. Is the top finding actually the one that matters most? Is the plain-English explanation right, and does the proposed fix hold up?

**Benchmark, Sweep, Sandbox, Studio.** Try each once with something real. Spend your welcome credits.

**The phone.** Find a bug in your app on your phone and fix it without touching the desktop.

### What to send me

Anything. The **Feedback** button (flag icon, top bar) takes a screenshot and files a GitHub issue directly; that's the fastest path for a bug.

To talk: our Discord, **The Queue**: https://discord.gg/wVkYGjvG6k. Introduce yourself in `#alpha-testers`, drop bugs in `#bugs-and-errors`, ask anything in `#ask-anything`. There's also a private Facebook group, **Orbit Vibe-Coding**: https://www.facebook.com/groups/2898472633826194. Both links live in the bottom right of Orbit. Email works too: support@sivants.com.

What I'm most curious about is what you reach for unprompted. What feels natural? What do you expect to exist that doesn't?

---

## One more thing

This is a solo project built on the conviction that the overhead of AI-assisted development doesn't have to be this painful. If you find yourself reaching for Orbit during an actual coding session, not because I asked but because it made something easier, that's the signal I'm looking for.

Thank you for your time.

*— Chris, Sivants*
