export const platforms = {
  windows: {
    name: 'Windows',
    title: 'Run Claude Code, Codex and Gemini agents in parallel on Windows',
    answer: 'Orbit is a desktop agent manager for Windows 10 or later. Run Claude Code, Codex and Gemini through one durable queue, give each run a private git worktree, and track what shipped with git-checked verdicts and a permanent completion ledger.',
    works: 'The Orbit window runs on Windows, with project files and coding agents on your machine. Queue work across projects, review approvals and keep the results after a session ends. For Ubuntu projects, the Orbit Linux helper runs the work inside Ubuntu while the window stays on Windows.',
    steps: ['Download the Windows installer from /install and run it.', 'Launch Orbit and sign in with Google or GitHub; have your alpha invite code ready.', 'Choose your project folders and connect a coding agent during onboarding. Install or sign in to the CLI if prompted.'],
    docs: [{ href: '/docs/atlas/windows-linux-shell-lane/', label: 'Windows and Linux shell guide' }],
    faqs: [
      { q: 'Which Windows versions does Orbit support?', a: 'The Orbit desktop app supports Windows 10 or later.' },
      { q: 'Do Windows projects require WSL?', a: 'Windows projects run on Windows. WSL2 is used for Ubuntu projects: Ubuntu 22.04 or 24.04 projects run through the Orbit Linux helper, with the Orbit window on Windows.' },
      { q: 'Can I use Claude Code, Codex and Gemini together?', a: 'Yes. Orbit gives these coding agents the same queue and context. Connect the coding agent CLIs during onboarding; agent access and usage costs are separate from Orbit.' },
    ],
  },
  mac: {
    name: 'macOS',
    title: 'Manage parallel AI coding agents on your Apple Silicon Mac',
    answer: 'Orbit runs on Apple Silicon Macs (M1 or later). Bring Claude Code, Codex and Gemini into one queue across your Mac and Windows machines, with private git worktrees, git-checked verdicts and a permanent record of what shipped.',
    works: 'A Mac can run Orbit on its own or join a Windows PC on the same account as a multi-node peer. Keep a durable queue across projects and machines, review approvals and inspect completion evidence. The Mac desktop download is built for Apple Silicon.',
    steps: ['Download the Apple Silicon Mac disk image from /install.', 'Open the disk image and drag Orbit into Applications.', 'Launch Orbit, sign in with Google or GitHub using your alpha invite code, and choose your projects. Connect a coding agent during onboarding.'],
    docs: [{ href: '/docs/how-to/multi-node-setup/', label: 'Set up a Mac and Windows queue' }],
    faqs: [
      { q: 'Does Orbit support Intel Macs?', a: 'The current Mac download is built for Apple Silicon (M1 or later). Intel Macs are not listed as supported on the install page.' },
      { q: 'Can my Mac run Orbit on its own?', a: 'Yes. A Mac can run Orbit on its own or join a Windows PC on the same account as a multi-node peer.' },
      { q: 'How does Orbit track completed work?', a: 'Orbit checks completion against git evidence and keeps a permanent completion ledger. Meaningful tests and review are still needed to establish correctness.' },
    ],
  },
  linux: {
    name: 'Ubuntu / Linux',
    title: 'Run parallel AI coding agents in Ubuntu projects from Orbit on Windows',
    answer: 'Ubuntu 22.04 and 24.04 projects run through the Orbit Linux helper under WSL2, with the Orbit window on Windows. Orbit is not a native Linux desktop app. Keep your project and coding agents inside Ubuntu while managing their queue and results from Windows.',
    works: 'The helper runs project files, commands, coding agents, dev servers and builds inside Ubuntu. The supported helper package targets Ubuntu 22.04 and 24.04 (x64). The Orbit desktop app runs on Windows 10 or later; this setup does not provide a desktop download for other Linux distributions.',
    steps: ['Install Orbit on Windows using /install.', 'Install WSL2 with Ubuntu 22.04 or 24.04 if needed. The installation guide provides the Windows terminal command and restart instructions.', 'Open Setup Checklist → Set up a Linux project. Follow the WSL2, helper and Linux-local coding agent checks.', 'Clone or create the project inside Ubuntu, for example /home/you/projects/my-app. In Project Settings, choose Run this project in Linux and confirm the target.'],
    docs: [
      { href: '/docs/concepts/linux-projects/', label: 'How Linux projects work' },
      { href: '/docs/how-to/linux-project-setup/', label: 'Set up a Linux project step by step' },
    ],
    faqs: [
      { q: 'Is Orbit a native Linux desktop app?', a: 'No. Ubuntu 22.04 and 24.04 projects run through the Orbit Linux helper under WSL2, with the Orbit window on Windows.' },
      { q: 'Where should my Ubuntu project live?', a: 'Create or clone the project inside Ubuntu, such as /home/you/projects/my-app. Orbit does not move or sync a Windows-side project into Ubuntu for you.' },
      { q: 'Where do I install the coding agents?', a: 'Install and authenticate the coding agent CLIs inside Ubuntu. The Linux project setup guide checks each Linux-local agent before you route the project.' },
    ],
  },
};
