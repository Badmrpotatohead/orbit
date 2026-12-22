// ============================================================
// Website-only additions to the public Glossary
// ============================================================
// public-glossary.json is regenerated from the in-app glossary on every
// deploy, so anything written only for the website lives here instead:
//
//   noindex    terms that stay reachable but are kept out of search and the
//              sitemap (easter eggs and internal-only vocabulary).
//   relations  "How it relates to Orbit" text for terms the source does not
//              cover yet. A source relation always wins over one written here.
//              A bare /docs/<page>/ path becomes a link titled after that page.
//   terms      a direct "What is <Term>?" answer and a short FAQ for the terms
//              people search for most. The FAQ is also emitted as FAQPage
//              JSON-LD, so every answer must be true as written on the page.
//
// Only state what the docs under src/content/docs say Orbit does. A general
// term with no real connection to Orbit gets no relation rather than a stretch.

export const noindex = {
  'poker-night': 'Easter egg: a hidden Mission Control backdrop.',
  'grandma-rubric': "Internal UX writing rubric, not something a user works with.",
  mythos: 'Restricted-access model that Orbit does not offer as a tier.',
  'effective-position': 'Internal waitlist growth metric.',
};

export const relations = {
  rebase:
    'A rebase rewrites commit history, so it is done deliberately from your own terminal; Orbit’s Git tab helps afterwards by warning about local commits missing from the remote. See /docs/reference/git-tab/ for details.',
  'cherry-pick':
    'Orbit lands a finished run through Git, and a cherry-pick is one way to move a single run’s commit onto another branch by hand. See /docs/reference/git-tab/ for details.',
  revert:
    'Because every Orbit run ends in a recorded commit, undoing a run that shipped the wrong change is an ordinary revert of that commit. See /docs/reference/pipeline-history/ for details.',
  reset:
    'If a reset or an interrupted session strands work, Orbit’s Git tab surfaces recovery refs and unreachable local commits so that work is not lost. See /docs/reference/git-tab/ for details.',
  refs:
    'Orbit links recovery refs on Pipeline cards when a run leaves work behind without a normal commit. See /docs/reference/git-tab/ for details.',
  tags:
    'Dispatch publishes one annotated release tag and every build target builds from that same tag. See /docs/reference/multi-node/ for details.',
  haiku:
    'Orbit’s Model Tiers can route a tier to Haiku, a common choice for Low-complexity prompts. See /docs/concepts/complexity-tiers/ for details.',
  sonnet:
    'Orbit’s Model Tiers can route a tier to Sonnet, a common choice for Medium and High prompts. See /docs/concepts/complexity-tiers/ for details.',
  fable:
    'Orbit’s Model Tiers can route a tier to Fable; the Ludicrous tier exists for frontier models like it and asks for a one-time confirmation first. See /docs/concepts/complexity-tiers/ for details.',
  'deepseek-v4':
    'Orbit can route a complexity tier to a DeepSeek endpoint through its API executor. See /docs/concepts/complexity-tiers/ for details.',
  'deepseek-r1':
    'Orbit can route a complexity tier to a DeepSeek endpoint through its API executor. See /docs/concepts/complexity-tiers/ for details.',
  mistral:
    'Mistral’s open-weight models can run locally under Ollama or LM Studio, and Orbit can route a complexity tier to either. See /docs/concepts/complexity-tiers/ for details.',
  embedding:
    'Memtrace, the code intelligence built into Orbit, offers semantic code search: it finds code by meaning rather than by exact text. See /docs/concepts/memtrace/ for details.',
  rag:
    'Apollo works on the same principle: Orbit injects live project state into its context, so you never paste status into the chat yourself. See /docs/concepts/apollo/ for details.',
  'tool-loop-exhaustion':
    'Orbit’s Agent Sessions show each turn of a running agent live, so a loop that keeps repeating the same failing tool call is visible while it happens. See /docs/reference/agent-sessions/ for details.',
  windsurf:
    'Orbit does not replace an editor-based agent like Windsurf; it handles the queue, approvals and records around agent work, and any MCP-capable client can read Orbit’s project state. See /docs/concepts/connections-mcp/ for details.',
  cline:
    'Cline is an MCP client, and Orbit exposes your projects as an MCP server, so Cline can read live project state and queue work. See /docs/concepts/connections-mcp/ for details.',
  continue:
    'Orbit sits beside an in-editor assistant like Continue rather than replacing it: your editor still edits code, and Orbit handles the queue and everything around it. See /docs/start/what-is-orbit/ for details.',
  'cody-sourcegraph':
    'Orbit’s own code search comes from Memtrace, which indexes each project for semantic search and the Code Graph. See /docs/concepts/memtrace/ for details.',
  tabnine:
    'Orbit sits beside an in-editor assistant like Tabnine rather than replacing it: your editor still edits code, and Orbit handles the queue and everything around it. See /docs/start/what-is-orbit/ for details.',
  codeium:
    'Orbit sits beside an in-editor assistant like Codeium rather than replacing it: your editor still edits code, and Orbit handles the queue and everything around it. See /docs/start/what-is-orbit/ for details.',
  replit:
    'Replit runs projects in a hosted workspace; Orbit works on repositories on your own machines, so a Replit project you clone locally can be registered as an Orbit project. See /docs/start/first-run/ for details.',
  bolt:
    'Bolt builds apps in the browser; once its code is in a Git repository on your machine, Orbit can register it and continue the work with coding agents. See /docs/start/first-run/ for details.',
  lovable:
    'Lovable builds apps in the browser; once its code is in a Git repository on your machine, Orbit can register it and continue the work with coding agents. See /docs/start/first-run/ for details.',
  v0: 'v0 generates React components; once they are in your repository, Orbit’s coding agents can extend them and Sweep can check the built screen against its mockup. See /docs/reference/sweep/ for details.',
  base44:
    'Base44 hosts the apps it builds; Orbit works on repositories on your own machines, so it only enters the picture once the code lives in a local Git repository. See /docs/start/what-is-orbit/ for details.',
  devin:
    'Orbit runs coding agents on your own machines rather than in a hosted cloud workspace, and every run passes an approval gate. See /docs/reference/agent-sessions/ for details.',
  openhands:
    'Orbit runs coding agents on your own machines and records every run in the project’s completion log. See /docs/reference/agent-sessions/ for details.',
  'critic-agent':
    'Orbit’s Convergence Gate is a bounded critic loop: Sweep reviews the result, the agent fixes what it found, and the loop stops when the reviewer clears or a limit is hit. See /docs/concepts/convergence-gate/ for details.',
  'llama-cpp':
    'llama.cpp’s server speaks the OpenAI-compatible API, so Orbit can route a complexity tier to it as a custom base URL. See /docs/concepts/complexity-tiers/ for details.',
  vllm:
    'vLLM serves an OpenAI-compatible API, so Orbit can route a complexity tier to it as a custom base URL. See /docs/concepts/complexity-tiers/ for details.',
  quantization:
    'Quantized models are what make local tiers practical: Orbit can route a tier to Ollama or LM Studio running one on your own hardware. See /docs/concepts/complexity-tiers/ for details.',
  gguf: 'Ollama and LM Studio both run GGUF model files, and Orbit can route a complexity tier to either. See /docs/concepts/complexity-tiers/ for details.',
  'memory-bandwidth-in-inference-context':
    'Memory bandwidth decides how fast a local model answers when you route an Orbit tier to Ollama or LM Studio. See /docs/concepts/complexity-tiers/ for details.',
  qwen: 'Qwen’s open-weight models can run under Ollama or LM Studio, and Orbit can route a complexity tier to either. See /docs/concepts/complexity-tiers/ for details.',
  'llama-model':
    'Llama models can run under Ollama or LM Studio, and Orbit can route a complexity tier to either. See /docs/concepts/complexity-tiers/ for details.',
  mixtral:
    'Mixtral can run under Ollama or LM Studio, and Orbit can route a complexity tier to either. See /docs/concepts/complexity-tiers/ for details.',
  phi: 'Phi’s small models run comfortably under Ollama or LM Studio, and Orbit can route a complexity tier to either. See /docs/concepts/complexity-tiers/ for details.',
  gemma:
    'Gemma can run under Ollama or LM Studio, and Orbit can route a complexity tier to either. See /docs/concepts/complexity-tiers/ for details.',
  netlify:
    'Orbit’s built-in deploy health covers Vercel and Railway; a Netlify-hosted project still runs through the queue, but its deploys are not tracked in Orbit. See /docs/how-to/deploy-health/ for details.',
  'cloudflare-pages':
    'Orbit’s built-in deploy health covers Vercel and Railway; a Cloudflare Pages project still runs through the queue, but its deploys are not tracked in Orbit. See /docs/how-to/deploy-health/ for details.',
  render:
    'Orbit’s built-in deploy health covers Vercel and Railway; a Render-hosted project still runs through the queue, but its deploys are not tracked in Orbit. See /docs/how-to/deploy-health/ for details.',
  'fly-io':
    'Orbit’s built-in deploy health covers Vercel and Railway; a Fly.io app still runs through the queue, but its deploys are not tracked in Orbit. See /docs/how-to/deploy-health/ for details.',
  capacitor:
    'Orbit’s standalone phone app and the Orbit Capture SDK are both built on Capacitor. See /docs/reference/captures/ for details.',
  'docker-compose':
    'A project’s Servers tab can save and run a command such as `docker compose up` as its dev server. See /docs/reference/project-window/ for details.',
  dockerfile:
    'A project’s Servers tab can run a Docker-based dev-server command, and agents in Orbit edit a Dockerfile like any other source file. See /docs/reference/project-window/ for details.',
  orbstack:
    'On a Mac running Orbit, OrbStack can provide the Docker engine behind a project’s saved dev-server command. See /docs/reference/project-window/ for details.',
  'diffusion-model':
    'Sivants Studio, Orbit’s built-in image and video workspace, generates images with diffusion-based models through fal.ai and Recraft. See /docs/reference/image-studio/ for details.',
  'stable-diffusion':
    'Orbit’s own image generation lives in Sivants Studio, which uses fal.ai and Recraft. See /docs/reference/image-studio/ for details.',
  midjourney:
    'Orbit’s own image generation lives in Sivants Studio, which uses fal.ai and Recraft and can save results straight into a project. See /docs/how-to/image-studio/ for details.',
  'dall-e':
    'Orbit’s own image generation lives in Sivants Studio, which uses fal.ai and Recraft and can save results straight into a project. See /docs/how-to/image-studio/ for details.',
  imagen:
    'Orbit’s own image generation lives in Sivants Studio, which uses fal.ai and Recraft and can save results straight into a project. See /docs/how-to/image-studio/ for details.',
  sora: 'Sivants Studio’s Video tab generates video with Kling, Veo and Wan rather than Sora. See /docs/reference/image-studio/ for details.',
  runway:
    'Sivants Studio’s Video tab generates video with Kling, Veo and Wan. See /docs/reference/image-studio/ for details.',
  pika: 'Sivants Studio’s Video tab generates video with Kling, Veo and Wan. See /docs/reference/image-studio/ for details.',
  seedance:
    'Sivants Studio’s Video tab generates video with Kling, Veo and Wan. See /docs/reference/image-studio/ for details.',
  figma:
    'Sweep, Orbit’s visual reviewer, checks a built screen against its mockup, which is often a Figma design. See /docs/reference/sweep/ for details.',
  penpot:
    'Sweep, Orbit’s visual reviewer, checks a built screen against its mockup, wherever that mockup was designed. See /docs/reference/sweep/ for details.',
  wireframe:
    'Sweep checks a built screen against its mockup, and the Convergence Gate loops fixes until the reviewer clears. See /docs/reference/sweep/ for details.',
  'design-handoff':
    'Sweep, Orbit’s visual reviewer, checks a built screen against its mockup and feeds the Convergence Gate, which keeps the implementation honest to the handoff. See /docs/reference/sweep/ for details.',
  component:
    'Orbit’s per-project context files carry conventions such as which components to reuse, and every agent run receives them. See /docs/concepts/context-handoffs/ for details.',
  'design-system':
    'A design system’s rules can live in Orbit’s per-project context and conventions, so every agent run sees them instead of you repeating them. See /docs/concepts/context-handoffs/ for details.',
  'design-token':
    'Token conventions can live in Orbit’s per-project context, so every agent run receives them. See /docs/concepts/context-handoffs/ for details.',
  'style-guide':
    'A style guide can live in Orbit’s per-project context and conventions, so every agent run receives it. See /docs/concepts/context-handoffs/ for details.',
  linear:
    'Orbit has no Linear integration; agent work is tracked as numbered prompts in its queue, and GitHub Issues appear in the project’s Git/Deploy tab. See /docs/concepts/prompt-queue/ for details.',
  jira: 'Orbit has no Jira integration; agent work is tracked as numbered prompts in its queue, and GitHub Issues appear in the project’s Git/Deploy tab. See /docs/concepts/prompt-queue/ for details.',
  bun: 'A project’s Servers tab can start a Bun dev server like any other saved command. See /docs/how-to/dev-servers/ for details.',
  deno: 'A project’s Servers tab can start a Deno dev server like any other saved command. See /docs/how-to/dev-servers/ for details.',
  remix:
    'A Remix app’s dev server can be started and watched from the project’s Servers tab. See /docs/how-to/dev-servers/ for details.',
  nuxt: 'A Nuxt app’s dev server can be started and watched from the project’s Servers tab. See /docs/how-to/dev-servers/ for details.',
  sveltekit:
    'A SvelteKit app’s dev server can be started and watched from the project’s Servers tab. See /docs/how-to/dev-servers/ for details.',
  'react-native':
    'A React Native app is a project like any other in Orbit; its Mobile Builds tab tracks TestFlight and Play Console status, and iOS builds need a Mac on your account. See /docs/reference/project-window/ for details.',
  expo: 'An Expo app is a project like any other in Orbit; its Mobile Builds tab tracks TestFlight and Play Console status, and iOS builds need a Mac on your account. See /docs/reference/project-window/ for details.',
  'tailwind-css':
    'Agents running from Orbit edit Tailwind classes like any other source, and Sweep can check the rendered result against a mockup. See /docs/reference/sweep/ for details.',
  'shadcn-ui':
    'Because shadcn/ui components are copied into your repository, Orbit’s agents can edit them like any other source, and Sweep can check the rendered screen against a mockup. See /docs/reference/sweep/ for details.',
  'mit-license':
    'Orbit itself is not MIT-licensed: it is distributed under the Business Source License 1.1, which converts to Apache 2.0 after four years. See /docs/start/what-is-orbit/ for details.',
  gpl: 'Orbit is licensed under the GNU Affero General Public License version 3 only (AGPL-3.0-only). See /docs/start/what-is-orbit/ for details.',
  greenfield:
    'Orbit treats a brand-new repository like any other: register the folder as a project and queue prompts against it. See /docs/start/first-run/ for details.',
  brownfield:
    'Orbit is built for existing codebases: register the folder, and Memtrace indexes it so agents can find their way around. See /docs/concepts/memtrace/ for details.',
  prompt:
    'In Orbit, a prompt is a numbered unit of work for a coding agent that waits in the project’s queue until you approve it. See /docs/concepts/prompt-queue/ for details.',
  spec: 'In Coordinator Mode, a written plan is decomposed into subtasks and reviewed at Gate 1 before any agent starts. See /docs/concepts/coordinator/ for details.',
  'definition-of-done':
    'After every run, Orbit’s validation pass checks the commit diff and labels the outcome, so “done” rests on the commit rather than the agent’s word. See /docs/concepts/approval-review/ for details.',
  oauth:
    'Orbit can drive Claude Code through your Claude Max or Pro subscription using OAuth, and external MCP servers can connect with OAuth credentials. See /docs/start/connect-agent/ for details.',
  dogfooding:
    'Orbit is developed with Orbit: changes to the product itself go through the same prompt queue, approval gate and completion log. See /docs/concepts/prompt-queue/ for details.',
  'technical-debt':
    'Before an agent pays down debt, Memtrace in Orbit can show what a change would touch, so the refactor is planned instead of guessed. See /docs/concepts/memtrace/ for details.',
  'happy-path':
    'Orbit checks more than the happy path: the validation pass flags a run that claims success without a real change. See /docs/troubleshooting/ghost-ships/ for details.',
  'sad-path-unhappy-path':
    'Orbit’s validation pass catches one sad path of agent work, a run that reports success without a real change, and labels it a ghost ship. See /docs/troubleshooting/ghost-ships/ for details.',
  'feature-flags':
    'Orbit’s Intelligence Toggles are a per-category switch of this kind: they turn specific background AI calls off entirely. See /docs/concepts/intelligence-toggles/ for details.',
  'canary-release':
    'Orbit’s Sandbox gives agent work a similar safety step before it reaches your default branch: run it in an isolated worktree, then promote or discard it. See /docs/concepts/sandbox/ for details.',
  postmortem:
    'In Coordinator Mode, Gate 2 is a claim-by-claim review of what each subtask actually delivered. See /docs/concepts/coordinator/ for details.',
  'on-call':
    'Orbit’s phone app lets you watch the queue and approve or cancel a prompt away from your desk. See /docs/start/mobile/ for details.',
  toil: 'Orbit takes repetitive steps out of agent work, such as re-explaining project state, by carrying each project’s context between sessions. See /docs/concepts/context-handoffs/ for details.',
  'trunk-based-development':
    'Sandbox sessions promote into your default branch through a throwaway worktree, which keeps agent work short-lived and close to the trunk. See /docs/concepts/sandbox/ for details.',
  'rubber-duck-debugging':
    'Apollo, Orbit’s co-pilot, is a talking duck that also knows your project’s live state. See /docs/concepts/apollo/ for details.',
};

