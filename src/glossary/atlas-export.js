// ============================================================
// Orbit Atlas - public docs export
// ============================================================

import { slugify } from './parser.js';
import { classifyAtlasPath, classifyGlossaryEntry, normalizeVisibilityKey, VISIBILITY } from './public-visibility.js';
import { resolveGlossaryReference } from './public-export.js';

const MOJIBAKE_REPLACEMENTS = new Map([
  ['â€”', '--'],
  ['â€“', '-'],
  ['â€˜', "'"],
  ['â€™', "'"],
  ['â€œ', '"'],
  ['â€�', '"'],
  ['â€¦', '...'],
  ['Â', ''],
]);

export function normalizeMojibake(text) {
  let normalized = String(text || '');
  for (const [bad, good] of MOJIBAKE_REPLACEMENTS) {
    normalized = normalized.split(bad).join(good);
  }
  return normalized;
}

function titleFromId(id) {
  return String(id || '')
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function parseTags(raw) {
  return String(raw || '')
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function parseStep(line) {
  const match = line.match(/^\s*(\d+)\.\s+\*\*(.+?)\*\*\s+(?:--|[-\u2013\u2014])\s+why:\s+(.+?)\s*$/i);
  if (!match) return null;
  return {
    order: Number(match[1]),
    term: match[2].trim(),
    why: match[3].trim(),
  };
}

function finalizePath(path) {
  if (!path) return null;
  const title = path.title || titleFromId(path.id);
  const id = slugify(path.id || title);
  return {
    id,
    slug: id,
    title,
    summary: path.summary || '',
    description: path.summary || '',
    color: path.color || '',
    category: path.tags[0] || '',
    tags: path.tags,
    sourceOrder: path.sourceOrder,
    steps: path.steps.sort((a, b) => a.order - b.order),
  };
}

export function parseAtlasPathsMarkdown(markdown) {
  const normalized = normalizeMojibake(markdown);
  const lines = normalized.split(/\r?\n/);
  const paths = [];
  const warnings = [];
  let current = null;

  const flush = () => {
    const path = finalizePath(current);
    if (path) {
      if (path.steps.length === 0) {
        warnings.push({
          pathId: path.id,
          type: 'empty-steps',
          message: 'Atlas path has no ordered steps.',
        });
      }
      paths.push(path);
    }
    current = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const heading = line.match(/^##\s+(\d+)\.\s+(.+?)\s*$/);
    if (heading) {
      flush();
      current = {
        sourceOrder: Number(heading[1]),
        id: slugify(heading[2]),
        title: '',
        summary: '',
        color: '',
        tags: [],
        steps: [],
      };
      continue;
    }

    if (!current) continue;

    const title = line.match(/^\s*-\s+Title:\s+(.+?)\s*$/i);
    if (title) {
      current.title = title[1].trim();
      continue;
    }

    const summary = line.match(/^\s*-\s+(?:Summary|Description):\s+(.+?)\s*$/i);
    if (summary) {
      current.summary = summary[1].trim();
      continue;
    }

    const color = line.match(/^\s*-\s+Color:\s+(.+?)\s*$/i);
    if (color) {
      current.color = color[1].trim();
      continue;
    }

    const categoryCoverage = line.match(/^\s*-\s+Category coverage:\s+(.+?)\s*$/i);
    if (categoryCoverage) {
      current.tags = parseTags(categoryCoverage[1]);
      continue;
    }

    const step = parseStep(line);
    if (step) current.steps.push(step);
  }

  flush();

  return {
    paths,
    warnings,
    normalizedMarkdown: normalized,
  };
}

function stepVisibility(step, resolution) {
  if (resolution.status !== 'resolved') {
    return {
      classification: resolution.visibility || VISIBILITY.SOFTWARE_EDUCATION,
      publicSafe: resolution.reason !== 'excluded-internal-only',
      includeInPublicExport: resolution.reason !== 'excluded-internal-only',
      reason: resolution.reason || 'Unresolved term is explicitly marked.',
    };
  }

  const entry = resolution.entry;
  return classifyGlossaryEntry(entry);
}

export function buildPublicAtlasExport(paths, publicLookup, allLookup) {
  const exportedPaths = [];
  const omittedPaths = [];
  const unresolvedReferences = [];
  const contentWarnings = [];

  for (const path of paths) {
    const resolvedSteps = path.steps.map((step) => {
      const resolution = resolveGlossaryReference(step.term, publicLookup, allLookup);
      const lookupMatch = allLookup.get(normalizeVisibilityKey(step.term));
      const visibility = lookupMatch
        ? classifyGlossaryEntry(lookupMatch.entry)
        : stepVisibility(step, resolution);

      return {
        ...step,
        resolvedGlossarySlug: resolution.status === 'resolved' ? resolution.slug : '',
        resolution,
        visibility,
        includeInPublicExport: visibility.includeInPublicExport !== false,
      };
    });

    const pathVisibility = classifyAtlasPath(path, resolvedSteps);
    const publicSteps = resolvedSteps
      .filter((step) => step.includeInPublicExport)
      .map((step) => {
        const publicStep = {
          order: step.order,
          term: step.term,
          resolvedGlossarySlug: step.resolvedGlossarySlug,
          why: step.why,
          resolution: step.resolution.status === 'resolved'
            ? {
                status: 'resolved',
                slug: step.resolution.slug,
                resolvedTerm: step.resolution.resolvedTerm,
              }
            : {
                status: step.resolution.status,
                reason: step.resolution.reason,
              },
          visibility: step.visibility,
        };
        return publicStep;
      });

    for (const step of publicSteps) {
      if (step.resolution.status !== 'resolved') {
        unresolvedReferences.push({
          pathId: path.id,
          term: step.term,
          status: step.resolution.status,
          reason: step.resolution.reason,
        });
      }
    }

    const omittedStepCount = resolvedSteps.length - publicSteps.length;
    if (omittedStepCount > 0) {
      contentWarnings.push({
        pathId: path.id,
        type: 'omitted-private-steps',
        message: `${omittedStepCount} private or review-blocked step(s) were omitted from the public Atlas export.`,
      });
    }

    if (!pathVisibility.includeInPublicExport || publicSteps.length === 0) {
      omittedPaths.push({
        pathId: path.id,
        title: path.title,
        visibility: pathVisibility,
      });
      continue;
    }

    exportedPaths.push({
      id: path.id,
      slug: path.slug,
      title: path.title,
      summary: path.summary,
      description: path.description,
      color: path.color,
      category: path.category,
      tags: path.tags,
      sourceOrder: path.sourceOrder,
      steps: publicSteps,
      visibility: pathVisibility,
      unresolvedReferences: publicSteps
        .filter((step) => step.resolution.status !== 'resolved')
        .map((step) => ({
          term: step.term,
          status: step.resolution.status,
          reason: step.resolution.reason,
        })),
      publicSafety: {
        omittedStepCount,
        hasPrivateOmissions: omittedStepCount > 0,
      },
    });
  }

  // Held-back paths are named on the public website with their reason. Their
  // titles are ordinary topic labels, so stating that they exist is honest
  // about the gap without exposing any of the withheld content itself.
  const heldPaths = omittedPaths.map((omitted) => ({
    id: omitted.pathId,
    title: omitted.title || omitted.pathId,
    classification: omitted.visibility.classification,
    reason: omitted.visibility.reason,
  }));

  return {
    schemaVersion: 2,
    generatedAt: null,
    sourcePath: 'context/atlas-paths-draft.md',
    sourcePathCount: paths.length,
    pathCount: exportedPaths.length,
    paths: exportedPaths,
    heldPathCount: heldPaths.length,
    heldPaths,
    unresolvedReferences,
    contentWarnings,
    buildNotes: [
      'Generated from the Atlas draft and public glossary export.',
      'Editorial path order is preserved from the draft source.',
      'Internal-only glossary references are omitted instead of linked.',
      'Every source path is either exported or listed in heldPaths; sourcePathCount === pathCount + heldPathCount.',
    ],
    _buildReport: {
      omittedPaths,
    },
  };
}
