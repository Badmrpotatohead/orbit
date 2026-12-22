const fs = require('fs/promises');
const os = require('os');
const path = require('path');

const SINK_PATH = path.join(os.homedir(), '.orbit', 'agy-subscription-usage.jsonl');
const QUOTA_METERS = ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'];

/*
 * agy's status-line payload reports cumulative per-conversation token snapshots,
 * not per-turn deltas. The command can fire many times per turn, including idle
 * and zero-token snapshots. The downstream ingester owns per-conversation
 * delta/peak calculation; this script only records raw snapshots.
 */

function numberOrDefault(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function stringOrNull(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function readQuota(payload) {
  const source = payload && typeof payload.quota === 'object' && payload.quota !== null ? payload.quota : {};
  const quota = {};

  for (const meter of QUOTA_METERS) {
    const entry = source[meter] && typeof source[meter] === 'object' ? source[meter] : {};
    quota[meter] = {
      remaining_fraction: numberOrDefault(Number(entry.remaining_fraction), null),
      reset_time: stringOrNull(entry.reset_time),
      reset_in_seconds: numberOrDefault(Number(entry.reset_in_seconds), null),
    };
  }

  return quota;
}

function normalizePayload(payload) {
  const contextWindow =
    payload && typeof payload.context_window === 'object' && payload.context_window !== null
      ? payload.context_window
      : {};
  const model = payload && typeof payload.model === 'object' && payload.model !== null ? payload.model : {};

  return {
    ts: new Date().toISOString(),
    conversation_id: stringOrNull(payload && payload.conversation_id),
    session_id: stringOrNull(payload && payload.session_id),
    model_id: stringOrNull(model.id),
    plan_tier: stringOrNull(payload && payload.plan_tier),
    product: stringOrNull(payload && payload.product),
    agent_state: stringOrNull(payload && payload.agent_state),
    input_tokens: readNumber(contextWindow.total_input_tokens, 0),
    output_tokens: readNumber(contextWindow.total_output_tokens, 0),
    used_percentage: readNumber(contextWindow.used_percentage, 0),
    context_window_size: readNumber(contextWindow.context_window_size, 0),
    quota: readQuota(payload),
  };
}

function formatPercent(fraction) {
  return Number.isFinite(fraction) ? `${(fraction * 100).toFixed(1)}%` : null;
}

function buildStatusLine(payload, record) {
  const model = payload && typeof payload.model === 'object' && payload.model !== null ? payload.model : {};
  const modelName = stringOrNull(model.display_name) || record.model_id || 'agy';
  const state = record.agent_state ? ` (${record.agent_state})` : '';
  const weekly = record.quota && record.quota['gemini-weekly'];
  const weeklyPercent = weekly ? formatPercent(weekly.remaining_fraction) : null;
  const quotaText = weeklyPercent ? ` · wk ${weeklyPercent}` : '';

  if (modelName === 'agy' && record.input_tokens === 0 && record.output_tokens === 0 && !quotaText && !state) {
    return 'agy';
  }

  return `${modelName}${state} · in ${record.input_tokens} / out ${record.output_tokens}${quotaText}`;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function appendRecord(record) {
  await fs.mkdir(path.dirname(SINK_PATH), { recursive: true });
  await fs.appendFile(SINK_PATH, `${JSON.stringify(record)}\n`, 'utf8');
}

async function main() {
  let statusLine = 'agy';

  try {
    const stdin = await readStdin();
    if (stdin.trim().length === 0) {
      return;
    }

    const payload = JSON.parse(stdin);
    const record = normalizePayload(payload);
    statusLine = buildStatusLine(payload, record);

    try {
      await appendRecord(record);
    } catch (error) {
      process.stderr.write(
        `[agy-subscription-statusline] ${error instanceof Error ? error.stack || error.message : String(error)}\n`,
      );
    }
  } catch (error) {
    process.stderr.write(
      `[agy-subscription-statusline] ${error instanceof Error ? error.stack || error.message : String(error)}\n`,
    );
  } finally {
    process.stdout.write(statusLine);
  }
}

main()
  .catch((error) => {
    process.stderr.write(
      `[agy-subscription-statusline] ${error instanceof Error ? error.stack || error.message : String(error)}\n`,
    );
    process.stdout.write('agy');
  })
  .finally(() => {
    process.exitCode = 0;
  });
