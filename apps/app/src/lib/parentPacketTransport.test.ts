import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { capturePacketSession } from './authService';
import { sdkPackets as sdk, nativePackets as rest } from './parentPacketTransport';

const { auth, read, save, check, token } = vi.hoisted(() => ({
  auth: { currentUser: null as unknown, app: { options: { projectId: 'demo-allplays' } } },
  read: vi.fn(), save: vi.fn(), check: vi.fn(), token: vi.fn()
}));
vi.mock('./firebaseAuthRuntime', () => ({ auth, onAuthStateChanged: vi.fn() }));
vi.mock('./adapters/legacyFirebaseAppCheck', () => ({ getPrimaryAppCheckHeaders: check }));
vi.mock('./adapters/legacyScheduleDb', async () => ({
  ...await import('@legacy/parent-packet-completion.js'), upsertPracticePacketCompletion: save
}));
vi.mock('@legacy/firebase.js?v=4433199', () => ({ auth, db: {}, doc: (_: unknown, ...parts: string[]) => parts.join('/') }));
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
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const request = vi.fn();
const replace = () => (auth.currentUser = { uid, getIdToken: token });
const capture = () => capturePacketSession(uid);
beforeEach(() => {
  vi.resetAllMocks();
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
