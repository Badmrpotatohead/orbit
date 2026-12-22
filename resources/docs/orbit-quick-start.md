# Orbit Quick Start

Orbit has a lot inside it, but the first mental model is simple:

1. You talk through what you want.
2. Orbit turns that into work in Pipeline.
3. You approve it.
4. A coding agent on your machine changes the files.
5. Orbit records what happened so the next session has context.

You do not need the whole machine on day one. Learn the loop first, then open the Handbook when you want the deeper map.

## The core loop

**Chat is for planning.** Apollo plans with you inside Orbit. You can also connect Claude, ChatGPT, or Cursor through MCP and plan there instead. Either way the work lands in Pipeline.

**Pipeline is the approval gate.** Prompts wait there before they run. That is the point: nothing important should happen just because an AI said so.

**The coding agent does the work.** Orbit runs a tool on your computer, like Claude Code, Codex, or another supported CLI. Most people should install and sign into that agent from Terminal, then check Settings → Model Tiers & Agents in Orbit. API keys are an advanced path, not the normal first setup.

**Projects are folders.** Import an existing project or create a new folder. Orbit keeps the project history, context, handoffs, and completion logs together.

## You can stay in Orbit

Apollo plans and explains. When something needs writing, an **Agent Session** runs a real coding agent inside the same Apollo window, as another chat in that panel. Open it from the terminal-prompt icon in Apollo's title bar, top right, then choose **New chat**.

You pick the project folder, the agent, and whether to watch it as a readable **Conversation** or a raw **Terminal**. Claude Code, Codex, AGY, Grok, and OpenCode are supported; you get the ones you have installed and signed into.

Two things worth knowing. Apollo itself is included in Orbit and runs on the Sivants account. An Agent Session runs on **your own** subscription with that agent's vendor and counts against your plan limits, which is why Orbit states whose account is paying on every session. Agent Sessions are currently a **Preview**, labelled as one where you start them.

So you never have to leave Orbit if you don't want to. Connecting an outside AI over MCP stays available as a preference, not a requirement.

## Sivants Studio

Sivants Studio is where Orbit makes images, icons, and visual assets. Every new account starts with **free credits** (250 for alpha testers, 50 for standard signups). In onboarding, you spend a few of them so the first project feels real instead of theoretical.

## Your own AI through MCP

MCP is the last setup step. It lets Claude, ChatGPT, or Cursor talk to Orbit directly, queue prompts, read project context, and use Orbit as the execution and approval layer.

Use Apollo when you want to plan or need help navigating Orbit. Use a connected outside AI when you would rather plan in the chat you already live in.

## When you want the deeper version

Open **Orbit Handbook**. It explains review, Security Mode, Benchmark Mode, coordinators, sandboxing, Memtrace, Sweep, background intelligence, project context files, and the full Orbit Reference.
