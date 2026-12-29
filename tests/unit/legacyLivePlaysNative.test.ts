import { afterEach, expect, test, vi } from 'vitest';
import { createLegacyLivePlaysNative as open } from '../../apps/app/src/lib/adapters/legacyLivePlaysNative';
import { app, auth, email, events, nativeFixture, tokenResult, user } from './livePlaysNativeFixture';

const live = () => true;
const facts = { active: true, uid: user.uid, emailVerified: true, email };
const adds = events.map((event, index) => [index ? auth : app, event]);
const samples = ['getState', 'getCurrentUser', 'getIdTokenResult'];

afterEach(() => vi.unstubAllGlobals());

for (const platform of ['android', 'ios'] as const) {
  test.each([[false, false], [true, false], [false, true], [true, true]])(
    `uses current ${platform} bridge with early App=%s auth=%s`, async (earlyApp, earlyAuth) => {
      const f = nativeFixture(platform);
      const appProxy = () => f.register(app, { web: { getState: () => ({ isActive: false }) } });
      const authProxy = () => f.register(auth, { web: { getCurrentUser: () => ({ user }) } });
      const a = earlyApp ? appProxy() : undefined, u = earlyAuth ? authProxy() : undefined;
      const cold = open();
      expect(await cold.subscribe(vi.fn(), live)).toBe(false);
      expect(await cold.sample(live)).toBeNull();
      expect(f.calls).toEqual([]);
      f.bridge();
      expect((await (a ?? appProxy()).getState()).isActive).toBe(!earlyApp);
      f.currentUser = { user: null };
      expect((await (u ?? authProxy()).getCurrentUser()).user?.uid).toBe(earlyAuth ? user.uid : undefined);
      f.calls.length = 0;
      const handle = open();
      expect(f.calls).toEqual([]);
      const invalidate = vi.fn();
      expect(await handle.subscribe(invalidate, live)).toBe(true);
      expect(await handle.subscribe(invalidate, live)).toBe(false);
      expect(f.calls.map(c => [c.pluginId, c.options.eventName])).toEqual(adds);
      expect(await handle.sample(live)).toBeNull();
      f.state = { isActive: false };
      expect(await handle.sample(live)).toEqual({ active: false });
      f.reply(f.calls[2], { token: 'retained-synthetic-credential' });
      expect(invalidate.mock.calls).toEqual([[]]);
      f.currentUser = { user: { ...user, uid: 'other-native' } };
      f.state = { isActive: true };
      expect(await handle.sample(live)).toBeNull();
      f.currentUser = { user };
      expect(await handle.sample(live)).toEqual(facts);
      expect(f.calls.slice(-3).map(c => [c.pluginId, c.methodName, c.options])).toEqual([
        [app, samples[0], {}], [auth, samples[1], {}], [auth, samples[2], { forceRefresh: false }]
      ]);
      handle.dispose();
      expect(f.owned.size).toBe(0);
      expect(Object.values(f.logs).flatMap(spy => spy.mock.calls)).toEqual([]);
    }
  );
}

const fixture = (platform?: 'ios') => { const f = nativeFixture(platform); f.bridge(); return f; };
const deferred = () => Promise.withResolvers<unknown>();

test.each([
  ['ambiguous endpoint', f => { f.host.webkit = { messageHandlers: { bridge: f.endpoint } }; }],
  ['wrong platform', f => { f.cap.getPlatform = () => 'ios'; }],
  ['throwing platform', f => { f.cap.getPlatform = () => { throw Error(); }; }],
  ['missing receiver', f => { f.endpoint.onmessage = undefined; }],
  ...['nativePromise', 'nativeCallback', 'toNative'].map(key => [key, (f: ReturnType<typeof fixture>) => {
    f.cap[key] = undefined;
  }] as [string, (f: ReturnType<typeof fixture>) => void]),
  ['missing post', f => { delete f.endpoint.postMessage; }],
  ['duplicate header', f => { f.cap.PluginHeaders.push(f.cap.PluginHeaders[0]); }],
  ['duplicate method', f => { f.cap.PluginHeaders[0].methods.push({ name: 'getState', rtype: 'promise' }); }],
  ['incompatible listener', f => { f.cap.PluginHeaders[0].methods[1].rtype = 'promise'; }],
  ['missing export', f => { f.cap.PluginHeaders[1].methods.shift(); }],
  ['logging enabled', f => { f.cap.isLoggingEnabled = true; }]
] satisfies [string, (f: ReturnType<typeof fixture>) => void][])('refuses %s before any dispatch', async (_, change) => {
  const f = fixture(), handle = open();
  change(f);
  expect(await handle.subscribe(vi.fn(), live)).toBe(false);
  expect(await handle.sample(live)).toBeNull();
  expect(f.calls).toEqual([]);
});

