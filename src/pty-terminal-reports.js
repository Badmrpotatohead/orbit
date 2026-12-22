// #8547 — bytes a terminal EMULATOR produces by itself, as opposed to keystrokes a
// person typed. xterm answers device queries and reports focus changes through the
// same onData channel as the keyboard, so attaching, refocusing or resizing a CLI
// pane makes the renderer emit them. They are replies to the emulator's own host, not
// input to the agent: they must never be written to the agent's PTY, and they must
// never count as "the person answered" for a parked question.

// Focus in/out (CSI I / CSI O), device attributes (CSI ? .. c, CSI > .. c), cursor
// position reports (CSI r;c R), DECRPM mode reports (CSI ? n;m $ y), window-size
// reports (CSI 8/4/9 ; .. t), OSC replies (colour queries) and DCS replies.
const TERMINAL_REPORT_RE = new RegExp(
  '^(?:'
  + '\\x1b\\[[IO]'
  + '|\\x1b\\[[?>=]?[\\d;]*c'
  + '|\\x1b\\[\\d+;\\d+R'
  + '|\\x1b\\[\\?[\\d;]*\\$y'
  + '|\\x1b\\[\\d+(?:;\\d+)*t'
  + '|\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)'
  + '|\\x1bP[^\\x1b]*\\x1b\\\\'
  + ')+$',
);

/** True when `data` is made up only of emulator-generated reports. */
export function isTerminalReport(data) {
  if (typeof data !== 'string' || !data) return false;
  return TERMINAL_REPORT_RE.test(data);
}
