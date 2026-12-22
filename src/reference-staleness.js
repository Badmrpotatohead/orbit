import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCompletionEntries } from './parser.js';
import {
  referenceRegistryPatternForSlug,
  resolveReferenceDeltaPath,
  stripFencedCodeBlocks,
} from './reference-delta.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const SHIPPED_PROMPT_THRESHOLD = 20;
export const PENDING_DELTA_THRESHOLD = 15;
const AGE_DAYS_THRESHOLD = 60;
const DEFAULT_PROJECT_TEMPLATE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'defaults', 'project');

function renderTemplateFile(templateName, replacements) {
  const templatePath = join(DEFAULT_PROJECT_TEMPLATE_DIR, templateName);
  if (!existsSync(templatePath)) return null;
  let raw = readFileSync(templatePath, 'utf8');
  for (const [key, value] of Object.entries(replacements)) {
    raw = raw
      .replace(new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'g'), value)
      .replace(new RegExp(`\\{${key}\\}`, 'g'), value);
  }
  return raw.replace(/\r\n/g, '\n').replace(/\s*$/u, '\n');
}

export function formatReferenceReconciledDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

export function renderReferenceRegistryTemplate(projectName, projectSlug, date = new Date()) {
  const reconciledDate = formatReferenceReconciledDate(date);
  const rendered = renderTemplateFile('orbit-reference-v1.md.template', {
    PROJECT_NAME: projectName,
    PROJECT_SLUG: projectSlug,
    SLUG: projectSlug,
    RECONCILED_DATE: reconciledDate,
  });
  if (rendered) return rendered;
  return `# ${projectName} Feature Registry - v1
_Canonical. Read-only. Last reconciled: ${reconciledDate}_
_Do not edit. Append new features to \`${projectSlug}-reference-delta.md\`._
_Project slug: \`${projectSlug}\`._

## How to use this document
This is the **Tier 1 master index** of every confirmed-shipped ${projectName} feature - one tight entry each (what it does and where to find it, never how it's built, never a changelog). It is the always-loaded source of truth for what exists. Deep mechanics live in Tier 2 spec files (linked per entry, or marked "spec needed"); full prompt-by-prompt history lives in \`COMPLETION_LOG.md\` (Tier 3) and is never duplicated here. **Never edit this file** - new shipped features go in \`${projectSlug}-reference-delta.md\` using the same entry schema, and are folded in at the next reconciliation.

## Reconciliation process

Reconciliation is curation, not concatenation. When folding \`${projectSlug}-reference-delta.md\` into this file:

1. For each delta entry, check whether it describes a genuinely new capability not already represented by an existing v[N] entry. If it's an iteration, improvement, or extension of an existing entry's capability, UPDATE that existing entry in place (revise the Summary, bump the cited #NNNN to the latest relevant prompt) - do not create a second entry for the same feature area.
2. Discard any delta entry that, on reflection, does not meet the delta file's append criteria (non-user-facing, cosmetic, or a bug fix restoring prior behavior) - these should not have been added, but if they were, they get dropped here rather than carried forward.
3. After folding in genuine new entries and updating iterated ones, clear every processed entry from \`${projectSlug}-reference-delta.md\`, leaving it empty except for the header/schema template.
4. Update "Last reconciled: [date]" at the top of this file.
5. If two or more delta entries describe the same underlying feature area shipped incrementally, consolidate them into ONE v[N] entry citing the most recent/most complete prompt - this file holds one tight entry per feature, never a changelog of every increment.

Entry schema: **UI location / MCP tool / Status (#prompt) / Summary / Deep dive**. The \`#NNNN\` is the most relevant shipping prompt; iterated features cite the latest. Consolidated entries fold a feature's many ship-prompts into one canonical row.

---
`;
}

