// Completion-report presentation integrity (#6170).
//
// SINGLE SOURCE OF TRUTH: completion-report integrity, including prompt
// verification-contract parsing/evaluation, lives only in this module. Verdict
// writers and every rendering surface consume the same result; they must not
// parse PASS / FAIL / NOT-RUN independently.

import { resolvePromptCommitDisplay } from './prompt-commit-display.js';

const TEMPLATE_SUMMARY = 'Implement feature X and fix bug Y.';
const TEMPLATE_COMMIT = '8a4b2c1d';
const TEMPLATE_FILES = ['src/components/Button.jsx', 'src/utils/helpers.js'];
const HASH_RE = /^[0-9a-f]{7,64}$/i;
const EMPTY_COMMIT_VALUES = new Set(['', 'none', 'n/a', 'no commit', 'no commit detected']);
const VERIFICATION_HEADING_RE = /^\s*##\s+Verification\s*#*\s*$/i;
const NEXT_SECTION_RE = /^\s*#{1,2}\s+\S/;
const LIST_ITEM_RE = /^(\s*)(?:[-*+]\s+|\d+[.)]\s+)(?:\[[ xX~-]\]\s*)?(.+?)\s*$/;
const RUN_MARKER_RE = /^\[run:\s*([^\]\r\n]+?)\]\s*(.*)$/i;
export const VERIFICATION_CONTRACT_VERSION = 1;
// #6173 reached the canonical branch while several already-running prompts were
// still settling. The contract becomes applicable to runs started after the
// last concurrent pre-contract run was integrated, not to every historical row
// merely because today's code can see a Verification section.
export const VERIFICATION_CONTRACT_EFFECTIVE_AT = '2026-08-09T19:21:38.000Z';

function text(value) {
  return value == null ? '' : String(value).replace(/\r\n?/g, '\n').trim();
}

function files(value) {
  const source = Array.isArray(value) ? value : text(value).split(',');
  return source.map(item => text(item)).filter(Boolean);
}

function terminalReason(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function commitValue(value) {
  const normalized = text(value).toLowerCase();
  return EMPTY_COMMIT_VALUES.has(normalized) ? '' : normalized;
}

function cleanVerificationText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function isVerificationScaffoldResidue(value) {
  const source = cleanVerificationText(value);
  if (!source) return false;
  return /\bPASS\s*\/\s*FAIL\s*\/\s*NOT[- ]?RUN\b/i.test(source)
    || /<\s*one-line evidence note\s*>/i.test(source)
    || /<\s*(?:item|verification item|status|outcome|result|evidence|reason|note)[^>]*>/i.test(source);
}

function verificationItemKey(value) {
  return cleanVerificationText(value)
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function extractPromptVerificationSpecs(promptText) {
  const lines = String(promptText || '').replace(/\r\n?/g, '\n').split('\n');
  const heading = lines.findIndex(line => VERIFICATION_HEADING_RE.test(line));
  if (heading < 0) return [];

  const outline = [];
  // A prompt's Verification bullet can wrap onto a following, deeper-indented
  // line (#7645). That continuation belongs to the item it wraps, not to a
  // separate unmatched line — join it in before the marker/cleanup pass below
  // so a wrapped item's full sentence is what gets keyed and compared.
  let current = null;
  for (let index = heading + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (NEXT_SECTION_RE.test(line)) break;
    if (!line.trim()) {
      current = null;
      continue;
    }
    const match = line.match(LIST_ITEM_RE);
    if (match) {
      const indentation = String(match[1] || '').replace(/\t/g, '    ').length;
      current = { indentation, item: String(match[2] || '').trim() };
      outline.push(current);
      continue;
    }
    const leadingWhitespace = (line.match(/^\s*/)?.[0] || '').replace(/\t/g, '    ').length;
    if (current && leadingWhitespace > current.indentation) {
      current.item = `${current.item} ${line.trim()}`;
    } else {
      current = null;
    }
  }
  // Markdown sub-bullets describe their nearest requirement; they are not
  // additional peer requirements. Marketing #28 turned two "tests proving:"
  // headers plus their detail bullets into 22 alleged checks. The contract is
  // the shallowest outline level: a header with children counts exactly once.
  const rootIndentation = outline.length
    ? Math.min(...outline.map(entry => entry.indentation))
    : 0;
  const items = outline
    .filter(entry => entry.indentation === rootIndentation)
    .map(entry => entry.item);
  return items.filter(Boolean).map(rawItem => {
    // The marker is intentionally fail-closed. A second `]` makes the boundary
    // ambiguous, so Orbit treats the item as observational instead of guessing
    // at a command substring. Prompt authors can move bracket-heavy logic into
    // a script and mark that script invocation explicitly.
    const marker = (rawItem.match(/\]/g) || []).length === 1 ? rawItem.match(RUN_MARKER_RE) : null;
    const item = cleanVerificationText(rawItem);
    return {
      item,
      runnable: !!marker && !!String(marker[1] || '').trim(),
      command: marker ? String(marker[1] || '').trim() : null,
      description: marker ? cleanVerificationText(marker[2]) : item,
    };
  });
}

export function extractPromptVerificationItems(promptText) {
  return extractPromptVerificationSpecs(promptText).map(spec => spec.item);
}

function normalizeVerificationStatus(value, { machine = false } = {}) {
  const normalized = String(value || '').trim().toLowerCase().replace(/[_\s]+/g, '-');
  if (normalized === 'pass') return 'pass';
  if (normalized === 'fail') return 'fail';
  if (/^not-?run$/.test(normalized)) return 'not-run';
  if (machine && normalized === 'timeout') return 'timeout';
  if (machine && /^spawn-?failure$/.test(normalized)) return 'spawn-failure';
  if (machine && /^queue-?starvation$/.test(normalized)) return 'queue-starvation';
  return null;
}

function verificationOutcomeFromObject(value, fallbackItem = '') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = cleanVerificationText(value.provenance || value.source).toLowerCase();
  const provenance = ['orbit', 'operator'].includes(source) ? source : 'agent';
  if (provenance !== 'orbit' && isVerificationScaffoldResidue(JSON.stringify(value))) return null;
  const status = normalizeVerificationStatus(value.status ?? value.outcome ?? value.result ?? value.state, {
    machine: provenance === 'orbit',
  });
  if (!status) return null;
  const rawEvidence = value.evidence ?? value.details ?? value.detail ?? value.output ?? value.note ?? value.notes;
  return {
    item: cleanVerificationText(value.item ?? value.check ?? value.name ?? value.verification ?? fallbackItem),
    status,
    evidence: provenance === 'orbit' ? String(rawEvidence || '').trim() : cleanVerificationText(rawEvidence),
    provenance,
    ...(value.checkedBy ? { checkedBy: value.checkedBy } : {}),
    ...(value.checkedAt ? { checkedAt: value.checkedAt } : {}),
    ...(value.verifyingRunId ? { verifyingRunId: value.verifyingRunId } : {}),
    ...(provenance === 'orbit' ? {
      command: String(value.command || '').trim(),
      exitCode: Number.isInteger(value.exitCode) ? value.exitCode : null,
      durationMs: Number.isFinite(Number(value.durationMs)) ? Math.max(0, Number(value.durationMs)) : null,
      outcome: cleanVerificationText(value.outcome || status),
      executed: value.executed !== false,
      output: String(value.output || ''),
      outputTruncated: value.outputTruncated === true,
    } : {}),
  };
}

