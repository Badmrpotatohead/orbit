// Orbit demo mode — CLI session attach + transcript replay. Owner: CLI workstream.
//
// Makes the dashboard's CLI views show a live coding-agent session with no server:
//
//   GET  /agent/processes                                 session inventory (one entry per replayed session)
//   GET  /agent/sessions/:slug/:sessionId/lifecycle       lifecycle authority (live | completed)
//   WS   /agent/terminal?session=ID                       PTY attach: {type:'data'|'heartbeat'|'exit'|'error'} frames
//   SSE  /agent/logs/:slug/stream?session=ID              recorded replay (cli-finished-screen) for ended sessions
//   GET  /api/queue/:id/live-message-status, POST .../amend   the "Message Agent" dock
//   WS   /terminal                                        plain shell drawer (scripted replay, nothing is executed)
//
// The dashboard attaches a running session (inventory entry with _ptyMode + running) over
// /agent/terminal and paints the raw ANSI stream into xterm; the Transcript tab is derived
// from the same bytes. Everything is synthetic: output is rendered from scripts in
// cli/transcripts.js, typed input is echoed and answered with a "(demo)" notice.
//
// Public API (see demo/README.md):
//   __demo.cli.startSession({ sessionId, project, queueRowId, promptNumber, description, transcript? })
//   __demo.cli.endSession(sessionId, { verdict })        -> Promise (fast-forwards any unplayed output first)
(() => {
  'use strict';
  const demo = window.__demo;
  if (!demo) return;

  // ── small helpers ────────────────────────────────────────────────────────
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  const byteLen = (s) => { try { return new TextEncoder().encode(s).length; } catch { return s.length; } };
  function hash32(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619) >>> 0;
    return h >>> 0;
  }
  function rng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function uuidFrom(seedStr) {
    const r = rng(hash32(seedStr));
    const hex = (n) => Array.from({ length: n }, () => Math.floor(r() * 16).toString(16)).join('');
    return `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
  }

  // ── ANSI palette (Claude Code / Codex dark themes) ───────────────────────
  const R = '\x1b[0m', B = '\x1b[1m', D = '\x1b[2m', STRIKE = '\x1b[9m';
  const CORAL = '\x1b[38;2;217;119;87m';
  const GREEN = '\x1b[38;2;78;186;101m';
  const RED = '\x1b[38;2;255;107;128m';
  const YELLOW = '\x1b[38;2;255;193;7m';
  const CYAN = '\x1b[38;2;86;182;194m';
  const GRAY = '\x1b[38;2;136;136;136m';
  const ADD_BG = '\x1b[48;2;26;70;38m\x1b[38;2;214;245;220m';
  const DEL_BG = '\x1b[48;2;88;34;42m\x1b[38;2;250;218;222m';
  const ADD_FG = '\x1b[38;2;104;205;125m';
  const DEL_FG = '\x1b[38;2;255;120;140m';
  const NL = '\r\n';

  const editCounts = (step) => ({ add: step.diff.filter((x) => x[1] === '+').length, del: step.diff.filter((x) => x[1] === '-').length });
  const toneColor = (tone) => (tone === 'ok' ? GREEN : tone === 'bad' ? RED : tone === 'dim' ? D : '');

  // ── text layout ──────────────────────────────────────────────────────────
  function wrapLines(text, width) {
    const out = [];
    for (const para of String(text).split('\n')) {
      if (!para.trim()) { out.push(''); continue; }
      const lead = (para.match(/^\s*/) || [''])[0];
      const bullet = /^\s*[\u2022*-]\s/.test(para);
      const hang = ' '.repeat(lead.length + (bullet ? 2 : 0));
      const words = para.trim().split(/\s+/);
      let line = lead;
      let first = true;
      const w = Math.max(20, width);
      for (const word of words) {
        const candidate = line.trim().length ? `${line} ${word}` : `${line}${word}`;
        if (candidate.length > w && line.trim().length) {
          out.push(line);
          line = hang + word;
        } else {
          line = candidate;
        }
        first = false;
      }
      if (!first || line.trim()) out.push(line);
    }
    return out;
  }
  const trunc = (s, n) => (s.length > n ? `${s.slice(0, Math.max(1, n - 1))}\u2026` : s);
  const boxLine = (inner, w, color) => `${color}\u2502${R} ${inner}${' '.repeat(Math.max(0, w - 4 - visLen(inner)))} ${color}\u2502${R}`;
  const visLen = (s) => s.replace(/\x1b\[[0-9;]*m/g, '').length;
  const usable = (ctx) => clamp((ctx.cols || 90), 30, 112) - 2;

  // ── renderers: step -> [{ w: msBefore, d: data }] ────────────────────────
  // ctx: { cols, prompt, cwd, slug, runner, model, modelLabel, elapsedMs, state }
  const claude = {
    prompt: `${CORAL}>${R} `,
    banner(ctx) {
      const w = clamp(usable(ctx), 34, 60);
      const c = CORAL;
      const l = [
        `${c}\u256d${'\u2500'.repeat(w - 2)}\u256e${R}`,
        boxLine(`${c}\u273b${R} ${B}Welcome to Claude Code!${R}`, w, c),
        boxLine('', w, c),
        boxLine(`${D}  /help for help, /status for your current setup${R}`, w, c),
        boxLine('', w, c),
        boxLine(`${D}  cwd: ${trunc(ctx.cwd, w - 12)}${R}`, w, c),
        boxLine(`${D}  model: ${ctx.modelLabel}${R}`, w, c),
        `${c}\u2570${'\u2500'.repeat(w - 2)}\u256f${R}`,
      ];
      return [{ w: 0, d: l.join(NL) + NL + NL }];
    },
    user(ctx) {
      const lines = wrapLines(ctx.prompt, usable(ctx) - 2);
      return [{ w: 0, d: lines.map((t, i) => `${i === 0 ? `${CORAL}>${R} ` : '  '}${t}`).join(NL) + NL + NL }];
    },
    say(step, ctx) {
      const lines = wrapLines(step.text, usable(ctx) - 2);
      return lines.map((t, i) => ({ w: i === 0 ? 0 : 120 + Math.min(260, t.length * 3), d: `${i === 0 ? `${B}\u25cf${R} ` : '  '}${t}${NL}${i === lines.length - 1 ? NL : ''}` }));
    },
    tool(step, ctx) {
      const head = wrapLines(`${step.name}(${step.arg})`, usable(ctx) - 2);
      const hd = head.map((t, i) => (i === 0 ? `${GREEN}\u25cf${R} ${B}${t.slice(0, step.name.length)}${R}${t.slice(step.name.length)}` : `  ${t}`)).join(NL) + NL;
      const exp = step.name === 'Read' ? ` ${D}(ctrl+r to expand)${R}` : '';
      return [{ w: 0, d: hd }, { w: 380, d: `  ${D}\u23bf${R}  ${D}${step.result}${R}${exp}${NL}${NL}` }];
    },
    edit(step, ctx) {
      const { add, del } = editCounts(step);
      const name = step.create ? 'Write' : 'Update';
      const summary = step.create
        ? `Wrote ${add} line${add === 1 ? '' : 's'} to ${step.file}`
        : `Updated ${step.file} with ${[add && `${add} addition${add === 1 ? '' : 's'}`, del && `${del} removal${del === 1 ? '' : 's'}`].filter(Boolean).join(' and ') || 'no changes'}`;
      const out = [{ w: 0, d: `${GREEN}\u25cf${R} ${B}${name}${R}(${step.file})${NL}` }];
      out.push({ w: 650, d: `  ${D}\u23bf${R}  ${summary}${NL}` });
      const nw = String(Math.max(...step.diff.map((x) => x[0]))).length;
      const maxText = usable(ctx) - nw - 10;
      const textW = Math.min(maxText, Math.max(...step.diff.map((x) => x[2].length)) + 1);
      step.diff.forEach(([n, sign, text], i) => {
        const body = trunc(text, maxText);
        const pad = ' '.repeat(Math.max(0, textW - body.length));
        const num = `${D}${String(n).padStart(nw)}${R}`;
        let line;
        if (sign === '+') line = `${num} ${ADD_BG}+ ${body}${pad}${R}`;
        else if (sign === '-') line = `${num} ${DEL_BG}- ${body}${pad}${R}`;
        else line = `${num} ${D}  ${body}${R}`;
        out.push({ w: i === 0 ? 180 : 55, d: `      ${line}${NL}${i === step.diff.length - 1 ? NL : ''}` });
      });
      return out;
    },
    todo(step) {
      const rows = step.items.map(([st, text], i) => {
        const mark = st === 'done' ? `${D}\u2612${R}` : st === 'active' ? `${B}\u2610${R}` : '\u2610';
        const body = st === 'done' ? `${D}${STRIKE}${text}${R}` : st === 'active' ? `${B}${text}${R}` : text;
        return `${i === 0 ? `  ${D}\u23bf${R}  ` : '     '}${mark} ${body}`;
      });
      return [{ w: 0, d: `${GREEN}\u25cf${R} ${B}Update Todos${R}${NL}` }, { w: 260, d: rows.join(NL) + NL + NL }];
    },
    bash(step, ctx) {
      const hasErr = step.ok === false;
      const head = wrapLines(`Bash(${step.cmd})`, usable(ctx) - 2);
      const hd = head.map((t, i) => (i === 0 ? `${hasErr ? RED : GREEN}\u25cf${R} ${B}Bash${R}${t.slice(4)}` : `  ${t}`)).join(NL) + NL;
      const out = [{ w: 0, d: hd }];
      const lines = [];
      if (hasErr) lines.push(['Error: Exit code 1', 'bad']);
      lines.push(...(step.out || []));
      if (!lines.length) lines.push(['(No content)', 'dim']);
      const shown = lines.slice(0, 11);
      shown.forEach(([text, tone], i) => {
        const pre = i === 0 ? `  ${D}\u23bf${R}  ` : '     ';
        out.push({ w: i === 0 ? (step.runMs ?? 1300) : (step.lineMs ?? 140), d: `${pre}${toneColor(tone)}${trunc(text, usable(ctx) - 6)}${tone ? R : ''}${NL}` });
      });
      if (lines.length > shown.length) out.push({ w: 120, d: `     ${D}\u2026 +${lines.length - shown.length} lines (ctrl+r to expand)${R}${NL}` });
      out.push({ w: 60, d: NL });
      return out;
    },
    done(step, ctx) {
      const lines = wrapLines(step.text, usable(ctx) - 2);
      const out = lines.map((t, i) => ({ w: i === 0 ? 0 : 110, d: `${i === 0 ? `${B}\u25cf${R} ` : '  '}${t}${NL}` }));
      const secs = Math.max(1, Math.round((ctx.elapsedMs || 0) / 1000));
      out.push({ w: 300, d: `${NL}${D}\u273b Worked for ${secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`}${R}${NL}${NL}` });
      return out;
    },
  };

  const codex = {
    prompt: `${B}\u203a${R} `,
    banner(ctx) {
      const w = clamp(usable(ctx), 34, 58);
      const c = GRAY;
      const l = [
        `${c}\u256d${'\u2500'.repeat(w - 2)}\u256e${R}`,
        boxLine(`${B}>_ OpenAI Codex${R}`, w, c),
        boxLine('', w, c),
        boxLine(`${D}model:${R}     ${ctx.modelLabel}   ${D}/model to change${R}`, w, c),
        boxLine(`${D}directory:${R} ${trunc(ctx.cwd, w - 16)}`, w, c),
        `${c}\u2570${'\u2500'.repeat(w - 2)}\u256f${R}`,
      ];
      return [{ w: 0, d: l.join(NL) + NL + NL }];
    },
    user(ctx) {
      const lines = wrapLines(ctx.prompt, usable(ctx) - 2);
      return [{ w: 0, d: lines.map((t, i) => `${i === 0 ? `${B}\u203a${R} ` : '  '}${t}`).join(NL) + NL + NL }];
    },
    say(step, ctx) {
      ctx.state.explore = false;
      const lines = wrapLines(step.text, usable(ctx) - 2);
      return lines.map((t, i) => ({ w: i === 0 ? 0 : 130 + Math.min(260, t.length * 3), d: `${i === 0 ? `${D}\u2022${R} ` : '  '}${t}${NL}${i === lines.length - 1 ? NL : ''}` }));
    },
    tool(step, ctx) {
      const label = { Grep: 'Search', Glob: 'List', Read: 'Read', Search: 'Search' }[step.name] || step.name;
      const first = !ctx.state.explore;
      ctx.state.explore = true;
      const arg = trunc(step.arg, usable(ctx) - 12);
      const head = first ? `${D}\u2022${R} ${B}Explored${R}${NL}  ${D}\u2514${R} ` : '    ';
      return [{ w: 0, d: `${head}${label} ${D}${arg}${R}${NL}` }];
    },
    edit(step, ctx) {
      ctx.state.explore = false;
      const { add, del } = editCounts(step);
      const verb = step.create ? 'Added' : 'Edited';
      const out = [{ w: 0, d: `${D}\u2022${R} ${B}${verb}${R} ${step.file} ${ADD_FG}(+${add}${R} ${DEL_FG}-${del})${R}${NL}` }];
      const nw = String(Math.max(...step.diff.map((x) => x[0]))).length;
      const maxText = usable(ctx) - nw - 9;
      step.diff.forEach(([n, sign, text], i) => {
        const num = `${D}${String(n).padStart(nw)}${R}`;
        const body = trunc(text, maxText);
        const line = sign === '+' ? `${num} ${ADD_FG}+ ${body}${R}` : sign === '-' ? `${num} ${DEL_FG}- ${body}${R}` : `${num} ${D}  ${body}${R}`;
        out.push({ w: i === 0 ? 420 : 50, d: `    ${line}${NL}${i === step.diff.length - 1 ? NL : ''}` });
      });
      return out;
    },
    todo(step, ctx) {
      ctx.state.explore = false;
      const rows = step.items.map(([st, text], i) => {
        const mark = st === 'done' ? `${GREEN}\u2714${R}` : st === 'active' ? `${B}\u25a1${R}` : `${D}\u25a1${R}`;
        const body = st === 'done' ? `${D}${STRIKE}${text}${R}` : st === 'active' ? `${B}${text}${R}` : text;
        return `${i === 0 ? `  ${D}\u2514${R} ` : '    '}${mark} ${body}`;
      });
      return [{ w: 0, d: `${D}\u2022${R} ${B}Updated Plan${R}${NL}` }, { w: 220, d: rows.join(NL) + NL + NL }];
    },
    bash(step, ctx) {
      ctx.state.explore = false;
      const head = wrapLines(`Ran ${step.cmd}`, usable(ctx) - 2);
      const out = [{ w: 0, d: head.map((t, i) => (i === 0 ? `${D}\u2022${R} ${B}Ran${R}${t.slice(3)}` : `  ${t}`)).join(NL) + NL }];
      const lines = (step.out || []).filter((x) => x[0] !== '');
      if (!lines.length) lines.push(['(no output)', 'dim']);
      const shown = lines.slice(0, 9);
      shown.forEach(([text, tone], i) => {
        const pre = i === 0 ? `  ${D}\u2514${R} ` : '    ';
        out.push({ w: i === 0 ? (step.runMs ?? 1300) : (step.lineMs ?? 140), d: `${pre}${toneColor(tone)}${trunc(text.trimEnd(), usable(ctx) - 6)}${tone ? R : ''}${NL}` });
      });
      if (lines.length > shown.length) out.push({ w: 120, d: `    ${D}\u2026 +${lines.length - shown.length} lines${R}${NL}` });
      out.push({ w: 60, d: NL });
      return out;
    },
    done(step, ctx) {
      ctx.state.explore = false;
      const lines = wrapLines(step.text, usable(ctx) - 2);
      const out = lines.map((t, i) => ({ w: i === 0 ? 0 : 110, d: `${i === 0 ? `${D}\u2022${R} ` : '  '}${t}${NL}` }));
      const secs = Math.max(1, Math.round((ctx.elapsedMs || 0) / 1000));
      const label = ` Worked for ${secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`} `;
      out.push({ w: 300, d: `${NL}${D}\u2500${label}${'\u2500'.repeat(Math.max(4, Math.min(usable(ctx), 64) - label.length - 1))}${R}${NL}${NL}` });
      return out;
    },
  };

  const STYLES = { claude, codex };
  const styleFor = (runner) => STYLES[runner] || claude;

  function renderStep(style, step, ctx) {
    if (step.t === 'pause') return [];
    if (step.t === 'user') return style.user(ctx);
    const fn = style[step.t];
    return fn ? fn(step, ctx) : [];
  }

  // A transcript may carry optional steps (opt: true) that only play in a long run.
  function stepsFor(tr, targetMs) {
    const long = targetMs >= (tr.optAt || 46000);
    return tr.steps.filter((st) => !st.opt || long);
  }

  // Sum of the non-think waits, so the engine can scale think-time to hit a target duration.
  //   think scale: stretches/shrinks the agent's pauses between steps (0.5 .. 2.6)
  //   wait scale:  shrinks output timing too when even half-length pauses would overshoot
  function planTranscript(tr, base, targetMs) {
    const style = styleFor(tr.runner);
    const target = targetMs || tr.targetMs || 52000;
    const steps = stepsFor(tr, target);
    const ctx = { ...base, state: {}, elapsedMs: 0, cols: 80 };
    let fixed = 0, think = 0;
    for (const chunk of style.banner(ctx)) fixed += chunk.w;
    for (const step of steps) {
      think += step.ms || 0;
      if (step.t === 'pause') continue;
      for (const c of renderStep(style, step, ctx)) fixed += c.w;
    }
    const scale = clamp((target - fixed - 600) / Math.max(1, think), 0.5, 2.6);
    const wscale = scale > 0.5 ? 1 : clamp((target - 600 - think * 0.5) / Math.max(1, fixed), 0.45, 1);
    return { steps, fixed, think, scale, wscale, plannedMs: Math.round(600 + fixed * wscale + think * scale) };
  }

  // ── Tty: one terminal's byte stream + the live input line ────────────────
  // Output is always written through write() so the typed-input line (a prompt plus
  // whatever the viewer has typed) is erased before and redrawn after each chunk.
  const ESC_SEQ = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b[@-_]|\x1bO./g;
  class Tty {
    constructor({ send, prompt, onCommit, onInterrupt, maxRaw = 600000 }) {
      this.send = send; this.prompt = prompt; this.onCommit = onCommit; this.onInterrupt = onInterrupt;
      this.raw = ''; this.rawBytes = 0; this.maxRaw = maxRaw;
      this.buffer = ''; this.live = false; this.idle = false;
      // Every write() is also kept as an entry so the scripted output can be laid out again
      // for a different terminal width (see rerender) when a viewer attaches.
      this.entries = [];
    }
    // Replace the retained screen (not sent anywhere; the caller ships it to the attaching viewer).
    resetRaw(raw) {
      this.raw = raw; this.rawBytes = byteLen(raw);
      if (this.live) { this.raw += `${this.prompt}${this.buffer}`; this.rawBytes = byteLen(this.raw); }
    }
    _push(s) {
      if (!s) return;
      this.raw += s;
      this.rawBytes += byteLen(s);
      if (this.raw.length > this.maxRaw) this.raw = this.raw.slice(this.raw.length - this.maxRaw);
      this.send(s, this.rawBytes);
    }
    _atLineStart() { return !this.raw.length || this.raw.endsWith('\n'); }
    _drawLive() {
      if (!(this.buffer || this.idle)) return;
      const pre = this._atLineStart() ? '' : NL;
      this._push(`${pre}${this.prompt}${this.buffer}`);
      this.live = true;
    }
    write(s, meta = null) {
      if (s) this.entries.push({ d: s, r: meta });
      const pre = this.live ? '\r\x1b[2K' : '';
      this.live = false;
      this._push(pre + s);
      this._drawLive();
    }
    setIdle(on) {
      if (this.idle === on) return;
      this.idle = on;
      if (on && !this.live) this._drawLive();
      else if (!on && this.live && !this.buffer) { this.live = false; this._push('\r\x1b[2K'); }
    }
    input(data) {
      const text = String(data || '').replace(ESC_SEQ, '');
      for (const ch of text) {
        if (ch === '\r' || ch === '\n') {
          const line = this.buffer;
          this.buffer = '';
          if (this.live) this._push(NL); else if (line) this._push(NL);
          this.live = false;
          if (!line && !this.idle) continue;
          try { this.onCommit?.(line); } catch { /* demo handler must not break the stream */ }
          this._drawLive();
        } else if (ch === '\x7f' || ch === '\b') {
          if (!this.buffer) continue;
          this.buffer = this.buffer.slice(0, -1);
          if (this.buffer || this.idle) this._push('\b \b');
          else { this._push('\r\x1b[2K'); this.live = false; }
        } else if (ch === '\x03') {
          this.buffer = '';
          if (this.live) this._push(`^C${NL}`); else this._push(`^C${NL}`);
          this.live = false;
          try { this.onInterrupt?.(); } catch { /* ignore */ }
          this._drawLive();
        } else if (ch === '\x15') {
          if (this.live) { this.buffer = ''; this._push('\r\x1b[2K'); this.live = false; this._drawLive(); }
        } else if (ch >= ' ' && ch !== '\x7f') {
          if (!this.live) { const pre = this._atLineStart() ? '' : NL; this._push(`${pre}${this.prompt}${ch}`); this.live = true; }
          else this._push(ch);
          this.buffer += ch;
        }
      }
    }
  }

  const DEMO_NOTE = `${D}  \u23bf  (demo) commands are simulated \u2014 nothing was executed.${R}${NL}${NL}`;
  const DEMO_MESSAGE_NOTE = `${D}  \u23bf  (demo) messages are simulated \u2014 this agent is a scripted replay.${R}${NL}${NL}`;

  // ── playback engine ──────────────────────────────────────────────────────
  // rt: { tty, cols(), sleep(ms), stopped(), rand(), startedAt }
  //
  // rt.prog records where playback is (banner chunk, step, chunk) so drain() can write whatever has not
  // been played yet synchronously: a session that is ended early must still show its complete output.
  async function play(tr, base, rt, plan) {
    const style = styleFor(tr.runner);
    const prog = (rt.prog = { bChunks: null, bi: 0, si: 0, chunks: null, ci: 0, cols: 0, el: 0, state: {} });
    const state = prog.state;
    const ctxFor = (cols, el) => ({ ...base, cols, state, elapsedMs: el });
    await rt.sleep(350);
    if (rt.stopped()) return plan;
    {
      const cols = rt.cols();
      prog.bChunks = style.banner(ctxFor(cols, 0));
      prog.bCols = cols;
      for (; prog.bi < prog.bChunks.length; prog.bi++) {
        await rt.sleep(prog.bChunks[prog.bi].w * plan.wscale);
        if (rt.stopped()) return plan;
        rt.tty.write(prog.bChunks[prog.bi].d, { si: -1, ci: prog.bi, n: prog.bChunks.length, cols, el: 0 });
      }
    }
    for (prog.si = 0; prog.si < plan.steps.length; prog.si++) {
      const si = prog.si;
      const step = plan.steps[si];
      prog.chunks = null;
      const think = (step.ms || 0) * plan.scale * (0.88 + 0.24 * rt.rand());
      // Between steps the agent is thinking: whatever was delivered into the session meanwhile (a Message Agent note)
      // is written here, never in the middle of a step's output.
      if (rt.flushInjected) {
        rt.flushInjected();
        let left = think;
        while (left > 0 && !rt.stopped()) { const d = Math.min(150, left); await rt.sleep(d); left -= d; rt.flushInjected(); }
      } else await rt.sleep(think);
      if (rt.stopped()) return plan;
      if (rt.syncCols) rt.syncCols();
      let cols = rt.cols();
      const el = Date.now() - rt.startedAt;
      const stBefore = { ...state };
      let chunks = renderStep(style, step, ctxFor(cols, el));
      Object.assign(prog, { chunks, ci: 0, cols, el });
      for (; prog.ci < chunks.length; prog.ci++) {
        await rt.sleep(chunks[prog.ci].w * plan.wscale);
        if (rt.stopped()) return plan;
        if (rt.cols() !== cols) {
          // The viewer's terminal changed width mid-step (rerender() already re-laid the played part
          // out): continue this step in the new layout from the same fraction.
          const fraction = prog.ci / chunks.length;
          cols = rt.cols();
          for (const k of Object.keys(state)) delete state[k];
          Object.assign(state, stBefore);
          chunks = renderStep(style, step, ctxFor(cols, el));
          Object.assign(prog, { chunks, cols, ci: Math.ceil(fraction * chunks.length) });
          if (prog.ci >= chunks.length) break;
        }
        rt.tty.write(chunks[prog.ci].d, { si, ci: prog.ci, n: chunks.length, cols, el });
      }
    }
    prog.chunks = null;
    prog.si = plan.steps.length;
    return plan;
  }

  // Write everything play() has not written yet, right now, and stop it.
  function drain(tr, base, rt, plan) {
    const prog = rt.prog;
    if (!prog || prog.si >= plan.steps.length) return;
    const style = styleFor(tr.runner);
    const cols = rt.cols();
    const { tty } = rt;
    const state = prog.state;
    if (!prog.bChunks) { prog.bChunks = style.banner({ ...base, cols, state, elapsedMs: 0 }); prog.bi = 0; }
    for (; prog.bi < prog.bChunks.length; prog.bi++) tty.write(prog.bChunks[prog.bi].d, { si: -1, ci: prog.bi, n: prog.bChunks.length, cols: prog.bCols || cols, el: 0 });
    let si = prog.si;
    if (prog.chunks) {
      for (; prog.ci < prog.chunks.length; prog.ci++) tty.write(prog.chunks[prog.ci].d, { si, ci: prog.ci, n: prog.chunks.length, cols: prog.cols, el: prog.el });
      si += 1;
    }
    for (; si < plan.steps.length; si++) {
      const el = Date.now() - rt.startedAt;
      const chunks = renderStep(style, plan.steps[si], { ...base, cols, state, elapsedMs: el });
      chunks.forEach((c, ci) => tty.write(c.d, { si, ci, n: chunks.length, cols, el }));
    }
    prog.chunks = null;
    prog.si = plan.steps.length;
    rt.drained = true;
  }

  // Lay the already-played output out again for a terminal `cols` wide. Entries written by the
  // scripted renderers carry {si, ci, n, el}; everything else (typed input, demo notices, the
  // shipped line) is kept verbatim. An in-progress step keeps the same fraction of its chunks.
  function rerender(tr, base, tty, cols, steps) {
    if (tty.entries.every((e) => !e.r || e.r.cols === cols)) return false;
    const style = styleFor(tr.runner);
    const state = {};
    const info = new Map();
    for (const e of tty.entries) {
      if (!e.r) continue;
      info.set(e.r.si, { n: e.r.n, played: e.r.ci + 1, el: e.r.el }); // the latest entry of a step wins
    }
    const rendered = new Map();
    const sis = [...info.keys()].sort((a, b) => a - b);
    for (const si of sis) {
      const { n, played, el } = info.get(si);
      const ctx = { ...base, cols, state, elapsedMs: el };
      const chunks = si < 0 ? style.banner(ctx) : renderStep(style, steps[si], ctx);
      const count = played >= n ? chunks.length : Math.min(chunks.length, Math.ceil((played / n) * chunks.length));
      rendered.set(si, chunks.slice(0, count).map((c) => c.d).join(''));
    }
    const emitted = new Set();
    let out = '';
    for (const e of tty.entries) {
      if (!e.r) { out += e.d; continue; }
      if (emitted.has(e.r.si)) continue;
      emitted.add(e.r.si);
      out += rendered.get(e.r.si) || '';
    }
    for (const e of tty.entries) if (e.r) { e.r = { ...e.r, cols }; }
    tty.resetRaw(out);
    return true;
  }

  const queryParams = (() => { try { return new URLSearchParams(location.search); } catch { return new URLSearchParams(); } })();
  const speedFromQuery = Number(queryParams.get('clispeed')) || 1;

  // ── sessions ─────────────────────────────────────────────────────────────
  const sessions = new Map();
  let pidSeq = 4242;

  const castDefaults = () => {
    const cast = (demo.state && demo.state.cast) || {};
    const run = cast.running || cast.run || cast.session || cast.liveRun || cast;
    const Q = demo.state && demo.state.Q;
    let row = null;
    try { row = Q && Q.find ? Q.find(run.queueRowId || 9001) : null; } catch { /* queue not ready */ }
    return {
      sessionId: run.sessionId || 'demo-session-143',
      project: run.slug || (typeof run.project === 'string' ? run.project : null) || 'acme-web',
      queueRowId: run.queueRowId || 9001,
      promptNumber: run.promptNumber || 143,
      description: (row && row.description) || run.description || run.promptDesc || 'Dark-mode tokens for the settings sheet',
    };
  };

  const slugOf = (p) => (p && typeof p === 'object' ? (p.slug || p.project) : p) || 'acme-web';
  const cwdFor = (slug) => `C:\\Projects\\${slug}`;

  function pickTranscript(opts, slug) {
    const all = demo.cliTranscripts || {};
    let tr = opts.transcript;
    if (typeof tr === 'string') tr = all[tr];
    if (!tr) tr = all[slug] || all.default;
    return tr;
  }

  function lifecycleOf(s) {
    const ended = s.status !== 'running';
    const harness = s.tr.runner;
    return {
      sessionId: s.sessionId,
      state: ended ? 'completed' : 'live',
      terminal: ended,
      allowTerminalEvent: ended,
      reason: ended ? 'process-exited' : 'verified-live-process',
      authority: 'os-process-identity',
      queueStatus: ended ? exitWordOf(s) : 'running',
      queueTerminal: ended,
      pid: s.pid,
      pidAlive: !ended,
      generation: s.generation,
      proposedEventType: null,
      proposedGeneration: null,
      rejectedTerminalEvent: null,
      queueRowId: s.queueRowId,
      rawOffset: s.tty.rawBytes,
      deliveredOffset: s.tty.rawBytes,
      deliveryLag: 0,
      subscriberCount: ended ? 0 : s.sockets.size,
      transportOwner: ended ? null : 'pty-websocket',
      viewerState: ended ? null : 'healthy',
      viewerRecovery: null,
      viewerGap: null,
      reconnectCount: 0,
      lastWebSocketClose: null,
      scanCoverage: {
        state: 'covered', sessionId: s.sessionId, harness, rawBytes: s.tty.rawBytes, eligibleRawBytes: s.tty.rawBytes,
        scanBytes: s.tty.rawBytes, firstEligibleRawAt: s.startedAt + 400, elapsedMs: Date.now() - s.startedAt, thresholdMs: 120000, message: null,
      },
      proposedTransition: null,
      rejectedEvents: [],
    };
  }

  const exitCodeOf = (s) => (s.status === 'running' ? null : s.verdict === 'cancelled' ? -1 : s.verdict === 'failed' ? 1 : 0);
  const exitWordOf = (s) => (s.verdict === 'cancelled' ? 'cancelled' : s.verdict === 'failed' ? 'failed' : 'completed');

  function procOf(s) {
    const ended = s.status !== 'running';
    const claudeRun = s.tr.runner !== 'codex';
    return {
      sessionId: s.sessionId, slug: s.slug, pid: s.pid, startTime: s.startedAt, lastActivityTime: ended ? s.endedAt : Date.now(),
      logPath: null, exitCode: exitCodeOf(s), error: null, dismissed: s.dismissed, outputFormat: claudeRun ? 'claude-stream-json' : 'codex-jsonl',
      queueRowId: s.queueRowId, launchAttemptId: uuidFrom(`${s.sessionId}:launch`), promptNumber: String(s.promptNumber), promptDesc: s.description,
      source: 'queue', retries: 0, runner: s.tr.runner, modelOverride: false, resolvedModel: s.tr.model,
      resolvedProvider: claudeRun ? 'anthropic' : 'openai', _hadOutput: s.tty.rawBytes > 0, _costInputTokens: null, _costOutputTokens: null,
      _costDollars: null, _ptyMode: true, _spawnMode: 'pty', _ptyFallbackReason: null, isHeadless: false, _ptyCols: s.cols, _ptyRows: s.rows,
      _usesPipes: false, _inputChannelAvailable: !ended, _livenessEstablished: true,
      resolvedHarness: { id: s.tr.runner, label: claudeRun ? 'Claude Code' : 'Codex CLI', version: null, executable: null, authentication: null, permissionPosture: null, requested: s.tr.runner, fallback: null, usedFallback: false },
      promptNumberParsed: true, running: !ended, parkedComplete: false, logicalEnded: ended, lifecycle: lifecycleOf(s), generation: s.generation,
      ...(ended ? { endedAt: s.endedAt, completedAt: s.endedAt, status: exitWordOf(s) } : {}),
    };
  }

  function startSession(opts = {}) {
    api.events.push({ at: Date.now(), type: 'start', sessionId: opts.sessionId || null, project: slugOf(opts.project) });
    const d = castDefaults();
    const slug = slugOf(opts.project ?? d.project);
    const promptNumber = opts.promptNumber ?? (opts.project ? undefined : d.promptNumber);
    const sessionId = opts.sessionId || (promptNumber != null ? `demo-session-${promptNumber}` : `demo-session-${Date.now().toString(36)}`);
    const existing = sessions.get(sessionId);
    // A running session started again under the same id is adopted, not restarted: the cast session is
    // pre-started at page load so the dashboard's very first inventory poll finds it, and the scenario's
    // own start call (a moment later) must not tear that run down.
    if (existing && existing.status === 'running' && opts.restart !== true) return adoptSession(existing, opts);
    if (existing) stopEngine(existing);
    const tr = pickTranscript(opts, slug);
    const description = opts.description || (opts.project ? '' : d.description) || 'Work on the project';
    const seed = hash32(sessionId);
    const rand = rng(seed);
    const queueRowId = opts.queueRowId ?? (opts.project ? null : d.queueRowId);
    // The session "started" when its queue row says it did, so Elapsed agrees with the pipeline card.
    const startedAt = opts.startedAt || rowStartedAt(queueRowId) || Date.now();
    const s = {
      sessionId, slug, tr, description, promptNumber: promptNumber ?? '', queueRowId,
      pid: existing ? existing.pid : pidSeq++, startedAt, endedAt: null, status: 'running', verdict: null,
      generation: uuidFrom(`${sessionId}:gen`), cols: 96, layoutCols: 96, rows: 40, sockets: new Set(), logStreams: new Set(), dismissed: false,
      autoEnd: opts.autoEnd === true, timers: new Set(), stopped: false, ff: false, done: false, plannedMs: 0, engine: null, lastMessage: null,
      rand, createdAt: Date.now(),
    };
    s.tty = new Tty({
      prompt: styleFor(tr.runner).prompt,
      send: (data, offsetEnd) => broadcast(s, data, offsetEnd),
      onCommit: (line) => { if (line.trim()) s.tty.write(DEMO_NOTE); },
      onInterrupt: () => s.tty.write(DEMO_NOTE),
    });
    sessions.set(sessionId, s);
    const base = { prompt: description, cwd: cwdFor(slug), slug, runner: tr.runner, model: tr.model, modelLabel: tr.modelLabel || tr.model };
    s.base = base;
    // How long should the replay take? An explicit durationMs wins; otherwise fit the scenario's own
    // schedule (the session is ended when its row ships); otherwise the transcript's default.
    const inferred = scenarioOwnsRow(queueRowId) ? inferRunMs(Date.now()) : null;
    const target = opts.durationMs || (inferred ? clamp(inferred - 1600, 14000, 150000) : tr.targetMs);
    s.plan = planTranscript(tr, base, target);
    s.plan.announce = !!inferred && !opts.durationMs && opts.announce !== false;
    s.shipAt = inferred ? Date.now() + inferred : null;
    s.plannedMs = s.plan.plannedMs;
    s.engine = runSession(s, base).catch((e) => { demo.log.errors.push({ kind: 'cli-replay', msg: String(e && e.message) }); });
    return summary(s);
  }

  // Fit the steps that have not played yet into `remainingMs`.
  function replan(s, remainingMs) {
    const prog = s.rt && s.rt.prog;
    const style = styleFor(s.tr.runner);
    const from = prog ? clamp(prog.si, 0, s.plan.steps.length) : 0;
    const ctx = { ...s.base, state: { ...(prog ? prog.state : {}) }, elapsedMs: 0, cols: 80 };
    let fixed = 0, think = 0;
    for (let si = from; si < s.plan.steps.length; si++) {
      const step = s.plan.steps[si];
      think += step.ms || 0;
      for (const c of renderStep(style, step, ctx)) fixed += c.w;
    }
    const scale = clamp((remainingMs - fixed) / Math.max(1, think), 0.4, 2.6);
    const wscale = scale > 0.4 ? 1 : clamp((remainingMs - think * 0.4) / Math.max(1, fixed), 0.4, 1);
    Object.assign(s.plan, { scale, wscale });
    s.plannedMs = Date.now() - s.createdAt + Math.round(fixed * wscale + think * scale);
  }

  function adoptSession(s, opts) {
    if (opts.queueRowId != null) s.queueRowId = opts.queueRowId;
    if (opts.promptNumber != null) s.promptNumber = opts.promptNumber;
    const startedAt = opts.startedAt || rowStartedAt(s.queueRowId);
    if (startedAt) s.startedAt = startedAt; // the runtime reads it live
    const inferred = scenarioOwnsRow(s.queueRowId) ? inferRunMs(Date.now()) : null;
    const remaining = opts.durationMs || (inferred ? clamp(inferred - 1600, 8000, 150000) : null);
    if (remaining && !s.done) replan(s, remaining);
    if (inferred && !opts.durationMs && opts.announce !== false) { s.plan.announce = true; s.shipAt = Date.now() + inferred; }
    return summary(s);
  }

  const parseSqlTime = (v) => {
    if (typeof v === 'number') return v;
    const t = Date.parse(String(v || '').replace(' ', 'T') + (/(Z|[+-]\d\d:?\d\d)$/.test(String(v || '')) ? '' : 'Z'));
    return Number.isFinite(t) ? t : null;
  };
  // Is this queue row one the scenario is running (so it will end the session when the row ships)?
  function scenarioOwnsRow(queueRowId) {
    try {
      const Q = demo.state && demo.state.Q;
      const row = Q && Q.find && queueRowId != null ? Q.find(queueRowId) : null;
      return !!row && row.section === 'running';
    } catch { return false; }
  }
  function rowStartedAt(queueRowId) {
    try {
      const Q = demo.state && demo.state.Q;
      const row = Q && Q.find && queueRowId != null ? Q.find(queueRowId) : null;
      const t = row && row.startedAt ? parseSqlTime(row.startedAt) : null;
      return t && t <= Date.now() ? t : null;
    } catch { return null; }
  }

  // The scenario ships the running row `timing.shipAt` ms into each `timing.cycleMs` cycle, counted
  // from when it started playing. Returns ms until the next ship (at least 8 s away), or null.
  let scenarioPlayedAt = null;
  const playWatch = setInterval(() => {
    const scn = demo.state && demo.state.scn;
    if (scn && scn.started) { scenarioPlayedAt = Date.now(); clearInterval(playWatch); }
  }, 50);
  function inferRunMs(now) {
    const scn = demo.state && demo.state.scn;
    // A scene that drives the board itself (scn.manual) ends its runs on its own schedule, not the story's.
    if (!scn || !scn.started || !scn.timing || scn.manual) return null;
    // scn.play() flips `started` and starts the in-flight run in the same tick, before the watcher ticks.
    if (scenarioPlayedAt == null) { scenarioPlayedAt = now; clearInterval(playWatch); }
    const { shipAt, cycleMs } = scn.timing;
    if (!(shipAt > 0) || !(cycleMs > 0)) return null;
    let next = scenarioPlayedAt + shipAt;
    while (next < now + 8000) next += cycleMs;
    return next - now;
  }

  function makeRuntime(s) {
    const sleep = (ms) => new Promise((resolve) => {
      if (s.stopped) return resolve();
      const t = setTimeout(() => { s.timers.delete(t); resolve(); }, Math.max(0, ms / (Number(api.speed) || 1)));
      s.timers.add(t);
    });
    // Layout width only changes at step boundaries (syncCols) or when a viewer attaches (rerender).
    const rt = { tty: s.tty, cols: () => s.layoutCols, syncCols: () => { s.layoutCols = s.cols; }, sleep, stopped: () => s.stopped || s.aborting || rt.drained === true, rand: s.rand,
      flushInjected: () => { while (s.injected && s.injected.length) s.tty.write(s.injected.shift()); },
      get startedAt() { return s.startedAt; } };
    return rt;
  }

  async function runSession(s, base) {
    const rt = (s.rt = makeRuntime(s));
    const hb = setInterval(() => { for (const ws of s.sockets) ws.serverSend({ type: 'heartbeat' }); }, 5000);
    s.timers.add(hb);
    try {
      await play(s.tr, base, rt, s.plan);
      if (s.stopped) return;
      s.done = true;
      // A session whose end is scheduled (the scenario ships its row at a known time) reports Shipped a
      // moment before endSession arrives: the dashboard drops anything written in the same tick as the
      // scenario's own completion event, and would repaint a line written that late twice.
      if (s.plan.announce && s.status === 'running' && !s.finishing) {
        const wait = s.shipAt - 800 - Date.now();
        if (wait > 0) {
          // A long gap shows the idle prompt first (the agent is done and waiting), then the report; a
          // short one goes straight to the report so no stray prompt lands in the transcript.
          if (wait > 6000) {
            const idle = setTimeout(() => { s.timers.delete(idle); if (s.status === 'running' && !s.finishing) s.tty.setIdle(true); }, 2000);
            s.timers.add(idle);
          }
          await rt.sleep(wait);
        }
        if (s.status === 'running' && !s.finishing && !s.stopped) { s.announced = 'shipped'; s.tty.setIdle(false); s.tty.write(orbitLine(s, 'shipped')); }
      }
      // The agent is waiting for input: show the prompt, but not if the session is about to be ended.
      if (s.status === 'running' && !s.finishing && !s.plan.announce) {
        const t = setTimeout(() => { s.timers.delete(t); if (s.status === 'running' && !s.finishing) s.tty.setIdle(true); }, 2500);
        s.timers.add(t);
      }
      if (s.autoEnd && !s.stopped) { await rt.sleep(2500); if (!s.stopped) await finish(s, 'shipped'); }
    } finally {
      if (s.status !== 'running') clearInterval(hb);
    }
  }

  function stopEngine(s) {
    s.stopped = true;
    for (const t of s.timers) { clearTimeout(t); clearInterval(t); }
    s.timers.clear();
    for (const ws of [...s.sockets]) { try { ws.close(1000); } catch { /* ignore */ } }
    s.sockets.clear();
  }

  const VERDICTS = {
    shipped: { label: 'Shipped', color: GREEN, commit: true },
    partial: { label: 'Partial', color: YELLOW, commit: true },
    failed: { label: 'Failed', color: RED, commit: false },
    // Cancelled runs stop where they are instead of playing out the script.
    cancelled: { label: 'Cancelled', color: YELLOW, commit: false, abort: true },
  };

  // Orbit's own line, printed into the terminal when the prompt's verdict is reported.
  function orbitLine(s, key) {
    const verdict = VERDICTS[key] || VERDICTS.shipped;
    const num = s.promptNumber !== '' ? ` #${s.promptNumber}` : '';
    const commit = verdict.commit ? ` · commit ${B}${s.tr.commit || 'a1b2c3d'}${R}` : '';
    const phrase = verdict.abort ? `was ${verdict.color}${verdict.label}${R}` : `reported ${verdict.color}${verdict.label}${R}`;
    return `${CYAN}[orbit]${R} Prompt${num} ${phrase}${commit}${NL}`;
  }

  // Ends a session. Everything happens synchronously, in one tick: the scenario emits its own
  // `prompt-completed` event right after calling endSession, and the dashboard reacts to that by
  // rebuilding the pane and dropping the socket, so any output written later would be lost.
  function finish(s, verdictIn) {
    if (s.status !== 'running') return Promise.resolve(false);
    const key = String(verdictIn && verdictIn.verdict || verdictIn || 'shipped').toLowerCase();
    const verdict = VERDICTS[key] || VERDICTS.shipped;
    s.finishing = true;
    if (verdict.abort) {
      s.aborting = true;
      s.tty.setIdle(false);
      s.tty.write(`${NL}${D}  \u23bf  Interrupted${R}${NL}${NL}`);
    } else if (!s.done) {
      // Unplayed output is written now, in one go, so the ended terminal is complete.
      drain(s.tr, s.base, s.rt, s.plan);
      s.done = true;
    }
    s.tty.setIdle(false);
    if (s.announced !== key) s.tty.write(orbitLine(s, key));
    s.status = 'completed'; s.verdict = key; s.endedAt = Date.now();
    for (const ws of s.sockets) ws.serverSend({ type: 'exit', code: exitCodeOf(s) });
    // The dashboard rebuilds a finished pane from the plain transcript and leaves it scrolled to the top.
    setTimeout(() => scrollViewersToEnd(s), 900);
    setTimeout(() => scrollViewersToEnd(s), 2200);
    for (const es of s.logStreams) closeLogStream(es);
    s.logStreams.clear();
    for (const t of s.timers) { clearTimeout(t); clearInterval(t); }
    s.timers.clear();
    trimCompleted(s.slug);
    return Promise.resolve(true);
  }

  // Has a CLI pane in this page already painted output for the session? (Reads dashboard internals;
  // if they are absent every attach is treated as a first attach.)
  function viewerHasHistory(sessionId) {
    try {
      if (typeof _pdCliTerminals === 'undefined') return false;
      // _rawBytesWritten counts terminal bytes the pane got from a socket (the "Claude Code — queue #N"
      // header the dashboard writes itself does not set it), so it is zero until a first attach painted.
      for (const e of _pdCliTerminals.values()) if (e && !e._disposed && e._currentSessionId === sessionId && Number(e._rawBytesWritten) > 0) return true;
    } catch { /* treat as first attach */ }
    return false;
  }

  // Size of the project's CLI terminal as the page has it right now (null if unknown).
  function paneSize(slug) {
    try {
      if (typeof _pdCliTerminals === 'undefined') return null;
      for (const e of _pdCliTerminals.values()) {
        if (!e || e._disposed || e._termDisposed || e._slug !== slug || !e.term) continue;
        const fit = e.fitAddon && e.fitAddon.proposeDimensions ? e.fitAddon.proposeDimensions() : null; // what fits the pane right now
        if (fit && fit.cols > 10 && fit.rows > 2) return { cols: fit.cols, rows: fit.rows };
        // A hidden terminal cannot be measured; estimate from the area it will occupy.
        const area = document.getElementById(`pd-cli-term-area-${e._domId}`);
        if (area && area.clientWidth > 120 && area.clientHeight > 60) {
          const fs = Number(e.term.options && e.term.options.fontSize) || 13;
          const lh = Number(e.term.options && e.term.options.lineHeight) || 1.2;
          return { cols: Math.floor((area.clientWidth - 18) / (fs * 0.602)), rows: Math.floor(area.clientHeight / (fs * lh)) };
        }
        if (e.term.cols > 10) return { cols: e.term.cols, rows: e.term.rows };
      }
    } catch { /* unknown */ }
    return null;
  }

  function scrollViewersToEnd(s) {
    try {
      if (typeof _pdCliTerminals === 'undefined') return;
      for (const e of _pdCliTerminals.values()) {
        if (e && !e._disposed && !e._termDisposed && e.term && e._currentSessionId === s.sessionId) e.term.scrollToBottom();
      }
    } catch { /* dashboard internals changed; cosmetic only */ }
  }

  // Keep the inventory realistic (finished sessions linger until dismissed) but bounded.
  function trimCompleted(slug) {
    const done = [...sessions.values()].filter((x) => x.slug === slug && x.status !== 'running').sort((a, b) => a.endedAt - b.endedAt);
    while (done.length > 4) { const old = done.shift(); sessions.delete(old.sessionId); }
  }

  function summary(s) {
    return { sessionId: s.sessionId, project: s.slug, runner: s.tr.runner, queueRowId: s.queueRowId, promptNumber: s.promptNumber, pid: s.pid,
      status: s.status, verdict: s.verdict, startedAt: s.startedAt, endedAt: s.endedAt, plannedMs: s.plannedMs, rawBytes: s.tty.rawBytes, viewers: s.sockets.size,
      description: s.description, model: s.tr.model };
  }

  function broadcast(s, data, offsetEnd) {
    for (const ws of s.sockets) ws.serverSend({ type: 'data', data, offsetEnd, generation: s.generation, frameKind: 'live' });
    for (const es of s.logStreams) deliver(es, { type: 'cli-raw', data });
    // The Sessions workspace (features/sessions.js) mirrors this session and forwards the bytes to its own viewers.
    if (s.listeners) for (const fn of s.listeners) { try { fn(data, offsetEnd); } catch { /* a viewer bug must not stop the replay */ } }
  }

  const api = (demo.cli = {
    version: 1,
    speed: speedFromQuery,
    events: [], // start / end calls, for diagnostics
    startSession,
    endSession(sessionId, opts = {}) {
      api.events.push({ at: Date.now(), type: 'end', sessionId, verdict: (opts && opts.verdict) || 'shipped' });
      const s = sessions.get(sessionId);
      if (!s) return Promise.resolve(false);
      return finish(s, (opts && opts.verdict) || 'shipped');
    },
    // Write the rest of the scripted output right now (the session stays running, idle at its prompt).
    fastForward(sessionId) {
      const s = sessions.get(sessionId);
      if (!s || s.status !== 'running' || s.done) return false;
      drain(s.tr, s.base, s.rt, s.plan);
      s.done = true;
      s.tty.setIdle(true);
      return true;
    },
    sessions() { return [...sessions.values()].map(summary); },
    // Used by features/sessions.js, which shows a replayed session in the Sessions workspace: the retained screen laid out for
    // a viewer `cols` wide, a subscription to the bytes written from now on, and typed input (echoed and answered with the demo notice).
    raw(sessionId, cols) {
      const s = sessions.get(sessionId);
      if (!s) return '';
      const w = Math.floor(Number(cols));
      if (s.status === 'running' && w > 10 && w < 500) { s.cols = w; rerender(s.tr, s.base, s.tty, w, s.plan.steps); s.layoutCols = w; }
      return s.tty.raw || '';
    },
    subscribe(sessionId, fn) {
      const s = sessions.get(sessionId);
      if (!s) return () => {};
      (s.listeners = s.listeners || new Set()).add(fn);
      return () => { if (s.listeners) s.listeners.delete(fn); };
    },
    input(sessionId, data) {
      const s = sessions.get(sessionId);
      if (!s || s.status !== 'running') return false;
      s.tty.input(data);
      return true;
    },
    plannedMs(sessionId) { const s = sessions.get(sessionId); return s ? s.plannedMs : null; },
    transcripts: demo.cliTranscripts,
  });

  // ── HTTP fixtures ────────────────────────────────────────────────────────
  const fx = demo.fixtures;
  fx['GET /agent/processes'] = () => [...sessions.values()].filter((s) => !s.dismissed).map(procOf);
  fx['GET /cli/available'] = { available: true };
  fx['GET /agent/operator-errors'] = { items: [] };
  if (fx['GET /api/sandbox/sessions'] === undefined) fx['GET /api/sandbox/sessions'] = [];

  const findSession = (id) => sessions.get(id) || [...sessions.values()].find((s) => s.slug === id && s.status === 'running') || null;

  demo.route('GET', /^\/agent\/sessions\/([^/]+)\/([^/]+)\/lifecycle$/, (ctx) => {
    const s = sessions.get(decodeURIComponent(ctx.match[2]));
    if (!s) return { __status: 404, __body: { error: 'Session not found', state: 'unknown', terminal: false } };
    return lifecycleOf(s);
  });

  // The pane reports its size over HTTP when no terminal socket is attached (e.g. a finished session).
  demo.route('POST', /^\/agent\/sessions\/([^/]+)\/([^/]+)\/resize$/, (ctx) => {
    const s = sessions.get(decodeURIComponent(ctx.match[2]));
    const cols = Math.floor(Number(ctx.body && ctx.body.cols)), rows = Math.floor(Number(ctx.body && ctx.body.rows));
    if (s && cols > 10 && cols < 500) s.cols = cols;
    if (s && rows > 2 && rows < 200) s.rows = rows;
    return { ok: true, demo: true };
  });

  demo.route('POST', /^\/agent\/processes\/([^/]+)\/dismiss$/, (ctx) => {
    const id = decodeURIComponent(ctx.match[1]);
    for (const s of sessions.values()) if (s.sessionId === id || (s.slug === id && s.status !== 'running')) s.dismissed = true;
    return { ok: true, demo: true };
  });

  // An exact fixture (not a route) so it outranks any route another workstream registered for this path.
  // A note moves through the real delivery states (src/live-agent-messages.js LIVE_MESSAGE_LABELS) on the clock while
  // the dock polls this route every 750 ms: Queued -> Writing to terminal -> Delivered to session (the note reaches the
  // terminal) -> Acknowledged by agent.
  const MESSAGE_STEPS = [
    ['queued', 'Queued', 0], ['writing_to_session', 'Writing to terminal', 900], ['delivered_to_session', 'Delivered to session', 1800],
    ['acknowledged_by_agent', 'Acknowledged by agent', 3600],
  ];
  function messageNow(last) {
    if (!last) return null;
    const age = Date.now() - last.createdMs;
    let step = MESSAGE_STEPS[0];
    for (const st of MESSAGE_STEPS) if (age >= st[2]) step = st;
    if (last.state !== step[0]) {
      const at = new Date(last.createdMs + step[2]).toISOString();
      last.state = step[0]; last.label = step[1]; last.updatedAt = at; last.updatedMs = last.createdMs + step[2];
      last.history = MESSAGE_STEPS.filter((st) => age >= st[2]).map((st) => ({ state: st[0], at: new Date(last.createdMs + st[2]).toISOString(), reason: null }));
      if (step[0] === 'delivered_to_session') last.submittedAt = at;
      if (step[0] === 'acknowledged_by_agent') { last.acknowledgedAt = at; last.acknowledgementEvidence = 'agent-transcript'; }
    }
    const { createdMs, ...pub } = last;
    return { ...pub, history: (last.history || []).slice() };
  }
  fx['GET /api/queue/:id/live-message-status'] = (ctx) => {
    const id = Number((ctx.path.match(/\/api\/queue\/(\d+)\//) || [])[1]);
    const s = [...sessions.values()].find((x) => Number(x.queueRowId) === id);
    const running = !!s && s.status === 'running';
    const last = s && messageNow(s.lastMessage);
    const harnessLabel = s && s.tr.runner === 'codex' ? 'Codex CLI' : 'Claude Code';
    return {
      queueDepth: last && last.state === 'queued' ? 1 : 0, lastMessage: last, terminalConnection: running ? 'connected' : 'disconnected',
      inputChannel: running ? 'accepting' : 'closed', acceptingInput: running,
      statusReason: running ? 'accepting' : 'session-ended', statusReasonLabel: running ? 'accepting input' : 'session ended',
      acknowledgement: last && last.state === 'acknowledged_by_agent' ? 'acknowledged' : last ? 'pending' : 'none', attachmentTransfer: 'idle',
      capabilities: { harness: harnessLabel, images: true },
    };
  };

  // Text that reaches the session while the agent works waits for the end of the step it is writing (play() writes it
  // between steps); an idle session takes it at once.
  function inject(s, data) {
    if (s.status !== 'running' || s.finishing) return;
    if (s.done || !s.rt) { s.tty.write(data); return; }
    (s.injected = s.injected || []).push(data);
  }
  // The agent's reply to a delivered note: it says it will do it and adds the note to its plan (the todo list it last
  // showed, plus the note), in its own style; the plan it shows later keeps the item (done once everything else is).
  function agentTakesNote(s, text) {
    const style = styleFor(s.tr.runner);
    // A transcript may script its own answer (cli/transcripts.js `noteReply`): said as is, the plan unchanged.
    if (s.tr.noteReply) {
      const said = typeof s.tr.noteReply === 'function' ? s.tr.noteReply(text) : s.tr.noteReply;
      const ctx0 = { ...s.base, cols: s.layoutCols || s.cols || 96, state: {}, elapsedMs: Date.now() - s.startedAt };
      const reply0 = style.say({ t: 'say', text: said }, ctx0).map((c) => c.d).join('');
      const t0 = setTimeout(() => { s.timers.delete(t0); inject(s, reply0); }, 1300);
      s.timers.add(t0);
      return;
    }
    const played = s.rt && s.rt.prog ? s.rt.prog.si : 0;
    let items = null;
    for (let i = Math.min(played, s.plan.steps.length - 1); i >= 0; i--) { const st = s.plan.steps[i]; if (st && st.t === 'todo') { items = st.items; break; } }
    const task = text.replace(/^also\s+/i, '').replace(/[.!]+$/, '');
    const item = task.charAt(0).toUpperCase() + task.slice(1);
    const nextItems = [...(items || []).map(([st, t]) => [st, t]), ['pending', item]];
    for (let i = played + 1; i < s.plan.steps.length; i++) {
      const st = s.plan.steps[i];
      if (!st || st.t !== 'todo') continue;
      const done = st.items.every(([state]) => state === 'done');
      s.plan.steps[i] = { ...st, items: [...st.items, [done ? 'done' : 'pending', item]] };
    }
    const ctx = { ...s.base, cols: s.layoutCols || s.cols || 96, state: {}, elapsedMs: Date.now() - s.startedAt };
    const reply = [
      ...style.say({ t: 'say', text: `Noted. I'll ${task.charAt(0).toLowerCase()}${task.slice(1)} as part of this change.` }, ctx),
      ...style.todo({ t: 'todo', items: nextItems }, ctx),
    ].map((c) => c.d).join('');
    const t = setTimeout(() => { s.timers.delete(t); inject(s, reply); }, 1300);
    s.timers.add(t);
  }

  demo.route('POST', /^\/api\/queue\/(\d+)\/amend$/, (ctx) => {
    const id = Number(ctx.match[1]);
    const s = [...sessions.values()].find((x) => Number(x.queueRowId) === id && x.status === 'running');
    const text = String((ctx.body && ctx.body.amendment) || '').trim();
    if (!s) return { __status: 409, __body: { error: 'This session has ended. Message Agent is unavailable.' } };
    const createdMs = Date.now();
    const now = new Date(createdMs).toISOString();
    s.lastMessage = {
      id: `demo-msg-${createdMs.toString(36)}`, clientMessageId: (ctx.body && ctx.body.clientMessageId) || null, queueRowId: id, sessionId: s.sessionId,
      state: 'queued', label: 'Queued', reason: null, harness: s.tr.runner, createdAt: now, updatedAt: now, updatedMs: createdMs, createdMs,
      submittedAt: null, acknowledgedAt: null, acknowledgementEvidence: null, attachments: [], history: [{ state: 'queued', at: now, reason: null }],
    };
    const scripted = api.scriptedReplies === true;
    if (text) {
      const deliver = setTimeout(() => {
        s.timers.delete(deliver);
        if (s.status !== 'running') return;
        inject(s, `${s.tty.prompt}${text}${NL}${NL}`);
        if (scripted) agentTakesNote(s, text); else inject(s, DEMO_MESSAGE_NOTE);
      }, MESSAGE_STEPS[2][2]);
      s.timers.add(deliver);
    }
    return { ok: true, message: messageNow(s.lastMessage) };
  });

  // ── WebSocket: PTY attach ────────────────────────────────────────────────
  // Handlers look the session up by id on every event (cur()), so a session that is restarted under
  // the same id (startSession again) keeps its viewers attached instead of dropping them.
  const snapshotFrame = (s) => ({ type: 'data', data: s.tty.raw || '\x1b[0m', offsetEnd: s.tty.rawBytes, generation: s.generation, frameKind: 'screen-snapshot' });
  demo.ws.handle((u) => { try { return new URL(u, location.href).pathname === '/agent/terminal'; } catch { return false; } }, (socket) => {
    let id = null;
    try { id = new URL(socket.url, location.href).searchParams.get('session'); } catch { /* ignore */ }
    const cur = () => (id ? sessions.get(id) : null);
    const first = cur();
    if (!first || first.status !== 'running') {
      socket.serverSend({ type: 'error', data: first ? 'Session has ended.' : 'No such session.' });
      setTimeout(() => socket.close(1008), 30);
      return;
    }
    // The viewer's first resize frame tells us how wide its terminal is. Wait briefly for it, lay the
    // scripted output out for that width, then send everything played so far in one frame.
    let attached = false;
    const attach = () => {
      const s = cur();
      if (attached || socket.readyState !== 1 || !s) return;
      attached = true;
      if (s.status === 'running') { rerender(s.tr, s.base, s.tty, s.cols, s.plan.steps); s.layoutCols = s.cols; }
      // A pane that already painted this session (the dashboard re-attaches on layout changes) must be
      // repainted in place: a screen-snapshot frame resets the emulator first, so nothing is written twice.
      const snapshot = viewerHasHistory(s.sessionId);
      s.sockets.add(socket);
      socket.serverSend({ type: 'data', data: s.tty.raw || '\x1b[0m', offsetEnd: s.tty.rawBytes, generation: s.generation, frameKind: snapshot ? 'screen-snapshot' : 'live' });
    };
    // A pane that is re-attaching already has a size and is showing a stale "Reconnecting..." line the
    // dashboard wrote itself: repaint it at once instead of waiting for a resize frame.
    const attachTimer = setTimeout(attach, viewerHasHistory(id) ? 0 : 700);
    // The pane can change width after attaching (a side panel opens, the window is resized). Lay the
    // scripted output out again for the new width and repaint the pane in place.
    let relayoutTimer = null;
    const relayout = () => {
      relayoutTimer = null;
      const s = cur();
      if (!s || s.status !== 'running' || !s.sockets.has(socket) || Math.abs(s.cols - s.layoutCols) < 2) return;
      rerender(s.tr, s.base, s.tty, s.cols, s.plan.steps);
      s.layoutCols = s.cols;
      socket.serverSend(snapshotFrame(s));
    };
    socket.onClientMessage((raw) => {
      const s = cur();
      if (!s) return;
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (m.type === 'resize' && m.data) {
        const cols = Math.floor(Number(m.data.cols)), rows = Math.floor(Number(m.data.rows));
        if (cols > 10 && cols < 500) s.cols = cols;
        if (rows > 2 && rows < 200) s.rows = rows;
        if (!attached) { clearTimeout(attachTimer); attach(); }
        else { clearTimeout(relayoutTimer); relayoutTimer = setTimeout(relayout, 350); }
      } else if (m.type === 'input' && typeof m.data === 'string') {
        s.tty.input(m.data);
      }
    });
    socket.addEventListener('close', () => { clearTimeout(attachTimer); clearTimeout(relayoutTimer); const s = cur(); if (s) s.sockets.delete(socket); });
  });
  // ── EventSource: /agent/logs/:slug/stream ────────────────────────────────
  // Only the ended-session recording ("Play recording") and the legacy code-output sidebar use
  // this. Wraps the shim's EventSource so the stream can be answered and then ended.
  function deliver(es, obj) {
    if (es.readyState === 2) return;
    const ev = new MessageEvent('message', { data: JSON.stringify(obj) });
    es.dispatchEvent(ev);
    if (typeof es.onmessage === 'function') es.onmessage(ev);
  }
  function closeLogStream(es) {
    if (es.readyState === 2) return;
    try { if (typeof es.onerror === 'function') es.onerror(new Event('error')); } catch { /* handler bug must not break the demo */ }
    try { es.close(); } catch { /* ignore */ }
  }
  function serveLogStream(es, url) {
    if (es.readyState === 2) return;
    const slug = decodeURIComponent(url.pathname.split('/')[3] || '');
    const sid = url.searchParams.get('session');
    const s = (sid && sessions.get(sid)) || findSession(slug) || [...sessions.values()].filter((x) => x.slug === slug).pop();
    if (!s) { deliver(es, { type: 'status', status: 'streaming' }); return; }
    const runner = s.tr.runner;
    if (s.status !== 'running') {
      deliver(es, { type: 'init', mode: 'cli-finished-screen', pty: true, runner, sessionId: s.sessionId });
      // Recorded geometry: the width the output was laid out for, so the replay fits the viewer's pane.
      const pane = paneSize(s.slug);
      const cols = clamp(pane ? pane.cols : Math.max(s.cols, s.layoutCols), 30, 220);
      const rows = clamp(pane ? pane.rows : s.rows, 8, 80);
      rerender(s.tr, s.base, s.tty, cols, s.plan.steps); // lay the recording out for this pane
      s.layoutCols = cols;
      deliver(es, { type: 'cli-finished-screen', sessionId: s.sessionId, data: s.tty.raw, cols, rows, geometrySource: 'recorded' });
      setTimeout(() => closeLogStream(es), 60);
      return;
    }
    deliver(es, { type: 'init', mode: 'cli-raw', pty: true, runner, sessionId: s.sessionId });
    deliver(es, { type: 'cli-raw', data: s.tty.raw, sessionId: s.sessionId });
    s.logStreams.add(es);
  }
  const BaseES = window.EventSource;
  if (BaseES && !BaseES.__cliReplay) {
    class ReplayEventSource extends BaseES {
      constructor(u, o) {
        super(u, o);
        try {
          const url = new URL(this.url, location.href);
          if (/^\/agent\/logs\/[^/]+\/stream$/.test(url.pathname)) setTimeout(() => serveLogStream(this, url), 120);
        } catch { /* not a log stream */ }
      }
    }
    ReplayEventSource.__cliReplay = true;
    ReplayEventSource.CONNECTING = 0; ReplayEventSource.OPEN = 1; ReplayEventSource.CLOSED = 2;
    window.EventSource = ReplayEventSource;
  }

  // ── WebSocket: plain shell drawer (/terminal) ────────────────────────────
  // Protocol: page sends {type:'input'|'resize', data}; server sends {type:'data', data}.
  // A fresh shell prints a notice and a prompt; the first one per page load also types
  // `claude "<prompt>"` for itself and replays that project's transcript.
  let shellAutoplayUsed = false;
  const shellPrompt = (cwd) => `${D}PS ${cwd}>${R} `;
  demo.ws.handle((u) => { try { return new URL(u, location.href).pathname === '/terminal'; } catch { return false; } }, (socket) => {
    let params;
    try { params = new URL(socket.url, location.href).searchParams; } catch { params = new URLSearchParams(); }
    const cwd = params.get('cwd') || cwdFor('acme-web');
    const slug = (cwd.split(/[\\/]/).filter(Boolean).pop() || 'acme-web');
    const all = demo.cliTranscripts || {};
    const tr = all[slug] || all['acme-web'] || all.default;
    const d = castDefaults();
    const description = slug === d.project ? d.description : ((demo.state && demo.state.shellDemo && demo.state.shellDemo.prompt) || d.description);
    const isClaudeTab = params.get('command') === 'claude';
    let cols = 100, closed = false, shellMode = true, scripted = false;
    const tty = new Tty({
      prompt: shellPrompt(cwd),
      send: (data, offsetEnd) => socket.serverSend({ type: 'data', data, offsetEnd }),
      onCommit: (line) => {
        if (scripted) return;
        if (line.trim()) tty.write(`${D}(demo) commands are simulated \u2014 nothing was executed.${R}${NL}`);
        if (shellMode) tty.setIdle(true);
      },
      onInterrupt: () => {},
    });
    let gotSize = () => {};
    const sized = new Promise((r) => { gotSize = r; setTimeout(r, 700); });
    socket.onClientMessage((raw) => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (m.type === 'resize' && m.data && Number(m.data.cols) > 10) { cols = Math.floor(Number(m.data.cols)); gotSize(); }
      else if (m.type === 'input' && typeof m.data === 'string') tty.input(m.data);
    });
    socket.addEventListener('close', () => { closed = true; });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms / (Number(api.speed) || 1)));
    const rt = { tty, cols: () => cols, sleep: async (ms) => { await sleep(ms); }, stopped: () => closed, rand: rng(hash32(`shell:${params.get('session') || slug}`)), startedAt: Date.now() };
    const base = { prompt: description, cwd, slug, runner: tr.runner, model: tr.model, modelLabel: tr.modelLabel || tr.model };
    const plan = planTranscript(tr, base, 46000);
    (async () => {
      await sized;
      await sleep(120);
      if (closed) return;
      if (isClaudeTab) {
        shellMode = false; tty.prompt = styleFor(tr.runner).prompt;
        await play(tr, base, rt, plan);
        if (!closed) tty.setIdle(true);
        return;
      }
      tty.write(`${D}# Orbit demo: scripted replay.${NL}# Nothing you type is executed.${R}${NL}`);
      tty.idle = true; tty.write('');
      if (shellAutoplayUsed || api.shellAutoplay === false) return;
      shellAutoplayUsed = true;
      await sleep(1400);
      if (closed || tty.buffer) return;
      const cmd = `claude "${description}"`;
      for (const ch of cmd) { if (closed) return; tty.input(ch); await sleep(28 + rt.rand() * 40); }
      await sleep(350);
      scripted = true;
      tty.input('\r');
      scripted = false;
      shellMode = false; tty.idle = false; tty.prompt = styleFor(tr.runner).prompt;
      await play(tr, base, rt, plan);
      if (closed) return;
      tty.write(`${CYAN}[orbit]${R} ${D}session ended${R}${NL}`);
      shellMode = true; tty.prompt = shellPrompt(cwd); tty.setIdle(true);
    })().catch((e) => { demo.log.errors.push({ kind: 'cli-shell', msg: String(e && e.message) }); });
  });
  api.shellAutoplay = true;

  // ── keep the Session Diagnostics panel fresh ─────────────────────────────
  // The real panel only repaints on lifecycle events, so elapsed time and the raw/viewer cursors
  // would freeze at their attach-time values while the replay runs. Ask the dashboard to re-probe
  // the lifecycle route (the same call its own watchdog makes) every few seconds. No-op if the
  // dashboard internals are absent.
  setInterval(() => {
    try {
      if (typeof _pdCliTerminals === 'undefined' || typeof _pdCliReconcileCompletion !== 'function') return;
      if (![...sessions.values()].some((s) => s.status === 'running')) return;
      for (const entry of _pdCliTerminals.values()) {
        if (entry && !entry._disposed && entry._ptyWs && entry._ptyWs.readyState === 1 && !entry._reconcileProbePending) {
          _pdCliReconcileCompletion(entry, { force: true, reason: 'demo-refresh' }).catch(() => {});
        }
      }
    } catch { /* dashboard internals changed; the panel just stays static */ }
  }, 2500);

  // ── auto-start: the CLI tab must never be empty ──────────────────────────
  // The cast session is started right here, at script load, before the dashboard has run a single poll.
  // The dashboard's first /agent/processes call (the project CLI tab can be open within a second, e.g.
  // `?scene=cli`) therefore already finds a running session instead of "No Code session yet", and its
  // later session-found transition (which prints a "Reconnecting..." line) never happens. The
  // scenario's own startSession call, when its timeline boots a moment later, adopts this session:
  // it fixes the start time and re-fits the remaining output to the run's schedule.
  //
  // Opt out with `window.__DEMO_CLI_AUTOSTART = false` (set before the runtime loads) or `?clistart=0`.
  // With ?autoplay=0 (no scenario) the full-length replay plays; with a scenario playing, the first
  // plan is the short one the scenario's 34 s first run needs.
  if (window.__DEMO_CLI_AUTOSTART !== false && queryParams.get('clistart') !== '0') {
    const withScenario = queryParams.get('autoplay') !== '0';
    startSession({ ...castDefaults(), ...(withScenario ? { durationMs: 38000, announce: false } : {}) });
  }
})();