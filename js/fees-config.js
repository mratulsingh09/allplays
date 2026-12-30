export const FEES_CONFIG_PATH = Object.freeze(['platformConfig', 'fees']);
const off = state => ({ state, enabled: false, exists: null });
const WAIT_MS = 5000;

export function decodeFeesConfig(snapshot) {
    try {
        if (typeof snapshot?.exists === 'function' && typeof snapshot.data === 'function') {
            const exists = snapshot.exists();
            if (exists === false) return { state: 'ready', enabled: false, exists };
            if (exists === true) {
                const record = snapshot.data();
                const proto = Object.getPrototypeOf(record);
                if ((proto === Object.prototype || proto === null) && Reflect.ownKeys(record).length === 1) {
                    const field = Object.getOwnPropertyDescriptor(record, 'enabled');
                    if (field && Object.hasOwn(field, 'value') && typeof field.value === 'boolean') {
                        return { state: 'ready', enabled: field.value, exists };
                    }
                }
            }
        }
    } catch {
        // Unusable SDK data is not a policy confirmation.
    }
    return off('unavailable');
}

// The transport reports (decoded policy, server confirmation) and registers
// each cleanup as soon as it has a handle, even if its attempt has retired.
export function createFeesConfigStore({ watchEligibility, isEligible = () => true, connect }) {
    const subscribers = new Set();
    let snapshot = Object.freeze({ ...off('checking'), revision: 0 });
    let lifetime, attempt, retryTimer, generation = 0;

    function install(next, force = false) {
        if (!force && snapshot.state === next.state && snapshot.enabled === next.enabled && snapshot.exists === next.exists) return;
        return (snapshot = Object.freeze({ ...next, revision: snapshot.revision + 1 }));
    }

    function notify(value) {
        if (!value) return;
        for (const entry of [...subscribers]) {
            if (snapshot !== value) break;
            if (subscribers.has(entry)) entry.listener();
        }
    }

    function reset(state, { delayed = false, stop } = {}) {
        const ticket = ++generation;
        const retired = attempt;
        attempt = undefined;
        const value = install(off(state), true);
        clearTimeout(retryTimer);
        clearTimeout(retired?.timer);
        retired?.tasks.forEach(timer => clearTimeout(timer));
        retired?.cleanups.forEach(cleanup => cleanup());
        stop?.();
        notify(value);

        if (generation !== ticket || !lifetime?.eligible) return;
        if (delayed) retryTimer = setTimeout(() => {
            if (generation === ticket) start();
        }, WAIT_MS);
        else start();
    }

    function eligibleNow() {
        if (!lifetime?.eligible) return false;
        if (isEligible()) return true;
        // Browser properties can change before our lifecycle handler runs.
        lifetime.eligible = false;
        reset('checking');
        return false;
    }

    function start() {
        if (!eligibleNow()) return;
        const owner = { cleanups: [], tasks: new Set(), deadline: Infinity, timer: undefined };
        attempt = owner;
        const owns = () => attempt === owner && eligibleNow();
        function fail() {
            if (owns()) reset('unavailable', { delayed: true });
        }
        function live() {
            if (!owns()) return false;
            if (performance.now() < owner.deadline) return true;
            fail();
            return false;
        }
        function arm() {
            if (owner.deadline !== Infinity) return;
            owner.deadline = performance.now() + WAIT_MS;
            owner.timer = setTimeout(fail, WAIT_MS);
        }
        // A native pagehide handler registered earlier can dispatch nested events
        // or yield to microtasks before our latch runs. A new task cannot run
        // inside that dispatch. Recheck ownership and eligibility at delivery.
        function afterDispatch(run) {
            if (!live()) return;
            const timer = setTimeout(() => {
                owner.tasks.delete(timer);
                if (live()) run();
            }, 0);
            owner.tasks.add(timer);
            return () => {
                owner.tasks.delete(timer);
                clearTimeout(timer);
            };
        }
        arm();
        const transport = {
            live, fail, afterDispatch,
            reset: () => { if (live()) reset('checking'); },
            attach(cleanup) {
                if (live()) owner.cleanups.push(cleanup);
                else cleanup();
            },
            receive(next, confirmed) {
                if (!live()) return;
                if (confirmed) {
                    clearTimeout(owner.timer);
                    owner.deadline = Infinity;
                } else arm();
                notify(install(confirmed ? next : off('checking')));
            }
        };
        afterDispatch(() => {
            try {
                Promise.resolve(connect(transport)).catch(fail);
            } catch {
                fail();
            }
        });
    }

    function subscribe(listener) {
        const entry = { listener };
        subscribers.add(entry);
        if (!lifetime) {
            const owner = { eligible: undefined, stop: undefined };
            lifetime = owner;
            const stop = watchEligibility((eligible, restored = false) => {
                if (lifetime !== owner || (owner.eligible === eligible && !restored)) return;
                const first = owner.eligible === undefined;
                owner.eligible = eligible;
                if (first) {
                    if (eligible) start();
                } else reset('checking');
            });
            if (lifetime === owner) owner.stop = stop;
            else stop();
        }
        return () => {
            if (!subscribers.delete(entry) || subscribers.size) return;
            const { stop } = lifetime;
            lifetime = undefined;
            reset('checking', { stop });
        };
    }

    return Object.freeze({
        subscribe, getSnapshot: () => snapshot,
        retry: () => { if (eligibleNow()) reset('checking'); }
    });
}

