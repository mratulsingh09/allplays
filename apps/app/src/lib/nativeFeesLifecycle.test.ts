import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createNativeFeesLifecycle, type NativeFeesState } from './nativeFeesLifecycle';

const active = { isActive: true }, asleep = { isActive: false }, signedOut = { user: null };
const user = (uid: string) => ({ uid });
const controllers: Array<{ stop(): void }> = [];
const flush = () => vi.advanceTimersByTimeAsync(0);
const page = (type: string, persisted = false) => window.dispatchEvent(new PageTransitionEvent(type, { persisted }));
function deferred() {
  let resolve!: (value: unknown) => void, reject!: (error: unknown) => void;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function setup(packaged = true) {
  const trace: string[] = [];
  const listeners: Array<(...args: unknown[]) => void> = [];
  const removed: string[] = [];
  const nativeCallback = vi.fn((_plugin, method, options, listener?) => {
    if (method === 'removeListener') { removed.push(options.callbackId); return; }
    trace.push(_plugin);
    listeners.push(listener);
    return String(listeners.length);
  });
  const nativePromise = vi.fn((plugin: string): Promise<unknown> => {
    trace.push('sample ' + plugin);
    return Promise.resolve(plugin === 'App' ? active : signedOut);
  });
  const cap = {
    getPlatform: () => 'android', toNative: vi.fn(), nativeCallback, nativePromise,
    PluginHeaders: [['App', 'getState'], ['FirebaseAuthentication', 'getCurrentUser']].map(([name, sample]) => ({
      name, methods: [{ name: sample, rtype: 'promise' }, { name: 'addListener' }, { name: 'removeListener' }]
    }))
  };
  const endpoint = { postMessage: vi.fn() };
  vi.stubGlobal('Capacitor', cap);
  vi.stubGlobal('androidBridge', endpoint);
  let currentUser: unknown = null;
  const auth = { get currentUser() { return currentUser; }, set currentUser(value: unknown) { currentUser = value; } };
  const observers: Array<{ next(user: unknown): void; fail(): void; dispose: ReturnType<typeof vi.fn<() => void>> }> = [];
  const observe = vi.fn((_auth, next, fail) => {
    trace.push('observe');
    const dispose = vi.fn<() => void>();
    observers.push({ next, fail, dispose });
    next(auth.currentUser);
    return dispose;
  });
  const onChange = vi.fn<((state: NativeFeesState) => void)>();
  const controller = createNativeFeesLifecycle({ packaged, auth, onAuthStateChanged: observe, onChange });
  controllers.push(controller);
  const kinds = () => onChange.mock.calls.map(([state]) => state.kind);
  const lease = () => {
    const state = onChange.mock.lastCall?.[0];
    if (state?.kind !== 'eligible') throw Error('Expected an eligible lease');
    return state;
  };
  return { controller, listeners, removed, nativeCallback, nativePromise, auth, observe, observers, onChange, endpoint, trace, kinds, lease };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
});
afterEach(() => {
  controllers.splice(0).forEach(({ stop }) => stop());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('imports without a window and stays inert on hosted start/retry/stop', async () => {
  vi.resetModules();
  vi.stubGlobal('window', undefined);
  try { await import('./nativeFeesLifecycle'); } finally { vi.unstubAllGlobals(); }
  const h = setup(false);
  h.controller.start(); h.controller.retry(); h.controller.stop();
  await flush();
  expect(h.trace).toEqual([]);
  expect(h.kinds()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it('recovers after late injection and waits for both samples and WebView delivery', async () => {
  const h = setup();
  vi.stubGlobal('androidBridge', undefined);
  h.controller.start();
  await flush();
  expect(h.kinds()).toEqual(['unavailable']);
  vi.stubGlobal('androidBridge', h.endpoint);
  const app = deferred(), auth = deferred();
  h.observe.mockImplementationOnce((_auth, next, fail) => {
    h.trace.push('observe'); h.observers.push({ next, fail, dispose: vi.fn() });
    return h.observers[0].dispose;
  });
  h.nativePromise.mockImplementationOnce(() => { h.trace.push('sample App'); return app.promise; })
    .mockImplementationOnce(() => { h.trace.push('sample FirebaseAuthentication'); return auth.promise; });
  await vi.advanceTimersByTimeAsync(5000);
  expect(h.trace).toEqual(['App', 'FirebaseAuthentication', 'observe', 'sample App', 'sample FirebaseAuthentication']);
  auth.resolve(signedOut); await flush();
  app.resolve(active); await flush();
  expect(h.kinds()).not.toContain('eligible');
  h.observers[0].next(null);
  expect(h.lease().deadline).toBe(10000);
});

it('orders retained events versus in-flight duplicate events and keeps inactive observers idle', async () => {
  const h = setup(), app = deferred(), auth = deferred();
  h.nativeCallback.mockImplementationOnce((_p, _m, _o, next) => { h.listeners.push(next); next(asleep); return '1'; });
  h.nativePromise.mockReturnValueOnce(app.promise).mockReturnValueOnce(auth.promise);
  h.controller.start(); await flush();
  h.listeners[0](asleep);
  h.listeners[1]({ user: user('native-only') });
  app.resolve(active); auth.resolve(signedOut);
  await vi.advanceTimersByTimeAsync(10000);
  expect(h.kinds()).toEqual([]);
  expect(h.removed).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  h.listeners[0](Object.assign(Object.create(null), active));
  expect(h.lease().deadline).toBe(15000);
  const first = h.lease();
  h.listeners[1](signedOut);
  expect(first.isCurrent()).toBe(false);
  expect(h.kinds()).toEqual(['eligible', 'off', 'eligible']);
  h.listeners[0](asleep);
  expect(h.kinds()).toEqual(['eligible', 'off', 'eligible', 'off']);
  h.listeners[0](active);
  expect(h.lease().isCurrent()).toBe(true);
});

it.each([200, 5100])('starts a fresh budget for reentrant native wake at %i', async (wakeTime) => {
  const h = setup();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  h.controller.start(); await flush();
  const first = h.lease();
  clock.mockReturnValue(100);
  let wasCurrent: boolean | undefined;
  let idleTimers: number | undefined;
  h.onChange.mockImplementationOnce(() => {
    wasCurrent = first.isCurrent();
    idleTimers = vi.getTimerCount();
    clock.mockReturnValue(wakeTime);
    h.listeners[0](active);
    h.listeners[0](active);
  });
  h.listeners[0](asleep);
  expect(wasCurrent).toBe(false);
  expect(h.kinds()).toEqual(['eligible', 'off', 'eligible']);
  expect(h.lease().deadline).toBe(wakeTime + 5000);
  expect(h.lease().isCurrent()).toBe(true);
  expect(idleTimers).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  expect(h.listeners).toHaveLength(2);
  expect(h.nativePromise).toHaveBeenCalledTimes(2);
  expect(h.observers[0].dispose).not.toHaveBeenCalled();
  expect(h.removed).toEqual([]);
});

it('does not extend an outstanding WebView confirmation when native sleeps and wakes', async () => {
  const h = setup();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  h.controller.start(); await flush();
  const first = h.lease();
  clock.mockReturnValue(100);
  h.auth.currentUser = user('changed');
  expect(first.isCurrent()).toBe(false);
  h.listeners[0](asleep);
  clock.mockReturnValue(5100);
  h.listeners[0](active);
  h.observers[0].next(h.auth.currentUser);
  expect(h.kinds()).toEqual(['eligible', 'off', 'unavailable']);
  expect(h.nativePromise).toHaveBeenCalledTimes(2);
  expect(h.removed).toEqual(['1', '2']);
  expect(vi.getTimerCount()).toBe(1);
});

it('blocks live WebView mismatch across stale delivery and live revert until a matching delivery', async () => {
  const h = setup();
  h.auth.currentUser = user('web-only');
  h.controller.start(); await flush();
  const first = h.lease();
  h.auth.currentUser = user('other');
  expect(first.isCurrent()).toBe(false);
  h.observers[0].next(user('web-only'));
  h.auth.currentUser = user('web-only');
  h.listeners[0](active);
  expect(h.kinds()).toEqual(['eligible', 'off']);
  h.observers[0].next(user('web-only'));
  expect(h.lease().generation).not.toBe(first.generation);
  h.auth.currentUser = null;
  h.observers[0].next(null);
  expect(h.kinds()).toEqual(['eligible', 'off', 'eligible', 'off', 'eligible']);
  expect(Object.keys(h.lease()).sort()).toEqual(['deadline', 'generation', 'isCurrent', 'kind']);
});

it('latches pagehide, re-proves on show, and deduplicates only the same persisted restoration', async () => {
  const h = setup();
  h.controller.start(); await flush();
  const first = h.lease();
  page('pageshow'); expect(first.isCurrent()).toBe(true);
  page('pagehide'); window.dispatchEvent(new Event('online'));
  await flush();
  expect(h.kinds()).toEqual(['eligible', 'off']);
  expect(first.isCurrent()).toBe(false);
  page('pageshow'); await flush();
  const second = h.lease();
  const restored = new PageTransitionEvent('pageshow', { persisted: true });
  window.dispatchEvent(restored); await flush();
  expect(second.isCurrent()).toBe(false);
  window.dispatchEvent(restored); await flush();
  expect(h.nativePromise).toHaveBeenCalledTimes(6);
  page('pageshow', true); await flush();
  expect(h.nativePromise).toHaveBeenCalledTimes(8);
  const last = h.lease();
  vi.restoreAllMocks();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  expect(last.isCurrent()).toBe(false);
  window.dispatchEvent(new Event('online')); await flush();
  expect(h.nativePromise).toHaveBeenCalledTimes(8);
});

it.each([5009, 5010])('keeps the restore deadline across reentrant readiness at %i', async (time) => {
  const h = setup();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  h.controller.start(); await flush();
  const first = h.lease();
  clock.mockReturnValue(10);
  let wasCurrent: boolean | undefined;
  h.onChange.mockImplementationOnce(() => {
    wasCurrent = first.isCurrent();
    clock.mockReturnValue(time);
    window.dispatchEvent(new Event('online'));
  });
  page('pageshow', true); await flush();
  expect(wasCurrent).toBe(false);
  expect(h.kinds()).toEqual(['eligible', 'off', time < 5010 ? 'eligible' : 'unavailable']);
  expect(h.nativePromise).toHaveBeenCalledTimes(time < 5010 ? 4 : 2);
  expect(h.listeners).toHaveLength(time < 5010 ? 4 : 2);
  if (time < 5010) expect(h.lease().deadline).toBe(5010);
  else expect(vi.getTimerCount()).toBe(1);
});

it.each(['restore', 're-entry'])('allows a genuine nested %s to replace the restore deadline', async (edge) => {
  const h = setup();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  h.controller.start(); await flush();
  clock.mockReturnValue(10);
  h.onChange.mockImplementationOnce(() => {
    clock.mockReturnValue(5010);
    if (edge === 're-entry') page('pagehide');
    page('pageshow', edge === 'restore');
  });
  page('pageshow', true); await flush();
  expect(h.kinds()).toEqual(['eligible', 'off', 'eligible']);
  expect(h.lease().deadline).toBe(10010);
  expect(h.nativePromise).toHaveBeenCalledTimes(4);
  expect(h.removed).toEqual(['1', '2']);
});

it.each(['resolve', 'reject'] as const)('ignores stale sample %s after a persisted restore', async (outcome) => {
  const h = setup(), stale = deferred();
  h.nativePromise.mockReturnValueOnce(stale.promise);
  h.controller.start(); await flush();
  page('pageshow', true); await flush();
  const replacement = h.lease();
  stale[outcome](outcome === 'resolve' ? asleep : Error());
  await flush();
  expect(replacement.isCurrent()).toBe(true);
  expect(h.kinds()).toEqual(['eligible']);
  expect(h.removed).toEqual(['1', '2']);
  expect(h.observers.map(({ dispose }) => dispose.mock.calls.length)).toEqual([1, 0]);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ['app', {}], ['app', []], ['app', null], ['app', Object.create(active)], ['app', { get isActive() { throw Error(); } }],
  ['auth', Object.create(signedOut)], ['auth', { user: Object.create(user('inherited')) }], ['auth', { user: user(' ') }]
])('rejects malformed %s evidence even when overwritten: %#', async (source, malformed) => {
    const h = setup(), sample = deferred();
    if (source === 'auth') h.nativePromise.mockResolvedValueOnce(active);
    h.nativePromise.mockReturnValueOnce(sample.promise);
    h.controller.start(); await flush();
    if (source === 'auth') h.listeners[1](signedOut); else h.listeners[0](active);
    sample.resolve(malformed); await flush();
    expect(h.kinds()).toEqual(['unavailable']);
    expect(h.removed).toEqual(['1', '2']);
});

it('checks an earlier cutoff at callback time even when the watchdog has not fired', async () => {
  const h = setup(), sample = deferred();
  h.nativePromise.mockReturnValueOnce(sample.promise);
  h.controller.start(200);
  await flush();
  vi.spyOn(performance, 'now').mockReturnValue(200);
  sample.resolve(active); await flush();
  expect(h.kinds()).toEqual(['unavailable']);
  h.controller.retry(); await flush();
  expect(h.lease().deadline).toBe(5200);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['eligible', 'inactive', 'failed'])('defers reentrant retry and ignores obsolete work around %s replacement', async (outcome) => {
  const h = setup(), stale = deferred();
  h.nativePromise.mockReturnValueOnce(stale.promise);
  h.onChange.mockImplementationOnce(() => h.controller.retry());
  h.controller.start(); await flush();
  if (outcome !== 'eligible') h.nativePromise.mockResolvedValueOnce(outcome === 'inactive' ? asleep : {});
  h.listeners[0](null, Error());
  h.listeners[1]({});
  if (outcome === 'failed') stale.resolve(active);
  await flush();
  if (outcome !== 'failed') stale.reject(Error());
  await flush();
  expect(h.kinds()).toEqual(['unavailable', ...(outcome === 'failed' ? [] : [outcome === 'eligible' ? 'eligible' : 'off'])]);
  const replacement = outcome === 'eligible' ? h.lease() : undefined;
  expect(h.nativePromise).toHaveBeenCalledTimes(4);
  expect(h.removed).toEqual(outcome === 'failed' ? ['1', '2', '3', '4'] : ['1', '2']);
  h.controller.stop(); h.controller.stop();
  if (replacement) expect(replacement.isCurrent()).toBe(false);
  expect(h.removed).toEqual(['1', '2', '3', '4']);
  expect(h.observers.map(({ dispose }) => dispose.mock.calls.length)).toEqual([1, 1]);
});

it('rejects a swapped transport, then drains only its own IDs on exact restoration', async () => {
  const h = setup();
  h.controller.start(); await flush();
  const old = h.lease();
  vi.stubGlobal('androidBridge', { postMessage: vi.fn() });
  expect(old.isCurrent()).toBe(false);
  expect(h.removed).toEqual([]);
  h.listeners[1]({});
  vi.stubGlobal('androidBridge', h.endpoint);
  await vi.advanceTimersByTimeAsync(5000);
  expect(h.lease().generation).not.toBe(old.generation);
  expect(h.removed).toEqual(['1', '2']);
  const read = vi.spyOn(h.auth, 'currentUser', 'get');
  expect(old.isCurrent()).toBe(false);
  expect(read).not.toHaveBeenCalled();
});

it('disposes a late observer exactly once after stop from registration, even on rejection', async () => {
  const h = setup(), dispose = vi.fn().mockRejectedValue(Error());
  h.observe.mockImplementationOnce((_auth, next) => {
    next(null); h.controller.stop(); return dispose;
  });
  h.controller.start(); await flush();
  expect(h.kinds()).toEqual([]);
  expect(h.removed).toEqual(['1', '2']);
  expect(h.nativePromise).not.toHaveBeenCalled();
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('observes signed-out vendored in-memory auth without disturbing a peer across remount', async () => {
  const sdk = await import('./adapters/legacyFirebaseAuthSdk');
  const app = sdk.initializeApp({ apiKey: 'synthetic-key' }, 'lifecycle-test');
  const auth = sdk.initializeAuth(app, { persistence: sdk.inMemoryPersistence });
  const peer = vi.fn(), unpeer = sdk.onAuthStateChanged(auth, peer);
  const h = setup(), sink = vi.fn();
  const make = () => createNativeFeesLifecycle({ packaged: true, auth, onAuthStateChanged: sdk.onAuthStateChanged, onChange: sink });
  const first = createNativeFeesLifecycle({ packaged: true, auth, onChange: sink, onAuthStateChanged: (auth, next, fail) => {
    const unobserve = sdk.onAuthStateChanged(auth, next, fail);
    first.stop(); return unobserve;
  } });
  const second = make();
  try {
    first.start(); await flush();
    expect(sink).not.toHaveBeenCalled();
    second.start(); await flush();
    expect(peer).toHaveBeenCalledExactlyOnceWith(null);
    expect(sink.mock.calls.map(([state]) => state.kind)).toEqual(['eligible']);
    expect(h.nativePromise).toHaveBeenCalledTimes(2);
    second.stop();
    const rejected = make(), last = make();
    try {
      h.nativePromise.mockRejectedValueOnce(Error());
      rejected.start(); await flush(); rejected.stop();
      last.start(); await flush();
      expect(sink.mock.calls.map(([state]) => state.kind)).toEqual(['eligible', 'unavailable', 'eligible']);
      expect(peer).toHaveBeenCalledTimes(1);
    } finally { rejected.stop(); last.stop(); }
  } finally { first.stop(); second.stop(); unpeer(); await sdk.deleteApp(app); }
});

it.each(['throw', 'no handle', 'sync error', 'expires'])('fails before samples when WebView registration %s', async (mode) => {
  const h = setup(), unsubscribe = vi.fn();
  h.observe.mockImplementationOnce((_auth, next, fail) => {
    next(null);
    if (mode === 'throw') throw Error();
    if (mode === 'no handle') return undefined as unknown as typeof unsubscribe;
    if (mode === 'sync error') fail();
    else vi.spyOn(performance, 'now').mockReturnValue(5000);
    return unsubscribe;
  });
  h.controller.start(); await flush();
  expect(h.kinds()).toEqual(['unavailable']);
  expect(h.nativePromise).not.toHaveBeenCalled();
  expect(h.removed).toEqual(['1', '2']);
  expect(unsubscribe).toHaveBeenCalledTimes(mode === 'throw' || mode === 'no handle' ? 0 : 1);
});
