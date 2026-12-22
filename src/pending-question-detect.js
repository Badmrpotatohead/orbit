// Category 7 of the terminal-verdict audit: an agent blocking on its own question is
// invisible to Orbit.
//
// The needs-input subsystem is built and correct end to end — `awaiting_input` /
// `needs_input` statuses exist, `finalize-recon.js` maps a pending question to
// `needs_input` rather than `failed`, force-cancel gates on those statuses, and
// `convergence-gate.js` counts them as active. All of it keys off `needs_input_question`,
// and the ONLY writer of that column is the pre-launch clean-worktree gate. There is no
// runtime writer at all. This module is that writer's detector.
//
// BLC #1008 asked whether to delete a row it had accidentally written to a PRODUCTION
// database, and was killed at 180 s with `needsInput: {pending: false, question: null}`.
// The agent's safety gate functioned and the tooling discarded it.

// The prompt is only actionable if it is the CURRENT screen state. A selection footer
// further up is a question the agent already answered, and resurrecting it would block a
// run on a decision that has already been made.
const FOOTER_SEARCH_LINES = 15;

// Both halves are required. "Enter to select" alone appears in help text and in the
// agent's own prose; the pairing with an explicit cancel affordance is what distinguishes a
// live blocking selector.
const FOOTER_RE = /Enter to select|Press enter to confirm/i;
const FOOTER_CANCEL_RE = /Esc to cancel|Arrow keys to navigate|esc to go back/i;

const OPTION_RE = /^\s*(?:❯|>)?\s*(\d+)\.\s+(\S.*)$/;
const SELECTED_RE = /^\s*(?:❯|>)\s*\d+\.\s/;
const SEPARATOR_RE = /^[\s─━—–_=]*$/;

// A single option is a confirmation, not a choice, and far more likely to be prose that
// happens to start with "1. ". Two is the floor for a real selector.
const MIN_OPTIONS = 2;

const MAX_QUESTION_LINES = 12;
const MAX_QUESTION_CHARS = 2000;

function isSeparator(line) {
  return SEPARATOR_RE.test(line);
}

/**
 * Detect an interactive prompt the agent is currently blocked on, from a RENDERED screen.
 *
 * Must be given rendered text, not raw PTY bytes — see terminal-screen-render.js. The
 * markers are painted with cursor positioning like everything else in the TUI, so a
 * stripped transcript scrambles them exactly as it scrambles a completion report.
 *
 * Returns `{ question, options, selected }` or `null`. Deliberately biased toward missing a
 * real prompt over inventing one: a false positive parks a finished run in `needs_input`
 * and waits for an operator answer that will never come, which is a worse failure than the
 * one being fixed.
 */
export function detectPendingQuestion(renderedScreen) {
  const text = String(renderedScreen ?? '');
  if (!text) return null;
  const lines = text.split('\n');

  // 1. The footer must be live — within the last few lines of the current screen.
  let footer = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - FOOTER_SEARCH_LINES); i--) {
    if (FOOTER_RE.test(lines[i]) && FOOTER_CANCEL_RE.test(lines[i])) { footer = i; break; }
  }
  if (footer < 0) return null;

  // 2. Collect the numbered options above it. Stop at the first run of lines that is
  //    neither an option nor an option's continuation, so the scan cannot wander up into
  //    unrelated output.
  const options = [];
  let firstOptionLine = -1;
  let gap = 0;
  for (let i = footer - 1; i >= 0; i--) {
    const line = lines[i];
    const match = line.match(OPTION_RE);
    if (match) {
      options.push({ number: Number(match[1]), label: match[2].trim(), selected: SELECTED_RE.test(line) });
      firstOptionLine = i;
      gap = 0;
      continue;
    }
    if (!line.trim() || isSeparator(line) || /^\s{4,}\S/.test(line)) {
      // Blank lines, rules and indented option descriptions sit between options.
      if (++gap > 4) break;
      continue;
    }
    break;
  }
  if (options.length < MIN_OPTIONS || firstOptionLine < 0) return null;
  options.reverse();

  // 3. The question is the prose immediately above the first option.
  const questionLines = [];
  for (let i = firstOptionLine - 1; i >= 0 && questionLines.length < MAX_QUESTION_LINES; i--) {
    const line = lines[i];
    if (isSeparator(line)) {
      if (questionLines.length) break;   // the rule above the question block
      continue;
    }
    if (!line.trim()) {
      if (questionLines.length) break;
      continue;
    }
    questionLines.push(line.trim());
  }
  questionLines.reverse();

  const question = questionLines.join(' ').replace(/\s+/g, ' ').trim().slice(0, MAX_QUESTION_CHARS);
  if (!question) return null;

  return {
    question,
    options: options.map(o => ({ number: o.number, label: o.label })),
    selected: options.find(o => o.selected)?.number ?? null,
  };
}