export function renderReferenceDeltaTemplate(projectName, projectSlug) {
  const rendered = renderTemplateFile('orbit-reference-delta.md.template', {
    PROJECT_NAME: projectName,
    PROJECT_SLUG: projectSlug,
    SLUG: projectSlug,
  });
  if (rendered) return rendered;
  return `# ${projectName} Reference - Delta Log
_Append new feature entries here after each ship._
_Do not modify \`${projectSlug}-reference-v[N].md\` files directly - those are locked canonical docs._
_Format: same schema as \`${projectSlug}-reference-v1.md\` feature entries._
_Next reconciliation: when this delta reaches ~20 entries or at a major version._
_Project slug: \`${projectSlug}\`._

## What belongs here

Only log a feature here if it meets ALL of the following:
- It is user-facing (something a person using Orbit can see, click, or invoke - not an internal refactor, performance fix, or code cleanup)
- It is NEW capability or a NEW surface (a new panel, a new MCP tool, a new button that does something not previously possible) - not a visual tweak, copy change, color adjustment, spacing fix, or bug fix to existing behavior
- It would help someone answer "does Orbit do X?" or "where do I find X?" - not "how was X implemented" or "what changed in X's styling"

Do NOT log: badge color changes, button repositioning, copy/wording edits, bug fixes that restore previously-working behavior, performance improvements, refactors, or anything where the user-visible capability was already in the registry under an existing entry. If a prompt fixes or polishes something already in v[N] or already pending in this delta, do not add a new entry - leave it alone (the existing entry already covers the capability existing; reconciliation will judge if the existing entry's wording needs updating, not a duplicate row).

When in doubt: if you can't describe the entry without using words like "fix," "adjust," "restore," "correct," or "improve," it almost certainly does not belong here.

Entry schema (copy this block per new shipped user-facing feature):

\`\`\`md
### [Feature Name]
- **UI location:** [where in the dashboard]
- **MCP tool:** [tool name or "none"]
- **Status:** Shipped (#NNNN)
- **Summary:** [1-2 sentences max - what it does, not how]
- **Deep dive:** [link to a Tier 2 spec file, or "spec needed"]
\`\`\`

## Pending entries
`;
}

export function getRequiredReferenceScaffoldFiles(projectSlug) {
  return [resolveReferenceDeltaPath(projectSlug)];
}

