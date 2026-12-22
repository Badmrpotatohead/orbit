// ============================================================
// Orbit — Agent Sessions structured-stream mode spike
// ============================================================
// The measurement the design's conversation surface was waiting on.
//
// The design renders a CONVERSATION built from structured events, never from terminal
// bytes parsed with regular expressions. Three things had to be true for that to be
// buildable, and none of them were measured:
//
//   1. that bidirectional `stream-json` works WITHOUT `--print` (the CLI's own --help
//      says it does not, which would have made this a headless path with billing and
//      terms-of-service exposure);
//   2. that it bills as a subscription session rather than against API credit;
//   3. that permission asks arrive on a channel Orbit can answer through a governed
//      path, rather than as a prompt painted on a screen.
//
// This script answers all three by running one real turn and recording what happened.
//
// IT SPENDS A MODEL TURN on the operator's own account, and it uses the isolated Agent
// Sessions config dir so it cannot displace an interactive session the operator has open.
//
// RUN IT:
//   ORBIT_STREAM_SPIKE=1 node scripts/agent-sessions-stream-mode-spike.mjs
//
// Output: context/audits/agent-sessions-stream-mode-evidence.json

import { spawn } from '../src/managed-child-process.js';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { AGENT_SESSION_CONFIG_DIR_NAME } from '../src/agent-sessions/recorded-outcomes.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const CONFIG_DIR = join(homedir(), '.orbit', AGENT_SESSION_CONFIG_DIR_NAME);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function resolveCli() {
  if (process.env.ORBIT_AGENT_CLI_PATH) return process.env.ORBIT_AGENT_CLI_PATH;
  const candidate = join(process.env.USERPROFILE || homedir(), '.local', 'bin', 'claude.exe');
  return existsSync(candidate) ? candidate : null;
}

