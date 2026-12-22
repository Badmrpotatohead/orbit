export function isRemotePublishVerified({ publish, attributedCommit } = {}) {
  const claimedCommit = String(attributedCommit || '').trim().toLowerCase();
  const publishedCommit = String(publish?.commit || '').trim().toLowerCase();
  const commitMatches = claimedCommit.length >= 7
    && publishedCommit.length >= 7
    && (claimedCommit.startsWith(publishedCommit) || publishedCommit.startsWith(claimedCommit));
  const reconciliation = publish?.reconciliationConfirmation;
  const reconciledUpstream = reconciliation?.confirmed === true
    && ['upstream-ancestry', 'upstream-patch-equivalence'].includes(reconciliation?.source)
    && String(reconciliation?.commit || '').trim().toLowerCase() === publishedCommit;
  return (publish?.state === 'SHIPPED'
      && publish?.upstream?.fetchOk === true
      && publish?.upstream?.containsCommit === true
      && commitMatches)
    || (publish?.state === 'SHIPPED' && reconciledUpstream && commitMatches);
}
