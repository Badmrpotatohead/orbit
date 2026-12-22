// ============================================================
// Orbit Glossary - public visibility rules
// ============================================================

export const VISIBILITY = {
  SOFTWARE_EDUCATION: 'public-safe software and AI education',
  ORBIT_PRODUCT_EDUCATION: 'public-safe Orbit product education',
  INTERNAL_ONLY: 'internal-only implementation details',
  NEEDS_REVIEW: 'stale/risky-needs-review',
};

const ORBIT_PRODUCT_CATEGORIES = new Set([
  'Orbit Tools',
  'Orbit-internal concepts',
]);

// Internal-only vocabulary: API/implementation names that describe how Orbit is
// built rather than what a user does. These stay out of every public export.
//
// Exclusion review 2026-09-05 (prompt #7167a). Fifteen terms previously listed
// here were re-classified as public Orbit product education because each one is
// already described on the public documentation site, which made blocking the
// matching glossary entry inconsistent rather than protective:
//   New Prompt, Prompt Review, Decompose, Sandbox session, Promote (Sandbox),
//   Discard (Sandbox), Cumulative Diff, Server Sandbox, Sandbox Pipeline,
//   Run In selector, Service Registry, Context files, Global Context,
//   Sandbox cleanup, Context injection.
// The nine below stay blocked: none of them appears anywhere in
// landing/orbit-docs/src/content, and each names an internal contract
// (service layer, binding metadata, result envelope, concurrency rule,
// allowlisted tooling, onboarding state machine).
const INTERNAL_ONLY_TERMS = new Set([
  'affectsproduction',
  'apollo binding',
  'apollo tier',
  'approval mode',
  'orbitservice',
  'serviceresult',
  'shell exec mcp tool',
  'single flight',
  'the onboarding state machine',
]);

// Freshness-risk vocabulary: entries whose definitions assert a current
// product or model position that goes stale quickly. Re-reviewed 2026-09-05
// (prompt #7167a) and deliberately kept unpublished: each of the four remaining
// entries claims a "flagship"/"most capable" standing that this repository has
// no way to re-verify, and a wrong claim on a public education page is worse
// than a documented gap. The public exports carry the exclusion counts so the
// website can state that content is held back rather than silently drop it.
const NEEDS_REVIEW_TERMS = new Set([
  'claude design',
  'deepseek-r1',
  'kling',
  'stitch',
  'veo',
  'wan',
]);

export function normalizeVisibilityKey(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[()]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function isRiskyCurrentProduct(term) {
  const key = normalizeVisibilityKey(term);
  if (NEEDS_REVIEW_TERMS.has(key)) return true;
  return /\b(kling|veo|wan)\s+\d/.test(key);
}

export function classifyGlossaryEntry(entry) {
  const termKey = normalizeVisibilityKey(entry?.term);
  const category = String(entry?.category || '').trim();

  if (INTERNAL_ONLY_TERMS.has(termKey)) {
    return {
      classification: VISIBILITY.INTERNAL_ONLY,
      publicSafe: false,
      includeInPublicExport: false,
      reason: 'Implementation-specific Orbit term; keep out of public docs data.',
    };
  }

  if (isRiskyCurrentProduct(entry?.term)) {
    return {
      classification: VISIBILITY.NEEDS_REVIEW,
      publicSafe: false,
      includeInPublicExport: false,
      reason: 'Current product/model claim needs editorial freshness review before publishing.',
    };
  }

  if (ORBIT_PRODUCT_CATEGORIES.has(category)) {
    return {
      classification: VISIBILITY.ORBIT_PRODUCT_EDUCATION,
      publicSafe: true,
      includeInPublicExport: true,
      reason: 'Orbit product education phrased for public documentation.',
    };
  }

  return {
    classification: VISIBILITY.SOFTWARE_EDUCATION,
    publicSafe: true,
    includeInPublicExport: true,
    reason: 'General software or AI education term.',
  };
}

export function classifyAtlasPath(path, steps = []) {
  const categories = new Set(path?.tags || []);
  const hasOrbitCategory = categories.has('Orbit-internal concepts') || categories.has('Orbit Tools');
  const hasReviewStep = steps.some((step) => step.visibility?.classification === VISIBILITY.NEEDS_REVIEW);
  const hasInternalStep = steps.some((step) => step.visibility?.classification === VISIBILITY.INTERNAL_ONLY);
  const publishableStepCount = steps.filter((step) => step.includeInPublicExport !== false).length;

  if (publishableStepCount === 0) {
    return {
      classification: VISIBILITY.INTERNAL_ONLY,
      publicSafe: false,
      includeInPublicExport: false,
      reason: 'All steps were internal-only or blocked from public export.',
    };
  }

  if (hasReviewStep) {
    return {
      classification: VISIBILITY.NEEDS_REVIEW,
      publicSafe: false,
      includeInPublicExport: false,
      reason: 'One or more steps need editorial freshness review before publishing.',
    };
  }

  return {
    classification: hasOrbitCategory || hasInternalStep
      ? VISIBILITY.ORBIT_PRODUCT_EDUCATION
      : VISIBILITY.SOFTWARE_EDUCATION,
    publicSafe: true,
    includeInPublicExport: true,
    reason: hasInternalStep
      ? 'Public product path with internal-only steps omitted from the website export.'
      : 'Path is safe for public website education.',
  };
}

export function getInternalOnlyTerms() {
  return [...INTERNAL_ONLY_TERMS];
}