async function main() {
  if (process.env.ORBIT_STREAM_SPIKE !== '1') {
    console.log('Refusing to run unattended: this starts a real model turn on your own account.');
    console.log('Re-run with ORBIT_STREAM_SPIKE=1 with an operator present.');
    process.exit(2);
  }
  const cli = resolveCli();
  if (!cli) { console.log('Agent CLI not found; set ORBIT_AGENT_CLI_PATH.'); process.exit(2); }
  if (!existsSync(join(CONFIG_DIR, '.credentials.json'))) {
    console.log(`The isolated config dir ${CONFIG_DIR} is not signed in.`);
    process.exit(2);
  }

  const workdir = mkdtempSync(join(tmpdir(), 'orbit-stream-spike-'));
  const target = 'spike.txt';

  // The desktop application's own flag set, minus the flags specific to its session
  // management. Crucially: NO --print.
  const args = [
    '--output-format', 'stream-json',
    '--input-format', 'stream-json',
    '--include-partial-messages',
    '--verbose',
    '--permission-prompt-tool', 'stdio',
  ];

  const child = spawn(cli, args, {
    cwd: workdir,
    env: { ...process.env, CLAUDE_CONFIG_DIR: CONFIG_DIR },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const events = [];
  const findings = {
    generatedAt: new Date().toISOString(),
    cli,
    args,
    printFlagUsed: args.includes('--print'),
    isolatedConfigDir: CONFIG_DIR,
  };
  let out = '';
  let stderr = '';
  let permissionAsk = null;
  let answered = false;

  child.stdout.on('data', (chunk) => {
    out += chunk.toString();
    for (const line of chunk.toString().split('\n')) {
      const text = line.trim();
      if (!text.startsWith('{')) continue;
      let event = null;
      try { event = JSON.parse(text); } catch { continue; }
      events.push(event);

      // The permission channel. Answering it here is the whole point: if this works, the
      // design's approval card is answering a structured request rather than synthesising
      // a keystroke into a screen.
      if (event.type === 'control_request' && event.request?.subtype === 'can_use_tool' && !answered) {
        answered = true;
        permissionAsk = event;
        const reply = {
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: event.request_id,
            response: { behavior: 'allow', updatedInput: event.request.input },
          },
        };
        try { child.stdin.write(`${JSON.stringify(reply)}\n`); } catch { /* recorded below */ }
      }
    }
  });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

  await delay(2500);
  child.stdin.write(`${JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: `Create a file called ${target} containing the word hello. Then stop.` }] },
  })}\n`);

  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && !events.some((e) => e.type === 'result')) await delay(400);

  const init = events.find((e) => e.type === 'system' && e.subtype === 'init') || null;
  const rateLimit = events.find((e) => e.type === 'rate_limit_event') || null;
  const result = events.find((e) => e.type === 'result') || null;

  const topLevel = {};
  const inner = {};
  for (const event of events) {
    const key = `${event.type}${event.subtype ? `:${event.subtype}` : ''}`;
    topLevel[key] = (topLevel[key] || 0) + 1;
    if (event.type === 'stream_event' && event.event?.type) {
      inner[event.event.type] = (inner[event.event.type] || 0) + 1;
    }
  }

  findings.ranWithoutPrint = true;
  findings.cliVersion = init?.claude_code_version ?? null;
  findings.model = init?.model ?? null;
  findings.permissionMode = init?.permissionMode ?? null;

  // THE BILLING ANSWER. `apiKeySource: "none"` means no API key is in play, and a
  // five-hour rate-limit window is the subscription's window rather than API metering.
  // `total_cost_usd` on the result is an informational estimate, not a charge to a key.
  findings.billing = {
    apiKeySource: init?.apiKeySource ?? null,
    rateLimitType: rateLimit?.rate_limit_info?.rateLimitType ?? null,
    rateLimitStatus: rateLimit?.rate_limit_info?.status ?? null,
    overageStatus: rateLimit?.rate_limit_info?.overageStatus ?? null,
    resultTotalCostUsd: result?.total_cost_usd ?? null,
    readsAsSubscription: (init?.apiKeySource === 'none')
      && (rateLimit?.rate_limit_info?.rateLimitType === 'five_hour'),
  };

  findings.permission = {
    askArrived: !!permissionAsk,
    subtype: permissionAsk?.request?.subtype ?? null,
    toolName: permissionAsk?.request?.tool_name ?? null,
    displayName: permissionAsk?.request?.display_name ?? null,
    description: permissionAsk?.request?.description ?? null,
    inputKeys: permissionAsk?.request?.input ? Object.keys(permissionAsk.request.input) : [],
    permissionSuggestions: permissionAsk?.request?.permission_suggestions ?? null,
    hasToolUseId: !!permissionAsk?.request?.tool_use_id,
    answered,
    // The decisive check: the agent could only have written the file if the answer landed.
    actionCompletedAfterAnswer: existsSync(join(workdir, target)),
  };

  findings.eventInventory = { topLevel, streamEventInner: inner, totalEvents: events.length };
  findings.resultKeys = result ? Object.keys(result).sort() : [];
  findings.stderrBytes = stderr.length;

  findings.verdict = (findings.billing.readsAsSubscription
    && findings.permission.askArrived
    && findings.permission.actionCompletedAfterAnswer)
    ? 'STRUCTURED_MODE_VIABLE_ON_SUBSCRIPTION'
    : 'NOT_PROVED';

  try { child.kill(); } catch { /* already gone */ }
  await delay(300);
  try { rmSync(workdir, { recursive: true, force: true }); } catch { /* best effort */ }

  const outPath = join(repoRoot, 'context', 'audits', 'agent-sessions-stream-mode-evidence.json');
  writeFileSync(outPath, `${JSON.stringify(findings, null, 2)}\n`, 'utf8');

  console.log('Orbit — Agent Sessions structured-stream spike');
  console.log(`cli ${findings.cliVersion}  model ${findings.model}  --print used: ${findings.printFlagUsed}`);
  console.log(`billing      : apiKeySource=${findings.billing.apiKeySource} rateLimit=${findings.billing.rateLimitType} -> subscription=${findings.billing.readsAsSubscription}`);
  console.log(`permission   : ask=${findings.permission.askArrived} tool=${findings.permission.toolName} answered=${findings.permission.answered} actionCompleted=${findings.permission.actionCompletedAfterAnswer}`);
  console.log(`events       : ${findings.eventInventory.totalEvents} (${Object.keys(topLevel).length} top-level types)`);
  console.log(`verdict      : ${findings.verdict}`);
  console.log(`report       : ${outPath}`);
  process.exit(findings.verdict === 'STRUCTURED_MODE_VIABLE_ON_SUBSCRIPTION' ? 0 : 1);
}

await main();
