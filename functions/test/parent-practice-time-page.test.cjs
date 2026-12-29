'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Timestamp } = require('firebase-admin/firestore');
const { HttpsError } = require('firebase-functions/v1/https');
const { readPracticeTimePage } = require('../parent-practice-time-page.cjs');

const DAY = 86400;
const at = (seconds, nanoseconds = 0) => new Timestamp(seconds, nanoseconds);
const min = at(-62135596800);
const max = at(253402300799, 999999999);
const iso = ms => new Date(ms).toISOString();
const roundTrip = cursor => JSON.parse(JSON.stringify(cursor));
const byteOrder = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const row = (id, date) => ({ id, get: key => ({ date, id: 'payload-id' })[key], date });
const ids = page => page.docs.map(doc => doc.id);

function reader(teams, onRead = () => {}) {
  const reads = [];
  const firestore = { collection(path) {
    function query(q) { return {
      where(key, op, value) { return query({ ...q, order: [...q.order], bounds: [...q.bounds, [key, op, value]] }); },
      orderBy(...args) { q.order.push(args); return this; },
      select(...fields) { q.mask = fields; return this; },
      limit(n) { q.limit = n; return this; },
      startAfter(...args) { q.after = args; return this; },
      async get() {
        reads.push(q);
        assert.deepEqual(q.order, [['date', 'desc'], ['__name__', 'desc']]);
        const [[lowField, lowerOp, low], [highField, upperOp, upper]] = q.bounds;
        assert.deepEqual([lowField, highField], ['date', 'date']);
        assert.deepEqual([lowerOp, upperOp], ['>=', upperOp === '<' ? '<' : '<=']);
        assert(low instanceof Timestamp && upper instanceof Timestamp);
        if (q.mask) assert.deepEqual([q.mask, q.limit, q.after], [['date'], 1, undefined]);
        else assert(upper.seconds - low.seconds <= 366 * DAY && upperOp === '<=');
        await onRead(q, reads.length);
        return { docs: (teams[path] || []).filter(({ id, date }) => date instanceof Timestamp &&
          date >= low && (upperOp === '<' ? date < upper : date <= upper) &&
          (!q.after || date < q.after[0] || (date.isEqual(q.after[0]) && byteOrder(id, q.after[1]) < 0)))
          .sort((a, b) => a.date > b.date ? -1 : a.date < b.date ? 1 : byteOrder(b.id, a.id))
          .slice(0, q.limit) };
      }
    }; }
    return query({ path, bounds: [], order: [] });
  } };
  return { reads, read: request => readPracticeTimePage({
    firestore, FirestoreTimestamp: Timestamp, documentId: () => '__name__', HttpsError
  }, request) };
}

const path = 'teams/team/practiceSessions';
const request = { teamId: 'team' };
const tie = at(0, 321);
const edge = at(366 * DAY, 321);
const pinned = { ...request, startDate: iso(0), endDate: iso(366 * DAY * 1000) };
const pos = { seconds: 0, nanoseconds: 321 };
const anchor = id => ({ kind: 'time', teamId: 'team', startDate: null, endDate: null, upper: pos, after: { ...pos, id } });
const special = ['z ', 'z', ' ', '\n', 'a\0b', 'é', 'e\u0301', '\uE000', '𐀀', '😀', '界'.repeat(500)];

