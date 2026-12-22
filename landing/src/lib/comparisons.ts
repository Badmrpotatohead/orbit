// Editorial facts, checked against first-party pages. Silence is not absence.
// Keep prose and tables on /compare and /vs/* on this single source.
export const CHECKED_ON = '2026-10-23';
export type Fact = { text: string; sources: string[]; checked: string };
const fact = (text: string, ...sources: string[]): Fact => ({ text, sources, checked: CHECKED_ON });
const orbitSource = 'https://www.orbitdev.app/llms.txt';
const t3 = 'https://t3.codes/';
const ar = 'https://agentsroom.dev/';
const cs = 'https://github.com/smtg-ai/claude-squad#readme';
const conductor = 'https://www.conductor.build/';
const superset = 'https://superset.sh/';
const vk = 'https://github.com/BloopAI/vibe-kanban#readme';
const shutdown = 'https://www.vibekanban.com/blog/shutdown';

export const dimensions = [
  ['workflow', 'What it is'], ['platforms', 'Platforms'], ['agents', 'Supported agents'],
  ['isolation', 'Isolation'], ['queue', 'Queue / planning'], ['review', 'Review / verification'],
  ['machines', 'Multi-machine'], ['phone', 'Phone'], ['price', 'Price'], ['license', 'License'],
] as const;
type Dimension = typeof dimensions[number][0];
export type Product = {
  key: string; name: string; site: string; route?: string;
  facts: Record<Dimension, Fact>; pick: Fact; ahead: Fact;
};

