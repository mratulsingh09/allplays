import { StrictMode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { feesConfigStore as legacyStore, createBrowserFeesConfigStore } from '@legacy/fees-config.js';

const native = vi.hoisted(() => vi.fn(() => false));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: native } }));

afterEach(() => {
  cleanup();
  native.mockReset().mockReturnValue(false);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('shares the web store through StrictMode and retires notifications on synchronous remount', async () => {
  vi.useFakeTimers();
  const sdkLoad = vi.fn(() => new Promise(() => {}));
  const store = createBrowserFeesConfigStore(window, sdkLoad) as typeof legacyStore;
  vi.stubGlobal(Symbol.for('allplays.feesConfigStore.v1'), store);
  vi.resetModules();
  const { useFeesConfig, feesConfigStore } = await import('./feesConfig');
  expect(feesConfigStore).toBe(store);
  expect(sdkLoad).not.toHaveBeenCalled();
  const hook = renderHook(useFeesConfig, { wrapper: StrictMode });
  expect(hook.result.current).toBe(store.getSnapshot());
  expect(sdkLoad).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(1));
  // The StrictMode probe unmounts before its queued transport starts.
  expect(sdkLoad).toHaveBeenCalledTimes(1);
  hook.unmount();

  let removePeer = () => {};
  let removeReplacement = () => {};
  const peer = vi.fn(), replacement = vi.fn();
  const removeSelf = store.subscribe(() => {
    removeSelf();
    removePeer();
    removeReplacement = store.subscribe(replacement);
  });
  removePeer = store.subscribe(peer);
  act(() => store.retry());
  expect(peer).not.toHaveBeenCalled();
  expect(replacement).not.toHaveBeenCalled();
  expect(sdkLoad).toHaveBeenCalledTimes(1);
  act(() => vi.advanceTimersByTime(1));
  expect(sdkLoad).toHaveBeenCalledTimes(2);
  removeReplacement();
  expect(store.getSnapshot()).toMatchObject({ state: 'checking', enabled: false });
});

it.each([
  ['capacitor:', 'localhost', false],
  ['ionic:', 'localhost', false],
  ['https:', 'localhost', false],
  ['https:', 'example.test', true],
])('keeps packaged %s//%s inert (bridge: %s)', async (protocol, hostname, bridge) => {
  vi.stubGlobal('location', { protocol, hostname });
  const subscribe = vi.fn(), retry = vi.fn();
  vi.stubGlobal(Symbol.for('allplays.feesConfigStore.v1'), { subscribe, retry });
  native.mockReturnValue(bridge);
  vi.resetModules();
  const { feesConfigStore, useFeesConfig } = await import('./feesConfig');
  const view = renderHook(useFeesConfig, { wrapper: StrictMode });
  const initial = view.result.current;
  native.mockReturnValue(true);
  act(() => feesConfigStore.retry());
  expect(initial).toEqual({ state: 'unavailable', enabled: false, revision: 0, exists: null });
  expect(Object.isFrozen(initial)).toBe(true);
  expect(view.result.current).toBe(initial);
  view.unmount();
  expect(subscribe).not.toHaveBeenCalled();
  expect(retry).not.toHaveBeenCalled();
});
