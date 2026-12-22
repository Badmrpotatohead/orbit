# How Orbit works

A quick map of chat, approval, agents, and where to find the deeper docs.

Orbit is built around a simple loop: describe what you want, approve the work before it touches files, then let a coding agent make and commit the change. You can run that whole loop inside Orbit with Apollo, or drive it from a connected AI chat over MCP once setup is complete. Both are supported; neither is the required path.

You can reopen this guide later from the **Guide** button in the bottom bar.

## 1. Prompts are instructions for AI

You write what you want in plain English. Orbit sends it to an AI coding agent. The agent writes the code, modifies files, and commits the result. You do not need to know how to code. You describe the outcome, AI handles the mechanics.

**Why this matters:** Every change is tracked in a commit. Nothing is done twice. You always know exactly what shipped and when.

## 2. Pipeline is the approval gate

A prompt is not just a chat message. In Orbit, it becomes a reviewed work item in Pipeline. You can read it, change your mind, approve it, or cancel it before a coding agent touches your files.

**Why this matters:** AI can help move fast, but approval is how you stay in control.

## 3. Your coding agent writes the code

Orbit does the coordination, but a coding agent on your machine does the file edits. Most people should install and sign into an agent from Terminal, like Claude Code, Codex, or another supported CLI, then connect it in **Settings → Model Tiers & Agents**.

**Why this matters:** API keys are an advanced option. The normal path is a signed-in local agent that Orbit can run for you.

## 4. Apollo and Sivants Studio are built in

**Apollo** is Orbit's built-in guide for navigation, project questions, planning, and setup help. From Apollo's title bar you can also start an **Agent Session**, which runs a real coding agent in a project folder as another chat in the same window, so plan and build happen in one place. Sessions support Claude Code, Codex, AGY, Grok, and OpenCode, and are currently a labelled **Preview**. Apollo is included in Orbit; an Agent Session runs on your own subscription with that agent's vendor.

**Sivants Studio** is the full AI image, icon, and video generation tool. It includes Image Mode for one-off exploration and Icon Gen for cohesive sets of related project assets.

**Why this matters:** Every new account starts with free credits (250 for alpha testers, 50 for standard signups), so you can try Sivants Studio before committing real spend.

## 5. Your other AI can drive Orbit too

After the local loop makes sense, connect Claude, ChatGPT, or Cursor through MCP. That lets your preferred AI read Orbit context, plan at a higher level, and queue work into Pipeline.

This is a preference, not a promotion. Plan in the chat you already use if that suits you, or stay in Apollo and run an Agent Session there. Orbit is the approval and execution layer either way.

**Why this matters:** Orbit becomes the execution and approval layer for the chat you already use.

## 6. Projects remember things

Orbit keeps project context, completion logs, handoffs, and agent-facing docs together. A project can include an `ORBIT.md` file so agents know the local rules before they touch code.

**Why this matters:** The next session should not have to rediscover what the last session already learned.

## 7. There is a deeper map

Use **Basic** when you want the dashboard and Pipeline to stay focused. Flip to **Advanced** when you want the full controls, logs, and deeper agent details.

| What | Where |
| --- | --- |
| Dashboard overview | Mission Control, Basic mode |
| Approve prompts | Pipeline, Basic mode |
| Detailed controls | Advanced toggle at the bottom |
| Watch a build in real time | CLI tab in any project |
| Full history and commit hashes | Completions tab |
| Images, icons, and video | Sivants Studio, top nav |
| Deeper systems | Guide button, bottom bar |
| Full agent reference | Guide button, bottom bar |

**Why this matters:** You do not need Benchmark Mode, Security Mode, coordinators, Memtrace, Sweep, sandbox, and background intelligence today. They are in the Handbook when you are ready.

## The docs

- **Quick Start:** the short version for getting oriented fast.
- **Orbit Handbook:** deeper explanations of advanced Orbit systems.
- **Orbit Reference:** the full agent-facing reference for connected AI tools.

Use the **Guide** button in the bottom bar to reopen the 7-screen guide or jump to the docs later.
