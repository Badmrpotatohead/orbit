export class CounterContaminationError extends Error {
  constructor({ project, assigned, expected, reason = null }) {
    const suffix = reason ? ` (${reason})` : '';
    super(`CounterContaminationError: project ${project} assigned prompt #${assigned}, expected #${expected}${suffix}`);
    this.name = 'CounterContaminationError';
    this.code = 'COUNTER_CONTAMINATION';
    this.project = project;
    this.assigned = String(assigned);
    this.expected = String(expected);
    this.reason = reason;
  }
}

export function parsePromptNumberLabel(n) {
  if (typeof n === 'number' && Number.isFinite(n)) return { base: n, suffix: '' };
  if (typeof n === 'string') {
    const m = n.match(/^(\d+)([a-z]*)$/);
    if (m) return { base: parseInt(m[1], 10), suffix: m[2] || '' };
  }
  return null;
}

export function getExpectedNextPromptNumber(logNums, activeNums = new Set()) {
  const parsed = [...logNums, ...activeNums].map(parsePromptNumberLabel).filter(Boolean);
  if (parsed.length === 0) return 1;
  return Math.max(...parsed.map(p => p.base)) + 1;
}

export function validatePromptSequence({ project, assigned, expected, allowSuffix = false, reason = null }) {
  const parsed = parsePromptNumberLabel(assigned);
  const expectedParsed = parsePromptNumberLabel(expected);
  if (!parsed || parsed.suffix || !expectedParsed || expectedParsed.suffix) {
    if (allowSuffix && parsed?.suffix) return;
    throw new CounterContaminationError({ project, assigned, expected, reason: reason || 'non-integer prompt number' });
  }
  if (parsed.base !== expectedParsed.base) {
    throw new CounterContaminationError({ project, assigned, expected, reason });
  }
}

export function parsePromptNumberFromContent(content) {
  const match = (content || '').match(/Prompt\s*#(\d+[a-z]*)/i);
  return match ? match[1].toLowerCase() : null;
}

function _firstPromptTitleLineIndex(content) {
  const lines = String(content || '').split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const trimmed = lines[index].trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('<!--') || trimmed.endsWith('-->')) continue;
    if (/^[-=*_]{3,}$/.test(trimmed)) continue;
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) continue;
    if (trimmed.startsWith('[AUTO-INJECTED]')) continue;
    return index;
  }
  return -1;
}

function _escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Rewrites the prompt's own `#<label>` title reference to an Orbit-issued
// relabel (dispatch suffix #6263, retry-successor label). Moved verbatim from
// queue.js suffixClaimedPromptInTransaction so the approval authority can
// prove a relabel changed nothing but this reference.
export function relabelPromptTitle(content, oldLabel, newLabel) {
  const titlePattern = new RegExp(`((?:PROMPT\\s*)?#)${_escapeRegExp(String(oldLabel))}(?![a-z\\d~])`, 'i');
  return String(content || '').replace(titlePattern, `$1${newLabel}`);
}

export function extractSubmittedPromptLabel(content) {
  const firstNonEmptyLine = String(content || '').split(/\r?\n/).find(line => line.trim());
  if (!firstNonEmptyLine) return null;

  const match = firstNonEmptyLine.match(/\bPrompt\s*#(\d+[a-z]*|NEXT)(?![A-Za-z0-9_])/i);
  if (!match) return null;
  return match[1].toUpperCase() === 'NEXT' ? 'NEXT' : match[1].toLowerCase();
}

export function applyPromptNumberToContent(content, promptNumber) {
  const candidate = String(promptNumber);
  const lines = String(content || '').split(/\r?\n/);
  const firstIdx = _firstPromptTitleLineIndex(content);
  if (firstIdx < 0) return `Prompt #${candidate}`;

  const line = lines[firstIdx];
  // Routing declarations are not titles. Keep their values intact for the
  // launch router and insert the assigned title before the declaration.
  if (/^\s*(?:complexity|model|audit|depends_on|coordinator)\s*:/i.test(line)) {
    lines.splice(firstIdx, 0, `Prompt #${candidate}`);
    return lines.join('\n');
  }
  const leadingTitleRe = /^(\s*(?:\[[^\]]+\]\s*)?(?:Prompt\s*)?#)(\d+[a-z]*|NEXT|next)\b(?=\s*(?:[—–:-]|$))/i;
  if (!leadingTitleRe.test(line)) {
    const tag = line.match(/^(\s*\[[^\]]+\]\s*)/);
    const title = tag ? line.slice(tag[0].length).trim() : line.trim();
    lines[firstIdx] = tag
      ? `${tag[1]}Prompt #${candidate} — ${title}`
      : `Prompt #${candidate} — ${title}`;
    return lines.join('\n');
  }

  lines[firstIdx] = line.replace(leadingTitleRe, `$1${candidate}`);
  // A prior queue stamp could have left a second number in the same title
  // lead-in. Remove only that immediately-adjacent duplicate; references later
  // in the title/body (for example "re-run of #5676") remain untouched.
  const candidateRe = _escapeRegExp(candidate);
  const duplicateLeadInRe = new RegExp(
    `(\\bPrompt\\s*#${candidateRe}\\s*[—–:-]\\s*)#\\d+[a-z]*\\s*[—–:-]\\s*`,
    'i',
  );
  lines[firstIdx] = lines[firstIdx].replace(duplicateLeadInRe, '$1');
  return lines.join('\n');
}

export function chooseNextPromptNumber(logNums, activeNums, queueNums) {
  const parseNum = parsePromptNumberLabel;

  const toKey = ({ base, suffix }) => `${base}${suffix}`;

  const logParsed = [...logNums].map(parseNum).filter(Boolean);
  const activeParsed = [...activeNums].map(parseNum).filter(Boolean);
  const queueParsed = [...queueNums].map(parseNum).filter(Boolean);

  const activeKeys = new Set([...activeParsed, ...queueParsed].map(toKey));
  const takenKeys = new Set([...logParsed, ...activeParsed, ...queueParsed].map(toKey));
  const logBases = new Set(logParsed.map(p => p.base));
  const activeBases = new Set(activeParsed.map(p => p.base));

  const baselineBases = [...logBases, ...activeBases];
  const maxBase = baselineBases.length > 0 ? Math.max(...baselineBases) : 0;
  const candidateBase = maxBase + 1;

  if (!activeKeys.has(`${candidateBase}`)) return candidateBase;

  let nextBase = candidateBase + 1;
  while (takenKeys.has(`${nextBase}`) || activeKeys.has(`${nextBase}`)) {
    nextBase++;
  }
  return nextBase;
}

export function choosePromptNumberSuffix(base, takenNums) {
  const parseNum = parsePromptNumberLabel;

  const parsedBase = parseNum(base);
  if (!parsedBase || parsedBase.suffix) {
    throw new Error(`Cannot assign prompt number suffix for invalid base: ${base}`);
  }

  const takenKeys = new Set([...takenNums].map(parseNum).filter(Boolean).map(({ base: b, suffix }) => `${b}${suffix}`));
  if (!takenKeys.has(`${parsedBase.base}`)) {
    throw new Error(`Cannot assign prompt number suffix because ${parsedBase.base} is not taken`);
  }

  const SUFFIXES = 'abcdefghijklmnopqrstuvwxyz';
  for (const ch of SUFFIXES) {
    const key = `${parsedBase.base}${ch}`;
    if (!takenKeys.has(key)) return key;
  }

  throw new Error(`Could not assign prompt number suffix for ${parsedBase.base}: suffix range exhausted`);
}