const pageLifecycles = new WeakMap();

function pageLifecycle(win) {
    let page = pageLifecycles.get(win);
    if (page) return page;
    page = { shown: true, watchers: new Set() };
    pageLifecycles.set(win, page);

    // Once observed, keep the document latch even between subscriptions.
    win.addEventListener('pagehide', () => {
        page.shown = false;
        for (const update of [...page.watchers]) update();
    }, true);
    win.addEventListener('pageshow', event => {
        if (page.shown && !event.persisted) return;
        page.shown = true;
        for (const update of [...page.watchers]) update(event.persisted === true);
    }, true);
    return page;
}

function browserEligibility(win) {
    const page = win && pageLifecycle(win);
    const isEligible = () => page?.shown === true
        && win.navigator.onLine === true && win.document.visibilityState === 'visible';
    function watchEligibility(change) {
        if (!win) return () => {};
        const update = (restored = false) => change(isEligible(), restored);
        const refresh = () => update();
        page.watchers.add(update);
        win.addEventListener('online', refresh);
        win.addEventListener('offline', refresh);
        win.document.addEventListener('visibilitychange', refresh);
        update();
        return () => {
            page.watchers.delete(update);
            win.removeEventListener('online', refresh);
            win.removeEventListener('offline', refresh);
            win.document.removeEventListener('visibilitychange', refresh);
        };
    }
    return { watchEligibility, isEligible };
}

export function createBrowserFeesConfigStore(win, load = async () => (await import('./firebase.js?v=4433200')).firebaseReadTransport) {
    return createFeesConfigStore({
        ...browserEligibility(win),
        async connect(work) {
            const sdk = await load();
            if (!work.live()) return;
            const uid = user => user?.uid ?? null;
            const principal = uid(sdk.auth.currentUser);
            let listening = false;
            function current() {
                if (!work.live()) return false;
                if (principal === uid(sdk.auth.currentUser)) return true;
                work.reset();
                return false;
            }
            function listen() {
                if (!current()) return;
                try {
                    const ref = sdk.doc(sdk.db, ...FEES_CONFIG_PATH);
                    if (!current()) return;
                    let cancelEnabled, delivery = 0;
                    work.attach(sdk.onSnapshot(ref, { includeMetadataChanges: true }, result => {
                        if (!current()) return;
                        const ticket = ++delivery;
                        cancelEnabled?.();
                        let confirmed = false;
                        try {
                            confirmed = result?.metadata?.fromCache === false && result.metadata.hasPendingWrites === false;
                        } catch {
                            // Unknown metadata cannot enable fees.
                        }
                        const decoded = confirmed ? decodeFeesConfig(result) : null;
                        if (ticket !== delivery || !current()) return;
                        // Invalidation stays synchronous. New enabled evidence must
                        // survive dispatch and any newer delivery from this stream.
                        if (decoded?.enabled) {
                            cancelEnabled = work.afterDispatch(() => {
                                if (current()) work.receive(decoded, true);
                            });
                        } else work.receive(decoded, confirmed);
                    }, () => { if (current()) work.fail(); }));
                } catch {
                    if (current()) work.fail();
                }
            }
            work.afterDispatch(() => {
                if (!current()) return;
                try {
                    work.attach(sdk.onAuthStateChanged(sdk.auth, user => {
                        if (!current() || principal !== uid(user) || listening) return;
                        listening = true;
                        work.afterDispatch(listen);
                    }, () => { if (current()) work.fail(); }));
                } catch {
                    // Registration can throw after queuing listen; retire both.
                    work.fail();
                }
            });
        }
    });
}

// Raw browser ESM and the React bundle can evaluate this module separately.
const slot = Symbol.for('allplays.feesConfigStore.v1');
export const feesConfigStore = typeof window === 'undefined'
    ? createBrowserFeesConfigStore()
    : (window[slot] ??= createBrowserFeesConfigStore(window));
