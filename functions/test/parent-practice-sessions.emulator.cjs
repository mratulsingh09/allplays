'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore, Timestamp, FieldPath } = require('firebase-admin/firestore');
const { HttpsError } = require('firebase-functions/v1/https');
const { readPracticeTimePage } = require('../parent-practice-time-page.cjs');

function assertEmulator({ FIRESTORE_EMULATOR_HOST, GCLOUD_PROJECT }) {
  assert.match(FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost|\[::1\]):[1-9]\d{0,4}$/);
  assert.equal(GCLOUD_PROJECT, 'demo-allplays');
}

async function withPracticeFixture(run) {
  assertEmulator(process.env);
  const app = initializeApp({ projectId: 'demo-allplays' });
  const db = getFirestore(app);
  const owned = new Set();
  const teamId = 'practice-' + randomUUID();
  const sessions = id => db.collection('teams/' + id + '/practiceSessions');
  const seed = async (id, entries) => {
    const batch = db.batch();
    for (const [key, fields] of entries) {
      const ref = sessions(id).doc(key);
      owned.add(ref);
      batch.set(ref, fields);
    }
    await batch.commit();
  };
  const read = input => readPracticeTimePage({
    firestore: db, FirestoreTimestamp: Timestamp, documentId: FieldPath.documentId, HttpsError
  }, { teamId, ...input });
  try {
    return await run({ db, teamId, sessions, seed, read });
  } finally {
    try {
      const cleanup = db.batch();
      for (const ref of owned) cleanup.delete(ref);
      if (owned.size) await cleanup.commit();
    } finally {
      try { await db.terminate(); } finally { await deleteApp(app); }
    }
  }
}

const at = (seconds, nanoseconds = 0) => new Timestamp(seconds, nanoseconds);
const iso = ms => new Date(ms).toISOString();
const ids = page => page.docs.map(doc => doc.id);
const roundTrip = cursor => JSON.parse(JSON.stringify(cursor));
const WIDTH = 366 * 86400;

async function drain(read, input, expected, dates, nextLimit) {
  let cursor, offset = 0;
  do {
    const page = await read({ ...input, ...(cursor && { cursor }), ...(offset && nextLimit && { limit: nextLimit }) });
    assert.deepEqual(Object.keys(page).sort(), ['docs', 'limit', 'nextCursor']);
    assert.equal(page.limit, (offset && nextLimit) || input.limit || 100);
    assert.deepEqual(ids(page), expected.slice(offset, offset + page.docs.length));
    assert(page.docs.length, 'no extra empty page on unchanged fixtures');
    for (const doc of page.docs) {
      assert.equal(doc.get('id'), 'payload-id');
      assert.deepEqual(doc.get('date'), dates.get(doc.id));
    }
    offset += page.docs.length;
    cursor = roundTrip(page.nextCursor);
    if (cursor?.after) {
      assert.equal(page.docs.length, page.limit);
      const last = page.docs.at(-1);
      const { seconds, nanoseconds } = dates.get(last.id);
      assert.deepEqual(cursor.after, { seconds, nanoseconds, id: last.id });
    }
  } while (cursor);
  assert.equal(offset, expected.length);
}

test('T8a: Admin SDK drains binary-ordered ties, with exact stored tuples and deleted anchors', () =>
  withPracticeFixture(async ({ teamId, sessions, seed, read }) => {
    const padded = 'z ';
    const keys = [padded, 'z', ' ', '\n', 'a\0b', 'é', 'e\u0301', '\uE000', '𐀀', '😀', '界'.repeat(500),
      ...Array.from({ length: 290 }, (_, i) => 'k' + i)]
      .sort((a, b) => Buffer.compare(Buffer.from(b), Buffer.from(a)));
    const date = at(-1, 123456789);
    await seed(teamId, keys.map(key => [key, { id: 'payload-id', date }]));
    const stored = (await sessions(teamId).doc('z').get()).get('date');
    assert.deepEqual(stored, at(-1, 123456000));
    const dates = new Map(keys.map(key => [key, stored]));
    for (const input of [{}, { limit: 1 }, { limit: 150 }]) await drain(read, input, keys, dates);
    await drain(read, { limit: 1 }, keys, dates, 150);
    await sessions(teamId).doc(keys.pop()).delete();
    for (const input of [{}, { limit: 150 }]) await drain(read, input, keys, dates);
    const cursor = { kind: 'time', teamId, startDate: null, endDate: null,
      upper: { seconds: stored.seconds, nanoseconds: stored.nanoseconds },
      after: { seconds: stored.seconds, nanoseconds: stored.nanoseconds, id: 'z!' } };
    const page = await read({ cursor, limit: 1 });
    assert.deepEqual(ids(page), [padded]);
    await sessions(teamId).doc(padded).delete();
    assert.deepEqual(ids(await read({ cursor: roundTrip(page.nextCursor), limit: 1 })), ['z']);
  }));

