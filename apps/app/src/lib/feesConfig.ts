import { useSyncExternalStore } from 'react';
import {
  browserFeesConfigStore,
  type FeesConfigSnapshot,
  type FeesConfigStore,
} from './adapters/legacyFeesConfig';
import { isNativeRuntime } from './nativeRuntime';

const unavailable: FeesConfigSnapshot = Object.freeze({
  state: 'unavailable',
  enabled: false,
  revision: 0,
  exists: null,
});
const noop = () => undefined;
const inert: FeesConfigStore = Object.freeze({
  subscribe: () => noop,
  getSnapshot: () => unavailable,
  retry: noop,
});

export const feesConfigStore = isNativeRuntime() ? inert : browserFeesConfigStore;

export function useFeesConfig() {
  const { subscribe, getSnapshot } = feesConfigStore;
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