export const products: Product[] = [
  {
    key: 'orbit', name: 'Orbit', site: 'https://www.orbitdev.app',
    facts: {
      workflow: fact('A desktop workplace for agents, with a durable queue, approval gates and a completion ledger.', orbitSource),
      platforms: fact('Windows 10+ and Apple Silicon desktop app. Ubuntu 22.04/24.04 projects use the Orbit Linux helper, with the window on Windows.', orbitSource),
      agents: fact('Claude Code, Codex, Gemini, and models available through OpenCode or OpenRouter.', orbitSource),
      isolation: fact('A private Git worktree for each run.', orbitSource),
      queue: fact('One durable queue across projects and machines; work survives reboots.', orbitSource),
      review: fact('Approval gates and Git-derived verdicts recorded in a permanent completion ledger.', orbitSource),
      machines: fact('One queue and completion record across machines.', orbitSource),
      phone: fact('iOS and Android: post work, read the pipeline, approve runs and talk to Apollo.', orbitSource),
      price: fact('Free, open-source app. Hosted services are free during alpha, with a paid plan at beta; agent subscriptions or provider usage are separate.', orbitSource),
      license: fact('Open source: GNU AGPL-3.0-only.', orbitSource),
    },
    pick: fact('Choose Orbit for an open-source desktop app with a durable queue across projects and machines, approval gates and a lasting Git-checked record of what landed.', orbitSource),
    ahead: fact('Orbit brings the queue, gates and permanent completion ledger into one workflow.', orbitSource),
  },
  {
    key: 't3', name: 'T3 Code', site: t3,
    facts: {
      workflow: fact('A GUI control plane for coding agents.', t3),
      platforms: fact('macOS, Windows and Linux downloads.', t3),
      agents: fact('Claude Code, Codex, Antigravity, OpenCode, Cursor and Grok.', t3),
      isolation: fact('A branch per agent thread; checkout isolation is not specified on the site.', t3),
      queue: fact('A durable cross-project job queue is not advertised.', t3),
      review: fact('Inline diff review and one-button commit, push and PR creation.', t3),
      machines: fact('A multi-machine fleet is not advertised on the site.', t3),
      phone: fact('iOS and Android apps.', t3),
      price: fact('Free; bring your own agent subscription.', t3),
      license: fact('MIT.', t3),
    },
    pick: fact('Choose T3 Code for a free, MIT-licensed agent GUI with inline review and quick PR creation.', t3),
    ahead: fact('Its MIT license permits forking and distributing your own build; Linux downloads are advertised.', t3),
  },
  {
    key: 'agentsroom', name: 'AgentsRoom', site: ar,
    facts: {
      workflow: fact('A visual workspace for parallel terminal agents and projects.', ar),
      platforms: fact('macOS, Windows and Linux.', ar),
      agents: fact('Claude Code, Codex, Antigravity, Copilot, Cursor, Aider, OpenCode and other listed CLIs.', ar),
      isolation: fact('Git worktrees per ticket or agent.', ar),
      queue: fact('Per-agent message queues, scheduled cards and a ticket backlog.', ar),
      review: fact('Side-by-side diffs, per-agent review and conversation context attached to commits.', ar),
      machines: fact('Remote fleet, SSH connections and moving agent conversations between computers.', ar),
      phone: fact('Native iOS and Android apps; live terminals, diffs and voice input.', ar),
      price: fact('Free: 2 projects / 6 parallel agents. Pro: €7.99/month or €75/year; provider usage separate.', 'https://agentsroom.dev/pricing'),
      license: fact('A source-code license for the desktop app is not advertised on the site.', ar),
    },
    pick: fact('Choose AgentsRoom for a visual terminal workspace with voice, screenshots and a remote fleet.', ar),
    ahead: fact('Voice, sketch-on-screenshot input and native Linux availability are advertised strengths.', ar),
  },
  {
    key: 'claude-squad', name: 'Claude Squad', site: 'https://smtg-ai.github.io/claude-squad/', route: '/vs/claude-squad',
    facts: {
      workflow: fact('A terminal UI managing multiple local agent sessions.', cs),
      platforms: fact('macOS/Linux setup in the installer; Windows setup requires tmux via WSL or another method.', 'https://github.com/smtg-ai/claude-squad/blob/main/install.sh'),
      agents: fact('Claude Code, Codex, Gemini and Aider examples; configurable program profiles.', cs),
      isolation: fact('Git worktrees per session, with tmux terminals.', cs),
      queue: fact('Parallel background tasks; a durable cross-project queue is not advertised in the README.', cs),
      review: fact('Diff preview, checkout, commit and push commands.', cs),
      machines: fact('A managed multi-machine fleet is not advertised in the README.', cs),
      phone: fact('A phone companion is not advertised in the README.', cs),
      price: fact('Install from the public repository; a paid app plan is not advertised in the README. Agent costs are separate.', cs),
      license: fact('AGPL-3.0.', cs),
    },
    pick: fact('Choose Claude Squad for a terminal workflow using tmux and Git worktrees, with configurable agent commands.', cs),
    ahead: fact('Its terminal UI and AGPL-3.0 license suit people who want to inspect, modify and run the tool in their existing terminal workflow.', cs),
  },
  {
    key: 'conductor', name: 'Conductor', site: conductor, route: '/vs/conductor',
    facts: {
      workflow: fact('Parallel agent workspaces, locally or in the cloud.', conductor),
      platforms: fact('macOS desktop app; installation docs say Windows and Linux are not yet available.', 'https://www.conductor.build/docs/installation'),
      agents: fact('Claude Code, Codex, Cursor and OpenCode.', conductor),
      isolation: fact('Local Git worktrees; cloud workspaces use isolated microVMs.', 'https://www.conductor.build/docs/concepts/workspaces-and-branches', conductor),
      queue: fact('Independent parallel workspaces; a durable cross-project job queue is not advertised in the workflow guide.', 'https://www.conductor.build/docs/concepts/workflow'),
      review: fact('Diff comments, tests, GitHub checks, PR creation and merge tools.', 'https://www.conductor.build/docs/concepts/workflow'),
      machines: fact('Cloud workspaces and live multiplayer collaboration; a fleet of your own hosts is not advertised on the homepage.', conductor),
      phone: fact('iOS app and API access on paid plans.', conductor, 'https://www.conductor.build/pricing'),
      price: fact('Local Free plan; Pro $50/month; Teams $60/user/month. Bring subscriptions or keys.', 'https://www.conductor.build/pricing'),
      license: fact('An open-source license is not advertised on the site.', conductor),
    },
    pick: fact('Choose Conductor for Mac workspaces, cloud microVMs and live collaboration.', conductor),
    ahead: fact('Cloud microVMs and live multiplayer workspaces are clear reasons to choose Conductor for hosted, collaborative agent work.', conductor),
  },
  {
    key: 'superset', name: 'Superset', site: superset,
    facts: {
      workflow: fact('A workspace for parallel CLI coding agents.', superset),
      platforms: fact('macOS desktop download; other desktop platforms are not advertised on the download page.', 'https://superset.sh/download'),
      agents: fact('Any CLI agent, including Claude Code, Codex and OpenCode.', superset),
      isolation: fact('A Git worktree and branch per agent.', superset),
      queue: fact('Scheduled and event-triggered automations that open PRs for review.', superset),
      review: fact('Diff review and merge from the workspace.', superset),
      machines: fact('Add machines as remote hosts; workspaces keep running when the laptop sleeps.', superset),
      phone: fact('iPhone/iPad on Pro; Android listed as coming soon.', 'https://superset.sh/mobile'),
      price: fact('Free local tier; Pro $20/user/month or $16/user/month billed yearly. Agent usage separate.', 'https://superset.sh/pricing'),
      license: fact('Source-available Elastic License 2.0 (ELv2).', superset),
    },
    pick: fact('Choose Superset for parallel CLI workspaces, remote hosts and scheduled or event-triggered automations.', superset),
    ahead: fact('Remote hosts and event-triggered automations are advertised strengths for recurring agent work.', superset),
  },
  {
    key: 'vibe-kanban', name: 'Vibe Kanban', site: 'https://www.vibekanban.com/',
    facts: {
      workflow: fact('Agent workspaces and code review; the company announced shutdown and a community-maintained future.', vk, shutdown),
      platforms: fact('Local browser UI; CLI lists macOS, Windows and Linux targets.', 'https://github.com/BloopAI/vibe-kanban/blob/main/npx-cli/src/cli.ts'),
      agents: fact('Claude Code, Codex, Gemini CLI, Copilot, Amp, Cursor, OpenCode, Droid, CCR and Qwen Code.', vk),
      isolation: fact('Git worktrees for selected repositories when creating a workspace.', 'https://www.vibekanban.com/docs/getting-started'),
      queue: fact('Docs describe kanban issues; shutdown notice says hosted issues, projects and organisations are being removed. Confirm availability.', 'https://www.vibekanban.com/docs/getting-started', shutdown),
      review: fact('Inline diff comments, browser preview, PR creation and merging.', vk),
      machines: fact('Remote pairing is documented, but the shutdown notice announces removal of remote services. Confirm availability.', 'https://www.vibekanban.com/docs/remote-access', shutdown),
      phone: fact('Phone browser access is documented; availability after the remote-service shutdown is not confirmed.', 'https://www.vibekanban.com/docs/remote-access', shutdown),
      price: fact('Local workspaces continue; shutdown notice says subscriptions were terminated. Published paid pricing should not be treated as a current offer.', shutdown),
      license: fact('Apache-2.0.', vk),
    },
    pick: fact('Consider Vibe Kanban for local agent workspaces and diff review, while checking the announced community transition.', vk, shutdown),
    ahead: fact('Its Apache-2.0 license, inline feedback and built-in browser preview are useful strengths.', vk),
  },
];

