'use strict';

const MIN_SECONDS = -62135596800;
const MAX_SECONDS = 253402300799;
const WINDOW_SECONDS = 366 * 86400;
const MIN = { seconds: MIN_SECONDS, nanoseconds: 0 };
const MAX = { seconds: MAX_SECONDS, nanoseconds: 999999999 };
const INVALID = 'Invalid practice request.';

function hasFields(value, required, optional = []) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) &&
    required.every(key => Object.hasOwn(value, key)) &&
    Reflect.ownKeys(value).every(key =>
      (required.includes(key) || optional.includes(key)) &&
      Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'));
}

function isPracticeAnchorId(id) {
  return typeof id === 'string' && id.length > 0 && id.isWellFormed() &&
    Buffer.byteLength(id, 'utf8') <= 1500 && !id.includes('/') &&
    id !== '.' && id !== '..' && !/^__.*__$/s.test(id);
}

function parseBound(value, invalid) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
      value.startsWith('0000')) throw invalid();
  const millis = Date.parse(value);
  if (!Number.isFinite(millis) || new Date(millis).toISOString() !== value) throw invalid();
  return millis;
}

// Shared envelope only: each phase owns validation of its cursor.
function validatePracticeListEnvelope(HttpsError, request) {
  const invalid = () => new HttpsError('invalid-argument', INVALID);
  if (!hasFields(request, ['teamId'], ['startDate', 'endDate', 'limit', 'cursor'])) throw invalid();
  const { teamId } = request;
  if (!isPracticeAnchorId(teamId) || teamId.length > 128 ||
      teamId.trim() !== teamId || /\p{Cc}/u.test(teamId)) throw invalid();
  const limit = Object.hasOwn(request, 'limit') ? request.limit : 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 150) throw invalid();
  const startDate = Object.hasOwn(request, 'startDate') ? request.startDate : null;
  const endDate = Object.hasOwn(request, 'endDate') ? request.endDate : null;
  const startMillis = Object.hasOwn(request, 'startDate') ? parseBound(startDate, invalid) : null;
  const endMillis = Object.hasOwn(request, 'endDate') ? parseBound(endDate, invalid) : null;
  if (startMillis !== null && endMillis !== null &&
      (endMillis < startMillis || endMillis - startMillis > WINDOW_SECONDS * 1000)) throw invalid();
  const cursor = Object.hasOwn(request, 'cursor') ? request.cursor : null;
  if (Object.hasOwn(request, 'cursor') && (cursor === null || cursor === undefined)) throw invalid();
  return { teamId, startDate, endDate, startMillis, endMillis, limit, cursor };
}

const tuple = ({ seconds, nanoseconds }) => ({ seconds, nanoseconds });
const compare = (a, b) => a.seconds - b.seconds || a.nanoseconds - b.nanoseconds;
const within = (value, low, high) => compare(value, low) >= 0 && compare(value, high) <= 0;

function windowLow(upper, minimum, pinned) {
  const candidate = { seconds: upper.seconds - WINDOW_SECONDS, nanoseconds: upper.nanoseconds };
  return pinned || compare(candidate, minimum) < 0 ? minimum : candidate;
}

function validTuple(value, withId = false) {
  return hasFields(value, withId ? ['seconds', 'nanoseconds', 'id'] : ['seconds', 'nanoseconds']) &&
    Number.isInteger(value.seconds) && value.seconds >= MIN_SECONDS && value.seconds <= MAX_SECONDS &&
    Number.isInteger(value.nanoseconds) && value.nanoseconds >= 0 && value.nanoseconds <= MAX.nanoseconds &&
    (!withId || isPracticeAnchorId(value.id));
}

function timePosition(HttpsError, cursor, scope, minimum, maximum, pinned) {
  if (!hasFields(cursor, ['kind', 'teamId', 'startDate', 'endDate', 'upper', 'after']) ||
      cursor.kind !== 'time' || cursor.teamId !== scope.teamId ||
      cursor.startDate !== scope.startDate || cursor.endDate !== scope.endDate ||
      !validTuple(cursor.upper) || !within(cursor.upper, minimum, maximum) ||
      (pinned && compare(cursor.upper, maximum) !== 0) ||
      (cursor.after === null ? pinned : !validTuple(cursor.after, true) ||
        !within(cursor.after, windowLow(cursor.upper, minimum, pinned), cursor.upper))) {
    throw new HttpsError('invalid-argument', INVALID);
  }
  return {
    upper: tuple(cursor.upper),
    after: cursor.after === null ? null : { ...tuple(cursor.after), id: cursor.after.id }
  };
}

// Internal reader only. Null continuation exhausts this phase, not other date types.
async function readPracticeTimePage({ firestore, FirestoreTimestamp, documentId, HttpsError }, request) {
  const { teamId, startDate, endDate, startMillis, endMillis, limit, cursor } =
    validatePracticeListEnvelope(HttpsError, request);
  const scope = { teamId, startDate, endDate };
  const minimum = startMillis === null ? MIN : tuple(FirestoreTimestamp.fromMillis(startMillis));
  const maximum = endMillis === null ? MAX : tuple(FirestoreTimestamp.fromMillis(endMillis));
  const pinned = startMillis !== null && endMillis !== null;
  let { upper, after } = cursor === null
    ? { upper: pinned ? maximum : null, after: null }
    : timePosition(HttpsError, cursor, scope, minimum, maximum, pinned);

  const collection = firestore.collection('teams/' + teamId + '/practiceSessions');
  const timestamp = value => new FirestoreTimestamp(value.seconds, value.nanoseconds);
  const range = (low, high, highOp = '<=') => collection
    .where('date', '>=', timestamp(low)).where('date', highOp, timestamp(high))
    .orderBy('date', 'desc').orderBy(documentId(), 'desc');
  const probe = async (high, highOp) => {
    const { docs } = await range(minimum, high, highOp).select('date').limit(1).get();
    return docs.length ? tuple(docs[0].get('date')) : null;
  };
  const continuation = (upper, after) => ({ kind: 'time', ...scope, upper: tuple(upper), after });

  if (upper === null) upper = await probe(maximum);
  if (upper === null) return { docs: [], limit, nextCursor: null };
  const low = windowLow(upper, minimum, pinned);
  let query = range(low, upper);
  if (after !== null) query = query.startAfter(timestamp(after), after.id);
  const { docs: matches } = await query.limit(limit + 1).get();
  const docs = matches.slice(0, limit);
  let nextCursor = null;
  if (matches.length > limit) {
    const last = docs.at(-1);
    nextCursor = continuation(upper, { ...tuple(last.get('date')), id: last.id });
  } else if (compare(low, minimum) > 0) {
    const older = await probe(low, '<');
    if (older !== null) nextCursor = continuation(older, null);
  }
  return { docs, limit, nextCursor };
}

module.exports = { isPracticeAnchorId, validatePracticeListEnvelope, readPracticeTimePage };