test('T8b/T9: real Timestamp predicates, exact range edges, sparse jumps and empty continuation windows', () =>
  withPracticeFixture(async ({ teamId, sessions, seed, read }) => {
    const entries = [
      ['max', at(253402300799, 999999999)], ['top', at(WIDTH, 1000)], ['end', at(WIDTH)],
      ['start', at(0)], ['older', at(-1, 999999000)], ['near-min', at(-62135596800, 1000)], ['min', at(-62135596800)]
    ];
    await seed(teamId, [...entries.map(([key, date]) => [key, { date, id: 'payload-id' }]),
      ['missing', {}], ...[null, 0, '1970-01-01', {}].map((date, i) => ['old' + i, { date }])]);
    await seed(teamId + '-foreign', [['foreign', { date: at(0) }]]);
    const dates = new Map((await sessions(teamId).get()).docs.map(doc => [doc.id, doc.get('date')]));
    assert.deepEqual(dates.get('max'), at(253402300799, 999999000));
    for (const [key, date] of entries.slice(1)) assert.deepEqual(dates.get(key), date);
    const startDate = iso(0), endDate = iso(WIDTH * 1000);
    await drain(read, { startDate, endDate }, ['end', 'start'], dates);
    await drain(read, { startDate }, ['max', 'top', 'end', 'start'], dates);
    await drain(read, { endDate }, ['end', 'start', 'older', 'near-min', 'min'], dates);
    await drain(read, {}, entries.map(([key]) => key), dates);
    assert.deepEqual(await read({ teamId: teamId + '-empty' }), { docs: [], limit: 100, nextCursor: null });
    const page = await read({ endDate, limit: 1 });
    assert.deepEqual(ids(page), ['end']);
    await sessions(teamId).doc('start').delete();
    const empty = await read({ endDate, cursor: roundTrip(page.nextCursor) });
    assert.deepEqual(ids(empty), []);
    assert.deepEqual(empty.nextCursor, { kind: 'time', teamId, startDate: null, endDate,
      upper: { seconds: -1, nanoseconds: 999999000 }, after: null });
    assert.deepEqual(ids(await read({ endDate, cursor: empty.nextCursor })), ['older']);
    for (const key of ['older', 'near-min', 'min']) await sessions(teamId).doc(key).delete();
    assert.deepEqual(await read({ endDate, cursor: page.nextCursor }), { docs: [], limit: 100, nextCursor: null });
  }));

test('T10: emulator guard, validation, rejected run cleanup and same-emulator re-entry', async () => {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  for (const env of [{}, { GCLOUD_PROJECT: 'demo-allplays', FIRESTORE_EMULATOR_HOST: 'remote:8080' },
    { GCLOUD_PROJECT: 'wrong', FIRESTORE_EMULATOR_HOST: host }]) assert.throws(() => assertEmulator(env));
  const controlPath = 'teams/control-' + randomUUID() + '/practiceSessions/control';
  const failure = new Error('intentional fixture rejection');
  let oldTeam;
  try {
    await assert.rejects(withPracticeFixture(async ({ db, teamId, seed, read }) => {
      oldTeam = teamId;
      await db.doc(controlPath).set({ sentinel: true });
      await seed(teamId, [['row', { date: at(0) }]]);
      const leap = '2024-02-29T00:00:00.000Z';
      assert.deepEqual(ids(await read({ startDate: leap, endDate: leap })), []);
      assert.deepEqual(ids(await read({ startDate: iso(0), endDate: iso(WIDTH * 1000) })), ['row']);
      const cursor = { kind: 'time', teamId, startDate: null, endDate: null,
        upper: { seconds: 0, nanoseconds: 0 }, after: { seconds: 0, nanoseconds: 0, id: 'row' } };
      for (const input of [{ startDate: iso(0), endDate: iso(WIDTH * 1000 + 1) },
        { startDate: '2025-02-29T00:00:00.000Z' }, { endDate: '2024-02-29T00:00:00.000+00:00' },
        { endDate: null }, { cursor: undefined }, { limit: '1' }, { teamId: ' padded' }, { extra: true },
        { cursor: { ...cursor, teamId: 'foreign' } }, { cursor: { ...cursor, startDate: leap } },
        { cursor: { ...cursor, kind: 'text' } }, { cursor: { ...cursor, after: { ...cursor.after, id: '\uD800' } } },
        { cursor: { ...cursor, upper: { ...cursor.upper, nanoseconds: 1e9 } } },
        { cursor: { ...cursor, after: { ...cursor.after, seconds: 1 } } }]) {
        await assert.rejects(read(input), { code: 'invalid-argument', message: 'Invalid practice request.' });
      }
      throw failure;
    }), error => error === failure);
    await withPracticeFixture(async ({ db, sessions }) => {
      assert((await sessions(oldTeam).get()).empty);
      assert.deepEqual((await db.doc(controlPath).get()).data(), { sentinel: true });
    });
  } finally {
    await withPracticeFixture(({ db }) => db.doc(controlPath).delete());
  }
});
