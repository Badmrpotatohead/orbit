'use strict';
function captureNotice(record) {
  const c = record?.capture;
  if (!Number.isFinite(c?.authorized_seconds) || c.authorized_seconds <= 0 || !Number.isFinite(c.provider_seconds)) return '';
  const ended = ['stopped', 'ended'].includes(record.status);
  const remaining = Math.max(0, Math.ceil(c.authorized_seconds - c.provider_seconds));
  if (ended && c.provider_seconds >= c.authorized_seconds) return 'Capture ended at its authorized time limit. Speech after Apollo left was not recorded; this transcript may end before the meeting did.';
  if (ended) return '';
  return 'Capture authorized for ' + Math.floor(remaining / 60) + ' min ' + remaining % 60 + ' sec more. ' +
    (c.credits_reserved > 0 ? 'Included time, then reserved Sivants credits.' : 'No credits are reserved for continuation. Capture will stop at its authorized limit.');
}
module.exports = { captureNotice };
