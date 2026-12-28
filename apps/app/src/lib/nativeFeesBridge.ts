const plugins = {
  app: ['App', 'appStateChange', 'getState'],
  auth: ['FirebaseAuthentication', 'authStateChange', 'getCurrentUser']
} as const;

type Source = keyof typeof plugins;
type Sink = {
  event(source: Source, payload: unknown): void;
  sample(source: Source, payload: unknown): void;
  failure(): void;
};
type Listener = (...args: unknown[]) => void;
type Cell = { forward?: Listener };
type Removal = { plugin: string; eventName: string; callbackId: string };
type Endpoint = { postMessage?: unknown };
type Bridge = {
  getPlatform?: () => unknown;
  nativeCallback?: (plugin: string, method: string, options: Record<string, string>, listener?: Listener) => unknown;
  nativePromise?: (plugin: string, method: string, options: Record<string, never>) => unknown;
  toNative?: unknown;
  PluginHeaders?: unknown;
};
type Host = { Capacitor?: Bridge; androidBridge?: Endpoint; webkit?: { messageHandlers?: { bridge?: Endpoint } } };

function liveTransport() {
  try {
    const host = window as unknown as Host;
    const cap = host.Capacitor;
    const platform = cap?.getPlatform?.();
    if (!cap || (platform !== 'ios' && platform !== 'android')) return;
    const endpoint = platform === 'ios' ? host.webkit?.messageHandlers?.bridge : host.androidBridge;
    const { nativeCallback, nativePromise, toNative } = cap;
    const postMessage = endpoint?.postMessage;
    if (typeof nativeCallback !== 'function' || typeof nativePromise !== 'function') return;
    if (typeof toNative !== 'function' || typeof postMessage !== 'function') return;
    return { cap, platform, nativeCallback, nativePromise, toNative, endpoint, postMessage };
  } catch {
    // A missing or unreadable bridge is unavailable.
  }
}

type Transport = NonNullable<ReturnType<typeof liveTransport>>;
function matches(a: Transport) {
  const b = liveTransport();
  if (!b || a.cap !== b.cap || a.platform !== b.platform) return false;
  if (a.endpoint !== b.endpoint || a.postMessage !== b.postMessage) return false;
  return a.nativeCallback === b.nativeCallback && a.nativePromise === b.nativePromise && a.toNative === b.toNative;
}

function hasExports(cap: Bridge) {
  try {
    const headers = cap.PluginHeaders;
    if (!Array.isArray(headers)) return false;
    return Object.values(plugins).every(([name, , sample]) => {
      const methods: unknown = headers.find((header) => header?.name === name)?.methods;
      if (!Array.isArray(methods)) return false;
      const names = methods.map((method) => method?.name);
      if (!names.includes('addListener') || !names.includes('removeListener')) return false;
      return methods.some((method) => method?.name === sample && method.rtype === 'promise');
    });
  } catch {
    return false;
  }
}

let owner: object | undefined;
let depth = 0;
let pending: { transport: Transport; removals: Removal[] } | undefined;

function guarded<T>(action: () => T): T {
  depth++;
  try {
    return action();
  } finally {
    depth--;
  }
}

function drain() {
  if (!pending) return;
  const { transport, removals } = pending;
  let safe = matches(transport);
  while (removals.length && safe) {
    const { plugin, ...options } = removals.shift()!;
    try {
      void Promise.resolve(transport.nativeCallback.call(transport.cap, plugin, 'removeListener', options)).catch(() => {});
    } catch {
      // A removal is an attempt, not an acknowledgment. Continue safe siblings.
    }
    safe = matches(transport);
  }
  if (!removals.length) pending = undefined;
}

// The SDK may keep the callback even after removal. It must retain only this cell.
const listenerFor =
  (cell: Cell): Listener =>
  (...args) =>
    cell.forward?.(...args);

export function createNativeFeesBridge() {
  const attempt = {};
  const ids: Removal[] = [];
  const cells: Cell[] = [];
  let used = false;
  let stopped = false;
  let adding = false;
  let transport: Transport | undefined;
  let sink: Sink | undefined;
  let notify: Sink | undefined;

  function finish() {
    if (!transport) return;
    if (ids.length) pending = { transport, removals: ids.splice(0) };
    transport = undefined;
    drain();
    const target = notify;
    notify = undefined;
    try {
      target?.failure();
    } catch {
      // Never let a sink interrupt revocation or escape a native callback.
    }
  }

  function revoke(failed: boolean) {
    if (owner !== attempt) return;
    owner = undefined;
    if (failed) notify = sink;
    sink = undefined;
    for (const cell of cells.splice(0)) cell.forward = undefined;
    // Account for the ID on the add stack before external cleanup or notification.
    if (!adding) finish();
  }

  function check() {
    const binding = transport;
    if (owner !== attempt || !binding) return false;
    if (!hasExports(binding.cap) || !matches(binding)) revoke(true);
    return owner === attempt;
  }

  function deliver(kind: 'event' | 'sample', source: Source, payload: unknown) {
    try {
      sink?.[kind](source, payload);
      check();
    } catch {
      revoke(true);
    }
  }

  return {
    bind(packaged: boolean, target: Sink): boolean {
      if (used) return false;
      used = true;
      if (!packaged || depth || owner) return false;
      return guarded(() => {
        drain();
        if (pending || stopped) return false;
        const binding = liveTransport();
        if (!binding || !hasExports(binding.cap) || !matches(binding) || stopped) return false;
        owner = attempt;
        transport = binding;
        sink = target;
        for (const source of ['app', 'auth'] as const) {
          if (!check()) break;
          const [plugin, eventName] = plugins[source];
          const cell: Cell = {
            forward: (...args) =>
              guarded(() => {
                if (!check()) return;
                if (args.length > 1) revoke(true);
                else deliver('event', source, args[0]);
              })
          };
          cells.push(cell);
          adding = true;
          try {
            const id = binding.nativeCallback.call(binding.cap, plugin, 'addListener', { eventName }, listenerFor(cell));
            if (typeof id === 'string' && id.trim() && id.trim() !== '-1' && !ids.some(({ callbackId }) => callbackId === id)) {
              ids.push({ plugin, eventName, callbackId: id });
            } else revoke(true);
            check();
          } catch {
            revoke(true);
          } finally {
            adding = false;
            if (owner !== attempt) finish();
          }
        }
        return owner === attempt && ids.length === 2;
      });
    },
    isCurrent: () => guarded(() => check() && ids.length === 2),
    async sample(source: Source): Promise<void> {
      try {
        const result = guarded(() => {
          if (!check() || ids.length !== 2 || !transport) return;
          const [plugin, , method] = plugins[source];
          const value = transport.nativePromise.call(transport.cap, plugin, method, {});
          check();
          return { value };
        });
        if (!result) return;
        const payload = await result.value;
        guarded(() => check() && deliver('sample', source, payload));
      } catch {
        guarded(() => check() && revoke(true));
      }
    },
    retire() {
      stopped = true;
      used = true;
      guarded(() => revoke(false));
    }
  };
}