export function findLatestReferenceDoc(projectPath, projectSlug, contextDir = 'context') {
  const coreDir = join(projectPath, contextDir, 'core');
  if (!existsSync(coreDir)) return null;
  const registryPattern = referenceRegistryPatternForSlug(projectSlug);
  const candidates = readdirSync(coreDir)
    .map((name) => {
      const match = name.match(registryPattern);
      return match ? { name, version: Number(match[1]) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.version - a.version);
  if (!candidates.length) return null;
  return join(coreDir, candidates[0].name);
}

function parseLastReconciledDate(content) {
  const match = String(content || '').match(/Last reconciled:\s*([^_\r\n]+)/i);
  if (!match) return null;
  const reconciledText = match[1].trim();
  const parsed = new Date(reconciledText);
  if (/^[A-Za-z]{3}\s+\d{1,2},\s+\d{4}$/u.test(reconciledText) && Number.isFinite(parsed.getTime())) {
    parsed.setUTCHours(23, 59, 59, 999);
  }
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

export function countPendingReferenceEntries(content) {
  const pendingIndex = String(content || '').search(/^##\s+Pending entries\s*$/im);
  const pendingBody = pendingIndex >= 0 ? String(content).slice(pendingIndex) : String(content || '');
  const pendingSection = pendingBody.replace(/^##\s+Pending entries\s*$/im, '').split(/^##\s+/m, 1)[0];
  const body = stripFencedCodeBlocks(pendingSection);
  const matches = body.match(/^###\s+\S.*$/gm);
  return matches ? matches.length : 0;
}

function isShippedEntry(entry) {
  return /shipped|\u2705/i.test(String(entry?.status || ''));
}

export function checkReferenceStaleness(project, options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const projectPath = project?.path;
  if (!projectPath) throw new Error('Project path is required.');
  const projectSlug = options.slug || project?.slug;
  const contextDir = project.context_dir || 'context';

  const referencePath = findLatestReferenceDoc(projectPath, projectSlug, contextDir);
  const deltaPath = join(projectPath, ...resolveReferenceDeltaPath(projectSlug, contextDir).split('/'));
  const logPath = join(projectPath, project.completion_log || 'COMPLETION_LOG.md');

  const result = {
    stale: false,
    projectPath,
    referencePath,
    referenceFile: referencePath ? basename(referencePath) : null,
    deltaPath,
    lastReconciled: null,
    daysSinceReconciled: null,
    shippedSinceReconciled: 0,
    pendingDeltaEntries: 0,
    reasons: [],
    thresholds: {
      shippedPrompts: SHIPPED_PROMPT_THRESHOLD,
      pendingDeltaEntries: PENDING_DELTA_THRESHOLD,
      ageDays: AGE_DAYS_THRESHOLD,
    },
  };

  if (!referencePath || !existsSync(referencePath)) {
    result.stale = true;
    result.reasons.push('missing reference registry');
    return result;
  }

  let referenceContent = '';
  try {
    referenceContent = readFileSync(referencePath, 'utf8');
  } catch (err) {
    result.stale = true;
    result.reasons.push(`reference registry unreadable: ${err.message}`);
    return result;
  }

  const lastReconciledDate = parseLastReconciledDate(referenceContent);
  if (!lastReconciledDate) {
    result.stale = true;
    result.reasons.push('missing Last reconciled date');
  } else {
    result.lastReconciled = formatReferenceReconciledDate(lastReconciledDate);
    result.daysSinceReconciled = Math.max(0, Math.floor((now.getTime() - lastReconciledDate.getTime()) / MS_PER_DAY));
    if (result.daysSinceReconciled > AGE_DAYS_THRESHOLD) {
      result.reasons.push(`last reconciled ${result.daysSinceReconciled} days ago`);
    }
  }

  if (existsSync(deltaPath)) {
    result.pendingDeltaEntries = countPendingReferenceEntries(readFileSync(deltaPath, 'utf8'));
    if (result.pendingDeltaEntries >= PENDING_DELTA_THRESHOLD) {
      result.reasons.push(`${result.pendingDeltaEntries} pending delta entries`);
    }
  } else {
    result.stale = true;
    result.reasons.push('missing reference delta log');
  }

  if (lastReconciledDate) {
    const entries = parseCompletionEntries(logPath, 0, undefined, { skipNotesSanitize: true });
    result.shippedSinceReconciled = entries.filter((entry) => {
      const entryDate = new Date(entry.date || entry.timestamp || '');
      return isShippedEntry(entry) && Number.isFinite(entryDate.getTime()) && entryDate > lastReconciledDate;
    }).length;
    if (result.shippedSinceReconciled > SHIPPED_PROMPT_THRESHOLD) {
      result.reasons.push(`${result.shippedSinceReconciled} shipped prompts since reconciliation`);
    }
  }

  result.stale = result.stale || result.reasons.length > 0;
  return result;
}

export function formatReferenceStalenessReport(slug, result) {
  const status = result.stale ? 'STALE' : 'NOT STALE';
  const lines = [
    `Reference staleness for '${slug}': ${status}`,
    `  Registry: ${result.referenceFile || 'missing'}`,
    `  Last reconciled: ${result.lastReconciled || 'unknown'}`,
    `  Days since reconciliation: ${result.daysSinceReconciled ?? 'unknown'}`,
    `  Shipped prompts since reconciliation: ${result.shippedSinceReconciled}`,
    `  Pending delta entries: ${result.pendingDeltaEntries}`,
  ];
  if (result.reasons.length) {
    lines.push(`  Reasons: ${result.reasons.join('; ')}`);
  }
  return lines.join('\n');
}

// ── Curation-store drift nudge (Reference tab companion) ────────────────────
//
// Distinct from checkReferenceStaleness() above, which reads the markdown
// delta file directly and is used by the CLI. This reads the same signal the
// Reference tab shows (the candidate store's pending count and
// schedule.lastSuccessAt) and turns it into one operator-facing notice. Pure
// and synchronous so it is unit-testable without the store or the filesystem:
// the caller (server.js) is responsible for loading the curation store via
// loadReferenceCurationStore/listCurationCandidates and passing in the
// pending count and schedule fields.

/**
 * @param {{slug: string, projectName?: string, pendingCount: number, lastSuccessAt?: string|null, now?: Date|string|number}} input
 * @returns {null | { key: string, kind: string, project: string, title: string, reason: string, actions: Array, createdAt: string, conditionId: string, metadata: object }}
 */
export function describeReferenceCurationDrift({ slug, projectName, pendingCount, lastSuccessAt = null, now = new Date() } = {}) {
  const count = Math.max(0, Number(pendingCount) || 0);
  if (!slug || count <= 0) return null;

  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = Number.isFinite(nowDate.getTime()) ? nowDate.getTime() : Date.now();

  let ageText;
  const lastDate = lastSuccessAt ? new Date(lastSuccessAt) : null;
  if (!lastDate || !Number.isFinite(lastDate.getTime())) {
    ageText = 'has never been reconciled';
  } else {
    const days = Math.max(0, Math.floor((nowMs - lastDate.getTime()) / MS_PER_DAY));
    ageText = days <= 0
      ? 'was last reconciled today'
      : `was last reconciled ${days} day${days === 1 ? '' : 's'} ago`;
  }

  const name = projectName || slug;
  const entryWord = count === 1 ? 'entry' : 'entries';
  const reason = `${name} has ${count} pending reference ${entryWord} and ${ageText}. Worth a look — reconcile the delta into the reference doc when you get a chance.`;

  return {
    key: `reference-curation-drift:${slug}`,
    kind: 'reference_curation_drift',
    policyKey: 'reference-curation-drift',
    project: slug,
    title: `${name}'s reference doc is drifting behind`,
    reason,
    actions: [{ type: 'ask-apollo', conditionId: 'reference-curation-drift' }],
    createdAt: nowDate.toISOString(),
    conditionId: 'reference-curation-drift',
    metadata: { pendingCount: count, lastSuccessAt: lastSuccessAt || null },
  };
}