test('T8a: drain lossless tuples, exact fills, one over, and a deleted anchor', async () => {
  const ordered = [...special, ...Array.from({ length: 290 }, (_, i) => 'k' + i)].sort((a,b) => byteOrder(b,a));
  const rows = ordered.map(id => row(id, tie));
  const { read, reads } = reader({ [path]: rows });
  rows.pop(); // Exact 100- and 150-item fills.
  for (const initial of [undefined, 1, 150, 149, 150]) {
    if (initial === 149) rows.push(row(ordered.at(-1), tie));
    let cursor, offset = 0;
    do {
      const limit = initial === 149 && offset ? 150 : initial;
      const before = reads.length;
      const page = await read({ ...request, ...(limit && { limit }), ...(cursor && { cursor }) });
      assert.deepEqual(Object.keys(page).sort(), ['docs', 'limit', 'nextCursor']);
      assert.equal(page.limit, limit ?? 100);
      assert.equal(reads.slice(before).find(q => !q.mask).limit, page.limit + 1);
      const expected = rows.slice(offset, offset + page.limit);
      assert(expected.length);
      assert.deepEqual(page.docs, expected);
      offset += expected.length;
      cursor = roundTrip(page.nextCursor);
      assert.deepEqual(cursor, offset < rows.length ? anchor(expected.at(-1).id) : null);
    } while (cursor);
    assert.equal(offset, rows.length);
  }
  const first = await read({ ...request, limit: 1, cursor: anchor('z!') });
  assert.deepEqual(ids(first), ['z ']);
  rows.splice(rows.findIndex(doc => doc.id === 'z '), 1);
  assert.deepEqual(ids(await read({ ...request, limit: 1, cursor: roundTrip(first.nextCursor) })), ['z']);
  assert.deepEqual(reads.at(-1).after, [tie, 'z ']);
});

test('T8b/T9: inclusive ns bounds, date-only gap jumps, extrema and empty resumed windows', async () => {
  const rows = [row('max', max), row('above', edge), row('end', at(edge.seconds)),
    row('start', at(0)), row('below', at(-1, 999999999)), row('min', min), row('near-min', at(min.seconds, 1)),
    ...[undefined, null, 0, '1970-01-01', {}].map((date, i) => row('old' + i, date))];
  const { read, reads } = reader({ [path]: rows, 'teams/other/practiceSessions': [row('foreign', tie)] });
  assert.deepEqual(ids(await read(pinned)), ['end', 'start']);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].mask, undefined);
  for (const [bounds, expected] of [
    [{}, ['max','above','end','start','below','near-min','min']],
    [{ startDate: iso(0) }, ['max','above','end','start']],
    [{ endDate: pinned.endDate }, ['end','start','below','near-min','min']]
  ]) {
    let cursor, seen = [];
    do {
      const start = reads.length;
      const page = await read({ ...request, ...bounds, ...(cursor && { cursor }) });
      const queries = reads.slice(start);
      assert.equal(queries.length, 1 + Number(!cursor) + Number(queries.at(-1).mask !== undefined));
      assert(queries.every(q => q.path === path));
      for (const q of queries.filter(q => q.mask))
        assert.deepEqual(q.bounds[0][2], bounds.startDate ? at(0) : min);
      if (!cursor) assert.deepEqual(queries[0].bounds[1][2], bounds.endDate ? at(edge.seconds) : max);
      seen.push(...ids(page));
      cursor = roundTrip(page.nextCursor);
      if (cursor) {
        assert.equal(cursor.after, null);
        assert.equal(queries.at(-1).bounds[1][1], '<');
        assert.deepEqual(queries.at(-1).bounds[1][2], queries.at(-2).bounds[0][2]);
      }
    } while (cursor);
    assert.deepEqual(seen, expected);
  }
  const gapRows = [row('top', edge), row('low', tie), row('older', at(0, 320))];
  const gap = reader({ [path]: gapRows });
  const page = await gap.read({ ...request, limit: 1 });
  assert.deepEqual(ids(page), ['top']);
  gapRows.splice(1, 1);
  const empty = await gap.read({ ...request, cursor: roundTrip(page.nextCursor) });
  assert.deepEqual(ids(empty), []);
  assert.equal(empty.nextCursor.after, null);
  assert.deepEqual(ids(await gap.read({ ...request, cursor: empty.nextCursor })), ['older']);
  gapRows.pop();
  assert.deepEqual(await gap.read({ ...request, cursor: page.nextCursor }), { docs: [], limit: 100, nextCursor: null });
  assert.deepEqual(await read({ teamId: 'empty' }), { docs: [], limit: 100, nextCursor: null });
});

