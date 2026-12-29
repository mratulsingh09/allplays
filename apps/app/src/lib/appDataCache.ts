import { createLogger } from './logger';

type CacheEntry<T> = {
  value?: T;
  expiresAt: number;
  hydratedFromStorage?: boolean;
};

const defaultTtlMs = 60 * 1000;
const defaultMaxStaleMs = 24 * 60 * 60 * 1000;
const teamCreateRevisionPrefix = 'allplays:team-create-revision:';
const creatorCachePrefixes = ['parent-schedule-scope:', 'teams-summary-bootstrap:', 'app-schedule-summary:', 'home-secondary:'];
const creatorRevisions = new Map<string, string | null>();
const inFlight = new Map<string, Map<string, Promise<unknown>>>();
const storagePrefix = 'allplays:appDataCache:';
const cache = new Map<string, CacheEntry<unknown>>();
let cacheInvalidationVersion = 0;
const cacheKeyInvalidationVersions = new Map<string, number>();
const cacheKeyLoadGenerations = new Map<string, number>();
const cacheKeyCommittedGenerations = new Map<string, number>();
const cacheClearListeners = new Set<(prefix: string) => void>();
const logger = createLogger('app-data-cache');

export const publicTeamsListingCachePrefix = 'public-teams-listing:';

export function subscribeAppDataCacheClear(listener: (prefix: string) => void): () => void {
  cacheClearListeners.add(listener);
  return () => {
    cacheClearListeners.delete(listener);
  };
}

type LoadCachedAppDataOptions<T> = {
  ttlMs?: number;
  force?: boolean;
  /** Deduplicate only with callers in the same request scope while sharing the cached value. */
  inFlightScope?: string;
  persist?: boolean;
  maxStaleMs?: number;
  staleWhileRevalidate?: boolean;
  /** Observe background request lifetime separately from the immediate cached return. */
  onBackgroundLoad?: (request: { promise: Promise<T>; value: T; usableUntil: number }) => void;
  onRefresh?: (value: T) => void;
  onBackgroundRefresh?: (value: T) => void;
  onRefreshError?: (error: unknown) => void;
  shouldCache?: (value: T) => boolean;
};

type StoredCacheEntry = {
  version: 2;
  teamCreateRevision?: string;
  value: unknown;
  expiresAt: number;
};

/** Opaque snapshot of the same invalidation boundary used by cache-owned requests. */
export function getAppDataCacheInvalidationToken(key: string): string {
  const uid = getCreatorCacheUid(key);
  const revision = uid ? getTeamCreateRevision(uid) : null;
  return `${cacheInvalidationVersion}:${getCacheKeyInvalidationVersion(key)}${revision === null ? '' : ':' + revision}`;
}

export function getParentScheduleSummaryCacheKey(userId: string) {
  return `app-schedule-summary:${userId}`;
}

export function getParentHomeSecondaryCacheKey(userId: string) {
  return `home-secondary:${userId}`;
}

export function getTeamsSummaryBootstrapCacheKey(userId: string) {
  return `teams-summary-bootstrap:${userId}`;
}

export function getParentScheduleScopeCacheKey(userId: string) {
  return `parent-schedule-scope:${userId}`;
}

function getCreatorCacheUid(key: string) {
  const prefix = creatorCachePrefixes.find((candidate) => key.startsWith(candidate));
  return prefix ? key.slice(prefix.length) : '';
}

function teamCreateRevisionKey(uid: string) {
  return teamCreateRevisionPrefix + encodeURIComponent(uid);
}

// undefined means storage could not be checked, not that the revision was removed.
function syncTeamCreateRevision(uid: string): string | null | undefined {
  let revision;
  try {
    revision = getCacheStorage()?.getItem(teamCreateRevisionKey(uid));
  } catch {
    return undefined;
  }
  if (revision !== undefined && revision !== (creatorRevisions.get(uid) ?? null)) {
    creatorRevisions.set(uid, revision);
    for (const prefix of creatorCachePrefixes) retireMemoryEntry(prefix + uid);
  }
  return revision;
}

