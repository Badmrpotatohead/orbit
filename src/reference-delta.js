// Compatibility export for callers that display the policy vocabulary. These
// terms are no longer applied as a bag-of-words denylist. Policy v3 evaluates
// structured title/summary rules so incidental UI nouns cannot reject a real
// capability.
export const REFERENCE_DELTA_NEGATIVE_PATTERNS = [
  'audit',
  'diagnostic',
  'cosmetic-only',
  'defect-only fix',
  'internal-only',
];

export const REFERENCE_DELTA_SCAN_LIMIT = 200;

export const REFERENCE_DELTA_CANDIDATE_POLICY = Object.freeze({
  // v4: shipment eligibility now reads `deriveRunTruth().integrated` instead
  // of the non-existent `hasShippedWork`. Every row scanned under v3 carries a
  // verdict produced by a comparison that could never be true, so the bump is
  // what makes `referenceDeltaRowsNeedingScan` treat them as stale and
  // re-evaluate them rather than leaving them permanently misclassified.
  version: 4,
  source: 'normalized_title+concise_completion_summary',
  rules: Object.freeze({
    audit: 'audit_title:/^(?:an?\\s+)?(?:audit|investigation|diagnostic|read-only review)\\b|\\baudit$/i OR structured audit=true',
    defect: 'defect_title:/^(?:fix|repair|patch|hotfix|bugfix)\\b|\\b(?:fix|repair|hotfix|bugfix)$/i',
    cosmetic: 'cosmetic_title:/^(?:redesign|restyle|polish|reorder|rename|adjust|tweak)\\b|\\b(?:redesign|restyle|polish|reorder|rename)$|\\b(?:scroll independently|wide viewports?)\\b/i',
    internal: 'internal_summary:/\\b(?:backend[- ]only|internal[- ]only|no user-facing (?:surface|change)|refactor only)\\b/i',
    candidate: 'candidate_default:no structured exclusion matched',
  }),
});

export const REFERENCE_DELTA_PARENT_AREAS = [
  {
    area: 'Pipeline',
    terms: ['pipeline', 'pipeline panel', 'prompt pipeline', 'prompt card', 'queued prompt', 'pending approval'],
  },
  {
    area: 'Completions Log',
    terms: ['completion log', 'completions log', 'raw log', 'raw logs', 'number collision', 'number collisions', 'collision split', 'auto split', 'auto-split', 'completion entry'],
  },
  {
    area: 'Developer API Usage Panel',
    terms: ['api usage', 'developer api usage', 'usage panel', 'token usage', 'cost usage', 'spend', 'billing usage'],
  },
  {
    area: 'Benchmark Review',
    terms: ['benchmark', 'benchmark review', 'benchmark pipeline', 'benchmark report', 'eval', 'evaluation'],
  },
  {
    area: 'Coordinator',
    terms: ['coordinator', 'decompose', 'decomposition', 'gate 1', 'gate 2', 'confirmation dialog', 'coordinator confirmation', 'plan gate'],
  },
  {
    area: 'Sandbox',
    terms: ['sandbox', 'sandbox session', 'sandbox lifecycle', 'sandbox diff', 'preview sandbox'],
  },
  {
    area: 'Onboarding',
    terms: ['onboarding', 'account creation', 'email verification', 'agent detection', 'mcp url', 'setup checklist'],
  },
  {
    area: 'Settings',
    terms: ['settings', 'intelligence settings', 'settings intelligence', 'preference', 'toggle'],
  },
  {
    area: 'Memtrace',
    terms: ['memtrace', 'preflight', 'blast radius', 'impact check', 'code impact', 'symbol graph'],
  },
  {
    area: 'Apollo',
    terms: ['apollo', 'guided onboarding', 'planner', 'pieces embed', 'icons embed', 'world unlock'],
  },
  {
    area: 'Queue',
    terms: ['queue', 'prompt queue', 'dependency chain', 'approval gate', 'pre approval', 'pre-approval'],
  },
];

