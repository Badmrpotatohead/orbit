// Version-pinned ASVS context for deterministic Security findings.
//
// This is reference metadata only. It does not assess a control, produce a
// score, or imply that the project has completed an ASVS review.
import { readFileSync } from 'node:fs';
export const ASVS_VERSION = '5.0.0';
export const ASVS_SOURCE_URL = 'https://raw.githubusercontent.com/OWASP/ASVS/v5.0.0/5.0/docs_en/OWASP_Application_Security_Verification_Standard_5.0.0_en.csv';

// The complete, version-pinned OWASP catalog is shipped locally under its
// CC-BY-SA-4.0 license. No network request is needed to review a control.
const catalog = JSON.parse(readFileSync(new URL('./data/asvs-5.0.0.json', import.meta.url), 'utf8'));
const catalogById = new Map(catalog.controls.map(control => [control.controlId, Object.freeze(control)]));
export function getSecurityChecklistControl(id) { return catalogById.get(id) || null; }
export function getSecurityChecklistCatalog({ level = 1 } = {}) {
  if (![1, 2, 3].includes(level)) throw new Error('Choose checklist level 1, 2, or 3.');
  return {
    standard: catalog.standard, version: ASVS_VERSION, source: ASVS_SOURCE_URL,
    license: catalog.license, sourceSha256: catalog.sourceSha256, level,
    controls: catalog.controls.filter(control => control.level <= level).map(control => ({ ...control })),
    note: 'This checklist records your review evidence. Automated findings do not pass controls, and recorded evidence is not a certification.',
  };
}

const CONTROLS = Object.freeze({
  'V1.3.1': Object.freeze({
    chapter: 'Encoding and Sanitization', section: 'Sanitization',
    title: 'Untrusted HTML is sanitized',
    manualEvidence: 'Review every untrusted HTML path and the sanitizer configuration, then run context-specific rendering tests. A pattern match alone cannot establish that sanitization is complete.',
  }),
  'V1.3.2': Object.freeze({
    chapter: 'Encoding and Sanitization', section: 'Sanitization',
    title: 'Dynamic code execution is avoided or safely constrained',
    manualEvidence: 'Review all dynamic execution paths and prove that untrusted input cannot reach them. A finding identifies a syntactic use and does not establish exploitability or a safe alternative.',
  }),
  'V13.3.1': Object.freeze({
    chapter: 'Configuration', section: 'Secret Management',
    title: 'Secrets are managed outside source and build artifacts',
    manualEvidence: 'Verify the secret store, access controls, destruction process, and build outputs. A source finding cannot verify vault configuration or historical artifact exposure.',
  }),
  'V13.3.4': Object.freeze({
    chapter: 'Configuration', section: 'Secret Management',
    title: 'Secrets expire and are rotated on a documented schedule',
    manualEvidence: 'Review the documented rotation schedule and provider rotation or revocation record for this credential. Code removal does not prove that the old credential was revoked.',
  }),
  'V15.2.1': Object.freeze({
    chapter: 'Secure Coding and Architecture', section: 'Security Architecture and Dependencies',
    title: 'Components meet documented vulnerability remediation timeframes',
    manualEvidence: 'Compare the advisory, affected version, and the project remediation policy or deadline. A dependency audit result does not establish the policy timeframe or its fulfilment.',
  }),
});

const RULE_CONTROLS = Object.freeze({
  secret: Object.freeze(['V13.3.1', 'V13.3.4']),
  cve: Object.freeze(['V15.2.1']),
  'orbit.security.eval': Object.freeze(['V1.3.2']),
  'orbit.security.innerhtml': Object.freeze(['V1.3.1']),
});

function reference(controlId) {
  const control = CONTROLS[controlId];
  return {
    id: `v${ASVS_VERSION}-${controlId.slice(1)}`,
    controlId,
    url: ASVS_SOURCE_URL,
    chapter: control.chapter,
    section: control.section,
    title: control.title,
    status: 'unassessed',
    manualEvidence: control.manualEvidence,
  };
}

function controlsFor(finding = {}) {
  const type = typeof finding.type === 'string' ? finding.type : '';
  const ruleId = typeof finding.ruleId === 'string' ? finding.ruleId : typeof finding.rule_id === 'string' ? finding.rule_id : '';
  const ids = RULE_CONTROLS[ruleId] || RULE_CONTROLS[type] || [];
  return ids.map(reference);
}

export function getChecklistForFinding(finding = {}) {
  const references = controlsFor(finding);
  return {
    standard: 'OWASP Application Security Verification Standard',
    version: ASVS_VERSION,
    source: ASVS_SOURCE_URL,
    status: 'unassessed',
    references,
    note: references.length
      ? 'Reference mapping only. No control is marked passed; manual evidence is required.'
      : 'No deterministic ASVS mapping is registered for this rule. Manual review is required where applicable.',
  };
}

export const checklistForFinding = getChecklistForFinding;

export const securityChecklistInternals = Object.freeze({
  controlsFor,
  ruleControls: RULE_CONTROLS,
  controls: CONTROLS,
});
