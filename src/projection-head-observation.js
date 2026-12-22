export function projectionHeadNeedsRebuild({ slug, head, observedHeads, scheduledHeads }) {
  if (!slug || !head) return false;
  if (observedHeads.get(slug) === head) return false;
  if (scheduledHeads.get(slug) === head) return false;
  return true;
}