export function normalizeReferenceDeltaTitle(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

const REFERENCE_DELTA_GENERIC_TITLE_WORDS = new Set(['a', 'an', 'the', 'in', 'app', 'window', 'browser', 'reference', 'mode', 'feature', 'view', 'panel']);

function capabilityTitleTokens(value) {
  return normalizeReferenceDeltaTitle(value).match(/[a-z0-9]+/g)?.filter(word => !REFERENCE_DELTA_GENERIC_TITLE_WORDS.has(word)) || [];
}

function findDuplicateReferenceCapability(title, featureNames) {
  const candidateTokens = capabilityTitleTokens(title);
  if (!candidateTokens.length) return null;
  return (Array.isArray(featureNames) ? featureNames : []).find(name => {
    const existingTokens = capabilityTitleTokens(name);
    const overlap = candidateTokens.filter(token => existingTokens.includes(token));
    // A distinctive single-word surface (such as Guide) is enough; otherwise
    // require two shared capability words to avoid broad-area false positives.
    return overlap.length >= 2 || (overlap.length === 1 && candidateTokens.length === 1 && existingTokens.length === 1);
  }) || null;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function termRegex(term) {
  const escaped = escapeRegExp(term).replace(/\\ /g, '\\s+').replace(/-/g, '[-\\s]+');
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i');
}

function promptNumberBase(value) {
  const match = String(value || '').trim().match(/^#?(\d+)/);
  if (!match) return 0;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function referenceDeltaPromptNumber(value) {
  return promptNumberBase(value);
}

export const REFERENCE_DELTA_POLICY_VERSION = REFERENCE_DELTA_CANDIDATE_POLICY.version;
export const GIT_IMPORT_REFERENCE_MARKER_VERSION = 1;

const REFERENCE_PROJECT_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export function normalizeReferenceProjectSlug(slug) {
  const normalized = String(slug || '').trim().toLowerCase();
  if (!REFERENCE_PROJECT_SLUG_RE.test(normalized)) {
    throw new Error('Reference project slug must be lowercase alphanumeric with optional internal hyphens.');
  }
  return normalized;
}

export function resolveReferenceDeltaPath(slug, contextDir = 'context') {
  const projectSlug = normalizeReferenceProjectSlug(slug);
  const normalizedContextDir = String(contextDir || 'context').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || 'context';
  return `${normalizedContextDir}/core/${projectSlug}-reference-delta.md`;
}

const FOREIGN_GIT_REFERENCE_BLOCK_RE = /<!--\s*orbit-git-import:v1\s+source=[0-9a-f]{40,64}\s+format=foreign-format\s+apollo=exclude\s*-->[\s\S]*?<!--\s*\/orbit-git-import\s*-->/gi;

export function wrapGitImportReferenceBlock(block, { sourceCommitHash, parseKind } = {}) {
  const hash = String(sourceCommitHash || '').trim().toLowerCase();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(hash)) {
    throw new Error('sourceCommitHash must be a full commit hash.');
  }
  if (!['native-format', 'foreign-format'].includes(parseKind)) {
    throw new Error('parseKind must be native-format or foreign-format.');
  }
  const apollo = parseKind === 'foreign-format' ? 'exclude' : 'eligible';
  return `<!-- orbit-git-import:v${GIT_IMPORT_REFERENCE_MARKER_VERSION} source=${hash} format=${parseKind} apollo=${apollo} -->\n${String(block || '').trim()}\n<!-- /orbit-git-import -->`;
}

export function stripForeignGitImportReferenceBlocks(markdown) {
  return String(markdown || '').replace(FOREIGN_GIT_REFERENCE_BLOCK_RE, '').replace(/\n{3,}/g, '\n\n').trim();
}

export function hasGitImportSourceMarker(markdown, sourceCommitHash) {
  const hash = String(sourceCommitHash || '').trim().toLowerCase();
  return new RegExp(`orbit-git-import:v${GIT_IMPORT_REFERENCE_MARKER_VERSION}\\s+source=${escapeRegExp(hash)}(?:\\s|$)`, 'i')
    .test(String(markdown || ''));
}

export function referenceRegistryPatternForSlug(slug) {
  const projectSlug = normalizeReferenceProjectSlug(slug);
  return new RegExp(`^${escapeRegExp(projectSlug)}-reference-v(\\d+)\\.md$`);
}

export function resolveReferenceDeltaBackfillRequest(body, projects) {
  const project = String(body?.project || 'orbit').trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(projects || {}, project)) {
    return { ok: false, status: 404, error: `Unknown project: ${project || '(empty)'}` };
  }

  const rawFromPromptNumber = body?.fromPromptNumber ?? 4724;
  const fromPromptNumber = Number(rawFromPromptNumber);
  if (!Number.isSafeInteger(fromPromptNumber) || fromPromptNumber <= 0) {
    return { ok: false, status: 400, error: 'fromPromptNumber must be a positive integer.' };
  }

  return { ok: true, project, fromPromptNumber };
}

export function isReferenceDeltaAuditRow(row) {
  return classifyReferenceDeltaCandidate(row).reason === 'audit';
}

export function selectReferenceDeltaBackfillRows(rows, fromPromptNumber = 4724) {
  const from = promptNumberBase(fromPromptNumber);
  return (Array.isArray(rows) ? rows : [])
    .map(row => ({ row, promptNumberBase: promptNumberBase(row?.prompt_number) }))
    .filter(({ promptNumberBase: number }) => number >= from)
    .sort((a, b) => referenceDeltaRowOrder(a.row) - referenceDeltaRowOrder(b.row)
      || referenceDeltaRowIdentity(a.row).localeCompare(referenceDeltaRowIdentity(b.row)))
    .map(({ row }) => row);
}

export function referenceDeltaRowsNeedingScan(rows, ledger = {}, policyVersion = REFERENCE_DELTA_POLICY_VERSION) {
  return (Array.isArray(rows) ? rows : []).filter(row => {
    const previous = referenceDeltaLedgerOutcome(ledger, row);
    if (!previous) return true;
    if (previous.outcome === 'appended') return false;
    if (previous.outcome === 'ai_error') return true;
    if (previous.outcome === 'shipment_pending') {
      return previous.rowFingerprint !== referenceDeltaRowFingerprint(row);
    }
    return previous.terminal === true
      && Number(previous.policyVersion || 0) !== Number(policyVersion);
  });
}

export function advanceReferenceDeltaCursor(cursor, judgedRows = []) {
  const current = normalizeReferenceDeltaCursor(cursor);
  return (Array.isArray(judgedRows) ? judgedRows : []).reduce((latest, row) => {
    const candidate = referenceDeltaCompletionCursor(row);
    return compareReferenceDeltaCursors(candidate, latest) > 0 ? candidate : latest;
  }, current);
}

export function referenceDeltaOutcome({
  outcome,
  reason,
  rule = 'unspecified',
  matchedText = '',
  candidateSource = 'unknown',
  errorMessage,
  policyVersion = REFERENCE_DELTA_POLICY_VERSION,
  terminal = false,
  at = new Date().toISOString(),
} = {}) {
  const entry = {
    outcome,
    reason,
    rule,
    matchedText: String(matchedText || '').replace(/\s+/g, ' ').trim().slice(0, 500),
    candidateSource,
    policyVersion,
    terminal,
    at,
  };
  if (outcome === 'ai_error' && errorMessage != null) {
    entry.error_message = String(errorMessage).replace(/\s+/g, ' ').trim().slice(0, 300);
  }
  return entry;
}

export function referenceDeltaPromptId(value) {
  return String(value || '').trim().replace(/^#/, '').match(/^(\d+[a-z]*)/i)?.[1]?.toLowerCase() || '';
}

export function referenceDeltaRowIdentity(row) {
  const id = Number(row?.id ?? row?.queue_row_id ?? row?.queueRowId);
  if (Number.isSafeInteger(id) && id > 0) return `row:${id}`;
  const promptId = referenceDeltaPromptId(row?.prompt_number ?? row?.promptNumber);
  return promptId ? `prompt:${promptId}` : '';
}

function parseRowMetadata(row) {
  if (row?.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)) return row.metadata;
  try {
    const parsed = JSON.parse(row?.metadata || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function referenceDeltaCandidateInput(row) {
  const firstLine = String(row?.title || row?.content || '').split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line && !line.startsWith('<!--')) || '';
  const title = firstLine
    .replace(/^\[[^\]]+\]\s*/, '')
    .replace(/^Prompt\s+#?\d+[a-z]*\s*(?:—|–|-|:)\s*/i, '')
    .replace(/^Prompt\s+#?\d+[a-z]*\s*(?:—|–|-|:)\s*/i, '')
    .trim();
  const metadata = parseRowMetadata(row);
  const summaryCandidates = [
    ['queue.report_summary', row?.report_summary ?? row?.reportSummary],
    ['queue.completion_summary', row?.completion_summary ?? row?.completionSummary],
    ['metadata.summary', metadata.summary],
    ['metadata.notes', metadata.notes],
  ];
  const selected = summaryCandidates.find(([, value]) => String(value || '').trim());
  return {
    title,
    normalizedTitle: normalizeReferenceDeltaTitle(title),
    summary: String(selected?.[1] || '').replace(/\s+/g, ' ').trim().slice(0, 700),
    candidateSource: selected?.[0]
      ? `normalized_title+${selected[0]}`
      : 'normalized_title+empty_completion_summary',
    metadata,
  };
}

function candidateDisposition(candidate, { candidate: isCandidate, reason, rule, matchedText }) {
  return {
    candidate: isCandidate,
    reason,
    rule,
    matchedText,
    candidateSource: candidate.candidateSource,
    title: candidate.title,
    summary: candidate.summary,
    policyVersion: REFERENCE_DELTA_POLICY_VERSION,
  };
}

export function classifyReferenceDeltaCandidate(row) {
  const candidate = referenceDeltaCandidateInput(row);
  const { normalizedTitle, summary, metadata } = candidate;
  const auditMatch = normalizedTitle.match(/^(?:an?\s+)?(?:audit|investigation|diagnostic|read-only review)\b|\baudit$/i);
  if (row?.audit === true || metadata.audit === true || auditMatch) {
    return candidateDisposition(candidate, {
      candidate: false,
      reason: 'audit',
      rule: REFERENCE_DELTA_CANDIDATE_POLICY.rules.audit,
      matchedText: auditMatch?.[0] || 'audit=true',
    });
  }
  const defectMatch = normalizedTitle.match(/^(?:fix|repair|patch|hotfix|bugfix)\b|\b(?:fix|repair|hotfix|bugfix)$/i);
  if (defectMatch) {
    return candidateDisposition(candidate, {
      candidate: false,
      reason: 'defect_only_fix',
      rule: REFERENCE_DELTA_CANDIDATE_POLICY.rules.defect,
      matchedText: defectMatch[0],
    });
  }
  const cosmeticMatch = normalizedTitle.match(/^(?:redesign|restyle|polish|reorder|rename|adjust|tweak)\b|\b(?:redesign|restyle|polish|reorder|rename)$|\b(?:scroll independently|wide viewports?)\b/i);
  if (cosmeticMatch) {
    return candidateDisposition(candidate, {
      candidate: false,
      reason: 'cosmetic_only',
      rule: REFERENCE_DELTA_CANDIDATE_POLICY.rules.cosmetic,
      matchedText: cosmeticMatch[0],
    });
  }
  const internalMatch = summary.match(/\b(?:backend[- ]only|internal[- ]only|no user-facing (?:surface|change)|refactor only)\b/i);
  if (internalMatch) {
    return candidateDisposition(candidate, {
      candidate: false,
      reason: 'internal_only',
      rule: REFERENCE_DELTA_CANDIDATE_POLICY.rules.internal,
      matchedText: internalMatch[0],
    });
  }
  return candidateDisposition(candidate, {
    candidate: true,
    reason: 'candidate',
    rule: REFERENCE_DELTA_CANDIDATE_POLICY.rules.candidate,
    matchedText: candidate.title,
  });
}

export function referenceDeltaRowFingerprint(row) {
  const input = referenceDeltaCandidateInput(row);
  return [
    row?.status,
    row?.report_status ?? row?.reportStatus,
    row?.commit_verified_hash ?? row?.commitVerifiedHash,
    row?.reported_commit_hash ?? row?.reportedCommitHash,
    row?.updated_at ?? row?.updatedAt,
    input.summary,
  ].map(value => String(value || '').trim()).join('|');
}

export function referenceDeltaLedgerOutcome(ledger = {}, row = {}) {
  const identity = referenceDeltaRowIdentity(row);
  if (identity && ledger?.[identity]) return ledger[identity];
  const promptId = referenceDeltaPromptId(row?.prompt_number ?? row?.promptNumber);
  // Numeric legacy keys are safe only for unsuffixed prompts. Suffix rows must
  // never inherit another row's historical disposition.
  return /^\d+$/.test(promptId) ? ledger?.[`prompt:${promptId}`] || ledger?.[promptId] || null : null;
}

export function recordReferenceDeltaOutcome(ledger = {}, row = {}, outcome = {}) {
  const key = referenceDeltaRowIdentity(row);
  if (!key) throw new Error('Cannot persist reference-delta outcome without a stable row identity.');
  return {
    key,
    entry: {
      ...outcome,
      rowIdentity: key,
      promptNumber: referenceDeltaPromptId(row?.prompt_number ?? row?.promptNumber),
      rowFingerprint: referenceDeltaRowFingerprint(row),
    },
  };
}

export function referenceDeltaShipmentEvidence(row, runTruth = null) {
  // `deriveRunTruth` returns `{ queueRowId, project, integrated, provenance }`
  // — `integrated` is the git-verified verdict and is the field every other
  // consumer in the codebase reads. This function used to read
  // `runTruth.hasShippedWork`, a property `run-truth.js` has never defined,
  // so the comparison was always `undefined` against `'yes'` and NO prompt
  // could ever be classified as shipped. Measured before the fix: 2,382 of
  // 2,993 reference-curation candidates carried
  // `shipment_not_yet_authoritative`, and `authoritative_shipment` had never
  // been recorded once — including for prompts whose commits git confirms are
  // ancestors of master. Downstream, that empty evidence block is what made a
  // paid LLM reviewer defer every candidate for insufficient evidence.
  const integrated = String(runTruth?.integrated || '').toLowerCase();
  if (integrated === 'yes') {
    // The commit also lives under `provenance`, not at the top level — the
    // same shape mismatch, one level down.
    const commit = runTruth?.provenance?.commit || row?.commit_verified_hash || row?.reported_commit_hash || '';
    return {
      eligible: true,
      reason: 'authoritative_shipment',
      rule: 'shipment:deriveRunTruth.integrated===yes',
      matchedText: commit || runTruth?.provenance?.reason || 'integrated=yes',
      candidateSource: 'authoritative_run_truth',
    };
  }
  return {
    eligible: false,
    reason: 'shipment_not_yet_authoritative',
    rule: 'shipment:deriveRunTruth.integrated!==yes',
    matchedText: `${integrated || 'unknown'}:${runTruth?.provenance?.reason || row?.status || 'no-run-truth'}`,
    candidateSource: 'authoritative_run_truth',
  };
}

function referenceDeltaRowOrder(row) {
  const values = [row?.updated_at, row?.updatedAt, row?.completed_at, row?.completedAt]
    .map(value => Date.parse(value || ''))
    .filter(Number.isFinite);
  if (values.length) return Math.max(...values);
  const id = Number(row?.id ?? row?.queue_row_id ?? row?.queueRowId);
  return Number.isFinite(id) ? id : 0;
}

function normalizeReferenceDeltaCursor(cursor) {
  if (!cursor || typeof cursor !== 'object') return { completionOrder: 0, rowIdentity: '' };
  return {
    completionOrder: Number(cursor.completionOrder || cursor.completedOrder || 0) || 0,
    rowIdentity: String(cursor.rowIdentity || ''),
    completedAt: cursor.completedAt || cursor.completed_at || null,
  };
}

function compareReferenceDeltaCursors(left, right) {
  if (left.completionOrder !== right.completionOrder) return left.completionOrder - right.completionOrder;
  return left.rowIdentity.localeCompare(right.rowIdentity);
}

export function referenceDeltaCompletionCursor(row) {
  const timestamps = [row?.updated_at, row?.updatedAt, row?.completed_at, row?.completedAt]
    .filter(Boolean)
    .sort((left, right) => Date.parse(right) - Date.parse(left));
  return {
    completionOrder: referenceDeltaRowOrder(row),
    rowIdentity: referenceDeltaRowIdentity(row),
    completedAt: timestamps[0] || null,
  };
}

export function createReferenceDeltaDryRunReport(rows, ledger = {}, policyVersion = REFERENCE_DELTA_POLICY_VERSION) {
  const outcomes = { accepted: 0, rejected: 0, pending: 0, alreadyJudged: 0 };
  const reasons = {};
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!referenceDeltaRowsNeedingScan([row], ledger, policyVersion).length) {
      outcomes.alreadyJudged += 1;
      continue;
    }
    const shipment = referenceDeltaShipmentEvidence(row, row?.runTruth || row?.run_truth);
    if (!shipment.eligible) {
      outcomes.pending += 1;
      reasons[shipment.reason] = (reasons[shipment.reason] || 0) + 1;
      continue;
    }
    const classification = classifyReferenceDeltaCandidate(row);
    const bucket = classification.candidate ? 'accepted' : 'rejected';
    outcomes[bucket] += 1;
    reasons[classification.reason] = (reasons[classification.reason] || 0) + 1;
  }
  return { policyVersion, total: (Array.isArray(rows) ? rows : []).length, counts: outcomes, reasons };
}

function findExistingParentFeature(parentArea, existingFeatureNames) {
  const areaKey = normalizeReferenceDeltaTitle(parentArea);
  return existingFeatureNames.find(name => normalizeReferenceDeltaTitle(name) === areaKey)
    || existingFeatureNames.find(name => {
      const key = normalizeReferenceDeltaTitle(name);
      return key.includes(areaKey) || areaKey.includes(key);
    })
    || parentArea;
}

export function classifyReferenceDeltaParentArea(title, summary = '', existingFeatureNames = []) {
  const haystack = `${title || ''}\n${summary || ''}`;
  const featureNames = Array.isArray(existingFeatureNames) ? existingFeatureNames : [];
  for (const group of REFERENCE_DELTA_PARENT_AREAS) {
    if (group.terms.some(term => termRegex(term).test(haystack))) {
      return {
        parentFeature: findExistingParentFeature(group.area, featureNames),
        parentArea: group.area,
      };
    }
  }
  return null;
}

export function stripFencedCodeBlocks(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  let inFence = false;
  const kept = [];
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) kept.push(line);
  }
  return kept.join('\n');
}

export function splitReferenceDeltaBlocks(markdown) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  const headingIndexes = [];
  let inFence = false;

  lines.forEach((line, index) => {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      return;
    }
    if (!inFence && /^###\s+\S/.test(line)) headingIndexes.push(index);
  });

  return headingIndexes.map((startIndex, offset) => {
    const endIndex = headingIndexes[offset + 1] ?? lines.length;
    return lines.slice(startIndex, endIndex).join('\n').trim();
  }).filter(Boolean);
}

