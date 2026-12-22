# Orbit setup checklist

## 1. Connect your coding agent

The CLI tool that actually writes and commits code. Install and sign in from Terminal, then point Orbit at it.

- Install a supported agent — Claude Code, Codex, or Antigravity (launched with the AGY command) — and sign in from Terminal.
- Open Settings → Model Tiers & Agents and add its binary path.
- API keys work too — and local/API providers like DeepSeek route through Settings → Model Tiers & Agents with a key in the Vault.

_Where: Settings → Model Tiers & Agents_

## 2. Connect a planner over MCP

Let Claude, ChatGPT, or Cursor talk to Orbit so you can plan and queue prompts by chatting.

- Open Settings → Account and copy Your MCP URL.
- Add it to your AI (ChatGPT needs Developer Mode on).
- Ask it to "set up Orbit" — it can then read context and queue work.

_Where: Settings → Account_

## 3. Set up your review chat

A dedicated, Opus-level chat that critically reviews your high-complexity prompts before they run.

- Orbit ships a default prompt-review guide — open it from the Where chip below.
- Start a dedicated Opus-level chat and paste that guide in as its instructions.
- Send every high-complexity prompt there first for a real critical review.
- Reconcile the review back into your planning chat, then queue the fixed prompt.
- Separate from Orbit's built-in auto-review, which is the lighter path (per-tier, on medium by default, configurable in Settings → Reviews) — use that for medium prompts.

_Where: Prompt Review Guide_

## 4. Set up handoffs between chats

So a fresh chat can pick up exactly where the last one left off, effortlessly.

- Orbit ships a default handoff doc that's embedded at the top of every handoff.
- When you finish a session, ask your chat to write a handoff — it saves it via orbit_handoff.
- A new chat reads it with orbit_handoff (read) and resumes instantly with full context.

_Where: Handoff default doc_

## 5. Add your first project

Import an existing folder or create a new one, then run one real prompt end to end.

- Use the Import button in the left sidebar, or create a new project.
- Queue one prompt and approve it in Pipeline.
- Watch it build in the CLI tab and land in Completions.

_Where: Sidebar → Import project_

---

**Good to know:** You don't create ORBIT.md. Orbit scaffolds ORBIT.md (plus CLAUDE.md / AGENTS.md / GEMINI.md) into every project automatically — just keep them accurate from the project Docs tab.

**Also good to know:** Step 2 is optional. You can plan with Apollo and run an Agent Session inside Orbit instead of connecting an outside chat over MCP. Connect one only if you would rather plan in a chat you already use.
