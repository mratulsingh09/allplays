import { createNativeFeesBridge } from './nativeFeesBridge';

export type NativeFeesState =
  | { kind: 'off' | 'unavailable' }
  | { kind: 'eligible'; generation: symbol; deadline: number; isCurrent(): boolean };

type Options<A> = {
  packaged: boolean;
  auth: A;
  onAuthStateChanged(auth: A, next: (user: unknown) => void, error: () => void): () => void;
  onChange(state: NativeFeesState): void;
};
type Source = 'app' | 'auth';
type Feed<T> = { events: number; atSample: number; sampled: boolean; value?: T };
type Attempt = {
  bridge: ReturnType<typeof createNativeFeesBridge>;
  bound: boolean;
  unsubscribe?: () => void;
  deadline: number;
  watchdog?: ReturnType<typeof setTimeout>;
  proving: boolean;
  missingConfirmation: boolean;
  web?: string | null;
  app: Feed<boolean>;
  auth: Feed<string | null>;
};

const budget = 5000;
const feed = <T>(): Feed<T> => ({ events: 0, atSample: 0, sampled: false });
function own(record: unknown, key: string): unknown {
  if (!record || typeof record !== 'object' || Array.isArray(record) || !Object.prototype.hasOwnProperty.call(record, key)) throw Error();
  return (record as Record<string, unknown>)[key];
}
function identity(user: unknown) {
  if (user === null) return null;
  const uid = own(user, 'uid');
  if (typeof uid !== 'string' || !uid.trim()) throw Error();
  return uid;
}
function dispose(cleanup: () => void) {
  try {
    void Promise.resolve(cleanup()).catch(() => {});
  } catch {
    // Isolate teardown from sibling disposers and replacement attempts.
  }
}

