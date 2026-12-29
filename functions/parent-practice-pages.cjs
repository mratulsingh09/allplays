'use strict';

const { isPracticeAnchorId, validatePracticeListEnvelope, readPracticeTimePage } =
  require('./parent-practice-time-page.cjs');
const { decodePracticeDate } = require('./parent-practice-session-projection-core.cjs');

const WINDOW_MS = 366 * 86400000;
const LEGACY_KEYS = ['kind', 'teamId', 'startDate', 'endDate', 'afterId'];

function legacyPosition(cursor, kind, scope, invalid) {
  const prototype = Object.getPrototypeOf(cursor);
  const keys = Reflect.ownKeys(cursor);
  if ((prototype !== null && prototype !== Object.prototype) || keys.length !== LEGACY_KEYS.length ||
      !keys.every(key => LEGACY_KEYS.includes(key) &&
        Object.hasOwn(Object.getOwnPropertyDescriptor(cursor, key), 'value')) ||
      (kind !== 'text' && kind !== 'millis') ||
      cursor.teamId !== scope.teamId || cursor.startDate !== scope.startDate || cursor.endDate !== scope.endDate ||
      (cursor.afterId !== null && !isPracticeAnchorId(cursor.afterId))) throw invalid();
  return cursor.afterId;
}

function numericRange(collection, idField, startMillis, endMillis) {
  // Date truncates toward zero; include fractions that decode inside the bounds.
  const low = startMillis ?? -62135596800000;
  const high = endMillis ?? 253402300799999;
  const lower = low > 0 ? low : low - 1;
  const upper = high < 0 ? high : high + 1;
  return {
    query: () => collection.where('date', low > 0 ? '>=' : '>', lower)
      .where('date', high < 0 ? '<=' : '<', upper)
      .orderBy('date', 'desc').orderBy(idField, 'desc').select('date'),
    includes: value => Number.isFinite(value) && (low > 0 ? value >= lower : value > lower) &&
      (high < 0 ? value <= upper : value < upper)
  };
}

function selectCandidates(candidates, kind, limit, startMillis, endMillis) {
  const selected = [];
  let min = Infinity, max = -Infinity, consumed = 0;
  for (const candidate of candidates) {
    if (consumed === limit) break;
    const value = candidate.get('date');
    if (kind === 'text' ? typeof value === 'string' : Number.isFinite(value)) {
      const decoded = decodePracticeDate(value);
      if (decoded !== null) {
        const instant = Date.parse(decoded);
        if ((startMillis === null || instant >= startMillis) && (endMillis === null || instant <= endMillis)) {
          const nextMin = Math.min(min, instant), nextMax = Math.max(max, instant);
          if (nextMax - nextMin > WINDOW_MS) break;
          min = nextMin;
          max = nextMax;
          selected.push(candidate);
        }
      }
    }
    consumed++;
  }
  return { selected, consumed };
}

async function hydrate(tx, selected) {
  if (!selected.length) return [];
  const docs = await tx.getAll(...selected.map(doc => doc.ref));
  if (docs.length !== selected.length || docs.some((doc, i) =>
    !doc?.exists || doc.ref.path !== selected[i].ref.path || !doc.updateTime ||
    !doc.updateTime.isEqual(selected[i].updateTime))) {
    throw new Error('Practice page snapshot changed.');
  }
  return docs;
}

// Internal only: callers must authorize the team and project full snapshots.
async function readPracticePage(deps, request) {
  const { firestore, documentId, HttpsError } = deps;
  const { teamId, startDate, endDate, startMillis, endMillis, limit, cursor } =
    validatePracticeListEnvelope(HttpsError, request);
  const scope = { teamId, startDate, endDate };
  const continuation = (kind, afterId = null) => ({ kind, ...scope, afterId });
  const kind = cursor === null ? 'time' : Object.getOwnPropertyDescriptor(cursor, 'kind')?.value;
  if (kind === 'time') {
    const page = await readPracticeTimePage(deps, request);
    return page.nextCursor === null ? { ...page, nextCursor: continuation('text') } : page;
  }
  const invalid = () => new HttpsError('invalid-argument', 'Invalid practice request.');
  if (kind !== 'text' && kind !== 'millis') throw invalid();
  const afterId = legacyPosition(cursor, kind, scope, invalid);
  const collection = firestore.collection('teams/' + teamId + '/practiceSessions');
  const idField = documentId();
  const numeric = numericRange(collection, idField, startMillis, endMillis);
  return firestore.runTransaction(async tx => {
    let query = kind === 'text' ? collection.orderBy(idField, 'asc').select('date') : numeric.query();
    if (afterId !== null) {
      const [anchor] = await tx.getAll(collection.doc(afterId), { fieldMask: ['date'] });
      if (!anchor?.exists || (kind === 'millis' && !numeric.includes(anchor.get('date')))) throw invalid();
      query = query.startAfter(anchor);
    }
    const { docs: candidates } = await tx.get(query.limit(limit + 1));
    const { selected, consumed } = selectCandidates(candidates, kind, limit, startMillis, endMillis);
    let nextCursor = null;
    if (consumed < candidates.length) {
      nextCursor = continuation(kind, candidates[consumed - 1].id);
    } else if (kind === 'text' && (await tx.get(numeric.query().limit(1))).docs.length) {
      nextCursor = continuation('millis');
    }
    return { docs: await hydrate(tx, selected), limit, nextCursor };
  }, { readOnly: true });
}

module.exports = { readPracticePage };
