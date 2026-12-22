#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildPublicationAuthorityCensus } from './audit-publication-authorities.mjs';

export const PHASE3A_WRITER_DISPOSITIONS = Object.freeze({
  SINGLE_PUBLICATION_AUTHORITY: 'single_publication_authority',
  PROPOSAL_ONLY: 'proposal_only',
  DOWNSTREAM_RECEIPT_PROJECTION: 'downstream_receipt_projection',
  JUSTIFIED_NON_PUBLICATION: 'justified_non_publication',
  RETIRED: 'retired',
});

const REVIEWED_PHASE0_MAPPING = Object.freeze({
  KEEP_INSIDE_AUTHORITY: {
    disposition: PHASE3A_WRITER_DISPOSITIONS.SINGLE_PUBLICATION_AUTHORITY,
    enforcement: 'central-publication-writer-gate',
  },
  REROUTE_TO_INTENT: {
    disposition: PHASE3A_WRITER_DISPOSITIONS.PROPOSAL_ONLY,
    enforcement: 'central-publication-writer-gate-proposal-adapter',
  },
  PROPOSAL_ONLY: {
    disposition: PHASE3A_WRITER_DISPOSITIONS.PROPOSAL_ONLY,
    enforcement: 'central-publication-writer-gate-proposal-adapter',
  },
  DOWNSTREAM_ONLY: {
    disposition: PHASE3A_WRITER_DISPOSITIONS.DOWNSTREAM_RECEIPT_PROJECTION,
    enforcement: 'authoritative-receipt-projection-boundary',
  },
  DELETE_AFTER_CUTOVER: {
    disposition: PHASE3A_WRITER_DISPOSITIONS.RETIRED,
    enforcement: 'cutover-retirement-sentinel',
  },
  JUSTIFIED_NON_PUBLICATION: {
    disposition: PHASE3A_WRITER_DISPOSITIONS.JUSTIFIED_NON_PUBLICATION,
    enforcement: 'reviewed-non-publication-boundary',
  },
});

const DEFAULT_OUTPUT = 'context/audits/evidence/single-publication-authority-phase3a-writer-gates.json';
const PRODUCTION_GATE_CHOKEPOINTS = Object.freeze([
  ['src/queue.js', 'configurePublicationWriterGateRuntime({'],
  ['src/canonical-ref-publisher.js', "writerSite: 'canonical-ref-publisher:publishCanonicalCommit'"],
  ['src/finalization-publish.js', "writerSite: 'finalization-publish:executePublication'"],
  ['src/worktree-run-integration.js', "writerSite: 'worktree-run-integration:recordIntegrationPush'"],
  ['src/queue.js', "writerSite: 'queue:setVerdict:shipped'"],
]);

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  return value ?? null;
}

function reviewedEntry(entry) {
  const mapping = REVIEWED_PHASE0_MAPPING[entry.targetDisposition];
  if (!mapping) throw new Error(`${entry.id} has no explicit Phase 3A mapping for ${entry.targetDisposition || 'UNREVIEWED'}`);
  return stableValue({
    siteId: entry.id,
    file: entry.file,
    enclosingSymbol: entry.enclosingSymbol,
    mutationClass: entry.mutationClass,
    primitive: entry.primitive,
    signature: entry.signature,
    semanticOrdinal: entry.semanticOrdinal,
    phase0Disposition: entry.targetDisposition,
    disposition: mapping.disposition,
    enforcement: mapping.enforcement,
    legacyModeResult: 'legacy_permit',
    futureAuthorityResult: mapping.disposition === PHASE3A_WRITER_DISPOSITIONS.SINGLE_PUBLICATION_AUTHORITY
      ? 'authority_permit'
      : mapping.disposition === PHASE3A_WRITER_DISPOSITIONS.PROPOSAL_ONLY
        ? 'proposal_only'
        : null,
    canAdvanceGit: entry.canAdvanceGit === true,
    canPush: entry.canPush === true,
    canTerminalize: entry.canTerminalize === true,
    phase0BypassedSerializedQueue: entry.bypassesSerializedPublicationQueue === true,
    rationale: entry.rationale,
    verificationOwner: entry.verificationOwner,
  });
}