// A lease permits starting confirmation, not displaying fees.
export function createNativeFeesLifecycle<A extends { readonly currentUser: unknown }>(options: Options<A>) {
  let started = false, stopped = false, shown = true, ready = false;
  let attempt: Attempt | undefined;
  let state: NativeFeesState = { kind: 'off' };
  let pendingRestore: symbol | undefined;
  let recovery: ReturnType<typeof setTimeout> | undefined;
  const restored = new WeakSet<Event>(), dom: Array<() => void> = [];
  const browserReady = () => shown && navigator.onLine === true && document.visibilityState === 'visible';
  const owns = (a: Attempt) => !stopped && attempt === a;
  const fresh = () => performance.now() + budget;

  function publish(next: NativeFeesState) {
    if (stopped || state.kind === next.kind) return;
    state = next;
    try { options.onChange(next); } catch { /* A consumer cannot interrupt revocation. */ }
  }
  function clearRecovery() {
    clearTimeout(recovery);
    recovery = undefined;
  }

  function retire(next: 'off' | 'unavailable', retryAt?: number) {
    const old = attempt;
    attempt = undefined;
    clearRecovery();
    clearTimeout(old?.watchdog);
    if (retryAt !== undefined) {
      const timer = setTimeout(() => {
        if (stopped || recovery !== timer) return;
        recovery = undefined;
        reconcileBrowser();
      }, Math.max(0, retryAt - performance.now()));
      recovery = timer;
    }
    publish({ kind: next });
    if (old) {
      const unsubscribe = old.unsubscribe;
      old.unsubscribe = undefined;
      dispose(old.bridge.retire);
      if (unsubscribe) dispose(unsubscribe);
    }
  }

  function reconcileBrowser(reset = false) {
    if (stopped) return;
    const deadline = fresh();
    if (!browserReady()) {
      pendingRestore = undefined;
      retire('off');
      return;
    }
    if (reset) {
      // Reserve this edge before retirement can notify or dispose reentrantly.
      const restore = Symbol();
      pendingRestore = restore;
      retire('off');
      if (pendingRestore !== restore) return;
      pendingRestore = undefined;
    } else if (pendingRestore) return;
    if (ready && !stopped && browserReady() && !attempt && recovery === undefined) begin(deadline);
  }

  function fail(a: Attempt) {
    if (!owns(a)) return;
    if (browserReady()) retire('unavailable', fresh());
    else retire('off');
  }
  function within(a: Attempt) {
    if (!owns(a)) return false;
    if (!browserReady()) retire('off');
    else if (a.proving && !(performance.now() < a.deadline)) fail(a);
    return owns(a);
  }
  function check(a: Attempt) {
    if (!within(a)) return false;
    if (a.bound && !a.bridge.isCurrent()) fail(a);
    return within(a);
  }
  function arm(a: Attempt) {
    clearTimeout(a.watchdog);
    a.watchdog = setTimeout(() => {
      if (within(a) && a.proving) arm(a);
    }, Math.max(0, a.deadline - performance.now()));
  }
  function edge(a: Attempt) {
    if (!a.proving) {
      a.proving = true;
      a.deadline = fresh();
      arm(a);
    }
    publish({ kind: 'off' });
  }

  function confirmWeb(a: Attempt, observation?: string | null) {
    if (!check(a)) return false;
    const live = identity(options.auth.currentUser);
    if (!check(a)) return false;
    if (observation !== undefined && live === observation) {
      const changed = a.web !== undefined && a.web !== live;
      a.web = live;
      a.missingConfirmation = false;
      if (changed) edge(a);
    } else if (observation !== undefined || (a.web !== undefined && live !== a.web)) {
      a.missingConfirmation = true;
      edge(a);
    }
    return check(a) && !a.missingConfirmation;
  }

  function evaluate(a: Attempt) {
    if (!confirmWeb(a) || !a.unsubscribe || a.web === undefined || !a.app.sampled || !a.auth.sampled) return;
    a.proving = false;
    clearTimeout(a.watchdog);
    a.watchdog = undefined;
    if (!a.app.value) { publish({ kind: 'off' }); return; }
    if (state.kind === 'eligible') return;
    // Don't retain a retired attempt (and its identity evidence) through the lease.
    const generation = Symbol();
    publish(Object.freeze({ kind: 'eligible', generation, deadline: a.deadline, isCurrent: () => isCurrent(generation) }));
  }
  function isCurrent(generation: symbol) {
    if (stopped || state.kind !== 'eligible' || state.generation !== generation || !attempt) return false;
    const a = attempt;
    try {
      if (!confirmWeb(a)) return false;
    } catch {
      fail(a);
      return false;
    }
    return owns(a) && state.kind === 'eligible' && state.generation === generation;
  }

  function accept<T extends boolean | string | null>(a: Attempt, input: Feed<T>, sample: boolean, value: T) {
    if (!check(a)) return;
    if (!sample) input.events++;
    else input.sampled = true;
    if (!sample || input.atSample === input.events) {
      const changed = input.value !== undefined && input.value !== value;
      input.value = value;
      if (changed && !a.proving) {
        // Healthy sleep revokes without starting proof; even a wake inside the sink owns its cutoff.
        if (value === false) publish({ kind: 'off' });
        else edge(a);
      }
    }
    evaluate(a);
  }
  function receive(a: Attempt, source: Source, sample: boolean, payload: unknown) {
    if (!check(a)) return;
    try {
      if (source === 'auth') accept(a, a.auth, sample, identity(own(payload, 'user')));
      else {
        const active = own(payload, 'isActive');
        if (typeof active !== 'boolean') throw Error();
        accept(a, a.app, sample, active);
      }
    } catch { fail(a); }
  }

  function setup(a: Attempt) {
    if (!within(a)) return;
    try {
      identity(options.auth.currentUser);
      if (!within(a)) return;
      a.bound = a.bridge.bind(true, {
        event: (source, data) => receive(a, source, false, data),
        sample: (source, data) => receive(a, source, true, data),
        failure: () => fail(a)
      });
      if (!a.bound) { fail(a); return; }
      confirmWeb(a);
      if (!check(a)) return;
      const unsubscribe = options.onAuthStateChanged(options.auth, (user) => {
        if (!check(a)) return;
        try {
          if (confirmWeb(a, identity(user))) evaluate(a);
        } catch { fail(a); }
      }, () => fail(a));
      if (typeof unsubscribe !== 'function') { fail(a); return; }
      if (!owns(a)) { dispose(unsubscribe); return; }
      a.unsubscribe = unsubscribe;
      for (const source of ['app', 'auth'] as const) {
        confirmWeb(a);
        if (!check(a)) return;
        a[source].atSample = a[source].events;
        void a.bridge.sample(source).then(() => {
          if (check(a) && !a[source].sampled) fail(a);
        }, () => fail(a));
      }
    } catch { fail(a); }
  }
  function begin(deadline: number) {
    const a: Attempt = {
      bridge: createNativeFeesBridge(), bound: false, deadline, proving: true,
      missingConfirmation: false, app: feed(), auth: feed()
    };
    attempt = a;
    if (within(a)) {
      arm(a);
      // The previous bridge may still be unwinding a native failure or disposal.
      queueMicrotask(() => setup(a));
    }
  }

  return {
    start(initialDeadline?: number) {
      if (started || stopped || options.packaged !== true) return;
      const deadline = fresh();
      started = true;
      const update = () => reconcileBrowser();
      const hide = () => { shown = false; update(); };
      const show = (event: Event) => {
        if (stopped || restored.has(event)) return;
        const persisted = (event as PageTransitionEvent).persisted === true;
        if (persisted) restored.add(event);
        shown = true;
        reconcileBrowser(persisted);
      };
      const listeners = [
        [window, 'online', update], [window, 'offline', update],
        [window, 'pagehide', hide], [window, 'pageshow', show],
        [document, 'visibilitychange', update]
      ] as const;
      for (const [target, name, listener] of listeners) {
        if (stopped) return;
        const remove = () => target.removeEventListener(name, listener);
        target.addEventListener(name, listener);
        if (stopped) { dispose(remove); return; }
        dom.push(remove);
      }
      ready = true;
      if (browserReady()) begin(initialDeadline === undefined ? deadline :
        Number.isFinite(initialDeadline) ? Math.min(deadline, initialDeadline) : NaN);
    },
    retry() {
      if (!stopped && recovery !== undefined && browserReady()) {
        clearRecovery();
        begin(fresh());
      }
    },
    stop() {
      if (stopped) return;
      stopped = true;
      pendingRestore = undefined;
      state = { kind: 'off' };
      retire('off');
      dom.splice(0).forEach(dispose);
    }
  };
}