export function getTeamCreateRevision(uid: string): string | null {
  return syncTeamCreateRevision(uid) ?? creatorRevisions.get(uid) ?? null;
}

export function subscribeTeamCreateRevision(uid: string, onStorage: (revision: string | null) => void): () => void {
  const key = teamCreateRevisionKey(uid);
  const listener = (event: StorageEvent) => {
    if ((event.key !== key && event.key !== null)
      || (event.storageArea && event.storageArea !== getCacheStorage())) return;
    const revision = syncTeamCreateRevision(uid);
    if (revision !== undefined) onStorage(revision);
  };
  window.addEventListener('storage', listener);
  return () => window.removeEventListener('storage', listener);
}

export function getCachedAppData<T>(key: string, { maxStaleMs = defaultMaxStaleMs }: { maxStaleMs?: number } = {}): T | null {
  const uid = getCreatorCacheUid(key);
  const revision = uid ? syncTeamCreateRevision(uid) : null;
  const now = Date.now();
  const entry = cache.get(key) as CacheEntry<T> | undefined;
  if (entry && hasCachedValue(entry)) {
    if (entry.expiresAt > now || (entry.hydratedFromStorage && entry.expiresAt + maxStaleMs > now)) {
      return entry.value as T;
    }
    return null;
  }

  const stored = readStoredCacheEntry<T>(key, now, maxStaleMs, revision);
  if (!stored) return null;
  cache.set(key, stored);
  return stored.value as T;
}

export function loadCachedAppData<T>(
  key: string,
  loader: () => Promise<T>,
  {
    ttlMs = defaultTtlMs,
    force = false,
    inFlightScope,
    persist = true,
    maxStaleMs = defaultMaxStaleMs,
    staleWhileRevalidate = false,
    onRefresh,
    onBackgroundRefresh,
    onBackgroundLoad,
    onRefreshError,
    shouldCache
  }: LoadCachedAppDataOptions<T> = {}
): Promise<T> {
  const uid = getCreatorCacheUid(key);
  const revision = uid ? syncTeamCreateRevision(uid) : null;
  const now = Date.now();
  const existing = hydrateMemoryCache<T>(key, now, maxStaleMs, revision);
  // Keep request ownership separate from the shared value so one scope cannot
  // replace another scope's in-flight marker when it commits to the base key.
  const scope = inFlightScope || 'default';
  const pending = inFlight.get(key)?.get(scope) as Promise<T> | undefined;
  if (!force && existing && hasCachedValue(existing) && existing.expiresAt > now) {
    return Promise.resolve(existing.value);
  }
  if (!force && pending) {
    return pending;
  }
  if (
    !force
    && staleWhileRevalidate
    && existing
    && hasCachedValue(existing)
    && existing.expiresAt + maxStaleMs > now
  ) {
    const refreshPromise = loadAndStoreCachedAppData(key, loader, uid, revision, {
      ttlMs,
      persist,
      scope,
      onRefresh: onRefresh || onBackgroundRefresh
        ? (value) => {
          onRefresh?.(value);
          onBackgroundRefresh?.(value);
        }
        : undefined,
      shouldCache
    });
    onBackgroundLoad?.({ promise: refreshPromise, value: existing.value as T, usableUntil: existing.expiresAt + maxStaleMs });
    refreshPromise.catch((error) => {
      logger.warn('Background refresh failed.', { error });
      onRefreshError?.(error);
    });
    return Promise.resolve(existing.value as T);
  }

  return loadAndStoreCachedAppData(key, loader, uid, revision, { ttlMs, persist, scope, onRefresh, shouldCache });
}

export function clearAppDataCache(prefix = '') {
  cacheInvalidationVersion += 1;
  for (const key of new Set([...cache.keys(), ...inFlight.keys()])) {
    if (!prefix || key.startsWith(prefix)) retireMemoryEntry(key);
  }

  removeStoredCacheEntries(prefix);
  cacheClearListeners.forEach((listener) => {
    try {
      listener(prefix);
    } catch (error) {
      logger.warn('App data cache clear listener failed.', { error });
    }
  });
}

