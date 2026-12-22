// Compatibility exports for callers predating #6173. The implementation lives
// exclusively in completion-report-integrity.js, the completion-report contract
// single source of truth.
export {
  applyPromptVerificationVerdictGate,
  evaluatePromptVerification,
  extractPromptVerificationItems,
} from './completion-report-integrity.js';