export function extractReferenceDeltaFeatureNames(markdown) {
  return splitReferenceDeltaBlocks(markdown)
    .map(block => block.match(/^###\s+(.+?)\s*$/m)?.[1]?.trim())
    .filter(Boolean);
}

export function parseReferenceDeltaBlock(block) {
  const text = String(block || '').trim();
  const title = text.match(/^###\s+(.+?)\s*$/m)?.[1]?.trim() || '';
  const uiLocation = text.match(/^-\s+\*\*UI location:\*\*\s*(.*?)\s*$/mi)?.[1]?.trim() || '';
  const status = text.match(/^-\s+\*\*Status:\*\*\s*(.*?)\s*$/mi)?.[1]?.trim() || '';
  const summary = text.match(/^-\s+\*\*Summary:\*\*\s*(.+?)\s*$/mi)?.[1]?.trim() || '';
  return { title, uiLocation, status, summary, text };
}

const REFERENCE_DELTA_NO_UI_RE = /\b(?:none|n\/?a|none yet|backend only|no ui|not yet wired)\b/i;
const REFERENCE_DELTA_UNSHIPPED_RE = /\b(?:backend pending|frontend pending|mock data|not yet wired|later prompt)\b/i;
const REFERENCE_DELTA_PLUMBING_VERB_RE = /\b(?:persist(?:s|ed|ing)?|detect(?:s|ed|ing)?|populat(?:e|es|ed|ing)|scaffold(?:s|ed|ing)?|wir(?:e|es|ed|ing)|register(?:s|ed|ing)?|load(?:s|ed|ing)?|remove restriction|refactor(?:s|ed|ing)?|migrat(?:e|es|ed|ing)|extend(?:s|ed|ing)?|harden(?:s|ed|ing)?|instrument(?:s|ed|ing)?)\b/i;
const REFERENCE_DELTA_DETAIL_RE = /\b(?:metric|metrics|axis|axes|column|columns|internal|structural|instrumentation|performance)\b/i;

// This is deliberately based on the generated fields, not the prompt title. It
// is the final guard before an AI-produced entry reaches the user-facing log.
export function validateGeneratedReferenceDeltaEntry(block, existingFeatureNames = []) {
  const parsed = parseReferenceDeltaBlock(block);
  if (!parsed.uiLocation || REFERENCE_DELTA_NO_UI_RE.test(parsed.uiLocation)) {
    return { valid: false, reason: 'no_user_facing_ui_location', parsed };
  }
  if (REFERENCE_DELTA_UNSHIPPED_RE.test(parsed.status)) {
    return { valid: false, reason: 'capability_not_end_to_end_shipped', parsed };
  }
  if (REFERENCE_DELTA_PLUMBING_VERB_RE.test(parsed.summary)) {
    return { valid: false, reason: 'plumbing_summary_verb', parsed };
  }
  const parent = classifyReferenceDeltaParentArea(parsed.title, parsed.summary, existingFeatureNames);
  if (parent && REFERENCE_DELTA_DETAIL_RE.test(`${parsed.title}\n${parsed.summary}`)) {
    return { valid: false, reason: 'detail_inside_existing_capability', parsed, parentFeature: parent.parentFeature };
  }
  return { valid: true, reason: 'passes_generated_entry_rules', parsed };
}

export function referenceDeltaMarkdownMatchesSchema(block) {
  const text = String(block || '').trim();
  return /^###\s+\S.+$/m.test(text)
    && /^-\s+\*\*UI location:\*\*\s*\S.+$/mi.test(text)
    && /^-\s+\*\*MCP tool:\*\*\s*\S.+$/mi.test(text)
    && /^-\s+\*\*Status:\*\*\s*Shipped\s+\(#\d+[a-z]*\)\s*$/mi.test(text)
    && /^-\s+\*\*Summary:\*\*\s*\S.+$/mi.test(text)
    && /^-\s+\*\*Deep dive:\*\*\s*\S.+$/mi.test(text);
}

export function classifyReferenceDeltaBlock(block, existingFeatureNames = []) {
  const parsed = parseReferenceDeltaBlock(block);
  const titleKey = normalizeReferenceDeltaTitle(parsed.title);
  const featureNames = Array.isArray(existingFeatureNames) ? existingFeatureNames : [];
  const parentFeature = featureNames.find(name => normalizeReferenceDeltaTitle(name) === titleKey) || null;

  if (!parsed.title) {
    return { classification: 'unclear', title: '', parentFeature: null, reason: 'missing_title' };
  }

  if (parentFeature) {
    return { classification: 'increment_existing', title: parsed.title, parentFeature, reason: 'exact_v3_feature_match' };
  }

  const candidacy = classifyReferenceDeltaCandidate({
    title: parsed.title,
    report_summary: parsed.summary,
  });
  if (!candidacy.candidate) {
    return {
      classification: 'cosmetic_or_fix',
      title: parsed.title,
      parentFeature: null,
      reason: candidacy.reason,
      rule: candidacy.rule,
      matchedText: candidacy.matchedText,
      candidateSource: 'generated_title+summary',
    };
  }

  const duplicateFeature = findDuplicateReferenceCapability(parsed.title, featureNames);
  if (duplicateFeature) {
    return { classification: 'increment_existing', title: parsed.title, parentFeature: duplicateFeature, reason: 'duplicate_capability_title' };
  }

  const parentArea = classifyReferenceDeltaParentArea(parsed.title, parsed.summary, featureNames);
  if (parentArea) {
    return {
      classification: 'increment_existing',
      title: parsed.title,
      parentFeature: parentArea.parentFeature,
      reason: `parent_area:${parentArea.parentArea}`,
    };
  }

  if (!referenceDeltaMarkdownMatchesSchema(block) || !parsed.summary) {
    return { classification: 'unclear', title: parsed.title, parentFeature: null, reason: 'missing_schema_or_summary' };
  }

  return { classification: 'new_capability', title: parsed.title, parentFeature: null, reason: 'distinct_schema_entry' };
}

export function selectReferenceDeltaRowsSinceBoundary(rows, cursor = null, limit = REFERENCE_DELTA_SCAN_LIMIT) {
  const boundary = normalizeReferenceDeltaCursor(cursor);
  return (Array.isArray(rows) ? rows : [])
    .map(row => ({ row, cursor: referenceDeltaCompletionCursor(row) }))
    .filter(entry => entry.cursor.rowIdentity && compareReferenceDeltaCursors(entry.cursor, boundary) > 0)
    .sort((left, right) => compareReferenceDeltaCursors(left.cursor, right.cursor))
    .slice(0, Math.max(1, Number(limit) || REFERENCE_DELTA_SCAN_LIMIT))
    .map(({ row }) => row);
}

export const REFERENCE_DELTA_FLEET_POLICY = `What belongs here: a confirmed, distinct user-facing capability that a user needs to know about to use the product effectively. Include what it does and where the user accesses it. Exclude fixes, cosmetic tweaks, internal plumbing, tests, audits, performance work, backend-only work, and detail inside a capability already documented. Do not duplicate entries already in this delta or the latest <slug>-reference-vN.md registry.`;

export function renderReferenceDeltaFleetBackfillPrompt({ projectName, slug, dependsOn = null } = {}) {
  const dependency = dependsOn ? `\ndepends_on: ${dependsOn}` : '';
  return `[${projectName || slug}] Prompt #NEXT — Reconcile reference-delta backfill\ncomplexity: medium\naudit: false${dependency}\n\n## Context\nThe reference-delta scan missed completed prompts before the per-project boundary was repaired.\n\n## Task\nRead COMPLETION_LOG.md since this project's last reference-delta reconciliation and inspect ${resolveReferenceDeltaPath(slug)} plus the latest ${slug}-reference-vN.md registry. ${REFERENCE_DELTA_FLEET_POLICY}\n\nAppend only qualifying new entries to ${resolveReferenceDeltaPath(slug)} using that file's existing schema. Never edit registry vN files or old ${slug}-reference.md history files. Avoid entries already present in the delta or registry.\n\n## Verification\nConfirm every appended entry is user-facing, distinct, and not already documented. Commit only the delta log change.\n\n## FAILURE CONDITIONS\n- Do not edit registry vN files.\n- Do not append duplicates or internal-only work.\n- Do not modify the legacy reference history file.`;
}

export function maxReferenceDeltaPromptNumber(rows) {
  return (Array.isArray(rows) ? rows : [])
    .reduce((max, row) => Math.max(max, promptNumberBase(row?.prompt_number)), 0);
}
