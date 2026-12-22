import { open, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { scanPtyCompletionReportTail } from './pty-completion-report-scanner.js';
import { compareCompletionCaptures } from './completion-capture-quality.js';

export function selectClaudeCompletionEvidence(text, identity, now = Date.now()) {
  let candidate = null;
  const conflicts = [];
  for (const line of String(text).split('\n')) {
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record.type !== 'assistant' || record.message?.role !== 'assistant'
      || record.sessionId !== identity.claudeSessionId
      || !record.cwd || resolve(record.cwd) !== resolve(identity.cwd)
      || !Number.isFinite(Date.parse(record.timestamp))
      || Date.parse(record.timestamp) < identity.startedAt
      || Date.parse(record.timestamp) > now) continue;
    const content = record.message.content;
    if (!Array.isArray(content) || content.some(part => part.type === 'tool_use')) continue;
    const body = content.filter(part => part.type === 'text').map(part => part.text).join('\n').trim();
    const reportBlocks = [];
    for (const match of body.matchAll(/<completion_report>[\s\S]*?<\/completion_report>/gi)) {
      const before = body.slice(0, match.index);
      let fence = null;
      for (const line of before.split(/\r?\n/)) {
        const marker = line.match(/^\s*(`{3,}|~{3,})/);
        if (!marker) continue;
        const kind = marker[1][0];
        if (!fence) fence = { kind, length: marker[1].length };
        else if (fence.kind === kind && marker[1].length >= fence.length) fence = null;
      }
      const lineStart = before.lastIndexOf('\n') + 1;
      const linePrefix = before.slice(lineStart);
      const precedingLine = before.slice(0, Math.max(0, lineStart - 1)).trimEnd().split(/\r?\n/).at(-1) || '';
      if (fence || /^\s*>/.test(linePrefix)
        || /^\s*(?:example|quotation|quote|demonstration|sample|template)\s*:?\s*$/i.test(precedingLine)) continue;
      reportBlocks.push({ rawReport: match[0], end: match.index + match[0].length });
    }
    // Only a final, unquoted report is evidence; fenced demonstrations and
    // prose after a report indicate that the assistant is still working.
    if (reportBlocks.length === 0 || body.slice(reportBlocks.at(-1).end).trim()) continue;
    for (const { rawReport } of reportBlocks) {
      const scan = scanPtyCompletionReportTail(rawReport);
      if (!scan.shouldClose) continue;
      const next = { ...scan, rawReport, runIdentity: identity.runIdentity,
        source: 'claude-assistant-transcript', observedAt: record.timestamp };
      const quality = compareCompletionCaptures(candidate, next);
      if (quality.action === 'conflict') conflicts.push({ reason: quality.reason, rawReport });
      if (quality.action === 'upgrade') candidate = next;
    }
  }
  return { candidate, conflicts };
}

// Only the UUID explicitly assigned at launch is eligible. This intentionally
// does not use session-manager's newest-file resume discovery.
export async function recoverClaudeCompletionReport(identity) {
  if (!identity?.claudeSessionId || !identity.runIdentity || !identity.startedAt || !identity.cwd) {
    return { candidate: null, conflicts: [], reason: 'launch-identity-unavailable' };
  }
  const projects = join(identity.configDir, 'projects');
  let dirs;
  try { dirs = await readdir(projects, { withFileTypes: true }); }
  catch (error) { return { candidate: null, conflicts: [], reason: `transcript-store: ${error.message}` }; }
  if (dirs.length > 512) return { candidate: null, conflicts: [], reason: 'transcript-directory-bound' };
  let result = { candidate: null, conflicts: [], reason: 'exact-session-report-unavailable' };
  for (const dir of dirs) {
    if (!dir.isDirectory() || dir.isSymbolicLink()) continue;
    const path = join(projects, dir.name, `${identity.claudeSessionId}.jsonl`);
    let handle;
    try {
      handle = await open(path, 'r');
      const stats = await handle.stat();
      const length = Math.min(stats.size, 8 * 1024 * 1024);
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, stats.size - length);
      const selected = selectClaudeCompletionEvidence(buf.subarray(0, bytesRead).toString('utf8'), identity);
      result.conflicts.push(...selected.conflicts);
      if (selected.candidate) {
        if (result.candidate) result.conflicts.push({ reason: 'duplicate-session-artifact', path });
        else result.candidate = { ...selected.candidate, sourcePath: path };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') result.reason = `transcript-read: ${path}: ${error.message}`;
    } finally { await handle?.close(); }
  }
  return result;
}

export async function persistCompletionArtifact(path, evidence) {
  const handle = await open(path, 'w');
  try {
    await handle.writeFile(JSON.stringify(evidence));
    await handle.sync();
  } finally { await handle.close(); }
  return path;
}
