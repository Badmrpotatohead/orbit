// The launch attempt UUID is generated offline and retained in
// prompt_launch_attempts even after prompts.launch_attempt_id is cleared.
export const RUN_ID_TRAILER = 'Orbit-Run-Id';
const RUN_ID_SEPARATOR = '\x1d';
export const RUN_ID_GIT_FORMAT = '%(trailers:key=Orbit-Run-Id,valueonly,separator=%x1d,unfold=true)';
export const RUN_ID_SQL = `(SELECT json_group_array(attempt.launch_attempt_id)
  FROM prompt_launch_attempts attempt WHERE attempt.queue_row_id = prompts.id) AS launch_attempt_ids`;

export function parseRunIds(field) {
  const value = String(field ?? '');
  return value ? [...new Set(value.split(RUN_ID_SEPARATOR).map(id => id.trim().toLowerCase()))] : [];
}

export function withRunTrailer(message, ...ids) {
  const trailers = runTrailerLines(ids);
  return trailers.length ? `${message.trimEnd()}\n\n${trailers.join('\n')}` : message;
}

function runTrailerLines(ids) {
  return [...new Set(ids.flat().filter(id => typeof id === 'string' && id.trim() && !/[\r\n\0]/.test(id)))]
    .map(id => `${RUN_ID_TRAILER}: ${id}`);
}

export function runTrailerArgs(...ids) {
  return runTrailerLines(ids).flatMap(trailer => ['--trailer', trailer]);
}

export function indexRunIds(rows, numberForRow) {
  const index = new Map();
  for (const row of rows) {
    if (!row.launch_attempt_ids && !row.launch_attempt_id) continue;
    const number = numberForRow(row);
    if (!number) continue;
    const attempts = row.launch_attempt_ids ? JSON.parse(row.launch_attempt_ids) : [];
    for (const id of [...attempts, row.launch_attempt_id]) {
      if (!id) continue;
      const key = id.toLowerCase();
      const existing = index.get(key);
      index.set(key, existing && existing.row?.id !== row.id ? { number: null, row: null } : existing || { number, row });
    }
  }
  return index;
}

export function resolveRunAttribution(runIds, runIndex, subjectNumber) {
  if (!runIds?.length) return { number: subjectNumber, row: null, conflict: null };
  if (runIds.length !== 1) {
    return { conflict: 'Commit has multiple distinct Orbit-Run-Id trailers.' };
  }
  const match = runIndex.get(runIds[0]);
  if (!match?.number) {
    return { conflict: 'Commit has an Orbit-Run-Id that does not identify a unique local run.' };
  }
  if (subjectNumber && subjectNumber !== match.number) {
    return { conflict: `Orbit-Run-Id resolves to #${match.number} and the subject resolves to #${subjectNumber}.` };
  }
  return { ...match, conflict: null };
}
