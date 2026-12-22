/**
 * Parse a coordinator prompt to extract phases and subtasks for direct decomposition.
 * Returns null if the prompt doesn't have clearly parseable phases/subtasks.
 * @param {string} content
 * @returns {{ title: string, subtasks: Array<{title:string, prompt:string, phase:number, files_touched:string[], depends_on:number[]}>, warnings: Array<object> }|null}
 */
export function parseCoordinatorPrompt(content) {
  if (!content) return null;

  const lines = content.split(/\r?\n/);

  let title = '';
  for (const line of lines.slice(0, 6)) {
    const t = line.trim();
    if (t && !/^(coordinator|complexity|model|depends_on|auto_approved)\s*:/i.test(t)) {
      title = t.replace(/^\[.*?\]\s*/, '').slice(0, 80);
      break;
    }
  }

  const phaseHeaderRe = /^#{1,3}\s+(?:Phase|Part|Stage)\s+(\d+)/i;
  // Optional `[after: Subtask N, Subtask M]` annotations express dependencies
  // inside a phase. They are converted to zero-based plan indices after every
  // heading has been collected, then resolved to durable subtask IDs on insert.
  const subtaskHeaderRe = /^(?:\*{1,2}|#{1,4}\s*)(?:Subtask|Task|Step|Item)\s+(\d+)\s*[\u2014\-\u2013:]\s*(.+?)(?:\*{1,2})?$/i;

  let currentPhaseNum = 1;
  let currentSubtaskTitle = null;
  let currentSubtaskNumber = null;
  let currentBody = [];
  const subtasks = [];
  const warnings = [];
  let sawPhaseHeader = false;

  const sanitizeBody = (s) => String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  const sanitizeTitle = (s) => String(s).replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();

  const flushSubtask = () => {
    if (currentSubtaskTitle === null) { currentBody = []; return; }
    const cleanTitle = sanitizeTitle(currentSubtaskTitle);
    if (!cleanTitle) {
      warnings.push({ kind: 'empty-subtask-title', phase: currentPhaseNum });
      currentSubtaskTitle = null;
      currentBody = [];
      return;
    }
    const bodyJoined = currentBody.join('\n').replace(/\s+$/, '');
    const cleanBody = sanitizeBody(bodyJoined).trim() || cleanTitle;
    subtasks.push({
      title: cleanTitle,
      prompt: cleanBody,
      phase: currentPhaseNum,
      files_touched: [],
      depends_on: Array.isArray(currentSubtaskNumber) ? currentSubtaskNumber : [],
    });
    currentSubtaskTitle = null;
    currentSubtaskNumber = null;
    currentBody = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();

    const phaseMatch = phaseHeaderRe.exec(trimmed);
    if (phaseMatch) {
      flushSubtask();
      sawPhaseHeader = true;
      currentPhaseNum = parseInt(phaseMatch[1], 10);
      continue;
    }

    const subtaskMatch = subtaskHeaderRe.exec(trimmed);
    if (subtaskMatch) {
      flushSubtask();
      currentSubtaskNumber = Number(subtaskMatch[1]);
      const rawTitle = subtaskMatch[2].replace(/\*+$/, '').trim();
      const annotation = /\s*\[after:\s*([^\]]+)\]\s*$/i.exec(rawTitle);
      currentSubtaskTitle = annotation ? rawTitle.slice(0, annotation.index).trim() : rawTitle;
      // Temporarily keep the heading number followed by referenced heading
      // numbers. This preserves forward references until all headings exist.
      currentSubtaskNumber = annotation
        ? [currentSubtaskNumber, ...[...annotation[1].matchAll(/(?:subtask|task|step|item)\s+(\d+)/ig)].map(m => Number(m[1]))]
        : [currentSubtaskNumber];
      continue;
    }

    if (currentSubtaskTitle !== null) {
      currentBody.push(line);
    }
  }
  flushSubtask();

  if (!sawPhaseHeader || subtasks.length === 0) return null;

  const headingToIndex = new Map();
  for (let i = 0; i < subtasks.length; i++) {
    const raw = subtasks[i].depends_on;
    const heading = Array.isArray(raw) ? raw[0] : null;
    const key = `${subtasks[i].phase}:${heading}`;
    if (Number.isInteger(heading) && !headingToIndex.has(key)) headingToIndex.set(key, i);
  }
  for (let i = 0; i < subtasks.length; i++) {
    const raw = subtasks[i].depends_on;
    const refs = Array.isArray(raw) ? raw.slice(1) : [];
    subtasks[i].depends_on = [...new Set(refs.map(n => headingToIndex.get(`${subtasks[i].phase}:${n}`)).filter(n => Number.isInteger(n) && n !== i))];
  }

  const result = { title: title || 'Coordinator', subtasks, warnings };

  try {
    JSON.parse(JSON.stringify(result));
  } catch {
    return null;
  }

  return result;
}
