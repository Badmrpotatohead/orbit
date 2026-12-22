'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readableTranscript } = require('./readable-transcript.js');
const { captureNotice } = require('./capture-notice.js');

// Store only meeting content, never provider handles, credentials or resumable agent state.
async function archiveMeeting(runtime, record) {
  const id = createHash('sha256').update(record.id).digest('hex');
  const dir = path.join(runtime.dataDir, 'history');
  const data = { id, meetingUrl: record.meetingUrl, expiresAt: record.expiresAt,
    startedAtMs: record.startedAtMs,
    captureNotice: captureNotice(record),
    historyTruncated: !!record.historyTruncated,
    transcript: record.segments.map(s => ({ speaker: s.speakerLabel || 'Speaker', text: s.text, isFinal: s.isFinal,
      startMs: s.startMs, endMs: s.endMs })),
    messages: (record.assistant?.messages || []).map(m => ({ role: m.role, text: m.text, status: m.status })) };
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, id + '.tmp'), JSON.stringify(data), { mode: 0o600 });
  await fs.rename(path.join(dir, id + '.tmp'), path.join(dir, id + '.json'));
}

async function meetingHistory(runtime, { id, remove = false } = {}) {
  if (id !== undefined && !/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid saved meeting.');
  const dir = path.join(runtime.dataDir, 'history');
  const files = await fs.readdir(dir).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const rows = [];
  let selected;
  for (const file of files.filter(f => /^[a-f0-9]{64}\.json$/.test(f))) {
    const target = path.join(dir, file);
    const data = JSON.parse(await fs.readFile(target, 'utf8'));
    if (!data.captureNotice && runtime.record?.id && createHash('sha256').update(runtime.record.id).digest('hex') === data.id) {
      data.captureNotice = captureNotice(runtime.record);
    }
    if (!Number.isFinite(data.expiresAt) || runtime.clock() >= data.expiresAt || remove && data.id === id) {
      await fs.rm(target, { force: true }); continue;
    }
    const savedAtMs = (await fs.stat(target)).mtimeMs;
    if (data.id === id) selected = { ...data, savedAtMs, ...readableTranscript({ ...data, savedAtMs }) };
    rows.push({ id: data.id, meetingUrl: data.meetingUrl, startedAtMs: data.startedAtMs, savedAtMs,
      segmentCount: data.transcript?.length || 0 });
  }
  if (id && !remove && !selected) throw new Error('Saved meeting is unavailable or its retention period has ended.');
  return id && !remove ? selected : rows.sort((a, b) => (b.startedAtMs || b.savedAtMs) - (a.startedAtMs || a.savedAtMs));
}
module.exports = { archiveMeeting, meetingHistory };