export const orbit = products[0];
export const competitors = products.slice(1);
export const question = 'Which is better: Orbit, T3 Code, AgentsRoom, Claude Squad, Conductor, Superset or Vibe Kanban?';
export const answer = 'Choose around the work you need to manage. Orbit suits a durable queue across projects and machines, approval gates and a Git-checked completion ledger. For the other tools, compare their published strengths below: licensing, terminal or GUI workflow, cloud collaboration, remote hosts and review tools can matter more than the number of agents running at once.';
export const orbitDifference = 'Orbit combines a durable queue across projects and machines, private Git worktrees, approval gates and a permanent completion ledger checked against Git. It is open source under AGPL-3.0-only, so you can read, change and build it yourself, and it is free during alpha. Its desktop app runs on Windows 10+ and Apple Silicon Macs; Ubuntu projects use the Orbit Linux helper with the window on Windows.';

export function pairFaqs(product: Product) {
  return [
    { q: `Which is better: Orbit or ${product.name}?`, a: `${orbit.pick.text} ${product.pick.text}`, sources: product.pick.sources },
    { q: `How does ${product.name} isolate agent work?`, a: product.facts.isolation.text, sources: product.facts.isolation.sources },
    { q: `What do Orbit and ${product.name} cost?`, a: `Orbit: ${orbit.facts.price.text} ${product.name}: ${product.facts.price.text}`, sources: product.facts.price.sources },
    { q: 'Does Orbit have a native Linux desktop app?', a: orbit.facts.platforms.text, sources: [orbitSource] },
  ];
}
