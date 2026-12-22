import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderReferenceDeltaTemplate } from './reference-staleness.js';

const DEFAULTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'defaults');

export function livingReferenceInstruction(projectSlug) {
  return `## Reference Delta

When a prompt ships a genuinely new user-facing capability, append one concise entry to \`context/core/${projectSlug}-reference-delta.md\` using that file's schema. Reconciliation folds the delta into the latest \`${projectSlug}-reference-vN.md\` snapshot. Skip restorative bug fixes, copy/style changes, performance work, and internal refactors.`;
}

export function slugifyReferenceName(projectName) {
  return String(projectName || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function referenceDocFilename(projectName) {
  const slug = slugifyReferenceName(projectName);
  if (!slug) throw new Error('Project name must produce a valid reference document filename.');
  return `${slug}-reference-delta.md`;
}

export function renderReferenceDoc(projectName) {
  const displayName = String(projectName || '').trim();
  if (!displayName) throw new Error('Project name is required for reference document creation.');
  return renderReferenceDeltaTemplate(displayName, slugifyReferenceName(displayName));
}

export function seedProjectReferenceDoc(projectPath, projectName, options = {}) {
  const contextDirName = options.contextDirName || 'context/core';
  const contextDir = join(projectPath, contextDirName);
  const filename = referenceDocFilename(projectName);
  const referencePath = join(contextDir, filename);

  mkdirSync(contextDir, { recursive: true });
  let referenceExists = false;
  try {
    referenceExists = statSync(referencePath).isFile();
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  if (!referenceExists) {
    try {
      writeFileSync(referencePath, renderReferenceDoc(projectName, options.date), { encoding: 'utf8', flag: 'wx' });
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;

      // Another creator won the race. Preserve its document, but do not treat
      // an unrelated existing path (for example, a directory) as success.
      if (!statSync(referencePath).isFile()) throw err;
    }
  }

  return { filename, relativePath: `${contextDirName}/${filename}`, path: referencePath };
}

function _templateContent(templateFile, projectName, projectSlug) {
  const projectTemplatePath = join(DEFAULTS_DIR, 'project', templateFile);
  const templatePath = existsSync(projectTemplatePath) ? projectTemplatePath : join(DEFAULTS_DIR, templateFile);
  if (!existsSync(templatePath)) return null;
  return readFileSync(templatePath, 'utf8')
    .replace(/\{PROJECT_NAME\}/g, projectName)
    .replace(/\{PROJECT_SLUG\}/g, projectSlug);
}

function _ensureInstruction(content, projectSlug) {
  const block = livingReferenceInstruction(projectSlug);
  if (/^## Reference Delta/m.test(content)) return content;
  const marker = '\n## Completion Log';
  if (content.includes(marker)) return content.replace(marker, `\n${block}\n${marker}`);
  return `${content.replace(/\s*$/u, '')}\n\n${block}\n`;
}

function _gitDisciplineInstruction(projectName) {
  return `## Git Discipline (MANDATORY)

At the end of EVERY prompt, before finishing:
1. Run \`git status --short\`.
2. If anything is modified or untracked, run:
   \`git add -- <prompt-owned files> && git commit -m "[${projectName}] Prompt #N — <brief description>"\`
   (replace N with the authoritative assigned prompt number from the prompt title; write a real description).
3. Never finish a commit-expecting prompt with uncommitted changes. A prompt that edits files but does not commit is NOT complete — Orbit records an uncommitted run as Partial.
4. Any prompt creating a new directory must \`git add <directory>/\` before committing.
5. The commit message MUST contain the literal tag \`[${projectName}] Prompt #N\` so Orbit can attribute the ship. For collision-bumped rows such as \`#123a\`, use the assigned bumped number everywhere.
6. After the commit succeeds, follow the injected finalization mode: shared-tree runs may prepend the requested \`COMPLETION_LOG.archive.md\` entry; isolated-worktree runs leave completion projection to Orbit.
7. Never write an advance completion entry or claim a completion-log-only diff as shipped.
8. \`COMMIT: none\` is valid only for \`expected_outcome=none\`, \`expected_outcome=deploy\`, or a genuine no-code/read-only audit.
9. After committing, push only if the project has a configured git remote; if there is no remote, a local commit is sufficient — do not attempt to push.`;
}

function _ensureGitDiscipline(content, projectName) {
  if (/^## Git Discipline \(MANDATORY\)/m.test(content)) return content;
  const block = _gitDisciplineInstruction(projectName);
  const marker = '\n## Completion Log';
  if (content.includes(marker)) return content.replace(marker, `\n${block}\n${marker}`);
  return `${content.replace(/\s*$/u, '')}\n\n${block}\n`;
}

export function ensureProjectAgentTemplates(projectPath, projectName, projectSlug) {
  const files = [
    ['ORBIT.md', 'ORBIT.md.template'],
  ];
  const touched = [];
  for (const [filename, templateFile] of files) {
    const target = join(projectPath, filename);
    if (existsSync(target)) continue;
    const content = _templateContent(templateFile, projectName, projectSlug);
    if (!content) continue;
    writeFileSync(target, content, 'utf8');
    touched.push(filename);
  }
  return touched;
}
