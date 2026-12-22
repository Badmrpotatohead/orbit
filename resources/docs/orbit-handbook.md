# Orbit Handbook

This is the learning map for Orbit. You do not need to read it all before building. Use it when you want to understand what a screen or mode is doing, or when you are briefing Claude, ChatGPT, Cursor, or another agent.

For the full canonical reference, use the current Orbit Reference doc. The Handbook is the readable map; the reference is the complete spec.

## 1. The core loop

Orbit is built around an approval-first workflow:

1. Plan the change in chat.
2. Queue a prompt into Pipeline.
3. Review what will run.
4. Approve it.
5. The coding agent edits files on your machine.
6. Orbit records the result in the completion log.

Pipeline prompts are auditable work units, not disposable chat messages. They should describe one clear piece of work, the project it applies to, and the expected outcome.

## 2. Review and approval

Orbit treats review as part of the product, not an afterthought.

Reviews should lead with findings, ordered by severity. Summaries come after the issues. If there are no issues, say that clearly and call out any remaining risk or test gap.

Approval exists so humans stay in control. A prompt can be drafted by an AI, but it should not run until you approve it.

Automatic review runs on medium prompts. For high-complexity prompts, Deep Review (Settings → Reviews) runs the full review guide on the agent and billing source you choose.

**Security Mode** is a separate top-nav workspace that audits a project for security problems. It leads with the single most important finding in plain English, walks you through fixing it one finding at a time or as a sequenced fix plan, shows every fix before it is applied, and always shows what it could not check. It never gives a score and never calls code secure.

## 3. Project context

Each project carries context for agents. That can include `ORBIT.md`, agent instructions, completion logs, handoffs, project docs, and generated summaries.

The goal is continuity. A new session should not have to rediscover the project from scratch. Agents should load the project context before making changes, then write useful completion notes when work ships.

The Orbit Reference doc is the big portable source of truth for agents. When a model needs the full map, point it there.

## 4. Coding agents

Orbit runs coding agents on your machine. Common examples are Claude Code, Codex, and other CLI-based coding tools.

Most users should install and sign into the agent in Terminal, then connect it in Settings → Model Tiers & Agents. API keys are an advanced fallback for users who know they want that path.

Coordinator Mode is for jobs too big for one prompt. It breaks the work into phases and subtasks, runs them across agents in separate worktrees, and gates the merge behind your review.

## 5. Agent Sessions

An Agent Session runs one of those coding agents inside Orbit rather than in a separate terminal. It opens from the terminal-prompt icon in Apollo's title bar and behaves like another chat in that panel, so planning with Apollo and running an agent happen in the same window.

Starting one asks for the project folder, the agent, and a view. **Conversation** is the readable layout; **Terminal** is the raw stream. Supported agents are Claude Code, Codex, AGY, Grok, and OpenCode, each offered according to what is installed and signed in on that machine.

Orbit is deliberate about whose money is involved, because the two surfaces look alike. Apollo is included in Orbit and runs on the Sivants account. An Agent Session runs your own agent CLI under your own vendor subscription or API key, counts against your plan limits, and says so persistently rather than once at launch.

Agent Sessions are currently a **Preview** and are labelled as one where you start them.

## 6. MCP and external chat

MCP lets Claude, ChatGPT, Cursor, and other tools talk to Orbit. It is best treated as an optional step after the user understands the local loop, not a requirement: a user who is happy planning with Apollo and running Agent Sessions never has to connect one.

Once connected, the external AI can plan at a higher level, read Orbit context, and queue work into Pipeline. Orbit remains the execution, approval, and project-memory layer.

## 7. Sivants Studio and credits

Sivants Studio creates images, icons, video, and project assets. Every new account starts with free credits (250 for alpha testers, 50 for standard signups) so you can try the creative loop immediately.

Image Mode is for one-off exploration. Icon Gen is for cohesive sets of related assets, like game pieces or a matched icon family. Pick Winners is where the user chooses which generated assets continue back into Orbit.

## 8. Sandbox

Sandboxing is for trying work in a safer place before touching the main project. It is useful for risky changes, experiments, generated code that needs inspection, or anything that benefits from a disposable workspace.

Sandbox is not a substitute for review. It lowers blast radius, but the user still approves what moves forward.

## 9. Benchmark Mode

Benchmark Mode is for comparing agents, prompts, or workflows against the same task. It helps answer questions like: which agent handles this project best, which prompt style is more reliable, or which setup produces cleaner diffs.

It is an evaluation tool, not the normal path for everyday work.

## 10. Memtrace and background intelligence

Memtrace is Orbit's long-memory layer. It helps Orbit search, summarize, and retrieve useful context across projects and sessions.

Background intelligence is the quiet work Orbit does when you are not actively prompting: noticing stale context, warming summaries, detecting useful patterns, and preparing better context for future runs.

The intent is not to replace judgment. It is to keep the project from forgetting itself.

## 11. Sweep

Sweep is design and code review. It checks whether a built UI actually matches the mockup or spec it came from, flags where it diverges, and can run a bounded auto-fix loop.

Use Sweep after UI work lands, before you call a screen done.

## 12. Operating modes

Basic mode keeps the surface small. Advanced mode exposes more of the machinery.

Local mode keeps work on this machine. Cloud, tunnel, mobile, and multi-node flows let other devices and external AIs reach Orbit safely.

The important thing: you can start simple. Orbit's deeper systems are there when the project or user is ready for them.

## 13. What to read next

- **How Orbit Works:** the short first-run guide.
- **Orbit Handbook:** this learning map.
- **Orbit Reference:** the full canonical doc for users and agents.
- **Project `ORBIT.md`:** the local rules and expectations for a specific project.
- **Completion log:** what shipped, when, and why.
- **Handoff:** what the next session needs to know.
