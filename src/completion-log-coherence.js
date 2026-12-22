const HEADING_RE = /^#{1,4}\s+(?:(?:PROMPT\s*)?#\S+|COORDINATOR\b)[^\n]*(?:\n|$)/gim;

function field(block, name) {
  return new RegExp(`^\\*\\*${name}:\\*\\*\\s*(.*)$`, 'im').exec(String(block || ''))?.[1]?.trim() || '';
}

function completionBlocks(content) {
  const text = String(content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const matches = Array.from(text.matchAll(HEADING_RE));
  const occurrences = new Map();
  return matches.map((match, index) => {
    const heading = match[0].trim().toLowerCase();
    const occurrence = (occurrences.get(heading) || 0) + 1;
    occurrences.set(heading, occurrence);
    return {
      key: `${heading}\0${occurrence}`,
      block: text.slice(match.index, matches[index + 1]?.index ?? text.length).trim(),
    };
  });
}

export function completionLogStatusValue(block) {
  return field(block, 'Status');
}

export function isCuratedNotGreenCompletionBlock(block) {
  const status = completionLogStatusValue(block);
  return /\b(?:superseded|failed|partial|cancelled|canceled|rejected|needs\s+input|evidence\s+incomplete|evidence\s+conflict)\b/i.test(status);
}

function notesExplicitlyRejectGreen(notes) {
  return /(?:\bnot\s+(?:a\s+)?(?:green|shipped|production[- ]approval)(?:\s+claim)?\b|\bretained\s+as\s+failed\b|\blater\s+prompts?\s+superseded\b|\b(?:this\s+)?(?:entry|prompt|pin|verdict)\s+(?:was\s+|is\s+)?(?:rejected|superseded)\b)/i.test(notes);
}

function notesExplicitlyClaimGreen(notes) {
  return /\b(?:this\s+)?(?:entry|prompt|work|verdict)\s+(?:is|was)\s+(?:shipped|green|production[- ]approved)\b/i.test(notes);
}

export function assertCompletionLogBlockCoherent(block) {
  const status = completionLogStatusValue(block);
  const notes = field(block, 'Notes');
  if (!status || !notes) return true;
  const green = /(?:✅|\bshipped\b|\bgreen\b)/i.test(status);
  const notGreen = isCuratedNotGreenCompletionBlock(block);
  const contradiction = (green && notesExplicitlyRejectGreen(notes))
    || (notGreen && notesExplicitlyClaimGreen(notes));
  if (!contradiction) return true;
  const error = new Error(`Completion-log Status and Notes contradict each other: status=${JSON.stringify(status)}`);
  error.code = 'ERR_COMPLETION_LOG_STATUS_NOTES_CONTRADICTION';
  throw error;
}

export function assertCompletionLogStatusNotesCoherent(content, { previousContent = null } = {}) {
  const previous = new Map(completionBlocks(previousContent).map(item => [item.key, item.block]));
  for (const item of completionBlocks(content)) {
    if (previous.get(item.key) === item.block) continue;
    assertCompletionLogBlockCoherent(item.block);
  }
  return true;
}

export const __completionLogCoherenceInternals = {
  completionBlocks,
  notesExplicitlyClaimGreen,
  notesExplicitlyRejectGreen,
};