test.each([
  ['headers', true, f => { f.cap.PluginHeaders = [...f.cap.PluginHeaders]; }],
  ['header object', true, f => { f.cap.PluginHeaders[0] = { ...f.cap.PluginHeaders[0] }; }],
  ['method array', true, f => { f.cap.PluginHeaders[1].methods = [...f.cap.PluginHeaders[1].methods]; }],
  ['method object', true, f => { f.cap.PluginHeaders[0].methods[0] = { ...f.cap.PluginHeaders[0].methods[0] }; }],
  ['method type', true, f => { f.cap.PluginHeaders[0].methods[0].rtype = 'callback'; }],
  ['method name', true, f => { f.cap.PluginHeaders[1].methods[0].name = 'missing'; }],
  ['logging', true, f => { f.cap.isLoggingEnabled = true; }],
  ['Capacitor', false, f => { f.host.Capacitor = { ...f.cap }; }],
  ['endpoint', false, f => { f.host.androidBridge = { ...f.endpoint }; }],
  ...['getPlatform', 'nativeCallback', 'nativePromise', 'toNative'].map(key => [key, false, (f: ReturnType<typeof fixture>) => {
    f.cap[key] = f.cap[key].bind(f.cap);
  }] as const),
  ['postMessage', false, f => { f.endpoint.postMessage = f.endpoint.postMessage.bind(f.endpoint); }],
  ['onmessage', false, f => { f.endpoint.onmessage = f.endpoint.onmessage!.bind(f.endpoint); }]
] satisfies (readonly [string, boolean, (f: ReturnType<typeof fixture>) => void])[])('retires on changed %s during a sample', async (_, teardown, change) => {
  const f = fixture(), handle = open(), sink = vi.fn();
  await handle.subscribe(sink, live);
  f.hold = c => c.methodName === 'getState';
  const pending = handle.sample(live), call = f.calls.at(-1)!;
  change(f);
  f.reply(call, f.state);
  expect(await pending).toBeNull();
  expect(handle.isCurrent()).toBe(false);
  f.reply(f.calls[0], {});
  expect(sink.mock.calls).toEqual([[]]);
  expect(f.calls.slice(4).map(c => c.methodName)).toEqual(teardown ? Array(3).fill('removeListener') : []);
});

test.each([
  { expirationTime: Date.now() }, { expirationTime: Math.floor(Date.now() / 1000) }, { expirationTime: '9999999999999' },
  ...[{ sub: '' }, { sub: 'Native' }, { sub: ' native' }, { sub: undefined }, { user_id: 'other' },
    { email_verified: undefined }, { email_verified: false }, { email_verified: 'true' },
    { email: undefined }, { email: ' ' + email }, { email: email.toLowerCase() }].map(
    diff => ({ claims: { ...tokenResult().claims, ...diff } }))
])('rejects inconsistent native token results (%#)', async diff => {
  const f = fixture(), handle = open(), sink = vi.fn();
  await handle.subscribe(sink, live);
  f.claims = { ...tokenResult(), ...diff };
  expect(await handle.sample(live)).toBeNull();
  expect(sink).not.toHaveBeenCalled();
  expect(f.calls).toHaveLength(6);
  f.claims = tokenResult();
  expect(await handle.sample(live)).toEqual(facts);
});

test('requires own native fields and projects matching unverified facts without email', async () => {
  const f = fixture('ios'), handle = open();
  await handle.subscribe(vi.fn(), live);
  for (const state of [null, {}, { isActive: 'true' }, Object.create({ isActive: true })]) {
    f.state = state;
    expect(await handle.sample(live)).toBeNull();
    expect(f.calls.at(-1)?.methodName).toBe('getState');
  }
  f.state = { isActive: true };
  for (const invalid of [{}, null, { user: Object.create(user) }, { user: { ...user, emailVerified: undefined } }]) {
    f.currentUser = invalid;
    expect(await handle.sample(live)).toBeNull();
    expect(f.calls.at(-1)?.methodName).toBe('getCurrentUser');
  }
  for (const address of [email, null]) {
    f.currentUser = { user: { ...user, emailVerified: false, email: address } };
    f.claims = { ...tokenResult(), claims: { sub: user.uid, email_verified: false, ...(address ? { email: address } : {}) } };
    expect(await handle.sample(live)).toEqual({ ...facts, emailVerified: false, email: null });
  }
});

test.each(samples.flatMap((method, index) => [true, false].map(success => [method, success, index] as const)))(
  'discards held %s (success=%s at %s)', async (method, success, index) => {
    const f = fixture(), handle = open(), sink = vi.fn();
    await handle.subscribe(sink, live);
    const held = deferred();
    f.hold = c => { if (c.methodName !== method) return false; held.resolve(c); return true; };
    const pending = handle.sample(live);
    const call = await held.promise as (typeof f.calls)[number];
    f.reply(f.calls[index], { token: 'queued-credential' });
    f.hold = () => false;
    expect(await handle.sample(live)).toEqual(facts);
    const before = f.calls.length;
    f.reply(call, [f.state, f.currentUser, f.claims][index], success);
    expect(await pending).toBeNull();
    expect(f.calls).toHaveLength(before);
    expect(sink.mock.calls).toEqual([[]]);
  }
);

