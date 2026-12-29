const app = 'App';
const auth = 'FirebaseAuthentication';
const events = [
  [app, 'appStateChange'],
  [auth, 'authStateChange'],
  [auth, 'idTokenChange']
] as const;
const exportsByPlugin = [
  [app, ['getState']],
  [auth, ['getCurrentUser', 'getIdTokenResult']]
] as const;

type Listener = (...args: unknown[]) => void;
type Cell = { forward?: Listener };
type Options = Record<string, string | boolean>;
type Removal = { plugin: string; eventName: string; callbackId: string };
type Bridge = {
  getPlatform(): unknown;
  nativeCallback(plugin: string, method: string, options: Options, callback?: Listener): unknown;
  nativePromise(plugin: string, method: string, options: Options): unknown;
  toNative: unknown;
  fromNative: unknown;
  PluginHeaders: unknown;
  isLoggingEnabled?: unknown;
};
type Endpoint = { postMessage?: unknown; onmessage?: unknown };
type Host = { Capacitor?: Bridge; androidBridge?: Endpoint; webkit?: { messageHandlers?: { bridge?: Endpoint } } };

export type LegacyLivePlaysNativeSample = { active: false } | { active: true; uid: string; emailVerified: boolean; email: string | null };

function transport() {
  try {
    const { Capacitor: cap, androidBridge, webkit } = window as unknown as Host;
    const ios = webkit?.messageHandlers?.bridge;
    if (!cap || Boolean(androidBridge) === Boolean(ios)) return;
    const { getPlatform, nativeCallback, nativePromise, toNative } = cap;
    const platform = getPlatform.call(cap);
    if (platform !== (androidBridge ? 'android' : 'ios')) return;
    const endpoint = androidBridge ?? ios;
    const post = endpoint?.postMessage;
    const receive = androidBridge ? androidBridge.onmessage : cap.fromNative;
    if ([post, receive, nativeCallback, nativePromise, toNative].some((fn) => typeof fn !== 'function')) return;
    return {
      cap,
      nativeCallback,
      nativePromise,
      identity: [cap, getPlatform, platform, endpoint, post, receive, nativeCallback, nativePromise, toNative]
    };
  } catch {
    // Missing or unreadable native transport.
  }
}

function exportIdentity(cap: Bridge): unknown[] | undefined {
  try {
    const headers = cap.PluginHeaders;
    if (cap.isLoggingEnabled || !Array.isArray(headers)) return;
    const identity: unknown[] = [headers];
    for (const [plugin, promises] of exportsByPlugin) {
      const matches = headers.filter((header) => header?.name === plugin);
      if (matches.length !== 1 || !Array.isArray(matches[0].methods)) return;
      const header = matches[0],
        methods = header.methods as { name: string; rtype?: string }[];
      identity.push(header, methods);
      for (const name of [...promises, 'addListener', 'removeListener']) {
        const methodsByName = methods.filter((method) => method?.name === name);
        const expected = name.endsWith('Listener') ? undefined : 'promise';
        if (methodsByName.length !== 1 || methodsByName[0].rtype !== expected) return;
        identity.push(methodsByName[0], name, expected);
      }
    }
    return identity;
  } catch {
    // Do not propagate bridge errors or accept incomplete exports.
  }
}

const same = (a: unknown[], b?: unknown[]) => !!b && a.length === b.length && a.every((value, i) => value === b[i]);
const test = (predicate: () => boolean) => {
  try {
    return predicate() === true;
  } catch {
    return false;
  }
};
// A retained SDK callback must only close over this severable cell.
const callbackFor =
  (cell: Cell): Listener =>
  (...args) =>
    cell.forward?.(...args);
const record = (value: unknown): value is object => !!value && typeof value === 'object' && !Array.isArray(value);
const own = (value: unknown, key: string): unknown => (record(value) ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined);
const exact = (value: unknown): value is string => typeof value === 'string' && !!value && value.trim() === value;

