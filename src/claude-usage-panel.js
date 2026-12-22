const PTY_ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
const CLAUDE_USAGE_TZ = 'America/New_York';

export function stripClaudeUsageText(raw) {
  return String(raw || '')
    .replace(PTY_ANSI_RE, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function getTimeZoneParts(date, timeZone = CLAUDE_USAGE_TZ) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const out = {};
  for (const part of parts) {
    if (part.type !== 'literal') out[part.type] = Number(part.value);
  }
  return out;
}

function getTimeZoneOffsetMs(date, timeZone = CLAUDE_USAGE_TZ) {
  const p = getTimeZoneParts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - date.getTime();
}

function zonedDateTimeToUnixSeconds({ year, month, day, hour, minute = 0, second = 0 }, timeZone = CLAUDE_USAGE_TZ) {
  let utcMs = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  for (let i = 0; i < 2; i++) {
    utcMs = Date.UTC(year, month - 1, day, hour, minute, second, 0) - getTimeZoneOffsetMs(new Date(utcMs), timeZone);
  }
  return Math.floor(utcMs / 1000);
}

export function parseClaudeUsageTime(value, nowMs = Date.now()) {
  const text = String(value || '').trim().replace(/\s*\([^)]*\)\s*$/, '');
  const m = text.match(/^(?:(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s*(?:,|\s+at\b)?\s*)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)$/i);
  if (!m) return null;
  const monthNames = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const nowParts = getTimeZoneParts(new Date(nowMs), CLAUDE_USAGE_TZ);
  let hour = parseInt(m[3], 10);
  const minute = m[4] ? parseInt(m[4], 10) : 0;
  const meridiem = m[5].toLowerCase();
  if (meridiem === 'pm' && hour < 12) hour += 12;
  if (meridiem === 'am' && hour === 12) hour = 0;
  let year = nowParts.year;
  let month = nowParts.month;
  let day = nowParts.day;
  if (m[1] && m[2]) {
    month = monthNames.indexOf(m[1].slice(0, 3).toLowerCase()) + 1;
    day = parseInt(m[2], 10);
  }
  let unix = zonedDateTimeToUnixSeconds({ year, month, day, hour, minute }, CLAUDE_USAGE_TZ);
  if (m[1] && unix * 1000 < nowMs - 30 * 24 * 60 * 60 * 1000) {
    unix = zonedDateTimeToUnixSeconds({ year: year + 1, month, day, hour, minute }, CLAUDE_USAGE_TZ);
  } else if (!m[1] && unix * 1000 <= nowMs) {
    const next = new Date(zonedDateTimeToUnixSeconds({ year, month, day, hour: 12 }, CLAUDE_USAGE_TZ) * 1000);
    next.setUTCDate(next.getUTCDate() + 1);
    const p = getTimeZoneParts(next, CLAUDE_USAGE_TZ);
    unix = zonedDateTimeToUnixSeconds({ year: p.year, month: p.month, day: p.day, hour, minute }, CLAUDE_USAGE_TZ);
  }
  return Number.isFinite(unix) ? unix : null;
}

export function hasClaudeRenderedUsagePanel(renderedScreen) {
  const clean = stripClaudeUsageText(renderedScreen);
  const text = clean.replace(/\s+/g, ' ').trim();
  const hasPct = /\b\d{1,3}%\s+used\b/i.test(text);
  const hasFiveHour = /\b(?:5[-\s]?hour|Current session|session)\b/i.test(text);
  const hasWeek = /\b(?:7[-\s]?day|week|weekly|Current week)\b/i.test(text);
  return hasPct && hasFiveHour && hasWeek;
}

export function parseClaudeUsageSnapshot(rawText, nowMs = Date.now()) {
  const clean = stripClaudeUsageText(rawText);
  const lines = clean.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const result = { fiveHour: null, sevenDay: null, fable: null };
  let account = null;
  let plan = null;
  for (const line of lines) {
    const accountMatch = line.match(/^(?:account|email)\s*[:\-]\s*(.+)$/i);
    const planMatch = line.match(/^(?:plan|subscription)\s*[:\-]\s*(.+)$/i);
    if (accountMatch && !account) account = accountMatch[1].trim();
    if (planMatch && !plan) plan = planMatch[1].trim();
  }
  const rows = [
    ['fiveHour', /Current session|5[-\s]?hour/i],
    ['fable', /Current week\s*\(Fable\)|\bfable\b/i],
    ['sevenDay', /Current week\s*\(all models\)|7[-\s]?day|week(?:ly)?/i],
  ];
  const splitRowSegments = line => {
    const text = String(line || '');
    const matches = [...text.matchAll(/Current session|Current week\s*\([^)]+\)|5[-\s]?hour|7[-\s]?day|weekly?|\bfable\b/gi)];
    if (matches.length <= 1) return [text];
    return matches.map((match, index) => text.slice(match.index, matches[index + 1]?.index).trim()).filter(Boolean);
  };
  const resetRe = /Resets\s+(.+?)(?:\s{2,}|\s*Current\s|$)/i;
  for (let i = 0; i < lines.length; i++) {
    const segments = splitRowSegments(lines[i]);
    for (const line of segments) {
      const pctInline = String(line || '').match(/(\d+)%\s+used/i);
      if (pctInline) {
        const row = rows.find(([, re]) => re.test(line));
        if (row && !result[row[0]]) {
          const pct = Math.max(0, Math.min(100, parseInt(pctInline[1], 10)));
          const resetMatch = line.match(resetRe);
          result[row[0]] = {
            pct,
            usedPct: pct,
            resetsAt: resetMatch ? parseClaudeUsageTime(resetMatch[1], nowMs) : null,
          };
        }
        continue;
      }

      const row = rows.find(([, re]) => re.test(line));
      if (row && !result[row[0]]) {
        for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
          const pctMatch = String(lines[j] || '').match(/(\d+)%\s+used/i);
          if (!pctMatch) continue;
          const pct = Math.max(0, Math.min(100, parseInt(pctMatch[1], 10)));
          const resetLine = lines[j + 1] || '';
          const resetMatch = resetLine.match(resetRe);
          result[row[0]] = {
            pct,
            usedPct: pct,
            resetsAt: resetMatch ? parseClaudeUsageTime(resetMatch[1], nowMs) : null,
          };
          break;
        }
      }
    }
  }
  if (!result.fiveHour && !result.sevenDay && !result.fable) return null;
  return {
    ...result,
    ...(account ? { account } : {}),
    ...(plan ? { plan } : {}),
    lastUpdated: nowMs,
    connected: true,
    needsReconnect: false,
    error: null,
  };
}

export function claudeUsageScreenTail(renderedScreen, maxChars = 2000) {
  return stripClaudeUsageText(renderedScreen).split(/\r?\n/).slice(-24).join('\n').slice(-maxChars);
}