export function invalidateCachedAppData(key: string) {
  cacheKeyInvalidationVersions.set(key, getCacheKeyInvalidationVersion(key) + 1);
  retireMemoryEntry(key);
  removeStoredCacheEntry(key);
}

function retireMemoryEntry(key: string) {
  cache.delete(key);
  inFlight.delete(key);
}

function loadAndStoreCachedAppData<T>(
  key: string,
  loader: () => Promise<T>,
  uid: string,
  revision: string | null | undefined,
  {
    ttlMs,
    persist,
    scope,
    onRefresh,
    shouldCache
  }: {
    ttlMs: number;
    persist: boolean;
    scope: string;
    onRefresh?: (value: T) => void;
    shouldCache?: (value: T) => boolean;
  }
) {
  const loadInvalidationVersion = cacheInvalidationVersion;
  const loadKeyInvalidationVersion = getCacheKeyInvalidationVersion(key);
  const loadGeneration = getNextCacheKeyLoadGeneration(key);
  const lastSeenRevision = creatorRevisions.get(uid);
  const requests = inFlight.get(key) ?? new Map<string, Promise<unknown>>();
  inFlight.set(key, requests);
  const finish = () => {
    if (requests.get(scope) === promise) requests.delete(scope);
    if (!requests.size && inFlight.get(key) === requests) inFlight.delete(key);
  };
  const promise = loader().then((value) => {
    const currentRevision = uid ? syncTeamCreateRevision(uid) : null;
    finish();
    if (
      loadInvalidationVersion !== cacheInvalidationVersion
      || loadKeyInvalidationVersion !== getCacheKeyInvalidationVersion(key)
      || currentRevision !== revision
      || (revision === undefined && creatorRevisions.get(uid) !== lastSeenRevision)
      || (shouldCache && !shouldCache(value))
    ) {
      onRefresh?.(value);
      return value;
    }

    const entry = {
      value,
      expiresAt: Date.now() + ttlMs,
      hydratedFromStorage: false
    };
    // A successful newer request wins regardless of completion order. Partial
    // and failed requests never advance the committed generation, so an older successful
    // request may still supply the best available cached value.
    if (loadGeneration < getCacheKeyCommittedGeneration(key)) {
      onRefresh?.(value);
      return value;
    }
    cache.set(key, entry);
    cacheKeyCommittedGenerations.set(key, loadGeneration);
    if (persist && revision !== undefined) writeStoredCacheEntry(key, entry, revision);
    onRefresh?.(value);
    return value;
  }).catch((error) => {
    finish();
    throw error;
  });

  if (inFlight.get(key) === requests) requests.set(scope, promise);
  return promise;
}

function getNextCacheKeyLoadGeneration(key: string) {
  const generation = (cacheKeyLoadGenerations.get(key) ?? 0) + 1;
  cacheKeyLoadGenerations.set(key, generation);
  return generation;
}

function getCacheKeyCommittedGeneration(key: string) {
  return cacheKeyCommittedGenerations.get(key) ?? 0;
}

function getCacheKeyInvalidationVersion(key: string) {
  return cacheKeyInvalidationVersions.get(key) ?? 0;
}

function hydrateMemoryCache<T>(key: string, now: number, maxStaleMs: number, revision: string | null | undefined) {
  const existing = cache.get(key) as CacheEntry<T> | undefined;
  if (existing) return existing;

  const stored = readStoredCacheEntry<T>(key, now, maxStaleMs, revision);
  if (!stored) return undefined;
  cache.set(key, stored);
  return stored;
}