export async function buildPhase3AWriterGateManifest({ root = process.cwd(), census = null } = {}) {
  const current = census || buildPublicationAuthorityCensus({ root });
  if (!current.guard?.passed) throw new Error(`Phase 0 census is not review-complete: ${(current.guard?.errors || []).join('; ')}`);
  if (current.entries.length < 200) throw new Error(`Phase 3A requires all 200 baseline reviewed sites; found only ${current.entries.length}`);
  return {
    schemaVersion: 1,
    source: 'Phase 0 reviewed semantic dispositions; no new site is auto-classified',
    baselineReviewedSiteCount: 200,
    reviewedSiteCount: current.entries.length,
    allowedDispositions: Object.values(PHASE3A_WRITER_DISPOSITIONS),
    modePolicy: {
      phase3a: 'all configured non-canary lanes are explicit legacy and receive only one-use legacy permits',
      paused: 'all publication mutation is refused',
      authority: 'only single_publication_authority entries can receive an authority permit; every other retained writer is proposal or projection only',
      fallback: 'identity, storage, workspace, or authority failure never returns a legacy permit',
      transition: 'a new generation is refused until every consumed permit in the current generation has an immutable completion record',
    },
    productionGateChokepoints: PRODUCTION_GATE_CHOKEPOINTS.map(([file, marker]) => ({ file, marker })),
    entries: current.entries.map(reviewedEntry).sort((left, right) => left.siteId.localeCompare(right.siteId)),
  };
}

function semanticFingerprint(entry) {
  return JSON.stringify([
    entry.file,
    entry.enclosingSymbol,
    entry.mutationClass,
    entry.primitive,
    entry.signature,
    Number(entry.semanticOrdinal),
  ]);
}

export async function validatePhase3AWriterGateManifest({ root = process.cwd(), census = null, manifest = null, manifestPath = DEFAULT_OUTPUT } = {}) {
  const current = census || buildPublicationAuthorityCensus({ root });
  const reviewed = manifest || JSON.parse(readFileSync(resolve(root, manifestPath), 'utf8'));
  const expected = await buildPhase3AWriterGateManifest({ root, census: current });
  const errors = [];
  if (!current.guard?.passed) errors.push(...(current.guard?.errors || ['Phase 0 census guard failed']));
  if (current.entries.length < 200) errors.push(`current census contains ${current.entries.length}, fewer than the 200-site baseline`);
  if (!Array.isArray(reviewed?.entries)) errors.push('writer-gate manifest entries must be an array');
  const rows = Array.isArray(reviewed?.entries) ? reviewed.entries : [];
  if (rows.length !== current.entries.length) errors.push(`writer-gate manifest contains ${rows.length}, expected current census count ${current.entries.length}`);
  const ids = new Set();
  for (const row of rows) {
    if (!row?.siteId || ids.has(row.siteId)) errors.push(`writer-gate manifest has missing or duplicate site identity ${row?.siteId || '(missing)'}`);
    ids.add(row?.siteId);
  }
  const expectedById = new Map(expected.entries.map(entry => [entry.siteId, entry]));
  const reviewedById = new Map(rows.map(entry => [entry.siteId, entry]));
  for (const [siteId, required] of expectedById) {
    const actual = reviewedById.get(siteId);
    if (!actual) {
      errors.push(`${siteId} is missing from the Phase 3A writer gate`);
      continue;
    }
    if (semanticFingerprint(actual) !== semanticFingerprint(required)) errors.push(`${siteId} was reclassified or its semantic identity changed`);
    for (const field of ['phase0Disposition', 'disposition', 'enforcement', 'legacyModeResult', 'futureAuthorityResult']) {
      if ((actual[field] ?? null) !== (required[field] ?? null)) errors.push(`${siteId} has an unreviewed ${field} change`);
    }
    if (!Object.values(PHASE3A_WRITER_DISPOSITIONS).includes(actual.disposition)) errors.push(`${siteId} has no resolved Phase 3A disposition`);
    if (!actual.enforcement || /bypass|direct-mutation/i.test(actual.enforcement)) errors.push(`${siteId} can bypass the central gate`);
  }
  for (const siteId of reviewedById.keys()) {
    if (!expectedById.has(siteId)) errors.push(`${siteId} is a new or stale writer not present in the current reviewed census`);
  }
  for (const [file, marker] of PRODUCTION_GATE_CHOKEPOINTS) {
    const source = readFileSync(resolve(root, file), 'utf8');
    if (!source.includes(marker)) errors.push(`${file} bypasses the required central production gate chokepoint ${marker}`);
  }
  return {
    ok: errors.length === 0,
    reviewedSiteCount: rows.length,
    currentSiteCount: current.entries.length,
    mutationBypassCount: errors.filter(error => /bypass/i.test(error)).length,
    errors,
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const root = process.cwd();
  const output = resolve(root, DEFAULT_OUTPUT);
  if (args.has('--write')) {
    const manifest = await buildPhase3AWriterGateManifest({ root });
    writeFileSync(output, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }
  const result = await validatePhase3AWriterGateManifest({ root });
  if (args.has('--json')) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else process.stdout.write(result.ok
    ? `PASS: ${result.reviewedSiteCount} publication writer sites have one reviewed fail-closed disposition.\n`
    : `FAIL: ${result.errors.join('\n')}\n`);
  if (!result.ok) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await main();
