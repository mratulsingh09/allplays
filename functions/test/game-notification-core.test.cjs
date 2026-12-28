const assert = require('node:assert/strict');
const { test } = require('node:test');
const { detectGameNotificationCategory } = require('../game-notification-core.cjs');

const final = { status: 'live', liveStatus: ' FiNaL ', homeScore: 4 };
const corrected = { ...final, status: 'completed', homeScore: 5 };

for (const [name, before, after, expected] of [
  ['quiet Final correction with canonicalization', final, corrected, null],
  ['real location edit during correction', final, { ...corrected, location: 'Field 2' }, 'schedule'],
  ['noncanonical status edit during correction', final, { ...corrected, status: ' Final ' }, 'schedule'],
  ['cancellation with stale Final marker and score change', final, { ...corrected, isCancelled: true }, 'schedule'],
  ['restoration with stale Final marker and score change', { ...final, liveStatus: 'deleted', status: 'Final' }, corrected, 'schedule'],
  ['first finish with a score change', { status: 'live', homeScore: 4 }, corrected, 'liveScore'],
  ['first finish with a status change only', { ...corrected, status: 'live', liveStatus: 'live' }, corrected, 'schedule'],
  ['first finish with only a liveStatus change', { ...final, liveStatus: 'live' }, final, null],
  ['equal Firestore timestamps from distinct snapshots', { ...final, date: { toMillis: () => 1000 } },
    { ...corrected, date: { toMillis: () => 1000 } }, null]
]) {
  test(name, () => assert.equal(detectGameNotificationCategory(before, after), expected));
}
