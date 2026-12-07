'use strict';
const INTERVALS = new Set(['manual', '60', '180', '360', '720', '1440']);
function syncInterval(value, fallback = '720') {
  if (value === undefined || value === null || value === '') return fallback;
  const interval = String(value);
  if (!INTERVALS.has(interval)) throw new Error('Недопустимая частота обновления.');
  return interval;
}
function isSyncDue(record, now = Date.now()) {
  const interval = syncInterval(record.syncInterval);
  if (interval === 'manual') return false;
  const lastAttempt = Date.parse(record.sourceSyncAt || 0);
  return !lastAttempt || now - lastAttempt >= Number(interval) * 60 * 1000;
}
module.exports = { syncInterval, isSyncDue };
