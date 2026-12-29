import { afterEach, expect, it, vi } from 'vitest';
import { createNativeFeesBridge } from './nativeFeesBridge';

function setup() {
  const output = { event: vi.fn(), sample: vi.fn(), failure: vi.fn() };
  const sources = [['App', 'getState'], ['FirebaseAuthentication', 'getCurrentUser']];
  const nativeCallback = vi.fn().mockReturnValueOnce('11').mockReturnValueOnce('12');
  const nativePromise = vi.fn<() => Promise<unknown>>(() => Promise.resolve(null));
  const headers = sources.map(([name, method]) => ({
    name,
    methods: [{ name: method, rtype: 'promise' }, { name: 'addListener' }, { name: 'removeListener' }]
  }));
  const cap = { getPlatform: () => 'android', toNative: vi.fn(), nativeCallback, nativePromise, PluginHeaders: headers };
  vi.stubGlobal('Capacitor', cap);
  vi.stubGlobal('androidBridge', { postMessage: vi.fn() });
  const removed = () => nativeCallback.mock.calls.filter(([, method]) => method === 'removeListener').map(([, , o]) => o.callbackId);
  return { cap, h: createNativeFeesBridge(), nativeCallback, nativePromise, output, removed };
}
afterEach(() => vi.unstubAllGlobals());

it('does not dispatch without packaged opt-in or allow reuse of a refused handle', () => {
  const { h, output, nativeCallback, nativePromise } = setup();
  expect(h.isCurrent()).toBe(false);
  void h.sample('app');
  expect(h.bind(false, output)).toBe(false);
  expect(h.bind(true, output)).toBe(false);
  expect(nativeCallback).not.toHaveBeenCalled();
  expect(nativePromise).not.toHaveBeenCalled();
  expect(output.failure).not.toHaveBeenCalled();
});

it.each([undefined, 1, '', '   ', '-1', '11', 'throw first', 'missing first', 'stop duplicate'])('rejects ID case %s', (id) => {
  const { h, output, nativeCallback, removed } = setup();
  const firstFails = id === 'throw first' || id === 'missing first';
  nativeCallback.mockReset().mockImplementationOnce(() => {
    if (id === 'throw first') throw Error();
    return firstFails ? undefined : '11';
  }).mockImplementationOnce(() => {
    if (id === 'stop duplicate') h.retire();
    return id === 'stop duplicate' ? '11' : id;
  });
  expect(h.bind(true, output)).toBe(false);
  expect(output.failure).toHaveBeenCalledTimes(id === 'stop duplicate' ? 0 : 1);
  expect(nativeCallback).toHaveBeenCalledTimes(firstFails ? 1 : 3);
  expect(removed()).toEqual(firstFails ? [] : ['11']);
});

const capFields = ['getPlatform', 'nativeCallback', 'nativePromise', 'toNative', 'PluginHeaders'];
const exportPaths = [[], ['methods'], ['methods', 0], ['methods', 0, 'rtype'], ['methods', 1], ['methods', 2]];
const paths = [
  ['Capacitor'], ['androidBridge'], ['androidBridge', 'postMessage'],
  ...capFields.map((key) => ['Capacitor', key]),
  ...[0, 1].flatMap((i) => exportPaths.map((tail) => ['Capacitor', 'PluginHeaders', i, ...tail]))
];
it.each(paths.map((path) => [path]))('refuses incomplete capability %j', (path) => {
  const { output, nativeCallback } = setup();
  const target = path.slice(0, -1).reduce<object>((value, key) => Reflect.get(value, key), window);
  const key = path[path.length - 1];
  const original = Object.getOwnPropertyDescriptor(target, key)!;
  for (const replacement of [{ value: undefined }, { value: {} }, { get: () => { throw Error(); } }]) {
    Object.defineProperty(target, key, { ...replacement, configurable: true });
    expect(createNativeFeesBridge().bind(true, output)).toBe(false);
  }
  Object.defineProperty(target, key, original);
  expect(output.failure).not.toHaveBeenCalled();
  expect(nativeCallback).not.toHaveBeenCalled();
  const next = createNativeFeesBridge();
  expect(next.bind(true, output)).toBe(true);
  next.retire();
});

it.each(['app rejection', 'auth rejection', 'header loss', 'sample sink', 'event sink'])('revokes on %s', async (mode) => {
  const { cap, h, output, nativeCallback, nativePromise, removed } = setup();
  expect(h.bind(true, output)).toBe(true);
  const callback = nativeCallback.mock.calls[0][3];
  const remount = vi.fn(() => createNativeFeesBridge().bind(true, output));
  const stop = () => { h.retire(); remount(); };
  if (mode.endsWith('rejection')) {
    nativePromise.mockRejectedValueOnce(Error());
    nativeCallback.mockImplementationOnce(() => { throw Error(); }).mockRejectedValueOnce(Error());
    await h.sample(mode === 'app rejection' ? 'app' : 'auth');
  } else if (mode === 'header loss') {
    const held = h.sample('app');
    cap.PluginHeaders = [];
    await held;
  } else if (mode === 'sample sink') {
    output.sample.mockImplementation(stop);
    await h.sample('app');
  } else {
    output.event.mockImplementationOnce(stop);
    callback(null);
  }
  expect(h.isCurrent()).toBe(false);
  h.retire();
  callback('stale');
  callback(null, Error());
  const explicit = mode.endsWith('sink');
  expect(remount.mock.results.map(({ value }) => value)).toEqual(explicit ? [false] : []);
  expect(output.failure).toHaveBeenCalledTimes(explicit ? 0 : 1);
  expect(output.event.mock.calls).toEqual(mode === 'event sink' ? [['app', null]] : []);
  expect(output.sample.mock.calls).toEqual(mode === 'sample sink' ? [['app', null]] : []);
  expect(removed()).toEqual(['11', '12']);
});