/**
 * A direct answer for the "What is <Term>?" heading, plus 2-3 FAQ entries.
 * Answers are plain text; a bare /docs/<page>/ path becomes a link.
 */
export const terms = {
  vercel: {
    answer:
      'Vercel is a cloud platform that builds and hosts web frontends, deploying every Git push to a global edge network with serverless functions included. It is made by the team behind Next.js.',
    faq: [
      {
        q: 'Can Orbit show my Vercel deploys?',
        a: 'Yes. A project linked to Vercel gets a live deploy-health dot (live, failed, building or unknown) that opens a panel with logs and failure snippets. See /docs/how-to/deploy-health/ for the steps.',
      },
      {
        q: 'Does Orbit fix a failed Vercel deploy on its own?',
        a: 'No. The Deploy Health panel offers an Apollo draft-fix action, but it never queues a fix automatically. You review the drafted prompt and approve it like any other.',
      },
      {
        q: 'Can AI clients read Vercel status through Orbit?',
        a: 'Yes. Orbit’s MCP server includes orbit_vercel_status and orbit_vercel_logs, so a connected AI client can check a deploy without leaving the chat. See /docs/reference/mcp-tools/.',
      },
    ],
  },
  base44: {
    answer:
      'Base44 is a vibe-coding platform that builds and hosts full-stack web apps from plain-English instructions, with AI agents embedded in the apps it generates. You describe what you want instead of writing code.',
    faq: [
      {
        q: 'What is Base44 good for?',
        a: 'Quick internal tools and prototypes where workflow automation matters more than control over the code. It handles the UI, database and hosting for you.',
      },
      {
        q: 'How is Base44 different from a coding agent like Claude Code?',
        a: 'Base44 generates and hosts the whole app on its platform. A coding agent such as Claude Code edits a repository on your own machine, so you keep the code, the Git history and the choice of hosting.',
      },
      {
        q: 'Can I use Base44 with Orbit?',
        a: 'Not directly. Orbit works on Git repositories on your own machines, so it only becomes useful once an app’s code lives in a local repository you can register as a project.',
      },
    ],
  },
  'sad-path-unhappy-path': {
    answer:
      'The sad path (or unhappy path) is everything that happens when a flow goes wrong: errors, invalid input, missing data, timeouts and other exceptions. It is the opposite of the happy path, where everything works.',
    faq: [
      {
        q: 'Why test the sad path?',
        a: 'Most real bugs live there. Testing it shows whether the product recovers gracefully, explains what went wrong, and keeps the user’s work instead of losing it.',
      },
      {
        q: 'What is a sad path in AI-agent work?',
        a: 'A common one is an agent that reports success without making the change. Orbit’s validation pass checks the commit diff after every run and labels that outcome a ghost ship. See /docs/troubleshooting/ghost-ships/.',
      },
      {
        q: 'Is “unhappy path” the same as an edge case?',
        a: 'They overlap. An edge case is any unusual input or state; the unhappy path is specifically the route a flow takes when something fails.',
      },
    ],
  },
  expo: {
    answer:
      'Expo is an open-source platform built around React Native that takes care of native iOS and Android configuration, so you can build, preview and ship a mobile app from one JavaScript codebase.',
    faq: [
      {
        q: 'Do I need Xcode or Android Studio to use Expo?',
        a: 'Not to get started. Expo lets you preview the app on a real phone by scanning a QR code. Native toolchains come back into play when you build store binaries yourself.',
      },
      {
        q: 'Is Expo the same as React Native?',
        a: 'No. React Native is the framework; Expo is a toolkit and set of native APIs on top of it, and it is the usual starting point for a new React Native app.',
      },
      {
        q: 'Can Orbit build an Expo app for iOS?',
        a: 'iOS builds in Orbit’s Mobile Builds tab need a Mac on your account that passes Orbit’s build-capability check, and Android builds run locally. The same tab shows TestFlight and Play Console status. See /docs/reference/project-window/.',
      },
    ],
  },
  lovable: {
    answer:
      'Lovable is a browser-based app builder that turns a natural-language description into a working full-stack web app, including the database and authentication. It is aimed at founders validating an idea quickly.',
    faq: [
      {
        q: 'Do you need to code to use Lovable?',
        a: 'No. You describe the app in plain language and Lovable generates both the interface and the backend logic.',
      },
      {
        q: 'How is Lovable different from Claude Code or Codex?',
        a: 'Lovable builds and runs the app in its own browser environment. Claude Code and Codex are coding agents that edit a repository on your machine, under your Git history.',
      },
      {
        q: 'Can I keep building a Lovable app with Orbit?',
        a: 'Yes, once its code is in a Git repository on your machine. Register the folder as an Orbit project and queue prompts for your coding agent. See /docs/start/first-run/.',
      },
    ],
  },
  orbstack: {
    answer:
      'OrbStack is a fast, lightweight Mac app for running Docker containers and Linux machines, used as a replacement for Docker Desktop. It is built for Apple Silicon and uses far less memory and battery.',
    faq: [
      {
        q: 'Is OrbStack a drop-in replacement for Docker Desktop?',
        a: 'For most local development, yes: it runs the same Docker containers and Compose files with the familiar docker commands.',
      },
      {
        q: 'Does OrbStack run on Windows or Linux?',
        a: 'No, OrbStack is macOS-only. On Windows, Docker Desktop or a Linux distribution under WSL fills the same role.',
      },
      {
        q: 'Does Orbit work with OrbStack?',
        a: 'Orbit runs whatever dev-server command you save for a project, so on a Mac an OrbStack-backed docker compose up works like any other command. See /docs/how-to/dev-servers/.',
      },
    ],
  },
  'play-store-internal-testing': {
    answer:
      'Play Store internal testing is the fastest release track in Google Play Console: it pushes an Android build to up to 100 invited testers within minutes, without the full review that other tracks go through.',
    faq: [
      {
        q: 'How many testers can the internal testing track have?',
        a: 'Up to 100. It is meant for your own team and trusted testers; closed and open testing tracks are for larger groups.',
      },
      {
        q: 'Does internal testing go through Google’s app review?',
        a: 'Not the lengthy formal review that production and the wider testing tracks get, which is why builds usually reach testers within minutes.',
      },
      {
        q: 'Can Orbit show the internal testing track?',
        a: 'Yes. The project’s Mobile Builds tab shows Play Console production and internal-track status, and orbit_playstore_status exposes the same state over MCP. See /docs/reference/project-window/.',
      },
    ],
  },
  'shadcn-ui': {
    answer:
      'shadcn/ui is a collection of accessible React components that a CLI copies straight into your project as source code, instead of installing them as a package. It is built on Radix UI and Tailwind CSS.',
    faq: [
      {
        q: 'Is shadcn/ui a component library?',
        a: 'Not in the usual sense. There is no package to update: you own the copied component code and can change anything about it.',
      },
      {
        q: 'Why do AI tools like v0 use shadcn/ui?',
        a: 'Because the output is plain React and Tailwind source that lives in your repository, which is easy for a model to generate and for you to edit afterwards.',
      },
      {
        q: 'Can coding agents edit shadcn/ui components?',
        a: 'Yes. The components are ordinary source files, so an agent running from Orbit edits them like any other code, and Sweep can compare the rendered screen with its mockup. See /docs/reference/sweep/.',
      },
    ],
  },
  'git-worktree': {
    answer:
      'A Git worktree is an extra working directory attached to the same repository, so you can have several branches checked out at once in separate folders without stashing or re-cloning.',
    faq: [
      {
        q: 'How do you create a Git worktree?',
        a: 'Run git worktree add <path> <branch>. The new folder shares the repository’s history, and git worktree remove deletes it when you are done.',
      },
      {
        q: 'What is the difference between a worktree and a clone?',
        a: 'A clone copies the whole repository again. A worktree shares one repository and its objects, so it is quicker to create and every commit is visible from both folders.',
      },
      {
        q: 'Why do coding agents use worktrees?',
        a: 'So parallel runs never share a working copy. Orbit runs sandbox sessions, Coordinator subtasks and Benchmark runs each in their own worktree. See /docs/concepts/sandbox/.',
      },
    ],
  },
  worktree: {
    answer:
      'In Orbit, a worktree is a separate Git working copy that Orbit creates automatically so a piece of work can run in isolation: one per sandbox session, Coordinator subtask or Benchmark configuration.',
    faq: [
      {
        q: 'Do I have to manage Orbit’s worktrees myself?',
        a: 'No. Orbit creates them when isolated work starts and removes them when the work is promoted, merged or discarded.',
      },
      {
        q: 'What happens to a worktree left behind?',
        a: 'Orbit watches for orphaned worktrees, branches and session rows and offers Clean Up or Ignore for each under Settings → Queue & Sessions → Sandbox. See /docs/troubleshooting/sandbox-issues/.',
      },
      {
        q: 'Is an Orbit worktree different from a Git worktree?',
        a: 'No, it is a standard Git worktree. The Orbit term just refers to the ones Orbit creates and manages for you.',
      },
    ],
  },
  'coding-agent': {
    answer:
      'A coding agent is the tool that actually runs a prompt and writes the code, such as Claude Code, Codex CLI or Gemini CLI. In Orbit you register at least one and map each complexity tier to an agent and model.',
    faq: [
      {
        q: 'Which coding agents does Orbit support?',
        a: 'Claude Code, Codex and Gemini CLI, plus native CLIs for CodeWhale, Grok and OpenCode, and local or custom OpenAI-compatible endpoints. See /docs/reference/agent-sessions/.',
      },
      {
        q: 'Do I need an API key to connect a coding agent?',
        a: 'No. Orbit can drive Claude Code through an existing Claude Max or Pro subscription, use Apollo as the default, or use your own key. See /docs/start/connect-agent/.',
      },
      {
        q: 'Can I see what the agent is doing while it runs?',
        a: 'Yes. Each run opens an Agent Session with its live turns, model, effort and context use.',
      },
    ],
  },
  'claude-code': {
    answer:
      'Claude Code is Anthropic’s agentic coding tool: it reads your codebase, edits files and runs commands to complete multi-step engineering tasks. It runs in the terminal, as a desktop and web app, and inside VS Code and JetBrains.',
    faq: [
      {
        q: 'Is Claude Code free?',
        a: 'It is included with paid Claude plans such as Pro and Max, or billed per token through an Anthropic API key.',
      },
      {
        q: 'Can Orbit run Claude Code on my Claude subscription?',
        a: 'Yes. Orbit can drive Claude Code through your Claude Max or Pro plan using OAuth, so the work counts against the plan you already pay for. See /docs/start/connect-agent/.',
      },
      {
        q: 'How does Orbit use Claude Code?',
        a: 'Orbit registers Claude Code as a coding harness, routes complexity tiers to it, launches it for each approved prompt and shows the live session. See /docs/reference/agent-sessions/.',
      },
    ],
  },
  'codex-cli': {
    answer:
      'Codex CLI is OpenAI’s terminal-based coding agent: it reads a local repository, edits files and runs commands using OpenAI’s GPT models. It is OpenAI’s counterpart to Claude Code.',
    faq: [
      {
        q: 'Do I need an OpenAI API key for Codex CLI?',
        a: 'You can sign in with a ChatGPT plan or use an API key. Orbit drives each agent through the login its CLI already has.',
      },
      {
        q: 'Can Orbit run Codex alongside Claude Code?',
        a: 'Yes. Both register as harnesses, and each complexity tier chooses its own agent, so one queue can send some prompts to Codex and others to Claude Code. See /docs/concepts/complexity-tiers/.',
      },
      {
        q: 'Can Orbit watch my Codex quota?',
        a: 'Yes. Orbit shows live provider quota for Claude, Antigravity and Codex, and can fall back to another model when one hits its limit. See /docs/how-to/quota-monitoring/.',
      },
    ],
  },
  'agentic-loop': {
    answer:
      'An agentic loop is the cycle an AI agent repeats until a goal is met: observe the situation, plan a step, call a tool, check the result, and decide what to do next. It is what separates an agent from a chatbot that answers once.',
    faq: [
      {
        q: 'When does an agentic loop stop?',
        a: 'When the goal is reached or a constraint is hit, such as a turn limit, a budget, a failing check or a question for the human.',
      },
      {
        q: 'What goes wrong in an agentic loop?',
        a: 'The common failures are repeating the same failing tool call, drifting from the original goal as the context window fills, and reporting success without doing the work.',
      },
      {
        q: 'Can I watch an agent’s loop in Orbit?',
        a: 'Yes. A running Agent Session shows the agent’s live turns, model, effort and context use, and its result is checked against the commit afterwards. See /docs/reference/agent-sessions/.',
      },
    ],
  },
  'approval-gate': {
    answer:
      'The approval gate is the step where a queued prompt waits for your explicit go-ahead before it runs. In Orbit, nothing an agent does reaches your codebase without passing it.',
    faq: [
      {
        q: 'Can I approve prompts in advance?',
        a: 'Yes. A prompt waiting on a dependency can be pre-approved, so it runs as soon as the prompt it depends on ships. See /docs/concepts/prompt-queue/.',
      },
      {
        q: 'What do the warning chips on a prompt card mean?',
        a: 'They are a pre-check that flags risk signals such as a very large prompt, install commands or a wide file footprint. They inform the decision; they never block approval.',
      },
      {
        q: 'Can I approve from my phone?',
        a: 'Yes. The Orbit phone app shows the live queue and lets you approve, cancel or retry a prompt. See /docs/start/mobile/.',
      },
    ],
  },
  'prompt-queue': {
    answer:
      'Orbit’s prompt queue is the per-project line of numbered prompts waiting for a coding agent. Prompts run one at a time per project, and nothing runs until you approve it.',
    faq: [
      {
        q: 'Where is the prompt queue stored?',
        a: 'In SQLite at ~/.orbit/queue.db, so it survives restarts and never re-runs work it already finished.',
      },
      {
        q: 'Why did my prompt get a different number than I typed?',
        a: 'A prompt claims its per-project number when it is inserted, not when you draft it, so prompts queued in parallel can take the number first.',
      },
      {
        q: 'Can one prompt wait for another?',
        a: 'Yes. Add depends_on: #N and the prompt waits until #N ships; pre-approve it and it starts by itself. See /docs/reference/queue-approval/.',
      },
    ],
  },
  sandbox: {
    answer:
      'Orbit’s Sandbox runs a prompt in an isolated Git worktree instead of on your main branch. When it finishes you review the cumulative diff and either promote the work into your default branch or discard it.',
    faq: [
      {
        q: 'How do I run a prompt in the Sandbox?',
        a: 'Choose Sandbox in the New Prompt modal’s “Run In: Live | Sandbox” selector, or point a queued prompt at a healthy session. See /docs/how-to/sandbox-run/.',
      },
      {
        q: 'What does promoting a sandbox do?',
        a: 'It merges the session’s work into your default branch through a throwaway temporary worktree. Discarding throws the whole session away with no cleanup needed.',
      },
      {
        q: 'What if a sandbox session freezes?',
        a: 'Use the titlebar button, the banner action or Ctrl+Shift+X; Orbit also exits automatically after three failed starts. See /docs/troubleshooting/sandbox-issues/.',
      },
    ],
  },
  'mcp-model-context-protocol': {
    answer:
      'MCP (Model Context Protocol) is an open standard, created by Anthropic, that lets AI models discover and call external tools and data sources through one common interface. An MCP server is written once and works with any compatible client.',
    faq: [
      {
        q: 'What is an MCP server?',
        a: 'A program that exposes tools, data or prompts to AI clients over MCP. Claude, Cursor, Codex and many other clients can connect to the same server.',
      },
      {
        q: 'Is Orbit an MCP server?',
        a: 'Yes. Orbit exposes dozens of tools, from reading project status to queueing a prompt or running git, so any MCP-capable AI client gains live awareness of your projects. See /docs/reference/mcp-tools/.',
      },
      {
        q: 'Can Orbit use other MCP servers?',
        a: 'Yes. Under Settings → Connections you can add external servers, and each tool must be classified and enabled before Apollo can call it. See /docs/how-to/connect-mcp/.',
      },
    ],
  },
  'context-window': {
    answer:
      'A context window is the maximum amount of text, measured in tokens, that an AI model can consider at once. Anything beyond it is cut off or forgotten, which is why long agent sessions lose track of early instructions.',
    faq: [
      {
        q: 'How big is a context window?',
        a: 'It depends on the model. Current frontier models handle hundreds of thousands to a few million tokens, which can be enough for a whole codebase.',
      },
      {
        q: 'What happens when the context window fills up?',
        a: 'The earliest material falls out of view or is summarized, so an agent can forget its original instructions mid-task.',
      },
      {
        q: 'How does Orbit handle a full context window?',
        a: 'Agent Sessions show context consumption live, and Orbit carries each project’s context between sessions so a fresh session starts informed. See /docs/concepts/context-handoffs/.',
      },
    ],
  },
  byok: {
    answer:
      'BYOK (bring your own key) means using your own provider API key instead of a vendor’s pooled access. In Orbit, a key stored in the Vault sends that provider’s usage straight to your account and bypasses Sivants Credits.',
    faq: [
      {
        q: 'Which providers support BYOK in Orbit?',
        a: 'Anthropic, OpenAI, Google, fal.ai, Recraft, ElevenLabs and others. Each provider you add a key for bypasses credits. See /docs/concepts/credits/.',
      },
      {
        q: 'Are my keys sent to Sivants?',
        a: 'No. Keys live in Orbit’s local encrypted Vault and are never sent to Sivants. See /docs/concepts/vault/.',
      },
      {
        q: 'Can I mix my own keys and credits?',
        a: 'Yes. Use your own key where you use a provider heavily, and credits for occasional tasks where a separate account is not worth setting up.',
      },
    ],
  },
  apollo: {
    answer:
      'Apollo is Orbit’s built-in co-pilot: a chat and planning surface that knows your projects’ live state and can run real Orbit operations, such as queueing a prompt, after you confirm.',
    faq: [
      {
        q: 'Can Apollo queue work for my coding agent?',
        a: 'Yes. Apollo drafts the prompt, and when you confirm it queues it for the project. See /docs/how-to/apollo-actions/.',
      },
      {
        q: 'Do I have to paste project status into Apollo?',
        a: 'No. Orbit injects live project context into Apollo, so it already knows what is queued, running and shipped.',
      },
      {
        q: 'Can I use Apollo from my phone?',
        a: 'Yes, including by voice, through the Orbit phone app. See /docs/start/mobile/.',
      },
    ],
  },
  pipeline: {
    answer:
      'The Pipeline is Orbit’s live feed of every prompt running or recently finished across all your projects. The queue shows what is waiting; the Pipeline shows what is moving and how it ended.',
    faq: [
      {
        q: 'What states can a prompt show in the Pipeline?',
        a: 'Staged, pending, running, completed and failed, among others. Tapping a running entry on the phone opens its live output. See /docs/reference/pipeline-history/.',
      },
      {
        q: 'What is the difference between the Pipeline and the queue?',
        a: 'The queue is the per-project line of prompts waiting for approval. The Pipeline is the cross-project view of work in flight and recently completed.',
      },
    ],
  },
  'completion-log': {
    answer:
      'The completion log is a project’s permanent record of every prompt that shipped: the prompt number, a description, the commit, the model and notes. It is append-only and outlives the agent session that produced the work.',
    faq: [
      {
        q: 'Where does the completion log live?',
        a: 'As COMPLETION_LOG.md at the project root, alongside Orbit’s own history views. See /docs/reference/pipeline-history/.',
      },
      {
        q: 'Who decides that a prompt shipped?',
        a: 'Orbit checks the commit and its diff rather than taking the agent’s own summary on trust. See /docs/troubleshooting/ghost-ships/.',
      },
    ],
  },
  'coordinator-mode': {
    answer:
      'Coordinator Mode is Orbit’s way of running a large build as parallel subtasks, each in its own Git worktree, with a reviewed plan going in (Gate 1) and a claim-by-claim review of the results coming out (Gate 2).',
    faq: [
      {
        q: 'When should I use Coordinator Mode?',
        a: 'For work too big for one prompt that splits into independent pieces, such as several features touching different parts of a codebase. See /docs/how-to/coordinator-build/.',
      },
      {
        q: 'Where do the subtasks land?',
        a: 'On an integration branch, after Gate 2 checks what each subtask actually delivered. See /docs/concepts/coordinator/.',
      },
    ],
  },
  vault: {
    answer:
      'The Vault is Orbit’s local, encrypted store for API keys and secrets. Keys are encrypted with AES-256-GCM, never sent to Sivants, and can be scoped globally or to one project.',
    faq: [
      {
        q: 'Can coding agents read my Vault?',
        a: 'Agents routed through Orbit’s API executor are blocked from vault tools, and secrets are supplied to connected services only where they are needed. See /docs/concepts/vault/.',
      },
      {
        q: 'How do I add a key to the Vault?',
        a: 'Add it from the Vault panel, choose its scope, and reveal or back it up later when needed. See /docs/how-to/vault-secrets/.',
      },
    ],
  },
  memtrace: {
    answer:
      'Memtrace is the code intelligence built into Orbit: it indexes each project for semantic code search and the Code Graph, so you and your agents can find code by meaning and see what a change would affect before making it.',
    faq: [
      {
        q: 'How does Memtrace keep its index current?',
        a: 'A Memtrace daemon starts automatically with Orbit, indexes every registered project path, and keeps the index live as the code changes. See /docs/concepts/memtrace/.',
      },
      {
        q: 'Where do I see Memtrace in Orbit?',
        a: 'In each project window’s Code Graph tab, and through search tools that agents and AI clients can call. See /docs/reference/memtrace/.',
      },
    ],
  },
  'multi-node': {
    answer:
      'Multi-node is Orbit’s system for linking every machine signed into the same account, so any of them can queue prompts that run on another and route tool calls to it. A Windows PC and a Mac can be driven from one interface.',
    faq: [
      {
        q: 'Why would I run Orbit on more than one machine?',
        a: 'To send each prompt to the machine suited for it. iOS builds, for example, need a Mac, while the rest of the work can stay on your PC. See /docs/concepts/multi-node/.',
      },
      {
        q: 'Do prompt numbers clash across machines?',
        a: 'No. Prompt numbering is shared across every machine on the account, and each run gets its own isolated worktree.',
      },
    ],
  },
  'complexity-tier': {
    answer:
      'A complexity tier is the label on an Orbit prompt (Low, Medium, High or Ludicrous) that decides which coding agent and model run it. You map each tier to an agent and model once, in settings.',
    faq: [
      {
        q: 'What is the difference between complexity: and model:?',
        a: 'complexity: routes through your tier settings; model: names a model directly. They are mutually exclusive, and if both are present complexity wins. See /docs/concepts/complexity-tiers/.',
      },
      {
        q: 'Can a tier use a local model?',
        a: 'Yes. Any tier can route to Ollama, LM Studio, DeepSeek, MiniMax or a custom OpenAI-compatible base URL.',
      },
    ],
  },
  cursor: {
    answer:
      'Cursor is an AI-first code editor built as a fork of VS Code, known for codebase-aware chat, inline edits and an agent mode that works across files.',
    faq: [
      {
        q: 'Is Cursor a replacement for VS Code?',
        a: 'It is a fork of VS Code, so extensions, settings and keybindings carry over, with AI features built into the editor itself.',
      },
      {
        q: 'Can Cursor connect to Orbit?',
        a: 'Yes. Cursor is an MCP client, and Orbit’s onboarding includes a setup guide for connecting Cursor to Orbit’s MCP server. See /docs/start/connect-agent/.',
      },
    ],
  },
  aider: {
    answer:
      'Aider is an open-source AI pair programmer that runs in your terminal, connects a choice of language models to your local repository and commits each change to Git as it goes.',
    faq: [
      {
        q: 'Which models does Aider support?',
        a: 'Many: Claude, GPT, Gemini, DeepSeek and local models among them, configured through API keys or local endpoints.',
      },
      {
        q: 'Does Aider work with Orbit?',
        a: 'Orbit is model-agnostic and works with any agent that reads files, Aider included. See /docs/start/what-is-orbit/.',
      },
    ],
  },
  'gemini-cli': {
    answer:
      'Gemini CLI is Google’s open-source terminal agent that brings Gemini models and MCP tool support to the command line, where it can read a repository, edit files and run commands.',
    faq: [
      {
        q: 'Is Gemini CLI open source?',
        a: 'Yes, Google publishes it as open source, and it can be extended with MCP servers.',
      },
      {
        q: 'Can Orbit route prompts to Gemini CLI?',
        a: 'Yes. Gemini CLI registers as a coding harness and any complexity tier can be routed to it. See /docs/reference/agent-sessions/.',
      },
    ],
  },
  ollama: {
    answer:
      'Ollama is a lightweight tool for downloading, running and managing large language models on your own computer, with a local API that other apps can call.',
    faq: [
      {
        q: 'Do I need a GPU to run Ollama?',
        a: 'No, but it helps. Small quantized models run on a CPU; larger ones need a GPU or Apple Silicon unified memory to be responsive.',
      },
      {
        q: 'Can Orbit use a model running in Ollama?',
        a: 'Yes. Any complexity tier can route to an Ollama endpoint, and the agent gets a curated, safe subset of Orbit’s tools. See /docs/concepts/complexity-tiers/.',
      },
    ],
  },
  'lm-studio': {
    answer:
      'LM Studio is a desktop app for finding, downloading and chatting with open-weight models locally, which can also serve them through an OpenAI-compatible local API.',
    faq: [
      {
        q: 'Is LM Studio the same as Ollama?',
        a: 'Both run local models. LM Studio is a graphical app with a model browser; Ollama is a lighter command-line tool. Either can serve a local API.',
      },
      {
        q: 'Can Orbit use LM Studio?',
        a: 'Yes. Any complexity tier can route to an LM Studio endpoint through Orbit’s API executor. See /docs/concepts/complexity-tiers/.',
      },
    ],
  },
  testflight: {
    answer:
      'TestFlight is Apple’s platform for distributing beta builds of iOS apps to internal team members and external testers before an App Store release.',
    faq: [
      {
        q: 'Do TestFlight builds need Apple review?',
        a: 'Builds for internal testers do not; the first build sent to external testers goes through a short Beta App Review.',
      },
      {
        q: 'Can Orbit ship a build to TestFlight?',
        a: 'From the Mobile Builds tab, a ready Mac on your account can build and ship a release toward App Store Connect, and the tab shows TestFlight build state. See /docs/reference/project-window/.',
      },
    ],
  },
  fastlane: {
    answer:
      'Fastlane is an open-source toolkit that automates building and releasing iOS and Android apps, including code signing, screenshots and uploads to App Store Connect and Google Play.',
    faq: [
      {
        q: 'Does Fastlane work on Windows?',
        a: 'Android lanes can, but iOS builds and signing need a Mac with Xcode.',
      },
      {
        q: 'How does Orbit use Fastlane?',
        a: 'For iOS, Orbit checks that a Mac on your account has Fastlane and App Store Connect configured before it offers Build or Ship. See /docs/reference/project-window/.',
      },
    ],
  },
  railway: {
    answer:
      'Railway is an infrastructure platform that provisions and deploys backend services, databases and full-stack apps from a repository, without hand-written infrastructure configuration.',
    faq: [
      {
        q: 'Can Orbit show Railway deploys?',
        a: 'Yes. A Railway project gets a deploy-health dot and a panel with logs and failure snippets. See /docs/how-to/deploy-health/.',
      },
      {
        q: 'Can AI clients read Railway logs through Orbit?',
        a: 'Yes, through orbit_railway_deployments and orbit_railway_logs on Orbit’s MCP server. See /docs/reference/mcp-tools/.',
      },
    ],
  },
  supabase: {
    answer:
      'Supabase is an open-source backend platform built on Postgres that adds authentication, instant APIs, storage and edge functions, often described as an open-source Firebase alternative.',
    faq: [
      {
        q: 'Is Supabase a real Postgres database?',
        a: 'Yes. Every project is a full Postgres database, so standard SQL, extensions and tools work against it.',
      },
      {
        q: 'Can Orbit query my Supabase database?',
        a: 'Yes. The project window’s Database tab can connect to Supabase for queries and schema inspection. See /docs/reference/project-window/.',
      },
    ],
  },
  docker: {
    answer:
      'Docker packages an application and everything it depends on into a container, a standard isolated unit that runs the same way on any machine.',
    faq: [
      {
        q: 'What is the difference between an image and a container?',
        a: 'An image is the packaged template, built from a Dockerfile; a container is a running instance of that image.',
      },
      {
        q: 'Can Orbit start a Docker-based dev server?',
        a: 'Yes. A project’s Servers tab can save and run a Docker-based command like any other dev server. See /docs/how-to/dev-servers/.',
      },
    ],
  },
  'github-actions': {
    answer:
      'GitHub Actions is GitHub’s built-in automation platform: workflows defined in YAML run on events such as a push or a pull request, and are the usual way to run CI/CD for a GitHub repository.',
    faq: [
      {
        q: 'Where are GitHub Actions workflows defined?',
        a: 'In YAML files under .github/workflows in the repository.',
      },
      {
        q: 'Can Orbit read GitHub Actions status?',
        a: 'Yes. Orbit’s GitHub MCP tools can read Actions status for a connected project. See /docs/reference/mcp-tools/.',
      },
    ],
  },
  'pull-request': {
    answer:
      'A pull request is a proposal to merge one branch’s changes into another, usually the main branch, with a place for reviewers to read the diff, comment and approve before it lands.',
    faq: [
      {
        q: 'Is a pull request the same as a merge request?',
        a: 'Yes. GitLab calls it a merge request; GitHub and Bitbucket call it a pull request.',
      },
      {
        q: 'Can I merge pull requests from Orbit?',
        a: 'The project Git tab lists open pull requests and offers a guarded merge that only happens on an explicit click. See /docs/reference/git-tab/.',
      },
    ],
  },
  rebase: {
    answer:
      'A rebase moves a series of commits onto a new base commit, rewriting them so the branch history reads as if the work started from that point. It produces a linear history instead of a merge commit.',
    faq: [
      {
        q: 'Should I rebase or merge?',
        a: 'Rebase a private branch to keep history tidy; merge shared branches, because rebasing rewrites commits other people may already have.',
      },
      {
        q: 'What if a rebase goes wrong?',
        a: 'git rebase --abort returns to where you started, and git reflog finds earlier commits. Orbit’s Git tab also warns about local commits that never reached the remote. See /docs/reference/git-tab/.',
      },
    ],
  },
  'cherry-pick': {
    answer:
      'A cherry-pick applies the changes from one specific commit onto your current branch as a new commit, without merging the rest of the branch it came from.',
    faq: [
      {
        q: 'When is cherry-picking useful?',
        a: 'To bring a single fix, such as a hotfix, onto a release branch without taking unrelated work along with it.',
      },
      {
        q: 'Does cherry-pick keep the same commit hash?',
        a: 'No. The change is recreated as a new commit with a new hash, which is why cherry-picked work can appear twice in history.',
      },
    ],
  },
  wsl: {
    answer:
      'WSL (Windows Subsystem for Linux) runs a real Linux distribution such as Ubuntu inside Windows, without dual-booting or managing a separate virtual machine.',
    faq: [
      {
        q: 'How do I install Ubuntu on WSL?',
        a: 'From an elevated Windows terminal, run wsl --install -d Ubuntu-24.04, then restart Windows.',
      },
      {
        q: 'Can Orbit run projects inside WSL?',
        a: 'Yes. Orbit can route a project’s files, commands, agents, servers and builds into Ubuntu under WSL while the dashboard stays on Windows; the project must already live inside Ubuntu. See /docs/concepts/linux-projects/.',
      },
    ],
  },
  'tool-use': {
    answer:
      'Tool use is an AI model’s ability to call external functions, APIs or programs, such as running a shell command or querying a database, to act beyond generating text.',
    faq: [
      {
        q: 'Is tool use the same as function calling?',
        a: 'Mostly. Function calling is the API mechanism; tool use is the broader idea of a model choosing and calling tools, which MCP standardizes.',
      },
      {
        q: 'Which tools can AI clients use in Orbit?',
        a: 'Orbit exposes dozens of MCP tools, from reading project status to queueing prompts and running git, and Apollo calls them after confirmation. See /docs/reference/mcp-tools/.',
      },
    ],
  },
  token: {
    answer:
      'A token is the unit of text a language model reads and writes, roughly a word or part of a word in English. Context limits, pricing and rate limits are all measured in tokens.',
    faq: [
      {
        q: 'How many tokens is a word?',
        a: 'On average about 1.3 tokens per English word, though code and other languages often use more.',
      },
      {
        q: 'Does Orbit show token usage?',
        a: 'Yes. Orbit reports usage and cost for agent runs and benchmarks, and shows live provider quota. See /docs/reference/quota-cost/.',
      },
    ],
  },
  'reasoning-model': {
    answer:
      'A reasoning model is an AI model that works through an internal chain of thought, planning and checking its steps, before giving a final answer. It trades speed and cost for accuracy on hard problems.',
    faq: [
      {
        q: 'When is a reasoning model worth the cost?',
        a: 'For multi-step logic, debugging and architecture work. Routine edits rarely need one.',
      },
      {
        q: 'Can I set reasoning effort per prompt in Orbit?',
        a: 'Yes. Each tier has an effort level, and you can override it for a single prompt. See /docs/how-to/effort-tuning/.',
      },
    ],
  },
  'api-key': {
    answer:
      'An API key is a secret value that identifies and authorizes a caller to an API. Anyone holding it can use the account it belongs to, so it must be stored and rotated like a password.',
    faq: [
      {
        q: 'Where should I keep API keys?',
        a: 'Out of your repository: in a secrets manager or environment variables. In Orbit, keys live in the local encrypted Vault. See /docs/how-to/vault-secrets/.',
      },
      {
        q: 'Do I need an API key to use Orbit?',
        a: 'No. A provider key is optional; Orbit can drive agents through the subscriptions they already sign in with. See /docs/start/connect-agent/.',
      },
    ],
  },
  'rate-limit': {
    answer:
      'A rate limit is a cap an API provider sets on how many requests or tokens you can use in a given time window. Going over it returns errors until the window resets.',
    faq: [
      {
        q: 'What should a client do when it hits a rate limit?',
        a: 'Back off and retry later, ideally honouring the provider’s Retry-After header, or switch to another model.',
      },
      {
        q: 'What does Orbit do when a model hits its limit?',
        a: 'Orbit watches live quota and can fall back to the fallback model set for that tier. See /docs/how-to/quota-monitoring/.',
      },
    ],
  },
  'happy-path': {
    answer:
      'The happy path is the ideal route through a feature, where every input is valid and every step succeeds. It is the first thing to build and the last thing to rely on.',
    faq: [
      {
        q: 'What is the opposite of the happy path?',
        a: 'The sad path, or unhappy path: everything that happens when a step fails.',
      },
      {
        q: 'Why is testing only the happy path risky?',
        a: 'Because users hit errors, slow networks and bad input every day, and the sad path is where most bugs live.',
      },
    ],
  },
  'technical-debt': {
    answer:
      'Technical debt is the future cost of shortcuts taken now: quick fixes and skipped cleanup that make later changes slower, harder or riskier, like borrowing time at interest.',
    faq: [
      {
        q: 'Is technical debt always bad?',
        a: 'No. Taking it on deliberately to ship sooner can be the right call, as long as it is tracked and paid down.',
      },
      {
        q: 'Can AI agents pay down technical debt?',
        a: 'They can do the refactor, but it helps to see what a change would touch first. Memtrace in Orbit shows that before anyone edits. See /docs/concepts/memtrace/.',
      },
    ],
  },
  v0: {
    answer:
      'v0 is Vercel’s generative UI tool: it turns text prompts and images into React components styled with Tailwind CSS, typically using shadcn/ui.',
    faq: [
      {
        q: 'Does v0 build a whole app?',
        a: 'It focuses on interface code, components and pages, which you then copy or install into your own project.',
      },
      {
        q: 'Can I keep working on v0 output with a coding agent?',
        a: 'Yes. Once the components are in your repository, an agent can extend them, and Sweep in Orbit can compare the rendered screen with its mockup. See /docs/reference/sweep/.',
      },
    ],
  },
  bolt: {
    answer:
      'Bolt is a browser-based AI app builder that runs a full Node.js environment in the browser through WebContainers, so a generated full-stack app runs instantly without a local setup.',
    faq: [
      {
        q: 'Does Bolt need anything installed?',
        a: 'No. Everything runs in the browser tab, which is what makes it quick to start.',
      },
      {
        q: 'Can I move a Bolt project to my own machine?',
        a: 'Yes, by exporting the code into a local Git repository, which you can then register as an Orbit project. See /docs/start/first-run/.',
      },
    ],
  },
  replit: {
    answer:
      'Replit is a browser-based development environment with built-in AI that can generate, run, debug and host code without any local setup.',
    faq: [
      {
        q: 'Is Replit good for beginners?',
        a: 'Yes. There is nothing to install, and its AI agent can build and deploy a small app from a description.',
      },
      {
        q: 'How is Replit different from Orbit?',
        a: 'Replit runs your project in its cloud workspace. Orbit runs coding agents on repositories on your own machines and records what each run shipped. See /docs/start/what-is-orbit/.',
      },
    ],
  },
  windsurf: {
    answer:
      'Windsurf is an AI-native code editor whose built-in agent can plan, write and test multi-file changes from inside the IDE.',
    faq: [
      {
        q: 'Is Windsurf based on VS Code?',
        a: 'Yes, it is built on VS Code, so most extensions and settings carry over.',
      },
      {
        q: 'Can Windsurf work with Orbit?',
        a: 'Windsurf supports MCP, and Orbit exposes your projects as an MCP server any MCP-capable client can read. See /docs/concepts/connections-mcp/.',
      },
    ],
  },
  cline: {
    answer:
      'Cline is an open-source AI coding agent that runs as a VS Code extension or CLI, carrying out multi-step tasks while asking for your approval before each file change or command.',
    faq: [
      {
        q: 'Which models does Cline use?',
        a: 'Whichever you configure: Claude, GPT, Gemini, local models and others, through your own API keys.',
      },
      {
        q: 'Can Cline connect to Orbit?',
        a: 'Yes. Cline is an MCP client, so it can connect to Orbit’s MCP server to read live project state and queue work. See /docs/reference/mcp-tools/.',
      },
    ],
  },
  devin: {
    answer:
      'Devin is an autonomous software engineering agent from Cognition that runs in its own cloud environment, planning and carrying out long coding tasks in the background.',
    faq: [
      {
        q: 'How is Devin different from Claude Code?',
        a: 'Devin works in a hosted cloud workspace. Claude Code runs in your own terminal or IDE against your local repository.',
      },
      {
        q: 'Does Orbit run agents in the cloud like Devin?',
        a: 'No. Orbit runs coding agents on your own machines, and every run passes an approval gate first. See /docs/concepts/approval-review/.',
      },
    ],
  },
  rag: {
    answer:
      'RAG (retrieval-augmented generation) improves an AI model’s answers by first searching an external source for relevant facts and inserting them into the prompt, so the model answers from current data rather than memory alone.',
    faq: [
      {
        q: 'Why use RAG instead of fine-tuning?',
        a: 'RAG keeps knowledge up to date without retraining: change the documents and the next answer changes too.',
      },
      {
        q: 'Does Orbit use retrieval?',
        a: 'Apollo works on the same idea: Orbit injects live project state into its context so you never paste it in, and Memtrace offers semantic code search. See /docs/concepts/apollo/.',
      },
    ],
  },
  'critic-agent': {
    answer:
      'A critic agent is a second AI agent that reviews each round of another agent’s work against a clear goal and sends it back with notes until the result passes.',
    faq: [
      {
        q: 'Why use a critic agent?',
        a: 'Agents are poor judges of their own output. A separate reviewer with a clear bar catches mistakes the worker misses.',
      },
      {
        q: 'Does Orbit have a critic loop?',
        a: 'Yes. The Convergence Gate runs Sweep’s review through fix cycles until the reviewer clears, the findings oscillate or a maximum iteration count is reached. See /docs/concepts/convergence-gate/.',
      },
    ],
  },
  spec: {
    answer:
      'A spec is a written plan for what to build, with the goal and the important details, clear enough that a fresh agent or developer can carry out the work without the conversation that produced it.',
    faq: [
      {
        q: 'What makes a good spec for a coding agent?',
        a: 'A clear goal, the constraints that matter, how to verify the result, and what would count as failure.',
      },
      {
        q: 'How do specs work in Orbit?',
        a: 'Apollo can help shape a prompt before you queue it, and Coordinator Mode decomposes a larger plan into subtasks reviewed at Gate 1. See /docs/concepts/coordinator/.',
      },
    ],
  },
  'definition-of-done': {
    answer:
      'A definition of done is the agreed check that says a task is finished, such as a passing test, a reviewer’s sign-off or a screenshot that matches the expected result.',
    faq: [
      {
        q: 'Why does an AI agent need a definition of done?',
        a: 'Without one, an agent decides for itself when to stop, and can report success without doing the work.',
      },
      {
        q: 'How does Orbit decide a prompt is done?',
        a: 'After each run, a validation pass inspects the commit diff and labels the outcome, for example Validated or Ghost Ship. See /docs/concepts/approval-review/.',
      },
    ],
  },
};

