import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Capacitor } from '@capacitor/core';
import * as runtime from './nativeRuntime';
import { initializeApp, deleteApp } from 'firebase/app';
import { Timestamp, GeoPoint, Bytes, doc, getFirestore } from 'firebase/firestore';
import { capturePacketSession, packetToken } from './authService';
import { readPacketInventory as inventory, runPacketOperation as run, sdkPackets as sdk, nativePackets as rest } from './parentPacketTransport';

const { auth, read, save, check, token } = vi.hoisted(() => ({
  auth: { currentUser: null as unknown, app: { options: { projectId: 'demo-allplays' } } },
  read: vi.fn(), save: vi.fn(), check: vi.fn(), token: vi.fn()
}));
const { raw, ref } = vi.hoisted(() => ({ raw: vi.fn(), ref: vi.fn() }));
vi.mock('./firebaseAuthRuntime', () => ({ auth, onAuthStateChanged: vi.fn() }));
vi.mock('./adapters/legacyFirebaseAppCheck', async load => ({ ...await load<object>(), getPrimaryAppCheckHeaders: check }));
const plugin = vi.hoisted(() => ({ addListener: vi.fn(), getCurrentUser: vi.fn(), getIdToken: vi.fn() }));
vi.mock('@capacitor-firebase/authentication', () => ({ FirebaseAuthentication: plugin }));
vi.mock('./adapters/legacyScheduleDb', async () => ({
  db: {}, Timestamp: (await import('firebase/firestore')).Timestamp, doc: ref, collection: ref, collectionGroup: ref,
  where: (...args: unknown[]) => args, query: (...args: unknown[]) => args, getDoc: raw, getDocs: raw,
  ...await import('@legacy/parent-packet-completion.js'), upsertPracticePacketCompletion: save
}));
vi.mock('@legacy/firebase.js?v=4433200', () => ({ auth, db: {}, doc: (_: unknown, ...parts: string[]) => parts.join('/') }));
vi.mock('@legacy/vendor/firebase-firestore.js', () => ({ getDocFromServer: read }));
const uid = 'u?%', target = { teamId: 't%', sessionId: 's?', childId: '球' };
const input = { parentUserId: uid, childId: target.childId };
const id = uid + '__球', path = 'teams/t%/practiceSessions/s?/packetCompletions/' + id;
const base = 'projects/demo-allplays/databases/(default)/documents/', name = base + path;
const url = 'https://firestore.googleapis.com/v1/' + base + path.split('/').map(encodeURIComponent).join('/');
const str = (stringValue: string) => ({ stringValue });
const fields = { parentUserId: str(uid), childId: str('球'), status: str('completed'), id: str('old') };
const document = { name, fields };
const reply = (data: unknown = document, status = 200) => new Response(JSON.stringify(data), { status });
const missing = (resource: string) => reply({ error: { code: 404, status: 'NOT_FOUND', message: 'Document (' + resource + ') not found.' } }, 404);
const snapshot = (id: string, data?: unknown) => ({
  id, exists: () => !!data, data: () => data, metadata: { fromCache: false, hasPendingWrites: false }
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
const request = vi.fn();
const replace = () => (auth.currentUser = { uid, getIdToken: token });
const capture = () => capturePacketSession(uid);
beforeEach(() => {
  vi.resetAllMocks();
  ref.mockImplementation((_, ...parts) => parts.join('/'));
  replace();
  token.mockResolvedValue('test');
  check.mockImplementation(async h => h);
  vi.stubGlobal('fetch', request);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('targets server profiles and exact completions, including explicit absence and stored id conflicts', async () => {
  const s = capture();
  read.mockResolvedValueOnce(snapshot(uid, {})).mockResolvedValueOnce(snapshot(uid))
    .mockResolvedValueOnce(snapshot(id, { ...input, status: 'completed', id: 'old' })).mockResolvedValueOnce(snapshot(id));
  const profile = base + 'users/' + uid;
  request.mockResolvedValueOnce(reply({ name: profile, fields: {} })).mockResolvedValueOnce(missing(profile))
    .mockResolvedValueOnce(reply()).mockResolvedValueOnce(missing(name));
  for (const api of [sdk, rest]) {
    expect(await api.profile(s)).toEqual({});
    expect(await api.profile(s)).toBeNull();
    expect(await api.read(s, target)).toMatchObject({ ...input, id });
    expect(await api.read(s, target)).toBeNull();
  }
  expect(read.mock.calls.flat()).toEqual(['users/' + uid, 'users/' + uid, path, path]);
  const profileUrl = 'https://firestore.googleapis.com/v1/' + base + 'users/u%3F%25';
  expect(request.mock.calls.map(([u]) => u)).toEqual([profileUrl, profileUrl, url, url]);
});

it.each([undefined, '', ' ', ' /', 'x ', 'x/y', '.', '..'])('rejects raw invalid ids %s before IO', async bad => {
  expect(() => capturePacketSession(bad!)).toThrow();
  for (const api of [sdk, rest]) {
    for (const key of Object.keys(target)) await expect(api.read(capture(), { ...target, [key]: bad })).rejects.toThrow();
    for (const key of Object.keys(input)) await expect(api.write(capture(), target, { ...input, [key]: 'other' })).rejects.toThrow();
  }
  for (const fn of [token, read, request, save]) expect(fn).not.toHaveBeenCalled();
});

it('rejects malformed, denied, unconfirmed and mismatched responses', async () => {
  for (const key of ['fromCache', 'hasPendingWrites']) {
    const snap = snapshot(id);
    read.mockResolvedValueOnce({ ...snap, metadata: { ...snap.metadata, [key]: true } });
    await expect(sdk.read(capture(), target)).rejects.toThrow();
  }
  const wrong = [{ parentUserId: str('v') }, { childId: str('c') }, { status: undefined }, { status: str('pending') },
    { status: { ...str('completed'), integerValue: '1' } }];
  const invalid = [
    missing(name + 'x'), reply({}, 404), reply({}, 403), new Response('{'),
    ...[null, [], { name }, { name, fields: [] }, { ...document, error: {} }].map(value => reply(value)),
    ...['demo-allplays', '(default)', 't%'].map(part => reply({ ...document, name: name.replace(part, 'wrong') })),
    ...wrong.map(change => reply({ name, fields: { ...fields, ...change } }))
  ];
  for (const bad of invalid) {
    request.mockResolvedValueOnce(bad.clone()).mockResolvedValueOnce(bad);
    await expect(rest.read(capture(), target)).rejects.toThrow();
    await expect(rest.write(capture(), target, input)).rejects.toThrow();
  }
  for (const incomplete of [reply(), missing(name)]) {
    request.mockResolvedValueOnce(incomplete);
    await expect(rest.write(capture(), target, input)).rejects.toThrow();
  }
});

it.each(['', '球'.repeat(300)])('snapshots merge input and retries an identical mask only once', async label => {
  const data = { ...input, parentName: label, childName: label }, dest = { ...target };
  request.mockResolvedValueOnce(reply({}, 401)).mockImplementationOnce(async (_, init) => reply({ name, ...JSON.parse(init.body) }));
  const pending = [sdk.write(capture(), dest, data), rest.write(capture(), dest, data)];
  data.childName = dest.childId = 'other';
  await Promise.all(pending);
  expect(save).toHaveBeenCalledWith('t%', 's?', { ...input, parentName: label || 'Parent', childName: label || null });
  const [[first, init], [second, retry]] = request.mock.calls;
  expect(first.split('?')[0]).toBe(url);
  expect([second, retry.body]).toEqual([first, init.body]);
  const body = JSON.parse(init.body).fields;
  expect(body).toStrictEqual({
    parentUserId: str(uid), childId: str('球'), status: str('completed'),
    parentName: str(label || 'Parent'), childName: label ? str(label) : { nullValue: 'NULL_VALUE' },
    completedAt: { timestampValue: expect.any(String) }, updatedAt: { timestampValue: expect.any(String) }
  });
  expect(new URL(first).searchParams.getAll('updateMask.fieldPaths').sort()).toEqual(Object.keys(body).sort());
  expect(token.mock.calls).toEqual([[true], [true]]);
  request.mockImplementation(async () => reply({}, 401));
  await expect(rest.write(capture(), target, input)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(4);
});

it.each([
  ['childName', { bytesValue: 'AA==' }],
  ['childName', { referenceValue: name }],
  ['childName', { geoPointValue: { latitude: 0, longitude: 0 } }],
  ['completedAt', { timestampValue: '0' }],
  ['updatedAt', { timestampValue: '0' }],
  ['updatedAt', { timestampValue: '2026-02-29T00:00:00Z' }]
] as const)('requires a confirmed typed PATCH echo for %s (%j)', async (field, value) => {
  request.mockImplementationOnce(async (_, init) => reply({
    name, fields: { ...JSON.parse(init.body).fields, [field]: value }
  }));
  await expect(rest.write(capture(), target, input)).rejects.toThrow('Unconfirmed packet write');
  expect(request).toHaveBeenCalledTimes(1);
});

it('accepts a confirmed PATCH with JSON null and nanosecond precision', async () => {
  request.mockImplementationOnce(async (_, init) => reply({
    name, fields: {
      ...JSON.parse(init.body).fields, childName: { nullValue: null },
      completedAt: { timestampValue: '2024-02-29T00:00:00.123456789Z' },
      updatedAt: { timestampValue: '2024-02-29T00:00:00Z' }
    }
  }));
  await expect(rest.write(capture(), target, input)).resolves.toBeUndefined();
});

it.each(['token', 'check', 'request', 'body', 'retry', 'read', 'save'] as const)('fences late %s settlement beside fresh work', async stage => {
  for (const fail of [false, true]) {
    const s = capture(), gate = deferred<void>();
    const delayed = vi.fn(async () => {
      await gate.promise;
      if (fail) throw Error('old');
      return reply({}, 401);
    });
    request.mockReset();
    if (stage === 'body') request.mockResolvedValueOnce({ ok: true, status: 200, json: delayed });
    else if (stage === 'retry') {
      request.mockResolvedValueOnce(reply({}, 401));
      token.mockResolvedValueOnce('test').mockImplementationOnce(delayed);
    } else ({ token, check, request, read, save })[stage].mockImplementationOnce(delayed);
    const pending = stage === 'read' ? sdk.read(s, target) : stage === 'save' ? sdk.write(s, target, input) : rest.read(s, target);
    await vi.waitFor(() => expect(delayed).toHaveBeenCalled());
    auth.currentUser = fail ? { uid: 'other' } : null;
    expect(() => capture()).toThrow();
    replace();
    request.mockResolvedValueOnce(reply());
    expect(await rest.read(capture(), target)).toMatchObject({ id });
    const calls = request.mock.calls.length;
    gate.resolve();
    await expect(pending).rejects.toThrow(/session/i);
    expect(request).toHaveBeenCalledTimes(calls);
  }
});

it('never dispatches after a preparation timeout or replays a lost acknowledgment', async () => {
  vi.useFakeTimers();
  const gate = deferred<string>();
  token.mockReturnValueOnce(gate.promise);
  const failed = expect(rest.write(capture(), target, input)).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(60000);
  await failed;
  gate.resolve('late');
  await vi.advanceTimersByTimeAsync(1);
  expect(request).not.toHaveBeenCalled();
  const stored = { ...fields, legacy: str('keep') };
  request.mockImplementationOnce(async (_, init) => {
    Object.assign(stored, JSON.parse(init.body).fields);
    throw Error('lost');
  }).mockImplementationOnce(async () => reply({ name, fields: stored }));
  await expect(rest.write(capture(), target, input)).rejects.toThrow('lost');
  expect(await rest.read(capture(), target)).toMatchObject({ id, legacy: 'keep', parentName: 'Parent' });
  expect(request.mock.calls.map(([, init]) => init.method)).toEqual(['PATCH', 'GET']);
});

const unavailable = 'Practice packet unavailable.';
const caller = (ms = 30000, controller = new AbortController()) => ({
  deadline: Date.now() + ms, signal: controller.signal, check: vi.fn()
});

it('checks admission and permanently retires even when work catches a failed check', async () => {
  vi.useFakeTimers();
  const controller = new AbortController(), work = vi.fn(), s = capture();
  controller.abort();
  for (const c of [caller(0), caller(NaN), caller(Infinity), caller(10, controller),
    { ...caller(), check: () => { throw Error('private'); } }]) {
    await expect(run(s, c, work)).rejects.toThrow(unavailable);
  }
  for (const fail of ['abort', 'clock', 'session']) {
    const ctl = new AbortController(), c = caller(10, ctl);
    await expect(run(s, c, async op => {
      c.check.mockImplementationOnce(() => fail === 'abort' ? ctl.abort() : fail === 'clock' ? vi.setSystemTime(c.deadline) : undefined);
      if (fail === 'session') await packetToken({ ...s }, false, op.check, op).catch(() => null);
      await op.step(work).catch(() => null);
      return 'partial';
    })).rejects.toThrow(unavailable);
  }
  expect(work).not.toHaveBeenCalled();
  expect(token).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([987, 15000])('bounds queued and retried steps to %i ms including cleanup', async ms => {
  vi.useFakeTimers();
  const c = caller(ms === 987 ? ms : 30000), end = Date.now() + ms, queue = deferred<void>();
  const start = vi.fn(() => new Promise<never>(() => {})), abort = vi.fn();
  const remove = vi.spyOn(c.signal, 'removeEventListener');
  const result = run(capture(), c, async op => {
    op.signal.addEventListener('abort', abort);
    await queue.promise;
    const error = Error('retry');
    await expect(op.step(() => Promise.reject(error))).rejects.toBe(error);
    expect(op.deadline).toBe(end);
    return op.step(start);
  });
  const rejected = expect(result).rejects.toThrow(unavailable);
  await vi.advanceTimersByTimeAsync(751);
  expect(start).not.toHaveBeenCalled();
  queue.resolve();
  await vi.advanceTimersByTimeAsync(ms - 752);
  expect(start).toHaveBeenCalledTimes(1);
  expect(abort).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await rejected;
  expect(abort).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([false, true])('keeps ordinary packet work independent of retired SDK work (reject: %s)', async reject => {
  vi.useFakeTimers();
  const s = capture(), held = deferred<string>(), ctl = new AbortController();
  token.mockReturnValueOnce(held.promise);
  const old = run(s, caller(5000, ctl), op => packetToken(s, true, op.check, op));
  ctl.abort();
  await expect(old).rejects.toThrow(unavailable);
  read.mockResolvedValue(snapshot(uid, {}));
  expect(await sdk.profile(s)).toEqual({});
  expect(await run(s, caller(), op => packetToken(s, false, op.check, op))).toBe('test');
  if (reject) held.reject(); else held.resolve('old');
  await vi.advanceTimersByTimeAsync(0);
  expect(token.mock.calls).toEqual([[true], [false]]);
  token.mockResolvedValueOnce(' ');
  await expect(run(s, caller(), op => packetToken(s, true, op.check, op))).rejects.toThrow(unavailable);
  expect(vi.getTimerCount()).toBe(0);
});

const teamId = '球%2F?', root = 'teams/' + teamId, children = ['z?', 'a%'];
const scope = { teamId, childIds: children };
const starts = [root, ...children.map(c => root + '/players/' + c), root + '/games', root + '/practiceSessions',
  ...['homeTeamId', 'awayTeamId'].map(k => ['sharedGames', [k, '==', teamId]])];
const date = new Timestamp(-1, 123456789), dual = { date, homeTeamId: teamId, awayTeamId: teamId };
const shared = 'organizations/o/sharedGames/s';
const physical = (path: string, data: unknown = {}) => ({ ...snapshot(path.split('/').pop()!, data), ref: { path } });
const list = (...docs: unknown[]) => ({ docs, empty: !docs.length, size: docs.length, metadata: snapshot('').metadata });
const source = () => [physical(root), ...children.map(c => physical(root + '/players/' + c)),
  list(physical(root + '/games/g', { date })), list(physical(root + '/practiceSessions/p', { date })),
  list(physical(shared, dual)), list(physical(shared, dual))];
function provide(rows: unknown[] = source()) {
  raw.mockReset().mockImplementation(async () => {
    const row = rows[raw.mock.calls.length - 1];
    if (row instanceof Error) throw row;
    return row;
  });
}
const attempt = () => inventory(capture(), caller(), 'sdk', scope);
const dispatched = () => raw.mock.calls.map(([ref]) => ref);

it('copies literal scope before callbacks, retaining physical order, clears, dual membership and precise SDK values', async () => {
  const app = initializeApp({ projectId: 'demo-allplays' }, 'packet-values');
  const nested = [new Timestamp(-1, 123456788), new GeoPoint(0, 1), Bytes.fromBase64String('AA=='), doc(getFirestore(app), root), 1.25];
  const last = {
    date, id: 's', eventId: null, homePacketGenerated: false, homePacketContent: { blocks: [{ nested }] },
    sharedScheduleId: null, sharedScheduleSourceTeamId: null, sharedScheduleOpponentTeamId: null, sharedScheduleOpponentGameId: null
  };
  const first = { date, eventId: ' raw ', active: false, sharedGameId: 'other', sharedGamePath: shared, homePacketContent: null };
  const other = physical('tournaments/t/sharedGames/s', { ...dual, teamId: 'external' });
  const rows = source();
  rows[3] = list(physical(root + '/games/z', first), physical(root + '/games/a', { date }));
  rows[4] = list(physical(root + '/practiceSessions/s', last));
  rows[5] = list(other, physical(shared, dual));
  rows[6] = list(physical(shared, dual), other);
  provide(rows);
  const gate = deferred<unknown>(), c = caller(), params = { teamId, childIds: [...children] };
  c.check.mockImplementationOnce(() => { params.teamId = 'changed'; params.childIds.reverse(); });
  raw.mockReturnValueOnce(gate.promise);
  const pending = inventory(capture(), c, 'sdk', params);
  params.childIds.length = 0;
  gate.resolve(rows[0]);
  const batch = await pending;
  expect(dispatched()).toEqual(starts);
  expect(batch.team).toStrictEqual({ id: teamId, path: root, data: {} });
  expect(batch.players.map(r => r.id)).toEqual(children);
  expect(batch.games.map(r => r.data)).toStrictEqual([first, { date }]);
  expect(batch.sessions[0].data).toStrictEqual(last);
  expect(batch.home.map(r => r.path)).toEqual([other.ref.path, shared]);
  expect(batch.away).toEqual([...batch.home].reverse());
  await deleteApp(app);
});

it('refuses invalid admission, copy and reference failures without starting', async () => {
  const s = capture();
  for (const childIds of [[], [...children, children[0]], Array(2), ['..'], [' a'], [3], 'a', Array.from({ length: 8000 }, (_, i) => String(i))])
    await expect(inventory(s, caller(), 'sdk', { teamId, childIds: childIds as string[] })).rejects.toThrow(unavailable);
  for (const bad of [{ ...scope, teamId: 'a/b' }, { ...scope, get teamId(): string { throw Error('private'); } }])
    await expect(inventory(s, caller(), 'sdk', bad)).rejects.toThrow(unavailable);
  for (const route of ['other', 'REST', null, {}]) await expect(inventory(s, caller(), route as 'sdk', scope)).rejects.toThrow(unavailable);

  ref.mockImplementationOnce(() => { throw Error('unavailable'); });
  await expect(attempt()).rejects.toThrow(unavailable);
  ref.mockImplementationOnce(() => { replace(); return root; });
  await expect(attempt()).rejects.toThrow(unavailable);
  expect(raw).not.toHaveBeenCalled();
});

it('requires an SDK user even with an otherwise valid native handle', async () => {
  const s = { ...capture(), sdk: null, provider: 'native-plugin' as const };
  auth.currentUser = null;
  const native = vi.spyOn(runtime, 'isNativeRuntime').mockReturnValue(true);
  const key = 'allplays-native-auth-session';
  localStorage.setItem(key, JSON.stringify({ uid, provider: s.provider }));
  try {
    await expect(run(s, caller(), async () => true)).resolves.toBe(true);
    await expect(inventory(s, caller(), 'sdk', scope)).rejects.toThrow(unavailable);
    expect(raw).not.toHaveBeenCalled();
  } finally {
    localStorage.removeItem(key);
    native.mockRestore();
  }
});

async function refused(index: number, value: unknown) {
  const rows: unknown[] = source();
  rows[index] = value;
  provide(rows);
  await expect(attempt()).rejects.toThrow(unavailable);
  expect(dispatched()).toEqual(starts.slice(0, index + 1));
}
it('rejects inconsistent or unconfirmed evidence at every level, then restarts from the team', async () => {
  const doc = physical(shared, dual);
  await refused(2, { ...source()[2], metadata: undefined });
  await refused(6, list({ ...doc, metadata: undefined }));
  for (const i of starts.keys()) {
    await refused(i, undefined);
    if (i < 3) await refused(i, { ...source()[i], exists: () => false });
  }
  for (const key of ['fromCache', 'hasPendingWrites']) for (const value of [true, undefined]) {
    const metadata = { ...doc.metadata, [key]: value };
    await refused(2, { ...source()[2], metadata });
    await refused(3, { ...source()[3], metadata });
    await refused(6, list({ ...doc, metadata }));
  }
  for (const bad of [{ size: 2 }, { empty: true }, { docs: Array(1) }, { docs: null }, { metadata: undefined }])
    await refused(6, { ...list(doc), ...bad });
  await refused(1, source()[2]);
  await refused(0, physical(root, { teamId: 'wrong' }));
  await refused(3, list(physical(root + '/games/nested/g', { date })));
  await refused(4, list(physical(root + '/practiceSessions/s', { eventId: null })));
  for (const path of ['a/sharedGames/s', 'a//sharedGames/s', 'a/b/games/s']) await refused(6, list(physical(path, dual)));
  for (const bad of [list(doc, doc), list({ ...doc, id: 'other' }), list(physical(shared, [])), list(physical(shared, { date, homeTeamId: teamId }))])
    await refused(6, bad);
  provide();
  expect((await attempt()).away).toHaveLength(1);
  expect(dispatched()).toEqual(starts);
});

it('rejects malformed populated fields and unsafe nested values even in the last source', async () => {
  const bad = (fields: object) => refused(6, list(physical(shared, { ...dual, ...fields })));
  for (const key of ['active', 'archived', 'hasCalendarSources', 'homePacketGenerated', 'isSharedGame', 'type', 'status', 'calendarEventUid',
    'uid', 'sharedGameId', 'sharedGamePath', '_sharedGamePath', 'sharedScheduleId', 'sharedScheduleSourceTeamId',
    'sharedScheduleOpponentTeamId', 'sharedScheduleOpponentGameId']) await bad({ [key]: ' ' });
  for (const id of [null, '', 1, 'other']) await bad({ id });
  for (const eventId of ['', ' ', 0, false]) await bad({ eventId });
  for (const calendarUrls of [null, [' '], [4]]) await bad({ calendarUrls });
  for (const homePacketContent of [[], {}, { blocks: null }]) await bad({ homePacketContent });
  for (const date of [null, new Date(), '2026-02-29', { seconds: 1, nanoseconds: 0 }]) await bad({ date });
  const invalidTimes = [{ seconds: 253402300800 }, { seconds: -62135596801 }, { seconds: 1.2 },
    { nanoseconds: -1 }, { nanoseconds: 1e9 }, { nanoseconds: 0.5 }];
  for (const fields of invalidTimes) await bad({ nested: [Object.assign(new Timestamp(0, 0), fields)] });
  for (const value of [NaN, Infinity, 2 ** 53]) await bad({ nested: [{ value }] });
});

it('counts every membership, including required rows, and proves remaining emptiness at the limit', async () => {
  const sized = (n: number) => list(...Array.from({ length: n }, (_, i) => physical('a/' + i + '/sharedGames/s', dual)));
  const direct = (key: string) => list(...Array.from({ length: 2000 }, (_, i) => physical(root + '/' + key + '/' + i, { date })));
  const prefix = [...source().slice(0, 3), direct('games'), direct('practiceSessions')];
  for (const [home, away] of [[2000, 1997], [1997, 2000], [0, 0]]) {
    provide([...prefix, sized(home), sized(away)]);
    expect((await attempt()).away).toHaveLength(away);
  }
  await refused(5, sized(2001));
  provide([...prefix, sized(2000), sized(1998)]);
  await expect(attempt()).rejects.toThrow(unavailable);
  const ids = Array.from({ length: 7999 }, (_, i) => String(i));
  const full = [physical(root), ...ids.map(i => physical(root + '/players/' + i))];
  for (const tail of [[list(), list(), list(), list()], [list(), list(), sized(1)], [list(), Error('offline')]]) {
    provide([...full, ...tail]);
    const result = inventory(capture(), caller(), 'sdk', { teamId, childIds: ids });
    if (tail.length === 4) expect((await result).players).toHaveLength(7999);
    else await expect(result).rejects.toThrow(unavailable);
    expect(raw).toHaveBeenCalledTimes(8000 + tail.length);
  }
}, 15000);

it.each([...starts.keys()])('guards held SDK read %i without a hedge or stale continuation', async index => {
  vi.useFakeTimers();
  const logs = (['log', 'warn', 'error'] as const).map(key => vi.spyOn(console, key));
  for (const outcome of ['success', 'permission-denied', 'unavailable', 'abort', 'check', 'cutoff', 'ceiling', 'logout', 'same', 'other']) {
    const ctl = new AbortController(), c = caller(outcome === 'cutoff' ? 900 : 30000, ctl);
    const remove = vi.spyOn(c.signal, 'removeEventListener'), settled = vi.fn(), gate = deferred<unknown>();
    const rows = source(), held: unknown[] = [...rows];
    const consumed = vi.fn();
    const stale = index < 3 ? { ...rows[index], data: consumed } : { ...rows[index], get docs() { return consumed(); } };
    held[index] = gate.promise;
    provide(held);
    const pending = inventory(capture(), c, 'sdk', scope).finally(settled);
    const result = outcome === 'success' ? expect(pending).resolves.toHaveProperty('away') : expect(pending).rejects.toThrow(unavailable);
    await vi.advanceTimersByTimeAsync(751);
    expect(dispatched()).toEqual(starts.slice(0, index + 1));
    expect(settled).not.toHaveBeenCalled();
    if (outcome === 'success') gate.resolve(rows[index]);
    if (['permission-denied', 'unavailable'].includes(outcome)) gate.reject(Object.assign(Error('unavailable retry'), { code: outcome }));
    if (outcome === 'abort') ctl.abort();
    if (outcome === 'check') c.check.mockImplementation(() => { throw Error('private'); });
    if (outcome === 'logout') auth.currentUser = null;
    if (outcome === 'same') { replace(); gate.resolve(stale); }
    if (outcome === 'other') auth.currentUser = { uid: 'other' };
    await vi.advanceTimersByTimeAsync(outcome === 'ceiling' ? 14249 : 149);
    await result;
    expect(remove).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(dispatched()).toEqual(outcome === 'success' ? starts : starts.slice(0, index + 1));
    replace();
    provide();
    const fresh = attempt();
    // Both orders of late success and rejection relative to the fresh batch.
    if (index % 2) await fresh;
    if (index % 4 < 2) gate.reject(Error('late')); else gate.resolve(stale);
    expect((await fresh).team.path).toBe(root);
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatched()).toEqual(starts);
    expect(consumed).not.toHaveBeenCalled();
    expect(settled).toHaveBeenCalledTimes(1);
  }
  for (const fn of [...logs, request, check, token, read, save]) expect(fn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

it.each([true, false])('preserves ordinary SDK and native traffic alongside late inventory (reject: %s)', async reject => {
  const s = capture(), ctl = new AbortController(), held = deferred<unknown>(), release = deferred<void>();
  raw.mockReturnValueOnce(held.promise);
  const old = inventory(s, caller(30000, ctl), 'sdk', scope);
  const entered = deferred<void>(), pending = deferred<Response>();
  request.mockImplementationOnce(() => { entered.resolve(); return pending.promise; });
  const oldRest = remote(caller(30000, ctl));
  await entered.promise;
  expect(request.mock.calls[0][0]).toBe(teamUrl);
  request.mockClear();
  const status = { ...input, status: 'completed' };
  read.mockImplementation(async p => { await release.promise; return p === path ? snapshot(id, status) : snapshot(uid, {}); });
  save.mockReturnValue(release.promise);
  request.mockImplementation(async (u, init) => {
    await release.promise;
    return init.body ? reply({ name, ...JSON.parse(init.body) }) : u === url ? reply() : reply({ name: base + 'users/' + uid, fields: {} });
  });
  const ordinary = [sdk, rest].map(api => Promise.all([api.profile(s), api.read(s, target), api.write(s, target, input)]));
  ctl.abort();
  await expect(old).rejects.toThrow(unavailable);
  await expect(oldRest).rejects.toThrow(unavailable);
  if (reject) pending.reject(Error('late'));
  provide();
  if (reject) held.reject(Error('late'));
  await attempt();
  if (!reject) held.resolve(source()[0]);
  if (!reject) pending.resolve(response(teamUrl, required[0]));
  release.resolve();
  for (const result of ordinary) expect(await result).toEqual([{}, { ...status, id }, undefined]);
  expect(read.mock.calls.flat()).toEqual(['users/' + uid, path]);
  expect(save.mock.calls).toEqual([[target.teamId, target.sessionId, { ...input, parentName: 'Parent', childName: null }]]);
  expect(request.mock.calls.map(([u, i]) => [u.split('?')[0], i.method])).toEqual([
    ['https://firestore.googleapis.com/v1/' + base + 'users/u%3F%25', 'GET'], [url, 'GET'], [url, 'PATCH']]);
  expect(dispatched()).toEqual(starts);
  await rest.write(s, target, input);
  for (const [, init] of request.mock.calls.slice(2)) expect(JSON.parse(init.body).fields).toMatchObject({
    parentUserId: str(uid), childId: str(target.childId), status: str('completed')
  });
});

const api = 'https://firestore.googleapis.com/v1/' + base, readTime = '1969-12-31T23:59:59.123456789Z';
const stamp = { timestampValue: readTime }, both = { date: stamp, homeTeamId: str(teamId), awayTeamId: str(teamId) };
const wire = (path: string, fields: object = {}) => ({ name: base + path, fields });
const required = [wire(root), ...children.map(id => wire(root + '/players/' + id))], empty = [{ readTime }];
const clean = [...required, {}, {}, empty, empty], cursor = { nextPageToken: ' +%=' };
const response = (url: string, body: unknown, status = 200) => Object.defineProperty(reply(body, status), 'url', { value: url });
function serve(bodies: unknown[] = clean) {
  request.mockReset().mockImplementation(async url => {
    const body = bodies[request.mock.calls.length - 1];
    if (body instanceof Error) throw body;
    return body instanceof Response ? body : response(url, body);
  });
}
const remote = (c = caller()) => inventory(capture(), c, 'rest', scope);

it.each([true, false])('preserves ordered evidence across routes and raw pages (reverse: %s)', async reverse => {
  const order = <T,>(...items: T[]) => reverse ? items.reverse() : items;
  const other = 'tournaments/t/sharedGames/s', paths = order(shared, other);
  const games = order('z', 'a').map(id => root + '/games/' + id);
  const sessions = order('s', 'p').map(id => root + '/practiceSessions/' + id);
  const data = [{ date, eventId: ' other ' }, { date, eventId: null, homePacketGenerated: false, id: sessions[1].slice(-1) }];
  const group = (paths: string[]) => list(...paths.map(path => physical(path, dual)));
  provide([...source().slice(0, 3), list(...games.map(path => physical(path, { date }))),
    list(...sessions.map((path, i) => physical(path, data[i]))), group(paths), group([...paths].reverse())]);
  const frame = (path: string) => ({ document: wire(path, both), readTime, skippedResults: 0 });
  serve([...required, { documents: games.map(path => wire(path, { date: stamp })) },
    { documents: [wire(sessions[0], { date: stamp, eventId: str(' other ') })], ...cursor },
    { documents: [wire(sessions[1], { date: stamp, id: str(data[1].id!), eventId: { nullValue: null }, homePacketGenerated: { booleanValue: false } })] },
    [frame(paths[0]), { readTime }, frame(paths[1]), { done: true }], paths.map(frame).reverse()]);
  const c = caller(), params = { teamId, childIds: [...children] };
  c.check.mockImplementationOnce(() => { params.teamId = 'changed'; params.childIds.reverse(); });
  expect(await inventory(capture(), c, 'rest', params)).toStrictEqual(await attempt());
  const page = teamUrl + '/practiceSessions?pageSize=100';
  expect(request.mock.calls.map(([url]) => url)).toEqual([teamUrl, teamUrl + '/players/z%3F', teamUrl + '/players/a%25',
    teamUrl + '/games?pageSize=100', page, page + '&pageToken=+%2B%25%3D', queryUrl, queryUrl]);
  expect(raw).toHaveBeenCalledTimes(7);
});

it('decodes nested wire kinds, including nanos at both timestamp limits', async () => {
  const special = [{ bytesValue: 'AA==' }, { referenceValue: base + root }, { geoPointValue: { latitude: -90, longitude: 180 } }];
  const values = [stamp, { timestampValue: readTime.replace('89Z', '88Z') }, { timestampValue: '0001-01-01T00:00:00Z' },
    { timestampValue: '9999-12-31T23:59:59.999999999Z' }, { timestampValue: '1970-01-01T00:00:00.1Z' },
    { integerValue: '-1' }, { doubleValue: 1.5 }, { arrayValue: {} }, { mapValue: {} }, { nullValue: 'NULL_VALUE' }, ...special];
  serve([{ ...wire(root, { nested: { mapValue: { fields: { field: { arrayValue: { values } } } } } }), createTime: readTime }, ...clean.slice(1)]);
  expect((await remote()).team.data.nested).toStrictEqual({ field: [date, new Timestamp(-1, 123456788), new Timestamp(-62135596800, 0),
    new Timestamp(253402300799, 999999999), new Timestamp(0, 100000000), -1, 1.5, [], {}, null, ...special] });
});

async function denied(...bodies: unknown[]) {
  serve(bodies);
  await expect(remote()).rejects.toThrow(unavailable);
  expect(request).toHaveBeenCalledTimes(bodies.length);
}
it('requires complete documents and acknowledgements even after earlier valid sources', async () => {
  for (const i of clean.keys()) for (const bad of [null, Error('offline')]) await denied(...clean.slice(0, i), bad);
  for (const bad of [{}, { name: base + root }, wire(root + '2'), wire(root, { teamId: str('x') }), { ...required[0], error: {} },
    { ...required[0], createTime: null }, { ...required[0], updateTime: 'bad' }]) await denied(bad);
  const row = { document: wire(shared, both) }, end = { done: true }, prefix = clean.slice(0, 6);
  for (const bad of [[], [end], [{ readTime }, { readTime }], [row, row], [end, row], [{}, row], [{ document: null, readTime }],
    ...[{ readTime: null }, { done: false }, { skippedResults: 1 }, { skippedResults: '0' }, { error: {} }].map(m => [{ ...row, ...m }])])
    await denied(...prefix, bad);
  for (const path of ['teams/x/games/s', 'a/sharedGames/s']) await denied(...prefix, [{ document: wire(path, both) }]);
  for (const data of [{ awayTeamId: str(teamId) }, { ...both, awayTeamId: str('x') }, { ...both, date: { nullValue: null } },
    ...[str(''), str('other'), { nullValue: null }].map(id => ({ ...both, id })),
    ...[str(' '), { booleanValue: false }].map(eventId => ({ ...both, eventId }))])
    await denied(...prefix, [{ document: wire(shared, data) }]);
  for (const nested of [{}, { unknown: 1 }, { ...stamp, ...str('') }, { timestampValue: '2026-02-29T00:00:00Z' },
    { integerValue: '1e2' }, { integerValue: '9007199254740992' }, { doubleValue: 'NaN' }, { doubleValue: 2 ** 53 },
    { mapValue: { values: [] } }, { arrayValue: { fields: {} } }, { bytesValue: '???' }, { referenceValue: base + 'teams' },
    { geoPointValue: { latitude: 91, longitude: 0 } }, { nullValue: 0 }, { booleanValue: 'false' }])
    await denied(...prefix, [{ document: wire(shared, { ...both, nested }) }]);
  await denied(...required, {}, cursor, { documents: [wire(root + '/practiceSessions/s', { eventId: { nullValue: null } })] });
  const page = { documents: [wire(root + '/games/g', { date: stamp })] };
  for (const bad of [cursor, page, { nextPageToken: null }, { nextPageToken: ' ' }, { nextPageToken: 3 }, { documents: null },
    { documents: {} }, { error: {} }, { documents: [wire(root + '/games/g/nested/d', { date: stamp })] }, Error('offline')])
    await denied(...required, { ...cursor, ...page }, bad);
  serve([...required, cursor, {}, {}, empty, [{ readTime }, end]]);
  expect(await remote()).toMatchObject({ games: [], sessions: [], home: [], away: [] });
  expect(request).toHaveBeenCalledTimes(8);
});

it('distinguishes finished pages and sources at each bound from incomplete or overflowing evidence', async () => {
  const pages = Array.from({ length: 20 }, (_, n) => ({ nextPageToken: String(n) }));
  await denied(...required, ...pages);
  serve([...required, ...pages.slice(0, -1), {}, {}, empty, empty]);
  expect((await remote()).games).toEqual([]);
  expect(request).toHaveBeenCalledTimes(26);
  const full = (key: string) => pages.map((token, n) => ({ ...(n < 19 ? token : {}),
    documents: Array.from({ length: 100 }, (_, i) => wire(root + '/' + key + '/' + (n * 100 + i), { date: stamp })) }));
  const games = full('games'), prefix = [...required, ...games, ...full('practiceSessions')];
  const group = Array.from({ length: 2001 }, (_, i) => ({ document: wire('a/' + i + '/sharedGames/s', both) }));
  await denied(...required, { documents: [...games[0].documents, games[1].documents[0]] });
  await denied(...required, ...games.slice(0, -1), { ...games[19], ...cursor });
  await denied(...required, {}, {}, group);
  await denied(...prefix, group.slice(1), group.slice(3));
  serve([...prefix, group.slice(1), group.slice(4)]);
  expect((await remote()).away).toHaveLength(1997);
  const childIds = Array.from({ length: 7999 }, (_, i) => String(i));
  const directs = [wire(root), ...childIds.map(id => wire(root + '/players/' + id))];
  const exhausted = [{}, {}, empty, empty], present = [games[0], full('practiceSessions')[0], group.slice(0, 1), group.slice(0, 1)];
  const overflow = present.flatMap((value, i) => [value, Error('offline')].map(last => [...exhausted.slice(0, i), last]));
  for (const tail of [exhausted, [cursor], ...overflow]) {
    serve([...directs, ...tail]);
    const result = inventory(capture(), { ...caller(), check() {} }, 'rest', { teamId, childIds });
    if (tail === exhausted) expect((await result).players).toHaveLength(7999);
    else await expect(result).rejects.toThrow(unavailable);
    expect(request).toHaveBeenCalledTimes(8000 + tail.length);
  }
}, 30000);

const primary = (getter = vi.fn().mockResolvedValue({ token: 'app' })) => {
  vi.stubGlobal('__allplaysPrimaryFirebaseOptions', auth.app.options);
  vi.stubGlobal('__allplaysPrimaryAppCheckTokenGetter', getter);
  return getter;
};
const teamUrl = api + 'teams/%E7%90%83%252F%3F', queryUrl = api.slice(0, -1) + ':runQuery';
it('checks destination before one fresh, identical resend and requires complete successful JSON', async () => {
  for (const bad of [reply(required[0]), response(url, required[0]), response(url, {}, 401), response(teamUrl, {}, 404),
    response(teamUrl, required[0], 206), Object.assign(response(teamUrl, {}), { json: async () => JSON.parse('{') }),
    Object.defineProperty(response(teamUrl, required[0]), 'redirected', { value: true })]) await denied(bad);
  const getter = primary(), challenge = response(queryUrl, {}, 401);
  token.mockClear();
  serve([...clean.slice(0, 6), challenge, empty]);
  await remote();
  expect(token.mock.calls.flat()).toEqual([...Array(7).fill(false), true]);
  expect(getter).toHaveBeenCalledTimes(8);
  expect(request.mock.calls[6]).toEqual(request.mock.calls[7]);
  expect(request.mock.calls[7]).toMatchObject([queryUrl, { cache: 'no-store', redirect: 'error', method: 'POST',
    headers: { Authorization: 'Bearer test', 'X-Firebase-AppCheck': 'app' } }]);
  await denied(...clean.slice(0, 6), challenge, challenge);
  expect(raw).not.toHaveBeenCalled();
});

it('restarts only a rejected native auto read, once, without a hedge or a new deadline', async () => {
  vi.useFakeTimers();
  const auto = () => inventory(capture(), caller(900), 'auto', scope), offline = Error('offline');
  raw.mockRejectedValueOnce(offline);
  await expect(auto()).rejects.toThrow(unavailable);
  provide();
  await auto();
  const key = 'allplays-native-auth-session';
  vi.spyOn(runtime, 'isNativeRuntime').mockReturnValue(true);
  vi.spyOn(Capacitor, 'isPluginAvailable').mockReturnValue(true);
  plugin.addListener.mockResolvedValue({});
  plugin.getCurrentUser.mockResolvedValue({ user: { uid } });
  plugin.getIdToken.mockResolvedValue({ token: 'native' });
  localStorage.setItem(key, JSON.stringify({ uid, provider: 'native-plugin' }));
  try {
    for (const code of ['permission-denied', 'auth/unauthenticated', 'firestore/invalid-argument', 'other']) {
      raw.mockRejectedValueOnce(Object.assign(Error(code === 'other' ? 'bad' : 'offline'), { code }));
      await expect(auto()).rejects.toThrow(unavailable);
    }
    raw.mockRejectedValueOnce(offline);
    await expect(attempt()).rejects.toThrow(unavailable);
    ref.mockImplementationOnce(() => { throw offline; });
    await expect(auto()).rejects.toThrow(unavailable);
    raw.mockResolvedValueOnce(physical('wrong'));
    await expect(auto()).rejects.toThrow(unavailable);
    expect(request).not.toHaveBeenCalled();
    for (const outcome of ['slow', 'expired', 'restart', 'deadline', 'deadline-late', 'deadline-fail', 'deadline-late-fail']) {
      const timeout = outcome.startsWith('deadline'), retry = deferred<Response>();
      const gate = deferred<unknown>(), rows: unknown[] = source();
      rows[4] = gate.promise;
      provide(rows);
      serve();
      const pending = auto(), fails = outcome === 'expired' || timeout;
      const failure = fails && expect(pending).rejects.toThrow(unavailable);
      await vi.advanceTimersByTimeAsync(outcome === 'expired' ? 900 : 751);
      expect(request).not.toHaveBeenCalled();
      expect(dispatched()).toEqual(starts.slice(0, 5));
      if (timeout) request.mockReturnValueOnce(retry.promise);
      if (outcome === 'slow') gate.resolve(source()[4]); else gate.reject(offline);
      await vi.advanceTimersByTimeAsync(149);
      if (failure) await failure;
      else expect((await pending).games).toHaveLength(outcome === 'slow' ? 1 : 0);
      expect(request).toHaveBeenCalledTimes(outcome === 'restart' ? 7 : Number(timeout));
      if (!timeout) continue;
      serve();
      const fresh = remote();
      if (outcome.includes('late')) await fresh;
      if (outcome.includes('fail')) retry.reject(offline); else retry.resolve(response(teamUrl, required[0]));
      expect((await fresh).team.path).toBe(root);
      expect(request).toHaveBeenCalledTimes(7);
    }
    auth.currentUser = null;
    serve();
    await auto();
    expect(request.mock.calls[0][1].headers.Authorization).toBe('Bearer native');
  } finally { localStorage.removeItem(key); vi.restoreAllMocks(); }
});

it.each(['token', 'init', 'getter', 'fetch', 'body', 'force', 'resend', 'page', 'query'])('retires held %s without advancing', async stage => {
  vi.useFakeTimers();
  const logs = (['log', 'warn', 'error'] as const).map(key => vi.spyOn(console, key));
  for (const reason of ['abort', 'logout', 'same', 'other', 'deadline']) for (const reject of [false, true]) for (const late of [true, false]) {
    const gate = deferred<unknown>(), ctl = new AbortController(), c = caller(900, ctl), settled = vi.fn();
    const remove = vi.spyOn(c.signal, 'removeEventListener'), getter = primary(), body = vi.fn();
    const refresh = ['force', 'resend'].includes(stage), index = stage === 'query' ? 6 : stage === 'page' ? 4 : refresh ? 1 : 0;
    const destination = stage === 'query' ? queryUrl : stage === 'page' ? teamUrl + '/games?pageSize=100&pageToken=+%2B%25%3D' : teamUrl;
    const stalled = Object.assign(response(destination, {}), { json: body.mockReturnValue(gate.promise) });
    serve();
    token.mockClear();
    if (stage === 'init') vi.stubGlobal('__allplaysPrimaryAppCheckInitialization', gate.promise);
    if (stage === 'getter') getter.mockReturnValueOnce(gate.promise);
    if (refresh) request.mockResolvedValueOnce(response(teamUrl, {}, 401));
    if (stage === 'force') token.mockResolvedValueOnce('test');
    if (['token', 'force'].includes(stage)) token.mockReturnValueOnce(gate.promise);
    if (stage === 'page' || stage === 'query') serve([...clean.slice(0, index - 1), stage === 'page' ? cursor : empty, stalled]);
    else if (stage === 'body') request.mockResolvedValueOnce(stalled);
    else if (stage === 'fetch' || stage === 'resend') request.mockReturnValueOnce(gate.promise);
    const failure = expect(remote(c).finally(settled)).rejects.toThrow(unavailable);
    await vi.advanceTimersByTimeAsync(751);
    const sent = ['token', 'force', 'init', 'getter'].includes(stage) ? index : index + 1;
    expect(request).toHaveBeenCalledTimes(sent);
    expect(settled).not.toHaveBeenCalled();
    if (reason === 'abort') ctl.abort();
    if (reason === 'logout') auth.currentUser = null;
    if (reason === 'same') replace();
    if (reason === 'other') auth.currentUser = { uid: 'other' };
    await vi.advanceTimersByTimeAsync(reason === 'abort' ? 0 : 149);
    await failure;
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledTimes(1);
    for (const [, init] of request.mock.calls) expect(init.signal.aborted).toBe(true);
    replace();
    vi.stubGlobal('__allplaysPrimaryAppCheckInitialization', null);
    serve();
    const fresh = remote();
    if (late) await fresh;
    const success: Record<string, unknown> = { token: 'old', force: 'old', getter: { token: 'old' }, init: true,
      fetch: stalled, resend: stalled, body: required[0], page: { nextPageToken: 'later' }, query: empty };
    if (reject) gate.reject(Error('private')); else gate.resolve(success[stage]);
    expect((await fresh).team.path).toBe(root);
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(7);
    expect(token).toHaveBeenCalledTimes(8 + index);
    expect(getter).toHaveBeenCalledTimes(7 + sent + Number(stage === 'getter'));
    expect(body).toHaveBeenCalledTimes(Number(['body', 'page', 'query'].includes(stage)));
    expect(settled).toHaveBeenCalledTimes(1);
  }
  for (const spy of [...logs, read, save, raw]) expect(spy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});
