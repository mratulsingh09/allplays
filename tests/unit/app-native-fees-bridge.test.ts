import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const appSdk = (path) => sdk(`apps/app/node_modules/${path}`);
const plugins = {
  App: ['appStateChange', 'getState', { isActive: false }],
  FirebaseAuthentication: ['authStateChange', 'getCurrentUser', { user: { uid: 'synthetic' } }],
};
const sources = ['app', 'auth'] as const;
let create;
let dom;
beforeEach(async () => {
  vi.resetModules();
  ({ createNativeFeesBridge: create } = await import('../../apps/app/src/lib/nativeFeesBridge'));
});
afterEach(() => {
  vi.unstubAllGlobals();
  dom?.window.close();
});

function fixture(platform) {
  const ios = platform === 'ios';
  dom = new JSDOM('', { url: ios ? 'capacitor://localhost' : 'https://localhost', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.prompt = () => null;
  vi.stubGlobal('window', w);
  const auth = vi.fn(() => ({ currentUser: null, onAuthStateChanged: vi.fn(), onIdTokenChanged: vi.fn() }));
  w.firebaseAuthExports = { getAuth: auth };
  const load = {
    App: () => w.eval(appSdk('@capacitor/app/dist/plugin.js')),
    FirebaseAuthentication: () => w.eval(appSdk('@capacitor-firebase/authentication/dist/plugin.js')),
  };
  const calls = [];
  const reply = (call, data, success = true, save = call.methodName === 'addListener') =>
    w.Capacitor.fromNative({ ...call, success, data, save });
  const endpoint = { postMessage: (message) => {
    const call = ios ? message : JSON.parse(message);
    calls.push(call);
    if (onCall) onCall(call);
    else if (call.methodName === plugins[call.pluginId]?.[1]) reply(call, plugins[call.pluginId][2]);
  } };
  let onCall;
  const setEndpoint = (value) => {
    if (ios) w.webkit = { messageHandlers: { bridge: value } };
    else w.androidBridge = value;
  };
  const inject = () => {
    setEndpoint(endpoint);
    w.eval(sdk(ios
      ? 'node_modules/@capacitor/ios/Capacitor/Capacitor/assets/native-bridge.js'
      : 'node_modules/@capacitor/android/capacitor/src/main/assets/native-bridge.js'));
    w.Capacitor.PluginHeaders = Object.entries(plugins).map(([name, [, method]]) => ({
      name, methods: [{ name: method, rtype: 'promise' }, { name: 'addListener' }, { name: 'removeListener' }],
    }));
  };
  w.eval(appSdk('@capacitor/core/dist/capacitor.js'));
  return { w, auth, load, inject, calls, reply, endpoint, setEndpoint, intercept: (fn) => { onCall = fn; } };
}

const sink = () => ({ event: vi.fn(), sample: vi.fn(), failure: vi.fn() });
const add = ([pluginId, [eventName]]) => ({ pluginId, methodName: 'addListener', options: { eventName } });
const adds = Object.entries(plugins).map(add);
const remove = ({ pluginId, options: { eventName }, callbackId }) =>
  ({ pluginId, methodName: 'removeListener', options: { eventName, callbackId } });
const trace = (calls) => calls.map(({ pluginId, methodName, options }) => ({ pluginId, methodName, options }));

function installed(platform) {
  const f = fixture(platform);
  f.inject();
  return f;
}
function remount(f, expected, from = 0) {
  f.intercept(undefined);
  const next = create();
  expect(next.bind(true, sink())).toBe(true);
  expect(trace(f.calls.slice(from))).toEqual([...expected, ...adds]);
  next.retire();
}

describe.each(['ios', 'android'])('locked %s bridge', (platform) => {
  const orders = [[], ['App'], ['FirebaseAuthentication'], Object.keys(plugins)];
  it.each(orders.map((early) => [early]))('leaves ordinary proxies unchanged in order %j', async (early) => {
    const f = fixture(platform);
    early.forEach((name) => f.load[name]());
    const old = { ...f.w.Capacitor.Plugins };
    const output = sink();
    expect(create().bind(true, output)).toBe(false);
    expect(f.auth).not.toHaveBeenCalled();
    f.inject();
    Object.keys(plugins).filter((name) => !early.includes(name)).forEach((name) => f.load[name]());
    const h = create();
    const cap = f.w.Capacitor;
    const before = { ...cap };
    expect(h.bind(true, output)).toBe(true);
    await Promise.all(sources.map((source) => h.sample(source)));
    expect(trace(f.calls)).toEqual([...adds, ...Object.entries(plugins).map(([pluginId, [, methodName]]) =>
      ({ pluginId, methodName, options: {} }))]);
    expect(new Set(f.calls.slice(0, 2).map(({ callbackId }) => callbackId)).size).toBe(2);
    expect(output.sample.mock.calls).toEqual(sources.map((source, i) => [source, Object.values(plugins)[i][2]]));
    expect(f.auth).not.toHaveBeenCalled();
    expect(Object.keys(cap)).toEqual(Object.keys(before));
    for (const key of Object.keys(before)) expect(cap[key] === before[key]).toBe(true);
    for (const key of Object.keys(old)) expect(cap.Plugins[key] === old[key]).toBe(true);
    expect(await cap.Plugins.App.getState()).toEqual({ isActive: early.includes('App') });
    expect(await cap.Plugins.FirebaseAuthentication.getCurrentUser()).toEqual(early.includes('FirebaseAuthentication')
      ? { user: null } : plugins.FirebaseAuthentication[2]);
    h.retire();
  });

  const stopCases = [0, 1].flatMap((index) => [false, true].map((swap) => [index, swap]));
  it.each(stopCases)('accounts for add %i on synchronous stop (swap %s)', (index, swap) => {
    const f = installed(platform);
    const h = create(), output = sink(), other = vi.fn(), nested = [];
    f.intercept((call) => {
      if (call.methodName !== 'addListener' || f.calls.length !== index + 1) return;
      f.reply(call, null);
      nested.push(h.isCurrent());
      if (swap) f.setEndpoint({ postMessage: other });
      h.retire();
      nested.push(create().bind(true, sink()));
    });
    expect(h.bind(true, output)).toBe(false);
    expect(nested).toEqual([false, false]);
    const owned = f.calls.slice(0, index + 1);
    for (const call of owned) f.reply(call, 'stale', false);
    expect(output.event.mock.calls).toEqual([[sources[index], null]]);
    expect(output.failure).not.toHaveBeenCalled();
    if (swap) {
      expect(create().bind(true, sink())).toBe(false);
      expect(other).not.toHaveBeenCalled();
      f.setEndpoint(f.endpoint);
    }
    remount(f, [...adds.slice(0, index + 1), ...owned.map(remove)]);
  });

  const drift = ['platform', 'Capacitor', 'nativeCallback', 'nativePromise', 'toNative', 'endpoint', 'postMessage'];
  it.each(drift)('quarantines pending removals on %s drift', (key) => {
    const f = installed(platform);
    const cap = f.w.Capacitor, other = vi.fn(), nested = [];
    const peer = vi.fn();
    cap.nativeCallback('App', 'addListener', { eventName: 'appStateChange' }, peer);
    const h = create(), output = sink();
    expect(h.bind(true, output)).toBe(true);
    const [peerCall, ...owned] = f.calls;
    const change = key === 'platform' ? [cap, 'getPlatform', () => 'web']
      : key === 'Capacitor' ? [f.w, key, { ...cap }]
      : key === 'postMessage' ? [f.endpoint, key, other] : [cap, key, other];
    const original = change[0][change[1]];
    const swap = () => key === 'endpoint' ? f.setEndpoint({ postMessage: f.endpoint.postMessage })
      : (change[0][change[1]] = change[2]);
    const restore = () => key === 'endpoint' ? f.setEndpoint(f.endpoint) : (change[0][change[1]] = original);
    f.intercept(() => { swap(); nested.push(create().bind(true, sink())); });
    h.retire();
    h.retire();
    expect(create().bind(true, sink())).toBe(false);
    expect(trace(f.calls.slice(3))).toEqual([remove(owned[0])]);
    expect(other).not.toHaveBeenCalled();
    expect(output.failure).not.toHaveBeenCalled();
    restore();
    expect(nested).toEqual([false]);
    remount(f, owned.map(remove), 3);
    f.reply(peerCall, { peer: true });
    expect(peer).toHaveBeenCalledWith({ peer: true });
  });

  it.each([0, 1, 2, 3])('fails once on a native listener error at phase %i', async (phase) => {
    const f = installed(platform);
    const h = create(), output = sink();
    output.failure.mockImplementation(() => create().bind(true, sink()));
    f.intercept((call) => {
      if (call.methodName === 'addListener' && f.calls.length === phase + 1) f.reply(call, null, false);
    });
    expect(h.bind(true, output)).toBe(phase >= 2);
    f.intercept(undefined);
    if (phase === 3) await Promise.all(sources.map((source) => h.sample(source)));
    if (phase >= 2) f.reply(f.calls[0], null, false);
    expect(h.isCurrent()).toBe(false);
    expect(output.failure.mock.results).toEqual([{ type: 'return', value: false }]);
    expect(output.event).not.toHaveBeenCalled();
    expect(trace(f.calls.filter((call) => call.methodName === 'removeListener')))
      .toEqual(f.calls.filter((call) => call.methodName === 'addListener').map(remove));
  });
  it.each(['stop', 'loss'])('drains only safe removals on incoming %s', (mode) => {
    const f = installed(platform);
    const h = create(), incoming = create(), nested = [], other = vi.fn();
    expect(h.bind(true, sink())).toBe(true);
    const owned = f.calls.slice();
    f.setEndpoint(undefined);
    h.retire();
    expect(f.calls).toEqual(owned);
    f.setEndpoint(f.endpoint);
    f.intercept(() => {
      nested.push(create().bind(true, sink()));
      if (mode === 'stop') incoming.retire();
      else f.setEndpoint({ postMessage: other });
    });
    expect(incoming.bind(true, sink())).toBe(false);
    const removed = mode === 'stop' ? 2 : 1;
    expect(nested).toEqual(Array(removed).fill(false));
    expect(trace(f.calls.slice(2))).toEqual(owned.slice(0, removed).map(remove));
    expect(other).not.toHaveBeenCalled();
    f.setEndpoint(f.endpoint);
    remount(f, owned.map(remove), 2);
  });

  it.each([false, true])('isolates held results across replacement failure (fail first: %s)', async (failFirst) => {
    const f = installed(platform);
    const old = create(), output = sink(), replacement = sink();
    f.intercept(() => {});
    expect(old.bind(true, output)).toBe(true);
    const [event] = f.calls;
    const samples = sources.map((source) => old.sample(source));
    const [app, auth] = f.calls.slice(2);
    old.retire();
    const settle = (success) => {
      f.reply(success ? app : auth, 'old result', success);
      f.reply(event, 'old event', success);
    };
    const failed = create();
    f.intercept((call) => { if (call.methodName === 'addListener') f.reply(call, null, false); });
    settle(!failFirst);
    expect(failed.bind(true, replacement)).toBe(false);
    f.intercept(undefined);
    const next = create();
    expect(next.bind(true, replacement)).toBe(true);
    settle(failFirst);
    await Promise.all(samples);
    expect(old.isCurrent()).toBe(false);
    for (const callback of Object.values(output)) expect(callback).not.toHaveBeenCalled();
    expect(replacement.failure).toHaveBeenCalledTimes(1);
    expect(replacement.event).not.toHaveBeenCalled();
    expect(replacement.sample).not.toHaveBeenCalled();
    expect(next.isCurrent()).toBe(true);
    next.retire();
  });

  it('does not infer dispatch failure when the SDK swallows an endpoint throw', () => {
    const f = installed(platform);
    const output = sink(), h = create();
    f.w.console.error = vi.fn();
    f.intercept((call) => { if (call.pluginId === 'FirebaseAuthentication' && call.methodName === 'addListener') throw Error(); });
    expect(h.bind(true, output)).toBe(true);
    expect(f.w.console.error).toHaveBeenCalledTimes(1);
    expect(output.failure).not.toHaveBeenCalled();
    h.retire();
    expect(trace(f.calls.slice(2))).toEqual(f.calls.slice(0, 2).map(remove));
  });
});
