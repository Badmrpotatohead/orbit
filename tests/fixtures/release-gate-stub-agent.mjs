import { execFileSync, spawnSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, rmSync, writeSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

const cwd = process.cwd();
let prompt = process.argv[2] || '';
if (!prompt) for await (const chunk of process.stdin) prompt += chunk;

const needsConsoleChild = /^STUB_VARIANT:\s*pty-(?:needs-input-commit|native-question-commit|needs-input-exit|report-before-commit)\s*$/mi.test(prompt);
if (needsConsoleChild && process.env.ORBIT_RELEASE_GATE_CONSOLE_CHILD !== '1') {
  const nodeCommand = String(
    execFileSync('where.exe', ['node.exe'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    }),
  ).trim().split(/\r?\n/)[0];
  const result = spawnSync(nodeCommand, [process.argv[1], ...process.argv.slice(2)], {
    cwd,
    env: { ...process.env, ORBIT_RELEASE_GATE_CONSOLE_CHILD: '1' },
    stdio: 'inherit',
    windowsHide: true,
  });
  process.exit(Number.isInteger(result.status) ? result.status : 1);
}

const number = prompt.match(/#(\d+[a-z]?)/i)?.[1];
const variant = prompt.match(/^STUB_VARIANT:\s*([^\r\n]+)/mi)?.[1]?.trim() || 'plain';
const file = prompt.match(/^STUB_FILE:\s*([^\r\n]+)/mi)?.[1]?.trim() || `runs/run-${number}.txt`;
if (!number) throw new Error('stub prompt number missing');
const queueRowId = prompt.match(/^\*\*Queue Row ID:\*\*\s*q(\d+)\s*$/mi)?.[1] || '';
const declaredNoCommitVariant = variant === 'expected-no-commit'
  || variant === 'pty-expected-no-commit';
const parkedExitVariant = variant === 'pty-needs-input-exit';
const lostExitVariant = variant === 'pty-lost-exit-commit';
const interactiveQuestionVariant = variant === 'pty-needs-input-commit'
  || variant === 'pty-native-question-commit';
const exactOutcomeVariant = variant === 'pty-exact-commit'
  || variant === 'pty-report-before-commit'
  || variant === 'pty-expected-no-commit'
  || interactiveQuestionVariant;
if (declaredNoCommitVariant && !queueRowId) {
  throw new Error(`${variant} requires an explicit Queue Row ID identity`);
}

const releaseGateRunId = String(process.env.ORBIT_RELEASE_GATE_RUN_ID || '').trim();
if (releaseGateRunId) {
  const configDir = String(process.env.ORBIT_CONFIG_DIR || '').trim();
  if (!configDir) throw new Error('release-gate observation requires ORBIT_CONFIG_DIR');
  await appendFile(
    path.join(configDir, 'release-gate-child-observations.ndjson'),
    `${JSON.stringify({
      runId: releaseGateRunId,
      pid: process.pid,
      number,
      queueRowId: queueRowId || null,
      argv: process.argv,
      envKeys: Object.keys(process.env).sort(),
    })}\n`,
  );
}
const git = (...args) => execFileSync(
  'git',
  ['-c', 'core.hooksPath=/dev/null', ...args],
  { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000 },
).trim();
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const writeConPtySync = (payload) => {
  let offset = 0;
  while (offset < payload.length) {
    const written = writeSync(process.stdout.fd, payload, offset, payload.length - offset);
    if (written <= 0) throw new Error('release-gate PTY accepted zero report bytes');
    offset += written;
  }
};
const gitRetry = (...args) => {
  for (let attempt = 0; ; attempt += 1) {
    try { return git(...args); }
    catch (error) {
      const detail = `${error?.stderr || ''}\n${error?.message || ''}`;
      if (attempt >= 20 || !/index\.lock|another git process|cannot lock ref/i.test(detail)) throw error;
      pause(50 * (attempt + 1));
    }
  }
};
const commitFileWithoutHooks = (file, content, message) => {
  for (let attempt = 0; attempt <= 20; attempt += 1) {
    const parent = gitRetry('rev-parse', 'HEAD');
    const temporaryRef = `refs/orbit/release-gate-${number}-${process.pid}-${attempt}`;
    const messageBytes = Buffer.byteLength(message);
    const contentBytes = Buffer.byteLength(content);
    const stream = [
      `commit ${temporaryRef}`,
      'mark :1',
      'author Orbit Release Gate <release-gate@example.invalid> 1 +0000',
      'committer Orbit Release Gate <release-gate@example.invalid> 1 +0000',
      `data ${messageBytes}`,
      message,
      `from ${parent}`,
      `M 100644 inline ${file}`,
      `data ${contentBytes}`,
      content,
      'get-mark :1',
      'done',
      '',
    ].join('\n');
    const output = execFileSync('git', ['fast-import', '--quiet', '--done'], {
      cwd, encoding: 'utf8', windowsHide: true, input: stream,
    });
    const nextCommit = String(output || '').match(/[0-9a-f]{40,64}/i)?.[0];
    if (!nextCommit) throw new Error(`fast-import did not return a commit: ${output}`);
    try {
      git('update-ref', 'HEAD', nextCommit, parent);
      git('update-ref', '-d', temporaryRef);
      return nextCommit;
    } catch (error) {
      try { git('update-ref', '-d', temporaryRef); } catch {}
      const detail = `${error?.stderr || ''}\n${error?.message || ''}`;
      if (attempt >= 20 || !/cannot lock ref|is at .* but expected|reference already exists/i.test(detail)) throw error;
      pause(50 * (attempt + 1));
    }
  }
  throw new Error('hookless fixture commit retries exhausted');
};
const createCommitObjectWithoutMovingHead = (file, content, message) => {
  const parent = gitRetry('rev-parse', 'HEAD');
  const temporaryRef = `refs/orbit/release-gate-hidden-${number}-${process.pid}`;
  const messageBytes = Buffer.byteLength(message);
  const contentBytes = Buffer.byteLength(content);
  const stream = [
    `commit ${temporaryRef}`,
    'mark :1',
    'author Orbit Release Gate <release-gate@example.invalid> 1 +0000',
    'committer Orbit Release Gate <release-gate@example.invalid> 1 +0000',
    `data ${messageBytes}`,
    message,
    `from ${parent}`,
    `M 100644 inline ${file}`,
    `data ${contentBytes}`,
    content,
    'get-mark :1',
    'done',
    '',
  ].join('\n');
  const output = execFileSync('git', ['fast-import', '--quiet', '--done'], {
    cwd, encoding: 'utf8', windowsHide: true, input: stream,
  });
  const nextCommit = String(output || '').match(/[0-9a-f]{40,64}/i)?.[0];
  if (!nextCommit) throw new Error(`fast-import did not return a hidden commit: ${output}`);
  git('update-ref', '-d', temporaryRef);
  return { parent, nextCommit };
};
const commitFileAtomically = (file, content, message) => {
  const lockDir = path.join(cwd, '.orbit', 'stub-git-commit.lock');
  for (let attempt = 0; attempt <= 480; attempt += 1) {
    let locked = false;
    try {
      mkdirSync(lockDir);
      locked = true;
      gitRetry('add', '--', file);
      git('commit', '--only', '-m', message, '--', file);
      return git('log', '-n', '1', '--format=%H', '--', file);
    } catch (error) {
      const detail = `${error?.stderr || ''}\n${error?.message || ''}`;
      if (attempt >= 480 || !/EEXIST|stub-git-commit\.lock|index\.lock|another git process|cannot lock ref|is at .* but expected|reference already exists/i.test(detail)) throw error;
      pause(Math.min(250, 25 * (attempt + 1)));
    } finally {
      if (locked) {
        try { rmSync(lockDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 }); } catch {}
      }
    }
  }
  throw new Error('atomic fixture commit retries exhausted');
};

if (variant === 'pty-capacity-blocker') {
  const barrierFile = prompt.match(/^STUB_BARRIER_FILE:\s*([^\r\n]+)/mi)?.[1]?.trim() || '';
  if (!barrierFile) throw new Error('pty-capacity-blocker requires STUB_BARRIER_FILE');
  const barrierTimeoutMs = Number(prompt.match(/^STUB_BARRIER_TIMEOUT_MS:\s*(\d+)/mi)?.[1]) || 120_000;
  const deadline = Date.now() + barrierTimeoutMs;
  while (!existsSync(barrierFile)) {
    if (Date.now() >= deadline) throw new Error(`capacity blocker barrier timed out: ${barrierFile}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  process.stdout.write(
    '<completion_report>\n'
      + 'STATUS: Completed\n'
      + 'COMMIT: none\n'
      + 'SUMMARY: deterministic PTY capacity blocker released\n'
      + 'FILES: none\n'
      + 'NOTES: release-gate timing barrier only\n'
      + '</completion_report>\n',
  );
  await new Promise(resolve => process.stdout.write('', resolve));
  await new Promise(resolve => setTimeout(resolve, 50));
  process.exit(0);
}

const sessionDir = variant === 'pty-expected-no-commit'
  ? path.join(String(process.env.ORBIT_CONFIG_DIR || cwd), 'release-gate-stub-sessions')
  : path.join(cwd, '.orbit', 'stub-sessions');
await mkdir(sessionDir, { recursive: true });
const stableAttemptNumber = variant === 'retry-kill'
  ? (file.match(/-(\d+)\.[^.]+$/)?.[1] || number)
  : number;
const attempts = Number(await readFile(path.join(sessionDir, `${stableAttemptNumber}.attempt`), 'utf8').catch(() => '0')) + 1;
await writeFile(path.join(sessionDir, `${stableAttemptNumber}.attempt`), String(attempts));
await writeFile(path.join(sessionDir, `${stableAttemptNumber}-attempt-${attempts}.jsonl`), JSON.stringify({ number, attempt: attempts }) + '\n');
const retryHiddenCommitPath = path.join(sessionDir, `${stableAttemptNumber}.hidden-commit.json`);

const readPtyAnswer = () => new Promise((resolve, reject) => {
  let input = '';
  const consoleInput = process.platform === 'win32'
    ? createReadStream('\\\\.\\CONIN$', { encoding: 'utf8', autoClose: true })
    : process.stdin;
  const priorRawMode = consoleInput === process.stdin && process.stdin.isRaw === true;
  const timeout = setTimeout(() => {
    cleanup();
    reject(new Error(`${variant} timed out waiting for PTY input`));
  }, 120_000);
  const onData = chunk => {
    input += String(chunk || '');
    const match = input.match(/^([^\r\n]*)(?:\r\n|\r|\n)/);
    if (!match) return;
    cleanup();
    resolve(match[1].trim());
  };
  const cleanup = () => {
    clearTimeout(timeout);
    consoleInput.off('data', onData);
    if (consoleInput === process.stdin) {
      try { process.stdin.setRawMode?.(priorRawMode); } catch {}
      process.stdin.pause();
    } else {
      consoleInput.destroy();
    }
  };
  consoleInput.setEncoding('utf8');
  // Real Claude/Codex TUIs put ConPTY into raw mode before reading keys. Mirror
  // that contract so a public terminal WebSocket write is consumed immediately
  // rather than remaining in PowerShell's canonical input buffer.
  if (consoleInput === process.stdin) {
    try { process.stdin.setRawMode?.(true); } catch {}
    process.stdin.resume();
  }
  consoleInput.on('data', onData);
});

if (variant === 'retry-kill' && attempts === 1) {
  await new Promise((resolve, reject) => {
    process.stderr.write('synthetic killed first attempt via SIGTERM\n', (error) => {
      if (error) {
        reject(error);
        return;
      }
      // Exercise an actual abrupt process termination. process.exit(137) only
      // imitates a POSIX shell's encoded status and did not reliably deliver a
      // child exit/close event through Electron's Windows process bridge.
      process.kill(process.pid, 'SIGTERM');
    });
  });
}

if (interactiveQuestionVariant || parkedExitVariant) {
  const questionBarrierFile = prompt.match(/^STUB_QUESTION_BARRIER_FILE:\s*([^\r\n]+)/mi)?.[1]?.trim() || '';
  const answerFile = prompt.match(/^STUB_ANSWER_FILE:\s*([^\r\n]+)/mi)?.[1]?.trim() || '';
  if (!questionBarrierFile || (!parkedExitVariant && !answerFile)) {
    throw new Error(`${variant} requires its question barrier and answer file`);
  }
  // Negative controls arrive first. Neither an embedded template nor malformed
  // JSON is a standalone idle sentinel, and the incomplete selector lacks the
  // exact live footer required by the rendered-screen detector.
  process.stdout.write('echoed source: {"orbit":"needs_input","question":"template only"} trailing text\n');
  process.stdout.write('{"orbit":"needs_input","question":"malformed"\n');
  process.stdout.write('1. stale alpha\n2. stale beta\nEnter to select\n');
  await new Promise(resolve => process.stdout.write('', resolve));
  const questionDeadline = Date.now() + 120_000;
  while (!existsSync(questionBarrierFile)) {
    if (Date.now() >= questionDeadline) throw new Error(`${variant} question barrier timed out: ${questionBarrierFile}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (variant === 'pty-needs-input-commit' || parkedExitVariant) {
    process.stdout.write('{"orbit":"needs_input","question":"Which release color should I use?"}\n');
  } else {
    process.stdout.write(
      '\x1b[2J\x1b[HWhich release channel should I use?\r\n\r\n'
        + '> 1. Stable\r\n'
        + '  2. Preview\r\n\r\n'
        + 'Enter to select / Arrow keys to navigate / Esc to cancel',
    );
  }
  await new Promise(resolve => process.stdout.write('', resolve));
  if (parkedExitVariant) {
    const exitBarrierFile = prompt.match(/^STUB_EXIT_BARRIER_FILE:\s*([^\r\n]+)/mi)?.[1]?.trim() || '';
    if (!exitBarrierFile) throw new Error(`${variant} requires STUB_EXIT_BARRIER_FILE`);
    const exitDeadline = Date.now() + 120_000;
    while (!existsSync(exitBarrierFile)) {
      if (Date.now() >= exitDeadline) throw new Error(`${variant} exit barrier timed out: ${exitBarrierFile}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    process.stderr.write('synthetic parked PTY owner exited before answer\n');
    process.exit(3);
  }
  const answer = await readPtyAnswer();
  if (!answer) throw new Error(`${variant} received an empty PTY answer`);
  await writeFile(answerFile, `${answer}\n`, 'utf8');
  process.stdout.write(`accepted answer: ${answer}\n`);
}

let commit = '';
  let hiddenCommit = null;
  const ptyVariant = variant.startsWith('pty-');
  const noCommitVariant = variant === 'no-commit'
    || variant === 'expected-no-commit'
    || variant === 'pty-expected-no-commit'
    || variant === 'pty-no-commit-report-shipped';
  if (variant === 'pre-existing') {
    commit = git('log', '-n', '1', '--format=%H', '--grep', `#${number}`);
  } else if (variant === 'late-commit') {
    const target = path.join(cwd, ...file.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, `release-gate ${number} late commit\n`);
    await new Promise(resolve => setTimeout(resolve, 400));
    commit = commitFileAtomically(file, `release-gate ${number} late commit\n`, `[Fixture] Prompt #${number} implementation`);
  } else if (variant === 'pty-report-before-commit') {
    const implementation = `release-gate ${number} attempt ${attempts}\n`;
    hiddenCommit = createCommitObjectWithoutMovingHead(
      file,
      implementation,
      `[Fixture] Prompt #${number} implementation`,
    );
    commit = hiddenCommit.nextCommit;
  } else if (variant === 'retry-kill') {
    const hidden = JSON.parse(await readFile(retryHiddenCommitPath, 'utf8'));
    const readyFile = path.join(sessionDir, `${stableAttemptNumber}.attempt-2-ready`);
    await writeFile(readyFile, `${hidden.nextCommit}\n`);
    const barrierFile = prompt.match(/^STUB_RETRY_BARRIER_FILE:\s*([^\r\n]+)/mi)?.[1]?.trim() || '';
    if (!barrierFile) throw new Error('retry-kill requires STUB_RETRY_BARRIER_FILE');
    const deadline = Date.now() + 120_000;
    while (!existsSync(barrierFile)) {
      if (Date.now() >= deadline) throw new Error(`retry-kill barrier timed out: ${barrierFile}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    git('update-ref', 'HEAD', hidden.nextCommit, hidden.parent);
    git('read-tree', '--reset', hidden.nextCommit);
    const target = path.join(cwd, ...file.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, `release-gate ${number} attempt 2\n`);
    commit = hidden.nextCommit;
  } else if (!noCommitVariant) {
    const target = path.join(cwd, ...file.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    const implementation = `release-gate ${number} attempt ${attempts}\n`;
    await writeFile(target, implementation);
    commit = commitFileAtomically(file, implementation, `[Fixture] Prompt #${number} implementation`);
  }
  if (lostExitVariant) {
    const commitReadyFile = prompt.match(/^STUB_COMMIT_READY_FILE:\s*([^\r\n]+)/mi)?.[1]?.trim() || '';
    const exitBarrierFile = prompt.match(/^STUB_EXIT_BARRIER_FILE:\s*([^\r\n]+)/mi)?.[1]?.trim() || '';
    if (!commitReadyFile || !exitBarrierFile) throw new Error(`${variant} requires commit-ready and exit barriers`);
    await writeFile(commitReadyFile, `${commit}\n`, 'utf8');
    while (!existsSync(exitBarrierFile)) await new Promise(resolve => setTimeout(resolve, 50));
  }

  const reportStatus = declaredNoCommitVariant
    ? 'Unchanged'
    : noCommitVariant && !ptyVariant
      ? 'Partial'
      : 'Shipped';
  const reportSummary = declaredNoCommitVariant
    ? 'No repository changes were expected or produced.'
    : variant === 'pty-report-before-commit'
      ? 'PTY report-before-commit exact ordering'
    : ptyVariant
      ? `PTY résumé α - ${variant}`
      : `deterministic release gate ${variant}`;
  const report = `<completion_report>\nSTATUS: ${reportStatus}\nCOMMIT: ${commit || 'none'}\nSUMMARY: ${reportSummary}\nFILES: ${noCommitVariant ? 'none' : file}\nNOTES: attempt ${attempts}\n</completion_report>`;
  const reportBeforeCommitVariant = variant === 'pty-report-before-commit';
  if (reportBeforeCommitVariant) {
    writeConPtySync(Buffer.from(`${report}\n`, 'utf8'));
  }
  if (exactOutcomeVariant) {
    const barrierFile = prompt.match(/^STUB_BARRIER_FILE:\s*([^\r\n]+)/mi)?.[1]?.trim() || '';
    if (!barrierFile) throw new Error(`${variant} requires STUB_BARRIER_FILE`);
    const deadline = Date.now() + 120_000;
    while (!existsSync(barrierFile)) {
      if (Date.now() >= deadline) throw new Error(`${variant} barrier timed out: ${barrierFile}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  if (reportBeforeCommitVariant) {
    git('update-ref', 'HEAD', hiddenCommit.nextCommit, hiddenCommit.parent);
    git('read-tree', '--reset', '-u', hiddenCommit.nextCommit);
    const commitReadyFile = prompt.match(/^STUB_COMMIT_READY_FILE:\s*([^\r\n]+)/mi)?.[1]?.trim() || '';
    if (!commitReadyFile) throw new Error(`${variant} requires STUB_COMMIT_READY_FILE`);
    await writeFile(commitReadyFile, `${hiddenCommit.nextCommit}\n`, 'utf8');
    const exitBarrierFile = prompt.match(/^STUB_EXIT_BARRIER_FILE:\s*([^\r\n]+)/mi)?.[1]?.trim() || '';
    if (!exitBarrierFile) throw new Error(`${variant} requires STUB_EXIT_BARRIER_FILE`);
    const exitDeadline = Date.now() + 120_000;
    while (!existsSync(exitBarrierFile)) {
      if (Date.now() >= exitDeadline) throw new Error(`${variant} exit barrier timed out: ${exitBarrierFile}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  const inheritedReportFile = exactOutcomeVariant
    ? prompt.match(/^STUB_REPORT_FILE:\s*([^\r\n]+)/mi)?.[1]?.trim() || ''
    : '';
  if (exactOutcomeVariant && !inheritedReportFile) {
    throw new Error(`${variant} requires STUB_REPORT_FILE`);
  }
  if (inheritedReportFile) {
    const reportTempFile = `${inheritedReportFile}.${process.pid}.tmp`;
    await writeFile(reportTempFile, `${report}\n`, 'utf8');
    await rename(reportTempFile, inheritedReportFile);
  }
  const emitReport = () => {
    if (lostExitVariant) return;
    if (ptyVariant) {
      const payload = Buffer.from(`${report}\n`, 'utf8');
      if (exactOutcomeVariant) {
        // The real PTY PowerShell wrapper emits this agent-owned file into the
        // ConPTY stream immediately before its exit banner. Direct Electron
        // stdout is not reliable on Windows for the ordinary immediate-exit
        // variants. The report-before-commit variant writes synchronously and
        // remains alive behind its barrier, so its first copy is already latched.
        return;
      } else {
        process.stdout.write(payload);
      }
      return;
    }
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: report }] } }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: report }) + '\n');
  };
  if (variant === 'disagree-status' || ptyVariant) {
    emitReport();
    await new Promise(resolve => setTimeout(resolve, ptyVariant ? 250 : 750));
  }

  const logName = variant === 'log-in-archive' ? 'COMPLETION_LOG.archive.md' : 'COMPLETION_LOG.md';
  const status = declaredNoCommitVariant
    ? 'Shipped'
    : noCommitVariant
      ? 'Partial'
      : 'Shipped';
  const logStatus = variant === 'disagree-status' ? 'Partial' : status;
  const logStatusLabel = logStatus === 'Shipped'
    ? '✅ Shipped'
    : logStatus === 'No-changes'
      ? '✅ No-changes'
      : '⚠️ Partial';
  const entryQueueRowId = declaredNoCommitVariant ? queueRowId : number;
  const entry = `\n## PROMPT #${number} — Release gate ${variant}\n**Status:** ${logStatusLabel}\n**Date:** 2026-07-18\n**Commit:** ${commit || 'none'}\n**Files changed:** ${noCommitVariant ? 'none' : file}\n**Queue Row ID:** q${entryQueueRowId}\n**Notes:** ${reportSummary}\n`;
  const legacyMarkdownVariants = new Set(['log-in-archive', 'disagree-status', 'chore-top']);
  if (!exactOutcomeVariant && legacyMarkdownVariants.has(variant)) {
    await appendFile(path.join(cwd, logName), entry);
  }

  if (variant === 'chore-top' && commit) {
    const logContent = await readFile(path.join(cwd, logName), 'utf8');
    commitFileWithoutHooks(logName, logContent, `chore: project completion for #${number}`);
  }

if (variant === 'expected-no-commit') {
  const payload = Buffer.from(
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: report }] } }) + '\n'
      + JSON.stringify({ type: 'result', subtype: 'success', result: report }) + '\n',
    'utf8',
  );
  let offset = 0;
  while (offset < payload.length) {
    const written = writeSync(process.stdout.fd, payload, offset, payload.length - offset);
    if (written <= 0) throw new Error('release-gate stdout accepted zero payload bytes');
    offset += written;
  }
  process.exit(0);
} else {
  if (variant !== 'disagree-status' && !ptyVariant) emitReport();
  if (ptyVariant) {
    for (let tick = 1; tick <= 10; tick += 1) {
      process.stdout.write(`PTY work continues ${tick}/10\n`);
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  if (variant === 'slow-exit') await new Promise(resolve => setTimeout(resolve, 1200));
  // Drain both pipes before the bounded exit. Natural shutdown can remain open
  // under Electron's Windows Node bridge, while an immediate forced exit can
  // discard the completion report when several fixtures finish close together.
  await new Promise(resolve => process.stdout.write('', resolve));
  await new Promise(resolve => process.stderr.write('', resolve));
  await new Promise(resolve => setTimeout(resolve, 50));
  process.exit(variant === 'pty-report-then-nonzero' ? 1 : 0);
}