test.each([0, 1, 2])('accounts for delayed add %s after disposal and re-entry', async index => {
  const f = fixture(), handle = open(), fresh = open(), sink = vi.fn(), newer = vi.fn(), delayed = deferred();
  const callback = f.cap.nativeCallback;
  let added = 0, id: unknown;
  f.cap.nativeCallback = function (...args: unknown[]) {
    expect(this).toBe(f.cap);
    const result = callback.apply(this, args);
    if (args[1] !== 'addListener' || added++ !== index) return result;
    id = result;
    f.reply(f.calls.at(-1)!, { token: 'queued-credential' });
    return delayed.promise;
  };
  const pending = handle.subscribe(sink, live);
  expect(await handle.sample(live)).toBeNull();
  const old = f.calls.slice();
  handle.dispose();
  expect(await fresh.subscribe(newer, live)).toBe(true);
  delayed.resolve(id);
  expect(await pending).toBe(false);
  old.forEach(call => f.reply(call, {}));
  expect(sink.mock.calls).toEqual([[]]);
  expect(f.calls.filter(c => c.methodName === 'removeListener').map(c => [c.pluginId, c.options])).toEqual(
    old.map(c => [c.pluginId, { eventName: c.options.eventName, callbackId: c.callbackId }]));
  expect(f.owned.size).toBe(3);
  f.reply([...f.owned.values()][0], {});
  expect(newer.mock.calls).toEqual([[]]);
  expect(await fresh.sample(live)).toEqual(facts);
});

test.each(['dispose', 'sink throws', 'native error', 'bad ID', 'duplicate ID', 'rejected add'])(
  'retires partial registration on %s and leaves other observers intact', async reason => {
    const f = fixture(), handle = open(), observer = vi.fn(), callback = f.cap.nativeCallback;
    f.cap.nativeCallback(app, 'addListener', { eventName: events[0] }, observer);
    f.cap.nativeCallback(auth, 'addListener', { eventName: events[1] }, observer);
    const siblings = f.calls.slice();
    f.hold = c => {
      if (reason === 'native error' && c.methodName === 'addListener') f.reply(c, undefined, false);
      if (['dispose', 'sink throws'].includes(reason) && c.methodName === 'addListener') f.reply(c, {});
      return false;
    };
    const sink = vi.fn(() => { if (reason === 'sink throws') throw Error(); handle.dispose(); });
    f.cap.nativeCallback = function (...args: unknown[]) {
      if (args[1] === 'addListener') {
        if (reason === 'rejected add') return Promise.reject(Error());
        if (reason === 'bad ID') return ' -1 ';
        if (reason === 'duplicate ID' && f.calls.length === 3) return f.calls[2].callbackId;
      }
      return callback.apply(this, args);
    };
    expect(await handle.subscribe(sink, live)).toBe(false);
    expect([...f.owned.values()]).toEqual(siblings);
    f.calls.slice(2).filter(c => c.methodName === 'addListener').forEach(c => f.reply(c, {}));
    siblings.forEach(c => f.reply(c, {}));
    expect(observer).toHaveBeenCalledTimes(2);
    expect(sink.mock.calls).toEqual(['dispose', 'sink throws'].includes(reason) ? [[]] : []);
  }
);

test.each(['throw', 'reject', 'replace'])('handles removal %s without reusing IDs', async mode => {
  const f = fixture(), handle = open(), sink = vi.fn(), callback = f.cap.nativeCallback;
  const removed: unknown[] = [];
  f.cap.nativeCallback = function (...args: unknown[]) {
    if (args[1] === 'removeListener') {
      removed.push(args[2]);
      if (removed.length === 1) {
        if (mode === 'throw') throw Error();
        if (mode === 'reject') return Promise.reject(Error());
        f.host.androidBridge = { ...f.endpoint, postMessage: vi.fn() };
        return;
      }
    }
    return callback.apply(this, args);
  };
  await handle.subscribe(sink, live);
  handle.dispose();
  handle.dispose();
  f.calls.slice(0, 3).forEach(c => f.reply(c, {}));
  expect(sink).not.toHaveBeenCalled();
  expect(removed).toEqual(f.calls.slice(0, mode === 'replace' ? 1 : 3).map(c => ({
    eventName: c.options.eventName, callbackId: c.callbackId
  })));
  if (mode === 'replace') expect(f.host.androidBridge.postMessage).not.toHaveBeenCalled();
});

test('attempt loss is local; lifetime loss is silent; native listener error invalidates once', async () => {
  const f = fixture(), handle = open(), other = open(), sink = vi.fn();
  let allowed = true;
  await handle.subscribe(sink, () => allowed);
  expect(await handle.sample(() => { throw Error(); })).toBeNull();
  expect(await handle.sample(live)).toEqual(facts);
  allowed = false;
  expect(await handle.sample(live)).toBeNull();
  expect(sink).not.toHaveBeenCalled();
  await other.subscribe(sink, live);
  const listener = [...f.owned.values()][0];
  f.reply(listener, undefined, false);
  f.reply(listener, {});
  expect(sink.mock.calls).toEqual([[]]);
  expect(other.isCurrent()).toBe(false);
  expect(f.owned.size).toBe(0);
});
