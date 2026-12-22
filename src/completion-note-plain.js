// Plain-code completion note built from a commit's changed-file list. This is the
// only path: the model-written diff summary (qa_check) was removed.
export function buildPlainCompletionNote(status, files) {
  const word = /fail/i.test(status) ? 'Failed' : /partial/i.test(status) ? 'Partial' : 'Shipped';
  const list = Array.isArray(files) ? files : [];
  return `${word}. Files: ${list.length ? list.slice(0, 12).join(', ') : 'see commit'}.`;
}