function verificationOutcomeFromString(value, fallbackItem = '') {
  let line = cleanVerificationText(value)
    .replace(/^(?:[-*+•]\s+|\d+[.)]\s+)+/, '')
    .replace(/^(?:(?:verification|verify|check|item)(?:\s*#?\d+)?\s*[:.)-]\s*)+/i, '');
  if (!line) return null;
  if (isVerificationScaffoldResidue(line)) return null;

  const bracketed = line.match(/^\[(pass|fail|not[- ]?run)\]\s*(.*)$/i);
  if (bracketed) line = `${bracketed[1]} | ${bracketed[2]}`;
  const leading = line.match(/^(?:status\s*[:=]\s*)?(pass|fail|not[- ]?run)\b\s*(?:[:|—–-]+\s*)?(.*)$/i);
  const trailing = line.match(/^(.*?)\s*(?:[:|—–-]+\s*)(pass|fail|not[- ]?run)\b(?:\s*(?:[:|—–-]+\s*)(.*))?$/i);
  const status = normalizeVerificationStatus(leading?.[1] || trailing?.[2]);
  if (!status) return null;

  if (trailing && !leading) {
    return {
      item: cleanVerificationText(fallbackItem || trailing[1]),
      status,
      evidence: cleanVerificationText(trailing[3]),
      provenance: 'agent',
    };
  }
  const remainder = cleanVerificationText(leading?.[2] || trailing?.[1] || line);
  const pieces = remainder.split(/\s+(?:\||—|–)\s+|\s+-\s+/).map(cleanVerificationText).filter(Boolean);
  return {
    item: cleanVerificationText(fallbackItem || pieces.shift() || remainder),
    status,
    evidence: cleanVerificationText(pieces.join(' — ')),
    provenance: 'agent',
  };
}

function parseVerificationLines(rawText, { allowBare = false } = {}) {
  const source = String(rawText || '').replace(/\r\n?/g, '\n');
  const blocks = [...source.matchAll(/<completion_report>([\s\S]*?)<\/completion_report>/gi)];
  const scope = blocks.length ? blocks.at(-1)[1] : source;
  const outcomes = [];
  let inSection = allowBare;
  for (const rawLine of scope.split('\n')) {
    const line = rawLine.trim();
    if (/^(?:VERIFICATION|VERIFICATION[_ ]RESULTS?|CHECKS?)\s*:/i.test(line)) {
      inSection = true;
      const inline = line.replace(/^[^:]+:\s*/, '');
      const parsed = inline ? verificationOutcomeFromString(inline) : null;
      if (parsed) outcomes.push(parsed);
      continue;
    }
    if (inSection && /^[A-Z][A-Z_ ]{2,24}:/.test(line)) break;
    const parsed = inSection ? verificationOutcomeFromString(line) : null;
    if (parsed) outcomes.push(parsed);
  }
  return outcomes;
}

function collectVerificationOutcomes(value) {
  if (!value) return [];
  if (typeof value === 'string') return parseVerificationLines(value, { allowBare: true });
  if (Array.isArray(value)) {
    return value.map(entry => typeof entry === 'string'
      ? verificationOutcomeFromString(entry)
      : verificationOutcomeFromObject(entry)).filter(Boolean);
  }
  if (typeof value === 'object') {
    return Object.entries(value).map(([item, outcome]) => {
      if (typeof outcome === 'string') {
        const statusOnly = normalizeVerificationStatus(outcome);
        return statusOnly
          ? { item: cleanVerificationText(item), status: statusOnly, evidence: '' }
          : verificationOutcomeFromString(outcome, item);
      }
      return verificationOutcomeFromObject(outcome, item);
    }).filter(Boolean);
  }
  return [];
}

function reportedVerificationOutcomes(report, rawReport, specs = []) {
  const candidates = [
    report?.verification,
    report?.verificationResults,
    report?.verification_results,
    report?.checks,
    report?.VERIFICATION,
    report?.VERIFICATION_RESULTS,
  ];
  const structured = candidates.flatMap(collectVerificationOutcomes);
  // Reports cannot manufacture the operator identity or a verifying-run link.
  // Those are supplied only by the stored answer authority.
  const outcomes = (structured.length ? structured : parseVerificationLines(rawReport)).map(outcome => {
    const { checkedBy, checkedAt, verifyingRunId, ...reported } = outcome;
    return { ...reported, provenance: reported.provenance === 'orbit' ? 'orbit' : 'agent' };
  });
  const agentOrder = specs
    .filter(spec => spec?.runnable !== true)
    .map(spec => verificationItemKey(spec.item));
  const declaredIndex = new Map(agentOrder.map((key, index) => [key, index]));
  const seen = new Set();
  let priorIndex = -1;
  let invalidSequence = false;
  for (const outcome of outcomes.filter(entry => entry.provenance !== 'orbit')) {
    const key = verificationItemKey(outcome.item);
    if (!declaredIndex.has(key)) continue;
    const index = declaredIndex.get(key);
    if (seen.has(key) || index < priorIndex) invalidSequence = true;
    seen.add(key);
    priorIndex = index;
  }
  if (invalidSequence) {
    return outcomes.map(outcome => outcome.provenance === 'orbit'
      ? outcome
      : { ...outcome, contractInvalid: 'duplicate-or-reordered' });
  }
  return outcomes;
}

function verificationReportObservation(report, rawReport) {
  const structured = report?.verification
    ?? report?.verificationResults
    ?? report?.verification_results
    ?? report?.checks
    ?? report?.VERIFICATION
    ?? report?.VERIFICATION_RESULTS;
  const raw = String(rawReport || '');
  const hasRawSection = /(?:^|\n)\s*(?:VERIFICATION|VERIFICATION[_ ]RESULTS?|CHECKS?)\s*:/i.test(raw);
  const present = structured != null
    ? (typeof structured === 'string' ? structured.trim().length > 0 : true)
    : hasRawSection;
  if (!present) {
    const hasEnvelope = /<completion_report>[\s\S]*?<\/completion_report>/i.test(raw);
    if (!report && hasEnvelope) {
      return {
        present: false,
        parseFailed: true,
        diagnostic: '(completion report could not be parsed from captured terminal output)',
      };
    }
    return { present: false, diagnostic: '(no verification report content)' };
  }
  const source = structured == null ? raw : structured;
  let observed;
  try { observed = typeof source === 'string' ? source : JSON.stringify(source); } catch { observed = String(source || ''); }
  return {
    present: true,
    diagnostic: cleanVerificationText(observed).slice(0, 500) || '(verification report content was empty)',
  };
}

function outcomeForVerificationItem(item, outcomes, used) {
  const spec = typeof item === 'string' ? { item, runnable: false } : item;
  const key = verificationItemKey(spec.item);
  const matchIndex = outcomes.findIndex((outcome, index) => {
    if (used.has(index)) return false;
    if (outcome.contractInvalid) return false;
    if (spec.runnable && !['orbit', 'operator'].includes(outcome.provenance) && !outcome.verifyingRunId) return false;
    if (!spec.runnable && outcome.provenance === 'orbit') return false;
    const candidate = verificationItemKey(outcome.item);
    return candidate === key;
  });
  if (matchIndex < 0) return null;
  used.add(matchIndex);
  return outcomes[matchIndex];
}

export function verificationReviewRequiredForState(state) {
  return ['verification_failed', 'verification_unreported', 'verification_parse_failed'].includes(String(state || '').toLowerCase());
}

function evaluateVerificationItems(items, outcomes, observation = {}) {
  const used = new Set();
  const specs = items.map(item => typeof item === 'string'
    ? { item, runnable: false, command: null }
    : item);
  const checklist = specs.map(spec => {
    const outcome = outcomeForVerificationItem(spec, outcomes, used);
    const evidence = cleanVerificationText(outcome?.evidence);
    const legacyMissing = outcome && evidence.toLowerCase() === 'no outcome reported';
    const evidenceRequired = outcome && ['pass', 'not-run'].includes(outcome.status) && !evidence;
    if (!outcome || legacyMissing || evidenceRequired) {
      return {
        item: spec.item,
        ...(spec.runnable === true ? { runnable: true, command: spec.command || null } : {}),
        // An invalid or absent answer is UNANSWERED. NOT-RUN is reserved for an
        // explicit, complete agent answer that includes its reason.
        status: 'unreported',
        evidence: outcome?.status === 'pass'
          ? 'PASS requires evidence'
          : outcome?.status === 'not-run'
            ? 'NOT-RUN requires a reason'
            : 'No outcome reported',
        answered: false,
      };
    }
    return {
      item: spec.item,
      ...(spec.runnable === true ? { runnable: true, command: outcome.command || spec.command || null } : {}),
      status: outcome.status,
      evidence: outcome.evidence,
      answered: true,
      provenance: outcome.provenance || 'agent',
      ...(outcome.checkedBy ? { checkedBy: outcome.checkedBy } : {}),
      ...(outcome.checkedAt ? { checkedAt: outcome.checkedAt } : {}),
      ...(outcome.verifyingRunId ? { verifyingRunId: outcome.verifyingRunId } : {}),
      ...(outcome.provenance === 'orbit' ? {
        exitCode: outcome.exitCode,
        durationMs: outcome.durationMs,
        outcome: outcome.outcome || outcome.status,
        executed: outcome.executed !== false,
        output: outcome.output || '',
        outputTruncated: outcome.outputTruncated === true,
      } : {}),
    };
  });
  const missing = checklist.filter(item => item.answered === false);
  const failed = checklist.filter(item => item.answered && ['fail', 'timeout', 'spawn-failure', 'queue-starvation'].includes(item.status));
  const notRun = checklist.filter(item => item.answered && item.status === 'not-run');
  const state = failed.length
    ? 'verification_failed'
    : missing.length
      ? (observation.parseFailed ? 'verification_parse_failed' : 'verification_unreported')
      : notRun.length
        ? 'verification_reported'
        : 'verification_passed';
  const reportContentMissing = state === 'verification_unreported' && observation.present === false;
  return {
    required: true,
    complete: missing.length === 0,
    contractSatisfied: missing.length === 0,
    // Verification is process evidence for the operator, never a shipping gate.
    canShip: true,
    reported: outcomes.length > 0,
    state,
    reviewRequired: verificationReviewRequiredForState(state),
    severity: reportContentMissing ? 'error' : state === 'verification_unreported' || state === 'verification_parse_failed' || state === 'verification_failed' ? 'warning' : 'info',
    unreportedKind: state === 'verification_parse_failed'
      ? 'parser-loss'
      : state === 'verification_unreported' ? (reportContentMissing ? 'omitted' : 'incomplete') : null,
    reportContentMissing,
    items: checklist,
    missing,
    failed,
    notRun,
    firstFailed: failed[0] || null,
    firstUnreported: missing[0] || null,
    firstUnmet: failed[0] || missing[0] || null,
    ...(missing.length ? { parseDiagnostic: observation.diagnostic || '(verification report content was not understood)' } : {}),
  };
}

function timestampMs(value) {
  const raw = String(value || '').trim();
  if (!raw) return NaN;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(raw)
    ? `${raw.replace(' ', 'T')}${/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? '' : 'Z'}`
    : raw;
  return Date.parse(normalized);
}

function hasCompletionReport(row, reason) {
  const evidence = reason?.evidence && typeof reason.evidence === 'object' ? reason.evidence : {};
  return [
    row?.report_seen_at, row?.reportSeenAt,
    row?.report_status, row?.reportStatus,
    row?.report_summary, row?.reportSummary,
    evidence.completionReportSeenAt, evidence.reportSeenAt,
  ].some(value => String(value || '').trim()) || Array.isArray(evidence.verificationChecklist);
}

export function verificationContractApplicability(row = {}, reasonValue = null) {
  const reason = terminalReasonObject(reasonValue ?? row.terminal_reason ?? row.terminalReason) || {};
  const evidence = reason.evidence && typeof reason.evidence === 'object' ? reason.evidence : {};
  const reportProduced = hasCompletionReport(row, reason);
  if (!reportProduced) {
    return { reportProduced: false, applicable: false, predatesContract: false, runStartedAt: null };
  }

  const recordedVersion = Number(evidence.verificationContractVersion || 0);
  const runStartedAt = row.started_at ?? row.startedAt
    ?? evidence.verificationRunStartedAt
    ?? row.completed_at ?? row.completedAt
    ?? row.report_seen_at ?? row.reportSeenAt
    ?? null;
  const runMs = timestampMs(runStartedAt);
  const effectiveMs = timestampMs(VERIFICATION_CONTRACT_EFFECTIVE_AT);
  const explicitlyApplicable = recordedVersion >= VERIFICATION_CONTRACT_VERSION;
  const predatesContract = !explicitlyApplicable && (!Number.isFinite(runMs) || runMs < effectiveMs);
  return {
    reportProduced: true,
    applicable: explicitlyApplicable || !predatesContract,
    predatesContract,
    runStartedAt,
  };
}

export function normalizePreContractVerificationTerminalReason(row = {}, reasonValue = null) {
  const reason = terminalReasonObject(reasonValue ?? row.terminal_reason ?? row.terminalReason);
  if (!reason) return reasonValue;
  const applicability = verificationContractApplicability(row, reason);
  const state = text(reason.state).toUpperCase();
  if (!applicability.predatesContract || !['VERIFICATION_UNREPORTED', 'VERIFICATION_FAILED'].includes(state)) return reason;
  const evidence = reason.evidence && typeof reason.evidence === 'object' ? reason.evidence : {};
  const promptText = row.content ?? row.prompt ?? row.promptContent ?? '';
  const hasContractEvidence = extractPromptVerificationItems(promptText).length > 0
    || Array.isArray(evidence.verificationChecklist);
  if (!hasContractEvidence) return reason;
  const canonicalState = text(evidence.canonicalVerdict?.terminalState).toUpperCase();
  const storedShipped = text(row.status).toLowerCase() === 'completed'
    && text(row.report_status ?? row.reportStatus).toLowerCase() === 'shipped'
    && !!(row.commit_verified_hash ?? row.commitVerifiedHash ?? evidence.commit);
  if (!['SHIPPED', 'COMPLETED'].includes(canonicalState) && !storedShipped) return reason;
  return {
    ...reason,
    state: 'SHIPPED',
    headline: 'Shipped — verification contract was not yet in force',
    evidence: {
      ...evidence,
      verificationState: 'pre_contract',
      verificationComplete: null,
      verificationReviewRequired: false,
      verificationContractPredatesRun: true,
      verificationContractEffectiveAt: VERIFICATION_CONTRACT_EFFECTIVE_AT,
    },
  };
}

export function evaluatePromptVerification({ promptText = '', report = null, rawReport = '', executedOutcomes = [] } = {}) {
  const specs = extractPromptVerificationSpecs(promptText);
  if (specs.length === 0) {
    return {
      required: false, complete: true, contractSatisfied: true, canShip: true,
      state: null, reviewRequired: false, severity: 'info', reportContentMissing: false,
      items: [], missing: [], failed: [], notRun: [], firstUnmet: null,
    };
  }
  return evaluateVerificationItems(
    specs,
    [
      ...collectVerificationOutcomes(executedOutcomes).filter(outcome => outcome.provenance === 'orbit'),
      ...reportedVerificationOutcomes(report, rawReport, specs),
    ],
    verificationReportObservation(report, rawReport),
  );
}

function terminalReasonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value || ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function verificationContractFromRow(row, reason) {
  const evidence = reason?.evidence && typeof reason.evidence === 'object' ? reason.evidence : {};
  const recorded = Array.isArray(evidence.verificationChecklist) ? evidence.verificationChecklist : null;
  const promptText = row.content ?? row.prompt ?? row.promptContent ?? '';
  const declared = extractPromptVerificationItems(promptText);
  const applicability = verificationContractApplicability(row, reason);
  if (!applicability.reportProduced) return null;
  if (!declared.length && !recorded?.length) {
    return {
      required: false, complete: true, contractSatisfied: true, canShip: true,
      state: null, items: [], missing: [], failed: [], notRun: [], firstUnmet: null,
    };
  }
  if (applicability.predatesContract) {
    return {
      required: true, applicable: false, predatesContract: true,
      complete: true, contractSatisfied: true, canShip: true,
      state: 'pre_contract', items: [], missing: [], failed: [], notRun: [], firstUnmet: null,
      answeredCount: 0, totalCount: declared.length || recorded.length,
      summary: 'Verification: predates contract',
    };
  }
  const items = declared.length ? extractPromptVerificationSpecs(promptText) : recorded.map(item => ({
    item: cleanVerificationText(item?.item),
    runnable: item?.runnable === true,
    command: cleanVerificationText(item?.command) || null,
  })).filter(item => item.item);
  const evaluation = evaluateVerificationItems(items, collectVerificationOutcomes(recorded || []), {
    present: evidence.verificationParseDiagnostic !== '(no verification report content)',
    diagnostic: evidence.verificationParseDiagnostic || '(stored checklist)',
  });
  const answeredCount = evaluation.items.filter(item => item.answered).length;
  const needsOperatorCount = evaluation.items.length - answeredCount;
  return {
    ...evaluation,
    applicable: true,
    predatesContract: false,
    answeredCount,
    checkedCount: answeredCount,
    needsOperatorCount,
    totalCount: evaluation.items.length,
    summary: `Verification: ${answeredCount} of ${evaluation.items.length} checked${needsOperatorCount ? `, ${needsOperatorCount} need${needsOperatorCount === 1 ? 's' : ''} you` : ''}`,
    reviewRequired: typeof evidence.verificationReviewRequired === 'boolean'
      ? evidence.verificationReviewRequired
      : verificationReviewRequiredForState(evaluation.state),
    accepted: evidence.verificationAccepted === true,
  };
}

export function applyPromptVerificationVerdictGate({
  verdict,
  promptText = '',
  terminalReason: incomingTerminalReason = null,
  existingTerminalReason = null,
  report = null,
  rawReport = '',
} = {}) {
  if (String(verdict || '').toLowerCase() !== 'shipped') return { verdict, terminalReason: incomingTerminalReason, gated: false };
  const promptItems = extractPromptVerificationSpecs(promptText);
  if (promptItems.length === 0) return { verdict, terminalReason: incomingTerminalReason, gated: false };

  const incoming = terminalReasonObject(incomingTerminalReason);
  const existing = terminalReasonObject(existingTerminalReason);
  // Settlement can run more than once. Stored answers are durable evidence and
  // therefore take precedence; a later report may fill only an unanswered gap.
  // Read both reasons because a fresh incoming reason commonly has no checklist
  // while the existing reason already carries answers from an earlier pass.
  const recordedOutcomes = [existing, incoming].flatMap(reason => {
    const checklist = reason?.evidence?.verificationChecklist;
    return Array.isArray(checklist) ? collectVerificationOutcomes(checklist) : [];
  });
  const evaluation = evaluateVerificationItems(
    promptItems,
    [...recordedOutcomes, ...reportedVerificationOutcomes(report, rawReport, promptItems)],
    verificationReportObservation(report, rawReport),
  );
  const base = incoming || existing || {};
  const evidence = {
    ...(base.evidence || {}),
    verificationChecklist: evaluation.items,
    verificationComplete: evaluation.complete,
    verificationState: evaluation.state,
    verificationReviewRequired: verificationReviewRequiredForState(evaluation.state),
    verificationContractVersion: VERIFICATION_CONTRACT_VERSION,
    verificationContractEffectiveAt: VERIFICATION_CONTRACT_EFFECTIVE_AT,
    ...(evaluation.parseDiagnostic ? { verificationParseDiagnostic: evaluation.parseDiagnostic } : {}),
  };

  if (evaluation.state === 'verification_failed') {
    return {
      verdict, gated: false, checklist: evaluation.items,
      firstUnmet: evaluation.firstFailed, verificationState: evaluation.state,
      terminalReason: {
        ...base,
        evidence: {
          ...evidence,
          verificationReviewRequired: verificationReviewRequiredForState(evaluation.state),
          verificationAdvisory: true,
          verificationAdvisoryReason: 'failed verification is recorded evidence and does not block shipping',
        },
      },
    };
  }
  if (evaluation.state === 'verification_unreported') {
    // #6190 — unanswered verification is intentionally advisory until Orbit's
    // own executor is demonstrably answering runnable items in production.
    // Re-enabling a ship block here must be a deliberate change made only after
    // that precondition is met; keep recording the checklist and review signal.
    return {
      verdict, gated: false, checklist: evaluation.items,
      firstUnreported: evaluation.firstUnreported, verificationState: evaluation.state,
      terminalReason: {
        ...base,
        headline: evaluation.reportContentMissing
          ? `Shipped with verification omitted — ${evaluation.missing.length} unanswered`
          : `Shipped with verification incomplete — ${evaluation.missing.length} unanswered`,
        evidence: {
          ...evidence,
          verificationUnreportedKind: evaluation.unreportedKind,
          verificationSeverity: evaluation.severity,
          verificationAdvisory: true,
          verificationAdvisoryReason: 'unanswered verification does not block a git-supported verdict',
        },
      },
    };
  }
  return {
    verdict, gated: false, checklist: evaluation.items,
    verificationState: evaluation.state,
    terminalReason: { ...base, evidence },
  };
}

export function isBracketScaffoldOnlyCompletionNote(value) {
  const valueText = text(value);
  if (!valueText || !/\[[^\]]*\]/.test(valueText)) return false;
  return valueText
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/["'“”‘’]+/g, ' ')
    .replace(/[\s.,;:—–\-|/]+/g, ' ')
    .trim().length === 0;
}

export function detectCompletionReportTemplateResidue(value, report = {}) {
  const summary = text(value || report.summary || report.SUMMARY);
  const structuredSummary = text(report.summary ?? report.SUMMARY);
  const detectionText = [summary, structuredSummary].filter(Boolean).join('\n');
  const normalizedSummary = (structuredSummary || summary).replace(/\s+/g, ' ');
  const reportCommit = commitValue(report.commit ?? report.COMMIT);
  const reportFiles = files(report.filesChanged ?? report.files ?? report.FILES);
  const exactTemplate = normalizedSummary === TEMPLATE_SUMMARY
    && reportCommit === TEMPLATE_COMMIT
    && reportFiles.length === TEMPLATE_FILES.length
    && reportFiles.every((file, index) => file === TEMPLATE_FILES[index]);
  const reasons = [];
  if (exactTemplate) reasons.push('exact-template-values');
  if (/(?:^|\n)\s*(?:SUMMARY:\s*)?Implement\s+feature X and fix bug Y\.?(?:\s|$)/i.test(detectionText)) reasons.push('example-summary');
  if (/^(?:SUMMARY:\s*)?Implemented feature X\.?$/i.test(detectionText.trim())) reasons.push('example-feature-placeholder');
  if (/(?:^|\n)\s*\(?Replace this with\b/im.test(detectionText)) reasons.push('replace-instruction');
  if (/(?:^|\n)\s*[\[(]?Write exactly one of\b/im.test(detectionText)
      || /\[\s*Shipped\s*\|\s*Partial\s*\|\s*Failed\s*\]/i.test(detectionText)) reasons.push('status-instruction');
  if (/^\[?\s*caveats,\s*follow-?ups,\s*known issues\b/i.test(detectionText)) reasons.push('notes-instruction');
  if (/(?:^|\n)\s*[\[(][^\]\)\n]*(?:no brackets|comma-separated list of files|input\/output tokens)[^\]\)\n]*[\])]/im.test(detectionText)) {
    reasons.push('bracketed-instruction');
  }
  if (isBracketScaffoldOnlyCompletionNote(detectionText)) reasons.push('bracket-only-scaffold');
  return { templateResidue: reasons.length > 0, reasons: [...new Set(reasons)] };
}

export function isCompletionReportTemplateResidue(value, report = {}) {
  return detectCompletionReportTemplateResidue(value, report).templateResidue;
}

// Compatibility boundary for parsers that reject the complete example report.
export function isExactCompletionReportTemplate(fields = {}) {
  if (!fields || typeof fields !== 'object') return false;
  const summary = text(fields.summary ?? fields.SUMMARY).replace(/\s+/g, ' ');
  const commit = commitValue(fields.commit ?? fields.COMMIT);
  const changedFiles = files(fields.filesChanged ?? fields.files ?? fields.FILES);
  return summary === TEMPLATE_SUMMARY
    && commit === TEMPLATE_COMMIT
    && changedFiles.length === TEMPLATE_FILES.length
    && changedFiles.every((file, index) => file === TEMPLATE_FILES[index]);
}

/**
 * Build the one presentation-only integrity annotation consumed by pipeline,
 * completion history, Needs You, and mobile. This never changes row truth.
 */
export function completionReportIntegrity(row = {}) {
  const storedReason = terminalReason(row.terminal_reason ?? row.terminalReason);
  const reason = normalizePreContractVerificationTerminalReason(row, storedReason) || storedReason;
  const summary = text(row.report_summary ?? row.reportSummary);
  const template = detectCompletionReportTemplateResidue(summary);
  const reportedCommit = commitValue(row.reported_commit_hash ?? row.reportedCommitHash);
  const verifiedCommit = commitValue(row.commit_verified_hash ?? row.commitVerifiedHash);
  const verdictSource = text(row.verdict_source ?? row.verdictSource).toLowerCase();
  const state = text(reason.state).toUpperCase();
  const evidence = reason.evidence && typeof reason.evidence === 'object' ? reason.evidence : {};
  const storedResolution = row.reported_commit_resolves
    ?? row.reportedCommitResolves
    ?? evidence.reportedCommitResolves
    ?? evidence.reported_commit_resolves;
  // This terminal state is written only after reported-commit adjudication asks
  // git for the exact object twice. Treat that durable evidence as a negative
  // resolution result; a generic failure/mismatch is never enough.
  const explicitResolution = storedResolution ?? (
    state === 'REPORTED_COMMIT_NOT_FOUND'
      && text(evidence.source).toLowerCase() === 'reported_commit_adjudication'
      ? false
      : null
  );
  const commitDisplay = resolvePromptCommitDisplay({
    ...row,
    reportedCommitResolves: explicitResolution,
  });
  const commitMismatch = commitDisplay.provenance?.differsFromVerified === true;
  const commitUnresolved = !!reportedCommit && (
    !HASH_RE.test(reportedCommit)
    || commitDisplay.provenance?.resolution === 'missing'
  );
  const verdictInferred = verdictSource === 'inferred' && state === 'VERIFICATION_UNREPORTED';
  const verificationContract = verificationContractFromRow(row, reason);
  // #6178's canonical report-produced predicate is also the presentation gate
  // for result-only panels. Consumers must not recreate a weaker "has run"
  // guess from status, commits, or timestamps.
  const reportProduced = hasCompletionReport(row, reason);
  const issues = [];

  if (template.templateResidue) {
    issues.push({
      code: 'template-summary',
      message: 'The stored summary is report-template residue, so Orbit hid it instead of presenting it as agent notes.',
    });
  }
  if (commitUnresolved) {
    issues.push({
      code: 'reported-commit-unresolved',
      message: `The agent-reported commit ${reportedCommit.slice(0, 12)} did not resolve to a verified git object.`,
    });
  }
  if (verdictInferred) {
    issues.push({
      code: 'verdict-inferred',
      message: 'Orbit inferred the verdict from git because the agent did not report verification.',
    });
  }
  if (verificationContract?.state === 'verification_unreported') {
    issues.push({
      code: 'verification-unanswered',
      message: verificationContract.reportContentMissing
        ? `Mandatory VERIFICATION was omitted; ${verificationContract.missing.length} item${verificationContract.missing.length === 1 ? '' : 's'} went unanswered.`
        : `Verification was incomplete; ${verificationContract.missing.length} item${verificationContract.missing.length === 1 ? '' : 's'} went unanswered.`,
    });
  } else if (verificationContract?.state === 'verification_failed') {
    issues.push({
      code: 'verification-failed',
      message: `Verification failed: ${verificationContract.failed.map(item => item.item).join('; ')}.`,
    });
  }

  const flagged = issues.length > 0;
  const contractBlocksShip = verificationContract?.applicable === true
    && verificationContract.state === 'verification_failed';
  const presentationIssues = issues.filter(issue => issue.code !== 'verification-failed'
    && !(issue.code === 'verification-unanswered' && verificationContract?.reviewRequired !== true)
    && !(contractBlocksShip && issue.code === 'verdict-inferred'));
  const displayWarning = presentationIssues.length > 0;
  return {
    flagged,
    reportProduced,
    displayWarning,
    marker: flagged
      ? ((template.templateResidue || verdictInferred || verificationContract?.state === 'verification_unreported') ? 'Agent report missing' : 'Report integrity warning')
      : null,
    headline: flagged
      ? (verificationContract?.state === 'verification_unreported'
          ? (verificationContract.reportContentMissing
              ? 'Mandatory verification omitted — operator review required'
              : 'Verification incomplete — operator review required')
          : verificationContract?.state === 'verification_failed'
            ? 'Verification failed — not shipped'
            : verdictInferred
              ? 'Completion report missing — verdict inferred from git'
              : 'Completion report needs review')
      : null,
    presentationHeadline: displayWarning
      ? (verificationContract?.state === 'verification_unreported'
          ? (verificationContract.reportContentMissing
              ? 'Mandatory verification omitted'
              : 'Verification incomplete')
          : 'Completion report needs review')
      : null,
    safeSummary: template.templateResidue ? null : (summary || null),
    templateResidue: template.templateResidue,
    templateReasons: template.reasons,
    commitMismatch,
    commitUnresolved,
    verdictInferred,
    reportedCommit: reportedCommit || null,
    verifiedCommit: verifiedCommit || null,
    verificationContract,
    suppressConflictingStatus: contractBlocksShip,
    presentationIssues,
    issues,
  };
}
