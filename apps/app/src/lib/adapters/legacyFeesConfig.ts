import { feesConfigStore as legacyStore } from '@legacy/fees-config.js';

export type FeesConfigSnapshot = Readonly<{
  state: 'checking' | 'ready' | 'unavailable';
  enabled: boolean;
  revision: number;
  exists: boolean | null;
}>;

export interface FeesConfigStore {
  getSnapshot(): FeesConfigSnapshot;
  subscribe(listener: () => void): () => void;
  retry(): void;
}

export const browserFeesConfigStore = legacyStore as FeesConfigStore;