function readStoredCacheEntry<T>(key: string, now: number, maxStaleMs: number, revision: string | null | undefined): CacheEntry<T> | null {
  if (revision === undefined || getCacheKeyInvalidationVersion(key) > 0) return null;

  const storage = getCacheStorage();
  if (!storage) return null;

  const storageKey = toStorageKey(key);
  let parsed: StoredCacheEntry | null = null;
  try {
    const raw = storage.getItem(storageKey);
    parsed = raw ? JSON.parse(raw, reviveCacheValue) : null;
  } catch (error) {
    logger.warn('Unable to read cached data.', { error });
    removeStoredCacheEntry(key);
    return null;
  }

  if (!parsed || parsed.version !== 2 || !Number.isFinite(parsed.expiresAt)) {
    removeStoredCacheEntry(key);
    return null;
  }

  if ((parsed.teamCreateRevision ?? null) !== revision) return null;

  if (parsed.expiresAt + maxStaleMs <= now) {
    removeStoredCacheEntry(key);
    return null;
  }

  return {
    value: parsed.value as T,
    expiresAt: parsed.expiresAt,
    hydratedFromStorage: true
  };
}

function writeStoredCacheEntry<T>(key: string, entry: CacheEntry<T>, revision: string | null) {
  if (!hasCachedValue(entry)) return;

  const storage = getCacheStorage();
  if (!storage) return;

  try {
    const stored: StoredCacheEntry = {
      version: 2,
      value: entry.value,
      expiresAt: entry.expiresAt,
      ...(revision === null ? {} : { teamCreateRevision: revision })
    };
    storage.setItem(toStorageKey(key), JSON.stringify(stored, replaceCacheValue));
  } catch (error) {
    logger.warn('Unable to persist cached data.', { error });
  }
}

function removeStoredCacheEntries(prefix: string) {
  const storage = getCacheStorage();
  if (!storage) return;

  try {
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index);
      if (!key?.startsWith(storagePrefix)) continue;
      const cacheKey = fromStorageKey(key);
      if (!prefix || cacheKey.startsWith(prefix)) {
        storage.removeItem(key);
      }
    }
  } catch (error) {
    logger.warn('Unable to remove cached data.', { error });
  }
}

function removeStoredCacheEntry(key: string) {
  const storage = getCacheStorage();
  if (!storage) return;
  try {
    storage.removeItem(toStorageKey(key));
  } catch (error) {
    logger.warn('Unable to remove cached data.', { error });
  }
}

function getCacheStorage() {
  if (typeof window === 'undefined') return null;
  try {
    const storage = window.localStorage;
    if (
      !storage
      || typeof storage.getItem !== 'function'
      || typeof storage.setItem !== 'function'
      || typeof storage.removeItem !== 'function'
      || typeof storage.key !== 'function'
      || typeof storage.length !== 'number'
    ) {
      return null;
    }
    return storage;
  } catch {
    return null;
  }
}

function hasCachedValue<T>(entry: CacheEntry<T>): entry is CacheEntry<T> & { value: T } {
  return Object.prototype.hasOwnProperty.call(entry, 'value');
}

function toStorageKey(key: string) {
  return `${storagePrefix}${encodeURIComponent(key)}`;
}

function fromStorageKey(key: string) {
  return decodeURIComponent(key.slice(storagePrefix.length));
}

function replaceCacheValue(this: Record<string, unknown>, key: string, value: unknown) {
  const originalValue = key ? this[key] : value;
  if (originalValue instanceof Date) {
    return { __type: 'Date', value: originalValue.toISOString() };
  }
  if (typeof originalValue === 'number' && !Number.isFinite(originalValue)) {
    return {
      __type: 'NonFiniteNumber',
      value: Number.isNaN(originalValue) ? 'NaN' : originalValue > 0 ? 'Infinity' : '-Infinity'
    };
  }
  return value;
}

function reviveCacheValue(_key: string, value: unknown) {
  if (
    value
    && typeof value === 'object'
    && (value as { __type?: unknown }).__type === 'Date'
    && typeof (value as { value?: unknown }).value === 'string'
  ) {
    return new Date((value as { value: string }).value);
  }
  if (
    value
    && typeof value === 'object'
    && (value as { __type?: unknown }).__type === 'NonFiniteNumber'
  ) {
    const marker = value as { value?: unknown };
    if (marker.value === 'NaN') return Number.NaN;
    if (marker.value === 'Infinity') return Number.POSITIVE_INFINITY;
    if (marker.value === '-Infinity') return Number.NEGATIVE_INFINITY;
  }
  return value;
}
