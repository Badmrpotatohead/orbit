// ============================================================
// Orbit — Slack + Discord Notification Helpers
// ============================================================
// Fire-and-forget notification tools. All are WRITE tools
// requiring approval. Webhook URLs come from vault — never
// exposed in responses.

import { getSecret } from './vault.js';

// ── Structured error helper ─────────────────────────────────
function notifyError(code, message) {
  return { error: true, code, message };
}

// ── Slack ────────────────────────────────────────────────────

function getSlackAuth() {
  // Prefer bot token, fall back to incoming webhook
  const token = getSecret('slack') || getSecret('SLACK_BOT_TOKEN');
  const webhook = getSecret('slack_webhook') || getSecret('SLACK_WEBHOOK_URL');
  if (!token && !webhook) throw notifyError('NOT_CONFIGURED', 'Slack not configured. Add "slack" (bot token) or "slack_webhook" (incoming webhook URL) to Orbit Vault.');
  return { token, webhook };
}

export async function slackNotify(channel, message) {
  const { token, webhook } = getSlackAuth();

  if (token) {
    // Use Slack Web API chat.postMessage
    const res = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ channel, text: message }),
      signal: AbortSignal.timeout(30000),
    });
    const data = await res.json();
    if (!data.ok) throw notifyError('SLACK_ERROR', `Slack API error: ${data.error}`);
    return { ok: true, ts: data.ts, channel: data.channel };
  }

  // Incoming webhook — channel is baked into the webhook URL
  const res = await fetch(webhook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: message }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw notifyError('SLACK_ERROR', `Slack webhook error ${res.status}: ${body}`);
  }
  return { ok: true, channel: channel || '(webhook default)' };
}

export async function slackDeployNotify(project, channel, deployInfo) {
  // deployInfo: { id, state/status, url, created } from vercel or railway status
  const state = deployInfo.state || deployInfo.status || 'unknown';
  const emoji = state === 'READY' || state === 'SUCCESS' ? ':white_check_mark:' : ':warning:';
  const url = deployInfo.url ? (deployInfo.url.startsWith('http') ? deployInfo.url : `https://${deployInfo.url}`) : 'N/A';
  const created = deployInfo.created ? new Date(typeof deployInfo.created === 'number' ? deployInfo.created : deployInfo.created).toISOString() : 'N/A';

  const text = [
    `${emoji} *${project}* deploy: *${state}*`,
    `ID: \`${deployInfo.id || 'N/A'}\``,
    `URL: ${url}`,
    `Created: ${created}`,
  ].join('\n');

  return slackNotify(channel, text);
}

// ── Discord ─────────────────────────────────────────────────

function getDiscordWebhook(project) {
  // Try project-specific first, then global
  const webhook = (project && getSecret(`discord_webhook_${project}`))
    || getSecret('discord_webhook')
    || getSecret('DISCORD_WEBHOOK_URL');
  if (!webhook) throw notifyError('NOT_CONFIGURED', 'Discord not configured. Add "discord_webhook" (or "discord_webhook_{project}") to Orbit Vault.');
  return webhook;
}

export async function discordNotify(project, message) {
  const webhook = getDiscordWebhook(project);
  const res = await fetch(webhook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: message }),
    signal: AbortSignal.timeout(30000),
  });
  // Discord returns 204 on success
  if (res.status === 204 || res.ok) return { ok: true };
  const body = await res.text().catch(() => '');
  throw notifyError('DISCORD_ERROR', `Discord webhook error ${res.status}: ${body}`);
}
