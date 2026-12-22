import vm from 'node:vm';
import { readFileSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import * as terminal from '../../src/terminal-reason.js';
import * as cards from '../../src/terminal-card-evidence.js';
import { completionReportIntegrity } from '../../src/completion-report-integrity.js';
import { resolveDisplayedOutcome } from '../../src/displayed-outcome.js';
import { canonicalManualTerminalHeadline } from '../../src/completion-summary-resolver.js';
import { completionVerdictForRow, COMPLETION_VERDICT_SOURCES } from '../../src/completion-verdict-authority.js';
import { attachResultProcessEvidence } from '../../src/queue-finalization.js';
import { applyClaimIntegrity } from '../../src/terminal-reason.js';

export function serverFunction(source, name) {
  const start = source.search(new RegExp(`^  (?:async )?function ${name}\\(`, 'm'));
  if (start < 0) throw new Error(`Missing ${name}`);
  const end = source.indexOf('\n  }', start) + 4;
  return source.slice(start, end);
}

export function enrichmentHarness(overrides = {}, source = readFileSync('src/server.js', 'utf8')) {
  const context = vm.createContext({
    ...terminal, ...cards, completionReportIntegrity, resolveDisplayedOutcome,
    canonicalManualTerminalHeadline, COMPLETION_VERDICT_SOURCES,
    resolveVerdict: row => completionVerdictForRow(row).verdict,
    attachResultProcessEvidence, applyClaimIntegrity, fs, fsp: fs, join,
    PTY_PROVISIONAL_STATUS: 'verifying',
    config: { projects: { orbit: { path: process.cwd() } } },
    _reachableFromHeadSet: async () => new Set(),
    _commitInReachableSet: (set, hash) => set.has(hash),
    _commitReachableFromHead: () => false,
    readPromptLogByNumber: async () => null,
    ...overrides,
  });
  const names = ['_machineStatusFromDisplay', '_isProvisionalWorkNotCommittedReason',
    '_provisionalInProgressReason', '_attachTerminalReasons', '_attachTerminalCardEvidence',
    '_completionCheckSeverity', '_cleanCompletionCheck', '_completionCheckPromptKey',
    '_semanticDiffCheckFromRow', '_presenceCheckSummary', '_presenceCheckFromRecord',
    '_combineCompletionChecks', '_latestSemanticDiffChecks', '_latestPresenceChecks',
    '_latestAiChecksOff', '_aiChecksOffCheck',
    '_attachCompletionChecks', '_attachCompletionAgentLogAvailability'];
  // #8581 helpers exist only in sources that carry the AI access gate; the
  // pre-#8581 baseline fixture is replayed without them.
  const optional = new Set(['_latestAiChecksOff', '_aiChecksOffCheck']);
  const present = name => source.search(new RegExp(`^  (?:async )?function ${name}\\(`, 'm')) >= 0;
  vm.runInContext(names.filter(name => !optional.has(name) || present(name)).map(name => serverFunction(source, name)).join('\n'), context);
  return context;
}
