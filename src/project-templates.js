// ============================================================
// Orbit — Project Scaffold Templates
// ============================================================
// Type-aware templates for the New Project Wizard.
// Each template defines files to create on project init.
// [STACK] placeholders are replaced with the user's stack choice.

import { ORBIT_SCRATCH_CONTRACT, orbitTmpGitignoreContent } from './scratch-conventions.js';

/**
 * @typedef {Object} TemplateFile
 * @property {string} path — Relative path from project root
 * @property {function(Object): string} content — Returns file content
 */

/**
 * @typedef {Object} ProjectTemplate
 * @property {string} id
 * @property {string} label
 * @property {string} icon — Material Symbols icon name
 * @property {TemplateFile[]} files
 */

function gitDiscipline({ projectName }) {
  return `## Git Discipline (MANDATORY)

Before marking any prompt complete:
1. Run \`git status --short\`.
2. For commit-expecting prompts, commit only prompt-owned files:
   \`git add -- <prompt-owned files> && git commit -m "[${projectName}] Prompt #N — <brief description>"\`
3. Use the authoritative assigned prompt number from the prompt title. If Orbit assigned a collision-bumped number like \`#123a\`, commit and report under \`#123a\`, not the original \`#123\`.
4. After the commit succeeds, follow the injected finalization mode: shared-tree runs may prepend the requested \`COMPLETION_LOG.archive.md\` entry; isolated-worktree runs leave completion projection to Orbit.
5. Never write an advance completion entry or claim a completion-log-only diff as shipped.
6. \`COMMIT: none\` is valid only for \`expected_outcome=none\`, \`expected_outcome=deploy\`, or a genuine no-code/read-only audit.
7. Never touch \`.git/\` internals and never commit unrelated files.

## Scratch files

${ORBIT_SCRATCH_CONTRACT}
`;
}

function claudeMd({ projectName, stack, type }) {
  const stackLine = stack ? `\n**Stack:** ${stack}\n` : '';
  switch (type) {
    case 'web-app':
      return `# ${projectName}
${stackLine}
## Overview

Web application project managed by Orbit.

## Stack

${stack || '[Add your stack here — e.g. React, Next.js, Vue, etc.]'}

## Commands

- \`npm install\` — Install dependencies
- \`npm run dev\` — Start development server
- \`npm run build\` — Build for production
- \`npm test\` — Run tests

## Conventions

- Follow existing code patterns
- Write tests for new features
- Keep components small and focused
${gitDiscipline({ projectName })}
`;

    case 'mobile-app':
      return `# ${projectName}
${stackLine}
## Overview

Mobile application project managed by Orbit.

## Platforms

- iOS
- Android

## Stack

${stack || '[Add your stack here — e.g. React Native, Flutter, Swift, Kotlin, etc.]'}

## Build Commands

- \`npm install\` — Install dependencies
- \`npm run ios\` — Run on iOS simulator
- \`npm run android\` — Run on Android emulator
- \`npm test\` — Run tests
${gitDiscipline({ projectName })}
`;

    case 'desktop-app':
      return `# ${projectName}
${stackLine}
## Overview

Desktop application project managed by Orbit.

## Architecture

Electron-based desktop application.

## Stack

${stack || '[Add your stack here — e.g. Electron + React, Tauri + Svelte, etc.]'}

## Build Commands

- \`npm install\` — Install dependencies
- \`npm start\` — Launch in development mode
- \`npm run build\` — Build distributable
- \`npm test\` — Run tests
${gitDiscipline({ projectName })}
`;

    case 'api-backend':
      return `# ${projectName}
${stackLine}
## Overview

API/Backend service managed by Orbit.

## Stack

${stack || '[Add your stack here — e.g. Express, FastAPI, Django, Go, etc.]'}

## Endpoints

Document API endpoints here as they are built.

## Database

${stack?.toLowerCase().includes('postgres') ? 'PostgreSQL' :
  stack?.toLowerCase().includes('mongo') ? 'MongoDB' :
  '[Add database info here]'}

## Commands

- \`npm install\` — Install dependencies
- \`npm run dev\` — Start dev server
- \`npm test\` — Run tests
${gitDiscipline({ projectName })}
`;

    case 'game':
      return `# ${projectName}
${stackLine}
## Overview

Game project managed by Orbit.

## Engine

${stack || '[Add your engine here — e.g. Unity, Godot, Phaser, etc.]'}

## Mechanics

Document core game mechanics here.

## Build

- Add build commands as the project takes shape.
${gitDiscipline({ projectName })}
`;

    case 'library-package':
      return `# ${projectName}
${stackLine}
## Overview

Library/package project managed by Orbit.

## API Surface

Document public API here.

## Usage

\`\`\`
// Example usage
\`\`\`

## Publish

- \`npm publish\` or equivalent for your package manager.
${gitDiscipline({ projectName })}
`;

    default: // 'other'
      return `# ${projectName}
${stackLine}
## Overview

Project managed by Orbit.

## Project Rules

- Add project-specific rules here.
${gitDiscipline({ projectName })}
`;
  }
}

function completionLog({ projectName, slug }) {
  return `# Completion Log — ${projectName}

Orbit maintains this compact active index after prompt finalization. Detailed
history belongs in COMPLETION_LOG.archive.md.

---
`;
}

function roadmap({ projectName }) {
  return `# Roadmap — ${projectName}

Track milestones and goals here.

---
`;
}

/** All available project types */
export const PROJECT_TYPES = [
  { id: 'web-app',          label: 'Web App',          icon: 'language' },
  { id: 'mobile-app',       label: 'Mobile App',       icon: 'phone_iphone' },
  { id: 'desktop-app',      label: 'Desktop App',      icon: 'desktop_windows' },
  { id: 'api-backend',      label: 'API / Backend',    icon: 'dns' },
  { id: 'game',             label: 'Game',             icon: 'sports_esports' },
  { id: 'library-package',  label: 'Library / Package', icon: 'inventory_2' },
  { id: 'other',            label: 'Other',            icon: 'folder' },
];

/**
 * Generate scaffold files for a project.
 * @param {Object} opts
 * @param {string} opts.projectName
 * @param {string} opts.slug
 * @param {string} opts.type — project type ID
 * @param {string} [opts.stack] — free-form stack description
 * @returns {Array<{path: string, content: string}>}
 */
export function generateScaffold({ projectName, slug, type, stack }) {
  return [
    {
      path: '.gitignore',
      content: orbitTmpGitignoreContent(),
    },
    {
      path: 'CLAUDE.md',
      content: claudeMd({ projectName, stack, type }),
    },
    {
      path: 'COMPLETION_LOG.md',
      content: completionLog({ projectName, slug }),
    },
    {
      path: 'context/roadmap.md',
      content: roadmap({ projectName }),
    },
  ];
}
