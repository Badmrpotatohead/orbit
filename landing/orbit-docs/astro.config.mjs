// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import sitemap from '@astrojs/sitemap';
import { noindex as noindexGlossaryTerms } from './src/data/glossary-seo.js';

import { docsLastmod } from '../src/lib/sitemap-dates.mjs';

const SITE = 'https://www.orbitdev.app';

// Pages kept out of the sitemap: glossary terms marked noindex, and the short
// product glossary whose canonical is the A-Z hub at /docs/glossary/.
const SITEMAP_EXCLUDED = new Set([
  ...Object.keys(noindexGlossaryTerms).map((slug) => `/docs/glossary/${slug}/`),
  '/docs/resources/glossary/',
]);

// https://astro.build/config
export default defineConfig({
  site: SITE,
  base: '/docs',
  redirects: {
    '/docs/concepts/orbit-chat': '/docs/concepts/apollo',
    '/docs/reference/orbit-chat': '/docs/reference/apollo',
    '/docs/resources/architecture-facts': '/docs/concepts/architecture',
  },
  integrations: [
    // Configured here rather than left to Starlight's default so noindexed
    // pages stay out, and the docs home is listed as /docs/ (its canonical)
    // instead of /docs.
    sitemap({
      filter: (page) => !SITEMAP_EXCLUDED.has(new URL(page).pathname),
      serialize: (item) => {
        const url = new URL(item.url);
        if (url.pathname === '/docs') url.pathname = '/docs/';
        return { ...item, url: url.href, lastmod: docsLastmod(url.pathname) };
      },
    }),
    starlight({
      title: 'Orbit Docs',
      description:
        'Documentation for Orbit by Sivants — the office your coding agents go to work at: one queue, an approval gate, and a git-verified record of what shipped.',
      logo: {
        light: './src/assets/orbit-wordmark.svg',
        dark: './src/assets/orbit-wordmark.svg',
        replacesTitle: true,
      },
      social: [
        { icon: 'external', label: 'orbitdev.app', href: 'https://www.orbitdev.app' },
      ],
      // GitHub links return when the public repo lands.
      customCss: ['./src/styles/orbit.css'],
      // Starlight reads these dates from git, and Vercel builds from a shallow
      // clone, so every page showed the date of the newest commit in the clone
      // (pages untouched since June read "Last updated" today). A wrong
      // freshness date is worse than none for search and AI answer engines.
      lastUpdated: false,
      // These overrides use only known, non-boundary Git revisions. The stock
      // lastUpdated option stays off so shallow clones cannot invent dates.
      components: { Head: './src/components/ContentHead.astro', PageTitle: './src/components/ContentTitle.astro', Hero: './src/components/ContentHero.astro' },
      // Share card for every docs page; Starlight emits og:title/description
      // itself but no image.
      head: [
        { tag: 'meta', attrs: { property: 'og:image', content: 'https://www.orbitdev.app/og-default.png' } },
        { tag: 'meta', attrs: { name: 'twitter:image', content: 'https://www.orbitdev.app/og-default.png' } },
      ],
      sidebar: [
        {
          label: 'Glossary & Learning Atlas',
          items: [
            { label: 'Glossary (A–Z)', link: '/glossary/' },
            { label: 'Learning Atlas', link: '/atlas/' },
            { label: 'How this content works', slug: 'reference/glossary-learning' },
          ],
        },
        {
          label: 'Getting Started',
          items: [
            { label: 'What is Orbit', slug: 'start/what-is-orbit' },
            { label: 'Install Orbit', slug: 'start/install' },
            { label: 'First Run & Onboarding', slug: 'start/first-run' },
            { label: 'Connect a Coding Agent', slug: 'start/connect-agent' },
            { label: 'Your First Prompt', slug: 'start/first-prompt' },
            { label: 'Orbit on Your Phone', slug: 'start/mobile' },
            { label: 'Plans & Free Trial', slug: 'start/plans' },
          ],
        },
        {
          label: 'Concepts',
          items: [
            { label: 'Architecture Overview', slug: 'concepts/architecture' },
            { label: 'The Prompt Queue', slug: 'concepts/prompt-queue' },
            { label: 'Complexity Tiers & Routing', slug: 'concepts/complexity-tiers' },
            { label: 'Approval & Review', slug: 'concepts/approval-review' },
            { label: 'Apollo, the Co-pilot', slug: 'concepts/apollo' },
            { label: 'Sandbox', slug: 'concepts/sandbox' },
            { label: 'Coordinator Mode', slug: 'concepts/coordinator' },
            { label: 'Context & Handoffs', slug: 'concepts/context-handoffs' },
            { label: 'The Vault', slug: 'concepts/vault' },
            { label: 'Security', slug: 'concepts/security' },
            { label: 'Multi-Node Relay', slug: 'concepts/multi-node' },
            { label: 'Linux Projects (WSL)', slug: 'concepts/linux-projects' },
            { label: 'Connections & MCP', slug: 'concepts/connections-mcp' },
            { label: 'Memtrace Code Intelligence', slug: 'concepts/memtrace' },
            { label: 'Credits & BYOK', slug: 'concepts/credits' },
            { label: 'Convergence Gate', slug: 'concepts/convergence-gate' },
            { label: 'Benchmark Mode', slug: 'concepts/benchmark-mode' },
            { label: 'Spend Gate', slug: 'concepts/spend-gate' },
            { label: 'Intelligence Toggles', slug: 'concepts/intelligence-toggles' },
            { label: 'Tripwire Alert', slug: 'concepts/tripwire-alert' },
          ],
        },
        {
          label: 'How-to Guides',
          items: [
            { label: 'Queue & Approve a Prompt', slug: 'how-to/queue-approve' },
            { label: 'Run a Prompt in a Sandbox', slug: 'how-to/sandbox-run' },
            { label: 'Decompose a Build (Coordinator)', slug: 'how-to/coordinator-build' },
            { label: 'Run Operations with Apollo', slug: 'how-to/apollo-actions' },
            { label: 'Connect an External MCP Server', slug: 'how-to/connect-mcp' },
            { label: 'Generate Images & Icons', slug: 'how-to/image-studio' },
            { label: 'Configure Dev Servers', slug: 'how-to/dev-servers' },
            { label: 'Store Secrets in the Vault', slug: 'how-to/vault-secrets' },
            { label: 'Set Up Multi-Node', slug: 'how-to/multi-node-setup' },
            { label: 'Set Up a Linux Project', slug: 'how-to/linux-project-setup' },
            { label: 'Lock Files Against Edits', slug: 'how-to/file-locks' },
            { label: 'Run QA Scripts', slug: 'how-to/qa-scripts' },
            { label: 'Watch Deploy Health', slug: 'how-to/deploy-health' },
            { label: 'Install the Discord Plugin', slug: 'how-to/discord-plugin' },
            { label: 'Monitor Quotas & Cost', slug: 'how-to/quota-monitoring' },
            { label: 'Run a Benchmark Job', slug: 'how-to/benchmark-mode-run' },
            { label: 'Run and Act on a Security Audit', slug: 'how-to/security-audit' },
            { label: 'Use the Convergence Gate', slug: 'how-to/convergence-gate-usage' },
            { label: 'Tune Effort Per Prompt', slug: 'how-to/effort-tuning' },
            { label: 'Control Spend, Tripwires & Intelligence Toggles', slug: 'how-to/spend-tripwire-controls' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { label: 'Queue & Approval', slug: 'reference/queue-approval' },
            { label: 'Pipeline & History', slug: 'reference/pipeline-history' },
            { label: 'Audit Center', slug: 'reference/audit-center' },
            { label: 'Coordinator Mode', slug: 'reference/coordinator' },
            { label: 'Apollo', slug: 'reference/apollo' },
            { label: 'Agent Sessions & Harnesses', slug: 'reference/agent-sessions' },
            { label: 'Boards', slug: 'reference/boards' },
            { label: 'Sweep', slug: 'reference/sweep' },
            { label: 'Project Window', slug: 'reference/project-window' },
            { label: 'Git Tab & Recovery', slug: 'reference/git-tab' },
            { label: 'Global Browser', slug: 'reference/global-browser' },
            { label: 'Captures', slug: 'reference/captures' },
            { label: 'Vault & Secrets', slug: 'reference/vault-secrets' },
            { label: 'Security', slug: 'reference/security' },
            { label: 'Sivants Studio', slug: 'reference/image-studio' },
            { label: 'Sandbox', slug: 'reference/sandbox' },
            { label: 'Memtrace', slug: 'reference/memtrace' },
            { label: 'QA Intelligence', slug: 'reference/qa' },
            { label: 'Mobile PWA', slug: 'reference/mobile-pwa' },
            { label: 'Multi-Node, Relay & Bridge', slug: 'reference/multi-node' },
            { label: 'Linux (WSL) Project Execution', slug: 'reference/linux-projects' },
            { label: 'Connections & MCP Dev Tools', slug: 'reference/connections' },
            { label: 'Plugins', slug: 'reference/plugins' },
            { label: 'Quota & Cost Monitoring', slug: 'reference/quota-cost' },
            { label: 'Onboarding & Setup', slug: 'reference/onboarding' },
            { label: 'Settings & Global Context', slug: 'reference/settings' },
            { label: 'Glossary & Learning Atlas', slug: 'reference/glossary-learning' },
            { label: 'Landing & Waitlist', slug: 'reference/landing' },
            { label: 'MCP Tool Catalog', slug: 'reference/mcp-tools' },
            { label: 'In-App Guide', slug: 'reference/guide-window' },
            { label: 'Keyboard Shortcuts', slug: 'reference/shortcuts' },
            { label: 'File & Directory Layout', slug: 'reference/file-layout' },
          ],
        },
        {
          label: 'Troubleshooting & FAQ',
          items: [
            { label: 'FAQ', slug: 'troubleshooting/faq' },
            { label: 'Ghost Ships & Validation', slug: 'troubleshooting/ghost-ships' },
            { label: 'Permission Prompts', slug: 'troubleshooting/permissions' },
            { label: 'Sandbox Issues', slug: 'troubleshooting/sandbox-issues' },
            { label: 'Benchmark Mode Issues', slug: 'troubleshooting/benchmark-mode-issues' },
            { label: 'Convergence Gate Issues', slug: 'troubleshooting/convergence-gate-issues' },
            { label: 'Spend Gate, Tripwire & Intelligence', slug: 'troubleshooting/spend-tripwire-intelligence' },
            { label: 'Database Provider Failures', slug: 'troubleshooting/database-provider-failures' },
          ],
        },
      ],
    }),
  ],
});
