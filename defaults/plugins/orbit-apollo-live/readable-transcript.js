'use strict';
const { captureNotice } = require('./capture-notice.js');

function readableTranscript(record) {
  const segments = record.segments || record.transcript || [];
  const started = Number.isFinite(record.startedAtMs) ? new Date(record.startedAtMs) : null;
  const saved = Number.isFinite(record.savedAtMs) ? new Date(record.savedAtMs) : null;
  const date = started || saved;
  const validDate = date && Number.isFinite(date.getTime()) ? date : null;
  const id = String(record.id || 'unknown').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 12);
  const label = validDate ? validDate.toISOString().replace(/[:.]/g, '-').replace('T', '_') : 'date-unknown';
  const lines = ['Apollo Live — Meeting transcript', 'Meeting: ' + id];
  if (validDate) lines.push((started ? 'Started: ' : 'Saved: ') + validDate.toISOString() + ' (UTC)');
  else lines.push('Meeting date was not saved by the older version.');
  if (record.meetingUrl) lines.push('Link: ' + record.meetingUrl);
  if (captureNotice(record) || record.captureNotice) lines.push(captureNotice(record) || record.captureNotice);
  if (record.historyTruncated) lines.push('Partial transcript: older content was removed by the retention limit.');
  lines.push('');
  for (const segment of segments) {
    if (typeof segment.text !== 'string' || !segment.text.trim()) continue;
    const seconds = Number.isFinite(segment.startMs) ? Math.max(0, Math.floor(segment.startMs / 1000)) : null;
    const elapsed = seconds === null ? '' : '[' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') + '] ';
    const speaker = String(segment.speakerLabel || segment.speaker || 'Speaker').replace(/[\r\n]+/g, ' ');
    lines.push(elapsed + speaker + (segment.isFinal === false ? ' (draft)' : ''), segment.text.trim(), '');
  }
  if (!segments.length) lines.push('No transcript was captured.');
  return { text: lines.join('\n'), filename: 'apollo-live-' + label + '-' + id + '-transcript.txt' };
}
module.exports = { readableTranscript };
