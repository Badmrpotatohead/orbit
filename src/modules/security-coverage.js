// Shared browser/server evidence contract for scanners, source egress and rendered status.
// No credential values belong in this public state.
export function vaultCoverageState(input) {
  const entriesValid = Array.isArray(input?.entries) && input.entries.every(entry =>
    typeof (typeof entry === 'string' ? entry : entry?.value) === 'string'
    && (typeof entry === 'string' ? entry : entry.value).length >= 8);
  const status = input?.status === 'ready' && entriesValid ? 'ready'
    : input?.status === 'limited' ? 'limited' : 'unavailable';
  return { status, complete: status === 'ready', reason: status === 'ready' ? null
    : typeof input?.reason === 'string' && input.reason ? input.reason
      : 'Vault matching is unavailable or incomplete; dependent source review was withheld.' };
}

export function securityCoverageGaps(run, coverage = []) {
  const projects = run?.projects?.map(item => typeof item === 'string' ? item : item.project_id || item.project)
    || run?.scope?.projectIds || [];
  const profile = run?.scope?.profile || run?.profile || 'standard';
  const required = profile === 'full' ? ['full'] : ['secrets', 'vault', 'dependencies', 'sast', 'surfaces', 'config'];
  if (profile === 'deep') required.push('deep');
  const gaps = [];
  if (!projects.length) gaps.push({ scanner: 'secrets', path: '.', status: 'gap', reason: 'Stored project coverage is missing.' });
  for (const project of projects) {
    const rows = coverage.filter(row => row.project === project || (!row.project && projects.length === 1));
    for (const scanner of required) {
      if (!rows.some(row => row.scanner === scanner && ['scanned', 'not_applicable'].includes(row.status)
        && row.scanned !== false && !/cancelled|withheld|unavailable|incomplete/i.test(row.reason || ''))) {
        gaps.push({ project, scanner, path: '.', status: 'gap', reason: 'Required scanner coverage was not recorded.' });
      }
    }
    if (profile === 'history' && !rows.some(row => row.scanner === 'secrets' && row.path === 'history' && row.status === 'scanned')) {
      gaps.push({ project, scanner: 'secrets', path: 'history', status: 'gap', reason: 'History coverage was not recorded.' });
    }
  }
  return gaps;
}

export function hasSecurityCoverageGap(run, coverage = []) {
  return securityCoverageGaps(run, coverage).length > 0 || coverage.some(row =>
    !['scanned', 'not_applicable'].includes(row.status) || row.scanned === false
    || /cancelled|withheld|unavailable|incomplete/i.test(row.reason || ''));
}

export function withholdSecuritySourceEvidence(result) {
  return { ...result, findings: (result.findings || []).map(finding => ({ ...finding,
    occurrences: (finding.occurrences || []).map(({ evidence, ...location }) => ({ ...location, evidence: '[Source evidence withheld: incomplete Vault coverage]' })),
    ...(['sast', 'deep', 'surfaces'].includes(finding.scanner) ? { title: 'Code finding requires source review',
      impact: 'Source evidence is withheld until complete Vault matching is available.', details: null,
      remediation: { supportedTransform: ['innerHTML-to-textContent', 'remove-sensitive-console'].includes(finding.remediation?.supportedTransform) ? finding.remediation.supportedTransform : undefined,
        mechanical: finding.remediation?.mechanical === true, risk: finding.remediation?.risk === 'low' ? 'low' : undefined } } : {}),
  })) };
}
