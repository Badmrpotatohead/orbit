// Projection only: durable completion beats a stale live entry. Old mobile
// pipelines misclassified a notes refusal as failed verification; retain that
// recorded verification result while presenting the actual publication hold.
export function projectDispatchBuild(row, live = row?.live) {
  if (!row) return row;
  const finished = !!(row.finished_at || row.ended_at);
  const awaitingNotes = finished && row.upload_outcome !== 'upload-completed'
    && (row.upload_outcome === 'awaiting-notes'
      || (row.upload_outcome === 'upload-failed'
        && /(?:no trustworthy source range.*no approved notes|release notes.*(?:approv|required)|approved.*(?:notes|What to Test))/i.test(row.upload_message || '')));
  return {
    ...row,
    id: String(row.id ?? row.buildId ?? ''),
    status: awaitingNotes ? 'awaiting-notes' : row.status,
    status_message: awaitingNotes ? 'Artifact built; awaiting source-linked, approved release notes.' : row.status_message,
    live: finished ? { ...live, running: false } : live,
  };
}