/**
 * Extra "In the Orbit docs" links for a term, so every concept page is reachable
 * from at least two glossary terms. Only paths of real docs pages render.
 */
export const seeAlso = {
  'orbit-chat': ['/docs/concepts/orbit-chat/', '/docs/concepts/apollo/'],
  'chat-model': ['/docs/concepts/orbit-chat/', '/docs/concepts/benchmark-mode/'],
  'pareto-frontier': ['/docs/how-to/benchmark-mode-run/'],
  'sivants-credits': ['/docs/concepts/spend-gate/', '/docs/concepts/tripwire-alert/'],
  'token-budget': ['/docs/concepts/spend-gate/', '/docs/concepts/tripwire-alert/'],
  'rate-limit': ['/docs/concepts/tripwire-alert/'],
  flash: ['/docs/concepts/intelligence-toggles/'],
  telemetry: ['/docs/concepts/intelligence-toggles/'],
  mockup: ['/docs/concepts/convergence-gate/', '/docs/reference/sweep/'],
  prototype: ['/docs/concepts/convergence-gate/'],
  linux: ['/docs/concepts/linux-projects/', '/docs/how-to/linux-project-setup/'],
  bash: ['/docs/concepts/linux-projects/'],
  secret: ['/docs/concepts/vault/'],
  'api-key': ['/docs/concepts/vault/', '/docs/concepts/credits/'],
  tunnel: ['/docs/concepts/architecture/'],
  relay: ['/docs/how-to/multi-node-setup/'],
};