export function createLegacyLivePlaysNative() {
  let used = false,
    dead = false,
    ready = false,
    generation = 0;
  let binding: ReturnType<typeof transport>, headers: unknown[] | undefined;
  let invalidate: (() => void) | undefined, live: (() => boolean) | undefined;
  const cells: Cell[] = [],
    removals: Removal[] = [],
    seen = new Set<string>();

  function remove(original: NonNullable<typeof binding>, { plugin, ...options }: Removal) {
    if (!same(original.identity, transport()?.identity)) return;
    try {
      void Promise.resolve(original.nativeCallback.call(original.cap, plugin, 'removeListener', options)).catch(() => {});
    } catch {
      // A failed removal must not skip safe siblings.
    }
  }

  function retire(notify = false) {
    if (dead) return;
    const original = binding,
      target = notify && ready ? invalidate : undefined;
    dead = true;
    ready = false;
    binding = headers = invalidate = live = undefined;
    for (const cell of cells.splice(0)) cell.forward = undefined;
    try {
      target?.();
    } catch {
      // Already retired; do not call a throwing sink again.
    } finally {
      if (original) for (const removal of removals.splice(0)) remove(original, removal);
    }
  }

  function check() {
    if (dead || !binding || !headers || !live) return false;
    if (!test(live)) retire();
    const original = binding;
    if (!original || !headers) return false;
    if (!same(headers, exportIdentity(original.cap)) || !same(original.identity, transport()?.identity)) retire(true);
    return !dead;
  }

  function event(args: unknown[]) {
    if (!check()) return;
    if (args.length > 1) return retire(true);
    generation++;
    try {
      invalidate?.();
    } catch {
      return retire();
    }
    check();
  }

  function isCurrent() {
    return check() && ready;
  }

  return {
    async subscribe(sink: () => void, lifetime: () => boolean): Promise<boolean> {
      if (dead || used) return false;
      used = true;
      const original = transport();
      if (!original) return false;
      binding = original;
      headers = exportIdentity(original.cap);
      invalidate = sink;
      live = lifetime;
      for (const [plugin, eventName] of events) {
        if (!check()) break;
        const cell: Cell = { forward: (...args) => event(args) };
        cells.push(cell);
        try {
          const dispatched = original.nativeCallback.call(original.cap, plugin, 'addListener', { eventName }, callbackFor(cell));
          if (typeof dispatched !== 'string') check();
          const callbackId = typeof dispatched === 'string' ? dispatched : await dispatched;
          if (typeof callbackId !== 'string' || !callbackId.trim() || callbackId.trim() === '-1' || seen.has(callbackId)) break;
          seen.add(callbackId);
          const removal = { plugin, eventName, callbackId };
          if (dead) remove(original, removal);
          else removals.push(removal);
          if (!check()) break;
        } catch {
          break;
        }
      }
      if (removals.length === events.length && check()) return (ready = true);
      retire();
      return false;
    },
    isCurrent,
    async sample(currentAttempt: () => boolean): Promise<LegacyLivePlaysNativeSample | null> {
      if (!ready) return null;
      const attempt = ++generation;
      let discarded = false;
      const current = () => {
        if (discarded || generation !== attempt || !isCurrent() || generation !== attempt) return false;
        const allowed = test(currentAttempt);
        const stillCurrent = generation === attempt && isCurrent() && generation === attempt;
        discarded = !allowed || !stillCurrent;
        return !discarded;
      };
      const original = binding;
      if (!original) return null;
      const dispatch = async (plugin: string, method: string, options: Options) => {
        if (!current()) return;
        const pending = original.nativePromise.call(original.cap, plugin, method, options);
        const onDispatch = current();
        const result = await pending; // Observe rejections even when dispatch retired the attempt.
        if (onDispatch && current()) return result;
      };
      try {
        const state = own(await dispatch(app, 'getState', {}), 'isActive');
        if (state === false) return current() ? { active: false } : null;
        if (state !== true) return null;
        const user = own(await dispatch(auth, 'getCurrentUser', {}), 'user');
        const uid = own(user, 'uid'),
          emailVerified = own(user, 'emailVerified'),
          email = own(user, 'email');
        if (!exact(uid) || typeof emailVerified !== 'boolean' || (!exact(email) && email !== null)) return null;
        const token = await dispatch(auth, 'getIdTokenResult', { forceRefresh: false });
        const expires = own(token, 'expirationTime'),
          claims = own(token, 'claims');
        const claimEmail = own(claims, 'email');
        if (!record(claims) || own(claims, 'sub') !== uid || ('user_id' in claims && own(claims, 'user_id') !== uid)) return null;
        if (own(claims, 'email_verified') !== emailVerified) return null;
        if (email === null ? emailVerified || 'email' in claims : claimEmail !== email) return null;
        if (!current() || typeof expires !== 'number' || !Number.isFinite(expires) || expires <= Date.now()) return null;
        return { active: true, uid, emailVerified, email: emailVerified ? email : null };
      } catch {
        current();
        return null;
      }
    },
    dispose: () => retire()
  };
}
