// Shared indexed-scorecard agreement primitive. It intentionally knows
// nothing about media, prose, humans, or models; callers supply the indexed
// verdict collections and retain ownership of their source-specific labels.
export function computeScorecardAgreement(leftItems = [], rightItems = [], {
  indexKey = 'index',
  verdictKey = 'verdict',
} = {}) {
  const rightByIndex = new Map((rightItems || []).map((item) => [item?.[indexKey], item?.[verdictKey]]));
  const items = (leftItems || []).filter((item) => rightByIndex.has(item?.[indexKey])).map((item) => {
    const index = item[indexKey];
    const leftVerdict = item[verdictKey];
    const rightVerdict = rightByIndex.get(index);
    return {
      index,
      leftVerdict,
      rightVerdict,
      agreement: leftVerdict === rightVerdict ? 'agree' : 'disagree',
    };
  });
  const agreed = items.filter((item) => item.agreement === 'agree').length;
  return {
    items,
    compared: items.length,
    agreed,
    agreementRate: items.length ? agreed / items.length : null,
  };
}