test('T10a: reject malformed envelopes and scoped cursors before reads', async () => {
  const { read, reads } = reader({});
  const valid = anchor('z ');
  const badIds = ['', '.', '..', 'a/b', '__bad\n__', '\uD800', '界'.repeat(500) + 'a'];
  const badCursors = [null, undefined, [], {...valid, extra: 0}, {...valid, kind:'text'},
    {...valid, teamId:'other'}, {...valid,startDate:iso(0)}, {...valid,endDate:iso(0)},
    {...valid,upper:{...pos,id:'x'}}, {...valid,upper:{seconds:0}}, {...valid,after:{...pos}},
    {...valid,after:{...valid.after,extra:true}},
    ...badIds.map(id => ({...valid,after:{...valid.after,id}})),
    ...[-62135596801, 253402300800, 0.1, '0'].map(seconds => ({...valid,upper:{...pos,seconds}})),
    ...[-1, 1e9, 1.1, null].map(nanoseconds => ({...valid,upper:{...pos,nanoseconds}})),
    {...valid,after:{...valid.after,nanoseconds:322}}, {...valid,after:{...valid.after,seconds:-366*DAY-1}}];
  for (const input of [null, [], {}, new Date(), Object.create(request), {...request, extra: 1},
    {...request, [Symbol()]: 1}, ...[null, undefined, 0, 151, 1.5, '1', Infinity].map(limit => ({...request,limit})),
    ...[...badIds, 'x'.repeat(129), ' x ', 'a\u0085b'].map(teamId => ({teamId})),
    ...[null, undefined, 0, '0000-01-01T00:00:00.000Z', '2025-02-29T00:00:00.000Z',
      '2024-02-29T00:00:00.000+00:00', '2024-02-29T00:00:00Z'].map(startDate => ({ ...request, startDate })),
    {...pinned, endDate:iso(-1)}, {...pinned, endDate:iso(366*DAY*1000+1)},
    ...badCursors.map(cursor => ({...request,cursor})),
    ...[{...valid, upper:pos}, {...valid, upper:{seconds:366*DAY,nanoseconds:0},after:null}]
      .map(cursor => ({...pinned,cursor:{...cursor,startDate:pinned.startDate,endDate:pinned.endDate}}))
  ]) await assert.rejects(read(input), { code:'invalid-argument', message:'Invalid practice request.' });
  assert.equal(reads.length, 0);
  const leap = '2024-02-29T00:00:00.000Z';
  for (const input of [pinned, {...request,startDate:leap,endDate:leap}, ...special.map(id => ({...request,cursor:anchor(id)}))])
    assert.deepEqual(ids(await read(input)), []);
});

test('T10b: fail each read atomically, isolate overlapping teams, copy nested positions and retry', async () => {
  const teams = { [path]: [row('top', edge), row('older', at(-1))], 'teams/other/practiceSessions': [row('other', min)] };
  for (const stage of [1, 2, 3]) {
    for (const successFirst of [true, false]) {
      const gate = Promise.withResolvers();
      const otherGate = Promise.withResolvers();
      const failed = new Error('unavailable');
      let count = 0;
      const { read, reads } = reader(teams, q => q.path !== path ? otherGate.promise : ++count === stage ? gate.promise : undefined);
      const input = { ...request, limit: 1 };
      const bad = assert.rejects(read(input), error => error === failed);
      const good = read({ teamId:'other' });
      input.teamId = 'other';
      if (successFirst) { otherGate.resolve(); assert.deepEqual(ids(await good), ['other']); }
      // Let the first request reach the held read before rejecting it.
      await new Promise(setImmediate);
      gate.reject(failed);
      await bad;
      if (!successFirst) { otherGate.resolve(); assert.deepEqual(ids(await good), ['other']); }
      assert.equal(reads.filter(q => q.path === path).length, stage);
      const retry = { ...request, limit: 1 };
      assert.deepEqual(await read(retry), await reader(teams).read(retry));
    }
  }
  const gate = Promise.withResolvers();
  const { read, reads } = reader({ [path]: [row('b', tie), row('a', tie)] }, () => gate.promise);
  const input = { ...request, cursor:roundTrip(anchor('z')), limit:1 };
  const pending = read(input);
  input.limit = 150;
  input.cursor.upper.seconds = 99;
  input.cursor.after.id = 'a';
  gate.resolve();
  const page = await pending;
  assert.deepEqual(reads[0].after, [tie, 'z']);
  assert.deepEqual(ids(page), ['b']);
  assert.deepEqual(page.nextCursor, anchor('b'));
});
